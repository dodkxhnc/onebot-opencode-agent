import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sniffImage } from './wake-images.js';

export const DEFAULT_STICKERS_DIR = path.resolve(process.env.STICKERS_DIR || 'data/stickers');
const MAX_STICKER_BYTES = 2 * 1024 * 1024;
const MAX_STICKERS = 200;

function indexFileFor(dir) {
  return path.join(dir, 'index.json');
}

export function loadStickers(dir = DEFAULT_STICKERS_DIR) {
  try {
    const data = JSON.parse(fs.readFileSync(indexFileFor(dir), 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

export function saveStickersIndex(items, dir = DEFAULT_STICKERS_DIR) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  const file = indexFileFor(dir);
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(items, null, 2)}\n`, { mode: 0o644 });
  fs.renameSync(`${file}.tmp`, file);
}

export function findSticker(query, dir = DEFAULT_STICKERS_DIR) {
  const q = String(query || '').trim();
  if (!q) return null;
  const items = loadStickers(dir);
  const lower = q.toLowerCase();
  return (
    items.find((x) => x.name === q || x.file === q) ||
    items.find((x) => x.name.toLowerCase() === lower) ||
    items.find((x) => (x.tags || []).some((t) => String(t).toLowerCase() === lower)) ||
    items.find((x) => x.name.toLowerCase().includes(lower) || String(x.desc || '').toLowerCase().includes(lower)) ||
    null
  );
}

export function saveSticker({ srcPath, name, tags = [], desc = '', dir = DEFAULT_STICKERS_DIR }) {
  const cleanName = String(name || '').trim().replace(/[\/\\:*?"<>|\r\n]+/g, '_').slice(0, 40);
  if (!cleanName) throw new Error('Sticker name is required');
  const bytes = fs.readFileSync(srcPath);
  if (!bytes.length || bytes.length > MAX_STICKER_BYTES) {
    throw new Error(`Sticker must be 1..${MAX_STICKER_BYTES} bytes (got ${bytes.length})`);
  }
  const kind = sniffImage(bytes);
  if (!kind) throw new Error('Source file is not a supported image (jpg/png/gif/webp)');
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');

  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  const items = loadStickers(dir);
  const existing = items.find((x) => x.sha256 === sha256);
  if (existing) return { duplicate: true, item: existing };
  if (items.length >= MAX_STICKERS) throw new Error(`Sticker library full (max ${MAX_STICKERS})`);

  let finalName = cleanName;
  let suffix = 2;
  while (items.some((x) => x.name === finalName)) {
    finalName = `${cleanName}_${suffix++}`;
  }
  const file = `${sha256.slice(0, 12)}.${kind.ext}`;
  const dest = path.join(dir, file);
  fs.writeFileSync(dest, bytes, { mode: 0o644 });

  const item = {
    name: finalName,
    file,
    mime: kind.mime,
    bytes: bytes.length,
    sha256,
    tags: [...new Set(tags.map((t) => String(t).trim()).filter(Boolean))].slice(0, 8),
    desc: String(desc || '').trim().slice(0, 120),
    addedAt: Date.now(),
  };
  items.push(item);
  saveStickersIndex(items, dir);
  return { duplicate: false, item };
}

export function removeSticker(name, dir = DEFAULT_STICKERS_DIR) {
  const items = loadStickers(dir);
  const idx = items.findIndex((x) => x.name === name || x.file === name);
  if (idx < 0) return { removed: false };
  const [removed] = items.splice(idx, 1);
  saveStickersIndex(items, dir);
  try { fs.unlinkSync(path.join(dir, removed.file)); } catch { /* ignore */ }
  return { removed: true, item: removed };
}

export function summarizeStickers(dir = DEFAULT_STICKERS_DIR, limit = 30) {
  const items = loadStickers(dir);
  if (!items.length) return '';
  return items.slice(-limit).map((x) => {
    const extra = [x.tags?.length ? `[${x.tags.join(',')}]` : '', x.desc].filter(Boolean).join(' ');
    return `- ${x.name}${extra ? `：${extra}` : ''}`;
  }).join('\n');
}
