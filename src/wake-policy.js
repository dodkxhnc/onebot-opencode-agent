import { messageText, hasBotMention, replyTarget } from './snowluma.js';
import { RISK_DEFAULTS, riskProbability } from './wake-risk.js';
import { BOT_STYLE_DEFAULTS } from './bot-style.js';

// Reasons that mean someone spoke to the bot on purpose.
export const DIRECT_REASONS = new Set(['mention', 'reply_to_me', 'name', 'private_message']);

// Wake rules are deliberately cheap and deterministic; Laya only supplies a hint.
export const WAKE_DEFAULTS = {
  contextMax: 24,
  contextTtlMs: 45 * 60_000,
  activeWindowMs: 10 * 60_000,
  reviewDelayMs: 20_000,
  reviewIntervalMs: 60_000,
  gatherMs: 8_000,
  questionWindowMs: 3 * 60_000,
  questionMaxChars: 16,
  lowProbability: 0.04,
  lowProbabilityMinMessages: 3,
  globalHourLimit: 8,
  globalLowProbHourLimit: 2,
  cooldowns: {
    mention: 20_000,
    reply_to_me: 20_000,
    name: 30_000,
    private_message: 6_000,
    answer_question: 4 * 60_000,
    laya_candidate: 20 * 60_000,
    low_prob: 90 * 60_000,
  },
  private: {
    enabled: true,
    gatherMs: 6_000,
    cooldownMs: 6_000,
    hourLimit: 30,
    allowNonFriends: false,
    ownerIds: [],
  },
  friendRequests: {
    enabled: true,
    incubateMs: 24 * 60 * 60_000,
    pollDoubtIntervalMs: 3 * 60_000,
    sweepIntervalMs: 5 * 60_000,
    maxHistorySnippets: 15,
    recheckBeforeReject: true,
  },
  risk: { ...RISK_DEFAULTS },
  botStyle: { ...BOT_STYLE_DEFAULTS },
};

const trimmed = (value, size) => String(value ?? '').trim().slice(0, size);

const ACKNOWLEDGEMENT = /^(?:谢谢|谢了|多谢|感谢|好的?|好滴|好吧|嗯+|哦+|噢+|收到|了解|ok|okay|行|可以|确实|哈哈+|嘿嘿+|笑死|牛逼?|666+|thx|thanks|晚安|早安|早|对|是|没有|没事)[。.!！~～\s]*$/iu;

export function isAcknowledgement(text) {
  return ACKNOWLEDGEMENT.test(trimmed(text, 100));
}

export function isQuestion(text) {
  const value = trimmed(text, 200);
  if (!value) return false;
  if (/.+[?？]\s*$/u.test(value)) return true;
  if (/(?:吗|呢|嘛|么|没有)\s*$/u.test(value)) return true;
  return /(?:什么|啥|哪|谁|怎么|为什么|多少|几点|如何)/u.test(value) && !/[。！!]\s*$/u.test(value);
}

export function normalizeMessage(event, { seq, botId, now = Date.now() } = {}) {
  const self = event.post_type === 'message_sent' || (botId != null && String(event.user_id) === String(botId));
  const segments = Array.isArray(event.message) ? event.message : [];
  const reply = replyTarget(event);
  return {
    seq,
    id: String(event.message_id ?? ''),
    user_id: String(event.user_id ?? ''),
    name: trimmed(event.sender?.card || event.sender?.nickname || '', 60),
    text: trimmed(messageText(event), 600),
    kinds: segments.filter((s) => !['text', 'at', 'reply', 'face'].includes(s.type)).map((s) => s.type).slice(0, 4),
    at: now,
    self,
    addressed: hasBotMention(event, botId),
    ...(reply != null ? { replyTo: String(reply) } : {}),
  };
}

function previousQuestion(latest, group, now, policy) {
  const earlier = (group?.context || []).filter((m) => m.seq < latest.seq);
  const mine = [...earlier].reverse().find((m) => m.self);
  if (!mine || now - mine.at > policy.questionWindowMs || !isQuestion(mine.text)) return null;
  const between = earlier.filter((m) => !m.self && m.seq > mine.seq);
  return between.length <= 2 ? mine : null;
}

// Highest-priority rule wins. Rules raise attention; they never certify a reply is wanted.
// `risk` is the caller's strike record for the person who sent `latest`: each full
// block of three chances multiplies the drop, never the reward.
export function classifyTrigger({ latest, group, policy = WAKE_DEFAULTS, now = Date.now(),
  selfIds = new Set(), laya = null, nameHit = false, random = Math.random, risk = null }) {
  if (!latest || latest.self) return null;
  const riskPolicy = policy.risk || RISK_DEFAULTS;
  const chance = riskProbability(1, risk, riskPolicy);
  const lowChance = riskProbability(policy.lowProbability, risk, riskPolicy);
  const hit = (reason, priority) => (chance >= 1 || random() < chance ? { reason, priority } : null);
  if (latest.addressed) return hit('mention', 'high');
  if (latest.replyTo && selfIds.has(String(latest.replyTo))) return hit('reply_to_me', 'high');
  if (nameHit) return hit('name', 'high');
  // A reply aimed at someone else is that person's conversation, not an opening for us.
  if (latest.replyTo && !selfIds.has(String(latest.replyTo))) return null;
  const question = previousQuestion(latest, group, now, policy);
  if (question && laya?.candidate && latest.text.length <= policy.questionMaxChars) {
    return hit('answer_question', 'medium');
  }
  if (isAcknowledgement(latest.text)) return null;
  // Group-bot markdown (welcome cards, inline keyboards) is not a conversation opening.
  if (latest.kinds?.some((kind) => ['markdown', 'inline_keyboard'].includes(kind))) return null;
  // Stickers, images and voice notes with no words are not an opening to chime in.
  if (!latest.text && latest.kinds?.length) return null;
  // A three-character fragment ("666", "弄你吗") has no conversational hook to join.
  if (latest.text.trim().length < 4) return null;
  if (laya?.candidate && laya.topic === 'ordinary' && laya.sensitivity === 0) {
    return hit('laya_candidate', 'medium');
  }
  if (laya && laya.sensitivity > 0) return null;
  const active = countRecent(group, now - policy.activeWindowMs);
  if (active >= policy.lowProbabilityMinMessages && random() < lowChance) {
    return { reason: 'low_prob', priority: 'low' };
  }
  return null;
}

export function cooldownBlock({ reason, group, now = Date.now(), recentTriggers = [],
  lowProbTriggers = [], policy = WAKE_DEFAULTS }) {
  const window = policy.cooldowns[reason] ?? 0;
  const last = reason === 'low_prob' ? group?.lastLowProbAt : group?.lastTriggerAt;
  if (last && now - last < window) return 'cooldown';
  if (reason === 'low_prob') {
    const recentLow = lowProbTriggers.filter((at) => now - at < 3_600_000).length;
    if (recentLow >= policy.globalLowProbHourLimit) return 'global_low_prob_limit';
  }
  // The hourly budget throttles autonomous chatter, never a direct address:
  // being @-ed or answered deserves a reply even in a busy hour.
  if (DIRECT_REASONS.has(reason)) return null;
  if (recentTriggers.filter((at) => now - at < 3_600_000).length >= policy.globalHourLimit) return 'global_hour_limit';
  return null;
}

export function mergeIncrement(group, cursor) {
  return (group?.context || []).filter((m) => !m.self && m.seq > (cursor || 0));
}

export function countRecent(group, since) {
  return (group?.context || []).filter((m) => !m.self && (m.at || 0) >= since).length;
}

export function describeMessage(message) {
  const suffix = message.kinds?.length ? `[${message.kinds.join(',')}]` : '';
  return `${message.self ? '我' : message.name || message.user_id}: ${message.text}${suffix}`.trim();
}
