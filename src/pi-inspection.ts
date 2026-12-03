import { basename } from 'node:path';
import { getCurrentSystemPrompt, getCurrentTools, type AssistantMessage, type TranscriptContext } from '@earendil-works/pi-ai';
import type { Skill } from '@earendil-works/pi-coding-agent';
import type { ContextSnapshot, InspectedMessage, PromptPreview, PromptSection } from './context-inspector-contract.js';
import { boundContextSnapshot, sanitizeInspection } from './context-inspector.js';
import type { PiStart } from './pi-protocol.js';
import { parseEnvelope } from './pi-context.js';
import { estimateMemoryTokens } from './memory-search.js';

const estimate = (text: string) => Math.ceil(text.length / 3);
const serialize = (value: unknown) => JSON.stringify(value) ?? '';

/** Partition the final prompt without altering its text or discarding SDK additions. */
export function inspectionSections(system: string, base: string, persona: string): PromptSection[] {
  const sections: PromptSection[] = [];
  const add = (id: string, label: string, text: string) => {
    if (text) sections.push({ id, label, text, characters: text.length, estimatedTokens: estimate(text) });
  };
  let rest = system;
  if (base && rest.startsWith(base)) { add('base_instructions', '基础指令', base); rest = rest.slice(base.length); }
  if (persona) {
    const index = rest.indexOf(persona);
    if (index >= 0) {
      add('runtime_prefix', '运行指令', rest.slice(0, index));
      add('persona', '实例人格', persona); rest = rest.slice(index + persona.length);
    }
  }
  const skills = /<available_skills>[\s\S]*?<\/available_skills>|<skills>[\s\S]*?<\/skills>/u.exec(rest);
  if (skills) {
    add('runtime', '运行指令', rest.slice(0, skills.index));
    add('skills_catalog', '技能目录', skills[0]);
    add('runtime_suffix', '运行指令', rest.slice(skills.index + skills[0].length));
  } else add(sections.length ? 'runtime' : 'operation_instructions', '运行指令', rest);
  return sections;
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

  private prompt(context: TranscriptContext) {
    const systemPrompt = getCurrentSystemPrompt(context.messages);
    const persona = this.start.config.persona;
    const base = persona && this.start.system.endsWith(persona)
      ? this.start.system.slice(0, -persona.length).replace(/\n\n$/u, '') : this.start.system;
    const tools = getCurrentTools(context.messages).map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
    const hash = this.start.config.skillsDir ? basename(this.start.config.skillsDir) : undefined;
    return { systemPrompt, sections: inspectionSections(systemPrompt, base, persona), tools,
      skills: this.skills.filter(skill => !skill.disableModelInvocation && systemPrompt.includes(skill.filePath)).map(skill => ({ name: skill.name, description: skill.description,
        filePath: skill.filePath, ...(hash ? { snapshotHash: hash } : {}), loaded: this.loaded.has(skill.name), loadedFiles: [...(this.loaded.get(skill.name) ?? [])] })),
      ...(hash ? { currentSnapshotHash: hash } : {}),
    };
  }

  preview(context: TranscriptContext, thinkingLevel: string): PromptPreview {
    const prompt = this.prompt(context), config = this.start.config;
    return sanitizeInspection({ schemaVersion: 1, configRevision: this.start.inspection?.configRevision ?? 0, generatedAt: Date.now(),
      model: config.model, api: config.api, thinkingLevel, supportsImages: config.supportsImages, contextWindow: config.contextWindow,
      estimatedTokens: estimate(prompt.systemPrompt + serialize(prompt.tools)), ...prompt,
      permissions: { allowCommands: config.allowCommands, allowFileWrites: config.allowFileWrites,
        taskManagement: !!this.start.taskManagement, skillManagement: !!this.start.skillManagement, memoryRead: !!this.start.memoryRead,
        webSearch: !!config.webSearch && config.webSearch.provider !== 'none' },
    } satisfies PromptPreview, this.start.inspection?.secrets ?? []);
  }

  request(context: TranscriptContext, thinkingLevel: string, operation?: ContextSnapshot['operation']): InspectedRequest {
    const startedAt = Date.now(), index = ++this.index;
    let firstEventMs: number | undefined, payload: unknown, finished = false;
    // A detached copy is required: SDK messages can gain tool results after this request.
    let snapshot: ContextSnapshot | undefined;
    try {
      const prompt = this.prompt(context);
      const modelMessages=context.messages.filter(message=>message.role!=='system');
      const currentUserIndex=operation==='compact'?-1:modelMessages.findLastIndex(message=>message.role==='user');
      const messages: InspectedMessage[] = modelMessages.map((message, index) => {
        const content = sanitizeInspection(message.content, this.start.inspection?.secrets ?? []);
        if (Array.isArray(content) && Array.isArray(message.content)) for (const [partIndex, original] of message.content.entries()) {
          if (original.type !== 'image') continue;
          const reference = Object.entries(this.start.context?.imageData ?? {}).find(([,image]) => image.data === original.data)?.[0];
          const placeholder = content[partIndex];
          if (reference && placeholder && typeof placeholder === 'object') {
            const asset = this.start.context?.submission.messages.flatMap(item => item.assets ?? []).find(asset => asset.path === reference);
            Object.assign(placeholder,{path:reference,...(asset ? {mediaId:asset.id} : {})});
          }
        }
        const body = typeof message.content === 'string' ? message.content : message.content
          .filter(part => part.type === 'text').map(part => part.text).join('\n');
        let input: Record<string, unknown> | undefined;
        try { input = parseEnvelope(body) as Record<string, unknown> | undefined; } catch { /* Most messages are plain text. */ }
        const targets = Array.isArray(input?.replyTargetMessageIds) ? input.replyTargetMessageIds.filter((id): id is string => typeof id === 'string') : [];
        let originalInput:Record<string,unknown>|undefined;
        try {originalInput=JSON.parse(this.start.prompt) as Record<string,unknown>;}catch{/* Operation inputs may be plain text. */}
        const isNewInput = index===currentUserIndex || body === this.start.prompt || !!input && !!originalInput
          && serialize({...input,contextBatch:undefined,recalledMemory:undefined}) === serialize({...originalInput,contextBatch:undefined,recalledMemory:undefined});
        const source = input?.recalledMemory ? 'temporary_memory' : isNewInput ? 'new_input'
          : /^(?:<summary>|\[.*(?:summary|compaction))/u.test(body) ? 'compaction' : 'history';
        return { index: index + 1, role: message.role, timestamp: message.timestamp, content,
          estimatedTokens: estimate(serialize(content)), source, isNewInput,
          ...(message.role==='toolResult'?{toolCallId:message.toolCallId,toolName:message.toolName,isError:message.isError}:{}),
          ...(targets.length ? { replyTargetMessageIds: targets } : {}) };
      });
      const estimatedTokens = estimate(prompt.systemPrompt + serialize(prompt.tools)) + messages.reduce((sum, message) => sum + message.estimatedTokens, 0);
      const injected = messages.flatMap(message => {
        if (message.source !== 'temporary_memory' || !Array.isArray(message.content)) return [];
        return message.content.flatMap((part: {type?:string;text?:string}) => {
          if (part.type !== 'text' || !part.text) return [];
          try { return [(parseEnvelope(part.text) as {recalledMemory?:{data?:unknown}} | null)?.recalledMemory?.data].filter(Boolean); } catch { return []; }
        });
      })[0];
      const memory = this.start.inspection?.memory ? structuredClone(this.start.inspection.memory) : undefined;
      if (memory) {
        const actual = injected as {coreProfiles?:unknown[];items?:unknown[]}|undefined;
        const matches = (candidate:unknown, included:unknown[]) => included.some(item => {
          if (!candidate || !item || typeof candidate !== 'object' || typeof item !== 'object') return serialize(candidate)===serialize(item);
          const detail=candidate as Record<string,unknown>,entry=item as Record<string,unknown>;
          return ['scope','subjectUserId','kind','topic','content'].every(key=>detail[key]===entry[key]);
        });
        let omitted=0;
        for (const [key,entries] of [['core',actual?.coreProfiles??[]],['detail',actual?.items??[]]] as const) {
          if (!Array.isArray(memory[key])) continue;
          const before=memory[key] as unknown[];memory[key]=before.filter(item=>matches(item,entries));
          omitted+=before.length-(memory[key] as unknown[]).length;
        }
        memory.omittedByBudget=(typeof memory.omittedByBudget==='number'?memory.omittedByBudget:0)+omitted;
        memory.estimatedTokens=actual?estimateMemoryTokens(serialize(actual)):0;
      }
      snapshot = sanitizeInspection({ schemaVersion: 1, operation: operation ?? (this.start.operation === 'scheduled' || this.start.operation === 'memory' || this.start.operation === 'compact' ? this.start.operation : 'run'),
        runId: this.start.inspection?.runId ?? 'unknown', requestIndex: index, configRevision: this.start.inspection?.configRevision ?? 0,
        model: this.start.config.model, api: this.start.config.api, thinkingLevel, supportsImages: this.start.config.supportsImages,
        startedAt, durationMs: 0, status: 'completed', contextWindow: this.start.config.contextWindow, estimatedTokens,
        contextOccupancy: estimatedTokens / this.start.config.contextWindow, ...prompt, messages,
        ...(memory || injected ? { memory: { ...memory, ...(injected ? { injected } : {}) } } : {}),
      } satisfies ContextSnapshot, this.start.inspection?.secrets ?? []);
    } catch { this.warn(); }
    return {
      payload: value => {
        try {
          payload = sanitizeInspection(value, this.start.inspection?.secrets ?? []);
          if (payload && typeof payload === 'object' && snapshot) {
            const request=payload as Record<string,unknown>,reasoning=request.reasoning as {effort?:unknown}|undefined;
            const actual=typeof reasoning?.effort==='string'?reasoning.effort:typeof request.reasoning_effort==='string'?request.reasoning_effort:undefined;
            if(actual)snapshot.thinkingLevel=actual;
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
          this.send(boundContextSnapshot({ ...snapshot, status, durationMs: Date.now() - startedAt,
            ...(firstEventMs === undefined ? {} : { firstEventMs }),
            ...(payload === undefined ? {} : { providerPayload: payload }),
            ...(usage ? { inputTokens, cachedInputTokens: usage.cacheRead, outputTokens: usage.output,
              totalTokens: inputTokens! + usage.output, cacheHitRate: inputTokens ? usage.cacheRead / inputTokens : 0 } : {}),
          }));
        } catch { this.warn(); }
      },
    };
  }
}
