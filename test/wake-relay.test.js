import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');

test('the relay sends from the host so the container never holds the token', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snow-relay-'));
  const dataDir = path.join(dir, 'wake');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ groups: { '30001': { lastEventAt: Date.now(), context: [] } } }));
  const sent = [];
  const snow = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    res.setHeader('content-type', 'application/json');
    if (req.url === '/get_login_info') return res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 1, nickname: '小星控' } }));
    if (req.url === '/send_group_msg') { sent.push(JSON.parse(body)); return res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 42 } })); }
    res.end(JSON.stringify({ status: 'ok', retcode: 0, data: {} }));
  });
  await new Promise((resolve) => snow.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${snow.address().port}/`;
  const socketPath = path.join(dir, 'relay.sock');
  const child = spawn(process.execPath, ['scripts/wake-relay.js'], { cwd: root,
    env: { ...process.env, WAKE_DATA_DIR: dataDir, WAKE_RELAY_SOCKET: socketPath,
      SNOWLUMA_HTTP_URL: base, SNOWLUMA_WS_URL: base.replace('http:', 'ws:') } });
  let errors = ''; child.stderr.on('data', (x) => errors += x);
  t.after(async () => { const closed = new Promise((resolve) => child.once('close', resolve));
    child.kill(); await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 3000))]);
    snow.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const request = (method, route, body) => new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const req = http.request({ socketPath, path: route, method, headers: { 'content-type': 'application/json' } }, (res) => {
      let text = ''; res.on('data', (x) => text += x); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text || '{}') }));
    });
    req.on('error', reject); req.end(payload);
  });
  for (let n = 0; n < 100 && !fs.existsSync(socketPath); n++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(fs.existsSync(socketPath), `relay did not start: ${errors}`);

  const first = await request('POST', '/send', { group_id: '30001', text: '在的', key: 'k1' });
  assert.equal(first.status, 200);
  assert.equal(first.body.status, 'sent');
  assert.deepEqual(sent[0].message, [{ type: 'text', data: { text: '在的' } }]);
  const again = await request('POST', '/send', { group_id: '30001', text: '在的', key: 'k1' });
  assert.equal(again.body.duplicate, true);
  assert.equal(sent.length, 1);
  const invalid = await request('POST', '/send', { group_id: 'x', text: 'hi', key: 'k2' });
  assert.equal(invalid.status, 400);
  const stranger = await request('POST', '/send', { group_id: '99999999', text: 'hi', key: 'k3' });
  assert.equal(stranger.status, 403, 'unknown groups are never sent to');
  const status = await request('GET', '/status');
  assert.equal(status.body.botId, '1');
});
