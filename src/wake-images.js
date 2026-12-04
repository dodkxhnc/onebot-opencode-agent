import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

const MAX_IMAGES_PER_WAKE = 3;
const MAX_BYTES = 6 * 1024 * 1024;
const TIMEOUT_MS = 10_000;
const DEFAULT_IMAGE_PROXY = '';

// QQ delivers images as a signed CDN url, not as bytes; everything downstream is text.
export function imageSegments(event) {
  if (!Array.isArray(event?.message)) return [];
  return event.message
    .filter((segment) => segment?.type === 'image' && segment.data?.url)
    .map((segment) => ({
      url: String(segment.data.url),
      file: String(segment.data.file || ''),
      summary: String(segment.data.summary || ''),
    }))
    .slice(0, MAX_IMAGES_PER_WAKE);
}

export function sniffImage(bytes) {
  if (!bytes || bytes.length < 12) return null;
  const head = Buffer.from(bytes.subarray(0, 12));
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (head[0] === 0x89 && head.toString('latin1', 1, 4) === 'PNG') return { mime: 'image/png', ext: 'png' };
  if (head.toString('latin1', 0, 4) === 'GIF8') return { mime: 'image/gif', ext: 'gif' };
  if (head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
  return null;
}

function downloadViaProxy(urlStr, { proxyUrl, maxBytes, timeoutMs, redirects = 3 }) {
  return new Promise((resolve, reject) => {
    const target = new URL(urlStr);
    const proxy = new URL(proxyUrl);
    let settled = false;
    let connectReq = null;
    let activeReq = null;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        connectReq?.destroy();
        activeReq?.destroy();
        reject(err);
      } else {
        resolve(val);
      }
    };
    const timer = setTimeout(() => done(new Error('image download timeout')), timeoutMs);

    const handleResponse = (res) => {
      const code = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location && redirects > 0) {
        res.resume();
        const nextUrl = new URL(res.headers.location, target).toString();
        clearTimeout(timer);
        settled = true;
        downloadViaProxy(nextUrl, { proxyUrl, maxBytes, timeoutMs, redirects: redirects - 1 }).then(resolve, reject);
        return;
      }
      if (code < 200 || code >= 300) {
        res.resume();
        return done(new Error(`image HTTP ${code}`));
      }
      const declared = Number(res.headers['content-length'] || 0);
      if (declared > maxBytes) {
        res.resume();
        return done(new Error(`image too large (${declared} bytes)`));
      }
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          res.destroy();
          return done(new Error(`image too large (${total} bytes)`));
        }
        chunks.push(chunk);
      });
      res.on('end', () => done(null, Buffer.concat(chunks)));
      res.on('error', (e) => done(e));
    };

    if (target.protocol === 'http:') {
      activeReq = http.request({
        host: proxy.hostname,
        port: Number(proxy.port) || 80,
        method: 'GET',
        path: target.toString(),
        headers: { host: target.host, connection: 'close' },
      }, handleResponse);
      activeReq.on('error', (e) => done(e));
      activeReq.end();
      return;
    }

    const targetPort = Number(target.port) || 443;
    connectReq = http.request({
      host: proxy.hostname,
      port: Number(proxy.port) || 80,
      method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      headers: { host: `${target.hostname}:${targetPort}` },
    });
    connectReq.on('connect', (connectRes, socket) => {
      if (connectRes.statusCode !== 200) {
        socket.destroy();
        return done(new Error(`proxy CONNECT HTTP ${connectRes.statusCode}`));
      }
      activeReq = https.request({
        socket,
        servername: target.hostname,
        host: target.hostname,
        port: targetPort,
        path: `${target.pathname}${target.search}`,
        method: 'GET',
        headers: { host: target.host, connection: 'close', 'accept-encoding': 'identity' },
        agent: false,
      }, handleResponse);
      activeReq.on('error', (e) => done(e));
      activeReq.end();
    });
    connectReq.on('error', (e) => done(e));
    connectReq.end();
  });
}

async function download(url, { fetchImpl, maxBytes, timeoutMs, proxyUrl }) {
  let bytes;
  const effectiveProxy = fetchImpl
    ? ''
    : (proxyUrl !== undefined ? proxyUrl : (process.env.WAKE_IMAGE_PROXY === 'none' ? '' : (process.env.WAKE_IMAGE_PROXY || DEFAULT_IMAGE_PROXY)));

  const parsedHost = new URL(url).hostname;
  if (effectiveProxy && parsedHost !== '127.0.0.1' && parsedHost !== 'localhost') {
    bytes = await downloadViaProxy(url, { proxyUrl: effectiveProxy, maxBytes, timeoutMs });
  } else {
    const doFetch = fetchImpl || fetch;
    const response = await doFetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
    if (!response.ok) throw new Error(`image HTTP ${response.status}`);
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > maxBytes) throw new Error(`image too large (${declared} bytes)`);
    bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxBytes) throw new Error(`image too large (${bytes.length} bytes)`);
  }
  const kind = sniffImage(bytes);
  if (!kind) throw new Error('not an image');
  return { bytes, ...kind };
}

// Downloads the images a wake refers to. Never throws: a broken image must not
// swallow the conversation it belongs to.
export async function saveImages(messages, refs, { dir, fetchImpl,
  maxBytes = MAX_BYTES, timeoutMs = TIMEOUT_MS, proxyUrl } = {}) {
  const saved = [];
  for (const message of messages) {
    const candidates = refs.get(String(message.id)) || [];
    if (!candidates.length) continue;
    const images = [];
    for (const [index, candidate] of candidates.entries()) {
      try {
        if (!dir) throw new Error('no image directory');
        const { bytes, mime, ext } = await download(candidate.url, { fetchImpl, maxBytes, timeoutMs, proxyUrl });
        await fs.mkdir(dir, { recursive: true });
        const file = path.join(dir, `${String(message.id).replace(/[^a-zA-Z0-9_-]/g, '_')}-${index}.${ext}`);
        await fs.writeFile(file, bytes);
        images.push({ path: file, mime, bytes: bytes.length, summary: candidate.summary || undefined });
      } catch (error) {
        images.push({ error: error.message, summary: candidate.summary || undefined });
      }
    }
    message.images = images;
    saved.push(...images.filter((image) => image.path));
  }
  return saved;
}

export async function pruneImages(dir, ttlMs, now = Date.now()) {
  let names = [];
  try { names = await fs.readdir(dir); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    try {
      const file = path.join(dir, name);
      const stat = await fs.stat(file);
      if (now - stat.mtimeMs > ttlMs) { await fs.unlink(file); removed++; }
    } catch { /* raced with another prune */ }
  }
  return removed;
}
