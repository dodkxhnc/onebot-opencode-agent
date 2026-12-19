import test from 'node:test';
import assert from 'node:assert/strict';
import { splitJudgeRows, summarizeJudgeRows } from '../scripts/build-laya-judge-dataset.js';

const latest = 'aaaaaaaaaaaa';
const earlier = 'bbbbbbbbbbbb';
const hour = 3_600_000;
const origin = Date.UTC(2025, 0, 1);

const record = (i, group = '10001', overrides = {}) => ({
  group_id: group, wake_at: origin + i * hour, ts: origin + (100 - i) * hour,
  trainable: true, reason: 'laya_candidate', prompt_sha: latest,
  teacher: { speech: i % 2 ? 'reply' : 'silent' }, new_count: 2, context_count: 3,
  laya: { task: 'judge', input: `甲: 示例 ${group}/${i}\n乙: 回复 ${group}/${i}`,
    output: { topic: 'ordinary', sensitivity: 0, candidate: true } },
  ...overrides,
});

test('detects the latest eligible prompt by wake time; older prompts need explicit opt-in', () => {
  const stable = Array.from({ length: 20 }, (_, i) => record(i));
  const old = [record(-4, '10002', { prompt_sha: earlier }), record(16, '10002', { prompt_sha: earlier })];
  const rejected = [record(40, '10002', { prompt_sha: earlier, trainable: false }),
    record(41, '10002', { reason: 'intervene' }), record(42, '10002', { teacher: { speech: 'unknown' } }),
    record(43, '10002', { laya: { task: 'judge', input: ' ' } }), record(44, '10002', { laya: { task: 'address' } })];
  const records = [...stable.toReversed(), ...old, ...rejected];
  const { splits, counts, latestPromptSha } = splitJudgeRows(records, { olderPromptShas: [earlier] });
  assert.equal(latestPromptSha, latest);
  assert.deepEqual(Object.values(splits).map((rows) => rows.length), [14, 3, 3, 1]);
  assert.equal(counts.eligible_latest, 20);
  assert.equal(splits.test[0].at, stable[17].wake_at);
  assert.equal(splits.test[0].label, 1);
  assert.equal(splits.test[0].input_lines, 2);
  assert.equal(splits.test[0].new_count, 2);
  assert.equal(splits.test[0].context_count, 3);
  assert.equal(splits.test[0].laya_output.sensitivity, 0);
  assert.equal(splits['train-extra'][0].prompt_sha, earlier);
  assert.ok([splits.train, splits.val, splits.test].flat().every((row) => row.prompt_sha === latest));
  assert.equal(splitJudgeRows(records).splits['train-extra'].length, 0);
  assert.equal(splitJudgeRows(records, { promptSha: earlier }).latestPromptSha, earlier);
});

test('purges overlapping boundary times and normalized chat pairs across groups', () => {
  const rows = Array.from({ length: 20 }, (_, i) => record(i));
  rows[13].wake_at = rows[14].wake_at - 60_000;
  rows[16].wake_at = rows[17].wake_at - 60_000;
  rows[17].laya.input = 'A: window start\nB: shared turn\nC: shared reply';
  rows.push(record(0, '10002', { laya: { task: 'judge', input: 'Ｄ: shared  turn\nE: SHARED reply\nF: window end' } }));
  rows.push(record(1, '10002', { laya: { task: 'judge', input: 'A: a different topic\nE: Shared turn' } }));
  rows.push(record(18, '10002'), record(19, '10002'));
  const { splits, counts } = splitJudgeRows(rows);
  assert.equal(counts.time_purged, 2);
  assert.equal(counts.text_purged, 2);
  assert.ok(!splits.train.some((row) => row.group_id === '10002'));
  assert.equal(splits.train.at(-1).at, rows[12].wake_at);
  assert.equal(splits.val.filter((row) => row.group_id === '10001').at(-1).at, rows[15].wake_at);
  assert.equal(splits.test[0].input, rows[17].laya.input);
});

test('only summarizes high-volume cohorts when requested', () => {
  const { splits } = splitJudgeRows([record(0), record(1, '10002')]);
  const overall = { pos: 1, neg: 1 };
  const per_group = { '10001': { pos: 0, neg: 1 }, '10002': { pos: 1, neg: 0 } };
  assert.deepEqual(summarizeJudgeRows(splits.train), { overall, per_group });
  assert.deepEqual(summarizeJudgeRows(splits.train, ['10001']), {
    overall, per_group, high_volume: per_group['10001'], other_groups: per_group['10002'],
  });
});
