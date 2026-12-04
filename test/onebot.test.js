import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { SnowLumaClient } from '../src/snowluma.js';

test('OneBot HTTP and event transport authenticate and identify the bot after connection', async (t) => {
  const headers = [];
  const bodies = [];
  const server = http.createServer(async (request, response) => {
    headers.push(request.headers.authorization);
    let body = '';
    for await (const part of request) body += part;
    bodies.push({ url: request.url, params: JSON.parse(body) });
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(request.url === '/get_login_info'
      ? { status: 'ok', retcode: 0, data: { user_id: 10, nickname: 'Bot.小星控' } }
      : { status: 'failed', retcode: 100, wording: 'test rejection' }));
  });
  const ws = new WebSocketServer({ server });
  ws.on('connection', (socket, request) => {
    headers.push(request.headers.authorization);
    socket.send(JSON.stringify({ post_type: 'message', self_id: 10, user_id: 20, message: [] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = new SnowLumaClient({ httpUrl: `http://127.0.0.1:${server.address().port}`, wsUrl: `ws://127.0.0.1:${server.address().port}`, tokenProvider: () => 'test-token' });
  client.on('error', () => {});
  t.after(() => { client.close(); for (const socket of ws.clients) socket.terminate(); ws.close(); server.close(); });
  const message = once(client, 'message');
  await client.start();
  assert.equal((await message)[0].user_id, 20);
  assert.equal(client.botId, '10');
  await client.loadIdentity();
  await client.loadIdentity();
  assert.equal(client.botNickname, 'Bot.小星控');
  assert.equal(bodies.filter((body) => body.url === '/get_login_info').length, 1);
  await assert.rejects(client.call('send_group_msg', { group_id: 20 }), /test rejection/);
  assert.ok(headers.every((value) => value === 'Bearer test-token'));
  assert.deepEqual(bodies.at(-1), { url: '/send_group_msg', params: { group_id: 20 } });
});
