import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { WebSocketServer } from 'ws';
import { loadChatHistory } from '../src/memory.js';

const root = path.resolve(import.meta.dirname, '..');
const run = (args, { dir, env = {}, input } = {}) => new Promise((resolve) => {
  const child = spawn(process.execPath, ['scripts/wake.js', ...args], {
    cwd: root,
    env: { ...process.env, WAKE_DATA_DIR: dir, WAKE_RELAY_SOCKET: '', LAYA_TCP: '', ...env },
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', (x) => stdout += x);
  child.stderr.on('data', (x) => stderr += x);
  if (input != null) child.stdin.end(JSON.stringify(input));
  child.on('exit', (code) => resolve({ code, stdout, stderr }));
});

test('watch daemon enqueues one increment per event and wait returns it once', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snow-wake-'));
  let sent = [];
  const snow = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url === '/get_login_info') return res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 1, nickname: '小星控' } }));
    if (req.url === '/send_group_msg') { sent.push(JSON.parse(body)); return res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 900 + sent.length } })); }
    res.end(JSON.stringify({ status: 'ok', retcode: 0, data: {} }));
  });
  const events = new WebSocketServer({ server: snow });
  const laya = http.createServer((req, res) => {
    let body = ''; req.on('data', (x) => body += x);
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      const verdict = req.url === '/address' ? { addressed: 'bot' }
        : req.url === '/fatigue' ? { fatigue: 'fresh' }
        : { topic: 'ordinary', sensitivity: 0, candidate: true };
      res.end(JSON.stringify(verdict));
    });
  });
  const layaSocket = path.join(dir, 'laya.sock');
  await new Promise((resolve) => laya.listen(layaSocket, resolve));
  await new Promise((resolve) => snow.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${snow.address().port}/`;
  const env = { SNOWLUMA_HTTP_URL: base, SNOWLUMA_WS_URL: base.replace('http:', 'ws:'), LAYA_SOCKET: layaSocket,
    WAKE_GATHER_MS: '50', WAKE_REVIEW_DELAY_MS: '50' };
  const daemon = spawn(process.execPath, ['scripts/wake.js', 'serve'], { cwd: root, env: { ...process.env, WAKE_DATA_DIR: dir, WAKE_RELAY_SOCKET: '', LAYA_TCP: '', ...env } });
  let errors = ''; daemon.stderr.on('data', (x) => errors += x);
  let exited = null; daemon.on('exit', (code) => { exited = code; });
  t.after(async () => {
    const closed = new Promise((resolve) => daemon.once('close', resolve));
    daemon.kill();
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 3000))]);
    for (const ws of events.clients) ws.terminate();
    events.close(); laya.close(); snow.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const waitFor = async (fn) => {
    for (let n = 0; n < 200; n++) {
      if (await fn()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    const health = path.join(dir, 'health.json');
    throw new Error(`timeout ${errors} ${fs.existsSync(health) ? fs.readFileSync(health, 'utf8') : ''}`);
  };
  await waitFor(() => events.clients.size);

  const ws = [...events.clients][0];
  const mention = { post_type: 'message', message_type: 'group', self_id: 1, user_id: 2, group_id: 30001, message_id: 4,
    sender: { nickname: '张三' }, message: [{ type: 'at', data: { qq: '1' } }, { type: 'text', data: { text: '今天吃啥' } }] };
  ws.send(JSON.stringify(mention));
  ws.send(JSON.stringify(mention));
  await waitFor(() => fs.existsSync(path.join(dir, 'queue.jsonl')) &&
    fs.readFileSync(path.join(dir, 'queue.jsonl'), 'utf8').trim().split('\n').length === 1);

  const delivered = await run(['wait', '--timeout-ms', '4000'], { dir, env });
  assert.equal(delivered.code, 0, delivered.stderr);
  const entry = JSON.parse(delivered.stdout);
  assert.equal(entry.group_id, '30001');
  assert.equal(entry.reason, 'mention');
  assert.deepEqual(entry.new.map((m) => m.id), ['4']);
  assert.equal(entry.new[0].text, '今天吃啥');
  const again = await run(['wait', '--timeout-ms', '500'], { dir, env });
  assert.equal(again.code, 3, 'nothing new is delivered twice');

  const reply = await run(['send'], { dir, env, input: { group_id: '30001', text: '还没想好', key: 'k1' } });
  assert.equal(reply.code, 0, reply.stderr);
  assert.equal(JSON.parse(reply.stdout).status, 'sent');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].message, [{ type: 'text', data: { text: '还没想好' } }]);
  const duplicate = await run(['send'], { dir, env, input: { group_id: '30001', text: '还没想好', key: 'k1' } });
  assert.equal(JSON.parse(duplicate.stdout).duplicate, true);
  assert.equal(sent.length, 1, 'same key never sends twice');

  const quoted = await run(['send'], { dir, env, input: { group_id: '30001', text: '嗯', key: 'k2', reply_to: '4' } });
  assert.equal(quoted.code, 0, quoted.stderr);
  assert.deepEqual(sent[1].message[0], { type: 'reply', data: { id: '4' } });
  assert.equal(sent[1].message[1].type, 'text');
  assert.equal(exited, null, `daemon must stay up: ${errors}`);
});

test('online Laya governs wakes despite legacy limits; unavailable Laya falls back and mute still blocks', { timeout: 15000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snow-notices-'));
  const highGroup = 300001;
  const sent = [], lookedUp = [];
  const calls = [];
  const shadowProbe = { mode: 'shadow', prob: 0.1, threshold: 0.3, decision: 'silent' };
  const enforceProbe = { ...shadowProbe, mode: 'enforce' };
  let probe = shadowProbe;
  let fatigue = 'fresh', candidate = true, failJudge = false;
  let allShut = 0;
  fs.writeFileSync(path.join(dir, 'policy.json'), JSON.stringify({ globalHourLimit: 0, globalLowProbHourLimit: 0,
    lowProbability: 1, groupBanProbability: 0.2, cooldowns: { mention: 3_600_000, group_ban: 3_600_000 },
    groups: { '30003': { globalHourLimit: 10 } },
    private: { cooldownMs: 3_600_000, hourLimit: 0, ownerIds: ['5'] } }));
  const snow = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const args = JSON.parse(body);
    let data = {};
    if (req.url === '/get_login_info') data = { user_id: 1, nickname: '小星' };
    if (req.url === '/get_group_info') data = { group_all_shut: allShut };
    if (req.url === '/get_group_member_info') {
      lookedUp.push(args);
      data = { nickname: 'QQ昵称', card: '群管小陈', role: 'member' };
    }
    if (req.url === '/send_group_msg') { sent.push(args); data = { message_id: 900 + sent.length }; }
    res.end(JSON.stringify({ status: 'ok', retcode: 0, data }));
  });
  const events = new WebSocketServer({ server: snow });
  const laya = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    calls.push({ endpoint: req.url, ...request });
    if ((req.url === '/judge' && failJudge) || (req.url === '/fatigue' && fatigue == null)) {
      res.writeHead(503);
      return res.end();
    }
    if (req.url === '/fatigue') return res.end(JSON.stringify({ fatigue }));
    const decision = { topic: 'ordinary', sensitivity: 0, candidate };
    if (req.url === '/judge' && request.trigger === 'laya_candidate') {
      decision.judge_probe = probe;
      if (probe.mode === 'enforce' && candidate) Object.assign(decision, { candidate: false, reason: 'probe_filtered' });
    }
    res.end(JSON.stringify(decision));
  });
  const socket = path.join(dir, 'laya.sock');
  await new Promise((resolve) => laya.listen(socket, resolve));
  await new Promise((resolve) => snow.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${snow.address().port}/`;
  const env = { SNOWLUMA_HTTP_URL: base, SNOWLUMA_WS_URL: base.replace('http:', 'ws:'), LAYA_SOCKET: socket,
    WAKE_GATHER_MS: '100', WAKE_REVIEW_DELAY_MS: '250', WAKE_DISABLE_FRIEND_POLL: '1', LAYA_VIBE_GATE: '0' };
  const daemon = spawn(process.execPath, ['--import=data:text/javascript,Math.random=()=>0.9', 'scripts/wake.js', 'serve'], {
    cwd: root, env: { ...process.env, WAKE_DATA_DIR: dir, WAKE_RELAY_SOCKET: '', LAYA_TCP: '', ...env },
  });
  let errors = ''; daemon.stderr.on('data', (x) => errors += x);
  let stdout = '';
  daemon.stdout.on('data', (chunk) => { stdout += chunk; });
  t.after(async () => {
    if (daemon.exitCode === null && daemon.signalCode === null) {
      const closed = new Promise((resolve) => daemon.once('close', resolve));
      daemon.kill();
      await closed;
    }
    for (const ws of events.clients) ws.terminate();
    events.close(); laya.close(); snow.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (fn) => {
    for (let i = 0; i < 160; i++) { if (fn()) return; await delay(25); }
    throw new Error(`wait timed out: ${errors}`);
  };
  const state = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  const queue = () => fs.existsSync(path.join(dir, 'queue.jsonl'))
    ? fs.readFileSync(path.join(dir, 'queue.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) : [];
  const history = (chatId = highGroup) => loadChatHistory(dir, { chatId, chatType: 'group' }).filter((m) => m.notice_type);
  await until(() => events.clients.size && fs.existsSync(path.join(dir, 'state.json')));
  const ws = [...events.clients][0];
  const push = (event) => ws.send(JSON.stringify({ self_id: 1, group_id: highGroup, ...event }));
  const chat = (message_id, { group_id = highGroup, addressed = false, user_id = 2 } = {}) => push({ post_type: 'message',
    message_type: 'group', user_id, group_id, message_id, sender: { nickname: '小张', card: '群名片小张' },
    message: [...(addressed ? [{ type: 'at', data: { qq: '1' } }] : []), { type: 'text', data: { text: '刚说完一件事' } }] });
  const ban = (user_id, fields = {}) => ({ post_type: 'notice', notice_type: 'group_ban', sub_type: 'ban',
    user_id, operator_id: 3, duration: 600, time: Math.floor(Date.now() / 1000), ...fields });
  const send = async (key) => {
    const result = await run(['send'], { dir, env, input: { group_id: highGroup, text: '在', key } });
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  };

  chat(11);
  const first = ban(2);
  push(ban(2, { group_id: 30001 })); // no recent member activity
  push(first);
  push(first);
  await until(() => queue().length === 1 && history().length === 1 && history(30001).length === 1);
  assert.equal(queue()[0].reason, 'group_ban');
  assert.equal(queue()[0].group_id, String(highGroup));
  assert.equal(queue()[0].laya, undefined);
  assert.equal(queue()[0].new.at(-1).text, '群名片小张被群管小陈禁言 10分钟');
  assert.ok(calls.some((c) => c.endpoint === '/judge' && c.trigger === 'group_ban' && c.text.includes('禁言 10分钟')));
  assert.ok(calls.some((c) => c.endpoint === '/fatigue' && c.text.includes('禁言 10分钟')));
  push(ban(2, { duration: 240 }));
  await until(() => queue().length === 2); // another gray bar within the old 30-min/60-sec windows
  fatigue = 'winding_down';
  push(ban(2, { duration: 60 }));
  await until(() => state().lastSkip?.blocked === 'fatigue');
  candidate = false;
  push(ban(2, { duration: 90 }));
  await until(() => state().lastSkip?.blocked === 'laya_silent');
  push(ban(2, { sub_type: 'lift_ban', duration: 0 }));
  push({ ...ban(2), notice_type: 'group_recall', message_id: -717, operator_id: 2 });
  push({ ...ban(2), notice_type: 'group_decrease', sub_type: 'kick' });
  await until(() => history().length === 7);
  assert.equal(lookedUp.filter((r) => r.group_id === highGroup && r.user_id === 3).length, 1);
  assert.equal(queue().length, 2);

  chat(12, { addressed: true });
  push(ban(1));
  await until(() => state().groups[highGroup].mutedUntil > Date.now());
  assert.equal((await send('muted')).blocked, 'group_muted');
  chat(13, { addressed: true });
  await delay(200);
  assert.equal(queue().length, 2);
  assert.equal(sent.length, 0);
  push(ban(1, { sub_type: 'lift_ban', duration: 0 }));
  await until(() => state().groups[highGroup].mutedUntil === 0);
  assert.equal((await send('unmuted')).status, 'sent');

  // An unresolved personal target is also zero in the real SnowLuma decoder.
  push(ban(0));
  await until(() => history().some((m) => /身份未确认/.test(m.text)));
  assert.equal(state().groups[highGroup].wholeMute, false);
  allShut = -1;
  push(ban(0, { duration: 2 ** 31 - 1 }));
  await until(() => state().groups[highGroup].wholeMute && history().some((m) => /开启了全员禁言/.test(m.text)));
  chat(14, { addressed: true });
  assert.equal((await send('whole-muted')).blocked, 'whole_group_muted');
  assert.equal(queue().length, 2);
  push({ post_type: 'notice', notice_type: 'group_admin', sub_type: 'set', user_id: 1 });
  await until(() => state().groups[highGroup].botRole === 'admin');
  assert.equal((await send('admin-exempt')).status, 'sent');
  push({ post_type: 'notice', notice_type: 'group_admin', sub_type: 'unset', user_id: 1 });
  await until(() => state().groups[highGroup].botRole === 'member');
  allShut = 0;
  push(ban(0, { sub_type: 'lift_ban', duration: 0 }));
  await until(() => state().groups[highGroup].wholeMute === false && history().some((m) => /关闭了全员禁言/.test(m.text)));
  chat(15, { addressed: true });
  await until(() => queue().length === 3);
  assert.equal(queue()[2].reason, 'mention');
  assert.ok(queue()[2].new.some((m) => m.notice_type === 'group_ban'));
  assert.equal((await send('whole-unmuted')).status, 'sent');
  assert.equal(sent.length, 3);

  candidate = true;
  fatigue = 'tired';
  chat(16, { group_id: 30001 });
  await until(() => state().lastSkip?.reason === 'laya_candidate' && state().lastSkip?.blocked === 'fatigue');
  assert.equal(queue().length, 3);
  fatigue = 'fresh';
  chat(17, { group_id: 30001 });
  await until(() => queue().length === 4);
  assert.equal(queue()[3].reason, 'laya_candidate');
  assert.equal(queue()[3].laya.task, 'judge');
  assert.equal(queue()[3].laya.output.candidate, true);
  assert.deepEqual(queue()[3].laya.output.judge_probe, shadowProbe);
  assert.equal(queue()[3].fatigue, undefined);

  probe = enforceProbe;
  chat(18, { group_id: 10002 });
  await until(() => stdout.includes('"event":"wake-judge-probe-veto"'));
  const veto = stdout.split('\n').find((line) => line.includes('"event":"wake-judge-probe-veto"'));
  assert.deepEqual(JSON.parse(veto).judge_probe, enforceProbe);
  assert.equal(queue().length, 4);

  const dm = (message_id, user_id = 4, self = false) => push({
    post_type: self ? 'message_sent' : 'message', message_type: 'private', sub_type: 'friend',
    user_id: self ? 1 : user_id, target_id: user_id, message_id,
    message: [{ type: 'text', data: { text: '文件发给谁？' } }],
  });
  dm(21);
  await until(() => queue().length === 5);
  assert.ok(calls.some((call) => call.endpoint === '/judge' && call.trigger === 'private_message'));
  dm(22);
  await until(() => queue().length === 6);
  fatigue = 'tired';
  dm(23, 4, true);
  dm(24);
  dm(25, 4, true);
  dm(26);
  await until(() => state().lastSkip?.chat_type === 'private' && state().lastSkip?.blocked === 'fatigue');
  assert.equal(queue().length, 6);
  dm(27, 5);
  await until(() => queue().length === 7);
  assert.equal(queue()[6].is_owner, true);

  fatigue = null; // partial outage with /judge still available
  chat(28, { group_id: 30001, addressed: true });
  await until(() => state().lastSkip?.group_id === '30001' && state().lastSkip?.blocked === 'cooldown');
  chat(29, { group_id: 30002, addressed: true });
  await until(() => state().lastSkip?.group_id === '30002' && state().lastSkip?.blocked === 'global_hour_limit');
  const sharedTriggers = state().triggers.length;
  chat(35, { group_id: 30003, addressed: true });
  await until(() => queue().length === 8 && state().groups['30003']?.triggers?.length === 1);
  assert.equal(queue()[7].group_id, '30003');
  assert.equal(state().triggers.length, sharedTriggers);
  failJudge = true;
  dm(30, 6);
  await until(() => state().lastSkip?.user_id === '6' && state().lastSkip?.blocked === 'private_hour_limit');
  push(ban(2, { duration: 120 }));
  await until(() => state().lastSkip?.reason === 'group_ban' && state().lastSkip?.blocked === 'offline_no_proactive');
  assert.equal(queue().length, 8);
});

test('intervention can address third-party replies despite receipts, with fatigue and per-group cooldown', { timeout: 10_000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-intervene-'));
  const botId = 10001;
  const peerId = 10002;
  const responderId = 10003;
  const receiptId = 10004;
  const groupId = 20001;
  let fatigue = 'tired';
  let intervene = true;
  const calls = [];
  fs.writeFileSync(path.join(dir, 'policy.json'), JSON.stringify({
    botStyle: { enabled: true, mode: 'proactive_only', blockUsers: [String(responderId)] },
  }));
  const snow = http.createServer((req, res) => res.end(JSON.stringify({ status: 'ok', retcode: 0,
    data: req.url === '/get_login_info' ? { user_id: botId, nickname: 'ExampleBot' } : {} })));
  const events = new WebSocketServer({ server: snow });
  const laya = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ endpoint: req.url, ...JSON.parse(body) });
    if (req.url === '/fatigue' && fatigue == null) {
      res.writeHead(503);
      return res.end();
    }
    const result = req.url === '/fatigue' ? { fatigue }
      : req.url === '/intervene' ? { intervene, score: intervene ? 0.9 : 0.01, turn: intervene ? 2 : null }
      : req.url === '/address' ? { addressed: 'other' }
      : { topic: 'ordinary', sensitivity: 0, candidate: false };
    res.end(JSON.stringify(result));
  });
  const socket = path.join(dir, 'laya.sock');
  await new Promise((resolve) => laya.listen(socket, resolve));
  await new Promise((resolve) => snow.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${snow.address().port}/`;
  const daemon = spawn(process.execPath, ['scripts/wake.js', 'serve'], { cwd: root, env: { ...process.env,
    WAKE_DATA_DIR: dir, WAKE_RELAY_SOCKET: '', LAYA_TCP: '', LAYA_SOCKET: socket,
    SNOWLUMA_HTTP_URL: base, SNOWLUMA_WS_URL: base.replace('http:', 'ws:'),
    WAKE_GATHER_MS: '40', WAKE_REVIEW_DELAY_MS: '80', WAKE_DISABLE_FRIEND_POLL: '1', LAYA_VIBE_GATE: '0',
  } });
  daemon.stdout.resume();
  let errors = '';
  daemon.stderr.on('data', (chunk) => { errors += chunk; });
  t.after(async () => {
    if (daemon.exitCode === null && daemon.signalCode === null) {
      const closed = new Promise((resolve) => daemon.once('close', resolve));
      daemon.kill();
      await closed;
    }
    for (const ws of events.clients) ws.terminate();
    events.close();
    laya.close();
    snow.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const until = async (fn) => {
    for (let i = 0; i < 100; i++) {
      if (fn()) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail(`expected daemon state: ${errors}`);
  };
  const state = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  const queue = () => fs.existsSync(path.join(dir, 'queue.jsonl'))
    ? fs.readFileSync(path.join(dir, 'queue.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) : [];
  await until(() => events.clients.size);
  const ws = [...events.clients][0];
  const chat = (group_id, message_id, user_id, text, reply) => ws.send(JSON.stringify({
    self_id: botId, post_type: 'message', message_type: 'group', group_id, message_id, user_id,
    sender: { nickname: `访客${user_id}` }, message: [
      ...(reply ? [{ type: 'reply', data: { id: String(reply) } }] : []), { type: 'text', data: { text } },
    ],
  }));
  const receipt = '⏳ 系统服务重启中，消息已排队，恢复后自动处理。';
  const episode = (group, id) => {
    chat(group, id, peerId, '我今天真的很难过');
    chat(group, id + 1, responderId, '别在这里卖惨', id);
    chat(group, id + 2, receiptId, receipt);
  };

  episode(groupId, 900001);
  for (let id = 900101; id <= 900130; id++) chat(groupId, id, receiptId, receipt);
  await until(() => state().lastSkip?.reason === 'intervene' && state().lastSkip?.blocked === 'fatigue');
  assert.equal(queue().length, 0);
  const input = calls.find((call) => call.endpoint === '/intervene').text;
  assert.match(input, /群友2（回复群友1）：别在这里卖惨/u);
  assert.doesNotMatch(input, /重启|访客|1000[1-4]/u);
  assert.equal(state().groups[groupId].context.length, 2);

  fatigue = 'winding_down';
  chat(groupId, 900004, peerId, '我是真的很难过，刚才 ExampleBot 也知道', 900002);
  await until(() => queue().length === 1);
  const [wake] = queue();
  assert.equal(wake.reason, 'intervene');
  assert.equal(wake.new.at(-1).replyTo, '900002');
  assert.equal(wake.intervention.intervene, true);
  assert.equal(wake.trigger_at, wake.new.find((message) => message.id === '900002').at);
  assert.equal(wake.laya, undefined);
  assert.ok([...wake.context, ...wake.new].every((message) => message.text !== receipt));

  const interventionCalls = () => calls.filter((call) => call.endpoint === '/intervene').length;
  const afterWake = interventionCalls();
  chat(groupId, 900005, responderId, '你这也太矫情了', 900004);
  await until(() => calls.some((call) => call.endpoint === '/judge' && call.text.includes('矫情')));

  fatigue = null;
  episode(20002, 900011);
  await until(() => state().lastSkip?.group_id === '20002' && state().lastSkip?.blocked === 'offline_no_proactive');
  assert.equal(interventionCalls(), afterWake + 1, 'cooldown suppresses only the same group');

  intervene = false;
  fatigue = 'fresh';
  episode(20003, 900021);
  await until(() => interventionCalls() === afterWake + 2);
  chat(20004, 900031, peerId, '有谁知道图书馆几点关门吗');
  chat(20004, 900032, responderId, '晚上八点', 900031);
  await until(() => calls.some((call) => call.endpoint === '/judge' && call.text.includes('图书馆')));
  assert.equal(interventionCalls(), afterWake + 2);
  assert.equal(queue().length, 1);
});

test('name candidates are resolved by Laya before waking', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snow-wake-name-'));
  const snow = http.createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/get_login_info') return res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 1, nickname: 'Bot.小星控' } }));
    res.end(JSON.stringify({ status: 'ok', retcode: 0, data: {} }));
  });
  const events = new WebSocketServer({ server: snow });
  const laya = http.createServer((req, res) => {
    let body = ''; req.on('data', (x) => body += x);
    req.on('end', () => { res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(req.url === '/address' ? { addressed: 'other' } : { topic: 'ordinary', sensitivity: 0, candidate: false })); });
  });
  const layaSocket = path.join(dir, 'laya.sock');
  await new Promise((resolve) => laya.listen(layaSocket, resolve));
  await new Promise((resolve) => snow.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${snow.address().port}/`;
  const env = { SNOWLUMA_HTTP_URL: base, SNOWLUMA_WS_URL: base.replace('http:', 'ws:'), LAYA_SOCKET: layaSocket,
    WAKE_GATHER_MS: '50', WAKE_REVIEW_DELAY_MS: '50', WAKE_LOW_PROBABILITY: '0' };
  const daemon = spawn(process.execPath, ['scripts/wake.js', 'serve'], { cwd: root, env: { ...process.env, WAKE_DATA_DIR: dir, WAKE_RELAY_SOCKET: '', LAYA_TCP: '', ...env } });
  let errors = ''; daemon.stderr.on('data', (x) => errors += x);
  let exited = null; daemon.on('exit', (code) => { exited = code; });
  t.after(async () => {
    const closed = new Promise((resolve) => daemon.once('close', resolve));
    daemon.kill(); await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 3000))]);
    for (const ws of events.clients) ws.terminate();
    events.close(); laya.close(); snow.close(); fs.rmSync(dir, { recursive: true, force: true });
  });
  const waitFor = async (fn) => { for (let n = 0; n < 200; n++) { if (await fn()) return; await new Promise((r) => setTimeout(r, 50)); } throw new Error(`timeout ${errors}`); };
  await waitFor(() => events.clients.size);
  [...events.clients][0].send(JSON.stringify({ post_type: 'message', message_type: 'group', self_id: 1, user_id: 2,
    group_id: 30001, message_id: 5, sender: { nickname: '张三' }, message: [{ type: 'text', data: { text: '小星控在吗' } }] }));
  await new Promise((resolve) => setTimeout(resolve, 400));
  const q = path.join(dir, 'queue.jsonl');
  assert.equal(fs.existsSync(q), false, `talking about the name must not wake: ${fs.existsSync(q) ? fs.readFileSync(q, 'utf8') : ''}`);
});
