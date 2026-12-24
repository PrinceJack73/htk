import type { ExchangeRow, Header } from '@shared/contract';
import { splitUrl } from './format';

/** Single-select request-method dimension (mirrors Flutter CaptureMethodFilter). */
export type CaptureMethodFilter =
  | 'any'
  | 'get'
  | 'post'
  | 'put'
  | 'patch'
  | 'delete'
  | 'other';

/** Single-select response-status class dimension (mirrors Flutter CaptureStatusFilter). */
export type CaptureStatusFilter =
  | 'any'
  | 'success'
  | 'redirect'
  | 'clientError'
  | 'serverError';

export interface CaptureFilterState {
  method: CaptureMethodFilter;
  status: CaptureStatusFilter;
  /** Raw host text; matching trims it and ignores case. */
  host: string;
  /** Selected tags; a row matches when it carries at least one (OR). */
  tags: string[];
}

export const EMPTY_CAPTURE_FILTER: CaptureFilterState = {
  method: 'any',
  status: 'any',
  host: '',
  tags: [],
};

export const METHOD_FILTERS: CaptureMethodFilter[] = [
  'any',
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'other',
];

export const STATUS_FILTERS: CaptureStatusFilter[] = [
  'any',
  'success',
  'redirect',
  'clientError',
  'serverError',
];

export function methodFilterLabel(method: CaptureMethodFilter): string {
  switch (method) {
    case 'any':
      return 'Any';
    case 'get':
      return 'GET';
    case 'post':
      return 'POST';
    case 'put':
      return 'PUT';
    case 'patch':
      return 'PATCH';
    case 'delete':
      return 'DELETE';
    case 'other':
      return 'Other';
  }
}

export function statusFilterLabel(status: CaptureStatusFilter): string {
  switch (status) {
    case 'any':
      return 'Any';
    case 'success':
      return '2xx';
    case 'redirect':
      return '3xx';
    case 'clientError':
      return '4xx';
    case 'serverError':
      return '5xx';
  }
}

/** Representative status code for colouring a status chip. */
export function statusFilterSample(status: CaptureStatusFilter): number {
  switch (status) {
    case 'any':
      return 0;
    case 'success':
      return 200;
    case 'redirect':
      return 300;
    case 'clientError':
      return 400;
    case 'serverError':
      return 500;
  }
}

export function methodFilterParam(method: CaptureMethodFilter): string {
  if (method === 'any' || method === 'other') return '';
  return methodFilterLabel(method);
}

export function statusFilterClass(status: CaptureStatusFilter): number {
  switch (status) {
    case 'any':
      return 0;
    case 'success':
      return 2;
    case 'redirect':
      return 3;
    case 'clientError':
      return 4;
    case 'serverError':
      return 5;
  }
}

export function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase();
}

export function sameTag(a: string, b: string): boolean {
  return normalizeTag(a) === normalizeTag(b);
}

/** Normalise a comma/space separated tag field and drop duplicates. */
export function parseAnnotationTags(input: string): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const part of input.split(/[,\s]+/)) {
    const tag = part.trim();
    if (!tag) continue;
    const key = normalizeTag(tag);
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  return tags;
}

export interface CaptureTagCount {
  /** Display spelling: the first spelling seen for this tag. */
  tag: string;
  /** Number of exchanges carrying the tag, case-insensitively. */
  count: number;
  /** Stable key for widgets and selection. */
  key: string;
}

export function captureTagCounts(tagLists: Iterable<Iterable<string>>): CaptureTagCount[] {
  const counts = new Map<string, number>();
  const labels = new Map<string, string>();
  for (const tags of tagLists) {
    const seen = new Set<string>();
    for (const raw of tags) {
      const tag = raw.trim();
      if (!tag) continue;
      const key = normalizeTag(tag);
      if (seen.has(key)) continue;
      seen.add(key);
      counts.set(key, (counts.get(key) ?? 0) + 1);
      if (!labels.has(key)) labels.set(key, tag);
    }
  }
  return Array.from(counts.entries())
    .map(([key, count]) => ({ key, count, tag: labels.get(key) ?? key }))
    .sort((a, b) => a.key.localeCompare(b.key) || a.tag.localeCompare(b.tag));
}

export function isCaptureFilterActive(filter: CaptureFilterState): boolean {
  return (
    filter.method !== 'any' ||
    filter.status !== 'any' ||
    filter.host.trim().length > 0 ||
    filter.tags.some((tag) => tag.trim().length > 0)
  );
}

export function captureFilterSummary(filter: CaptureFilterState): string {
  const parts: string[] = [];
  if (filter.method !== 'any') parts.push(methodFilterLabel(filter.method));
  if (filter.status !== 'any') parts.push(statusFilterLabel(filter.status));
  const host = filter.host.trim();
  if (host) parts.push(`host ~ "${host}"`);
  const tags = filter.tags.map((tag) => tag.trim()).filter(Boolean).sort((a, b) => normalizeTag(a).localeCompare(normalizeTag(b)));
  if (tags.length > 0) parts.push(`tags: ${tags.join(', ')}`);
  return parts.length === 0 ? 'no filters' : parts.join(' · ');
}

export function captureFilterToJson(filter: CaptureFilterState): Record<string, unknown> {
  return {
    method: filter.method,
    status: filter.status,
    host: filter.host,
    tags: filter.tags.map((tag) => tag.trim()).filter(Boolean),
  };
}

export function captureFilterFromJson(raw: unknown): CaptureFilterState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...EMPTY_CAPTURE_FILTER, tags: [] };
  }
  const map = raw as Record<string, unknown>;
  const method = METHOD_FILTERS.includes(map.method as CaptureMethodFilter)
    ? (map.method as CaptureMethodFilter)
    : 'any';
  const status = STATUS_FILTERS.includes(map.status as CaptureStatusFilter)
    ? (map.status as CaptureStatusFilter)
    : 'any';
  const host = typeof map.host === 'string' ? map.host : '';
  const tags: string[] = [];
  if (Array.isArray(map.tags)) {
    const seen = new Set<string>();
    for (const value of map.tags) {
      if (typeof value !== 'string') continue;
      const tag = value.trim();
      if (!tag) continue;
      const key = normalizeTag(tag);
      if (seen.has(key)) continue;
      seen.add(key);
      tags.push(tag);
    }
  }
  return { method, status, host, tags };
}

export function sameFilter(a: CaptureFilterState, b: CaptureFilterState): boolean {
  if (a.method !== b.method || a.status !== b.status || a.host !== b.host) return false;
  const left = new Set(a.tags.map(normalizeTag));
  const right = new Set(b.tags.map(normalizeTag));
  if (left.size !== right.size) return false;
  for (const tag of left) if (!right.has(tag)) return false;
  return true;
}

export function exchangeHost(row: ExchangeRow): string {
  return splitUrl(row.url).host;
}

export function exchangePath(row: ExchangeRow): string {
  return splitUrl(row.url).path;
}

function matchesMethod(value: string, filter: CaptureMethodFilter): boolean {
  if (filter === 'any') return true;
  const upper = value.toUpperCase();
  if (filter === 'other') {
    return upper !== 'GET' && upper !== 'POST' && upper !== 'PUT' && upper !== 'PATCH' && upper !== 'DELETE';
  }
  return upper === filter.toUpperCase();
}

function matchesStatus(value: number, filter: CaptureStatusFilter): boolean {
  switch (filter) {
    case 'any':
      return true;
    case 'success':
      return value >= 200 && value < 300;
    case 'redirect':
      return value >= 300 && value < 400;
    case 'clientError':
      return value >= 400 && value < 500;
    case 'serverError':
      return value >= 500 && value < 600;
  }
}

function headerTextMatches(headers: Header[], needle: string): boolean {
  return headers.some(
    (header) =>
      header.name.toLowerCase().includes(needle) || header.value.toLowerCase().includes(needle),
  );
}

/** Local fallback search over what a row exposes (URL, headers, trailers). */
export function rowMatchesQuery(row: ExchangeRow, rawQuery: string): boolean {
  const needle = rawQuery.trim().toLowerCase();
  if (!needle) return true;
  if (
    row.url.toLowerCase().includes(needle) ||
    row.method.toLowerCase().includes(needle) ||
    String(row.status || '').includes(needle) ||
    row.id.toLowerCase().includes(needle) ||
    row.parentExchangeId.toLowerCase().includes(needle) ||
    row.httpVersion.toLowerCase().includes(needle)
  ) {
    return true;
  }
  return (
    headerTextMatches(row.requestHeaders, needle) ||
    headerTextMatches(row.responseHeaders, needle) ||
    headerTextMatches(row.requestTrailers, needle) ||
    headerTextMatches(row.trailers, needle)
  );
}

export function rowMatchesFilter(
  row: ExchangeRow,
  filter: CaptureFilterState,
  tags: Iterable<string> = [],
): boolean {
  if (!matchesMethod(row.method, filter.method)) return false;
  if (!matchesStatus(row.status, filter.status)) return false;
  const hostTerm = filter.host.trim().toLowerCase();
  if (hostTerm && !exchangeHost(row).toLowerCase().includes(hostTerm)) return false;
  const selected = new Set(filter.tags.map((tag) => tag.trim()).filter(Boolean).map(normalizeTag));
  if (selected.size > 0) {
    let matched = false;
    for (const tag of tags) {
      if (selected.has(normalizeTag(tag))) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}

export interface FilterRowsOptions {
  /** Only applied when includeQuery is true (local fallback or no server search). */
  query?: string;
  tagsOf?: (row: ExchangeRow) => Iterable<string>;
  includeQuery?: boolean;
}

export function filterExchanges(
  rows: ExchangeRow[],
  filter: CaptureFilterState,
  options: FilterRowsOptions = {},
): ExchangeRow[] {
  const { query = '', tagsOf, includeQuery = true } = options;
  const needle = includeQuery ? query.trim() : '';
  const hasFilter = isCaptureFilterActive(filter);
  if (!hasFilter && !needle) return rows;
  return rows.filter((row) => {
    if (!rowMatchesFilter(row, filter, tagsOf ? tagsOf(row) : [])) return false;
    if (needle && !rowMatchesQuery(row, needle)) return false;
    return true;
  });
}

// ---------------------------------------------------------------------------
// Saved views (~/.htk/views.json, compatible with the Flutter schema)
// ---------------------------------------------------------------------------

export interface SavedView {
  name: string;
  filter: CaptureFilterState;
}

export function savedViewFromJson(raw: unknown): SavedView | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const map = raw as Record<string, unknown>;
  if (typeof map.name !== 'string' || !map.name.trim()) return null;
  return { name: map.name.trim(), filter: captureFilterFromJson(map.filter) };
}

export function parseSavedViews(raw: string | null): SavedView[] {
  if (!raw) return [];
  try {
    const decoded: unknown = JSON.parse(raw);
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return [];
    const list = (decoded as Record<string, unknown>).views;
    if (!Array.isArray(list)) return [];
    const views: SavedView[] = [];
    for (const item of list) {
      const view = savedViewFromJson(item);
      if (view) views.push(view);
    }
    return views;
  } catch {
    return [];
  }
}

export function serializeSavedViews(views: SavedView[]): string {
  return JSON.stringify(
    {
      version: 1,
      views: views.map((view) => ({
        name: view.name,
        filter: captureFilterToJson(view.filter),
      })),
    },
    null,
    2,
  );
}

// ---------------------------------------------------------------------------
// Per-exchange annotations (~/.htk/annotations.json)
// ---------------------------------------------------------------------------

export interface ExchangeAnnotation {
  note: string;
  tags: string[];
}

export const EMPTY_ANNOTATION: ExchangeAnnotation = { note: '', tags: [] };

export function annotationKey(sessionId: string, exchangeId: string): string {
  return `${sessionId}/${exchangeId}`;
}

export function isAnnotationEmpty(annotation: ExchangeAnnotation): boolean {
  return annotation.note.trim().length === 0 && annotation.tags.length === 0;
}

export function annotationFromJson(raw: unknown): ExchangeAnnotation {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { note: '', tags: [] };
  const map = raw as Record<string, unknown>;
  const note = typeof map.note === 'string' ? map.note : '';
  const tags: string[] = [];
  if (Array.isArray(map.tags)) {
    for (const value of map.tags) {
      if (typeof value !== 'string') continue;
      const tag = value.trim();
      if (tag) tags.push(tag);
    }
  }
  return { note, tags };
}

export function parseAnnotationsDocument(raw: string | null): Record<string, ExchangeAnnotation> {
  if (!raw) return {};
  try {
    const decoded: unknown = JSON.parse(raw);
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return {};
    const annotations = (decoded as Record<string, unknown>).annotations;
    if (!annotations || typeof annotations !== 'object' || Array.isArray(annotations)) return {};
    const result: Record<string, ExchangeAnnotation> = {};
    for (const [key, value] of Object.entries(annotations as Record<string, unknown>)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      result[key] = annotationFromJson(value);
    }
    return result;
  } catch {
    return {};
  }
}

export function serializeAnnotationsDocument(
  annotations: Record<string, ExchangeAnnotation>,
): string {
  const entries: Record<string, { note: string; tags: string[] }> = {};
  for (const [key, value] of Object.entries(annotations)) {
    if (isAnnotationEmpty(value)) continue;
    entries[key] = { note: value.note, tags: value.tags };
  }
  return JSON.stringify({ annotations: entries }, null, 2);
}

/** Map exchange id -> tags across all annotated sessions (search spans sessions). */
export function tagsByExchangeId(
  annotations: Record<string, ExchangeAnnotation>,
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const [key, value] of Object.entries(annotations)) {
    if (value.tags.length === 0) continue;
    const slash = key.lastIndexOf('/');
    const id = slash < 0 ? key : key.slice(slash + 1);
    if (!id || result.has(id)) continue;
    result.set(id, value.tags);
  }
  return result;
}

export function annotationTagsForRow(
  annotations: Record<string, ExchangeAnnotation>,
  sessionId: string | null,
  row: ExchangeRow,
  searching: boolean,
): string[] {
  const fallback = tagsByExchangeId(annotations);
  if (sessionId) {
    const exact = annotations[annotationKey(sessionId, row.id)];
    if (exact) return exact.tags;
    if (!searching) return [];
  }
  return fallback.get(row.id) ?? [];
}

export function tagCountsForSession(
  annotations: Record<string, ExchangeAnnotation>,
  sessionId: string | null,
): CaptureTagCount[] {
  if (!sessionId) return [];
  const prefix = `${sessionId}/`;
  const lists: string[][] = [];
  for (const [key, value] of Object.entries(annotations)) {
    if (key.startsWith(prefix)) lists.push(value.tags);
  }
  return captureTagCounts(lists);
}

export function sessionTagKeys(
  annotations: Record<string, ExchangeAnnotation>,
  sessionId: string | null,
): Set<string> {
  const result = new Set<string>();
  if (!sessionId) return result;
  const prefix = `${sessionId}/`;
  for (const [key, value] of Object.entries(annotations)) {
    if (!key.startsWith(prefix)) continue;
    for (const tag of value.tags) {
      const key = normalizeTag(tag);
      if (key) result.add(key);
    }
  }
  return result;
}

/** Filter selected tags down to tags that exist in the given session. */
export function pruneInvalidTags(
  selected: string[],
  annotations: Record<string, ExchangeAnnotation>,
  sessionId: string | null,
): string[] {
  if (selected.length === 0) return selected;
  const valid = sessionTagKeys(annotations, sessionId);
  return selected.filter((tag) => valid.has(normalizeTag(tag)));
}
