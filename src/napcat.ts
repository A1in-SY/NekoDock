import { normalizeReactionEmoji } from './reaction-contract.js';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { isMp3Snapshot } from './audio.js';
import { isSegmentMessage } from './messages.js';
import { logEvent } from './logging.js';
import type { NapcatOutgoingMessage } from './transport-protocol.js';
import { INCOMING_IMAGE_MAX_COUNT, INCOMING_STICKER_IMAGE_INDEX_START } from './incoming-image-contract.js';
import { parseCoreCommand } from './plugins/core/commands.js';
import type { BridgeCommand, IncomingMessage, Logger, MessageSegment, MessageSender, SendReceipt, Target } from './types.js';

type JsonObject = Record<string, unknown>;
interface Segment { type: string; data: JsonObject }

function textSegments(text: string, replyTo?: string): Segment[] {
  if (replyTo !== undefined && (typeof replyTo !== 'string' || !replyTo)) throw new Error('Invalid outgoing reply message ID');
  return [...(replyTo === undefined ? [] : [{ type: 'reply', data: { id: replyTo } }]), { type: 'text', data: { text } }];
}

function sendFailure(error: Error, code: string, deliveryStatus: 'failed' | 'unconfirmed', retcode?: number) {
  return Object.assign(error, { code, deliveryStatus, ...(retcode !== undefined ? { retcode } : {}) });
}

const sendFailureCodes: Record<string, string> = {
  api_rejected: 'NAPCAT_API_REJECTED', response_timeout: 'NAPCAT_RESPONSE_TIMEOUT',
  send_receipt_timeout: 'NAPCAT_SEND_RECEIPT_TIMEOUT',
  recall_receipt_timeout: 'NAPCAT_RECALL_RECEIPT_TIMEOUT',
  aborted: 'NAPCAT_SEND_CANCELLED', disconnected: 'NAPCAT_CONNECTION_LOST',
  stopped: 'NAPCAT_CLIENT_STOPPED', send_failed: 'NAPCAT_SEND_FAILED',
};

function sendReceiptTimedOut(action: string, packet: JsonObject): boolean {
  if (action !== 'send_group_msg' && action !== 'send_private_msg') return false;
  // A send can reach QQ before NapCat times out waiting for its local receipt event.
  const timeout = /\bTimeout:\s*NTEvent\s+serviceAndMethod:\s*NodeIKernelMsgService\/sendMsg\s+ListenerName:\s*NodeIKernelMsgListener\/onMsgInfoListUpdate(?:\s|$)/u;
  return [packet.message, packet.wording].some(detail => typeof detail === 'string' && timeout.test(detail));
}

function recallReceiptTimedOut(action:string,packet:JsonObject):boolean {
  if(action!=='delete_msg')return false;
  const timeout=/\bTimeout:\s*NTEvent\s+serviceAndMethod:\s*NodeIKernelMsgService\/recallMsg\s+ListenerName:\s*NodeIKernelMsgListener\/onMsgInfoListUpdate(?:\s|$)/u;
  return [packet.message,packet.wording].some(detail=>typeof detail==='string'&&timeout.test(detail));
}

function object(value: unknown): JsonObject | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as JsonObject : null;
}

function identifier(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0 && value.length <= 200) return value;
  return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : null;
}

function string(value: unknown): string {
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
}

function decodeEntities(value: string): string {
  // Decode once, after parsing CQ syntax, so escaped text cannot become a mention.
  return value.replace(/&amp;|&#91;|&#93;|&#44;/g, entity => ({
    '&amp;': '&', '&#91;': '[', '&#93;': ']', '&#44;': ',',
  })[entity] ?? entity);
}

export function parseSegments(value: unknown): Segment[] | null {
  if (Array.isArray(value)) {
    const segments: Segment[] = [];
    for (const item of value) {
      const segment = object(item);
      if (!segment || typeof segment.type !== 'string') return null;
      segments.push({ type: segment.type, data: object(segment.data) ?? {} });
    }
    return segments;
  }
  if (typeof value !== 'string') return null;
  const segments: Segment[] = [];
  let cursor = 0;
  for (const match of value.matchAll(/\[CQ:([^,\[\]]+)((?:,[^\[\]]*)?)\]/g)) {
    const start = match.index;
    if (start > cursor) segments.push({ type: 'text', data: { text: decodeEntities(value.slice(cursor, start)) } });
    const data: JsonObject = {};
    for (const param of (match[2] ?? '').split(',').slice(1)) {
      const separator = param.indexOf('=');
      if (separator > 0) data[param.slice(0, separator)] = decodeEntities(param.slice(separator + 1));
    }
    segments.push({ type: match[1]!, data });
    cursor = start + match[0].length;
  }
  if (cursor < value.length) segments.push({ type: 'text', data: { text: decodeEntities(value.slice(cursor)) } });
  return segments;
}

export function isSticker(segment: Segment): boolean {
  return ['face', 'mface', 'bface', 'sface'].includes(segment.type)
    || (segment.type === 'image' && (
      string(segment.data.sub_type ?? segment.data.subtype) === '1'
      || segment.data.file === 'marketface'
      || string(segment.data.emoji_id).length > 0
      || string(segment.data.emoji_package_id).length > 0
    ));
}

export function portableImageSource(segment: Segment): string | null {
  const {url, file} = segment.data;
  return httpSource(url) ?? httpSource(file)
    ?? (typeof file === 'string' && file.startsWith('base64://') ? file : null);
}

function httpSource(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? value : null;
  } catch { return null; }
}

/** Return portable ordinary image sources, without assuming access to NapCat's local files. */
export function imageSources(rawJson: string): string[] {
  let event: JsonObject | null;
  try { event = object(JSON.parse(rawJson)); } catch { return []; }
  const segments = parseSegments(event?.message);
  if (!segments) return [];
  const sources: string[] = [];
  for (const segment of segments) {
    if (segment.type !== 'image' || isSticker(segment)) continue;
    const source = portableImageSource(segment);
    if (source !== null) sources.push(source);
    if (sources.length >= INCOMING_IMAGE_MAX_COUNT) break;
  }
  return sources;
}

/** Chat vision accepts downloadable stickers without changing reply eligibility or old image indices. */
export function incomingImageSources(rawJson: string): Array<{ index: number; source: string; sourceKey?: string }> {
  const sources: Array<{ index: number; source: string; sourceKey?: string }> = imageSources(rawJson).map((source, index) => ({ index, source }));
  if (sources.length >= INCOMING_IMAGE_MAX_COUNT) return sources;
  let event: JsonObject | null;
  try { event = object(JSON.parse(rawJson)); } catch { return sources; }
  const segments = parseSegments(event?.message);
  let stickerIndex = INCOMING_STICKER_IMAGE_INDEX_START;
  for (const [position, segment] of (segments ?? []).entries()) {
    if (!['image', 'mface'].includes(segment.type) || !isSticker(segment)) continue;
    const source = portableImageSource(segment);
    if (!source) continue;
    sources.push({ index: stickerIndex++, source, sourceKey: `sticker:s${position}` });
    if (sources.length >= INCOMING_IMAGE_MAX_COUNT) break;
  }
  return sources;
}

function hasContent(segment: Segment): boolean {
  if (segment.type === 'text') return string(segment.data.text).trim().length > 0;
  return segment.type !== 'at' && segment.type !== 'reply' && !isSticker(segment);
}

export function hasReplyContent(rawJson:string):boolean {
  try {return (parseSegments(object(JSON.parse(rawJson))?.message)??[]).some(hasContent);}catch{return false;}
}

function bridgeCommand(segments: Segment[], selfId: string | null): BridgeCommand | undefined {
  if (segments.some(segment => segment.type !== 'text' && segment.type !== 'reply'
    && !(segment.type === 'at' && selfId !== null && identifier(segment.data.qq) === selfId))) return undefined;
  const text = segments.filter(segment => segment.type === 'text').map(segment => string(segment.data.text)).join('').trim();
  return parseCoreCommand(text);
}

function segmentText(segment: Segment): string {
  const { type, data } = segment;
  if (type === 'text') return string(data.text);
  if (type === 'at') return `[@${string(data.qq)}]`;
  if (type === 'reply') return `[引用 ${string(data.id ?? data.seq)}]`;
  if (isSticker(segment)) {
    const detail = string(data.summary ?? data.id ?? data.emoji_id);
    return detail ? `[表情包 ${detail}]` : '[表情包]';
  }
  if (type === 'image') return '[图片]';
  if (type === 'forward' || type === 'node') return '[聊天记录]';
  const labels: Record<string, string> = {
    image: '图片', record: '语音', video: '视频', file: '文件', forward: '转发',
    json: 'JSON', xml: 'XML', markdown: 'Markdown', dice: '骰子', rps: '猜拳',
  };
  const detail = [data.name ?? data.summary ?? data.title, data.url ?? data.file ?? data.id ?? data.text ?? data.data]
    .map(string).filter(Boolean).join(' ');
  return `[${labels[type] ?? type}${detail ? ` ${detail}` : ''}]`;
}

/** Presentation and model input use stable attachments rather than signed image URLs. */
export function incomingMessageText(rawJson: string): string | null {
  try {
    const event = object(JSON.parse(rawJson));
    const segments = parseSegments(event?.message);
    return segments ? segments.map(segmentText).join('') : null;
  } catch { return null; }
}

/** Preserve every matching incoming message; trigger only controls whether a batch may answer. */
export function normalizeMessage(
  event: unknown,
  target: Target,
  probability: number,
  random: () => number = Math.random,
  busy = false,
): IncomingMessage | null {
  const message = object(event);
  if (!message || message.post_type !== 'message' || message.message_type !== target.type) return null;
  const senderId = identifier(message.user_id);
  const selfId = identifier(message.self_id);
  const messageId = identifier(message.message_id);
  if (!senderId || !messageId || senderId === selfId) return null;
  const targetId = identifier(target.type === 'group' ? message.group_id : message.user_id);
  if (targetId !== target.id) return null;
  if (typeof message.time !== 'number' || !Number.isFinite(message.time)) return null;
  const segments = parseSegments(message.message);
  if (!segments) return null;
  const sender = object(message.sender);
  const senderName = string(sender?.card).trim() || string(sender?.nickname).trim() || senderId;
  const reply = segments.find(segment => segment.type === 'reply');
  const command = bridgeCommand(segments, selfId);
  const directlyMentioned = selfId !== null
    && segments.some(segment => segment.type === 'at' && identifier(segment.data.qq) === selfId);
  const sampled = () => !busy && segments.some(hasContent) && probability > 0 && (probability >= 1 || random() < probability);
  let rawJson: string;
  try { rawJson = JSON.stringify(event); } catch { return null; }
  return {
    messageId,
    senderId,
    senderName,
    time: message.time,
    text: segments.map(segmentText).join(''),
    replyTo: reply ? identifier(reply.data.id ?? reply.data.seq) : null,
    trigger: command !== undefined || target.type === 'private' || directlyMentioned || sampled(),
    rawJson,
    ...(command ? { command } : {}),
    ...(directlyMentioned ? { directlyMentioned: true as const } : {}),
  };
}

export interface NapCatClientOptions {
  url: string;
  token: string;
  target: Target;
  logger: Logger;
  reconnectMs: number;
  actionTimeoutMs: number;
  onEvent: (event: unknown) => void;
  onConnectionChange?: (connected: boolean) => void;
}

interface PendingAction {
  action: string;
  socket: WebSocket;
  finish: (error?: Error, reason?: string, retcode?: number, data?: unknown) => void;
}

interface ConnectionWaiter {
  resolve: (socket: WebSocket) => void;
  reject: (error: Error) => void;
}

function aborted(): Error {
  const error = new Error('NapCat send aborted');
  error.name = 'AbortError';
  return error;
}

/** One universal forward WebSocket carries both events and correlated API replies. */
export class NapCatClient implements MessageSender {
  private socket: WebSocket | null = null;
  private running = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pending = new Map<string, PendingAction>();
  private readonly waiters = new Set<ConnectionWaiter>();

  constructor(private readonly options: NapCatClientOptions) {}

  get connected(): boolean {return this.running && this.socket?.readyState===WebSocket.OPEN;}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.connect();
  }

  async stop(): Promise<void> {
    logEvent(this.options.logger, 'info', 'napcat.stopping', { pending_count: this.pending.size, waiter_count: this.waiters.size });
    this.running = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    for (const waiter of [...this.waiters]) waiter.reject(new Error('NapCat client stopped'));
    for (const pending of [...this.pending.values()]) pending.finish(new Error('NapCat client stopped'), 'stopped');
    const socket = this.socket;
    this.socket = null;
    this.options.onConnectionChange?.(false);
    if (!socket || socket.readyState === WebSocket.CLOSED) return;
    await new Promise<void>(resolve => {
      socket.once('close', () => resolve());
      socket.terminate();
    });
  }

  async sendText(text: string, signal: AbortSignal, replyTo?: string): Promise<SendReceipt> {
    return this.sendSegments(textSegments(text, replyTo), signal);
  }

  async reactMessage(messageId:string,emojiId:string,set:boolean,signal:AbortSignal):Promise<void>{
    if(this.options.target.type!=='group')throw new Error('Reactions require a group.');
    const normalized = normalizeReactionEmoji(emojiId).emojiId;
    const data = object(await this.request('set_msg_emoji_like',{message_id:messageId,emoji_id:normalized,set},signal,Date.now()+this.options.actionTimeoutMs,0));
    if (typeof data?.result === 'number' && data.result !== 0) {
      throw Object.assign(new Error(`NapCat reaction rejected (result ${data.result})`), { code: 'NAPCAT_REACTION_REJECTED', deliveryStatus: 'failed' as const });
    }
  }
  async sendSticker(file:string,summary:string,signal:AbortSignal):Promise<SendReceipt>{return this.sendSegments([{type:'image',data:{file,sub_type:1,summary}}],signal);}
  async sendImage(file: string, signal: AbortSignal): Promise<SendReceipt> {
    return this.sendSegments([{ type: 'image', data: { file, sub_type: 0 } }], signal);
  }

  async sendVideo(file: string, signal: AbortSignal): Promise<SendReceipt> {
    return this.sendSegments([{ type: 'video', data: { file } }], signal);
  }

  async sendVoice(file: string, signal: AbortSignal): Promise<SendReceipt> {
    if (!isMp3Snapshot(file)) throw new Error('Invalid outgoing voice snapshot');
    return this.sendSegments([{ type: 'record', data: { file } }], signal);
  }

  async sendMessage(segments: MessageSegment[], signal: AbortSignal,replyTo?:string): Promise<SendReceipt> {
    if (this.options.target.type !== 'group') throw new Error('Segment messages require a group target');
    if (!isSegmentMessage({ type: 'message', segments })) throw new Error('Invalid outgoing message segments');
    return this.sendSegments([...(replyTo?[{type:'reply',data:{id:replyTo}}]:[]),...segments.map(segment => segment.type === 'at'
      ? { type: 'at', data: { qq: segment.userId } }
      : { type: 'text', data: { text: segment.text } })], signal);
  }

  /** Shared gateways choose the destination from their authenticated instance binding. */
  async sendTo(target: Target, message: NapcatOutgoingMessage, signal: AbortSignal, deadline?: number): Promise<SendReceipt> {
    if(message.kind==='reaction'){
      if(target.type!=='group')throw new Error('Reactions require a group.');
      const normalized = normalizeReactionEmoji(message.emojiId).emojiId;
      const data = object(await this.request('set_msg_emoji_like',{message_id:message.messageId,emoji_id:normalized,set:message.set},signal,deadline??Date.now()+this.options.actionTimeoutMs,0));
      if (typeof data?.result === 'number' && data.result !== 0) {
        throw Object.assign(new Error(`NapCat reaction rejected (result ${data.result})`), { code: 'NAPCAT_REACTION_REJECTED', deliveryStatus: 'failed' as const });
      }
      return {};
    }
    let segments: Segment[];
    if(message.kind==='sticker')segments=[{type:'image',data:{file:message.file,sub_type:1,summary:message.summary}}];
    else if (message.kind === 'text') segments = textSegments(message.text, message.replyTo);
    else if (message.kind === 'image') segments = [{ type: 'image', data: { file: message.file, sub_type: 0 } }];
    else if (message.kind === 'video') segments = [{ type: 'video', data: { file: message.file } }];
    else if (message.kind === 'voice') {
      if (!isMp3Snapshot(message.file)) throw new Error('Invalid outgoing voice snapshot');
      segments = [{ type: 'record', data: { file: message.file } }];
    } else {
      if (target.type !== 'group' || !isSegmentMessage({ type: 'message', segments: message.segments })) throw new Error('Invalid outgoing message segments');
      segments = [...(message.replyTo?[{type:'reply',data:{id:message.replyTo}}]:[]),...message.segments.map(segment => segment.type === 'at'
        ? { type: 'at', data: { qq: segment.userId } } : { type: 'text', data: { text: segment.text } })];
    }
    return this.sendSegments(segments, signal, target, deadline);
  }

  async inspect(action: 'get_status' | 'get_login_info', signal: AbortSignal): Promise<unknown> {
    return this.request(action, {}, signal, Date.now() + this.options.actionTimeoutMs, 0);
  }

  async recall(messageId:string,signal:AbortSignal,deadline=Date.now()+this.options.actionTimeoutMs):Promise<void> {
    if(!messageId||messageId.length>200)throw new Error('Invalid recall message ID');
    await this.request('delete_msg',{message_id:messageId},signal,deadline,0);
  }

  async getForwardMessage(resourceId: string, signal: AbortSignal, deadline: number): Promise<unknown> {
    if (!resourceId || resourceId.length > 200) throw new Error('Invalid forward resource.');
    return this.request('get_forward_msg', { message_id: resourceId }, signal, deadline, 0);
  }

  async downloadMediaProbe(url: string, signal: AbortSignal): Promise<unknown> {
    return this.request('download_file', { url, thread_count: 1, headers: [] }, signal, Date.now() + this.options.actionTimeoutMs, 0);
  }

  private async sendSegments(segments: Segment[], signal: AbortSignal, target = this.options.target, deadline = Date.now() + this.options.actionTimeoutMs): Promise<SendReceipt> {
    const action = target.type === 'group' ? 'send_group_msg' : 'send_private_msg';
    const data = await this.request(action, { [target.type === 'group' ? 'group_id' : 'user_id']: target.id, message: segments }, signal, deadline, segments.length);
    const messageId = object(data)?.message_id;
    return typeof messageId === 'string' || typeof messageId === 'number' ? { messageId: String(messageId) } : {};
  }

  private async request(action: string, params: JsonObject, signal: AbortSignal, deadline: number, segmentCount: number): Promise<unknown> {
    const started = Date.now();
    const { logger } = this.options;
    let socket: WebSocket;
    try {
      socket = await this.waitForConnection(signal, Math.max(0, deadline - Date.now()));
      if (Date.now() >= deadline) throw new Error('NapCat send deadline expired');
      if (signal.aborted) throw aborted();
      if (!this.running || socket !== this.socket || socket.readyState !== WebSocket.OPEN) {
        throw new Error('NapCat connection lost before send');
      }
    } catch (error) {
      const failure = sendFailure(error instanceof Error ? error : new Error('NapCat unavailable before send'),
        signal.aborted ? 'NAPCAT_SEND_CANCELLED' : 'NAPCAT_CONNECTION_UNAVAILABLE', 'failed');
      logEvent(logger, 'warn', 'napcat.api.failed', {
        action, stage: 'connection', reason: signal.aborted ? 'aborted' : this.running ? 'unavailable' : 'stopped',
        error_code: failure.code, delivery_status: failure.deliveryStatus,
        segment_count: segmentCount, pending_count: this.pending.size, duration_ms: Date.now() - started,
      });
      throw failure;
    }
    const echo = randomUUID();
    const request = JSON.stringify({
      action,
      params,
      echo,
    });
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = () => finish(aborted(), 'aborted');
      const timer = setTimeout(() => {
        finish(new Error('NapCat API response timed out; send outcome unknown'), 'response_timeout');
      }, Math.max(0, deadline - Date.now()));
      const finish = (error?: Error, reason?: string, retcode?: number, data?: unknown) => {
        if (!this.pending.delete(echo)) return;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        const failure = error ? sendFailure(error, sendFailureCodes[reason ?? ''] ?? 'NAPCAT_SEND_UNCONFIRMED',
          reason === 'api_rejected' ? 'failed' : 'unconfirmed', retcode) : undefined;
        logEvent(logger, error ? 'warn' : 'info', reason === 'response_timeout' || reason === 'send_receipt_timeout' || reason==='recall_receipt_timeout' ? 'napcat.api.timeout' : error ? 'napcat.api.failed' : 'napcat.api.succeeded', {
          echo, action, stage: 'send', reason, retcode, segment_count: segmentCount,
          error_code: failure?.code, delivery_status: failure?.deliveryStatus,
          pending_count: this.pending.size, duration_ms: Date.now() - started,
        });
        if (failure) reject(failure); else resolve(data);
      };
      this.pending.set(echo, { action, socket, finish });
      signal.addEventListener('abort', onAbort, { once: true });
      logEvent(logger, 'info', 'napcat.api.send_started', { echo, action, segment_count: segmentCount, pending_count: this.pending.size });
      try {
        socket.send(request, error => {
          if (error) finish(new Error('NapCat API send failed; send outcome unknown'), 'send_failed');
        });
      } catch {
        finish(new Error('NapCat API send failed; send outcome unknown'), 'send_failed');
      }
    });
  }

  private waitForConnection(signal: AbortSignal, timeoutMs: number): Promise<WebSocket> {
    if (signal.aborted) return Promise.reject(aborted());
    if (!this.running) return Promise.reject(new Error('NapCat client stopped'));
    if (this.socket?.readyState === WebSocket.OPEN) return Promise.resolve(this.socket);
    return new Promise<WebSocket>((resolve, reject) => {
      const cleanup = () => {
        this.waiters.delete(waiter);
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      };
      const waiter: ConnectionWaiter = {
        resolve: socket => { cleanup(); resolve(socket); },
        reject: error => { cleanup(); reject(error); },
      };
      const onAbort = () => waiter.reject(aborted());
      const timer = setTimeout(() => {
        logEvent(this.options.logger, 'warn', 'napcat.connection.wait_timeout', { timeout_ms: timeoutMs, waiter_count: this.waiters.size });
        waiter.reject(new Error('NapCat connection timed out'));
      }, timeoutMs);
      this.waiters.add(waiter);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private connect(): void {
    if (!this.running) return;
    const started = Date.now();
    logEvent(this.options.logger, 'info', 'napcat.connection.started', { timeout_ms: this.options.actionTimeoutMs });
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.options.url, {
        headers: this.options.token ? { Authorization: `Bearer ${this.options.token}` } : {},
        handshakeTimeout: this.options.actionTimeoutMs,
      });
    } catch {
      logEvent(this.options.logger, 'warn', 'napcat.connection.failed', { reason: 'invalid_configuration', duration_ms: Date.now() - started });
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.on('open', () => {
      if (!this.running || this.socket !== socket) { socket.terminate(); return; }
      logEvent(this.options.logger, 'info', 'napcat.connection.connected', {
        duration_ms: Date.now() - started, pending_count: this.pending.size, waiter_count: this.waiters.size,
      });
      for (const waiter of [...this.waiters]) waiter.resolve(socket);
      this.options.onConnectionChange?.(true);
    });
    socket.on('message', data => {
      if (!this.running || this.socket !== socket) return;
      let packet: JsonObject | null;
      try { packet = object(JSON.parse(data.toString())); } catch {
        logEvent(this.options.logger, 'warn', 'napcat.packet.invalid_json');
        return;
      }
      if (!packet) return;
      if (packet.status === 'failed' && packet.retcode === 1403 && packet.echo == null) {
        this.options.logger.error('NapCat WebSocket authentication failed; reconnecting');
        socket.terminate();
        return;
      }
      if (typeof packet.echo === 'string') {
        const pending = this.pending.get(packet.echo);
        if (pending?.socket === socket) {
          const succeeded = packet.status === 'ok' && packet.retcode === 0;
          const receiptTimeout = !succeeded && sendReceiptTimedOut(pending.action, packet);
          const recallTimeout=!succeeded&&recallReceiptTimedOut(pending.action,packet);
          pending.finish(succeeded ? undefined : receiptTimeout||recallTimeout
            ? new Error('NapCat send receipt timed out; send outcome unknown')
            : new Error(`NapCat API request failed (retcode ${typeof packet.retcode === 'number' ? packet.retcode : 'unknown'})`),
          succeeded ? undefined : receiptTimeout ? 'send_receipt_timeout' : recallTimeout?'recall_receipt_timeout':'api_rejected',
          typeof packet.retcode === 'number' && Number.isFinite(packet.retcode) ? packet.retcode : undefined,
          packet.data);
          return;
        }
      }
      if (typeof packet.post_type === 'string') {
        try { this.options.onEvent(packet); } catch {
          logEvent(this.options.logger, 'error', 'napcat.event_handler.failed');
        }
      }
    });
    socket.on('error', () => {
      // ws errors can contain the complete URL and credentials. Keep logs static.
      if (this.running) logEvent(this.options.logger, 'warn', 'napcat.connection.error', { duration_ms: Date.now() - started });
      socket.terminate();
    });
    socket.on('close', code => {
      logEvent(this.options.logger, 'info', 'napcat.connection.closed', {
        code, reconnecting: this.running, pending_count: this.pending.size, duration_ms: Date.now() - started,
      });
      for (const pending of [...this.pending.values()]) {
        if (pending.socket === socket) pending.finish(new Error('NapCat connection lost; send outcome unknown'), 'disconnected');
      }
      if (this.socket !== socket) return;
      this.socket = null;
      this.options.onConnectionChange?.(false);
      if (this.running) this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer) return;
    logEvent(this.options.logger, 'info', 'napcat.connection.reconnect_scheduled', { retry_ms: this.options.reconnectMs });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, this.options.reconnectMs);
  }
}
