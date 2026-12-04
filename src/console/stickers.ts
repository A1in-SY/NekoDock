import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { STICKER_LIMITS, type StickerRecord, type BotStickersView, type WorkerStickerManifest } from '../sticker-contract.js';
import { inspectSticker, stickerBytes, stickerSnapshotHash } from '../sticker-package.js';
import type { BotRecord } from './contracts.js';
import type { ConsoleMessageState } from './message-state.js';
import { isSticker, parseSegments, portableImageSource } from '../napcat.js';

const STICKER_DOWNLOAD_HOSTS = new Set([
  'multimedia.nt.qq.com.cn',
  'gchat.qpic.cn',
  'c2cpicdw.qpic.cn',
  'gxh.vip.qq.com',
]);

export function isStickerDownloadUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:')
      && !url.username
      && !url.password
      && !url.port
      && STICKER_DOWNLOAD_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

interface Host {
  requireBot(id: string): BotRecord;
  account(id: string): string | null;
  listBots(): BotRecord[];
  encrypt(value: unknown): string;
  decrypt(value: string): unknown;
  transaction<T>(fn: () => T): T;
  change(id: string, type: string): void;
  messageState: ConsoleMessageState;
}

interface Row {
  id: string;
  scope: 'global' | 'instance';
  bot_id: string | null;
  name: string;
  metadata_json: string;
  sha256: string;
  enabled: number;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('表情包内容必须为对象');
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string, max: number, empty = true): string {
  if (typeof value !== 'string' || value.trim().length > max || (!empty && !value.trim()) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) {
    throw new Error(`${label}必须为${empty ? '0' : '1'} 至 ${max} 字符`);
  }
  return value.trim();
}

function metadata(value: unknown, old?: StickerRecord) {
  const body = object(value);
  const name = text(body.name ?? old?.name, '表情包名称', 64, false);
  const description = text(body.description ?? old?.description ?? '', '描述', 500);
  const group = text(body.group ?? old?.group ?? '', '分组', 64);
  const summary = text(body.summary ?? old?.summary ?? '[动画表情]', '摘要', 32, false);
  const tags = body.tags ?? old?.tags ?? [];
  if (!Array.isArray(tags) || tags.length > 12) throw new Error('表情包标签最多 12 个');
  const enabled = body.enabled ?? old?.enabled ?? true;
  if (typeof enabled !== 'boolean') throw new Error('表情包启用状态必须为布尔值');
  return { name, description, group, summary, tags: [...new Set(tags.map(tag => text(tag, '标签', 32, false)))], enabled };
}

export class ConsoleStickers {
  constructor(private db: DatabaseSync, private host: Host) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS stickers (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, bot_id TEXT REFERENCES bots(id),
        name TEXT NOT NULL, metadata_json TEXT NOT NULL, sha256 TEXT NOT NULL, enabled INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS sticker_name_scope ON stickers(scope, COALESCE(bot_id, ''), name);
      CREATE TABLE IF NOT EXISTS sticker_blobs (sha256 TEXT PRIMARY KEY, content_cipher TEXT NOT NULL, size_bytes INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS bot_sticker_bindings (
        bot_id TEXT NOT NULL REFERENCES bots(id),
        sticker_id TEXT NOT NULL REFERENCES stickers(id) ON DELETE CASCADE,
        PRIMARY KEY(bot_id, sticker_id)
      );
      CREATE TABLE IF NOT EXISTS bot_sticker_exclusions (
        bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        sticker_id TEXT NOT NULL REFERENCES stickers(id) ON DELETE CASCADE,
        PRIMARY KEY(bot_id, sticker_id)
      );
      CREATE TABLE IF NOT EXISTS bot_sticker_sync (
        bot_id TEXT PRIMARY KEY REFERENCES bots(id),
        applied_hash TEXT, applied_count INTEGER NOT NULL DEFAULT 0, updated_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS incoming_stickers (
        bot_id TEXT NOT NULL REFERENCES bots(id), scope_key TEXT NOT NULL, message_id TEXT NOT NULL,
        source_cipher TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY(bot_id, scope_key, message_id)
      );
      CREATE TABLE IF NOT EXISTS sticker_chat_sources (
        bot_id TEXT NOT NULL REFERENCES bots(id), scope_key TEXT NOT NULL, message_id TEXT NOT NULL,
        author_id TEXT NOT NULL, reply_to TEXT, role TEXT, created_at INTEGER NOT NULL,
        PRIMARY KEY(bot_id, scope_key, message_id)
      );
      CREATE TABLE IF NOT EXISTS sticker_receipts (
        bot_id TEXT NOT NULL REFERENCES bots(id), operation_id TEXT NOT NULL,
        request_hash TEXT NOT NULL, result_json TEXT NOT NULL,
        PRIMARY KEY(bot_id, operation_id)
      );
    `);
  }

  private record(row: Row): StickerRecord { return JSON.parse(row.metadata_json) as StickerRecord; }

  private row(id: string, botId?: string): Row {
    const row = this.db.prepare('SELECT * FROM stickers WHERE id=?').get(id) as unknown as Row | undefined;
    if (!row || (botId === undefined ? row.scope !== 'global' : row.scope !== 'instance' || row.bot_id !== botId)) {
      throw new Error('表情包不存在或不属于当前图库');
    }
    return row;
  }

  private rows(scope: 'global' | 'instance', botId?: string): Row[] {
    return (scope === 'global'
      ? this.db.prepare("SELECT * FROM stickers WHERE scope='global' ORDER BY name,id").all()
      : this.db.prepare("SELECT * FROM stickers WHERE scope='instance' AND bot_id=? ORDER BY name,id").all(botId!)) as unknown as Row[];
  }

  private exclusionsBySticker(): Map<string, Set<string>> {
    const rows = this.db.prepare('SELECT bot_id, sticker_id FROM bot_sticker_exclusions').all() as Array<{ bot_id: string; sticker_id: string }>;
    const map = new Map<string, Set<string>>();
    for (const row of rows) {
      let set = map.get(row.sticker_id);
      if (!set) { set = new Set(); map.set(row.sticker_id, set); }
      set.add(row.bot_id);
    }
    return map;
  }

  listGlobal(): StickerRecord[] {
    const botIds = (this.db.prepare('SELECT id FROM bots ORDER BY id').all() as Array<{ id: string }>).map(row => row.id);
    const exclusions = this.exclusionsBySticker();
    return this.rows('global').map(row => {
      const record = this.record(row);
      const excluded = exclusions.get(row.id);
      const usedByBots = record.enabled ? botIds.filter(id => !excluded?.has(id)) : [];
      return { ...record, usedByBots };
    });
  }

  get(id: string, botId?: string): StickerRecord { return this.record(this.row(id, botId)); }

  private boundBots(id: string): string[] {
    return (this.db.prepare(
      'SELECT id FROM bots WHERE NOT EXISTS(SELECT 1 FROM bot_sticker_exclusions e WHERE e.bot_id=bots.id AND e.sticker_id=?) ORDER BY id',
    ).all(id) as Array<{ id: string }>).map(x => x.id);
  }

  private effective(botId: string): StickerRecord[] {
    this.host.requireBot(botId);
    return (this.db.prepare(`
      SELECT s.* FROM stickers s
      WHERE s.enabled=1 AND (
        (s.scope='instance' AND s.bot_id=?)
        OR (s.scope='global' AND NOT EXISTS(SELECT 1 FROM bot_sticker_exclusions e WHERE e.sticker_id=s.id AND e.bot_id=?))
      ) ORDER BY s.id
    `).all(botId, botId) as unknown as Row[]).map(row => this.record(row));
  }

  workerManifest(botId: string): WorkerStickerManifest {
    const stickers = this.effective(botId);
    return { snapshotHash: stickerSnapshotHash(stickers), stickers };
  }

  botSync(botId: string): BotStickersView['sync'] {
    const manifest = this.workerManifest(botId);
    const applied = this.db.prepare('SELECT applied_hash, updated_at FROM bot_sticker_sync WHERE bot_id=?').get(botId) as { applied_hash: string | null; updated_at: number | null } | undefined;
    return {
      snapshotHash: manifest.snapshotHash,
      appliedHash: applied?.applied_hash ?? null,
      enabledCount: manifest.stickers.length,
      limit: STICKER_LIMITS.maxEffectiveCount,
      synced: applied?.applied_hash === manifest.snapshotHash,
      updatedAt: applied?.updated_at ?? null,
    };
  }

  botView(botId: string): BotStickersView {
    const sync = this.botSync(botId);
    const botIds = (this.db.prepare('SELECT id FROM bots ORDER BY id').all() as Array<{ id: string }>).map(row => row.id);
    const exclusions = this.exclusionsBySticker();
    const global = this.rows('global').map(row => {
      const record = this.record(row);
      const excluded = exclusions.get(row.id);
      const usedByBots = record.enabled ? botIds.filter(id => !excluded?.has(id)) : [];
      return { ...record, usedByBots, bound: !excluded?.has(botId) };
    });
    return {
      global,
      instance: this.rows('instance', botId).map(row => this.record(row)),
      sync,
    };
  }

  markApplied(botId: string, value: unknown): BotStickersView['sync'] {
    this.host.requireBot(botId);
    const body = object(value);
    if (typeof body.snapshotHash !== 'string' || !/^[a-f0-9]{64}$/.test(body.snapshotHash)
      || !Number.isInteger(body.count) || (body.count as number) < 0 || (body.count as number) > STICKER_LIMITS.maxEffectiveCount) {
      throw new Error('表情包同步回执无效');
    }
    const snapshotHash = body.snapshotHash;
    const count = Number(body.count);
    const changed = this.host.transaction(() => {
      this.host.requireBot(botId);
      const current = this.db.prepare('SELECT applied_hash, applied_count FROM bot_sticker_sync WHERE bot_id=?').get(botId) as { applied_hash: string | null; applied_count: number } | undefined;
      if (current?.applied_hash === snapshotHash && current.applied_count === count) return false;
      this.db.prepare(
        'INSERT INTO bot_sticker_sync VALUES(?,?,?,?) ON CONFLICT(bot_id) DO UPDATE SET applied_hash=excluded.applied_hash, applied_count=excluded.applied_count, updated_at=excluded.updated_at',
      ).run(botId, snapshotHash, count, Date.now());
      this.host.change(botId, 'sticker.applied');
      return true;
    });
    void changed;
    return this.botSync(botId);
  }

  assertBotLimits(botId: string): void {
    const bot = this.host.requireBot(botId);
    const items = this.effective(botId);
    if (items.length > STICKER_LIMITS.maxEffectiveCount) {
      throw new Error(`实例「${bot.name}」最多启用 200 张表情包`);
    }
    if (items.reduce((sum, item) => sum + item.sizeBytes, 0) > STICKER_LIMITS.maxEffectiveBytes) {
      throw new Error(`实例「${bot.name}」启用的表情包总大小不能超过 200 MiB`);
    }
    const names = new Set<string>();
    for (const item of items) {
      if (names.has(item.name)) throw new Error(`实例「${bot.name}」已启用同名表情包「${item.name}」`);
      names.add(item.name);
    }
  }

  private assertLimits(botIds: string[]): void { for (const id of botIds) this.assertBotLimits(id); }

  private notify(ids: string[]): void {
    if (!ids.length) this.host.change('', 'sticker.updated');
    for (const id of ids) this.host.change(id, 'sticker.updated');
  }

  create(value: unknown, botId?: string, createdBy = 'console'): StickerRecord {
    return this.host.transaction(() => this.insert(value, botId, createdBy));
  }

  private insert(value: unknown, botId?: string, createdBy = 'console', excludedBotId?: string): StickerRecord {
    if (botId) this.host.requireBot(botId);
    const body = object(value);
    const fields = metadata(body);
    const bytes = stickerBytes(body.content);
    const media = inspectSticker(bytes);
    const now = Date.now();
    const record: StickerRecord = {
      ...media,
      ...fields,
      stickerId: randomUUID(),
      scope: botId ? 'instance' : 'global',
      ...(botId ? { botId } : {}),
      createdBy,
      createdAt: now,
      updatedAt: now,
      revision: 1,
    };
    if (this.db.prepare("SELECT 1 FROM stickers WHERE scope=? AND COALESCE(bot_id,'')=? AND name=?").get(record.scope, botId ?? '', record.name)) {
      throw new Error('当前图库已有同名表情包');
    }
    if (!this.db.prepare('SELECT 1 FROM sticker_blobs WHERE sha256=?').get(media.sha256)) {
      const used = Number(this.db.prepare('SELECT COALESCE(SUM(size_bytes),0) AS bytes FROM sticker_blobs').get()!.bytes);
      if (used + media.sizeBytes > STICKER_LIMITS.maxLibraryBytes) throw new Error('表情包库总大小不能超过 1 GiB');
      this.db.prepare('INSERT INTO sticker_blobs VALUES(?,?,?)').run(media.sha256, this.host.encrypt(bytes.toString('base64')), media.sizeBytes);
    }
    this.db.prepare('INSERT INTO stickers VALUES(?,?,?,?,?,?,?)').run(record.stickerId, record.scope, botId ?? null, record.name, JSON.stringify(record), record.sha256, record.enabled ? 1 : 0);
    if (excludedBotId) this.db.prepare('INSERT INTO bot_sticker_exclusions VALUES(?,?)').run(excludedBotId, record.stickerId);
    const affected = botId ? [botId] : this.boundBots(record.stickerId);
    if (record.enabled) this.assertLimits(affected);
    this.notify(affected);
    return record;
  }

  update(id: string, value: unknown, botId?: string): StickerRecord {
    return this.host.transaction(() => {
      const row = this.row(id, botId);
      const old = this.record(row);
      const body = object(value);
      if (body.expectedRevision !== undefined && body.expectedRevision !== old.revision) {
        throw new Error('表情包版本冲突，请刷新后重试');
      }
      const fields = metadata(value, old);
      if (this.db.prepare("SELECT 1 FROM stickers WHERE scope=? AND COALESCE(bot_id,'')=? AND name=? AND id<>?").get(old.scope, botId ?? '', fields.name, id)) {
        throw new Error('当前图库已有同名表情包');
      }
      const record: StickerRecord = { ...old, ...fields, revision: old.revision + 1, updatedAt: Date.now() };
      this.db.prepare('UPDATE stickers SET name=?,metadata_json=?,enabled=? WHERE id=?').run(record.name, JSON.stringify(record), record.enabled ? 1 : 0, id);
      const affected = botId ? [botId] : this.boundBots(id);
      if (record.enabled && (!old.enabled || record.name !== old.name)) this.assertLimits(affected);
      this.notify(affected);
      return record;
    });
  }

  delete(id: string, botId?: string, expectedRevision?: unknown): void {
    this.host.transaction(() => {
      const row = this.row(id, botId);
      const old = this.record(row);
      if (expectedRevision !== undefined && expectedRevision !== old.revision) {
        throw new Error('表情包版本冲突，请刷新后重试');
      }
      const affected = botId ? [botId] : this.boundBots(id);
      this.db.prepare('DELETE FROM stickers WHERE id=?').run(id);
      this.gc();
      this.notify(affected);
    });
  }

  bind(botId: string, id: string, enabled: unknown): BotStickersView {
    return this.host.transaction(() => {
      this.host.requireBot(botId);
      this.row(id);
      if (typeof enabled !== 'boolean') throw new Error('绑定状态必须为布尔值');
      if (enabled) this.db.prepare('DELETE FROM bot_sticker_exclusions WHERE bot_id=? AND sticker_id=?').run(botId, id);
      else this.db.prepare('INSERT OR IGNORE INTO bot_sticker_exclusions VALUES(?,?)').run(botId, id);
      if (enabled) this.assertLimits([botId]);
      this.notify([botId]);
      return this.botView(botId);
    });
  }

  bindMany(botId: string, ids: unknown, enabled: unknown): BotStickersView {
    return this.host.transaction(() => {
      this.host.requireBot(botId);
      if (!Array.isArray(ids) || ids.length > 1000 || ids.some(x => typeof x !== 'string') || typeof enabled !== 'boolean') {
        throw new Error('表情包批量绑定参数无效');
      }
      for (const id of new Set(ids as string[])) {
        this.row(id);
        if (enabled) this.db.prepare('DELETE FROM bot_sticker_exclusions WHERE bot_id=? AND sticker_id=?').run(botId, id);
        else this.db.prepare('INSERT OR IGNORE INTO bot_sticker_exclusions VALUES(?,?)').run(botId, id);
      }
      if (enabled) this.assertLimits([botId]);
      this.notify([botId]);
      return this.botView(botId);
    });
  }

  promote(botId: string, id: string): StickerRecord {
    return this.host.transaction(() => {
      const item = this.get(id, botId);
      return this.insert({ ...item, content: this.blob(item.sha256).toString('base64') }, undefined, 'console', botId);
    });
  }

  blob(sha256: string): Buffer {
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw new Error('表情包内容不存在');
    const row = this.db.prepare('SELECT content_cipher FROM sticker_blobs WHERE sha256=?').get(sha256) as { content_cipher: string } | undefined;
    if (!row) throw new Error('表情包内容不存在');
    return Buffer.from(this.host.decrypt(row.content_cipher) as string, 'base64');
  }

  blobForBot(botId: string, sha256: string): Buffer {
    if (!this.effective(botId).some(item => item.sha256 === sha256)) throw new Error('表情包未在当前实例启用');
    return this.blob(sha256);
  }

  gc(): void {
    this.db.prepare('DELETE FROM sticker_blobs WHERE NOT EXISTS(SELECT 1 FROM stickers s WHERE s.sha256=sticker_blobs.sha256)').run();
  }

  import(items: Array<Record<string, unknown>>, botId?: string): StickerRecord[] {
    return this.host.transaction(() => items.map(item => this.insert(item, botId)));
  }

  registerIncoming(botId: string, event: unknown, now = Date.now()): void {
    const packet = event as Record<string, unknown>;
    if (!packet || packet.post_type !== 'message' || packet.message_id === undefined) return;
    const segments = parseSegments(packet.message);
    if (!segments) return;
    const bot = this.host.requireBot(botId), accountId = this.host.account(botId);
    if (!accountId || String(packet.self_id) !== accountId || packet.message_type !== bot.targetType
      || String(bot.targetType === 'group' ? packet.group_id : packet.user_id) !== bot.targetId) return;
    const scope = this.scopeKey(botId);
    const reply = segments.find(x => x.type === 'reply');
    const sender = packet.sender as { role?: unknown } | undefined;
    this.db.prepare('INSERT OR IGNORE INTO sticker_chat_sources VALUES(?,?,?,?,?,?,?)')
      .run(botId, scope, String(packet.message_id), String(packet.user_id), reply?.data?.id === undefined ? null : String(reply.data.id), typeof sender?.role === 'string' ? sender.role : null, now);
    this.db.prepare('DELETE FROM sticker_chat_sources WHERE bot_id=? AND rowid NOT IN(SELECT rowid FROM sticker_chat_sources WHERE bot_id=? ORDER BY created_at DESC LIMIT 1000)').run(botId, botId);
    const segment = segments.find(x => ['image', 'mface'].includes(x.type) && isSticker(x));
    const source = segment && portableImageSource(segment);
    if (!source) return;
    if (!source.startsWith('base64://') && !isStickerDownloadUrl(source)) return;
    if (source.length > Math.ceil(STICKER_LIMITS.maxFileBytes / 3) * 4 + 16) return;
    this.db.prepare('INSERT OR IGNORE INTO incoming_stickers VALUES(?,?,?,?,?)').run(botId, scope, String(packet.message_id), this.host.encrypt(source), now);
    this.db.prepare('DELETE FROM incoming_stickers WHERE bot_id=? AND rowid NOT IN(SELECT rowid FROM incoming_stickers WHERE bot_id=? ORDER BY created_at DESC LIMIT 1000)').run(botId, botId);
  }

  private scopeKey(botId: string): string {
    const bot = this.host.requireBot(botId);
    return JSON.stringify([bot.connectionId, this.host.account(botId), bot.targetType, bot.targetId]);
  }

  incomingSource(botId: string, messageId: string): string {
    const validation = this.host.messageState.validate(botId, [messageId]);
    if (!validation.ok) {
      throw new Error(validation.code === 'QUOTE_TARGET_RECALLED' ? '目标消息已撤回（QUOTE_TARGET_RECALLED）' : '目标消息不存在或不属于当前会话（QUOTE_TARGET_UNKNOWN）');
    }
    const row = this.db.prepare('SELECT source_cipher FROM incoming_stickers WHERE bot_id=? AND scope_key=? AND message_id=?').get(botId, this.scopeKey(botId), messageId) as { source_cipher: string } | undefined;
    if (!row) throw new Error('此消息没有可下载的表情包');
    return this.host.decrypt(row.source_cipher) as string;
  }

  private authorizeCollect(botId: string, body: Record<string, unknown>, actorId: string, targetMessageId: string): void {
    const bot = this.host.requireBot(botId);
    if (!bot.config.stickerCollectEnabled) throw new Error('聊天收藏表情包未启用');
    if (!/^[1-9]\d{0,30}$/.test(actorId)) throw new Error('收藏请求用户无效');
    const sourceId = text(body.sourceMessageId, '请求消息', 200, false);
    const source = this.host.messageState.get(botId, sourceId);
    const context = this.db.prepare('SELECT * FROM sticker_chat_sources WHERE bot_id=? AND scope_key=? AND message_id=?').get(botId, this.scopeKey(botId), sourceId) as { author_id: string; reply_to: string | null; role: string | null } | undefined;
    if (!source?.registered || source.recalled || source.origin !== 'human' || source.author_id !== actorId || context?.author_id !== actorId) {
      throw new Error('收藏请求消息不属于当前用户');
    }
    if (context.reply_to !== targetMessageId) throw new Error('收藏请求消息必须真实引用目标表情包');
    if (bot.targetType === 'group' && bot.config.stickerCreatorOnly && !['owner', 'admin'].includes(context.role ?? '')) {
      throw new Error('仅群主或管理员可在聊天中收藏表情包');
    }
    if (bot.targetType === 'private' && actorId !== bot.targetId) throw new Error('只有当前会话用户可收藏表情包');
  }

  async collect(botId: string, value: unknown, download: (source: string) => Promise<Buffer>, actorId?: string, operationId?: string): Promise<StickerRecord> {
    const body = object(value);
    const targetMessageId = text(body.targetMessageId, '目标消息', 200, false);
    const scope = this.scopeKey(botId);
    if (body.targetScope !== undefined && !['global', 'instance'].includes(String(body.targetScope))) {
      throw new Error('表情包收藏目标图库无效');
    }
    let hash = '';
    const receipt = (): StickerRecord | undefined => {
      if (actorId === undefined) return;
      const old = this.db.prepare('SELECT request_hash, result_json FROM sticker_receipts WHERE bot_id=? AND operation_id=?').get(botId, operationId!) as { request_hash: string; result_json: string } | undefined;
      if (!old) return;
      if (old.request_hash !== hash) throw new Error('收藏操作标识已被用于其他请求');
      return JSON.parse(old.result_json) as StickerRecord;
    };
    if (actorId !== undefined) {
      if (!operationId || operationId.length > 256) throw new Error('收藏操作标识无效');
      this.authorizeCollect(botId, body, actorId, targetMessageId);
      hash = createHash('sha256').update(JSON.stringify({ body, actorId })).digest('hex');
      const old = receipt();
      if (old) return old;
    }
    const source = this.incomingSource(botId, targetMessageId);
    const bytes = await download(source);
    return this.host.transaction(() => {
      const old = receipt();
      if (old) return old;
      if (this.scopeKey(botId) !== scope) throw new Error('表情包收藏期间会话归属发生变化，请重新发起');
      if (this.incomingSource(botId, targetMessageId) !== source) throw new Error('表情包收藏期间目标消息发生变化');
      if (actorId !== undefined) this.authorizeCollect(botId, body, actorId, targetMessageId);
      const record = this.insert({ ...body, content: bytes.toString('base64') }, actorId || body.targetScope !== 'global' ? botId : undefined, actorId ?? 'console');
      if (actorId) this.db.prepare('INSERT INTO sticker_receipts VALUES(?,?,?,?)').run(botId, operationId!, hash, JSON.stringify(record));
      return record;
    });
  }
}
