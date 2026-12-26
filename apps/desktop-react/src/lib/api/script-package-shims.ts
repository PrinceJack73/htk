/**
 * Curated compatibility shims for npm packages commonly used by Requestly
 * scripts (lodash, crypto-js, uuid, moment/dayjs, axios, qs, query-string).
 *
 * These are intentionally bounded pure-JS implementations: unsupported
 * libraries/methods fail with explicit errors instead of loading arbitrary
 * Node packages inside the renderer/worker.
 */
import {
  bytesToBase64,
  bytesToBase64Url,
  bytesToHex,
  bytesToUtf8,
  base64ToBytes,
  base64UrlToBytes,
  hexToBytes,
  utf8ToBytes,
} from './encoding';
import { ScriptBuffer } from './script-buffer';
import { hashBytes, hmacBytes, type ScriptHashAlgorithm } from './script-crypto';
import { scriptRandomBytes } from './script-builtins';
import type {
  ScriptRequireContext,
  ScriptRequireFunction,
  ScriptShimFactory,
} from './script-shim-types';

// ---------------------------------------------------------------------------
// Object/collection utilities shared by lodash and qs
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneDeepValue<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (!value || typeof value !== 'object') return value;
  const object = value as unknown as Record<string, unknown>;
  if (seen.has(object)) return seen.get(object) as T;
  if (value instanceof Date) return new Date(value.getTime()) as unknown as T;
  if (value instanceof RegExp) return new RegExp(value.source, value.flags) as unknown as T;
  if (value instanceof ScriptBuffer) return ScriptBuffer.from(value) as unknown as T;
  if (ArrayBuffer.isView(value)) {
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    return copy as unknown as T;
  }
  if (value instanceof Map) {
    const out = new Map();
    seen.set(object, out);
    for (const [key, entry] of value) out.set(cloneDeepValue(key, seen), cloneDeepValue(entry, seen));
    return out as unknown as T;
  }
  if (value instanceof Set) {
    const out = new Set();
    seen.set(object, out);
    for (const entry of value) out.add(cloneDeepValue(entry, seen));
    return out as unknown as T;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(object, out);
    for (const entry of value) out.push(cloneDeepValue(entry, seen));
    return out as unknown as T;
  }
  const out: Record<string, unknown> = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
  seen.set(object, out);
  for (const [key, entry] of Object.entries(object)) out[key] = cloneDeepValue(entry, seen);
  return out as unknown as T;
}

function deepEqualLoose(left: unknown, right: unknown, seen = new WeakMap<object, object>()): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || left == null || right == null) return false;
  if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
  if (left instanceof RegExp && right instanceof RegExp) return String(left) === String(right);
  if (Array.isArray(left) !== Array.isArray(right)) return false;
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
      !deepEqualLoose(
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

function toPath(path: unknown): string[] {
  if (Array.isArray(path)) return path.map((part) => String(part));
  if (path == null) return [];
  if (typeof path === 'number') return [String(path)];
  const text = String(path);
  if (!text) return [];
  const segments: string[] = [];
  const pattern = /\[(?:'([^']*)'|"([^"]*)"|([^\]]*))\]|([^.[\]]+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const value = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (value !== undefined && value !== '') segments.push(value);
  }
  return segments;
}

function getPathValue(object: unknown, path: unknown, defaultValue?: unknown): unknown {
  const segments = toPath(path);
  let current: unknown = object;
  for (const segment of segments) {
    if (current == null) return defaultValue;
    if (typeof current !== 'object' && typeof current !== 'function') return defaultValue;
    const key = Array.isArray(current) && /^\d+$/.test(segment) ? Number(segment) : segment;
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return defaultValue;
    if (!(key in (current as object))) return defaultValue;
    current = (current as Record<string | number, unknown>)[key];
  }
  return current === undefined ? defaultValue : current;
}

function hasPathValue(object: unknown, path: unknown): boolean {
  const segments = toPath(path);
  let current: unknown = object;
  for (const segment of segments) {
    if (current == null || (typeof current !== 'object' && typeof current !== 'function')) return false;
    if (segment === '__proto__' || segment === 'constructor' || segment === 'prototype') return false;
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return false;
    current = (current as Record<string, unknown>)[segment];
  }
  return true;
}

function setPathValue(object: unknown, path: unknown, value: unknown): unknown {
  if (!object || typeof object !== 'object') return object;
  const segments = toPath(path);
  if (segments.length === 0) return object;
  let current = object as Record<string, unknown>;
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i];
    if (segment === '__proto__' || segment === 'constructor' || segment === 'prototype') return object;
    const existing = current[segment];
    if (existing == null || (typeof existing !== 'object' && typeof existing !== 'function')) {
      const nextSegment = segments[i + 1];
      current[segment] = /^-?\d+$/.test(nextSegment) ? [] : {};
    }
    current = current[segment] as Record<string, unknown>;
  }
  const last = segments[segments.length - 1];
  if (last !== '__proto__' && last !== 'constructor' && last !== 'prototype') {
    current[last] = value;
  }
  return object;
}

function unsetPathValue(object: unknown, path: unknown): boolean {
  if (!object || typeof object !== 'object') return true;
  const segments = toPath(path);
  if (segments.length === 0) return true;
  let current = object as Record<string, unknown>;
  for (let i = 0; i < segments.length - 1; i++) {
    const next = current[segments[i]];
    if (next == null || typeof next !== 'object') return true;
    current = next as Record<string, unknown>;
  }
  return delete current[segments[segments.length - 1]];
}

function mergeLodash(target: unknown, ...sources: unknown[]): unknown {
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    const targetObject =
      target && (typeof target === 'object' || typeof target === 'function')
        ? (target as Record<string, unknown>)
        : {};
    for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      const existing = targetObject[key];
      if (value && typeof value === 'object' && !(value instanceof Date) && !(value instanceof RegExp) && !ArrayBuffer.isView(value)) {
        targetObject[key] = mergeLodash(existing, value);
      } else if (value !== undefined || !(key in targetObject)) {
        targetObject[key] = cloneDeepValue(value);
      }
    }
    target = targetObject;
  }
  return target;
}

function lodashIteratee(
  iteratee: unknown,
): (value: unknown, key?: unknown, object?: unknown, extra?: unknown) => unknown {
  if (typeof iteratee === 'function') {
    return iteratee as (value: unknown, key?: unknown, object?: unknown, extra?: unknown) => unknown;
  }
  if (iteratee == null) return (value) => value;
  if (typeof iteratee === 'string' || typeof iteratee === 'number') {
    return (value) => getPathValue(value, iteratee);
  }
  if (Array.isArray(iteratee)) {
    const [path, expected] = iteratee;
    return (value) => deepEqualLoose(getPathValue(value, path), expected);
  }
  if (typeof iteratee === 'object') {
    const pairs = Object.entries(iteratee as Record<string, unknown>);
    return (value) => pairs.every(([key, expected]) => deepEqualLoose(getPathValue(value, key), expected));
  }
  return (value) => value;
}

function lodashObjectEntries(collection: unknown): Array<[string, unknown]> {
  if (collection == null) return [];
  if (Array.isArray(collection) || typeof collection === 'string') {
    return Array.from(collection as ArrayLike<unknown>, (value, index) => [String(index), value]);
  }
  if (typeof collection === 'object') {
    if (collection instanceof Map) return [...collection.entries()].map(([k, v]) => [String(k), v]);
    return Object.entries(collection as Record<string, unknown>);
  }
  return [];
}

function wordsOf(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
}

function lodashRandom(min: number, max?: number): number {
  let low = Number(min) || 0;
  let high = max == null ? 0 : Number(max) || 0;
  if (max == null) {
    high = low;
    low = 0;
  }
  if (low > high) [low, high] = [high, low];
  return low + Math.floor(Math.random() * (high - low + 1));
}

const lodashMethods: Record<string, (...args: any[]) => unknown> = {
  get: (object: unknown, path: unknown, defaultValue?: unknown) =>
    getPathValue(object, path, defaultValue),
  set: (object: unknown, path: unknown, value: unknown) => {
    setPathValue(object, path, value);
    return object;
  },
  has: (object: unknown, path: unknown) => hasPathValue(object, path),
  hasIn: (object: unknown, path: unknown) => getPathValue(object, path, Symbol.for('__missing__')) !== Symbol.for('__missing__'),
  unset: (object: unknown, path: unknown) => unsetPathValue(object, path),
  update: (object: unknown, path: unknown, updater: (value: unknown) => unknown) => {
    const current = getPathValue(object, path);
    return setPathValue(object, path, typeof updater === 'function' ? updater(current) : current);
  },
  result: (object: unknown, path: unknown, defaultValue?: unknown) => {
    const value = getPathValue(object, path);
    if (typeof value === 'function') {
      try {
        return value.call(object);
      } catch {
        return defaultValue;
      }
    }
    return value === undefined ? (typeof defaultValue === 'function' ? defaultValue() : defaultValue) : value;
  },
  getOr: (object: unknown, path: unknown, defaultValue?: unknown) =>
    getPathValue(object, path, defaultValue),
  cloneDeep: (value: unknown) => cloneDeepValue(value),
  clone: (value: unknown) =>
    Array.isArray(value) ? [...value] : isPlainObject(value) ? { ...value } : value,
  merge: (object: unknown, ...sources: unknown[]) => mergeLodash(object, ...sources),
  assign: (object: unknown, ...sources: unknown[]) =>
    Object.assign(object as object, ...sources.filter((entry) => entry != null)),
  extend: (object: unknown, ...sources: unknown[]) =>
    Object.assign(object as object, ...sources.filter((entry) => entry != null)),
  defaults: (object: unknown, ...sources: unknown[]) => {
    const target = object && typeof object === 'object' ? (object as Record<string, unknown>) : {};
    for (const source of sources) {
      if (!source || typeof source !== 'object') continue;
      for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
        if (target[key] === undefined) target[key] = value;
      }
    }
    return target;
  },
  defaultsDeep: (object: unknown, ...sources: unknown[]) => {
    for (const source of sources.reverse()) {
      if (!source || typeof source !== 'object') continue;
      for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
        const target = object as Record<string, unknown>;
        if (target[key] === undefined) target[key] = cloneDeepValue(value);
        else if (isPlainObject(target[key]) && isPlainObject(value)) {
          lodashMethods['defaultsDeep'](target[key], value);
        }
      }
    }
    return object;
  },
  pick: (object: unknown, ...paths: unknown[]) => {
    const result: Record<string, unknown> = {};
    const flat = paths.flatMap((entry) => (Array.isArray(entry) ? entry : [entry]));
    for (const path of flat) {
      if (hasPathValue(object, path)) setPathValue(result, path, getPathValue(object, path));
    }
    return result;
  },
  omit: (object: unknown, ...paths: unknown[]) => {
    const result = cloneDeepValue(object) as Record<string, unknown>;
    const flat = paths.flatMap((entry) => (Array.isArray(entry) ? entry : [entry]));
    for (const path of flat) unsetPathValue(result, path);
    return result;
  },
  map: (collection: unknown, iteratee?: unknown) => {
    const fn = lodashIteratee(iteratee);
    return lodashObjectEntries(collection).map(([key, value]) => fn(value, key, collection));
  },
  filter: (collection: unknown, predicate?: unknown) => {
    const fn = lodashIteratee(predicate);
    return lodashObjectEntries(collection)
      .filter(([key, value]) => Boolean(fn(value, key, collection)))
      .map(([, value]) => value);
  },
  find: (collection: unknown, predicate?: unknown) => {
    const fn = lodashIteratee(predicate);
    for (const [key, value] of lodashObjectEntries(collection)) {
      if (fn(value, key, collection)) return value;
    }
    return undefined;
  },
  findIndex: (array: unknown, predicate?: unknown) => {
    if (!Array.isArray(array)) return -1;
    const fn = lodashIteratee(predicate);
    return array.findIndex((value, index) => Boolean(fn(value, index, array)));
  },
  some: (collection: unknown, predicate?: unknown) => {
    const fn = lodashIteratee(predicate);
    return lodashObjectEntries(collection).some(([key, value]) => Boolean(fn(value, key, collection)));
  },
  every: (collection: unknown, predicate?: unknown) => {
    const fn = lodashIteratee(predicate);
    return lodashObjectEntries(collection).every(([key, value]) => Boolean(fn(value, key, collection)));
  },
  reduce: (collection: unknown, iteratee: unknown, ...accumulatorArgs: unknown[]) => {
    const entries = lodashObjectEntries(collection);
    const fn = lodashIteratee(iteratee);
    let index = 0;
    let result = accumulatorArgs[0];
    if (accumulatorArgs.length === 0) {
      if (entries.length === 0) return undefined;
      result = entries[0][1];
      index = 1;
    }
    for (; index < entries.length; index++) {
      result = fn(result, entries[index][1], entries[index][0], collection);
    }
    return result;
  },
  forEach: (collection: unknown, iteratee?: unknown) => {
    const fn = lodashIteratee(iteratee);
    for (const [key, value] of lodashObjectEntries(collection)) fn(value, key, collection);
    return collection;
  },
  each: (collection: unknown, iteratee?: unknown) =>
    lodashMethods['forEach'](collection, iteratee),
  mapValues: (object: unknown, iteratee?: unknown) => {
    const fn = lodashIteratee(iteratee);
    const out: Record<string, unknown> = {};
    for (const [key, value] of lodashObjectEntries(object)) out[key] = fn(value, key, object);
    return out;
  },
  mapKeys: (object: unknown, iteratee?: unknown) => {
    const fn = lodashIteratee(iteratee);
    const out: Record<string, unknown> = {};
    for (const [key, value] of lodashObjectEntries(object)) out[String(fn(value, key, object))] = value;
    return out;
  },
  groupBy: (collection: unknown, iteratee?: unknown) => {
    const fn = lodashIteratee(iteratee);
    const out: Record<string, unknown[]> = {};
    for (const [key, value] of lodashObjectEntries(collection)) {
      const group = String(fn(value, key, collection));
      (out[group] ??= []).push(value);
    }
    return out;
  },
  keyBy: (collection: unknown, iteratee?: unknown) => {
    const fn = lodashIteratee(iteratee);
    const out: Record<string, unknown> = {};
    for (const [key, value] of lodashObjectEntries(collection)) {
      out[String(fn(value, key, collection))] = value;
    }
    return out;
  },
  countBy: (collection: unknown, iteratee?: unknown) => {
    const fn = lodashIteratee(iteratee);
    const out: Record<string, number> = {};
    for (const [key, value] of lodashObjectEntries(collection)) {
      const group = String(fn(value, key, collection));
      out[group] = (out[group] ?? 0) + 1;
    }
    return out;
  },
  sortBy: (collection: unknown, ...iteratees: unknown[]) => {
    const entries = lodashObjectEntries(collection).map(([, value]) => value);
    const fns = iteratees.flat().map(lodashIteratee);
    return entries.sort((a, b) => {
      for (const fn of fns) {
        const left = fn(a);
        const right = fn(b);
        if (left === right) continue;
        return (left as never) < (right as never) ? -1 : 1;
      }
      return 0;
    });
  },
  orderBy: (collection: unknown, iteratees: unknown[], orders: unknown[]) => {
    const fns = (iteratees ?? []).map(lodashIteratee);
    const dirs = (orders ?? []).map((entry) => String(entry).toLowerCase());
    return lodashObjectEntries(collection)
      .map(([, value]) => value)
      .sort((a, b) => {
        for (let i = 0; i < fns.length; i++) {
          const left = fns[i](a) as never;
          const right = fns[i](b) as never;
          if (left === right) continue;
          const order = dirs[i] === 'desc' ? -1 : 1;
          return (left < right ? -1 : 1) * order;
        }
        return 0;
      });
  },
  uniq: (array: unknown) => Array.from(new Set(Array.isArray(array) ? array : [])),
  uniqBy: (array: unknown, iteratee?: unknown) => {
    if (!Array.isArray(array)) return [];
    const fn = lodashIteratee(iteratee);
    const seen = new Set<unknown>();
    const out: unknown[] = [];
    for (const value of array) {
      const key = fn(value);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(value);
    }
    return out;
  },
  flatten: (array: unknown) =>
    Array.isArray(array) ? array.flat(1) : [],
  flattenDeep: (array: unknown) =>
    Array.isArray(array) ? array.flat(Infinity) : [],
  chunk: (array: unknown, size = 1) => {
    if (!Array.isArray(array)) return [];
    const chunkSize = Math.max(1, Math.trunc(Number(size) || 1));
    const out: unknown[][] = [];
    for (let i = 0; i < array.length; i += chunkSize) out.push(array.slice(i, i + chunkSize));
    return out;
  },
  compact: (array: unknown) => (Array.isArray(array) ? array.filter(Boolean) : []),
  difference: (array: unknown, ...values: unknown[]) => {
    const exclude = new Set(values.flat());
    return Array.isArray(array) ? array.filter((entry) => !exclude.has(entry)) : [];
  },
  intersection: (...arrays: unknown[]) => {
    const lists = arrays.filter(Array.isArray) as unknown[][];
    if (lists.length === 0) return [];
    const rest = lists.slice(1).map((list) => new Set(list));
    return Array.from(new Set(lists[0])).filter((entry) => rest.every((set) => set.has(entry)));
  },
  union: (...arrays: unknown[]) => Array.from(new Set(arrays.flatMap((entry) => (Array.isArray(entry) ? entry : [])))),
  without: (array: unknown, ...values: unknown[]) => {
    const exclude = new Set(values);
    return Array.isArray(array) ? array.filter((entry) => !exclude.has(entry)) : [];
  },
  includes: (collection: unknown, value: unknown, fromIndex = 0) => {
    if (typeof collection === 'string') return collection.includes(String(value), fromIndex);
    if (Array.isArray(collection)) return collection.includes(value, fromIndex);
    return lodashObjectEntries(collection).some(([, entry]) => entry === value);
  },
  indexOf: (array: unknown, value: unknown, fromIndex = 0) =>
    Array.isArray(array) ? array.indexOf(value, fromIndex) : -1,
  keys: (object: unknown) => (object && typeof object === 'object' ? Object.keys(object) : []),
  values: (object: unknown) => (object && typeof object === 'object' ? Object.values(object) : []),
  entries: (object: unknown) => (object && typeof object === 'object' ? Object.entries(object) : []),
  toPairs: (object: unknown) => (object && typeof object === 'object' ? Object.entries(object) : []),
  fromEntries: (entries: unknown) => Object.fromEntries((Array.isArray(entries) ? entries : []) as Iterable<readonly [PropertyKey, unknown]>),
  isEmpty: (value: unknown) => {
    if (value == null) return true;
    if (typeof value === 'string' || Array.isArray(value) || ArrayBuffer.isView(value)) {
      return (value as ArrayLike<unknown>).length === 0;
    }
    if (value instanceof Map || value instanceof Set) return value.size === 0;
    if (typeof value === 'object') return Object.keys(value).length === 0;
    return true;
  },
  isEqual: (left: unknown, right: unknown) => deepEqualLoose(left, right),
  isMatch: (object: unknown, source: unknown) =>
    lodashIteratee(source)(object) === true ||
    Object.entries(source && typeof source === 'object' ? (source as Record<string, unknown>) : {}).every(
      ([key, value]) => deepEqualLoose(getPathValue(object, key), value),
    ),
  isArray: Array.isArray,
  isObject: (value: unknown) => value !== null && (typeof value === 'object' || typeof value === 'function'),
  isPlainObject,
  isString: (value: unknown) => typeof value === 'string' || value instanceof String,
  isNumber: (value: unknown) => typeof value === 'number' || value instanceof Number,
  isBoolean: (value: unknown) => typeof value === 'boolean' || value instanceof Boolean,
  isFunction: (value: unknown) => typeof value === 'function',
  isNil: (value: unknown) => value == null,
  isNull: (value: unknown) => value === null,
  isUndefined: (value: unknown) => value === undefined,
  isDate: (value: unknown) => value instanceof Date,
  isRegExp: (value: unknown) => value instanceof RegExp,
  isFinite: (value: unknown) => typeof value === 'number' && Number.isFinite(value),
  isInteger: (value: unknown) => Number.isInteger(value),
  isNaN: (value: unknown) => typeof value === 'number' && Number.isNaN(value),
  isBuffer: (value: unknown) => value instanceof ScriptBuffer,
  isTypedArray: (value: unknown) => ArrayBuffer.isView(value) && !(value instanceof DataView),
  clamp: (number: number, lower: number, upper?: number) => {
    const low = upper === undefined ? 0 : lower;
    const high = upper === undefined ? lower : upper;
    return Math.min(Math.max(Number(number), Math.min(low, high)), Math.max(low, high));
  },
  random: (min = 0, max?: number) => lodashRandom(min, max),
  range: (start: number, end?: number, step = 1) => {
    let from = end === undefined ? 0 : start;
    const to = end === undefined ? start : end;
    const increment = Number(step) || 1;
    const out: number[] = [];
    if (increment > 0) for (; from < to; from += increment) out.push(from);
    else if (increment < 0) for (; from > to; from += increment) out.push(from);
    return out;
  },
  times: (count: number, iteratee?: unknown) => {
    const fn = lodashIteratee(iteratee);
    return Array.from({ length: Math.max(0, Math.trunc(Number(count) || 0)) }, (_, index) => fn(index));
  },
  capitalize: (value: unknown) => {
    const text = String(value ?? '');
    return text ? text[0].toUpperCase() + text.slice(1).toLowerCase() : '';
  },
  camelCase: (value: unknown) => {
    const words = wordsOf(String(value ?? ''));
    return words.map((word, index) => (index === 0 ? word.toLowerCase() : word[0].toUpperCase() + word.slice(1).toLowerCase())).join('');
  },
  kebabCase: (value: unknown) => wordsOf(String(value ?? '')).map((word) => word.toLowerCase()).join('-'),
  snakeCase: (value: unknown) => wordsOf(String(value ?? '')).map((word) => word.toLowerCase()).join('_'),
  startCase: (value: unknown) => wordsOf(String(value ?? '')).map((word) => word[0].toUpperCase() + word.slice(1).toLowerCase()).join(' '),
  lowerCase: (value: unknown) => wordsOf(String(value ?? '')).map((word) => word.toLowerCase()).join(' '),
  upperCase: (value: unknown) => wordsOf(String(value ?? '')).map((word) => word.toUpperCase()).join(' '),
  toUpper: (value: unknown) => String(value ?? '').toUpperCase(),
  toLower: (value: unknown) => String(value ?? '').toLowerCase(),
  trim: (value: unknown) => String(value ?? '').trim(),
  trimStart: (value: unknown) => String(value ?? '').trimStart(),
  trimEnd: (value: unknown) => String(value ?? '').trimEnd(),
  startsWith: (value: unknown, target: unknown) => String(value ?? '').startsWith(String(target ?? '')),
  endsWith: (value: unknown, target: unknown) => String(value ?? '').endsWith(String(target ?? '')),
  padStart: (value: unknown, length: number, chars = ' ') => String(value ?? '').padStart(length, chars),
  padEnd: (value: unknown, length: number, chars = ' ') => String(value ?? '').padEnd(length, chars),
  pad: (value: unknown, length: number, chars = ' ') =>
    String(value ?? '').padStart(length, chars).padEnd(length, chars),
  repeat: (value: unknown, count: number) => String(value ?? '').repeat(Math.max(0, Math.trunc(Number(count) || 0))),
  split: (value: unknown, separator?: unknown, limit?: number) =>
    String(value ?? '').split(separator as string | RegExp, limit),
  join: (array: unknown, separator = ',') => (Array.isArray(array) ? array.join(separator) : ''),
  escape: (value: unknown) =>
    String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!),
  unescape: (value: unknown) =>
    String(value ?? '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'"),
  identity: (value: unknown) => value,
  noop: () => undefined,
  constant: (value: unknown) => () => value,
  timesValue: (value: unknown) => value,
  debounce: (fn: (...args: unknown[]) => unknown, wait = 0) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const debounced = (...args: unknown[]) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        fn(...args);
      }, Math.max(0, Number(wait) || 0));
    };
    Object.assign(debounced, {
      cancel: () => {
        if (timer) clearTimeout(timer);
        timer = undefined;
      },
      flush: () => undefined,
    });
    return debounced;
  },
  throttle: (fn: (...args: unknown[]) => unknown, wait = 0) => {
    let last = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: unknown[] | null = null;
    const throttled = (...args: unknown[]) => {
      const now = Date.now();
      const interval = Math.max(0, Number(wait) || 0);
      const remaining = interval - (now - last);
      if (remaining <= 0) {
        last = now;
        fn(...args);
      } else if (!timer) {
        pending = args;
        timer = setTimeout(() => {
          timer = undefined;
          last = Date.now();
          if (pending) fn(...pending);
          pending = null;
        }, remaining);
      }
    };
    Object.assign(throttled, {
      cancel: () => {
        if (timer) clearTimeout(timer);
        timer = undefined;
        pending = null;
      },
    });
    return throttled;
  },
  once: (fn: (...args: unknown[]) => unknown) => {
    let called = false;
    let result: unknown;
    return (...args: unknown[]) => {
      if (!called) {
        called = true;
        result = fn(...args);
      }
      return result;
    };
  },
  memoize: (fn: (...args: unknown[]) => unknown, resolver?: (...args: unknown[]) => unknown) => {
    const cache = new Map<unknown, unknown>();
    const memoized = (...args: unknown[]) => {
      const key = resolver ? resolver(...args) : args[0];
      if (cache.has(key)) return cache.get(key);
      const value = fn(...args);
      cache.set(key, value);
      return value;
    };
    memoized.cache = cache;
    return memoized;
  },
};

function createLodashShim(methods: Record<string, (...args: any[]) => unknown>): Record<string, unknown> {
  const target: Record<string, unknown> = {
    VERSION: '4.17.21-htk-compat',
    ...methods,
    chain: () => {
      throw new Error(
        'lodash.chain() is not available in the HTK lodash compatibility shim. Use direct lodash functions instead.',
      );
    },
    template: () => {
      throw new Error(
        'lodash.template() is not available in the HTK lodash compatibility shim. Build strings directly.',
      );
    },
    mixin: (source: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(source ?? {})) {
        if (typeof value === 'function') target[key] = value;
      }
      return target;
    },
  };
  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (typeof prop !== 'string') return Reflect.get(obj, prop, receiver);
      if (prop in obj) return Reflect.get(obj, prop, receiver);
      if (prop === 'default' || prop === '__esModule' || prop === 'then' || prop === 'toJSON') {
        return prop === 'default' ? receiver : undefined;
      }
      if (prop === 'templateSettings') {
        obj[prop] = { escape: /<%-([\s\S]+?)%>/g, evaluate: /<%([\s\S]+?)%>/g, interpolate: /<%=([\s\S]+?)%>/g };
        return obj[prop];
      }
      if (prop === 'symbols') return (value: unknown) => (value && typeof value === 'object' ? Object.getOwnPropertySymbols(value) : []);
      return (..._args: unknown[]) => {
        throw new Error(
          `lodash.${prop}() is not implemented in the HTK lodash compatibility shim.`,
        );
      };
    },
  });
}

function createLodashModule(): Record<string, unknown> {
  const lodash = createLodashShim(lodashMethods);
  return lodash;
}

// ---------------------------------------------------------------------------
// crypto-js compatibility
// ---------------------------------------------------------------------------

class CryptoJsWordArray {
  words: number[];
  sigBytes: number;

  constructor(words: number[] = [], sigBytes = words.length * 4) {
    this.words = words.slice();
    this.sigBytes = Math.max(0, sigBytes);
  }

  static create(words?: number[], sigBytes?: number): CryptoJsWordArray {
    return new CryptoJsWordArray(words ?? [], sigBytes);
  }

  static random(bytes: number): CryptoJsWordArray {
    return wordArrayFromBytes(scriptRandomBytes(bytes));
  }

  toString(encoder?: unknown): string {
    const enc = (encoder as { stringify?: (value: CryptoJsWordArray) => string } | undefined) ?? {
      stringify: (value: CryptoJsWordArray) => bytesToHex(wordArrayToBytes(value)),
    };
    return enc.stringify ? enc.stringify(this) : '';
  }

  concat(other: CryptoJsWordArray): CryptoJsWordArray {
    const left = wordArrayToBytes(this);
    const right = wordArrayToBytes(other);
    const merged = new Uint8Array(left.length + right.length);
    merged.set(left);
    merged.set(right, left.length);
    const result = wordArrayFromBytes(merged);
    this.words = result.words;
    this.sigBytes = result.sigBytes;
    return this;
  }

  clamp(): void {
    const bytes = wordArrayToBytes(this);
    const clamped = wordArrayFromBytes(bytes);
    this.words = clamped.words;
    this.sigBytes = clamped.sigBytes;
  }

  clone(): CryptoJsWordArray {
    return new CryptoJsWordArray(this.words.slice(), this.sigBytes);
  }
}

function wordArrayFromBytes(bytes: Uint8Array): CryptoJsWordArray {
  const words: number[] = [];
  for (let i = 0; i < bytes.length; i += 4) {
    words.push(
      (((bytes[i] ?? 0) << 24) |
        ((bytes[i + 1] ?? 0) << 16) |
        ((bytes[i + 2] ?? 0) << 8) |
        (bytes[i + 3] ?? 0)) >>> 0,
    );
  }
  return new CryptoJsWordArray(words, bytes.length);
}

function wordArrayToBytes(value: CryptoJsWordArray): Uint8Array {
  const length = Math.max(0, Math.trunc(value.sigBytes ?? 0));
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    const word = (value.words[i >>> 2] ?? 0) >>> 0;
    out[i] = (word >>> (24 - (i % 4) * 8)) & 0xff;
  }
  return out;
}

function isWordArray(value: unknown): value is CryptoJsWordArray {
  return Boolean(
    value &&
      typeof value === 'object' &&
      Array.isArray((value as CryptoJsWordArray).words) &&
      typeof (value as CryptoJsWordArray).sigBytes === 'number',
  );
}

function cryptoJsBytes(value: unknown): Uint8Array {
  if (isWordArray(value)) return wordArrayToBytes(value);
  if (value instanceof ScriptBuffer || value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return utf8ToBytes(String(value ?? ''));
}

function cryptoJsWordArray(value: unknown): CryptoJsWordArray {
  return isWordArray(value) ? value : wordArrayFromBytes(cryptoJsBytes(value));
}

function unsupportedCryptoJs(path: string): unknown {
  const proxy = new Proxy(function unsupported() {}, {
    get(_target, prop) {
      if (prop === 'then') return undefined;
      if (prop === Symbol.toPrimitive || prop === 'toString') return () => `[unsupported CryptoJS.${path}]`;
      return unsupportedCryptoJs(`${path}.${String(prop)}`);
    },
    apply() {
      throw new Error(
        `CryptoJS.${path} is not available in the HTK crypto-js compatibility shim. Supported: MD5, SHA1, SHA256, SHA512, HmacMD5, HmacSHA1, HmacSHA256, HmacSHA512 and Hex/Base64/Base64url/Utf8/Latin1 encoders.`,
      );
    },
  });
  return proxy;
}

const cryptoJsShim: ScriptShimFactory = (module) => {
  const encoders = {
    Hex: {
      stringify: (wordArray: CryptoJsWordArray) => bytesToHex(wordArrayToBytes(wordArray)),
      parse: (hex: string) => wordArrayFromBytes(hexToBytes(String(hex))),
    },
    Base64: {
      stringify: (wordArray: CryptoJsWordArray) => bytesToBase64(wordArrayToBytes(wordArray)),
      parse: (base64: string) => wordArrayFromBytes(base64ToBytes(String(base64))),
    },
    Base64url: {
      stringify: (wordArray: CryptoJsWordArray) => bytesToBase64Url(wordArrayToBytes(wordArray)),
      parse: (base64: string) => wordArrayFromBytes(base64UrlToBytes(String(base64))),
    },
    Utf8: {
      stringify: (wordArray: CryptoJsWordArray) => bytesToUtf8(wordArrayToBytes(wordArray)),
      parse: (text: string) => wordArrayFromBytes(utf8ToBytes(String(text))),
    },
    Latin1: {
      stringify: (wordArray: CryptoJsWordArray) => {
        const bytes = wordArrayToBytes(wordArray);
        let out = '';
        for (const byte of bytes) out += String.fromCharCode(byte);
        return out;
      },
      parse: (text: string) => {
        const bytes = new Uint8Array(String(text).length);
        for (let i = 0; i < String(text).length; i++) bytes[i] = String(text).charCodeAt(i) & 0xff;
        return wordArrayFromBytes(bytes);
      },
    },
  };
  const hashFunction = (algorithm: ScriptHashAlgorithm) => (message: unknown) =>
    wordArrayFromBytes(hashBytes(algorithm, cryptoJsBytes(message)));
  const hmacFunction = (algorithm: ScriptHashAlgorithm) => (message: unknown, key: unknown) =>
    wordArrayFromBytes(hmacBytes(algorithm, cryptoJsBytes(key), cryptoJsBytes(message)));
  const target: Record<string, unknown> = {
    lib: { WordArray: CryptoJsWordArray },
    enc: encoders,
    MD5: hashFunction('md5'),
    SHA1: hashFunction('sha1'),
    SHA256: hashFunction('sha256'),
    SHA512: hashFunction('sha512'),
    HmacMD5: hmacFunction('md5'),
    HmacSHA1: hmacFunction('sha1'),
    HmacSHA256: hmacFunction('sha256'),
    HmacSHA512: hmacFunction('sha512'),
    algo: {},
  };
  module.exports = new Proxy(target, {
    get(obj, prop, receiver) {
      if (typeof prop !== 'string') return Reflect.get(obj, prop, receiver);
      if (prop in obj) return Reflect.get(obj, prop, receiver);
      if (prop === 'default' || prop === '__esModule' || prop === 'then' || prop === 'toJSON') {
        return prop === 'default' ? receiver : undefined;
      }
      return unsupportedCryptoJs(prop);
    },
  });
};

// ---------------------------------------------------------------------------
// uuid compatibility (callable module + named APIs)
// ---------------------------------------------------------------------------

const UUID_DNS = Uint8Array.of(0x6b, 0xa7, 0xb8, 0x10, 0x9d, 0xad, 0x11, 0xd1, 0x80, 0xb4, 0x00, 0xc0, 0x4f, 0xd4, 0x30, 0xc8);
const UUID_URL = Uint8Array.of(0x6b, 0xa7, 0xb8, 0x11, 0x9d, 0xad, 0x11, 0xd1, 0x80, 0xb4, 0x00, 0xc0, 0x4f, 0xd4, 0x30, 0xc8);
const UUID_OID = Uint8Array.of(0x6b, 0xa7, 0xb8, 0x12, 0x9d, 0xad, 0x11, 0xd1, 0x80, 0xb4, 0x00, 0xc0, 0x4f, 0xd4, 0x30, 0xc8);
const UUID_X500 = Uint8Array.of(0x6b, 0xa7, 0xb8, 0x14, 0x9d, 0xad, 0x11, 0xd1, 0x80, 0xb4, 0x00, 0xc0, 0x4f, 0xd4, 0x30, 0xc8);
const UUID_NIL = new Uint8Array(16);
let uuidClockSequence = -1;
let uuidNodeId: Uint8Array | null = null;
let uuidLastTimestamp = 0n;

function bytesToUuid(bytes: Uint8Array): string {
  const hex = bytesToHex(bytes.subarray(0, 16));
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function uuidBytesFrom(value: Uint8Array | string): Uint8Array {
  if (value instanceof Uint8Array) return value;
  const text = String(value).replace(/^\{|\}$/g, '').replace(/-/g, '');
  if (!/^[0-9a-fA-F]{32}$/.test(text)) throw new TypeError('Invalid UUID');
  return hexToBytes(text);
}

function uuidStringify(bytes: Uint8Array | number[], offset = 0): string {
  const array = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  return bytesToUuid(array.subarray(offset, offset + 16));
}

function uuidParse(value: string): Uint8Array {
  return uuidBytesFrom(value);
}

function uuidValidate(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    /^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000)$/.test(value)
  );
}

function uuidVersion(value: unknown): number | undefined {
  if (!uuidValidate(value)) return undefined;
  return Number.parseInt(String(value)[14], 16);
}

function uuidFormatRandom(
  bytes: Uint8Array,
  versionByte: number,
  mutate?: (bytes: Uint8Array) => void,
): Uint8Array {
  bytes[6] = (bytes[6] & 0x0f) | versionByte;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  mutate?.(bytes);
  return bytes;
}

function uuidWriteTarget(
  bytes: Uint8Array,
  buffer: Uint8Array | number[] | undefined,
  offset: number,
): Uint8Array | string {
  if (!buffer) return bytesToUuid(bytes);
  const target = buffer as Uint8Array;
  for (let i = 0; i < 16; i++) target[offset + i] = bytes[i];
  return buffer as unknown as string;
}

function uuidV4(
  options?: { random?: Uint8Array | number[] } | Uint8Array,
  buffer?: Uint8Array,
  offset = 0,
): string | Uint8Array {
  if (options instanceof Uint8Array) {
    buffer = options;
    options = undefined;
  }
  const random =
    options && typeof options === 'object' && 'random' in options && options.random
      ? Uint8Array.from(options.random as ArrayLike<number>)
      : randomBytesForUuid(16);
  const bytes = uuidFormatRandom(
    Uint8Array.from({ length: 16 }, (_, index) => random[index % random.length] ?? 0),
    0x40,
  );
  return uuidWriteTarget(bytes, buffer, offset);
}

function randomBytesForUuid(length: number): Uint8Array {
  const bytes = scriptRandomBytes(length);
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length).slice();
}

function uuidV1(
  options?: Record<string, unknown> | Uint8Array,
  buffer?: Uint8Array,
  offset = 0,
): string | Uint8Array {
  if (options instanceof Uint8Array) {
    buffer = options;
    offset = 0;
    options = undefined;
  }
  const opts = (options as Record<string, unknown> | undefined) ?? {};
  let timestamp = opts['msecs'] != null
    ? BigInt(Math.trunc(Number(opts['msecs']))) * 10000n + 122192928000000000n
    : opts['timestamp'] != null
      ? BigInt(Math.trunc(Number(opts['timestamp'])))
      : BigInt(Date.now()) * 10000n + 122192928000000000n + BigInt(Math.floor(Math.random() * 10000));
  if (timestamp <= uuidLastTimestamp) timestamp = uuidLastTimestamp + 1n;
  uuidLastTimestamp = timestamp;
  if (uuidClockSequence < 0) {
    const seq = randomBytesForUuid(2);
    uuidClockSequence = ((seq[0] << 8) | seq[1]) & 0x3fff;
  }
  if (!uuidNodeId) {
    uuidNodeId = randomBytesForUuid(6);
    uuidNodeId[0] |= 0x01;
  }
  const timeLow = Number(timestamp & 0xffffffffn);
  const timeMid = Number((timestamp >> 32n) & 0xffffn);
  const timeHi = Number((timestamp >> 48n) & 0x0fffn) | 0x1000;
  const bytes = new Uint8Array(16);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, timeLow, false);
  view.setUint16(4, timeMid, false);
  view.setUint16(6, timeHi, false);
  bytes[8] = (uuidClockSequence >>> 8) & 0x3f;
  bytes[8] |= 0x80;
  bytes[9] = uuidClockSequence & 0xff;
  bytes.set(uuidNodeId, 10);
  return uuidWriteTarget(bytes, buffer, offset);
}

function uuidNamed(
  version: 3 | 5,
  value: string,
  namespace?: string,
  buffer?: Uint8Array,
  offset = 0,
): string | Uint8Array {
  const namespaceBytes =
    namespace === 'DNS' ? UUID_DNS
      : namespace === 'URL' ? UUID_URL
        : namespace === 'OID' ? UUID_OID
          : namespace === 'X500' ? UUID_X500
            : namespace ? uuidBytesFrom(namespace)
              : UUID_DNS;
  const input = new Uint8Array(namespaceBytes.length + utf8ToBytes(String(value)).length);
  input.set(namespaceBytes);
  input.set(utf8ToBytes(String(value)), namespaceBytes.length);
  const digest = hashBytes(version === 3 ? 'md5' : 'sha1', input);
  const bytes = uuidFormatRandom(digest.slice(0, 16), version === 3 ? 0x30 : 0x50);
  return uuidWriteTarget(bytes, buffer, offset);
}

function createUuidModule(): Record<string, unknown> & ((...args: any[]) => unknown) {
  const uuid = ((options?: unknown, buffer?: Uint8Array, offset?: number) =>
    uuidV4(options as { random?: Uint8Array } | undefined, buffer, offset)) as unknown as Record<string, unknown> &
    ((...args: any[]) => unknown);
  Object.assign(uuid, {
    v1: uuidV1,
    v3: (value: string, namespace?: string, buffer?: Uint8Array, offset = 0) =>
      uuidNamed(3, value, namespace, buffer, offset),
    v4: uuidV4,
    v5: (value: string, namespace?: string, buffer?: Uint8Array, offset = 0) =>
      uuidNamed(5, value, namespace, buffer, offset),
    validate: uuidValidate,
    version: uuidVersion,
    parse: uuidParse,
    stringify: uuidStringify,
    NIL: '00000000-0000-0000-0000-000000000000',
    DNS: '6ba7b810-9dad-11d1-80b4-00c04fd430c8',
    URL: '6ba7b811-9dad-11d1-80b4-00c04fd430c8',
  });
  return uuid;
}

// ---------------------------------------------------------------------------
// moment / dayjs compatibility
// ---------------------------------------------------------------------------

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

interface ScriptDateState {
  date: Date;
  utc: boolean;
  valid: boolean;
}

const DATE_STATE = Symbol('htk-script-date-state');

function normalizeUnit(raw: unknown): string {
  const unit = String(raw ?? 'millisecond').toLowerCase().replace(/s$/, '');
  switch (unit) {
    case 'y':
    case 'year':
      return 'year';
    case 'q':
    case 'quarter':
      return 'quarter';
    case 'month':
    case 'm':
      return 'month';
    case 'week':
    case 'w':
      return 'week';
    case 'isoWeek':
    case 'isoweek':
      return 'isoWeek';
    case 'day':
    case 'd':
    case 'date':
      return 'day';
    case 'hour':
    case 'h':
      return 'hour';
    case 'minute':
    case 'min':
      return 'minute';
    case 'second':
      return 'second';
    case 'millisecond':
    case 'ms':
      return 'millisecond';
    default:
      return unit;
  }
}

function daysInMonth(year: number, monthIndex: number, utc: boolean): number {
  if (utc) return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  return new Date(year, monthIndex + 1, 0).getDate();
}

function makeState(input: unknown, utc = false): ScriptDateState {
  if (input instanceof Date) return { date: new Date(input.getTime()), utc, valid: !Number.isNaN(input.getTime()) };
  if (input && typeof input === 'object' && DATE_STATE in input) {
    const source = (input as Record<symbol, ScriptDateState>)[DATE_STATE];
    return { date: new Date(source.date.getTime()), utc: source.utc, valid: source.valid };
  }
  if (input == null) return { date: new Date(), utc, valid: true };
  if (typeof input === 'number') {
    const date = new Date(input);
    return { date, utc, valid: !Number.isNaN(date.getTime()) };
  }
  if (typeof input === 'string') {
    const text = input.trim();
    if (/^-?\d+$/.test(text)) {
      const date = new Date(Number(text));
      return { date, utc, valid: !Number.isNaN(date.getTime()) };
    }
    const normalized = text.includes(' ') && !text.includes('T') ? text.replace(' ', 'T') : text;
    let date = new Date(normalized);
    if (Number.isNaN(date.getTime())) {
      const match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2})(?::(\d{1,2})(?::(\d{1,2}))?)?)?$/.exec(text);
      if (match) {
        const year = Number(match[1]);
        const month = Number(match[2]) - 1;
        const day = Number(match[3]);
        const hour = Number(match[4] ?? 0);
        const minute = Number(match[5] ?? 0);
        const second = Number(match[6] ?? 0);
        date = utc
          ? new Date(Date.UTC(year, month, day, hour, minute, second))
          : new Date(year, month, day, hour, minute, second);
      }
    }
    return { date, utc, valid: !Number.isNaN(date.getTime()) };
  }
  const date = new Date(input as string | number);
  return { date, utc, valid: !Number.isNaN(date.getTime()) };
}

function stateParts(state: ScriptDateState) {
  const d = state.date;
  const get = state.utc
    ? {
        year: d.getUTCFullYear,
        month: d.getUTCMonth,
        day: d.getUTCDate,
        weekday: d.getUTCDay,
        hour: d.getUTCHours,
        minute: d.getUTCMinutes,
        second: d.getUTCSeconds,
        millisecond: d.getUTCMilliseconds,
        offset: 0,
      }
    : {
        year: d.getFullYear,
        month: d.getMonth,
        day: d.getDate,
        weekday: d.getDay,
        hour: d.getHours,
        minute: d.getMinutes,
        second: d.getSeconds,
        millisecond: d.getMilliseconds,
        offset: -d.getTimezoneOffset(),
      };
  return {
    year: get.year.call(d),
    month: get.month.call(d),
    day: get.day.call(d),
    weekday: get.weekday.call(d),
    hour: get.hour.call(d),
    minute: get.minute.call(d),
    second: get.second.call(d),
    millisecond: get.millisecond.call(d),
    offset: get.offset,
  };
}

function setDateParts(
  state: ScriptDateState,
  parts: Partial<{ year: number; month: number; day: number; hour: number; minute: number; second: number; millisecond: number }>,
): ScriptDateState {
  const current = stateParts(state);
  const year = parts.year ?? current.year;
  const month = parts.month ?? current.month;
  const day = parts.day ?? current.day;
  const hour = parts.hour ?? current.hour;
  const minute = parts.minute ?? current.minute;
  const second = parts.second ?? current.second;
  const millisecond = parts.millisecond ?? current.millisecond;
  let date: Date;
  if (state.utc) {
    date = new Date(Date.UTC(year, month, day, hour, minute, second, millisecond));
    // Date.UTC maps years 0-99 to 1900+; correct explicitly.
    if (year >= 0 && year < 100) {
      date = new Date(0);
      date.setUTCFullYear(year, month, day);
      date.setUTCHours(hour, minute, second, millisecond);
    }
  } else {
    date = new Date(year, month, day, hour, minute, second, millisecond);
    if (year >= 0 && year < 100) date.setFullYear(year);
  }
  return { date, utc: state.utc, valid: !Number.isNaN(date.getTime()) };
}

function createMomentDuration(amount: unknown, unitRaw?: unknown): Record<string, unknown> {
  const numeric = Number(amount || 0);
  const unit = normalizeUnit(unitRaw ?? 'millisecond');
  const factor: Record<string, number> = {
    millisecond: 1,
    second: 1000,
    minute: 60_000,
    hour: 3_600_000,
    day: 86_400_000,
    week: 7 * 86_400_000,
    month: 30 * 86_400_000,
    quarter: 91 * 86_400_000,
    year: 365 * 86_400_000,
  };
  const ms = numeric * (factor[unit] ?? 1);
  const duration: Record<string, unknown> = { __htkDurationMs: ms };
  const addScale = (value: unknown, scaleUnit: unknown, scale: number) => {
    const other = value && typeof value === 'object'
      ? Number((value as { __htkDurationMs?: number }).__htkDurationMs ?? 0)
      : Number(value || 0) * (factor[normalizeUnit(scaleUnit ?? 'millisecond')] ?? 1);
    return createMomentDurationFromMs(ms + scale * other);
  };
  Object.assign(duration, {
    asMilliseconds: () => ms,
    asSeconds: () => ms / 1000,
    asMinutes: () => ms / 60_000,
    asHours: () => ms / 3_600_000,
    asDays: () => ms / 86_400_000,
    asWeeks: () => ms / (7 * 86_400_000),
    asMonths: () => ms / (30 * 86_400_000),
    asYears: () => ms / (365 * 86_400_000),
    milliseconds: () => ms,
    seconds: () => ms / 1000,
    minutes: () => ms / 60_000,
    hours: () => ms / 3_600_000,
    days: () => ms / 86_400_000,
    weeks: () => ms / (7 * 86_400_000),
    months: () => ms / (30 * 86_400_000),
    years: () => ms / (365 * 86_400_000),
    valueOf: () => ms,
    add: (value: unknown, unitArg?: unknown) => addScale(value, unitArg, 1),
    subtract: (value: unknown, unitArg?: unknown) => addScale(value, unitArg, -1),
    humanize: () => {
      const abs = Math.abs(ms);
      if (abs < 45_000) return `${Math.max(0, Math.round(abs / 1000))} seconds`;
      if (abs < 45 * 60_000) return `${Math.round(abs / 60_000)} minutes`;
      if (abs < 22 * 3_600_000) return `${Math.round(abs / 3_600_000)} hours`;
      return `${Math.round(abs / 86_400_000)} days`;
    },
  });
  return duration;
}

function createMomentDurationFromMs(ms: number): Record<string, unknown> {
  return createMomentDuration(ms, 'millisecond');
}

function addDuration(
  state: ScriptDateState,
  amount: unknown,
  unitRaw: unknown,
  sign: number,
): ScriptDateState {
  if (
    amount &&
    typeof amount === 'object' &&
    typeof (amount as { __htkDurationMs?: unknown }).__htkDurationMs === 'number'
  ) {
    const date = new Date(
      state.date.getTime() + sign * (amount as { __htkDurationMs: number }).__htkDurationMs,
    );
    return { date, utc: state.utc, valid: !Number.isNaN(date.getTime()) };
  }
  let units: Record<string, number> = {};
  if (amount && typeof amount === 'object') {
    for (const [key, value] of Object.entries(amount as Record<string, unknown>)) {
      const unit = normalizeUnit(key);
      units[unit] = (units[unit] ?? 0) + sign * Number(value || 0);
    }
  } else {
    const unit = normalizeUnit(unitRaw);
    if (unit === 'millisecond' || unit === 'second' || unit === 'minute' || unit === 'hour') {
      const ms =
        unit === 'millisecond' ? Number(amount)
          : unit === 'second' ? Number(amount) * 1000
            : unit === 'minute' ? Number(amount) * 60_000
              : Number(amount) * 3_600_000;
      const date = new Date(state.date.getTime() + sign * ms);
      return { date, utc: state.utc, valid: !Number.isNaN(date.getTime()) };
    }
    units = { [unit]: sign * Number(amount || 0) };
  }
  let result: ScriptDateState = { ...state, date: new Date(state.date.getTime()) };
  if (units.year || units.quarter || units.month) {
    const parts = stateParts(result);
    const totalMonths =
      parts.month +
      (units.year ?? 0) * 12 +
      (units.quarter ?? 0) * 3 +
      (units.month ?? 0);
    const targetYear = parts.year + Math.trunc(totalMonths / 12);
    const targetMonth = ((totalMonths % 12) + 12) % 12;
    const maxDay = daysInMonth(targetYear, targetMonth, result.utc);
    result = setDateParts(result, {
      year: targetYear,
      month: targetMonth,
      day: Math.min(parts.day, maxDay),
    });
  }
  const dayMs = (units.day ?? 0) * 86_400_000 + (units.week ?? 0) * 7 * 86_400_000;
  const hourMs = (units.hour ?? 0) * 3_600_000;
  const minuteMs = (units.minute ?? 0) * 60_000;
  const secondMs = (units.second ?? 0) * 1000;
  const millisecondMs = (units.millisecond ?? 0) + dayMs + hourMs + minuteMs + secondMs;
  if (millisecondMs !== 0) {
    result = {
      ...result,
      date: new Date(result.date.getTime() + millisecondMs),
    };
  }
  return { ...result, valid: !Number.isNaN(result.date.getTime()) };
}

function startOfUnit(state: ScriptDateState, unitRaw: unknown): ScriptDateState {
  const unit = normalizeUnit(unitRaw);
  const p = stateParts(state);
  const year = p.year;
  const month = p.month;
  switch (unit) {
    case 'year':
      return setDateParts(state, { year, month: 0, day: 1, hour: 0, minute: 0, second: 0, millisecond: 0 });
    case 'quarter':
      return setDateParts(state, { year, month: Math.floor(month / 3) * 3, day: 1, hour: 0, minute: 0, second: 0, millisecond: 0 });
    case 'month':
      return setDateParts(state, { year, month, day: 1, hour: 0, minute: 0, second: 0, millisecond: 0 });
    case 'week':
      return addDuration(
        setDateParts(state, { year, month, day: p.day - p.weekday, hour: 0, minute: 0, second: 0, millisecond: 0 }),
        0,
        'millisecond',
        1,
      );
    case 'isoWeek': {
      const weekday = (p.weekday + 6) % 7;
      return setDateParts(state, { year, month, day: p.day - weekday, hour: 0, minute: 0, second: 0, millisecond: 0 });
    }
    case 'day':
      return setDateParts(state, { year, month, day: p.day, hour: 0, minute: 0, second: 0, millisecond: 0 });
    case 'hour':
      return setDateParts(state, { year, month, day: p.day, hour: p.hour, minute: 0, second: 0, millisecond: 0 });
    case 'minute':
      return setDateParts(state, { year, month, day: p.day, hour: p.hour, minute: p.minute, second: 0, millisecond: 0 });
    case 'second':
      return setDateParts(state, { year, month, day: p.day, hour: p.hour, minute: p.minute, second: p.second, millisecond: 0 });
    default:
      return { ...state, date: new Date(state.date.getTime()) };
  }
}

function endOfUnit(state: ScriptDateState, unitRaw: unknown): ScriptDateState {
  const unit = normalizeUnit(unitRaw);
  if (unit === 'millisecond') return { ...state, date: new Date(state.date.getTime()) };
  const start = startOfUnit(state, unit);
  const next = addDuration(start, 1, unit === 'isoWeek' ? 'week' : unit, 1);
  return { ...next, date: new Date(next.date.getTime() - 1) };
}

function padNumber(value: number, length = 2): string {
  return String(Math.abs(value)).padStart(length, '0');
}

function formatOffset(minutes: number): string {
  const sign = minutes >= 0 ? '+' : '-';
  const absolute = Math.abs(minutes);
  return `${sign}${padNumber(Math.floor(absolute / 60))}:${padNumber(absolute % 60)}`;
}

function formatDateState(state: ScriptDateState, template: string): string {
  if (!state.valid) return 'Invalid date';
  const p = stateParts(state);
  const hour12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  const tokens: Record<string, string> = {
    YYYY: padNumber(p.year, 4),
    YY: padNumber(p.year % 100, 2),
    MMMM: MONTH_NAMES[p.month],
    MMM: MONTH_NAMES[p.month].slice(0, 3),
    MM: padNumber(p.month + 1),
    M: String(p.month + 1),
    DD: padNumber(p.day),
    D: String(p.day),
    dddd: WEEKDAY_NAMES[p.weekday],
    ddd: WEEKDAY_NAMES[p.weekday].slice(0, 3),
    dd: WEEKDAY_NAMES[p.weekday].slice(0, 2),
    d: String(p.weekday),
    HH: padNumber(p.hour),
    H: String(p.hour),
    hh: padNumber(hour12),
    h: String(hour12),
    mm: padNumber(p.minute),
    m: String(p.minute),
    ss: padNumber(p.second),
    s: String(p.second),
    SSS: padNumber(p.millisecond, 3),
    SS: padNumber(Math.floor(p.millisecond / 10), 2),
    S: String(Math.floor(p.millisecond / 100)),
    A: p.hour < 12 ? 'AM' : 'PM',
    a: p.hour < 12 ? 'am' : 'pm',
    ZZ: formatOffset(p.offset).replace(':', ''),
    Z: formatOffset(p.offset),
    X: String(Math.floor(state.date.getTime() / 1000)),
    x: String(state.date.getTime()),
    Q: String(Math.floor(p.month / 3) + 1),
  };
  return template.replace(
    /\[([^\]]*)]|YYYY|YY|MMMM|MMM|MM|M|DD|D|dddd|ddd|dd|d|HH|H|hh|h|mm|m|ss|s|SSS|SS|S|A|a|ZZ|Z|X|x|Q/g,
    (match, escaped: string | undefined) => {
      if (escaped !== undefined) return escaped;
      return tokens[match] ?? match;
    },
  );
}

function createDateApi(utcDefault: boolean, mode: 'dayjs' | 'moment') {
  const wrap = (state: ScriptDateState) => {
    const api: Record<string, unknown> = {};
    Object.defineProperty(api, DATE_STATE, { value: state, enumerable: false });
    const current = () => state;
    const getPart = (unit: string) => {
      if (!state.valid) return Number.NaN;
      const p = stateParts(state);
      switch (unit) {
        case 'year':
          return p.year;
        case 'month':
          return p.month;
        case 'date':
          return p.day;
        case 'day':
          return p.weekday;
        case 'hour':
          return p.hour;
        case 'minute':
          return p.minute;
        case 'second':
          return p.second;
        case 'millisecond':
          return p.millisecond;
        default:
          return Number.NaN;
      }
    };
    const setPart = (unit: string, value: unknown) => {
      if (value === undefined) return getPart(unit);
      const numeric = Number(value);
      if (!Number.isFinite(numeric)) return api;
      const p = stateParts(state);
      switch (unit) {
        case 'year':
          Object.assign(state, setDateParts(state, { year: numeric }));
          break;
        case 'month':
          Object.assign(state, setDateParts(state, { year: p.year, month: numeric, day: Math.min(p.day, daysInMonth(p.year, numeric, state.utc)) }));
          break;
        case 'date':
          Object.assign(state, setDateParts(state, { year: p.year, month: p.month, day: numeric }));
          break;
        case 'hour':
          Object.assign(state, setDateParts(state, { hour: numeric }));
          break;
        case 'minute':
          Object.assign(state, setDateParts(state, { minute: numeric }));
          break;
        case 'second':
          Object.assign(state, setDateParts(state, { second: numeric }));
          break;
        case 'millisecond':
          Object.assign(state, setDateParts(state, { millisecond: numeric }));
          break;
      }
      return api;
    };
    Object.assign(api, {
      format: (template = 'YYYY-MM-DDTHH:mm:ssZ') => formatDateState(current(), String(template)),
      add: (amount: unknown, unit?: unknown) => wrap(addDuration(current(), amount, unit, 1)),
      subtract: (amount: unknown, unit?: unknown) => wrap(addDuration(current(), amount, unit, -1)),
      startOf: (unit: unknown) => wrap(startOfUnit(current(), unit)),
      endOf: (unit: unknown) => wrap(endOfUnit(current(), unit)),
      unix: () => Math.floor(current().date.getTime() / 1000),
      valueOf: () => current().date.getTime(),
      toISOString: () => current().date.toISOString(),
      toJSON: () => (current().valid ? current().date.toISOString() : null),
      toDate: () => new Date(current().date.getTime()),
      clone: () => wrap({ ...current(), date: new Date(current().date.getTime()) }),
      isValid: () => current().valid,
      utc: () => wrap({ ...current(), utc: true }),
      local: () => wrap({ ...current(), utc: false }),
      isUTC: () => current().utc,
      utcOffset: (offset?: number | string) => {
        if (offset === undefined) return stateParts(current()).offset;
        return api;
      },
      diff: (other: unknown, unitRaw: unknown = 'millisecond', precise = false) => {
        const otherDate = createDateInput(other);
        const unit = normalizeUnit(unitRaw);
        const ms = state.date.getTime() - otherDate.date.getTime();
        switch (unit) {
          case 'millisecond':
            return ms;
          case 'second':
            return ms / 1000;
          case 'minute':
            return ms / 60_000;
          case 'hour':
            return ms / 3_600_000;
          case 'day':
            return ms / 86_400_000;
          case 'week':
            return ms / (7 * 86_400_000);
          case 'month':
            return ms / (30.4375 * 86_400_000);
          case 'year':
            return ms / (365.25 * 86_400_000);
          default:
            return precise ? ms : Math.trunc(ms);
        }
      },
      isBefore: (other: unknown, unit?: unknown) => {
        const otherState = createDateInput(other);
        const unitNorm = normalizeUnit(unit);
        if (unit && unitNorm !== 'millisecond') {
          return state.date.getTime() < startOfUnit(otherState, unitNorm).date.getTime();
        }
        return state.date.getTime() < otherState.date.getTime();
      },
      isAfter: (other: unknown, unit?: unknown) => {
        const otherState = createDateInput(other);
        const unitNorm = normalizeUnit(unit);
        if (unit && unitNorm !== 'millisecond') {
          return state.date.getTime() > endOfUnit(otherState, unitNorm).date.getTime();
        }
        return state.date.getTime() > otherState.date.getTime();
      },
      isSame: (other: unknown, unit?: unknown) => {
        const otherState = createDateInput(other);
        const unitNorm = unit ? normalizeUnit(unit) : 'millisecond';
        return startOfUnit(state, unitNorm).date.getTime() === startOfUnit(otherState, unitNorm).date.getTime();
      },
      locale: () => api,
      year: (value?: unknown) => setPart('year', value),
      years: (value?: unknown) => setPart('year', value),
      month: (value?: unknown) => setPart('month', value),
      months: (value?: unknown) => setPart('month', value),
      date: (value?: unknown) => setPart('date', value),
      dates: (value?: unknown) => setPart('date', value),
      day: (value?: unknown) => setPart('day', value),
      days: (value?: unknown) => setPart('day', value),
      hour: (value?: unknown) => setPart('hour', value),
      hours: (value?: unknown) => setPart('hour', value),
      minute: (value?: unknown) => setPart('minute', value),
      minutes: (value?: unknown) => setPart('minute', value),
      second: (value?: unknown) => setPart('second', value),
      seconds: (value?: unknown) => setPart('second', value),
      millisecond: (value?: unknown) => setPart('millisecond', value),
      milliseconds: (value?: unknown) => setPart('millisecond', value),
      fromNow: () => {
        const diffMs = Date.now() - state.date.getTime();
        const abs = Math.abs(diffMs);
        const suffix = diffMs >= 0 ? 'ago' : 'in';
        const value =
          abs < 45_000 ? `${Math.round(abs / 1000)} seconds`
            : abs < 45 * 60_000 ? `${Math.round(abs / 60_000)} minutes`
              : abs < 22 * 3_600_000 ? `${Math.round(abs / 3_600_000)} hours`
                : `${Math.round(abs / 86_400_000)} days`;
        return diffMs >= 0 ? `${value} ago` : `in ${value}`;
      },
      toNow: () => {
        const diffMs = Date.now() - state.date.getTime();
        const abs = Math.abs(diffMs);
        const value =
          abs < 45_000 ? `${Math.round(abs / 1000)} seconds`
            : abs < 45 * 60_000 ? `${Math.round(abs / 60_000)} minutes`
              : abs < 22 * 3_600_000 ? `${Math.round(abs / 3_600_000)} hours`
                : `${Math.round(abs / 86_400_000)} days`;
        return diffMs >= 0 ? `${value} ago` : `in ${value}`;
      },
    });
    if (mode === 'moment') {
      api['format'] = (template = 'YYYY-MM-DDTHH:mm:ssZ') => formatDateState(current(), String(template));
    }
    return api;
  };
  return { wrap };
}

function createDateInput(input: unknown): ScriptDateState {
  return makeState(input, false);
}

function createDayjs() {
  const api = createDateApi(false, 'dayjs');
  const dayjs = ((input?: unknown) => api.wrap(makeState(input, false))) as unknown as Record<string, unknown> & ((input?: unknown) => unknown);
  dayjs['utc'] = (input?: unknown) => api.wrap(makeState(input, true));
  dayjs['isDayjs'] = (value: unknown) => Boolean(value && typeof value === 'object' && typeof (value as { format?: unknown }).format === 'function' && typeof (value as { isValid?: unknown }).isValid === 'function');
  dayjs['extend'] = (plugin: unknown, option?: unknown) => {
    if (typeof plugin === 'function') plugin(option, dayjs, dayjs);
    return dayjs;
  };
  dayjs['locale'] = () => 'en';
  dayjs['unix'] = (seconds: number) => api.wrap(makeState(Number(seconds) * 1000, false));
  return dayjs;
}

function createMoment() {
  const api = createDateApi(false, 'moment');
  const moment = ((input?: unknown, format?: unknown) => {
    if (input && typeof input === 'object' && typeof (input as { format?: unknown }).format === 'function') {
      return api.wrap(makeState((input as { toDate?: () => Date }).toDate?.() ?? input, false));
    }
    if (typeof format === 'string' && typeof input === 'string' && /^[YMDHhms\-/:.\s]+$/.test(format)) {
      const parsed = parseMomentFormat(input, format);
      if (parsed) return api.wrap(parsed);
    }
    return api.wrap(makeState(input, false));
  }) as unknown as Record<string, unknown> & ((input?: unknown, format?: unknown) => unknown);
  moment['utc'] = (input?: unknown) => api.wrap(makeState(input, true));
  moment['unix'] = (seconds: number) => api.wrap(makeState(Number(seconds) * 1000, false));
  moment['isMoment'] = (value: unknown) => Boolean(value && typeof value === 'object' && typeof (value as { format?: unknown }).format === 'function');
  moment['locale'] = () => 'en';
  moment['duration'] = (amount: number, unit?: string) => createMomentDuration(amount, unit);
  return moment;
}

function parseMomentFormat(input: string, format: string): ScriptDateState | null {
  const tokens: Array<[string, string]> = [
    ['YYYY', '(\\d{4})'],
    ['YY', '(\\d{2})'],
    ['MM', '(\\d{2})'],
    ['M', '(\\d{1,2})'],
    ['DD', '(\\d{2})'],
    ['D', '(\\d{1,2})'],
    ['HH', '(\\d{2})'],
    ['H', '(\\d{1,2})'],
    ['hh', '(\\d{2})'],
    ['h', '(\\d{1,2})'],
    ['mm', '(\\d{2})'],
    ['m', '(\\d{1,2})'],
    ['ss', '(\\d{2})'],
    ['s', '(\\d{1,2})'],
    ['SSS', '(\\d{1,3})'],
    ['A', '(AM|PM)'],
    ['a', '(am|pm)'],
  ];
  let pattern = '';
  let index = 0;
  const order: string[] = [];
  while (index < format.length) {
    const token = tokens.find(([name]) => format.startsWith(name, index));
    if (token) {
      pattern += token[1];
      order.push(token[0]);
      index += token[0].length;
    } else {
      const char = format[index];
      pattern += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      index++;
    }
  }
  const match = new RegExp(`^${pattern}$`).exec(input.trim());
  if (!match) return null;
  const values: Record<string, string> = {};
  order.forEach((name, i) => {
    values[name] = match[i + 1];
  });
  const year = Number(values['YYYY'] ?? (values['YY'] ? `20${values['YY']}` : new Date().getFullYear()));
  const month = Number(values['MM'] ?? values['M'] ?? 1) - 1;
  const day = Number(values['DD'] ?? values['D'] ?? 1);
  let hour = Number(values['HH'] ?? values['H'] ?? values['hh'] ?? values['h'] ?? 0);
  const ampm = (values['A'] ?? values['a'] ?? '').toLowerCase();
  if (ampm === 'pm' && hour < 12) hour += 12;
  if (ampm === 'am' && hour === 12) hour = 0;
  const minute = Number(values['mm'] ?? values['m'] ?? 0);
  const second = Number(values['ss'] ?? values['s'] ?? 0);
  const millisecond = Number((values['SSS'] ?? '0').padEnd(3, '0'));
  const date = new Date(year, month, day, hour, minute, second, millisecond);
  return { date, utc: false, valid: !Number.isNaN(date.getTime()) };
}

// ---------------------------------------------------------------------------
// qs / query-string compatibility
// ---------------------------------------------------------------------------

function decodeQuery(value: string): string {
  const spaced = value.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(spaced);
  } catch {
    return spaced;
  }
}

function encodeQuery(value: unknown, encoder: (value: string) => string = encodeURIComponent): string {
  return encoder(String(value));
}

function parseBracketKey(raw: string): string[] {
  const segments: string[] = [];
  const first = raw.indexOf('[');
  if (first < 0) return [raw];
  segments.push(raw.slice(0, first));
  const rest = raw.slice(first);
  const pattern = /\[([^\]]*)\]/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(rest)) !== null) segments.push(match[1]);
  return segments;
}

function qsParse(
  input: unknown,
  options: {
    delimiter?: string | RegExp;
    depth?: number;
    arrayLimit?: number;
    allowDots?: boolean;
    parseArrays?: boolean;
    decoder?: (value: string, defaultDecoder: (value: string) => string, charset?: string) => string;
  } = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const text = String(input ?? '').replace(/^\?/, '');
  if (!text) return out;
  const delimiter = options.delimiter ?? '&';
  const parts = typeof delimiter === 'string' ? text.split(delimiter) : text.split(delimiter);
  const depth = options.depth == null ? 5 : options.depth;
  const arrayLimit = options.arrayLimit == null ? 20 : options.arrayLimit;
  const decoder = options.decoder
    ? (value: string) => options.decoder!(value, decodeQuery)
    : decodeQuery;
  const defineSafe = (target: Record<string, unknown>, key: string, value: unknown) => {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return;
    target[key] = value;
  };
  const appendValue = (target: Record<string, unknown>, key: string, value: unknown) => {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return;
    if (!Object.prototype.hasOwnProperty.call(target, key)) {
      defineSafe(target, key, value);
      return;
    }
    const existing = target[key];
    if (Array.isArray(existing)) {
      if (existing.length < arrayLimit) existing.push(value);
    } else {
      target[key] = [existing, value];
    }
  };
  const assignNested = (target: Record<string, unknown>, segments: string[], value: unknown): void => {
    const [head, ...rest] = segments;
    if (!head) return;
    if (rest.length === 0) {
      appendValue(target, head, value);
      return;
    }
    if (rest.length === 1 && rest[0] === '') {
      const list = Array.isArray(target[head]) ? (target[head] as unknown[]) : [];
      if (list.length < arrayLimit) list.push(value);
      defineSafe(target, head, list);
      return;
    }
    const existing = target[head];
    const wantsArray = /^\d+$/.test(rest[0]);
    if (!existing || typeof existing !== 'object') {
      defineSafe(target, head, wantsArray ? [] : {});
    }
    const container = target[head] as Record<string, unknown>;
    if (rest[0] === '') {
      // Nested array with an empty first segment (for example a[][b]=1).
      let last = Array.isArray(container) ? (container[container.length - 1] as Record<string, unknown> | undefined) : undefined;
      if (!last || typeof last !== 'object') {
        last = {};
        if (Array.isArray(container)) container.push(last);
        else defineSafe(target, head, [last]);
      }
      assignNested(last, rest.slice(1), value);
      return;
    }
    assignNested(container, rest, value);
  };
  for (const part of parts) {
    if (!part) continue;
    const eqIndex = part.indexOf('=');
    const rawKey = eqIndex >= 0 ? part.slice(0, eqIndex) : part;
    const rawValue = eqIndex >= 0 ? part.slice(eqIndex + 1) : '';
    let key = decoder(rawKey);
    if (options.allowDots) key = key.replace(/\.([^.[]+)/g, '[$1]');
    const value = decoder(rawValue);
    const segments = parseBracketKey(key).map(decodeQuery);
    if (segments.length > depth + 1) segments.splice(depth + 1);
    assignNested(out, segments, value);
  }
  return out;
}

function qsStringify(
  value: unknown,
  options: {
    encode?: (value: string) => string;
    encoder?: (value: string) => string;
    arrayFormat?: 'indices' | 'brackets' | 'repeat' | 'comma';
    allowDots?: boolean;
    skipNulls?: boolean;
    addQueryPrefix?: boolean;
  } = {},
): string {
  const encode = options.encode ?? options.encoder ?? encodeURIComponent;
  const arrayFormat = options.arrayFormat ?? 'indices';
  const pairs: string[] = [];
  const skipNulls = options.skipNulls === true;
  const visit = (prefix: string, entry: unknown) => {
    if (entry === undefined) return;
    if (entry === null) {
      if (!skipNulls) pairs.push(`${encode(prefix)}=`);
      return;
    }
    if (entry instanceof Date) {
      pairs.push(`${encode(prefix)}=${encode(entry.toISOString())}`);
      return;
    }
    if (Array.isArray(entry)) {
      if (entry.length === 0) return;
      if (arrayFormat === 'comma') {
        pairs.push(`${encode(prefix)}=${entry.map((item) => encode(String(item))).join(',')}`);
        return;
      }
      entry.forEach((item, index) => {
        if (arrayFormat === 'repeat') visit(prefix, item);
        else if (arrayFormat === 'brackets') visit(`${prefix}[]`, item);
        else visit(`${prefix}[${index}]`, item);
      });
      return;
    }
    if (entry && typeof entry === 'object') {
      for (const [key, nested] of Object.entries(entry as Record<string, unknown>)) {
        visit(prefix ? `${prefix}${options.allowDots ? '.' : '['}${options.allowDots ? '' : ''}${key}${options.allowDots ? '' : ']'}` : key, nested);
      }
      return;
    }
    pairs.push(`${encode(prefix)}=${encode(String(entry))}`);
  };
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) visit(key, entry);
  } else if (Array.isArray(value)) {
    value.forEach((entry, index) => visit(String(index), entry));
  }
  const result = pairs.join('&');
  return options.addQueryPrefix && result ? `?${result}` : result;
}

function queryStringStringify(
  value: Record<string, unknown>,
  options: {
    encode?: boolean;
    arrayFormat?: 'none' | 'bracket' | 'index' | 'comma';
    arrayFormatSeparator?: string;
    skipNull?: boolean;
    skipEmptyString?: boolean;
    sort?: (a: string, b: string) => number;
  } = {},
): string {
  const encode = options.encode === false ? (text: string) => text : encodeURIComponent;
  const format = options.arrayFormat ?? 'none';
  const separator = options.arrayFormatSeparator ?? ',';
  const pairs: string[] = [];
  const keys = Object.keys(value);
  if (typeof options.sort === 'function') keys.sort(options.sort);
  for (const key of keys) {
    const entry = value[key];
    if (entry === undefined) continue;
    if (entry === null) {
      if (!options.skipNull) pairs.push(`${encode(key)}=`);
      continue;
    }
    const list = Array.isArray(entry) ? entry : [entry];
    if (format === 'comma' && Array.isArray(entry)) {
      pairs.push(`${encode(key)}=${entry.map((item) => encode(String(item))).join(encode(separator))}`);
      continue;
    }
    for (let index = 0; index < list.length; index++) {
      const item = list[index];
      if (item === undefined) continue;
      if (item === null && options.skipNull) continue;
      if (item === '' && options.skipEmptyString) continue;
      const itemKey =
        Array.isArray(entry) && format === 'bracket'
          ? `${key}[]`
          : Array.isArray(entry) && format === 'index'
            ? `${key}[${index}]`
            : key;
      pairs.push(`${encode(itemKey)}=${encode(item == null ? '' : String(item))}`);
    }
  }
  return pairs.join('&');
}

function queryStringParse(input: string, options: { arrayFormat?: string; decode?: boolean } = {}): Record<string, unknown> {
  const decode = options.decode === false ? (value: string) => value : decodeQuery;
  const out: Record<string, unknown> = {};
  const text = String(input ?? '').replace(/^\?/, '');
  if (!text) return out;
  for (const part of text.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const rawKey = eq >= 0 ? part.slice(0, eq) : part;
    const rawValue = eq >= 0 ? part.slice(eq + 1) : '';
    const key = decode(rawKey);
    const value = decode(rawValue);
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

const qsShim: ScriptShimFactory = (module) => {
  module.exports = {
    parse: qsParse,
    stringify: qsStringify,
    format: qsStringify,
    encode: (value: unknown) => qsStringify({ value }),
    decode: (input: unknown) => qsParse(input),
  };
};

const queryStringShim: ScriptShimFactory = (module) => {
  const api = {
    parse: queryStringParse,
    stringify: queryStringStringify,
    extract: (input: string) => {
      const index = String(input).indexOf('?');
      return index >= 0 ? String(input).slice(index) : '';
    },
    parseUrl: (input: string, options?: Record<string, unknown>) => {
      const text = String(input);
      const hashIndex = text.indexOf('#');
      const hash = hashIndex >= 0 ? text.slice(hashIndex) : '';
      const withoutHash = hashIndex >= 0 ? text.slice(0, hashIndex) : text;
      const queryIndex = withoutHash.indexOf('?');
      const query = queryIndex >= 0 ? withoutHash.slice(queryIndex + 1) : '';
      const url = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
      return { url, query: queryStringParse(query, options as { decode?: boolean }), ...(hash ? { fragmentIdentifier: hash.slice(1) } : {}) };
    },
    stringifyUrl: (urlObject: { url: string; query?: Record<string, unknown>; fragmentIdentifier?: string }, options?: Record<string, unknown>) => {
      const query = urlObject.query ? queryStringStringify(urlObject.query, options as Record<string, never>) : '';
      const fragment = urlObject.fragmentIdentifier ? `#${urlObject.fragmentIdentifier}` : '';
      return `${urlObject.url}${query ? `${urlObject.url.includes('?') ? '&' : '?'}${query}` : ''}${fragment}`;
    },
  };
  Object.defineProperty(api, 'default', { value: api, enumerable: false });
  module.exports = api;
};

// ---------------------------------------------------------------------------
// axios compatibility backed by the sandbox sendRequest bridge
// ---------------------------------------------------------------------------

function axiosHeadersToObject(raw: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!raw || typeof raw !== 'object') return result;
  if (typeof (raw as { toJSON?: () => unknown }).toJSON === 'function') {
    const json = (raw as { toJSON: () => unknown }).toJSON();
    if (json && typeof json === 'object') return axiosHeadersToObject(json);
  }
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value == null) continue;
    result[key] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return result;
}

function appendQuery(url: string, params: unknown): string {
  if (params == null) return url;
  let query = '';
  if (typeof params === 'string') query = params.replace(/^\?/, '');
  else if (params instanceof URLSearchParams) query = params.toString();
  else if (typeof params === 'object') query = qsStringify(params, { arrayFormat: 'repeat' });
  if (!query) return url;
  const hashIndex = url.indexOf('#');
  const hash = hashIndex >= 0 ? url.slice(hashIndex) : '';
  const base = hashIndex >= 0 ? url.slice(0, hashIndex) : url;
  return `${base}${base.includes('?') ? '&' : '?'}${query}${hash}`;
}

function serializeRequestBody(data: unknown, headers: Record<string, string>): string | undefined {
  if (data == null) return undefined;
  const contentTypeKey = Object.keys(headers).find((key) => key.toLowerCase() === 'content-type');
  if (typeof data === 'string') return data;
  if (data instanceof ScriptBuffer || data instanceof Uint8Array) return bytesToUtf8(data);
  if (data instanceof ArrayBuffer) return bytesToUtf8(new Uint8Array(data));
  if (data instanceof URLSearchParams) {
    if (!contentTypeKey) headers['Content-Type'] = 'application/x-www-form-urlencoded;charset=utf-8';
    return data.toString();
  }
  if (typeof data === 'object') {
    if (!contentTypeKey) headers['Content-Type'] = 'application/json';
    return JSON.stringify(data);
  }
  return String(data);
}

function joinAxiosUrl(baseURL: string | undefined, url: string): string {
  if (!baseURL) return url;
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return url;
  return `${baseURL.replace(/\/+$/, '')}/${url.replace(/^\/+/, '')}`;
}

function createAxiosInstance(
  context: ScriptRequireContext,
  defaultConfig: Record<string, unknown> = {},
): Record<string, unknown> & ((configOrUrl: unknown, config?: unknown) => Promise<unknown>) {
  const requestInterceptors: Array<{ fulfilled?: (config: unknown) => unknown; rejected?: (error: unknown) => unknown }> = [];
  const responseInterceptors: Array<{
    fulfilled?: (response: unknown) => unknown;
    rejected?: (error: unknown) => unknown;
  }> = [];

  const runRequestInterceptors = async (config: Record<string, unknown>) => {
    let current: unknown = config;
    for (const interceptor of requestInterceptors) {
      try {
        current = interceptor.fulfilled ? await interceptor.fulfilled(current) : current;
      } catch (error) {
        current = interceptor.rejected ? await interceptor.rejected(error) : Promise.reject(error);
      }
    }
    return current as Record<string, unknown>;
  };

  const runResponseInterceptors = async (response: unknown) => {
    let current: unknown = response;
    for (const interceptor of responseInterceptors) {
      try {
        current = interceptor.fulfilled ? await interceptor.fulfilled(current) : current;
      } catch (error) {
        current = interceptor.rejected ? await interceptor.rejected(error) : Promise.reject(error);
      }
    }
    return current;
  };

  const request = async (configOrUrl: unknown, maybeConfig?: unknown): Promise<unknown> => {
    const provided =
      typeof configOrUrl === 'string'
        ? { ...(maybeConfig && typeof maybeConfig === 'object' ? (maybeConfig as Record<string, unknown>) : {}), url: configOrUrl }
        : configOrUrl && typeof configOrUrl === 'object'
          ? (configOrUrl as Record<string, unknown>)
          : {};
    const baseDefaults = { ...defaultConfig };
    const mergedHeaders = {
      ...axiosHeadersToObject(defaultConfig['headers']),
      ...(provided['headers'] ? axiosHeadersToObject(provided['headers']) : {}),
    };
    let config: Record<string, unknown> = {
      ...baseDefaults,
      ...provided,
      headers: mergedHeaders,
      method: String(provided['method'] ?? defaultConfig['method'] ?? 'get').toUpperCase(),
    };
    if (config['baseURL']) config['url'] = joinAxiosUrl(String(config['baseURL']), String(config['url'] ?? ''));
    config['url'] = appendQuery(String(config['url'] ?? ''), config['params']);
    config = await runRequestInterceptors(config);
    const headers = axiosHeadersToObject(config['headers']);
    if (config['auth'] && typeof config['auth'] === 'object') {
      const auth = config['auth'] as { username?: unknown; password?: unknown };
      const token = bytesToBase64(utf8ToBytes(`${String(auth.username ?? '')}:${String(auth.password ?? '')}`));
      if (!Object.keys(headers).some((key) => key.toLowerCase() === 'authorization')) {
        headers['Authorization'] = `Basic ${token}`;
      }
    }
    const body = serializeRequestBody(config['data'], headers);
    const url = String(config['url'] ?? '');
    if (!url) throw new Error('axios: request URL is required.');
    const raw = await context.sendRequest({
      url,
      method: String(config['method'] ?? 'GET').toUpperCase(),
      headers,
      ...(body != null ? { bodyBase64: bytesToBase64(utf8ToBytes(body)) } : {}),
      ...(config['timeout'] != null ? { timeoutMs: Number(config['timeout']) } : {}),
    });
    const responseHeaders: Record<string, string> = {};
    for (const header of raw.headers ?? []) responseHeaders[header.name.toLowerCase()] = header.value;
    const responseBytes = base64ToBytes(raw.bodyBase64 || '');
    const responseText = bytesToUtf8(responseBytes);
    let responseData: unknown = responseText;
    const responseType = String(config['responseType'] ?? '').toLowerCase();
    const contentType = Object.keys(responseHeaders)
      .filter((key) => key === 'content-type')
      .map((key) => responseHeaders[key])[0] ?? '';
    if (responseType === 'json' || (!responseType && /json/i.test(contentType))) {
      try {
        responseData = responseText ? JSON.parse(responseText) : null;
      } catch {
        responseData = responseText;
      }
    } else if (responseType === 'arraybuffer') {
      responseData = responseBytes.buffer.slice(responseBytes.byteOffset, responseBytes.byteOffset + responseBytes.byteLength);
    } else if (responseType === 'text' || responseType === '') {
      responseData = responseText;
    }
    const validateStatus =
      typeof config['validateStatus'] === 'function'
        ? (config['validateStatus'] as (status: number) => boolean)
        : (status: number) => status >= 200 && status < 300;
    const response = {
      data: responseData,
      status: raw.status,
      statusText: raw.statusText ?? '',
      headers: responseHeaders,
      config,
      request: null,
    };
    const transformed = await runResponseInterceptors(response);
    if (!validateStatus(raw.status)) {
      const finalResponse = transformed as typeof response;
      const error = new Error(
        `Request failed with status code ${raw.status}${raw.error ? ` (${raw.error})` : ''}`,
      ) as Error & {
        isAxiosError?: boolean;
        response?: unknown;
        config?: unknown;
        code?: string;
      };
      error.isAxiosError = true;
      error.response = finalResponse;
      error.config = config;
      if (raw.error) error.code = 'ERR_NETWORK';
      throw error;
    }
    return transformed;
  };

  const axios = request as unknown as Record<string, unknown> &
    ((configOrUrl: unknown, config?: unknown) => Promise<unknown>);
  Object.assign(axios, {
    request,
    get: (url: string, config?: Record<string, unknown>) => request({ ...config, url, method: 'get' }),
    delete: (url: string, config?: Record<string, unknown>) => request({ ...config, url, method: 'delete' }),
    head: (url: string, config?: Record<string, unknown>) => request({ ...config, url, method: 'head' }),
    options: (url: string, config?: Record<string, unknown>) => request({ ...config, url, method: 'options' }),
    post: (url: string, data?: unknown, config?: Record<string, unknown>) => request({ ...config, url, data, method: 'post' }),
    put: (url: string, data?: unknown, config?: Record<string, unknown>) => request({ ...config, url, data, method: 'put' }),
    patch: (url: string, data?: unknown, config?: Record<string, unknown>) => request({ ...config, url, data, method: 'patch' }),
    create: (config?: Record<string, unknown>) => createAxiosInstance(context, { ...defaultConfig, ...(config ?? {}) }),
    isAxiosError: (error: unknown) => Boolean(error && typeof error === 'object' && (error as { isAxiosError?: unknown }).isAxiosError),
    all: (promises: unknown[]) => Promise.all(promises ?? []),
    spread: (callback: (...args: unknown[]) => unknown) => (values: unknown[]) => callback(...(Array.isArray(values) ? values : [])),
    defaults: { ...defaultConfig, headers: { common: {}, get: {}, post: {}, put: {}, patch: {}, delete: {} } },
    interceptors: {
      request: {
        use: (fulfilled?: (config: unknown) => unknown, rejected?: (error: unknown) => unknown) => {
          requestInterceptors.push({ fulfilled, rejected });
          return requestInterceptors.length;
        },
        eject: (id: number) => {
          requestInterceptors.splice(id - 1, 1);
        },
        clear: () => requestInterceptors.splice(0, requestInterceptors.length),
      },
      response: {
        use: (fulfilled?: (response: unknown) => unknown, rejected?: (error: unknown) => unknown) => {
          responseInterceptors.push({ fulfilled, rejected });
          return responseInterceptors.length;
        },
        eject: (id: number) => {
          responseInterceptors.splice(id - 1, 1);
        },
        clear: () => responseInterceptors.splice(0, responseInterceptors.length),
      },
    },
  });
  return axios;
}

const axiosShim: ScriptShimFactory = (module, _exports, _require, context) => {
  module.exports = createAxiosInstance(context);
};

// ---------------------------------------------------------------------------
// Module registry
// ---------------------------------------------------------------------------

function cryptoJsSubpathFactory(name: string): ScriptShimFactory {
  return (module, _exports, require) => {
    const CryptoJS = require('crypto-js') as Record<string, any>;
    const mapping: Record<string, unknown> = {
      sha256: CryptoJS['SHA256'],
      sha512: CryptoJS['SHA512'],
      sha1: CryptoJS['SHA1'],
      md5: CryptoJS['MD5'],
      'hmac-sha256': CryptoJS['HmacSHA256'],
      'hmac-sha512': CryptoJS['HmacSHA512'],
      'hmac-sha1': CryptoJS['HmacSHA1'],
      'hmac-md5': CryptoJS['HmacMD5'],
      'enc-hex': CryptoJS['enc'].Hex,
      'enc-base64': CryptoJS['enc'].Base64,
      'enc-base64url': CryptoJS['enc'].Base64url,
      'enc-utf8': CryptoJS['enc'].Utf8,
      'enc-latin1': CryptoJS['enc'].Latin1,
    };
    const value = mapping[name];
    if (value === undefined) throw new Error(`crypto-js/${name} is not available in the HTK crypto-js compatibility shim.`);
    module.exports = value;
  };
}

function uuidSubpathFactory(name: string): ScriptShimFactory {
  return (module, _exports, require) => {
    const uuid = require('uuid') as Record<string, any>;
    if (name === 'v4') module.exports = uuid['v4'];
    else if (name === 'v1') module.exports = uuid['v1'];
    else if (name === 'v3') module.exports = uuid['v3'];
    else if (name === 'v5') module.exports = uuid['v5'];
    else throw new Error(`uuid/${name} is not available in the HTK uuid compatibility shim.`);
  };
}

const lodashGetShim: ScriptShimFactory = (module) => {
  module.exports = (object: unknown, path: unknown, defaultValue?: unknown) =>
    getPathValue(object, path, defaultValue);
};
const lodashSetShim: ScriptShimFactory = (module) => {
  module.exports = (object: unknown, path: unknown, value: unknown) => {
    setPathValue(object, path, value);
    return object;
  };
};
const lodashHasShim: ScriptShimFactory = (module) => {
  module.exports = (object: unknown, path: unknown) => hasPathValue(object, path);
};
const lodashUnsetShim: ScriptShimFactory = (module) => {
  module.exports = (object: unknown, path: unknown) => unsetPathValue(object, path);
};
const lodashMergeShim: ScriptShimFactory = (module) => {
  module.exports = (object: unknown, ...sources: unknown[]) => mergeLodash(object, ...sources);
};
const lodashCloneDeepShim: ScriptShimFactory = (module) => {
  module.exports = (value: unknown) => cloneDeepValue(value);
};
const lodashIsEqualShim: ScriptShimFactory = (module) => {
  module.exports = (left: unknown, right: unknown) => deepEqualLoose(left, right);
};

export const PACKAGE_SHIM_FACTORIES: Record<string, ScriptShimFactory> = {
  lodash: (module) => {
    module.exports = createLodashModule();
  },
  'lodash.get': lodashGetShim,
  'lodash.set': lodashSetShim,
  'lodash.has': lodashHasShim,
  'lodash.unset': lodashUnsetShim,
  'lodash.merge': lodashMergeShim,
  'lodash.clonedeep': lodashCloneDeepShim,
  'lodash.isequal': lodashIsEqualShim,
  'lodash.mergewith': (module) => {
    module.exports = (...args: unknown[]) => {
      const customizer = args.pop();
      const merged = mergeLodash(args[0], ...args.slice(1));
      void customizer;
      return merged;
    };
  },
  'crypto-js': cryptoJsShim,
  'crypto-js/sha256': cryptoJsSubpathFactory('sha256'),
  'crypto-js/sha512': cryptoJsSubpathFactory('sha512'),
  'crypto-js/sha1': cryptoJsSubpathFactory('sha1'),
  'crypto-js/md5': cryptoJsSubpathFactory('md5'),
  'crypto-js/hmac-sha256': cryptoJsSubpathFactory('hmac-sha256'),
  'crypto-js/hmac-sha512': cryptoJsSubpathFactory('hmac-sha512'),
  'crypto-js/hmac-sha1': cryptoJsSubpathFactory('hmac-sha1'),
  'crypto-js/hmac-md5': cryptoJsSubpathFactory('hmac-md5'),
  'crypto-js/enc-hex': cryptoJsSubpathFactory('enc-hex'),
  'crypto-js/enc-base64': cryptoJsSubpathFactory('enc-base64'),
  'crypto-js/enc-base64url': cryptoJsSubpathFactory('enc-base64url'),
  'crypto-js/enc-utf8': cryptoJsSubpathFactory('enc-utf8'),
  'crypto-js/enc-latin1': cryptoJsSubpathFactory('enc-latin1'),
  uuid: (module) => {
    module.exports = createUuidModule();
  },
  'uuid/v1': uuidSubpathFactory('v1'),
  'uuid/v3': uuidSubpathFactory('v3'),
  'uuid/v4': uuidSubpathFactory('v4'),
  'uuid/v5': uuidSubpathFactory('v5'),
  dayjs: (module) => {
    module.exports = createDayjs();
  },
  'dayjs/plugin/utc': (module) => {
    module.exports = (option: unknown, Dayjs: unknown, dayjs: Record<string, unknown>) => {
      dayjs['__utcPlugin'] = true;
    };
  },
  moment: (module) => {
    module.exports = createMoment();
  },
  axios: axiosShim,
  qs: qsShim,
  'query-string': queryStringShim,
};
