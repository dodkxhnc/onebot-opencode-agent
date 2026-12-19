import { messageText, hasBotMention, replyTarget } from './snowluma.js';
import { RISK_DEFAULTS, riskProbability } from './wake-risk.js';
import { BOT_STYLE_DEFAULTS } from './bot-style.js';
import { GROUP_BAN_REASON, GROUP_BAN_MAX_AGE_MS, groupMuteBlock } from './group-notices.js';

// Reasons that mean someone spoke to the bot on purpose.
export const DIRECT_REASONS = new Set(['mention', 'reply_to_me', 'name', 'private_message']);

export const WAKE_DEFAULTS = {
  contextMax: 24,
  contextTtlMs: 45 * 60_000,
  reviewDelayMs: 20_000,
  gatherMs: 8_000,
  questionWindowMs: 3 * 60_000,
  questionMaxChars: 16,
  // Legacy policy keys are consulted only by the offline safety net.
  globalHourLimit: 8,
  groupBanActivityMs: 2 * 60_000,
  cooldowns: {
    mention: 20_000,
    reply_to_me: 20_000,
    name: 30_000,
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
const SERVICE_RECEIPT = /^(?:[⏳⌛⚙]\ufe0f?\s*)?(?:系统服务重启中[，,。…\s]*)?消息已(?:进入队列|排队)(?:[，,]\s*(?:服务)?恢复后(?:将)?自动处理)?[。！!…\s]*$/u;
const INTERVENTION_WINDOW_MS = 4 * 60_000;
const INTERVENTION_COOLDOWN_MS = 10 * 60_000;
export const INTERVENTION_MAX_AGE_MS = 2 * 60_000;
// Keep in sync with the first-stage distress cues in services/laya_server.py.
const DISTRESS_CUE = /吓人|害怕|担惊|怕[的是成得]|恐[惧怖]|好怕|心里.{0,5}[凉慌堵]|疏远|伤心|难受|难过|委屈|焦虑|崩溃|想哭|失眠|撑不住|睡不着|在抖|发抖|(?:一宿|一夜|整晚)没睡/u;

export function isServiceReceipt(message) {
  return !message.notice_type && !message.addressed && !message.replyTo && !message.kinds?.length
    && SERVICE_RECEIPT.test(message.text?.trim());
}

export function interventionCoolingDown(group, now = Date.now()) {
  return Boolean(group.lastInterventionAt && now - group.lastInterventionAt < INTERVENTION_COOLDOWN_MS);
}

export function formatInterventionInput(recent, now = Date.now()) {
  const turns = recent.filter((m) => m.user_id && m.text.trim() && now - m.at <= INTERVENTION_WINDOW_MS);
  const peers = turns.filter((m) => !m.self);
  if (!turns.length || turns.at(-1) !== recent.at(-1) || turns.at(-1).self
    || new Set(peers.map((m) => m.user_id)).size < 2 || !peers.some((m) => DISTRESS_CUE.test(m.text))) return null;
  const speakers = new Map();
  for (const { user_id, self } of turns) {
    if (!speakers.has(user_id)) speakers.set(user_id, self ? '本机' : `群友${speakers.size + 1}`);
  }
  const quoted = new Map(turns.map((m) => [m.id, speakers.get(m.user_id)]));
  const text = turns.map((m) => {
    const target = m.replyTo && (quoted.get(m.replyTo) || '未知');
    return `${speakers.get(m.user_id)}${target ? `（回复${target}）` : ''}：${m.text.replace(/\s+/gu, ' ').slice(0, 250)}`;
  }).join('\n');
  return { text, turns };
}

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
  const between = earlier.filter((m) => !m.self && !m.notice_type && !isServiceReceipt(m) && m.seq > mine.seq);
  return between.length <= 2 ? mine : null;
}

// Highest-priority rule wins. Rules raise attention; they never certify a reply is wanted.
// `risk` is the caller's strike record for the person who sent `latest`: each full
// block of three chances multiplies the drop, never the reward.
export function classifyTrigger({ latest, group, policy = WAKE_DEFAULTS, now = Date.now(),
  selfIds = new Set(), laya = null, nameHit = false, random = Math.random, risk = null, onProbeVeto }) {
  if (!latest || latest.self || latest.notice_type || isServiceReceipt(latest)) return null;
  const riskPolicy = policy.risk || RISK_DEFAULTS;
  const chance = riskProbability(1, risk, riskPolicy);
  const hit = (reason, priority) => (chance >= 1 || random() < chance ? { reason, priority } : null);
  if (latest.addressed) return hit('mention', 'high');
  if (latest.replyTo && selfIds.has(String(latest.replyTo))) return hit('reply_to_me', 'high');
  if (nameHit) return hit('name', 'high');
  // Third-party replies are not ordinary openings; intervention is evaluated separately.
  if (latest.replyTo && !selfIds.has(String(latest.replyTo))) return null;
  const probeVeto = laya?.reason === 'probe_filtered';
  const baseCandidate = laya?.candidate || probeVeto;
  const question = previousQuestion(latest, group, now, policy);
  // A probe veto implies that the base model approved the turn; it only affects ambient wakes.
  if (question && baseCandidate && latest.text.length <= policy.questionMaxChars) {
    return hit('answer_question', 'medium');
  }
  if (isAcknowledgement(latest.text)) return null;
  // Group-bot markdown (welcome cards, inline keyboards) is not a conversation opening.
  if (latest.kinds?.some((kind) => ['markdown', 'inline_keyboard'].includes(kind))) return null;
  // Stickers, images and voice notes with no words are not an opening to chime in.
  if (!latest.text && latest.kinds?.length) return null;
  // A three-character fragment ("666", "弄你吗") has no conversational hook to join.
  if (latest.text.trim().length < 4) return null;
  if (baseCandidate && laya.topic === 'ordinary' && laya.sensitivity === 0) {
    const ambient = hit('laya_candidate', 'medium');
    if (!probeVeto) return ambient;
    if (ambient) onProbeVeto?.();
  }
  return null;
}

export function offlineWakeBlock({ reason, chat, now = Date.now(), recentTriggers = [], policy = WAKE_DEFAULTS, isolatedQuota = false }) {
  if (!DIRECT_REASONS.has(reason)) return 'offline_no_proactive';
  const privateChat = reason === 'private_message';
  const defaults = privateChat ? WAKE_DEFAULTS.private.cooldownMs : WAKE_DEFAULTS.cooldowns[reason];
  const requested = Number(privateChat ? policy.private.cooldownMs : policy.cooldowns[reason]);
  const window = Number.isFinite(requested) ? Math.max(defaults, requested) : defaults;
  if (chat.lastTriggerAt && now - chat.lastTriggerAt < window) return 'cooldown';
  const limit = privateChat ? WAKE_DEFAULTS.private.hourLimit : WAKE_DEFAULTS.globalHourLimit;
  const configured = Number(privateChat ? policy.private.hourLimit : policy.globalHourLimit);
  const cap = Number.isFinite(configured) ? (isolatedQuota && !privateChat ? configured : Math.min(limit, configured)) : limit;
  if (recentTriggers.filter((at) => now - at < 3_600_000).length >= cap) return privateChat ? 'private_hour_limit' : 'global_hour_limit';
  return null;
}

export function groupBanOpportunity({ notice, group, botId, policy = WAKE_DEFAULTS, now = Date.now() }) {
  if (!policy || policy.muted || policy.enabled === false || !groupBanEnabled(policy) || groupMuteBlock(group, now)) return false;
  if (notice.type !== GROUP_BAN_REASON || notice.subtype !== 'ban' || notice.userId === '0'
    || !botId || notice.userId === String(botId) || now - notice.at > GROUP_BAN_MAX_AGE_MS) return false;
  return group.context.some((m) => !m.self && !m.notice_type && !isServiceReceipt(m) && m.user_id === notice.userId
    && m.at >= notice.at - policy.groupBanActivityMs && m.at <= now);
}

export function groupBanEnabled(policy) {
  // An old explicit opt-out remains an opt-out; positive values no longer represent chances.
  return policy.groupBanEnabled ?? !(Number(policy.groupBanProbability) <= 0);
}

export function mergeIncrement(group, cursor) {
  return (group?.context || []).filter((m) => !m.self && m.seq > (cursor || 0));
}

export function describeMessage(message) {
  const suffix = message.kinds?.length ? `[${message.kinds.join(',')}]` : '';
  return `${message.self ? '我' : message.name || message.user_id}: ${message.text}${suffix}`.trim();
}
