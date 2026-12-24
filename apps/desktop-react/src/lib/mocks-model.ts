/**
 * Persistent mock responses created from captured exchanges or hand-written.
 *
 * Mocks are stored separately from the daemon rules document
 * (`~/.htk/mocks.json`) so the app can manage/toggle them. Applying a set of
 * mocks merges generated rules (ids prefixed `mock:`) into the existing rules,
 * leaving hand-written rules untouched.
 */
import {
  createEmptyRule,
  encodeRules,
  parseHeaders,
  parseRules,
  serializeHeaders,
  type CaptureRule,
  type RuleHeader,
} from './rules-model';
import { parseRulesDocument } from './rules-model';

export const MOCK_RULE_PREFIX = 'mock:';
export const MOCKS_FILE = 'mocks.json';

export interface MockEntry {
  id: string;
  name: string;
  method: string;
  host: string;
  path: string;
  status: number;
  headers: RuleHeader[];
  body: string;
  delayMs: number;
  enabled: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function intOr(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  return fallback;
}

export function createMockEntry(overrides: Partial<MockEntry> = {}): MockEntry {
  return {
    id: overrides.id ?? makeMockId(),
    name: overrides.name ?? '',
    method: (overrides.method ?? 'GET').toUpperCase(),
    host: overrides.host ?? '',
    path: overrides.path ?? '/',
    status: overrides.status ?? 200,
    headers: overrides.headers ?? [],
    body: overrides.body ?? '',
    delayMs: overrides.delayMs ?? 0,
    enabled: overrides.enabled ?? true,
  };
}

export function makeMockId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function parseMockEntry(value: unknown): MockEntry | null {
  if (!isRecord(value)) return null;
  return {
    id: stringValue(value.id),
    name: stringValue(value.name),
    method: stringValue(value.method) === ''
      ? 'GET'
      : stringValue(value.method).toUpperCase(),
    host: stringValue(value.host),
    path: stringValue(value.path) === '' ? '/' : stringValue(value.path),
    status: intOr(value.status, 200),
    headers: parseHeaders(value.headers),
    body: stringValue(value.body),
    delayMs: intOr(value.delay_ms, 0),
    enabled: (() => {
      if (value.enabled === undefined) return true;
      if (typeof value.enabled === 'boolean') return value.enabled;
      if (typeof value.enabled === 'string') {
        const text = value.enabled.trim().toLowerCase();
        if (text === 'false' || text === '0' || text === 'off') return false;
        if (text === 'true' || text === '1' || text === 'on') return true;
      }
      return Boolean(value.enabled);
    })(),
  };
}

export function mockEntryToJson(mock: MockEntry): Record<string, unknown> {
  const json: Record<string, unknown> = {
    id: mock.id,
    name: mock.name,
    method: mock.method,
    host: mock.host,
    path: mock.path,
    status: mock.status,
    headers: serializeHeaders(mock.headers),
    body: mock.body,
  };
  if (mock.delayMs > 0) json.delay_ms = mock.delayMs;
  json.enabled = mock.enabled;
  return json;
}

/** Parse `~/.htk/mocks.json` (`{ "mocks": [ ... ] }`); tolerant. */
export function parseMocksStore(text: string | null | undefined): MockEntry[] {
  if (!text || text.trim() === '') return [];
  try {
    const decoded: unknown = JSON.parse(text);
    if (!isRecord(decoded)) return [];
    const items = decoded.mocks;
    if (!Array.isArray(items)) return [];
    const mocks: MockEntry[] = [];
    for (const item of items) {
      const mock = parseMockEntry(item);
      if (mock) mocks.push(mock);
    }
    return mocks;
  } catch {
    return [];
  }
}

export function encodeMocksStore(mocks: MockEntry[]): string {
  return JSON.stringify(
    { mocks: mocks.map((mock) => mockEntryToJson(mock)) },
    null,
    2,
  );
}

export interface MockStorageBridge {
  read(name: string): Promise<string | null>;
  write(name: string, text: string): Promise<void>;
}

function defaultStorage(): MockStorageBridge | null {
  if (typeof window === 'undefined') return null;
  const storage = window.htk?.storage;
  if (!storage || typeof storage.read !== 'function' || typeof storage.write !== 'function') {
    return null;
  }
  return storage;
}

export async function loadMocksStore(
  storage: MockStorageBridge | null = defaultStorage(),
): Promise<MockEntry[]> {
  if (!storage) return [];
  try {
    return parseMocksStore(await storage.read(MOCKS_FILE));
  } catch {
    return [];
  }
}

export async function saveMocksStore(
  mocks: MockEntry[],
  storage: MockStorageBridge | null = defaultStorage(),
): Promise<void> {
  if (!storage) throw new Error('Storage bridge is unavailable');
  await storage.write(MOCKS_FILE, encodeMocksStore(mocks));
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Generated daemon rule: escaped path matches an optional query string. */
export function mockToRule(mock: MockEntry): CaptureRule {
  const pathOnly = mock.path.split('?')[0];
  const method = (mock.method || 'GET').toUpperCase();
  const host = mock.host;
  const path = mock.path || '/';
  const base = createEmptyRule(
    mock.name === '' ? `Mock ${method} ${host}${path}` : mock.name,
  );
  return {
    ...base,
    id: `${MOCK_RULE_PREFIX}${mock.id}`,
    enabled: mock.enabled,
    host,
    method,
    pathRegex: `^${escapeRegExp(pathOnly === '' ? '/' : pathOnly)}(\\?.*)?$`,
    delayMs: mock.delayMs,
    mock: {
      status: mock.status <= 0 ? 200 : mock.status,
      headers: mock.headers.map((header) => ({ ...header })),
      body: mock.body,
    },
  };
}

/** Merge generated mock rules into existing; hand-written rules are kept. */
export function applyMocksToRules(
  existing: CaptureRule[],
  mocks: MockEntry[],
): CaptureRule[] {
  return [
    ...existing.filter((rule) => !rule.id.startsWith(MOCK_RULE_PREFIX)),
    ...mocks.filter((mock) => mock.enabled).map(mockToRule),
  ];
}

export interface MockFromCaptureArgs {
  id: string;
  method: string;
  host: string;
  path: string;
  status: number;
  responseHeaders: Record<string, string>;
  body: string;
  delayMs?: number;
}

const HOP_BY_HOP_HEADERS = new Set([
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
]);

/** Build a mock from a captured response, omitting hop-by-hop headers. */
export function mockFromCapture({
  id,
  method,
  host,
  path,
  status,
  responseHeaders,
  body,
  delayMs = 0,
}: MockFromCaptureArgs): MockEntry {
  const methodUpper = method.toUpperCase();
  const headers: RuleHeader[] = [];
  for (const [name, value] of Object.entries(responseHeaders)) {
    if (HOP_BY_HOP_HEADERS.has(name.toLowerCase())) continue;
    headers.push({ name, value });
  }
  return {
    id,
    name: `Mock ${methodUpper} ${host}${path}`,
    method: methodUpper,
    host,
    path,
    status: status <= 0 ? 200 : status,
    headers,
    body,
    delayMs,
    enabled: true,
  };
}

export function validateMock(mock: MockEntry): string[] {
  const problems: string[] = [];
  const method = mock.method.trim();
  if (method === '') problems.push('method is required');
  if (mock.host.trim() === '') problems.push('host is required');
  if (mock.path.trim() === '') problems.push('path is required');
  if (mock.status < 100 || mock.status > 599) {
    problems.push('status must be 100..599');
  }
  if (mock.delayMs < 0) problems.push('delay must not be negative');
  return problems;
}

/** Convenience wrapper used by tests and callers applying a library to JSON. */
export function applyMocksToRulesDocument(
  rulesJson: string,
  mocks: MockEntry[],
): { merged: CaptureRule[]; document: string } {
  const existing = parseRules(rulesJson);
  const merged = applyMocksToRules(existing, mocks);
  return { merged, document: encodeRules(merged) };
}

/** Same validation helper used by import flows that want problems reported. */
export function parseMocksDocument(text: string): {
  ok: boolean;
  mocks: MockEntry[];
  problems: string[];
} {
  if (text.trim() === '') return { ok: true, mocks: [], problems: [] };
  try {
    const decoded: unknown = JSON.parse(text);
    if (!isRecord(decoded) || !Array.isArray(decoded.mocks)) {
      return {
        ok: false,
        mocks: [],
        problems: ['Expected a JSON object with a "mocks" array'],
      };
    }
    const mocks: MockEntry[] = [];
    const problems: string[] = [];
    for (let index = 0; index < decoded.mocks.length; index += 1) {
      const mock = parseMockEntry(decoded.mocks[index]);
      if (!mock) {
        problems.push(`Mock ${index + 1}: expected an object`);
        continue;
      }
      for (const problem of validateMock(mock)) {
        problems.push(`Mock ${index + 1}: ${problem}`);
      }
      mocks.push(mock);
    }
    return { ok: problems.length === 0, mocks, problems };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, mocks: [], problems: [`Invalid JSON: ${message}`] };
  }
}

/** Re-exported for callers that apply mocks and want parsed daemon rules. */
export { parseRulesDocument };
