import type { DatabaseSync } from 'node:sqlite';
import { reactionLabel, type ReactionNotice, type ReactionResult, type ReactionSummary } from './reaction-contract.js';

/** Aggregated counts and durable one-attempt outcomes; no notification enters the reply queue. */
export class ReactionStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS message_reactions(
        message_id TEXT NOT NULL, emoji_id TEXT NOT NULL, count INTEGER NOT NULL,
        self_reacted INTEGER NOT NULL DEFAULT 0, updated_at REAL NOT NULL,
        notice_time REAL NOT NULL DEFAULT 0,
        PRIMARY KEY(message_id, emoji_id)
      );
      CREATE TABLE IF NOT EXISTS reaction_attempts(
        operation_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, message_id TEXT NOT NULL,
        emoji_id TEXT NOT NULL, action TEXT NOT NULL, result_json TEXT, created_at INTEGER NOT NULL
      );
    `);
    const columns = db.prepare('PRAGMA table_info(message_reactions)').all() as Array<{ name: string }>;
    if (!columns.some(column => column.name === 'notice_time')) {
      db.exec('ALTER TABLE message_reactions ADD COLUMN notice_time REAL NOT NULL DEFAULT 0');
    }
    const interrupted = db.prepare('SELECT operation_id, message_id, emoji_id, action FROM reaction_attempts WHERE result_json IS NULL').all() as Array<{
      operation_id: string; message_id: string; emoji_id: string; action: 'add' | 'remove';
    }>;
    for (const row of interrupted) {
      const result: ReactionResult = {
        messageId: row.message_id,
        emojiId: row.emoji_id,
        emoji: reactionLabel(row.emoji_id),
        action: row.action,
        status: 'unconfirmed',
        code: 'REACTION_INTERRUPTED',
      };
      db.prepare('UPDATE reaction_attempts SET result_json=? WHERE operation_id=?').run(JSON.stringify(result), row.operation_id);
    }
  }

  list(messageId: string): ReactionSummary[] {
    const rows = this.db.prepare(
      'SELECT emoji_id, count, self_reacted FROM message_reactions WHERE message_id=? AND count>0 ORDER BY emoji_id',
    ).all(messageId) as Array<{ emoji_id: string; count: number; self_reacted: number }>;
    return rows.map(row => ({
      emojiId: row.emoji_id,
      emoji: reactionLabel(row.emoji_id),
      count: row.count,
      selfReacted: !!row.self_reacted,
    }));
  }

  notice(event: ReactionNotice): void {
    for (const like of event.likes) {
      const old = this.db.prepare('SELECT self_reacted FROM message_reactions WHERE message_id=? AND emoji_id=?').get(event.messageId, like.emojiId) as { self_reacted: number } | undefined;
      const selfReacted = like.count === 0
        ? 0
        : event.userId === event.selfId
          ? Number(event.action === 'add')
          : Number(old?.self_reacted ?? 0);
      this.db.prepare(`
        INSERT INTO message_reactions(message_id, emoji_id, count, self_reacted, updated_at, notice_time)
        VALUES(?, ?, ?, ?, ?, ?)
        ON CONFLICT(message_id, emoji_id) DO UPDATE SET
          count = excluded.count,
          self_reacted = excluded.self_reacted,
          updated_at = excluded.updated_at,
          notice_time = excluded.notice_time
        WHERE excluded.notice_time >= message_reactions.notice_time
      `).run(event.messageId, like.emojiId, like.count, selfReacted, event.time, event.time);
    }
  }

  self(messageId: string, emojiId: string, added: boolean): void {
    const old = this.db.prepare('SELECT count, self_reacted FROM message_reactions WHERE message_id=? AND emoji_id=?').get(messageId, emojiId) as { count: number; self_reacted: number } | undefined;
    const changed = Number(added) - Number(old?.self_reacted ?? 0);
    const nextCount = Math.max(Number(added), (old?.count ?? 0) + changed);
    this.db.prepare(`
      INSERT INTO message_reactions(message_id, emoji_id, count, self_reacted, updated_at, notice_time)
      VALUES(?, ?, ?, ?, ?, 0)
      ON CONFLICT(message_id, emoji_id) DO UPDATE SET
        count = excluded.count,
        self_reacted = excluded.self_reacted,
        updated_at = excluded.updated_at
    `).run(messageId, emojiId, nextCount, Number(added), Math.floor(Date.now() / 1000));
  }

  begin(operationId: string, runId: string, messageId: string, emojiId: string, action: string): ReactionResult | null | undefined {
    const old = this.db.prepare('SELECT result_json FROM reaction_attempts WHERE operation_id=?').get(operationId) as { result_json: string | null } | undefined;
    if (old) return old.result_json ? JSON.parse(old.result_json) as ReactionResult : null;
    this.db.prepare(
      'INSERT INTO reaction_attempts(operation_id, run_id, message_id, emoji_id, action, created_at) VALUES(?, ?, ?, ?, ?, ?)',
    ).run(operationId, runId, messageId, emojiId, action, Date.now());
    return undefined;
  }

  finish(operationId: string, result: ReactionResult): void {
    this.db.prepare('UPDATE reaction_attempts SET result_json=? WHERE operation_id=?').run(JSON.stringify(result), operationId);
  }
}
