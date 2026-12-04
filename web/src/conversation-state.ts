import type { ConsoleEvent, ConversationUpdate, ConversationView } from "../../src/console/contracts";
import { messageStateDisplay } from './message-state.ts';

function mergeItems(previous: ConsoleEvent[], next: ConsoleEvent[]) {
  const items = new Map(previous.map((item) => [item.seq, item]));
  next.forEach((item) => items.set(item.seq, item));
  return [...items.values()].sort((a, b) => a.seq - b.seq);
}

export function mergeLatestConversation(
  old: ConversationView | null,
  next: ConversationView | null,
): ConversationView | null {
  if (!next || !old || old.id !== next.id) return next;
  // A fresh GET is authoritative after a database restore or cursor reset.
  if (next.cursor < old.cursor) return next;
  if (old.items.length === 0) return next;

  const previousLast = old.items.at(-1)!.seq;
  const nextFirst = next.items[0]?.seq;
  // Keep the new page's cursor when a reconnect skipped more than one page.
  if (nextFirst !== undefined && nextFirst > previousLast + 1) return next;

  return {
    ...next,
    items: mergeItems(old.items, next.items),
    nextBefore: old.nextBefore,
  };
}

/** A stream cursor tracks the live tail independently of the older-page cursor. */
export function mergeConversationUpdate(
  old: ConversationView | null,
  update: ConversationUpdate,
): ConversationView | null {
  if (update.reset) return update.view;
  if (old && update.cursor < old.cursor) return old;
  const next = update.view;
  if (!next) return old;
  if (!old || old.id !== next.id) return next;
  if (update.cursor === old.cursor) return old;
  return {
    ...next,
    cursor: update.cursor,
    items: mergeItems(old.items, next.items),
    nextBefore: old.nextBefore,
  };
}

/** An older page may arrive after newer stream events; keep all live metadata. */
export function mergeOlderConversation(
  current: ConversationView | null,
  older: ConversationView | null,
): ConversationView | null {
  if (!current || !older || current.id !== older.id) return current;
  return {
    ...current,
    items: mergeItems(older.items, current.items),
    nextBefore: older.nextBefore,
  };
}

/** Coalesce cumulative thinking snapshots and render a single stable entry per run. */
export function conversationDisplay(view: ConversationView | null): ConsoleEvent[] {
  const result: ConsoleEvent[] = [];
  const tools = new Map<string, number>();
  const replies = new Map<string, number>();
  const scheduled = new Map<string, number>();
  const contextSnapshots = new Map<string, number>();
  const imageUpdates = new Map<string, { seq: number; images: unknown[] }>();
  const reactionUpdates = new Map<string, { seq: number; reactions: unknown[] }>();
  const reactionActions = new Map<string, number>();
  const contentUpdates = new Map<string, { seq: number; contents: unknown[]; text?: string; revision?: number }>();
  const thinking = new Map<string, {
    index: number;
    parts: Map<string, ConsoleEvent>;
  }>();
  const terminals = new Map<string, "completed" | "failed" | "cancelled">();
  for (const item of view?.items ?? []) {
    if (item.type === 'context.snapshot') {
      const key = typeof item.payload.inspectionRunId === 'string' ? item.payload.inspectionRunId : item.runId;
      if (!key) continue;
      const index = contextSnapshots.get(key);
      if (index === undefined) {
        contextSnapshots.set(key, result.length);
        result.push(item);
      } else {
        const previous = result[index]!;
        const prevSkills = Array.isArray(previous.payload.loadedSkills) ? previous.payload.loadedSkills.filter((value): value is string => typeof value === 'string') : [];
        const nextSkills = Array.isArray(item.payload.loadedSkills) ? item.payload.loadedSkills.filter((value): value is string => typeof value === 'string') : [];
        const prevCount = typeof previous.payload.requestCount === 'number' ? previous.payload.requestCount : 0;
        const nextCount = typeof item.payload.requestCount === 'number' ? item.payload.requestCount : 0;
        const prevMem = typeof previous.payload.recalledMemoryCount === 'number' ? previous.payload.recalledMemoryCount : 0;
        const nextMem = typeof item.payload.recalledMemoryCount === 'number' ? item.payload.recalledMemoryCount : 0;
        result[index] = {
          ...item,
          payload: {
            ...previous.payload,
            ...item.payload,
            operation: previous.payload.operation === 'run' && item.payload.operation === 'compact'
              ? 'run'
              : item.payload.operation ?? previous.payload.operation,
            requestCount: Math.max(prevCount, nextCount),
            recalledMemoryCount: Math.max(prevMem, nextMem),
            loadedSkills: [...new Set([...prevSkills, ...nextSkills])],
          },
        };
      }
      continue;
    }
    if (item.type === 'message.reactions.updated') {
      if (typeof item.payload.messageId === 'string' && Array.isArray(item.payload.reactions))
        reactionUpdates.set(item.payload.messageId, { seq: item.seq, reactions: item.payload.reactions });
      continue;
    }
    if (item.type === 'reaction.updated') {
      const key = [item.runId ?? item.payload.runId ?? '', item.payload.messageId, item.payload.emojiId, item.payload.action].join(':');
      const index = reactionActions.get(key);
      if (index === undefined) { reactionActions.set(key, result.length); result.push(item); }
      else result[index] = { ...item, seq: result[index]!.seq };
      continue;
    }
    if (item.type === "message.content.updated") {
      if (typeof item.payload.messageId === "string" && Array.isArray(item.payload.contents))
        contentUpdates.set(item.payload.messageId, { seq: item.seq, contents: item.payload.contents,
          ...(typeof item.payload.text === 'string' ? { text: item.payload.text } : {}),
          ...(typeof item.payload.revision === 'number' ? { revision: item.payload.revision } : {}) });
      continue;
    }
    if (item.type === "message.images.updated") {
      if (typeof item.payload.messageId === "string" && Array.isArray(item.payload.images))
        imageUpdates.set(item.payload.messageId, { seq: item.seq, images: item.payload.images });
      continue;
    }
    if (item.type === "schedule.run.updated" || item.type === "schedule.run.event") {
      const run = item.payload.run && typeof item.payload.run === "object" && !Array.isArray(item.payload.run)
        ? item.payload.run as Record<string, unknown> : undefined;
      const key = item.runId ?? (typeof run?.id === "string" ? run.id : "");
      if (!key) continue;
      let index = scheduled.get(key);
      if (index === undefined) {
        index = result.length;
        scheduled.set(key, index);
        result.push({ ...item, type: "schedule.run.updated", runId: key, payload: { ...item.payload, events: [] } });
      }
      const previous = result[index]!;
      const events = Array.isArray(previous.payload.events) ? previous.payload.events as ConsoleEvent[] : [];
      if (item.type === "schedule.run.updated") {
        result[index] = { ...previous, payload: { ...previous.payload, ...item.payload, events } };
      } else if (typeof item.payload.eventType === "string" && /^(?:thinking\.updated|tool\.(?:started|completed)|script\.output)$/.test(item.payload.eventType)) {
        const body = item.payload.eventPayload;
        if (body && typeof body === "object" && !Array.isArray(body))
          events.push({ ...item, type: item.payload.eventType, payload: body as Record<string, unknown> });
      }
      continue;
    }
    if (item.type === "run.completed" || item.type === "run.failed" || item.type==='run.cancelled')
      terminals.set(item.runId ?? "", item.type === 'run.cancelled'?'cancelled':item.type === "run.failed" ? "failed" : "completed");
    if (item.type === "thinking.updated") {
      const key = item.runId ?? "thinking:" + (item.itemId ?? item.seq);
      let group = thinking.get(key);
      if (!group) {
        group = { index: result.length, parts: new Map() };
        thinking.set(key, group);
        result.push(item);
      }
      group.parts.set(item.itemId ?? "thinking", item);
    } else if (
      item.type === "message.received" || item.type === "incoming" ||
      item.type === "reply.accepted" || item.type === "plugin.message.sent" || item.type === "run.failed" || item.type==='run.cancelled' ||
      item.type === "compact.failed"
    ) {
      if (item.type === "reply.accepted" && typeof item.payload.requestId === "string")
        replies.set(item.payload.requestId, result.length);
      result.push(item);
    } else if (item.type === "delivery.acknowledged") {
      const index = replies.get(String(item.payload.requestId));
      if (index !== undefined) {
        const reply = result[index]!;
        const deliveries = Array.isArray(reply.payload.deliveries) ? reply.payload.deliveries : [];
        const existing=deliveries.findIndex(value=>{
          if(!value||typeof value!=='object')return false;
          const delivery=value as Record<string,unknown>;
          return typeof item.payload.deliveryId==='string'&&delivery.deliveryId===item.payload.deliveryId
            ||typeof item.payload.partIndex==='number'&&delivery.partIndex===item.payload.partIndex;
        });
        const next=[...deliveries];
        if(existing>=0)next[existing]={...next[existing],...item.payload};else next.push(item.payload);
        result[index] = { ...reply, payload: { ...reply.payload, deliveries: next } };
      }
    } else if (item.type === "tool.started" || item.type === "tool.completed") {
      const key = (item.runId ?? "") + ":" + (item.itemId ?? item.seq);
      const index = tools.get(key);
      if (index !== undefined) {
        const previous = result[index]!;
        result[index] = { ...item, seq: previous.seq, payload: { ...previous.payload, ...item.payload, startedAt: previous.time } };
      } else {
        tools.set(key, result.length);
        result.push(item);
      }
    }
  }
  for(const [index,item] of result.entries()) {
    if(item.type==='tool.started'&&terminals.get(item.runId??'')==='cancelled')
      result[index]={...item,type:'tool.completed',payload:{...item.payload,status:'cancelled'}};
  }
  for (const group of thinking.values()) {
    const first = result[group.index]!;
    const parts = [...group.parts.values()];
    const status = terminals.get(first.runId ?? "") ?? (
      parts.some((part) => part.payload.status === "in_progress") ? "in_progress" :
        parts.some((part) => part.payload.status === "failed") ? "failed" : "completed"
    );
    result[group.index] = {
      ...first,
      payload: {
        text: parts.map((part) => typeof part.payload.text === "string" ? part.payload.text : "").filter(Boolean).join("\n\n"),
        status,
        truncated: parts.some((part) => part.payload.truncated === true),
      },
    };
  }
  // Updates can be on a different page from the incoming message. Keep raw events
  // in the view so loading an older page can resolve the same stable attachment.
  for (const [index, item] of result.entries()) {
    if ((item.type === "message.received" || item.type === "incoming") && typeof item.payload.messageId === "string") {
      const update = imageUpdates.get(item.payload.messageId);
      const currentSeq = typeof item.payload.imagesUpdatedSeq === "number" ? item.payload.imagesUpdatedSeq : 0;
      if (update && update.seq > currentSeq)
        result[index] = { ...item, payload: { ...item.payload, images: update.images, imagesUpdatedSeq: update.seq } };
      const content = contentUpdates.get(item.payload.messageId);
      const contentSeq = typeof item.payload.contentUpdatedSeq === 'number' ? item.payload.contentUpdatedSeq : 0;
      if (content && content.seq > contentSeq) {
        const current = result[index]!;
        result[index] = { ...current, payload: { ...current.payload, contents: content.contents, contentUpdatedSeq: content.seq,
          ...(content.text === undefined ? {} : { text: content.text }), ...(content.revision === undefined ? {} : { revision: content.revision }) } };
      }
    }
  }
  const withReactions = result.map(item => {
    const p = item.payload;
    const apply = (value: Record<string, unknown>, messageId: unknown) => {
      const update = typeof messageId === 'string' ? reactionUpdates.get(messageId) : undefined;
      const currentSeq = typeof value.reactionsUpdatedSeq === 'number' ? value.reactionsUpdatedSeq : 0;
      return update && update.seq > currentSeq ? { ...value, reactions: update.reactions, reactionsUpdatedSeq: update.seq } : value;
    };
    if (item.type === 'reply.accepted' && Array.isArray(p.messages)) {
      const deliveries = Array.isArray(p.deliveries) ? p.deliveries : [];
      return { ...item, payload: { ...p, messages: p.messages.map((raw, index) => {
        if (!raw || typeof raw !== 'object') return raw;
        const attached = deliveries.filter(value => value && typeof value === 'object'
          && ((value as Record<string, unknown>).logicalMessageIndex === index || p.messages instanceof Array && p.messages.length === 1));
        const updates = attached.flatMap(value => {
          const id = (value as Record<string, unknown>).messageId;
          const update = typeof id === 'string' ? reactionUpdates.get(id) : undefined;
          return update ? [update] : [];
        });
        if (!updates.length) return raw;
        const latest = Math.max(...updates.map(update => update.seq));
        const message = raw as Record<string, unknown>;
        if (typeof message.reactionsUpdatedSeq === 'number' && message.reactionsUpdatedSeq >= latest) return raw;
        const merged = new Map<string, Record<string, unknown>>();
        for (const update of updates) for (const value of update.reactions) {
          if (!value || typeof value !== 'object') continue;
          const badge = value as Record<string, unknown>;
          if (typeof badge.emojiId !== 'string' || typeof badge.count !== 'number') continue;
          const old = merged.get(badge.emojiId);
          merged.set(badge.emojiId, { ...badge, count: Number(old?.count ?? 0) + badge.count, selfReacted: old?.selfReacted === true || badge.selfReacted === true });
        }
        return { ...message, reactions: [...merged.values()], reactionsUpdatedSeq: latest };
      }) } };
    }
    return { ...item, payload: apply(p, p.messageId ?? p.qqMessageId) };
  });
  return messageStateDisplay(withReactions,view?.items ?? []);
}

export interface ConversationActivity { kind: "run" | "compact"; startedAt: number | null; }

/** Runtime heartbeat decides whether an unfinished event still represents active work. */
export function conversationActivity(view: ConversationView | null, processing: boolean): ConversationActivity | null {
  if (!processing) return null;
  let run: { id?: string; time: number } | null = null;
  let compact: { id?: string; time: number } | null = null;
  let settled = false;
  for (const item of view?.items ?? []) {
    if (item.type === "schedule.run.updated") {
      const value = item.payload.run;
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const scheduled = value as Record<string, unknown>;
        const id = typeof scheduled.id === "string" ? scheduled.id : item.runId;
        if (scheduled.status === "running") { run = { id, time: typeof scheduled.startedAt === "number" ? scheduled.startedAt : item.time }; compact = null; settled = false; }
        else if (["completed", "failed", "interrupted", "missed"].includes(String(scheduled.status)) && run?.id === id) { run = null; settled = true; }
      }
    }
    if (item.type === "run.started") { run = { id: item.runId, time: item.time }; compact = null; settled = false; }
    if ((item.type === "run.completed" || item.type === "run.failed" || item.type==='run.cancelled') && (!run?.id || !item.runId || item.runId === run.id)) { run = null; compact = null; settled = true; }
    if (item.type === "compact.started") { compact = { id: item.runId, time: item.time }; settled = false; }
    if ((item.type === "compact.completed" || item.type === "compact.failed") && (!compact?.id || !item.runId || item.runId === compact.id)) { compact = null; settled = true; }
  }
  if (compact) return { kind: "compact", startedAt: compact.time };
  if (!run && settled) return null;
  return { kind: "run", startedAt: run?.time ?? null };
}
