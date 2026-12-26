/**
 * Shared capture annotations and API team notes.
 *
 * Pure model/merge functions plus the typed relay client used by the desktop
 * renderer (over `window.htk.http.request`, never direct renderer fetch).
 *
 * Local state is persisted in `~/.htk/shared_notes.json` (one workspace at a
 * time) with `~/.htk/team_identity.json` holding the local author id/name.
 * Capture annotations are keyed by a stable fingerprint
 * `capture:<METHOD> <host><path>` (no query string, fragment or credentials)
 * because daemon session/exchange ids are local to a capture session. API
 * team comments are keyed by `api:<collectionId>:<requestId>`.
 */
import type { ExchangeRow, HttpRequestParams, HttpResponseData } from '@shared/contract';
import { normalizeTag, type ExchangeAnnotation } from './capture-filter';
import {
  bridgeStorage,
  normalizeTeamRelayUrl,
  teamRelayUrlProblem,
  workspaceKeyProblem,
  type SecretsLike,
  type StorageLike,
  type TeamShareSettings,
} from './stores';
import { base64ToUtf8, utf8ToBase64 } from './team-bundle';

export const SHARED_NOTES_FORMAT = 'htk.shared-notes';
export const SHARED_NOTES_VERSION = 1;
export const SHARED_NOTES_FILE = 'shared_notes.json';
export const TEAM_IDENTITY_FILE = 'team_identity.json';
export const MAX_SYNC_BATCH = 500;
export const MAX_NOTE_CHARS = 20_000;

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

export interface SharedIdentity {
  /** Stable local author id sent with notes (not a secret). */
  id: string;
  /** Display name shown next to shared notes/comments. */
  name: string;
}

function randomIdentityId(): string {
  const bytes = new Uint8Array(12);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  return `user_${Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')}`;
}

function validIdentityId(value: string): boolean {
  return /^[A-Za-z0-9._:-]{1,128}$/.test(value);
}

export function normalizeIdentityName(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : '';
  const clipped = value.slice(0, 128);
  return clipped || 'You';
}

export function parseIdentity(raw: unknown): SharedIdentity | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const map = raw as Record<string, unknown>;
  const rawId = typeof map.id === 'string' ? map.id.trim() : '';
  return {
    id: validIdentityId(rawId) ? rawId : randomIdentityId(),
    name: normalizeIdentityName(map.name),
  };
}

export function defaultIdentity(): SharedIdentity {
  return { id: randomIdentityId(), name: 'You' };
}

export class SharedIdentityStore {
  constructor(private readonly storage: StorageLike = bridgeStorage()) {}

  async load(): Promise<SharedIdentity> {
    try {
      const text = await this.storage.read(TEAM_IDENTITY_FILE);
      if (text?.trim()) {
        const parsed = parseIdentity(JSON.parse(text));
        if (parsed) {
          const identity = {
            id: validIdentityId(parsed.id) ? parsed.id : randomIdentityId(),
            name: normalizeIdentityName(parsed.name),
          };
          await this.save(identity);
          return identity;
        }
      }
    } catch {
      // Fall through and create a fresh local identity.
    }
    const identity = defaultIdentity();
    await this.save(identity).catch(() => undefined);
    return identity;
  }

  async save(identity: SharedIdentity): Promise<void> {
    const normalized: SharedIdentity = {
      id: validIdentityId(identity.id) ? identity.id : randomIdentityId(),
      name: normalizeIdentityName(identity.name),
    };
    await this.storage.write(
      TEAM_IDENTITY_FILE,
      `${JSON.stringify(
        { version: 1, id: normalized.id, name: normalized.name },
        null,
        2,
      )}\n`,
    );
  }
}

export interface SharedNoteAuthor {
  id: string;
  name: string;
}

// ---------------------------------------------------------------------------
// Stable targets / ids
// ---------------------------------------------------------------------------

/**
 * Stable fingerprint for a captured exchange. Keeps method, host and path
 * only: query strings, fragments and URL credentials never enter shared
 * notes or the relay.
 */
export function exchangeFingerprint(row: Pick<ExchangeRow, 'method' | 'url'>): string {
  const method = (row.method || 'GET').trim().toUpperCase() || 'GET';
  let host = '';
  let path = '/';
  try {
    const parsed = new URL(row.url);
    host = parsed.host.toLowerCase();
    path = parsed.pathname || '/';
  } catch {
    const raw = (row.url || '').trim();
    const withoutFragment = raw.split('#')[0] ?? '';
    const withoutQuery = withoutFragment.split('?')[0] ?? '';
    const slash = withoutQuery.indexOf('://');
    if (slash >= 0) {
      const rest = withoutQuery.slice(slash + 3);
      const pathStart = rest.indexOf('/');
      host = (pathStart >= 0 ? rest.slice(0, pathStart) : rest).toLowerCase();
      path = pathStart >= 0 ? rest.slice(pathStart) || '/' : '/';
    } else {
      path = withoutQuery || '/';
    }
  }
  return `capture:${method} ${host}${path}`;
}

/** Deterministic 64-bit-ish hash (two mixed 32-bit FNV passes) as hex. */
export function stableHashHex(value: string): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193) >>> 0;
    second = Math.imul(second ^ code, 0x85ebca6b) >>> 0;
    second = (second ^ (second >>> 13)) >>> 0;
  }
  return `${first.toString(16).padStart(8, '0')}${second.toString(16).padStart(8, '0')}`;
}

export function captureAnnotationId(target: string): string {
  return `cap_${stableHashHex(target)}`;
}

export function apiCommentTarget(collectionId: string, requestId: string): string {
  return `api:${encodeURIComponent(collectionId)}:${encodeURIComponent(requestId)}`;
}

export function normalizeSharedTags(tags: Iterable<string>): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of tags) {
    const tag = String(raw ?? '').trim();
    if (!tag) continue;
    const key = normalizeTag(tag);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(tag.slice(0, 64));
    if (result.length >= 64) break;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Local state
// ---------------------------------------------------------------------------

export type SharedNoteKind = 'capture-annotation' | 'api-comment';

export interface SharedNoteRecord {
  id: string;
  kind: SharedNoteKind;
  target: string;
  note: string;
  tags: string[];
  authorId: string;
  authorName: string;
  createdAtUnixMs: number;
  updatedAtUnixMs: number;
  /** Last server revision this client saw; the optimistic-concurrency base. */
  revision: number;
  deleted: boolean;
}

export interface SharedConflictSnapshot {
  note: string;
  tags: string[];
  authorName: string;
  updatedAtUnixMs: number;
  deleted: boolean;
  revision: number;
}

export interface SharedConflict {
  id: string;
  kind: SharedNoteKind;
  target: string;
  resolution: 'local-wins' | 'server-wins';
  detectedAtUnixMs: number;
  message: string;
  local: SharedConflictSnapshot | null;
  server: SharedConflictSnapshot | null;
}

export interface SharedNotesState {
  version: 1;
  workspaceKey: string;
  /** Last server workspace revision seen. */
  revision: number;
  records: Record<string, SharedNoteRecord>;
  /** Offline queue: ids with local changes not yet acknowledged by the relay. */
  pending: string[];
  conflicts: Record<string, SharedConflict>;
  lastSyncAtUnixMs: number | null;
  lastSyncError: string | null;
}

export function emptySharedNotesState(workspaceKey = ''): SharedNotesState {
  return {
    version: 1,
    workspaceKey,
    revision: 0,
    records: {},
    pending: [],
    conflicts: {},
    lastSyncAtUnixMs: null,
    lastSyncError: null,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function finiteNonNegative(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.trunc(value);
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return 0;
}

function stringValue(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function recordFromJson(raw: unknown): SharedNoteRecord | null {
  if (!isObject(raw)) return null;
  const id = stringValue(raw.id).trim();
  const kind = raw.kind;
  if (!id || (kind !== 'capture-annotation' && kind !== 'api-comment')) return null;
  const target = stringValue(raw.target).trim();
  if (!target) return null;
  const tags = Array.isArray(raw.tags)
    ? normalizeSharedTags(raw.tags.filter((tag): tag is string => typeof tag === 'string'))
    : [];
  return {
    id,
    kind,
    target,
    note: stringValue(raw.note),
    tags,
    authorId: stringValue(raw.authorId ?? raw.author_id).trim() || 'unknown',
    authorName:
      stringValue(raw.authorName ?? raw.author_name).trim() || 'Unknown',
    createdAtUnixMs: finiteNonNegative(raw.createdAtUnixMs ?? raw.created_at_unix_ms),
    updatedAtUnixMs: finiteNonNegative(raw.updatedAtUnixMs ?? raw.updated_at_unix_ms),
    revision: finiteNonNegative(raw.revision),
    deleted: raw.deleted === true,
  };
}

function conflictFromJson(raw: unknown): SharedConflict | null {
  if (!isObject(raw)) return null;
  const id = stringValue(raw.id).trim();
  const kind = raw.kind;
  if (!id || (kind !== 'capture-annotation' && kind !== 'api-comment')) return null;
  const snapshot = (value: unknown): SharedConflictSnapshot | null => {
    if (!isObject(value)) return null;
    return {
      note: stringValue(value.note),
      tags: Array.isArray(value.tags)
        ? normalizeSharedTags(
            value.tags.filter((tag): tag is string => typeof tag === 'string'),
          )
        : [],
      authorName: stringValue(value.authorName).trim() || 'Unknown',
      updatedAtUnixMs: finiteNonNegative(value.updatedAtUnixMs),
      deleted: value.deleted === true,
      revision: finiteNonNegative(value.revision),
    };
  };
  return {
    id,
    kind,
    target: stringValue(raw.target).trim(),
    resolution: raw.resolution === 'local-wins' ? 'local-wins' : 'server-wins',
    detectedAtUnixMs: finiteNonNegative(raw.detectedAtUnixMs),
    message: stringValue(raw.message),
    local: snapshot(raw.local),
    server: snapshot(raw.server),
  };
}

export function parseSharedNotesDocument(raw: string | null): SharedNotesState {
  if (!raw?.trim()) return emptySharedNotesState();
  try {
    const decoded: unknown = JSON.parse(raw);
    if (!isObject(decoded)) return emptySharedNotesState();
    if (decoded.format !== undefined && decoded.format !== SHARED_NOTES_FORMAT) {
      return emptySharedNotesState();
    }
    if (
      decoded.version !== undefined &&
      finiteNonNegative(decoded.version) > SHARED_NOTES_VERSION
    ) {
      return emptySharedNotesState();
    }
    const workspaceKey = stringValue(decoded.workspaceKey ?? decoded.workspace).trim();
    const records: Record<string, SharedNoteRecord> = {};
    if (isObject(decoded.records)) {
      for (const [key, value] of Object.entries(decoded.records)) {
        const record = recordFromJson(value);
        if (record) records[key] = record;
      }
    }
    const pending: string[] = [];
    const pendingSeen = new Set<string>();
    if (Array.isArray(decoded.pending)) {
      for (const value of decoded.pending) {
        if (typeof value !== 'string' || pendingSeen.has(value)) continue;
        if (!records[value]) continue;
        pendingSeen.add(value);
        pending.push(value);
      }
    }
    for (const id of Object.keys(records)) {
      if (records[id].revision === 0 && !pendingSeen.has(id)) {
        // Unsynchronised local records (including local tombstones) always
        // stay queued.
        pendingSeen.add(id);
        pending.push(id);
      }
    }
    const conflicts: Record<string, SharedConflict> = {};
    if (isObject(decoded.conflicts)) {
      for (const [key, value] of Object.entries(decoded.conflicts)) {
        const conflict = conflictFromJson(value);
        if (conflict) conflicts[key] = conflict;
      }
    }
    const rawLastSync = decoded.lastSyncAtUnixMs;
    const lastSyncAtUnixMs =
      typeof rawLastSync === 'number' &&
      Number.isFinite(rawLastSync) &&
      rawLastSync > 0
        ? Math.trunc(rawLastSync)
        : null;
    return {
      version: 1,
      workspaceKey,
      revision: finiteNonNegative(decoded.revision),
      records,
      pending,
      conflicts,
      lastSyncAtUnixMs,
      lastSyncError:
        typeof decoded.lastSyncError === 'string' && decoded.lastSyncError
          ? decoded.lastSyncError
          : null,
    };
  } catch {
    return emptySharedNotesState();
  }
}

export function serializeSharedNotesDocument(state: SharedNotesState): string {
  return `${JSON.stringify(
    {
      format: SHARED_NOTES_FORMAT,
      version: SHARED_NOTES_VERSION,
      workspace: state.workspaceKey,
      revision: state.revision,
      records: state.records,
      pending: state.pending,
      conflicts: state.conflicts,
      lastSyncAtUnixMs: state.lastSyncAtUnixMs,
      lastSyncError: state.lastSyncError,
    },
    null,
    2,
  )}\n`;
}

export function ensureWorkspaceState(
  state: SharedNotesState,
  workspaceKey: string,
): SharedNotesState {
  const normalized = workspaceKey.trim();
  if (state.workspaceKey === normalized) return state;
  return emptySharedNotesState(normalized);
}

// ---------------------------------------------------------------------------
// Local mutations
// ---------------------------------------------------------------------------

function addPending(pending: string[], id: string): string[] {
  return pending.includes(id) ? pending : [...pending, id];
}

function withoutPending(pending: string[], ids: Iterable<string>): string[] {
  const remove = new Set(ids);
  return pending.filter((id) => !remove.has(id));
}

function withoutConflict(
  conflicts: Record<string, SharedConflict>,
  id: string,
): Record<string, SharedConflict> {
  if (!conflicts[id]) return conflicts;
  const next = { ...conflicts };
  delete next[id];
  return next;
}

function nextUpdatedAt(existing: SharedNoteRecord | undefined, nowUnixMs: number): number {
  const now = Math.max(1, Math.trunc(nowUnixMs));
  return existing ? Math.max(now, existing.updatedAtUnixMs + 1) : now;
}

function authorFields(author: SharedNoteAuthor): { authorId: string; authorName: string } {
  return {
    authorId: author.id.trim() || 'unknown',
    authorName: normalizeIdentityName(author.name),
  };
}

export function upsertCaptureAnnotation(
  state: SharedNotesState,
  input: {
    target: string;
    note: string;
    tags: string[];
    author: SharedNoteAuthor;
    nowUnixMs: number;
  },
): SharedNotesState {
  const target = input.target.trim();
  if (!target) return state;
  const id = captureAnnotationId(target);
  const existing = state.records[id];
  const note = input.note.trim();
  const tags = normalizeSharedTags(input.tags);
  if (!note && tags.length === 0) {
    if (!existing || existing.deleted) return state;
    return deleteSharedNote(state, id, input.author, input.nowUnixMs);
  }
  const updatedAtUnixMs = nextUpdatedAt(existing, input.nowUnixMs);
  const author = authorFields(input.author);
  const record: SharedNoteRecord = {
    id,
    kind: 'capture-annotation',
    target,
    note,
    tags,
    ...author,
    createdAtUnixMs: existing?.createdAtUnixMs || updatedAtUnixMs,
    updatedAtUnixMs,
    revision: existing?.revision ?? 0,
    deleted: false,
  };
  return {
    ...state,
    records: { ...state.records, [id]: record },
    pending: addPending(state.pending, id),
    conflicts: withoutConflict(state.conflicts, id),
  };
}

export function addSharedComment(
  state: SharedNotesState,
  input: {
    id: string;
    target: string;
    note: string;
    author: SharedNoteAuthor;
    nowUnixMs: number;
  },
): SharedNotesState {
  const id = input.id.trim();
  const target = input.target.trim();
  const note = input.note.trim();
  if (!id || !target || !note) return state;
  if (state.records[id]) return editSharedNote(state, id, note, input.author, input.nowUnixMs);
  const updatedAtUnixMs = Math.max(1, Math.trunc(input.nowUnixMs));
  const author = authorFields(input.author);
  const record: SharedNoteRecord = {
    id,
    kind: 'api-comment',
    target,
    note,
    tags: [],
    ...author,
    createdAtUnixMs: updatedAtUnixMs,
    updatedAtUnixMs,
    revision: 0,
    deleted: false,
  };
  return {
    ...state,
    records: { ...state.records, [id]: record },
    pending: addPending(state.pending, id),
    conflicts: withoutConflict(state.conflicts, id),
  };
}

export function editSharedNote(
  state: SharedNotesState,
  id: string,
  note: string,
  author: SharedNoteAuthor,
  nowUnixMs: number,
): SharedNotesState {
  const existing = state.records[id];
  if (!existing || existing.deleted) return state;
  const trimmed = note.trim();
  if (!trimmed || trimmed === existing.note) return state;
  const updatedAtUnixMs = nextUpdatedAt(existing, nowUnixMs);
  const fields = authorFields(author);
  const record: SharedNoteRecord = {
    ...existing,
    note: trimmed,
    ...fields,
    updatedAtUnixMs,
  };
  return {
    ...state,
    records: { ...state.records, [id]: record },
    pending: addPending(state.pending, id),
    conflicts: withoutConflict(state.conflicts, id),
  };
}

export function deleteSharedNote(
  state: SharedNotesState,
  id: string,
  author: SharedNoteAuthor,
  nowUnixMs: number,
): SharedNotesState {
  const existing = state.records[id];
  if (!existing || existing.deleted) return state;
  const updatedAtUnixMs = nextUpdatedAt(existing, nowUnixMs);
  const fields = authorFields(author);
  const tombstone: SharedNoteRecord = {
    ...existing,
    note: '',
    tags: [],
    ...fields,
    updatedAtUnixMs,
    deleted: true,
  };
  return {
    ...state,
    records: { ...state.records, [id]: tombstone },
    pending: addPending(state.pending, id),
    conflicts: withoutConflict(state.conflicts, id),
  };
}

export function dismissSharedConflict(
  state: SharedNotesState,
  id: string,
): SharedNotesState {
  const conflicts = withoutConflict(state.conflicts, id);
  if (conflicts === state.conflicts) return state;
  return { ...state, conflicts };
}

export function clearSharedSyncError(state: SharedNotesState): SharedNotesState {
  if (!state.lastSyncError) return state;
  return { ...state, lastSyncError: null };
}

// ---------------------------------------------------------------------------
// Lookups / views
// ---------------------------------------------------------------------------

export function captureRecordForTarget(
  state: SharedNotesState,
  target: string,
): SharedNoteRecord | null {
  const record = state.records[captureAnnotationId(target)];
  if (!record || record.deleted || record.kind !== 'capture-annotation') return null;
  return record;
}

export function captureAnnotationForTarget(
  state: SharedNotesState,
  target: string,
): ExchangeAnnotation | null {
  const record = captureRecordForTarget(state, target);
  return record ? { note: record.note, tags: record.tags } : null;
}

export function sharedTagsByFingerprint(state: SharedNotesState): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const record of Object.values(state.records)) {
    if (record.deleted || record.kind !== 'capture-annotation') continue;
    if (record.tags.length === 0) continue;
    result.set(record.target, record.tags);
  }
  return result;
}

export function sharedCommentsForTarget(
  state: SharedNotesState,
  target: string,
): SharedNoteRecord[] {
  return Object.values(state.records)
    .filter(
      (record) =>
        !record.deleted &&
        record.kind === 'api-comment' &&
        record.target === target,
    )
    .sort(
      (left, right) =>
        left.createdAtUnixMs - right.createdAtUnixMs ||
        left.id.localeCompare(right.id),
    );
}

export function conflictsForTarget(
  state: SharedNotesState,
  target: string,
): SharedConflict[] {
  return Object.values(state.conflicts)
    .filter((conflict) => conflict.target === target)
    .sort((left, right) => right.detectedAtUnixMs - left.detectedAtUnixMs);
}

export function pendingForTarget(state: SharedNotesState, target: string): boolean {
  return state.pending.some((id) => state.records[id]?.target === target);
}

export function isRecordPending(state: SharedNotesState, id: string): boolean {
  return state.pending.includes(id);
}

export function sharedNoteRecordToView(record: SharedNoteRecord): {
  id: string;
  note: string;
  tags: string[];
  authorId: string;
  authorName: string;
  createdAtUnixMs: number;
  updatedAtUnixMs: number;
  deleted: boolean;
} {
  return {
    id: record.id,
    note: record.note,
    tags: [...record.tags],
    authorId: record.authorId,
    authorName: record.authorName,
    createdAtUnixMs: record.createdAtUnixMs,
    updatedAtUnixMs: record.updatedAtUnixMs,
    deleted: record.deleted,
  };
}

// ---------------------------------------------------------------------------
// Relay wire types and parsing
// ---------------------------------------------------------------------------

export interface SharedNoteWireItem {
  id: string;
  kind: SharedNoteKind;
  target: string;
  note: string;
  tags: string[];
  author_id: string;
  author_name: string;
  created_at_unix_ms: number;
  updated_at_unix_ms: number;
  revision: number;
  deleted: boolean;
  base_revision?: number;
}

export interface ServerNotesSnapshot {
  workspace: string;
  revision: number;
  updated_at_unix_ms: number;
  items: SharedNoteWireItem[];
}

export interface ServerSyncConflict {
  id: string;
  resolution: 'local-wins' | 'server-wins';
  server_item: SharedNoteWireItem;
}

export interface ServerSyncResponse extends ServerNotesSnapshot {
  accepted: string[];
  conflicts: ServerSyncConflict[];
}

export interface SyncRequestPayload {
  client_id: string;
  base_workspace_revision: number;
  items: SharedNoteWireItem[];
}

function wireItemFromJson(raw: unknown): SharedNoteWireItem | null {
  if (!isObject(raw)) return null;
  const id = stringValue(raw.id).trim();
  const kind = raw.kind;
  if (!id || (kind !== 'capture-annotation' && kind !== 'api-comment')) return null;
  const target = stringValue(raw.target).trim();
  if (!target) return null;
  const tags = Array.isArray(raw.tags)
    ? normalizeSharedTags(raw.tags.filter((tag): tag is string => typeof tag === 'string'))
    : [];
  const item: SharedNoteWireItem = {
    id,
    kind,
    target,
    note: stringValue(raw.note),
    tags,
    author_id: stringValue(raw.author_id).trim() || 'unknown',
    author_name: stringValue(raw.author_name).trim() || 'Unknown',
    created_at_unix_ms: finiteNonNegative(raw.created_at_unix_ms),
    updated_at_unix_ms: finiteNonNegative(raw.updated_at_unix_ms),
    revision: finiteNonNegative(raw.revision),
    deleted: raw.deleted === true,
  };
  if (typeof raw.base_revision === 'number' && Number.isFinite(raw.base_revision)) {
    item.base_revision = Math.max(0, Math.trunc(raw.base_revision));
  }
  return item;
}

function wireItemToRecord(item: SharedNoteWireItem): SharedNoteRecord {
  return {
    id: item.id,
    kind: item.kind,
    target: item.target,
    note: item.note,
    tags: [...item.tags],
    authorId: item.author_id,
    authorName: item.author_name,
    createdAtUnixMs: item.created_at_unix_ms,
    updatedAtUnixMs: item.updated_at_unix_ms,
    revision: item.revision,
    deleted: item.deleted,
  };
}

function recordToWireItem(record: SharedNoteRecord): SharedNoteWireItem {
  return {
    id: record.id,
    kind: record.kind,
    target: record.target,
    note: record.note,
    tags: [...record.tags],
    author_id: record.authorId,
    author_name: record.authorName,
    created_at_unix_ms: record.createdAtUnixMs,
    updated_at_unix_ms: record.updatedAtUnixMs,
    revision: record.revision,
    deleted: record.deleted,
    base_revision: record.revision,
  };
}

function snapshotFromJson(raw: unknown): ServerNotesSnapshot | null {
  if (!isObject(raw)) return null;
  const workspace = stringValue(raw.workspace).trim();
  if (!workspace) return null;
  if (!Array.isArray(raw.items)) return null;
  const items: SharedNoteWireItem[] = [];
  for (const entry of raw.items) {
    const item = wireItemFromJson(entry);
    if (item) items.push(item);
  }
  return {
    workspace,
    revision: finiteNonNegative(raw.revision),
    updated_at_unix_ms: finiteNonNegative(raw.updated_at_unix_ms),
    items,
  };
}

function syncResponseFromJson(raw: unknown): ServerSyncResponse | null {
  const snapshot = snapshotFromJson(raw);
  if (!snapshot || !isObject(raw)) return null;
  const accepted = Array.isArray(raw.accepted)
    ? raw.accepted.filter((value): value is string => typeof value === 'string')
    : [];
  const conflicts: ServerSyncConflict[] = [];
  if (Array.isArray(raw.conflicts)) {
    for (const entry of raw.conflicts) {
      if (!isObject(entry)) continue;
      const id = stringValue(entry.id).trim();
      const item = wireItemFromJson(entry.server_item);
      if (!id || !item) continue;
      conflicts.push({
        id,
        resolution: entry.resolution === 'server-wins' ? 'server-wins' : 'local-wins',
        server_item: item,
      });
    }
  }
  return {
    ...snapshot,
    accepted,
    conflicts,
  };
}

export function buildSyncPayload(
  state: SharedNotesState,
  identity: SharedIdentity,
  limit = MAX_SYNC_BATCH,
): SyncRequestPayload {
  const ids = state.pending
    .filter((id) => Boolean(state.records[id]))
    .slice(0, Math.max(1, Math.min(limit, MAX_SYNC_BATCH)));
  return {
    client_id: identity.id,
    base_workspace_revision: state.revision,
    items: ids.map((id) => recordToWireItem(state.records[id])),
  };
}

// ---------------------------------------------------------------------------
// Merge / conflict helpers
// ---------------------------------------------------------------------------

function conflictSnapshot(record: SharedNoteRecord | null | undefined): SharedConflictSnapshot | null {
  if (!record) return null;
  return {
    note: record.note,
    tags: [...record.tags],
    authorName: record.authorName,
    updatedAtUnixMs: record.updatedAtUnixMs,
    deleted: record.deleted,
    revision: record.revision,
  };
}

function wireConflictSnapshot(item: SharedNoteWireItem): SharedConflictSnapshot {
  return {
    note: item.note,
    tags: [...item.tags],
    authorName: item.author_name,
    updatedAtUnixMs: item.updated_at_unix_ms,
    deleted: item.deleted,
    revision: item.revision,
  };
}

function serverConflictMessage(
  server: Pick<SharedConflictSnapshot, 'authorName' | 'deleted'>,
  resolution: SharedConflict['resolution'],
  localDeleted = false,
): string {
  if (resolution === 'local-wins') {
    if (localDeleted) {
      return `Your deletion replaced ${server.authorName}'s concurrent edit.`;
    }
    if (server.deleted) {
      return `Your newer edit replaced ${server.authorName}'s deletion.`;
    }
    return `Your newer edit replaced ${server.authorName}'s concurrent edit.`;
  }
  if (server.deleted) {
    return `${server.authorName}'s deletion was kept over your conflicting edit.`;
  }
  return `${server.authorName}'s edit was kept over your conflicting edit.`;
}

function sameNoteContent(left: SharedNoteRecord, right: SharedNoteRecord): boolean {
  return (
    left.kind === right.kind &&
    left.target === right.target &&
    left.note === right.note &&
    left.deleted === right.deleted &&
    left.tags.length === right.tags.length &&
    left.tags.every((tag, index) => tag === right.tags[index])
  );
}

function conflictFromServer(
  state: SharedNotesState,
  id: string,
  resolution: SharedConflict['resolution'],
  server: SharedConflictSnapshot,
  local: SharedNoteRecord | undefined,
  nowUnixMs: number,
): SharedConflict | null {
  const source = local;
  if (!source) return null;
  const localSnapshot = conflictSnapshot(source);
  return {
    id,
    kind: source.kind,
    target: source.target,
    resolution,
    detectedAtUnixMs: Math.max(1, Math.trunc(nowUnixMs)),
    message: serverConflictMessage(server, resolution, source.deleted),
    local: localSnapshot,
    server,
  };
}

function mergeRemoteRecordIntoState(
  state: SharedNotesState,
  remote: SharedNoteRecord,
  nowUnixMs: number,
): {
  records: Record<string, SharedNoteRecord>;
  pending: Set<string>;
  conflicts: Record<string, SharedConflict>;
} {
  const records = { ...state.records };
  const pending = new Set(state.pending);
  const conflicts = { ...state.conflicts };
  const local = records[remote.id];
  if (local && pending.has(remote.id)) {
    if (sameNoteContent(local, remote)) {
      records[remote.id] = remote;
      pending.delete(remote.id);
    } else if (local.updatedAtUnixMs > remote.updatedAtUnixMs) {
      // Keep the newer local edit queued; the relay will resolve it LWW.
      records[remote.id] = local;
    } else {
      const serverSnapshot = conflictSnapshot(remote);
      const conflict = serverSnapshot
        ? conflictFromServer(state, remote.id, 'server-wins', serverSnapshot, local, nowUnixMs)
        : null;
      if (conflict) conflicts[remote.id] = conflict;
      records[remote.id] = remote;
      pending.delete(remote.id);
    }
  } else {
    records[remote.id] = remote;
    pending.delete(remote.id);
  }
  return { records, pending, conflicts };
}

export function mergeServerSnapshot(
  state: SharedNotesState,
  snapshot: ServerNotesSnapshot,
  nowUnixMs: number,
): SharedNotesState {
  if (state.workspaceKey && snapshot.workspace !== state.workspaceKey) {
    return state;
  }
  let records = { ...state.records };
  let pending = new Set(state.pending);
  let conflicts = { ...state.conflicts };
  const remoteById = new Map<string, SharedNoteRecord>();
  for (const item of snapshot.items) {
    if (item.id && item.target) remoteById.set(item.id, wireItemToRecord(item));
  }
  for (const remote of remoteById.values()) {
    const merged = mergeRemoteRecordIntoState(
      { ...state, records, pending: Array.from(pending), conflicts },
      remote,
      nowUnixMs,
    );
    records = merged.records;
    pending = merged.pending;
    conflicts = merged.conflicts;
  }
  // Locally known records absent from the relay (for example after the relay
  // data directory was reset) are queued so local notes are not lost.
  for (const record of Object.values(records)) {
    if (!remoteById.has(record.id) && record.revision > 0 && !pending.has(record.id)) {
      pending.add(record.id);
    }
  }
  return {
    ...state,
    workspaceKey: state.workspaceKey || snapshot.workspace,
    revision: snapshot.revision,
    records,
    pending: Array.from(pending),
    conflicts,
  };
}

export function applySyncResponse(
  state: SharedNotesState,
  response: ServerSyncResponse,
  nowUnixMs: number,
): SharedNotesState {
  if (state.workspaceKey && response.workspace !== state.workspaceKey) {
    return state;
  }
  let records = { ...state.records };
  let pending = new Set(state.pending);
  let conflicts = { ...state.conflicts };

  const remoteById = new Map<string, SharedNoteRecord>();
  for (const item of response.items) {
    if (item.id && item.target) remoteById.set(item.id, wireItemToRecord(item));
  }

  for (const id of response.accepted) {
    const local = records[id];
    const remote = remoteById.get(id);
    if (!local || !remote) {
      if (!local) pending.delete(id);
      continue;
    }
    if (
      sameNoteContent(local, remote) &&
      local.updatedAtUnixMs === remote.updatedAtUnixMs &&
      local.revision === remote.revision
    ) {
      pending.delete(id);
    } else if (local.updatedAtUnixMs > remote.updatedAtUnixMs) {
      // The note was edited locally while the sync request was in flight.
      // Re-base it onto the accepted revision and keep it queued.
      records[id] = { ...local, revision: remote.revision };
    } else {
      pending.delete(id);
    }
  }

  for (const conflict of response.conflicts) {
    const local = records[conflict.id];
    const serverSnapshot = wireConflictSnapshot(conflict.server_item);
    if (local) {
      const notice = conflictFromServer(
        state,
        conflict.id,
        conflict.resolution,
        serverSnapshot,
        local,
        nowUnixMs,
      );
      if (notice) conflicts[conflict.id] = notice;
    }
    pending.delete(conflict.id);
    if (conflict.resolution === 'server-wins') {
      records[conflict.id] = wireItemToRecord(conflict.server_item);
    }
  }

  for (const remote of remoteById.values()) {
    const merged = mergeRemoteRecordIntoState(
      { ...state, records, pending: Array.from(pending), conflicts },
      remote,
      nowUnixMs,
    );
    records = merged.records;
    pending = merged.pending;
    conflicts = merged.conflicts;
  }
  for (const record of Object.values(records)) {
    if (!remoteById.has(record.id) && record.revision > 0 && !pending.has(record.id)) {
      pending.add(record.id);
    }
  }
  return {
    ...state,
    workspaceKey: state.workspaceKey || response.workspace,
    revision: response.revision,
    records,
    pending: Array.from(pending),
    conflicts,
  };
}

export function markSyncSuccess(
  state: SharedNotesState,
  nowUnixMs: number,
): SharedNotesState {
  return {
    ...state,
    lastSyncAtUnixMs: Math.max(1, Math.trunc(nowUnixMs)),
    lastSyncError: null,
  };
}

export function markSyncError(state: SharedNotesState, message: string): SharedNotesState {
  return {
    ...state,
    lastSyncError: message.slice(0, 400),
  };
}

// ---------------------------------------------------------------------------
// Relay HTTP client (over Electron's main-process net helper)
// ---------------------------------------------------------------------------

export class SharedNotesSyncError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = 'SharedNotesSyncError';
    this.status = status;
  }
}

export interface SharedNotesRelayConfig {
  relayUrl: string;
  token: string | null;
  workspaceKey: string;
}

export type SharedNotesHttpTransport = (
  params: HttpRequestParams,
) => Promise<HttpResponseData>;

export async function desktopSharedNotesHttp(
  params: HttpRequestParams,
): Promise<HttpResponseData> {
  const http = typeof window !== 'undefined' ? window.htk?.http : undefined;
  if (!http?.request) {
    throw new SharedNotesSyncError('HTTP requests are unavailable outside the desktop app.');
  }
  return http.request(params);
}

function notesUrl(config: SharedNotesRelayConfig, sync: boolean): string {
  const relayUrl = normalizeTeamRelayUrl(config.relayUrl);
  const relayProblem = teamRelayUrlProblem(relayUrl);
  if (relayProblem) throw new SharedNotesSyncError(relayProblem);
  const workspaceProblem = workspaceKeyProblem(config.workspaceKey);
  if (workspaceProblem) throw new SharedNotesSyncError(workspaceProblem);
  const url = new URL(relayUrl);
  const segments = url.pathname
    .split('/')
    .filter(Boolean)
    .concat(['v1', 'workspaces', config.workspaceKey.trim(), 'notes']);
  if (sync) segments.push('sync');
  return `${url.origin}/${segments.map(encodeURIComponent).join('/')}`;
}

export function sharedNotesEndpointUrl(
  config: SharedNotesRelayConfig,
  sync = false,
): string {
  return notesUrl(config, sync);
}

function relayErrorDetail(body: string): string | null {
  const text = body.trim();
  if (!text) return null;
  try {
    const decoded: unknown = JSON.parse(text);
    if (isObject(decoded)) {
      for (const key of ['error', 'message', 'detail']) {
        const value = decoded[key];
        if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 160);
      }
    }
  } catch {
    // Plain-text relay errors below.
  }
  if (text.startsWith('<') || text.startsWith('{') || text.startsWith('[')) return null;
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length <= 160 ? collapsed : `${collapsed.slice(0, 157)}…`;
}

function relayHttpError(status: number, body: string): SharedNotesSyncError {
  if (status === 401 || status === 403) {
    return new SharedNotesSyncError(
      `The relay rejected the share token (HTTP ${status}). Check the bearer token in Settings → Team sharing.`,
      status,
    );
  }
  if (status === 404) {
    return new SharedNotesSyncError(
      'The relay has no workspace notes endpoint there (HTTP 404). Check the relay URL in Settings → Team sharing.',
      status,
    );
  }
  if (status === 413) {
    return new SharedNotesSyncError(
      'The relay rejected the shared notes request as too large (HTTP 413).',
      status,
    );
  }
  if (status === 429) {
    return new SharedNotesSyncError(
      'The relay is rate limiting shared notes requests (HTTP 429). Try again later.',
      status,
    );
  }
  const detail = relayErrorDetail(body);
  return new SharedNotesSyncError(
    `The relay returned HTTP ${status}${detail ? `: ${detail}` : ''}.`,
    status,
  );
}

async function requestNotesJson(
  config: SharedNotesRelayConfig,
  sync: boolean,
  body: Record<string, unknown> | null,
  transport: SharedNotesHttpTransport,
): Promise<unknown> {
  const url = notesUrl(config, sync);
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (body !== null) headers['Content-Type'] = 'application/json';
  const token = config.token?.trim();
  if (token) headers.Authorization = `Bearer ${token}`;
  let response: HttpResponseData;
  try {
    response = await transport({
      url,
      method: body === null ? 'GET' : 'POST',
      headers,
      ...(body === null ? {} : { bodyBase64: utf8ToBase64(JSON.stringify(body)) }),
      timeoutMs: 15_000,
    });
  } catch (error) {
    if (error instanceof SharedNotesSyncError) throw error;
    throw new SharedNotesSyncError(`Could not reach the relay at ${url}: ${String(error)}`);
  }
  const text = base64ToUtf8(response.bodyBase64 ?? '');
  if (response.error) {
    throw new SharedNotesSyncError(`Could not reach the relay at ${url}: ${response.error}.`);
  }
  if (response.status < 200 || response.status >= 300) {
    throw relayHttpError(response.status, text);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new SharedNotesSyncError('The relay returned invalid JSON instead of shared notes.');
  }
}

export async function pullSharedNotes(
  config: SharedNotesRelayConfig,
  transport: SharedNotesHttpTransport = desktopSharedNotesHttp,
): Promise<ServerNotesSnapshot> {
  const raw = await requestNotesJson(config, false, null, transport);
  const snapshot = snapshotFromJson(raw);
  if (!snapshot) {
    throw new SharedNotesSyncError('The relay returned an invalid shared notes document.');
  }
  return snapshot;
}

export async function syncSharedNotes(
  config: SharedNotesRelayConfig,
  payload: SyncRequestPayload,
  transport: SharedNotesHttpTransport = desktopSharedNotesHttp,
): Promise<ServerSyncResponse> {
  const raw = await requestNotesJson(
    config,
    true,
    payload as unknown as Record<string, unknown>,
    transport,
  );
  const response = syncResponseFromJson(raw);
  if (!response) {
    throw new SharedNotesSyncError('The relay returned an invalid shared notes sync response.');
  }
  return response;
}

export function relayConfigFromSettings(
  settings: TeamShareSettings,
  token: string | null,
): SharedNotesRelayConfig {
  return {
    relayUrl: normalizeTeamRelayUrl(settings.relayUrl),
    token: token?.trim() || null,
    workspaceKey: settings.workspaceKey.trim(),
  };
}
