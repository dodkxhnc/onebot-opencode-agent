import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { WebSocketServer } from 'ws';
import {
  BOT_STYLE_DEFAULTS,
  analyzeMessageStyle,
  summarizeUserStyle,
  emptyBotStyleStore,
  recordStyleSample,
  shouldCheckBotStyle,
  formatLayaBotStyleInput,
  applyLayaBotVerdict,
  effectiveBotStatus,
  decideBotStyleAction,
  setManualBotStatus,
} from '../src/bot-style.js';
import { formatWakePrompt } from '../src/wake-runner.js';

const root = path.resolve(import.meta.dirname, '..');
const runWake = (args, { dir, env = {} } = {}) => new Promise((resolve) => {
  const child = spawn(process.execPath, ['scripts/wake.js', ...args], {
    cwd: root,
    env: { ...process.env, WAKE_DATA_DIR: dir, WAKE_RELAY_SOCKET: '', LAYA_TCP: '', ...env },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (x) => { stdout += x; });
  child.stderr.on('data', (x) => { stderr += x; });
  child.on('exit', (code) => resolve({ code, stdout, stderr }));
});

test('natural short group chat stays clean human and never triggers Laya', () => {
  const store = emptyBotStyleStore();
  const msgs = ['早早早', '笑死我了hhh', '中午吃啥呀', '我去买杯奶茶'];
  let now = 100_000;
  for (const text of msgs) {
    recordStyleSample(store, { userId: '1001', name: '普通群友', text, groupId: '9001', at: now }, BOT_STYLE_DEFAULTS);
    now += 5000;
  }
  const profile = store.users['1001'];
  assert.equal(profile.status, 'human');
  assert.equal(profile.cleanHumanStreak, 4);
  assert.equal(profile.summary.hitMessages, 0);
  assert.equal(shouldCheckBotStyle('1001', profile, BOT_STYLE_DEFAULTS, now), false);
});

test('single pasted AI paragraph does not falsely trigger bot detection', () => {
  const store = emptyBotStyleStore();
  let now = 100_000;
  recordStyleSample(store, {
    userId: '1002',
    name: '转发群友',
    text: '作为一个AI助手，很高兴为你解答！具体步骤如下：\n1. 打开设置\n2. 确认配置\n希望这能帮到你，如果你还有其他问题，欢迎随时提问。',
    groupId: '9001',
    at: now,
  });
  recordStyleSample(store, { userId: '1002', text: 'gpt给我回的这个', groupId: '9001', at: now + 5000 });
  recordStyleSample(store, { userId: '1002', text: '好像没啥用hh', groupId: '9001', at: now + 10000 });

  const profile = store.users['1002'];
  assert.equal(profile.summary.hitMessages, 1);
  assert.equal(shouldCheckBotStyle('1002', profile, BOT_STYLE_DEFAULTS, now + 10000), false);
  assert.equal(effectiveBotStatus('1002', profile, BOT_STYLE_DEFAULTS, now + 10000), 'human');
});

test('repeated assistant-ese and degraded RP templates trigger Laya check and recover on clean human chat', () => {
  const store = emptyBotStyleStore();
  let now = 200_000;
  const rpBotMsgs = [
    '（歪了歪头，眨了眨眼）确实呢，你说的这个问题真的很有趣呀！你觉得呢？',
    '（轻轻拍了拍你的肩膀）嗯嗯，我非常理解你的感受！希望这些话能帮到你，有其他想法随时告诉我哦～',
    '（露出一丝温柔的微笑）总的来说，保持好心情才是最重要的呀。你平时也喜欢这样安排吗？',
  ];
  for (const text of rpBotMsgs) {
    recordStyleSample(store, { userId: '2001', name: '退化小机', text, groupId: '9001', at: now });
    now += 10_000;
  }
  const profile = store.users['2001'];
  assert.equal(profile.status, 'suspect');
  assert.ok(profile.summary.combinedScore >= BOT_STYLE_DEFAULTS.scoreThreshold);
  assert.ok(profile.summary.cues.includes('rp_template_repeat'));
  assert.equal(shouldCheckBotStyle('2001', profile, BOT_STYLE_DEFAULTS, now), true);

  const layaInput = formatLayaBotStyleInput(profile);
  assert.match(layaInput, /退化小机/);
  assert.match(layaInput, /1\. /);

  applyLayaBotVerdict(profile, { style: 'obvious_bot' }, BOT_STYLE_DEFAULTS, now);
  assert.equal(effectiveBotStatus('2001', profile, BOT_STYLE_DEFAULTS, now), 'bot');

  // Consecutive clean short human messages recover automatically
  for (const text of ['啊这', '笑死', '算了不弄了', '睡觉去了']) {
    now += 10_000;
    recordStyleSample(store, { userId: '2001', text, groupId: '9001', at: now });
  }
  assert.equal(profile.status, 'human');
  assert.equal(profile.verdictSource, 'human_recovery');
  assert.equal(effectiveBotStatus('2001', profile, BOT_STYLE_DEFAULTS, now), 'human');
});

test('all four configurable enforcement modes and allow/block overrides behave as expected', () => {
  const store = emptyBotStyleStore();
  const now = 500_000;
  const profile = setManualBotStatus(store, { userId: '3001', status: 'bot', note: 'test', now });
  profile.manual = null; // simulate auto-confirmed bot
  profile.status = 'bot';
  profile.verdictAt = now;
  profile.verdictSource = 'laya';

  // observe: never blocks, still tags
  const obsProactive = decideBotStyleAction({ userId: '3001', profile, isDirect: false, cfg: { mode: 'observe' }, now });
  assert.equal(obsProactive.allow, true);
  assert.equal(obsProactive.tag?.status, 'bot');

  // proactive_only: blocks autonomous, allows direct
  const proAuto = decideBotStyleAction({ userId: '3001', profile, isDirect: false, cfg: { mode: 'proactive_only' }, now });
  const proDirect = decideBotStyleAction({ userId: '3001', profile, isDirect: true, cfg: { mode: 'proactive_only' }, now });
  assert.equal(proAuto.allow, false);
  assert.equal(proAuto.blocked, 'bot_style_proactive');
  assert.equal(proDirect.allow, true);

  // throttle: blocks autonomous, throttles direct by probability and cooldown
  const thrAuto = decideBotStyleAction({ userId: '3001', profile, isDirect: false, cfg: { mode: 'throttle', directProbability: 0.5 }, now });
  assert.equal(thrAuto.allow, false);
  const thrDirectHit = decideBotStyleAction({ userId: '3001', profile, isDirect: true, cfg: { mode: 'throttle', directProbability: 0.5 }, now, random: () => 0.1 });
  const thrDirectMiss = decideBotStyleAction({ userId: '3001', profile, isDirect: true, cfg: { mode: 'throttle', directProbability: 0.5 }, now, random: () => 0.9 });
  assert.equal(thrDirectHit.allow, true);
  assert.equal(thrDirectMiss.allow, false);
  assert.equal(thrDirectMiss.blocked, 'bot_style_direct_throttle');

  profile.lastDirectAllowedAt = now - 60_000;
  const thrCooldown = decideBotStyleAction({ userId: '3001', profile, isDirect: true, cfg: { mode: 'throttle', directProbability: 1, directCooldownMs: 300_000 }, now, random: () => 0 });
  assert.equal(thrCooldown.allow, false);
  assert.equal(thrCooldown.blocked, 'bot_style_direct_cooldown');

  // block_all: blocks both
  const blkDirect = decideBotStyleAction({ userId: '3001', profile, isDirect: true, cfg: { mode: 'block_all' }, now });
  assert.equal(blkDirect.allow, false);
  assert.equal(blkDirect.blocked, 'bot_style_block_direct');

  // allowUsers overrides bot status
  const allowed = decideBotStyleAction({ userId: '3001', profile, isDirect: true, cfg: { mode: 'block_all', allowUsers: ['3001'] }, now });
  assert.equal(allowed.allow, true);
  assert.equal(allowed.status, 'human');
});

test('formatWakePrompt renders bot_style tags only for flagged speakers', () => {
  const prompt = formatWakePrompt({
    n: 7,
    at: Date.now(),
    chat_type: 'group',
    group_id: '30001',
    reason: 'mention',
    context: [],
    new: [
      { id: '1', user_id: '4001', name: '机味号', text: '综上所述...', addressed: true, bot_style: { status: 'bot', score: 0.9 } },
      { id: '2', user_id: '4002', name: '疑似号', text: '（歪头）你好', bot_style: { status: 'suspect', score: 0.6 } },
      { id: '3', user_id: '4003', name: '活人', text: '哈哈' },
    ],
  });
  assert.match(prompt, /\[id:1 u:4001 机味bot @我\] 机味号:/);
  assert.match(prompt, /\[id:2 u:4002 疑似机味\] 疑似号:/);
  assert.match(prompt, /\[id:3 u:4003\] 活人:/);
});

test('analyzeMessageStyle skips commands and bare URLs', () => {
  assert.equal(analyzeMessageStyle('/sleep 5m').skipped, true);
  assert.equal(analyzeMessageStyle('https://example.com/abc').skipped, true);
  assert.equal(summarizeUserStyle([]).combinedScore, 0);
});

test('declared bot nicknames and leaked CoT immediately mark bot without false-flagging human owners', () => {
  const store = emptyBotStyleStore();
  const now = Date.now();

  const p1 = recordStyleSample(store, {
    userId: '900002',
    name: '示例Bot（主人10003）',
    text: '不注入才安全这事听着像免责声明',
    at: now,
  });
  assert.equal(p1.status, 'bot');
  assert.equal(p1.verdictSource, 'declared_bot_name');
  assert.equal(effectiveBotStatus('900002', p1, BOT_STYLE_DEFAULTS, now), 'bot');
  assert.equal(shouldCheckBotStyle('900002', p1, BOT_STYLE_DEFAULTS, now), false);

  const p2 = recordStyleSample(store, {
    userId: '900003',
    name: '测试账号',
    text: '【我需要回复什么：顺一句就行】【我为什么想回复：被点名了】',
    at: now,
  });
  assert.equal(p2.status, 'bot');
  assert.equal(p2.verdictSource, 'cot_leak');

  const humanOwner = recordStyleSample(store, {
    userId: '10003',
    name: '群友(示例Bot报故障找我)',
    text: '笑死，真假',
    at: now,
  });
  assert.equal(humanOwner.status, 'human');
  assert.equal(effectiveBotStatus('10003', humanOwner, BOT_STYLE_DEFAULTS, now), 'human');
});

test('daemon calls Laya /bot-style, enforces configurable mode, and respects live bot-mark CLI', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snow-bot-style-'));
  fs.writeFileSync(path.join(dir, 'policy.json'), JSON.stringify({
    lowProbability: 0,
    botStyle: {
      enabled: true,
      mode: 'block_all',
      minMessages: 3,
      minHeuristicHits: 2,
      scoreThreshold: 0.5,
    },
  }));

  const layaCalls = [];
  const snow = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/get_login_info') return res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 1, nickname: '小助' } }));
    res.end(JSON.stringify({ status: 'ok', retcode: 0, data: [] }));
  });
  const events = new WebSocketServer({ server: snow });
  const laya = http.createServer((req, res) => {
    let body = '';
    req.on('data', (x) => { body += x; });
    req.on('end', () => {
      layaCalls.push({ url: req.url, body });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/bot-style') return res.end(JSON.stringify({ style: 'obvious_bot' }));
      if (req.url === '/address') return res.end(JSON.stringify({ addressed: 'bot' }));
      if (req.url === '/fatigue') return res.end(JSON.stringify({ fatigue: 'fresh' }));
      return res.end(JSON.stringify({ topic: 'ordinary', sensitivity: 0, candidate: true }));
    });
  });

  const layaSocket = path.join(dir, 'laya.sock');
  await new Promise((resolve) => laya.listen(layaSocket, resolve));
  await new Promise((resolve) => snow.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${snow.address().port}/`;
  const env = {
    SNOWLUMA_HTTP_URL: base,
    SNOWLUMA_WS_URL: base.replace('http:', 'ws:'),
    LAYA_SOCKET: layaSocket,
    WAKE_GATHER_MS: '60',
    WAKE_REVIEW_DELAY_MS: '80',
    WAKE_DISABLE_FRIEND_POLL: '1',
  };
  const daemon = spawn(process.execPath, ['scripts/wake.js', 'serve'], {
    cwd: root,
    env: { ...process.env, WAKE_DATA_DIR: dir, WAKE_RELAY_SOCKET: '', LAYA_TCP: '', ...env },
  });
  let stderr = '';
  daemon.stderr.on('data', (x) => { stderr += x; });
  t.after(async () => {
    const closed = new Promise((resolve) => daemon.once('close', resolve));
    daemon.kill();
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 3000))]);
    for (const ws of events.clients) ws.terminate();
    events.close();
    laya.close();
    snow.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const waitFor = async (fn, msg = 'timeout') => {
    for (let i = 0; i < 160; i++) {
      if (await fn()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`${msg}: ${stderr}`);
  };
  await waitFor(() => events.clients.size > 0, 'ws connect');
  const ws = [...events.clients][0];

  // Bot sends 3 AI-style messages, the 3rd directly @-mentions SnowLuma
  const botMsgs = [
    { id: 101, atBot: false, text: '作为一个AI助手，很高兴为你解答！具体步骤如下：\n1. 打开设置\n2. 确认配置\n希望这能帮到你！' },
    { id: 102, atBot: false, text: '值得注意的是，综上所述，建议结合实际情况选择。如果你还有其他问题，随时欢迎提问。' },
    { id: 103, atBot: true, text: '（歪了歪头）这是一个非常好的问题！总的来说我认为很有道理，你觉得呢？' },
  ];
  for (const m of botMsgs) {
    ws.send(JSON.stringify({
      post_type: 'message',
      message_type: 'group',
      self_id: 1,
      user_id: 8888,
      group_id: 77777,
      message_id: m.id,
      sender: { nickname: '僵硬机' },
      message: [
        ...(m.atBot ? [{ type: 'at', data: { qq: '1' } }] : []),
        { type: 'text', data: { text: m.text } },
      ],
    }));
    await new Promise((r) => setTimeout(r, 40));
  }

  await waitFor(() => layaCalls.some((c) => c.url === '/bot-style'), 'laya /bot-style called');
  await waitFor(() => stderr.includes('bot_style_block_direct'), 'bot direct mention blocked');
  assert.equal(fs.existsSync(path.join(dir, 'queue.jsonl')), false, 'blocked bot must not enqueue a wake');

  // Inspect via CLI `bots`
  const listRes = await runWake(['bots', '--flagged'], { dir, env });
  assert.equal(listRes.code, 0, listRes.stderr);
  const parsedList = JSON.parse(listRes.stdout);
  assert.equal(parsedList.users.length, 1);
  assert.equal(parsedList.users[0].user_id, '8888');
  assert.equal(parsedList.users[0].effectiveStatus, 'bot');

  // Whitelist via CLI `bot-mark --status human` and verify immediate live unblock
  const markRes = await runWake(['bot-mark', '--user', '8888', '--status', 'human', '--note', '朋友测试'], { dir, env });
  assert.equal(markRes.code, 0, markRes.stderr);
  assert.equal(JSON.parse(markRes.stdout).effectiveStatus, 'human');

  ws.send(JSON.stringify({
    post_type: 'message',
    message_type: 'group',
    self_id: 1,
    user_id: 8888,
    group_id: 77777,
    message_id: 104,
    sender: { nickname: '僵硬机' },
    message: [{ type: 'at', data: { qq: '1' } }, { type: 'text', data: { text: '在吗' } }],
  }));

  await waitFor(() => fs.existsSync(path.join(dir, 'queue.jsonl')), 'whitelisted user wakes immediately');
  const queueLines = fs.readFileSync(path.join(dir, 'queue.jsonl'), 'utf8').trim().split('\n');
  assert.equal(queueLines.length, 1);
  assert.equal(JSON.parse(queueLines[0]).reason, 'mention');
});
