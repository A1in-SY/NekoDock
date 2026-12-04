import type { ContextSnapshot, InspectedMessage, PromptPreview, ReplyDecisionSnapshot } from '../../src/context-inspector-contract.ts';

export const decisionStatuses = { completed: '判定完成', timeout: '超时', http_error: '接口错误', invalid_response: '响应无效', cancelled: '已取消', queue_full: '队列已满' };
export const messageSources = { history: '历史上下文', new_input: '本轮新输入', temporary_memory: '临时记忆注入', compaction: '压缩摘要' };
export const inspectionText = (value: unknown): string => typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '';

export function filterInspectedMessages(messages: InspectedMessage[], role: string, query: string) {
  const search = query.trim().toLocaleLowerCase();
  return messages.filter(message => (role === 'all' || (role === 'tool' ? /tool/iu.test(message.role) : message.role === role))
    && (!search || [
      inspectionText(message.content),
      message.toolName ?? '',
      message.toolCallId ?? '',
      ...(message.replyTargetMessageIds ?? []),
    ].join('\n').toLocaleLowerCase().includes(search)));
}

export function addedMessageIndexes(current: InspectedMessage[], previous: InspectedMessage[] = []): Set<number> {
  const seen = new Map<string, number>();
  for (const message of previous) {
    const key = inspectionText({ role: message.role, content: message.content });
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const added = new Set<number>();
  for (const message of current) {
    const key = inspectionText({ role: message.role, content: message.content }), count = seen.get(key) ?? 0;
    if (count) seen.set(key, count - 1); else added.add(message.index);
  }
  return added;
}

export function requestToolNames(snapshot: ContextSnapshot, next?: ContextSnapshot): string[] {
  if (!next) return [];
  const added = addedMessageIndexes(next.messages, snapshot.messages), names = new Set<string>();
  for (const message of next.messages) {
    if (!added.has(message.index) || message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const part of message.content) if (part && typeof part === 'object' && part.type === 'toolCall' && typeof part.name === 'string') names.add(part.name);
  }
  return [...names];
}

function parseEnvelopePrefix(text: string): { envelope: Record<string, unknown>; suffix: string } | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { envelope: parsed as Record<string, unknown>, suffix: '' };
  } catch {
    const nl = text.indexOf('\n');
    if (nl > 0) {
      try {
        const parsed = JSON.parse(text.slice(0, nl)) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return { envelope: parsed as Record<string, unknown>, suffix: text.slice(nl) };
        }
      } catch { /* Not an envelope. */ }
    }
  }
  return null;
}

export function tokenComposition(snapshot: ContextSnapshot | PromptPreview) {
  const groups = snapshot.sections.map(section => ({ label: section.label, tokens: section.estimatedTokens, remaining: false }));
  const tools = Math.ceil((JSON.stringify(snapshot.tools) ?? '').length / 3);
  groups.push({ label: '工具定义', tokens: tools, remaining: false });
  if ('messages' in snapshot) {
    const bySource = { history: 0, compaction: 0, temporary_memory: 0, new_input: 0 };
    for (const message of snapshot.messages) {
      const source = message.source ?? 'history';
      if (source !== 'temporary_memory' || !Array.isArray(message.content)) { bySource[source] += message.estimatedTokens; continue; }
      let separated = false;
      const withoutMemory = message.content.map((part: unknown) => {
        if (!part || typeof part !== 'object') return part;
        const block = part as { type?: string; text?: string };
        if (block.type !== 'text' || typeof block.text !== 'string') return part;
        const parsed = parseEnvelopePrefix(block.text);
        if (!parsed || !('recalledMemory' in parsed.envelope)) return part;
        const { recalledMemory: _memory, ...body } = parsed.envelope;
        separated = true;
        return { ...block, text: JSON.stringify(body) + parsed.suffix };
      });
      const inputTokens = separated ? Math.min(message.estimatedTokens, Math.ceil(JSON.stringify(withoutMemory).length / 3)) : 0;
      bySource.temporary_memory += message.estimatedTokens - inputTokens;
      bySource[message.isNewInput ? 'new_input' : 'history'] += inputTokens;
    }
    for (const source of ['history', 'compaction', 'temporary_memory', 'new_input'] as const) {
      const tokens = bySource[source];
      if (tokens) groups.push({ label: messageSources[source], tokens, remaining: false });
    }
  }
  const used = groups.reduce((sum, group) => sum + group.tokens, 0);
  groups.push({ label: '剩余窗口', tokens: Math.max(0, snapshot.contextWindow - used), remaining: true });
  return { groups, total: Math.max(1, snapshot.contextWindow, used), used };
}

export function decisionLabel(decision: ReplyDecisionSnapshot, messageId: string): string {
  const candidate = decision.candidates.find(value => value.messageId === messageId);
  if (decision.status !== 'completed') return `Jev ${decisionStatuses[decision.status]}`;
  if (decision.lightReactionMessageId === messageId && !candidate?.triggered) {
    return `Jev ${candidate?.score?.toFixed(2) ?? '—'} · 轻互动`;
  }
  return `Jev ${candidate?.score?.toFixed(2) ?? '—'}${candidate?.triggered ? ' ✓' : ''}`;
}

export function decisionsByMessage(decisions: ReplyDecisionSnapshot[]): Map<string, ReplyDecisionSnapshot> {
  const result = new Map<string, ReplyDecisionSnapshot>();
  for (const decision of decisions) for (const candidate of decision.candidates) {
    if ((result.get(candidate.messageId)?.startedAt ?? -Infinity) < decision.startedAt) result.set(candidate.messageId, decision);
  }
  return result;
}

export function mergeDecisionRecords(current: ReplyDecisionSnapshot[], incoming: ReplyDecisionSnapshot[], now = Date.now()): ReplyDecisionSnapshot[] {
  const records = new Map(current.map(decision => [decision.decisionId, decision]));
  for (const decision of incoming) records.set(decision.decisionId, decision);
  return [...records.values()].filter(decision => decision.startedAt >= now - 7 * 86400_000).sort((a, b) => b.startedAt - a.startedAt).slice(0, 500);
}
