export type SkillScope = 'global' | 'instance';
export type SkillFileEncoding = 'utf8' | 'base64';

export interface SkillFile {
  path: string;
  content: string;
  encoding?: SkillFileEncoding;
}

export interface NormalizedSkillFile {
  path: string;
  encoding: SkillFileEncoding;
  content: string;
  size: number;
  sha256: string;
}

export interface SkillFileSummary {
  path: string;
  size: number;
  encoding: SkillFileEncoding;
  sha256: string;
}

export interface SkillDiagnostic {
  type: 'warning' | 'error';
  message: string;
  path?: string;
}

export interface SkillRevisionSummary {
  revision: number;
  name: string;
  description: string;
  hasScripts: boolean;
  fileCount: number;
  totalBytes: number;
  contentHash: string;
  actorType: 'console' | 'chat';
  actorId: string | null;
  createdAt: number;
}

export interface SkillSummary {
  id: string;
  scope: SkillScope;
  botId: string | null;
  name: string;
  description: string;
  enabled: boolean;
  revision: number;
  creatorId: string | null;
  hasScripts: boolean;
  fileCount: number;
  totalBytes: number;
  contentHash: string;
  diagnostics: SkillDiagnostic[];
  createdAt: number;
  updatedAt: number;
  usedByBotIds?: string[];
}

export interface SkillDetail extends SkillSummary {
  files: Array<SkillFileSummary & { content?: string }>;
  revisions: SkillRevisionSummary[];
}

export interface GlobalBotSkillView extends SkillSummary {
  bound: boolean;
  conflictWithInstanceSkillId?: string;
}

export interface BotSkillsView {
  botId: string;
  allowCommands: boolean;
  skillCreatorOnly: boolean;
  maxEnabled: number;
  enabledCount: number;
  sync: {
    desiredHash: string;
    appliedHash: string | null;
    appliedCount: number;
    synced: boolean;
    updatedAt: number | null;
  };
  instanceSkills: SkillSummary[];
  globalSkills: GlobalBotSkillView[];
}

export interface WorkerSkillManifestItem {
  id: string;
  scope: SkillScope;
  name: string;
  revision: number;
  contentHash: string;
  hasScripts: boolean;
}

export interface WorkerSkillBundleItem extends WorkerSkillManifestItem {
  files: Array<{ path: string; encoding: SkillFileEncoding; content: string }>;
}

export interface WorkerSkillManifest {
  snapshotHash: string;
  skills: WorkerSkillManifestItem[];
}

export interface WorkerSkillBundle {
  snapshotHash: string;
  skills: WorkerSkillBundleItem[];
}

export type SkillToolRequest =
  | { operation: 'list'; sourceMessageId: string }
  | { operation: 'create'; sourceMessageId: string; skillMd?: string; files?: SkillFile[]; sourceDir?: string; enabled?: boolean }
  | {
      operation: 'update';
      sourceMessageId: string;
      skillId: string;
      expectedRevision: number;
      skillMd?: string;
      files?: SkillFile[];
      upsertFiles?: SkillFile[];
      deleteFiles?: string[];
      sourceDir?: string;
      enabled?: boolean;
    }
  | { operation: 'delete'; sourceMessageId: string; skillId: string; expectedRevision: number };

export interface SkillTools {
  manage(request: SkillToolRequest, operationId: string, signal?: AbortSignal): Promise<unknown>;
}

export const SKILL_LIMITS = {
  maxFiles: 50,
  maxFileBytes: 512 * 1024,
  maxTotalBytes: 2 * 1024 * 1024,
  maxZipBytes: 4 * 1024 * 1024,
  maxRawZipEntries: 200,
  maxEnabledPerBot: 30,
  maxRevisionsKept: 30,
  maxNameLength: 64,
  maxDescriptionLength: 1024,
} as const;
