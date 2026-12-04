import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import { readOpenCodeProviderByName } from '../src/config.js';

// Narrow allow-listed model proxy so a sandboxed container never holds raw API keys
// or requires global proxy environment variables.
function resolveProvider() {
  if (process.env.UPSTREAM_BASE_URL && process.env.UPSTREAM_API_KEY) {
    return {
      baseUrl: process.env.UPSTREAM_BASE_URL,
      apiKey: process.env.UPSTREAM_API_KEY,
    };
  }
  if (process.env.SANDBOX_PROVIDER) {
    return readOpenCodeProviderByName(process.env.SANDBOX_PROVIDER);
  }
  return undefined;
}

const provider = resolveProvider();
if (!provider) {
  throw new Error('Configure UPSTREAM_BASE_URL + UPSTREAM_API_KEY, or SANDBOX_PROVIDER in OpenCode config');
}
const upstream = new URL(`${provider.baseUrl.replace(/\/$/, '')}/`);
const proxyUrlRaw = process.env.SANDBOX_UPSTREAM_PROXY || process.env.https_proxy || process.env.HTTPS_PROXY || '';
const proxyUrl = proxyUrlRaw && proxyUrlRaw !== 'none' ? new URL(proxyUrlRaw) : null;
const allowed = new Set(['/v1/responses', '/v1/chat/completions', '/v1/models']);
const MAX_BODY_BYTES = 32 * 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendUpstream(target, req, body, onResponse, onError) {
  const headers = {
    ...req.headers,
    host: upstream.host,
    authorization: `Bearer ${provider.apiKey}`,
    connection: 'close',
    'accept-encoding': 'identity',
  };
  delete headers['proxy-connection'];
  delete headers['transfer-encoding'];
  if (body.length > 0) headers['content-length'] = String(body.length);

  if (!proxyUrl || target.protocol !== 'https:') {
    const send = target.protocol === 'https:' ? https.request : http.request;
    const proxy = send(target, { method: req.method, headers, timeout: 180000 }, onResponse);
    proxy.on('timeout', () => proxy.destroy(new Error('Upstream timeout')));
    proxy.on('error', onError);
    proxy.end(body);
    return () => proxy.destroy();
  }

  let settled = false;
  let activeReq = null;
  const fail = (err) => {
    if (settled) return;
    settled = true;
    onError(err);
  };

  const targetPort = Number(target.port) || 443;
  const connectReq = http.request({
    host: proxyUrl.hostname,
    port: Number(proxyUrl.port) || 80,
    method: 'CONNECT',
    path: `${target.hostname}:${targetPort}`,
    headers: { host: `${target.hostname}:${targetPort}` },
    timeout: 15000,
  });

  connectReq.on('connect', (connectRes, socket) => {
    if (connectRes.statusCode !== 200) {
      socket.destroy();
      return fail(new Error(`Proxy CONNECT failed: HTTP ${connectRes.statusCode}`));
    }
    activeReq = https.request({
      socket,
      servername: target.hostname,
      host: target.hostname,
      port: targetPort,
      path: `${target.pathname}${target.search}`,
      method: req.method,
      headers,
      agent: false,
      timeout: 180000,
    }, (response) => {
      settled = true;
      onResponse(response);
    });
    activeReq.on('timeout', () => activeReq.destroy(new Error('Upstream timeout')));
    activeReq.on('error', fail);
    activeReq.end(body);
  });

  connectReq.on('timeout', () => connectReq.destroy(new Error('Proxy CONNECT timeout')));
  connectReq.on('error', fail);
  connectReq.end();

  return () => {
    connectReq.destroy();
    activeReq?.destroy();
  };
}

const server = http.createServer(async (req, res) => {
  if (!allowed.has(req.url) || !['GET', 'POST'].includes(req.method)) {
    res.writeHead(403); res.end('Route denied'); return;
  }
  let body;
  try {
    body = await readBody(req);
  } catch (err) {
    res.writeHead(400); res.end(err.message); return;
  }
  const target = new URL(req.url.replace(/^\/v1\//, ''), upstream);
  const abort = sendUpstream(
    target,
    req,
    body,
    (response) => {
      res.writeHead(response.statusCode, {
        'content-type': response.headers['content-type'] || 'application/json',
        'cache-control': 'no-store',
      });
      response.pipe(res);
    },
    (err) => {
      console.error(JSON.stringify({ event: 'proxy-error', provider: process.env.SANDBOX_PROVIDER || 'env', error: err?.message }));
      if (!res.headersSent) res.writeHead(502);
      res.end();
    },
  );
  res.on('close', () => { if (!res.writableEnded) abort(); });
});

const socket = process.env.SANDBOX_MODEL_SOCKET;
if (socket) {
  if (fs.existsSync(socket)) fs.unlinkSync(socket);
  server.listen(socket, () => { fs.chmodSync(socket, 0o600); });
} else {
  const host = process.env.SANDBOX_MODEL_HOST || '127.0.0.1';
  const port = Number(process.env.SANDBOX_MODEL_PORT || 18789);
  server.listen(port, host, () => console.log(JSON.stringify({ event: 'model-proxy-ready', host, port })));
}
