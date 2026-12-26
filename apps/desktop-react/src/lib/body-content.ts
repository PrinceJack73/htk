/**
 * Content-aware body helpers (TypeScript port of
 * apps/desktop/lib/src/body/body_content.dart).
 *
 * Pure browser-safe functions: no Node APIs. gRPC decompression uses the
 * renderer's DecompressionStream when available.
 */
import { decodeBase64, looksBinary } from './format';

export type BodyKind =
  | 'json'
  | 'text'
  | 'html'
  | 'xml'
  | 'image'
  | 'form'
  | 'multipart'
  | 'grpc'
  | 'protobuf'
  | 'binary';

export const BODY_HEX_RENDER_LIMIT = 256 * 1024;
export const BODY_JSON_TREE_LIMIT = 256 * 1024;
/** Only truly pathological raw bodies are clipped; 1 MB+ bodies render interactively. */
export const BODY_RAW_RENDER_LIMIT = 128 * 1024 * 1024;
export const BODY_MAX_PARTS = 50;
export const BODY_MAX_GRPC_MESSAGES = 50;
export const BODY_MAX_JSON_CHILDREN = 200;
export const BODY_MAX_JSON_DEPTH = 512;
/**
 * JSON trees expand all nodes by default. Kept for compatibility with callers
 * that referenced the old 1,000-node default cap.
 */
export const BODY_JSON_TREE_DEFAULT_NODE_LIMIT = Number.POSITIVE_INFINITY;
export const BODY_MAX_SCALAR_CHARS = 400;
export const BODY_MAX_PROTOBUF_DEPTH = 8;
export const BODY_MAX_PROTOBUF_FIELDS = 512;

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  return decodeBase64(base64);
}

export function utf8ToBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

export function base64ToText(base64: string): string {
  return bytesToText(decodeBase64(base64));
}

export function bytesToText(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

export function textToBase64(text: string): string {
  return bytesToBase64(utf8ToBytes(text));
}

function essence(contentType: string | null | undefined): string {
  if (!contentType) return '';
  const semicolon = contentType.indexOf(';');
  const value = semicolon < 0 ? contentType : contentType.slice(0, semicolon);
  return value.trim().toLowerCase();
}

/** Detect a BodyKind from declared content type, sniffing bytes when absent. */
export function detectBodyKind(contentType: string | null | undefined, bytes: Uint8Array): BodyKind {
  const type = essence(contentType);
  if (type) {
    if (type.startsWith('application/grpc')) return 'grpc';
    if (type.includes('protobuf')) return 'protobuf';
    if (type.startsWith('multipart/')) return 'multipart';
    if (type === 'application/x-www-form-urlencoded') return 'form';
    if (type === 'text/html' || type === 'application/xhtml+xml') return 'html';
    if (type.startsWith('image/')) return 'image';
    if (type === 'text/xml' || type === 'application/xml' || type.endsWith('+xml')) return 'xml';
    if (type === 'application/json' || type.endsWith('+json')) return 'json';
    if (type.startsWith('text/')) return 'text';
  }
  return sniffBodyKind(bytes);
}

function jsonSource(text: string): string {
  let source = text.trim();
  if (source.startsWith('\uFEFF')) source = source.slice(1).trimStart();
  return source;
}

export function tryDecodeJson(text: string): { valid: boolean; value: unknown } {
  const source = jsonSource(text);
  if (!source) return { valid: false, value: null };
  try {
    return { valid: true, value: JSON.parse(source) };
  } catch {
    return { valid: false, value: null };
  }
}

export function isJson(text: string): boolean {
  return tryDecodeJson(text).valid;
}

export function prettyPrintJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** Pretty-print raw JSON text, or null when it is not valid JSON. */
export function prettyJsonText(text: string): string | null {
  const decoded = tryDecodeJson(text);
  if (!decoded.valid) return null;
  return prettyPrintJson(decoded.value);
}

/** Conservative heuristic for whether bytes should be shown as text. */
export function isProbablyText(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return true;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return false;
  }
  let controls = 0;
  let length = 0;
  for (const char of text) {
    length += 1;
    const code = char.codePointAt(0) ?? 0;
    if (code === 0x00) return false;
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) controls += 1;
    else if (code === 0x7f) controls += 1;
  }
  return controls === 0 || controls * 100 <= length * 2;
}

function sniffBodyKind(bytes: Uint8Array): BodyKind {
  if (bytes.length === 0) return 'text';
  if (!isProbablyText(bytes)) return 'binary';
  const text = bytesToText(bytes);
  const candidate = jsonSource(text);
  if (candidate.startsWith('{') || candidate.startsWith('[')) {
    const value = tryDecodeJson(text);
    if (value.valid && value.value !== null && typeof value.value === 'object') return 'json';
  }
  return 'text';
}

export function usesBinaryFallback(bytes: Uint8Array): boolean {
  return looksBinary(bytes);
}

/** Human-readable byte count matching the capture list formatting. */
export function describeBytes(length: number): string {
  const count = length < 0 ? 0 : length;
  if (count < 1024) return `${count} B`;
  const units = ['kB', 'MB', 'GB', 'TB'];
  let value = count / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

/** Classic 16-byte-per-row hex dump with an ASCII gutter. */
export function hexDump(bytes: Uint8Array, maxBytes = 256 * 1024): string {
  const limit = maxBytes < 0 ? 0 : maxBytes;
  const shown = bytes.length <= limit ? bytes.length : limit;
  const lines: string[] = [];
  for (let offset = 0; offset < shown; offset += 16) {
    const end = Math.min(offset + 16, shown);
    const slots: string[] = [];
    let ascii = '';
    for (let slot = 0; slot < 16; slot += 1) {
      const index = offset + slot;
      if (index < end) {
        const byte = bytes[index];
        slots.push(byte.toString(16).padStart(2, '0'));
        ascii += byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : '.';
      } else {
        slots.push('  ');
      }
    }
    const hexOffset = offset.toString(16).padStart(8, '0');
    lines.push(`${hexOffset}  ${slots.join(' ')}  |${ascii}|`);
  }
  if (shown < bytes.length) {
    if (lines.length > 0) lines.push('');
    lines.push(`… truncated: showing ${shown} of ${bytes.length} bytes`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Form bodies
// ---------------------------------------------------------------------------

function decodeFormComponent(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return value;
  }
}

export function parseFormBody(body: string): [string, string][] {
  const pairs: [string, string][] = [];
  for (const pair of body.split('&')) {
    if (!pair) continue;
    const equals = pair.indexOf('=');
    const key = equals < 0 ? pair : pair.slice(0, equals);
    const value = equals < 0 ? '' : pair.slice(equals + 1);
    pairs.push([decodeFormComponent(key), decodeFormComponent(value)]);
  }
  return pairs;
}

// ---------------------------------------------------------------------------
// Multipart bodies
// ---------------------------------------------------------------------------

export interface MultipartPart {
  headers: Record<string, string>;
  name: string;
  filename: string | null;
  contentType: string | null;
  body: Uint8Array;
}

function boundaryOf(contentType: string): string | null {
  const match = /boundary\s*=\s*(?:"([^"]*)"|([^;]*))/i.exec(contentType);
  if (!match) return null;
  if (match[1] !== undefined) return match[1];
  const value = (match[2] ?? '').trim();
  return value || null;
}

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array, from: number): number {
  if (needle.length === 0) return from;
  const limit = haystack.length - needle.length;
  outer: for (let i = Math.max(0, from); i <= limit; i += 1) {
    if (haystack[i] !== needle[0]) continue;
    for (let j = 1; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function parseHeaderParameters(value: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!value) return result;
  let index = value.indexOf(';');
  if (index < 0) return result;
  while (index < value.length) {
    index += 1;
    while (index < value.length && (value[index] === ' ' || value[index] === '\t')) index += 1;
    const keyStart = index;
    while (index < value.length) {
      const unit = value.charCodeAt(index);
      if (unit === 0x3d || unit === 0x3b || unit === 0x20 || unit === 0x09) break;
      index += 1;
    }
    const key = value.slice(keyStart, index).trim().toLowerCase();
    while (index < value.length && (value[index] === ' ' || value[index] === '\t')) index += 1;
    if (!key || index >= value.length || value[index] !== '=') {
      const next = value.indexOf(';', index);
      if (next < 0) break;
      index = next;
      continue;
    }
    index += 1;
    while (index < value.length && (value[index] === ' ' || value[index] === '\t')) index += 1;
    let parsed = '';
    if (index < value.length && value[index] === '"') {
      index += 1;
      while (index < value.length) {
        const unit = value[index];
        if (unit === '\\' && index + 1 < value.length) {
          parsed += value[index + 1];
          index += 2;
          continue;
        }
        if (unit === '"') {
          index += 1;
          break;
        }
        parsed += unit;
        index += 1;
      }
      const next = value.indexOf(';', index);
      index = next < 0 ? value.length : next;
    } else {
      const next = value.indexOf(';', index);
      const end = next < 0 ? value.length : next;
      parsed = value.slice(index, end).trim();
      index = end;
    }
    if (key) result[key] = parsed;
  }
  const extended = result['filename*'];
  if (extended !== undefined) {
    const marker = extended.indexOf("''");
    const encoded = marker >= 0 ? extended.slice(marker + 2) : extended;
    try {
      result.filename = decodeURIComponent(encoded);
    } catch {
      // keep plain filename when percent-decoding fails
    }
  }
  return result;
}

interface MultipartDelimiter {
  start: number;
  contentStart: number;
  closing: boolean;
}

export function parseMultipart(contentType: string, bytes: Uint8Array): MultipartPart[] {
  try {
    const boundary = boundaryOf(contentType);
    if (!boundary || bytes.length === 0) return [];
    const delimiter = utf8ToBytes(`--${boundary}`);
    const delimiters: MultipartDelimiter[] = [];
    let search = 0;
    while (true) {
      const index = indexOfBytes(bytes, delimiter, search);
      if (index < 0) break;
      search = index + delimiter.length;
      if (index > 0 && bytes[index - 1] !== 0x0a) continue;
      let cursor = index + delimiter.length;
      let closing = false;
      if (cursor + 1 < bytes.length && bytes[cursor] === 0x2d && bytes[cursor + 1] === 0x2d) {
        closing = true;
        cursor += 2;
      }
      while (cursor < bytes.length && (bytes[cursor] === 0x20 || bytes[cursor] === 0x09)) cursor += 1;
      let contentStart: number;
      if (
        cursor + 1 < bytes.length &&
        bytes[cursor] === 0x0d &&
        bytes[cursor + 1] === 0x0a
      ) {
        contentStart = cursor + 2;
      } else if (cursor < bytes.length && bytes[cursor] === 0x0a) {
        contentStart = cursor + 1;
      } else if (cursor >= bytes.length) {
        contentStart = cursor;
      } else {
        continue;
      }
      delimiters.push({ start: index, contentStart, closing });
      if (closing) break;
      search = contentStart;
    }
    const parts: MultipartPart[] = [];
    for (let i = 0; i < delimiters.length; i += 1) {
      const current = delimiters[i];
      if (current.closing) continue;
      const next = i + 1 < delimiters.length ? delimiters[i + 1] : null;
      const end = next ? next.start : bytes.length;
      if (end < current.contentStart) continue;
      let bodyEnd = end;
      if (bodyEnd > current.contentStart && bytes[bodyEnd - 1] === 0x0a) {
        bodyEnd -= 1;
        if (bodyEnd > current.contentStart && bytes[bodyEnd - 1] === 0x0d) bodyEnd -= 1;
      } else if (bodyEnd > current.contentStart && bytes[bodyEnd - 1] === 0x0d) {
        bodyEnd -= 1;
      }
      const segment = bytes.subarray(current.contentStart, bodyEnd);
      // Split headers / body at the first blank line.
      let position = 0;
      let bodyOffset = 0;
      let headerEnd = segment.length;
      let foundSplit = false;
      while (position <= segment.length) {
        let newline = -1;
        for (let k = position; k < segment.length; k += 1) {
          if (segment[k] === 0x0a) {
            newline = k;
            break;
          }
        }
        if (newline < 0) break;
        let lineEnd = newline;
        if (lineEnd > position && segment[lineEnd - 1] === 0x0d) lineEnd -= 1;
        if (lineEnd === position) {
          headerEnd = position;
          bodyOffset = newline + 1;
          foundSplit = true;
          break;
        }
        position = newline + 1;
      }
      if (!foundSplit) {
        headerEnd = segment.length;
        bodyOffset = segment.length;
      }
      const headerText = bytesToText(segment.subarray(0, headerEnd));
      const headers: Record<string, string> = {};
      for (const rawLine of headerText.split('\n')) {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (!line) continue;
        const colon = line.indexOf(':');
        if (colon <= 0) continue;
        const name = line.slice(0, colon).trim().toLowerCase();
        if (!name) continue;
        headers[name] = line.slice(colon + 1).trim();
      }
      const disposition = parseHeaderParameters(headers['content-disposition']);
      parts.push({
        headers,
        name: disposition.name ?? '',
        filename: disposition.filename ?? null,
        contentType: headers['content-type'] ?? null,
        body: segment.subarray(Math.min(bodyOffset, segment.length)),
      });
    }
    return parts;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// gRPC / gRPC-Web
// ---------------------------------------------------------------------------

export interface GrpcMessage {
  compressed: boolean;
  payload: Uint8Array;
  decompressed?: boolean;
  decompressionError?: string;
}

export interface GrpcBody {
  messages: GrpcMessage[];
  trailers: Record<string, string>;
  trailingBytes: number;
  web: boolean;
  textEncoded: boolean;
  encoding: string | null;
  decompressed: boolean;
  compressionError?: string;
  error?: string;
}

export function isGrpcWebContentType(contentType: string | null | undefined): boolean {
  return essence(contentType).startsWith('application/grpc-web');
}

export function isGrpcTextContentType(contentType: string | null | undefined): boolean {
  return essence(contentType).startsWith('application/grpc-web-text');
}

export function isProtobufContentType(contentType: string | null | undefined): boolean {
  return essence(contentType).includes('protobuf');
}

function normalizeGrpcEncoding(encoding: string | null | undefined): string | null {
  if (!encoding) return null;
  const value = encoding.split(';')[0].trim().toLowerCase();
  return value || null;
}

function uint32be(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function decodeGrpcWebText(bytes: Uint8Array): { bytes: Uint8Array | null; error?: string } {
  let text = bytesToText(bytes).replace(/\s+/g, '');
  if (!text) return { bytes: new Uint8Array() };
  if (text.includes('-') || text.includes('_')) {
    return {
      bytes: null,
      error:
        'URL-safe base64 is not supported for gRPC-Web text; the body must use standard base64.',
    };
  }
  const remainder = text.length % 4;
  if (remainder === 1) return { bytes: null, error: 'Invalid base64 in gRPC-Web text body.' };
  if (remainder !== 0) text = text.padEnd(text.length + (4 - remainder), '=');
  try {
    return { bytes: decodeBase64(text) };
  } catch {
    return { bytes: null, error: 'Invalid base64 in gRPC-Web text body.' };
  }
}

function parseGrpcTrailerBlock(payload: Uint8Array, trailers: Record<string, string>): void {
  const text = bytesToText(payload);
  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name) trailers[name] = value;
  }
}

/**
 * Decode a native gRPC or gRPC-Web body into framed messages. Compressed
 * message payloads are kept raw here; call inflateGrpcBody to decompress.
 */
export function decodeGrpcBody(
  contentType: string | null | undefined,
  bytes: Uint8Array,
  options: { encoding?: string | null } = {},
): GrpcBody {
  const web = isGrpcWebContentType(contentType);
  const textEncoded = isGrpcTextContentType(contentType);
  let framing = bytes;
  const normalized = normalizeGrpcEncoding(options.encoding);
  if (textEncoded) {
    const decoded = decodeGrpcWebText(bytes);
    if (decoded.error || !decoded.bytes) {
      return {
        messages: [],
        trailers: {},
        trailingBytes: 0,
        web,
        textEncoded: true,
        encoding: normalized,
        decompressed: false,
        error: decoded.error ?? 'Invalid base64 in gRPC-Web text body.',
      };
    }
    framing = decoded.bytes;
  }
  const messages: GrpcMessage[] = [];
  const trailers: Record<string, string> = {};
  let offset = 0;
  while (offset + 5 <= framing.length) {
    const flag = framing[offset];
    const length = uint32be(framing, offset + 1);
    const start = offset + 5;
    const end = start + length;
    if (end > framing.length) break;
    const payload = framing.subarray(start, end);
    if (web && (flag & 0x80) !== 0) {
      parseGrpcTrailerBlock(payload, trailers);
    } else {
      messages.push({ compressed: (flag & 0x01) !== 0, payload });
    }
    offset = end;
  }
  let compressionError: string | undefined;
  if (normalized && normalized !== 'identity' && normalized !== 'gzip' && normalized !== 'deflate') {
    compressionError = `Unsupported grpc-encoding "${normalized}"; showing the compressed bytes. gzip and deflate are supported.`;
  }
  return {
    messages,
    trailers,
    trailingBytes: framing.length - offset,
    web,
    textEncoded,
    encoding: normalized,
    decompressed: false,
    compressionError,
  };
}

async function inflateWithStream(payload: Uint8Array, format: 'gzip' | 'deflate'): Promise<Uint8Array> {
  const StreamCtor = (globalThis as unknown as { DecompressionStream?: typeof DecompressionStream })
    .DecompressionStream;
  if (!StreamCtor) throw new Error('DecompressionStream is not available');
  const stream = new Blob([payload as BlobPart]).stream().pipeThrough(new StreamCtor(format));
  const buffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(buffer);
}

/**
 * Inflate compressed gRPC messages using grpc-encoding (gzip/deflate).
 * Never throws; per-message failures are reported on the message.
 */
export async function inflateGrpcBody(body: GrpcBody): Promise<GrpcBody> {
  const encoding = body.encoding;
  if (!encoding || encoding === 'identity' || body.compressionError) return body;
  if (encoding !== 'gzip' && encoding !== 'deflate') return body;
  if (!body.messages.some((message) => message.compressed)) return body;
  let anyDecompressed = false;
  const messages: GrpcMessage[] = [];
  for (const message of body.messages) {
    if (!message.compressed) {
      messages.push(message);
      continue;
    }
    try {
      const payload = await inflateWithStream(message.payload, encoding);
      anyDecompressed = true;
      messages.push({ ...message, payload, decompressed: true });
    } catch {
      messages.push({
        ...message,
        decompressionError: `Could not decompress the gRPC message with "${encoding}"; showing the compressed bytes.`,
      });
    }
  }
  return { ...body, messages, decompressed: anyDecompressed };
}

// ---------------------------------------------------------------------------
// Schema-less protobuf wire decoding
// ---------------------------------------------------------------------------

export function protobufWireTypeLabel(wireType: number): string {
  switch (wireType) {
    case 0:
      return 'varint';
    case 1:
      return '64-bit';
    case 2:
      return 'length-delimited';
    case 5:
      return '32-bit';
    default:
      return `wire ${wireType}`;
  }
}

export interface ProtobufField {
  number: number;
  wireType: number;
  varint?: bigint;
  fixed?: bigint;
  text?: string;
  bytes?: Uint8Array;
  message?: ProtobufField[];
  truncated?: boolean;
}

export interface ProtobufDecode {
  fields: ProtobufField[];
  consumed: number;
  error?: string;
  truncated: boolean;
}

const MAX_PROTOBUF_FIELD_NUMBER = 0x1fffffff;

interface ProtobufBudget {
  max: number;
  count: number;
}

class ProtobufReader {
  offset = 0;

  constructor(
    private readonly bytes: Uint8Array,
    private readonly budget: ProtobufBudget,
  ) {}

  private readVarint(): bigint | null {
    let result = 0n;
    for (let index = 0; index < 10; index += 1) {
      if (this.offset >= this.bytes.length) return null;
      const byte = this.bytes[this.offset];
      this.offset += 1;
      if (index < 9) {
        result |= BigInt(byte & 0x7f) << BigInt(7 * index);
      } else {
        result |= BigInt(byte & 0x01) << 63n;
      }
      if ((byte & 0x80) === 0) return result;
    }
    return null;
  }

  private readFixed(count: number): bigint {
    let value = 0n;
    for (let index = 0; index < count; index += 1) {
      value |= BigInt(this.bytes[this.offset + index]) << BigInt(8 * index);
    }
    this.offset += count;
    return value;
  }

  readMessage(depth: number, maxDepth: number): ProtobufDecode {
    const fields: ProtobufField[] = [];
    let error: string | undefined;
    let truncated = false;
    while (this.offset < this.bytes.length) {
      if (this.budget.count >= this.budget.max) {
        truncated = true;
        break;
      }
      const keyOffset = this.offset;
      const key = this.readVarint();
      if (key === null) {
        error = `Truncated field key at byte ${keyOffset}.`;
        break;
      }
      const number = Number(key >> 3n);
      const wireType = Number(key & 0x07n);
      if (number < 1 || number > MAX_PROTOBUF_FIELD_NUMBER) {
        error = `Invalid field number ${number} at byte ${keyOffset}.`;
        break;
      }
      if (wireType !== 0 && wireType !== 1 && wireType !== 2 && wireType !== 5) {
        error = `Unsupported wire type ${wireType} for field ${number} at byte ${keyOffset}.`;
        break;
      }
      this.budget.count += 1;
      if (wireType === 0) {
        const varintValue = this.readVarint();
        if (varintValue === null) {
          return { fields, consumed: this.offset, error: `Truncated varint for field ${number}.`, truncated };
        }
        fields.push({ number, wireType, varint: varintValue });
      } else if (wireType === 1) {
        if (this.offset + 8 > this.bytes.length) {
          return {
            fields,
            consumed: this.offset,
            error: `Truncated 64-bit value for field ${number}.`,
            truncated,
          };
        }
        fields.push({ number, wireType, fixed: this.readFixed(8) });
      } else if (wireType === 5) {
        if (this.offset + 4 > this.bytes.length) {
          return {
            fields,
            consumed: this.offset,
            error: `Truncated 32-bit value for field ${number}.`,
            truncated,
          };
        }
        fields.push({ number, wireType, fixed: this.readFixed(4) });
      } else {
        const lengthValue = this.readVarint();
        if (lengthValue === null) {
          return { fields, consumed: this.offset, error: `Truncated length for field ${number}.`, truncated };
        }
        if (lengthValue < 0n || lengthValue > BigInt(this.bytes.length - this.offset)) {
          return {
            fields,
            consumed: this.offset,
            error: `Length ${lengthValue} for field ${number} runs past the end of the message.`,
            truncated,
          };
        }
        const length = Number(lengthValue);
        const start = this.offset;
        const end = start + length;
        this.offset = end;
        const payload = this.bytes.subarray(start, end);
        const parsed = decodeLengthDelimited(
          payload,
          number,
          depth,
          maxDepth,
          this.budget,
        );
        fields.push(parsed.field);
        if (parsed.truncated) truncated = true;
      }
    }
    return { fields, consumed: this.offset, error, truncated };
  }
}

function decodeLengthDelimited(
  payload: Uint8Array,
  number: number,
  depth: number,
  maxDepth: number,
  budget: ProtobufBudget,
): { field: ProtobufField; truncated: boolean } {
  if (payload.length === 0) {
    return { field: { number, wireType: 2, bytes: payload }, truncated: false };
  }
  const text = printableText(payload);
  if (text !== null) {
    return { field: { number, wireType: 2, text }, truncated: false };
  }
  if (depth < maxDepth) {
    const nested = new ProtobufReader(payload, budget);
    const result = nested.readMessage(depth + 1, maxDepth);
    if (result.error === undefined && result.consumed === payload.length && result.fields.length > 0) {
      return {
        field: {
          number,
          wireType: 2,
          message: result.fields,
          truncated: result.truncated,
        },
        truncated: result.truncated,
      };
    }
  }
  return {
    field: {
      number,
      wireType: 2,
      bytes: payload,
      truncated: depth >= maxDepth,
    },
    truncated: depth >= maxDepth,
  };
}

function printableText(bytes: Uint8Array): string | null {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0x7f) return null;
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return null;
  }
  return text;
}

export function decodeProtobuf(
  bytes: Uint8Array,
  options: { maxDepth?: number; maxFields?: number } = {},
): ProtobufDecode {
  const maxDepth = options.maxDepth ?? BODY_MAX_PROTOBUF_DEPTH;
  const maxFields = options.maxFields ?? BODY_MAX_PROTOBUF_FIELDS;
  const budget: ProtobufBudget = { max: maxFields < 0 ? 0 : maxFields, count: 0 };
  return new ProtobufReader(bytes, budget).readMessage(0, maxDepth < 0 ? 0 : maxDepth);
}

export function unsignedBigInt(value: bigint, bits: number): bigint {
  return BigInt.asUintN(bits, value);
}

export function unsignedDecimal(value: bigint, bits: number): string {
  return unsignedBigInt(value, bits).toString();
}

export function unsignedHex(value: bigint, bits: number): string {
  const digits = bits / 4;
  return `0x${unsignedBigInt(value, bits).toString(16).padStart(digits, '0')}`;
}

export function compactHex(bytes: Uint8Array, maxBytes = 64): string {
  const shown = Math.min(bytes.length, maxBytes);
  const parts: string[] = [];
  for (let i = 0; i < shown; i += 1) parts.push(bytes[i].toString(16).padStart(2, '0'));
  const hex = parts.join(' ');
  return bytes.length > maxBytes ? `${hex} … (${bytes.length} B)` : hex;
}

// ---------------------------------------------------------------------------
// Image dimension sniffing (synchronous, no image decode required)
// ---------------------------------------------------------------------------

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let out = '';
  for (let i = 0; i < length && offset + i < bytes.length; i += 1) {
    out += String.fromCharCode(bytes[offset + i]);
  }
  return out;
}

function u16be(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function u32be(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function u16le(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function u32le(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

function jpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  let index = 2;
  while (index + 9 < bytes.length) {
    if (bytes[index] !== 0xff) {
      index += 1;
      continue;
    }
    let marker = bytes[index + 1];
    while (marker === 0xff) {
      index += 1;
      if (index + 1 >= bytes.length) return null;
      marker = bytes[index + 1];
    }
    if (marker === 0xd8 || marker === 0xd9) {
      index += 2;
      continue;
    }
    if (index + 4 > bytes.length) return null;
    const segmentLength = u16be(bytes, index + 2);
    if (segmentLength < 2) return null;
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (index + 9 > bytes.length) return null;
      const height = u16be(bytes, index + 5);
      const width = u16be(bytes, index + 7);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    index += 2 + segmentLength;
  }
  return null;
}

export function imageDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  try {
    if (
      bytes.length >= 24 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47
    ) {
      const width = u32be(bytes, 16);
      const height = u32be(bytes, 20);
      if (width > 0 && height > 0) return { width, height };
    }
    if (bytes.length >= 10 && ascii(bytes, 0, 3) === 'GIF') {
      const width = u16le(bytes, 6);
      const height = u16le(bytes, 8);
      if (width > 0 && height > 0) return { width, height };
    }
    if (bytes.length >= 26 && ascii(bytes, 0, 2) === 'BM') {
      const width = u32le(bytes, 18);
      const height = Math.abs(u32le(bytes, 22) | 0);
      if (width > 0 && height > 0) return { width, height };
    }
    if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
      const jpeg = jpegDimensions(bytes);
      if (jpeg) return jpeg;
    }
    if (
      bytes.length >= 30 &&
      ascii(bytes, 0, 4) === 'RIFF' &&
      ascii(bytes, 8, 4) === 'WEBP'
    ) {
      const chunk = ascii(bytes, 12, 4);
      if (chunk === 'VP8X') {
        const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
        const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
        return { width, height };
      }
      if (chunk === 'VP8L' && bytes[20] === 0x2f && bytes.length >= 25) {
        const bits = (bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24)) >>> 0;
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >> 14) & 0x3fff) + 1;
        return { width, height };
      }
      if (chunk === 'VP8 ') {
        const width = u16le(bytes, 26) & 0x3fff;
        const height = u16le(bytes, 28) & 0x3fff;
        if (width > 0 && height > 0) return { width, height };
      }
    }
    const text = bytesToText(bytes);
    if (text.trimStart().startsWith('<svg')) {
      const widthMatch = /\bwidth\s*=\s*["']\s*([0-9.]+)/i.exec(text);
      const heightMatch = /\bheight\s*=\s*["']\s*([0-9.]+)/i.exec(text);
      if (widthMatch && heightMatch) {
        const width = Number.parseFloat(widthMatch[1]);
        const height = Number.parseFloat(heightMatch[1]);
        if (width > 0 && height > 0) return { width: Math.round(width), height: Math.round(height) };
      }
      const viewBox = /\bviewBox\s*=\s*["']\s*[0-9.+-]+\s+[0-9.+-]+\s+([0-9.]+)\s+([0-9.]+)/i.exec(
        text,
      );
      if (viewBox) {
        const width = Number.parseFloat(viewBox[1]);
        const height = Number.parseFloat(viewBox[2]);
        if (width > 0 && height > 0) return { width: Math.round(width), height: Math.round(height) };
      }
    }
  } catch {
    // malformed images only lose optional metadata
  }
  return null;
}

/** Suggested file extension for a saved body. */
export function bodyExtension(kind: BodyKind, contentType: string | null | undefined): string {
  switch (kind) {
    case 'json':
      return 'json';
    case 'text':
    case 'form':
      return 'txt';
    case 'html':
      return 'html';
    case 'xml':
      return 'xml';
    case 'image':
      return imageExtension(contentType);
    case 'multipart':
    case 'grpc':
    case 'binary':
      return 'bin';
    case 'protobuf':
      return 'pb';
  }
}

export function imageExtension(contentType: string | null | undefined): string {
  const raw = contentType ?? '';
  const semicolon = raw.indexOf(';');
  const media = (semicolon < 0 ? raw : raw.slice(0, semicolon)).trim().toLowerCase();
  const slash = media.indexOf('/');
  let subtype = slash < 0 ? media : media.slice(slash + 1);
  subtype = subtype.split('+')[0];
  if (subtype === 'jpeg') return 'jpg';
  if (subtype === 'svg' || raw.toLowerCase().includes('svg')) return 'svg';
  if (subtype === 'x-icon' || subtype === 'vnd.microsoft.icon') return 'ico';
  const cleaned = subtype.replace(/[^a-z0-9]/g, '');
  return cleaned || 'img';
}

/** Monaco language id for a body's content type / text. */
export function bodyLanguage(contentType: string | null | undefined, text: string): string {
  const type = (contentType ?? '').toLowerCase();
  if (type.includes('json')) return 'json';
  if (type.includes('html')) return 'html';
  if (type.includes('xml')) return 'xml';
  if (type.includes('javascript')) return 'javascript';
  if (type.includes('css')) return 'css';
  if (type.includes('x-www-form-urlencoded')) return 'plaintext';
  const trimmed = text.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    if (isJson(trimmed)) return 'json';
  }
  return 'plaintext';
}

// ---------------------------------------------------------------------------
// Flattened JSON tree rows
// ---------------------------------------------------------------------------

export type JsonTreeRow =
  | {
      kind: 'node';
      depth: number;
      id: string;
      path: string;
      value: unknown;
      label: string | null;
      length: number;
      canExpand: boolean;
      expanded: boolean;
    }
  | { kind: 'more'; depth: number; hidden: number }
  | { kind: 'close'; depth: number; text: string };

export function flattenJsonTree(
  value: unknown,
  expanded: Set<string>,
  options: { maxChildren?: number; maxDepth?: number } = {},
): JsonTreeRow[] {
  const maxChildren = options.maxChildren ?? Number.POSITIVE_INFINITY;
  const maxDepth = options.maxDepth ?? BODY_MAX_JSON_DEPTH;
  const rows: JsonTreeRow[] = [];
  const visit = (
    node: unknown,
    id: string,
    path: string,
    depth: number,
    label: string | null,
  ) => {
    const isMap = node !== null && typeof node === 'object' && !Array.isArray(node);
    const isList = Array.isArray(node);
    const length = isMap
      ? Object.keys(node as Record<string, unknown>).length
      : isList
        ? (node as unknown[]).length
        : 0;
    const isExpanded = expanded.has(id);
    const canExpand = (isMap || isList) && length > 0 && depth < maxDepth;
    rows.push({
      kind: 'node',
      depth,
      id,
      path,
      value: node,
      label,
      length,
      canExpand,
      expanded: isExpanded,
    });
    if (!canExpand || !isExpanded) return;
    const shown = Math.min(length, maxChildren);
    let index = 0;
    if (isMap) {
      for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
        if (index >= shown) break;
        visit(child, `${id}|k${key.length}:${key}`, `${path}/${key}`, depth + 1, key);
        index += 1;
      }
    } else if (isList) {
      const list = node as unknown[];
      for (let i = 0; i < list.length && i < shown; i += 1) {
        const key = String(i);
        visit(list[i], `${id}|i${key.length}:${key}`, `${path}/${key}`, depth + 1, key);
      }
    }
    if (length > shown) rows.push({ kind: 'more', depth: depth + 1, hidden: length - shown });
    rows.push({ kind: 'close', depth: depth + 1, text: isMap ? '}' : ']' });
  };
  visit(value, 'root', 'root', 0, null);
  return rows;
}

export interface JsonTreeExpansion {
  ids: Set<string>;
  total: number;
  truncated: boolean;
}

/**
 * Collect expandable JSON node ids in tree traversal order.
 * Pass maxNodes to cap the initial default expansion for very large bodies;
 * total still reports all expandable nodes so callers can show how many exist.
 */
export function collectJsonTreeExpansion(
  value: unknown,
  options: { maxNodes?: number; maxChildren?: number; maxDepth?: number } = {},
): JsonTreeExpansion {
  const maxChildren = options.maxChildren ?? Number.POSITIVE_INFINITY;
  const maxDepth = options.maxDepth ?? BODY_MAX_JSON_DEPTH;
  const maxNodes = options.maxNodes ?? Number.POSITIVE_INFINITY;
  const ids = new Set<string>();
  let total = 0;
  const visit = (node: unknown, id: string, depth: number) => {
    const isMap = node !== null && typeof node === 'object' && !Array.isArray(node);
    const isList = Array.isArray(node);
    const length = isMap
      ? Object.keys(node as Record<string, unknown>).length
      : isList
        ? (node as unknown[]).length
        : 0;
    if (!(isMap || isList) || length === 0 || depth >= maxDepth) return;
    total += 1;
    if (ids.size < maxNodes) ids.add(id);
    const shown = Math.min(length, maxChildren);
    if (isMap) {
      let index = 0;
      for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
        if (index >= shown) break;
        visit(child, `${id}|k${key.length}:${key}`, depth + 1);
        index += 1;
      }
    } else if (isList) {
      const list = node as unknown[];
      for (let index = 0; index < shown; index += 1) {
        const key = String(index);
        visit(list[index], `${id}|i${key.length}:${key}`, depth + 1);
      }
    }
  };
  visit(value, 'root', 0);
  return { ids, total, truncated: total > ids.size };
}

export function jsonTypeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'object') return 'object';
  return typeof value;
}

export function jsonScalarValue(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') {
    const clipped =
      value.length > BODY_MAX_SCALAR_CHARS
        ? `${value.slice(0, BODY_MAX_SCALAR_CHARS)}…`
        : value;
    return JSON.stringify(clipped);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  return String(value);
}

export function jsonCollectionSummary(value: unknown, length: number, expanded: boolean): string {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const summary = `object · ${length} ${length === 1 ? 'key' : 'keys'}`;
    return expanded ? `{${summary}` : `{${summary}}`;
  }
  const summary = `array · ${length} ${length === 1 ? 'item' : 'items'}`;
  return expanded ? `[${summary}` : `[${summary}]`;
}
