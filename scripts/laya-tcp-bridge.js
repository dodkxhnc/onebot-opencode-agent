import http from 'node:http';
import path from 'node:path';

// Exposes the local Laya Unix socket over a loopback or container-bridge TCP address.
const socketPath = process.env.LAYA_SOCKET || path.resolve('data/laya/run/laya.sock');
const host = process.env.LAYA_BRIDGE_HOST || '127.0.0.1';
const port = Number(process.env.LAYA_BRIDGE_PORT || 18790);
const allowed = new Set(['/judge', '/fatigue', '/address', '/friend', '/bot-style', '/ai-vibe', '/intervene', '/health']);

http.createServer((req, res) => {
  if (!allowed.has(req.url)) { res.writeHead(403); res.end('Route denied'); return; }
  const upstream = http.request({
    socketPath,
    method: req.method,
    path: req.url,
    headers: { ...req.headers, host: 'localhost' },
  }, (response) => {
    res.writeHead(response.statusCode, response.headers);
    response.pipe(res);
  });
  upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}).listen(port, host, () => console.log(JSON.stringify({ event: 'laya-bridge-ready', host, port })));
