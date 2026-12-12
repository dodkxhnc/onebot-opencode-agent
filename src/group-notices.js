import fs from 'node:fs';

export const GROUP_BAN_REASON = 'group_ban';
export const GROUP_BAN_MAX_AGE_MS = 90_000;
export const WHOLE_MUTE_CHECK_MS = 2500;

const id = (value) => /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) ? String(Number(value)) : '';

export function normalizeGroupNotice(event, now = Date.now()) {
  if (event?.post_type !== 'notice') return null;
  const groupId = id(event.group_id);
  const userId = id(event.user_id);
  if (!groupId || groupId === '0' || !userId) return null;
  const { notice_type: type, sub_type: subtype } = event;
  const duration = Number(event.duration);
  if (type === GROUP_BAN_REASON) {
    if (subtype !== 'lift_ban' && (subtype !== 'ban' || !Number.isSafeInteger(duration) || duration <= 0)) return null;
  } else if (type === 'group_decrease') {
    if (!['kick', 'kick_me'].includes(subtype)) return null;
  } else if (type !== 'group_recall') return null;
  const operatorId = id(event.operator_id) || '0';
  const time = Number(event.time);
  const at = Number.isFinite(time) && time > 0 ? Math.min(now, time > 1e12 ? time : time * 1000) : now;
  const messageId = /^-?\d+$/.test(String(event.message_id)) ? String(event.message_id) : '';
  const seconds = type === GROUP_BAN_REASON && subtype === 'ban' ? duration : 0;
  return { type, subtype, groupId, userId, operatorId, at, seconds,
    id: ['notice', type, subtype || '', groupId, userId, operatorId, time || Math.floor(now / 1000), seconds, messageId].join(':') };
}

const cleanName = (value) => String(value || '').replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 60);

function formatDuration(seconds) {
  return [[86400, '天'], [3600, '小时'], [60, '分钟'], [1, '秒']].map(([unit, suffix]) => {
    const amount = Math.floor(seconds / unit);
    seconds %= unit;
    return amount ? `${amount}${suffix}` : '';
  }).join('');
}

export function formatGroupNotice(notice, nameFor, { whole = false } = {}) {
  const { type, subtype, userId, operatorId, seconds } = notice;
  const user = userId === '0' ? '一名群成员（身份未确认）' : cleanName(nameFor(userId)) || `用户${userId}`;
  const operator = operatorId === '0' ? '' : cleanName(nameFor(operatorId)) || `用户${operatorId}`;
  if (type === GROUP_BAN_REASON) {
    if (whole) return `${operator || '管理员'}${subtype === 'ban' ? '开启了' : '关闭了'}全员禁言`;
    if (subtype === 'lift_ban') return operator ? `${operator}解除了${user}的禁言` : `${user}被解除禁言`;
    return `${user}被${operator || '管理员'}禁言 ${formatDuration(seconds)}`;
  }
  if (type === 'group_decrease') return `${user}被${operator || '管理员'}移出了群聊`;
  return operator && operatorId !== userId ? `${operator}撤回了${user}的一条消息` : `${user}撤回了一条消息`;
}

export function isGroupAdmin(role) {
  return role === 'admin' || role === 'owner';
}

export function applySelfMute(group, notice, botId) {
  if (notice.type !== GROUP_BAN_REASON || notice.userId === '0' || notice.userId !== String(botId)
    || notice.at < (group.selfMuteEventAt || 0)) return false;
  group.selfMuteEventAt = notice.at;
  group.mutedUntil = notice.subtype === 'ban' ? notice.at + notice.seconds * 1000 : 0;
  return true;
}

export function groupMuteBlock(group, now = Date.now()) {
  if (Number(group?.mutedUntil) > now) return 'group_muted';
  if (!isGroupAdmin(group?.botRole) && (group?.wholeMute || Number(group?.wholeMuteCheckUntil) > now)) return 'whole_group_muted';
  return null;
}

export function persistedGroupMuteBlock(stateFile, groupId) {
  try {
    return groupMuteBlock(JSON.parse(fs.readFileSync(stateFile, 'utf8')).groups?.[groupId]);
  } catch (error) {
    return error.code === 'ENOENT' ? null : 'group_state_unavailable';
  }
}

export function createGroupMemberCache(client, { maxEntries = 2048, maxPending = 8, now = Date.now } = {}) {
  const entries = new Map();
  const pending = new Map();
  const keyFor = (groupId, userId) => `${groupId}:${userId}`;
  function get(groupId, userId) {
    const entry = entries.get(keyFor(groupId, userId));
    return entry?.expires > now() ? entry : null;
  }
  function remember(groupId, userId, member) {
    const key = keyFor(groupId, userId);
    const old = get(groupId, userId);
    const name = cleanName(member?.card || member?.nickname) || old?.name;
    const role = member?.role || old?.role;
    const entry = { name, role, expires: now() + (name || role ? 15 * 60_000 : 60_000) };
    entries.delete(key);
    entries.set(key, entry);
    if (entries.size > maxEntries) entries.delete(entries.keys().next().value);
    return entry;
  }
  function lookup(groupId, userId, field = 'name') {
    if (!userId || userId === '0') return null;
    const key = keyFor(groupId, userId);
    const entry = get(groupId, userId);
    if (entry?.[field] || entry?.lookedUp) return entry;
    if (pending.has(key)) return pending.get(key);
    if (pending.size >= maxPending) return entry;
    const request = client.call('get_group_member_info', { group_id: Number(groupId), user_id: Number(userId) }, { timeoutMs: 850 })
      .catch(() => null)
      .then((member) => {
        const current = get(groupId, userId);
        const resolved = remember(groupId, userId, { nickname: current?.name || member?.card || member?.nickname, role: current?.role || member?.role });
        resolved.lookedUp = true;
        return resolved;
      }).finally(() => pending.delete(key));
    pending.set(key, request);
    return request;
  }
  return { get, remember, lookup };
}
