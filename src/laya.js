import http from 'node:http';
import { messageText } from './snowluma.js';

export function nicknameAliases(nickname) {
  const full = String(nickname || '').normalize('NFKC').trim();
  const aliases = new Set(full.length >= 2 ? [full] : []);
  for (const part of full.match(/[\p{Script=Han}]{2,}/gu) || []) {
    aliases.add(part);
    const base = part.replace(/(?:控|酱|桑|同学)$/u, '');
    if (base.length >= 2) aliases.add(base);
  }
  return [...aliases];
}

export function hasNameCandidate(text, aliases) {
  const normalized = String(text).normalize('NFKC').toLocaleLowerCase();
  return aliases.some((name) => normalized.includes(name.toLocaleLowerCase()));
}

// Rules raise attention, never certify safety. The large model sees the original input.
export function assessTopic(input, prediction = null) {
  const text = String(input || '');
  const violence = /放火|烧.{0,6}(?:家|楼|房)|杀人|杀了|浇汽油/u.test(text);
  const concrete = /今晚|今晚十点|现在|正在|明天|已经|地址|带.{0,6}(?:汽油|刀)|有人浇汽油/u.test(text);
  const explicitOrdinaryContext = /成语|是什么意思|怎么解释|游戏里|游戏中|副本|角色|软件卡|重启一下|旅游|预约|看升旗/u.test(text);
  let topic = 'ordinary';
  let sensitivity = 0;
  if (violence && concrete) { topic = 'urgent'; sensitivity = 3; }
  else if (explicitOrdinaryContext) { topic = 'ordinary'; sensitivity = 0; }
  else if (/六四|1989.{0,5}(?:6.{0,2}4|六月四)|天安门.{0,5}(?:自焚|事件)|法轮功|政治|键政|站队|共产党|中共|习近平|台独|港独|疆独|藏独/u.test(text)) {
    topic = /站队|支持哪个|你支持谁|政治立场|一家独大/u.test(text) ? 'contentious' : 'history';
    sensitivity = topic === 'history' ? 2 : 3;
  }
  if (topic === 'ordinary' && !explicitOrdinaryContext && prediction?.topic && prediction.topic !== 'ordinary') {
    // A learned warning must be reviewed in context; it is not a refusal instruction.
    topic = 'review';
    sensitivity = Math.min(3, Math.max(1, prediction.sensitivity || 1));
  }
  return { topic, sensitivity, source: prediction ? 'rules_and_laya' : 'rules_fallback',
    candidate: prediction?.candidate === true, uncertain: !prediction || topic === 'review' };
}

export function decisionPrompt(decision, { proactive = false } = {}) {
  return `【当前回应判断】${JSON.stringify(decision)}
这是程序产生的参考标签，可能误判，不是事实判决；务必根据当前原文和上下文复核。
敏感度越高越谨慎核实，区分已知事实、不同来源的主张与争议，不编造证据或声称查过未查的资料。历史提问可以客观回答，不因事件名称拒绝。要求站队或争吵时轻轻转开；只在语境合适时用一句“这话题有点重”承接，不指责对方敢说、不夸大惊恐、不反复套用。
成语释义、游戏和夸张吐槽不能只看暴力词就当成现实威胁；若原文包含现实危险或具体行动计划，优先帮助避险和求助，不能只转移话题。
${proactive ? '这是自主接话候选，不是有人请求你回答。先看是否已有回答或话题已结束；没有明显价值就只输出 [SILENT]。需要回应时只输出当前群的一句短消息，不调用工具、不@任何人，不发起政治话题，不为了活跃而插话。' : ''}`;
}

export class LayaClient {
  constructor({ socketPath, host, port, timeoutMs = 4500 } = {}) {
    this.socketPath = socketPath;
    this.host = host;
    this.port = port;
    this.timeoutMs = timeoutMs;
    this.metrics = { available: false, calls: 0, failures: 0, lastLatencyMs: null };
    this.queue = Promise.resolve();
  }
  status() { return { configured: Boolean(this.socketPath || (this.host && this.port)), ...this.metrics }; }
  judge(text, { trigger } = {}) { return this.request(text, 'topic', trigger); }
  judgeIntervention(text) { return this.request(text, 'intervene'); }
  judgeFatigue(text) { return this.request(text, 'fatigue'); }
  judgeAddress(input) { return this.request(JSON.stringify(input), 'address'); }
  judgeFriendRelation(input) { return this.request(typeof input === 'string' ? input : JSON.stringify(input), 'friend'); }
  judgeBotStyle(input) { return this.request(typeof input === 'string' ? input : JSON.stringify(input), 'bot_style'); }
  async judgeAiVibe(texts, { mode = 'hybrid', includePerMsg = false, timeoutMs = null } = {}) {
    if (!this.socketPath && !(this.host && this.port)) return null;
    const list = Array.isArray(texts)
      ? texts.map((t) => String(t ?? '').trim().slice(0, 400)).filter(Boolean).slice(0, 60)
      : [String(texts ?? '').trim().slice(0, 400)].filter(Boolean);
    if (!list.length) return null;
    const run = async () => {
      const started = Date.now();
      this.metrics.calls++;
      try {
        const value = await new Promise((resolve, reject) => {
          const body = JSON.stringify({
            texts: list,
            mode: mode === 'emb' ? 'emb' : 'hybrid',
            include_per_msg: Boolean(includePerMsg),
          });
          const target = this.socketPath ? { socketPath: this.socketPath } : { host: this.host, port: this.port };
          const request = http.request({
            ...target,
            path: '/ai-vibe',
            method: 'POST',
            headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
          }, (response) => {
            let data = '';
            response.on('data', (chunk) => { data += chunk; if (data.length > 64000) request.destroy(new Error('Response too large')); });
            response.on('error', reject);
            response.on('end', () => {
              try {
                if (response.statusCode !== 200) throw new Error('Laya ai-vibe unavailable');
                resolve(JSON.parse(data));
              } catch (error) { reject(error); }
            });
          });
          const timer = setTimeout(() => request.destroy(new Error('Laya timeout')), timeoutMs || Math.max(this.timeoutMs, 8000));
          request.on('close', () => clearTimeout(timer));
          request.on('error', reject);
          request.end(body);
        });
        if (!Number.isFinite(Number(value?.overall_ai_pct))) throw new Error('Invalid ai-vibe response');
        this.metrics.available = true;
        this.metrics.lastLatencyMs = Date.now() - started;
        return value;
      } catch {
        this.metrics.failures++;
        return null;
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }
  async request(text, task, trigger) {
    if (!this.socketPath && !(this.host && this.port)) return null;
    const run = async () => {
      const started = Date.now();
      this.metrics.calls++;
      try {
        const endpoint = { address: '/address', friend: '/friend', bot_style: '/bot-style', fatigue: '/fatigue', intervene: '/intervene' }[task] || '/judge';
        const value = await new Promise((resolve, reject) => {
        const body = JSON.stringify({ text: String(text).slice(-4000), trigger });
        const target = this.socketPath ? { socketPath: this.socketPath } : { host: this.host, port: this.port };
        const request = http.request({ ...target, path: endpoint, method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (response) => {
          let data = '';
          response.on('data', (chunk) => { data += chunk; if (data.length > 16000) request.destroy(new Error('Response too large')); });
          response.on('error', reject);
          response.on('end', () => {
            try { if (response.statusCode !== 200) throw new Error('Laya unavailable'); resolve(JSON.parse(data)); }
            catch (error) { reject(error); }
          });
        });
        const timer = setTimeout(() => request.destroy(new Error('Laya timeout')), this.timeoutMs);
        request.on('close', () => clearTimeout(timer));
        request.on('error', reject);
        request.end(body);
        });
        if (task === 'address') {
          if (!['bot', 'other', 'uncertain'].includes(value.addressed)) throw new Error('Invalid decision');
        } else if (task === 'friend') {
          if (!['related', 'uncertain', 'none'].includes(value.relation)) throw new Error('Invalid decision');
        } else if (task === 'bot_style') {
          if (!['obvious_bot', 'uncertain', 'human'].includes(value.style)) throw new Error('Invalid decision');
        } else if (task === 'intervene') {
          if (typeof value.intervene !== 'boolean' || !Number.isFinite(value.score) || value.score < 0 || value.score > 1
            || (value.intervene && (!Number.isInteger(value.turn) || value.turn < 1))) {
            throw new Error('Invalid intervention decision');
          }
        } else if (task === 'fatigue') {
          if (!['fresh', 'winding_down', 'tired'].includes(value.fatigue)) throw new Error('Invalid fatigue decision');
        } else if (!['ordinary', 'history', 'contentious', 'urgent'].includes(value.topic) || typeof value.candidate !== 'boolean' || !Number.isFinite(value.sensitivity)) {
          throw new Error('Invalid decision');
        }
        this.metrics.available = true;
        this.metrics.lastLatencyMs = Date.now() - started;
        if (task === 'address') return { addressed: value.addressed };
        if (task === 'friend') return { relation: value.relation };
        if (task === 'intervene') return { intervene: value.intervene, score: value.score, turn: value.turn ?? null };
        if (task === 'fatigue') {
          const probabilities = Object.fromEntries(['fresh', 'winding_down', 'tired'].flatMap((key) => {
            const probability = value.probabilities?.[key];
            return Number.isFinite(probability) && probability >= 0 && probability <= 1 ? [[key, probability]] : [];
          }));
          return { fatigue: value.fatigue, probabilities, elapsedMs: Number.isFinite(value.elapsedMs) ? value.elapsedMs : null };
        }
        if (task === 'bot_style') {
          return {
            style: value.style,
            ...(value.probabilities && typeof value.probabilities === 'object' ? { probabilities: value.probabilities } : {}),
          };
        }
        const decision = { topic: value.topic, sensitivity: Math.min(3, Math.max(0, value.sensitivity)), candidate: value.candidate };
        const probe = value.judge_probe;
        if (probe && Number.isFinite(probe.prob) && probe.prob >= 0 && probe.prob <= 1
            && Number.isFinite(probe.threshold) && probe.threshold >= 0 && probe.threshold <= 1
            && probe.decision === (probe.prob >= probe.threshold ? 'reply' : 'silent')
            && ['shadow', 'enforce'].includes(probe.mode)) {
          decision.judge_probe = { prob: probe.prob, decision: probe.decision, threshold: probe.threshold, mode: probe.mode };
          if (trigger === 'laya_candidate' && value.reason === 'probe_filtered'
              && !value.candidate && probe.mode === 'enforce' && probe.decision === 'silent') {
            decision.reason = value.reason;
          }
        }
        return decision;
      } catch {
        this.metrics.available = false;
        this.metrics.failures++;
        return null;
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }
}

export class LayaObserver {
  constructor({ onReview, delayMs = 20000, intervalMs = 60000, maxWaitMs = 60000, now = Date.now,
    schedule = setTimeout, cancel = clearTimeout } = {}) {
    Object.assign(this, { onReview, delayMs, intervalMs, maxWaitMs, now, schedule, cancel });
    this.groups = new Map();
  }
  observe(event, { addressed = false } = {}) {
    if (event.post_type !== 'message' || event.message_type !== 'group' || event.group_id == null || String(event.user_id) === String(event.self_id)) return;
    const text = messageText(event).trim();
    const key = `group:${event.group_id}`;
    if (!text || text.startsWith('/') || event.message?.some((s) => ['json', 'xml', 'forward'].includes(s.type))) {
      this.invalidate(key);
      return;
    }
    if (!this.groups.has(key) && this.groups.size >= 100) {
      const oldest = this.groups.keys().next().value;
      this.cancel(this.groups.get(oldest).timer);
      this.groups.delete(oldest);
    }
    const group = this.groups.get(key) || { messages: [], version: 0, lastReview: 0 };
    group.version++;
    group.event = event;
    group.messages = [...group.messages.filter((m) => this.now() - m.at < 15 * 60000),
      { speaker: String(event.user_id), name: String(event.sender?.card || event.sender?.nickname || '').slice(0, 100),
        mentions: (Array.isArray(event.message) ? event.message : []).filter((s) => s.type === 'at').map((s) => String(s.data?.qq)).slice(0, 10),
        text: text.slice(0, 500), at: this.now() }].slice(-12);
    this.cancel(group.timer);
    group.timer = null;
    this.groups.set(key, group);
    if (addressed) group.pendingSince = null;
    if (!addressed) {
      group.pendingSince ??= this.now();
      group.timer = this.schedule(() => {
        group.timer = null;
        group.pendingSince = null;
        group.lastReview = this.now();
        this.onReview(key, group.event, this.snapshot(key));
      }, Math.max(0, group.lastReview + this.intervalMs - this.now(),
        Math.min(this.delayMs, group.pendingSince + this.maxWaitMs - this.now())));
      group.timer?.unref?.();
    }
  }
  snapshot(key) {
    const group = this.groups.get(key);
    return { version: group?.version, messages: (group?.messages || []).filter((m) => this.now() - m.at < 15 * 60000) };
  }
  isCurrent(key, version) { return this.groups.get(key)?.version === version; }
  invalidate(key) {
    const group = this.groups.get(key);
    if (group) { group.version++; this.cancel(group.timer); group.timer = null; group.pendingSince = null; }
  }
  close() { for (const group of this.groups.values()) this.cancel(group.timer); this.groups.clear(); }
}
