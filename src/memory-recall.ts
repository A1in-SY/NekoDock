import type { MemoryItem, RecalledMemoryBundle, RecalledMemoryEntry } from './memory-contract.js';
import type { MemoryStore } from './memory-store.js';
import type { MemoryEmbeddings, ScoredMemoryItem } from './memory-embeddings.js';
import { cleanRecallQuery, estimateMemoryTokens } from './memory-search.js';
import type { PendingBatch } from './types.js';

export interface RecallDependencies {
  memoryStore: MemoryStore;
  embeddings?: Pick<MemoryEmbeddings, 'searchScored'>;
  recallTokens: number;
  maxCoreItems?: number;
  maxDetailItems?: number;
  sessionId?: () => string | null;
  lookupSender?: (messageId: string) => string | null;
  onSemanticError?: () => void;
  now?: () => number;
}

export interface RecallResult {
  bundle: RecalledMemoryBundle | null;
  /** Diagnostics travel only through the independent inspector, never in the injected bundle. */
  inspection?: Record<string, unknown>;
  stats: {
    coreItems: number;
    detailItems: number;
    items: number;
    estimatedTokens: number;
    keywordCandidates: number;
    semanticCandidates: number;
  };
}

function formatDateCST(ms: number): string {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
}

/** Extract compact, high-signal fields for model injection without UUIDs, revisions, or verbose raw quotes. */
export function formatRecalledEntry(item: MemoryItem, namesByUser: ReadonlyMap<string, string>): RecalledMemoryEntry {
  const subjectName = item.subjectUserId ? namesByUser.get(item.subjectUserId) : undefined;
  return {
    scope: item.scope,
    ...(item.scope === 'person' && item.subjectUserId ? { subjectUserId: item.subjectUserId, ...(subjectName ? { subjectName } : {}) } : {}),
    kind: item.kind,
    tier: item.tier ?? 'detail',
    topic: item.topic,
    content: item.content,
    ...(item.occurredAt !== null ? { occurredDate: formatDateCST(item.occurredAt) } : {}),
    ...(item.validTo !== null ? { validUntil: formatDateCST(item.validTo) } : {}),
  };
}

/** Extract possible aliases mentioned in core nickname/profile items for cross-participant matching in group chats. */
const GENERIC_ALIASES = new Set(['群友', '群里', '助理', '机器人', '用户', '本人', '朋友', '同学', '同事', '老师', '老板', '大家', 'nickname', 'alias']);
function extractAliases(item: MemoryItem): string[] {
  if (item.scope !== 'person' || !item.subjectUserId) return [];
  const aliases = new Set<string>();
  const add = (raw?: string) => {
    const token = raw?.trim();
    if (!token || token.length < 2 || token.length > 12 || /^\d+$/u.test(token) || GENERIC_ALIASES.has(token.toLowerCase())) return;
    aliases.add(token);
  };
  for (const match of item.content.matchAll(/[「『“"《]([^」』”"》]{2,12})[」』”"》]/gu)) add(match[1]);
  if (/(?:nickname|alias|称呼|外号|昵称)/iu.test(item.topic)) {
    for (const part of item.content.split(/[、，,\/；;：:\s（）()]+/u)) add(part);
  }
  return [...aliases];
}

export async function buildMemoryRecall(deps: RecallDependencies, batch: PendingBatch, signal?: AbortSignal): Promise<RecallResult> {
  const now = deps.now?.() ?? Date.now();
  const targets = batch.messages.filter(message => message.trigger);
  if (!targets.length) {
    return { bundle: null, stats: { coreItems: 0, detailItems: 0, items: 0, estimatedTokens: 0, keywordCandidates: 0, semanticCandidates: 0 } };
  }

  const speakerIds = [...new Set(targets.map(message => message.senderId).filter(Boolean))];
  const mentionedIds = new Set<string>();
  const namesByUser = new Map<string, string>();
  for (const message of batch.messages) {
    if (message.senderId && message.senderName) namesByUser.set(message.senderId, message.senderName);
  }
  const participants = deps.memoryStore.knownParticipants(100);
  for (const participant of participants) {
    if (!namesByUser.has(participant.userId) && participant.names[0]) {
      namesByUser.set(participant.userId, participant.names[0]);
    }
  }

  // Detect explicit @mentions and replyTo targets.
  const targetRawText = targets.map(message => message.text).join('\n');
  for (const match of targetRawText.matchAll(/\[@(\d+)\]/gu)) {
    if (match[1]) mentionedIds.add(match[1]);
  }
  for (const target of targets) {
    if (!target.replyTo) continue;
    const inBatch = batch.messages.find(message => message.messageId === target.replyTo);
    const sender = inBatch?.senderId ?? deps.lookupSender?.(target.replyTo);
    if (sender) mentionedIds.add(sender);
  }

  // Build cleaned query, enriching very short target messages with recent non-bot context.
  const cleanedTargets = targets.map(message => cleanRecallQuery(message.text)).filter(Boolean);
  let query = cleanedTargets.join('\n').trim();
  const nonSpaceChars = query.replace(/\s+/gu, '').length;
  if (nonSpaceChars > 0 && nonSpaceChars < 12) {
    const targetIds = new Set(targets.map(message => message.messageId));
    const recentPieces: string[] = [];
    for (const message of [...batch.messages].reverse()) {
      if (targetIds.has(message.messageId)) continue;
      const piece = cleanRecallQuery(message.text);
      if (piece) recentPieces.push(piece);
      if (recentPieces.length >= 2) break;
    }
    if (recentPieces.length < 2) {
      for (const recent of deps.memoryStore.recentHumanMessages(6, 10 * 60_000, now).reverse()) {
        if (recent.messageId && targetIds.has(recent.messageId)) continue;
        const piece = cleanRecallQuery(recent.text);
        if (piece && !recentPieces.includes(piece)) recentPieces.push(piece);
        if (recentPieces.length >= 2) break;
      }
    }
    if (recentPieces.length) {
      query = `${query}\n${recentPieces.reverse().join('\n').slice(0, 240)}`.trim();
    }
  }

  // Match known participant display names and core aliases mentioned in the cleaned query.
  const queryLower = query.normalize('NFKC').toLowerCase();
  if (queryLower) {
    for (const participant of participants) {
      if (speakerIds.includes(participant.userId)) continue;
      if (participant.names.some(name => name.length >= 2 && queryLower.includes(name.normalize('NFKC').toLowerCase()))) {
        mentionedIds.add(participant.userId);
      }
    }
    const allCore = deps.memoryStore.coreMemories(participants.map(p => p.userId), 100);
    for (const item of allCore) {
      if (item.scope !== 'person' || !item.subjectUserId || speakerIds.includes(item.subjectUserId) || mentionedIds.has(item.subjectUserId)) continue;
      if (extractAliases(item).some(alias => queryLower.includes(alias.normalize('NFKC').toLowerCase()))) {
        mentionedIds.add(item.subjectUserId);
      }
    }
  }

  const subjectIds = [...new Set([...speakerIds, ...mentionedIds])];
  const speakerSet = new Set(speakerIds);
  const budget = Math.max(1, deps.recallTokens);
  const maxCoreItems = deps.maxCoreItems ?? 16;
  const maxDetailItems = deps.maxDetailItems ?? 8;

  // Layer 1: Compact core profiles for current speakers, conversation conventions, and mentioned participants.
  const coreRaw = deps.memoryStore.coreMemories(subjectIds, maxCoreItems * 2);
  coreRaw.sort((a, b) => {
    const rank = (item: MemoryItem) => item.scope === 'person' && speakerSet.has(item.subjectUserId ?? '') ? 0 : item.scope === 'conversation' ? 1 : 2;
    return rank(a) - rank(b) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
  });

  const coreBudget = Math.min(1200, Math.max(200, Math.floor(budget * 0.4)));
  const coreProfiles: RecalledMemoryEntry[] = [];
  const inspectedCore: Array<RecalledMemoryEntry & {memoryId:string}> = [];
  const inspectedDetail: Array<RecalledMemoryEntry & {memoryId:string}> = [];
  let omittedByBudget = 0;
  const selectedIds = new Set<string>();
  let usedTokens = 0;
  for (const item of coreRaw) {
    if (coreProfiles.length >= maxCoreItems) break;
    const entry = formatRecalledEntry(item, namesByUser);
    const tokens = estimateMemoryTokens(JSON.stringify(entry));
    if (usedTokens + tokens > coreBudget) { omittedByBudget++; continue; }
    coreProfiles.push(entry);
    inspectedCore.push({memoryId:item.id,...entry});
    selectedIds.add(item.id);
    usedTokens += tokens;
  }

  // Layer 2: Hybrid keyword + semantic recall for situational detail memories.
  let keywordHits: ScoredMemoryItem[] = [];
  let semanticHits: ScoredMemoryItem[] = [];
  let semanticFailed = false;
  if (query) {
    keywordHits = deps.memoryStore.recallScored(query, subjectIds, 20);
    if (deps.embeddings) {
      try {
        semanticHits = await deps.embeddings.searchScored(query, subjectIds, 20, signal);
      } catch {
        semanticFailed = true;
        deps.onSemanticError?.();
      }
    }
  }

  // Suppress redundant one-off events whose every source is still sitting in the active recent context window.
  const activeSession = deps.sessionId?.() ?? null;
  const recentSources = new Set<string>([
    ...batch.messages.map(message => `in:${message.messageId}`),
    ...deps.memoryStore.recentCommittedSourceIds(activeSession, 30),
  ]);
  const isRedundantRecentEvent = (item: MemoryItem): boolean =>
    item.kind === 'event' && (item.tier ?? 'detail') !== 'core' && item.sources.length > 0
    && item.sources.every(source => recentSources.has(source.sourceId));

  // Reciprocal Rank Fusion with semantic priority and durability multipliers.
  const fused = new Map<string, { item: MemoryItem; score: number; kwScore: number; semScore: number }>();
  const skippedRecentEvents = new Set<string>();
  const addCandidate = (item: MemoryItem, kind: 'kw' | 'sem', rank: number, rawScore: number) => {
    if (selectedIds.has(item.id)) return;
    if (isRedundantRecentEvent(item)) { skippedRecentEvents.add(item.id); return; }
    let entry = fused.get(item.id);
    if (!entry) { entry = { item, score: 0, kwScore: 0, semScore: 0 }; fused.set(item.id, entry); }
    if (kind === 'sem') {
      entry.semScore = rawScore;
      entry.score += 1.6 / (20 + rank) + Math.max(0, rawScore - 0.42) * 0.12;
    } else {
      entry.kwScore = rawScore;
      entry.score += 1.0 / (20 + rank) + (rawScore >= 20 ? 0.04 : 0);
    }
  };
  semanticHits.forEach((hit, index) => addCandidate(hit.item, 'sem', index, hit.score));
  keywordHits.forEach((hit, index) => addCandidate(hit.item, 'kw', index, hit.score));

  const semanticActive = !!deps.embeddings && !semanticFailed;
  const rankedDetails = [...fused.values()]
    .filter(entry => {
      // Reject weak single-bigram keyword accidents unless confirmed by semantic similarity.
      if (entry.semScore > 0) return true;
      return entry.kwScore >= (semanticActive ? 3.0 : 1.5);
    })
    .map(entry => {
      let multiplier = entry.item.kind === 'event' ? 0.85 : 1.15;
      if (entry.item.scope === 'person' && speakerSet.has(entry.item.subjectUserId ?? '')) multiplier *= 1.08;
      if (entry.item.kind === 'event' && entry.item.occurredAt !== null && now - entry.item.occurredAt > 30 * 86_400_000 && entry.semScore < 0.58) {
        multiplier *= 0.78;
      }
      return { ...entry, finalScore: entry.score * multiplier };
    })
    .sort((a, b) => b.finalScore - a.finalScore || b.item.updatedAt - a.item.updatedAt || a.item.id.localeCompare(b.item.id));

  const items: RecalledMemoryEntry[] = [];
  for (const candidate of rankedDetails) {
    if (items.length >= maxDetailItems) break;
    const entry = formatRecalledEntry(candidate.item, namesByUser);
    const tokens = estimateMemoryTokens(JSON.stringify(entry));
    if (usedTokens + tokens > budget) { omittedByBudget++; continue; }
    items.push(entry);
    inspectedDetail.push({memoryId:candidate.item.id,...entry});
    selectedIds.add(candidate.item.id);
    usedTokens += tokens;
  }

  const bundle: RecalledMemoryBundle | null = coreProfiles.length || items.length
    ? { coreProfiles, items, historicalBackground: true }
    : null;
  return {
    bundle,
    inspection: {
      enabled:true, query, recallTokens:budget, estimatedTokens:usedTokens,
      keywordCandidates:keywordHits.length, semanticCandidates:semanticHits.length,
      vectorFallback:semanticFailed, semanticEnabled:!!deps.embeddings,
      speakers:speakerIds.map(userId=>({userId,name:namesByUser.get(userId)})),
      mentionedParticipants:[...mentionedIds].map(userId=>({userId,name:namesByUser.get(userId)})),
      core:inspectedCore, detail:inspectedDetail, skippedRecentEvents:skippedRecentEvents.size, omittedByBudget,
    },
    stats: {
      coreItems: coreProfiles.length,
      detailItems: items.length,
      items: coreProfiles.length + items.length,
      estimatedTokens: usedTokens,
      keywordCandidates: keywordHits.length,
      semanticCandidates: semanticHits.length,
    },
  };
}
