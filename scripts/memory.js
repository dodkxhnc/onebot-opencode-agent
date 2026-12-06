import fs from 'node:fs';
import path from 'node:path';
import { readOpenCodeProviderByName } from '../src/config.js';
import {
  MEMORY_DEFAULTS,
  recallHistory,
  loadMemoryProfile,
  addMemoryFact,
  removeMemoryFact,
  listMemoryProfiles,
  formatMemoryCard,
  formatVibeLines,
  backfillHistoryFromLogs,
  distillChatMemory,
} from '../src/memory.js';
import { STYLE_DISTILL_DEFAULTS, distillGroupVibe } from '../src/style-distill.js';

const root = path.resolve(import.meta.dirname, '..');
const dataDir = path.resolve(process.env.WAKE_DATA_DIR || path.join(root, 'data/wake'));
const argv = process.argv.slice(2);
const command = argv[0] || 'help';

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

function parseTarget(args) {
  const userId = takeFlag(args, ['--user', '-u']);
  const groupId = takeFlag(args, ['--group', '-g']);
  if (userId) return { chatType: 'private', chatId: String(userId) };
  if (groupId) return { chatType: 'group', chatId: String(groupId) };
  return null;
}

const rest = argv.slice(1);

if (command === 'recall') {
  const target = parseTarget(rest);
  if (!target) {
    console.error('usage: node scripts/memory.js recall (--user <qq> | --group <gid>) [--q "关键词"] [--limit 30] [--hours 0] [--json]');
    process.exit(2);
  }
  const query = takeFlag(rest, ['--q', '--query'], '') || '';
  const limit = Math.max(1, Math.min(120, Number(takeFlag(rest, ['--limit', '-n'], 30)) || 30));
  const hours = Math.max(0, Number(takeFlag(rest, ['--hours'], 0)) || 0);
  const radius = Math.max(0, Math.min(5, Number(takeFlag(rest, ['--context'], 2)) || 2));
  const asJson = takeBool(rest, ['--json']);
  const finalQuery = query || rest.join(' ').trim();

  const res = recallHistory(dataDir, {
    ...target,
    query: finalQuery,
    limit,
    hours,
    contextRadius: radius,
    alwaysDate: true,
  });
  const profile = loadMemoryProfile(dataDir, target);
  const card = formatMemoryCard(profile);

  if (asJson) {
    console.log(JSON.stringify({ ...target, query: finalQuery, memory: profile, recall: res }, null, 2));
    process.exit(0);
  }

  const label = target.chatType === 'private'
    ? `好友 ${profile.name ? `${profile.name}(${target.chatId})` : target.chatId}`
    : `群 ${target.chatId}`;
  console.log(`=== ${label} | 共 ${res.totalMessages} 条消息 (${res.totalTurns} 轮)${finalQuery ? ` | 检索: "${finalQuery}"` : ''} ===`);
  if (card) {
    console.log('[长期记忆]');
    console.log(card);
    console.log('');
  }
  if (res.text) {
    console.log(finalQuery ? '[匹配的历史片段]' : '[近期对话记录]');
    console.log(res.text);
  } else {
    console.log(finalQuery ? `(未找到包含 "${finalQuery}" 的聊天记录)` : '(暂无本地历史记录)');
  }
  process.exit(0);
}

if (command === 'remember' || command === 'note') {
  const target = parseTarget(rest);
  const name = takeFlag(rest, ['--name'], '') || '';
  const explicitText = takeFlag(rest, ['--text', '-t'], '') || '';
  const text = (explicitText || rest.join(' ')).trim();
  if (!target || !text) {
    console.error('usage: node scripts/memory.js remember (--user <qq> | --group <gid>) [--name "昵称"] "要记住的事实或约定"');
    process.exit(2);
  }
  const res = addMemoryFact(dataDir, { ...target, name, text, source: 'manual' });
  if (!res.ok) {
    console.error(JSON.stringify({ ok: false, reason: res.reason }));
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, action: res.action, chat: `${target.chatType}:${target.chatId}`, fact: res.fact, totalFacts: res.profile.facts.length }));
  process.exit(0);
}

if (command === 'forget') {
  const target = parseTarget(rest);
  const idOrNeedle = takeFlag(rest, ['--id'], '') || rest.join(' ').trim();
  if (!target || !idOrNeedle) {
    console.error('usage: node scripts/memory.js forget (--user <qq> | --group <gid>) --id <f1或关键词>');
    process.exit(2);
  }
  const res = removeMemoryFact(dataDir, { ...target, idOrNeedle });
  console.log(JSON.stringify({ ok: res.ok, removed: res.removed, remaining: res.profile.facts.length }));
  process.exit(res.ok ? 0 : 1);
}

if (command === 'show') {
  const target = parseTarget(rest);
  const asJson = takeBool(rest, ['--json']);
  if (!target) {
    console.error('usage: node scripts/memory.js show (--user <qq> | --group <gid>) [--json]');
    process.exit(2);
  }
  const profile = loadMemoryProfile(dataDir, target);
  if (asJson) {
    console.log(JSON.stringify(profile, null, 2));
  } else {
    const card = formatMemoryCard(profile);
    console.log(card || '(暂无长期记忆条目)');
  }
  process.exit(0);
}

if (command === 'list') {
  const profiles = listMemoryProfiles(dataDir);
  const asJson = takeBool(rest, ['--json']);
  if (asJson) {
    console.log(JSON.stringify(profiles, null, 2));
    process.exit(0);
  }
  if (!profiles.length) {
    console.log('(暂无结构化记忆档案)');
    process.exit(0);
  }
  for (const p of profiles) {
    const vibeTag = p.chat_type === 'group' && p.vibe?.tone ? ' | vibe=yes' : '';
    console.log(`- ${p.chat_type}:${p.id}${p.name ? ` (${p.name})` : ''} | facts=${p.facts.length}${vibeTag} | ${p.summary || '(无摘要)'}`);
  }
  process.exit(0);
}

if (command === 'vibe') {
  const target = parseTarget(rest);
  const all = takeBool(rest, ['--all']);
  const doDistill = takeBool(rest, ['--distill']);
  const force = takeBool(rest, ['--force']);
  const asJson = takeBool(rest, ['--json']);

  if (!doDistill) {
    if (!target || target.chatType !== 'group') {
      console.error('usage: node scripts/memory.js vibe --group <gid> [--json] | --distill (--group <gid> | --all) [--force]');
      process.exit(2);
    }
    const profile = loadMemoryProfile(dataDir, target);
    if (asJson) {
      console.log(JSON.stringify(profile.vibe || null, null, 2));
    } else {
      const lines = formatVibeLines(profile.vibe);
      console.log(lines.length ? lines.join('\n') : '(暂无群风小卡)');
    }
    process.exit(0);
  }

  const model = takeFlag(rest, ['--model'], process.env.MEMORY_DISTILL_MODEL || process.env.RUNNER_MODEL_ID || STYLE_DISTILL_DEFAULTS.distillModel);
  const providerName = takeFlag(rest, ['--provider'], process.env.MEMORY_DISTILL_PROVIDER || process.env.RUNNER_MODEL_PROVIDER || '');
  const provider = readOpenCodeProviderByName(providerName);
  if (!provider || !model) {
    console.error(JSON.stringify({ error: `Provider "${providerName}" or model "${model}" not configured` }));
    process.exit(1);
  }
  let ownerIds = [];
  if (process.env.WAKE_OWNER_IDS) {
    ownerIds = process.env.WAKE_OWNER_IDS.split(/[\s,]+/).filter(Boolean);
  } else {
    try {
      const pol = JSON.parse(fs.readFileSync(path.join(dataDir, 'policy.json'), 'utf8'));
      if (Array.isArray(pol?.private?.ownerIds)) ownerIds = pol.private.ownerIds.map(String).filter(Boolean);
    } catch { /* ignore */ }
  }

  const groupIds = [];
  if (target?.chatType === 'group') {
    groupIds.push(target.chatId);
  } else if (all) {
    const histDir = path.join(dataDir, 'history');
    try {
      for (const f of fs.readdirSync(histDir).sort()) {
        const m = /^group-([a-zA-Z0-9_-]+)\.jsonl$/.exec(f);
        if (m) groupIds.push(m[1]);
      }
    } catch { /* empty */ }
  } else {
    console.error('usage: node scripts/memory.js vibe --distill (--group <gid> | --all) [--force]');
    process.exit(2);
  }

  const results = [];
  for (const gid of groupIds) {
    const r = await distillGroupVibe({ dataDir, chatId: gid, ownerIds, provider, model, force });
    results.push({ group_id: gid, ...r });
  }
  console.log(JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
  process.exit(0);
}

if (command === 'backfill') {
  const summary = backfillHistoryFromLogs(dataDir);
  console.log(JSON.stringify(summary, null, 2));
  process.exit(0);
}

if (command === 'distill') {
  const target = parseTarget(rest);
  const all = takeBool(rest, ['--all']);
  const force = takeBool(rest, ['--force']);
  const model = takeFlag(rest, ['--model'], process.env.MEMORY_DISTILL_MODEL || process.env.RUNNER_MODEL_ID || MEMORY_DEFAULTS.distillModel);
  const providerName = takeFlag(rest, ['--provider'], process.env.MEMORY_DISTILL_PROVIDER || process.env.RUNNER_MODEL_PROVIDER || '');
  const provider = readOpenCodeProviderByName(providerName);
  if (!provider) {
    console.error(JSON.stringify({ error: `Provider "${providerName}" not found in OpenCode config` }));
    process.exit(1);
  }
  if (!target && !all) {
    console.error('usage: node scripts/memory.js distill (--user <qq> | --group <gid> | --all) [--force]');
    process.exit(2);
  }

  const targets = [];
  if (target) {
    targets.push(target);
  } else {
    const histDir = path.join(dataDir, 'history');
    let files = [];
    try { files = fs.readdirSync(histDir); } catch { /* empty */ }
    for (const f of files) {
      const m = /^(private|group)-([a-zA-Z0-9_-]+)\.jsonl$/.exec(f);
      if (m) targets.push({ chatType: m[1], chatId: m[2] });
    }
  }

  const results = [];
  for (const t of targets) {
    const r = await distillChatMemory({ dataDir, ...t, provider, model, force });
    results.push({ ...t, ...r });
  }
  console.log(JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
  process.exit(0);
}

console.log([
  'usage: node scripts/memory.js <command> [options]',
  '  recall   (--user <qq> | --group <gid>) [--q "关键词"] [--limit 30] [--hours 0]',
  '  remember (--user <qq> | --group <gid>) [--name "昵称"] "要记住的事实或约定"',
  '  forget   (--user <qq> | --group <gid>) --id <f1或关键词>',
  '  show     (--user <qq> | --group <gid>) [--json]',
  '  list     [--json]',
  '  backfill',
  '  distill  (--user <qq> | --group <gid> | --all) [--force]',
  '  vibe     --group <gid> [--json] | --distill (--group <gid> | --all) [--force]',
].join('\n'));
process.exit(command === 'help' || command === '--help' ? 0 : 2);
