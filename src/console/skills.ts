import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  SKILL_LIMITS,
  type BotSkillsView,
  type GlobalBotSkillView,
  type NormalizedSkillFile,
  type SkillDetail,
  type SkillDiagnostic,
  type SkillFile,
  type SkillRevisionSummary,
  type SkillScope,
  type SkillSummary,
  type SkillToolRequest,
  type WorkerSkillBundle,
  type WorkerSkillManifest,
  type WorkerSkillManifestItem,
} from '../skill-contract.js';
import { computeSnapshotHash, normalizeSkillPath, validateSkillBundle, type ValidatedSkillBundle } from '../skill-package.js';
import type { BotRecord } from './contracts.js';

interface Host {
  requireBot(id: string): BotRecord;
  listBots(): BotRecord[];
  encrypt(value: unknown): string;
  decrypt(value: string): unknown;
  transaction<T>(fn: () => T): T;
  change(botId: string, type: string): void;
}

interface SkillRow {
  id: string;
  scope: SkillScope;
  bot_id: string | null;
  name: string;
  description: string;
  enabled: number;
  revision: number;
  creator_id: string | null;
  has_scripts: number;
  file_count: number;
  total_bytes: number;
  content_hash: string;
  diagnostics_json: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

interface RevisionRow {
  skill_id: string;
  revision: number;
  name: string;
  description: string;
  has_scripts: number;
  file_count: number;
  total_bytes: number;
  content_hash: string;
  diagnostics_json: string;
  bundle_cipher: string;
  actor_type: 'console' | 'chat';
  actor_id: string | null;
  created_at: number;
}

interface SyncRow {
  bot_id: string;
  applied_hash: string | null;
  applied_count: number;
  updated_at: number | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function validId(value: unknown, label = '技能标识'): string {
  if (typeof value !== 'string' || !value || value.length > 256) throw new Error(`${label}无效`);
  return value;
}

function validRevision(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error('技能配置版本无效，请刷新后重试');
  return value as number;
}

function filesFromPayload(body: Record<string, unknown>, allowSkillMdOnly = false): SkillFile[] {
  if (Array.isArray(body.files)) return body.files as SkillFile[];
  if (allowSkillMdOnly && typeof body.skillMd === 'string') {
    return [{ path: 'SKILL.md', encoding: 'utf8', content: body.skillMd }];
  }
  throw new Error('技能文件列表必须为数组');
}

export class ConsoleSkills {
  constructor(private readonly db: DatabaseSync, private readonly host: Host) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS skills (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL CHECK(scope IN ('global','instance')),
        bot_id TEXT REFERENCES bots(id),
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        revision INTEGER NOT NULL,
        creator_id TEXT,
        has_scripts INTEGER NOT NULL DEFAULT 0,
        file_count INTEGER NOT NULL,
        total_bytes INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        diagnostics_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS skills_scope ON skills(scope,bot_id,deleted_at,name);
      CREATE TABLE IF NOT EXISTS skill_revisions (
        skill_id TEXT NOT NULL REFERENCES skills(id),
        revision INTEGER NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        has_scripts INTEGER NOT NULL DEFAULT 0,
        file_count INTEGER NOT NULL,
        total_bytes INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        diagnostics_json TEXT NOT NULL,
        bundle_cipher TEXT NOT NULL,
        actor_type TEXT NOT NULL CHECK(actor_type IN ('console','chat')),
        actor_id TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(skill_id,revision)
      );
      CREATE TABLE IF NOT EXISTS bot_skill_bindings (
        bot_id TEXT NOT NULL REFERENCES bots(id),
        skill_id TEXT NOT NULL REFERENCES skills(id),
        created_at INTEGER NOT NULL,
        PRIMARY KEY(bot_id,skill_id)
      );
      CREATE TABLE IF NOT EXISTS skill_receipts (
        bot_id TEXT NOT NULL REFERENCES bots(id),
        operation_id TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        result_cipher TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(bot_id,operation_id)
      );
      CREATE TABLE IF NOT EXISTS bot_skill_sync (
        bot_id TEXT PRIMARY KEY REFERENCES bots(id),
        applied_hash TEXT,
        applied_count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER
      );
    `);
    const first = db.prepare('SELECT bundle_cipher FROM skill_revisions LIMIT 1').get() as { bundle_cipher: string } | undefined;
    if (first) host.decrypt(first.bundle_cipher);
  }

  private packBundle(files: NormalizedSkillFile[]): string {
    const gz = gzipSync(Buffer.from(JSON.stringify(files), 'utf8'));
    return this.host.encrypt(gz.toString('base64'));
  }

  private unpackBundle(cipher: string): NormalizedSkillFile[] {
    const raw = this.host.decrypt(cipher);
    if (typeof raw === 'string') {
      const json = gunzipSync(Buffer.from(raw, 'base64')).toString('utf8');
      return JSON.parse(json) as NormalizedSkillFile[];
    }
    return raw as NormalizedSkillFile[];
  }

  private summary(row: SkillRow, usedByBotIds?: string[]): SkillSummary {
    return {
      id: row.id,
      scope: row.scope,
      botId: row.bot_id,
      name: row.name,
      description: row.description,
      enabled: Boolean(row.enabled),
      revision: row.revision,
      creatorId: row.creator_id,
      hasScripts: Boolean(row.has_scripts),
      fileCount: row.file_count,
      totalBytes: row.total_bytes,
      contentHash: row.content_hash,
      diagnostics: JSON.parse(row.diagnostics_json) as SkillDiagnostic[],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(usedByBotIds !== undefined ? { usedByBotIds } : {}),
    };
  }

  private detail(row: SkillRow, usedByBotIds?: string[]): SkillDetail {
    const revRow = this.db
      .prepare('SELECT bundle_cipher FROM skill_revisions WHERE skill_id=? AND revision=?')
      .get(row.id, row.revision) as { bundle_cipher: string } | undefined;
    const files = revRow ? this.unpackBundle(revRow.bundle_cipher) : [];
    const revisions = (
      this.db
        .prepare(
          'SELECT revision,name,description,has_scripts,file_count,total_bytes,content_hash,actor_type,actor_id,created_at FROM skill_revisions WHERE skill_id=? ORDER BY revision DESC',
        )
        .all(row.id) as unknown as RevisionRow[]
    ).map(
      (rev): SkillRevisionSummary => ({
        revision: rev.revision,
        name: rev.name,
        description: rev.description,
        hasScripts: Boolean(rev.has_scripts),
        fileCount: rev.file_count,
        totalBytes: rev.total_bytes,
        contentHash: rev.content_hash,
        actorType: rev.actor_type,
        actorId: rev.actor_id,
        createdAt: rev.created_at,
      }),
    );
    return {
      ...this.summary(row, usedByBotIds),
      files: files.map(file => ({
        path: file.path,
        size: file.size,
        encoding: file.encoding,
        sha256: file.sha256,
        ...(file.encoding === 'utf8' ? { content: file.content } : {}),
      })),
      revisions,
    };
  }

  private requireSkill(skillId: string, scope?: SkillScope, botId?: string): SkillRow {
    const id = validId(skillId);
    const row = this.db.prepare('SELECT * FROM skills WHERE id=? AND deleted_at IS NULL').get(id) as unknown as SkillRow | undefined;
    if (!row) throw new Error('技能不存在');
    if (scope && row.scope !== scope) throw new Error('技能作用域不匹配');
    if (botId !== undefined && row.bot_id !== botId) throw new Error('技能不属于当前实例');
    return row;
  }

  private globalUsageMap(): Map<string, string[]> {
    const map = new Map<string, string[]>();
    const rows = this.db.prepare('SELECT skill_id,bot_id FROM bot_skill_bindings ORDER BY created_at,bot_id').all() as Array<{
      skill_id: string;
      bot_id: string;
    }>;
    for (const row of rows) {
      const list = map.get(row.skill_id) ?? [];
      list.push(row.bot_id);
      map.set(row.skill_id, list);
    }
    return map;
  }

  private activeGlobalByName(name: string, excludeId?: string): SkillRow | undefined {
    return this.db
      .prepare("SELECT * FROM skills WHERE scope='global' AND name=? AND deleted_at IS NULL AND id<>?")
      .get(name, excludeId ?? '') as unknown as SkillRow | undefined;
  }

  private activeInstanceByName(botId: string, name: string, excludeId?: string): SkillRow | undefined {
    return this.db
      .prepare("SELECT * FROM skills WHERE scope='instance' AND bot_id=? AND name=? AND deleted_at IS NULL AND id<>?")
      .get(botId, name, excludeId ?? '') as unknown as SkillRow | undefined;
  }

  private boundGlobalSkills(botId: string): SkillRow[] {
    return this.db
      .prepare(
        "SELECT s.* FROM skills s JOIN bot_skill_bindings b ON b.skill_id=s.id WHERE b.bot_id=? AND s.scope='global' AND s.deleted_at IS NULL ORDER BY s.name,s.id",
      )
      .all(botId) as unknown as SkillRow[];
  }

  private enabledInstanceSkills(botId: string): SkillRow[] {
    return this.db
      .prepare("SELECT * FROM skills WHERE scope='instance' AND bot_id=? AND enabled=1 AND deleted_at IS NULL ORDER BY name,id")
      .all(botId) as unknown as SkillRow[];
  }

  private assertBotCanEnable(botId: string, name: string, excludeSkillId?: string, checkLimit = true): void {
    const instanceConflict = this.enabledInstanceSkills(botId).find(row => row.name === name && row.id !== excludeSkillId);
    if (instanceConflict) throw new Error(`技能名称冲突：当前实例已启用同名实例技能「${name}」`);
    const globalConflict = this.boundGlobalSkills(botId).find(row => row.name === name && row.id !== excludeSkillId);
    if (globalConflict) throw new Error(`技能名称冲突：当前实例已启用同名全局技能「${name}」`);
    if (checkLimit) {
      const count = this.enabledInstanceSkills(botId).filter(r => r.id !== excludeSkillId).length +
        this.boundGlobalSkills(botId).filter(r => r.id !== excludeSkillId).length;
      if (count >= SKILL_LIMITS.maxEnabledPerBot) {
        throw new Error(`单个实例最多同时启用 ${SKILL_LIMITS.maxEnabledPerBot} 个技能`);
      }
    }
  }

  private pruneRevisions(skillId: string, keepRevision: number): void {
    const rows = this.db
      .prepare('SELECT revision FROM skill_revisions WHERE skill_id=? ORDER BY revision DESC')
      .all(skillId) as Array<{ revision: number }>;
    if (rows.length <= SKILL_LIMITS.maxRevisionsKept) return;
    for (const row of rows.slice(SKILL_LIMITS.maxRevisionsKept)) {
      if (row.revision !== keepRevision) {
        this.db.prepare('DELETE FROM skill_revisions WHERE skill_id=? AND revision=?').run(skillId, row.revision);
      }
    }
  }

  private insertSkill(
    scope: SkillScope,
    botId: string | null,
    validated: ValidatedSkillBundle,
    enabled: boolean,
    actorType: 'console' | 'chat',
    actorId: string | null,
  ): SkillRow {
    const id = randomUUID();
    const now = Date.now();
    const diagnosticsJson = JSON.stringify(validated.diagnostics);
    this.db
      .prepare(
        `INSERT INTO skills (id,scope,bot_id,name,description,enabled,revision,creator_id,has_scripts,file_count,total_bytes,content_hash,diagnostics_json,created_at,updated_at)
         VALUES (?,?,?,?,?,?,1,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        scope,
        botId,
        validated.name,
        validated.description,
        enabled ? 1 : 0,
        actorId,
        validated.hasScripts ? 1 : 0,
        validated.fileCount,
        validated.totalBytes,
        validated.contentHash,
        diagnosticsJson,
        now,
        now,
      );
    this.db
      .prepare(
        `INSERT INTO skill_revisions (skill_id,revision,name,description,has_scripts,file_count,total_bytes,content_hash,diagnostics_json,bundle_cipher,actor_type,actor_id,created_at)
         VALUES (?,1,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        validated.name,
        validated.description,
        validated.hasScripts ? 1 : 0,
        validated.fileCount,
        validated.totalBytes,
        validated.contentHash,
        diagnosticsJson,
        this.packBundle(validated.files),
        actorType,
        actorId,
        now,
      );
    return this.requireSkill(id);
  }

  private applySkillRevision(
    row: SkillRow,
    validated: ValidatedSkillBundle,
    enabled: boolean,
    actorType: 'console' | 'chat',
    actorId: string | null,
  ): SkillRow {
    const revision = row.revision + 1;
    const now = Date.now();
    const diagnosticsJson = JSON.stringify(validated.diagnostics);
    this.db
      .prepare(
        `UPDATE skills SET name=?,description=?,enabled=?,revision=?,has_scripts=?,file_count=?,total_bytes=?,content_hash=?,diagnostics_json=?,updated_at=? WHERE id=?`,
      )
      .run(
        validated.name,
        validated.description,
        enabled ? 1 : 0,
        revision,
        validated.hasScripts ? 1 : 0,
        validated.fileCount,
        validated.totalBytes,
        validated.contentHash,
        diagnosticsJson,
        now,
        row.id,
      );
    this.db
      .prepare(
        `INSERT INTO skill_revisions (skill_id,revision,name,description,has_scripts,file_count,total_bytes,content_hash,diagnostics_json,bundle_cipher,actor_type,actor_id,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        row.id,
        revision,
        validated.name,
        validated.description,
        validated.hasScripts ? 1 : 0,
        validated.fileCount,
        validated.totalBytes,
        validated.contentHash,
        diagnosticsJson,
        this.packBundle(validated.files),
        actorType,
        actorId,
        now,
      );
    this.pruneRevisions(row.id, revision);
    return this.requireSkill(row.id);
  }

  private notifyAffectedGlobal(skillId: string): void {
    const bindings = this.db.prepare('SELECT bot_id FROM bot_skill_bindings WHERE skill_id=?').all(skillId) as Array<{ bot_id: string }>;
    if (!bindings.length) this.host.change('', 'skill.updated');
    for (const binding of bindings) this.host.change(binding.bot_id, 'skill.updated');
  }

  // --- Global Skills ---

  listGlobal(): SkillSummary[] {
    const usage = this.globalUsageMap();
    const rows = this.db
      .prepare("SELECT * FROM skills WHERE scope='global' AND deleted_at IS NULL ORDER BY updated_at DESC,name,id")
      .all() as unknown as SkillRow[];
    return rows.map(row => this.summary(row, usage.get(row.id) ?? []));
  }

  getGlobal(skillId: string): SkillDetail {
    const row = this.requireSkill(skillId, 'global');
    return this.detail(row, this.globalUsageMap().get(row.id) ?? []);
  }

  createGlobal(input: unknown): SkillDetail {
    const body = isRecord(input) ? input : null;
    if (!body) throw new Error('技能配置必须为对象');
    const validated = validateSkillBundle(filesFromPayload(body, true));
    return this.host.transaction(() => {
      if (this.activeGlobalByName(validated.name)) {
        throw new Error(`全局技能库已存在同名技能「${validated.name}」`);
      }
      const row = this.insertSkill('global', null, validated, true, 'console', null);
      this.host.change('', 'skill.updated');
      return this.detail(row, []);
    });
  }

  createGlobalFromFiles(files: SkillFile[]): SkillDetail {
    return this.createGlobal({ files });
  }

  updateGlobal(skillId: string, expectedRevision: unknown, input: unknown): SkillDetail {
    const expected = validRevision(expectedRevision);
    const body = isRecord(input) ? input : null;
    if (!body) throw new Error('技能配置必须为对象');
    const validated = validateSkillBundle(filesFromPayload(body, true));
    return this.host.transaction(() => {
      const current = this.requireSkill(skillId, 'global');
      if (current.revision !== expected) throw new Error('技能配置版本冲突，请刷新后重试');
      if (this.activeGlobalByName(validated.name, current.id)) {
        throw new Error(`全局技能库已存在同名技能「${validated.name}」`);
      }
      const boundBots = this.db.prepare('SELECT bot_id FROM bot_skill_bindings WHERE skill_id=?').all(current.id) as Array<{
        bot_id: string;
      }>;
      if (validated.name !== current.name) {
        for (const { bot_id } of boundBots) {
          this.assertBotCanEnable(bot_id, validated.name, current.id, false);
        }
      }
      const updated = this.applySkillRevision(current, validated, true, 'console', null);
      this.notifyAffectedGlobal(updated.id);
      return this.detail(updated, boundBots.map(b => b.bot_id));
    });
  }

  rollbackGlobal(skillId: string, expectedRevision: unknown, targetRevision: unknown): SkillDetail {
    const expected = validRevision(expectedRevision);
    const target = validRevision(targetRevision);
    return this.host.transaction(() => {
      const current = this.requireSkill(skillId, 'global');
      if (current.revision !== expected) throw new Error('技能配置版本冲突，请刷新后重试');
      const revRow = this.db
        .prepare('SELECT * FROM skill_revisions WHERE skill_id=? AND revision=?')
        .get(current.id, target) as unknown as RevisionRow | undefined;
      if (!revRow) throw new Error('技能历史版本不存在');
      const files = this.unpackBundle(revRow.bundle_cipher);
      const validated = validateSkillBundle(files);
      if (this.activeGlobalByName(validated.name, current.id)) {
        throw new Error(`全局技能库已存在同名技能「${validated.name}」`);
      }
      const boundBots = this.db.prepare('SELECT bot_id FROM bot_skill_bindings WHERE skill_id=?').all(current.id) as Array<{
        bot_id: string;
      }>;
      if (validated.name !== current.name) {
        for (const { bot_id } of boundBots) {
          this.assertBotCanEnable(bot_id, validated.name, current.id, false);
        }
      }
      const updated = this.applySkillRevision(current, validated, true, 'console', null);
      this.notifyAffectedGlobal(updated.id);
      return this.detail(updated, boundBots.map(b => b.bot_id));
    });
  }

  deleteGlobal(skillId: string, expectedRevision: unknown): void {
    const expected = validRevision(expectedRevision);
    this.host.transaction(() => {
      const current = this.requireSkill(skillId, 'global');
      if (current.revision !== expected) throw new Error('技能配置版本冲突，请刷新后重试');
      const boundBots = this.db.prepare('SELECT bot_id FROM bot_skill_bindings WHERE skill_id=?').all(current.id) as Array<{
        bot_id: string;
      }>;
      this.db.prepare('DELETE FROM bot_skill_bindings WHERE skill_id=?').run(current.id);
      this.db.prepare('UPDATE skills SET deleted_at=?,updated_at=? WHERE id=?').run(Date.now(), Date.now(), current.id);
      if (!boundBots.length) this.host.change('', 'skill.updated');
      for (const { bot_id } of boundBots) this.host.change(bot_id, 'skill.updated');
    });
  }

  // --- Bot Instance Skills & Bindings ---

  botView(botId: string): BotSkillsView {
    const bot = this.host.requireBot(botId);
    const instanceRows = this.db
      .prepare("SELECT * FROM skills WHERE scope='instance' AND bot_id=? AND deleted_at IS NULL ORDER BY updated_at DESC,name,id")
      .all(botId) as unknown as SkillRow[];
    const globalRows = this.db
      .prepare("SELECT * FROM skills WHERE scope='global' AND deleted_at IS NULL ORDER BY name,id")
      .all() as unknown as SkillRow[];
    const boundIds = new Set(
      (this.db.prepare('SELECT skill_id FROM bot_skill_bindings WHERE bot_id=?').all(botId) as Array<{ skill_id: string }>).map(
        row => row.skill_id,
      ),
    );
    const usage = this.globalUsageMap();
    const enabledInstanceByName = new Map(instanceRows.filter(row => Boolean(row.enabled)).map(row => [row.name, row.id]));
    const manifest = this.workerManifest(botId);
    const syncRow = this.db.prepare('SELECT * FROM bot_skill_sync WHERE bot_id=?').get(botId) as unknown as SyncRow | undefined;

    const globalSkills: GlobalBotSkillView[] = globalRows.map(row => {
      const bound = boundIds.has(row.id);
      const conflictId = !bound ? enabledInstanceByName.get(row.name) : undefined;
      return {
        ...this.summary(row, usage.get(row.id) ?? []),
        bound,
        ...(conflictId ? { conflictWithInstanceSkillId: conflictId } : {}),
      };
    });

    return {
      botId,
      allowCommands: bot.config.allowCommands,
      skillCreatorOnly: bot.config.skillCreatorOnly !== false,
      maxEnabled: SKILL_LIMITS.maxEnabledPerBot,
      enabledCount: manifest.skills.length,
      sync: {
        desiredHash: manifest.snapshotHash,
        appliedHash: syncRow?.applied_hash ?? null,
        appliedCount: syncRow?.applied_count ?? 0,
        synced: (syncRow?.applied_hash ?? null) === manifest.snapshotHash,
        updatedAt: syncRow?.updated_at ?? null,
      },
      instanceSkills: instanceRows.map(row => this.summary(row)),
      globalSkills,
    };
  }

  getInstance(botId: string, skillId: string): SkillDetail {
    this.host.requireBot(botId);
    const row = this.requireSkill(skillId, 'instance', botId);
    return this.detail(row);
  }

  setGlobalBinding(botId: string, skillId: string, enabled: unknown): BotSkillsView {
    if (typeof enabled !== 'boolean') throw new Error('技能开关必须为布尔值');
    return this.host.transaction(() => {
      this.host.requireBot(botId);
      const skill = this.requireSkill(skillId, 'global');
      const existing = this.db.prepare('SELECT 1 FROM bot_skill_bindings WHERE bot_id=? AND skill_id=?').get(botId, skill.id);
      if (enabled) {
        if (!existing) {
          this.assertBotCanEnable(botId, skill.name, skill.id, true);
          this.db.prepare('INSERT INTO bot_skill_bindings(bot_id,skill_id,created_at) VALUES (?,?,?)').run(botId, skill.id, Date.now());
          this.host.change(botId, 'skill.updated');
        }
      } else if (existing) {
        this.db.prepare('DELETE FROM bot_skill_bindings WHERE bot_id=? AND skill_id=?').run(botId, skill.id);
        this.host.change(botId, 'skill.updated');
      }
      return this.botView(botId);
    });
  }

  createInstance(
    botId: string,
    input: unknown,
    actor: { type: 'console' | 'chat'; id: string | null } = { type: 'console', id: null },
  ): SkillDetail {
    return this.host.transaction(() => this.createInstanceInTx(botId, input, actor));
  }

  private createInstanceInTx(
    botId: string,
    input: unknown,
    actor: { type: 'console' | 'chat'; id: string | null } = { type: 'console', id: null },
  ): SkillDetail {
    const body = isRecord(input) ? input : null;
    if (!body) throw new Error('技能配置必须为对象');
    const enabled = body.enabled === undefined ? true : body.enabled;
    if (typeof enabled !== 'boolean') throw new Error('技能开关必须为布尔值');
    const validated = validateSkillBundle(filesFromPayload(body, true));
    const bot = this.host.requireBot(botId);
    if (actor.type === 'chat' && validated.hasScripts && !bot.config.allowCommands) {
      throw new Error('包含脚本的技能需要先启用实例的命令执行权限');
    }
    if (this.activeInstanceByName(botId, validated.name)) {
      throw new Error(`当前实例已存在同名技能「${validated.name}」`);
    }
    if (enabled) this.assertBotCanEnable(botId, validated.name, undefined, true);
    const row = this.insertSkill('instance', botId, validated, enabled, actor.type, actor.id);
    this.host.change(botId, 'skill.updated');
    return this.detail(row);
  }

  updateInstance(
    botId: string,
    skillId: string,
    expectedRevision: unknown,
    input: unknown,
    actor: { type: 'console' | 'chat'; id: string | null } = { type: 'console', id: null },
  ): SkillDetail {
    return this.host.transaction(() => this.updateInstanceInTx(botId, skillId, expectedRevision, input, actor));
  }

  private updateInstanceInTx(
    botId: string,
    skillId: string,
    expectedRevision: unknown,
    input: unknown,
    actor: { type: 'console' | 'chat'; id: string | null } = { type: 'console', id: null },
  ): SkillDetail {
    const expected = validRevision(expectedRevision);
    const body = isRecord(input) ? input : null;
    if (!body) throw new Error('技能配置必须为对象');
    const bot = this.host.requireBot(botId);
    const current = this.requireSkill(skillId, 'instance', botId);
    if (current.revision !== expected) throw new Error('技能配置版本冲突，请刷新后重试');

    const enabled = body.enabled === undefined ? Boolean(current.enabled) : body.enabled;
    if (typeof enabled !== 'boolean') throw new Error('技能开关必须为布尔值');

    let candidateFiles: SkillFile[];
    const hasFileUpdate =
      body.files !== undefined ||
      body.skillMd !== undefined ||
      body.upsertFiles !== undefined ||
      body.deleteFiles !== undefined;

    const currentRev = this.db
      .prepare('SELECT bundle_cipher FROM skill_revisions WHERE skill_id=? AND revision=?')
      .get(current.id, current.revision) as { bundle_cipher: string };
    const existingFiles = this.unpackBundle(currentRev.bundle_cipher).map(file => ({
      path: file.path,
      encoding: file.encoding,
      content: file.content,
    }));

    if (!hasFileUpdate) {
      candidateFiles = existingFiles;
    } else if (Array.isArray(body.files)) {
      candidateFiles = body.files as SkillFile[];
    } else {
      const fileMap = new Map<string, SkillFile>(existingFiles.map(file => [file.path, file]));
      if (Array.isArray(body.deleteFiles)) {
        for (const rawPath of body.deleteFiles) {
          const p = normalizeSkillPath(String(rawPath));
          if (p === 'SKILL.md') throw new Error('不能删除根目录 SKILL.md');
          fileMap.delete(p);
        }
      }
      if (typeof body.skillMd === 'string') {
        fileMap.set('SKILL.md', { path: 'SKILL.md', encoding: 'utf8', content: body.skillMd });
      }
      if (Array.isArray(body.upsertFiles)) {
        for (const file of body.upsertFiles as SkillFile[]) {
          if (!isRecord(file)) throw new Error('技能文件条目无效');
          const p = normalizeSkillPath(file.path);
          fileMap.set(p, { ...file, path: p });
        }
      }
      candidateFiles = [...fileMap.values()];
    }

    const validated = validateSkillBundle(candidateFiles);
    if (actor.type === 'chat' && (hasFileUpdate || (enabled && !current.enabled)) && validated.hasScripts && !bot.config.allowCommands) {
      throw new Error('包含脚本的技能需要先启用实例的命令执行权限');
    }
    if (this.activeInstanceByName(botId, validated.name, current.id)) {
      throw new Error(`当前实例已存在同名技能「${validated.name}」`);
    }
    if (enabled) this.assertBotCanEnable(botId, validated.name, current.id, !current.enabled);

    const updated = this.applySkillRevision(current, validated, enabled, actor.type, actor.id);
    this.host.change(botId, 'skill.updated');
    return this.detail(updated);
  }

  rollbackInstance(botId: string, skillId: string, expectedRevision: unknown, targetRevision: unknown): SkillDetail {
    const expected = validRevision(expectedRevision);
    const target = validRevision(targetRevision);
    return this.host.transaction(() => {
      this.host.requireBot(botId);
      const current = this.requireSkill(skillId, 'instance', botId);
      if (current.revision !== expected) throw new Error('技能配置版本冲突，请刷新后重试');
      const revRow = this.db
        .prepare('SELECT * FROM skill_revisions WHERE skill_id=? AND revision=?')
        .get(current.id, target) as unknown as RevisionRow | undefined;
      if (!revRow) throw new Error('技能历史版本不存在');
      const validated = validateSkillBundle(this.unpackBundle(revRow.bundle_cipher));
      if (this.activeInstanceByName(botId, validated.name, current.id)) {
        throw new Error(`当前实例已存在同名技能「${validated.name}」`);
      }
      if (current.enabled) this.assertBotCanEnable(botId, validated.name, current.id, false);
      const updated = this.applySkillRevision(current, validated, Boolean(current.enabled), 'console', null);
      this.host.change(botId, 'skill.updated');
      return this.detail(updated);
    });
  }

  deleteInstance(botId: string, skillId: string, expectedRevision: unknown): SkillSummary {
    return this.host.transaction(() => this.deleteInstanceInTx(botId, skillId, expectedRevision));
  }

  private deleteInstanceInTx(botId: string, skillId: string, expectedRevision: unknown): SkillSummary {
    const expected = validRevision(expectedRevision);
    this.host.requireBot(botId);
    const current = this.requireSkill(skillId, 'instance', botId);
    if (current.revision !== expected) throw new Error('技能配置版本冲突，请刷新后重试');
    const now = Date.now();
    this.db.prepare('UPDATE skills SET deleted_at=?,updated_at=? WHERE id=?').run(now, now, current.id);
    this.host.change(botId, 'skill.updated');
    return this.summary({ ...current, updated_at: now, deleted_at: now });
  }

  promoteInstanceToGlobal(botId: string, skillId: string): SkillDetail {
    return this.host.transaction(() => {
      this.host.requireBot(botId);
      const source = this.requireSkill(skillId, 'instance', botId);
      const rev = this.db
        .prepare('SELECT bundle_cipher FROM skill_revisions WHERE skill_id=? AND revision=?')
        .get(source.id, source.revision) as { bundle_cipher: string };
      const validated = validateSkillBundle(this.unpackBundle(rev.bundle_cipher));
      if (this.activeGlobalByName(validated.name)) {
        throw new Error(`全局技能库已存在同名技能「${validated.name}」`);
      }
      const created = this.insertSkill('global', null, validated, true, 'console', null);
      this.host.change('', 'skill.updated');
      return this.detail(created, []);
    });
  }

  // --- Worker Snapshot Sync ---

  private enabledRowsForWorker(botId: string): SkillRow[] {
    this.host.requireBot(botId);
    return [...this.boundGlobalSkills(botId), ...this.enabledInstanceSkills(botId)].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1,
    );
  }

  workerManifest(botId: string): WorkerSkillManifest {
    const skills: WorkerSkillManifestItem[] = this.enabledRowsForWorker(botId).map(row => ({
      id: row.id,
      scope: row.scope,
      name: row.name,
      revision: row.revision,
      contentHash: row.content_hash,
      hasScripts: Boolean(row.has_scripts),
    }));
    return {
      snapshotHash: computeSnapshotHash(skills),
      skills,
    };
  }

  workerBundle(botId: string): WorkerSkillBundle {
    const rows = this.enabledRowsForWorker(botId);
    const items = rows.map(row => {
      const rev = this.db
        .prepare('SELECT bundle_cipher FROM skill_revisions WHERE skill_id=? AND revision=?')
        .get(row.id, row.revision) as { bundle_cipher: string };
      const files = this.unpackBundle(rev.bundle_cipher).map(file => ({
        path: file.path,
        encoding: file.encoding,
        content: file.content,
      }));
      return {
        id: row.id,
        scope: row.scope,
        name: row.name,
        revision: row.revision,
        contentHash: row.content_hash,
        hasScripts: Boolean(row.has_scripts),
        files,
      };
    });
    return {
      snapshotHash: computeSnapshotHash(items),
      skills: items,
    };
  }

  markApplied(botId: string, input: unknown): { ok: true } {
    if (!isRecord(input) || typeof input.snapshotHash !== 'string' || !input.snapshotHash || input.snapshotHash.length > 128) {
      throw new Error('技能同步状态无效');
    }
    const snapshotHash = input.snapshotHash;
    if (!Number.isSafeInteger(input.count) || (input.count as number) < 0 || (input.count as number) > SKILL_LIMITS.maxEnabledPerBot) {
      throw new Error('技能同步数量无效');
    }
    const count = input.count as number;
    return this.host.transaction(() => {
      this.host.requireBot(botId);
      const current = this.db.prepare('SELECT applied_hash,applied_count FROM bot_skill_sync WHERE bot_id=?').get(botId) as
        | { applied_hash: string | null; applied_count: number }
        | undefined;
      if (current?.applied_hash !== snapshotHash || current?.applied_count !== count) {
        this.db
          .prepare(
            'INSERT INTO bot_skill_sync(bot_id,applied_hash,applied_count,updated_at) VALUES (?,?,?,?) ON CONFLICT(bot_id) DO UPDATE SET applied_hash=excluded.applied_hash,applied_count=excluded.applied_count,updated_at=excluded.updated_at',
          )
          .run(botId, snapshotHash, count, Date.now());
        this.host.change(botId, 'skill.applied');
      }
      return { ok: true as const };
    });
  }

  // --- Chat Tool Execution ---

  manage(botId: string, operationId: unknown, request: unknown, actorId: unknown): unknown {
    const op = validId(operationId, '技能操作标识');
    if (typeof actorId !== 'string' || !/^[1-9]\d{0,30}$/.test(actorId)) {
      throw new Error('技能创建者无效');
    }
    if (
      !isRecord(request) ||
      !['list', 'create', 'update', 'delete'].includes(String(request.operation)) ||
      typeof request.sourceMessageId !== 'string' ||
      !request.sourceMessageId
    ) {
      throw new Error('技能操作无效');
    }
    const input = request as unknown as SkillToolRequest;
    const hash = createHash('sha256').update(JSON.stringify({ request, actorId })).digest('hex');

    return this.host.transaction(() => {
      const bot = this.host.requireBot(botId);
      const creatorOnly = bot.config.skillCreatorOnly !== false;
      const receipt = this.db
        .prepare('SELECT request_hash,result_cipher FROM skill_receipts WHERE bot_id=? AND operation_id=?')
        .get(botId, op) as { request_hash: string; result_cipher: string } | undefined;
      if (receipt) {
        if (receipt.request_hash !== hash) throw new Error('技能操作标识已用于不同请求');
        const cached = this.host.decrypt(receipt.result_cipher) as Record<string, unknown>;
        if (input.operation !== 'list') {
          return { ...cached, snapshot: this.workerBundle(botId) };
        }
        return cached;
      }

      let storedResult: Record<string, unknown>;
      if (input.operation === 'list') {
        const view = this.botView(botId);
        const detailFiles = (id: string, rev: number) => {
          const row = this.db
            .prepare('SELECT bundle_cipher FROM skill_revisions WHERE skill_id=? AND revision=?')
            .get(id, rev) as { bundle_cipher: string } | undefined;
          return row ? this.unpackBundle(row.bundle_cipher).map(f => f.path) : [];
        };
        storedResult = {
          skillCreatorOnly: creatorOnly,
          allowCommands: bot.config.allowCommands,
          enabledGlobal: view.globalSkills
            .filter(item => item.bound)
            .map(item => ({
              id: item.id,
              name: item.name,
              description: item.description,
              revision: item.revision,
              hasScripts: item.hasScripts,
              editable: false,
              files: detailFiles(item.id, item.revision),
            })),
          instanceSkills: view.instanceSkills.map(item => ({
            id: item.id,
            name: item.name,
            description: item.description,
            enabled: item.enabled,
            revision: item.revision,
            creatorId: item.creatorId,
            hasScripts: item.hasScripts,
            editable: !creatorOnly || item.creatorId === actorId,
            files: detailFiles(item.id, item.revision),
          })),
        };
      } else if (input.operation === 'create') {
        const created = this.createInstanceInTx(botId, input, { type: 'chat', id: actorId });
        storedResult = { result: { created: true, skill: created } };
      } else {
        const targetId = validId(input.skillId);
        const existing = this.db.prepare('SELECT * FROM skills WHERE id=? AND deleted_at IS NULL').get(targetId) as unknown as SkillRow | undefined;
        if (!existing) throw new Error('技能不存在');
        if (existing.scope !== 'instance' || existing.bot_id !== botId) {
          throw new Error('技能为只读全局技能或不属于当前实例，无法通过聊天修改或删除');
        }
        if (creatorOnly && existing.creator_id !== actorId) {
          throw new Error('技能只允许创建者修改或删除，请通过控制台管理其他技能');
        }
        if (input.operation === 'update') {
          const updated = this.updateInstanceInTx(botId, existing.id, input.expectedRevision, input, { type: 'chat', id: actorId });
          storedResult = { result: { updated: true, skill: updated } };
        } else {
          const deleted = this.deleteInstanceInTx(botId, existing.id, input.expectedRevision);
          storedResult = { result: { deleted: true, skillId: deleted.id, name: deleted.name, revision: deleted.revision } };
        }
      }

      this.db
        .prepare('INSERT INTO skill_receipts(bot_id,operation_id,request_hash,result_cipher,created_at) VALUES (?,?,?,?,?)')
        .run(botId, op, hash, this.host.encrypt(storedResult), Date.now());

      return input.operation === 'list' ? storedResult : { ...storedResult, snapshot: this.workerBundle(botId) };
    });
  }
}
