import fs from 'node:fs';

// A person earns three chances; each completed group of three lowers how likely
// an automatic wake is by severity/10, where severity is 0..10.
export const RISK_DEFAULTS = {
  windowMs: 7 * 86_400_000,
  chances: 3,
  severityMax: 10,
  warning: '这类话我不接。再这样我不理你了',
  // 踩雷内容：这些话题被点到时才算一次，别的玩笑不算。
  categories: ['色情或小黄文', '反复纠缠要回应', '拿关系或情绪施压'],
};

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

export function readRisk(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const values = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { values.push(JSON.parse(line)); } catch { /* a line still being appended */ }
  }
  return values;
}

export function appendRisk(file, record) {
  const line = JSON.stringify({
    at: Number(record.at) || Date.now(),
    group_id: String(record.group_id ?? ''),
    user_id: String(record.user_id ?? ''),
    severity: clamp(Number(record.severity) || 0, 0, RISK_DEFAULTS.severityMax),
    ...(record.note ? { note: String(record.note).slice(0, 200) } : {}),
  });
  fs.appendFileSync(file, `${line}\n`, { mode: 0o640 });
  return JSON.parse(line);
}

export function withinWindow(record, now = Date.now(), windowMs = RISK_DEFAULTS.windowMs) {
  const at = Number(record?.at) || 0;
  return at > 0 && now - at <= windowMs;
}

export function summarizeRisk(records, { userId, now = Date.now(), windowMs = RISK_DEFAULTS.windowMs,
  chances = RISK_DEFAULTS.chances } = {}) {
  const mine = records.filter((record) => String(record.user_id) === String(userId) && withinWindow(record, now, windowMs));
  if (!mine.length) return { count: 0, blocks: 0, severity: 0, lastAt: 0 };
  const severity = Math.max(...mine.map((record) => clamp(Number(record.severity) || 0, 0, RISK_DEFAULTS.severityMax)));
  const lastAt = Math.max(...mine.map((record) => Number(record.at) || 0));
  return { count: mine.length, blocks: Math.floor(mine.length / chances), severity, lastAt };
}

export function riskProbability(base, risk, { severityMax = RISK_DEFAULTS.severityMax,
  chances = RISK_DEFAULTS.chances } = {}) {
  const normal = clamp(Number(base) || 0, 0, 1);
  const count = Number(risk?.count) || 0;
  const blocks = risk?.blocks ?? Math.floor(count / chances);
  if (blocks <= 0) return normal;
  const severity = clamp(Number(risk?.severity) || 0, 0, severityMax);
  return clamp(normal - (severity * blocks) / 10, 0, 1);
}

export function warningFor(count, { chances = RISK_DEFAULTS.chances, warning = RISK_DEFAULTS.warning } = {}) {
  const n = Number(count) || 0;
  if (n < 1 || n > chances) return null;
  return warning;
}
