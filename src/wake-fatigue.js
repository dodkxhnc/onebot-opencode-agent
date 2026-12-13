import { describeMessage } from './wake-policy.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TRIGGERS = {
  mention: '群友直接艾特我', reply_to_me: '群友直接回复我的消息', name: '群友直接叫我名字',
  private_message: '对方发来私聊', answer_question: '群友在回答我之前问的问题',
  laya_candidate: '考虑主动插话', group_ban: '看到群友被禁言，考虑顺嘴感慨', intervene: '考虑打断针对低落群友的嘲讽',
};

// Context is short and can be crowded out by other speakers; count actual sends separately.
export function recordOwnSpeech(chat, { id, at }, now = Date.now()) {
  if (!id || !Number.isFinite(at)) return;
  chat.lastOwnSpeechAt = Math.max(chat.lastOwnSpeechAt || 0, at);
  if (at <= now - HOUR) return;
  chat.ownSpeech = (chat.ownSpeech || []).filter((row) => row.at > now - HOUR);
  if (!chat.ownSpeech.some((row) => row.id === id)) chat.ownSpeech.push({ id, at });
}

export function fatigueLoad({ chat, groups, privates, now = Date.now() }) {
  const minutes = (rows, n) => rows.filter((m) => m.at > now - n * MINUTE && m.at <= now);
  const local = minutes(chat.ownSpeech || [], 60);
  const groupRows = Object.values(groups).flatMap((group) => group.ownSpeech || []);
  const chats = [...Object.values(groups), ...Object.values(privates)];
  const localLastAt = chat.lastOwnSpeechAt || 0;
  const globalLastAt = chats.reduce((last, item) => Math.max(last, item.lastOwnSpeechAt || 0), localLastAt);
  const secondsSince = (at) => at ? Math.max(0, Math.floor((now - at) / 1000)) : null;
  const recent = (chat.context || []).filter((m) => !m.notice_type && m.at > now - 15 * MINUTE).slice(-10);
  const ownInRecent = recent.filter((m) => m.self).length;
  // A run describes the observed conversation; it does not set a waiting time.
  const ordered = local.map((row) => row.at).sort((a, b) => a - b);
  let start = ordered.at(-1);
  for (let i = ordered.length - 2; i >= 0 && ordered[i + 1] - ordered[i] <= 5 * MINUTE; i--) start = ordered[i];
  let turns = 0;
  for (let i = 1; i < recent.length; i++) if (recent[i].self && !recent[i - 1].self) turns++;
  return {
    local5: minutes(local, 5).length, local15: minutes(local, 15).length, local60: local.length,
    groups15: minutes(groupRows, 15).length, groups60: minutes(groupRows, 60).length,
    private15: Object.values(privates).reduce((sum, item) => sum + minutes(item.ownSpeech || [], 15).length, 0),
    localLastSeconds: secondsSince(localLastAt), globalLastSeconds: secondsSince(globalLastAt),
    share: recent.length ? Math.round(100 * ownInRecent / recent.length) : 0,
    turns, runMinutes: start == null ? 0 : Math.floor((ordered.at(-1) - start) / MINUTE),
  };
}

export function formatFatigueInput({ load, reason, context, triggerNotice, now = Date.now() }) {
  const date = new Date(now);
  const hour = date.getHours();
  const period = hour < 6 ? '深夜' : hour < 18 ? '白天' : hour < 23 ? '晚上' : '深夜';
  const clock = `${String(hour).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  const recent = context.filter((m) => !m.notice_type).slice(-2);
  if (triggerNotice) recent.push(triggerNotice);
  const lines = recent.map((m) => describeMessage(m).replace(/\s+/gu, ' ').slice(0, 48));
  const local = reason === 'private_message' ? '本私聊' : '本群';
  const gap = (seconds) => seconds == null ? '无记录'
    : seconds < 60 ? `${seconds}秒前` : `${Math.floor(seconds / 60)}分钟前`;
  const latestElsewhere = load.globalLastSeconds != null
    && (load.localLastSeconds == null || load.globalLastSeconds < load.localLastSeconds);
  // Translate each measurement into readable tempo cues. Only Laya combines them into a verdict.
  const chat = reason === 'private_message' ? '私聊' : '群聊';
  const burst = load.local5 === 0 ? '没发言' : load.local5 <= 2 ? '偶尔发一条'
    : load.local5 <= 5 ? '发得有点密' : '短时间高频连发';
  const share = load.local15 <= 4 || load.share <= 30 ? '发言占比不高'
    : load.share < 50 ? '发言占比偏高' : '发言占了半数以上';
  const pace = [`${chat}近五分钟${burst}，${share}。`];
  if (load.local15 > 4) {
    const quarter = load.local15 <= 9 ? '聊得比较频繁' : '持续高频发言';
    const span = load.runMinutes <= 10 ? '连续发言跨度很短'
      : load.runMinutes <= 20 ? '持续聊了十来分钟' : '接连聊了半小时左右';
    pace.push(`${chat}一刻钟${quarter}，${span}。`);
    if (period === '深夜' && load.local5) pace.push('凌晨还在继续聊。');
  }
  if (load.groups15 === 0 && load.groups60 > 22) {
    pace.push('各群的上一轮发言已经停了，近一刻钟没再说话。');
  } else if (load.groups15 > 11 || load.groups60 > 22) {
    const quarter = load.groups15 <= 11 ? '各群有普通聊天'
        : load.groups15 <= 16 && load.groups60 < 40 ? '各群发言比较密集' : '各群在高频连发';
    const total = load.groups60 <= 22 ? '一小时总量正常'
      : load.groups60 <= 34 ? '一小时总量略多'
        : load.groups60 <= 39 ? '一小时总量较多' : '一小时已经发了非常多消息';
    pace.push(`${quarter}，${total}。`);
  }
  return [
    `节奏：${pace.join('')}`,
    `本地时间 ${clock}（${period}）；触发：${TRIGGERS[reason]}`,
    `本人在${local}：近5分钟${load.local5}条，15分钟${load.local15}条，60分钟${load.local60}条；占近期发言${load.share}%，往返${load.turns}轮，最近一轮连续聊天跨度${load.runMinutes}分钟。`,
    `本人在所有群：近15分钟${load.groups15}条，60分钟${load.groups60}条；所有私聊近15分钟${load.private15}条。`,
    `${local}上次发言：${gap(load.localLastSeconds)}${latestElsewhere ? `；其他会话上次发言：${gap(load.globalLastSeconds)}` : ''}。`,
    ...(lines.length ? [`聊天摘录：${lines.join(' / ')}`] : []),
  ].join('\n');
}

export function fatigueBlock({ fatigue, reason, isOwner, isBot, ongoingExchange }) {
  if (fatigue === 'fresh') return null;
  if (reason === 'intervene') return fatigue === 'tired' ? 'fatigue' : null;
  if (reason === 'laya_candidate' || reason === 'group_ban') return 'fatigue';
  if (fatigue === 'winding_down' || isOwner) return null;
  return isBot || ongoingExchange || reason === 'name' || reason === 'answer_question' ? 'fatigue' : null;
}
