/**
 * Safe built-in module shims exposed to API scripts through require().
 *
 * Everything here is pure JavaScript on top of standard worker/Node globals
 * (TextEncoder, URL, typed arrays, getRandomValues). No Node process, fs or
 * network APIs leak into the sandbox.
 */
import { bytesToHex } from './encoding';
import { ScriptBuffer, decodeText, toScriptBytes } from './script-buffer';
import {
  hashBytes,
  hmacBytes,
  normalizeHashAlgorithm,
  timingSafeEqualBytes,
  type ScriptHashAlgorithm,
} from './script-crypto';
import type {
  ScriptCommonJsModule,
  ScriptRequireContext,
  ScriptRequireFunction,
  ScriptShimFactory,
} from './script-shim-types';

function randomByteArray(length: number): Uint8Array {
  const size = Math.max(0, Math.trunc(Number(length) || 0));
  const bytes = new Uint8Array(size);
  const webCrypto = (globalThis as { crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array } }).crypto;
  if (webCrypto && typeof webCrypto.getRandomValues === 'function') {
    const chunk = 0x10000;
    for (let offset = 0; offset < size; offset += chunk) {
      webCrypto.getRandomValues(bytes.subarray(offset, Math.min(size, offset + chunk)));
    }
    return bytes;
  }
  for (let i = 0; i < size; i++) bytes[i] = Math.floor(Math.random() * 256);
  return bytes;
}

export function scriptRandomBytes(length: number): ScriptBuffer {
  const bytes = randomByteArray(length);
  const out = new ScriptBuffer(bytes.length);
  out.set(bytes);
  return out;
}

export function scriptRandomUUID(): string {
  const bytes = randomByteArray(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytesToHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function scriptRandomInt(min: number, max?: number): number {
  let low = Math.trunc(Number(min) || 0);
  let high = max == null ? 0 : Math.trunc(Number(max) || 0);
  if (max == null) {
    high = low;
    low = 0;
  }
  if (low >= high) throw new RangeError('The value of "max" must be greater than "min".');
  const range = high - low;
  if (range <= UINT32_RANGE) {
    const limit = Math.floor(UINT32_RANGE / range) * range;
    for (let attempt = 0; attempt < 32; attempt++) {
      const bytes = randomByteArray(4);
      const value = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
      if (value < limit) return low + (value % range);
    }
  }
  return low + Math.floor((Math.random() * range));
}

const UINT32_RANGE = 0x100000000;
const UINT64_RANGE = 0x10000000000000000n;

export function scriptRandomBigInt(min: bigint, max?: bigint): bigint {
  let low = BigInt(min);
  let high = max == null ? 0n : BigInt(max);
  if (max == null) {
    high = low;
    low = 0n;
  }
  if (low >= high) throw new RangeError('The value of "max" must be greater than "min".');
  const range = high - low;
  const bytesCount = Math.max(1, Math.ceil(range.toString(2).length / 8));
  const bytes = randomByteArray(bytesCount);
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return low + (value % range);
}

function assertTypedBytes(value: unknown): Uint8Array {
  return toScriptBytes(value);
}

function createHashObject(algorithmRaw: unknown) {
  const algorithm = normalizeHashAlgorithm(algorithmRaw);
  const parts: Uint8Array[] = [];
  let finalized = false;
  const hash = {
    update(data: unknown, encoding?: unknown) {
      if (finalized) throw new Error('Hash is already finalized.');
      parts.push(toScriptBytes(data, encoding));
      return hash;
    },
    digest(encoding?: unknown) {
      if (finalized) throw new Error('Hash is already finalized.');
      finalized = true;
      let total = 0;
      for (const part of parts) total += part.length;
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const part of parts) {
        merged.set(part, offset);
        offset += part.length;
      }
      const result = hashBytes(algorithm, merged);
      if (encoding == null) {
        const out = new ScriptBuffer(result.length);
        out.set(result);
        return out;
      }
      return decodeText(result, encoding);
    },
    copy() {
      const clone = createHashObject(algorithm);
      for (const part of parts) clone.update(part);
      return clone;
    },
  };
  return hash;
}

function createHmacObject(algorithmRaw: unknown, key: unknown) {
  const algorithm = normalizeHashAlgorithm(algorithmRaw);
  const keyBytes = assertTypedBytes(key);
  const parts: Uint8Array[] = [];
  let finalized = false;
  const hmac = {
    update(data: unknown, encoding?: unknown) {
      if (finalized) throw new Error('HMAC is already finalized.');
      parts.push(toScriptBytes(data, encoding));
      return hmac;
    },
    digest(encoding?: unknown) {
      if (finalized) throw new Error('HMAC is already finalized.');
      finalized = true;
      let total = 0;
      for (const part of parts) total += part.length;
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const part of parts) {
        merged.set(part, offset);
        offset += part.length;
      }
      const result = hmacBytes(algorithm, keyBytes, merged);
      if (encoding == null) {
        const out = new ScriptBuffer(result.length);
        out.set(result);
        return out;
      }
      return decodeText(result, encoding);
    },
  };
  return hmac;
}

function unsupportedCrypto(name: string): () => never {
  return () => {
    throw new Error(
      `crypto.${name}() is not available in the HTK API script sandbox (Safe mode). Supported crypto APIs: createHash, createHmac, randomBytes, randomUUID, randomInt, randomFillSync, timingSafeEqual.`,
    );
  };
}

const cryptoShim: ScriptShimFactory = (module) => {
  module.exports = {
    createHash: (algorithm: unknown) => createHashObject(algorithm),
    createHmac: (algorithm: unknown, key: unknown) => createHmacObject(algorithm, key),
    randomBytes: (size: number, callback?: (error: Error | null, buffer: ScriptBuffer) => void) => {
      const buffer = scriptRandomBytes(size);
      if (typeof callback === 'function') {
        Promise.resolve().then(() => callback(null, buffer));
        return undefined;
      }
      return buffer;
    },
    randomUUID: () => scriptRandomUUID(),
    randomInt: (
      min: number,
      max?: number | ((error: Error | null, value: number) => void),
      callback?: (error: Error | null, value: number) => void,
    ) => {
      if (typeof max === 'function') {
        const value = scriptRandomInt(0, min);
        Promise.resolve().then(() => max(null, value));
        return undefined;
      }
      const value = max == null ? scriptRandomInt(0, min) : scriptRandomInt(min, max);
      if (typeof callback === 'function') {
        Promise.resolve().then(() => callback(null, value));
        return undefined;
      }
      return value;
    },
    randomFillSync: (buffer: Uint8Array, offset = 0, size?: number) => {
      if (!(buffer instanceof Uint8Array)) throw new TypeError('buffer must be a Uint8Array.');
      const start = Math.max(0, Math.trunc(offset) || 0);
      const length = size == null ? buffer.length - start : Math.min(Math.trunc(size) || 0, buffer.length - start);
      const bytes = randomByteArray(length);
      buffer.set(bytes, start);
      return buffer;
    },
    timingSafeEqual: (left: unknown, right: unknown) =>
      timingSafeEqualBytes(assertTypedBytes(left), assertTypedBytes(right)),
    getRandomValues: (array: ArrayBufferView) => {
      if (!(array instanceof Uint8Array)) {
        const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
        bytes.set(randomByteArray(bytes.length));
        return array;
      }
      array.set(randomByteArray(array.length));
      return array;
    },
    createCipheriv: unsupportedCrypto('createCipheriv'),
    createDecipheriv: unsupportedCrypto('createDecipheriv'),
    createSign: unsupportedCrypto('createSign'),
    createVerify: unsupportedCrypto('createVerify'),
    generateKeyPairSync: unsupportedCrypto('generateKeyPairSync'),
    generateKeyPair: unsupportedCrypto('generateKeyPair'),
    pbkdf2Sync: unsupportedCrypto('pbkdf2Sync'),
    scryptSync: unsupportedCrypto('scryptSync'),
    webcrypto: undefined,
  };
};


const bufferShim: ScriptShimFactory = (module) => {
  module.exports = {
    Buffer: ScriptBuffer,
    SlowBuffer: ScriptBuffer,
    INSPECT_MAX_BYTES: 50,
    kMaxLength: 0x7fffffff,
    constants: { MAX_LENGTH: 0x7fffffff, MAX_STRING_LENGTH: 0x1fffffe8 },
    isUtf8: (value: Uint8Array) => {
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(value);
        return true;
      } catch {
        return false;
      }
    },
    transcode: () => {
      throw new Error('buffer.transcode() is not available in the API script sandbox.');
    },
  };
};

function urlParse(raw: string, parseQueryString = false): Record<string, unknown> {
  const input = String(raw ?? '');
  try {
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(input) || input.startsWith('//')) {
      const parsed = new URL(input.startsWith('//') ? `http:${input}` : input);
      const hasSlashes = !input.startsWith('data:') && !input.startsWith('mailto:');
      const auth = parsed.username || parsed.password
        ? `${decodeURIComponent(parsed.username)}${parsed.password ? `:${decodeURIComponent(parsed.password)}` : ''}`
        : null;
      return {
        protocol: parsed.protocol,
        slashes: hasSlashes,
        auth,
        host: parsed.host || null,
        port: parsed.port || null,
        hostname: parsed.hostname || null,
        hash: parsed.hash || null,
        search: parsed.search || null,
        query: parseQueryString ? querystringParse(parsed.search.replace(/^\?/, '')) : parsed.search.replace(/^\?/, '') || null,
        pathname: parsed.pathname || null,
        path: `${parsed.pathname}${parsed.search}` || null,
        href: parsed.href,
      };
    }
  } catch {
    // Fall through to relative parsing below.
  }
  const hashIndex = input.indexOf('#');
  const hash = hashIndex >= 0 ? input.slice(hashIndex) : null;
  const beforeHash = hashIndex >= 0 ? input.slice(0, hashIndex) : input;
  const queryIndex = beforeHash.indexOf('?');
  const search = queryIndex >= 0 ? beforeHash.slice(queryIndex) : null;
  const pathname = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash;
  return {
    protocol: null,
    slashes: null,
    auth: null,
    host: null,
    port: null,
    hostname: null,
    hash,
    search,
    query: parseQueryString
      ? querystringParse((search ?? '').replace(/^\?/, ''))
      : (search ?? '').replace(/^\?/, '') || null,
    pathname: pathname || null,
    path: `${pathname || ''}${search ?? ''}` || null,
    href: input,
  };
}

function urlFormat(obj: unknown): string {
  if (typeof obj === 'string') return obj;
  if (obj instanceof URL) return obj.href;
  if (!obj || typeof obj !== 'object') throw new TypeError('url.format() expects a URL object or string.');
  const map = obj as Record<string, unknown>;
  if (typeof map['href'] === 'string' && !map['protocol']) return map['href'];
  const protocol = map['protocol'] ? String(map['protocol']).replace(/:?$/, ':') : '';
  const slashes = map['slashes'] || map['host'] || map['hostname'];
  const auth = map['auth'] ? String(map['auth']) : '';
  const hostname = map['hostname'] ? String(map['hostname']) : '';
  const port = map['port'] ? String(map['port']) : '';
  const host = map['host']
    ? String(map['host'])
    : `${hostname}${port ? `:${port}` : ''}`;
  const pathname = map['pathname'] ? String(map['pathname']) : '';
  let search = map['search'] ? String(map['search']) : '';
  if (!search && map['query']) {
    search = typeof map['query'] === 'string'
      ? `?${map['query'].replace(/^\?/, '')}`
      : `?${querystringStringify(map['query'] as Record<string, unknown>)}`;
  }
  if (search && !search.startsWith('?')) search = `?${search}`;
  const hash = map['hash'] ? String(map['hash']) : '';
  const normalizedHash = hash && !hash.startsWith('#') ? `#${hash}` : hash;
  return `${protocol}${slashes ? '//' : ''}${auth ? `${auth}@` : ''}${host}${pathname.startsWith('/') || !host ? pathname : `/${pathname}`}${search}${normalizedHash}`;
}

function decodeQueryPart(value: string): string {
  const spaced = value.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(spaced);
  } catch {
    return spaced;
  }
}

function encodeQueryPart(value: unknown): string {
  return encodeURIComponent(String(value))
    .replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function querystringParse(
  raw: unknown,
  separator = '&',
  equals = '=',
  options: { maxKeys?: number; decodeURIComponent?: (value: string) => string } = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null);
  const text = String(raw ?? '');
  if (!text) return out;
  const sep = String(separator || '&');
  const eq = String(equals || '=');
  const decode = options.decodeURIComponent ?? decodeQueryPart;
  const maxKeys = options.maxKeys == null ? 1000 : Math.max(0, Math.trunc(options.maxKeys));
  let count = 0;
  for (const pair of text.split(sep)) {
    if (!pair || count >= maxKeys) continue;
    const index = pair.indexOf(eq);
    const rawKey = index >= 0 ? pair.slice(0, index) : pair;
    const rawValue = index >= 0 ? pair.slice(index + eq.length) : '';
    const key = decode(rawKey);
    const value = decode(rawValue);
    count++;
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      const existing = out[key];
      if (Array.isArray(existing)) existing.push(value);
      else out[key] = [existing, value];
    } else {
      out[key] = value;
    }
  }
  return out;
}

function querystringStringify(
  value: unknown,
  separator = '&',
  equals = '=',
  options: { encodeURIComponent?: (value: string) => string } = {},
): string {
  if (!value || typeof value !== 'object') return '';
  const encode = options.encodeURIComponent ?? encodeQueryPart;
  const sep = String(separator || '&');
  const eq = String(equals || '=');
  const pairs: string[] = [];
  for (const [rawKey, rawValue] of Object.entries(value as Record<string, unknown>)) {
    if (rawValue === undefined) continue;
    const key = encode(rawKey);
    const values = Array.isArray(rawValue) ? rawValue : [rawValue];
    for (const entry of values) {
      if (entry === undefined) continue;
      const serialized =
        entry !== null && typeof entry === 'object'
          ? ''
          : String(entry);
      pairs.push(`${key}${eq}${encode(serialized)}`);
    }
  }
  return pairs.join(sep);
}

const urlShim: ScriptShimFactory = (module) => {
  module.exports = {
    URL,
    URLSearchParams,
    parse: urlParse,
    format: urlFormat,
    resolve: (from: string, to: string) => {
      try {
        return new URL(String(to), String(from)).href;
      } catch {
        return String(to);
      }
    },
    fileURLToPath: (input: string | URL) => {
      const url = input instanceof URL ? input : new URL(String(input));
      if (url.protocol !== 'file:') throw new TypeError('The URL must be of scheme file');
      let pathname = decodeURIComponent(url.pathname);
      if (/^\/[A-Za-z]:\//.test(pathname)) pathname = pathname.slice(1).replace(/\//g, '\\');
      return pathname;
    },
    pathToFileURL: (path: string) => {
      const resolved = String(path).startsWith('/') ? String(path) : `/${String(path)}`;
      return new URL(`file://${resolved.split('/').map(encodeURIComponent).join('/')}`);
    },
    domainToASCII: (domain: string) => {
      try {
        return new URL(`http://${domain}`).hostname;
      } catch {
        return '';
      }
    },
    domainToUnicode: (domain: string) => String(domain),
  };
};

const querystringShim: ScriptShimFactory = (module) => {
  module.exports = {
    parse: (raw: unknown, separator?: string, equals?: string, options?: Record<string, unknown>) =>
      querystringParse(raw, separator, equals, options as { maxKeys?: number }),
    stringify: (value: unknown, separator?: string, equals?: string, options?: Record<string, unknown>) =>
      querystringStringify(value, separator, equals, options as Record<string, never>),
    escape: encodeQueryPart,
    unescape: decodeQueryPart,
    decode: querystringParse,
    encode: querystringStringify,
  };
};

function normalizePosixPath(path: string): string {
  if (!path) return '.';
  const isAbsolute = path.startsWith('/');
  const trailingSlash = path.length > 1 && path.endsWith('/');
  const segments = path.split('/');
  const resolved: string[] = [];
  for (const segment of segments) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (resolved.length > 0 && resolved[resolved.length - 1] !== '..') resolved.pop();
      else if (!isAbsolute) resolved.push('..');
    } else {
      resolved.push(segment);
    }
  }
  let result = resolved.join('/');
  if (!result && !isAbsolute) result = '.';
  if (isAbsolute) result = `/${result}`;
  if (result && trailingSlash && !result.endsWith('/')) result += '/';
  return result || (isAbsolute ? '/' : '.');
}

function posixDirname(path: string): string {
  const trimmed = path.replace(/\/+$/, '') || path;
  const index = trimmed.lastIndexOf('/');
  if (index < 0) return '.';
  if (index === 0) return '/';
  return trimmed.slice(0, index) || '/';
}

function posixBasename(path: string, ext?: string): string {
  const trimmed = path.replace(/\/+$/, '') || path;
  const index = trimmed.lastIndexOf('/');
  let base = index >= 0 ? trimmed.slice(index + 1) : trimmed;
  if (ext && base.endsWith(ext) && base !== ext) base = base.slice(0, -ext.length);
  return base;
}

function posixExtname(path: string): string {
  const base = posixBasename(path);
  const index = base.lastIndexOf('.');
  if (index <= 0) return '';
  return base.slice(index);
}

function posixParse(path: string): Record<string, string | null> {
  const root = path.startsWith('/') ? '/' : '';
  const dir = posixDirname(path);
  const base = posixBasename(path);
  const ext = posixExtname(path);
  return {
    root,
    dir: dir === '.' && !path.includes('/') ? '' : dir,
    base,
    ext,
    name: ext ? base.slice(0, -ext.length) : base,
  };
}

function posixFormat(parts: Record<string, unknown>): string {
  const dir = parts['dir'] ? String(parts['dir']) : '';
  const root = parts['root'] ? String(parts['root']) : '';
  let base = parts['base'] ? String(parts['base']) : '';
  if (!base) {
    const name = parts['name'] ? String(parts['name']) : '';
    const ext = parts['ext'] ? String(parts['ext']) : '';
    base = `${name}${ext && !ext.startsWith('.') ? '.' : ''}${ext}`;
  }
  if (!dir && !root) return base;
  return `${root}${dir && dir !== root ? `${dir.replace(/^\//, '')}/` : ''}${base}`.replace(/\/+/g, '/');
}

const posixPath = {
  sep: '/',
  delimiter: ':',
  normalize: (path: string) => normalizePosixPath(String(path ?? '')),
  isAbsolute: (path: string) => String(path ?? '').startsWith('/'),
  join: (...parts: unknown[]) => normalizePosixPath(parts.map((part) => String(part ?? '')).filter(Boolean).join('/') || '.'),
  resolve: (...parts: unknown[]) => {
    let resolved = '';
    for (let i = parts.length - 1; i >= 0; i--) {
      const part = String(parts[i] ?? '');
      if (!part) continue;
      resolved = `${part}/${resolved}`;
      if (part.startsWith('/')) break;
    }
    const normalized = normalizePosixPath(resolved || '/');
    return normalized.startsWith('/') ? normalized : `/${normalized}`;
  },
  dirname: (path: string) => posixDirname(String(path ?? '')),
  basename: (path: string, ext?: string) => posixBasename(String(path ?? ''), ext),
  extname: (path: string) => posixExtname(String(path ?? '')),
  parse: (path: string) => posixParse(String(path ?? '')),
  format: (parts: Record<string, unknown>) => posixFormat(parts ?? {}),
  relative: (from: string, to: string) => {
    const fromParts = normalizePosixPath(String(from ?? '')).split('/').filter(Boolean);
    const toParts = normalizePosixPath(String(to ?? '')).split('/').filter(Boolean);
    let shared = 0;
    while (shared < fromParts.length && shared < toParts.length && fromParts[shared] === toParts[shared]) shared++;
    const up = fromParts.slice(shared).map(() => '..');
    return [...up, ...toParts.slice(shared)].join('/');
  },
  toNamespacedPath: (path: string) => String(path ?? ''),
};

const pathShim: ScriptShimFactory = (module) => {
  module.exports = {
    ...posixPath,
    posix: posixPath,
    win32: { ...posixPath, sep: '\\', delimiter: ';' },
  };
};

class ScriptEventEmitter {
  private handlers = new Map<string | symbol, Array<(...args: unknown[]) => void>>();
  private maxListeners = 10;

  on(event: string | symbol, listener: (...args: unknown[]) => void): this {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    const list = this.handlers.get(event) ?? [];
    list.push(listener);
    this.handlers.set(event, list);
    return this;
  }

  addListener(event: string | symbol, listener: (...args: unknown[]) => void): this {
    return this.on(event, listener);
  }

  prependListener(event: string | symbol, listener: (...args: unknown[]) => void): this {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    const list = this.handlers.get(event) ?? [];
    list.unshift(listener);
    this.handlers.set(event, list);
    return this;
  }

  once(event: string | symbol, listener: (...args: unknown[]) => void): this {
    const wrapped = (...args: unknown[]) => {
      this.off(event, wrapped);
      listener(...args);
    };
    return this.on(event, wrapped);
  }

  prependOnceListener(event: string | symbol, listener: (...args: unknown[]) => void): this {
    const wrapped = (...args: unknown[]) => {
      this.off(event, wrapped);
      listener(...args);
    };
    return this.prependListener(event, wrapped);
  }

  off(event: string | symbol, listener: (...args: unknown[]) => void): this {
    const list = this.handlers.get(event);
    if (!list) return this;
    const index = list.lastIndexOf(listener);
    if (index >= 0) list.splice(index, 1);
    if (list.length === 0) this.handlers.delete(event);
    return this;
  }

  removeListener(event: string | symbol, listener: (...args: unknown[]) => void): this {
    return this.off(event, listener);
  }

  removeAllListeners(event?: string | symbol): this {
    if (event === undefined) this.handlers.clear();
    else this.handlers.delete(event);
    return this;
  }

  emit(event: string | symbol, ...args: unknown[]): boolean {
    const list = this.handlers.get(event);
    if (!list || list.length === 0) return false;
    for (const listener of [...list]) listener.apply(this, args);
    return true;
  }

  listeners(event: string | symbol): Array<(...args: unknown[]) => void> {
    return [...(this.handlers.get(event) ?? [])];
  }

  listenerCount(event: string | symbol): number {
    return this.handlers.get(event)?.length ?? 0;
  }

  eventNames(): Array<string | symbol> {
    return [...this.handlers.keys()];
  }

  setMaxListeners(count: number): this {
    this.maxListeners = Math.max(0, Math.trunc(count));
    return this;
  }

  getMaxListeners(): number {
    return this.maxListeners;
  }

  rawListeners(event: string | symbol): Array<(...args: unknown[]) => void> {
    return this.listeners(event);
  }
}

const eventsShim: ScriptShimFactory = (module) => {
  const EventEmitter = ScriptEventEmitter as typeof ScriptEventEmitter & {
    once: (emitter: ScriptEventEmitter, event: string | symbol) => Promise<unknown[]>;
  };
  EventEmitter.once = (emitter, event) =>
    new Promise((resolve) => emitter.once(event, (...args: unknown[]) => resolve(args)));
  module.exports = { EventEmitter, default: EventEmitter, once: EventEmitter.once };
};

// ---------------------------------------------------------------------------
// Minimal pure-JS stream / string_decoder shims
// ---------------------------------------------------------------------------

class ScriptStream extends ScriptEventEmitter {
  readable = true;
  writable = true;
  writableEnded = false;
  readableEnded = false;
  destroyed = false;
  readableEncoding: string | null = null;
  private bufferedChunks: unknown[] = [];
  private flowing = false;
  private endEmitted = false;

  setEncoding(encoding: string): this {
    this.readableEncoding = String(encoding || 'utf8');
    return this;
  }

  private convertChunk(chunk: unknown): unknown {
    if (
      this.readableEncoding &&
      (chunk instanceof ScriptBuffer || chunk instanceof Uint8Array)
    ) {
      const buffer = chunk instanceof ScriptBuffer ? chunk : ScriptBuffer.from(chunk);
      return buffer.toString(this.readableEncoding);
    }
    return chunk;
  }

  push(chunk: unknown): boolean {
    if (chunk === null || chunk === undefined) {
      this.readableEnded = true;
      this.flushBuffered();
      this.maybeEmitEnd();
      return false;
    }
    const converted = this.convertChunk(chunk);
    if (this.flowing || this.listenerCount('data') > 0) {
      this.emit('data', converted);
      return true;
    }
    this.bufferedChunks.push(converted);
    return true;
  }

  private flushBuffered(): void {
    if (!this.flowing) return;
    while (this.bufferedChunks.length > 0) {
      const chunk = this.bufferedChunks.shift();
      this.emit('data', chunk);
    }
  }

  private maybeEmitEnd(): void {
    if (this.readableEnded && !this.endEmitted && this.bufferedChunks.length === 0) {
      this.endEmitted = true;
      this.emit('end');
      this.emit('close');
    }
  }

  override on(event: string | symbol, listener: (...args: unknown[]) => void): this {
    super.on(event, listener);
    if (event === 'data') {
      this.flowing = true;
      this.flushBuffered();
    }
    if (event === 'end' || event === 'close') {
      this.maybeEmitEnd();
    }
    return this;
  }

  override addListener(event: string | symbol, listener: (...args: unknown[]) => void): this {
    return this.on(event, listener);
  }

  pause(): this {
    this.flowing = false;
    return this;
  }

  resume(): this {
    this.flowing = true;
    this.flushBuffered();
    this.maybeEmitEnd();
    return this;
  }

  isPaused(): boolean {
    return !this.flowing;
  }

  get readableLength(): number {
    return this.bufferedChunks.length;
  }

  read(): unknown {
    return this.bufferedChunks.shift() ?? null;
  }

  unshift(chunk: unknown): void {
    this.bufferedChunks.unshift(chunk);
  }

  pipe<T extends { write?: (chunk: unknown) => unknown; end?: (chunk?: unknown) => unknown }>(
    destination: T,
    options?: { end?: boolean },
  ): T {
    this.on('data', (chunk) => {
      destination.write?.(chunk);
    });
    this.on('end', () => {
      if (options?.end !== false) destination.end?.();
    });
    return destination;
  }

  _write(
    _chunk: unknown,
    _encoding: unknown,
    callback: (error?: unknown, result?: unknown) => void,
  ): void {
    callback(null);
  }

  _transform(
    chunk: unknown,
    encoding: unknown,
    callback: (error?: unknown, result?: unknown) => void,
  ): void {
    void encoding;
    callback(null, chunk);
  }

  write(
    chunk: unknown,
    encodingOrCallback?: unknown,
    maybeCallback?: (error?: unknown) => void,
  ): boolean {
    let encoding: unknown = encodingOrCallback;
    let callback = maybeCallback;
    if (typeof encodingOrCallback === 'function') {
      callback = encodingOrCallback as (error?: unknown) => void;
      encoding = undefined;
    }
    let called = false;
    const done = (error?: unknown, result?: unknown) => {
      if (called) return;
      called = true;
      if (error) {
        this.emit('error', error);
        callback?.(error);
      } else {
        callback?.();
      }
      void result;
    };
    try {
      this._write(chunk, encoding ?? 'utf8', done);
    } catch (error) {
      this.emit('error', error);
      callback?.(error);
      return false;
    }
    return true;
  }

  end(
    chunkOrCallback?: unknown,
    encoding?: unknown,
    maybeCallback?: () => void,
  ): this {
    let chunk: unknown;
    let callback = maybeCallback;
    if (typeof chunkOrCallback === 'function') callback = chunkOrCallback as () => void;
    else if (chunkOrCallback !== undefined && chunkOrCallback !== null) {
      chunk = chunkOrCallback;
      if (typeof encoding === 'function') callback = encoding as () => void;
    }
    if (chunk !== undefined) this.write(chunk);
    this.writableEnded = true;
    this.readableEnded = true;
    this.emit('finish');
    this.push(null);
    callback?.();
    return this;
  }

  destroy(error?: unknown): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    this.writableEnded = true;
    this.readableEnded = true;
    if (error) this.emit('error', error);
    this.emit('close');
    return this;
  }
}

class ScriptReadable extends ScriptStream {
  readable = true;
  writable = false;
  constructor(options?: { read?: (size?: number) => unknown }) {
    super();
    if (options && typeof options.read === 'function') {
      (this as { _read?: (size?: number) => unknown })._read = options.read;
    }
  }
  _read(_size?: number): void {}
}

class ScriptWritable extends ScriptStream {
  readable = false;
  writable = true;
  constructor(options?: { write?: (chunk: unknown, encoding: unknown, cb: (error?: unknown) => void) => void }) {
    super();
    if (options && typeof options.write === 'function') {
      this._write = (chunk, encoding, cb) => options.write!(chunk, encoding, cb);
    }
  }
}

class ScriptDuplex extends ScriptStream {
  constructor(options?: { read?: (size?: number) => unknown; write?: (chunk: unknown, encoding: unknown, cb: (error?: unknown) => void) => void }) {
    super();
    if (options && typeof options.write === 'function') {
      this._write = (chunk, encoding, cb) => options.write!(chunk, encoding, cb);
    }
    if (options && typeof options.read === 'function') {
      (this as { _read?: (size?: number) => unknown })._read = options.read;
    }
  }
}

class ScriptTransform extends ScriptDuplex {
  constructor(options?: {
    transform?: (chunk: unknown, encoding: unknown, cb: (error?: unknown, result?: unknown) => void) => void;
    read?: (size?: number) => unknown;
    write?: (chunk: unknown, encoding: unknown, cb: (error?: unknown) => void) => void;
  }) {
    super(options);
    if (options && typeof options.transform === 'function') {
      const transform = options.transform;
      this._transform = (chunk, encoding, cb) => transform.call(this, chunk, encoding, cb);
    }
  }

  override _write(
    chunk: unknown,
    encoding: unknown,
    callback: (error?: unknown, result?: unknown) => void,
  ): void {
    let called = false;
    const done = (error?: unknown, result?: unknown) => {
      if (called) return;
      called = true;
      if (error) callback(error);
      else {
        if (result !== undefined && result !== null) this.push(result);
        callback(null);
      }
    };
    try {
      this._transform(chunk, encoding, done);
    } catch (error) {
      callback(error);
    }
  }
}

class ScriptPassThrough extends ScriptTransform {
  constructor(options?: {
    transform?: (chunk: unknown, encoding: unknown, cb: (error?: unknown, result?: unknown) => void) => void;
  }) {
    super(options);
  }
}

const streamShim: ScriptShimFactory = (module) => {
  class Stream extends ScriptStream {}
  Object.assign(Stream, {
    Stream,
    Readable: ScriptReadable,
    Writable: ScriptWritable,
    Duplex: ScriptDuplex,
    Transform: ScriptTransform,
    PassThrough: ScriptPassThrough,
  });
  const finished = (stream: ScriptStream, callback?: (error?: unknown) => void) => {
    let done = false;
    const finish = (error?: unknown) => {
      if (done) return;
      done = true;
      callback?.(error);
    };
    stream.on('end', () => finish());
    stream.on('finish', () => finish());
    stream.on('close', () => finish());
    stream.on('error', (error) => finish(error));
    if (stream.destroyed) finish();
    return () => {};
  };
  const pipeline = (...args: unknown[]) => {
    const callback =
      typeof args[args.length - 1] === 'function'
        ? (args.pop() as (error?: unknown) => void)
        : undefined;
    const streams = args.filter(
      (entry): entry is ScriptStream =>
        Boolean(entry) && typeof entry === 'object' && 'pipe' in (entry as object),
    );
    for (let i = 0; i < streams.length - 1; i++) {
      streams[i].pipe(streams[i + 1] as ScriptStream & { write?: (chunk: unknown) => unknown; end?: () => unknown });
    }
    if (streams.length > 0) finished(streams[streams.length - 1], callback);
    else callback?.();
    return streams[streams.length - 1];
  };
  const streamModule: Record<string, unknown> = {
    Stream,
    Readable: ScriptReadable,
    Writable: ScriptWritable,
    Duplex: ScriptDuplex,
    Transform: ScriptTransform,
    PassThrough: ScriptPassThrough,
    finished,
    pipeline,
    default: Stream,
  };
  (ScriptReadable as unknown as Record<string, unknown>)['from'] = (
    iterable: Iterable<unknown> | AsyncIterable<unknown>,
  ) => {
    const readable = new ScriptReadable();
    void (async () => {
      try {
        for await (const chunk of iterable) readable.push(chunk);
      } catch (error) {
        readable.emit('error', error);
      } finally {
        readable.push(null);
      }
    })();
    return readable;
  };
  module.exports = streamModule;
};

function decodeStringDecoderChunk(encoding: string, value: unknown, stream: boolean): string {
  const bytes = value instanceof ScriptBuffer || value instanceof Uint8Array
    ? value
    : ScriptBuffer.from(value as string | number[] | ArrayBuffer);
  const normalized = String(encoding || 'utf8').toLowerCase().replace(/[-_]/g, '');
  if (normalized === 'utf16le' || normalized === 'ucs2') {
    const len = bytes.length - (bytes.length % 2);
    let out = '';
    for (let i = 0; i < len; i += 2) {
      out += String.fromCharCode(bytes[i] | (bytes[i + 1] << 8));
    }
    return out;
  }
  if (normalized === 'latin1' || normalized === 'binary' || normalized === 'ascii') {
    let out = '';
    for (const byte of bytes) out += String.fromCharCode(byte);
    return out;
  }
  try {
    return new TextDecoder('utf-8').decode(bytes, { stream });
  } catch {
    return bytes instanceof ScriptBuffer ? bytes.toString('utf8') : '';
  }
}

class ScriptStringDecoder {
  encoding: string;
  private pending: Uint8Array = new Uint8Array(0);
  constructor(encoding = 'utf8') {
    this.encoding = String(encoding || 'utf8');
  }
  write(value: unknown): string {
    const bytes = value instanceof Uint8Array
      ? value
      : ScriptBuffer.from(value as string | number[] | ArrayBuffer);
    if (String(this.encoding).toLowerCase().replace(/[-_]/g, '') === 'utf8') {
      const merged = new Uint8Array(this.pending.length + bytes.length);
      merged.set(this.pending);
      merged.set(bytes, this.pending.length);
      // Preserve an incomplete trailing UTF-8 sequence for the next write().
      let cut = merged.length;
      const maxBack = Math.min(3, merged.length);
      for (let back = 1; back <= maxBack; back++) {
        const byte = merged[merged.length - back];
        if ((byte & 0b11000000) !== 0b10000000) {
          const needed = (byte & 0b10000000) === 0 ? 1 : (byte & 0b11100000) === 0b11000000 ? 2 : (byte & 0b11110000) === 0b11100000 ? 3 : 4;
          if (needed > back) cut = merged.length - back;
          break;
        }
        if (back === maxBack) cut = merged.length;
      }
      const complete = merged.subarray(0, cut);
      this.pending = merged.subarray(cut).slice();
      return decodeStringDecoderChunk(this.encoding, complete, false);
    }
    return decodeStringDecoderChunk(this.encoding, bytes, false);
  }
  end(value?: unknown): string {
    const tail = value != null ? this.write(value) : '';
    const pending = this.pending;
    this.pending = new Uint8Array(0);
    return `${tail}${pending.length ? decodeStringDecoderChunk(this.encoding, pending, false) : ''}`;
  }
}

const stringDecoderShim: ScriptShimFactory = (module) => {
  module.exports = { StringDecoder: ScriptStringDecoder, default: ScriptStringDecoder };
};

function deepStrictEqual(left: unknown, right: unknown, seen = new WeakMap<object, object>()): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || left == null || right == null) {
    return false;
  }
  if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) return false;
  if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
  if (left instanceof RegExp && right instanceof RegExp) return String(left) === String(right);
  if (left instanceof Map && right instanceof Map) {
    if (left.size !== right.size) return false;
    for (const [key, value] of left) {
      if (!right.has(key) || !deepStrictEqual(value, right.get(key), seen)) return false;
    }
    return true;
  }
  if (left instanceof Set && right instanceof Set) {
    if (left.size !== right.size) return false;
    for (const value of left) {
      if (!right.has(value)) return false;
    }
    return true;
  }
  if (ArrayBuffer.isView(left) && ArrayBuffer.isView(right)) {
    const a = new Uint8Array(left.buffer, left.byteOffset, left.byteLength);
    const b = new Uint8Array(right.buffer, right.byteOffset, right.byteLength);
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  const previous = seen.get(left);
  if (previous) return previous === right;
  seen.set(left, right);
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
    if (
      !deepStrictEqual(
        (left as Record<string, unknown>)[key],
        (right as Record<string, unknown>)[key],
        seen,
      )
    ) {
      return false;
    }
  }
  return true;
}

function inspectValue(value: unknown, depth = 0, seen = new WeakSet<object>()): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'function') return `[Function: ${value.name || 'anonymous'}]`;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  if (value instanceof RegExp) return String(value);
  if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`;
  if (value instanceof ScriptBuffer) return `<Buffer ${bytesToHex(value)}>`;
  if (value instanceof Uint8Array) return `Uint8Array(${value.length}) [ ${Array.from(value).join(', ')} ]`;
  if (value instanceof URL) return `URL { href: '${value.href}' }`;
  if (typeof value === 'object') {
    if (seen.has(value)) return '[Circular]';
    if (depth > 4) return '[Object]';
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return `[ ${value.map((entry) => inspectValue(entry, depth + 1, seen)).join(', ')} ]`;
      }
      if (value instanceof Map) {
        return `Map(${value.size}) { ${[...value.entries()].map(([k, v]) => `${inspectValue(k, depth + 1, seen)} => ${inspectValue(v, depth + 1, seen)}`).join(', ')} }`;
      }
      if (value instanceof Set) {
        return `Set(${value.size}) { ${[...value].map((entry) => inspectValue(entry, depth + 1, seen)).join(', ')} }`;
      }
      const entries = Object.entries(value as Record<string, unknown>)
        .map(([key, entry]) => `${/^[A-Za-z_$][\w$]*$/.test(key) ? key : `'${key}'`}: ${inspectValue(entry, depth + 1, seen)}`);
      return entries.length ? `{ ${entries.join(', ')} }` : '{}';
    } finally {
      seen.delete(value);
    }
  }
  return String(value);
}

function formatUtil(first: unknown, ...args: unknown[]): string {
  if (typeof first !== 'string') return [first, ...args].map((value) => inspectValue(value)).join(' ');
  let index = 0;
  const rendered = first.replace(/%([sdifjoOc%])/g, (_match, token: string) => {
    if (token === '%') return '%';
    if (index >= args.length) return `%${token}`;
    const value = args[index++];
    switch (token) {
      case 's':
        return typeof value === 'string' ? value : inspectValue(value);
      case 'd':
      case 'i':
        return String(Number(value));
      case 'f':
        return String(Number(value));
      case 'j':
        try {
          return JSON.stringify(value);
        } catch {
          return '[Circular]';
        }
      case 'c':
        return '';
      default:
        return inspectValue(value);
    }
  });
  const rest = args.slice(index).map((value) => inspectValue(value));
  return [rendered, ...rest].filter(Boolean).join(' ');
}

function promisify<T extends (...args: any[]) => unknown>(fn: T) {
  if (typeof fn !== 'function') throw new TypeError('The "original" argument must be of type Function.');
  return function promisified(this: unknown, ...args: unknown[]) {
    return new Promise((resolve, reject) => {
      fn.apply(this, [
        ...args,
        (error: unknown, value: unknown) => {
          if (error != null) reject(error);
          else resolve(value);
        },
      ]);
    });
  };
}

const utilShim: ScriptShimFactory = (module) => {
  module.exports = {
    format: formatUtil,
    formatWithOptions: (_options: unknown, ...args: unknown[]) => formatUtil(args[0], ...args.slice(1)),
    inspect: (value: unknown) => inspectValue(value),
    isDeepStrictEqual: deepStrictEqual,
    promisify,
    callbackify: (fn: (...args: unknown[]) => Promise<unknown>) => (...args: unknown[]) => {
      const callback = args[args.length - 1];
      if (typeof callback !== 'function') throw new TypeError('The last argument must be a function.');
      fn(...args.slice(0, -1)).then(
        (value) => callback(null, value),
        (error) => callback(error),
      );
    },
    inherits: (ctor: { prototype: object; super_?: unknown }, superCtor: { prototype: object }) => {
      Object.setPrototypeOf(ctor.prototype, superCtor.prototype);
      ctor.super_ = superCtor;
    },
    deprecate: (fn: (...args: unknown[]) => unknown) => fn,
    debuglog: () => () => {},
    isArray: Array.isArray,
    isBoolean: (value: unknown) => typeof value === 'boolean' || value instanceof Boolean,
    isBuffer: (value: unknown) => value instanceof ScriptBuffer,
    isDate: (value: unknown) => value instanceof Date,
    isError: (value: unknown) => value instanceof Error,
    isFunction: (value: unknown) => typeof value === 'function',
    isNull: (value: unknown) => value === null,
    isNullOrUndefined: (value: unknown) => value == null,
    isNumber: (value: unknown) => typeof value === 'number' || value instanceof Number,
    isObject: (value: unknown) => value !== null && typeof value === 'object',
    isPrimitive: (value: unknown) => value === null || (typeof value !== 'object' && typeof value !== 'function'),
    isRegExp: (value: unknown) => value instanceof RegExp,
    isString: (value: unknown) => typeof value === 'string' || value instanceof String,
    isSymbol: (value: unknown) => typeof value === 'symbol',
    isUndefined: (value: unknown) => value === undefined,
    _extend: (target: Record<string, unknown>, source: Record<string, unknown>) =>
      Object.assign(target, source),
    TextEncoder,
    TextDecoder,
    types: {
      isArguments: (value: unknown) => Object.prototype.toString.call(value) === '[object Arguments]',
      isArrayBuffer: (value: unknown) => value instanceof ArrayBuffer,
      isArrayBufferView: (value: unknown) => ArrayBuffer.isView(value),
      isAsyncFunction: (value: unknown) => typeof value === 'function' && value.constructor.name === 'AsyncFunction',
      isBigInt64Array: (value: unknown) => value instanceof BigInt64Array,
      isBigUint64Array: (value: unknown) => value instanceof BigUint64Array,
      isDataView: (value: unknown) => value instanceof DataView,
      isDate: (value: unknown) => value instanceof Date,
      isFloat32Array: (value: unknown) => value instanceof Float32Array,
      isFloat64Array: (value: unknown) => value instanceof Float64Array,
      isInt8Array: (value: unknown) => value instanceof Int8Array,
      isInt16Array: (value: unknown) => value instanceof Int16Array,
      isInt32Array: (value: unknown) => value instanceof Int32Array,
      isMap: (value: unknown) => value instanceof Map,
      isNativeError: (value: unknown) => value instanceof Error,
      isPromise: (value: unknown) =>
        Boolean(value) && typeof (value as { then?: unknown }).then === 'function',
      isRegExp: (value: unknown) => value instanceof RegExp,
      isSet: (value: unknown) => value instanceof Set,
      isTypedArray: (value: unknown) => ArrayBuffer.isView(value) && !(value instanceof DataView),
      isUint8Array: (value: unknown) => value instanceof Uint8Array,
      isUint8ClampedArray: (value: unknown) => value instanceof Uint8ClampedArray,
      isUint16Array: (value: unknown) => value instanceof Uint16Array,
      isUint32Array: (value: unknown) => value instanceof Uint32Array,
    },
  };
};

class ScriptAssertionError extends Error {
  actual: unknown;
  expected: unknown;
  operator: string;

  constructor(options: Record<string, unknown>) {
    super(String(options['message'] ?? 'Assertion failed'));
    this.name = 'AssertionError';
    this.actual = options['actual'];
    this.expected = options['expected'];
    this.operator = String(options['operator'] ?? '');
  }
}

const assertShim: ScriptShimFactory = (module) => {
  const assert = ((value: unknown, message?: string) => {
    if (!value) throw new ScriptAssertionError({ actual: value, expected: true, operator: '==', message: message ?? 'The expression evaluated to a falsy value.' });
  }) as unknown as Record<string, unknown> & ((value: unknown, message?: string) => void);
  assert['ok'] = assert;
  assert['AssertionError'] = ScriptAssertionError;
  const fail = (message?: string) => {
    throw new ScriptAssertionError({ actual: undefined, expected: undefined, operator: 'fail', message: message ?? 'Failed' });
  };
  assert['fail'] = fail;
  assert['equal'] = (actual: unknown, expected: unknown, message?: string) => {
    // eslint-disable-next-line eqeqeq
    if (actual != expected) throw new ScriptAssertionError({ actual, expected, operator: '==', message: message ?? `${inspectValue(actual)} == ${inspectValue(expected)}` });
  };
  assert['notEqual'] = (actual: unknown, expected: unknown, message?: string) => {
    // eslint-disable-next-line eqeqeq
    if (actual == expected) throw new ScriptAssertionError({ actual, expected, operator: '!=', message: message ?? `${inspectValue(actual)} != ${inspectValue(expected)}` });
  };
  assert['strictEqual'] = (actual: unknown, expected: unknown, message?: string) => {
    if (!Object.is(actual, expected)) throw new ScriptAssertionError({ actual, expected, operator: 'strictEqual', message: message ?? `${inspectValue(actual)} === ${inspectValue(expected)}` });
  };
  assert['notStrictEqual'] = (actual: unknown, expected: unknown, message?: string) => {
    if (Object.is(actual, expected)) throw new ScriptAssertionError({ actual, expected, operator: 'notStrictEqual', message });
  };
  assert['deepEqual'] = (actual: unknown, expected: unknown, message?: string) => {
    if (!deepStrictEqual(actual, expected)) throw new ScriptAssertionError({ actual, expected, operator: 'deepEqual', message: message ?? 'Expected values to be loosely deep-equal.' });
  };
  assert['deepStrictEqual'] = assert['deepEqual'];
  assert['notDeepEqual'] = (actual: unknown, expected: unknown, message?: string) => {
    if (deepStrictEqual(actual, expected)) throw new ScriptAssertionError({ actual, expected, operator: 'notDeepEqual', message });
  };
  assert['doesNotThrow'] = (fn: () => unknown, message?: string) => {
    try {
      return fn();
    } catch (error) {
      throw new ScriptAssertionError({ actual: error, expected: null, operator: 'doesNotThrow', message: message ?? `Missing expected exception: ${String(error)}` });
    }
  };
  assert['throws'] = (fn: () => unknown, message?: string) => {
    try {
      fn();
    } catch (error) {
      return error;
    }
    throw new ScriptAssertionError({ actual: null, expected: Error, operator: 'throws', message: message ?? 'Missing expected exception.' });
  };
  assert['match'] = (value: string, pattern: RegExp, message?: string) => {
    if (!pattern.test(value)) throw new ScriptAssertionError({ actual: value, expected: pattern, operator: 'match', message });
  };
  assert['rejects'] = async (promise: Promise<unknown> | (() => Promise<unknown>), message?: string) => {
    try {
      await (typeof promise === 'function' ? promise() : promise);
    } catch (error) {
      return error;
    }
    throw new ScriptAssertionError({ actual: null, expected: Error, operator: 'rejects', message: message ?? 'Missing expected rejection.' });
  };
  module.exports = assert;
};

export const BUILTIN_SHIM_FACTORIES: Record<string, ScriptShimFactory> = {
  assert: assertShim,
  buffer: bufferShim,
  crypto: cryptoShim,
  events: eventsShim,
  path: pathShim,
  querystring: querystringShim,
  stream: streamShim,
  string_decoder: stringDecoderShim,
  url: urlShim,
  util: utilShim,
  atob: (module) => {
    module.exports = (value: string) => atob(String(value));
  },
  btoa: (module) => {
    module.exports = (value: string) => btoa(String(value));
  },
};

export type { ScriptCommonJsModule, ScriptRequireContext, ScriptRequireFunction };
