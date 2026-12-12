import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  parseAiVibeCommand,
  collectUserSamplesForVibe,
  formatAiVibeGroupReply,
  evaluatePreSendVibeGate,
} from '../src/ai-vibe.js';
import { LayaClient } from '../src/laya.js';
import { appendHistoryMessage } from '../src/memory.js';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ai-vibe-test-'));
}

test('parseAiVibeCommand parses self, reply, @target, explicit QQ, and ignores third-party 人机分', () => {
  // Bare self check without @bot
  const c1 = parseAiVibeCommand({
    message_type: 'group',
    user_id: 10001,
    sender: { card: 'ZZZ' },
    message: [{ type: 'text', data: { text: '人机味' } }],
  }, { botId: '900001' });
  assert.equal(c1.targetUserId, '10001');
  assert.equal(c1.targetFromReplyId, null);

  // Reply to another user's message + 测人机
  const c2 = parseAiVibeCommand({
    message_type: 'group',
    user_id: 10001,
    sender: { nickname: 'ZZZ' },
    message: [
      { type: 'reply', data: { id: 'msg-999' } },
      { type: 'text', data: { text: '测人机' } },
    ],
  }, { botId: '900001' });
  assert.equal(c2.targetUserId, null);
  assert.equal(c2.targetFromReplyId, 'msg-999');

  // @mention target
  const c3 = parseAiVibeCommand({
    message_type: 'group',
    user_id: 10001,
    sender: { nickname: 'ZZZ' },
    message: [
      { type: 'at', data: { qq: '10002' } },
      { type: 'text', data: { text: ' 测ai味' } },
    ],
  }, { botId: '900001' });
  assert.equal(c3.targetUserId, '10002');

  // Explicit QQ number
  const c4 = parseAiVibeCommand({
    message_type: 'group',
    user_id: 10001,
    message: [{ type: 'text', data: { text: '人机味 900001' } }],
  }, { botId: '900001' });
  assert.equal(c4.targetUserId, '900001');

  // Must NOT collide with third-party "人机分" bot
  const ignored = parseAiVibeCommand({
    message_type: 'group',
    user_id: 10001,
    message: [{ type: 'text', data: { text: '人机分' } }],
  }, { botId: '900001' });
  assert.equal(ignored, null);
});

test('collectUserSamplesForVibe resolves reply author, filters noise, and reads bot ledger', () => {
  const dir = tmpDir();
  appendHistoryMessage(dir, {
    chatType: 'group',
    chatId: '300002',
    message: { at: 1000, id: 'm1', user_id: '10001', name: '群友A', self: false, text: '何情况？' },
  });
  appendHistoryMessage(dir, {
    chatType: 'group',
    chatId: '300002',
    message: { at: 2000, id: 'm2', user_id: '10001', name: '群友A', self: false, text: '人机味' },
  });
  appendHistoryMessage(dir, {
    chatType: 'group',
    chatId: '300002',
    message: { at: 3000, id: 'm3', user_id: '10001', name: '群友A', self: false, text: '这接口怎么又炸了' },
  });

  const col = collectUserSamplesForVibe({
    dataDir: dir,
    groupId: '300002',
    targetFromReplyId: 'm1',
    botId: '900001',
  });
  assert.equal(col.targetUserId, '10001');
  assert.equal(col.displayName, '群友A');
  assert.deepEqual(col.samples, ['何情况？', '这接口怎么又炸了']);

  // Bot self test falls back to ledger.jsonl
  fs.writeFileSync(path.join(dir, 'ledger.jsonl'), [
    JSON.stringify({ key: 'k1', group_id: '300002', status: 'sent', texts: ['问就是能', '看不了，抽帧都费劲'] }),
  ].join('\n') + '\n');
  const botCol = collectUserSamplesForVibe({
    dataDir: dir,
    groupId: '300002',
    targetUserId: '900001',
    botId: '900001',
  });
  assert.deepEqual(botCol.samples, ['问就是能', '看不了，抽帧都费劲']);

  const replyText = formatAiVibeGroupReply({
    displayName: '群友A',
    targetUserId: '10001',
    result: { sample_count: 20, window_count: 5, overall_ai_pct: 21.7, window_avg_pct: 21.7, per_msg_avg_pct: 24.5, flagged_rate_pct: 10.0, verdict: 'human' },
  });
  assert.match(replyText, /综合人机味：21\.7%/);
  assert.match(replyText, /判定：human/);
});

test('evaluatePreSendVibeGate blocks heavy AI drafts once, prevents loops, and skips short/private/stickers', async () => {
  const dir = tmpDir();
  const stateFile = path.join(dir, 'vibe-gate.json');
  const highClient = { judgeAiVibe: async () => ({ overall_ai_pct: 94.5, verdict: 'ai' }) };
  const lowClient = { judgeAiVibe: async () => ({ overall_ai_pct: 22.0, verdict: 'human' }) };

  // 1. Short text skipped
  const rShort = await evaluatePreSendVibeGate({
    input: { group_id: '300001', text: '问就是能', key: 'k1' },
    layaClient: highClient,
    stateFile,
    now: 10_000,
  });
  assert.equal(rShort.blocked, false);
  assert.equal(rShort.skipped, 'too_short');

  // 2. Private chat skipped
  const rPriv = await evaluatePreSendVibeGate({
    input: { user_id: '10001', text: '这是一段超过十二个字的私聊说明文字', key: 'k2' },
    layaClient: highClient,
    stateFile,
    now: 10_000,
  });
  assert.equal(rPriv.blocked, false);
  assert.equal(rPriv.skipped, 'not_group');

  // 3. Heavy AI group draft blocked on first try
  const rBlock = await evaluatePreSendVibeGate({
    input: { group_id: '300001', text: 'AI味75分还判human，这尺子够歪的', key: 'k3' },
    layaClient: highClient,
    stateFile,
    now: 20_000,
  });
  assert.equal(rBlock.blocked, true);
  assert.equal(rBlock.ai_pct, 94.5);

  // 4. Retry within 35s cooldown is NOT blocked again (no infinite loop!)
  const rCooldown = await evaluatePreSendVibeGate({
    input: { group_id: '300001', text: '75分还判真人，这啥奇怪算法啊', key: 'k4' },
    layaClient: highClient,
    stateFile,
    now: 25_000,
  });
  assert.equal(rCooldown.blocked, false);
  assert.equal(rCooldown.withinCooldown, true);

  // 5. Explicit allow_ai_vibe bypasses even after cooldown
  const rAllow = await evaluatePreSendVibeGate({
    input: { group_id: '300001', text: '占比是样本里多少条像AI，平均分是每条机味分', allow_ai_vibe: true, key: 'k5' },
    layaClient: highClient,
    stateFile,
    now: 90_000,
  });
  assert.equal(rAllow.blocked, false);
  assert.equal(rAllow.skipped, 'explicit_allow');

  // 6. Natural human-like draft passes immediately with score
  const rPass = await evaluatePreSendVibeGate({
    input: { group_id: '300001', text: '外卖25，里头小半是配送和包装费', key: 'k6' },
    layaClient: lowClient,
    stateFile,
    now: 90_000,
  });
  assert.equal(rPass.blocked, false);
  assert.equal(rPass.ai_pct, 22.0);

  const simultaneous = await Promise.all(['k7', 'k8'].map((key) => evaluatePreSendVibeGate({
    input: { group_id: '300001', text: '这是一条用于验证并发发信门控的测试消息', key },
    layaClient: highClient,
    stateFile,
    now: 90_000,
  })));
  assert.equal(simultaneous.filter((result) => result.blocked).length, 1);
});

test('LayaClient.judgeAiVibe calls /ai-vibe and parses probe metrics', async (t) => {
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      assert.equal(req.url, '/ai-vibe');
      const parsed = JSON.parse(body);
      assert.deepEqual(parsed.texts, ['外卖25，里头小半是配送和包装费']);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ sample_count: 1, window_count: 1, overall_ai_pct: 19.9, verdict: 'human' }));
    });
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());

  const client = new LayaClient({ host: '127.0.0.1', port: srv.address().port });
  const res = await client.judgeAiVibe(['外卖25，里头小半是配送和包装费']);
  assert.equal(res.overall_ai_pct, 19.9);
  assert.equal(res.verdict, 'human');
});
