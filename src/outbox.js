import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_STICKERS_DIR, findSticker } from './stickers.js';

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function bubbleDelayMs(nextText, random = Math.random) {
  const len = String(nextText || '').length;
  const base = 500 + len * 45 + Math.floor(random() * 350);
  return Math.min(1600, Math.max(500, base));
}

// Parse inline QQ classic yellow face tokens like [face:178] into OneBot segments.
export function parseTextSegments(text) {
  const segments = [];
  const regex = /\[face:(\d{1,4})\]/g;
  let last = 0;
  let match;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > last) {
      const slice = text.slice(last, match.index);
      if (slice.length > 0) segments.push({ type: 'text', data: { text: slice } });
    }
    segments.push({ type: 'face', data: { id: String(match[1]) } });
    last = match.index + match[0].length;
  }
  if (last < text.length) {
    const tail = text.slice(last);
    if (tail.length > 0) segments.push({ type: 'text', data: { text: tail } });
  }
  return segments;
}

export function readLedger(ledgerFile) {
  const map = new Map();
  let text = '';
  try { text = fs.readFileSync(ledgerFile, 'utf8'); } catch { return map; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { const entry = JSON.parse(line); map.set(entry.key, entry); } catch { /* partial line */ }
  }
  return map;
}

export function validateOutgoing(input, { stickersDir = DEFAULT_STICKERS_DIR } = {}) {
  const hasGroup = input?.group_id != null && String(input.group_id).trim() !== '';
  const hasUser = input?.user_id != null && String(input.user_id).trim() !== '';
  if (hasGroup && hasUser) throw new Error('Specify either group_id or user_id, not both');

  let chatType = 'group';
  let groupId;
  let userId;
  if (hasUser && !hasGroup) {
    chatType = 'private';
    userId = String(input.user_id).trim();
    if (!/^\d{5,20}$/.test(userId)) throw new Error('Valid user_id required');
  } else {
    groupId = String(input?.group_id ?? '').trim();
    if (!/^\d{3,20}$/.test(groupId)) throw new Error('Valid group_id required');
  }

  const key = typeof input?.key === 'string' ? input.key : '';
  if (!key || key.length > 150) throw new Error('Unique key required');

  let texts = [];
  if (Array.isArray(input?.texts)) {
    if (input.texts.length < 1 || input.texts.length > 4) {
      throw new Error('texts must contain 1 to 4 messages');
    }
    texts = input.texts.map((item) => {
      if (typeof item !== 'string' || !item.trim()) throw new Error('Invalid text');
      return item;
    });
    const totalLength = texts.reduce((sum, item) => sum + item.length, 0);
    if (totalLength > 1000) throw new Error('Invalid text');
  } else if (input?.text != null && String(input.text).length > 0) {
    const text = typeof input.text === 'string' ? input.text : '';
    if (!text.trim() || text.length > 1000) throw new Error('Invalid text');
    texts = [text];
  }

  const hasSingleSticker = input?.sticker != null && String(input.sticker).trim() !== '';
  const hasMultiStickers = Array.isArray(input?.stickers);
  if (hasSingleSticker && hasMultiStickers) {
    throw new Error('Specify either sticker or stickers, not both');
  }

  const stickerNames = hasMultiStickers
    ? input.stickers.map((s) => String(s ?? '').trim())
    : (hasSingleSticker ? [String(input.sticker).trim()] : []);

  if (hasMultiStickers && (stickerNames.length < 1 || stickerNames.length > 3)) {
    throw new Error('stickers must contain 1 to 3 stickers');
  }

  const stickers = [];
  for (const name of stickerNames) {
    if (!name) throw new Error('Invalid sticker name');
    const found = findSticker(name, stickersDir);
    if (!found) throw new Error(`Sticker "${name}" not found`);
    const filePath = path.join(stickersDir, found.file);
    if (!fs.existsSync(filePath)) throw new Error(`Sticker file missing: ${found.file}`);
    stickers.push({ ...found, filePath });
  }

  const stickerPosition = input?.sticker_position === 'before' ? 'before' : 'after';
  const stickerInfo = stickers[0] || null;

  if (!texts.length && !stickers.length) {
    throw new Error('Invalid text');
  }

  return {
    chatType,
    groupId,
    userId,
    text: texts[0] || (stickerInfo ? `[表情:${stickerInfo.name}]` : ''),
    texts,
    sticker: stickerInfo,
    stickers,
    stickerPosition,
    key,
    replyTo: input?.reply_to != null ? String(input.reply_to) : undefined,
  };
}

// Same key never sends twice. The uncertain reservation is written before the external write.
export async function sendGroupText(input, {
  client,
  ledgerFile,
  sleep = defaultSleep,
  random = Math.random,
  stickersDir = DEFAULT_STICKERS_DIR,
  groupBlock = () => null,
}) {
  const { chatType, groupId, userId, texts, sticker, stickers, stickerPosition, key, replyTo } = validateOutgoing(input, { stickersDir });
  const targetMeta = chatType === 'private'
    ? { chat_type: 'private', user_id: userId }
    : { group_id: groupId };
  const sendAction = chatType === 'private' ? 'send_private_msg' : 'send_group_msg';
  const sendParams = (message) => (chatType === 'private'
    ? { user_id: userId, message }
    : { group_id: groupId, message });

  const receipts = readLedger(ledgerFile);
  if (receipts.has(key)) return { duplicate: true, receipt: receipts.get(key) };
  const blocked = () => chatType === 'group' && groupBlock(groupId);
  function blockedReceipt(reason, sentCount = 0) {
    return { ok: false, blocked: reason, sent_count: sentCount };
  }
  const initialBlock = blocked();
  if (initialBlock) return blockedReceipt(initialBlock);
  // QQ renders an unresolvable quote with an epoch timestamp, so prove the id exists before sending.
  if (replyTo) {
    const probe = /^-?\d+$/.test(replyTo) ? Number(replyTo) : replyTo;
    try {
      await client.call('get_msg', { message_id: probe });
    } catch {
      throw new Error(`Reply target ${replyTo} not found`);
    }
  }

  const textParts = texts.map((text) => ({
    kind: 'text',
    text,
    segments: parseTextSegments(text),
  }));
  const stickerParts = stickers.map((st) => {
    const b64 = fs.readFileSync(st.filePath).toString('base64');
    return {
      kind: 'sticker',
      text: `[表情:${st.name}]`,
      stickerName: st.name,
      segments: [{ type: 'image', data: { file: `base64://${b64}`, summary: `[${st.name}]` } }],
    };
  });
  const parts = stickerPosition === 'before'
    ? [...stickerParts, ...textParts]
    : [...textParts, ...stickerParts];

  if (parts.length === 1) {
    const reason = blocked();
    if (reason) return blockedReceipt(reason);
    const part = parts[0];
    fs.appendFileSync(ledgerFile, `${JSON.stringify({ key, ...targetMeta, status: 'uncertain', at: Date.now() })}\n`, { mode: 0o640 });
    const message = [
      ...(replyTo ? [{ type: 'reply', data: { id: replyTo } }] : []),
      ...part.segments,
    ];
    try {
      const data = await client.call(sendAction, sendParams(message));
      const receipt = {
        key,
        ...targetMeta,
        status: 'sent',
        message_id: data?.message_id,
        at: Date.now(),
        text: part.text,
        ...(part.stickerName ? { sticker: part.stickerName } : {}),
        ...(replyTo ? { reply_to: replyTo } : {}),
      };
      fs.appendFileSync(ledgerFile, `${JSON.stringify(receipt)}\n`, { mode: 0o640 });
      return receipt;
    } catch (error) {
      fs.appendFileSync(ledgerFile, `${JSON.stringify({ key, ...targetMeta, status: 'failed', at: Date.now(), error: error.message })}\n`, { mode: 0o640 });
      throw error;
    }
  }

  const results = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const subKey = `${key}#${i}`;
    const partReply = i === 0 ? replyTo : undefined;
    if (i > 0) await sleep(bubbleDelayMs(part.kind === 'sticker' ? '123456' : part.text, random));
    if (receipts.has(subKey)) {
      results.push(receipts.get(subKey));
      continue;
    }
    const reason = blocked();
    if (reason) {
      const receipt = blockedReceipt(reason, results.length);
      if (results.length) fs.appendFileSync(ledgerFile, `${JSON.stringify({ key, ...targetMeta, status: 'blocked', at: Date.now(), ...receipt })}\n`, { mode: 0o640 });
      return receipt;
    }
    fs.appendFileSync(ledgerFile, `${JSON.stringify({ key: subKey, ...targetMeta, status: 'uncertain', at: Date.now() })}\n`, { mode: 0o640 });
    const message = [
      ...(partReply ? [{ type: 'reply', data: { id: partReply } }] : []),
      ...part.segments,
    ];
    try {
      const data = await client.call(sendAction, sendParams(message));
      const partReceipt = {
        key: subKey,
        ...targetMeta,
        status: 'sent',
        message_id: data?.message_id,
        at: Date.now(),
        text: part.text,
        ...(part.stickerName ? { sticker: part.stickerName } : {}),
        ...(partReply ? { reply_to: partReply } : {}),
      };
      fs.appendFileSync(ledgerFile, `${JSON.stringify(partReceipt)}\n`, { mode: 0o640 });
      results.push(partReceipt);
    } catch (error) {
      fs.appendFileSync(ledgerFile, `${JSON.stringify({ key: subKey, ...targetMeta, status: 'failed', at: Date.now(), error: error.message })}\n`, { mode: 0o640 });
      fs.appendFileSync(ledgerFile, `${JSON.stringify({ key, ...targetMeta, status: 'partial_failed', sent_count: results.length, at: Date.now(), error: error.message })}\n`, { mode: 0o640 });
      throw error;
    }
  }

  // Omit message_id on the batch summary so wake.js tailLedger mirrors each bubble individually without duplicating bubble 0.
  const receipt = {
    key,
    ...targetMeta,
    status: 'sent',
    message_ids: results.map((r) => r.message_id),
    at: Date.now(),
    texts,
    ...(stickers.length === 1 ? { sticker: stickers[0].name } : {}),
    ...(stickers.length > 0 ? { stickers: stickers.map((s) => s.name) } : {}),
    ...(replyTo ? { reply_to: replyTo } : {}),
  };
  fs.appendFileSync(ledgerFile, `${JSON.stringify(receipt)}\n`, { mode: 0o640 });
  return receipt;
}

export const sendOutgoingText = sendGroupText;
