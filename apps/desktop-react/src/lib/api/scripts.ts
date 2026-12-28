/**
 * Pre-request and post-response JavaScript execution for the API client.
 *
 * Scripts run with a Postman `pm` and Requestly `rq` compatible API so scripts
 * imported from either tool work without rewriting.
 */
import type { ApiSendResponse } from '@shared/contract';
import type { RequestlyModuleBundle } from '@shared/requestly-packages';
import {
  API_METHODS,
  newId,
  normalizeRawBodyType,
  splitUrlQuery,
  type ApiAuthModel,
  type ApiScriptsModel,
  type CollectionModel,
  type FolderModel,
  type KeyValue,
  type MultipartFieldModel,
  type RequestBodyModel,
  type RequestModel,
} from '../api-model';
import type { ApiTestResult } from './assertions';
import { base64ToBytes, bytesToBase64, bytesToUtf8, utf8ToBytes } from './encoding';
import { createScriptRequire } from './script-require';
import { buildBundledModulePrelude } from './script-module-prelude';
import {
  SCRIPT_CANCELLED_MESSAGE,
  awaitAbortable,
  throwIfAborted,
} from './cancellation';
import {
  renderVisualizerTemplate,
  type VisualizerHelper,
} from './visualizer-template';

export type ApiScriptPhase = 'pre-request' | 'post-response';
export type ApiScriptLogLevel = 'log' | 'info' | 'warn' | 'error' | 'debug';

export interface ApiScriptLogEntry {
  level: ApiScriptLogLevel;
  phase: ApiScriptPhase;
  scope: 'collection' | 'folder' | 'request';
  scopeName: string;
  message: string;
  /** Request that produced this entry (including nested runRequest calls). */
  requestId?: string;
  requestName?: string;
  /** 0 for the active request, 1+ for nested runRequest calls. */
  depth?: number;
}

export interface ApiScriptVariableOp {
  kind: 'set' | 'unset' | 'clear';
  key?: string;
  value?: unknown;
}

export interface ApiScriptSource {
  scope: 'collection' | 'folder' | 'request';
  name: string;
  source: string;
}

export interface ScriptSendRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  bodyBase64?: string;
  timeoutMs?: number;
}

export interface ScriptHttpResponseData {
  status: number;
  statusText?: string;
  headers: { name: string; value: string }[];
  bodyBase64: string;
  durationMs: number;
  finalUrl?: string;
  error?: string;
  /** Script console/test/visualizer output from nested runRequest calls. */
  nested?: ScriptNestedScriptResult;
}

export interface ApiScriptNestedRunSummary {
  requestId: string;
  requestName: string;
  depth: number;
  visualizer: ApiScriptVisualizerState | null;
}

export interface ScriptNestedScriptResult {
  requestId: string;
  requestName: string;
  depth: number;
  logs: ApiScriptLogEntry[];
  tests: ApiTestResult[];
  visualizer: ApiScriptVisualizerState | null;
  nestedRuns?: ApiScriptNestedRunSummary[];
}

export interface ApiScriptVariablesInput {
  environment: { id?: string; name?: string; values: Record<string, unknown> } | null;
  collection: Record<string, unknown>;
  globals: Record<string, unknown>;
  request: Record<string, unknown>;
  runtime: Record<string, unknown>;
  iteration: Record<string, unknown>;
}

export interface ApiScriptVisualizerState {
  template: string;
  data: unknown;
  phase: ApiScriptPhase;
  scope: 'collection' | 'folder' | 'request';
  scopeName: string;
  /** Names of custom helpers supplied via options.helpers / registerHelper(). */
  helperNames?: string[];
  /** Partials supplied via options.partials / registerPartial(). */
  partials?: Record<string, string>;
  /**
   * Rendered once inside the script sandbox so custom helper functions can be
   * used without shipping executable source into the renderer.
   */
  renderedHtml?: string;
  renderError?: string | null;
}

export type ScriptEvaluator = (
  source: string,
  paramNames: string[],
  args: unknown[],
) => Promise<void>;

export interface ApiScriptRunHooks {
  onLog?: (entry: ApiScriptLogEntry) => void;
  onTest?: (result: ApiTestResult) => void;
}

export interface ApiScriptRunInput {
  phase: ApiScriptPhase;
  scripts: ApiScriptSource[];
  request: RequestModel;
  response?: ApiSendResponse | null;
  variables: ApiScriptVariablesInput;
  info: {
    requestId: string;
    requestName: string;
    iteration: number;
    iterationCount: number;
    location: string[];
  };
  sendRequest: (request: ScriptSendRequest) => Promise<ScriptHttpResponseData>;
  runRequest?: (id: string, variables?: Record<string, unknown>) => Promise<ScriptHttpResponseData>;
  timeoutMs?: number;
  /** Nesting depth for runRequest chains (0 for the active request). */
  depth?: number;
  /** Cancellation signal for the whole script run. */
  signal?: AbortSignal;
  /** Optional sandbox-specific script compiler. The default uses AsyncFunction (Node fallback). */
  evaluate?: ScriptEvaluator;
  /** Bundled Requestly npm module map resolved by the Electron main process. */
  bundledModules?: RequestlyModuleBundle;
}

export interface ApiScriptRunResult {
  logs: ApiScriptLogEntry[];
  tests: ApiTestResult[];
  error: string | null;
  skipped: boolean;
  request: RequestModel;
  variables: {
    environment: ApiScriptVariableOp[];
    collection: ApiScriptVariableOp[];
    globals: ApiScriptVariableOp[];
    runtime: ApiScriptVariableOp[];
    iteration: ApiScriptVariableOp[];
  };
  nextRequest: { set: boolean; value: string | null };
  /** Last template/data passed to rq.visualizer.set() or pm.visualizer.set(). */
  visualizer: ApiScriptVisualizerState | null;
  /** Summaries of nested runRequest calls (including nested visualizers). */
  nestedRuns?: ApiScriptNestedRunSummary[];
}

export class ScriptAssertionError extends Error {
  expected: string;
  actual: string;
  constructor(message: string, expected = '', actual = '') {
    super(message);
    this.name = 'AssertionError';
    this.expected = expected;
    this.actual = actual;
  }
}

class ScriptSkipSignal extends Error {}
class ScriptCancelledSignal extends Error {}

export const API_SCRIPT_DEFAULT_TIMEOUT_MS = 15_000;
export const SCRIPT_PARAM_NAMES = [
  'rq',
  'pm',
  'console',
  'postman',
  'tests',
  'setTimeout',
  'clearTimeout',
  'setInterval',
  'clearInterval',
  'setImmediate',
  'clearImmediate',
  'fetch',
  'require',
] as const;
const MAX_SCRIPT_LOGS = 250;
const MAX_SCRIPT_TESTS = 250;
const MAX_NESTED_RUN_SUMMARIES = 50;
const MAX_LOG_CHARS = 4_000;
const MAX_VISUALIZER_TEMPLATE_CHARS = 100_000;
const MAX_VISUALIZER_DATA_CHARS = 250_000;
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => (...values: unknown[]) => Promise<unknown>;
const IN_PROCESS_SHADOWED_GLOBALS = [
  'process',
  'module',
  'exports',
  '__dirname',
  '__filename',
  'global',
  'globalThis',
];

async function evaluateScriptInProcess(
  source: string,
  paramNames: string[],
  args: unknown[],
): Promise<void> {
  const shadowed = IN_PROCESS_SHADOWED_GLOBALS.filter((name) => !paramNames.includes(name));
  const fn = new AsyncFunction(...paramNames, ...shadowed, `"use strict";\n${source}`);
  await fn(...args, ...shadowed.map(() => undefined));
}

function normalizeVisualizerData(value: unknown): unknown {
  if (value === undefined) return null;
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    return String(value);
  }
  if (json === undefined) return String(value);
  if (json.length > MAX_VISUALIZER_DATA_CHARS) {
    throw new Error(
      `Visualizer data is too large (${json.length} characters; limit ${MAX_VISUALIZER_DATA_CHARS}).`,
    );
  }
  try {
    return JSON.parse(json);
  } catch {
    return String(value);
  }
}
const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);
const nativeSetInterval = globalThis.setInterval.bind(globalThis);
const nativeClearInterval = globalThis.clearInterval.bind(globalThis);

function logText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack || value.message;
  if (value === undefined) return 'undefined';
  if (typeof value === 'function') return `[Function ${value.name || 'anonymous'}]`;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function formatLogArgs(args: unknown[]): string {
  const text = args.map((arg) => logText(arg)).join(' ');
  return text.length > MAX_LOG_CHARS ? `${text.slice(0, MAX_LOG_CHARS)}…` : text;
}

function repr(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'undefined') return 'undefined';
  if (typeof value === 'function') return `[Function ${value.name || 'anonymous'}]`;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left == null || right == null) return false;
  if (typeof left !== typeof right) return false;
  if (typeof left !== 'object') return false;
  if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
  if (left instanceof RegExp && right instanceof RegExp) return left.toString() === right.toString();
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((entry, index) => deepEqual(entry, right[index]));
  }
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => key in b && deepEqual(a[key], b[key]));
}

function subset(actual: unknown, expected: unknown): boolean {
  if (expected && typeof expected === 'object') {
    if (!actual || typeof actual !== 'object') return false;
    if (Array.isArray(expected)) {
      return Array.isArray(actual) && expected.every((entry) => actual.some((candidate) => deepEqual(candidate, entry)));
    }
    return Object.entries(expected as Record<string, unknown>).every(
      ([key, value]) => key in (actual as object) && subset((actual as Record<string, unknown>)[key], value),
    );
  }
  return deepEqual(actual, expected);
}

function encodePart(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

function decodePart(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return value;
  }
}

function parseQuery(raw: string): { key: string; value: string; disabled: boolean }[] {
  if (!raw) return [];
  return raw
    .split('&')
    .filter(Boolean)
    .map((part) => {
      const index = part.indexOf('=');
      return index < 0
        ? { key: decodePart(part), value: '', disabled: false }
        : { key: decodePart(part.slice(0, index)), value: decodePart(part.slice(index + 1)), disabled: false };
    });
}

const STATUS_TEXT: Record<number, string> = {
  100: 'Continue', 101: 'Switching Protocols', 102: 'Processing', 103: 'Early Hints',
  200: 'OK', 201: 'Created', 202: 'Accepted', 203: 'Non-Authoritative Information',
  204: 'No Content', 205: 'Reset Content', 206: 'Partial Content', 207: 'Multi-Status',
  208: 'Already Reported', 226: 'IM Used', 300: 'Multiple Choices', 301: 'Moved Permanently',
  302: 'Found', 303: 'See Other', 304: 'Not Modified', 305: 'Use Proxy',
  307: 'Temporary Redirect', 308: 'Permanent Redirect', 400: 'Bad Request',
  401: 'Unauthorized', 402: 'Payment Required', 403: 'Forbidden', 404: 'Not Found',
  405: 'Method Not Allowed', 406: 'Not Acceptable', 407: 'Proxy Authentication Required',
  408: 'Request Timeout', 409: 'Conflict', 410: 'Gone', 411: 'Length Required',
  412: 'Precondition Failed', 413: 'Payload Too Large', 414: 'URI Too Long',
  415: 'Unsupported Media Type', 416: 'Range Not Satisfiable', 417: 'Expectation Failed',
  418: "I'm a teapot", 421: 'Misdirected Request', 422: 'Unprocessable Entity',
  423: 'Locked', 424: 'Failed Dependency', 425: 'Too Early', 426: 'Upgrade Required',
  428: 'Precondition Required', 429: 'Too Many Requests', 431: 'Request Header Fields Too Large',
  451: 'Unavailable For Legal Reasons', 500: 'Internal Server Error', 501: 'Not Implemented',
  502: 'Bad Gateway', 503: 'Service Unavailable', 504: 'Gateway Timeout',
  505: 'HTTP Version Not Supported', 506: 'Variant Also Negotiates', 507: 'Insufficient Storage',
  508: 'Loop Detected', 510: 'Not Extended', 511: 'Network Authentication Required',
};

export function standardStatusText(code: number): string {
  return STATUS_TEXT[code] ?? '';
}

function dynamicVariable(name: string, args: unknown[]): string | undefined {
  const randomInt = (min = 0, max = 1000) => {
    const low = Number.isFinite(Number(min)) ? Math.ceil(Number(min)) : 0;
    const high = Number.isFinite(Number(max)) ? Math.floor(Number(max)) : 1000;
    return String(Math.floor(Math.random() * Math.max(1, high - low + 1)) + low);
  };
  const alphanumeric = (length: number) => {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let out = '';
    for (let i = 0; i < length; i++) out += chars[Math.floor(Math.random() * chars.length)];
    return out;
  };
  switch (name) {
    case '$guid':
    case '$randomUUID':
      return typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `${Date.now().toString(16)}-${alphanumeric(12)}`;
    case '$timestamp':
      return String(Math.floor(Date.now() / 1000));
    case '$isoTimestamp':
      return new Date().toISOString();
    case '$randomInt':
      return randomInt(args[0] as number | undefined, args[1] as number | undefined);
    case '$randomBoolean':
      return String(Math.random() < 0.5);
    case '$randomAlphaNumeric':
      return alphanumeric(Math.max(1, Number(args[0]) || 10));
    case '$randomPassword':
      return alphanumeric(Math.max(8, Number(args[0]) || 16)) + '!';
    case '$randomEmail': {
      const first = String(args[0] || 'user').toLowerCase().replace(/[^a-z0-9]/g, '') || 'user';
      return `${first}${randomInt(1, 999)}@example.com`;
    }
    case '$randomFirstName':
      return ['Ada', 'Linus', 'Grace', 'Alan', 'Margaret', 'Ken'][Math.floor(Math.random() * 6)];
    case '$randomLastName':
      return ['Lovelace', 'Torvalds', 'Hopper', 'Turing', 'Hamilton', 'Thompson'][Math.floor(Math.random() * 6)];
    case '$randomCompanyName':
      return ['Acme Labs', 'Harbor Works', 'Signal Systems', 'Northwind'][Math.floor(Math.random() * 4)];
    default:
      return undefined;
  }
}

export function replaceScriptTemplate(template: string, lookup: (name: string) => unknown): string {
  if (!template.includes('{{')) return template;
  return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (match, rawName: string) => {
    const name = rawName.trim();
    if (name.startsWith('$')) {
      const fnName = name.split(/[(:]/)[0];
      const argText = name.includes('(') ? name.slice(fnName.length + 1).replace(/\)\s*$/, '') : '';
      const args = argText
        ? argText
            .split(',')
            .map((part) => part.trim().replace(/^['"]|['"]$/g, ''))
            .map((part) => (/^-?\d+(?:\.\d+)?$/.test(part) ? Number(part) : part))
        : [];
      return dynamicVariable(fnName, args) ?? match;
    }
    if (name.startsWith('vault:')) return match;
    const value = lookup(name);
    if (value === undefined) return match;
    if (value == null) return '';
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
  });
}

// ---------------------------------------------------------------------------
// Variable scopes
// ---------------------------------------------------------------------------

function coerceValue(existing: unknown, value: unknown, type?: unknown): unknown {
  const kind =
    typeof type === 'object' && type !== null && 'type' in (type as Record<string, unknown>)
      ? String((type as Record<string, unknown>)['type']).toLowerCase()
      : typeof type === 'string'
        ? type.toLowerCase()
        : '';
  if (kind === 'string') return String(value);
  if (kind === 'number') return Number(value);
  if (kind === 'boolean') return value === true || value === 'true' || value === 1;
  if (kind === 'array') {
    if (Array.isArray(value)) return value;
    try {
      const parsed = JSON.parse(String(value));
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return [value];
    }
  }
  if (kind === 'object') {
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    try {
      return JSON.parse(String(value));
    } catch {
      return {};
    }
  }
  if (typeof existing === 'number') return Number(value);
  if (typeof existing === 'boolean') return value === true || value === 'true' || value === 1;
  if (typeof existing === 'string') {
    return typeof value === 'string' ? value : typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value);
  }
  return value;
}

function toStoredString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value == null) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

class Scope {
  protected map = new Map<string, unknown>();
  ops: ApiScriptVariableOp[] = [];
  constructor(
    initial: Record<string, unknown> | null | undefined,
    private readonly selected: boolean,
    private readonly label: string,
  ) {
    for (const [key, value] of Object.entries(initial ?? {})) {
      if (value !== undefined) this.map.set(key, value);
    }
  }
  private guard(): void {
    if (!this.selected) throw new Error(`No ${this.label} is selected.`);
  }
  get(key: unknown): unknown {
    if (!this.selected) return undefined;
    return this.map.get(String(key ?? ''));
  }
  set(key: unknown, value: unknown, type?: unknown): void {
    this.guard();
    const name = String(key ?? '').trim();
    if (!name) throw new Error('Variable name must not be empty.');
    if (value === null || value === undefined) {
      this.unset(name);
      return;
    }
    const coerced = coerceValue(this.map.get(name), value, type);
    this.map.set(name, coerced);
    this.ops.push({ kind: 'set', key: name, value: coerced });
  }
  unset(key: unknown): void {
    this.guard();
    const name = String(key ?? '').trim();
    if (!name) return;
    this.map.delete(name);
    this.ops.push({ kind: 'unset', key: name });
  }
  clear(): void {
    this.guard();
    this.map.clear();
    this.ops.push({ kind: 'clear' });
  }
  has(key: unknown): boolean {
    if (!this.selected) return false;
    return this.map.has(String(key ?? ''));
  }
  toObject(): Record<string, unknown> {
    if (!this.selected) return {};
    return Object.fromEntries(this.map.entries());
  }
  replaceIn(template: unknown): string {
    return replaceScriptTemplate(String(template ?? ''), (name) => this.get(name));
  }
  toJSON(): Record<string, unknown> {
    return this.toObject();
  }
  get values(): Record<string, unknown> {
    return this.toObject();
  }
}

class LayeredScope {
  constructor(
    private readonly layers: Scope[],
    private readonly runtime: Scope,
  ) {}
  get(key: unknown): unknown {
    for (const layer of this.layers) {
      const value = layer.get(key);
      if (value !== undefined) return value;
    }
    return undefined;
  }
  set(key: unknown, value: unknown, type?: unknown): void {
    this.runtime.set(key, value, type);
  }
  unset(key: unknown): void {
    this.runtime.unset(key);
  }
  clear(): void {
    this.runtime.clear();
  }
  has(key: unknown): boolean {
    return this.get(key) !== undefined;
  }
  toObject(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const layer of [...this.layers].reverse()) Object.assign(out, layer.toObject());
    return out;
  }
  replaceIn(template: unknown): string {
    return replaceScriptTemplate(String(template ?? ''), (name) => this.get(name));
  }
  toJSON(): Record<string, unknown> {
    return this.toObject();
  }
  get values(): Record<string, unknown> {
    return this.toObject();
  }
}

// ---------------------------------------------------------------------------
// Header / query lists
// ---------------------------------------------------------------------------

interface PairMeta {
  id?: string;
  dataType?: string;
  secret?: boolean;
  contentType?: string;
  filename?: string;
  isFile?: boolean;
  src?: string;
  original?: boolean;
}

interface Pair {
  key: string;
  value: string;
  disabled: boolean;
  update?: (input: Record<string, unknown>) => Pair;
  toString?: () => string;
  valueOf?: () => string;
  toJSON?: () => Record<string, unknown>;
  type?: string;
  src?: string;
  contentType?: string;
  [key: string]: unknown;
}

const PAIR_META = new WeakMap<object, PairMeta>();

function createPair(key: string, value: string, disabled: boolean, meta: PairMeta = {}): Pair {
  const item = { key, value, disabled } as Pair;
  if (meta.isFile) {
    item.type = 'file';
    if (meta.src) item.src = meta.src;
    if (meta.contentType) item.contentType = meta.contentType;
  }
  PAIR_META.set(item, meta);
  Object.defineProperties(item, {
    update: {
      enumerable: false,
      value(input: Record<string, unknown>) {
        if (!input || typeof input !== 'object') return item;
        if (typeof input['key'] === 'string') item.key = input['key'];
        if (typeof input['value'] === 'string') item.value = input['value'];
        else if (input['value'] != null) item.value = String(input['value']);
        if (typeof input['disabled'] === 'boolean') item.disabled = input['disabled'];
        if (typeof input['src'] === 'string') {
          item.src = input['src'];
          const meta = PAIR_META.get(item);
          if (meta) meta.src = input['src'];
        }
        if (typeof input['contentType'] === 'string') item.contentType = input['contentType'];
        return item;
      },
    },
    toString: { enumerable: false, value: () => `${item.key}: ${item.value}` },
    valueOf: { enumerable: false, value: () => item.value },
    toJSON: {
      enumerable: false,
      value: () => {
        const meta = PAIR_META.get(item) ?? {};
        const out: Record<string, unknown> = { key: item.key, value: item.value };
        if (item.disabled) out['disabled'] = true;
        if (item.type === 'file' || meta.isFile) {
          out['type'] = 'file';
          if (item.src) out['src'] = item.src;
        }
        return out;
      },
    },
  });
  return item;
}

type PairKind = 'header' | 'query' | 'urlencoded' | 'formdata' | 'variable';

class PairList {
  items: Pair[] = [];
  constructor(
    rows: { key: string; value: string; disabled?: boolean; meta?: PairMeta }[],
    private readonly kind: PairKind,
  ) {
    this.items = rows.map((row) => createPair(row.key, row.value, row.disabled === true, row.meta ?? {}));
  }
  private insensitive(): boolean {
    return this.kind === 'header' || this.kind === 'variable';
  }
  private same(a: string, b: string, forceCaseSensitive = false): boolean {
    return !forceCaseSensitive && this.insensitive()
      ? a.trim().toLowerCase() === b.trim().toLowerCase()
      : a.trim() === b.trim();
  }
  all(): Pair[] {
    return [...this.items];
  }
  each(fn: (item: Pair, index: number) => void): void {
    this.items.forEach(fn);
  }
  forEach(fn: (item: Pair, index: number) => void): void {
    this.items.forEach(fn);
  }
  eachParent(): void {}
  map<T>(fn: (item: Pair, index: number) => T): T[] {
    return this.items.map(fn);
  }
  filter(fn: (item: Pair, index: number) => boolean): Pair[] {
    return this.items.filter(fn);
  }
  find(fn: (item: Pair, index: number) => boolean): Pair | undefined {
    return this.items.find(fn);
  }
  reduce<T>(fn: (acc: T, item: Pair, index: number) => T, initial: T): T {
    return this.items.reduce(fn, initial);
  }
  count(): number {
    return this.items.length;
  }
  idx(index: number): Pair | undefined {
    return this.items[index];
  }
  indexOf(target: unknown): number {
    if (typeof target === 'string') {
      for (let index = this.items.length - 1; index >= 0; index--) {
        if (this.same(target, this.items[index].key)) return index;
      }
      return -1;
    }
    return this.items.indexOf(target as Pair);
  }
  private parse(input: unknown): { key: string; value: string; disabled: boolean; meta: PairMeta } | null {
    if (typeof input === 'string') {
      if (this.kind === 'header') {
        const colon = input.indexOf(':');
        if (colon <= 0) return null;
        return { key: input.slice(0, colon).trim(), value: input.slice(colon + 1).trim(), disabled: false, meta: {} };
      }
      const equals = input.indexOf('=');
      if (equals < 0) return null;
      return {
        key: decodePart(input.slice(0, equals).trim()),
        value: decodePart(input.slice(equals + 1).trim()),
        disabled: false,
        meta: {},
      };
    }
    if (!input || typeof input !== 'object') return null;
    const map = input as Record<string, unknown>;
    const key = String(map['key'] ?? map['name'] ?? '').trim();
    if (!key) return null;
    const meta: PairMeta = {};
    if (typeof map['id'] === 'string') meta.id = map['id'];
    if (typeof map['dataType'] === 'string') meta.dataType = map['dataType'];
    if (map['type'] === 'file') {
      meta.isFile = true;
      meta.src = typeof map['src'] === 'string' ? map['src'] : '';
      meta.original = false;
    }
    if (typeof map['contentType'] === 'string') meta.contentType = map['contentType'];
    return {
      key,
      value: map['value'] == null ? '' : String(map['value']),
      disabled: map['disabled'] === true,
      meta,
    };
  }
  add(input: unknown): Pair | undefined {
    const parsed = this.parse(input);
    if (!parsed) return undefined;
    const item = createPair(parsed.key, parsed.value, parsed.disabled, parsed.meta);
    this.items.push(item);
    return item;
  }
  upsert(input: unknown, caseSensitive = false): boolean {
    const parsed = this.parse(input);
    if (!parsed) return false;
    const found = this.items.find((item) => this.same(parsed.key, item.key, caseSensitive));
    if (found) {
      found.value = parsed.value;
      return false;
    }
    this.items.push(createPair(parsed.key, parsed.value, parsed.disabled, parsed.meta));
    return true;
  }
  remove(target: unknown, options?: { ignoreCase?: boolean }): void {
    if (typeof target === 'function') {
      this.items = this.items.filter((item, index) => !(target as (item: Pair, index: number) => boolean)(item, index));
      return;
    }
    if (target && typeof target === 'object' && 'key' in (target as Record<string, unknown>)) {
      this.items = this.items.filter((item) => item !== target);
      return;
    }
    const name = String(target ?? '');
    if (this.kind === 'query' || this.kind === 'urlencoded') {
      for (let index = this.items.length - 1; index >= 0; index--) {
        if (this.items[index].key === name) {
          this.items.splice(index, 1);
          break;
        }
      }
      return;
    }
    const ignoreCase = options?.ignoreCase === true || this.insensitive();
    this.items = this.items.filter((item) =>
      ignoreCase ? item.key.trim().toLowerCase() !== name.trim().toLowerCase() : item.key.trim() !== name.trim(),
    );
  }
  clear(): void {
    this.items = [];
  }
  get(name: unknown): string | undefined {
    const key = String(name ?? '');
    return this.items.find((item) => this.same(key, item.key))?.value;
  }
  one(name: unknown): Pair | undefined {
    const key = String(name ?? '');
    for (let index = this.items.length - 1; index >= 0; index--) {
      if (this.same(key, this.items[index].key)) return this.items[index];
    }
    return undefined;
  }
  has(name: unknown, value?: unknown): boolean {
    if (name && typeof name === 'object') return this.items.includes(name as Pair);
    const key = String(name ?? '');
    return this.items.some(
      (item) => this.same(key, item.key) && (value === undefined || item.value === String(value)),
    );
  }
  toObject(arg1?: unknown, arg2?: unknown, arg3?: unknown): Record<string, unknown> {
    const caseSensitive = this.kind === 'query' ? arg2 === true : arg1 === true;
    const excludeDisabled = this.kind === 'query' ? arg1 === true : arg2 === true;
    const out: Record<string, unknown> = {};
    for (const item of this.items) {
      if (excludeDisabled && item.disabled) continue;
      const key = caseSensitive ? item.key : item.key.toLowerCase();
      if (key in out) {
        const existing = out[key];
        out[key] = Array.isArray(existing) ? [...existing, item.value] : [existing, item.value];
      } else out[key] = item.value;
    }
    void arg3;
    return out;
  }
  insert(input: unknown, before: unknown, after = false): Pair | undefined {
    const parsed = this.parse(input);
    if (!parsed) return undefined;
    const item = createPair(parsed.key, parsed.value, parsed.disabled, parsed.meta);
    const target =
      typeof before === 'string'
        ? before
        : before && typeof before === 'object'
          ? String((before as Record<string, unknown>)['key'] ?? '')
          : '';
    const index = this.items.findIndex((entry) => this.same(target, entry.key));
    if (index < 0) this.items.push(item);
    else this.items.splice(after ? index + 1 : index, 0, item);
    return item;
  }
  insertAfter(input: unknown, after: unknown): Pair | undefined {
    return this.insert(input, after, true);
  }
  prepend(input: unknown): Pair | undefined {
    const parsed = this.parse(input);
    if (!parsed) return undefined;
    const item = createPair(parsed.key, parsed.value, parsed.disabled, parsed.meta);
    this.items.unshift(item);
    return item;
  }
  append(input: unknown): Pair | undefined {
    return this.add(input);
  }
  populate(input: unknown): void {
    if (typeof input === 'string') {
      for (const line of input.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (this.kind === 'header') this.add(trimmed);
        else if (trimmed.includes('&')) for (const part of trimmed.split('&')) this.add(part);
        else this.add(trimmed);
      }
      return;
    }
    if (Array.isArray(input)) for (const entry of input) this.add(entry);
  }
  repopulate(input: unknown): void {
    this.clear();
    this.populate(input);
  }
  assimilate(input: unknown, prune = false): void {
    const keys = new Set<string>();
    const entries = input instanceof PairList
      ? input.all().map((item) => ({ key: item.key, value: item.value, disabled: item.disabled }))
      : input;
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        const parsed = this.parse(entry);
        if (!parsed) continue;
        keys.add(parsed.key.toLowerCase());
        this.upsert(entry);
      }
    } else if (entries && typeof entries === 'object') {
      for (const [key, value] of Object.entries(entries as Record<string, unknown>)) {
        keys.add(key.toLowerCase());
        this.upsert({ key, value });
      }
    }
    if (prune) this.items = this.items.filter((item) => keys.has(item.key.toLowerCase()));
  }
  toString(): string {
    const enabled = this.items.filter((item) => !item.disabled);
    if (this.kind === 'header') return enabled.map((item) => `${item.key}: ${item.value}\r\n`).join('');
    return enabled.map((item) => `${encodePart(item.key)}=${encodePart(item.value)}`).join('&');
  }
  contentSize(): number {
    return this.toString().length;
  }
  toJSON(): Record<string, unknown>[] {
    return this.items.map((item) => {
      const out: Record<string, unknown> = { key: item.key, value: item.value };
      if (item.disabled) out['disabled'] = true;
      return out;
    });
  }
}

function listFacade(list: PairList): PairList {
  return new Proxy(list, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && !(prop in target)) {
        const value = target.get(prop);
        if (value !== undefined) return value;
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    has(target, prop) {
      if (prop in target) return true;
      return typeof prop === 'string' && target.has(prop);
    },
  });
}

// ---------------------------------------------------------------------------
// URL wrapper
// ---------------------------------------------------------------------------

interface UrlParts {
  protocol: string;
  auth?: { user: string; password: string };
  host: string[];
  port: string;
  path: string[];
  hash: string;
}

function parseUrl(raw: string): UrlParts {
  const match =
    /^(?:([A-Za-z][A-Za-z0-9+.-]*):)?(?:\/\/(?:([^/?#]*)@)?(\[[^\]]+\]|[^/?#:]*)(?::(\d+))?)?([^?#]*)?(?:\?([^#]*))?(?:#(.*))?$/.exec(
      raw,
    );
  let auth: UrlParts['auth'];
  if (match?.[2]) {
    const parts = match[2].split(':');
    auth = { user: decodePart(parts[0] ?? ''), password: decodePart(parts.slice(1).join(':')) };
  }
  const rawPath = match?.[5] ?? '';
  const path = rawPath.split('/').filter((part, index, arr) => part !== '' || (index > 0 && index < arr.length - 1));
  return {
    protocol: (match?.[1] ?? '').toLowerCase(),
    auth,
    host: match?.[3] ? match[3].split('.') : [],
    port: match?.[4] ?? '',
    path: path.filter((part) => part !== ''),
    hash: match?.[7] ?? '',
  };
}

class ScriptUrl {
  private parts: UrlParts;
  readonly queryList: PairList;
  readonly query: PairList;
  readonly variables: PairList;

  constructor(rawUrl: string, params: { key: string; value: string; disabled?: boolean; meta?: PairMeta }[]) {
    const base = rawUrl.split('#')[0].split('?')[0];
    const inlineRaw =
      rawUrl.includes('?') ? rawUrl.slice(rawUrl.indexOf('?') + 1).split('#')[0] : '';
    if (params.length > 0) {
      this.parts = parseUrl(base);
      this.queryList = new PairList(params, 'query');
    } else {
      this.parts = parseUrl(base);
      this.queryList = new PairList(parseQuery(inlineRaw), 'query');
    }
    if (rawUrl.includes('#')) this.parts.hash = rawUrl.slice(rawUrl.indexOf('#') + 1);
    this.query = listFacade(this.queryList);
    this.variables = listFacade(
      new PairList(
        this.parts.path
          .filter((segment) => segment.startsWith(':'))
          .map((segment) => ({ key: segment.slice(1), value: '', disabled: false })),
        'variable',
      ),
    );
  }
  get protocol(): string { return this.parts.protocol; }
  set protocol(value: string) { this.parts.protocol = String(value ?? '').replace(/:$/, ''); }
  get host(): string[] { return this.parts.host; }
  set host(value: string[]) { this.parts.host = Array.isArray(value) ? value.map(String) : String(value).split('.'); }
  get port(): string { return this.parts.port; }
  set port(value: string | number) { this.parts.port = value == null ? '' : String(value); }
  get path(): string[] { return this.parts.path; }
  set path(value: string[]) { this.parts.path = Array.isArray(value) ? value.map(String) : []; }
  get hash(): string { return this.parts.hash; }
  set hash(value: string) { this.parts.hash = String(value ?? '').replace(/^#/, ''); }
  get auth(): UrlParts['auth'] { return this.parts.auth; }
  set auth(value: UrlParts['auth']) { this.parts.auth = value ?? undefined; }

  getHost(): string { return this.parts.host.join('.'); }
  getPath(keepVariables = false): string {
    const path = keepVariables ? this.parts.path : this.parts.path.filter((part) => !part.startsWith(':'));
    return `/${path.join('/')}`;
  }
  getQueryString(): string { return this.queryList.toString(); }
  getPathWithQuery(): string {
    const query = this.getQueryString();
    return `${this.getPath()}${query ? `?${query}` : ''}`;
  }
  getRemote(fullPort = false): string {
    const host = this.getHost();
    if (this.parts.port) return `${host}:${this.parts.port}`;
    return fullPort ? `${host}:${this.parts.protocol === 'https' ? '443' : '80'}` : host;
  }
  getOAuth1BaseUrl(): string {
    const protocol = (this.parts.protocol || 'http').toLowerCase();
    const defaultPort = protocol === 'https' ? '443' : '80';
    const port = this.parts.port && this.parts.port !== defaultPort ? `:${this.parts.port}` : '';
    return `${protocol}://${this.getHost().toLowerCase()}${port}${this.getPath()}`;
  }
  toString(addProtocol = false): string {
    const protocol = this.parts.protocol || (addProtocol ? 'http' : '');
    const scheme = protocol ? `${protocol}:` : '';
    const host = this.getHost();
    const auth = this.parts.auth
      ? `${encodePart(this.parts.auth.user)}${this.parts.auth.password ? `:${encodePart(this.parts.auth.password)}` : ''}@`
      : '';
    const port = this.parts.port ? `:${this.parts.port}` : '';
    const path = this.getPath();
    const query = this.getQueryString();
    const hash = this.parts.hash ? `#${this.parts.hash}` : '';
    const authority = host ? `//${auth}${host}${port}` : '';
    const pathPart = host && path === '/' && this.parts.path.length === 0 ? '' : path;
    return `${scheme}${authority}${pathPart}${query ? `?${query}` : ''}${hash}`;
  }
  valueOf(): string { return this.toString(); }
  toJSON(): Record<string, unknown> {
    return {
      protocol: this.parts.protocol,
      host: [...this.parts.host],
      port: this.parts.port,
      path: [...this.parts.path],
      hash: this.parts.hash,
      query: this.queryList.toJSON(),
    };
  }
  getRaw(): never { throw new Error('getRaw() is not supported; use toString().'); }
  update(input: unknown): this {
    if (typeof input === 'string') {
      if (input.includes('?')) {
        const rawQuery = input.slice(input.indexOf('?') + 1).split('#')[0];
        this.queryList.repopulate(parseQuery(rawQuery));
      }
      this.parts = parseUrl(input);
      return this;
    }
    if (input && typeof input === 'object') {
      const map = input as Record<string, unknown>;
      if (typeof map['protocol'] === 'string') this.protocol = map['protocol'];
      if (Array.isArray(map['host'])) this.host = map['host'].map(String);
      else if (typeof map['host'] === 'string') this.host = map['host'].split('.');
      if (map['port'] != null) this.port = String(map['port']);
      if (Array.isArray(map['path'])) this.path = map['path'].map(String);
      else if (typeof map['path'] === 'string') this.path = map['path'].split('/').filter(Boolean);
      if (typeof map['hash'] === 'string') this.hash = map['hash'];
      if (map['query'] != null) this.queryList.repopulate(map['query']);
    }
    return this;
  }
  addQueryParams(params: unknown): this {
    const add = (value: unknown): void => {
      if (Array.isArray(value)) {
        value.forEach(add);
        return;
      }
      if (typeof value === 'string') {
        for (const part of value.split('&')) if (part) this.queryList.add(part);
        return;
      }
      if (value && typeof value === 'object') {
        const map = value as Record<string, unknown>;
        if ('key' in map) this.queryList.add(value);
        else for (const [key, val] of Object.entries(map)) this.queryList.add({ key, value: val });
      }
    };
    add(params);
    return this;
  }
  removeQueryParams(params: unknown): this {
    const remove = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(remove);
      else if (typeof value === 'string') this.queryList.remove(value);
      else if (value && typeof value === 'object' && 'key' in (value as Record<string, unknown>)) {
        this.queryList.remove(String((value as Record<string, unknown>)['key']));
      }
    };
    remove(params);
    return this;
  }
}

// ---------------------------------------------------------------------------
// Request body wrapper
// ---------------------------------------------------------------------------

class ScriptBody {
  mode: string;
  raw?: string;
  urlencoded?: PairList;
  formdata?: PairList;
  graphql?: { query: string; variables: unknown; operationName?: string };
  options: Record<string, unknown> = {};
  disabled = false;
  private readonly original: RequestBodyModel;
  private readonly log: (level: ApiScriptLogLevel, message: string) => void;
  private touched = false;

  constructor(body: RequestBodyModel, log: (level: ApiScriptLogLevel, message: string) => void) {
    this.original = body;
    this.log = log;
    if (body.mode === 'none') {
      this.mode = 'none';
    } else if (body.mode === 'raw' || body.mode === 'json') {
      this.mode = 'raw';
      this.raw = body.text;
      this.options = {
        raw: {
          language: body.mode === 'json' || body.rawType === 'json' ? 'json' : body.rawType || 'text',
        },
      };
    } else if (body.mode === 'base64') {
      this.mode = 'base64';
      this.raw = body.base64;
    } else if (body.mode === 'graphql') {
      let variables: unknown = {};
      try {
        variables = body.graphqlVariables.trim() ? JSON.parse(body.graphqlVariables) : {};
      } catch {
        variables = {};
      }
      this.mode = 'graphql';
      this.graphql = {
        query: body.text,
        variables,
        ...(body.operationName ? { operationName: body.operationName } : {}),
      };
    } else if (body.mode === 'multipart') {
      this.mode = 'formdata';
      this.formdata = listFacade(
        new PairList(
          body.multipart.map((field) => ({
            key: field.name,
            value: field.isFile ? '' : field.value,
            disabled: !field.enabled,
            meta: {
              id: field.id,
              contentType: field.contentType || undefined,
              filename: field.filename || undefined,
              isFile: field.isFile,
              src: field.path,
              original: true,
            },
          })),
          'formdata',
        ),
      );
    } else {
      this.mode = 'raw';
      this.raw = body.text;
    }
  }
  private parsePairs(input: unknown, kind: 'urlencoded' | 'formdata'): PairList {
    if (input instanceof PairList) return input;
    if (typeof input === 'string') {
      return new PairList(kind === 'urlencoded' ? parseQuery(input) : [], kind);
    }
    if (!Array.isArray(input)) return new PairList([], kind);
    const rows: { key: string; value: string; disabled?: boolean; meta?: PairMeta }[] = [];
    for (const entry of input) {
      if (typeof entry === 'string') {
        const equals = entry.indexOf('=');
        if (equals >= 0) {
          rows.push({ key: decodePart(entry.slice(0, equals)), value: decodePart(entry.slice(equals + 1)) });
        }
        continue;
      }
      const map = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
      const key = String(map['key'] ?? map['name'] ?? '');
      if (!key) continue;
      const isFile = kind === 'formdata' && map['type'] === 'file';
      rows.push({
        key,
        value: isFile ? '' : String(map['value'] ?? ''),
        disabled: map['disabled'] === true,
        meta: {
          id: typeof map['id'] === 'string' ? map['id'] : undefined,
          contentType: typeof map['contentType'] === 'string' ? map['contentType'] : undefined,
          isFile,
          src: isFile ? String(map['src'] ?? '') : undefined,
          original: false,
        },
      });
    }
    return new PairList(rows, kind);
  }
  update(value: unknown): this {
    this.touched = true;
    if (value === null || value === undefined) {
      this.mode = 'none';
      this.raw = '';
      this.urlencoded = undefined;
      this.formdata = undefined;
      this.graphql = undefined;
      return this;
    }
    if (typeof value === 'string') {
      this.mode = 'raw';
      this.raw = value;
      this.urlencoded = undefined;
      this.formdata = undefined;
      this.graphql = undefined;
      return this;
    }
    if (typeof value !== 'object') return this;
    const input = value as Record<string, unknown>;
    const mode = input['mode'] == null ? this.mode : String(input['mode']).toLowerCase();
    if (mode === 'file') {
      this.log('warn', 'Scripts cannot choose local files for the request body.');
      return this;
    }
    if (mode === 'none') return this.update(null);
    if (mode === 'raw') {
      this.mode = 'raw';
      if (input['raw'] != null) this.raw = String(input['raw']);
      if (input['options'] && typeof input['options'] === 'object') {
        this.options = { ...this.options, ...(input['options'] as Record<string, unknown>) };
      }
      this.urlencoded = undefined;
      this.formdata = undefined;
      this.graphql = undefined;
      return this;
    }
    if (mode === 'urlencoded') {
      this.mode = 'urlencoded';
      this.urlencoded = listFacade(this.parsePairs(input['urlencoded'], 'urlencoded'));
      this.raw = undefined;
      this.formdata = undefined;
      this.graphql = undefined;
      return this;
    }
    if (mode === 'formdata') {
      this.mode = 'formdata';
      this.formdata = listFacade(this.parsePairs(input['formdata'], 'formdata'));
      this.raw = undefined;
      this.urlencoded = undefined;
      this.graphql = undefined;
      return this;
    }
    if (mode === 'graphql') {
      this.mode = 'graphql';
      const graphql = input['graphql'];
      if (typeof graphql === 'string') this.graphql = { query: graphql, variables: {} };
      else if (graphql && typeof graphql === 'object') {
        const map = graphql as Record<string, unknown>;
        this.graphql = {
          query: String(map['query'] ?? ''),
          variables: map['variables'] ?? {},
          ...(typeof map['operationName'] === 'string' ? { operationName: map['operationName'] } : {}),
        };
      } else if (!this.graphql) this.graphql = { query: '', variables: {} };
      this.raw = undefined;
      this.urlencoded = undefined;
      this.formdata = undefined;
      return this;
    }
    this.log('warn', `Unsupported request body mode "${mode}".`);
    return this;
  }
  toString(): string {
    if (this.mode === 'none') return '';
    if (this.mode === 'raw' || this.mode === 'base64') return this.raw ?? '';
    if (this.mode === 'urlencoded') return this.urlencoded?.toString() ?? '';
    if (this.mode === 'formdata') {
      return (
        this.formdata
          ?.all()
          .filter((item) => !item.disabled && item.type !== 'file')
          .map((item) => `${item.key}=${item.value}`)
          .join('&') ?? ''
      );
    }
    return this.graphql?.query ?? '';
  }
  valueOf(): string { return this.toString(); }
  toJSON(): Record<string, unknown> {
    if (this.mode === 'none') return { mode: 'none' };
    if (this.mode === 'raw' || this.mode === 'base64') return { mode: this.mode, raw: this.raw ?? '', options: this.options };
    if (this.mode === 'urlencoded') return { mode: 'urlencoded', urlencoded: this.urlencoded?.toJSON() ?? [] };
    if (this.mode === 'formdata') return { mode: 'formdata', formdata: this.formdata?.toJSON() ?? [] };
    return { mode: 'graphql', graphql: this.graphql };
  }
  toModel(): { body: RequestBodyModel; addFormContentType: boolean } {
    const base: RequestBodyModel = {
      ...this.original,
      multipart: [],
      graphqlVariables: '',
      persistedQueryId: this.original.persistedQueryId,
      operationName: this.original.operationName,
    };
    if (!this.touched && this.original.mode === 'base64') return { body: { ...this.original }, addFormContentType: false };
    if (this.mode === 'none') return { body: { ...base, mode: 'none', text: '', base64: '' }, addFormContentType: false };
    if (this.mode === 'base64') return { body: { ...base, mode: 'base64', text: '', base64: this.raw ?? '' }, addFormContentType: false };
    if (this.mode === 'urlencoded') {
      return { body: { ...base, mode: 'raw', rawType: 'text', text: this.urlencoded?.toString() ?? '', base64: '' }, addFormContentType: true };
    }
    if (this.mode === 'formdata') {
      const fields: MultipartFieldModel[] = [];
      for (const item of this.formdata?.all() ?? []) {
        if (!item.key) continue;
        const meta = PAIR_META.get(item) ?? {};
        if (item.type === 'file' || meta.isFile) {
          const path = meta.original ? meta.src ?? '' : '';
          if (!path) {
            if (!meta.original) this.log('warn', `Script-added file field "${item.key}" was not sent.`);
            continue;
          }
          fields.push({
            id: meta.id ?? newId('mp'),
            name: item.key,
            value: '',
            path,
            filename: meta.filename ?? '',
            contentType: meta.contentType ?? item.contentType ?? '',
            isFile: true,
            enabled: !item.disabled,
          });
        } else {
          fields.push({
            id: meta.id ?? newId('mp'),
            name: item.key,
            value: item.value,
            path: '',
            filename: '',
            contentType: meta.contentType ?? item.contentType ?? '',
            isFile: false,
            enabled: !item.disabled,
          });
        }
      }
      return { body: { ...base, mode: 'multipart', multipart: fields }, addFormContentType: false };
    }
    if (this.mode === 'graphql') {
      return {
        body: {
          ...base,
          mode: 'graphql',
          text: this.graphql?.query ?? '',
          graphqlVariables: JSON.stringify(this.graphql?.variables ?? {}, null, 2),
          operationName: this.graphql?.operationName ?? this.original.operationName,
        },
        addFormContentType: false,
      };
    }
    const rawOptions = (this.options['raw'] as Record<string, unknown> | undefined) ?? {};
    const rawType = normalizeRawBodyType(typeof rawOptions['language'] === 'string' ? rawOptions['language'] : 'text');
    return {
      body: {
        ...base,
        mode: rawType === 'json' ? 'json' : 'raw',
        rawType,
        text: this.raw ?? '',
        base64: '',
      },
      addFormContentType: false,
    };
  }
}

// ---------------------------------------------------------------------------
// Request auth wrapper
// ---------------------------------------------------------------------------

class ScriptAuthState {
  type = 'noauth';
  private lists = new Map<string, PairList>();
  private readonly original: ApiAuthModel;

  constructor(original: ApiAuthModel) {
    this.original = { ...original };
    if (original.type === 'inherit' || original.type === 'session') {
      this.type = 'inherit';
      return;
    }
    const type =
      original.type === 'jwtBearer' ? 'jwt'
      : original.type === 'awsSignature' ? 'awsv4'
      : original.type === 'akamaiEdgeGrid' ? 'edgegrid'
      : original.type === 'none' ? 'noauth'
      : original.type;
    this.type = type;
    const set = (scope: string, entries: [string, string][]) => {
      this.lists.set(
        scope,
        new PairList(entries.map(([key, value]) => ({ key, value, disabled: false })), 'variable'),
      );
    };
    switch (type) {
      case 'bearer': set('bearer', [['token', original.token]]); break;
      case 'basic': set('basic', [['username', original.username], ['password', original.password]]); break;
      case 'apikey':
        set('apikey', [
          ['key', original.apiKeyName],
          ['value', original.apiKeyValue],
          ['in', original.apiKeyInHeader ? 'header' : 'query'],
        ]);
        break;
      case 'oauth2':
        set('oauth2', [
          ['accessToken', original.token],
          ['tokenUrl', original.oauthTokenUrl],
          ['authUrl', original.oauthAuthorizationUrl],
          ['callbackUrl', original.oauthCallbackUrl],
          ['clientId', original.oauthClientId],
          ['clientSecret', original.oauthClientSecret],
          ['scope', original.oauthScope],
          ['refreshToken', original.oauthRefreshToken],
          ['headerPrefix', original.oauthHeaderPrefix],
          ['state', original.oauthState],
        ]);
        break;
      case 'oauth1':
        set('oauth1', [
          ['consumerKey', original.oauth1ConsumerKey],
          ['consumerSecret', original.oauth1ConsumerSecret],
          ['accessToken', original.oauth1Token],
          ['tokenSecret', original.oauth1TokenSecret],
          ['signatureMethod', original.oauth1SignatureMethod],
          ['realm', original.oauth1Realm],
          ['privateKey', original.oauth1PrivateKey],
          ['addTo', original.oauth1AddTo],
        ]);
        break;
      case 'jwt':
        set('jwt', [
          ['algorithm', original.jwtAlgorithm],
          ['secret', original.jwtSecret],
          ['secretBase64', original.jwtSecretBase64 ? 'true' : 'false'],
          ['payload', original.jwtPayload],
          ['headers', original.jwtHeaders],
          ['addTo', original.jwtAddTo],
          ['headerName', original.jwtHeaderName],
          ['prefix', original.jwtPrefix],
          ['queryParam', original.jwtQueryParam],
        ]);
        break;
      case 'digest':
        set('digest', [
          ['username', original.username],
          ['password', original.password],
          ['algorithm', original.digestAlgorithm],
          ['qop', original.digestQop],
        ]);
        break;
      case 'hawk':
        set('hawk', [
          ['authId', original.hawkAuthId],
          ['authKey', original.hawkAuthKey],
          ['algorithm', original.hawkAlgorithm],
          ['user', original.hawkUser],
          ['nonce', original.hawkNonce],
          ['timestamp', original.hawkTimestamp],
          ['ext', original.hawkExt],
          ['app', original.hawkApp],
          ['dlg', original.hawkDlg],
          ['includePayloadHash', original.hawkIncludePayloadHash ? 'true' : 'false'],
        ]);
        break;
      case 'awsv4':
        set('awsv4', [
          ['accessKeyId', original.awsAccessKey],
          ['secretAccessKey', original.awsSecretKey],
          ['sessionToken', original.awsSessionToken],
          ['region', original.awsRegion],
          ['service', original.awsService],
          ['profileName', original.awsProfile],
          ['attachment', original.awsAttachment],
          ['expirySeconds', original.awsExpiry],
        ]);
        break;
      case 'ntlm':
        set('ntlm', [
          ['username', original.username],
          ['password', original.password],
          ['domain', original.ntlmDomain],
          ['workstation', original.ntlmWorkstation],
        ]);
        break;
      default:
        break;
    }
  }
  private list(type: string): PairList {
    let list = this.lists.get(type);
    if (!list) {
      list = new PairList([], 'variable');
      this.lists.set(type, list);
    }
    return list;
  }
  use(typeInput: unknown, options?: unknown): void {
    if (typeInput == null || typeInput === 'inherit') {
      this.type = 'inherit';
      return;
    }
    if (typeof typeInput === 'object') {
      const map = typeInput as Record<string, unknown>;
      const type = String(map['type'] ?? '');
      const rest = { ...map };
      delete rest['type'];
      this.use(type, Object.keys(rest).length ? rest : options);
      return;
    }
    const type = String(typeInput).toLowerCase();
    this.type = type === 'none' ? 'noauth' : type;
    if (options !== undefined && this.type !== 'noauth' && this.type !== 'inherit') {
      this.update(options, this.type, true);
    }
  }
  update(options: unknown, type?: string, replace = false): void {
    const target = type ?? this.type;
    if (!target || target === 'noauth' || target === 'inherit') return;
    const list = this.list(target);
    if (replace) list.clear();
    if (Array.isArray(options)) {
      for (const entry of options) list.upsert(entry);
      return;
    }
    if (options && typeof options === 'object') {
      for (const [key, value] of Object.entries(options as Record<string, unknown>)) {
        list.upsert({ key, value: value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value) });
      }
    }
  }
  clear(type?: string): void {
    if (type && type !== this.type) this.lists.delete(type);
    else this.list(this.type).clear();
  }
  parameters(): PairList {
    return listFacade(this.list(this.type));
  }
  toJSON(): Record<string, unknown> {
    const out: Record<string, unknown> = { type: this.type };
    for (const [type, list] of this.lists.entries()) {
      if (type === this.type || list.count() > 0) out[type] = list.toJSON();
    }
    return out;
  }
  toModel(): ApiAuthModel {
    if (this.type === 'inherit') return { ...this.original, type: 'inherit' };
    if (this.type === 'noauth') return { ...this.original, type: 'none' };
    const values: Record<string, string> = {};
    for (const item of this.lists.get(this.type)?.all() ?? []) values[item.key] = item.value;
    const next = { ...this.original } as ApiAuthModel;
    const bool = (value: string | undefined, fallback: boolean) =>
      value === undefined ? fallback : value === 'true' || value === '1';
    switch (this.type) {
      case 'bearer':
        return { ...next, type: 'bearer', token: values['token'] ?? '' };
      case 'basic':
        return { ...next, type: 'basic', username: values['username'] ?? '', password: values['password'] ?? '' };
      case 'apikey':
        return {
          ...next,
          type: 'apikey',
          apiKeyName: values['key'] ?? values['name'] ?? '',
          apiKeyValue: values['value'] ?? '',
          apiKeyInHeader: (values['in'] ?? 'header').toLowerCase() !== 'query',
        };
      case 'oauth2': {
        const token = values['accessToken'] ?? values['token'] ?? next.token;
        return {
          ...next,
          type: 'oauth2',
          token,
          oauthGrant: token ? 'manual' : next.oauthGrant,
          oauthTokenUrl: values['tokenUrl'] ?? next.oauthTokenUrl,
          oauthAuthorizationUrl: values['authUrl'] ?? next.oauthAuthorizationUrl,
          oauthCallbackUrl: values['callbackUrl'] ?? next.oauthCallbackUrl,
          oauthClientId: values['clientId'] ?? next.oauthClientId,
          oauthClientSecret: values['clientSecret'] ?? next.oauthClientSecret,
          oauthScope: values['scope'] ?? next.oauthScope,
          oauthRefreshToken: values['refreshToken'] ?? next.oauthRefreshToken,
          oauthHeaderPrefix: values['headerPrefix'] ?? next.oauthHeaderPrefix,
          oauthState: values['state'] ?? next.oauthState,
        };
      }
      case 'oauth1':
        return {
          ...next,
          type: 'oauth1',
          oauth1ConsumerKey: values['consumerKey'] ?? next.oauth1ConsumerKey,
          oauth1ConsumerSecret: values['consumerSecret'] ?? next.oauth1ConsumerSecret,
          oauth1Token: values['accessToken'] ?? values['token'] ?? next.oauth1Token,
          oauth1TokenSecret: values['tokenSecret'] ?? next.oauth1TokenSecret,
          oauth1SignatureMethod: values['signatureMethod'] ?? next.oauth1SignatureMethod,
          oauth1Realm: values['realm'] ?? next.oauth1Realm,
          oauth1PrivateKey: values['privateKey'] ?? next.oauth1PrivateKey,
          oauth1AddTo: values['addTo'] === 'body' ? 'body' : 'header',
        };
      case 'jwt':
        return {
          ...next,
          type: 'jwtBearer',
          jwtAlgorithm: values['algorithm'] ?? next.jwtAlgorithm,
          jwtSecret: values['secret'] ?? values['signingKey'] ?? next.jwtSecret,
          jwtSecretBase64: bool(values['secretBase64'], next.jwtSecretBase64),
          jwtPayload: values['payload'] ?? next.jwtPayload,
          jwtHeaders: values['headers'] ?? next.jwtHeaders,
          jwtAddTo: values['addTo'] === 'query' ? 'query' : 'header',
          jwtHeaderName: values['headerName'] ?? next.jwtHeaderName,
          jwtPrefix: values['prefix'] ?? next.jwtPrefix,
          jwtQueryParam: values['queryParam'] ?? next.jwtQueryParam,
        };
      case 'digest':
        return {
          ...next,
          type: 'digest',
          username: values['username'] ?? next.username,
          password: values['password'] ?? next.password,
          digestAlgorithm: values['algorithm'] ?? next.digestAlgorithm,
          digestQop: values['qop'] === 'auth-int' ? 'auth-int' : 'auth',
        };
      case 'hawk':
        return {
          ...next,
          type: 'hawk',
          hawkAuthId: values['authId'] ?? next.hawkAuthId,
          hawkAuthKey: values['authKey'] ?? next.hawkAuthKey,
          hawkAlgorithm: values['algorithm'] === 'sha1' ? 'sha1' : 'sha256',
          hawkUser: values['user'] ?? next.hawkUser,
          hawkNonce: values['nonce'] ?? next.hawkNonce,
          hawkTimestamp: values['timestamp'] ?? next.hawkTimestamp,
          hawkExt: values['ext'] ?? next.hawkExt,
          hawkApp: values['app'] ?? next.hawkApp,
          hawkDlg: values['dlg'] ?? next.hawkDlg,
          hawkIncludePayloadHash: bool(values['includePayloadHash'], next.hawkIncludePayloadHash),
        };
      case 'awsv4':
        return {
          ...next,
          type: 'awsSignature',
          awsAccessKey: values['accessKeyId'] ?? values['accessKey'] ?? next.awsAccessKey,
          awsSecretKey: values['secretAccessKey'] ?? values['secretKey'] ?? next.awsSecretKey,
          awsSessionToken: values['sessionToken'] ?? next.awsSessionToken,
          awsRegion: values['region'] ?? next.awsRegion,
          awsService: values['service'] ?? next.awsService,
          awsProfile: values['profileName'] ?? next.awsProfile,
          awsAttachment: values['attachment'] === 'presigned' || values['attachment'] === 'presigned_url' ? 'presigned' : 'header',
          awsExpiry: values['expirySeconds'] ?? next.awsExpiry,
        };
      case 'ntlm':
        return {
          ...next,
          type: 'ntlm',
          username: values['username'] ?? next.username,
          password: values['password'] ?? next.password,
          ntlmDomain: values['domain'] ?? next.ntlmDomain,
          ntlmWorkstation: values['workstation'] ?? next.ntlmWorkstation,
        };
      default:
        return next;
    }
  }
  facade(): Record<string, unknown> {
    const state = this;
    const target: Record<string, unknown> = {};
    for (const type of ['bearer', 'basic', 'apikey', 'oauth2', 'oauth1', 'jwt', 'digest', 'hawk', 'awsv4', 'ntlm']) {
      Object.defineProperty(target, type, {
        enumerable: true,
        get: () => listFacade(state.list(type)),
      });
    }
    return new Proxy(target, {
      get(t, prop) {
        if (prop === 'type') return state.type;
        if (prop === 'parameters') return () => state.parameters();
        if (prop === 'use') return (type: unknown, options?: unknown) => state.use(type, options);
        if (prop === 'update') return (options: unknown, type?: string) => state.update(options, type);
        if (prop === 'clear') return (type?: string) => state.clear(type);
        if (prop === 'toJSON') return () => state.toJSON();
        if (prop === 'current') return () => {
          throw new Error('rq.request.auth.current() is not supported; use parameters().');
        };
        return Reflect.get(t, prop);
      },
      set(t, prop, value) {
        if (prop === 'type') {
          state.use(value);
          return true;
        }
        return Reflect.set(t, prop, value);
      },
    });
  }
}

// ---------------------------------------------------------------------------
// Request state / facade
// ---------------------------------------------------------------------------

class RequestState {
  readonly model: RequestModel;
  headersList: PairList;
  headers: PairList;
  url: ScriptUrl;
  body: ScriptBody | null;
  authState: ScriptAuthState;
  name: string;
  description: { content: string; type: string } | undefined;
  private readonly log: (level: ApiScriptLogLevel, message: string) => void;
  private facadeCache: Record<string, unknown> | null = null;

  constructor(model: RequestModel, log: (level: ApiScriptLogLevel, message: string) => void) {
    this.model = model;
    this.log = log;
    this.name = model.name;
    this.headersList = new PairList(
      model.headers.map((header) => ({
        key: header.key,
        value: header.value,
        disabled: !header.enabled,
        meta: { id: header.id, dataType: header.dataType, secret: header.secret },
      })),
      'header',
    );
    this.headers = listFacade(this.headersList);
    this.url = new ScriptUrl(
      model.url,
      model.params.map((param) => ({
        key: param.key,
        value: param.value,
        disabled: !param.enabled,
        meta: { id: param.id, dataType: param.dataType, secret: param.secret },
      })),
    );
    this.body = model.body.mode === 'none' ? null : new ScriptBody(model.body, log);
    this.authState = new ScriptAuthState(model.auth);
  }

  get method(): string {
    return this.model.method;
  }
  setMethod(value: unknown): void {
    const method = String(value ?? '').toUpperCase();
    if (!API_METHODS.includes(method)) {
      this.log('warn', `Ignored unsupported request method "${String(value ?? '')}".`);
      return;
    }
    this.model.method = method;
  }
  setUrl(value: unknown): void {
    if (value != null) this.url.update(value);
  }
  setBody(value: unknown): void {
    if (value === null || value === undefined) {
      this.body = null;
      return;
    }
    if (!this.body) {
      this.body = new ScriptBody(
        {
          mode: 'raw',
          rawType: 'text',
          text: '',
          base64: '',
          multipart: [],
          graphqlVariables: '',
          persistedQueryId: '',
          operationName: '',
          graphqlIncremental: false,
          graphqlSubscriptionTransport: 'auto',
          graphqlSseMethod: 'auto',
          grpcMode: 'unary',
          grpcSchemaName: '',
          grpcSchemaText: '',
          grpcMessageName: '',
          grpcMetadata: '',
          grpcCompression: 'identity',
          grpcTransport: 'auto',
          grpcTls: true,
          grpcRootCa: '',
          grpcClientCert: '',
          grpcClientKey: '',
          grpcServerName: '',
          websocketSubprotocols: '',
          websocketMessages: [],
          socketioVersion: 'v4',
          socketioTransport: 'auto',
          socketioReconnect: false,
          socketioReconnectMaxAttempts: 5,
          socketioNamespaces: '/',
          socketioAuth: '',
          socketioEventNamespace: '/',
          socketioEventName: '',
          socketioEventArgs: '[]',
          socketioEvents: [],
          mqttClientId: '',
          mqttUsername: '',
          mqttPassword: '',
          mqttAuthenticationMethod: '',
          mqttAuthenticationData: '',
          mqttKeepalive: 60,
          mqttProtocolVersion: 4,
          mqttCleanSession: true,
          mqttSessionExpiryInterval: 0,
          mqttReceiveMaximum: 65535,
          mqttMaximumPacketSize: 0,
          mqttTopicAliasMaximum: 0,
          mqttWillEnabled: false,
          mqttWillTopic: '',
          mqttWillPayload: '',
          mqttWillPayloadEncoding: 'text',
          mqttWillQos: 0,
          mqttWillRetain: false,
          mqttWillDelayInterval: 0,
          mqttWillMessageExpiryInterval: 0,
          mqttWillContentType: '',
          mqttWillResponseTopic: '',
          mqttWillCorrelationData: '',
          mqttWillUserProperties: [],
          mqttSubscriptions: [],
          mqttPublishTopic: '',
          mqttPublishPayload: '',
          mqttPublishPayloadEncoding: 'text',
          mqttPublishQos: 0,
          mqttPublishRetain: false,
          mqttPublishContentType: '',
          mqttPublishResponseTopic: '',
          mqttPublishCorrelationData: '',
          mqttPublishMessageExpiryInterval: 0,
          mqttPublishTopicAlias: 0,
          mqttPublishPayloadFormatIndicator: false,
          mqttPublishUserProperties: [],
          mqttMessages: [],
        },
        this.log,
      );
    }
    this.body.update(value);
  }
  facade(): Record<string, unknown> {
    if (this.facadeCache) return this.facadeCache;
    const state = this;
    const target: Record<string, unknown> = {};
    const methods: Record<string, (...args: any[]) => unknown> = {
      addHeader: (header: unknown) => state.headersList.add(header),
      upsertHeader: (header: unknown) => state.headersList.upsert(header, true),
      removeHeader: (targetHeader: unknown, options?: { ignoreCase?: boolean }) => {
        state.headersList.remove(targetHeader, { ignoreCase: options?.ignoreCase === true });
      },
      getHeaders: (options?: { ignoreCase?: boolean; enabled?: boolean; sanitizeKeys?: boolean }) => {
        const out: Record<string, unknown> = {};
        for (const item of state.headersList.all()) {
          if (options?.enabled && item.disabled) continue;
          if (options?.sanitizeKeys && !item.key.trim()) continue;
          const key = options?.ignoreCase ? item.key.toLowerCase() : item.key;
          if (key in out) out[key] = Array.isArray(out[key]) ? [...(out[key] as string[]), item.value] : [out[key], item.value];
          else out[key] = item.value;
        }
        return out;
      },
      forEachHeader: (callback: (header: Pair, request: Record<string, unknown>) => void) => {
        state.headersList.all().forEach((header) => callback(header, state.facadeCache!));
      },
      addQueryParams: (params: unknown) => state.url.addQueryParams(params),
      removeQueryParams: (params: unknown) => state.url.removeQueryParams(params),
      update: (definition: Record<string, unknown>) => {
        if (!definition || typeof definition !== 'object') return;
        if (definition['url'] !== undefined) state.setUrl(definition['url']);
        if (definition['method'] !== undefined) state.setMethod(definition['method']);
        if (definition['header'] !== undefined) state.headersList.repopulate(definition['header']);
        if (definition['body'] !== undefined) state.setBody(definition['body']);
        if (definition['auth']) {
          const auth = definition['auth'] as Record<string, unknown>;
          const type = String(auth['type'] ?? '');
          state.authState.use(type, auth[type] ?? auth);
        }
      },
      clone: () => new RequestState(state.toModel(), state.log).facade(),
      size: () => state.body?.toString().length ?? 0,
      toJSON: () => {
        const out: Record<string, unknown> = {
          id: state.model.id,
          name: state.name,
          method: state.method,
          url: state.url.toString(),
          headers: state.headersList.toJSON(),
        };
        if (state.body) out['body'] = state.body.toJSON();
        return out;
      },
    };
    const proxy: Record<string, unknown> = new Proxy(target, {
      get(_t, prop) {
        if (prop === 'then') return undefined;
        if (typeof prop !== 'string') return undefined;
        if (prop === 'id') return state.model.id;
        if (prop === 'name') return state.name;
        if (prop === 'description') {
          if (!state.description) return undefined;
          return {
            content: state.description.content,
            type: state.description.type,
            toString: () => state.description!.content,
            toJSON: () => ({ ...state.description }),
            update: (input: unknown, type?: string) => {
              const map = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
              state.description = {
                content: typeof input === 'string' ? input : String(map['content'] ?? state.description!.content),
                type: typeof input === 'string' ? type ?? state.description!.type : String(map['type'] ?? type ?? state.description!.type),
              };
            },
          };
        }
        if (prop === 'method') return state.method;
        if (prop === 'headers') return state.headers;
        if (prop === 'url') return state.url;
        if (prop === 'body') return state.body ?? undefined;
        if (prop === 'queryParams') {
          const out: Record<string, string> = {};
          for (const item of state.url.queryList.all()) if (!item.disabled) out[item.key] = item.value;
          return out;
        }
        if (prop === 'auth') {
          return state.authState.type === 'inherit' ? undefined : state.authState.facade();
        }
        if (prop === 'authorizeUsing') {
          return (type: unknown, options?: unknown) => state.authState.use(type, options);
        }
        if (prop in methods) return methods[prop];
        return undefined;
      },
      set(_t, prop, value) {
        if (typeof prop !== 'string') return true;
        if (prop === 'method') state.setMethod(value);
        else if (prop === 'url') state.setUrl(value);
        else if (prop === 'body') state.setBody(value);
        else if (prop === 'headers') state.headersList.repopulate(value);
        else if (prop === 'name') state.name = String(value ?? '');
        else if (prop === 'description') {
          const map = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
          state.description = {
            content: typeof value === 'string' ? value : String(map['content'] ?? state.description?.content ?? ''),
            type: String(map['type'] ?? state.description?.type ?? 'text/markdown'),
          };
        } else if (prop === 'auth') {
          if (value == null) state.authState.use('inherit');
          else if (typeof value === 'string') state.authState.use(value);
          else if (typeof value === 'object') {
            const map = value as Record<string, unknown>;
            const type = String(map['type'] ?? '');
            state.authState.use(type, map[type] ?? map);
          }
        }
        return true;
      },
    });
    this.facadeCache = proxy;
    return proxy;
  }
  toModel(): RequestModel {
    const next: RequestModel = {
      ...this.model,
      name: this.model.name,
      method: this.model.method,
      headers: this.headersList.all().map((item) => {
        const meta = PAIR_META.get(item) ?? {};
        return {
          ...(meta.id ? { id: meta.id } : {}),
          key: item.key,
          value: item.value,
          enabled: !item.disabled,
          ...(meta.dataType ? { dataType: meta.dataType as KeyValue['dataType'] } : {}),
          ...(meta.secret ? { secret: true } : {}),
        } as KeyValue;
      }),
      params: this.url.queryList.all().map((item) => {
        const meta = PAIR_META.get(item) ?? {};
        return {
          ...(meta.id ? { id: meta.id } : {}),
          key: item.key,
          value: item.value,
          enabled: !item.disabled,
          ...(meta.dataType ? { dataType: meta.dataType as KeyValue['dataType'] } : {}),
          ...(meta.secret ? { secret: true } : {}),
        } as KeyValue;
      }),
      url: this.url.toString(),
      auth: this.authState.toModel(),
    };
    if (this.body) {
      const built = this.body.toModel();
      next.body = built.body;
      if (
        built.addFormContentType &&
        !next.headers.some((header) => header.enabled && header.key.trim().toLowerCase() === 'content-type')
      ) {
        next.headers = [...next.headers, { key: 'Content-Type', value: 'application/x-www-form-urlencoded', enabled: true }];
      }
    } else {
      next.body = { ...this.model.body, mode: 'none', text: '', base64: '', multipart: [] };
    }
    return next;
  }
}

// ---------------------------------------------------------------------------
// Response wrapper
// ---------------------------------------------------------------------------

interface CookieObject {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  secure: boolean;
  httpOnly: boolean;
  expires?: string;
  toJSON(): Record<string, unknown>;
}

class CookieList {
  constructor(private readonly items: CookieObject[]) {}
  get(name: unknown): string | undefined {
    return this.items.find((item) => item.name === String(name ?? ''))?.value;
  }
  one(name: unknown): CookieObject | undefined {
    return this.items.find((item) => item.name === String(name ?? ''));
  }
  has(name: unknown): boolean {
    return this.items.some((item) => item.name === String(name ?? ''));
  }
  count(): number { return this.items.length; }
  all(): CookieObject[] { return [...this.items]; }
  each(fn: (cookie: CookieObject, index: number) => void): void { this.items.forEach(fn); }
  toObject(): Record<string, string> {
    return Object.fromEntries(this.items.map((item) => [item.name, item.value]));
  }
  toJSON(): CookieObject[] { return this.items; }
}

interface ResponseState {
  id: string;
  code: number;
  statusText: string;
  headers: PairList;
  cookies: CookieList;
  body: string;
  bodyBytes: Uint8Array;
  bodyEncoding: 'utf8' | 'base64';
  responseTime: number;
}

function parseCookies(headers: { name: string; value: string }[]): CookieObject[] {
  const cookies: CookieObject[] = [];
  for (const header of headers) {
    if (header.name.toLowerCase() !== 'set-cookie') continue;
    const parts = header.value.split(';');
    const first = parts.shift() ?? '';
    const equals = first.indexOf('=');
    if (equals <= 0) continue;
    const cookie: CookieObject = {
      name: first.slice(0, equals).trim(),
      value: first.slice(equals + 1).trim(),
      secure: false,
      httpOnly: false,
      toJSON() { return { ...this }; },
    };
    for (const part of parts) {
      const [rawKey, ...rest] = part.trim().split('=');
      const key = rawKey.trim().toLowerCase();
      const value = rest.join('=').trim();
      if (key === 'domain') cookie.domain = value;
      else if (key === 'path') cookie.path = value;
      else if (key === 'expires') cookie.expires = value;
      else if (key === 'secure') cookie.secure = true;
      else if (key === 'httponly') cookie.httpOnly = true;
    }
    cookies.push(cookie);
  }
  return cookies;
}

function bodyIsText(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  return (
    !lower ||
    lower.startsWith('text/') ||
    lower.includes('json') ||
    lower.includes('xml') ||
    lower.includes('javascript') ||
    lower.includes('ecmascript') ||
    lower.includes('x-www-form-urlencoded') ||
    lower.includes('yaml') ||
    lower.includes('graphql')
  );
}

function makeResponseFacade(data: ScriptHttpResponseData): Record<string, unknown> {
  const headers = new PairList(
    data.headers.map((header) => ({ key: header.name, value: header.value, disabled: false })),
    'header',
  );
  const contentType = headers.get('content-type') ?? '';
  const bodyBytes = base64ToBytes(data.bodyBase64 || '');
  const textMode = bodyIsText(contentType);
  const body = textMode ? bytesToUtf8(bodyBytes) : data.bodyBase64 || '';
  const state: ResponseState = {
    id: `res_${Math.random().toString(36).slice(2, 12)}`,
    code: data.status,
    statusText: data.statusText ?? standardStatusText(data.status),
    headers,
    cookies: new CookieList(parseCookies(data.headers)),
    body,
    bodyBytes,
    bodyEncoding: textMode ? 'utf8' : 'base64',
    responseTime: data.durationMs,
  };
  const headersFacade = listFacade(headers);
  const json = (): unknown => {
    let text = bytesToUtf8(state.bodyBytes);
    if (text.startsWith('\uFEFF')) text = text.slice(1);
    return JSON.parse(text);
  };
  const text = (): string => bytesToUtf8(state.bodyBytes);
  const target: Record<string, unknown> = {
    get code() { return state.code; },
    get status() { return state.statusText; },
    get statusText() { return state.statusText; },
    get responseTime() { return state.responseTime; },
    get headers() { return headersFacade; },
    get cookies() {
      const cookies = state.cookies;
      return new Proxy(cookies, {
        get(t, prop, receiver) {
          const value = Reflect.get(t, prop, receiver);
          return typeof value === 'function' ? value.bind(t) : value;
        },
      });
    },
    get id() { return state.id; },
    get body() { return state.body; },
    get bodyEncoding() { return state.bodyEncoding; },
    get responseSize() { return state.bodyBytes.length; },
    json,
    jsonp() {
      const match = /^[^(]*\(([\s\S]*)\)\s*;?\s*$/.exec(text().trim());
      if (!match) throw new Error('Response body is not JSONP.');
      return JSON.parse(match[1]);
    },
    text,
    reason() { return state.statusText || undefined; },
    details() {
      const standard = standardStatusText(state.code);
      return { name: state.statusText || standard || undefined, code: state.code, ...(standard ? { standardName: standard } : {}) };
    },
    contentInfo() {
      const raw = String(state.headers.get('content-type') ?? '');
      const contentTypeBase = raw.split(';')[0].trim().toLowerCase() || 'text/plain';
      const mimeType = contentTypeBase.startsWith('image/') ? 'image'
        : contentTypeBase.startsWith('audio/') ? 'audio'
        : contentTypeBase.startsWith('video/') ? 'video'
        : contentTypeBase.includes('pdf') || contentTypeBase.includes('zip') ? 'embed' : 'text';
      const mimeFormat = contentTypeBase.includes('json') ? 'json'
        : contentTypeBase.includes('xml') ? 'xml'
        : contentTypeBase.includes('html') ? 'html'
        : contentTypeBase.includes('pdf') ? 'pdf'
        : contentTypeBase.startsWith('text/') ? 'plain' : '';
      const extension = mimeFormat === 'json' ? 'json' : mimeFormat === 'xml' ? 'xml' : mimeFormat === 'html' ? 'html' : mimeFormat === 'pdf' ? 'pdf' : 'txt';
      const filename = /filename\*?=(?:UTF-8''|")?([^";]+)/i.exec(String(state.headers.get('content-disposition') ?? ''))?.[1];
      return {
        contentType: contentTypeBase,
        mimeType,
        mimeFormat,
        charset: /charset=([^;]+)/i.exec(raw)?.[1]?.trim().replace(/^"|"$/g, '') || 'utf8',
        fileExtension: extension,
        fileName: filename?.trim() || `response.${extension}`,
      };
    },
    dataURI() {
      const contentType = String(state.headers.get('content-type') ?? 'text/plain').split(';')[0];
      return `data:${contentType};base64,${textMode ? bytesToBase64(state.bodyBytes) : state.body}`;
    },
    size() {
      const header = state.headers.all().reduce((total, item) => total + item.key.length + item.value.length + 4, 0);
      return { body: state.bodyBytes.length, header, total: header + state.bodyBytes.length };
    },
    encoding() {
      const header = String(state.headers.get('content-encoding') ?? '');
      if (header) return { format: header, source: 'header' };
      if (state.bodyBytes.length >= 2 && state.bodyBytes[0] === 0x1f && state.bodyBytes[1] === 0x8b) {
        return { format: 'gzip', source: 'body' };
      }
      return { format: undefined, source: undefined };
    },
    update(input: Record<string, unknown>) {
      if (!input || typeof input !== 'object') return facade;
      if (typeof input['code'] === 'number') {
        state.code = input['code'];
        state.statusText = typeof input['reason'] === 'string' ? input['reason'] : standardStatusText(state.code);
      } else if (typeof input['reason'] === 'string') state.statusText = input['reason'];
      if (Array.isArray(input['header'])) {
        state.headers.repopulate(
          input['header'].map((entry) => {
            const map = entry as Record<string, unknown>;
            return { key: String(map['key'] ?? map['name'] ?? ''), value: String(map['value'] ?? '') };
          }),
        );
      }
      if (typeof input['body'] === 'string') {
        state.body = input['body'];
        state.bodyBytes = utf8ToBytes(input['body']);
        state.bodyEncoding = 'utf8';
      }
      if (typeof input['responseTime'] === 'number') state.responseTime = input['responseTime'];
      return facade;
    },
    toJSON() {
      return {
        id: state.id,
        status: state.code,
        statusText: state.statusText,
        code: state.code,
        headers: state.headers.toObject(),
        header: state.headers.toJSON(),
        cookie: state.cookies.toJSON(),
        body: state.body,
        bodyEncoding: state.bodyEncoding,
        time: state.responseTime,
        responseTime: state.responseTime,
      };
    },
    mime() { throw new Error('mime() is not supported; use contentInfo().'); },
  };
  let facade: Record<string, unknown>;
  facade = new Proxy(target, {
    get(t, prop, receiver) {
      if (prop === '__kind') return 'response';
      if (prop === '__state') return state;
      if (prop === 'to') return createExpect(facade).to;
      const value = Reflect.get(t, prop, receiver);
      return typeof value === 'function' ? value.bind(t) : value;
    },
  });
  return facade;
}

// ---------------------------------------------------------------------------
// Chai-compatible expect()
// ---------------------------------------------------------------------------

function createExpect(initialValue: unknown): any {
  const state = { value: initialValue, negated: false, deep: false };
  const fail = (message: string, expected = '', actual = ''): never => {
    throw new ScriptAssertionError(message, expected, actual);
  };
  const check = (condition: boolean, message: string, expected = '', actual = ''): void => {
    const passed = state.negated ? !condition : condition;
    if (!passed) {
      fail(`${state.negated ? 'Expected not to ' : 'Expected to '}${message}`, state.negated ? `not ${expected}` : expected, actual);
    }
  };
  let proxy: any;
  const chain = (): any => proxy;
  const responseState = (): ResponseState | null => {
    const value = state.value as { __kind?: string; __state?: ResponseState };
    return value?.__kind === 'response' ? value.__state ?? null : null;
  };
  const methods: Record<string, (...args: any[]) => any> = {
    equal(expected: unknown) {
      const ok = state.deep ? deepEqual(state.value, expected) : state.value === expected || (Number.isNaN(state.value) && Number.isNaN(expected));
      check(ok, `equal ${repr(expected)}`, repr(expected), repr(state.value));
      return chain();
    },
    equals(expected: unknown) {
      return methods.equal(expected);
    },
    eq(expected: unknown) {
      return methods.equal(expected);
    },
    eql(expected: unknown) {
      check(deepEqual(state.value, expected), `deeply equal ${repr(expected)}`, repr(expected), repr(state.value));
      return chain();
    },
    eqls(expected: unknown) {
      return methods.eql(expected);
    },
    a(typeName: string) {
      const expected = String(typeName).toLowerCase();
      let ok = false;
      if (expected === 'array') ok = Array.isArray(state.value);
      else if (expected === 'null') ok = state.value === null;
      else if (expected === 'undefined') ok = state.value === undefined;
      else if (expected === 'date') ok = state.value instanceof Date;
      else if (expected === 'regexp') ok = state.value instanceof RegExp;
      else if (expected === 'error') ok = state.value instanceof Error;
      else if (expected === 'object') ok = typeof state.value === 'object' && state.value !== null;
      else ok = typeof state.value === expected;
      check(ok, `be a ${expected}`, expected, typeof state.value);
      return chain();
    },
    an(typeName: string) {
      return methods.a(typeName);
    },
    include(expected: unknown) {
      const actual = state.value;
      let ok = false;
      if (typeof actual === 'string') ok = actual.includes(String(expected));
      else if (Array.isArray(actual)) ok = actual.some((entry) => state.deep ? deepEqual(entry, expected) : entry === expected);
      else if (actual && typeof actual === 'object' && expected && typeof expected === 'object') ok = subset(actual, expected);
      check(ok, `include ${repr(expected)}`, repr(expected), repr(actual));
      return chain();
    },
    includes(expected: unknown) { return methods.include(expected); },
    contain(expected: unknown) { return methods.include(expected); },
    contains(expected: unknown) { return methods.include(expected); },
    match(pattern: RegExp | string) {
      const regex = pattern instanceof RegExp ? pattern : new RegExp(String(pattern));
      check(regex.test(String(state.value ?? '')), `match ${regex}`, String(regex), repr(state.value));
      return chain();
    },
    above(limit: number) {
      check(Number(state.value) > Number(limit), `be above ${limit}`, String(limit), repr(state.value));
      return chain();
    },
    gt(limit: number) { return methods.above(limit); },
    greaterThan(limit: number) { return methods.above(limit); },
    least(limit: number) {
      check(Number(state.value) >= Number(limit), `be at least ${limit}`, String(limit), repr(state.value));
      return chain();
    },
    gte(limit: number) { return methods.least(limit); },
    below(limit: number) {
      check(Number(state.value) < Number(limit), `be below ${limit}`, String(limit), repr(state.value));
      return chain();
    },
    lt(limit: number) { return methods.below(limit); },
    lessThan(limit: number) { return methods.below(limit); },
    most(limit: number) {
      check(Number(state.value) <= Number(limit), `be at most ${limit}`, String(limit), repr(state.value));
      return chain();
    },
    lte(limit: number) { return methods.most(limit); },
    within(min: number, max: number) {
      const value = Number(state.value);
      check(value >= Number(min) && value <= Number(max), `be within ${min}..${max}`, `${min}..${max}`, repr(state.value));
      return chain();
    },
    closeTo(expected: number, delta: number) {
      check(Math.abs(Number(state.value) - Number(expected)) <= Number(delta), `be close to ${expected} ± ${delta}`, String(expected), repr(state.value));
      return chain();
    },
    oneOf(values: unknown[]) {
      check(Array.isArray(values) && values.some((entry) => state.deep ? deepEqual(entry, state.value) : entry === state.value), `be one of ${repr(values)}`, repr(values), repr(state.value));
      return chain();
    },
    property(name: string, expected?: unknown) {
      const value = state.value as Record<string, unknown> | null | undefined;
      const exists = value != null && (typeof value === 'object' || typeof value === 'function') && name in (value as object);
      if (expected === undefined) {
        check(exists, `have property ${repr(name)}`, repr(name), repr(value));
        if (exists) state.value = (value as Record<string, unknown>)[name];
        return chain();
      }
      const actual = exists ? (value as Record<string, unknown>)[name] : undefined;
      check(exists && (state.deep ? deepEqual(actual, expected) : Object.is(actual, expected)), `have property ${repr(name)} with value ${repr(expected)}`, repr(expected), repr(actual));
      return chain();
    },
    ownProperty(name: string, expected?: unknown) {
      const value = state.value as Record<string, unknown> | null | undefined;
      const exists = value != null && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, name);
      if (expected === undefined) {
        check(exists, `have own property ${repr(name)}`, repr(name), repr(value));
        return chain();
      }
      const actual = exists ? (value as Record<string, unknown>)[name] : undefined;
      check(exists && deepEqual(actual, expected), `have own property ${repr(name)} with value ${repr(expected)}`, repr(expected), repr(actual));
      return chain();
    },
    keys(...input: unknown[]) {
      const expected = (Array.isArray(input[0]) ? input[0] : input).map(String);
      const actual = state.value && typeof state.value === 'object' ? Object.keys(state.value) : [];
      check(expected.every((key) => actual.includes(key)), `have keys ${repr(expected)}`, repr(expected), repr(actual));
      return chain();
    },
    key(...input: unknown[]) { return methods.keys(...input); },
    members(expected: unknown[]) {
      const actual = Array.isArray(state.value) ? state.value : [];
      check(
        Array.isArray(expected) &&
          actual.length === expected.length &&
          expected.every((entry) => actual.some((candidate) => deepEqual(candidate, entry))),
        `have members ${repr(expected)}`,
        repr(expected),
        repr(actual),
      );
      return chain();
    },
    lengthOf(expected: number) {
      const actual = (state.value as { length?: number } | null | undefined)?.length;
      check(actual === expected, `have length ${expected}`, String(expected), String(actual));
      return chain();
    },
    length(expected: number) { return methods.lengthOf(expected); },
    satisfy(predicate: (value: unknown) => boolean) {
      let ok = false;
      try {
        ok = Boolean(predicate(state.value));
      } catch {
        ok = false;
      }
      check(ok, 'satisfy predicate', 'true', String(ok));
      return chain();
    },
    instanceOf(constructor: any) {
      check(state.value instanceof constructor, `be an instance of ${constructor?.name ?? 'type'}`, String(constructor?.name ?? ''), repr(state.value));
      return chain();
    },
    throw(expected?: unknown) {
      let threw = false;
      let thrown: unknown;
      try {
        if (typeof state.value === 'function') (state.value as () => unknown)();
      } catch (error) {
        threw = true;
        thrown = error;
      }
      let ok = threw;
      if (threw && expected !== undefined) {
        if (expected instanceof RegExp) ok = expected.test(String((thrown as Error)?.message ?? thrown));
        else if (typeof expected === 'string') ok = String((thrown as Error)?.message ?? thrown).includes(expected);
        else if (typeof expected === 'function') ok = thrown instanceof (expected as any);
      }
      check(ok, 'throw', repr(expected ?? 'error'), thrown ? String((thrown as Error)?.message ?? thrown) : 'no error');
      return chain();
    },
    status(expected: number | string) {
      const response = responseState();
      if (!response) fail('Expected a response object for a status assertion.');
      const ok = typeof expected === 'number' ? response!.code === expected : response!.statusText.toLowerCase() === String(expected).toLowerCase();
      check(ok, `have status ${expected}`, String(expected), `${response!.code} ${response!.statusText}`.trim());
      return chain();
    },
    header(name: string, value?: string) {
      const response = responseState();
      if (!response) fail('Expected a response object for a header assertion.');
      const actual = response!.headers.get(name);
      const ok = value === undefined ? actual !== undefined : actual === String(value);
      check(ok, value === undefined ? `have header ${name}` : `have header ${name}=${value}`, String(value ?? name), actual ?? 'missing');
      return chain();
    },
    jsonBody(path?: unknown, value?: unknown) {
      const response = responseState();
      if (!response) fail('Expected a response object for a JSON body assertion.');
      let parsed: unknown;
      try {
        parsed = JSON.parse(bytesToUtf8(response!.bodyBytes));
      } catch (error) {
        fail(`Expected response body to be JSON: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (path === undefined) {
        check(parsed !== undefined, 'have a JSON body', 'JSON', repr(parsed));
        return chain();
      }
      let actual: unknown = parsed;
      if (typeof path === 'string' && path) {
        for (const segment of path.split('.').filter(Boolean)) {
          actual = actual && typeof actual === 'object' ? (actual as Record<string, unknown>)[segment] : undefined;
        }
      }
      if (value === undefined) {
        check(actual !== undefined, `have JSON body property ${String(path)}`, String(path), repr(parsed));
      } else {
        check(deepEqual(actual, value), `have JSON body ${String(path)} = ${repr(value)}`, repr(value), repr(actual));
      }
      return chain();
    },
  };
  const getters: Record<string, () => void> = {
    true: () => check(state.value === true, 'be true', 'true', repr(state.value)),
    false: () => check(state.value === false, 'be false', 'false', repr(state.value)),
    null: () => check(state.value === null, 'be null', 'null', repr(state.value)),
    undefined: () => check(state.value === undefined, 'be undefined', 'undefined', repr(state.value)),
    NaN: () => check(Number.isNaN(state.value as number), 'be NaN', 'NaN', repr(state.value)),
    exist: () => check(state.value !== null && state.value !== undefined, 'exist', 'a value', repr(state.value)),
    ok: () => {
      const response = responseState();
      if (response) check(response.code >= 200 && response.code < 400, 'be ok', '2xx/3xx', String(response.code));
      else check(Boolean(state.value), 'be truthy', 'truthy', repr(state.value));
    },
    empty: () => {
      const value = state.value;
      let empty = false;
      if (typeof value === 'string' || Array.isArray(value)) empty = value.length === 0;
      else if (value instanceof Map || value instanceof Set) empty = value.size === 0;
      else if (value && typeof value === 'object') empty = Object.keys(value).length === 0;
      check(empty, 'be empty', 'empty', repr(value));
    },
    finite: () => check(Number.isFinite(Number(state.value)), 'be finite', 'finite', repr(state.value)),
    success: () => {
      const response = responseState();
      check(!!response && response.code >= 200 && response.code < 300, 'be success', '2xx', response ? String(response.code) : repr(state.value));
    },
    redirection: () => {
      const response = responseState();
      check(!!response && response.code >= 300 && response.code < 400, 'be a redirection', '3xx', response ? String(response.code) : repr(state.value));
    },
    clientError: () => {
      const response = responseState();
      check(!!response && response.code >= 400 && response.code < 500, 'be a client error', '4xx', response ? String(response.code) : repr(state.value));
    },
    serverError: () => {
      const response = responseState();
      check(!!response && response.code >= 500 && response.code < 600, 'be a server error', '5xx', response ? String(response.code) : repr(state.value));
    },
    error: () => {
      const response = responseState();
      check(!!response && response.code >= 400, 'be an error', '4xx/5xx', response ? String(response.code) : repr(state.value));
    },
  };
  proxy = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') return undefined;
        if (typeof prop !== 'string') return undefined;
        if (['to', 'be', 'been', 'is', 'that', 'which', 'and', 'has', 'have', 'with', 'at', 'of', 'same', 'but', 'does', 'still', 'also', 'itself'].includes(prop)) {
          return proxy;
        }
        if (prop === 'not') {
          state.negated = true;
          return proxy;
        }
        if (prop === 'deep') {
          state.deep = true;
          return proxy;
        }
        if (prop === 'responseTime') {
          const response = responseState();
          if (response) {
            state.value = response.responseTime;
            return proxy;
          }
        }
        if (prop in getters) {
          getters[prop]();
          return proxy;
        }
        if (prop in methods) return (...args: unknown[]) => methods[prop](...args);
        if (state.value != null && prop in Object(state.value)) {
          const value = (state.value as Record<string, unknown>)[prop];
          return typeof value === 'function' ? value.bind(state.value) : value;
        }
        return undefined;
      },
    },
  );
  return proxy;
}

// ---------------------------------------------------------------------------
// Script execution
// ---------------------------------------------------------------------------

export function requestAncestorFolders(collection: CollectionModel, requestId: string): FolderModel[] {
  let found: FolderModel[] = [];
  const walk = (items: typeof collection.items, path: FolderModel[]): boolean => {
    for (const item of items) {
      if (item.kind === 'request' && item.id === requestId) {
        found = path;
        return true;
      }
      if (item.kind === 'folder' && walk(item.items, [...path, item])) return true;
    }
    return false;
  };
  walk(collection.items, []);
  return found;
}

export function collectScriptSources(
  collection: CollectionModel,
  request: RequestModel,
  phase: ApiScriptPhase,
): ApiScriptSource[] {
  const key = phase === 'pre-request' ? 'preRequest' : 'postResponse';
  const sources: ApiScriptSource[] = [];
  const collectionSource = collection.scripts?.[key] ?? '';
  if (collectionSource.trim()) sources.push({ scope: 'collection', name: collection.name, source: collectionSource });
  for (const folder of requestAncestorFolders(collection, request.id)) {
    const source = folder.scripts?.[key] ?? '';
    if (source.trim()) sources.push({ scope: 'folder', name: folder.name, source });
  }
  const requestSource = request.scripts?.[key] ?? '';
  if (requestSource.trim()) sources.push({ scope: 'request', name: request.name, source: requestSource });
  return sources;
}

export function scriptRequestFromDocument(
  document: Record<string, unknown>,
  original: RequestModel,
): RequestModel {
  const url = String(document['url'] ?? original.url);
  const [base, params] = splitUrlQuery(url);
  const rawHeaders = Array.isArray(document['headers']) ? document['headers'] : [];
  const headers: KeyValue[] = rawHeaders
    .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object')
    .map((entry) => ({ key: String(entry['name'] ?? ''), value: String(entry['value'] ?? ''), enabled: true }))
    .filter((header) => header.key);
  const wireBody =
    document['body'] && typeof document['body'] === 'object'
      ? (document['body'] as Record<string, unknown>)
      : {};
  const mode = String(wireBody['mode'] ?? 'none');
  let body: RequestBodyModel = { ...original.body, mode: 'none', text: '', base64: '', multipart: [] };
  if (mode === 'raw' || mode === 'json' || mode === 'graphql') {
    body = { ...body, mode: mode === 'graphql' ? 'graphql' : mode === 'json' ? 'json' : 'raw', text: String(wireBody['text'] ?? '') };
  } else if (mode === 'base64') {
    body = { ...body, mode: 'base64', base64: String(wireBody['base64'] ?? '') };
  } else if (mode === 'multipart') {
    const fields = (((wireBody['multipart'] as Record<string, unknown> | undefined)?.['fields'] as unknown[]) ?? []);
    body = {
      ...body,
      mode: 'multipart',
      multipart: fields
        .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object')
        .map((entry) => ({
          id: newId('mp'),
          name: String(entry['name'] ?? ''),
          value: String(entry['value'] ?? ''),
          path: String(entry['path'] ?? ''),
          filename: String(entry['filename'] ?? ''),
          contentType: String(entry['content_type'] ?? entry['contentType'] ?? ''),
          isFile: Boolean(entry['is_file'] ?? entry['isFile']),
          enabled: true,
        })),
    };
  }
  return {
    ...original,
    method: String(document['method'] ?? original.method),
    url: base,
    params,
    headers,
    body,
    scripts: { preRequest: '', postResponse: '' },
    tests: [],
    extract: [],
  };
}

export async function runApiScripts(
  input: ApiScriptRunInput,
  hooks?: ApiScriptRunHooks,
): Promise<ApiScriptRunResult> {
  const logs: ApiScriptLogEntry[] = [];
  const testEntries: { order: number; result: ApiTestResult }[] = [];
  let nextTestOrder = 0;
  const nextRequest = { set: false, value: null as string | null };
  let skipped = false;
  let error: string | null = null;
  let visualizer: ApiScriptVisualizerState | null = null;
  const nestedRuns: ApiScriptNestedRunSummary[] = [];
  const signal = input.signal;
  const runMeta = {
    requestId: input.info.requestId,
    requestName: input.info.requestName,
    depth: input.depth ?? 0,
  };
  const pushLogEntry = (entry: ApiScriptLogEntry) => {
    if (logs.length >= MAX_SCRIPT_LOGS) return;
    logs.push(entry);
    try {
      hooks?.onLog?.(entry);
    } catch {
      // Progress callbacks must not break script execution.
    }
  };
  const mergeNestedScriptResult = (nested: ScriptNestedScriptResult | undefined) => {
    if (!nested) return;
    for (const rawEntry of nested.logs ?? []) {
      const entry: ApiScriptLogEntry = {
        ...rawEntry,
        requestId: rawEntry.requestId ?? nested.requestId,
        requestName: rawEntry.requestName ?? nested.requestName,
        depth: rawEntry.depth ?? nested.depth,
      };
      pushLogEntry(entry);
    }
    for (const rawTest of nested.tests ?? []) {
      if (testEntries.length >= MAX_SCRIPT_TESTS) break;
      const testResult: ApiTestResult = {
        ...rawTest,
        requestId: rawTest.requestId ?? nested.requestId,
        requestName: rawTest.requestName ?? nested.requestName,
        depth: rawTest.depth ?? nested.depth,
      };
      testEntries.push({ order: nextTestOrder++, result: testResult });
      try {
        hooks?.onTest?.(testResult);
      } catch {
        // Ignore progress callback failures.
      }
    }
    for (const run of nested.nestedRuns ?? []) {
      if (nestedRuns.length >= MAX_NESTED_RUN_SUMMARIES) break;
      nestedRuns.push(run);
    }
    if (nestedRuns.length < MAX_NESTED_RUN_SUMMARIES) {
      nestedRuns.push({
        requestId: nested.requestId,
        requestName: nested.requestName,
        depth: nested.depth,
        visualizer: nested.visualizer ?? null,
      });
    }
  };

  const environment = new Scope(input.variables.environment?.values ?? null, Boolean(input.variables.environment), 'environment');
  if (input.variables.environment) {
    Object.defineProperties(environment, {
      name: { enumerable: true, value: input.variables.environment.name ?? '' },
      id: { enumerable: true, value: input.variables.environment.id ?? '' },
    });
  }
  const collectionScope = new Scope(input.variables.collection, true, 'collection');
  const globalsScope = new Scope(input.variables.globals, true, 'globals');
  const runtimeScope = new Scope(input.variables.runtime, true, 'runtime');
  const iterationScope = new Scope(input.variables.iteration, true, 'iteration');
  const requestScope = new Scope(input.variables.request, true, 'request');
  const allVariables = new LayeredScope(
    [runtimeScope, iterationScope, requestScope, environment, collectionScope, globalsScope],
    runtimeScope,
  );
  const requestState = new RequestState(input.request, (level, message) => {
    pushLogEntry({
      level,
      phase: input.phase,
      scope: input.scripts[0]?.scope ?? 'request',
      scopeName: input.scripts[0]?.name ?? input.request.name,
      ...runMeta,
      message,
    });
  });

  for (let scriptIndex = 0; scriptIndex < input.scripts.length; scriptIndex++) {
    if (error || skipped) break;
    const script = input.scripts[scriptIndex];
    if (signal?.aborted) {
      error = SCRIPT_CANCELLED_MESSAGE;
      pushLogEntry({
        level: 'error',
        phase: input.phase,
        scope: script.scope,
        scopeName: script.name,
        ...runMeta,
        message: error,
      });
      break;
    }
    let testCounter = 0;
    const addTestResult = (index: number, name: string, passed: boolean, err: unknown, order: number) => {
      if (testEntries.length >= MAX_SCRIPT_TESTS) return;
      const id = `script:${input.phase}:${scriptIndex}:${index}`;
      const result: ApiTestResult = passed
        ? { assertionId: id, name, passed: true, expected: '', actual: '', description: name, failed: false, ...runMeta }
        : {
            assertionId: id,
            name,
            passed: false,
            expected: err instanceof ScriptAssertionError ? err.expected : '',
            actual: err instanceof ScriptAssertionError ? err.actual : '',
            description: err instanceof Error ? err.message : String(err),
            failed: true,
            ...runMeta,
          };
      testEntries.push({ order, result });
      try {
        hooks?.onTest?.(result);
      } catch {
        // Ignore progress callback failures.
      }
    };
    const scriptTest = ((name: unknown, fn?: unknown) => {
      const index = testCounter++;
      const order = nextTestOrder++;
      const label = String(name ?? `Test ${index + 1}`);
      if (typeof fn !== 'function') {
        addTestResult(index, label, true, undefined, order);
        return;
      }
      if (fn.length > 0) {
        let settled = false;
        const done = (err?: unknown) => {
          if (settled) return;
          settled = true;
          addTestResult(index, label, err == null, err, order);
        };
        try {
          const returned = (fn as (done: (err?: unknown) => void) => unknown)(done);
          if (returned && typeof (returned as Promise<unknown>).then === 'function') {
            (returned as Promise<unknown>).then(
              () => { if (!settled) done(); },
              (err) => { if (!settled) done(err); },
            );
          }
        } catch (err) {
          done(err);
        }
        return;
      }
      try {
        const returned = (fn as () => unknown)();
        if (returned && typeof (returned as Promise<unknown>).then === 'function') {
          counters.pendingRequests++;
          (returned as Promise<unknown>).then(
            () => addTestResult(index, label, true, undefined, order),
            (err) => addTestResult(index, label, false, err, order),
          ).finally(() => { counters.pendingRequests--; });
        } else addTestResult(index, label, true, undefined, order);
      } catch (err) {
        addTestResult(index, label, false, err, order);
      }
    }) as ((name: unknown, fn?: unknown) => void) & { index: () => number };
    scriptTest.index = () => testCounter;

    const counters = { pendingRequests: 0, activeTimers: new Set<unknown>(), uncaught: null as unknown };
    const pushLog = (level: ApiScriptLogLevel, message: string) => {
      pushLogEntry({
        level,
        phase: input.phase,
        scope: script.scope,
        scopeName: script.name,
        ...runMeta,
        message: message.length > MAX_LOG_CHARS ? `${message.slice(0, MAX_LOG_CHARS)}…` : message,
      });
    };
    const scriptConsole = {
      log: (...args: unknown[]) => pushLog('log', formatLogArgs(args)),
      info: (...args: unknown[]) => pushLog('info', formatLogArgs(args)),
      warn: (...args: unknown[]) => pushLog('warn', formatLogArgs(args)),
      error: (...args: unknown[]) => pushLog('error', formatLogArgs(args)),
      debug: (...args: unknown[]) => pushLog('debug', formatLogArgs(args)),
      trace: (...args: unknown[]) => pushLog('debug', formatLogArgs(args)),
      dir: (value: unknown) => pushLog('log', formatLogArgs([value])),
      table: (value: unknown) => pushLog('log', formatLogArgs([value])),
      clear: () => {},
    };

    const sendRequest = ((requestInput: unknown, callback?: (err: Error | null, response?: Record<string, unknown>) => void) => {
      counters.pendingRequests++;
      const promise = (async () => {
        try {
          throwIfAborted(signal, SCRIPT_CANCELLED_MESSAGE);
          const normalized = normalizeSendRequest(requestInput, requestState.url.toString());
          const response = await awaitAbortable(
            Promise.resolve().then(() => input.sendRequest(normalized)),
            signal,
            undefined,
            SCRIPT_CANCELLED_MESSAGE,
          );
          throwIfAborted(signal, SCRIPT_CANCELLED_MESSAGE);
          const facade = makeResponseFacade(response);
          if (typeof callback === 'function') {
            try {
              callback(null, facade);
            } catch (err) {
              counters.uncaught ??= err;
            }
            return facade;
          }
          return facade;
        } catch (err) {
          const errorObject = err instanceof Error ? err : new Error(String(err));
          if (typeof callback === 'function') {
            try {
              callback(errorObject);
            } catch (callbackError) {
              counters.uncaught ??= callbackError;
            }
            return undefined;
          }
          throw errorObject;
        } finally {
          counters.pendingRequests--;
        }
      })();
      if (typeof callback === 'function') void promise.catch(() => undefined);
      return promise;
    }) as (input: unknown, callback?: (err: Error | null, response?: Record<string, unknown>) => void) => Promise<unknown>;

    const wrappedSetTimeout = (fn: unknown, delay?: number, ...args: unknown[]) => {
      if (typeof fn !== 'function') return undefined;
      const handle = nativeSetTimeout(() => {
        counters.activeTimers.delete(handle);
        try {
          const result = (fn as (...a: unknown[]) => unknown)(...args);
          if (result && typeof (result as Promise<unknown>).catch === 'function') {
            (result as Promise<unknown>).catch((err) => { counters.uncaught ??= err; });
          }
        } catch (err) {
          counters.uncaught ??= err;
        }
      }, Math.max(0, Number(delay) || 0));
      counters.activeTimers.add(handle);
      return handle;
    };
    const wrappedClear = (handle: unknown) => {
      if (handle == null) return;
      counters.activeTimers.delete(handle);
      nativeClearTimeout(handle as ReturnType<typeof setTimeout>);
      nativeClearInterval(handle as ReturnType<typeof setInterval>);
    };
    const wrappedSetInterval = (fn: unknown, delay?: number, ...args: unknown[]) => {
      if (typeof fn !== 'function') return undefined;
      const handle = nativeSetInterval(() => {
        try {
          (fn as (...a: unknown[]) => unknown)(...args);
        } catch (err) {
          counters.uncaught ??= err;
        }
      }, Math.max(1, Number(delay) || 1));
      counters.activeTimers.add(handle);
      return handle;
    };

    const fetchShim = async (resource: unknown, init?: Record<string, unknown>) => {
      let url = typeof resource === 'string' ? resource : '';
      let method = 'GET';
      const headers: Record<string, string> = {};
      let body: unknown;
      if (resource && typeof resource === 'object') {
        const map = resource as Record<string, unknown>;
        url = String(map['url'] ?? '');
        if (typeof map['method'] === 'string') method = map['method'];
        if (map['headers'] && typeof map['headers'] === 'object') {
          for (const [key, value] of Object.entries(map['headers'] as Record<string, unknown>)) headers[key] = String(value);
        }
        if (map['body'] != null) body = map['body'];
      }
      if (init && typeof init === 'object') {
        if (typeof init['method'] === 'string') method = init['method'];
        if (init['headers'] && typeof init['headers'] === 'object') {
          for (const [key, value] of Object.entries(init['headers'] as Record<string, unknown>)) headers[key] = String(value);
        }
        if (init['body'] != null) body = init['body'];
      }
      const response = (await sendRequest({
        url,
        method,
        headers,
        body: body == null ? undefined : { mode: 'raw', raw: String(body) },
      })) as Record<string, unknown>;
      const status = Number(response['code'] ?? 0);
      return {
        ok: status >= 200 && status < 300,
        status,
        statusText: String(response['status'] ?? ''),
        headers: response['headers'],
        text: async () => String((response['text'] as () => string)()),
        json: async () => (response['json'] as () => unknown)(),
      };
    };

    const scriptRequire = createScriptRequire(
      {
        sendRequest: async (request) =>
          input.sendRequest(normalizeSendRequest(request, requestState.url.toString())),
      },
      { moduleBundle: input.bundledModules },
    );
    const bundledModulePrelude = input.bundledModules
      ? buildBundledModulePrelude(input.bundledModules)
      : '';

    const location = Object.assign([...(input.info.location ?? [])], { current: input.request.name });
    const info = {
      requestId: input.info.requestId,
      requestName: input.info.requestName,
      eventName: input.phase === 'pre-request' ? 'prerequest' : 'test',
      iteration: input.info.iteration,
      iterationCount: input.info.iterationCount,
      location,
    };
    const execution = {
      location,
      skipRequest: () => {
        if (input.phase !== 'pre-request') throw new Error('skipRequest() can only be called from a pre-request script.');
        skipped = true;
        throw new ScriptSkipSignal();
      },
      setNextRequest: (name: unknown) => {
        nextRequest.set = true;
        nextRequest.value = name === null || name === undefined ? null : String(name);
      },
      runRequest: async (id: unknown, opts?: Record<string, unknown>) => {
        if (!input.runRequest) throw new Error('runRequest() is not available here.');
        throwIfAborted(signal, SCRIPT_CANCELLED_MESSAGE);
        const response = await awaitAbortable(
          Promise.resolve().then(() =>
            input.runRequest!(
              String(id ?? ''),
              opts && typeof opts['variables'] === 'object'
                ? (opts['variables'] as Record<string, unknown>)
                : undefined,
            ),
          ),
          signal,
          undefined,
          SCRIPT_CANCELLED_MESSAGE,
        );
        throwIfAborted(signal, SCRIPT_CANCELLED_MESSAGE);
        mergeNestedScriptResult(response.nested);
        return makeResponseFacade(response);
      },
    };
    const legacyPostman = {
      setEnvironmentVariable: (key: unknown, value: unknown) => environment.set(key, value),
      getEnvironmentVariable: (key: unknown) => environment.get(key),
      clearEnvironmentVariable: (key: unknown) => environment.unset(key),
      setGlobalVariable: (key: unknown, value: unknown) => globalsScope.set(key, value),
      getGlobalVariable: (key: unknown) => globalsScope.get(key),
      clearGlobalVariable: (key: unknown) => globalsScope.unset(key),
      setNextRequest: execution.setNextRequest,
    };
    const legacyTests = new Proxy({}, {
      set(_t, prop, value) {
        if (typeof prop === 'string') {
          const index = testCounter++;
          const order = nextTestOrder++;
          addTestResult(index, prop, Boolean(value), new Error('Legacy test failed.'), order);
        }
        return true;
      },
    });

    const requestFacade = requestState.facade();
    const responseFacade = input.phase === 'post-response' && input.response
      ? makeResponseFacade({
          status: input.response.status,
          headers: input.response.headers,
          bodyBase64: input.response.bodyBase64,
          durationMs: input.response.durationMs,
          finalUrl: input.response.finalUrl,
          error: input.response.error,
        })
      : undefined;
    const visualizerHelpers: Record<string, VisualizerHelper> = {};
    const visualizerPartials: Record<string, string> = {};
    const registerVisualizerHelper = (name: unknown, helper: unknown) => {
      const key = String(name ?? '').trim();
      if (!key) throw new Error('visualizer.registerHelper() requires a helper name.');
      if (typeof helper !== 'function') {
        throw new Error(`Visualizer helper "${key}" must be a function.`);
      }
      visualizerHelpers[key] = helper as VisualizerHelper;
    };
    const registerVisualizerPartial = (name: unknown, template: unknown) => {
      const key = String(name ?? '').trim();
      if (!key) throw new Error('visualizer.registerPartial() requires a partial name.');
      visualizerPartials[key] = String(template ?? '');
    };
    const visualizerApi = {
      set: (template: unknown, data?: unknown, options?: unknown) => {
        const text = String(template ?? '');
        if (text.length > MAX_VISUALIZER_TEMPLATE_CHARS) {
          throw new Error(
            `Visualizer template is too large (${text.length} characters; limit ${MAX_VISUALIZER_TEMPLATE_CHARS}).`,
          );
        }
        const normalizedData = normalizeVisualizerData(data);
        const helpers: Record<string, VisualizerHelper> = { ...visualizerHelpers };
        const partials: Record<string, string> = { ...visualizerPartials };
        if (options && typeof options === 'object') {
          const opts = options as Record<string, unknown>;
          if (opts['helpers'] && typeof opts['helpers'] === 'object') {
            for (const [name, helper] of Object.entries(opts['helpers'] as Record<string, unknown>)) {
              if (typeof helper === 'function') helpers[name] = helper as VisualizerHelper;
            }
          }
          if (opts['partials'] && typeof opts['partials'] === 'object') {
            for (const [name, partial] of Object.entries(opts['partials'] as Record<string, unknown>)) {
              partials[name] = String(partial ?? '');
            }
          }
        }
        const rendered = renderVisualizerTemplate(text, normalizedData, { helpers, partials });
        visualizer = {
          template: text,
          data: normalizedData,
          phase: input.phase,
          scope: script.scope,
          scopeName: script.name,
          helperNames: Object.keys(helpers),
          partials,
          renderedHtml: rendered.html,
          renderError: rendered.error,
        };
      },
      get: () =>
        visualizer
          ? { template: visualizer.template, data: visualizer.data }
          : undefined,
      clear: () => {
        visualizer = null;
      },
      registerHelper: registerVisualizerHelper,
      registerPartial: registerVisualizerPartial,
      helpers: visualizerHelpers,
      partials: visualizerPartials,
    };
    const pm: Record<string, unknown> = {
      environment,
      collectionVariables: collectionScope,
      globals: globalsScope,
      variables: allVariables,
      iterationData: iterationScope,
      request: requestFacade,
      response: responseFacade,
      test: scriptTest,
      expect: createExpect,
      sendRequest,
      info,
      execution,
      postman: legacyPostman,
      visualizer: visualizerApi,
      require: scriptRequire,
    };
    const rq: Record<string, unknown> = {
      environment,
      collectionVariables: collectionScope,
      globals: globalsScope,
      variables: allVariables,
      iterationData: iterationScope,
      request: requestFacade,
      response: responseFacade,
      test: scriptTest,
      expect: createExpect,
      sendRequest,
      info,
      execution,
      postman: legacyPostman,
      visualizer: visualizerApi,
      require: scriptRequire,
      $guid: () => dynamicVariable('$guid', []),
      $randomUUID: () => dynamicVariable('$randomUUID', []),
      $timestamp: () => dynamicVariable('$timestamp', []),
      $isoTimestamp: () => dynamicVariable('$isoTimestamp', []),
      $randomInt: (min?: number, max?: number) => dynamicVariable('$randomInt', [min, max]),
      $randomBoolean: () => dynamicVariable('$randomBoolean', []),
      $randomAlphaNumeric: (length?: number) => dynamicVariable('$randomAlphaNumeric', [length]),
      $randomPassword: (length?: number) => dynamicVariable('$randomPassword', [length]),
      $randomEmail: (first?: string) => dynamicVariable('$randomEmail', [first]),
      $randomFirstName: () => dynamicVariable('$randomFirstName', []),
      $randomLastName: () => dynamicVariable('$randomLastName', []),
      $randomCompanyName: () => dynamicVariable('$randomCompanyName', []),
    };

    const evaluate = input.evaluate ?? evaluateScriptInProcess;
    const timeoutMs = input.timeoutMs ?? API_SCRIPT_DEFAULT_TIMEOUT_MS;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    let abortHandler: (() => void) | null = null;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeoutHandle = nativeSetTimeout(() => reject(new Error(`Script timed out after ${timeoutMs} ms.`)), timeoutMs);
    });
    const abortSignal = signal;
    const abortPromise = abortSignal
      ? new Promise<never>((_resolve, reject) => {
          if (abortSignal.aborted) {
            reject(new ScriptCancelledSignal());
            return;
          }
          abortHandler = () => reject(new ScriptCancelledSignal());
          abortSignal.addEventListener('abort', abortHandler, { once: true });
        })
      : new Promise<never>(() => {});
    try {
      await Promise.race([
        (async () => {
          const evaluationSource = bundledModulePrelude
            ? `${bundledModulePrelude}\n${script.source}`
            : script.source;
          await evaluate(evaluationSource, [...SCRIPT_PARAM_NAMES], [
            rq, pm, scriptConsole, legacyPostman, legacyTests,
            wrappedSetTimeout, wrappedClear, wrappedSetInterval, wrappedClear, wrappedSetTimeout, wrappedClear, fetchShim,
            scriptRequire,
          ]);
          const drainStart = Date.now();
          while (counters.activeTimers.size > 0 || counters.pendingRequests > 0) {
            if (signal?.aborted) throw new ScriptCancelledSignal();
            if (counters.uncaught) throw counters.uncaught;
            if (Date.now() - drainStart > timeoutMs) {
              throw new Error(`Script timed out after ${timeoutMs} ms.`);
            }
            await new Promise<void>((resolve) => nativeSetTimeout(resolve, 10));
          }
          if (signal?.aborted) throw new ScriptCancelledSignal();
          if (counters.uncaught) throw counters.uncaught;
        })(),
        timeoutPromise,
        abortPromise,
      ]);
    } catch (err) {
      if (err instanceof ScriptSkipSignal) {
        break;
      }
      if (err instanceof ScriptCancelledSignal || signal?.aborted) {
        error = SCRIPT_CANCELLED_MESSAGE;
        pushLog('error', error);
      } else {
        error = err instanceof Error ? err.message : String(err);
        pushLog('error', error);
      }
    } finally {
      if (timeoutHandle) nativeClearTimeout(timeoutHandle);
      if (abortHandler) signal?.removeEventListener('abort', abortHandler);
      for (const handle of counters.activeTimers) {
        nativeClearTimeout(handle as ReturnType<typeof setTimeout>);
        nativeClearInterval(handle as ReturnType<typeof setInterval>);
      }
      counters.activeTimers.clear();
    }
  }

  const tests = testEntries
    .slice()
    .sort((a, b) => a.order - b.order)
    .map((entry) => entry.result);

  return {
    logs,
    tests,
    error,
    skipped,
    request: requestState.toModel(),
    variables: {
      environment: environment.ops,
      collection: collectionScope.ops,
      globals: globalsScope.ops,
      runtime: runtimeScope.ops,
      iteration: iterationScope.ops,
    },
    nextRequest,
    visualizer,
    ...(nestedRuns.length > 0 ? { nestedRuns } : {}),
  };
}

function normalizeSendRequest(input: unknown, baseUrl: string): ScriptSendRequest {
  let url = '';
  let method = 'GET';
  const headers: Record<string, string> = {};
  let bodyBase64: string | undefined;
  let timeoutMs: number | undefined;
  if (typeof input === 'string') {
    url = input;
  } else if (input && typeof input === 'object') {
    const map = input as Record<string, unknown>;
    url = String(map['url'] ?? '');
    if (typeof map['method'] === 'string') method = map['method'].toUpperCase();
    const headerInput = map['header'] ?? map['headers'];
    if (Array.isArray(headerInput)) {
      for (const entry of headerInput) {
        const row = entry as Record<string, unknown>;
        if (row['disabled'] === true) continue;
        const key = String(row['key'] ?? row['name'] ?? '');
        if (key) headers[key] = String(row['value'] ?? '');
      }
    } else if (headerInput && typeof headerInput === 'object') {
      for (const [key, value] of Object.entries(headerInput as Record<string, unknown>)) headers[key] = String(value);
    }
    if (typeof map['bodyBase64'] === 'string') {
      bodyBase64 = map['bodyBase64'];
    }
    if (typeof map['timeoutMs'] === 'number' && Number.isFinite(map['timeoutMs'])) {
      timeoutMs = Math.max(1, Math.trunc(map['timeoutMs']));
    }
    const body = map['body'];
    if (body && typeof body === 'object') {
      const bodyMap = body as Record<string, unknown>;
      const mode = String(bodyMap['mode'] ?? 'raw').toLowerCase();
      if (mode === 'raw') {
        bodyBase64 = bytesToBase64(utf8ToBytes(String(bodyMap['raw'] ?? '')));
      } else if (mode === 'urlencoded') {
        const rows = Array.isArray(bodyMap['urlencoded']) ? bodyMap['urlencoded'] : [];
        const pairs: string[] = [];
        for (const entry of rows) {
          const row = entry as Record<string, unknown>;
          if (row['disabled'] === true) continue;
          pairs.push(`${encodePart(String(row['key'] ?? ''))}=${encodePart(String(row['value'] ?? ''))}`);
        }
        if (!Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')) {
          headers['Content-Type'] = 'application/x-www-form-urlencoded';
        }
        bodyBase64 = bytesToBase64(utf8ToBytes(pairs.join('&')));
      }
    } else if (typeof body === 'string') {
      bodyBase64 = bytesToBase64(utf8ToBytes(body));
    }
  }
  if (!url.trim()) throw new Error('sendRequest requires a URL.');
  if (!/^https?:\/\//i.test(url)) {
    try {
      const base = new URL(baseUrl.replace(/\{\{[^}]+\}\}/g, 'placeholder'));
      url = new URL(url, base).toString();
    } catch {
      // Keep original; the host reports invalid URLs.
    }
  }
  return {
    url,
    method,
    headers,
    ...(bodyBase64 !== undefined ? { bodyBase64 } : {}),
    timeoutMs: timeoutMs ?? 30_000,
  };
}

export function applyScriptVariableOps<T extends { key: string; value: string; enabled: boolean; id?: string }>(
  rows: T[],
  ops: ApiScriptVariableOp[],
): T[] {
  let next = rows.map((row) => ({ ...row }));
  for (const op of ops) {
    if (op.kind === 'clear') {
      next = [];
      continue;
    }
    const key = String(op.key ?? '').trim();
    if (!key) continue;
    if (op.kind === 'unset') {
      next = next.filter((row) => row.key.trim() !== key);
      continue;
    }
    const stored = toStoredString(op.value);
    const index = next.findIndex((row) => row.key.trim() === key);
    if (index >= 0) next[index] = { ...next[index], value: stored };
    else next.push({ ...( { id: newId('var') } as { id?: string }), key, value: stored, enabled: true } as T);
  }
  return next;
}

export function applyScriptRuntimeOps(
  current: Record<string, unknown>,
  ops: ApiScriptVariableOp[],
): Record<string, unknown> {
  const next = { ...current };
  for (const op of ops) {
    if (op.kind === 'clear') {
      for (const key of Object.keys(next)) delete next[key];
      continue;
    }
    const key = String(op.key ?? '').trim();
    if (!key) continue;
    if (op.kind === 'unset') delete next[key];
    else next[key] = op.value;
  }
  return next;
}

/** `pm.variables` values, kept apart per collection for the app session. */
export class ScriptRuntimeVariables {
  private readonly values = new Map<string, Record<string, unknown>>();

  get(collection: string): Record<string, unknown> {
    return this.values.get(collection) ?? {};
  }

  apply(collection: string, ops: ApiScriptVariableOp[]): void {
    this.values.set(collection, applyScriptRuntimeOps(this.get(collection), ops));
  }

  rename(from: string, to: string): void {
    const values = this.values.get(from);
    if (!values || from === to) return;
    this.values.delete(from);
    this.values.set(to, values);
  }

  /** Start with no values; the returned function restores the earlier ones. */
  isolate(collection: string): () => void {
    const before = this.get(collection);
    this.values.set(collection, {});
    return () => {
      this.values.set(collection, before);
    };
  }
}

export function scriptRuntimeStringMap(values: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    out[key] = typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : value == null ? '' : JSON.stringify(value);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Trust guard and runRequest helpers
// ---------------------------------------------------------------------------

export const COLLECTION_SCRIPTS_UNTRUSTED_KEY = '__htk_scripts_untrusted';

function scriptsHaveContent(scripts: { preRequest?: string; postResponse?: string } | undefined): boolean {
  return Boolean(scripts && ((scripts.preRequest ?? '').trim() || (scripts.postResponse ?? '').trim()));
}

export function collectionHasScripts(collection: CollectionModel): boolean {
  if (scriptsHaveContent(collection.scripts)) return true;
  const walk = (items: CollectionModel['items']): boolean => {
    for (const item of items) {
      if (scriptsHaveContent(item.scripts)) return true;
      if (item.kind === 'folder' && walk(item.items)) return true;
    }
    return false;
  };
  return walk(collection.items);
}

export function collectionScriptsUntrusted(collection: CollectionModel): boolean {
  return collection.raw?.[COLLECTION_SCRIPTS_UNTRUSTED_KEY] === true;
}

/**
 * Apply trust for an imported collection. Collections without scripts are
 * returned unchanged; collections with scripts are marked untrusted unless the
 * importer was given explicit consent.
 */
export function applyImportedCollectionScriptTrust(
  collection: CollectionModel,
  trusted: boolean,
): CollectionModel {
  if (!collectionHasScripts(collection)) return collection;
  return withCollectionScriptsTrust(collection, trusted);
}

export function withCollectionScriptsTrust(
  collection: CollectionModel,
  trusted: boolean,
): CollectionModel {
  const raw = { ...(collection.raw ?? {}) };
  if (trusted) delete raw[COLLECTION_SCRIPTS_UNTRUSTED_KEY];
  else raw[COLLECTION_SCRIPTS_UNTRUSTED_KEY] = true;
  return { ...collection, raw };
}

export function collectionScriptGuardMessage(collection: CollectionModel): string {
  return `Scripts in the imported collection "${collection.name}" are disabled until you review them and choose "Enable scripts" in the Scripts tab.`;
}

export const SCRIPT_RUN_REQUEST_MAX_DEPTH = 3;

export interface ScriptRunRequestChain {
  depth: number;
  requestIds: string[];
}

export function initialScriptRunRequestChain(requestId: string): ScriptRunRequestChain {
  return { depth: 0, requestIds: requestId ? [requestId] : [] };
}

function findRequestForScript(collection: CollectionModel, requestId: string): RequestModel | null {
  let found: RequestModel | null = null;
  const walk = (items: CollectionModel['items']) => {
    for (const item of items) {
      if (found) return;
      if (item.kind === 'request') {
        if (item.id === requestId) found = item;
      } else {
        walk(item.items);
      }
    }
  };
  walk(collection.items);
  return found;
}

export function nextScriptRunRequestTarget(
  collection: CollectionModel,
  id: unknown,
  chain: ScriptRunRequestChain,
): { request: RequestModel; chain: ScriptRunRequestChain } {
  const requestId = String(id ?? '').trim();
  if (!requestId) throw new Error('rq.execution.runRequest() requires a saved request ID.');
  if (chain.depth >= SCRIPT_RUN_REQUEST_MAX_DEPTH) {
    throw new Error(
      `rq.execution.runRequest() can run at most ${SCRIPT_RUN_REQUEST_MAX_DEPTH} nested saved requests.`,
    );
  }
  const request = findRequestForScript(collection, requestId);
  if (!request) {
    throw new Error(`Saved request "${requestId}" was not found in this collection.`);
  }
  if (chain.requestIds.includes(request.id)) {
    throw new Error(
      `rq.execution.runRequest() cannot run saved request "${request.name}" recursively.`,
    );
  }
  return {
    request,
    chain: { depth: chain.depth + 1, requestIds: [...chain.requestIds, request.id] },
  };
}
