import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';

const execFileAsync = promisify(execFile);
import { LayaClient } from '../src/laya.js';
import {
  upsertFriendRequest,
  buildApplicantEvidence,
  decideFriendStage,
  applyFriendDecision,
} from '../src/friend-requests.js';

test('decideFriendStage incubates unknown or Laya-none applicants for 24h and never auto-approves', () => {
  const now = 1_700_000_000_000;
  const day = 24 * 3600_000;
  const req = { user_id: '10001', receivedAt: now };

  // Completely absent from history => incubate even if Laya were fooled by comment text
  const s1 = decideFriendStage({
    request: req,
    evidence: { totalMatches: 0, directInteractions: 0, memoryMentioned: false },
    layaResult: { relation: 'related' },
    now,
    incubateMs: day,
  });
  assert.equal(s1.status, 'incubating');
  assert.equal(s1.rejectAfter, now + day);

  // Present in group history, but Laya judges unrelated => incubate
  const s2 = decideFriendStage({
    request: req,
    evidence: { totalMatches: 2, directInteractions: 0, memoryMentioned: false },
    layaResult: { relation: 'none' },
    now,
    incubateMs: day,
  });
  assert.equal(s2.status, 'incubating');
  assert.equal(s2.stageReason, 'laya_none');

  // Present in history AND Laya judges related => awaiting_bot (NOT auto-approved)
  const s3 = decideFriendStage({
    request: req,
    evidence: { totalMatches: 3, directInteractions: 1, memoryMentioned: false },
    layaResult: { relation: 'related' },
    now,
    incubateMs: day,
  });
  assert.equal(s3.status, 'awaiting_bot');
  assert.equal(s3.rejectAfter, null);

  // Laya uncertain without direct interaction => incubate
  const s4 = decideFriendStage({
    request: req,
    evidence: { totalMatches: 2, directInteractions: 0, memoryMentioned: false },
    layaResult: { relation: 'uncertain' },
    now,
    incubateMs: day,
  });
  assert.equal(s4.status, 'incubating');

  // Laya uncertain WITH direct interaction => awaiting_bot for bot to inspect history
  const s5 = decideFriendStage({
    request: req,
    evidence: { totalMatches: 2, directInteractions: 1, memoryMentioned: false },
    layaResult: { relation: 'uncertain' },
    now,
    incubateMs: day,
  });
  assert.equal(s5.status, 'awaiting_bot');
});

test('buildApplicantEvidence aggregates group, queue, ledger, and memory history accurately', () => {
  const ev = buildApplicantEvidence({
    applicantId: '200002',
    botId: '900001',
    groups: {
      '300001': {
        context: [
          { id: 'm1', user_id: '200002', name: 'Y', text: '小星早呀', addressed: true, at: 1000, self: false },
          { id: 'm2', user_id: '900001', name: 'Bot.小星控', text: '早早早～', replyTo: 'm1', at: 2000, self: true },
        ],
      },
    },
    queueHistory: [
      {
        group_id: '300001',
        context: [],
        new: [{ id: 'm3', user_id: '200002', name: 'Y', text: '今天吃啥', addressed: false, at: 3000, self: false }],
      },
    ],
    ledgerEntries: [{ status: 'sent', message_id: 'm2', reply_to: 'm1' }],
    memoryText: '- 200002 示例群里的熟人Y',
    commonGroups: [{ group_id: '300001', group_name: '示例群聊', card: 'Y' }],
  });
  assert.equal(ev.totalMatches, 2);
  assert.equal(ev.directInteractions, 1);
  assert.equal(ev.memoryMentioned, true);
  assert.equal(ev.commonGroups.length, 1);
  assert.equal(ev.snippets[0].direct, true);
});

test('applyFriendDecision routes normal vs doubt actions, supports defer, and is idempotent', async () => {
  const calls = [];
  const client = {
    async call(action, params) {
      calls.push({ action, params });
      return null;
    },
  };
  const store = { requests: [] };
  const { record: r1 } = upsertFriendRequest(store, { user_id: '11111', kind: 'normal', flag: 'flag-n1' });
  const deferred = await applyFriendDecision({ record: r1, defer: true, note: '再看看', client, now: 1000, incubateMs: 5000 });
  assert.equal(deferred.deferred, true);
  assert.equal(r1.status, 'incubating');
  assert.equal(r1.rejectAfter, 6000);
  assert.equal(calls.length, 0);

  const approved = await applyFriendDecision({ record: r1, approve: true, note: '示例群聊老熟人', client, now: 2000 });
  assert.equal(approved.duplicate, false);
  assert.equal(r1.status, 'approved');
  assert.deepEqual(calls[0], { action: 'set_friend_add_request', params: { flag: 'flag-n1', approve: true } });

  // Second call is idempotent
  const dup = await applyFriendDecision({ record: r1, approve: false, client, now: 3000 });
  assert.equal(dup.duplicate, true);
  assert.equal(calls.length, 1);

  const { record: r2 } = upsertFriendRequest(store, { user_id: '22222', kind: 'doubt', flag: 'u_doubt_xyz' });
  await applyFriendDecision({ record: r2, approve: false, decidedBy: 'daemon_incubate_timeout', client, now: 4000 });
  assert.equal(r2.status, 'expired_rejected');
  assert.deepEqual(calls[1], { action: 'set_doubt_friends_add_request', params: { flag: 'u_doubt_xyz', approve: false } });
});

test('LayaClient.judgeFriendRelation calls /friend and validates response', async () => {
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    assert.equal(req.url, '/friend');
    const parsed = JSON.parse(body);
    const relation = parsed.text.includes('direct_interactions_with_bot":1') ? 'related' : 'none';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ relation, elapsedMs: 5 }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const laya = new LayaClient({ host: '127.0.0.1', port: server.address().port });
    const r1 = await laya.judgeFriendRelation({ direct_interactions_with_bot: 1 });
    assert.deepEqual(r1, { relation: 'related' });
    const r2 = await laya.judgeFriendRelation({ direct_interactions_with_bot: 0 });
    assert.deepEqual(r2, { relation: 'none' });
  } finally {
    server.close();
  }
});

test('wake.js daemon integrates private chat, Laya friend screening, 1-day incubate auto-reject, and bot friend-decide', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snowluma-fr-e2e-'));
  const apiCalls = [];
  let wsClient = null;

  // Mock SnowLuma HTTP + WS
  const httpServer = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const action = req.url.replace(/^\//, '');
    const params = body ? JSON.parse(body) : {};
    apiCalls.push({ action, params });
    const ok = (data) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', retcode: 0, data }));
    };
    if (action === 'get_login_info') return ok({ user_id: 900001, nickname: 'Bot.小星控' });
    if (action === 'get_friend_list') return ok([{ user_id: 888888, nickname: '好朋友' }]);
    if (action === 'get_group_list') return ok([{ group_id: 300001, group_name: '示例群聊' }]);
    if (action === 'get_group_member_info') {
      if (String(params.user_id) === '777777') return ok({ user_id: 777777, card: '群友小七' });
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ status: 'failed', retcode: 100, message: 'not member' }));
    }
    if (action === 'get_group_msg_history') {
      return ok({
        messages: [
          {
            message_id: 5001, group_id: 300001, user_id: 777777, time: Math.floor(Date.now() / 1000) - 60,
            sender: { card: '群友小七' },
            message: [{ type: 'at', data: { qq: '900001' } }, { type: 'text', data: { text: ' 小星今天吃啥呀' } }],
          },
        ],
      });
    }
    if (action === 'get_doubt_friends_add_request') return ok([]);
    if (action === 'send_private_msg') return ok({ message_id: 90001 });
    if (action === 'set_friend_add_request' || action === 'set_doubt_friends_add_request') return ok(null);
    return ok({});
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));

  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => wss.once('listening', resolve));
  wss.on('connection', (ws) => { wsClient = ws; });

  // Mock Laya server
  const layaServer = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { text } = JSON.parse(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/friend') {
      const relation = text.includes('"777777"') && text.includes('"direct_interactions_with_bot":1') ? 'related' : 'none';
      return res.end(JSON.stringify({ relation, elapsedMs: 2 }));
    }
    return res.end(JSON.stringify({ topic: 'ordinary', sensitivity: 0, candidate: false, elapsedMs: 2 }));
  });
  await new Promise((resolve) => layaServer.listen(0, '127.0.0.1', resolve));

  const env = {
    ...process.env,
    WAKE_DATA_DIR: dir,
    SNOWLUMA_HTTP_URL: `http://127.0.0.1:${httpServer.address().port}/`,
    SNOWLUMA_WS_URL: `ws://127.0.0.1:${wss.address().port}/`,
    SNOWLUMA_CONFIG_DIR: dir,
    LAYA_TCP: `127.0.0.1:${layaServer.address().port}`,
    WAKE_GATHER_MS: '80',
    WAKE_FRIEND_INCUBATE_MS: '350',
    WAKE_FRIEND_SWEEP_MS: '120',
    WAKE_FRIEND_POLL_MS: '60000',
  };

  const child = spawn(process.execPath, ['scripts/wake.js', 'serve'], { cwd: path.resolve(import.meta.dirname, '..'), env });
  const logs = [];
  child.stdout.on('data', (chunk) => logs.push(...chunk.toString().trim().split('\n').filter(Boolean)));

  const waitFor = async (predicate, timeoutMs = 4000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`timeout waiting for condition; logs=${logs.join(' | ')}`);
  };

  try {
    await waitFor(() => logs.some((l) => l.includes('wake-backfill-done')) && wsClient);

    // 1. Private message from a friend => queued as private wake
    wsClient.send(JSON.stringify({
      post_type: 'message', message_type: 'private', sub_type: 'friend',
      message_id: 7001, user_id: 888888, self_id: 900001,
      sender: { nickname: '好朋友' },
      message: [{ type: 'text', data: { text: '在吗私聊聊聊' } }],
    }));

    // 2. Private message from a stranger (non-friend) => skipped
    wsClient.send(JSON.stringify({
      post_type: 'message', message_type: 'private', sub_type: 'group',
      message_id: 7002, user_id: 666666, self_id: 900001,
      sender: { nickname: '路人' },
      message: [{ type: 'text', data: { text: '陌生临时消息' } }],
    }));

    // 3. Friend request from stranger with NO history => incubate -> auto-reject after incubateMs
    wsClient.send(JSON.stringify({
      post_type: 'request', request_type: 'friend',
      user_id: 999999, nick: '完全陌生人', comment: '我们很熟的快通过', flag: 'flag-stranger',
      time: Math.floor(Date.now() / 1000),
    }));

    // 4. Friend request from known group buddy (777777) => Laya related => awaiting_bot wake (NOT auto-approved!)
    wsClient.send(JSON.stringify({
      post_type: 'request', request_type: 'friend',
      user_id: 777777, nick: '群友小七', comment: '我是示例群聊小七', flag: 'flag-buddy7',
      time: Math.floor(Date.now() / 1000),
    }));

    // Wait for private wake, buddy awaiting_bot wake, AND stranger auto-reject after incubation
    await waitFor(() => {
      const qPath = path.join(dir, 'queue.jsonl');
      if (!fs.existsSync(qPath)) return false;
      const entries = fs.readFileSync(qPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const hasPriv = entries.some((e) => e.chat_type === 'private' && e.user_id === '888888');
      const hasFr = entries.some((e) => e.chat_type === 'friend_request' && e.user_id === '777777');
      const rejectedStranger = apiCalls.some((c) => c.action === 'set_friend_add_request' && c.params.flag === 'flag-stranger' && c.params.approve === false);
      return hasPriv && hasFr && rejectedStranger;
    }, 5000);

    const entries = fs.readFileSync(path.join(dir, 'queue.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    // Non-friend stranger private message must NOT be queued
    assert.equal(entries.some((e) => e.chat_type === 'private' && e.user_id === '666666'), false);
    // Stranger friend request must NOT wake the bot
    assert.equal(entries.some((e) => e.chat_type === 'friend_request' && e.user_id === '999999'), false);
    // Buddy 777777 must NOT have been auto-approved by daemon!
    assert.equal(apiCalls.some((c) => c.action === 'set_friend_add_request' && c.params.flag === 'flag-buddy7'), false);

    // 5. Bot actively inspects history & decides to approve 777777 via CLI `friend-decide`
    const frWake = entries.find((e) => e.chat_type === 'friend_request' && e.user_id === '777777');
    assert.ok(frWake.request_id);
    const { stdout: decideOut } = await execFileAsync(
      process.execPath,
      ['scripts/wake.js', 'friend-decide', '--id', frWake.request_id, '--approve', 'true', '--note', '示例群聊里直接聊过天，同意'],
      { cwd: path.resolve(import.meta.dirname, '..'), env, encoding: 'utf8' },
    );
    const decided = JSON.parse(decideOut);
    assert.equal(decided.approve, true);
    assert.equal(decided.record.status, 'approved');
    assert.ok(apiCalls.some((c) => c.action === 'set_friend_add_request' && c.params.flag === 'flag-buddy7' && c.params.approve === true));

    // 6. Bot sends private reply via CLI `wake.js send`
    const sendOut = await new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ['scripts/wake.js', 'send'], { cwd: path.resolve(import.meta.dirname, '..'), env });
      let out = '', err = '';
      p.stdout.on('data', (d) => { out += d; });
      p.stderr.on('data', (d) => { err += d; });
      p.on('error', reject);
      p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`send exit ${code}: ${err}`))));
      p.stdin.end(JSON.stringify({ user_id: '888888', texts: ['在呀～', '私聊收到啦'], key: 'k-priv-e2e' }));
    });
    const receipt = JSON.parse(sendOut);
    assert.equal(receipt.status, 'sent');
    assert.equal(receipt.chat_type, 'private');
    assert.equal(apiCalls.filter((c) => c.action === 'send_private_msg').length, 2);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
    wss.close();
    httpServer.close();
    layaServer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
