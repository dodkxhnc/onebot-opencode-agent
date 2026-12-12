import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { WebSocketServer } from 'ws';

const root = path.resolve(import.meta.dirname, '..');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

test('a wake carries the image bytes so the agent can actually look at them', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snow-wake-img-'));
  const snow = http.createServer(async (req, res) => {
    if (req.url === '/img.png') { res.setHeader('content-type', 'image/png'); return res.end(PNG); }
    res.setHeader('content-type', 'application/json');
    if (req.url === '/get_login_info') return res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 1, nickname: 'Bot.小星控' } }));
    res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { messages: [] } }));
  });
  const events = new WebSocketServer({ server: snow });
  const laya = http.createServer((req, res) => {
    req.resume(); res.setHeader('content-type', 'application/json');
    if (req.url === '/fatigue') return res.end(JSON.stringify({ fatigue: 'fresh' }));
    res.end(JSON.stringify(req.url === '/address' ? { addressed: 'bot' } : { topic: 'ordinary', sensitivity: 0, candidate: false }));
  });
  const layaSocket = path.join(dir, 'laya.sock');
  await new Promise((resolve) => laya.listen(layaSocket, resolve));
  await new Promise((resolve) => snow.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${snow.address().port}/`;
  const env = { SNOWLUMA_HTTP_URL: base, SNOWLUMA_WS_URL: base.replace('http:', 'ws:'), LAYA_SOCKET: layaSocket,
    WAKE_GATHER_MS: '50', WAKE_REVIEW_DELAY_MS: '50' };
  const daemon = spawn(process.execPath, ['scripts/wake.js', 'serve'], { cwd: root,
    env: { ...process.env, WAKE_DATA_DIR: dir, WAKE_RELAY_SOCKET: '', LAYA_TCP: '', ...env } });
  let errors = ''; daemon.stderr.on('data', (x) => errors += x);
  t.after(async () => {
    const closed = new Promise((resolve) => daemon.once('close', resolve));
    daemon.kill();
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 3000))]);
    for (const ws of events.clients) ws.terminate();
    events.close(); laya.close(); snow.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const waitFor = async (fn) => {
    for (let n = 0; n < 200; n++) { if (await fn()) return; await new Promise((r) => setTimeout(r, 50)); }
    throw new Error(`timeout ${errors}`);
  };
  await waitFor(() => events.clients.size);

  const ws = [...events.clients][0];
  ws.send(JSON.stringify({ post_type: 'message', message_type: 'group', self_id: 1, user_id: 2, group_id: 30001,
    message_id: 7, sender: { nickname: '纸杯' },
    message: [{ type: 'at', data: { qq: '1' } }, { type: 'text', data: { text: '这图怎么样' } },
      { type: 'image', data: { url: `${base}img.png`, file: 'x.png', summary: '[图片]' } },
      { type: 'image', data: { url: `${base}missing.png`, file: 'y.png' } }] }));

  const queueFile = path.join(dir, 'queue.jsonl');
  await waitFor(() => fs.existsSync(queueFile) && fs.readFileSync(queueFile, 'utf8').includes('\n'));
  const entry = JSON.parse(fs.readFileSync(queueFile, 'utf8').trim().split('\n')[0]);
  const images = entry.new[0].images;
  assert.equal(images.length, 2, errors);
  assert.equal(images[0].mime, 'image/png');
  assert.equal(images[0].summary, '[图片]');
  assert.deepEqual(fs.readFileSync(images[0].path), PNG);
  assert.ok(images[0].path.startsWith(path.join(dir, 'images')), 'images live under the wake data dir');
  assert.match(images[1].error, /HTTP 404|not an image/, 'a broken image is reported, not fatal');
  assert.equal(entry.reason, 'mention');
});

test('ambient chatter never downloads images; only direct address does', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snow-wake-ambient-'));
  let fetched = 0;
  const snow = http.createServer(async (req, res) => {
    if (req.url.startsWith('/img')) { fetched++; res.setHeader('content-type', 'image/png'); return res.end(PNG); }
    res.setHeader('content-type', 'application/json');
    if (req.url === '/get_login_info') return res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 1, nickname: 'Bot.小星控' } }));
    res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { messages: [] } }));
  });
  const events = new WebSocketServer({ server: snow });
  const laya = http.createServer((req, res) => {
    req.resume(); res.setHeader('content-type', 'application/json');
    if (req.url === '/fatigue') return res.end(JSON.stringify({ fatigue: 'fresh' }));
    res.end(JSON.stringify(req.url === '/address' ? { addressed: 'other' } : { topic: 'ordinary', sensitivity: 0, candidate: true }));
  });
  const layaSocket = path.join(dir, 'laya.sock');
  await new Promise((resolve) => laya.listen(layaSocket, resolve));
  await new Promise((resolve) => snow.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${snow.address().port}/`;
  const env = { SNOWLUMA_HTTP_URL: base, SNOWLUMA_WS_URL: base.replace('http:', 'ws:'), LAYA_SOCKET: layaSocket,
    WAKE_GATHER_MS: '50', WAKE_REVIEW_DELAY_MS: '50', WAKE_LOW_PROBABILITY: '0' };
  const daemon = spawn(process.execPath, ['scripts/wake.js', 'serve'], { cwd: root,
    env: { ...process.env, WAKE_DATA_DIR: dir, WAKE_RELAY_SOCKET: '', LAYA_TCP: '', ...env } });
  let errors = ''; daemon.stderr.on('data', (x) => errors += x);
  t.after(async () => {
    const closed = new Promise((resolve) => daemon.once('close', resolve));
    daemon.kill();
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 3000))]);
    for (const ws of events.clients) ws.terminate();
    events.close(); laya.close(); snow.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const waitFor = async (fn) => {
    for (let n = 0; n < 200; n++) { if (await fn()) return; await new Promise((r) => setTimeout(r, 50)); }
    throw new Error(`timeout ${errors}`);
  };
  await waitFor(() => events.clients.size);

  const ws = [...events.clients][0];
  ws.send(JSON.stringify({ post_type: 'message', message_type: 'group', self_id: 1, user_id: 2, group_id: 30002,
    message_id: 9, sender: { nickname: '路人' },
    message: [{ type: 'text', data: { text: '大家看这张图怎么样' } },
      { type: 'image', data: { url: `${base}img-ambient.png`, file: 'z.png' } }] }));

  const queueFile = path.join(dir, 'queue.jsonl');
  await waitFor(() => fs.existsSync(queueFile) && fs.readFileSync(queueFile, 'utf8').includes('\n'));
  const entry = JSON.parse(fs.readFileSync(queueFile, 'utf8').trim().split('\n')[0]);
  assert.equal(entry.reason, 'laya_candidate');
  assert.equal(entry.new[0].images, undefined, 'ambient wake must not carry images');
  assert.equal(fetched, 0, 'ambient wake must not download anything');
  assert.equal(fs.existsSync(path.join(dir, 'images')), false);
});
