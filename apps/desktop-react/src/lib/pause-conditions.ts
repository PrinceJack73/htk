/**
 * Desktop-side breakpoint condition model, persistence and evaluation.
 *
 * The daemon has no condition support: it pauses first and the desktop decides
 * whether the pause should stay open or be auto-continued. Conditions are also
 * kept out of `rules.json` (the daemon drops unknown rule fields) and live in
 * `~/.htk/pause_conditions.json`, keyed by rule name.
 *
 * Matching is deliberately simple (no expression language):
 * - Header names match exactly (case-insensitive); a header value is a
 *   case-insensitive substring, and an empty value only requires presence.
 * - Body and URL conditions are case-insensitive substrings.
 * - Status bounds are inclusive and only apply to response pauses.
 * - Request conditions only apply to request pauses, and response conditions
 *   only to response pauses. URL conditions apply to both.
 */
import type { CaptureRule, RuleHeader } from './rules-model';
import type { PausedRequest } from '@shared/contract';

export interface PauseConditions {
  requestHeaders: RuleHeader[];
  requestBodyContains: string;
  responseHeaders: RuleHeader[];
  responseBodyContains: string;
  statusMin: number | null;
  statusMax: number | null;
  urlContains: string;
}

export interface PauseConditionRequest {
  direction: 'request' | 'response' | string;
  url: string;
  headers: { name: string; value: string }[];
  bodyBase64?: string;
  status?: number;
}

export interface PauseConditionResult {
  /** False when the rule has no conditions for this pause direction. */
  hasConditions: boolean;
  /** True when every applicable condition matched. */
  matches: boolean;
  /** Short human-readable explanation. */
  reason: string;
  shouldAutoResume: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function intValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  return null;
}

function parseHeaders(value: unknown): RuleHeader[] {
  if (!Array.isArray(value)) return [];
  const headers: RuleHeader[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    headers.push({
      name: stringValue(item.name),
      value: stringValue(item.value),
    });
  }
  return headers;
}

function headersToJson(headers: RuleHeader[]): { name: string; value: string }[] {
  return headers.map((header) => ({ name: header.name, value: header.value }));
}

export function emptyPauseConditions(): PauseConditions {
  return {
    requestHeaders: [],
    requestBodyContains: '',
    responseHeaders: [],
    responseBodyContains: '',
    statusMin: null,
    statusMax: null,
    urlContains: '',
  };
}

export function parsePauseConditions(value: unknown): PauseConditions {
  if (!isRecord(value)) return emptyPauseConditions();
  const pick = (snake: string, camel: string): unknown =>
    value[snake] !== undefined ? value[snake] : value[camel];
  return {
    requestHeaders: parseHeaders(pick('request_headers', 'requestHeaders')),
    requestBodyContains: stringValue(
      pick('request_body_contains', 'requestBodyContains'),
    ),
    responseHeaders: parseHeaders(pick('response_headers', 'responseHeaders')),
    responseBodyContains: stringValue(
      pick('response_body_contains', 'responseBodyContains'),
    ),
    statusMin: intValue(pick('status_min', 'statusMin')),
    statusMax: intValue(pick('status_max', 'statusMax')),
    urlContains: stringValue(pick('url_contains', 'urlContains')),
  };
}

export function clonePauseConditions(conditions: PauseConditions): PauseConditions {
  return parsePauseConditions(pauseConditionsToJson(conditions));
}

export function pauseConditionsToJson(
  conditions: PauseConditions,
): Record<string, unknown> {
  const json: Record<string, unknown> = {};
  if (conditions.requestHeaders.length > 0) {
    json.request_headers = headersToJson(conditions.requestHeaders);
  }
  if (conditions.requestBodyContains !== '') {
    json.request_body_contains = conditions.requestBodyContains;
  }
  if (conditions.responseHeaders.length > 0) {
    json.response_headers = headersToJson(conditions.responseHeaders);
  }
  if (conditions.responseBodyContains !== '') {
    json.response_body_contains = conditions.responseBodyContains;
  }
  if (conditions.statusMin !== null) json.status_min = conditions.statusMin;
  if (conditions.statusMax !== null) json.status_max = conditions.statusMax;
  if (conditions.urlContains !== '') json.url_contains = conditions.urlContains;
  return json;
}

export function hasPauseRequestConditions(conditions: PauseConditions): boolean {
  return (
    conditions.requestHeaders.length > 0 ||
    conditions.requestBodyContains.trim() !== ''
  );
}

export function hasPauseResponseConditions(conditions: PauseConditions): boolean {
  return (
    conditions.responseHeaders.length > 0 ||
    conditions.responseBodyContains.trim() !== '' ||
    conditions.statusMin !== null ||
    conditions.statusMax !== null
  );
}

export function hasPauseUrlCondition(conditions: PauseConditions): boolean {
  return conditions.urlContains.trim() !== '';
}

export function isPauseConditionsEmpty(conditions: PauseConditions): boolean {
  return (
    !hasPauseRequestConditions(conditions) &&
    !hasPauseResponseConditions(conditions) &&
    !hasPauseUrlCondition(conditions)
  );
}

export function hasConditionsFor(
  conditions: PauseConditions,
  response: boolean,
): boolean {
  return (
    hasPauseUrlCondition(conditions) ||
    (response
      ? hasPauseResponseConditions(conditions)
      : hasPauseRequestConditions(conditions))
  );
}

function describeHeader(side: string, header: RuleHeader): string {
  const value = header.value.trim();
  return `${side} ${header.name}${value === '' ? ' present' : ` contains "${value}"`}`;
}

/** Human-readable summary for one pause direction. */
export function describePauseConditionsFor(
  conditions: PauseConditions,
  response: boolean,
): string {
  const parts: string[] = [];
  const url = conditions.urlContains.trim();
  if (url !== '') parts.push(`URL contains "${url}"`);
  if (response) {
    for (const header of conditions.responseHeaders) {
      parts.push(describeHeader('response header', header));
    }
    const body = conditions.responseBodyContains.trim();
    if (body !== '') parts.push(`response body contains "${body}"`);
    if (conditions.statusMin !== null || conditions.statusMax !== null) {
      parts.push(`status ${conditions.statusMin ?? 100}..${conditions.statusMax ?? 599}`);
    }
  } else {
    for (const header of conditions.requestHeaders) {
      parts.push(describeHeader('request header', header));
    }
    const body = conditions.requestBodyContains.trim();
    if (body !== '') parts.push(`request body contains "${body}"`);
  }
  return parts.join(' · ');
}

export function pauseConditionsSummary(conditions: PauseConditions): string {
  if (isPauseConditionsEmpty(conditions)) {
    return 'No conditions — breakpoints always pause.';
  }
  const parts: string[] = [];
  const request = describePauseConditionsFor(conditions, false);
  const response = describePauseConditionsFor(conditions, true);
  if (request !== '') parts.push(`Request: ${request}`);
  if (response !== '') parts.push(`Response: ${response}`);
  return parts.join(' · ');
}

/** Client-side check for the status bounds shown in the rule editor. */
export function pauseStatusRangeProblem(
  conditions: PauseConditions,
): string | null {
  const min = conditions.statusMin;
  const max = conditions.statusMax;
  if (min !== null && (min < 100 || min > 599)) {
    return 'Status min must be 100..599';
  }
  if (max !== null && (max < 100 || max > 599)) {
    return 'Status max must be 100..599';
  }
  if (min !== null && max !== null && min > max) {
    return 'Status min must not exceed max';
  }
  return null;
}

export function pauseConditionKey(name: string): string {
  const trimmed = name.trim();
  return trimmed === '' ? 'Untitled rule' : trimmed;
}

export const PAUSE_CONDITIONS_FILE = 'pause_conditions.json';

/** Parse `~/.htk/pause_conditions.json` (`{ "rules": { name: { ... } } }`). */
export function parsePauseConditionStore(
  text: string | null | undefined,
): Record<string, PauseConditions> {
  if (!text || text.trim() === '') return {};
  try {
    const decoded: unknown = JSON.parse(text);
    if (!isRecord(decoded)) return {};
    const rules = decoded.rules;
    if (!isRecord(rules)) return {};
    const result: Record<string, PauseConditions> = {};
    for (const [key, value] of Object.entries(rules)) {
      if (!isRecord(value)) continue;
      result[key] = parsePauseConditions(value);
    }
    return result;
  } catch {
    return {};
  }
}

export function encodePauseConditionStore(
  conditions: Record<string, PauseConditions>,
): string {
  const rules: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(conditions)) {
    if (isPauseConditionsEmpty(value)) continue;
    rules[key] = pauseConditionsToJson(value);
  }
  return JSON.stringify({ rules }, null, 2);
}

export interface PauseStorageBridge {
  read(name: string): Promise<string | null>;
  write(name: string, text: string): Promise<void>;
}

function defaultStorage(): PauseStorageBridge | null {
  if (typeof window === 'undefined') return null;
  const storage = window.htk?.storage;
  if (!storage || typeof storage.read !== 'function' || typeof storage.write !== 'function') {
    return null;
  }
  return storage;
}

export async function loadPauseConditionStore(
  storage: PauseStorageBridge | null = defaultStorage(),
): Promise<Record<string, PauseConditions>> {
  if (!storage) return {};
  try {
    const text = await storage.read(PAUSE_CONDITIONS_FILE);
    return parsePauseConditionStore(text);
  } catch {
    return {};
  }
}

export async function savePauseConditionStore(
  conditions: Record<string, PauseConditions>,
  storage: PauseStorageBridge | null = defaultStorage(),
): Promise<void> {
  if (!storage) throw new Error('Storage bridge is unavailable');
  await storage.write(PAUSE_CONDITIONS_FILE, encodePauseConditionStore(conditions));
}

export function isResponsePauseDirection(direction: string): boolean {
  return String(direction).toLowerCase().includes('response');
}

function decodeBodyText(base64: string | undefined): string {
  if (!base64) return '';
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    return '';
  }
}

function containsIgnoreCase(value: string, needle: string): boolean {
  return value.toLowerCase().includes(needle.toLowerCase());
}

function headerMatches(
  condition: RuleHeader,
  headers: { name: string; value: string }[],
): boolean {
  const name = condition.name.trim().toLowerCase();
  if (name === '') return true;
  const expected = condition.value.trim().toLowerCase();
  for (const header of headers) {
    if (header.name.toLowerCase() !== name) continue;
    if (expected === '' || header.value.toLowerCase().includes(expected)) {
      return true;
    }
  }
  return false;
}

/** Evaluate conditions against one paused exchange. */
export function evaluatePauseConditions(
  rule: CaptureRule,
  request: PauseConditionRequest,
): PauseConditionResult {
  const conditions = rule.pauseConditions ?? emptyPauseConditions();
  return evaluateConditions(conditions, request);
}

export function evaluateConditions(
  conditions: PauseConditions,
  request: PauseConditionRequest,
): PauseConditionResult {
  const response = isResponsePauseDirection(request.direction);
  if (!hasConditionsFor(conditions, response)) {
    return {
      hasConditions: false,
      matches: true,
      reason: 'no conditions for this pause direction',
      shouldAutoResume: false,
    };
  }

  const url = conditions.urlContains.trim();
  if (url !== '' && !containsIgnoreCase(request.url, url)) {
    return {
      hasConditions: true,
      matches: false,
      reason: `URL does not contain "${url}"`,
      shouldAutoResume: true,
    };
  }

  const body = decodeBodyText(request.bodyBase64);
  if (response) {
    for (const condition of conditions.responseHeaders) {
      if (!headerMatches(condition, request.headers)) {
        return {
          hasConditions: true,
          matches: false,
          reason: `response header ${condition.name} did not match`,
          shouldAutoResume: true,
        };
      }
    }
    const bodyContains = conditions.responseBodyContains.trim();
    if (bodyContains !== '' && !containsIgnoreCase(body, bodyContains)) {
      return {
        hasConditions: true,
        matches: false,
        reason: `response body does not contain "${bodyContains}"`,
        shouldAutoResume: true,
      };
    }
    const status = request.status ?? 0;
    const min = conditions.statusMin;
    const max = conditions.statusMax;
    if (
      (min !== null || max !== null) &&
      (status < (min ?? 100) || status > (max ?? 599))
    ) {
      return {
        hasConditions: true,
        matches: false,
        reason: `status ${status} is outside ${min ?? 100}..${max ?? 599}`,
        shouldAutoResume: true,
      };
    }
  } else {
    for (const condition of conditions.requestHeaders) {
      if (!headerMatches(condition, request.headers)) {
        return {
          hasConditions: true,
          matches: false,
          reason: `request header ${condition.name} did not match`,
          shouldAutoResume: true,
        };
      }
    }
    const bodyContains = conditions.requestBodyContains.trim();
    if (bodyContains !== '' && !containsIgnoreCase(body, bodyContains)) {
      return {
        hasConditions: true,
        matches: false,
        reason: `request body does not contain "${bodyContains}"`,
        shouldAutoResume: true,
      };
    }
  }

  return {
    hasConditions: true,
    matches: true,
    reason: 'all conditions matched',
    shouldAutoResume: false,
  };
}

export interface AutoResumeOutcome {
  /** Pauses that should remain visible to the user. */
  remaining: PausedRequest[];
  resolvedIds: string[];
  failure: string | null;
}

/**
 * Continue paused exchanges whose desktop conditions do not match. Request IDs
 * successfully resolved are remembered so a stale list cannot resolve twice.
 */
export async function autoResumeNonMatchingPauses(
  paused: PausedRequest[],
  rulesByName: Record<string, CaptureRule>,
  resolvedIds: Set<string>,
  resolve: (id: string) => Promise<void>,
): Promise<AutoResumeOutcome> {
  const remaining: PausedRequest[] = [];
  const newlyResolved: string[] = [];
  let failure: string | null = null;
  for (const request of paused) {
    if (resolvedIds.has(request.id)) continue;
    const rule = rulesByName[request.ruleName];
    if (!rule) {
      remaining.push(request);
      continue;
    }
    const result = evaluatePauseConditions(rule, request);
    if (!result.shouldAutoResume) {
      remaining.push(request);
      continue;
    }
    try {
      await resolve(request.id);
      resolvedIds.add(request.id);
      newlyResolved.push(request.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failure = `Auto-resume failed for ${request.method} ${request.url}: ${message}`;
      remaining.push(request);
    }
  }
  return { remaining, resolvedIds: newlyResolved, failure };
}
