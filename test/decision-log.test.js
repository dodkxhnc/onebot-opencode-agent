import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computePromptVersion,
  fileByteSize,
  summarizeLedgerTurn,
  extractAssistantTurnMeta,
  buildDecisionRecord,
  appendDecisionLog,
} from '../src/decision-log.js';

test('computePromptVersion hashes active opencode agent prompt and changes on edit', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dec-log-'));
  const agentDir = path.join(tmp, '.config', 'opencode', 'agents');
  fs.mkdirSync(agentDir, { recursive: true });
  const file = path.join(agentDir, 'qq-soft.md');
  fs.writeFileSync(file, 'prompt v1');

  const v1 = computePromptVersion('qq-soft', { opencodeHome: tmp });
  assert.equal(v1.prompt_file, file);
  assert.equal(v1.prompt_sha.length, 12);

  fs.writeFileSync(file, 'prompt v2');
  const v2 = computePromptVersion('qq-soft', { opencodeHome: tmp });
  assert.notEqual(v1.prompt_sha, v2.prompt_sha);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('summarizeLedgerTurn reads only newly appended bytes and isolates target group/user', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dec-ledger-'));
  const ledger = path.join(tmp, 'ledger.jsonl');
  const t0 = 1_700_000_000_000;
  fs.writeFileSync(ledger, `${JSON.stringify({ status: 'sent', group_id: '100', sent_count: 1, at: t0 - 5000 })}\n`);
  const offset = fileByteSize(ledger);

  // Append entries during turn
  fs.appendFileSync(ledger, [
    JSON.stringify({ status: 'sent', group_id: '200', sent_count: 1, at: t0 + 500 }),
    JSON.stringify({ status: 'sent', group_id: '100', sent_count: 2, at: t0 + 1000 }),
    JSON.stringify({ status: 'failed', group_id: '100', at: t0 + 1500 }),
    JSON.stringify({ status: 'sent', user_id: '999', sent_count: 1, at: t0 + 1800 }),
  ].join('\n') + '\n');

  const g100 = summarizeLedgerTurn(ledger, { chatType: 'group', groupId: '100', sinceAt: t0, startOffset: offset });
  assert.deepEqual(g100, { sent: 1, failed: 1, messages_sent: 2 });

  const u999 = summarizeLedgerTurn(ledger, { chatType: 'private', userId: '999', sinceAt: t0, startOffset: offset });
  assert.deepEqual(u999, { sent: 1, failed: 0, messages_sent: 1 });
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('extractAssistantTurnMeta captures reply text, model, agent, and error', () => {
  const t0 = 1_700_000_000_000;
  const meta = extractAssistantTurnMeta([
    {
      time: { created: t0 + 1000 },
      agent: 'qq-soft',
      model: { providerID: 'example-provider', id: 'example-model', variant: 'low' },
      content: [{ type: 'tool', name: 'bash' }, { type: 'text', text: '  ok \n' }],
    },
  ], { sinceAt: t0 });
  assert.equal(meta.agent, 'qq-soft');
  assert.equal(meta.model, 'example-provider/example-model:low');
  assert.equal(meta.reply_text, 'ok');
  assert.equal(meta.error, null);

  const errMeta = extractAssistantTurnMeta([
    { time: { created: t0 + 1000 }, error: { status: 502, message: 'bad gateway' }, content: [] },
  ], { sinceAt: t0 });
  assert.match(errMeta.error, /502/);
});

test('buildDecisionRecord assigns clean trainable labels and excludes stale/failed/error noise', () => {
  const baseEntry = {
    n: 42,
    id: 'w-abc',
    at: 1_700_000_000_000,
    chat_type: 'group',
    group_id: '100000001',
    reason: 'laya_candidate',
    new: [{ text: '中午吃啥' }],
    context: [{ text: '好饿' }],
    laya: { task: 'judge', input: '群友A：中午吃啥', output: { topic: 'ordinary', sensitivity: 0, candidate: true } },
  };

  // 1. Clean replied
  const rep = buildDecisionRecord({
    entry: baseEntry,
    promptSha: 'abc123def456',
    ledgerSummary: { sent: 1, failed: 0, messages_sent: 2 },
    assistantMeta: { reply_text: 'ok', error: null },
  });
  assert.equal(rep.outcome, 'replied');
  assert.equal(rep.trainable, true);
  assert.deepEqual(rep.teacher, { speech: 'reply' });
  assert.equal(rep.laya.input, '群友A：中午吃啥');

  // 2. Clean skipped
  const skp = buildDecisionRecord({
    entry: baseEntry,
    promptSha: 'abc123def456',
    ledgerSummary: { sent: 0, failed: 0, messages_sent: 0 },
    assistantMeta: { reply_text: 'skip', error: null },
  });
  assert.equal(skp.outcome, 'skipped');
  assert.equal(skp.trainable, true);
  assert.deepEqual(skp.teacher, { speech: 'silent' });

  // 3. Send failed must NOT be labeled silent
  const fail = buildDecisionRecord({
    entry: baseEntry,
    ledgerSummary: { sent: 0, failed: 1, messages_sent: 0 },
  });
  assert.equal(fail.outcome, 'send_failed');
  assert.equal(fail.trainable, false);
  assert.equal(fail.teacher, null);

  // 4. Stale skipped must NOT be trainable
  const stale = buildDecisionRecord({ entry: baseEntry, staleReason: 'age_ms(9999999>1200000)' });
  assert.equal(stale.outcome, 'stale_skipped');
  assert.equal(stale.trainable, false);

  // 5. Turn error must NOT be trainable
  const err = buildDecisionRecord({ entry: baseEntry, assistantMeta: { error: 'timeout' } });
  assert.equal(err.outcome, 'turn_error');
  assert.equal(err.trainable, false);

  // 6. Name address decision
  const nameSkip = buildDecisionRecord({
    entry: { ...baseEntry, reason: 'name', laya: { task: 'address', input: '{}', output: { addressed: 'bot' } } },
    ledgerSummary: { sent: 0, failed: 0, messages_sent: 0 },
  });
  assert.equal(nameSkip.trainable, true);
  assert.deepEqual(nameSkip.teacher, { address: 'other' });

  // 7. Friend request approved vs deferred
  const frEntry = { n: 43, chat_type: 'friend_request', request_id: 'fr-1', user_id: '123', reason: 'friend_request', laya: { relation: 'related', raw: 'related', input: '{"applicant":{}}' } };
  const frApproved = buildDecisionRecord({ entry: frEntry, friendRecord: { status: 'approved' } });
  assert.equal(frApproved.outcome, 'approved');
  assert.equal(frApproved.trainable, true);
  assert.deepEqual(frApproved.teacher, { friend_decision: 'approved', relation: 'related' });

  const frDeferred = buildDecisionRecord({ entry: frEntry, friendRecord: { status: 'incubating' } });
  assert.equal(frDeferred.outcome, 'deferred');
  assert.equal(frDeferred.trainable, false);
});

test('appendDecisionLog writes valid JSONL lines', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dec-append-'));
  const file = path.join(tmp, 'decisions.jsonl');
  appendDecisionLog(file, { v: 1, wake_n: 1, outcome: 'replied' });
  appendDecisionLog(file, { v: 1, wake_n: 2, outcome: 'skipped' });
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[1].outcome, 'skipped');
  fs.rmSync(tmp, { recursive: true, force: true });
});
