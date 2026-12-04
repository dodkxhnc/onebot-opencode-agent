import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { imageSegments, sniffImage, saveImages, pruneImages } from '../src/wake-images.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const event = (...segments) => ({ message: segments });
const image = (data) => ({ type: 'image', data });

test('image segments keep the CDN url and drop everything else', () => {
  const big = event(
    { type: 'text', data: { text: '看这个' } },
    image({ url: 'https://example.test/a.jpg', file: 'a.jpg', summary: '[图片]' }),
    image({ file: 'local-only.png' }),
    image({ url: 'https://example.test/b.jpg', file: 'b.jpg' }),
    image({ url: 'https://example.test/c.jpg', file: 'c.jpg' }),
    image({ url: 'https://example.test/d.jpg', file: 'd.jpg' }),
  );
  const segments = imageSegments(big);
  assert.equal(segments.length, 3, 'at most three images per message');
  assert.deepEqual(segments[0], { url: 'https://example.test/a.jpg', file: 'a.jpg', summary: '[图片]' });
  assert.deepEqual(imageSegments(event({ type: 'text', data: { text: 'hi' } })), []);
  assert.deepEqual(imageSegments({ message: 'not-an-array' }), []);
});

test('image bytes are recognised by signature, not by extension', () => {
  assert.deepEqual(sniffImage(PNG), { mime: 'image/png', ext: 'png' });
  assert.deepEqual(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), { mime: 'image/jpeg', ext: 'jpg' });
  assert.deepEqual(sniffImage(Buffer.from('GIF89a-------')), { mime: 'image/gif', ext: 'gif' });
  assert.deepEqual(sniffImage(Buffer.from('RIFF0000WEBPVP8 ')), { mime: 'image/webp', ext: 'webp' });
  assert.equal(sniffImage(Buffer.from('<html>nope</html>')), null);
  assert.equal(sniffImage(Buffer.alloc(4)), null);
});

test('saveImages writes real images and reports failures without throwing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-img-'));
  const server = http.createServer((req, res) => {
    if (req.url === '/ok.png') { res.setHeader('content-type', 'image/png'); return res.end(PNG); }
    if (req.url === '/huge.png') { res.setHeader('content-length', String(50 * 1024 * 1024)); return res.end(PNG); }
    if (req.url === '/page') { res.setHeader('content-type', 'text/html'); return res.end('<html>not an image</html>'); }
    res.statusCode = 500; res.end('boom');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const refs = new Map([
    ['101', [{ url: `${base}/ok.png`, file: 'ok.png', summary: '[图片]' }]],
    ['102', [{ url: `${base}/huge.png` }, { url: `${base}/page` }, { url: `${base}/500` }]],
  ]);
  const messages = [{ id: '101', text: '看图' }, { id: '102', text: '这些都坏了' }, { id: '103', text: '没有图' }];
  const saved = await saveImages(messages, refs, { dir });

  assert.equal(saved.length, 1);
  assert.equal(messages[0].images[0].mime, 'image/png');
  assert.equal(messages[0].images[0].bytes, PNG.length);
  assert.equal(messages[0].images[0].summary, '[图片]');
  assert.ok(fs.existsSync(messages[0].images[0].path));
  assert.deepEqual(fs.readFileSync(messages[0].images[0].path), PNG);
  assert.ok(messages[0].images[0].path.startsWith(dir), 'files stay inside the wake data dir');

  assert.equal(messages[1].images.length, 3);
  for (const [index, expected] of ['too large', 'not an image', 'HTTP 500'].entries()) {
    assert.equal(messages[1].images[index].path, undefined, 'failed downloads keep no path');
    assert.match(messages[1].images[index].error, new RegExp(expected));
  }
  assert.equal(messages[2].images, undefined, 'messages without refs are untouched');
});

test('saveImages keeps the conversation when the downloader is unavailable', async () => {
  const refs = new Map([['201', [{ url: 'https://example.test/x.png' }]]]);
  const messages = [{ id: '201', text: '有图但取不到' }];
  const saved = await saveImages(messages, refs, { dir: '', fetchImpl: () => { throw new Error('offline'); } });
  assert.deepEqual(saved, []);
  assert.match(messages[0].images[0].error, /no image directory/);
});

test('pruneImages removes only files past the ttl', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-prune-'));
  const old = path.join(dir, 'old.png');
  const fresh = path.join(dir, 'fresh.png');
  fs.writeFileSync(old, PNG);
  fs.writeFileSync(fresh, PNG);
  const now = Date.now();
  fs.utimesSync(old, new Date(now - 7_200_000), new Date(now - 7_200_000));
  assert.equal(await pruneImages(dir, 3_600_000, now), 1);
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(fresh), true);
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(await pruneImages(path.join(dir, 'missing'), 1000), 0);
});
