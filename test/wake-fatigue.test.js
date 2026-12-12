import test from 'node:test';
import assert from 'node:assert/strict';
import { fatigueBlock, fatigueLoad, formatFatigueInput, recordOwnSpeech } from '../src/wake-fatigue.js';

test('fatigue load counts actual sends without duplicates or dependence on truncated context', () => {
  const now = new Date(2026, 11, 12, 3, 10).getTime();
  const minute = 60_000;
  const chat = { context: [{ at: now - 30_000, self: true, text: '我刚试过了' }, { at: now, text: '原来是这样', name: '甲' }] };
  const other = {}, dm = {};
  for (const [id, offset] of [['first', 40], ['second', 9], ['third', 0.5], ['third', 0.5], ['old', 61]]) {
    recordOwnSpeech(chat, { id, at: now - offset * minute }, now);
  }
  recordOwnSpeech(other, { id: 'group-two', at: now - 10 * minute }, now);
  recordOwnSpeech(dm, { id: 'dm', at: now - 10_000 }, now);
  const load = fatigueLoad({ chat, groups: { chat, other }, privates: { dm }, now });
  assert.deepEqual(load, { local5: 1, local15: 2, local60: 3, groups15: 3, groups60: 4, private15: 1,
    localLastSeconds: 30, globalLastSeconds: 10, share: 50, turns: 0, runMinutes: 0 });
  const triggerNotice = { id: 'gray', notice_type: 'group_ban', name: '系统灰条', text: '甲被禁言' };
  const input = formatFatigueInput({ load, reason: 'group_ban', context: chat.context, triggerNotice, now });
  assert.match(input, /03:10.*深夜/);
  assert.match(input, /本群上次发言：30秒前；其他会话上次发言：10秒前/);
  assert.match(input, /我刚试过了/);
  assert.match(input, /系统灰条: 甲被禁言/);
});

test('sending in another chat does not change the local group or private gap', () => {
  const now = new Date(2026, 11, 12, 20, 5).getTime();
  const chat = { context: [] }, other = {}, dm = { context: [] };
  recordOwnSpeech(chat, { id: 'expired', at: now - 65 * 60_000 }, now);
  recordOwnSpeech(other, { id: 'elsewhere', at: now - 7_000 }, now);
  const groups = { chat, other }, privates = { dm };
  const groupLoad = fatigueLoad({ chat, groups, privates, now });
  const privateLoad = fatigueLoad({ chat: dm, groups, privates, now });
  assert.equal(groupLoad.local60, 0);
  assert.equal(groupLoad.localLastSeconds, 3900);
  assert.equal(groupLoad.globalLastSeconds, 7);
  assert.equal(privateLoad.localLastSeconds, null);
  assert.equal(privateLoad.globalLastSeconds, 7);
  const input = formatFatigueInput({ load: privateLoad, reason: 'private_message', context: dm.context, now });
  assert.match(input, /本私聊上次发言：无记录/);
  assert.match(input, /其他会话上次发言：7秒前/);
});

test('fatigue decisions distinguish direct human contact, bots, and autonomous chatter', () => {
  for (const reason of ['laya_candidate', 'group_ban']) {
    assert.equal(fatigueBlock({ fatigue: 'fresh', reason }), null);
    for (const fatigue of ['winding_down', 'tired']) assert.equal(fatigueBlock({ fatigue, reason }), 'fatigue');
  }
  for (const reason of ['mention', 'reply_to_me', 'name', 'private_message', 'answer_question']) {
    assert.equal(fatigueBlock({ fatigue: 'winding_down', reason }), null);
  }
  assert.equal(fatigueBlock({ fatigue: 'tired', reason: 'mention' }), null);
  assert.equal(fatigueBlock({ fatigue: 'tired', reason: 'reply_to_me', isBot: true }), 'fatigue');
  assert.equal(fatigueBlock({ fatigue: 'tired', reason: 'name' }), 'fatigue');
  assert.equal(fatigueBlock({ fatigue: 'tired', reason: 'mention', ongoingExchange: true }), 'fatigue');
  assert.equal(fatigueBlock({ fatigue: 'tired', reason: 'private_message', ongoingExchange: true }), 'fatigue');
  assert.equal(fatigueBlock({ fatigue: 'tired', reason: 'private_message', ongoingExchange: true, isOwner: true }), null);
});
