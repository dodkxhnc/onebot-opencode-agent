#!/usr/bin/env node
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

// Default wake context is 45 minutes; allow for the delay before queueing.
const DEFAULT_GAP_MINUTES = 50;
const PROMPT_SHA = /^[a-f0-9]{12}$/;
const GROUP_ID = /^\d+$/;
const byTime = (a, b) => a.at - b.at;

function sample(record) {
  const input = record?.laya?.input;
  const speech = record?.teacher?.speech;
  const groupId = String(record?.group_id ?? '');
  const at = record?.wake_at ?? record?.ts;
  if (record?.trainable !== true || record.reason !== 'laya_candidate' || record.laya?.task !== 'judge'
      || (record.chat_type != null && record.chat_type !== 'group')
      || typeof input !== 'string' || !input.trim() || typeof record.prompt_sha !== 'string' || !PROMPT_SHA.test(record.prompt_sha)
      || (speech !== 'reply' && speech !== 'silent') || !GROUP_ID.test(groupId)
      || !Number.isSafeInteger(at) || at <= 0) return null;
  const output = record.laya.output;
  return {
    at, group_id: groupId, prompt_sha: record.prompt_sha, input, label: Number(speech === 'reply'),
    new_count: record.new_count ?? null, context_count: record.context_count ?? null,
    input_lines: input.split('\n').length, input_chars: [...input].length,
    laya_output: { topic: output?.topic ?? null, sensitivity: output?.sensitivity ?? null,
      candidate: output?.candidate ?? null },
  };
}

function windowLines({ input }) {
  return input.normalize('NFKC').toLowerCase().split('\n')
    .map((line) => line.replace(/^[^:]{1,100}: /u, '').trim().replace(/\s+/gu, ' ')).filter(Boolean);
}

export function splitJudgeRows(records, { promptSha, olderPromptShas = [], gapMinutes = DEFAULT_GAP_MINUTES } = {}) {
  const samples = records.map(sample).filter(Boolean).sort(byTime);
  const latestPromptSha = promptSha ?? samples.at(-1)?.prompt_sha ?? null;
  const groups = new Map();
  const older = [];
  const allowedOlder = new Set(olderPromptShas);
  let firstLatest = Infinity;
  let eligibleLatest = 0;
  for (const row of samples) {
    if (row.prompt_sha === latestPromptSha) {
      if (!groups.has(row.group_id)) groups.set(row.group_id, []);
      groups.get(row.group_id).push(row);
      firstLatest = Math.min(firstLatest, row.at);
      eligibleLatest++;
    } else if (allowedOlder.has(row.prompt_sha)) {
      older.push(row);
    }
  }

  const counts = { eligible_latest: eligibleLatest, eligible_older: older.length, time_purged: 0, text_purged: 0 };
  const splits = { train: [], val: [], test: [], 'train-extra': [] };
  const gap = gapMinutes * 60_000;
  const before = (rows, boundary) => {
    const kept = rows.filter((row) => row.at < boundary - gap);
    counts.time_purged += rows.length - kept.length;
    return kept;
  };
  for (const rows of groups.values()) {
    const valStart = Math.max(1, Math.min(rows.length - 2, Math.floor(rows.length * 0.7)));
    const testStart = Math.max(valStart + (rows.length >= 3 ? 1 : 0), Math.floor(rows.length * 0.85));
    splits.train.push(...before(rows.slice(0, valStart), rows[valStart]?.at ?? Infinity));
    splits.val.push(...before(rows.slice(valStart, testStart), rows[testStart]?.at ?? Infinity));
    splits.test.push(...rows.slice(testStart));
  }
  if (eligibleLatest) splits['train-extra'] = before(older, firstLatest);

  // Keep the later holdout intact. Repetitions within it still count toward
  // traffic and prevalence; earlier splits must not contain the same windows.
  const heldOut = new Set();
  for (const split of ['test', 'val', 'train', 'train-extra']) {
    const rows = splits[split];
    const keys = rows.map(windowLines);
    splits[split] = rows.filter((_, i) => !keys[i].some((key) => heldOut.has(key))).sort(byTime);
    counts.text_purged += rows.length - splits[split].length;
    if (split === 'test' || split === 'val') {
      for (const window of keys) for (const key of window) heldOut.add(key);
    }
  }
  return { splits, counts, latestPromptSha };
}

export function summarizeJudgeRows(rows, highVolumeGroups = []) {
  const overall = { pos: 0, neg: 0 };
  const per_group = {};
  const configured = new Set(highVolumeGroups);
  const high_volume = { pos: 0, neg: 0 };
  const other_groups = { pos: 0, neg: 0 };
  for (const row of rows) {
    const label = row.label ? 'pos' : 'neg';
    overall[label]++;
    (per_group[row.group_id] ??= { pos: 0, neg: 0 })[label]++;
    (configured.has(row.group_id) ? high_volume : other_groups)[label]++;
  }
  return { overall, per_group, ...(configured.size ? { high_volume, other_groups } : {}) };
}

function main() {
  const { values } = parseArgs({ options: {
    help: { type: 'boolean' }, input: { type: 'string' }, out: { type: 'string', default: 'data/laya/datasets/judge' },
    'prompt-sha': { type: 'string' }, 'older-prompt-shas': { type: 'string' },
    'high-volume-groups': { type: 'string' }, 'gap-minutes': { type: 'string', default: String(DEFAULT_GAP_MINUTES) },
  } });
  if (values.help) {
    console.log('Usage: node scripts/build-laya-judge-dataset.js [--input FILE] [--out DIR] [--prompt-sha SHA] [--older-prompt-shas SHA,...] [--high-volume-groups ID,...] [--gap-minutes N]');
    return;
  }
  const input = values.input ?? path.join(process.env.WAKE_DATA_DIR || 'data/wake', 'decisions.jsonl');
  const gapMinutes = Number(values['gap-minutes']);
  const promptSha = values['prompt-sha'];
  const csv = (value) => value === undefined ? [] : [...new Set(value.split(',').map((part) => part.trim()))];
  const olderPromptShas = csv(values['older-prompt-shas']);
  const highVolumeGroups = csv(values['high-volume-groups']);
  if ((promptSha !== undefined && !PROMPT_SHA.test(promptSha)) || olderPromptShas.some((sha) => !PROMPT_SHA.test(sha))) {
    throw new Error('Prompt hashes must be 12 lowercase hex digits');
  }
  if (highVolumeGroups.some((id) => !GROUP_ID.test(id))) throw new Error('--high-volume-groups requires comma-separated numeric IDs');
  if (!values['gap-minutes'].trim() || !Number.isFinite(gapMinutes * 60_000) || gapMinutes < 0) {
    throw new Error('--gap-minutes must be a finite nonnegative number');
  }

  const source = fs.readFileSync(input, 'utf8');
  const records = [];
  let malformed = 0;
  for (const line of source.split('\n')) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); } catch { malformed++; }
  }
  const { splits, counts, latestPromptSha } = splitJudgeRows(records, { promptSha, olderPromptShas, gapMinutes });
  for (const split of ['train', 'val', 'test']) {
    if (new Set(splits[split].map((row) => row.label)).size !== 2) {
      throw new Error(`${split} requires both reply and silent labels after filtering`);
    }
  }
  const digest = (data) => createHash('sha256').update(data).digest('hex');
  const manifest = {
    schema_version: 1, source_sha256: digest(source), latest_prompt_sha: latestPromptSha,
    prompt_shas: [...new Set([latestPromptSha, ...olderPromptShas])],
    ...(highVolumeGroups.length ? { high_volume_groups: highVolumeGroups } : {}),
    split: { train: 0.7, val: 0.15, test: 0.15, within_group: true, gap_minutes: gapMinutes,
      cross_split_purge: 'normalized nonempty lines without speaker labels, including shared pairs and whole windows' },
    malformed, ...counts, datasets: {},
  };
  fs.mkdirSync(values.out, { recursive: true, mode: 0o700 });
  const staging = fs.mkdtempSync(path.join(values.out, '.judge-'));
  try {
    for (const [split, rows] of Object.entries(splits)) {
      const data = rows.map((row) => `${JSON.stringify(row)}\n`).join('');
      fs.writeFileSync(path.join(staging, `${split}.jsonl`), data, { mode: 0o600 });
      manifest.datasets[split] = { ...summarizeJudgeRows(rows, highVolumeGroups), sha256: digest(data) };
    }
    fs.writeFileSync(path.join(staging, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    for (const file of [...Object.keys(splits).map((split) => `${split}.jsonl`), 'manifest.json']) {
      fs.renameSync(path.join(staging, file), path.join(values.out, file));
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  console.log(`Built judge dataset: ${Object.entries(splits).map(([split, rows]) => `${split}=${rows.length}`).join(' ')}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
