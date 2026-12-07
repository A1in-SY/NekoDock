import { basename } from 'node:path';
import { getCurrentSystemPrompt, getCurrentTools, type AssistantMessage, type TranscriptContext } from '@earendil-works/pi-ai';
import { convertToLlm, type Skill } from '@earendil-works/pi-coding-agent';
import type { ContextSnapshot, InspectedMessage, PromptPreview, PromptSection } from './context-inspector-contract.js';
import { boundContextSnapshot, sanitizeInspection } from './context-inspector.js';
import type { PiStart } from './pi-protocol.js';
import { parseEnvelope } from './pi-context.js';
import { estimateMemoryTokens } from './memory-search.js';

function summaryPrefix(message: Parameters<typeof convertToLlm>[0][number], fallback: string): string {
  const [converted] = convertToLlm([message]);
  const text = converted && typeof converted.content !== 'string'
    ? converted.content.find(part => part.type === 'text')?.text
    : typeof converted?.content === 'string' ? converted.content : undefined;
  const idx = text?.indexOf('__SUMMARY_MARKER__') ?? -1;
  return idx > 0 ? text!.slice(0, idx) : fallback;
}

const COMPACTION_SUMMARY_PREFIX = summaryPrefix(
  { role: 'compactionSummary', summary: '__SUMMARY_MARKER__', tokensBefore: 0, timestamp: 0 },
  'The conversation history before this point was compacted into the following summary:\n\n<summary>\n',
);
const BRANCH_SUMMARY_PREFIX = summaryPrefix(
  { role: 'branchSummary', summary: '__SUMMARY_MARKER__', fromId: '0', timestamp: 0 },
  'The following is a summary of a branch that this conversation came back from:\n\n<summary>\n',
);

const estimate = (text: string) => Math.ceil(text.length / 3);
const serialize = (value: unknown) => JSON.stringify(value) ?? '';
const escapeXml = (value: string) => value
  .replace(/&/gu, '&amp;')
  .replace(/</gu, '&lt;')
  .replace(/>/gu, '&gt;')
  .replace(/"/gu, '&quot;')
  .replace(/'/gu, '&apos;');

export interface PromptSectionParts {
  baseInstructions?: string;
  persona?: string;
  stickerDirectory?: string;
  operationLabel?: string;
}

/** Partition the final prompt without altering its text or discarding SDK additions. */
export function inspectionSections(system: string, base: string, persona: string, parts?: PromptSectionParts): PromptSection[] {
  const sections: PromptSection[] = [];
  const push = (id: string, label: string, text: string) => {
    if (!text) return;
    if (!text.trim() && sections.length) {
      const previous = sections.at(-1)!;
      previous.text += text;
      previous.characters = previous.text.length;
      previous.estimatedTokens = estimate(previous.text);
      return;
    }
    sections.push({ id, label, text, characters: text.length, estimatedTokens: estimate(text) });
  };
  let rest = system;
  const consumeSegment = (target: string | undefined, id: string, label: string, prefixLabel = '运行指令', prefixId = 'runtime') => {
    if (!target) return;
    const index = rest.indexOf(target);
    if (index < 0) return;
    push(prefixId, prefixLabel, rest.slice(0, index));
    push(id, label, target);
    rest = rest.slice(index + target.length);
  };

  if (parts?.operationLabel) {
    const skills = /<available_skills>[\s\S]*?<\/available_skills>|<skills>[\s\S]*?<\/skills>/u.exec(rest);
    if (skills) {
      push('operation_instructions', parts.operationLabel, rest.slice(0, skills.index));
      push('skills_catalog', '技能目录', skills[0]);
      push('runtime_suffix', '运行指令', rest.slice(skills.index + skills[0].length));
    } else {
      push('operation_instructions', parts.operationLabel, rest);
    }
    return sections;
  }

  const effectiveBase = parts?.baseInstructions ?? base;
  const effectivePersona = parts?.persona ?? persona;
  if (effectiveBase && rest.startsWith(effectiveBase)) {
    push('base_instructions', '基础指令', effectiveBase);
    rest = rest.slice(effectiveBase.length);
  }
  consumeSegment(effectivePersona, 'persona', '实例人格', '运行指令', 'runtime_prefix');
  consumeSegment(parts?.stickerDirectory, 'stickers_catalog', '表情包目录', '运行指令', 'runtime');

  const skills = /<available_skills>[\s\S]*?<\/available_skills>|<skills>[\s\S]*?<\/skills>/u.exec(rest);
  if (skills) {
    push('runtime', '运行指令', rest.slice(0, skills.index));
    push('skills_catalog', '技能目录', skills[0]);
    push('runtime_suffix', '运行指令', rest.slice(skills.index + skills[0].length));
  } else {
    push(sections.length ? 'runtime' : 'operation_instructions', '运行指令', rest);
  }
  return sections;
}

function envelopeImageAssets(input: Record<string, unknown> | undefined): Array<{ path?: string; mediaId?: string }> {
  if (!input) return [];
  const rawMessages = Array.isArray(input.messages) ? input.messages : [];
  const seen = new Set<string>();
  const result: Array<{ path?: string; mediaId?: string }> = [];
  for (const raw of rawMessages) {
    if (!raw || typeof raw !== 'object') continue;
    const message = raw as Record<string, unknown>;
    const assets = Array.isArray(message.assets) ? message.assets : [];
    const images = Array.isArray(message.images) ? message.images : [];
    for (const img of [...assets, ...images]) {
      if (!img || typeof img !== 'object') continue;
      const entry = img as Record<string, unknown>;
      if ('type' in entry && entry.type !== 'image') continue;
      if (entry.modelInput === false) continue;
      if (typeof entry.path === 'string' && (!entry.status || entry.status === 'ready') && !seen.has(entry.path)) {
        seen.add(entry.path);
        const mediaId = typeof entry.attachmentId === 'string' ? entry.attachmentId
          : typeof entry.id === 'string' ? entry.id : undefined;
        result.push({ path: entry.path, ...(mediaId ? { mediaId } : {}) });
      }
    }
  }
  return result;
}

export interface InspectedRequest {
  payload(value: unknown): void;
  firstEvent(): void;
  finish(status: ContextSnapshot['status'], message?: AssistantMessage): void;
}

/** Observations stay outside Agent state and the persisted session. */
export class PiInspection {
  private index: number;
  private readonly loaded = new Map<string, Set<string>>();
  constructor(private readonly start: PiStart, private readonly skills: Skill[],
    private readonly send: (snapshot: ContextSnapshot) => void, private readonly warn: () => void) {
    this.index = start.inspection?.requestIndexOffset ?? 0;
  }

  loadedSkill(name: string, path: string): void {
    const files = this.loaded.get(name) ?? new Set<string>(); files.add(path); this.loaded.set(name, files);
  }

  private prompt(context: TranscriptContext, operation?: ContextSnapshot['operation']) {
    const systemPrompt = getCurrentSystemPrompt(context.messages);
    const persona = this.start.config.persona;
    const parts: PromptSectionParts | undefined = operation === 'compact'
      ? { operationLabel: '上下文压缩指令' }
      : this.start.inspection?.promptParts;
    const base = persona && this.start.system.endsWith(persona)
      ? this.start.system.slice(0, -persona.length).replace(/\n\n$/u, '') : this.start.system;
    const tools = getCurrentTools(context.messages).map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
    const hash = this.start.config.skillsDir ? basename(this.start.config.skillsDir) : undefined;
    return {
      systemPrompt,
      sections: inspectionSections(systemPrompt, base, persona, parts),
      tools,
      skills: this.skills
        .filter(skill => !skill.disableModelInvocation && (systemPrompt.includes(skill.filePath) || systemPrompt.includes(escapeXml(skill.filePath))))
        .map(skill => ({
          name: skill.name,
          description: skill.description,
          filePath: skill.filePath,
          ...(hash ? { snapshotHash: hash } : {}),
          loaded: this.loaded.has(skill.name),
          loadedFiles: [...(this.loaded.get(skill.name) ?? [])],
        })),
      ...(hash ? { currentSnapshotHash: hash } : {}),
    };
  }

  preview(context: TranscriptContext, thinkingLevel: string): PromptPreview {
    const prompt = this.prompt(context), config = this.start.config;
    return sanitizeInspection({
      schemaVersion: 1,
      configRevision: this.start.inspection?.configRevision ?? 0,
      generatedAt: Date.now(),
      model: config.model,
      api: config.api,
      thinkingLevel,
      supportsImages: config.supportsImages,
      contextWindow: config.contextWindow,
      estimatedTokens: estimate(prompt.systemPrompt + serialize(prompt.tools)),
      ...prompt,
      permissions: {
        allowCommands: config.allowCommands,
        allowFileWrites: config.allowFileWrites,
        taskManagement: !!this.start.taskManagement,
        skillManagement: !!this.start.skillManagement,
        memoryRead: !!this.start.memoryRead,
        webSearch: !!config.webSearch && config.webSearch.provider !== 'none',
        reactionEnabled: !!this.start.reactionEnabled,
        stickerEnabled: !!config.stickerEnabled,
        stickerCollectEnabled: !!this.start.stickerCollection,
      },
    } satisfies PromptPreview, this.start.inspection?.secrets ?? []);
  }

  request(context: TranscriptContext, thinkingLevel: string, operation?: ContextSnapshot['operation']): InspectedRequest {
    const startedAt = Date.now(), index = ++this.index;
    const effectiveOperation: ContextSnapshot['operation'] = operation
      ?? (this.start.operation === 'scheduled' || this.start.operation === 'memory' || this.start.operation === 'compact' ? this.start.operation : 'run');
    let firstEventMs: number | undefined, payload: unknown, finished = false;
    // A detached copy is required: SDK messages can gain tool results after this request.
    let snapshot: ContextSnapshot | undefined;
    try {
      const secrets = this.start.inspection?.secrets ?? [];
      const prompt = this.prompt(context, effectiveOperation);
      const modelMessages = context.messages.filter(message => message.role !== 'system');
      const currentUserIndex = modelMessages.findLastIndex(message => message.role === 'user');
      let originalInput: Record<string, unknown> | undefined;
      try { originalInput = JSON.parse(this.start.prompt) as Record<string, unknown>; } catch { /* Operation inputs may be plain text. */ }
      const originalInputKey = originalInput ? serialize({ ...originalInput, contextBatch: undefined, recalledMemory: undefined }) : undefined;
      const contextAssets = this.start.context
        ? [...this.start.context.submission.messages, ...this.start.context.submission.references, ...this.start.context.submission.revisions.map(item => item.message)]
          .flatMap(item => item.assets ?? [])
        : [];
      let rawInjectedMemory: unknown;

      const messages: InspectedMessage[] = modelMessages.map((message, messageIdx) => {
        const isUser = message.role === 'user';
        const body = typeof message.content === 'string'
          ? message.content
          : message.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
        let input: Record<string, unknown> | undefined;
        if (isUser) {
          try { input = parseEnvelope(body) as Record<string, unknown> | undefined; } catch { /* Most messages are plain text. */ }
        }
        const rawEnvelopeMemory = isUser ? (input?.recalledMemory as { data?: unknown } | undefined)?.data : undefined;
        if (rawEnvelopeMemory !== undefined) rawInjectedMemory = rawEnvelopeMemory;

        const content = sanitizeInspection(message.content, secrets);
        if (Array.isArray(content) && Array.isArray(message.content)) {
          const envelopeImages = isUser ? envelopeImageAssets(input) : [];
          let imageOrdinal = 0;
          for (const [partIndex, original] of message.content.entries()) {
            if (original.type !== 'image') continue;
            const currentOrdinal = imageOrdinal++;
            const placeholder = content[partIndex];
            if (!placeholder || typeof placeholder !== 'object') continue;
            const reference = Object.entries(this.start.context?.imageData ?? {}).find(([, image]) => image.data === original.data)?.[0];
            if (reference) {
              const asset = contextAssets.find(item => item.path === reference);
              Object.assign(placeholder, { path: reference, ...(asset ? { mediaId: asset.id } : {}) });
            } else if (envelopeImages[currentOrdinal]?.path) {
              const fallback = envelopeImages[currentOrdinal]!;
              Object.assign(placeholder, { path: fallback.path, ...(fallback.mediaId ? { mediaId: fallback.mediaId } : {}) });
            }
          }
        }

        const targets = isUser && Array.isArray(input?.replyTargetMessageIds)
          ? input.replyTargetMessageIds.filter((id): id is string => typeof id === 'string') : [];
        const isCompactionSummary = isUser && (
          body.startsWith(COMPACTION_SUMMARY_PREFIX)
          || body.startsWith(BRANCH_SUMMARY_PREFIX)
          || /^(?:<summary>|\[.*(?:summary|compaction))/u.test(body)
        );
        const isNewInput = isUser && !isCompactionSummary && (
          effectiveOperation === 'compact'
            ? messageIdx === currentUserIndex
            : messageIdx === currentUserIndex || body === this.start.prompt
              || (!!input && !!originalInputKey && serialize({ ...input, contextBatch: undefined, recalledMemory: undefined }) === originalInputKey)
        );
        const source: InspectedMessage['source'] = isUser && input?.recalledMemory
          ? 'temporary_memory'
          : isCompactionSummary
            ? 'compaction'
            : isNewInput
              ? 'new_input'
              : 'history';
        return {
          index: messageIdx + 1,
          role: message.role,
          timestamp: message.timestamp,
          content,
          estimatedTokens: estimate(serialize(content)),
          source,
          isNewInput,
          ...(message.role === 'toolResult' ? { toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError } : {}),
          ...(targets.length ? { replyTargetMessageIds: targets } : {}),
        };
      });

      const estimatedTokens = estimate(prompt.systemPrompt + serialize(prompt.tools)) + messages.reduce((sum, message) => sum + message.estimatedTokens, 0);
      const allowMemory = effectiveOperation === 'run' && !this.start.reactionOnly;
      const memory = allowMemory && this.start.inspection?.memory ? structuredClone(this.start.inspection.memory) : undefined;
      if (memory) {
        const actual = rawInjectedMemory as { coreProfiles?: unknown[]; items?: unknown[] } | undefined;
        const matches = (candidate: unknown, included: unknown[]) => included.some(item => {
          if (!candidate || !item || typeof candidate !== 'object' || typeof item !== 'object') return serialize(candidate) === serialize(item);
          const detail = candidate as Record<string, unknown>, entry = item as Record<string, unknown>;
          return ['scope', 'subjectUserId', 'kind', 'topic', 'content'].every(key => detail[key] === entry[key]);
        });
        let omitted = 0;
        for (const [key, entries] of [['core', actual?.coreProfiles ?? []], ['detail', actual?.items ?? []]] as const) {
          if (!Array.isArray(memory[key])) continue;
          const before = memory[key] as unknown[];
          memory[key] = before.filter(item => matches(item, entries));
          omitted += before.length - (memory[key] as unknown[]).length;
        }
        memory.omittedByBudget = (typeof memory.omittedByBudget === 'number' ? memory.omittedByBudget : 0) + omitted;
        memory.estimatedTokens = actual ? estimateMemoryTokens(serialize(actual)) : 0;
      }
      const memoryField = allowMemory && (memory || rawInjectedMemory !== undefined)
        ? { memory: { ...memory, ...(rawInjectedMemory !== undefined ? { injected: rawInjectedMemory } : {}) } }
        : {};
      snapshot = sanitizeInspection({
        schemaVersion: 1,
        operation: effectiveOperation,
        runId: this.start.inspection?.runId ?? 'unknown',
        requestIndex: index,
        configRevision: this.start.inspection?.configRevision ?? 0,
        model: this.start.config.model,
        api: this.start.config.api,
        thinkingLevel,
        supportsImages: this.start.config.supportsImages,
        startedAt,
        durationMs: 0,
        status: 'completed',
        contextWindow: this.start.config.contextWindow,
        estimatedTokens,
        contextOccupancy: estimatedTokens / Math.max(1, this.start.config.contextWindow),
        ...prompt,
        messages,
        ...memoryField,
      } satisfies ContextSnapshot, secrets);
    } catch { this.warn(); }
    return {
      payload: value => {
        try {
          payload = sanitizeInspection(value, this.start.inspection?.secrets ?? []);
          if (payload && typeof payload === 'object' && snapshot) {
            const request = payload as Record<string, unknown>, reasoning = request.reasoning as { effort?: unknown } | undefined;
            const actual = typeof reasoning?.effort === 'string' ? reasoning.effort : typeof request.reasoning_effort === 'string' ? request.reasoning_effort : undefined;
            if (actual) snapshot.thinkingLevel = actual;
          }
        } catch { this.warn(); }
      },
      firstEvent: () => { firstEventMs ??= Date.now() - startedAt; },
      finish: (status, message) => {
        if (finished) return; finished = true;
        if (!snapshot) return;
        try {
          const usage = message?.usage;
          const inputTokens = usage ? usage.input + usage.cacheRead + usage.cacheWrite : undefined;
          const knownUsage = usage !== undefined && (inputTokens! + usage.output) > 0;
          this.send(boundContextSnapshot({
            ...snapshot,
            status,
            durationMs: Date.now() - startedAt,
            ...(firstEventMs === undefined ? {} : { firstEventMs }),
            ...(payload === undefined ? {} : { providerPayload: payload }),
            ...(knownUsage ? {
              inputTokens,
              cachedInputTokens: usage.cacheRead,
              outputTokens: usage.output,
              totalTokens: inputTokens! + usage.output,
              cacheHitRate: inputTokens ? usage.cacheRead / inputTokens : 0,
            } : {}),
          }));
        } catch { this.warn(); }
      },
    };
  }
}
