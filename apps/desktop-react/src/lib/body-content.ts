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

/**
 * @deprecated Hex views render full bodies lazily via virtualized rows; there
 * is no 256 KiB display truncation anymore.
 */
export const BODY_HEX_RENDER_LIMIT = Number.POSITIVE_INFINITY;
/**
 * @deprecated The JSON tree parses and renders large bodies lazily; there is
 * no 256 KiB tree limit anymore.
 */
export const BODY_JSON_TREE_LIMIT = Number.POSITIVE_INFINITY;
/**
 * Memory-exhaustion guard for raw text decoding. 128 MB bodies are well below
 * this and render interactively through the lazy line source.
 */
export const BODY_RAW_RENDER_LIMIT = 1024 * 1024 * 1024;
export const BODY_MAX_PARTS = 50;
export const BODY_MAX_GRPC_MESSAGES = 50;
export const BODY_MAX_JSON_CHILDREN = 200;
/** JSON trees expand to any depth; traversal is iterative. */
export const BODY_MAX_JSON_DEPTH = Number.POSITIVE_INFINITY;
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
  // Decode in bounded chunks so large text bodies never allocate a second
  // full-size string just to sniff their content.
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let controls = 0;
  let length = 0;
  const chunkSize = 256 * 1024;
  try {
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      const end = Math.min(bytes.length, offset + chunkSize);
      const text = decoder.decode(bytes.subarray(offset, end), {
        stream: end < bytes.length,
      });
      for (const char of text) {
        length += 1;
        const code = char.codePointAt(0) ?? 0;
        if (code === 0x00) return false;
        if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) controls += 1;
        else if (code === 0x7f) controls += 1;
      }
    }
  } catch {
    return false;
  }
  return controls === 0 || controls * 100 <= length * 2;
}

function sniffBodyKind(bytes: Uint8Array): BodyKind {
  if (bytes.length === 0) return 'text';
  if (!isProbablyText(bytes)) return 'binary';
  // Cheap byte-prefix check before decoding the whole body: only bodies that
  // can possibly be a JSON object/array pay for a full text decode here.
  let start = 0;
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    start = 3;
  }
  while (
    start < bytes.length &&
    (bytes[start] === 0x20 ||
      bytes[start] === 0x09 ||
      bytes[start] === 0x0a ||
      bytes[start] === 0x0d)
  ) {
    start += 1;
  }
  const first = bytes[start];
  if (first !== 0x7b && first !== 0x5b) return 'text';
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

export const HEX_ROW_BYTES = 16;

/** Number of 16-byte rows required to display a byte array. */
export function hexRowCount(byteLength: number): number {
  if (!Number.isFinite(byteLength) || byteLength <= 0) return 0;
  return Math.ceil(Math.floor(byteLength) / HEX_ROW_BYTES);
}

/**
 * Format a single classic hex-dump row on demand. Virtualized hex views call
 * this only for visible rows so arbitrarily large bodies stay interactive.
 */
export function formatHexRow(bytes: Uint8Array, rowIndex: number): string {
  if (!Number.isInteger(rowIndex) || rowIndex < 0) return '';
  const offset = rowIndex * HEX_ROW_BYTES;
  if (offset >= bytes.length) return '';
  const end = Math.min(offset + HEX_ROW_BYTES, bytes.length);
  const slots: string[] = [];
  let ascii = '';
  for (let slot = 0; slot < HEX_ROW_BYTES; slot += 1) {
    const index = offset + slot;
    if (index < end) {
      const byte = bytes[index];
      slots.push(byte.toString(16).padStart(2, '0'));
      ascii += byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : '.';
    } else {
      slots.push('  ');
    }
  }
  return `${offset.toString(16).padStart(8, '0')}  ${slots.join(' ')}  |${ascii}|`;
}

/**
 * Count search matches across virtual hex rows without building the full dump
 * string. Only rows that can contain the query are scanned; used when search
 * is active in the hex view.
 */
export function countHexSearchMatches(bytes: Uint8Array, query: string): number {
  const needle = query.trim().toLowerCase();
  if (!needle) return 0;
  let count = 0;
  const rows = hexRowCount(bytes.length);
  for (let row = 0; row < rows; row += 1) {
    const text = formatHexRow(bytes, row).toLowerCase();
    let index = 0;
    while (index <= text.length) {
      const found = text.indexOf(needle, index);
      if (found < 0) break;
      count += 1;
      index = found + Math.max(1, needle.length);
    }
  }
  return count;
}

export const BASE64_ROW_CHARS = 76;

/** Number of fixed-width rows for the virtualized base64 view. */
export function base64RowCount(length: number, rowChars = BASE64_ROW_CHARS): number {
  if (!Number.isFinite(length) || length <= 0) return 0;
  const width = Math.max(1, Math.floor(rowChars));
  return Math.ceil(Math.floor(length) / width);
}

/** Extract a single base64 display window without materializing the whole grid. */
export function base64RowText(
  base64: string,
  rowIndex: number,
  rowChars = BASE64_ROW_CHARS,
): string {
  if (!Number.isInteger(rowIndex) || rowIndex < 0) return '';
  const width = Math.max(1, Math.floor(rowChars));
  const start = rowIndex * width;
  if (start >= base64.length) return '';
  return base64.slice(start, start + width);
}

/**
 * Browsers clamp element heights around ~33M CSS pixels, which hex/base64
 * views of 100 MB+ bodies would otherwise exceed. Scale the scroll offset for
 * very long fixed-height row lists so every row remains reachable.
 */
export const MAX_VIRTUAL_SCROLL_HEIGHT = 16_000_000;

export interface VirtualRowWindow {
  totalHeight: number;
  startIndex: number;
  endIndex: number;
  offsetY: number;
}

export function computeVirtualRowWindow(params: {
  rowCount: number;
  rowHeight: number;
  scrollTop: number;
  viewportHeight: number;
  overscan?: number;
  maxScrollHeight?: number;
}): VirtualRowWindow {
  const rowCount = Number.isFinite(params.rowCount)
    ? Math.max(0, Math.floor(params.rowCount))
    : 0;
  if (rowCount === 0) {
    return { totalHeight: 0, startIndex: 0, endIndex: 0, offsetY: 0 };
  }
  const rowHeight = Math.max(1, params.rowHeight);
  const viewportHeight = Math.max(0, Number.isFinite(params.viewportHeight) ? params.viewportHeight : 0);
  const scrollTop = Math.max(0, Number.isFinite(params.scrollTop) ? params.scrollTop : 0);
  const overscan = Math.max(
    0,
    Math.floor(Number.isFinite(params.overscan) ? (params.overscan ?? 4) : 4),
  );
  const naturalHeight = rowCount * rowHeight;
  const cap = Math.max(
    rowHeight,
    params.maxScrollHeight ?? MAX_VIRTUAL_SCROLL_HEIGHT,
  );
  const totalHeight = Math.min(naturalHeight, cap);
  const scaled = naturalHeight > totalHeight;
  const visibleRows = Math.max(1, Math.ceil(viewportHeight / rowHeight));
  let firstIndex: number;
  if (!scaled) {
    firstIndex = Math.min(
      rowCount - 1,
      Math.max(0, Math.floor(scrollTop / rowHeight)),
    );
  } else {
    const maxScrollTop = Math.max(0, totalHeight - viewportHeight);
    const ratio = maxScrollTop > 0 ? Math.min(1, scrollTop / maxScrollTop) : 0;
    const maxFirst = Math.max(0, rowCount - visibleRows);
    firstIndex = Math.round(ratio * maxFirst);
  }
  const startIndex = Math.max(0, firstIndex - overscan);
  const endIndex = Math.min(rowCount, firstIndex + visibleRows + overscan);
  let offsetY: number;
  if (!scaled) {
    offsetY = startIndex * rowHeight;
  } else {
    const windowHeight = (endIndex - startIndex) * rowHeight;
    const maxOffset = Math.max(0, totalHeight - windowHeight);
    offsetY = Math.min(
      maxOffset,
      Math.max(0, scrollTop - (firstIndex - startIndex) * rowHeight),
    );
  }
  return { totalHeight, startIndex, endIndex, offsetY };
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

export interface JsonTreeOptions {
  maxChildren?: number;
  maxDepth?: number;
}

function jsonCollectionShape(node: unknown): {
  isMap: boolean;
  isList: boolean;
  length: number;
  entries?: [string, unknown][];
} {
  const isMap = node !== null && typeof node === 'object' && !Array.isArray(node);
  const isList = Array.isArray(node);
  if (isMap) {
    const entries = Object.entries(node as Record<string, unknown>);
    return { isMap, isList, length: entries.length, entries };
  }
  if (isList) return { isMap, isList, length: (node as unknown[]).length };
  return { isMap, isList, length: 0 };
}

function clampChildCount(length: number, maxChildren: number): number {
  if (!Number.isFinite(length) || length <= 0) return 0;
  const cap = Number.isFinite(maxChildren) ? Math.floor(maxChildren) : length;
  return Math.max(0, Math.min(length, cap));
}

/**
 * Iteratively flatten a JSON tree for callers that need the full row list.
 * Traversal uses an explicit stack so arbitrarily deep JSON expands without
 * recursion limits; cyclic object graphs stop expanding at the repeated node.
 */
export function flattenJsonTree(
  value: unknown,
  expanded: Set<string>,
  options: JsonTreeOptions = {},
): JsonTreeRow[] {
  const maxChildren = options.maxChildren ?? Number.POSITIVE_INFINITY;
  const maxDepth = options.maxDepth ?? BODY_MAX_JSON_DEPTH;
  const rows: JsonTreeRow[] = [];
  type FlattenTask =
    | {
        task: 'visit';
        node: unknown;
        id: string;
        path: string;
        depth: number;
        label: string | null;
      }
    | { task: 'exit'; node: object }
    | { task: 'more'; depth: number; hidden: number }
    | { task: 'close'; depth: number; text: string };
  const stack: FlattenTask[] = [
    { task: 'visit', node: value, id: 'root', path: 'root', depth: 0, label: null },
  ];
  const active = new WeakSet<object>();
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.task === 'exit') {
      active.delete(current.node);
      continue;
    }
    if (current.task === 'more') {
      rows.push({ kind: 'more', depth: current.depth, hidden: current.hidden });
      continue;
    }
    if (current.task === 'close') {
      rows.push({ kind: 'close', depth: current.depth, text: current.text });
      continue;
    }
    const { node, id, path, depth, label } = current;
    const shape = jsonCollectionShape(node);
    const isCollection = shape.isMap || shape.isList;
    const isExpanded = expanded.has(id);
    const cyclic =
      isCollection &&
      node !== null &&
      typeof node === 'object' &&
      active.has(node as object);
    const canExpand =
      isCollection && shape.length > 0 && depth < maxDepth && !cyclic;
    rows.push({
      kind: 'node',
      depth,
      id,
      path,
      value: node,
      label,
      length: shape.length,
      canExpand,
      expanded: isExpanded,
    });
    if (!canExpand || !isExpanded || node === null || typeof node !== 'object') continue;
    const shown = clampChildCount(shape.length, maxChildren);
    const objectNode = node as object;
    active.add(objectNode);
    stack.push({ task: 'close', depth: depth + 1, text: shape.isMap ? '}' : ']' });
    if (shape.length > shown) {
      stack.push({ task: 'more', depth: depth + 1, hidden: shape.length - shown });
    }
    stack.push({ task: 'exit', node: objectNode });
    if (shape.isMap) {
      const entries = shape.entries ?? Object.entries(node as Record<string, unknown>);
      for (let index = shown - 1; index >= 0; index -= 1) {
        const [key, child] = entries[index];
        stack.push({
          task: 'visit',
          node: child,
          id: `${id}|k${key.length}:${key}`,
          path: `${path}/${key}`,
          depth: depth + 1,
          label: key,
        });
      }
    } else {
      const list = node as unknown[];
      for (let index = shown - 1; index >= 0; index -= 1) {
        const key = String(index);
        stack.push({
          task: 'visit',
          node: list[index],
          id: `${id}|i${key.length}:${key}`,
          path: `${path}/${key}`,
          depth: depth + 1,
          label: key,
        });
      }
    }
  }
  return rows;
}

export interface JsonTreeExpansion {
  ids: Set<string>;
  total: number;
  truncated: boolean;
}

/**
 * Collect expandable JSON node ids in tree traversal order (iteratively).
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
  type CollectTask =
    | { task: 'visit'; node: unknown; id: string; depth: number }
    | { task: 'exit'; node: object };
  const stack: CollectTask[] = [{ task: 'visit', node: value, id: 'root', depth: 0 }];
  const active = new WeakSet<object>();
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.task === 'exit') {
      active.delete(current.node);
      continue;
    }
    const { node, id, depth } = current;
    const shape = jsonCollectionShape(node);
    if (
      !(shape.isMap || shape.isList) ||
      shape.length === 0 ||
      depth >= maxDepth ||
      (node !== null &&
        typeof node === 'object' &&
        active.has(node as object))
    ) {
      continue;
    }
    total += 1;
    if (ids.size < maxNodes) ids.add(id);
    if (node === null || typeof node !== 'object') continue;
    const shown = clampChildCount(shape.length, maxChildren);
    const objectNode = node as object;
    active.add(objectNode);
    stack.push({ task: 'exit', node: objectNode });
    if (shape.isMap) {
      const entries = shape.entries ?? Object.entries(node as Record<string, unknown>);
      for (let index = shown - 1; index >= 0; index -= 1) {
        const [key, child] = entries[index];
        stack.push({
          task: 'visit',
          node: child,
          id: `${id}|k${key.length}:${key}`,
          depth: depth + 1,
        });
      }
    } else {
      const list = node as unknown[];
      for (let index = shown - 1; index >= 0; index -= 1) {
        const key = String(index);
        stack.push({
          task: 'visit',
          node: list[index],
          id: `${id}|i${key.length}:${key}`,
          depth: depth + 1,
        });
      }
    }
  }
  return { ids, total, truncated: total > ids.size };
}

export interface JsonTreeModel extends JsonTreeOptions {
  /** Total visible virtual rows for the current expansion state. */
  readonly rowCount: number;
  /** Visible tree-node rows (excludes close/more marker rows). */
  readonly visibleNodeCount: number;
  isExpanded(id: string): boolean;
  toggle(id: string): boolean;
  expandAll(): void;
  collapseAll(): void;
  setExpanded(ids: Iterable<string>): void;
  rowAt(index: number): JsonTreeRow | undefined;
  /** Materialize only the requested virtual row window. */
  rows(start: number, end?: number): JsonTreeRow[];
}

interface JsonModelNode {
  id: string;
  path: string;
  label: string | null;
  depth: number;
  value: unknown;
  parentId: string | null;
  isMap: boolean;
  isList: boolean;
  length: number;
  keys?: string[];
  canExpand: boolean;
  visibleRows: number | undefined;
  visibleNodes: number | undefined;
}

/**
 * Lazy virtualized JSON tree model.
 *
 * Structural node records are cached once and only the child edges and rows
 * needed to render the current viewport window are materialized. Expanding or
 * collapsing a node invalidates just that node and its ancestors, so toggles
 * in 20k+ node trees do not allocate/rebuild the full flat row list.
 */
export function createJsonTreeModel(
  value: unknown,
  expanded: Iterable<string> = [],
  options: JsonTreeOptions = {},
): JsonTreeModel {
  const maxChildren = options.maxChildren ?? Number.POSITIVE_INFINITY;
  const maxDepth = options.maxDepth ?? BODY_MAX_JSON_DEPTH;
  const nodes = new Map<string, JsonModelNode>();
  let expandedIds = new Set<string>(expanded);

  const createNode = (
    nodeValue: unknown,
    id: string,
    path: string,
    label: string | null,
    depth: number,
    parentId: string | null,
  ): JsonModelNode => {
    const isMap =
      nodeValue !== null && typeof nodeValue === 'object' && !Array.isArray(nodeValue);
    const isList = Array.isArray(nodeValue);
    let keys: string[] | undefined;
    let length = 0;
    if (isMap) {
      keys = Object.keys(nodeValue as Record<string, unknown>);
      length = keys.length;
    } else if (isList) {
      length = (nodeValue as unknown[]).length;
    }
    let cyclic = false;
    if ((isMap || isList) && nodeValue !== null && typeof nodeValue === 'object') {
      let ancestorId = parentId;
      while (ancestorId !== null) {
        const ancestor = nodes.get(ancestorId);
        if (!ancestor) break;
        if (ancestor.value === nodeValue) {
          cyclic = true;
          break;
        }
        ancestorId = ancestor.parentId;
      }
    }
    const node: JsonModelNode = {
      id,
      path,
      label,
      depth,
      value: nodeValue,
      parentId,
      isMap,
      isList,
      length,
      keys,
      canExpand: (isMap || isList) && length > 0 && depth < maxDepth && !cyclic,
      visibleRows: undefined,
      visibleNodes: undefined,
    };
    nodes.set(id, node);
    return node;
  };

  const root = createNode(value, 'root', 'root', null, 0, null);

  const shownChildren = (node: JsonModelNode): number => {
    if (!node.canExpand) return 0;
    return clampChildCount(node.length, maxChildren);
  };

  const childAt = (node: JsonModelNode, index: number): JsonModelNode => {
    if (node.isMap) {
      const keys = node.keys ?? Object.keys(node.value as Record<string, unknown>);
      node.keys = keys;
      const key = keys[index];
      const id = `${node.id}|k${key.length}:${key}`;
      const existing = nodes.get(id);
      if (existing) return existing;
      return createNode(
        (node.value as Record<string, unknown>)[key],
        id,
        `${node.path}/${key}`,
        key,
        node.depth + 1,
        node.id,
      );
    }
    const key = String(index);
    const id = `${node.id}|i${key.length}:${key}`;
    const existing = nodes.get(id);
    if (existing) return existing;
    return createNode(
      (node.value as unknown[])[index],
      id,
      `${node.path}/${key}`,
      key,
      node.depth + 1,
      node.id,
    );
  };

  const ensureStats = (start: JsonModelNode): void => {
    if (start.visibleRows !== undefined && start.visibleNodes !== undefined) return;
    interface StatsFrame {
      node: JsonModelNode;
      entered: boolean;
      shown: number;
      nextChild: number;
      sumRows: number;
      sumNodes: number;
    }
    const stack: StatsFrame[] = [
      { node: start, entered: false, shown: 0, nextChild: 0, sumRows: 0, sumNodes: 0 },
    ];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const node = frame.node;
      if (!frame.entered) {
        if (node.visibleRows !== undefined && node.visibleNodes !== undefined) {
          stack.pop();
          continue;
        }
        if (!node.canExpand || !expandedIds.has(node.id)) {
          node.visibleRows = 1;
          node.visibleNodes = 1;
          stack.pop();
          continue;
        }
        frame.entered = true;
        frame.shown = shownChildren(node);
      }
      if (frame.nextChild < frame.shown) {
        const child = childAt(node, frame.nextChild);
        if (child.visibleRows === undefined || child.visibleNodes === undefined) {
          stack.push({
            node: child,
            entered: false,
            shown: 0,
            nextChild: 0,
            sumRows: 0,
            sumNodes: 0,
          });
          continue;
        }
        frame.sumRows += child.visibleRows;
        frame.sumNodes += child.visibleNodes;
        frame.nextChild += 1;
        continue;
      }
      const moreRows = node.length > frame.shown ? 1 : 0;
      node.visibleRows = 1 + frame.sumRows + moreRows + 1;
      node.visibleNodes = 1 + frame.sumNodes;
      stack.pop();
    }
  };

  const invalidateAncestors = (id: string): void => {
    let current = nodes.get(id);
    while (current) {
      current.visibleRows = undefined;
      current.visibleNodes = undefined;
      current = current.parentId === null ? undefined : nodes.get(current.parentId);
    }
  };

  const resetAllStats = (): void => {
    for (const node of nodes.values()) {
      node.visibleRows = undefined;
      node.visibleNodes = undefined;
    }
  };

  const rowForNode = (node: JsonModelNode): JsonTreeRow => ({
    kind: 'node',
    depth: node.depth,
    id: node.id,
    path: node.path,
    value: node.value,
    label: node.label,
    length: node.length,
    canExpand: node.canExpand,
    expanded: expandedIds.has(node.id),
  });

  const rowAt = (index: number): JsonTreeRow | undefined => {
    ensureStats(root);
    const total = root.visibleRows ?? 1;
    if (!Number.isInteger(index) || index < 0 || index >= total) return undefined;
    let node = root;
    let local = index;
    while (true) {
      if (local === 0) return rowForNode(node);
      local -= 1;
      if (!node.canExpand || !expandedIds.has(node.id)) return undefined;
      const shown = shownChildren(node);
      let descended = false;
      for (let childIndex = 0; childIndex < shown; childIndex += 1) {
        const child = childAt(node, childIndex);
        ensureStats(child);
        const childRows = child.visibleRows ?? 1;
        if (local < childRows) {
          node = child;
          descended = true;
          break;
        }
        local -= childRows;
      }
      if (descended) continue;
      if (node.length > shown) {
        if (local === 0) {
          return { kind: 'more', depth: node.depth + 1, hidden: node.length - shown };
        }
        local -= 1;
      }
      if (local === 0) {
        return {
          kind: 'close',
          depth: node.depth + 1,
          text: node.isMap ? '}' : ']',
        };
      }
      return undefined;
    }
  };

  return {
    maxChildren,
    maxDepth,
    get rowCount() {
      ensureStats(root);
      return root.visibleRows ?? 1;
    },
    get visibleNodeCount() {
      ensureStats(root);
      return root.visibleNodes ?? 1;
    },
    isExpanded(id: string) {
      return expandedIds.has(id);
    },
    toggle(id: string) {
      const nowExpanded = !expandedIds.has(id);
      if (nowExpanded) expandedIds.add(id);
      else expandedIds.delete(id);
      invalidateAncestors(id);
      return nowExpanded;
    },
    expandAll() {
      const all = collectJsonTreeExpansion(value, { maxChildren, maxDepth });
      expandedIds = new Set(all.ids);
      resetAllStats();
    },
    collapseAll() {
      expandedIds = new Set();
      resetAllStats();
    },
    setExpanded(ids: Iterable<string>) {
      const next = new Set(ids);
      for (const id of next) {
        if (!expandedIds.has(id)) invalidateAncestors(id);
      }
      for (const id of expandedIds) {
        if (!next.has(id)) invalidateAncestors(id);
      }
      expandedIds = next;
    },
    rowAt,
    rows(start: number, end?: number) {
      ensureStats(root);
      const total = root.visibleRows ?? 1;
      const from = Math.max(0, Math.floor(Number.isFinite(start) ? start : 0));
      const to = Math.max(
        from,
        Math.min(total, Math.floor(end === undefined || !Number.isFinite(end) ? total : end)),
      );
      const out: JsonTreeRow[] = [];
      for (let index = from; index < to; index += 1) {
        const row = rowAt(index);
        if (row) out.push(row);
      }
      return out;
    },
  };
}

/** Convenience helper that materializes only a visible window of tree rows. */
export function flattenJsonTreeWindow(
  value: unknown,
  expanded: Iterable<string>,
  start: number,
  end?: number,
  options: JsonTreeOptions = {},
): JsonTreeRow[] {
  return createJsonTreeModel(value, expanded, options).rows(start, end);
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
