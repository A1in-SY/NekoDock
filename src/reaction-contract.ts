/** Only verified basic emoji are accepted; compound emoji and invented IDs are rejected. */
const entries = [
  ['thumbs_up', '👍', '128077'],
  ['laugh', '😂', '128514'],
  ['heart', '❤', '10084'],
  ['ok', '👌', '128076'],
  ['question', '❔', '10068'],
  ['sob', '😭', '128557'],
  ['fire', '🔥', '128293'],
  ['smile', '😄', '128516'],
  ['joy', '🤣', '129315'],
  ['eyes', '👀', '128064'],
  ['pray', '🙏', '128591'],
  ['clap', '👏', '128079'],
  ['sad', '😢', '128546'],
  ['thinking', '🤔', '129300'],
  ['doge', 'doge', '179'],
  ['qq_thumbsup', '赞', '76'],
  ['qq_heart', '爱心', '66'],
  ['qq_ok', 'OK', '124'],
  ['meow', '喵喵', '307'],
] as const;

export interface ReactionSummary { emojiId: string; emoji: string; count: number; selfReacted: boolean; }
export interface ReactionRequest { messageId: string; emoji: string; action?: 'add' | 'remove'; }
export interface ReactionResult {
  messageId: string; emojiId: string; emoji: string; action: 'add' | 'remove';
  status: 'sent' | 'failed' | 'unconfirmed' | 'cancelled'; code?: string; idempotent?: boolean;
}
export interface ReactionNotice {
  messageId: string; userId: string; selfId: string; time: number;
  action: 'add' | 'remove'; likes: Array<{ emojiId: string; count: number }>;
}

export function normalizeReactionEmoji(input: unknown): { emojiId: string; emoji: string } {
  if (typeof input !== 'string' || !input.trim() || input.length > 64) {
    throw new Error('Unsupported reaction emoji. Use a common basic emoji, a documented alias, or a whitelisted emoji ID.');
  }
  const raw = input.trim();
  const basic = raw.endsWith('\ufe0f') && [...raw].length === 2 ? raw.slice(0, -1) : raw;
  // QQ's documented reaction question mark is U+2754, rather than U+2753.
  const normalized = basic === '❓' ? '❔' : basic;
  if (normalized === '10067') {
    throw new Error('Unsupported reaction emoji ID 10067. Use question, ❔, or 10068.');
  }
  const lower = normalized.toLowerCase();
  const entry = entries.find(([alias, emoji, id]) => lower === alias || normalized === emoji || lower === emoji.toLowerCase() || normalized === id);
  if (!entry) {
    throw new Error('Unsupported reaction emoji. Supported aliases: ' + entries.map(item => item[0]).join(', ') + '. Compound emoji are unsupported.');
  }
  return { emojiId: entry[2], emoji: entry[1] };
}

export function reactionLabel(id: string): string {
  return id === '10067' ? '❓' : entries.find(item => item[2] === id)?.[1] ?? id;
}

export function validateReactionRequest(input: unknown): Required<ReactionRequest> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Reaction request must be an object.');
  }
  const value = input as Record<string, unknown>;
  if (Object.keys(value).some(key => !['messageId', 'emoji', 'action'].includes(key))
    || typeof value.messageId !== 'string' || !value.messageId || value.messageId.length > 200
    || typeof value.emoji !== 'string'
    || (value.action !== undefined && !['add', 'remove'].includes(String(value.action)))) {
    throw new Error('Invalid reaction messageId, emoji, or action.');
  }
  normalizeReactionEmoji(value.emoji);
  return { messageId: value.messageId, emoji: value.emoji, action: (value.action as 'add' | 'remove') ?? 'add' };
}

export function parseReactionNotice(input: unknown, target: { type: string; id: string }): ReactionNotice | null {
  if (!input || typeof input !== 'object' || Array.isArray(input) || target.type !== 'group') return null;
  const value = input as Record<string, unknown>;
  const id = (field: unknown) =>
    typeof field === 'string' && field.length > 0 && field.length <= 200 ? field
      : typeof field === 'number' && Number.isSafeInteger(field) ? String(field) : null;
  if (value.post_type !== 'notice' || value.notice_type !== 'group_msg_emoji_like'
    || id(value.group_id) !== target.id || !Array.isArray(value.likes) || value.likes.length > 100
    || typeof value.time !== 'number' || !Number.isFinite(value.time)) {
    return null;
  }
  // Standard NapCat emits boolean `is_add`; some adapters emit `sub_type: "add" | "remove"`.
  let action: 'add' | 'remove' | null = null;
  if (value.sub_type === 'add' || value.sub_type === 'remove') action = value.sub_type;
  else if (typeof value.is_add === 'boolean') action = value.is_add ? 'add' : 'remove';
  else if (value.likes.length && typeof (value.likes[0] as { is_add?: unknown } | null)?.is_add === 'boolean') {
    action = (value.likes[0] as { is_add: boolean }).is_add ? 'add' : 'remove';
  }
  if (!action) return null;

  const messageId = id(value.message_id), userId = id(value.user_id), selfId = id(value.self_id);
  if (!messageId || !userId || !selfId) return null;
  const likes: Array<{ emojiId: string; count: number }> = [];
  for (const raw of value.likes) {
    if (!raw || typeof raw !== 'object') return null;
    const like = raw as Record<string, unknown>, emojiId = id(like.emoji_id);
    if (!emojiId || !/^\d{1,10}$/u.test(emojiId) || !Number.isSafeInteger(like.count) || (like.count as number) < 0) return null;
    likes.push({ emojiId, count: like.count as number });
  }
  return { messageId, userId, selfId, time: value.time, action, likes };
}
