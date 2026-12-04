import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatWakePrompt,
  latestContextTokens,
  shouldRotateSession,
  ensureHealthySession,
} from '../src/wake-runner.js';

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
  assert.equal(shouldRotateSession({ session: { id: 's1' }, contextTokens: 36000, turns: 5 }).rotate, true);
  assert.equal(shouldRotateSession({ session: { id: 's1' }, contextTokens: 12000, turns: 25 }).rotate, true);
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
  const state = { sessionId: 'ses_old', turns: 10, rotations: 0 };
  const res = await ensureHealthySession(api, state, { maxContextTokens: 36000, maxTurns: 25 });
  assert.equal(res.rotated, true);
  assert.equal(res.sessionId, 'ses_new_1');
  assert.equal(state.turns, 0);
  assert.equal(state.rotations, 1);
});
