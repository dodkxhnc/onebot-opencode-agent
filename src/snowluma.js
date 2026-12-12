import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

export class SnowLumaClient extends EventEmitter {
  constructor({ httpUrl, wsUrl, token, tokenProvider }) {
    super();
    this.httpUrl = httpUrl.endsWith('/') ? httpUrl : `${httpUrl}/`;
    this.wsUrl = wsUrl;
    this.token = token;
    this.tokenProvider = tokenProvider;
    this.botId = undefined;
    this.closed = false;
  }

  async call(action, params = {}, { timeoutMs = 30_000 } = {}) {
    if (!/^[a-zA-Z0-9_.]+$/.test(action)) throw new Error('Invalid OneBot action');
    this.token = this.tokenProvider?.('http') || this.token;
    const response = await fetch(new URL(action.replace(/^\//, ''), this.httpUrl), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
    if (!response.ok) throw new Error(`SnowLuma ${action} returned HTTP ${response.status}`);
    const result = await response.json();
    if (result?.status !== 'ok' || result?.retcode !== 0) {
      throw new Error(result.wording || result.message || `${action} failed with retcode ${result.retcode}`);
    }
    return result.data;
  }

  async start() {
    try {
      await this.loadIdentity();
    } catch (error) {
      this.emit('error', error);
    }
    this.#connect();
  }

  async loadIdentity() {
    if (this.identityLoaded) return;
    this.identityLoading ||= this.call('get_login_info').then((info) => {
      this.botId = String(info.user_id);
      this.botNickname = String(info.nickname || '');
      this.identityLoaded = true;
    }).finally(() => { this.identityLoading = null; });
    return this.identityLoading;
  }

  get connected() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  close() {
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    this.ws?.close();
  }

  #connect() {
    if (this.closed) return;
    const wsToken = this.tokenProvider?.('ws') || this.token;
    const ws = this.ws = new WebSocket(this.wsUrl, {
      headers: wsToken ? { Authorization: `Bearer ${wsToken}` } : {},
      handshakeTimeout: 15_000,
    });
    ws.on('open', () => {
      this.loadIdentity().then(() => {
        this.emit('connected');
      }).catch((error) => {
        this.emit('error', error);
        this.emit('connected');
      });
    });
    ws.on('message', (data) => {
      try {
        const event = JSON.parse(data.toString());
        if (event.self_id != null) this.botId = String(event.self_id);
        if (event.post_type === 'message' || event.post_type === 'message_sent') this.emit('message', event);
        else this.emit('event', event);
      } catch (error) {
        this.emit('error', error);
      }
    });
    ws.on('error', (error) => this.emit('error', error));
    ws.on('close', () => {
      this.emit('disconnected');
      if (!this.closed) this.reconnectTimer = setTimeout(() => this.#connect(), 3000);
    });
  }
}

export function messageText(event) {
  if (!Array.isArray(event.message)) return String(event.raw_message ?? event.message ?? '');
  return event.message
    .filter((segment) => segment.type === 'text')
    .map((segment) => segment.data?.text || '')
    .join('');
}

export function hasBotMention(event, botId) {
  if (botId == null) return false;
  if (!Array.isArray(event.message)) return String(event.raw_message ?? event.message ?? '').includes(`[CQ:at,qq=${botId}]`);
  return event.message.some((segment) =>
    segment.type === 'at' && String(segment.data?.qq) === String(botId));
}

export function replyTarget(event) {
  if (!Array.isArray(event.message)) return String(event.raw_message ?? event.message ?? '').match(/\[CQ:reply,id=(-?\d+)\]/)?.[1];
  return event.message.find((segment) => segment.type === 'reply')?.data?.id;
}

export const OneBotClient = SnowLumaClient;
