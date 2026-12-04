import type { DatabaseSync } from 'node:sqlite';
import { gzip, gunzipSync } from 'node:zlib';
import { promisify } from 'node:util';
import type { ContextSnapshot, PromptPreview, ReplyDecisionSnapshot } from '../context-inspector-contract.js';
import { sanitizeInspection } from '../context-inspector.js';

const compress = promisify(gzip);
export const INSPECTION_LIMITS = {
  snapshotBytes: 1024 * 1024,
  decisionBytes: 256 * 1024,
  requests: 200,
  runs: 50,
  decisions: 500,
  retentionMs: 7 * 24 * 3600_000,
  storageBytes: 64 * 1024 * 1024,
} as const;

interface Host {
  requireBot(id: string): unknown;
  secrets(id: string): string[];
  transaction<T>(fn: () => T): T;
}
interface StoredRow { body: Uint8Array; }
export interface ContextRunSummary {
  runId: string; operation: ContextSnapshot['operation']; startedAt: number; requestCount: number; model: string; configRevision: number;
}
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const identity = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\u0000-\u001f]/u.test(value);
const timestamp = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= Date.now() + 60_000;

/** Presentation-only records never enter the conversation projection or Pi session. */
export class ConsoleContextInspector {
  constructor(private readonly db: DatabaseSync, private readonly host: Host) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS context_snapshots (
        bot_id TEXT NOT NULL REFERENCES bots(id), run_id TEXT NOT NULL, request_index INTEGER NOT NULL,
        started_at INTEGER NOT NULL, body BLOB NOT NULL, bytes INTEGER NOT NULL,
        operation TEXT, model TEXT, config_revision INTEGER,
        PRIMARY KEY(bot_id,run_id,request_index)
      );
      CREATE INDEX IF NOT EXISTS context_snapshots_time ON context_snapshots(bot_id,started_at);
      CREATE TABLE IF NOT EXISTS reply_decision_snapshots (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL REFERENCES bots(id), decision_id TEXT NOT NULL,
        started_at INTEGER NOT NULL, body BLOB NOT NULL, bytes INTEGER NOT NULL, UNIQUE(bot_id,decision_id)
      );
      CREATE INDEX IF NOT EXISTS reply_decision_snapshots_time ON reply_decision_snapshots(bot_id,started_at);
      CREATE TABLE IF NOT EXISTS reply_decision_messages (
        bot_id TEXT NOT NULL, decision_id TEXT NOT NULL, message_id TEXT NOT NULL,
        PRIMARY KEY(bot_id,decision_id,message_id),
        FOREIGN KEY(bot_id,decision_id) REFERENCES reply_decision_snapshots(bot_id,decision_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS reply_decision_messages_message ON reply_decision_messages(bot_id,message_id);
      CREATE TABLE IF NOT EXISTS prompt_previews (
        bot_id TEXT PRIMARY KEY REFERENCES bots(id), updated_at INTEGER NOT NULL, body BLOB NOT NULL, bytes INTEGER NOT NULL
      );
    `);
    const columns = db.prepare('PRAGMA table_info(context_snapshots)').all() as Array<{ name: string }>;
    for (const [name, type] of [['operation', 'TEXT'], ['model', 'TEXT'], ['config_revision', 'INTEGER']] as const) {
      if (!columns.some(column => column.name === name)) db.exec(`ALTER TABLE context_snapshots ADD COLUMN ${name} ${type}`);
    }
    this.cleanup();
  }

  private decode<T>(row: StoredRow): T {
    return JSON.parse(gunzipSync(row.body, { maxOutputLength: INSPECTION_LIMITS.snapshotBytes }).toString('utf8')) as T;
  }

  private async compressSafe(value: unknown, maxBytes: number): Promise<Buffer> {
    const body = Buffer.from(JSON.stringify(value));
    if (body.length > maxBytes) throw new Error('请求透视记录超过体积上限');
    return compress(body);
  }

  async ingestContexts(botId: string, values: unknown): Promise<{ ok: true }> {
    this.host.requireBot(botId);
    if (!Array.isArray(values) || values.length > 4) throw new Error('请求上下文快照批次无效');
    const secrets = this.host.secrets(botId);
    const rows: Array<{ value: ContextSnapshot; body: Buffer }> = [];
    for (const input of values) {
      const value = sanitizeInspection(input, secrets);
      if (!record(value) || value.schemaVersion !== 1 || !identity(value.runId) || !Number.isSafeInteger(value.requestIndex) || (value.requestIndex as number) < 1
        || !['run', 'scheduled', 'memory', 'compact'].includes(String(value.operation)) || !timestamp(value.startedAt)
        || !['completed', 'failed', 'cancelled'].includes(String(value.status)) || typeof value.systemPrompt !== 'string'
        || typeof value.model !== 'string' || !Number.isSafeInteger(value.configRevision) || (value.configRevision as number) < 0
        || !Array.isArray(value.messages) || !Array.isArray(value.tools) || !Array.isArray(value.sections) || !Array.isArray(value.skills)) {
        throw new Error('请求上下文快照无效');
      }
      rows.push({ value: value as unknown as ContextSnapshot, body: await this.compressSafe(value, INSPECTION_LIMITS.snapshotBytes) });
    }
    this.host.transaction(() => {
      this.host.requireBot(botId);
      for (const { value, body } of rows) {
        this.db.prepare('INSERT INTO context_snapshots(bot_id,run_id,request_index,started_at,body,bytes,operation,model,config_revision) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(bot_id,run_id,request_index) DO NOTHING')
          .run(botId, value.runId, value.requestIndex, value.startedAt, body, body.length, value.operation, value.model, value.configRevision);
      }
      this.trim(botId);
    });
    return { ok: true };
  }

  contexts(botId: string, runId: string): { snapshots: ContextSnapshot[] } {
    this.host.requireBot(botId);
    if (!identity(runId)) throw new Error('请求轮次标识无效');
    const cutoff = Date.now() - INSPECTION_LIMITS.retentionMs;
    const rows = this.db.prepare('SELECT body FROM context_snapshots WHERE bot_id=? AND run_id=? AND started_at>=? ORDER BY request_index').all(botId, runId, cutoff) as unknown as StoredRow[];
    return { snapshots: rows.map(row => this.decode<ContextSnapshot>(row)) };
  }

  runs(botId: string): { runs: ContextRunSummary[] } {
    this.host.requireBot(botId);
    const cutoff = Date.now() - INSPECTION_LIMITS.retentionMs;
    const rows = this.db.prepare(`SELECT r.run_id,r.started_at,r.request_count,c.operation,c.model,c.config_revision,
      CASE WHEN c.operation IS NULL THEN c.body ELSE NULL END AS body
      FROM (
        SELECT run_id,MIN(started_at) AS started_at,MAX(started_at) AS latest_at,COUNT(*) AS request_count,MAX(request_index) AS last_index
        FROM context_snapshots WHERE bot_id=? AND started_at>=? GROUP BY run_id ORDER BY latest_at DESC,run_id DESC LIMIT ?
      ) r JOIN context_snapshots c ON c.bot_id=? AND c.run_id=r.run_id AND c.request_index=r.last_index
      ORDER BY r.latest_at DESC,r.run_id DESC`).all(botId, cutoff, INSPECTION_LIMITS.runs, botId) as unknown as Array<{
      run_id: string; started_at: number; request_count: number;
      operation: ContextSnapshot['operation'] | null; model: string | null; config_revision: number | null; body: Uint8Array | null;
    }>;
    return {
      runs: rows.map(row => {
        if (row.operation && row.model !== null && row.config_revision !== null) {
          return { runId: row.run_id, operation: row.operation, startedAt: row.started_at, requestCount: row.request_count, model: row.model, configRevision: row.config_revision };
        }
        const latest = this.decode<ContextSnapshot>({ body: row.body! });
        return { runId: row.run_id, operation: latest.operation, startedAt: row.started_at, requestCount: row.request_count, model: latest.model, configRevision: latest.configRevision };
      }),
    };
  }

  async ingestDecisions(botId: string, values: unknown): Promise<{ ok: true }> {
    this.host.requireBot(botId);
    if (!Array.isArray(values) || values.length > 20) throw new Error('请求判定快照批次无效');
    const secrets = this.host.secrets(botId);
    const rows: Array<{ value: ReplyDecisionSnapshot; body: Buffer }> = [];
    for (const input of values) {
      const value = sanitizeInspection(input, secrets);
      if (!record(value) || value.schemaVersion !== 1 || !identity(value.decisionId) || !timestamp(value.startedAt)
        || !['completed', 'timeout', 'http_error', 'invalid_response', 'cancelled', 'queue_full'].includes(String(value.status))
        || !Array.isArray(value.candidates) || value.candidates.length > 50 || value.candidates.some(candidate => !record(candidate) || !identity(candidate.messageId)
          || typeof candidate.text !== 'string' || typeof candidate.triggered !== 'boolean'
          || (candidate.score !== undefined && (typeof candidate.score !== 'number' || !Number.isFinite(candidate.score) || candidate.score < 0 || candidate.score > 1)))) {
        throw new Error('请求判定快照无效');
      }
      rows.push({ value: value as unknown as ReplyDecisionSnapshot, body: await this.compressSafe(value, INSPECTION_LIMITS.decisionBytes) });
    }
    this.host.transaction(() => {
      this.host.requireBot(botId);
      for (const { value, body } of rows) {
        const inserted = this.db.prepare('INSERT INTO reply_decision_snapshots(bot_id,decision_id,started_at,body,bytes) VALUES(?,?,?,?,?) ON CONFLICT(bot_id,decision_id) DO NOTHING')
          .run(botId, value.decisionId, value.startedAt, body, body.length);
        if (inserted.changes) {
          for (const candidate of value.candidates) {
            this.db.prepare('INSERT OR IGNORE INTO reply_decision_messages(bot_id,decision_id,message_id) VALUES(?,?,?)').run(botId, value.decisionId, candidate.messageId);
          }
        }
      }
      this.trim(botId);
    });
    return { ok: true };
  }

  decisions(botId: string, options: { messageId?: string; before?: number; limit?: number } = {}): { decisions: ReplyDecisionSnapshot[]; nextBefore: number | null } {
    this.host.requireBot(botId);
    if (options.messageId !== undefined && !identity(options.messageId)) throw new Error('请求消息标识无效');
    const limit = options.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || (options.before !== undefined && (!Number.isSafeInteger(options.before) || options.before < 1))) throw new Error('分页参数无效');
    const cutoff = Date.now() - INSPECTION_LIMITS.retentionMs;
    const rows = this.db.prepare(`SELECT d.seq,d.body FROM reply_decision_snapshots d WHERE d.bot_id=? AND d.started_at>=?
      AND (? IS NULL OR d.seq<?) AND (? IS NULL OR EXISTS(SELECT 1 FROM reply_decision_messages m WHERE m.bot_id=d.bot_id AND m.decision_id=d.decision_id AND m.message_id=?))
      ORDER BY d.seq DESC LIMIT ?`).all(botId, cutoff, options.before ?? null, options.before ?? null, options.messageId ?? null, options.messageId ?? null, limit + 1) as unknown as Array<StoredRow & { seq: number }>;
    const page = rows.slice(0, limit);
    return { decisions: page.map(row => this.decode<ReplyDecisionSnapshot>(row)), nextBefore: rows.length > limit ? page.at(-1)!.seq : null };
  }

  async ingestPreview(botId: string, value: unknown): Promise<{ ok: true }> {
    this.host.requireBot(botId);
    const safe = sanitizeInspection(value, this.host.secrets(botId));
    if (!record(safe) || safe.schemaVersion !== 1 || !timestamp(safe.generatedAt) || typeof safe.systemPrompt !== 'string'
      || !Number.isSafeInteger(safe.configRevision) || (safe.configRevision as number) < 1
      || !Array.isArray(safe.sections) || !Array.isArray(safe.skills) || !Array.isArray(safe.tools)) {
      throw new Error('请求 Prompt 预览无效');
    }
    const body = await this.compressSafe(safe, INSPECTION_LIMITS.snapshotBytes);
    this.host.transaction(() => {
      this.host.requireBot(botId);
      this.db.prepare('INSERT INTO prompt_previews(bot_id,updated_at,body,bytes) VALUES(?,?,?,?) ON CONFLICT(bot_id) DO UPDATE SET updated_at=excluded.updated_at,body=excluded.body,bytes=excluded.bytes')
        .run(botId, Date.now(), body, body.length);
      this.trim(botId);
    });
    return { ok: true };
  }

  preview(botId: string): { preview: PromptPreview | null; updatedAt: number | null } {
    this.host.requireBot(botId);
    const row = this.db.prepare('SELECT body,updated_at FROM prompt_previews WHERE bot_id=?').get(botId) as unknown as StoredRow & { updated_at: number } | undefined;
    return row ? { preview: this.decode<PromptPreview>(row), updatedAt: row.updated_at } : { preview: null, updatedAt: null };
  }

  cleanup(now = Date.now()): void {
    const botIds = this.db.prepare('SELECT bot_id FROM context_snapshots UNION SELECT bot_id FROM reply_decision_snapshots UNION SELECT bot_id FROM prompt_previews').all() as Array<{ bot_id: string }>;
    if (!botIds.length) return;
    this.host.transaction(() => {
      for (const row of botIds) this.trim(row.bot_id, now);
    });
  }

  private trim(botId: string, now = Date.now()): void {
    const cutoff = now - INSPECTION_LIMITS.retentionMs;
    this.db.prepare('DELETE FROM context_snapshots WHERE bot_id=? AND started_at<?').run(botId, cutoff);
    this.db.prepare('DELETE FROM reply_decision_snapshots WHERE bot_id=? AND started_at<?').run(botId, cutoff);
    this.db.prepare('DELETE FROM prompt_previews WHERE bot_id=? AND updated_at<?').run(botId, cutoff);
    this.db.prepare(`DELETE FROM context_snapshots WHERE bot_id=? AND run_id NOT IN (
      SELECT run_id FROM context_snapshots WHERE bot_id=? GROUP BY run_id ORDER BY MAX(started_at) DESC,run_id DESC LIMIT ?
    )`).run(botId, botId, INSPECTION_LIMITS.runs);
    this.db.prepare(`DELETE FROM context_snapshots WHERE rowid IN (
      SELECT rowid FROM context_snapshots WHERE bot_id=? ORDER BY started_at DESC,run_id DESC,request_index DESC LIMIT -1 OFFSET ?
    )`).run(botId, INSPECTION_LIMITS.requests);
    this.db.prepare(`DELETE FROM reply_decision_snapshots WHERE seq IN (
      SELECT seq FROM reply_decision_snapshots WHERE bot_id=? ORDER BY started_at DESC,seq DESC LIMIT -1 OFFSET ?
    )`).run(botId, INSPECTION_LIMITS.decisions);
    const records = this.db.prepare(`SELECT 'context' AS kind,rowid AS id,started_at AS time,bytes FROM context_snapshots WHERE bot_id=?
      UNION ALL SELECT 'decision',seq,started_at,bytes FROM reply_decision_snapshots WHERE bot_id=?
      UNION ALL SELECT 'preview',rowid,updated_at,bytes FROM prompt_previews WHERE bot_id=? ORDER BY time,id`).all(botId, botId, botId) as Array<{ kind: string; id: number; bytes: number }>;
    let total = records.reduce((sum, row) => sum + row.bytes, 0);
    for (const row of records) {
      if (total <= INSPECTION_LIMITS.storageBytes) break;
      const table = row.kind === 'context' ? 'context_snapshots' : row.kind === 'decision' ? 'reply_decision_snapshots' : 'prompt_previews';
      this.db.prepare(`DELETE FROM ${table} WHERE rowid=? AND bot_id=?`).run(row.id, botId);
      total -= row.bytes;
    }
  }
}
