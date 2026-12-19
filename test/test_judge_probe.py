import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import torch
from torch import nn

from services.judge_probe import BASE_MODEL, POOLING, SCHEMA_VERSION, SPEECH_QUESTION, JudgeProbe, load_probe, pool_speech_rows
from services.laya_server import BAN_QUESTIONS, QUESTIONS, predict_judge


class FakeEncoder(nn.Module):
    config = SimpleNamespace(hidden_size=2)

    def __init__(self):
        super().__init__()
        self.final_norm = nn.Identity()
        self.calls = 0

    def forward(self):
        self.calls += 1
        return self.final_norm(torch.tensor([[[1., 2.], [3., 4.], [50., -50.]],
                                             [[8., -3.], [1., 0.], [1., 0.]]]))


class FakeModel(nn.Module):
    def __init__(self):
        super().__init__()
        self.encoder = FakeEncoder()

    def forward(self, _ids, _mask):
        self.encoder()


class FakeAgent:
    cfg = {'encoder': 'jhu-clsp/mmBERT-base'}

    def __init__(self):
        self.model = FakeModel()
        self.questions = None
        self.choice = 'reply'
        self.truncated = False

    def predict(self, _text, questions):
        self.questions = questions
        self.model(None, torch.tensor([[1, 1, 0], [1, 1, 1]]))
        return {'answers': {'speech': {'choice': self.choice}, 'topic': {'choice': 'history'}},
                'usage': {'truncated': self.truncated}}


def checkpoint():
    return {'schema_version': SCHEMA_VERSION, 'base_model': BASE_MODEL, 'pooling': POOLING,
            'speech_question': SPEECH_QUESTION, 'feature_names': [], 'recommended_threshold': 0.6,
            'mean': torch.zeros(4), 'scale': torch.ones(4), 'hidden_dim': 0,
            'head': {'weight': torch.tensor([[1., 0., 0., 0.]]), 'bias': torch.tensor([-0.5])},
            'calibration': {'slope': 2., 'intercept': -0.2}}


class JudgeProbeTest(unittest.TestCase):
    def setUp(self):
        self.agent = FakeAgent()
        laya_version = patch('services.judge_probe.version', return_value='0.4.31')
        laya_version.start()
        self.addCleanup(laya_version.stop)

    def test_shadow_enforce_and_off_with_one_encoding_per_request(self):
        baseline = predict_judge(self.agent, '甲: 有什么建议')
        self.assertEqual(baseline, {'candidate': True, 'sensitivity': 2, 'topic': 'history'})
        for mode in ('shadow', 'enforce'):
            probe = JudgeProbe(self.agent, checkpoint(), mode=mode)
            before = self.agent.model.encoder.calls
            verdict = predict_judge(self.agent, '甲: 有什么建议', 'laya_candidate', probe)
            self.assertEqual(self.agent.model.encoder.calls, before + 1)
            self.assertFalse(self.agent.model._forward_pre_hooks)
            self.assertFalse(self.agent.model.encoder.final_norm._forward_hooks)
            self.assertIsNone(probe.norm.capture.get())
            self.assertEqual(verdict['topic'], baseline['topic'])
            self.assertEqual(verdict['sensitivity'], baseline['sensitivity'])
            self.assertEqual(verdict['candidate'], mode == 'shadow')
            self.assertEqual(verdict.get('reason'), 'probe_filtered' if mode == 'enforce' else None)
            diag = verdict['judge_probe']
            self.assertEqual(diag['mode'], mode)
            self.assertEqual(diag['threshold'], 0.6)
            self.assertEqual(diag['decision'], 'silent')
            self.assertAlmostEqual(diag['prob'], torch.sigmoid(torch.tensor(4 / 13**0.5 - 1.2)).item(), places=6)

    def test_protected_triggers_bypass_probe(self):
        probe = Mock()
        probe.mode = 'enforce'
        for trigger in (None, 'group_ban', 'mention', 'reply_to_me', 'intervene', 'answer_question', 'name', 'private_message'):
            with self.subTest(trigger=trigger):
                result = predict_judge(self.agent, '甲: 问个问题', trigger, probe)
                self.assertTrue(result['candidate'])
                self.assertNotIn('judge_probe', result)
                self.assertIs(self.agent.questions, BAN_QUESTIONS if trigger == 'group_ban' else QUESTIONS)
        probe.predict.assert_not_called()

    def test_untagged_judge_emits_diagnostics_only_in_shadow(self):
        shadow = JudgeProbe(self.agent, checkpoint(), mode='shadow')
        result = predict_judge(self.agent, '甲: 有什么建议', probe=shadow)
        self.assertTrue(result['candidate'])
        self.assertEqual(result['judge_probe']['mode'], 'shadow')
        self.assertNotIn('judge_probe', predict_judge(self.agent, '甲: 有什么建议', 'mention', shadow))

    def test_veto_never_promotes_silent_and_threshold_override_works(self):
        self.agent.choice = 'silent'
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'probe.pt'
            torch.save(checkpoint(), path)
            self.assertIsNone(load_probe(self.agent, path, 'off'))
            probe = load_probe(self.agent, path, 'enforce', '0')
            result = predict_judge(self.agent, '甲: 已经回答了', 'laya_candidate', probe)
            self.assertFalse(result['candidate'])
            self.assertNotIn('reason', result)
            self.assertEqual(result['judge_probe']['decision'], 'reply')
            self.assertIsNone(load_probe(self.agent, path.with_name('missing.pt')))
            with self.assertRaisesRegex(ValueError, 'threshold'):
                load_probe(self.agent, path, 'enforce', 'nan')

    def test_truncation_and_probe_failure_preserve_base_path(self):
        probe = JudgeProbe(self.agent, checkpoint(), mode='shadow')
        probe.score = Mock(side_effect=RuntimeError('fake scorer failure'))
        self.agent.truncated = True
        self.assertIsNone(predict_judge(self.agent, '甲: 测试', probe=probe))
        probe.score.assert_not_called()
        self.agent.truncated = False
        self.assertEqual(predict_judge(self.agent, '甲: 测试', probe=probe),
                         predict_judge(self.agent, '甲: 测试'))

    def test_hook_registration_failure_cleans_up_before_using_base_path(self):
        probe = JudgeProbe(self.agent, checkpoint(), mode='shadow')
        with patch.object(self.agent.model, 'register_forward_pre_hook', side_effect=RuntimeError('no hook support')):
            result = predict_judge(self.agent, '甲: 测试', probe=probe)
        self.assertNotIn('judge_probe', result)
        self.assertTrue(result['candidate'])
        self.assertEqual(self.agent.model.encoder.calls, 1)
        self.assertFalse(self.agent.model._forward_pre_hooks)

    def test_pooling_excludes_padding(self):
        states = torch.tensor([[[1., 2.], [3., 4.], [50., -50.]]])
        pooled = pool_speech_rows(states, torch.tensor([[1, 1, 0]]))
        self.assertTrue(torch.equal(pooled, pool_speech_rows(states[:, :2], torch.tensor([[1, 1]]))))


if __name__ == '__main__':
    unittest.main()
