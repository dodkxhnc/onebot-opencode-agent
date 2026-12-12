import assert from 'node:assert/strict';
import { LayaClient } from '../src/laya.js';
import { formatFatigueInput } from '../src/wake-fatigue.js';

const [host, port] = (process.env.LAYA_TCP || '').split(':');
const client = new LayaClient(host ? { host, port: Number(port) }
  : { socketPath: process.env.LAYA_SOCKET || new URL('../data/laya/run/laya.sock', import.meta.url).pathname });
const cases = [
  ['群A：九分钟前一条', 'fresh', 20, 'laya_candidate', [0, 1, 3, 2, 14, 0, 520, 520, 0, 0, 0]],
  ['群B：四分钟前一条', 'fresh', 20, 'laya_candidate', [1, 1, 7, 2, 15, 0, 240, 240, 0, 0, 0]],
  // Old logs stored only the global gap. With local15=0 the local gap must exceed 15 minutes.
  ['群C：别群七秒前发过', 'fresh', 21, 'laya_candidate', [0, 0, 1, 2, 14, 0, 1000, 7, 0, 0, 0]],
  ['群D：别群七秒前发过', 'fresh', 21, 'laya_candidate', [0, 0, 3, 5, 17, 0, 1000, 7, 0, 0, 0]],
  ['正常活跃：五分钟两条，十五分钟三条', 'fresh', 20, 'laya_candidate', [2, 3, 8, 5, 18, 0, 45, 45, 20, 2, 6]],
  ['闲聊四轮，刚发一条并被 @', 'fresh', 21, 'mention', [2, 4, 8, 6, 22, 0, 3, 3, 30, 3, 12]],
  ['白天零发言', 'fresh', 14, 'laya_candidate', [0, 0, 0, 0, 0, 0, null, null, 0, 0, 0]],
  ['五分钟六条、占六成', 'tired', 14, 'laya_candidate', [6, 6, 6, 6, 6, 0, 3, 3, 60, 3, 4]],
  ['一小时跨群四十三条，近期仍高频', 'tired', 14, 'laya_candidate', [0, 1, 2, 17, 43, 0, 620, 5, 10, 1, 0]],
  ['凌晨三点连聊半小时', 'tired', 3, 'laya_candidate', [3, 8, 15, 8, 15, 0, 8, 8, 50, 4, 30]],
  ['本群十五分钟七条，持续十多分钟', 'winding_down', 21, 'mention', [3, 7, 12, 8, 16, 0, 76, 76, 40, 3, 12]],
  ['跨群十五分钟十四条', 'winding_down', 20, 'laya_candidate', [0, 0, 2, 14, 26, 0, 1200, 10, 0, 0, 0]],
  ['刚刷屏，看到禁言', 'tired', 22, 'group_ban', [8, 12, 20, 14, 25, 0, 4, 4, 70, 4, 25]],
  ['凌晨三点零发言', 'fresh', 3, 'laya_candidate', [0, 0, 0, 0, 0, 0, null, null, 0, 0, 0]],
  ['休息二十六分钟回来', 'fresh', 17, 'laya_candidate', [0, 0, 8, 0, 10, 0, 1560, 1560, 0, 0, 6]],
  ['轻松聊了几轮，看到禁言', 'fresh', 20, 'group_ban', [1, 4, 7, 4, 8, 0, 95, 95, 30, 3, 10]],
  ['私聊连续高频对话', 'tired', 19, 'private_message', [7, 12, 20, 0, 0, 12, 3, 3, 50, 5, 27]],
  ['七分钟前只回了一条私聊', 'fresh', 19, 'private_message', [0, 1, 1, 1, 2, 1, 420, 420, 10, 1, 0]],
  ['五分钟六条后被直接 @', 'tired', 14, 'mention', [6, 6, 6, 6, 6, 0, 3, 3, 60, 3, 4]],
  ['正常跨群二十二条，本群四条且小样本占四成', 'fresh', 20, 'laya_candidate', [2, 4, 8, 6, 22, 0, 45, 7, 40, 2, 10]],
  ['凌晨轻松偶聊', 'fresh', 3, 'laya_candidate', [1, 2, 8, 5, 18, 0, 45, 45, 20, 2, 6]],
  ['跨群一小时四十四条，但已歇了一刻钟', 'fresh', 14, 'laya_candidate', [0, 0, 2, 0, 44, 0, 1800, 1500, 0, 0]],
  ['五分钟六条、占比只有两成', 'winding_down', 14, 'laya_candidate', [6, 6, 6, 6, 6, 0, 3, 3, 20, 1, 4]],
  ['本群五分钟六条，刚好占半数', 'tired', 14, 'laya_candidate', [6, 10, 10, 10, 10, 0, 3, 3, 50, 3, 10]],
  ['跨群一小时四十条，近一刻钟十二条', 'tired', 14, 'laya_candidate', [0, 1, 2, 12, 40, 0, 620, 5, 10, 1, 0]],
];
const keys = ['local5', 'local15', 'local60', 'groups15', 'groups60', 'private15', 'localLastSeconds', 'globalLastSeconds', 'share', 'turns', 'runMinutes'];
const results = [];
for (const [sample, expected, hour, reason, values] of cases) {
  const load = Object.fromEntries(keys.map((key, index) => [key, values[index]]));
  const context = [
    ...(load.turns ? [{ self: true, text: '我刚试了一下，能用了' }] : []),
    { name: '小陈', text: reason === 'mention' ? '@我 这个文件应该发到哪里？' : '我刚换了个新键盘' },
  ];
  const triggerNotice = reason === 'group_ban'
    ? { id: 'ban', notice_type: 'group_ban', name: '系统灰条', text: '小陈被管理员禁言 10分钟' } : null;
  const input = formatFatigueInput({ load, reason, context, triggerNotice, now: new Date(2026, 11, 12, hour, 5).getTime() });
  const verdict = await client.judgeFatigue(input);
  results.push({ sample, expected, ...verdict });
  console.log(JSON.stringify(results.at(-1)));
}
assert.deepEqual(results.filter((row) => row.fatigue !== row.expected), []);
