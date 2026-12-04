import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  RUNNER_DEFAULTS,
  formatWakePrompt,
  readJsonSafe,
  writeJsonAtomic,
  readQueueEntries,
  ensureHealthySession,
} from '../src/wake-runner.js';
import { DEFAULT_STICKERS_DIR, summarizeStickers } from '../src/stickers.js';

const execFileAsync = promisify(execFile);
const root = path.resolve(import.meta.dirname, '..');
const dataDir = path.resolve(process.env.WAKE_DATA_DIR || path.join(root, 'data/wake'));
const queueFile = path.join(dataDir, 'queue.jsonl');
const deliveredFile = path.join(dataDir, 'delivered.json');
const stateFile = path.join(dataDir, 'runner-state.json');
const lockFile = path.join(dataDir, 'runner.lock');
const memoryFile = path.join(dataDir, 'memory.md');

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  console.log(JSON.stringify({ runner: { pid, alive }, deliveredThrough: delivered.n || 0, queued, state }, null, 2));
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

const state = loadState();
// Ensure an initial session exists on boot so a TUI client can attach immediately.
try {
  const init = await ensureHealthySession(opencodeApi, state, sessionOpts);
  state.lastError = null;
  saveState(state);
  console.log(JSON.stringify({ event: 'runner-ready', ...init, maxContextTokens: MAX_CONTEXT_TOKENS, maxTurns: MAX_TURNS }));
} catch (error) {
  state.lastError = error.message;
  saveState(state);
  console.error(JSON.stringify({ event: 'runner-init-error', error: error.message }));
}

let consecutiveErrors = 0;

while (!stopping) {
  try {
    const delivered = readJsonSafe(deliveredFile, { n: 0 });
    const entries = readQueueEntries(queueFile);
    const next = entries.find((e) => e.n > (delivered.n || 0));
    if (!next) {
      await sleep(RUNNER_DEFAULTS.pollMs);
      continue;
    }

    // Skip ancient chat wakes (e.g. after downtime), but give friend requests up to 24h
    const maxAge = next.chat_type === 'friend_request' ? Math.max(MAX_WAKE_AGE_MS, 24 * 3600_000) : MAX_WAKE_AGE_MS;
    if (Date.now() - Number(next.at || 0) > maxAge) {
      writeJsonAtomic(deliveredFile, { n: next.n, id: next.id, at: next.at, skipped: 'stale' });
      console.log(JSON.stringify({ event: 'wake-skipped-stale', n: next.n, chat_type: next.chat_type || 'group', group_id: next.group_id, user_id: next.user_id, ageMs: Date.now() - Number(next.at || 0) }));
      continue;
    }

    // Wait if current session is busy (e.g. operator chatting interactively in the attached TUI)
    if (state.sessionId) {
      const idle = await waitUntilIdle(state.sessionId);
      if (!idle) {
        console.error(JSON.stringify({ event: 'session-busy-timeout', sessionId: state.sessionId }));
        await sleep(5000);
        continue;
      }
    }

    const ensured = await ensureHealthySession(opencodeApi, state, sessionOpts);
    if (ensured.rotated) {
      console.log(JSON.stringify({ event: 'session-rotated', sessionId: ensured.sessionId, reason: ensured.reason, rotations: state.rotations }));
    }

    const isFreshSession = (state.turns || 0) === 0;
    const memoryText = isFreshSession && fs.existsSync(memoryFile) ? fs.readFileSync(memoryFile, 'utf8') : '';
    const stickersSummary = isFreshSession ? summarizeStickers(DEFAULT_STICKERS_DIR) : '';
    const promptText = formatWakePrompt(next, { memoryText, stickersSummary, isFreshSession });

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
    saveState(state);
    console.log(JSON.stringify({ event: 'wake-dispatched', n: next.n, chat_type: next.chat_type || 'group', group_id: next.group_id, user_id: next.user_id, request_id: next.request_id, reason: next.reason, sessionId: ensured.sessionId, turns: state.turns }));

    // Wait for this turn to complete before picking up the next wake
    await sleep(1500);
    await waitUntilIdle(ensured.sessionId);
    consecutiveErrors = 0;

    // Refresh latest context token count right after turn completes
    try {
      const check = await ensureHealthySession(opencodeApi, state, sessionOpts);
      if (check.rotated) {
        console.log(JSON.stringify({ event: 'session-rotated-post-turn', sessionId: check.sessionId, reason: check.reason }));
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
