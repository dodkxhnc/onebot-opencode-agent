import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { WebSocketServer } from 'ws';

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
  const waitFor = async (fn) => { for (let n = 0; n < 200; n++) { if (await fn()) return; await new Promise((r) => setTimeout(r, 50)); } throw new Error(`timeout ${errors}`); };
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
