import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  RISK_DEFAULTS, readRisk, appendRisk, summarizeRisk, riskProbability, warningFor, withinWindow,
} from '../src/wake-risk.js';
import { classifyTrigger, normalizeMessage, WAKE_DEFAULTS } from '../src/wake-policy.js';

const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

test('a person keeps full probability until the first full block of three', () => {
  for (const count of [0, 1, 2]) close(riskProbability(1, { count, severity: 10 }), 1);
  close(riskProbability(0.04, { count: 2, severity: 10 }), 0.04);
  assert.equal(riskProbability(1, null), 1);
});

test('each block subtracts severity over ten from the normal probability', () => {
  // severity 10 and one block: 1 - 10 * 1 / 10 = 0
  close(riskProbability(1, { count: 3, severity: 10 }), 0);
  // severity 9 and one block: 1 - 0.9 = 0.1
  close(riskProbability(1, { count: 3, severity: 9 }), 0.1);
  // severity 5 and one block: 1 - 0.5 = 0.5
  close(riskProbability(1, { count: 3, severity: 5 }), 0.5);
  // severity 5 and two blocks: 1 - 1.0 = 0
  close(riskProbability(1, { count: 6, severity: 5 }), 0);
  // Ambient chatter probability drops to zero much sooner.
  close(riskProbability(0.04, { count: 3, severity: 1 }), 0);
  // Never negative, never above the base.
  close(riskProbability(1, { count: 300, severity: 10 }), 0);
  close(riskProbability(0.04, { count: 3, severity: -5 }), 0.04);
});

test('severity is clamped to zero..ten and survives junk input', () => {
  close(riskProbability(1, { count: 3, severity: 99 }), 0);
  close(riskProbability(1, { count: 3, severity: 'junk' }), 1);
  close(riskProbability(1, { count: 3, severity: 2.5 }), 0.75);
});

test('records older than the retention window stop counting', () => {
  const now = 1_000_000_000;
  const records = [
    { at: now - 10 * 86_400_000, user_id: '9', severity: 10 },
    { at: now - 1000, user_id: '9', severity: 8 },
    { at: now - 2000, user_id: '9', severity: 5 },
    { at: now - 3000, user_id: '9', severity: 6 },
    { at: now - 4000, user_id: '8', severity: 10 },
  ];
  const risk = summarizeRisk(records, { userId: '9', now });
  assert.equal(risk.count, 3);
  assert.equal(risk.blocks, 1);
  assert.equal(risk.severity, 8);
  assert.equal(risk.lastAt, now - 1000);
  assert.equal(withinWindow(records[0], now), false);
  // Someone else's record never counts against this user.
  assert.equal(summarizeRisk(records, { userId: '7', now }).count, 0);
});

test('three chances produce warnings, the fourth stops warning', () => {
  assert.match(warningFor(1), /不理你/);
  assert.match(warningFor(2), /不理你/);
  assert.match(warningFor(3), /不理你/);
  assert.equal(warningFor(4), null);
  assert.equal(warningFor(0), null);
  assert.equal(warningFor(1, { warning: '换个说法' }), '换个说法');
});

test('append and read round-trip through the risk journal', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-risk.'));
  const file = path.join(dir, 'risk.jsonl');
  assert.deepEqual(readRisk(file), []);
  appendRisk(file, { at: 1, group_id: '3', user_id: '9', severity: 7, note: '要黄文' });
  appendRisk(file, { at: 2, group_id: '3', user_id: '9', severity: 4 });
  const records = readRisk(file);
  assert.equal(records.length, 2);
  assert.equal(records[0].note, '要黄文');
  assert.equal(path.dirname(file), dir);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a penalised user is no longer woken by chance or by name', () => {
  const message = (over = {}, seqValue = 10) => normalizeMessage({
    post_type: 'message', message_type: 'group', self_id: '1', user_id: '2', group_id: '3',
    message_id: `m${seqValue}`, sender: { nickname: '纸杯' }, message: [{ type: 'text', data: { text: '今天群里好安静' } }],
    ...over,
  }, { seq: seqValue, botId: '1', now: 1_000_000 });

  const latest = message();
  const chatter = [1, 2, 3].map((n) => ({ seq: latest.seq - n, self: false, at: 1_000_000, text: '闲聊' }));
  const group = { context: [latest, ...chatter] };
  const laya = { candidate: true, topic: 'ordinary', sensitivity: 0 };
  const risk = { count: 3, severity: 10, blocks: 1 };

  // Without strikes the same message wakes us.
  assert.equal(classifyTrigger({ latest, group, now: 1_000_000, laya, random: () => 0.9 }).reason, 'laya_candidate');
  // With a full block of severity 10 the probability is zero.
  assert.equal(classifyTrigger({ latest, group, now: 1_000_000, laya, random: () => 0, risk }), null);
  // A lighter penalty leaves a narrow chance.
  const light = { count: 3, severity: 9, blocks: 1 };
  assert.equal(classifyTrigger({ latest, group, now: 1_000_000, laya, random: () => 0.05, risk: light }).reason, 'laya_candidate');
  assert.equal(classifyTrigger({ latest, group, now: 1_000_000, laya, random: () => 0.5, risk: light }), null);

  // Direct address is gated too, so "再这样我不理你了" actually holds.
  const mention = message({ message: [{ type: 'at', data: { qq: '1' } }, { type: 'text', data: { text: '写个小黄文' } }] }, 11);
  assert.equal(classifyTrigger({ latest: mention, group, now: 1_000_000, laya, random: () => 0.5, risk: null }).reason, 'mention');
  assert.equal(classifyTrigger({ latest: mention, group, now: 1_000_000, laya, random: () => 0.5,
    risk: { count: 3, severity: 10, blocks: 1 } }), null);

  // Two strikes give no penalty at all.
  assert.equal(classifyTrigger({ latest: mention, group, now: 1_000_000, laya, random: () => 0.5,
    risk: { count: 2, severity: 10 } }).reason, 'mention');
  assert.equal(WAKE_DEFAULTS.risk.chances, RISK_DEFAULTS.chances);
});
