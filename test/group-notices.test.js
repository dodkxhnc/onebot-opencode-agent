import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applySelfMute, createGroupMemberCache, formatGroupNotice, groupMuteBlock, normalizeGroupNotice } from '../src/group-notices.js';
import { WAKE_DEFAULTS, classifyTrigger, groupBanOpportunity } from '../src/wake-policy.js';
import { coalescePendingWakes, formatWakePrompt, noticeWakeBlock } from '../src/wake-runner.js';
import { buildDecisionRecord } from '../src/decision-log.js';

const now = Date.UTC(2026, 11, 12, 16, 15);
const ban = (changes = {}) => normalizeGroupNotice({ post_type: 'notice', notice_type: 'group_ban', sub_type: 'ban',
  self_id: 1, group_id: 30001, user_id: 2, operator_id: 3, duration: 605, time: now / 1000, ...changes }, now);

test('SnowLuma gray bars distinguish scope, retain a stable id, and fall back to QQ numbers', () => {
  const names = (id) => ({ 2: '小张', 3: '群管\n小陈' }[id]);
  const notice = ban();
  assert.equal(notice.at, now);
  assert.equal(notice.id, ban({ user_id: '2' }).id);
  assert.equal(formatGroupNotice(notice, names), '小张被群管 小陈禁言 10分钟5秒');
  assert.equal(formatGroupNotice(ban({ sub_type: 'lift_ban', duration: 0 }), names), '群管 小陈解除了小张的禁言');
  assert.equal(formatGroupNotice(ban({ user_id: 0, duration: 2 ** 31 - 1 }), names, { whole: true }), '群管 小陈开启了全员禁言');
  assert.equal(formatGroupNotice(ban({ user_id: 0, sub_type: 'lift_ban' }), names, { whole: true }), '群管 小陈关闭了全员禁言');
  assert.doesNotMatch(formatGroupNotice(ban({ user_id: 0 }), names), /全员/);
  assert.equal(formatGroupNotice(ban({ notice_type: 'group_decrease', sub_type: 'kick', user_id: 9 }), names), '用户9被群管 小陈移出了群聊');
  assert.equal(formatGroupNotice(ban({ notice_type: 'group_recall', operator_id: 2, message_id: -10 }), names), '小张撤回了一条消息');
  assert.equal(ban({ notice_type: 'notify', sub_type: 'poke' }), null);
  assert.equal(ban({ user_id: null }), null);
  assert.equal(ban({ duration: -1 }), null);
});

test('an individual mute expires independently and old events cannot undo a newer lift', () => {
  const group = { wholeMute: true, botRole: 'member' };
  const mute = ban({ user_id: 1 });
  assert.equal(applySelfMute(group, mute, 1), true);
  assert.equal(group.mutedUntil, now + 605_000);
  assert.equal(groupMuteBlock(group, now), 'group_muted');
  assert.equal(groupMuteBlock(group, now + 605_000), 'whole_group_muted');
  assert.equal(applySelfMute(group, ban({ user_id: 1, sub_type: 'lift_ban', time: now + 1 }), 1), true);
  assert.equal(applySelfMute(group, { ...mute, at: now - 1 }, 1), false);
  assert.equal(groupMuteBlock(group, now), 'whole_group_muted');
  assert.equal(groupMuteBlock({ ...group, botRole: 'admin' }, now), null);
  assert.equal(groupMuteBlock({ ...group, botRole: 'owner' }, now), null);
  assert.equal(groupMuteBlock({ ...group, wholeMute: false }, now), null);
});

test('only a recently active other member is eligible for a Laya notice decision', () => {
  const message = { user_id: '2', at: now - 1000, text: '刚说过话', seq: 1 };
  const group = { context: [message] };
  const check = (changes = {}) => groupBanOpportunity({ notice: ban(), group, botId: '1', now, ...changes });
  assert.equal(check({ notice: ban({ user_id: 4 }) }), false);
  assert.equal(check({ notice: ban({ user_id: 1 }), group: { context: [{ ...message, user_id: '1' }] } }), false);
  assert.equal(check({ notice: ban({ sub_type: 'lift_ban' }) }), false);
  assert.equal(check({ policy: { ...WAKE_DEFAULTS, muted: true } }), false);
  assert.equal(check({ policy: { ...WAKE_DEFAULTS, groupBanEnabled: false } }), false);
  assert.equal(check({ group: { context: [{ ...message, at: now - 121_000 }] } }), false);
  assert.equal(check(), true);
  assert.equal(check(), true, 'eligibility does not consume a lottery window');
  const gray = { ...message, notice_type: 'group_ban' };
  assert.equal(classifyTrigger({ latest: gray, group }), null);
});

test('member lookups share a bounded short request and cache hits and misses', async () => {
  const calls = [];
  const cache = createGroupMemberCache({ async call(action, params, options) {
    calls.push({ action, params, options });
    if (params.user_id === 4) throw new Error('timeout');
    return { nickname: '小张', card: '群里的小张', role: 'member' };
  } });
  cache.remember('9', '3', { nickname: '群管', role: 'admin' });
  assert.equal(cache.lookup('9', '3').name, '群管');
  const first = cache.lookup('9', '2');
  assert.equal(first, cache.lookup('9', '2'));
  assert.equal((await first).name, '群里的小张');
  assert.equal(cache.lookup('9', '2').name, '群里的小张');
  await cache.lookup('9', '4');
  assert.equal(cache.lookup('9', '4').name, undefined);
  assert.deepEqual(calls.map((c) => c.params.user_id), [2, 4]);
  assert.equal(calls[0].options.timeoutMs, 850);
});

test('notice prompt treats the gray bar as data and leaves ordinary wakes and judge outcomes separate', () => {
  const row = { id: 'notice:example', notice_type: 'group_ban', text: '小张被禁言 10分钟', at: now };
  const entry = { n: 2, chat_type: 'group', group_id: '30001', at: now, reason: 'group_ban', notice_at: now,
    trigger_notice_id: row.id, new: [row, ...Array.from({ length: 14 }, () => ({ text: '聊天', name: '人' }))] };
  const ordinary = { ...entry, n: 1, reason: 'mention', new: [row] };
  const prompt = formatWakePrompt(entry);
  assert.match(prompt, /\[系统灰条\] 小张被禁言 10分钟/);
  assert.match(prompt, /不是有人在叫你.*直接 skip.*严禁像机器人一样播报/);
  assert.doesNotMatch(prompt, /id:notice:example/);
  assert.equal(prompt.match(/小张被禁言/g).length, 1);
  assert.doesNotMatch(formatWakePrompt(ordinary), /不是有人在叫你/);
  assert.equal(coalescePendingWakes([ordinary, entry]).lastN, 1);
  assert.equal(coalescePendingWakes([entry, { ...ordinary, n: 3 }]).lastN, 2);
  assert.equal(noticeWakeBlock(entry, {}, now + 90_001), 'notice_stale');
  assert.equal(noticeWakeBlock(entry, { groupBanEnabled: false }, now), 'notice_wake_disabled');
  assert.equal(noticeWakeBlock(entry, { groups: { 30001: { muted: true } } }, now), 'notice_wake_disabled');
  const record = buildDecisionRecord({ entry: { ...entry, laya: { task: 'judge', input: 'not a sample' } } });
  assert.equal(record.trainable, false);
  assert.equal(record.teacher, null);
  assert.equal(record.laya, null);
});
