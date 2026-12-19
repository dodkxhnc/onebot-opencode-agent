"""Speech-only veto head for the existing Laya 0.4.31 /judge forward."""
import hashlib
import math
import re
from contextlib import ExitStack
from contextvars import ContextVar
from importlib.metadata import version
from pathlib import Path

import torch
from torch import nn
from torch.nn import functional as F

SCHEMA_VERSION = 1
BASE_MODEL = 'laya-0.4.31/mmBERT-base'
POOLING = 'speech-row-masked-mean-std-l2-v1'
MODEL_FILES = ('model.safetensors', 'rl_agent_config.json', 'encoder/config.json',
               'tokenizer/tokenizer.json', 'tokenizer/tokenizer_config.json')
FEATURES = ('log_lines', 'log_chars', 'question_density', 'exclamation_density',
            'log_last_chars', 'last_question', 'last_exclamation', 'last_media')
SPEECH_QUESTION = {
    'type': 'choice', 'instructions': '机器人是否值得在当前群聊接一句？已有回答、道谢收尾、无必要补充时保持沉默',
    'criteria': {'silent': '保持沉默', 'reply': '有必要自然接话'},
}


def text_features(text):
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    last = re.sub(r'^[^:：]{1,100}[:：]\s*', '', lines[-1]) if lines else ''
    message = re.sub(r'\[[a-z_,]+\]$', '', last).rstrip()
    size = max(1, len(text))
    return [math.log1p(len(lines)), math.log1p(len(text)),
            (text.count('?') + text.count('？')) / size, (text.count('!') + text.count('！')) / size,
            math.log1p(len(message)), float(message.endswith(('?', '？'))),
            float(message.endswith(('!', '！'))), float(last != message)]


def pool_speech_rows(hidden, attention_mask):
    hidden = hidden.float()
    mask = attention_mask.unsqueeze(-1).float()
    count = mask.sum(dim=1).clamp_min(1)
    mean = (hidden * mask).sum(dim=1) / count
    var = ((hidden - mean[:, None]).square() * mask).sum(dim=1) / count
    return torch.cat((F.normalize(mean, dim=-1), F.normalize(var.clamp_min(1e-6).sqrt(), dim=-1)), dim=-1)


def make_head(in_dim, hidden_dim=0, dropout=0.0):
    if not hidden_dim:
        return nn.Linear(in_dim, 1)
    return nn.Sequential(nn.Linear(in_dim, hidden_dim), nn.GELU(), nn.Dropout(dropout), nn.Linear(hidden_dim, 1))


def file_digest(path):
    digest = hashlib.sha256()
    with path.open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


class SpeechCaptureNorm(nn.Module):
    """Observe both Laya CPU encoder paths without disabling its long-window fast path."""

    def __init__(self, norm):
        super().__init__()
        self.norm = norm
        self.capture = ContextVar('judge_speech_capture', default=None)
        self.train(norm.training)

    def forward(self, value):
        hidden = self.norm(value)
        capture = self.capture.get()
        if capture is not None and isinstance(hidden, torch.Tensor) and hidden.ndim == 3:
            capture.append(hidden[:1])
        return hidden


class JudgeProbe:
    def __init__(self, agent, checkpoint, *, mode, threshold=None):
        encoder = agent.model.encoder
        if (version('laya') != '0.4.31' or getattr(agent, 'parallel_options', False)
                or agent.cfg.get('encoder') != 'jhu-clsp/mmBERT-base' or not isinstance(getattr(encoder, 'final_norm', None), nn.Module)
                or checkpoint['schema_version'] != SCHEMA_VERSION or checkpoint['base_model'] != BASE_MODEL
                or checkpoint['pooling'] != POOLING or checkpoint['speech_question'] != SPEECH_QUESTION
                or checkpoint['feature_names'] not in ([], list(FEATURES))):
            raise ValueError('incompatible judge probe')
        self.mode = mode
        self.threshold = float(checkpoint['recommended_threshold'] if threshold is None else threshold)
        if not 0 <= self.threshold <= 1:
            raise ValueError('invalid judge probe threshold')
        self.use_features = bool(checkpoint['feature_names'])
        self.mean = checkpoint['mean'].float()
        self.scale = checkpoint['scale'].float()
        in_dim = 2 * encoder.config.hidden_size + len(checkpoint['feature_names'])
        if (self.mean.shape != (in_dim,) or self.scale.shape != (in_dim,)
                or not torch.isfinite(self.mean).all() or not torch.isfinite(self.scale).all()
                or not (self.scale > 0).all()):
            raise ValueError('invalid judge probe normalization')
        self.head = make_head(in_dim, checkpoint['hidden_dim'])
        self.head.load_state_dict(checkpoint['head'])
        if not all(torch.isfinite(parameter).all() for parameter in self.head.parameters()):
            raise ValueError('invalid judge probe head')
        self.head.eval()
        self.slope = float(checkpoint['calibration']['slope'])
        self.intercept = float(checkpoint['calibration']['intercept'])
        if not (math.isfinite(self.slope) and self.slope > 0 and math.isfinite(self.intercept)):
            raise ValueError('invalid judge probe calibration')
        if not isinstance(encoder.final_norm, SpeechCaptureNorm):
            encoder.final_norm = SpeechCaptureNorm(encoder.final_norm)
        self.norm = encoder.final_norm

    @torch.inference_mode()
    def score(self, text, hidden, mask):
        features = pool_speech_rows(hidden, mask)[0]
        if self.use_features:
            features = torch.cat((features, features.new_tensor(text_features(text))))
        logit = self.head((features - self.mean) / self.scale)
        probability = torch.sigmoid(logit.double() * self.slope + self.intercept).item()
        if not math.isfinite(probability):
            raise ValueError('non-finite judge probe score')
        return {'prob': probability, 'decision': 'reply' if probability >= self.threshold else 'silent',
                'threshold': self.threshold, 'mode': self.mode}

    def predict(self, agent, text, questions):
        captured = None

        def capture_mask(_model, args):
            nonlocal captured
            speech.clear()  # A Laya retry must use only the successful forward's states.
            if len(args) > 1 and isinstance(args[1], torch.Tensor):
                captured = args[1][:1]
            else:
                captured = None

        # Observe the decision model input, not the encoder: encoder hooks
        # would disable Laya's optimized CPU path for long sequences.
        with ExitStack() as hooks:
            try:
                hooks.enter_context(agent.model.register_forward_pre_hook(capture_mask))
            except (AttributeError, RuntimeError, TypeError):
                return agent.predict(text, questions), None
            speech = []
            token = self.norm.capture.set(speech)
            try:
                output = agent.predict(text, questions)
            finally:
                self.norm.capture.reset(token)
        hidden = speech[-1] if speech else None
        diagnostic = None
        if (hidden is not None and captured is not None and hidden.shape[:2] == captured.shape
                and not output.get('usage', {}).get('truncated')):
            try:
                diagnostic = self.score(text, hidden, captured)
            except Exception:
                # A broken optional head must not discard the zero-shot verdict.
                pass
        return output, diagnostic


def load_probe(agent, probe_path, mode='shadow', threshold=None, *, model_path=None):
    if mode not in ('off', 'shadow', 'enforce'):
        raise ValueError('LAYA_JUDGE_PROBE_MODE must be off, shadow or enforce')
    if mode == 'off' or not probe_path or not Path(probe_path).is_file():
        return None
    checkpoint = torch.load(probe_path, map_location='cpu', weights_only=True)
    if model_path is not None:
        for name in MODEL_FILES:
            if file_digest(Path(model_path) / name) != checkpoint['model_files'][name]:
                raise ValueError(f'judge probe base model differs: {name}')
    return JudgeProbe(agent, checkpoint, mode=mode, threshold=threshold)


def apply_probe(result, diagnostic):
    if diagnostic is not None:
        result['judge_probe'] = diagnostic
        if result['candidate'] and diagnostic['mode'] == 'enforce' and diagnostic['decision'] == 'silent':
            result['candidate'] = False
            result['reason'] = 'probe_filtered'
    return result
