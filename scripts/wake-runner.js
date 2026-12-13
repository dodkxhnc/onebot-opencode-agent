import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  RUNNER_DEFAULTS,
  wakeChatKey,
  noticeWakeBlock,
  coalescePendingWakes,
  shouldHydrateChat,
  formatWakePrompt,
  readJsonSafe,
  writeJsonAtomic,
  readQueueEntries,
  ensureHealthySession,
} from '../src/wake-runner.js';
import { GROUP_BAN_REASON, persistedGroupMuteBlock } from '../src/group-notices.js';
import { INTERVENTION_MAX_AGE_MS } from '../src/wake-policy.js';
import {
  computePromptVersion,
  fileByteSize,
  summarizeLedgerTurn,
  extractAssistantTurnMeta,
  buildDecisionRecord,
  appendDecisionLog,
} from '../src/decision-log.js';
import {
  MEMORY_DEFAULTS,
  loadMemoryProfile,
  formatMemoryCard,
  recallHistory,
  extractVisionCaptions,
  appendHistoryCaption,
  distillChatMemory,
} from '../src/memory.js';
import { distillGroupVibe } from '../src/style-distill.js';
import { readOpenCodeProviderByName } from '../src/config.js';
import { DEFAULT_STICKERS_DIR, summarizeStickers } from '../src/stickers.js';

const execFileAsync = promisify(execFile);
const root = path.resolve(import.meta.dirname, '..');
const dataDir = path.resolve(process.env.WAKE_DATA_DIR || path.join(root, 'data/wake'));
const queueFile = path.join(dataDir, 'queue.jsonl');
const deliveredFile = path.join(dataDir, 'delivered.json');
const stateFile = path.join(dataDir, 'runner-state.json');
const lockFile = path.join(dataDir, 'runner.lock');
const memoryFile = path.join(dataDir, 'memory.md');
const ledgerFile = path.join(dataDir, 'ledger.jsonl');
const friendRequestsFile = path.join(dataDir, 'friend-requests.json');
const decisionsFile = path.join(dataDir, 'decisions.jsonl');
const noticeDecisionsFile = path.join(dataDir, 'notice-decisions.jsonl');
const wakeStateFile = path.join(dataDir, 'state.json');
const policyFile = path.join(dataDir, 'policy.json');

const OPENCODE_BIN = process.env.OPENCODE_BIN || 'opencode';
const OPENCODE_HOME = process.env.OPENCODE_HOME || process.env.HOME || os.homedir();
const WORK_DIR = process.env.RUNNER_WORK_DIR || root;
const AGENT_NAME = process.env.RUNNER_AGENT || RUNNER_DEFAULTS.agent;
const MODEL_CONFIG = (process.env.RUNNER_MODEL_PROVIDER && process.env.RUNNER_MODEL_ID)
  ? {
      providerID: process.env.RUNNER_MODEL_PROVIDER,
      id: process.env.RUNNER_MODEL_ID,
      ...(process.env.RUNNER_MODEL_VARIANT ? { variant: process.env.RUNNER_MODEL_VARIANT } : {}),
    }
  : RUNNER_DEFAULTS.model;
const MAX_CONTEXT_TOKENS = Number(process.env.RUNNER_MAX_CONTEXT_TOKENS || RUNNER_DEFAULTS.maxContextTokens);
const MAX_TURNS = Number(process.env.RUNNER_MAX_TURNS || RUNNER_DEFAULTS.maxTurns);
const MAX_WAKE_AGE_MS = Number(process.env.RUNNER_MAX_WAKE_AGE_MS || RUNNER_DEFAULTS.maxWakeAgeMs);

const DISTILL_ENABLED = process.env.MEMORY_DISTILL_ENABLED !== '0';
const DISTILL_PROVIDER = process.env.MEMORY_DISTILL_PROVIDER || MODEL_CONFIG?.providerID || '';
const DISTILL_MODEL = process.env.MEMORY_DISTILL_MODEL || MODEL_CONFIG?.id || MEMORY_DEFAULTS.distillModel;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function skipBlockedGroupWake(entry) {
  if (!entry.group_id || (entry.chat_type && entry.chat_type !== 'group')) return false;
  const blocked = persistedGroupMuteBlock(wakeStateFile, entry.group_id)
    || (entry.reason === GROUP_BAN_REASON && noticeWakeBlock(entry, readJsonSafe(policyFile, {})));
  if (!blocked) return false;
  writeJsonAtomic(deliveredFile, { n: entry.n, id: entry.id, at: entry.at, skipped: blocked });
  console.log(JSON.stringify({ event: 'wake-skipped-blocked', n: entry.n, group_id: entry.group_id, reason: entry.reason, blocked }));
  return true;
}

function skipStaleWake(entry, outcomeFile) {
  const isIntervention = entry.reason === 'intervene';
  let maxAge = MAX_WAKE_AGE_MS;
  if (entry.chat_type === 'friend_request') maxAge = Math.max(maxAge, 24 * 3600_000);
  else if (isIntervention) maxAge = Math.min(maxAge, INTERVENTION_MAX_AGE_MS);
  const ageMs = Date.now() - Number((isIntervention ? entry.trigger_at ?? entry.at : entry.at) || 0);
  if (!(ageMs > maxAge)) return false;
  writeJsonAtomic(deliveredFile, { n: entry.n, id: entry.id, at: entry.at, skipped: 'stale' });
  console.log(JSON.stringify({ event: 'wake-skipped-stale', n: entry.n, chat_type: entry.chat_type || 'group', group_id: entry.group_id, user_id: entry.user_id, ageMs }));
  try {
    const promptVer = computePromptVersion(AGENT_NAME, { opencodeHome: OPENCODE_HOME, workDir: WORK_DIR });
    appendDecisionLog(outcomeFile, buildDecisionRecord({
      entry,
      agent: AGENT_NAME,
      promptSha: promptVer.prompt_sha,
      staleReason: `age_ms(${ageMs}>${maxAge})`,
    }));
  } catch { /* non-fatal */ }
  return true;
}

async function opencodeApi(method, route, body) {
  const args = ['api', method, route];
  if (body !== undefined) args.push('--data', JSON.stringify(body));
  const { stdout } = await execFileAsync(OPENCODE_BIN, args, {
    cwd: WORK_DIR,
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      HOME: OPENCODE_HOME,
      TMPDIR: process.env.TMPDIR || '/tmp',
    },
  });
  return stdout.trim() ? JSON.parse(stdout) : undefined;
}

function loadState() {
  return readJsonSafe(stateFile, {
    sessionId: null,
    turns: 0,
    lastContextTokens: 0,
    rotations: 0,
    rotatedAt: null,
    lastRotateReason: null,
    lastWakeN: 0,
    lastWakeAt: null,
    lastError: null,
  });
}

function saveState(state) {
  state.updatedAt = Date.now();
  writeJsonAtomic(stateFile, state);
}

const command = process.argv[2] || 'serve';

if (command === 'status') {
  const state = loadState();
  let pid = null;
  let alive = false;
  try {
    pid = Number(fs.readFileSync(lockFile, 'utf8').trim());
    if (pid) { process.kill(pid, 0); alive = true; }
  } catch { alive = false; }
  const delivered = readJsonSafe(deliveredFile, { n: 0 });
  const queued = readQueueEntries(queueFile).filter((e) => e.n > (delivered.n || 0)).length;
  const decisionsLogged = readQueueEntries(decisionsFile).length;
  const promptVersion = computePromptVersion(AGENT_NAME, { opencodeHome: OPENCODE_HOME, workDir: WORK_DIR });
  console.log(JSON.stringify({ runner: { pid, alive }, deliveredThrough: delivered.n || 0, queued, decisionsLogged, promptVersion, state }, null, 2));
  process.exit(0);
}

const sessionOpts = {
  workDir: WORK_DIR,
  agent: AGENT_NAME,
  model: MODEL_CONFIG,
  maxContextTokens: MAX_CONTEXT_TOKENS,
  maxTurns: MAX_TURNS,
};

if (command === 'rotate') {
  const state = loadState();
  const res = await ensureHealthySession(opencodeApi, state, { ...sessionOpts, forceRotate: true });
  saveState(state);
  console.log(JSON.stringify(res, null, 2));
  process.exit(0);
}

if (command !== 'serve') {
  console.error('usage: node scripts/wake-runner.js <serve|status|rotate>');
  process.exit(2);
}

// Single-instance lock
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
if (fs.existsSync(lockFile)) {
  const oldPid = Number(fs.readFileSync(lockFile, 'utf8').trim());
  if (oldPid && oldPid !== process.pid) {
    try {
      process.kill(oldPid, 0);
      console.error(`wake-runner already running (pid ${oldPid})`);
      process.exit(1);
    } catch { /* stale lock */ }
  }
}
fs.writeFileSync(lockFile, `${process.pid}\n`, { mode: 0o640 });

let stopping = false;
function cleanup() {
  stopping = true;
  try {
    if (Number(fs.readFileSync(lockFile, 'utf8').trim()) === process.pid) fs.unlinkSync(lockFile);
  } catch { /* ignore */ }
}
process.on('SIGTERM', () => { cleanup(); process.exit(0); });
process.on('SIGINT', () => { cleanup(); process.exit(0); });

async function waitUntilIdle(sessionId, timeoutMs = RUNNER_DEFAULTS.turnWaitTimeoutMs) {
  const start = Date.now();
  while (!stopping) {
    const activeRes = await opencodeApi('get', '/api/session/active');
    const active = activeRes?.data || {};
    if (!active[sessionId]) return true;
    if (Date.now() - start >= timeoutMs) return false;
    await sleep(RUNNER_DEFAULTS.turnPollMs);
  }
  return false;
}

const VIBE_DISTILL_ENABLED = process.env.GROUP_VIBE_DISTILL_ENABLED !== '0';

function readOwnerIdsForDistill() {
  if (process.env.WAKE_OWNER_IDS) {
    return process.env.WAKE_OWNER_IDS.split(/[\s,]+/).filter(Boolean);
  }
  const policy = readJsonSafe(path.join(dataDir, 'policy.json'), null);
  return Array.isArray(policy?.private?.ownerIds) ? policy.private.ownerIds.map(String).filter(Boolean) : [];
}

let distillQueue = Promise.resolve();
function scheduleBackgroundDistill(chats) {
  if (!DISTILL_ENABLED || !DISTILL_PROVIDER || !DISTILL_MODEL || !Array.isArray(chats) || !chats.length) return;
  const ordered = [...chats].sort((a, b) => Number(b.chatType === 'private') - Number(a.chatType === 'private'));
  distillQueue = distillQueue.then(async () => {
    let provider = null;
    try { provider = readOpenCodeProviderByName(DISTILL_PROVIDER); } catch { provider = null; }
    if (!provider) return;
    const ownerIds = readOwnerIdsForDistill();
    for (const chat of ordered) {
      if (stopping) break;
      try {
        const res = await distillChatMemory({
          dataDir,
          chatType: chat.chatType,
          chatId: chat.chatId,
          chatName: chat.name || '',
          provider,
          model: DISTILL_MODEL,
        });
        if (res.updated) {
          console.log(JSON.stringify({ event: 'memory-distilled', ...res }));
        }
      } catch (err) {
        console.error(JSON.stringify({ event: 'memory-distill-error', chat: `${chat.chatType}:${chat.chatId}`, error: err.message }));
      }
      if (VIBE_DISTILL_ENABLED && chat.chatType === 'group' && !stopping) {
        try {
          const vres = await distillGroupVibe({
            dataDir,
            chatId: chat.chatId,
            chatName: chat.name || '',
            ownerIds,
            provider,
            model: DISTILL_MODEL,
          });
          if (vres.updated) {
            console.log(JSON.stringify({ event: 'group-vibe-distilled', chat: vres.chat, stats: vres.stats, tone: vres.vibe?.tone }));
          }
        } catch (err) {
          console.error(JSON.stringify({ event: 'group-vibe-distill-error', chat: `group:${chat.chatId}`, error: err.message }));
        }
      }
    }
  }).catch(() => {});
}

const state = loadState();
state.seenChatsInSession ||= {};
state.touchedChatsInSession ||= {};
// Ensure an initial session exists on boot so a TUI client can attach immediately.
try {
  const init = await ensureHealthySession(opencodeApi, state, sessionOpts);
  state.lastError = null;
  saveState(state);
  console.log(JSON.stringify({ event: 'runner-ready', ...init, maxContextTokens: MAX_CONTEXT_TOKENS, maxTurns: MAX_TURNS }));
  if (init.rotated && init.previousTouchedChats?.length) {
    scheduleBackgroundDistill(init.previousTouchedChats);
  }
} catch (error) {
  state.lastError = error.message;
  saveState(state);
  console.error(JSON.stringify({ event: 'runner-init-error', error: error.message }));
}

let consecutiveErrors = 0;

while (!stopping) {
  try {
    const delivered = readJsonSafe(deliveredFile, { n: 0 });
    let picked = coalescePendingWakes(readQueueEntries(queueFile), delivered.n || 0);
    let next = picked?.entry;
    if (!next) {
      await sleep(RUNNER_DEFAULTS.pollMs);
      continue;
    }
    if (skipBlockedGroupWake(next)) continue;

    // A separate live turn can keep this chat pending. Merge arrivals from
    // that wait before handing a single increment to OpenCode.
    if (state.sessionId) {
      const idle = await waitUntilIdle(state.sessionId);
      if (!idle) {
        console.error(JSON.stringify({ event: 'session-busy-timeout', sessionId: state.sessionId }));
        await sleep(5000);
        continue;
      }
      const current = readJsonSafe(deliveredFile, { n: 0 });
      picked = coalescePendingWakes(readQueueEntries(queueFile), current.n || 0);
      next = picked?.entry;
      if (!next || skipBlockedGroupWake(next)) continue;
    }
    const outcomeFile = next.reason === GROUP_BAN_REASON ? noticeDecisionsFile : decisionsFile;

    if (skipStaleWake(next, outcomeFile)) continue;

    const ensured = await ensureHealthySession(opencodeApi, state, sessionOpts);
    if (ensured.rotated) {
      console.log(JSON.stringify({ event: 'session-rotated', sessionId: ensured.sessionId, reason: ensured.reason, rotations: state.rotations }));
      if (ensured.previousTouchedChats?.length) {
        scheduleBackgroundDistill(ensured.previousTouchedChats);
      }
    }

    const now = Date.now();
    const isFreshSession = (state.turns || 0) === 0;
    const memoryText = isFreshSession && fs.existsSync(memoryFile) ? fs.readFileSync(memoryFile, 'utf8') : '';
    const stickersSummary = isFreshSession ? summarizeStickers(DEFAULT_STICKERS_DIR, 60, { maxChars: 2100 }) : '';

    // Smart session-aware memory & transcript hydration for cold chats / post-rotation
    const chatType = next.chat_type === 'private' ? 'private' : (next.chat_type === 'friend_request' ? 'friend_request' : 'group');
    const chatId = chatType === 'private' ? String(next.user_id || '') : (chatType === 'group' ? String(next.group_id || '') : '');
    const chatKey = wakeChatKey(next);
    let chatMemoryCard = '';
    let recentHistoryText = '';
    const hydrated = shouldHydrateChat({ isFreshSession, chatType, chatKey, state, now });
    if (hydrated && chatId) {
      try {
        const profile = loadMemoryProfile(dataDir, { chatType, chatId });
        chatMemoryCard = formatMemoryCard(profile, { maxChars: chatType === 'group' ? 1100 : 1000 });
        const newIds = new Set((next.new || []).map((m) => String(m?.id || '')).filter(Boolean));
        const recalled = recallHistory(dataDir, {
          chatType,
          chatId,
          limit: chatType === 'private' ? MEMORY_DEFAULTS.privateHydrateTurns : MEMORY_DEFAULTS.groupHydrateTurns,
          maxChars: chatType === 'private' ? MEMORY_DEFAULTS.privateHydrateMaxChars : MEMORY_DEFAULTS.groupHydrateMaxChars,
          hours: chatType === 'private' ? 72 : 12,
          excludeIds: newIds,
          now,
        });
        recentHistoryText = recalled.text || '';
      } catch { /* non-fatal */ }
    }

    const promptText = formatWakePrompt(next, {
      memoryText,
      stickersSummary,
      isFreshSession,
      chatMemoryCard,
      recentHistoryText,
      now,
    });
    const dispatchAt = Date.now();
    const ledgerStartOffset = fileByteSize(ledgerFile);
    const promptVer = computePromptVersion(AGENT_NAME, { opencodeHome: OPENCODE_HOME, workDir: WORK_DIR });
    const defaultModelStr = MODEL_CONFIG?.providerID && MODEL_CONFIG?.id
      ? `${MODEL_CONFIG.providerID}/${MODEL_CONFIG.id}${MODEL_CONFIG.variant ? `:${MODEL_CONFIG.variant}` : ''}`
      : null;

    if (skipBlockedGroupWake(next)) continue;
    if (next.reason === 'intervene' && skipStaleWake(next, outcomeFile)) continue;
    await opencodeApi('post', `/api/session/${encodeURIComponent(ensured.sessionId)}/prompt`, {
      text: promptText,
      delivery: 'queue',
    });

    // Advance delivered cursor immediately after OpenCode durably accepted the prompt
    writeJsonAtomic(deliveredFile, { n: next.n, id: next.id, at: next.at });
    state.turns = (state.turns || 0) + 1;
    state.lastWakeN = next.n;
    state.lastWakeAt = Date.now();
    state.lastError = null;
    state.seenChatsInSession ||= {};
    state.touchedChatsInSession ||= {};
    if (chatKey && chatId) {
      state.seenChatsInSession[chatKey] = { lastTurn: state.turns, lastAt: dispatchAt };
      state.touchedChatsInSession[chatKey] = {
        chatType,
        chatId,
        name: chatType === 'private' ? (next.user_name || state.touchedChatsInSession[chatKey]?.name || '') : '',
      };
    }
    saveState(state);
    console.log(JSON.stringify({
      event: 'wake-dispatched',
      n: next.n,
      ...(picked?.mergedNs?.length > 1 ? { merged_ns: picked.mergedNs } : {}),
      chat_type: next.chat_type || 'group',
      group_id: next.group_id,
      user_id: next.user_id,
      request_id: next.request_id,
      reason: next.reason,
      hydrated,
      sessionId: ensured.sessionId,
      turns: state.turns,
    }));

    // Wait for this turn to complete before picking up the next wake
    await sleep(1500);
    const idleAfterTurn = await waitUntilIdle(ensured.sessionId);
    const finishAt = Date.now();
    consecutiveErrors = 0;

    // Record clean decision telemetry + capture vision image descriptions into local history (non-fatal)
    try {
      let assistantMeta = null;
      let assistantMessages = [];
      try {
        const mRes = await opencodeApi('get', `/api/session/${encodeURIComponent(ensured.sessionId)}/message?limit=8&order=desc&type=assistant`);
        assistantMessages = mRes?.data || [];
        assistantMeta = extractAssistantTurnMeta(assistantMessages, { sinceAt: dispatchAt, strictTurn: true });
      } catch { /* non-fatal */ }

      if (chatId && (chatType === 'private' || chatType === 'group') && assistantMessages.length) {
        try {
          const captions = extractVisionCaptions(assistantMessages, { sinceAt: dispatchAt });
          for (const cap of captions) {
            appendHistoryCaption(dataDir, { chatType, chatId, messageId: cap.messageId, summary: cap.summary, at: cap.at });
          }
        } catch { /* non-fatal */ }
      }

      const ledgerSummary = summarizeLedgerTurn(ledgerFile, {
        chatType: next.chat_type || 'group',
        groupId: next.group_id,
        userId: next.user_id,
        sinceAt: dispatchAt,
        startOffset: ledgerStartOffset,
      });
      let friendRecord = null;
      if (next.chat_type === 'friend_request' && next.request_id) {
        const store = readJsonSafe(friendRequestsFile, { requests: [] });
        friendRecord = (store.requests || []).find((r) => r.id === next.request_id) || null;
      }
      const record = buildDecisionRecord({
        entry: next,
        now: finishAt,
        agent: AGENT_NAME,
        model: defaultModelStr,
        promptSha: promptVer.prompt_sha,
        sessionId: ensured.sessionId,
        turn: state.turns,
        isFreshSession,
        contextTokens: ensured.contextTokens || state.lastContextTokens || 0,
        elapsedMs: finishAt - dispatchAt,
        ledgerSummary,
        assistantMeta,
        friendRecord,
        turnError: idleAfterTurn ? null : 'turn_wait_timeout',
      });
      appendDecisionLog(outcomeFile, record);
      console.log(JSON.stringify({
        event: 'wake-outcome',
        n: record.wake_n,
        reason: record.reason,
        outcome: record.outcome,
        trainable: record.trainable,
        sent: record.sent_count,
        prompt_sha: record.prompt_sha,
        elapsed_ms: record.elapsed_ms,
      }));
      const rawAssist = String(record.assistant_text || '').trim();
      const forgotToolSend = chatType !== 'friend_request' && record.outcome === 'skipped'
        && record.sent_count === 0
        && !assistantMeta?.sendAttempted
        && /[\p{L}\p{N}]/u.test(rawAssist)
        && !/^(?:skip|ok|done|blocked|silent|\[silent\]|跳过|不发|已处理)[\s.!。！]*$/iu.test(rawAssist);
      if (forgotToolSend) {
        console.error(JSON.stringify({
          event: 'runner-forgot-tool-send',
          n: record.wake_n,
          group_id: record.group_id,
          user_id: record.user_id,
        }));
        const recovered = await ensureHealthySession(opencodeApi, state, {
          ...sessionOpts,
          forceRotate: true,
          forceReason: 'forgot_tool_send',
        });
        if (recovered.previousTouchedChats?.length) scheduleBackgroundDistill(recovered.previousTouchedChats);
        console.log(JSON.stringify({ event: 'session-rotated-post-turn', sessionId: recovered.sessionId, reason: recovered.reason }));
        saveState(state);
      }
    } catch { /* non-fatal */ }

    // Refresh latest context token count right after turn completes
    try {
      const check = await ensureHealthySession(opencodeApi, state, sessionOpts);
      if (check.rotated) {
        console.log(JSON.stringify({ event: 'session-rotated-post-turn', sessionId: check.sessionId, reason: check.reason }));
        if (check.previousTouchedChats?.length) {
          scheduleBackgroundDistill(check.previousTouchedChats);
        }
      }
      saveState(state);
    } catch { /* non-fatal */ }
  } catch (error) {
    consecutiveErrors++;
    state.lastError = error.message;
    saveState(state);
    const delay = Math.min(RUNNER_DEFAULTS.maxBackoffMs, RUNNER_DEFAULTS.failureBackoffMs * consecutiveErrors);
    console.error(JSON.stringify({ event: 'runner-error', error: error.message, retryInMs: delay }));
    await sleep(delay);
  }
}
