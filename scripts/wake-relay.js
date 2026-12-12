import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { SnowLumaClient } from '../src/snowluma.js';
import { resolveOneBotConfig } from '../src/config.js';
import { sendGroupText, validateOutgoing } from '../src/outbox.js';
import { persistedGroupMuteBlock } from '../src/group-notices.js';

// Host-only relay: an isolated agent container never sees the OneBot token or host network.
const root = path.resolve(import.meta.dirname, '..');
const dataDir = path.resolve(process.env.WAKE_DATA_DIR || path.join(root, 'data/wake'));
const socketPath = process.env.WAKE_RELAY_SOCKET || path.join(dataDir, 'relay.sock');
const ledgerFile = path.join(dataDir, 'ledger.jsonl');
const stateFile = path.join(dataDir, 'state.json');
const queueFile = path.join(dataDir, 'queue.jsonl');
const deliveredFile = path.join(dataDir, 'delivered.json');

const client = new SnowLumaClient(resolveOneBotConfig());
client.on('error', (error) => console.error(JSON.stringify({ event: 'relay-snow-error', error: error.message })));

function queueEntries() {
  let text = '';
  try { text = fs.readFileSync(queueFile, 'utf8'); } catch { return []; }
  const values = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { values.push(JSON.parse(line)); } catch { /* partial line */ }
  }
  return values;
}

// Never send to an arbitrary group or user id: only targets the daemon has seen recently.
function allowedTarget({ chatType, groupId, userId }) {
  if (process.env.WAKE_RELAY_ALLOW_ANY === '1') return true;
  try {
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (chatType === 'private') {
      const chat = state.privates?.[userId];
      if (!chat) return false;
      return Date.now() - (chat.lastEventAt || 0) < 6 * 3600_000;
    }
    const group = state.groups?.[groupId];
    if (!group) return false;
    return Date.now() - (group.lastEventAt || 0) < 6 * 3600_000;
  } catch { return false; }
}

const server = http.createServer(async (req, res) => {
  const reply = (status, value) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value));
  };
  let body = '';
  try {
    for await (const chunk of req) { body += chunk; if (body.length > 16000) throw new Error('Too large'); }
    if (req.method === 'GET' && req.url === '/status') {
      return reply(200, { connected: client.connected, botId: client.botId, nickname: client.botNickname });
    }
    if (req.method === 'GET' && req.url === '/peek') {
      let delivered = { n: 0 };
      try { delivered = JSON.parse(fs.readFileSync(deliveredFile, 'utf8')); } catch { /* none */ }
      return reply(200, queueEntries().filter((entry) => entry.n > (delivered.n || 0)));
    }
    if (req.method === 'POST' && req.url === '/send') {
      const input = JSON.parse(body || '{}');
      const target = validateOutgoing(input);
      if (!allowedTarget(target)) {
        return reply(403, { error: target.chatType === 'private' ? 'User is not in the active wake state' : 'Group is not in the active wake state' });
      }
      const receipt = await sendGroupText(input, { client, ledgerFile, groupBlock: (groupId) => persistedGroupMuteBlock(stateFile, groupId) });
      return reply(200, receipt);
    }
    return reply(404, { error: 'Unknown command' });
  } catch (error) {
    return reply(400, { error: error.message });
  }
});

fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o755 });
try { fs.unlinkSync(socketPath); } catch { /* none */ }
server.listen(socketPath, () => {
  fs.chmodSync(socketPath, 0o660);
  try { fs.chownSync(socketPath, 0, 1000); } catch { /* group is best-effort */ }
  console.log(JSON.stringify({ event: 'wake-relay-ready', socketPath }));
});

await client.start();
function stop() { client.close(); server.close(); try { fs.unlinkSync(socketPath); } catch { /* gone */ } process.exit(0); }
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
