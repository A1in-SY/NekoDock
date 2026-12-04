import type { ContextSnapshot } from './context-inspector-contract.js';

export const CONTEXT_SNAPSHOT_MAX_BYTES = 1024 * 1024;
const PRIVATE_KEY = /^(?:(?:x[_-])?api[_-]?key|(?:proxy[_-]?)?authorization|(?:session[_-]?)?cookies?|set[_-]?cookie|(?:access|refresh|auth|session|worker|napcat|bearer)[_-]?token|(?:proxy[_-]?)?password|(?:client[_-]?)?secret|private[_-]?key|(?:(?:thinking|thought|reasoning)[_-]?)?signature|encrypted[_-]?content|reasoning[_-]?details)$/iu;
const CAMEL_PRIVATE_KEY = /(?:ApiKey|Password|Secret|PrivateKey|Cookie|SetCookie|Authorization|ReasoningDetails|EncryptedContent|Signature|(?:Access|Refresh|Auth|Session|Worker|Napcat)Token)$/u;
const REDACTED = '[redacted]';

function isPrivateKey(key: string): boolean {
  return PRIVATE_KEY.test(key) || CAMEL_PRIVATE_KEY.test(key);
}

/** Scrub JSON fragments too, including quotes escaped through nested JSON strings. */
function scrubSecretAssignments(input: string): string {
  const assignments = /\b((?:proxy[ _-]?)?password|(?:x[ _-]?)?api[ _-]?key|(?:access|refresh|auth|session)[ _-]?token|(?:client[ _-]?)?secret|cookie|set-cookie|(?:(?:thinking|thought|reasoning)[ _-]?)?signature|encrypted_content)(?:\\*["'])?\s*[:=]\s*/giu;
  let output = '', copied = 0;
  for (let match = assignments.exec(input); match; match = assignments.exec(input)) {
    const valueStart = assignments.lastIndex;
    let quoteAt = valueStart;
    while (input[quoteAt] === '\\') quoteAt++;
    const quote = input[quoteAt];
    let end = valueStart;
    if (quote === '"' || quote === "'") {
      const openingSlashes = quoteAt - valueStart;
      let slashes = 0;
      end = input.length;
      for (let cursor = quoteAt + 1; cursor < input.length; cursor++) {
        if (input[cursor] === '\\') { slashes++; continue; }
        // A quoted value at escape depth n ends after n (mod 2n + 2) slashes.
        if (input[cursor] === quote && slashes % (2 * (openingSlashes + 1)) === openingSlashes) { end = cursor + 1; break; }
        slashes = 0;
      }
    } else {
      while (end < input.length && !/[\s,;}]/u.test(input[end]!)) end++;
    }
    output += input.slice(copied, match.index) + match[1] + '=' + REDACTED;
    copied = end; assignments.lastIndex = Math.max(end, valueStart);
  }
  return output + input.slice(copied);
}

/** Copy and scrub at the observation boundary; model inputs are never mutated. */
export function sanitizeInspection<T>(value: T, secrets: readonly string[] = []): T {
  const configured = [...new Set(secrets.filter(secret => typeof secret === 'string' && secret.length >= 4))].sort((a, b) => b.length - a.length);
  const keySecrets = configured.filter(secret => secret.length >= 8);
  const seen = new WeakSet<object>();
  const scrubString = (input: string, activeSecrets: readonly string[]): string => {
    let result = input;
    for (const secret of activeSecrets) result = result.split(secret).join(REDACTED);
    result = result
      .replace(/\b((?:Proxy-)?Authorization\s*:\s*)(?:Bearer|Basic)\s+[A-Za-z0-9._~+\/=:-]+/giu, `$1${REDACTED}`)
      .replace(/\bBearer\s+[A-Za-z0-9._~+\/=:-]+/giu, `Bearer ${REDACTED}`)
      .replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gu, `Basic ${REDACTED}`)
      .replace(/\b(?:sk|th)-[A-Za-z0-9_-]{8,}\b/gu, REDACTED)
      .replace(/(?:data:[^\s;"'<>]*;base64,|base64:\/\/)[A-Za-z0-9+/_=-]+/giu, '[media omitted]')
      .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/giu, '$1[redacted]@')
      .replace(/\b(?:Cookie|Set-Cookie)\s*:\s*[^\r\n]+/giu, 'Cookie: [redacted]');
    return scrubSecretAssignments(result);
  };
  const text = (input: string, depth: number, isKey = false): string => {
    const trimmedInput = input.trim();
    if (!isKey && depth < 64 && (trimmedInput.startsWith('{') || trimmedInput.startsWith('[')) && input.length < 8 * CONTEXT_SNAPSHOT_MAX_BYTES) {
      try {
        const parsed: unknown = JSON.parse(input);
        const scrubbed = visit(parsed, depth + 1);
        return JSON.stringify(parsed) === JSON.stringify(scrubbed) ? input : JSON.stringify(scrubbed);
      } catch { /* Plain text is scrubbed below. */ }
    }
    return scrubString(input, isKey ? keySecrets : configured);
  };
  const visit = (item: unknown, depth: number): unknown => {
    if (depth > 64) return '[nested content omitted]';
    if (typeof item === 'string') return text(item, depth);
    if (item === null || typeof item === 'boolean' || typeof item === 'number') return item;
    if (typeof item !== 'object') return undefined;
    if (ArrayBuffer.isView(item) || item instanceof ArrayBuffer) return { type: 'binary', byteLength: item.byteLength, omitted: true };
    if (seen.has(item)) return '[circular content omitted]';
    seen.add(item);
    try {
      if (Array.isArray(item)) return item.map(child => visit(child, depth + 1));
      const record = item as Record<string, unknown>;
      if (record.type === 'reasoning.encrypted') {
        return { type: 'reasoning.encrypted', omitted: true };
      }
      const imageUrlObj = record.image_url && typeof record.image_url === 'object' && !Array.isArray(record.image_url)
        ? record.image_url as Record<string, unknown> : undefined;
      const imageUrlString = typeof record.image_url === 'string'
        ? record.image_url
        : typeof imageUrlObj?.url === 'string'
          ? imageUrlObj.url
          : undefined;
      if ((record.type === 'image' || record.type === 'input_image' || record.type === 'image_url')
        && (typeof record.data === 'string' || imageUrlString !== undefined || typeof record.url === 'string')) {
        const encoded = typeof record.data === 'string' ? record.data : imageUrlString ?? (record.url as string);
        const base64 = encoded.startsWith('data:') ? encoded.slice(encoded.indexOf(',') + 1) : encoded;
        const binary = typeof record.data === 'string' || encoded.startsWith('data:');
        // Decode only a bounded header; the original media may be many MiB.
        const encodedBytes = binary ? Buffer.byteLength(base64, 'base64') : undefined;
        const bytes = binary ? Buffer.from(base64.slice(0, 88_000), 'base64') : undefined;
        const dimensions: Record<string, number> = {};
        if (bytes && bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
          dimensions.width = bytes.readUInt32BE(16); dimensions.height = bytes.readUInt32BE(20);
        } else if (bytes && bytes.length >= 10 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) {
          dimensions.width = bytes.readUInt16LE(6); dimensions.height = bytes.readUInt16LE(8);
        } else if (bytes && bytes.length >= 30 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
          const kind = bytes.toString('ascii', 12, 16);
          if (kind === 'VP8X') { dimensions.width = 1 + bytes.readUIntLE(24, 3); dimensions.height = 1 + bytes.readUIntLE(27, 3); }
          else if (kind === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) { dimensions.width = bytes.readUInt16LE(26) & 0x3fff; dimensions.height = bytes.readUInt16LE(28) & 0x3fff; }
          else if (kind === 'VP8L' && bytes[20] === 0x2f) { const bits = bytes.readUInt32LE(21); dimensions.width = (bits & 0x3fff) + 1; dimensions.height = ((bits >>> 14) & 0x3fff) + 1; }
        } else if (bytes && bytes[0] === 0xff && bytes[1] === 0xd8) {
          for (let offset = 2; offset + 4 <= bytes.length;) {
            if (bytes[offset] !== 0xff) break;
            const marker = bytes[offset + 1]!;
            if (marker === 0xff) { offset++; continue; }
            if (marker === 0xd9 || marker === 0xda) break;
            const length = bytes.readUInt16BE(offset + 2);
            if (length < 2 || offset + 2 + length > bytes.length) break;
            if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker) && length >= 7) {
              dimensions.height = bytes.readUInt16BE(offset + 5); dimensions.width = bytes.readUInt16BE(offset + 7); break;
            }
            offset += 2 + length;
          }
        }
        return {
          type: record.type,
          mimeType: text(String(record.mimeType ?? /^data:([^;]+)/u.exec(encoded)?.[1] ?? 'image/unknown'), depth + 1),
          ...(encodedBytes === undefined ? {} : { byteLength: encodedBytes }),
          ...dimensions,
          omitted: true,
          ...(!binary ? { reference: text(encoded, depth + 1) } : {}),
          ...(typeof record.mediaId === 'string' ? { mediaId: text(record.mediaId, depth + 1) } : {}),
          ...(typeof record.path === 'string' ? { path: text(record.path, depth + 1) } : {}),
        };
      }
      const output: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(record)) {
        if (isPrivateKey(key)) continue;
        output[text(key, depth + 1, true)] = visit(child, depth + 1);
      }
      return output;
    } finally { seen.delete(item); }
  };
  return visit(value, 0) as T;
}

/** Preserve protected input; drop an oversized observation if that alone exceeds the cap. */
export function boundContextSnapshot(snapshot: ContextSnapshot, maxBytes = CONTEXT_SNAPSHOT_MAX_BYTES): ContextSnapshot {
  const result = structuredClone(snapshot);
  const size = () => Buffer.byteLength(JSON.stringify(result));
  let current = size();
  if (current <= maxBytes) return result;
  result.truncated = true;
  // Wire payload duplicates the structured context; omit it before trimming messages.
  if (result.providerPayload !== undefined) {
    delete result.providerPayload;
    current = size();
    if (current <= maxBytes) return result;
  }
  const isProtected = (message: ContextSnapshot['messages'][number]) =>
    message.source === 'new_input' || message.source === 'temporary_memory';
  for (const message of result.messages) {
    if (isProtected(message)) continue;
    const before = Buffer.byteLength(JSON.stringify(message));
    const original = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
    if (original.length < 512) continue;
    message.content = `${original.slice(0, 192)}\n[content truncated]\n${original.slice(-192)}`;
    message.truncated = true;
    message.originalLength = original.length;
    const after = Buffer.byteLength(JSON.stringify(message));
    current -= Math.max(0, before - after);
    if (current <= maxBytes) {
      current = size();
      if (current <= maxBytes) return result;
    }
  }
  current = size();
  if (current <= maxBytes) return result;
  // Many short historical messages can still exceed the byte cap; collapse the oldest ones.
  const collapsibleIndexes = result.messages
    .map((message, index) => (!isProtected(message) ? index : -1))
    .filter(index => index >= 0);
  if (collapsibleIndexes.length) {
    const collapsed = new Set<number>();
    for (const index of collapsibleIndexes) {
      const removedBytes = Buffer.byteLength(JSON.stringify(result.messages[index]!)) + 1;
      collapsed.add(index);
      current -= removedBytes;
      if (current + 180 <= maxBytes) break;
    }
    const kept = result.messages.filter((_, index) => !collapsed.has(index));
    const omittedNotice: ContextSnapshot['messages'][number] = {
      index: 0,
      role: 'user',
      source: 'history',
      estimatedTokens: 0,
      truncated: true,
      content: `[${collapsed.size} earlier historical message(s) omitted to fit snapshot size limit]`,
    };
    result.messages = [omittedNotice, ...kept].map((message, index) => ({ ...message, index: index + 1 }));
    if (size() <= maxBytes) return result;
  }
  throw new Error('CONTEXT_SNAPSHOT_PROTECTED_CONTENT_EXCEEDS_LIMIT');
}
