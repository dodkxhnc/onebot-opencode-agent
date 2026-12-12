#!/usr/bin/env node
/**
 * Local CLI diagnostic tool for the trained Laya AI-vibe probe ("人机味体检仪").
 * Usage:
 *   node scripts/ai-vibe-check.js --text "外卖25，里头小半是配送和包装费"
 *   node scripts/ai-vibe-check.js --self [--group <gid>] [--limit 40] [--detail]
 *   node scripts/ai-vibe-check.js --user <qq> --group <gid> [--limit 60] [--detail]
 */
import fs from 'node:fs';
import path from 'node:path';
import { LayaClient } from '../src/laya.js';
import { collectUserSamplesForVibe, cleanTextForVibe, isUsableVibeSample } from '../src/ai-vibe.js';

const root = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] != null ? args[i + 1] : fallback;
};
const hasFlag = (name) => args.includes(name);

function resolveDataDir() {
  if (process.env.WAKE_DATA_DIR) return path.resolve(process.env.WAKE_DATA_DIR);
  return path.join(root, 'data/wake');
}

function resolveLaya() {
  if (process.env.LAYA_SOCKET) return new LayaClient({ socketPath: process.env.LAYA_SOCKET, timeoutMs: 10_000 });
  if (process.env.LAYA_TCP) {
    const [host, port] = process.env.LAYA_TCP.split(':');
    return new LayaClient({ host, port: Number(port), timeoutMs: 10_000 });
  }
  return new LayaClient({ socketPath: path.join(root, 'data/laya/run/laya.sock'), timeoutMs: 10_000 });
}

async function main() {
  const laya = resolveLaya();
  const dataDir = resolveDataDir();
  const detail = hasFlag('--detail');
  const mode = flag('--mode', 'hybrid');
  const limit = Number(flag('--limit', '60'));
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('--limit must be between 1 and 100');

  const singleText = flag('--text');
  if (singleText != null) {
    const res = await laya.judgeAiVibe([singleText], { mode, includePerMsg: true });
    if (!res) { console.error('Laya /ai-vibe unavailable'); process.exit(1); }
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (hasFlag('--self')) {
    const gid = flag('--group', '');
    const ledgerFile = path.join(dataDir, 'ledger.jsonl');
    const lines = fs.readFileSync(ledgerFile, 'utf8').trim().split('\n');
    const texts = [];
    for (const l of lines.slice(-2000)) {
      let j;
      try { j = JSON.parse(l); } catch { continue; }
      if (j.status !== 'sent' || String(j.key || '').includes('#')) continue;
      if (gid && String(j.group_id || '') !== String(gid)) continue;
      const arr = Array.isArray(j.texts) ? j.texts : (j.text ? [j.text] : []);
      for (const t of arr) {
        const c = cleanTextForVibe(t);
        if (isUsableVibeSample(c)) texts.push(c);
      }
    }
    const samples = texts.slice(-limit);
    const res = await laya.judgeAiVibe(samples, { mode, includePerMsg: detail });
    if (!res) { console.error('Laya /ai-vibe unavailable'); process.exit(1); }
    console.log(JSON.stringify({ target: 'self', group: gid || 'all', ...res }, null, 2));
    return;
  }

  const userId = flag('--user');
  const groupId = flag('--group');
  if (userId && groupId) {
    const collected = collectUserSamplesForVibe({ dataDir, groupId, targetUserId: userId, maxSamples: limit });
    if (!collected.samples.length) {
      console.log(JSON.stringify({ target: userId, group: groupId, sample_count: 0 }));
      return;
    }
    const res = await laya.judgeAiVibe(collected.samples, { mode, includePerMsg: detail });
    if (!res) { console.error('Laya /ai-vibe unavailable'); process.exit(1); }
    console.log(JSON.stringify({ target: collected.targetUserId, name: collected.displayName, group: groupId, ...res }, null, 2));
    return;
  }

  console.error([
    'usage: node scripts/ai-vibe-check.js [options]',
    '  --text "<sentence>"',
    '  --self [--group <gid>] [--limit 40] [--detail]',
    '  --user <qq> --group <gid> [--limit 60] [--detail]',
  ].join('\n'));
  process.exit(1);
}

main();
