import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Compute a short content hash of the active agent prompt file so future
 * fine-tuning runs can strictly filter samples by exact prompt version.
 */
export function computePromptVersion(agentName, { opencodeHome = '', workDir = '' } = {}) {
  const safeName = String(agentName || '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!safeName) return { prompt_sha: null, prompt_file: null };
  const candidates = [];
  if (opencodeHome) candidates.push(path.join(opencodeHome, '.config', 'opencode', 'agents', `${safeName}.md`));
  if (workDir) {
    candidates.push(path.join(workDir, '.opencode', 'agents', `${safeName}.md`));
    candidates.push(path.join(workDir, 'agents', `${safeName}.md`));
  }
  for (const file of candidates) {
    try {
      const content = fs.readFileSync(file, 'utf8');
      const prompt_sha = crypto.createHash('sha256').update(content).digest('hex').slice(0, 12);
      return { prompt_sha, prompt_file: file };
    } catch { /* try next */ }
  }
  return { prompt_sha: null, prompt_file: null };
}

export function fileByteSize(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}

/**
 * Read only the newly appended bytes of ledger.jsonl since `startOffset`
 * and summarize actual QQ send outcomes for the target group/user during this turn.
 */
export function summarizeLedgerTurn(ledgerFile, {
  chatType = 'group',
  groupId = null,
  userId = null,
  sinceAt = 0,
  startOffset = 0,
} = {}) {
  const result = { sent: 0, failed: 0, messages_sent: 0 };
  let chunk = '';
  try {
    const stat = fs.statSync(ledgerFile);
    const offset = startOffset > 0 && startOffset <= stat.size ? startOffset : 0;
    const len = stat.size - offset;
    if (len <= 0) return result;
    const fd = fs.openSync(ledgerFile, 'r');
    try {
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, offset);
      chunk = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return result;
  }

  const targetGroup = groupId != null ? String(groupId) : null;
  const targetUser = userId != null ? String(userId) : null;
  for (const line of chunk.split('\n')) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const at = Number(rec.at || 0);
    if (sinceAt && at && at < sinceAt - 2000) continue;
    if (chatType === 'private') {
      if (targetUser && String(rec.user_id || '') !== targetUser) continue;
    } else if (chatType === 'group') {
      if (targetGroup && String(rec.group_id || '') !== targetGroup) continue;
    }
    if (rec.status === 'sent') {
      result.sent++;
      result.messages_sent += Number(rec.sent_count || 1);
    } else if (rec.status === 'failed' || rec.status === 'partial_failed') {
      result.failed++;
    }
  }
  return result;
}

/**
 * Extract compact metadata from OpenCode assistant messages generated during a turn.
 */
export function extractAssistantTurnMeta(messages, { sinceAt = 0, strictTurn = false } = {}) {
  if (!Array.isArray(messages) || !messages.length) {
    return { error: null, reply_text: null, agent: null, model: null };
  }
  const turnMsgs = messages.filter((m) => {
    const created = Number(m?.time?.created || 0);
    if (strictTurn && sinceAt) return created >= sinceAt;
    return !sinceAt || !created || created >= sinceAt - 2000;
  });
  const pool = turnMsgs.length || strictTurn ? turnMsgs : messages.slice(0, 1);

  let error = null;
  let reply_text = null;
  let agent = null;
  let model = null;
  let sendAttempted = false;

  for (const m of pool) {
    if (strictTurn && Array.isArray(m?.content)) {
      sendAttempted ||= m.content.some((part) => part?.type === 'tool' && /\bwake\.js\s+send\b/.test(JSON.stringify(part.state?.input ?? part.input ?? {})));
    }
    if (!agent && m?.agent) agent = String(m.agent);
    if (!model && m?.model?.id) {
      const prov = m.model.providerID ? `${m.model.providerID}/` : '';
      const variant = m.model.variant ? `:${m.model.variant}` : '';
      model = `${prov}${m.model.id}${variant}`;
    }
    if (!error && m?.error) {
      error = typeof m.error === 'string'
        ? m.error.slice(0, 160)
        : JSON.stringify(m.error).slice(0, 160);
    }
    if (!reply_text && Array.isArray(m?.content)) {
      for (let i = m.content.length - 1; i >= 0; i--) {
        const part = m.content[i];
        if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
          reply_text = part.text.trim().replace(/\s+/g, ' ').slice(0, 80);
          break;
        }
      }
    } else if (!reply_text && typeof m?.content === 'string' && m.content.trim()) {
      reply_text = m.content.trim().replace(/\s+/g, ' ').slice(0, 80);
    }
  }
  return { error, reply_text, agent, model, ...(strictTurn ? { sendAttempted } : {}) };
}

function normalizeLayaSnapshot(entry) {
  const l = entry?.laya;
  if (!l || typeof l !== 'object') return null;
  const task = l.task
    || (entry.chat_type === 'friend_request' ? 'friend'
      : entry.reason === 'name' ? 'address'
        : 'judge');
  const output = l.output !== undefined
    ? l.output
    : (l.relation ? { relation: l.raw || l.relation } : null);
  return {
    task,
    input: typeof l.input === 'string' ? l.input.slice(-4000) : null,
    output,
  };
}

/**
 * Build a clean, self-contained telemetry record suitable for future Laya distillation
 * and fine-tuning. Non-authoritative outcomes (stale skips, runner/API errors, send failures)
 * are explicitly flagged `trainable: false` so noisy labels never enter training.
 */
export function buildDecisionRecord({
  entry,
  now = Date.now(),
  agent = null,
  model = null,
  promptSha = null,
  sessionId = null,
  turn = null,
  isFreshSession = false,
  contextTokens = 0,
  elapsedMs = null,
  ledgerSummary = null,
  assistantMeta = null,
  friendRecord = null,
  staleReason = null,
  turnError = null,
} = {}) {
  const chatType = entry?.chat_type || 'group';
  const reason = entry?.reason || null;
  const sent = Number(ledgerSummary?.sent || 0);
  const failed = Number(ledgerSummary?.failed || 0);
  const messagesSent = Number(ledgerSummary?.messages_sent || 0);
  const errStr = turnError
    ? String(turnError).slice(0, 160)
    : (assistantMeta?.error || null);

  let outcome = 'skipped';
  let trainable = false;
  let teacher = null;

  if (staleReason) {
    outcome = 'stale_skipped';
    trainable = false;
  } else if (errStr) {
    outcome = 'turn_error';
    trainable = false;
  } else if (chatType === 'friend_request') {
    const status = friendRecord?.status || null;
    if (status === 'approved') {
      outcome = 'approved';
      trainable = true;
      teacher = { friend_decision: 'approved', relation: 'related' };
    } else if (status === 'rejected') {
      outcome = 'rejected';
      trainable = true;
      teacher = { friend_decision: 'rejected' };
    } else if (status === 'incubating') {
      outcome = 'deferred';
      trainable = false;
      teacher = { friend_decision: 'deferred' };
    } else {
      outcome = 'undecided';
      trainable = false;
    }
  } else if (sent > 0) {
    outcome = 'replied';
    trainable = true;
  } else if (failed > 0) {
    outcome = 'send_failed';
    trainable = false;
  } else {
    outcome = 'skipped';
    trainable = true;
  }

  const specialGroupWake = reason === 'group_ban' || reason === 'intervene';
  if (specialGroupWake) trainable = false;
  if (trainable && chatType !== 'friend_request') {
    if (reason === 'laya_candidate' || reason === 'low_prob' || reason === 'answer_question') {
      teacher = { speech: outcome === 'replied' ? 'reply' : 'silent' };
    } else if (reason === 'name') {
      teacher = { address: outcome === 'replied' ? 'bot' : 'other' };
    } else {
      teacher = { responded: outcome === 'replied' };
    }
  }

  return {
    v: 1,
    ts: now,
    wake_n: entry?.n ?? null,
    wake_id: entry?.id ?? null,
    wake_at: entry?.at ?? null,
    chat_type: chatType,
    group_id: entry?.group_id != null ? String(entry.group_id) : null,
    user_id: entry?.user_id != null ? String(entry.user_id) : null,
    request_id: entry?.request_id ?? null,
    reason,
    agent: assistantMeta?.agent || agent || null,
    model: assistantMeta?.model || model || null,
    prompt_sha: promptSha || null,
    session_id: sessionId || null,
    turn: turn ?? null,
    is_fresh_session: Boolean(isFreshSession),
    context_tokens: Number(contextTokens || 0),
    elapsed_ms: elapsedMs != null ? Math.round(elapsedMs) : null,
    new_count: Array.isArray(entry?.new) ? entry.new.length : 0,
    context_count: Array.isArray(entry?.context) ? entry.context.length : 0,
    laya: specialGroupWake ? null : normalizeLayaSnapshot(entry),
    outcome,
    sent_count: sent,
    messages_sent: messagesSent,
    failed_count: failed,
    assistant_text: assistantMeta?.reply_text || null,
    error: errStr,
    stale_reason: staleReason || null,
    trainable,
    teacher,
  };
}

export function appendDecisionLog(file, record) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o640 });
}
