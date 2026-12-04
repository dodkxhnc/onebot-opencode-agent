import crypto from 'node:crypto';
import fs from 'node:fs';

export const FRIEND_REQUEST_DEFAULTS = {
  enabled: true,
  incubateMs: 24 * 60 * 60_000,
  pollDoubtIntervalMs: 3 * 60_000,
  sweepIntervalMs: 5 * 60_000,
  maxHistorySnippets: 15,
  recheckBeforeReject: true,
};

export const TERMINAL_FRIEND_STATUSES = new Set(['approved', 'rejected', 'expired_rejected']);

export function makeRequestId(userId, kind, flag) {
  const hash = crypto.createHash('sha256').update(`${kind}:${flag}`).digest('hex').slice(0, 8);
  return `fr-${String(userId)}-${hash}`;
}

export function loadFriendRequests(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && Array.isArray(parsed.requests)) return parsed;
  } catch { /* missing or partial */ }
  return { requests: [] };
}

export function saveFriendRequests(file, store) {
  const payload = { requests: Array.isArray(store?.requests) ? store.requests.slice(-300) : [] };
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(payload, null, 2), { mode: 0o640 });
  fs.renameSync(`${file}.tmp`, file);
}

export function upsertFriendRequest(store, incoming, { now = Date.now() } = {}) {
  store.requests ||= [];
  const userId = String(incoming.user_id ?? '').trim();
  const kind = incoming.kind === 'doubt' ? 'doubt' : 'normal';
  const flag = String(incoming.flag ?? '').trim();
  if (!userId || !flag) throw new Error('Invalid friend request: user_id and flag required');

  // Exact same request (same kind + flag)
  const exact = store.requests.find((r) => r.kind === kind && r.flag === flag);
  if (exact) {
    exact.lastSeenAt = now;
    if (!exact.nick && incoming.nick) exact.nick = String(incoming.nick).slice(0, 80);
    if (!exact.comment && incoming.comment) exact.comment = String(incoming.comment).slice(0, 300);
    return { record: exact, isNew: false };
  }

  // Same user already has an active (non-terminal) request: update its latest flag without resetting incubation timer
  const active = store.requests.find((r) => r.user_id === userId && !TERMINAL_FRIEND_STATUSES.has(r.status));
  if (active) {
    active.flag = flag;
    active.kind = kind;
    active.lastSeenAt = now;
    if (incoming.nick) active.nick = String(incoming.nick).slice(0, 80);
    if (incoming.comment) active.comment = String(incoming.comment).slice(0, 300);
    if (incoming.source) active.source = String(incoming.source).slice(0, 80);
    if (incoming.reason) active.reason = String(incoming.reason).slice(0, 160);
    if (incoming.group_code) active.group_code = String(incoming.group_code).slice(0, 30);
    return { record: active, isNew: false };
  }

  const receivedAt = Number(incoming.receivedAt) > 0 ? Number(incoming.receivedAt) : now;
  const record = {
    id: makeRequestId(userId, kind, flag),
    user_id: userId,
    nick: String(incoming.nick || '').slice(0, 80),
    comment: String(incoming.comment || '').slice(0, 300),
    source: String(incoming.source || '').slice(0, 80),
    reason: String(incoming.reason || '').slice(0, 160),
    group_code: String(incoming.group_code || '').slice(0, 30),
    kind,
    flag,
    receivedAt,
    firstSeenAt: now,
    lastSeenAt: now,
    status: 'pending_eval',
    rejectAfter: null,
    evidence: null,
    laya: null,
    stageReason: null,
    wakeId: null,
    decidedAt: null,
    decidedBy: null,
    decisionNote: null,
  };
  store.requests.push(record);
  return { record, isNew: true };
}

function cleanSnippetText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 160);
}

/**
 * Aggregate historical evidence of whether `applicantId` has interacted with the bot before.
 * Sources: in-memory group/private contexts, persisted wake queue history, outbox ledger,
 * cross-session memory.md, and optional freshly fetched common-group message history.
 */
export function buildApplicantEvidence({
  applicantId,
  groups = {},
  privates = {},
  queueHistory = [],
  ledgerEntries = [],
  memoryText = '',
  extraGroupMessages = [],
  commonGroups = [],
  botId = '',
  maxSnippets = FRIEND_REQUEST_DEFAULTS.maxHistorySnippets,
}) {
  const uid = String(applicantId);
  const botStr = String(botId || '');

  const selfMsgIds = new Set();
  const botRepliedToIds = new Set();
  for (const entry of ledgerEntries || []) {
    if (entry?.status === 'sent') {
      if (entry.message_id != null) selfMsgIds.add(String(entry.message_id));
      if (entry.reply_to != null) botRepliedToIds.add(String(entry.reply_to));
    }
  }

  const seenMsgKeys = new Set();
  const snippets = [];
  let totalMatches = 0;
  let directInteractions = 0;

  function scanMessageList(messages, { chatType = 'group', groupId = '', groupName = '' } = {}) {
    if (!Array.isArray(messages) || !messages.length) return;
    // First pass: collect self message ids inside this window
    for (const m of messages) {
      if (m?.self || (botStr && String(m?.user_id) === botStr)) {
        if (m.id != null) selfMsgIds.add(String(m.id));
        if (m.replyTo != null) botRepliedToIds.add(String(m.replyTo));
      }
    }
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (!m || String(m.user_id) !== uid || m.self) continue;
      const text = cleanSnippetText(m.text);
      const dedupKey = m.id
        ? `${chatType}:${groupId}:id:${m.id}`
        : `${chatType}:${groupId}:t:${m.at || 0}:${text.slice(0, 40)}`;
      if (seenMsgKeys.has(dedupKey)) continue;
      seenMsgKeys.add(dedupKey);
      totalMatches++;

      // Determine whether this message directly interacted with the bot
      const repliedToBot = Boolean(m.replyTo && selfMsgIds.has(String(m.replyTo)));
      const botRepliedToThis = Boolean(m.id && botRepliedToIds.has(String(m.id)));
      const nearbyBot = messages.slice(Math.max(0, i - 2), Math.min(messages.length, i + 3)).find(
        (other) => other && (other.self || (botStr && String(other.user_id) === botStr)),
      );
      const direct = chatType === 'private' || Boolean(m.addressed) || repliedToBot || botRepliedToThis;
      if (direct) directInteractions++;

      snippets.push({
        chat_type: chatType,
        ...(groupId ? { group_id: String(groupId) } : {}),
        ...(groupName ? { group_name: String(groupName).slice(0, 40) } : {}),
        id: m.id ? String(m.id) : undefined,
        at: Number(m.at) || 0,
        name: String(m.name || '').slice(0, 40),
        text: text || (Array.isArray(m.kinds) && m.kinds.length ? `[${m.kinds.join(',')}]` : '(空)'),
        direct,
        ...(m.addressed ? { addressed: true } : {}),
        ...(repliedToBot ? { replied_to_bot: true } : {}),
        ...(botRepliedToThis ? { bot_replied: true } : {}),
        ...(nearbyBot && cleanSnippetText(nearbyBot.text)
          ? { nearby_bot: cleanSnippetText(nearbyBot.text).slice(0, 100) }
          : {}),
      });
    }
  }

  // 1. In-memory group contexts
  for (const [gid, g] of Object.entries(groups || {})) {
    scanMessageList(g?.context || [], { chatType: 'group', groupId: gid });
  }

  // 2. In-memory private chat context with this user
  if (privates?.[uid]?.context?.length) {
    scanMessageList(privates[uid].context, { chatType: 'private' });
  }

  // 3. Persisted queue.jsonl history (survives restarts, preserves older wakes)
  for (const q of queueHistory || []) {
    if (!q || q.chat_type === 'friend_request') continue;
    const combined = [...(Array.isArray(q.context) ? q.context : []), ...(Array.isArray(q.new) ? q.new : [])];
    if (q.chat_type === 'private' && String(q.user_id) === uid) {
      scanMessageList(combined, { chatType: 'private' });
    } else if (q.group_id) {
      scanMessageList(combined, { chatType: 'group', groupId: String(q.group_id) });
    }
  }

  // 4. Freshly fetched common-group message history
  for (const batch of extraGroupMessages || []) {
    scanMessageList(batch?.messages || [], {
      chatType: 'group',
      groupId: String(batch?.groupId || ''),
      groupName: String(batch?.groupName || ''),
    });
  }

  // 5. Cross-session memory.md check (strictly by QQ user_id to prevent name-collision spoofing)
  const mem = String(memoryText || '');
  const memoryMentioned = Boolean(uid && new RegExp(`(?<!\\d)${uid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\d)`).test(mem));

  // Prioritize direct interactions first, then most recent
  snippets.sort((a, b) => {
    if (a.direct !== b.direct) return a.direct ? -1 : 1;
    return (b.at || 0) - (a.at || 0);
  });

  const normalizedGroups = (commonGroups || []).map((g) => ({
    group_id: String(g.group_id),
    group_name: String(g.group_name || '').slice(0, 50),
    card: String(g.card || '').slice(0, 40),
  }));

  return {
    totalMatches,
    directInteractions,
    memoryMentioned,
    commonGroups: normalizedGroups,
    snippets: snippets.slice(0, maxSnippets),
  };
}

export function formatLayaFriendInput({ request, evidence, bot = {} }) {
  const payload = {
    bot: { id: String(bot.id || ''), nickname: String(bot.nickname || '') },
    applicant: {
      user_id: String(request.user_id),
      nick: String(request.nick || ''),
      comment: String(request.comment || '').slice(0, 200),
      source: String(request.source || ''),
      kind: request.kind,
    },
    history_summary: {
      total_messages_found: evidence.totalMatches,
      direct_interactions_with_bot: evidence.directInteractions,
      memory_mentioned: evidence.memoryMentioned,
      common_groups: (evidence.commonGroups || []).slice(0, 6),
    },
    history_snippets: (evidence.snippets || []).slice(0, 8).map((s) => ({
      where: s.chat_type === 'private' ? 'private' : `group:${s.group_id}`,
      direct: s.direct,
      text: s.text.slice(0, 120),
      ...(s.nearby_bot ? { bot: s.nearby_bot.slice(0, 80) } : {}),
    })),
  };
  return JSON.stringify(payload).slice(0, 3600);
}

/**
 * Two-stage friend request gate:
 * - Never auto-approves!
 * - Completely absent from history OR Laya judges `none` => incubate for 24h (`incubateMs`), then auto-reject.
 * - Laya judges `related` (with actual history evidence) => hand off to bot (`awaiting_bot`) to inspect history and decide.
 * - Laya `uncertain` / unavailable => only hand off to bot if direct historical interaction exists; otherwise incubate.
 */
export function decideFriendStage({
  request,
  evidence,
  layaResult = null,
  now = Date.now(),
  incubateMs = FRIEND_REQUEST_DEFAULTS.incubateMs,
}) {
  const baseAt = Number(request?.receivedAt) > 0 ? Number(request.receivedAt) : now;
  const rejectAfter = baseAt + incubateMs;
  const relation = layaResult?.relation || null;

  // Hard rule: zero historical presence => incubate and auto-reject after 1 day.
  if ((evidence?.totalMatches || 0) === 0 && !evidence?.memoryMentioned) {
    return {
      status: 'incubating',
      rejectAfter,
      stageReason: relation === 'none' ? 'no_history_laya_none' : 'no_history',
      relation: relation || 'none',
    };
  }

  // Laya explicitly judged unrelated => incubate and auto-reject after 1 day.
  if (relation === 'none') {
    return {
      status: 'incubating',
      rejectAfter,
      stageReason: 'laya_none',
      relation: 'none',
    };
  }

  // Laya judged related (and history exists) => let bot review history and decide.
  if (relation === 'related') {
    return {
      status: 'awaiting_bot',
      rejectAfter: null,
      stageReason: 'laya_related',
      relation: 'related',
    };
  }

  // Laya uncertain or unavailable: escalate to bot only if real direct interaction or memory mention exists.
  if ((evidence?.directInteractions || 0) >= 1 || evidence?.memoryMentioned) {
    return {
      status: 'awaiting_bot',
      rejectAfter: null,
      stageReason: relation ? 'laya_uncertain_with_direct_history' : 'laya_unavailable_with_direct_history',
      relation: relation || 'unavailable',
    };
  }

  return {
    status: 'incubating',
    rejectAfter,
    stageReason: relation ? 'laya_uncertain_no_direct' : 'laya_unavailable_no_direct',
    relation: relation || 'unavailable',
  };
}

export async function applyFriendDecision({
  record,
  approve,
  defer = false,
  note = '',
  decidedBy = 'bot',
  client,
  now = Date.now(),
  incubateMs = FRIEND_REQUEST_DEFAULTS.incubateMs,
}) {
  if (!record) throw new Error('Friend request not found');
  if (TERMINAL_FRIEND_STATUSES.has(record.status)) {
    return { duplicate: true, record };
  }
  if (defer) {
    record.status = 'incubating';
    record.rejectAfter = now + incubateMs;
    record.decisionNote = String(note || '暂缓观察，沉淀后再处理').slice(0, 200);
    record.decidedBy = decidedBy;
    return { deferred: true, record };
  }

  const action = record.kind === 'doubt' ? 'set_doubt_friends_add_request' : 'set_friend_add_request';
  await client.call(action, { flag: record.flag, approve: Boolean(approve) });

  record.status = approve
    ? 'approved'
    : (decidedBy === 'daemon_incubate_timeout' ? 'expired_rejected' : 'rejected');
  record.decidedAt = now;
  record.decidedBy = decidedBy;
  record.decisionNote = String(note || (approve ? '已同意好友申请' : '已拒绝好友申请')).slice(0, 200);
  record.rejectAfter = null;
  return { duplicate: false, action, approve: Boolean(approve), record };
}
