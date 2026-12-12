"""Lightweight AI-vibe diagnostic probe running on top of Laya's ModernBERT encoder."""
import math
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

ASSISTANT_RE = re.compile(
    r"作为(?:一个|一名)?(?:AI|人工智能|机器人|语言模型|助手)|如果(?:你|您)(?:还有|需要)|"
    r"很高兴|随时(?:欢迎|问我|联系)|综上所述|总而言之|总的来说|需要注意的是|值得注意的是"
)
RP_RE = re.compile(r"[（(][^）()\n]{2,26}[）)]|\*[^*\n]{2,24}\*")
CJK_SPACE_RE = re.compile(r"[\u4e00-\u9fff]\s+[\u4e00-\u9fff]")
TWO_PART_COMMA_RE = re.compile(r"^[^，,。！？\n]{4,24}[，,][^，,。！？\n]{4,24}$")
AT_PREFIX_RE = re.compile(r"(?:^|\s)\[@[^\]]{1,30}\]\s*|@[^\s@]{1,24}\s*")
FACE_TAG_RE = re.compile(r"\[face:\d+\]")
MEDIA_TAG_RE = re.compile(r"\[(?:图|图片|动画表情|表情|视频|语音|文件)[^\]]*\]")


def clean_utterance(raw: str) -> str:
    text = str(raw or "")
    text = AT_PREFIX_RE.sub(" ", text)
    text = FACE_TAG_RE.sub("", text)
    text = MEDIA_TAG_RE.sub("", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text


def extract_style_features(lines: Sequence[str]) -> np.ndarray:
    items = [str(x or "").strip() for x in lines if str(x or "").strip()] or [""]
    n = max(1, len(items))
    lens = [len(x) for x in items]
    avg_len = sum(lens) / n
    max_len = max(lens)
    min_len = min(lens)
    std_len = float(np.std(lens)) if n > 1 else 0.0

    comma_lines = sum(1 for x in items if ("，" in x or "," in x)) / n
    total_commas = sum(x.count("，") + x.count(",") for x in items) / n
    period_end = sum(1 for x in items if x.endswith("。")) / n
    period_any = sum(1 for x in items if "。" in x) / n
    qmark = sum(1 for x in items if ("？" in x or "?" in x)) / n
    excl = sum(1 for x in items if ("！" in x or "!" in x)) / n
    cjk_space = sum(1 for x in items if CJK_SPACE_RE.search(x)) / n
    rp_rate = sum(1 for x in items if RP_RE.search(x)) / n
    corner_quote = sum(1 for x in items if ("「" in x or "」" in x)) / n
    curly_quote = sum(1 for x in items if ("“" in x or "”" in x)) / n
    ellipsis = sum(1 for x in items if ("…" in x or "..." in x)) / n
    two_part = sum(1 for x in items if TWO_PART_COMMA_RE.match(x)) / n
    assistant_hit = sum(1 for x in items if ASSISTANT_RE.search(x)) / n
    is_single = 1.0 if n == 1 else 0.0

    return np.array([
        math.log1p(avg_len),
        math.log1p(max_len),
        math.log1p(min_len),
        math.log1p(std_len),
        comma_lines,
        math.log1p(total_commas),
        period_end,
        period_any,
        qmark,
        excl,
        cjk_space,
        rp_rate,
        corner_quote,
        curly_quote,
        ellipsis,
        two_part,
        assistant_hit,
        is_single,
    ], dtype=np.float32)


class ResidualProbe(nn.Module):
    def __init__(self, in_dim: int, hidden_dim: int = 128, dropout: float = 0.35):
        super().__init__()
        self.norm = nn.LayerNorm(in_dim)
        self.linear = nn.Linear(in_dim, 1)
        self.mlp = nn.Sequential(
            nn.Linear(in_dim, hidden_dim),
            nn.GELU(),
            nn.Dropout(dropout),
            nn.Linear(hidden_dim, 1),
        )
        self.log_temp = nn.Parameter(torch.zeros(1))

    def raw_logit(self, x: torch.Tensor) -> torch.Tensor:
        x = self.norm(x)
        return (self.linear(x) + 0.5 * self.mlp(x)).squeeze(-1)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        temp = torch.exp(self.log_temp).clamp(0.25, 5.0)
        return self.raw_logit(x) / temp


class AiVibeScorer:
    """Reuses an already-loaded Laya ModernBERT encoder & tokenizer with ~1 MB overhead."""

    def __init__(self, encoder, tok, probe_path: str):
        ckpt = torch.load(probe_path, map_location="cpu", weights_only=True)
        emb_dim = 2 * encoder.config.hidden_size
        if (ckpt.get("version") != 1 or ckpt["emb_only_in_dim"] != emb_dim
                or ckpt["hybrid_in_dim"] != emb_dim + 18
                or ckpt["style_mean"].shape != (18,) or ckpt["style_std"].shape != (18,)):
            raise ValueError("Incompatible AI-vibe checkpoint")
        self.encoder = encoder
        self.tok = tok
        self.style_mean = ckpt["style_mean"].float()
        self.style_std = ckpt["style_std"].float().clamp(min=1e-5)
        self.style_scale = float(ckpt.get("style_scale", 0.25))

        self.hybrid = ResidualProbe(int(ckpt["hybrid_in_dim"]), hidden_dim=int(ckpt["hybrid_hidden_dim"]))
        self.hybrid.load_state_dict(ckpt["hybrid_state_dict"])
        self.hybrid.eval()

        self.emb_only = ResidualProbe(int(ckpt["emb_only_in_dim"]), hidden_dim=int(ckpt["emb_only_hidden_dim"]))
        self.emb_only.load_state_dict(ckpt["emb_only_state_dict"])
        self.emb_only.eval()

    @torch.no_grad()
    def _score_groups(self, groups: List[List[str]], mode: str = "hybrid", max_length: int = 256) -> List[float]:
        if not groups:
            return []
        joined = ["\n".join(g) for g in groups]
        probs: List[float] = []
        bs = 24
        for i in range(0, len(joined), bs):
            batch_txt = joined[i:i + bs]
            batch_grp = groups[i:i + bs]
            enc = self.tok(batch_txt, return_tensors="pt", padding=True, truncation=True, max_length=max_length)
            out = self.encoder(**enc)
            h = out.last_hidden_state.float()
            mask = enc["attention_mask"].unsqueeze(-1).float()
            denom = mask.sum(dim=1).clamp(min=1.0)
            mean = (h * mask).sum(dim=1) / denom
            var = (((h - mean.unsqueeze(1)) ** 2) * mask).sum(dim=1) / denom
            std = torch.sqrt(var.clamp(min=1e-6))
            En = torch.cat([F.normalize(mean, dim=-1), F.normalize(std, dim=-1)], dim=-1)

            if mode == "emb":
                p = torch.sigmoid(self.emb_only(En)).cpu().numpy()
            else:
                S = torch.tensor(np.stack([extract_style_features(g) for g in batch_grp]))
                Sn = (S - self.style_mean) / self.style_std
                X = torch.cat([En, Sn * self.style_scale], dim=-1)
                p = torch.sigmoid(self.hybrid(X)).cpu().numpy()
            probs.extend(float(v) for v in p)
        return probs

    def score_texts(self, raw_texts: Sequence[str], mode: str = "hybrid", include_per_msg: bool = False) -> Dict[str, Any]:
        cleaned = [clean_utterance(t) for t in raw_texts]
        cleaned = [t for t in cleaned if len(t) >= 2][:60]
        if not cleaned:
            return {
                "sample_count": 0,
                "window_count": 0,
                "overall_ai_pct": 0.0,
                "window_avg_pct": 0.0,
                "per_msg_avg_pct": 0.0,
                "per_msg_median_pct": 0.0,
                "flagged_rate_pct": 0.0,
                "verdict": "uncertain",
            }

        # Build non-overlapping 4-message windows (plus trailing window if >= 2 msgs)
        windows: List[List[str]] = []
        if len(cleaned) >= 4:
            for i in range(0, len(cleaned) - 3, 4):
                windows.append(cleaned[i:i + 4])
            rem = len(cleaned) % 4
            if rem >= 2:
                windows.append(cleaned[-4:])
        else:
            windows.append(cleaned)

        # Single-message diagnostics (cap to latest 24 for low CPU latency)
        singles_src = cleaned[-24:]
        groups = windows + [[s] for s in singles_src]
        all_probs = self._score_groups(groups, mode=mode)
        win_probs = all_probs[:len(windows)]
        msg_probs = all_probs[len(windows):]

        win_avg = float(np.mean(win_probs))
        msg_avg = float(np.mean(msg_probs)) if msg_probs else win_avg
        msg_med = float(np.median(msg_probs)) if msg_probs else win_avg

        # Window-based score is much more accurate (87% / 0.928 AUC) when >= 2 messages exist
        overall = win_avg if len(cleaned) >= 2 else msg_avg
        flagged_src = win_probs if len(windows) >= 2 else msg_probs
        flagged_rate = float(np.mean([p >= 0.5 for p in flagged_src])) if flagged_src else 0.0

        verdict = "ai" if overall >= 0.65 else ("human" if overall < 0.40 else "suspect")
        res: Dict[str, Any] = {
            "sample_count": len(cleaned),
            "window_count": len(windows),
            "overall_ai_pct": round(overall * 100.0, 1),
            "window_avg_pct": round(win_avg * 100.0, 1),
            "per_msg_avg_pct": round(msg_avg * 100.0, 1),
            "per_msg_median_pct": round(msg_med * 100.0, 1),
            "flagged_rate_pct": round(flagged_rate * 100.0, 1),
            "verdict": verdict,
        }
        if include_per_msg:
            res["per_msg_scores"] = [
                {"text": t[:120], "ai_pct": round(p * 100.0, 1)}
                for t, p in zip(singles_src, msg_probs)
            ]
        return res

    def score_bot_style_prompt(self, formatted_input: str) -> Dict[str, Any]:
        """Parse formatLayaBotStyleInput() text into utterances and score with probe."""
        utts: List[str] = []
        for ln in str(formatted_input or "").splitlines():
            m = re.match(r"^\s*\d+\.\s+(.+)$", ln)
            if m:
                utts.append(m.group(1).strip())
        if not utts:
            utts = [formatted_input]
        res = self.score_texts(utts, mode="hybrid", include_per_msg=False)
        p_ai = res["overall_ai_pct"] / 100.0
        if p_ai >= 0.72:
            style = "obvious_bot"
        elif p_ai <= 0.35:
            style = "human"
        else:
            style = "uncertain"
        p_unc = max(0.0, 1.0 - abs(p_ai - 0.5) * 2.0) * 0.4
        rem = 1.0 - p_unc
        return {
            "style": style,
            "probabilities": {
                "obvious_bot": round(p_ai * rem, 4),
                "human": round((1.0 - p_ai) * rem, 4),
                "uncertain": round(p_unc, 4),
            },
            "ai_vibe": res,
        }


def try_load_scorer(agent, probe_path: Optional[str]) -> Optional[AiVibeScorer]:
    if not probe_path:
        return None
    p = Path(probe_path)
    if not p.is_file():
        return None
    return AiVibeScorer(agent.model.encoder, agent.tok, str(p))
