import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadChatHistory } from './memory.js';

export const AI_VIBE_DEFAULTS = {
  // Intentionally distinct from third-party "人机分" bots so there is zero collision in shared groups
  commandRe: /^[\/#!！]?\s*(?:人机味|测人机|测ai味|ai味|查ai味)(?:\s+(\d{5,20}))?\s*$/iu,
  groupCooldownMs: 6_000,
  userCooldownMs: 15_000,
  maxSamples: 60,
  gateThresholdPct: 80,
  gateMinChars: 12,
  gateCooldownMs: 35_000,
};

const AT_PREFIX_RE = /(?:^|\s)\[@[^\]]{1,30}\]\s*|@[^\s@]{1,24}\s*/gu;
const FACE_TAG_RE = /\[face:\d+\]/g;
const MEDIA_TAG_RE = /\[(?:图|图片|动画表情|表情|视频|语音|文件)[^\]]*\]/g;

export function cleanTextForVibe(raw) {
  return String(raw || '')
    .replace(AT_PREFIX_RE, ' ')
    .replace(FACE_TAG_RE, '')
    .replace(MEDIA_TAG_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isUsableVibeSample(text) {
  if (!text || text.length < 2 || text.length > 300) return false;
  if (/^(?:[\/!！.#]|人机分|人机味|测人机|测ai味|ai味|查ai味|收到，队列里|对象：|https?:\/\/)/iu.test(text)) return false;
  if (/^https?:\/\/\S+$/iu.test(text)) return false;
  if (/^[\d\s.,!?;:。，！？；：~～…\-_+=*/\\()（）【】[\]]+$/u.test(text)) return false;
  return true;
}

/**
 * Parse a zero-LLM group command ("人机味" / "测人机" / "测ai味" / "ai味")
 * without requiring @bot and without ever waking up the main LLM.
 */
export function parseAiVibeCommand(event, { botId = null } = {}) {
  if (!event || event.message_type !== 'group') return null;
  const segments = Array.isArray(event.message) ? event.message : [];
  let textParts = [];
  let replyId = null;
  const mentionedIds = [];

  for (const seg of segments) {
    if (!seg || typeof seg !== 'object') continue;
    if (seg.type === 'text' && seg.data?.text) {
      textParts.push(String(seg.data.text));
    } else if (seg.type === 'reply' && seg.data?.id != null && !replyId) {
      replyId = String(seg.data.id);
    } else if (seg.type === 'at' && seg.data?.qq != null && String(seg.data.qq) !== 'all') {
      mentionedIds.push(String(seg.data.qq));
    }
  }

  const rawText = (textParts.length ? textParts.join(' ') : String(event.raw_message || ''))
    .replace(/\[CQ:[^\]]+\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const match = AI_VIBE_DEFAULTS.commandRe.exec(rawText);
  if (!match) return null;

  const explicitQq = match[1] ? String(match[1]) : null;
  const senderId = event.user_id != null ? String(event.user_id) : null;
  const nonBotMentions = mentionedIds.filter((qq) => !botId || qq !== String(botId));

  // Priority: explicit QQ arg > @mentioned target (prefer non-bot, else bot itself if explicitly @'d) > reply target > sender
  let targetUserId = explicitQq || nonBotMentions[0] || null;
  let targetFromReplyId = null;
  if (!targetUserId && replyId) {
    targetFromReplyId = replyId;
  } else if (!targetUserId && mentionedIds.length === 1 && botId && mentionedIds[0] === String(botId)) {
    // Allow "@bot 人机味" to test the bot itself without waking OpenCode
    targetUserId = String(botId);
  } else if (!targetUserId) {
    targetUserId = senderId;
  }

  return {
    senderId,
    senderName: String(event.sender?.card || event.sender?.nickname || senderId || '').trim(),
    targetUserId,
    targetFromReplyId,
    rawCommand: rawText,
  };
}

/**
 * Resolve reply target author + collect up to `maxSamples` clean utterances for `targetUserId`.
 */
export function collectUserSamplesForVibe({
  dataDir,
  groupId,
  targetUserId = null,
  targetFromReplyId = null,
  context = [],
  botId = null,
  maxSamples = AI_VIBE_DEFAULTS.maxSamples,
} = {}) {
  const gid = String(groupId || '').trim();
  const hist = gid ? loadChatHistory(dataDir, { chatType: 'group', chatId: gid, maxLines: 20_000 }) : [];

  let uid = targetUserId ? String(targetUserId) : null;
  let displayName = '';

  if (!uid && targetFromReplyId) {
    const rid = String(targetFromReplyId);
    const hitCtx = (Array.isArray(context) ? context : []).find((m) => String(m?.id || '') === rid);
    const hitHist = hitCtx || [...hist].reverse().find((m) => String(m?.id || '') === rid);
    if (hitHist) {
      uid = hitHist.self && botId ? String(botId) : String(hitHist.user_id || '');
      displayName = String(hitHist.name || '');
    }
  }

  if (!uid) return { targetUserId: null, displayName: '', samples: [] };

  const isBotSelf = Boolean(botId && String(uid) === String(botId));
  const rawSamples = [];

  for (const m of hist) {
    const matchesUser = isBotSelf
      ? Boolean(m.self || String(m.user_id || '') === String(botId))
      : (!m.self && String(m.user_id || '') === uid);
    if (!matchesUser) continue;
    if (m.name && !m.self) displayName = String(m.name);
    const cleaned = cleanTextForVibe(m.text);
    if (isUsableVibeSample(cleaned)) rawSamples.push(cleaned);
  }

  // If testing our own bot and history doesn't record self-sent text completely, supplement from ledger.jsonl
  if (isBotSelf) {
    displayName ||= 'Bot';
    const ledgerFile = path.join(dataDir, 'ledger.jsonl');
    try {
      const lines = fs.readFileSync(ledgerFile, 'utf8').trim().split('\n');
      const groupSent = [];
      for (const line of lines.slice(-1500)) {
        let j;
        try { j = JSON.parse(line); } catch { continue; }
        if (j?.status !== 'sent' || !j.group_id || (gid && String(j.group_id) !== gid) || String(j.key || '').includes('#')) continue;
        const arr = Array.isArray(j.texts) ? j.texts : (j.text ? [j.text] : []);
        for (const t of arr) {
          const cleaned = cleanTextForVibe(t);
          if (!isUsableVibeSample(cleaned)) continue;
          groupSent.push(cleaned);
        }
      }
      if (groupSent.length > rawSamples.length) {
        rawSamples.length = 0;
        rawSamples.push(...groupSent);
      }
    } catch { /* non-fatal */ }
  }

  // Keep latest unique-adjacent samples up to maxSamples
  const deduped = [];
  for (const s of rawSamples) {
    if (deduped.at(-1) !== s) deduped.push(s);
  }
  const samples = deduped.slice(-maxSamples);

  return {
    targetUserId: uid,
    displayName: displayName || uid,
    samples,
  };
}

export function formatAiVibeGroupReply({ displayName, targetUserId, result }) {
  const who = displayName && displayName !== targetUserId
    ? `${displayName}(${targetUserId})`
    : String(targetUserId || '未知');
  if (!result || !result.sample_count) {
    return `对象：${who}\n暂未采集到足够有效发言，多聊几句再测吧（发「人机味」或回复别人发「人机味」即可，无需@）`;
  }
  const verdictLabel = result.verdict === 'ai'
    ? 'AI'
    : (result.verdict === 'suspect' ? 'suspect AI' : 'human');
  const fewNote = result.sample_count < 6 ? '（样本较少仅供参考）' : '';
  return [
    `对象：${who} | 采样：${result.sample_count}条(${result.window_count}组窗口)${fewNote}`,
    `综合人机味：${result.overall_ai_pct}%（窗口 ${result.window_avg_pct}% / 单句 ${result.per_msg_avg_pct}% / 超线占比 ${result.flagged_rate_pct}%）`,
    `判定：${verdictLabel}（本地Laya探针，无需@不耗大模型）`,
  ].join('\n');
}

function readGateState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { groups: {} }; }
}

async function claimGate(file, groupId, now, aiPct, cooldownMs) {
  if (!file) return true;
  const lock = `${file}.lock`;
  let fd;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (let attempt = 0; attempt < 5; attempt++) {
      try { fd = fs.openSync(lock, 'wx', 0o600); break; }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      await delay(10);
    }
    if (fd == null) return false;
    const state = readGateState(file) || {};
    state.groups ||= {};
    const last = Number(state.groups[groupId]?.lastBlockedAt || 0);
    if (last > 0 && now - last < cooldownMs) return false;
    state.groups = Object.fromEntries(Object.entries(state.groups).filter(([, row]) => now - row.lastBlockedAt < cooldownMs));
    Object.defineProperty(state.groups, groupId, { value: { lastBlockedAt: now, lastAiPct: aiPct }, enumerable: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o640 });
    fs.renameSync(`${file}.tmp`, file);
    return true;
  } catch { return false; }
  finally {
    if (fd != null) {
      try { fs.closeSync(fd); } finally {
        try { fs.rmSync(lock, { force: true }); } catch { /* leave sends available */ }
      }
    }
  }
}

/**
 * 1-shot pre-send soft gate to suppress heavy AI-vibe drafts before they hit QQ.
 * Never loops: allows at most 1 intercept per group within `cooldownMs`, and honors `allow_ai_vibe: true`.
 */
export async function evaluatePreSendVibeGate({
  input,
  layaClient,
  stateFile = null,
  thresholdPct = AI_VIBE_DEFAULTS.gateThresholdPct,
  minChars = AI_VIBE_DEFAULTS.gateMinChars,
  cooldownMs = AI_VIBE_DEFAULTS.gateCooldownMs,
  now = Date.now(),
} = {}) {
  const hasGroup = input?.group_id != null && String(input.group_id).trim() !== '';
  const hasUser = input?.user_id != null && String(input.user_id).trim() !== '';
  if (!hasGroup || hasUser) return { blocked: false, skipped: 'not_group' };
  if (input?.allow_ai_vibe === true) return { blocked: false, skipped: 'explicit_allow' };

  const rawTexts = Array.isArray(input?.texts)
    ? input.texts
    : (typeof input?.text === 'string' && input.text.trim() ? [input.text] : []);
  if (!rawTexts.length) return { blocked: false, skipped: 'no_text' };

  const cleaned = rawTexts.map(cleanTextForVibe).filter(Boolean);
  const totalLen = cleaned.reduce((sum, s) => sum + s.length, 0);
  if (totalLen < minChars) return { blocked: false, skipped: 'too_short' };

  if (!layaClient || typeof layaClient.judgeAiVibe !== 'function') {
    return { blocked: false, skipped: 'no_laya' };
  }

  const groupId = String(input.group_id).trim();
  const result = await layaClient.judgeAiVibe(cleaned, { mode: 'hybrid', timeoutMs: 2500 });
  if (!result || !Number.isFinite(Number(result.overall_ai_pct))) {
    return { blocked: false, skipped: 'laya_unavailable' };
  }

  const aiPct = Number(result.overall_ai_pct);
  const highScore = aiPct >= thresholdPct;
  if (highScore && await claimGate(stateFile, groupId, now, aiPct, cooldownMs)) {
    return {
      blocked: true,
      ai_pct: aiPct,
      verdict: result.verdict,
      hint: `本地Laya探针检测到这条草稿人机味高达 ${aiPct}%（偏点评/科普/两段工整套话）。请立刻改写成更短更直白的大白话（像真人随口反问/吐槽，不收尾不点评，或干脆改发0字表情包/纯标点），换个新key重发；如果确实是必须认真解释的内容，带上 "allow_ai_vibe": true 直接发。`,
    };
  }

  const last = stateFile ? Number(readGateState(stateFile)?.groups?.[groupId]?.lastBlockedAt || 0) : 0;
  return {
    blocked: false,
    ai_pct: aiPct,
    verdict: result.verdict,
    withinCooldown: last > 0 && now - last < cooldownMs,
  };
}
