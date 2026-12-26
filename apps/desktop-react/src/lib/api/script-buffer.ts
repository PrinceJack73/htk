/**
 * Safe browser/Node-worker compatible `Buffer` implementation for API scripts.
 *
 * It extends Uint8Array and implements the commonly used Buffer surface
 * (UTF-8/base64/base64url/hex/latin1/UTF-16LE encoding, allocation, concat,
 * comparison, copy/fill, integer reads/writes). It never touches Node's native
 * buffer module.
 */
import {
  base64ToBytes,
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  bytesToHex,
  bytesToUtf8,
  hexToBytes,
  utf8ToBytes,
} from './encoding';

type EncodingName =
  | 'utf8'
  | 'utf-8'
  | 'base64'
  | 'base64url'
  | 'hex'
  | 'ascii'
  | 'latin1'
  | 'binary'
  | 'utf16le'
  | 'utf-16le'
  | 'ucs2'
  | 'ucs-2';

function normalizeEncoding(raw: unknown): EncodingName {
  if (raw == null) return 'utf8';
  const value = String(raw).trim().toLowerCase();
  switch (value) {
    case '':
    case 'utf8':
    case 'utf-8':
      return 'utf8';
    case 'base64':
      return 'base64';
    case 'base64url':
      return 'base64url';
    case 'hex':
      return 'hex';
    case 'ascii':
      return 'ascii';
    case 'latin1':
    case 'binary':
      return 'latin1';
    case 'utf16le':
    case 'utf-16le':
    case 'ucs2':
    case 'ucs-2':
      return 'utf16le';
    default:
      throw new TypeError(`Unknown encoding: ${String(raw)}`);
  }
}

function encodeString(value: string, encoding: EncodingName): Uint8Array {
  switch (encoding) {
    case 'utf8':
    case 'utf-8':
      return utf8ToBytes(value);
    case 'base64': {
      const cleaned = value.replace(/\s+/g, '');
      return base64ToBytes(cleaned);
    }
    case 'base64url':
      return base64UrlToBytes(value.replace(/\s+/g, ''));
    case 'hex':
      return hexToBytes(value);
    case 'ascii':
    case 'latin1':
    case 'binary': {
      const out = new Uint8Array(value.length);
      for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        out[i] = encoding === 'ascii' ? code & 0x7f : code & 0xff;
      }
      return out;
    }
    case 'utf16le':
    case 'utf-16le':
    case 'ucs2':
    case 'ucs-2': {
      const out = new Uint8Array(value.length * 2);
      for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        out[i * 2] = code & 0xff;
        out[i * 2 + 1] = code >>> 8;
      }
      return out;
    }
  }
}

function decodeBytes(bytes: Uint8Array, encoding: EncodingName): string {
  switch (encoding) {
    case 'utf8':
    case 'utf-8':
      return bytesToUtf8(bytes);
    case 'base64':
      return bytesToBase64(bytes);
    case 'base64url':
      return bytesToBase64Url(bytes);
    case 'hex':
      return bytesToHex(bytes);
    case 'ascii': {
      let out = '';
      for (const byte of bytes) out += String.fromCharCode(byte & 0x7f);
      return out;
    }
    case 'latin1':
    case 'binary': {
      let out = '';
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        let part = '';
        const end = Math.min(bytes.length, i + chunk);
        for (let j = i; j < end; j++) part += String.fromCharCode(bytes[j]);
        out += part;
      }
      return out;
    }
    case 'utf16le':
    case 'utf-16le':
    case 'ucs2':
    case 'ucs-2': {
      let out = '';
      const length = Math.floor(bytes.length / 2);
      for (let i = 0; i < length; i++) {
        out += String.fromCharCode(bytes[i * 2] | (bytes[i * 2 + 1] << 8));
      }
      return out;
    }
  }
}

export function encodeText(value: string, encoding?: unknown): Uint8Array {
  return encodeString(String(value), normalizeEncoding(encoding));
}

export function decodeText(bytes: Uint8Array, encoding?: unknown): string {
  return decodeBytes(bytes, normalizeEncoding(encoding));
}

export function toScriptBytes(value: unknown, encoding?: unknown): Uint8Array {
  if (typeof value === 'string') return encodeText(value, encoding);
  return toByteArray(value);
}

function toByteArray(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Array.isArray(value)) {
    return Uint8Array.from(value, (entry) => Number(entry) & 0xff);
  }
  throw new TypeError('The value must be a string, Buffer, ArrayBuffer or array of bytes.');
}

function clampRange(length: number, start?: number, end?: number): [number, number] {
  let from = start == null ? 0 : Math.trunc(Number(start));
  let to = end == null ? length : Math.trunc(Number(end));
  if (!Number.isFinite(from)) from = 0;
  if (!Number.isFinite(to)) to = length;
  if (from < 0) from = Math.max(0, length + from);
  if (to < 0) to = Math.max(0, length + to);
  from = Math.min(Math.max(0, from), length);
  to = Math.min(Math.max(from, to), length);
  return [from, to];
}

function compareBytes(left: Uint8Array, right: Uint8Array): number {
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i++) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  if (left.length === right.length) return 0;
  return left.length < right.length ? -1 : 1;
}

export class ScriptBuffer extends Uint8Array {
  static isBuffer(value: unknown): value is ScriptBuffer {
    return value instanceof ScriptBuffer;
  }

  static isEncoding(encoding: unknown): boolean {
    try {
      normalizeEncoding(encoding);
      return true;
    } catch {
      return false;
    }
  }

  static alloc(
    size: number,
    fill?: string | number | Uint8Array,
    encoding?: string,
  ): ScriptBuffer {
    const length = Math.max(0, Math.trunc(Number(size) || 0));
    const buffer = new ScriptBuffer(length);
    if (fill != null) buffer.fill(fill, 0, length, encoding);
    return buffer;
  }

  static allocUnsafe(size: number): ScriptBuffer {
    return ScriptBuffer.alloc(size);
  }

  static allocUnsafeSlow(size: number): ScriptBuffer {
    return ScriptBuffer.alloc(size);
  }

  static from(value: unknown, encodingOrOffset?: unknown, length?: number): ScriptBuffer {
    if (typeof value === 'string') {
      const bytes = encodeString(value, normalizeEncoding(encodingOrOffset));
      const out = new ScriptBuffer(bytes.length);
      out.set(bytes);
      return out;
    }
    if (value instanceof ArrayBuffer) {
      const byteOffset = Math.max(0, Math.trunc(Number(encodingOrOffset) || 0));
      const available = Math.max(0, value.byteLength - byteOffset);
      const byteLength =
        length == null ? available : Math.max(0, Math.min(Math.trunc(Number(length)), available));
      return new ScriptBuffer(value, byteOffset, byteLength);
    }
    if (ArrayBuffer.isView(value)) {
      const view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      const out = new ScriptBuffer(view.length);
      out.set(view);
      return out;
    }
    if (Array.isArray(value) || (value && typeof (value as Iterable<unknown>)[Symbol.iterator] === 'function')) {
      const bytes = Array.from(value as Iterable<unknown>, (entry) => Number(entry) & 0xff);
      const out = new ScriptBuffer(bytes.length);
      out.set(bytes);
      return out;
    }
    throw new TypeError('The first argument must be a string, Buffer, ArrayBuffer or array of bytes.');
  }

  static concat(list: Uint8Array[], totalLength?: number): ScriptBuffer {
    if (!Array.isArray(list)) throw new TypeError('The "list" argument must be an array.');
    let computed = 0;
    for (const entry of list) {
      if (!(entry instanceof Uint8Array)) {
        throw new TypeError('The "list" argument must contain only Buffers or Uint8Arrays.');
      }
      computed += entry.length;
    }
    const length =
      totalLength == null ? computed : Math.max(0, Math.trunc(Number(totalLength)));
    const out = new ScriptBuffer(length);
    let offset = 0;
    for (const entry of list) {
      if (offset >= length) break;
      const remaining = length - offset;
      const chunk = entry.subarray(0, Math.min(entry.length, remaining));
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }

  static byteLength(value: string | Uint8Array | ArrayBuffer, encoding?: string): number {
    if (typeof value === 'string') {
      return encodeString(value, normalizeEncoding(encoding)).length;
    }
    if (value instanceof Uint8Array) return value.byteLength;
    if (value instanceof ArrayBuffer) return value.byteLength;
    throw new TypeError('The first argument must be a string, Buffer or ArrayBuffer.');
  }

  static compare(left: Uint8Array, right: Uint8Array): number {
    return compareBytes(toByteArray(left), toByteArray(right));
  }

  static equals(left: Uint8Array, right: Uint8Array): boolean {
    return compareBytes(toByteArray(left), toByteArray(right)) === 0;
  }

  toString(encoding?: string, start?: number, end?: number): string {
    const [from, to] = clampRange(this.length, start, end);
    return decodeBytes(this.subarrayRaw(from, to), normalizeEncoding(encoding));
  }

  toJSON(): { type: 'Buffer'; data: number[] } {
    return { type: 'Buffer', data: Array.from(this) };
  }

  write(
    value: string,
    offsetOrEncoding?: number | string,
    lengthOrEncoding?: number | string,
    encoding?: string,
  ): number {
    let offset = 0;
    let length = this.length;
    let enc: string | undefined;
    if (typeof offsetOrEncoding === 'string') {
      enc = offsetOrEncoding;
    } else {
      if (offsetOrEncoding != null) offset = Math.trunc(Number(offsetOrEncoding)) || 0;
      if (typeof lengthOrEncoding === 'string') {
        enc = lengthOrEncoding;
      } else {
        if (lengthOrEncoding != null) {
          length = Math.trunc(Number(lengthOrEncoding)) || 0;
        }
        enc = encoding;
      }
    }
    if (offset < 0) offset = 0;
    if (offset >= this.length) return 0;
    const bytes = encodeString(String(value), normalizeEncoding(enc));
    const count = Math.min(bytes.length, Math.max(0, length), this.length - offset);
    this.set(bytes.subarray(0, count), offset);
    return count;
  }

  equals(other: unknown): boolean {
    if (!(other instanceof Uint8Array)) return false;
    return compareBytes(this, other) === 0;
  }

  compare(target: Uint8Array): number {
    return compareBytes(this, target);
  }

  copy(
    target: Uint8Array,
    targetStart = 0,
    sourceStart = 0,
    sourceEnd = this.length,
  ): number {
    if (!(target instanceof Uint8Array)) throw new TypeError('target must be a Buffer or Uint8Array.');
    const [from, to] = clampRange(this.length, sourceStart, sourceEnd);
    const tStart = Math.max(0, Math.trunc(Number(targetStart) || 0));
    const count = Math.max(0, Math.min(to - from, target.length - tStart));
    target.set(this.subarrayRaw(from, from + count), tStart);
    return count;
  }

  fill(
    value: string | number | Uint8Array,
    offsetOrEncoding?: number | string,
    endOrEncoding?: number | string,
    encoding?: string,
  ): this {
    let start = 0;
    let end = this.length;
    let enc: string | undefined;
    if (typeof offsetOrEncoding === 'string') {
      enc = offsetOrEncoding;
    } else {
      if (offsetOrEncoding != null) start = offsetOrEncoding;
      if (typeof endOrEncoding === 'string') enc = endOrEncoding;
      else {
        if (endOrEncoding != null) end = endOrEncoding;
        enc = encoding;
      }
    }
    const [from, to] = clampRange(this.length, start, end);
    if (typeof value === 'string') {
      const bytes = encodeString(value, normalizeEncoding(enc));
      if (bytes.length === 0) return this;
      for (let i = from; i < to; i++) {
        this[i] = bytes[(i - from) % bytes.length];
      }
      return this;
    }
    if (typeof value === 'number') {
      this.subarrayRaw(from, to).fill(value & 0xff);
      return this;
    }
    if (value instanceof Uint8Array) {
      if (value.length === 0) return this;
      for (let i = from; i < to; i++) {
        this[i] = value[(i - from) % value.length];
      }
      return this;
    }
    throw new TypeError('The "value" argument must be a string, number or Uint8Array.');
  }

  indexOf(
    value: string | number | Uint8Array,
    byteOffset = 0,
    encoding?: string,
  ): number {
    const haystack = this;
    const needle =
      typeof value === 'number'
        ? Uint8Array.of(value & 0xff)
        : typeof value === 'string'
          ? encodeString(value, normalizeEncoding(encoding))
          : toByteArray(value);
    if (needle.length === 0) return Math.min(Math.max(0, byteOffset), haystack.length);
    const start = Math.max(0, Math.trunc(Number(byteOffset) || 0));
    outer: for (let i = start; i <= haystack.length - needle.length; i++) {
      for (let j = 0; j < needle.length; j++) {
        if (haystack[i + j] !== needle[j]) continue outer;
      }
      return i;
    }
    return -1;
  }

  lastIndexOf(
    value: string | number | Uint8Array,
    byteOffset = this.length,
    encoding?: string,
  ): number {
    const needle =
      typeof value === 'number'
        ? Uint8Array.of(value & 0xff)
        : typeof value === 'string'
          ? encodeString(value, normalizeEncoding(encoding))
          : toByteArray(value);
    if (needle.length === 0) return Math.min(Math.max(0, byteOffset), this.length);
    let start = Math.min(
      Math.max(0, Math.trunc(Number(byteOffset) || 0)),
      this.length - needle.length,
    );
    outer: for (let i = start; i >= 0; i--) {
      for (let j = 0; j < needle.length; j++) {
        if (this[i + j] !== needle[j]) continue outer;
      }
      return i;
    }
    return -1;
  }

  includes(value: string | number | Uint8Array, byteOffset = 0, encoding?: string): boolean {
    return this.indexOf(value, byteOffset, encoding) !== -1;
  }

  slice(start?: number, end?: number): ScriptBuffer {
    const [from, to] = clampRange(this.length, start, end);
    return this.subarrayRaw(from, to);
  }

  subarray(start?: number, end?: number): ScriptBuffer {
    const [from, to] = clampRange(this.length, start, end);
    return this.subarrayRaw(from, to);
  }

  private subarrayRaw(start: number, end: number): ScriptBuffer {
    return new ScriptBuffer(this.buffer, this.byteOffset + start, end - start);
  }

  private view(): DataView {
    return new DataView(this.buffer, this.byteOffset, this.byteLength);
  }

  readUInt8(offset = 0): number {
    return this.view().getUint8(offset);
  }

  readInt8(offset = 0): number {
    return this.view().getInt8(offset);
  }

  readUInt16BE(offset = 0): number {
    return this.view().getUint16(offset, false);
  }

  readUInt16LE(offset = 0): number {
    return this.view().getUint16(offset, true);
  }

  readInt16BE(offset = 0): number {
    return this.view().getInt16(offset, false);
  }

  readInt16LE(offset = 0): number {
    return this.view().getInt16(offset, true);
  }

  readUInt32BE(offset = 0): number {
    return this.view().getUint32(offset, false);
  }

  readUInt32LE(offset = 0): number {
    return this.view().getUint32(offset, true);
  }

  readInt32BE(offset = 0): number {
    return this.view().getInt32(offset, false);
  }

  readInt32LE(offset = 0): number {
    return this.view().getInt32(offset, true);
  }

  readFloatBE(offset = 0): number {
    return this.view().getFloat32(offset, false);
  }

  readFloatLE(offset = 0): number {
    return this.view().getFloat32(offset, true);
  }

  readDoubleBE(offset = 0): number {
    return this.view().getFloat64(offset, false);
  }

  readDoubleLE(offset = 0): number {
    return this.view().getFloat64(offset, true);
  }

  writeUInt8(value: number, offset = 0): number {
    this.view().setUint8(offset, value & 0xff);
    return offset + 1;
  }

  writeInt8(value: number, offset = 0): number {
    this.view().setInt8(offset, value << 24 >> 24);
    return offset + 1;
  }

  writeUInt16BE(value: number, offset = 0): number {
    this.view().setUint16(offset, value & 0xffff, false);
    return offset + 2;
  }

  writeUInt16LE(value: number, offset = 0): number {
    this.view().setUint16(offset, value & 0xffff, true);
    return offset + 2;
  }

  writeInt16BE(value: number, offset = 0): number {
    this.view().setInt16(offset, value << 16 >> 16, false);
    return offset + 2;
  }

  writeInt16LE(value: number, offset = 0): number {
    this.view().setInt16(offset, value << 16 >> 16, true);
    return offset + 2;
  }

  writeUInt32BE(value: number, offset = 0): number {
    this.view().setUint32(offset, value >>> 0, false);
    return offset + 4;
  }

  writeUInt32LE(value: number, offset = 0): number {
    this.view().setUint32(offset, value >>> 0, true);
    return offset + 4;
  }

  writeInt32BE(value: number, offset = 0): number {
    this.view().setInt32(offset, value | 0, false);
    return offset + 4;
  }

  writeInt32LE(value: number, offset = 0): number {
    this.view().setInt32(offset, value | 0, true);
    return offset + 4;
  }

  writeFloatBE(value: number, offset = 0): number {
    this.view().setFloat32(offset, value, false);
    return offset + 4;
  }

  writeFloatLE(value: number, offset = 0): number {
    this.view().setFloat32(offset, value, true);
    return offset + 4;
  }

  writeDoubleBE(value: number, offset = 0): number {
    this.view().setFloat64(offset, value, false);
    return offset + 8;
  }

  writeDoubleLE(value: number, offset = 0): number {
    this.view().setFloat64(offset, value, true);
    return offset + 8;
  }
}

export const SafeBuffer = ScriptBuffer;
