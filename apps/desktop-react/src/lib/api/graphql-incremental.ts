/**
 * GraphQL incremental delivery (@defer / @stream) helpers.
 *
 * - Multipart/mixed incremental HTTP response parser (2022-08-24 spec and
 *   compatible servers).
 * - Incremental payload merge semantics: deferred object fields, streamed list
 *   items by index, nested/out-of-order paths, idempotent duplicates, merged
 *   errors/extensions and hasNext completion.
 * - Progressive response processor for multipart, SSE and regular JSON
 *   GraphQL responses.
 */

import { SseParser, type SseEvent } from './sse';

export const GRAPHQL_INCREMENTAL_ACCEPT =
  'multipart/mixed;deferSpec=20220824, application/json';

export type GraphqlIncrementalPathSegment = string | number;

export interface GraphqlIncrementalPatch {
  path?: GraphqlIncrementalPathSegment[];
  label?: string;
  data?: unknown;
  items?: unknown[];
  errors?: unknown[];
  extensions?: Record<string, unknown>;
  /** Non-standard convenience used by some servers for indexed stream items. */
  index?: number;
}

export interface GraphqlIncrementalPayload {
  data?: unknown;
  errors?: unknown[];
  extensions?: Record<string, unknown>;
  hasNext?: boolean;
  incremental?: GraphqlIncrementalPatch[];
  path?: GraphqlIncrementalPathSegment[];
  label?: string;
  items?: unknown[];
}

export interface GraphqlIncrementalMergeState {
  initialized: boolean;
  hasData: boolean;
  data: unknown;
  errors: unknown[];
  extensions: Record<string, unknown> | null;
  hasNext: boolean;
  completed: boolean;
  patchCount: number;
  labels: string[];
}

export function createGraphqlIncrementalMergeState(): GraphqlIncrementalMergeState {
  return {
    initialized: false,
    hasData: false,
    data: undefined,
    errors: [],
    extensions: null,
    hasNext: false,
    completed: false,
    patchCount: 0,
    labels: [],
  };
}

function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneValue(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = cloneValue(item);
    }
    return out as T;
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function cloneState(state: GraphqlIncrementalMergeState): GraphqlIncrementalMergeState {
  return {
    initialized: state.initialized,
    hasData: state.hasData,
    data: cloneValue(state.data),
    errors: cloneValue(state.errors),
    extensions: state.extensions ? cloneValue(state.extensions) : null,
    hasNext: state.hasNext,
    completed: state.completed,
    patchCount: state.patchCount,
    labels: [...state.labels],
  };
}

function deepMergeObjects(
  target: Record<string, unknown>,
  incoming: Record<string, unknown>,
): void {
  for (const [key, value] of Object.entries(incoming)) {
    const existing = target[key];
    if (isPlainObject(existing) && isPlainObject(value)) {
      deepMergeObjects(existing, value);
    } else {
      target[key] = cloneValue(value);
    }
  }
}

function mergeExtensions(
  state: GraphqlIncrementalMergeState,
  extensions: unknown,
): void {
  if (!isPlainObject(extensions)) return;
  if (!state.extensions) state.extensions = {};
  deepMergeObjects(state.extensions, extensions);
}

function normalizedPath(raw: unknown): GraphqlIncrementalPathSegment[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (segment): segment is GraphqlIncrementalPathSegment =>
      typeof segment === 'string' ||
      (typeof segment === 'number' && Number.isFinite(segment) && segment >= 0),
  );
}

/**
 * Resolve (creating missing containers when necessary) the object at `path`.
 * Numeric segments address array indices; string segments address object keys.
 */
function resolveContainer(
  state: GraphqlIncrementalMergeState,
  path: GraphqlIncrementalPathSegment[],
  warnings: string[],
): Record<string, unknown> | unknown[] | null {
  const firstIsIndex = typeof path[0] === 'number';
  if (!state.hasData || state.data == null || typeof state.data !== 'object') {
    if (path.length === 0 || (!firstIsIndex && path.length >= 0)) {
      state.data = {};
      state.hasData = true;
      state.initialized = true;
    }
  }
  if (path.length === 0) {
    if (!isPlainObject(state.data)) {
      if (Array.isArray(state.data)) {
        warnings.push('Cannot merge root GraphQL data into an array.');
        return null;
      }
      state.data = {};
      state.hasData = true;
    }
    return state.data as Record<string, unknown>;
  }
  if (!state.data || typeof state.data !== 'object') {
    state.data = firstIsIndex ? [] : {};
    state.hasData = true;
  }
  let current: unknown = state.data;
  for (let index = 0; index < path.length; index += 1) {
    const segment = path[index];
    const next = path[index + 1];
    if (typeof segment === 'number') {
      if (!Array.isArray(current)) {
        warnings.push(
          `Incremental path segment ${segment} addresses a non-array value.`,
        );
        return null;
      }
      if (current[segment] == null || typeof current[segment] !== 'object') {
        current[segment] = typeof next === 'number' ? [] : {};
      }
      current = current[segment];
    } else {
      if (!isPlainObject(current)) {
        warnings.push(
          `Incremental path segment "${segment}" addresses a non-object value.`,
        );
        return null;
      }
      if (current[segment] == null || typeof current[segment] !== 'object') {
        current[segment] = typeof next === 'number' ? [] : {};
      }
      current = current[segment];
    }
  }
  if (Array.isArray(current)) {
    warnings.push('Incremental patch target is an array, expected an object.');
    return null;
  }
  if (!isPlainObject(current)) {
    warnings.push('Incremental patch target is not an object.');
    return null;
  }
  return current;
}

function resolveArray(
  state: GraphqlIncrementalMergeState,
  path: GraphqlIncrementalPathSegment[],
  warnings: string[],
): unknown[] | null {
  if (path.length === 0) {
    if (!Array.isArray(state.data)) {
      if (state.data == null) {
        state.data = [];
        state.hasData = true;
        state.initialized = true;
      } else {
        warnings.push('Cannot apply stream items to the root object.');
        return null;
      }
    }
    return state.data as unknown[];
  }
  const parentPath = path.slice(0, -1);
  const last = path[path.length - 1];
  if (typeof last === 'number') {
    // A path ending in an index identifies the parent list; callers resolve
    // the parent list themselves.
    return resolveArray(state, parentPath, warnings);
  }
  const parent = resolveContainer(state, parentPath, warnings);
  if (!parent) return null;
  if (!isPlainObject(parent)) {
    warnings.push('Stream patch parent is not an object.');
    return null;
  }
  const existing = parent[last];
  if (existing == null) {
    const list: unknown[] = [];
    parent[last] = list;
    state.hasData = true;
    return list;
  }
  if (!Array.isArray(existing)) {
    warnings.push(`Stream patch target "${path.join('.')}" is not a list.`);
    return null;
  }
  return existing;
}

function applyDeferredData(
  state: GraphqlIncrementalMergeState,
  path: GraphqlIncrementalPathSegment[],
  data: unknown,
  warnings: string[],
): void {
  if (isPlainObject(data)) {
    const target = resolveContainer(state, path, warnings);
    if (!target || Array.isArray(target)) return;
    deepMergeObjects(target, data);
    state.hasData = true;
    state.initialized = true;
    return;
  }
  if (data === null && path.length > 0) {
    const containerParent = resolveContainer(state, path.slice(0, -1), warnings);
    const key = path[path.length - 1];
    if (isPlainObject(containerParent)) {
      containerParent[key] = null;
      state.hasData = true;
      state.initialized = true;
    }
    return;
  }
  warnings.push('Deferred patch data must be an object.');
}

function applyStreamItems(
  state: GraphqlIncrementalMergeState,
  path: GraphqlIncrementalPathSegment[],
  items: unknown[],
  explicitIndex: number | undefined,
  warnings: string[],
): void {
  if (!Array.isArray(items)) {
    warnings.push('Stream patch items must be an array.');
    return;
  }
  const last = path[path.length - 1];
  const hasIndexPath = typeof last === 'number';
  const listPath = hasIndexPath ? path.slice(0, -1) : path;
  const startIndex =
    typeof explicitIndex === 'number' && Number.isFinite(explicitIndex) && explicitIndex >= 0
      ? Math.trunc(explicitIndex)
      : hasIndexPath
        ? (last as number)
        : null;
  const list = resolveArray(state, hasIndexPath ? path : listPath, warnings);
  if (!list) return;
  if (startIndex === null) {
    for (const item of items) list.push(cloneValue(item));
  } else {
    // Indexed stream patch: overwriting the same index is idempotent and
    // patches can arrive out of order.
    for (let offset = 0; offset < items.length; offset += 1) {
      const index = startIndex + offset;
      while (list.length <= index) list.push(undefined);
      list[index] = cloneValue(items[offset]);
    }
  }
  state.hasData = true;
  state.initialized = true;
}

export interface GraphqlIncrementalMergeResult {
  state: GraphqlIncrementalMergeState;
  patchesApplied: number;
  errorsAdded: number;
  warnings: string[];
  changed: boolean;
}

export function mergeGraphqlIncrementalPayload(
  previous: GraphqlIncrementalMergeState,
  rawPayload: unknown,
): GraphqlIncrementalMergeResult {
  const state = cloneState(previous);
  const warnings: string[] = [];
  const payload = normalizeIncrementalPayload(rawPayload);
  if (!isPlainObject(payload)) {
    warnings.push('Incremental GraphQL payload is not a JSON object.');
    return { state, patchesApplied: 0, errorsAdded: 0, warnings, changed: false };
  }
  let changed = false;
  let patchesApplied = 0;
  let errorsAdded = 0;

  const explicitPatches: GraphqlIncrementalPatch[] = [];
  let singlePatch = false;
  if (Array.isArray(payload['incremental'])) {
    for (const rawPatch of payload['incremental']) {
      if (isPlainObject(rawPatch)) explicitPatches.push(rawPatch as GraphqlIncrementalPatch);
      else warnings.push('Ignored non-object incremental patch.');
    }
  } else if (
    Array.isArray(payload['items']) ||
    (Array.isArray(payload['path']) && [
      'data',
      'items',
      'errors',
      'extensions',
    ].some((key) => Object.prototype.hasOwnProperty.call(payload, key)))
  ) {
    singlePatch = true;
    explicitPatches.push(payload as GraphqlIncrementalPatch);
  }

  if (
    Object.prototype.hasOwnProperty.call(payload, 'data') &&
    !singlePatch
  ) {
    if (!state.hasData) {
      state.data = cloneValue(payload['data']);
      state.hasData = true;
    } else if (isPlainObject(state.data) && isPlainObject(payload['data'])) {
      deepMergeObjects(state.data, payload['data']);
    } else {
      state.data = cloneValue(payload['data']);
    }
    state.initialized = true;
    changed = true;
  }

  if (Array.isArray(payload['errors'])) {
    for (const error of payload['errors']) {
      state.errors.push(cloneValue(error));
      errorsAdded += 1;
    }
    if (payload['errors'].length > 0) changed = true;
  }
  if (isPlainObject(payload['extensions'])) {
    mergeExtensions(state, payload['extensions']);
    changed = true;
  }

  for (const patch of explicitPatches) {
    const path = normalizedPath(patch.path);
    const label = typeof patch.label === 'string' ? patch.label : '';
    if (label && !state.labels.includes(label)) state.labels.push(label);
    if (Object.prototype.hasOwnProperty.call(patch, 'items') && Array.isArray(patch.items)) {
      const index =
        typeof patch.index === 'number' && Number.isFinite(patch.index)
          ? patch.index
          : undefined;
      applyStreamItems(state, path, patch.items, index, warnings);
      changed = true;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'data')) {
      applyDeferredData(state, path, patch.data, warnings);
      changed = true;
    }
    if (Array.isArray(patch.errors)) {
      for (const error of patch.errors) {
        state.errors.push(cloneValue(error));
        errorsAdded += 1;
      }
      if (patch.errors.length > 0) changed = true;
    }
    if (isPlainObject(patch.extensions)) {
      mergeExtensions(state, patch.extensions);
      changed = true;
    }
    state.patchCount += 1;
    patchesApplied += 1;
  }

  if (typeof payload['hasNext'] === 'boolean') {
    state.hasNext = payload['hasNext'];
  }
  const wasCompleted = state.completed;
  state.completed = !state.hasNext;
  if (state.completed !== wasCompleted) changed = true;
  return { state, patchesApplied, errorsAdded, warnings, changed };
}

/** Mark an incremental response complete when the underlying stream ends. */
export function finishGraphqlIncrementalState(
  previous: GraphqlIncrementalMergeState,
): GraphqlIncrementalMergeState {
  const state = cloneState(previous);
  state.hasNext = false;
  state.completed = true;
  return state;
}

/** Build a regular GraphQL response envelope from merged incremental state. */
export function graphqlIncrementalEnvelope(
  state: GraphqlIncrementalMergeState,
): Record<string, unknown> {
  const envelope: Record<string, unknown> = {};
  if (state.hasData) envelope.data = cloneValue(state.data);
  if (state.errors.length > 0) envelope.errors = cloneValue(state.errors);
  if (state.extensions && Object.keys(state.extensions).length > 0) {
    envelope.extensions = cloneValue(state.extensions);
  }
  return envelope;
}

/** Unwrap `{ payload: ... }` SSE/event envelopes used by some servers. */
export function normalizeIncrementalPayload(raw: unknown): unknown {
  let value = raw;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      value = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!isPlainObject(value)) return value;
  const keys = Object.keys(value);
  if (
    keys.length === 1 &&
    keys[0] === 'payload'
  ) {
    return normalizeIncrementalPayload(value['payload']);
  }
  if (
    Object.prototype.hasOwnProperty.call(value, 'payload') &&
    !('data' in value) &&
    !('errors' in value) &&
    !('incremental' in value)
  ) {
    return normalizeIncrementalPayload(value['payload']);
  }
  return value;
}

// ---------------------------------------------------------------------------
// multipart/mixed parsing
// ---------------------------------------------------------------------------

export function parseMultipartBoundary(contentType: string): string | null {
  const parts = String(contentType ?? '').split(';');
  for (let index = 1; index < parts.length; index += 1) {
    const part = parts[index].trim();
    const equals = part.indexOf('=');
    if (equals <= 0) continue;
    const name = part.slice(0, equals).trim().toLowerCase();
    if (name !== 'boundary') continue;
    let value = part.slice(equals + 1).trim();
    if (value.startsWith('"')) {
      value = value.slice(1);
      if (value.endsWith('"')) value = value.slice(0, -1);
      value = value.replace(/\\(.)/g, '$1');
    }
    return value || null;
  }
  return null;
}

export interface MultipartRawPart {
  headers: Record<string, string>;
  body: string;
}

type MultipartState = 'preamble' | 'afterBoundary' | 'headers' | 'body' | 'done';

export class MultipartMixedParser {
  private readonly marker: string;
  private buffer = '';
  private state: MultipartState = 'preamble';
  private headers: Record<string, string> = {};
  readonly errors: string[] = [];

  constructor(boundary: string) {
    this.marker = `--${boundary}`;
  }

  private trimPreamble(): boolean {
    let search = 0;
    for (;;) {
      const index = this.buffer.indexOf(this.marker, search);
      if (index < 0) {
        const keep = this.marker.length + 4;
        if (this.buffer.length > keep) this.buffer = this.buffer.slice(-keep);
        return false;
      }
      if (
        index === 0 ||
        this.buffer[index - 1] === '\n' ||
        this.buffer[index - 1] === '\r'
      ) {
        this.buffer = this.buffer.slice(index);
        return true;
      }
      search = index + 1;
    }
  }

  private parseHeaders(text: string): Record<string, string> {
    const headers: Record<string, string> = {};
    for (const line of text.split(/\r\n|\n/)) {
      const colon = line.indexOf(':');
      if (colon <= 0) continue;
      headers[line.slice(0, colon).trim().toLowerCase()] = line
        .slice(colon + 1)
        .trim();
    }
    return headers;
  }

  private isDone(): boolean {
    return this.state === 'done';
  }

  push(chunk: string): MultipartRawPart[] {
    if (!chunk || this.isDone()) return [];
    this.buffer += chunk;
    const out: MultipartRawPart[] = [];
    for (;;) {
      if (this.isDone()) break;
      if (this.state === 'preamble') {
        if (!this.trimPreamble()) break;
        this.state = 'afterBoundary';
        continue;
      }
      if (this.state === 'afterBoundary') {
        if (!this.buffer.startsWith(this.marker)) {
          this.errors.push('Expected a multipart boundary marker.');
          this.state = 'done';
          break;
        }
        const rest = this.buffer.slice(this.marker.length);
        if (rest.startsWith('--')) {
          this.buffer = rest.slice(2);
          this.state = 'done';
          break;
        }
        if (rest.length === 0) break;
        let newline = -1;
        let skip = 0;
        for (let index = 0; index < rest.length; index += 1) {
          if (rest[index] === '\n') {
            newline = index;
            skip = 1;
            break;
          }
          if (rest[index] === '\r') {
            if (index === rest.length - 1) {
              newline = -2;
              break;
            }
            newline = index;
            skip = rest[index + 1] === '\n' ? 2 : 1;
            break;
          }
        }
        if (newline === -2) break;
        if (newline < 0) {
          if (rest.length > 4096) {
            this.errors.push('Malformed multipart boundary line.');
            this.state = 'done';
          }
          break;
        }
        const boundarySuffix = rest.slice(0, newline).trim();
        if (boundarySuffix !== '') {
          this.errors.push('Ignored unexpected multipart boundary padding.');
        }
        this.buffer = rest.slice(newline + skip);
        this.headers = {};
        this.state = 'headers';
        continue;
      }
      if (this.state === 'headers') {
        if (this.buffer.startsWith('\r\n')) {
          this.buffer = this.buffer.slice(2);
          this.state = 'body';
          continue;
        }
        if (this.buffer.startsWith('\n')) {
          this.buffer = this.buffer.slice(1);
          this.state = 'body';
          continue;
        }
        const crlf = this.buffer.indexOf('\r\n\r\n');
        const lf = this.buffer.indexOf('\n\n');
        let headerEnd = -1;
        let headerSep = 0;
        if (crlf >= 0 && (lf < 0 || crlf < lf)) {
          headerEnd = crlf;
          headerSep = 4;
        } else if (lf >= 0) {
          headerEnd = lf;
          headerSep = 2;
        }
        if (headerEnd < 0) {
          if (this.buffer.length > 64 * 1024) {
            this.errors.push('Multipart part headers are too large.');
            this.state = 'done';
          }
          break;
        }
        this.headers = this.parseHeaders(this.buffer.slice(0, headerEnd));
        this.buffer = this.buffer.slice(headerEnd + headerSep);
        this.state = 'body';
        continue;
      }
      // body
      let delimiter = -1;
      let delimiterPrefix = 0;
      if (this.buffer.startsWith(this.marker)) {
        delimiter = 0;
        delimiterPrefix = 0;
      } else {
        const crlf = this.buffer.indexOf(`\r\n${this.marker}`);
        const lf = this.buffer.indexOf(`\n${this.marker}`);
        if (crlf >= 0 && (lf < 0 || crlf <= lf)) {
          delimiter = crlf;
          delimiterPrefix = 2;
        } else if (lf >= 0) {
          delimiter = lf;
          delimiterPrefix = 1;
        }
      }
      if (delimiter < 0) break;
      const body = this.buffer.slice(0, delimiter);
      this.buffer = this.buffer.slice(delimiter + delimiterPrefix);
      out.push({ headers: { ...this.headers }, body });
      this.headers = {};
      this.state = 'afterBoundary';
    }
    return out;
  }

  finish(): MultipartRawPart[] {
    const out: MultipartRawPart[] = [];
    if (this.state === 'body' && this.buffer.trim() !== '') {
      out.push({ headers: { ...this.headers }, body: this.buffer });
      this.headers = {};
    }
    this.buffer = '';
    this.state = 'done';
    return out;
  }
}

export type IncrementalContentMode = 'multipart' | 'sse' | 'json';

export interface IncrementalContentTypeInfo {
  mode: IncrementalContentMode;
  boundary?: string;
}

export function parseGraphqlIncrementalContentType(
  contentType: string,
): IncrementalContentTypeInfo {
  const lower = String(contentType ?? '').toLowerCase();
  if (lower.includes('text/event-stream')) return { mode: 'sse' };
  if (lower.includes('multipart/mixed')) {
    const boundary = parseMultipartBoundary(contentType) ?? '-';
    return { mode: 'multipart', boundary };
  }
  return { mode: 'json' };
}

export interface IncrementalSseGraphqlAction {
  kind:
    | 'next'
    | 'incremental'
    | 'complete'
    | 'error'
    | 'ignored'
    | 'malformed';
  payload?: unknown;
  raw?: string;
  error?: string;
}

/** Interpret one SSE event carrying a GraphQL execution/incremental result. */
export function interpretGraphqlIncrementalSseEvent(
  event: Pick<SseEvent, 'event' | 'data'>,
): IncrementalSseGraphqlAction {
  const eventName = (event.event || 'message').trim().toLowerCase();
  const raw = event.data ?? '';
  if (eventName === 'complete') {
    return { kind: 'complete', payload: raw ? safeJsonParse(raw) : undefined };
  }
  if (eventName === 'error') {
    const parsed = raw ? safeJsonParse(raw) : undefined;
    return {
      kind: 'error',
      payload: parsed ?? raw,
      raw,
      error:
        typeof parsed === 'string'
          ? parsed
          : parsed && typeof parsed === 'object'
            ? JSON.stringify(parsed)
            : raw || 'SSE error event',
    };
  }
  if (!raw.trim()) return { kind: 'ignored' };
  if (raw.trim() === '[DONE]') return { kind: 'complete' };
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch (error) {
    return {
      kind: 'malformed',
      raw,
      error: `Malformed GraphQL SSE event JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const normalized = normalizeIncrementalPayload(decoded);
  if (isPlainObject(normalized) && Array.isArray(normalized['incremental'])) {
    return { kind: 'incremental', payload: normalized, raw };
  }
  if (eventName === 'next' || eventName === 'message' || eventName === 'data') {
    if (
      isPlainObject(normalized) &&
      ['data', 'errors', 'incremental', 'hasNext'].some((key) => key in normalized)
    ) {
      return {
        kind: isPlainObject(normalized) && 'hasNext' in normalized ? 'incremental' : 'next',
        payload: normalized,
        raw,
      };
    }
    return { kind: 'next', payload: normalized, raw };
  }
  return { kind: 'ignored', payload: normalized, raw };
}

function safeJsonParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export interface GraphqlIncrementalProcessorUpdate {
  state: GraphqlIncrementalMergeState;
  changed: boolean;
  warnings: string[];
}

export interface GraphqlIncrementalUiState {
  active: boolean;
  completed: boolean;
  cancelled: boolean;
  hasNext: boolean;
  patchCount: number;
  errorCount: number;
  transport: IncrementalContentMode;
  labels: string[];
  malformedCount: number;
  receivedBytes: number;
  route?: 'proxy' | 'direct';
  fallbackReason?: string;
  exchangeId?: string;
  lastWarning?: string;
}

export interface GraphqlIncrementalMalformedEvent {
  transport: IncrementalContentMode;
  raw: string;
  error: string;
}

/**
 * Feed raw HTTP response bytes (in any chunking) and produce merged GraphQL
 * snapshots after each parsed patch. Handles multipart/mixed, SSE incremental
 * delivery and regular JSON responses.
 */
export class GraphqlIncrementalResponseProcessor {
  private mode: IncrementalContentMode = 'json';
  private boundary = '-';
  private readonly decoder = new TextDecoder('utf-8', { fatal: false });
  private multipart: MultipartMixedParser | null = null;
  private sse: SseParser | null = null;
  private rawText = '';
  private state = createGraphqlIncrementalMergeState();
  private pendingWarnings: string[] = [];
  private malformed: GraphqlIncrementalMalformedEvent[] = [];

  constructor(contentType = '') {
    if (contentType) this.setContentType(contentType);
  }

  setContentType(contentType: string): IncrementalContentTypeInfo {
    const info = parseGraphqlIncrementalContentType(contentType);
    this.mode = info.mode;
    if (info.mode === 'multipart') {
      this.boundary = info.boundary ?? '-';
      this.multipart = new MultipartMixedParser(this.boundary);
    } else if (info.mode === 'sse') {
      this.sse = new SseParser();
    }
    return info;
  }

  get transport(): IncrementalContentMode {
    return this.mode;
  }

  get mergeState(): GraphqlIncrementalMergeState {
    return this.state;
  }

  get malformedEvents(): GraphqlIncrementalMalformedEvent[] {
    return [...this.malformed];
  }

  get rawResponseText(): string {
    return this.rawText;
  }

  private applyPayload(
    rawPayload: unknown,
  ): GraphqlIncrementalProcessorUpdate[] {
    const result = mergeGraphqlIncrementalPayload(this.state, rawPayload);
    this.state = result.state;
    this.pendingWarnings.push(...result.warnings);
    if (!result.changed && result.warnings.length > 0) {
      const warnings = [...this.pendingWarnings];
      this.pendingWarnings = [];
      return [{ state: this.state, changed: false, warnings }];
    }
    if (!result.changed) return [];
    const warnings = [...this.pendingWarnings];
    this.pendingWarnings = [];
    return [{ state: this.state, changed: true, warnings }];
  }

  private applyMultipartParts(
    parts: MultipartRawPart[],
  ): GraphqlIncrementalProcessorUpdate[] {
    const updates: GraphqlIncrementalProcessorUpdate[] = [];
    for (const part of parts) {
      const body = part.body;
      if (!body.trim()) continue;
      let decoded: unknown;
      try {
        decoded = JSON.parse(body);
      } catch (error) {
        this.malformed.push({
          transport: 'multipart',
          raw: body.slice(0, 512),
          error: `Malformed multipart JSON part: ${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }
      updates.push(...this.applyPayload(decoded));
    }
    return updates;
  }

  private applySseEvents(events: SseEvent[]): GraphqlIncrementalProcessorUpdate[] {
    const updates: GraphqlIncrementalProcessorUpdate[] = [];
    for (const event of events) {
      const action = interpretGraphqlIncrementalSseEvent(event);
      if (action.kind === 'ignored') continue;
      if (action.kind === 'complete') {
        continue;
      }
      if (action.kind === 'error') {
        this.malformed.push({
          transport: 'sse',
          raw: event.data.slice(0, 512),
          error: action.error ?? 'GraphQL SSE error event',
        });
        continue;
      }
      if (action.kind === 'malformed') {
        this.malformed.push({
          transport: 'sse',
          raw: action.raw?.slice(0, 512) ?? '',
          error: action.error ?? 'Malformed GraphQL SSE event',
        });
        continue;
      }
      updates.push(...this.applyPayload(action.payload));
    }
    return updates;
  }

  private textChunk(chunk: string): GraphqlIncrementalProcessorUpdate[] {
    if (!chunk) return [];
    this.rawText += chunk;
    if (this.mode === 'json') return [];
    if (this.mode === 'multipart') {
      if (!this.multipart) this.multipart = new MultipartMixedParser(this.boundary);
      const parts = this.multipart.push(chunk);
      const updates = this.applyMultipartParts(parts);
      if (this.multipart.errors.length > 0) {
        for (const error of this.multipart.errors.splice(0)) {
          this.malformed.push({ transport: 'multipart', raw: '', error });
        }
      }
      return updates;
    }
    if (!this.sse) this.sse = new SseParser();
    return this.applySseEvents(this.sse.push(chunk));
  }

  /** Feed raw response bytes (UTF-8). */
  pushBytes(bytes: Uint8Array): GraphqlIncrementalProcessorUpdate[] {
    if (bytes.length === 0) return [];
    return this.textChunk(this.decoder.decode(bytes, { stream: true }));
  }

  /** Feed decoded text (useful for tests without byte encoding). */
  pushText(text: string): GraphqlIncrementalProcessorUpdate[] {
    if (!text) return [];
    return this.textChunk(text);
  }

  finish(): GraphqlIncrementalProcessorUpdate[] {
    const trailing = this.decoder.decode();
    const updates: GraphqlIncrementalProcessorUpdate[] = [];
    if (trailing) updates.push(...this.textChunk(trailing));
    if (this.mode === 'multipart' && this.multipart) {
      updates.push(...this.applyMultipartParts(this.multipart.finish()));
      if (this.multipart.errors.length > 0) {
        for (const error of this.multipart.errors.splice(0)) {
          this.malformed.push({ transport: 'multipart', raw: '', error });
        }
      }
    } else if (this.mode === 'sse' && this.sse) {
      updates.push(...this.applySseEvents(this.sse.finish()));
    } else if (this.mode === 'json') {
      const text = this.rawText.trim();
      if (text) {
        let decoded: unknown;
        try {
          decoded = JSON.parse(text);
          updates.push(...this.applyPayload(decoded));
        } catch (error) {
          this.malformed.push({
            transport: 'json',
            raw: text.slice(0, 512),
            error: `Response body is not valid GraphQL JSON: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }
    }
    const wasCompleted = this.state.completed;
    this.state = finishGraphqlIncrementalState(this.state);
    if (!wasCompleted) {
      const warnings = [...this.pendingWarnings];
      this.pendingWarnings = [];
      updates.push({ state: this.state, changed: true, warnings });
    }
    return updates;
  }
}
