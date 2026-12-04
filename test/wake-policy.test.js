import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WAKE_DEFAULTS, normalizeMessage, classifyTrigger, cooldownBlock,
  isQuestion, mergeIncrement, countRecent } from '../src/wake-policy.js';

let seq = 0;
const event = (over = {}) => ({
  post_type: 'message', message_type: 'group', self_id: '1', user_id: '2', group_id: '3',
  message_id: String(++seq + 100), time: 1, sender: { nickname: '张三' },
  message: [{ type: 'text', data: { text: '在吗' } }], ...over,
});
const message = (over = {}, seqValue = ++seq) => normalizeMessage(event(over), { seq: seqValue, botId: '1', now: 1_000_000 });

test('normalizeMessage keeps routing fields and marks self messages', () => {
  const own = message({ user_id: '1' });
  assert.equal(own.self, true);
  assert.equal(message({ post_type: 'message_sent', user_id: '9' }).self, true);
  const inbound = message({
    message_id: '42',
    message: [{ type: 'at', data: { qq: '1' } }, { type: 'text', data: { text: '今天吃啥' } },
      { type: 'image', data: { file: 'x' } }],
  });
  assert.equal(inbound.self, false);
  assert.equal(inbound.id, '42');
  assert.equal(inbound.text, '今天吃啥');
  assert.equal(inbound.addressed, true);
  assert.deepEqual(inbound.kinds, ['image']);
  assert.equal(inbound.name, '张三');
});

test('reply segment is exposed and text is not a mention on its own', () => {
  const reply = message({
    message: [{ type: 'reply', data: { id: '77' } }, { type: 'text', data: { text: '就是那个' } }],
  });
  assert.equal(reply.replyTo, '77');
  assert.equal(reply.addressed, false);
});

test('isQuestion only treats trailing question shapes as questions', () => {
  for (const text of ['在吗', '你喜欢啥？', '吃了吗?', '怎么样', '有人吗']) assert.equal(isQuestion(text), true, text);
  for (const text of ['好的', '吃饭了', '？', '不知道啊']) assert.equal(isQuestion(text), false, text);
});

test('mentions and replies to my own message always win', () => {
  const mentioned = message({ message: [{ type: 'at', data: { qq: '1' } }, { type: 'text', data: { text: 'hi' } }] });
  assert.equal(classifyTrigger({ latest: mentioned, group: { context: [] }, now: 1_000_000 }).reason, 'mention');
  const replied = message({ message: [{ type: 'reply', data: { id: '99' } }, { type: 'text', data: { text: '嗯' } }] });
  assert.equal(classifyTrigger({ latest: replied, group: { context: [] }, now: 1_000_000,
    selfIds: new Set(['99']) }).reason, 'reply_to_me');
  assert.equal(classifyTrigger({ latest: message({ user_id: '1' }), group: { context: [] }, now: 1_000_000 }), null);
});

test('a short message right after my question is an answer candidate', () => {
  const mine = message({ user_id: '1', message: [{ type: 'text', data: { text: '你们今晚打不打？' } }] }, 10);
  const latest = message({ message: [{ type: 'text', data: { text: '打' } }] }, 11);
  const group = { context: [mine] };
  const hit = classifyTrigger({ latest, group, now: 1_000_000, selfIds: new Set(),
    laya: { candidate: true, topic: 'ordinary', sensitivity: 0 } });
  assert.equal(hit.reason, 'answer_question');
  // Long unrelated chatter is not treated as an answer to my question.
  const long = message({ message: [{ type: 'text', data: { text: '我刚下楼买了杯咖啡顺便在楼下看了会儿书' } }] }, 12);
  assert.equal(classifyTrigger({ latest: long, group: { context: [mine] }, now: 1_000_000, selfIds: new Set(),
    laya: { candidate: true, topic: 'ordinary', sensitivity: 0 } }).reason, 'laya_candidate');
  // Without Laya agreeing, nothing is promoted.
  assert.equal(classifyTrigger({ latest, group, now: 1_000_000, selfIds: new Set(), laya: null, random: () => 1 }), null);
  // My old question outside the window no longer counts, and a 1-char fragment is not a candidate.
  assert.equal(classifyTrigger({ latest, group, now: 1_000_000 + WAKE_DEFAULTS.questionWindowMs + 1,
    selfIds: new Set(), laya: { candidate: true, topic: 'ordinary', sensitivity: 0 }, random: () => 1 }), null);
});

test('ordinary candidate and low-probability chatter are separated', () => {
  const latest = message({ message: [{ type: 'text', data: { text: '今晚吃火锅' } }] });
  const chatter = [1, 2, 3].map((n) => ({ seq: latest.seq - n, self: false, at: 1_000_000 - n * 1000, text: '闲聊' }));
  const group = { context: [latest, ...chatter] };
  assert.equal(classifyTrigger({ latest, group, now: 1_000_000,
    laya: { candidate: true, topic: 'ordinary', sensitivity: 0 } }).reason, 'laya_candidate');
  assert.equal(classifyTrigger({ latest, group, now: 1_000_000,
    laya: { candidate: false, topic: 'ordinary', sensitivity: 0 }, random: () => 0.01 }).reason, 'low_prob');
  assert.equal(classifyTrigger({ latest, group, now: 1_000_000,
    laya: { candidate: false, topic: 'ordinary', sensitivity: 0 }, random: () => 0.9 }), null);
  // A single quiet message is not enough to sample chatter.
  assert.equal(classifyTrigger({ latest, group: { context: [latest] }, now: 1_000_000,
    laya: { candidate: false, topic: 'ordinary', sensitivity: 0 }, random: () => 0.01 }), null);
  // Sensitive topics never become autonomous chatter.
  assert.equal(classifyTrigger({ latest, group, now: 1_000_000,
    laya: { candidate: true, topic: 'contentious', sensitivity: 3 }, random: () => 0 }), null);
});

test('acknowledgements and replies to other people never trigger chatter', () => {
  const thanks = message({ message: [{ type: 'text', data: { text: '谢谢' } }] });
  const group = { context: [thanks, { seq: 1, self: false, at: 1_000_000, text: '闲聊' },
    { seq: 2, self: false, at: 1_000_000, text: '闲聊' }, { seq: 3, self: false, at: 1_000_000, text: '闲聊' }] };
  assert.equal(classifyTrigger({ latest: thanks, group, now: 1_000_000,
    laya: { candidate: true, topic: 'ordinary', sensitivity: 0 }, random: () => 0 }), null);
  const toOther = message({ message: [{ type: 'reply', data: { id: '999' } }, { type: 'text', data: { text: '好' } }] });
  assert.equal(classifyTrigger({ latest: toOther, group, now: 1_000_000,
    laya: { candidate: true, topic: 'ordinary', sensitivity: 0 }, random: () => 0 }), null);
  // A bare '对' answering my own question is still handled by the question rule.
  const mine = message({ user_id: '1', message: [{ type: 'text', data: { text: '这样对吗？' } }] }, 20);
  const yes = message({ message: [{ type: 'text', data: { text: '对' } }] }, 21);
  assert.equal(classifyTrigger({ latest: yes, group: { context: [mine] }, now: 1_000_000, selfIds: new Set(),
    laya: { candidate: true, topic: 'ordinary', sensitivity: 0 } }).reason, 'answer_question');
});

test('media-only messages never trigger autonomous chatter', () => {
  const sticker = message({ message: [{ type: 'image', data: { file: 'x.png' } }] });
  const group = { context: [sticker, { seq: 1, self: false, at: 1_000_000, text: '闲聊' },
    { seq: 2, self: false, at: 1_000_000, text: '闲聊' }, { seq: 3, self: false, at: 1_000_000, text: '闲聊' }] };
  assert.equal(sticker.text, '');
  assert.equal(classifyTrigger({ latest: sticker, group, now: 1_000_000,
    laya: { candidate: true, topic: 'ordinary', sensitivity: 0 }, random: () => 0 }), null);
});

test('group-bot markdown and media-only messages never trigger autonomous chatter', () => {
  const welcome = message({ message: [
    { type: 'markdown', data: { content: '欢迎老师加入本群' } },
    { type: 'inline_keyboard', data: {} },
  ] });
  const sticker = message({ message: [{ type: 'image', data: { file: 'x.png' } }] });
  const chatter = [1, 2, 3].map((n) => ({ seq: 200 - n, self: false, at: 1_000_000, text: '闲聊' }));
  const group = { context: [welcome, ...chatter] };
  assert.deepEqual(welcome.kinds, ['markdown', 'inline_keyboard']);
  assert.equal(classifyTrigger({ latest: welcome, group, now: 1_000_000,
    laya: { candidate: true, topic: 'ordinary', sensitivity: 0 }, random: () => 0 }), null);
  assert.equal(sticker.text, '');
  assert.equal(classifyTrigger({ latest: sticker, group: { context: [sticker, ...chatter] }, now: 1_000_000,
    laya: { candidate: true, topic: 'ordinary', sensitivity: 0 }, random: () => 0 }), null);
  // Short fragments with no hook are skipped even when Laya says reply.
  const insult = message({ message: [{ type: 'text', data: { text: '弄你吗' } }] });
  assert.equal(classifyTrigger({ latest: insult, group: { context: [insult, ...chatter] }, now: 1_000_000,
    laya: { candidate: true, topic: 'ordinary', sensitivity: 0 }, random: () => 0 }), null);
});

test('cooldowns gate each reason and the hourly budget', () => {
  const now = 1_000_000;
  assert.equal(cooldownBlock({ reason: 'laya_candidate', group: { lastTriggerAt: now - 60_000 }, now }), 'cooldown');
  assert.equal(cooldownBlock({ reason: 'laya_candidate', group: { lastTriggerAt: now - 21 * 60_000 }, now }), null);
  assert.equal(cooldownBlock({ reason: 'low_prob', group: { lastLowProbAt: now - 10 * 60_000 }, now }), 'cooldown');
  assert.equal(cooldownBlock({ reason: 'mention', group: { lastTriggerAt: now - 1000 }, now }), 'cooldown');
  assert.equal(cooldownBlock({ reason: 'mention', group: { lastTriggerAt: now - 21_000 }, now }), null);
  const recentTriggers = Array.from({ length: WAKE_DEFAULTS.globalHourLimit }, (_, n) => now - n * 1000);
  assert.equal(cooldownBlock({ reason: 'laya_candidate', group: {}, now, recentTriggers }), 'global_hour_limit');
  // A direct address is never dropped by the autonomous-chatter budget.
  assert.equal(cooldownBlock({ reason: 'mention', group: {}, now, recentTriggers }), null);
  assert.equal(cooldownBlock({ reason: 'reply_to_me', group: {}, now, recentTriggers }), null);
  assert.equal(cooldownBlock({ reason: 'name', group: {}, now, recentTriggers }), null);
  assert.equal(cooldownBlock({ reason: 'low_prob', group: {}, now,
    recentTriggers: Array.from({ length: WAKE_DEFAULTS.globalLowProbHourLimit }, (_, n) => now - n * 1000),
    lowProbTriggers: Array.from({ length: WAKE_DEFAULTS.globalLowProbHourLimit }, (_, n) => now - n * 1000) }), 'global_low_prob_limit');
});

test('mergeIncrement returns only unseen non-self messages', () => {
  const group = { context: [
    { seq: 1, self: true, text: '我的上一句', at: 1_000_000 },
    { seq: 2, self: false, text: '旧消息', at: 1_000_000 },
    { seq: 3, self: false, text: '新消息', at: 500_000 },
  ] };
  assert.deepEqual(mergeIncrement(group, 2).map(m => m.seq), [3]);
  assert.deepEqual(mergeIncrement(group, 0).map(m => m.seq), [2, 3]);
  assert.equal(countRecent(group, 1_000_000 - 1000), 1);
});
