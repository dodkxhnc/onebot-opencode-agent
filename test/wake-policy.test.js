import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WAKE_DEFAULTS, normalizeMessage, classifyTrigger, offlineWakeBlock,
  isQuestion, mergeIncrement, isServiceReceipt, formatInterventionInput, interventionCoolingDown } from '../src/wake-policy.js';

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

test('only standalone service receipts are filtered from group review', () => {
  for (const text of ['⏳ 系统服务重启中，消息已排队，恢复后自动处理。', '消息已进入队列。']) {
    assert.equal(isServiceReceipt({ text }), true);
    assert.equal(isServiceReceipt({ text, addressed: true }), false);
    assert.equal(isServiceReceipt({ text, replyTo: '900001' }), false);
    assert.equal(isServiceReceipt({ text, kinds: ['image'] }), false);
    assert.equal(isServiceReceipt({ text: `页面提示“${text}”是什么意思？` }), false);
  }
});

test('intervention input preserves reply direction without identities and excludes stale turns', () => {
  const now = 1_000_000;
  const distress = { id: '900001', user_id: '10001', name: '访客甲', text: '我心里很难过', at: now - 1500 };
  const reply = { id: '900002', user_id: '10002', name: '访客乙', replyTo: '900001', text: '别在这里\n卖惨', at: now };
  assert.equal(formatInterventionInput([distress, reply], now).text, '群友1：我心里很难过\n群友2（回复群友1）：别在这里 卖惨');
  assert.match(formatInterventionInput([distress, { ...reply, replyTo: '900003' }], now).text, /群友2（回复未知）/u);
  assert.equal(formatInterventionInput([distress], now), null);
  assert.equal(formatInterventionInput([{ ...distress, at: now - 240_001 }, reply], now), null);
  assert.equal(formatInterventionInput([distress, reply, { ...reply, self: true }], now), null);
  assert.equal(interventionCoolingDown({}, now), false);
  assert.equal(interventionCoolingDown({ lastInterventionAt: now - 599_999 }, now), true);
  assert.equal(interventionCoolingDown({ lastInterventionAt: now - 600_000 }, now), false);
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

test('a judge probe veto removes only the ambient candidate path', () => {
  const now = 1_000_000;
  const latest = { ...message(), text: '周末可以去公园了' };
  const decision = { topic: 'ordinary', sensitivity: 0, candidate: true,
    judge_probe: { mode: 'shadow', decision: 'silent', prob: 0.1, threshold: 0.2 } };
  const filtered = { ...decision, candidate: false, reason: 'probe_filtered',
    judge_probe: { ...decision.judge_probe, mode: 'enforce' } };
  const classify = (laya, group = { context: [] }, changes = {}) => classifyTrigger({
    now, group, latest: { ...latest, ...changes }, laya, selfIds: new Set(['99']),
  });
  assert.equal(classify(decision)?.reason, 'laya_candidate');
  assert.equal(classify(filtered), null);
  assert.equal(classify(filtered, undefined, { addressed: true })?.reason, 'mention');
  assert.equal(classify(filtered, undefined, { replyTo: '99' })?.reason, 'reply_to_me');
  const group = { context: [{ ...latest, self: true, seq: latest.seq - 1, text: '周末去公园吗？' }] };
  assert.equal(classify(filtered, group)?.reason, 'answer_question');
  assert.equal(classify({ ...decision, candidate: false }, group), null);
});

test('a negative or unavailable Laya decision never falls through to random chatter', () => {
  const latest = message({ message: [{ type: 'text', data: { text: '今晚吃火锅' } }] });
  const chatter = [1, 2, 3].map((n) => ({ seq: latest.seq - n, self: false, at: 1_000_000 - n * 1000, text: '闲聊' }));
  const group = { context: [latest, ...chatter] };
  assert.equal(classifyTrigger({ latest, group, now: 1_000_000,
    laya: { candidate: true, topic: 'ordinary', sensitivity: 0 } }).reason, 'laya_candidate');
  assert.equal(classifyTrigger({ latest, group, now: 1_000_000,
    laya: { candidate: false, topic: 'ordinary', sensitivity: 0 }, random: () => 0.01 }), null);
  assert.equal(classifyTrigger({ latest, group, now: 1_000_000,
    laya: { candidate: false, topic: 'ordinary', sensitivity: 0 }, random: () => 0.9 }), null);
  assert.equal(classifyTrigger({ latest, group, now: 1_000_000, random: () => 0 }), null);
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

test('offline safety allows direct contact within bounded group and private budgets', () => {
  const now = 1_000_000;
  assert.equal(offlineWakeBlock({ reason: 'laya_candidate', chat: {}, now }), 'offline_no_proactive');
  assert.equal(offlineWakeBlock({ reason: 'group_ban', chat: {}, now }), 'offline_no_proactive');
  assert.equal(offlineWakeBlock({ reason: 'mention', chat: { lastTriggerAt: now - 1000 }, now }), 'cooldown');
  assert.equal(offlineWakeBlock({ reason: 'mention', chat: { lastTriggerAt: now - 21_000 }, now }), null);
  assert.equal(offlineWakeBlock({ reason: 'mention', chat: {}, now, recentTriggers: Array(8).fill(now) }), 'global_hour_limit');
  assert.equal(offlineWakeBlock({ reason: 'private_message', chat: {}, now, recentTriggers: Array(30).fill(now) }), 'private_hour_limit');
});

test('mergeIncrement returns only unseen non-self messages', () => {
  const group = { context: [
    { seq: 1, self: true, text: '我的上一句', at: 1_000_000 },
    { seq: 2, self: false, text: '旧消息', at: 1_000_000 },
    { seq: 3, self: false, text: '新消息', at: 500_000 },
  ] };
  assert.deepEqual(mergeIncrement(group, 2).map(m => m.seq), [3]);
  assert.deepEqual(mergeIncrement(group, 0).map(m => m.seq), [2, 3]);
});
