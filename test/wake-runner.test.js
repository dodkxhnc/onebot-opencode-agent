import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  formatWakePrompt,
  coalescePendingWakes,
  shouldHydrateChat,
  latestContextTokens,
  shouldRotateSession,
  ensureHealthySession,
} from '../src/wake-runner.js';
import { buildDecisionRecord } from '../src/decision-log.js';

test('intervention stays one-shot and is excluded from ordinary judge training', () => {
  const ambient = { n: 1, group_id: '20001', reason: 'laya_candidate', at: Date.now(),
    laya: { task: 'judge', input: '普通群聊', output: { candidate: true, topic: 'ordinary', sensitivity: 0 } }, new: [] };
  const intervention = { n: 2, group_id: '20001', reason: 'intervene', at: Date.now(),
    intervention: { intervene: true, score: 0.7 }, new: [] };
  assert.deepEqual(coalescePendingWakes([ambient, intervention]).mergedNs, [1]);
  assert.deepEqual(coalescePendingWakes([intervention, { ...ambient, n: 3 }]).mergedNs, [2]);
  assert.match(formatWakePrompt(intervention), /横插一句.*最多发一条.*已有人叫停.*skip/u);
  assert.doesNotMatch(formatWakePrompt(ambient), /横插一句/u);
  const record = buildDecisionRecord({ entry: intervention, ledgerSummary: { sent: 1 } });
  assert.equal(record.outcome, 'replied');
  assert.equal(record.trainable, false);
  assert.equal(record.laya, null);
  assert.deepEqual(buildDecisionRecord({ entry: ambient }).laya, ambient.laya);
});

test('runner drops stale interventions and muted wakes, and logs gray-bar outcomes separately', { timeout: 10_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snow-notice-runner-'));
  const cli = path.join(dir, 'api');
  const prompts = path.join(dir, 'prompts.jsonl');
  fs.writeFileSync(cli, `const fs = require('node:fs');
const route = process.argv[3];
if (route.endsWith('/prompt')) fs.appendFileSync(process.env.TEST_PROMPTS, process.argv[5] + String.fromCharCode(10));
const data = route.includes('/message') ? [] : route.endsWith('/active') ? {} : { id: 'ses-test' };
console.log(JSON.stringify({ data }));
`);
  const now = Date.now();
  const group = { at: now, chat_type: 'group', new: [] };
  fs.writeFileSync(path.join(dir, 'queue.jsonl'), [
    { ...group, n: 1, id: 'muted', reason: 'mention', group_id: '30001' },
    { ...group, n: 2, id: 'expired', reason: 'intervene', group_id: '20001', trigger_at: now - 121_000 },
    { ...group, n: 3, id: 'gray-bar', reason: 'group_ban', group_id: '30002', notice_at: now, trigger_notice_id: 'notice:3',
      new: [{ id: 'notice:3', notice_type: 'group_ban', text: '小张被禁言 10分钟' }] },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ groups: { 30001: { mutedUntil: now + 60_000 } } }));
  const runner = spawn(process.execPath, [path.resolve(import.meta.dirname, '../scripts/wake-runner.js'), 'serve'], {
    env: { ...process.env, WAKE_DATA_DIR: dir, RUNNER_WORK_DIR: dir, OPENCODE_HOME: dir, OPENCODE_BIN: process.execPath,
      TEST_PROMPTS: prompts, MEMORY_DISTILL_ENABLED: '0', GROUP_VIBE_DISTILL_ENABLED: '0' },
  });
  let logs = '';
  runner.stdout.on('data', (data) => { logs += data; });
  runner.stderr.on('data', (data) => { logs += data; });
  t.after(async () => {
    if (runner.exitCode === null && runner.signalCode === null) {
      const closed = new Promise((resolve) => runner.once('close', resolve));
      runner.kill();
      await closed;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const journal = path.join(dir, 'notice-decisions.jsonl');
  for (let i = 0; i < 120 && !fs.existsSync(journal); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(fs.existsSync(journal), logs);
  assert.match(logs, /"n":1,.*"blocked":"group_muted"/);
  const sent = fs.readFileSync(prompts, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /系统灰条.*小张被禁言/);
  assert.equal(JSON.parse(fs.readFileSync(journal, 'utf8')).trainable, false);
  const decision = JSON.parse(fs.readFileSync(path.join(dir, 'decisions.jsonl'), 'utf8'));
  assert.equal(decision.reason, 'intervene');
  assert.equal(decision.outcome, 'stale_skipped');
  assert.equal(decision.trainable, false);
});

test('formatWakePrompt produces compact readable prompt with image path and fresh session context', () => {
  const entry = {
    n: 1200,
    at: Date.UTC(2026, 11, 4, 11, 5),
    group_id: '300001',
    reason: 'mention',
    omitted: 0,
    context: [
      { id: '1', user_id: '100', name: '小明', text: '早上好', self: false },
    ],
    new: [
      {
        id: '-98765',
        user_id: '200',
        name: '小红',
        text: '看这张',
        addressed: true,
        images: [{ path: '/tmp/wake-images/1-0.jpg', summary: '[动画表情]' }],
      },
    ],
  };
  const fresh = formatWakePrompt(entry, {
    memoryText: '- 示例群聊是机器人群',
    stickersSummary: '- 已老实猫猫：[猫,搞笑] 流泪猫猫头',
    isFreshSession: true,
  });
  assert.match(fresh, /\[跨会话记忆\]/);
  assert.match(fresh, /\[已收藏表情包/);
  assert.match(fresh, /\[QQ群唤醒 #1200 \| 群:300001 \| 原因:mention/);
  assert.match(fresh, /\[id:-98765 u:200 @我\] 小红: 看这张 \[图:\/tmp\/wake-images\/1-0\.jpg \[动画表情\]\]/);
  assert.match(fresh, /vision 子代理/);

  const followUp = formatWakePrompt(entry, { memoryText: '- 示例群聊', isFreshSession: false });
  assert.doesNotMatch(followUp, /\[跨会话记忆\]/);
});

test('formatWakePrompt renders private chat and friend request review prompts cleanly', () => {
  const priv = formatWakePrompt({
    n: 1201,
    at: Date.UTC(2026, 11, 4, 15, 30),
    chat_type: 'private',
    user_id: '100001',
    user_name: '小星控',
    is_owner: true,
    reason: 'private_message',
    context: [],
    new: [{ id: 'p-1', user_id: '100001', name: '小星控', text: '私聊测试' }],
  });
  assert.match(priv, /\[QQ私聊唤醒 #1201 \| 好友:小星控\(u:100001\) \| 主人/);
  assert.match(priv, /"user_id":"100001"/);

  const fr = formatWakePrompt({
    n: 1202,
    at: Date.UTC(2026, 11, 4, 15, 35),
    chat_type: 'friend_request',
    request_id: 'fr-200002-deadbeef',
    user_id: '200002',
    nick: '群友A',
    kind: 'doubt',
    comment: '我是示例群聊里的Y',
    source_desc: 'QQ群',
    doubt_reason: '对方加好友过于频繁',
    laya: { relation: 'related' },
    stage_reason: 'laya_related',
    evidence: {
      totalMatches: 3,
      directInteractions: 1,
      memoryMentioned: false,
      commonGroups: [{ group_id: '300001', group_name: '示例群聊', card: 'Y' }],
      snippets: [{ chat_type: 'group', group_id: '300001', direct: true, name: 'Y', text: '小星早上好', nearby_bot: '早呀' }],
    },
  });
  assert.match(fr, /\[QQ好友申请审核 #1202 \| 申请ID:fr-200002-deadbeef/);
  assert.match(fr, /Laya关系初筛: related/);
  assert.match(fr, /friend-decide --id fr-200002-deadbeef --approve true\|false/);
});

test('latestContextTokens extracts input + cache read + cache write from latest non-empty assistant msg', () => {
  const msgs = [
    { type: 'assistant', error: { status: 502 } },
    { type: 'assistant', tokens: { input: 1200, output: 80, cache: { read: 24000, write: 500 } } },
  ];
  assert.equal(latestContextTokens(msgs), 25700);
});

test('shouldRotateSession enforces context limit, turn limit, and failed recovery', () => {
  assert.equal(shouldRotateSession({ session: null }).rotate, true);
  assert.equal(shouldRotateSession({ session: { id: 's1', outcome: 'failed' } }).reason, 'failed');
  assert.equal(shouldRotateSession({ session: { id: 's1' }, contextTokens: 42000, turns: 5 }).rotate, true);
  assert.equal(shouldRotateSession({ session: { id: 's1' }, contextTokens: 12000, turns: 30 }).rotate, true);
  assert.equal(shouldRotateSession({ session: { id: 's1' }, contextTokens: 12000, turns: 10 }).rotate, false);
});

test('ensureHealthySession rotates automatically when context exceeds cap', async () => {
  let createdCount = 0;
  const api = async (method, route) => {
    if (method === 'get' && route === '/api/session/ses_old') return { data: { id: 'ses_old' } };
    if (method === 'get' && route.includes('/message')) {
      return { data: [{ tokens: { input: 500, cache: { read: 38000, write: 0 } } }] };
    }
    if (method === 'post' && route === '/api/session') {
      createdCount++;
      return { data: { id: `ses_new_${createdCount}` } };
    }
    throw new Error(`unexpected ${method} ${route}`);
  };
  const state = {
    sessionId: 'ses_old',
    turns: 10,
    rotations: 0,
    seenChatsInSession: { 'private:200002': { lastTurn: 9, lastAt: 1000 } },
    touchedChatsInSession: { 'private:200002': { chatType: 'private', chatId: '200002', name: '小明' } },
  };
  const res = await ensureHealthySession(api, state, { maxContextTokens: 36000, maxTurns: 25 });
  assert.equal(res.rotated, true);
  assert.equal(res.sessionId, 'ses_new_1');
  assert.equal(state.turns, 0);
  assert.equal(state.rotations, 1);
  assert.deepEqual(state.seenChatsInSession, {});
  assert.deepEqual(state.touchedChatsInSession, {});
  assert.equal(res.previousTouchedChats.length, 1);
  assert.equal(res.previousTouchedChats[0].chatId, '200002');
});

test('coalescePendingWakes merges consecutive same-chat wakes and stops at other chats', () => {
  const entries = [
    { n: 10, id: 'w10', at: 1000, chat_type: 'private', user_id: '200002', user_name: '小明', reason: 'private_message', context: [{ id: 'c1', text: 'hi' }], new: [{ id: 'm1', text: '那我吃饭了吗' }], omitted: 0 },
    { n: 11, id: 'w11', at: 2000, chat_type: 'private', user_id: '200002', user_name: '小明', reason: 'private_message', context: [{ id: 'c2', text: 'x' }], new: [{ id: 'm2', text: '看看你忘记没有' }], omitted: 0 },
    { n: 12, id: 'w12', at: 3000, chat_type: 'group', group_id: '300001', reason: 'mention', new: [{ id: 'g1', text: 'hello' }], omitted: 0 },
  ];
  const picked = coalescePendingWakes(entries, 9);
  assert.equal(picked.lastN, 11);
  assert.deepEqual(picked.mergedNs, [10, 11]);
  assert.deepEqual(picked.entry.new.map((m) => m.text), ['那我吃饭了吗', '看看你忘记没有']);
  assert.equal(picked.entry.context[0].id, 'c1');
});

test('shouldHydrateChat triggers on fresh session, unseen chat, time gap, or turn gap', () => {
  const now = 10_000_000;
  assert.equal(shouldHydrateChat({ isFreshSession: true, chatType: 'private', chatKey: 'private:1', state: {}, now }), true);
  assert.equal(shouldHydrateChat({ isFreshSession: false, chatType: 'private', chatKey: 'private:1', state: { turns: 3, seenChatsInSession: {} }, now }), true);
  assert.equal(shouldHydrateChat({ isFreshSession: false, chatType: 'private', chatKey: 'private:1', state: { turns: 5, seenChatsInSession: { 'private:1': { lastTurn: 4, lastAt: now - 60_000 } } }, now }), false);
  assert.equal(shouldHydrateChat({ isFreshSession: false, chatType: 'private', chatKey: 'private:1', state: { turns: 12, seenChatsInSession: { 'private:1': { lastTurn: 4, lastAt: now - 60_000 } } }, now }), true);
  assert.equal(shouldHydrateChat({ isFreshSession: false, chatType: 'private', chatKey: 'private:1', state: { turns: 5, seenChatsInSession: { 'private:1': { lastTurn: 4, lastAt: now - 25 * 60_000 } } }, now }), true);
});

test('formatWakePrompt embeds per-chat memory card and hydrated history when provided', () => {
  const prompt = formatWakePrompt(
    {
      n: 2990,
      at: Date.UTC(2026, 11, 5, 10, 0),
      chat_type: 'private',
      user_id: '200002',
      user_name: '小明',
      reason: 'private_message',
      context: [{ id: 'old', text: '旧消息' }],
      new: [{ id: 'n1', user_id: '200002', name: '小明', text: '那我吃的什么你还记得吗' }],
    },
    {
      chatMemoryCard: '画像/关系: 群里认识的好友\n- (f1) 12-05 晚饭吃的番茄面',
      recentHistoryText: '- [17:29] 小明: 吃的番茄面\n- [17:29] 我: 番茄面哈哈哈',
    },
  );
  assert.match(prompt, /\[关于好友 小明\(u:200002\) 的长期记忆/);
  assert.match(prompt, /\[近期私聊记录（已跨会话恢复/);
  assert.match(prompt, /吃的番茄面/);
  assert.doesNotMatch(prompt, /前文:/);
  assert.match(prompt, /scripts\/memory\.js recall --user 200002/);
});

test('sensitivity banner is rendered only when Laya sensitivity > 0 and preserved across coalesced wakes', () => {
  const merged = coalescePendingWakes([
    { n: 20, id: 'w20', at: 1000, chat_type: 'group', group_id: '300002', reason: 'mention', new: [{ id: 'm1', text: '普通闲聊' }], omitted: 0 },
    { n: 21, id: 'w21', at: 2000, chat_type: 'group', group_id: '300002', reason: 'mention', sensitivity: { level: 2, topic: 'political' }, new: [{ id: 'm2', text: '聊聊敏感话题' }], omitted: 0 },
  ], 19);
  assert.deepEqual(merged.entry.sensitivity, { level: 2, topic: 'political' });

  const sensitivePrompt = formatWakePrompt(merged.entry);
  assert.match(sensitivePrompt, /\[高敏议题提示: Laya 判为敏感话题\(topic=political, level=2\)/);

  const normalPrompt = formatWakePrompt({
    n: 22,
    at: 3000,
    chat_type: 'group',
    group_id: '300002',
    reason: 'mention',
    new: [{ id: 'm3', name: '群友', text: '咸豆腐脑还是甜豆腐脑？' }],
  });
  assert.doesNotMatch(normalPrompt, /高敏议题提示/);
});
