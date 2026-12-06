import fs from 'node:fs';
import path from 'node:path';
import { readOpenCodeProviderByName } from '../src/config.js';
import {
  STYLE_DISTILL_DEFAULTS,
  analyzeCorpusStyle,
  distillGroupVibe,
  distillPersonaGuide,
} from '../src/style-distill.js';

const root = path.resolve(import.meta.dirname, '..');
const dataDir = path.resolve(process.env.WAKE_DATA_DIR || path.join(root, 'data/wake'));
const argv = process.argv.slice(2);
const command = argv[0] || 'help';
const rest = argv.slice(1);

function takeFlag(args, names, fallback = null) {
  for (const name of names) {
    const idx = args.indexOf(name);
    if (idx >= 0 && args[idx + 1] != null) {
      const val = args[idx + 1];
      args.splice(idx, 2);
      return val;
    }
  }
  return fallback;
}

function takeBool(args, names) {
  for (const name of names) {
    const idx = args.indexOf(name);
    if (idx >= 0) {
      args.splice(idx, 1);
      return true;
    }
  }
  return false;
}

function loadOwnerIdsFromPolicy() {
  try {
    const policy = JSON.parse(fs.readFileSync(path.join(dataDir, 'policy.json'), 'utf8'));
    if (Array.isArray(policy?.private?.ownerIds)) return policy.private.ownerIds.map(String).filter(Boolean);
  } catch { /* ignore */ }
  return [];
}

function resolveOwnerIds(flagVal) {
  if (flagVal) return String(flagVal).split(/[\s,]+/).filter(Boolean);
  if (process.env.WAKE_OWNER_IDS) return process.env.WAKE_OWNER_IDS.split(/[\s,]+/).filter(Boolean);
  return loadOwnerIdsFromPolicy();
}

if (command === 'analyze') {
  const ownerIds = resolveOwnerIds(takeFlag(rest, ['--owner', '-o']));
  const asJson = takeBool(rest, ['--json']);
  const report = analyzeCorpusStyle(dataDir, { ownerIds });
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    process.exit(0);
  }
  console.log('=== 主人语料统计 ===');
  console.log(`ownerIds=${report.ownerIds.join(',') || '(none)'}`, JSON.stringify(report.owner.metrics));
  console.log('\n=== 多群纯真人语料统计 (已剔除 bot) ===');
  console.log(JSON.stringify(report.humanOverall.metrics));
  console.log('\n=== 机器人近期发言统计 (最近150条) ===');
  console.log(JSON.stringify(report.selfRecent.metrics));
  console.log('\n=== 分群提纯概览 ===');
  for (const g of report.groups) {
    console.log(
      `- group:${g.groupId} | total=${g.totalMessages} | cleanHuman=${g.cleanHumanCount} (${g.humanSpeakers}人, avg=${g.humanMetrics.avgLen}, comma=${g.humanMetrics.commaPct}%, space=${g.humanMetrics.spacePct}%, end。=${g.humanMetrics.periodPct}%) | owner=${g.ownerCount} | filteredBots=${g.botSpeakers} ${JSON.stringify(g.topBots.slice(0, 4))}`
    );
  }
  process.exit(0);
}

if (command === 'group') {
  const groupId = takeFlag(rest, ['--group', '-g']);
  const all = takeBool(rest, ['--all']);
  const force = takeBool(rest, ['--force']);
  const ownerIds = resolveOwnerIds(takeFlag(rest, ['--owner', '-o']));
  const model = takeFlag(rest, ['--model'], process.env.MEMORY_DISTILL_MODEL || process.env.RUNNER_MODEL_ID || STYLE_DISTILL_DEFAULTS.distillModel);
  const providerName = takeFlag(rest, ['--provider'], process.env.MEMORY_DISTILL_PROVIDER || process.env.RUNNER_MODEL_PROVIDER || '');
  const provider = readOpenCodeProviderByName(providerName);
  if (!provider || !model) {
    console.error(JSON.stringify({ error: `Provider "${providerName}" or model "${model}" not configured` }));
    process.exit(1);
  }
  if (!groupId && !all) {
    console.error('usage: node scripts/style-distill.js group (--group <gid> | --all) [--force] [--owner <qq>]');
    process.exit(2);
  }

  const targets = [];
  if (groupId) {
    targets.push(String(groupId));
  } else {
    const histDir = path.join(dataDir, 'history');
    let files = [];
    try { files = fs.readdirSync(histDir); } catch { /* empty */ }
    for (const f of files.sort()) {
      const m = /^group-([a-zA-Z0-9_-]+)\.jsonl$/.exec(f);
      if (m) targets.push(m[1]);
    }
  }

  const results = [];
  for (const gid of targets) {
    const res = await distillGroupVibe({ dataDir, chatId: gid, ownerIds, provider, model, force });
    results.push({ group_id: gid, ...res });
  }
  console.log(JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
  process.exit(0);
}

if (command === 'persona') {
  const ownerIds = resolveOwnerIds(takeFlag(rest, ['--owner', '-o']));
  const model = takeFlag(rest, ['--model'], process.env.MEMORY_DISTILL_MODEL || process.env.RUNNER_MODEL_ID || STYLE_DISTILL_DEFAULTS.distillModel);
  const providerName = takeFlag(rest, ['--provider'], process.env.MEMORY_DISTILL_PROVIDER || process.env.RUNNER_MODEL_PROVIDER || '');
  const provider = readOpenCodeProviderByName(providerName);
  if (!provider || !model) {
    console.error(JSON.stringify({ error: `Provider "${providerName}" or model "${model}" not configured` }));
    process.exit(1);
  }
  const out = await distillPersonaGuide({ dataDir, ownerIds, provider, model });
  console.log(JSON.stringify(out.ok ? {
    ok: true,
    metrics: {
      owner: out.analysis.owner.metrics,
      humanOverall: out.analysis.humanOverall.metrics,
      selfRecent: out.analysis.selfRecent.metrics,
    },
    guide: out.guide,
  } : out, null, 2));
  process.exit(out.ok ? 0 : 1);
}

console.log([
  'usage: node scripts/style-distill.js <command> [options]',
  '  analyze [--owner <qq>] [--json]',
  '  group   (--group <gid> | --all) [--force] [--owner <qq>]',
  '  persona [--owner <qq>]',
].join('\n'));
process.exit(command === 'help' || command === '--help' ? 0 : 2);
