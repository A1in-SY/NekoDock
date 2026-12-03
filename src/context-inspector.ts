import type { ContextSnapshot } from './context-inspector-contract.js';

export const CONTEXT_SNAPSHOT_MAX_BYTES = 1024 * 1024;
const PRIVATE_KEY = /^(?:authorization|proxy.?authorization|cookies?|set.?cookie|api.?key|access.?token|refresh.?token|password|secret|signature|thinking.?signature|encrypted.?content|thought.?signature|reasoning.?signature)$/iu;
const REDACTED = '[redacted]';

/** Scrub JSON fragments too, including quotes escaped through nested JSON strings. */
function scrubSecretAssignments(input: string): string {
  const assignments = /\b((?:proxy[ _-]?)?password|api[ _-]?key|access[ _-]?token|cookie|set-cookie|(?:(?:thinking|thought|reasoning)[ _-]?)?signature|encrypted_content)(?:\\*["'])?\s*[:=]\s*/giu;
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
  const configured = [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length);
  const seen = new WeakSet<object>();
  const text = (input: string): string => {
    const trimmedInput = input.trim();
    if ((trimmedInput.startsWith('{') || trimmedInput.startsWith('[')) && input.length < 8 * CONTEXT_SNAPSHOT_MAX_BYTES) {
      try {
        const parsed:unknown=JSON.parse(input),scrubbed=visit(parsed,1);
        return JSON.stringify(parsed)===JSON.stringify(scrubbed)?input:JSON.stringify(scrubbed);
      } catch { /* Plain text is scrubbed below. */ }
    }
    let result = input;
    for (const secret of configured) result = result.split(secret).join(REDACTED);
    result = result.replace(/\bBearer\s+[A-Za-z0-9._~+\/=:-]+/giu, `Bearer ${REDACTED}`)
      .replace(/\b(?:sk|th)-[A-Za-z0-9_-]+/gu, REDACTED)
      .replace(/(?:data:[^\s;"'<>]*;base64,|base64:\/\/)[A-Za-z0-9+/_=\-\r\n]+/giu, '[media omitted]')
      .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/giu, '$1[redacted]@')
      .replace(/\b(?:Cookie|Set-Cookie)\s*:\s*[^\r\n]+/giu, 'Cookie: [redacted]');
    return scrubSecretAssignments(result);
  };
  const visit = (item: unknown, depth: number): unknown => {
    if (depth > 64) return '[nested content omitted]';
    if (typeof item === 'string') return text(item);
    if (item === null || typeof item === 'boolean' || typeof item === 'number') return item;
    if (typeof item !== 'object') return undefined;
    if (ArrayBuffer.isView(item) || item instanceof ArrayBuffer) return { type: 'binary', byteLength: item.byteLength, omitted: true };
    if (seen.has(item)) return '[circular content omitted]';
    seen.add(item);
    try {
      if (Array.isArray(item)) return item.map(child => visit(child, depth + 1));
      const record = item as Record<string, unknown>;
      if ((record.type === 'image' || record.type === 'input_image' || record.type === 'image_url') && (typeof record.data === 'string' || typeof record.image_url === 'string' || typeof record.url === 'string')) {
        const encoded = typeof record.data === 'string' ? record.data : typeof record.image_url === 'string' ? record.image_url : record.url as string;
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
          const kind=bytes.toString('ascii',12,16);
          if(kind==='VP8X') { dimensions.width=1+bytes.readUIntLE(24,3);dimensions.height=1+bytes.readUIntLE(27,3); }
          else if(kind==='VP8 '&&bytes[23]===0x9d&&bytes[24]===0x01&&bytes[25]===0x2a) { dimensions.width=bytes.readUInt16LE(26)&0x3fff;dimensions.height=bytes.readUInt16LE(28)&0x3fff; }
          else if(kind==='VP8L'&&bytes[20]===0x2f) { const bits=bytes.readUInt32LE(21);dimensions.width=(bits&0x3fff)+1;dimensions.height=((bits>>>14)&0x3fff)+1; }
        } else if (bytes && bytes[0]===0xff && bytes[1]===0xd8) {
          for(let offset=2;offset+4<=bytes.length;) {
            if(bytes[offset]!==0xff)break;
            const marker=bytes[offset+1]!;
            if(marker===0xff){offset++;continue;}
            if(marker===0xd9||marker===0xda)break;
            const length=bytes.readUInt16BE(offset+2);
            if(length<2||offset+2+length>bytes.length)break;
            if([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)&&length>=7) {
              dimensions.height=bytes.readUInt16BE(offset+5);dimensions.width=bytes.readUInt16BE(offset+7);break;
            }
            offset+=2+length;
          }
        }
        return { type: record.type, mimeType: text(String(record.mimeType ?? /^data:([^;]+)/u.exec(encoded)?.[1] ?? 'image/unknown')),
          ...(encodedBytes===undefined?{}:{ byteLength: encodedBytes }), ...dimensions, omitted: true,
          ...(!binary ? { reference: text(encoded) } : {}),
          ...(typeof record.mediaId === 'string' ? { mediaId: text(record.mediaId) } : {}),
          ...(typeof record.path === 'string' ? { path: text(record.path) } : {}) };
      }
      const output: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(record)) {
        if (PRIVATE_KEY.test(key)) continue;
        output[text(key)] = visit(child, depth + 1);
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
  if (size() <= maxBytes) return result;
  result.truncated = true;
  // Wire payload duplicates the structured context; omit it before trimming messages.
  delete result.providerPayload;
  if (size() <= maxBytes) return result;
  const candidates = result.messages.filter(message => message.source !== 'new_input' && message.source !== 'temporary_memory');
  for (const message of candidates) {
    const original = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
    if (original.length < 512) continue;
    message.content = `${original.slice(0, 192)}\n[content truncated]\n${original.slice(-192)}`;
    message.truncated = true; message.originalLength = original.length;
    if (size() <= maxBytes) return result;
  }
  throw new Error('CONTEXT_SNAPSHOT_PROTECTED_CONTENT_EXCEEDS_LIMIT');
}
