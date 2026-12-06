import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sniffImage } from './wake-images.js';

export const DEFAULT_STICKERS_DIR = path.resolve(process.env.STICKERS_DIR || 'data/stickers');
const MAX_STICKER_BYTES = 2 * 1024 * 1024;
const MAX_STICKERS = 200;

/**
 * Canonical pragmatic emotion families modeled after real IM sticker usage:
 * separating emotional intensity (e.g. mild speechless vs playful grumpy vs
 * over-the-top berserk vs sudden deadpan calm) so the bot picks stickers by
 * pragmatic function rather than raw visual description.
 */
export const STICKER_MOODS = [
  { key: 'calm', label: '冷静/乌龙/看开', defaultIntensity: 1 },
  { key: 'speechless', label: '无语/敷衍/叹气', defaultIntensity: 1 },
  { key: 'grumpy', label: '奶凶/不满/吐槽', defaultIntensity: 2 },
  { key: 'berserk', label: '气笑/狂暴/崩溃', defaultIntensity: 3 },
  { key: 'shock', label: '震惊/发懵/问号', defaultIntensity: 2 },
  { key: 'happy', label: '开心/得意/干饭', defaultIntensity: 2 },
  { key: 'chill', label: '躺平/犯困/溜了', defaultIntensity: 1 },
  { key: 'soft', label: '委屈/撒娇/讨要', defaultIntensity: 1 },
];

const MOOD_MAP = new Map(STICKER_MOODS.map((m) => [m.key, m]));
const MOOD_ALIASES = new Map([
  ['冷静', 'calm'], ['乌龙', 'calm'], ['看开', 'calm'], ['淡定', 'calm'], ['放空', 'calm'], ['贤者', 'calm'], ['呆滞', 'calm'],
  ['无语', 'speechless'], ['敷衍', 'speechless'], ['叹气', 'speechless'], ['假笑', 'speechless'], ['嫌弃', 'speechless'], ['无奈', 'speechless'],
  ['奶凶', 'grumpy'], ['不满', 'grumpy'], ['吐槽', 'grumpy'], ['愤怒', 'grumpy'], ['生气', 'grumpy'], ['傲娇', 'grumpy'], ['怼人', 'grumpy'], ['臭脸', 'grumpy'],
  ['狂暴', 'berserk'], ['气笑', 'berserk'], ['崩溃', 'berserk'], ['发疯', 'berserk'], ['破防', 'berserk'], ['上头', 'berserk'], ['尖叫', 'berserk'], ['大哭', 'berserk'], ['过热', 'berserk'],
  ['震惊', 'shock'], ['发懵', 'shock'], ['问号', 'shock'], ['疑惑', 'shock'], ['惊', 'shock'], ['懵', 'shock'],
  ['开心', 'happy'], ['得意', 'happy'], ['干饭', 'happy'], ['夸赞', 'happy'], ['搞笑', 'happy'], ['嘿嘿', 'happy'], ['满足', 'happy'], ['坏笑', 'happy'],
  ['躺平', 'chill'], ['犯困', 'chill'], ['溜了', 'chill'], ['晚安', 'chill'], ['摆烂', 'chill'], ['赖床', 'chill'], ['摸鱼', 'chill'], ['睡觉', 'chill'],
  ['委屈', 'soft'], ['撒娇', 'soft'], ['讨要', 'soft'], ['求投喂', 'soft'], ['卖萌', 'soft'], ['摸头', 'soft'], ['触动', 'soft'], ['打劫', 'soft'], ['伸手', 'soft'],
]);

const INTENSITY_LABELS = { 1: '轻', 2: '中', 3: '高' };

export function normalizeMood(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (MOOD_MAP.has(s)) return s;
  for (const [alias, key] of MOOD_ALIASES.entries()) {
    if (s.includes(alias)) return key;
  }
  return '';
}

export function normalizeIntensity(raw, fallback = 0) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === '1' || s === '轻' || s === 'low') return 1;
  if (s === '2' || s === '中' || s === 'medium' || s === 'mid') return 2;
  if (s === '3' || s === '高' || s === 'high' || s === '强') return 3;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 1 && n <= 3) return Math.round(n);
  return fallback;
}

/**
 * Deterministic fallback inference so legacy stickers without explicit mood/usage
 * still land in the right pragmatic emotion bucket.
 */
export function inferStickerPragmatics(item = {}) {
  const explicitMood = normalizeMood(item.mood);
  const hay = `${item.name || ''} ${(item.tags || []).join(' ')} ${item.desc || ''} ${item.usage || ''}`.toLowerCase();

  let mood = explicitMood;
  if (!mood) {
    if (/(?:狂暴|上头|冒烟|发疯|破防|尖叫|喷射激光|大哭|崩溃)/.test(hay)) mood = 'berserk';
    else if (/(?:冷静|扣碗|淡定|凝视|呆滞|流口水|放空|贤者)/.test(hay)) mood = 'calm';
    else if (/(?:奶凶|皱眉不爽|臭脸|盯人|警告|怼人|强击|质问|借口|挑衅|愤怒)/.test(hay)) mood = 'grumpy';
    else if (/(?:震惊|发懵|问号|疑惑|!!\?)/.test(hay)) mood = 'shock';
    else if (/(?:叹气|假笑|敷衍|无语|嫌弃|无奈)/.test(hay)) mood = 'speechless';
    else if (/(?:躺平|晚安|犯困|打盹|赖床|被子|溜了|小摩托|宕机|摆烂)/.test(hay)) mood = 'chill';
    else if (/(?:委屈|讨饭|求投喂|摸头|撒娇|打劫|拿来|伸手|触动|认罪)/.test(hay)) mood = 'soft';
    else if (/(?:干饭|吃饱|吃撑|美味|赞|嘿嘿|满足|得意|炫|坏笑|可爱|调侃)/.test(hay)) mood = 'happy';
    else mood = 'speechless';
  }

  const defInt = MOOD_MAP.get(mood)?.defaultIntensity || 2;
  let intensity = normalizeIntensity(item.intensity, 0);
  if (!intensity) {
    if (/(?:狂暴|崩溃|发疯|激光|尖叫|上头|震撼|爆炸)/.test(hay)) intensity = 3;
    else if (/(?:冷静|淡定|放空|叹气|假笑|躺平|晚安|犯困|轻)/.test(hay)) intensity = 1;
    else intensity = defInt;
  }

  const usage = String(item.usage || '').trim().slice(0, 45);
  return { mood, intensity, usage };
}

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
  const moodKey = normalizeMood(q);
  return (
    items.find((x) => x.name === q || x.file === q) ||
    items.find((x) => x.name.toLowerCase() === lower) ||
    items.find((x) => (x.tags || []).some((t) => String(t).toLowerCase() === lower)) ||
    items.find((x) => x.name.toLowerCase().includes(lower) || String(x.usage || '').toLowerCase().includes(lower)) ||
    items.find((x) => String(x.desc || '').toLowerCase().includes(lower)) ||
    (moodKey ? items.find((x) => inferStickerPragmatics(x).mood === moodKey) : null) ||
    null
  );
}

export function saveSticker({
  srcPath,
  name,
  tags = [],
  desc = '',
  mood = '',
  intensity = 0,
  usage = '',
  dir = DEFAULT_STICKERS_DIR,
}) {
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

  const cleanTags = [...new Set(tags.map((t) => String(t).trim()).filter(Boolean))].slice(0, 8);
  const cleanDesc = String(desc || '').trim().slice(0, 120);
  const prag = inferStickerPragmatics({ name: finalName, tags: cleanTags, desc: cleanDesc, mood, intensity, usage });

  const item = {
    name: finalName,
    file,
    mime: kind.mime,
    bytes: bytes.length,
    sha256,
    tags: cleanTags,
    desc: cleanDesc,
    mood: prag.mood,
    intensity: prag.intensity,
    ...(prag.usage ? { usage: prag.usage } : {}),
    addedAt: Date.now(),
  };
  items.push(item);
  saveStickersIndex(items, dir);
  return { duplicate: false, item };
}

export function updateStickerMeta(name, patch = {}, dir = DEFAULT_STICKERS_DIR) {
  const items = loadStickers(dir);
  const idx = items.findIndex((x) => x.name === name || x.file === name);
  if (idx < 0) return { updated: false, reason: 'not_found' };
  const item = { ...items[idx] };
  if (Array.isArray(patch.tags) && patch.tags.length) {
    item.tags = [...new Set(patch.tags.map((t) => String(t).trim()).filter(Boolean))].slice(0, 8);
  }
  if (patch.desc != null && String(patch.desc).trim()) {
    item.desc = String(patch.desc).trim().slice(0, 120);
  }
  if (patch.mood != null && String(patch.mood).trim()) {
    const m = normalizeMood(patch.mood);
    if (m) item.mood = m;
  }
  if (patch.intensity != null && String(patch.intensity).trim() !== '') {
    const lv = normalizeIntensity(patch.intensity, 0);
    if (lv) item.intensity = lv;
  }
  if (patch.usage != null) {
    const u = String(patch.usage).trim().replace(/[\r\n\t]+/g, ' ').slice(0, 45);
    if (u) item.usage = u;
    else delete item.usage;
  }
  const prag = inferStickerPragmatics(item);
  item.mood = prag.mood;
  item.intensity = prag.intensity;
  items[idx] = item;
  saveStickersIndex(items, dir);
  return { updated: true, item };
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

/**
 * Render an emotion-grouped pragmatic palette so the bot can immediately choose
 * stickers by emotional family, intensity (轻/中/高), and conversational usage
 * without burning tokens on verbose visual descriptions.
 */
export function summarizeStickers(dir = DEFAULT_STICKERS_DIR, limit = 60, { maxChars = 2100 } = {}) {
  const items = loadStickers(dir);
  if (!items.length) return '';
  const selected = items.slice(-limit);
  const groups = new Map(STICKER_MOODS.map((m) => [m.key, []]));

  for (const x of selected) {
    const prag = inferStickerPragmatics(x);
    const list = groups.get(prag.mood) || groups.get('speechless');
    const lv = INTENSITY_LABELS[prag.intensity] || '中';
    const hint = prag.usage || (x.tags?.slice(0, 2).join('/') || '');
    list.push({
      intensity: prag.intensity,
      label: hint ? `${x.name}(${lv}·${hint})` : `${x.name}(${lv})`,
    });
  }

  const lines = [];
  for (const m of STICKER_MOODS) {
    const entries = groups.get(m.key) || [];
    if (!entries.length) continue;
    entries.sort((a, b) => a.intensity - b.intensity);
    lines.push(`[${m.label}] ${entries.map((e) => e.label).join(' | ')}`);
  }

  let out = lines.join('\n');
  if (maxChars > 0 && out.length > maxChars) {
    out = `${out.slice(0, maxChars - 1)}…`;
  }
  return out;
}

function parseJsonFromText(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : s;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * Batch-enrich existing stickers with pragmatic mood, intensity (1..3), and a
 * concise usage cue via a single tool-less LLM call.
 */
export async function enrichStickersWithLLM({
  dir = DEFAULT_STICKERS_DIR,
  provider,
  model = process.env.MEMORY_DISTILL_MODEL || process.env.RUNNER_MODEL_ID || '',
  force = false,
  fetchImpl = fetch,
} = {}) {
  if (!provider?.baseUrl || !provider?.apiKey || !model) {
    return { updated: 0, skippedReason: 'no_provider_or_model' };
  }
  const items = loadStickers(dir);
  if (!items.length) return { updated: 0, skippedReason: 'empty_library' };

  const targets = force ? items : items.filter((x) => !x.usage || !normalizeMood(x.mood) || !normalizeIntensity(x.intensity));
  if (!targets.length) return { updated: 0, total: items.length, skippedReason: 'all_enriched' };

  const moodKeys = STICKER_MOODS.map((m) => `${m.key}(${m.label})`).join(', ');
  const systemPrompt = [
    '你是 QQ 聊天表情包语用标注员。请把每张表情包从“画面描述”翻译成“人类群聊里的真实情绪语用”。',
    `可选 mood 必须是这 8 个英文键之一：${moodKeys}`,
    'intensity 为情绪烈度整数：1=轻(敷衍/轻叹/平淡冷静), 2=中(熟人吐槽/奶凶/明显惊讶或开心), 3=高(气笑狂暴/上头过热/夸张破防)。',
    'usage 为极简语用潜台词(<=14个汉字)，直接写“什么时候发/潜台词”，例如：“气笑上头但无恶意”、“乌龙/不会时秒切冷静”、“纯敷衍懒得打字”、“熟人小不满吐槽”、“求投喂卖萌”。',
    '严格输出一个合法 JSON 对象，key 为表情包原名，value 为 {"mood":"...","intensity":1|2|3,"usage":"..."}。字符串内不要用未转义双引号，不要输出额外解释。',
  ].join('\n');

  const userPrompt = targets
    .map((x) => `- ${x.name} | tags:[${(x.tags || []).join(',')}] | desc:${x.desc || ''}`)
    .join('\n');

  const url = `${provider.baseUrl.replace(/\/$/, '')}/chat/completions`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${provider.apiKey}`,
    },
    body: JSON.stringify({
      model,
      max_tokens: 4096,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }),
    signal: AbortSignal.timeout(60_000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    return { updated: 0, skippedReason: `http_${res.status}`, error: errText.slice(0, 200) };
  }
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content || '';
  const parsed = parseJsonFromText(content);
  if (!parsed || typeof parsed !== 'object') {
    return { updated: 0, skippedReason: 'parse_failed', raw: String(content).slice(0, 250) };
  }

  let updated = 0;
  for (const item of items) {
    const meta = parsed[item.name];
    if (!meta || typeof meta !== 'object') continue;
    const mood = normalizeMood(meta.mood) || inferStickerPragmatics(item).mood;
    const intensity = normalizeIntensity(meta.intensity, inferStickerPragmatics(item).intensity);
    const usage = String(meta.usage || '').trim().replace(/[\r\n\t]+/g, ' ').slice(0, 45);
    item.mood = mood;
    item.intensity = intensity;
    if (usage) item.usage = usage;
    updated++;
  }

  if (updated > 0) saveStickersIndex(items, dir);
  return { updated, total: items.length };
}
