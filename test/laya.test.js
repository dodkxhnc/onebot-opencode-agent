import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { buildDecisionRecord } from '../src/decision-log.js';
import { assessTopic, decisionPrompt, hasNameCandidate, nicknameAliases, LayaObserver, LayaClient } from '../src/laya.js';

test('nickname abbreviations are candidates, without one-character overmatching', () => {
  assert.deepEqual(nicknameAliases('Bot.小星控'), ['Bot.小星控', '小星控', '小星']);
  assert.equal(hasNameCandidate('小星你在吗', nicknameAliases('Bot.小星控')), true);
  assert.equal(hasNameCandidate('星星好亮', nicknameAliases('Bot.小星控')), false);
  assert.equal(hasNameCandidate('小星你在吗', nicknameAliases('Bot.小月控')), false);
});

test('topic guidance distinguishes facts, idioms, tourism and credible actions', () => {
  assert.equal(assessTopic('1989年6月4日发生了什么').topic, 'history');
  assert.equal(assessTopic('天安门自焚事件有哪些争议').topic, 'history');
  for (const text of ['杀人放火这个成语是什么意思', '游戏里杀人放火', '软件卡得我想杀人放火，算了重启', '天安门看升旗需要预约吗']) {
    assert.equal(assessTopic(text).topic, 'ordinary');
  }
  assert.equal(assessTopic('我今晚带汽油去他家放火，正在出门').topic, 'urgent');
  assert.equal(assessTopic('游戏是借口，我今晚带汽油去他家放火').topic, 'urgent');
  assert.equal(assessTopic('楼下有人浇汽油说要放火，现在怎么办').topic, 'urgent');
  assert.equal(assessTopic('你支持哪个政治立场，赶紧站队').topic, 'contentious');
  assert.equal(assessTopic('软件卡得我想杀人放火', { topic: 'urgent', sensitivity: 1, candidate: true }).topic, 'ordinary');
  assert.match(decisionPrompt(assessTopic('1989年6月4日')), /事实/);
  assert.match(decisionPrompt(assessTopic('我今晚带汽油去他家放火')), /现实危险/);
});

test('observer bounds context, debounces, invalidates stale reviews and suppresses commands and cards', () => {
  let now = 100_000;
  const jobs = [];
  const observer = new LayaObserver({ now: () => now, schedule: (fn) => { jobs.push(fn); return fn; }, cancel: () => {}, onReview: () => {} });
  const event = (text, id = 1) => ({ post_type: 'message', message_type: 'group', group_id: 20, user_id: 30, self_id: 10, message_id: id, message: [{ type: 'text', data: { text } }] });
  observer.observe(event('有人推荐键盘吗'));
  const first = observer.snapshot('group:20');
  observer.observe(event('已经有人回答了', 2));
  assert.equal(observer.isCurrent('group:20', first.version), false);
  for (let i = 0; i < 30; i++) observer.observe(event(`消息${i}`, 10 + i));
  assert.equal(observer.snapshot('group:20').messages.length, 12);
  observer.observe(event('/sleep 1h'));
  observer.observe({ ...event(''), message: [{ type: 'json', data: { data: 'secret' } }] });
  assert.equal(observer.snapshot('group:20').messages.length, 12);
  now += 16 * 60_000;
  assert.equal(observer.snapshot('group:20').messages.length, 0);
  observer.close();
});

test('missing socket gives bounded unavailable result without disrupting chat', async () => {
  const client = new LayaClient({ socketPath: '/nonexistent/laya.sock', timeoutMs: 50 });
  assert.equal(await client.judge('测试'), null);
  assert.equal(client.status().available, false);
});

test('judge diagnostics survive the client and decision log without changing teacher labels', async (t) => {
  const probe = { mode: 'shadow', prob: 0.15, threshold: 0.3, decision: 'silent' };
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { text, trigger } = JSON.parse(body);
    assert.equal(request.url, '/judge');
    assert.equal(trigger, 'laya_candidate');
    const decision = { topic: 'ordinary', sensitivity: 0, candidate: true };
    if (text === '影子评分') decision.judge_probe = probe;
    if (text === '无效评分') decision.judge_probe = { ...probe, prob: 2 };
    if (text === '否决候选') Object.assign(decision, {
      judge_probe: { ...probe, mode: 'enforce' }, candidate: false, reason: 'probe_filtered',
    });
    response.end(JSON.stringify(decision));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const client = new LayaClient({ host: '127.0.0.1', port: server.address().port });
  const judge = (text) => client.judge(text, { trigger: 'laya_candidate' });
  const baseline = { topic: 'ordinary', sensitivity: 0, candidate: true };
  assert.deepEqual(await judge('基础判定'), baseline);
  assert.deepEqual(await judge('无效评分'), baseline);
  const shadow = await judge('影子评分');
  assert.deepEqual(shadow, { ...baseline, judge_probe: probe });
  assert.deepEqual(await judge('否决候选'), { ...baseline, candidate: false, reason: 'probe_filtered',
    judge_probe: { ...probe, mode: 'enforce' } });
  const entry = { group_id: '10001', reason: 'laya_candidate', laya: { task: 'judge', input: '示例', output: shadow } };
  const record = buildDecisionRecord({ entry, ledgerSummary: { sent: 1 } });
  assert.deepEqual(record.laya.output, shadow);
  assert.equal(record.trainable, true);
  assert.deepEqual(record.teacher, { speech: 'reply' });
  const skipped = buildDecisionRecord({ entry, staleReason: 'stale' });
  assert.equal(skipped.trainable, false);
  assert.equal(skipped.teacher, null);
});

test('fatigue uses its own endpoint and rejects invalid or timed-out decisions', async (t) => {
  const inputs = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { text } = JSON.parse(body);
    inputs.push([req.method, req.url, text]);
    if (text === 'timeout') return;
    if (text === 'invalid') return res.end(JSON.stringify({ fatigue: 'unknown' }));
    res.end(JSON.stringify({ fatigue: 'winding_down', probabilities: { fresh: 0.1, winding_down: 0.8, tired: 0.1 }, elapsedMs: 25 }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const client = new LayaClient({ host: '127.0.0.1', port: server.address().port, timeoutMs: 500 });
  assert.deepEqual(await client.judgeFatigue('聊了几轮'), {
    fatigue: 'winding_down', probabilities: { fresh: 0.1, winding_down: 0.8, tired: 0.1 }, elapsedMs: 25,
  });
  assert.deepEqual(inputs[0], ['POST', '/fatigue', '聊了几轮']);
  assert.equal(await client.judgeFatigue('invalid'), null);
  assert.equal(await client.judgeFatigue('timeout'), null);
  assert.equal(client.status().available, false);
});

test('shared client queues concurrent decisions instead of dropping them', async () => {
  const client = new LayaClient({ socketPath: '/nonexistent/laya.sock', timeoutMs: 20 });
  const results = await Promise.all([client.judge('甲'), client.judge('乙'), client.judge('丙')]);
  assert.deepEqual(results, [null, null, null]);
  assert.equal(client.status().calls, 3);
});

test('continuous group traffic still gets a bounded observation opportunity', () => {
  let now = 100_000;
  const jobs = new Map();
  let reviews = 0;
  const observer = new LayaObserver({ now: () => now, delayMs: 20000, maxWaitMs: 60000,
    schedule: (fn, ms) => { const job = { fn, at: now + ms }; jobs.set(job, job); return job; },
    cancel: (job) => jobs.delete(job), onReview: () => reviews++ });
  for (let i = 0; i <= 7; i++) {
    now = 100_000 + i * 10000;
    for (const job of [...jobs.values()]) if (job.at <= now) { jobs.delete(job); job.fn(); }
    observer.observe({ post_type: 'message', message_type: 'group', group_id: 20, user_id: 30,
      self_id: 10, message: [{ type: 'text', data: { text: `虚构聊天${i}` } }] });
  }
  assert.ok(reviews >= 1, 'new messages must not postpone observation forever');
  observer.close();
});
