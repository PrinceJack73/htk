/**
 * JSON-backed interception rules shared with the daemon.
 *
 * The wire format is the daemon's `rules.json`: flat rules with optional
 * fields, so empty strings are omitted on the way out. Parsing is tolerant of
 * missing/mistyped fields and unknown keys; `parseRulesDocument` reports
 * validation problems and unsupported-field warnings instead of throwing.
 */
import {
  emptyPauseConditions,
  hasConditionsFor,
  isPauseConditionsEmpty,
  parsePauseConditions,
  pauseConditionsToJson,
  type PauseConditions,
} from './pause-conditions';

export type { PauseConditions } from './pause-conditions';

export interface RuleHeader {
  name: string;
  value: string;
}

export interface RuleMock {
  status: number;
  headers: RuleHeader[];
  body: string;
}

/** One scripted WebSocket frame. Binary wins when both keys are present. */
export interface RuleWebSocketFrame {
  text: string;
  binaryBase64: string;
}

/** Scripted server-side WebSocket conversation for a matching upgrade. */
export interface RuleWebSocketMock {
  subprotocol: string;
  frames: RuleWebSocketFrame[];
  closeAfter: boolean;
}

export interface CaptureRule {
  id: string;
  name: string;
  enabled: boolean;
  host: string;
  hostRegex: string;
  method: string;
  pathContains: string;
  pathRegex: string;
  delayMs: number;
  setRequestHeaders: RuleHeader[];
  removeRequestHeaders: string[];
  requestBody: string;
  requestBodyBase64: string;
  redirect: string;
  mock: RuleMock | null;
  mockSequence: RuleMock[];
  webSocketMock: RuleWebSocketMock | null;
  setResponseHeaders: RuleHeader[];
  removeResponseHeaders: string[];
  responseStatus: number | null;
  responseBody: string;
  responseBodyBase64: string;
  pauseRequest: boolean;
  pauseResponse: boolean;
  pauseConditions: PauseConditions | null;
}

export interface RulesParseResult {
  ok: boolean;
  rules: CaptureRule[];
  problems: string[];
  warnings: string[];
}

const KNOWN_RULE_FIELDS = new Set([
  'id',
  'name',
  'enabled',
  'host',
  'host_regex',
  'method',
  'path_contains',
  'path_regex',
  'delay_ms',
  'set_request_headers',
  'remove_request_headers',
  'request_body',
  'request_body_base64',
  'redirect',
  'mock',
  'mock_sequence',
  'mock_websocket',
  'set_response_headers',
  'remove_response_headers',
  'response_status',
  'response_body',
  'response_body_base64',
  'pause_request',
  'pause_response',
  'pause_conditions',
]);

const KNOWN_DOCUMENT_FIELDS = new Set(['rules']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'true' || text === '1' || text === 'on') return true;
    if (text === 'false' || text === '0' || text === 'off') return false;
  }
  return fallback;
}

function intOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  return null;
}

function intOr(value: unknown, fallback: number): number {
  return intOrNull(value) ?? fallback;
}

export function parseHeaders(value: unknown): RuleHeader[] {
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

export function serializeHeaders(
  headers: RuleHeader[],
): { name: string; value: string }[] {
  return headers.map((header) => ({ name: header.name, value: header.value }));
}

function parseNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') names.push(item);
    else if (typeof item === 'number' || typeof item === 'boolean') {
      names.push(String(item));
    }
  }
  return names;
}

export function parseRuleMock(value: unknown): RuleMock | null {
  if (!isRecord(value)) return null;
  return {
    status: intOr(value.status, 200),
    headers: parseHeaders(value.headers),
    body: stringValue(value.body),
  };
}

export function serializeRuleMock(mock: RuleMock): Record<string, unknown> {
  return {
    status: mock.status,
    headers: serializeHeaders(mock.headers),
    body: mock.body,
  };
}

export function parseRuleWebSocketFrame(value: unknown): RuleWebSocketFrame | null {
  if (!isRecord(value)) return null;
  const binary = stringValue(value.binary_base64);
  if (binary !== '') return { text: '', binaryBase64: binary };
  return { text: stringValue(value.text), binaryBase64: '' };
}

export function serializeRuleWebSocketFrame(
  frame: RuleWebSocketFrame,
): Record<string, unknown> {
  return frame.binaryBase64 !== ''
    ? { binary_base64: frame.binaryBase64 }
    : { text: frame.text };
}

export function parseRuleWebSocketMock(value: unknown): RuleWebSocketMock | null {
  if (!isRecord(value)) return null;
  const frames: RuleWebSocketFrame[] = [];
  if (Array.isArray(value.frames)) {
    for (const item of value.frames) {
      const frame = parseRuleWebSocketFrame(item);
      if (frame) frames.push(frame);
    }
  }
  return {
    subprotocol: stringValue(value.subprotocol),
    frames,
    closeAfter: booleanValue(value.close_after, false),
  };
}

export function serializeRuleWebSocketMock(
  mock: RuleWebSocketMock,
): Record<string, unknown> {
  const json: Record<string, unknown> = {};
  if (mock.subprotocol !== '') json.subprotocol = mock.subprotocol;
  json.frames = mock.frames.map(serializeRuleWebSocketFrame);
  json.close_after = mock.closeAfter;
  return json;
}

export function createEmptyRule(name = 'New rule'): CaptureRule {
  return {
    id: '',
    name,
    enabled: true,
    host: '',
    hostRegex: '',
    method: '',
    pathContains: '',
    pathRegex: '',
    delayMs: 0,
    setRequestHeaders: [],
    removeRequestHeaders: [],
    requestBody: '',
    requestBodyBase64: '',
    redirect: '',
    mock: null,
    mockSequence: [],
    webSocketMock: null,
    setResponseHeaders: [],
    removeResponseHeaders: [],
    responseStatus: null,
    responseBody: '',
    responseBodyBase64: '',
    pauseRequest: false,
    pauseResponse: false,
    pauseConditions: null,
  };
}

function parseRule(
  value: Record<string, unknown>,
): { rule: CaptureRule; warnings: string[] } {
  const warnings: string[] = [];
  const unknown = Object.keys(value).filter((key) => !KNOWN_RULE_FIELDS.has(key));
  const rawName = stringValue(value.name);
  for (const key of unknown) {
    warnings.push(`unsupported field "${key}" will be dropped on save`);
  }

  const mock = parseRuleMock(value.mock);
  const mockSequence: RuleMock[] = [];
  if (Array.isArray(value.mock_sequence)) {
    for (const item of value.mock_sequence) {
      const parsed = parseRuleMock(item);
      if (parsed) mockSequence.push(parsed);
    }
  }
  const pauseConditions =
    value.pause_conditions === undefined || value.pause_conditions === null
      ? null
      : parsePauseConditions(value.pause_conditions);

  const rule: CaptureRule = {
    id: stringValue(value.id),
    name: rawName,
    enabled: booleanValue(value.enabled, true),
    host: stringValue(value.host),
    hostRegex: stringValue(value.host_regex),
    method: stringValue(value.method),
    pathContains: stringValue(value.path_contains),
    pathRegex: stringValue(value.path_regex),
    delayMs: intOr(value.delay_ms, 0),
    setRequestHeaders: parseHeaders(value.set_request_headers),
    removeRequestHeaders: parseNames(value.remove_request_headers),
    requestBody: stringValue(value.request_body),
    requestBodyBase64: stringValue(value.request_body_base64),
    redirect: stringValue(value.redirect),
    mock,
    mockSequence,
    webSocketMock: parseRuleWebSocketMock(value.mock_websocket),
    setResponseHeaders: parseHeaders(value.set_response_headers),
    removeResponseHeaders: parseNames(value.remove_response_headers),
    responseStatus: intOrNull(value.response_status),
    responseBody: stringValue(value.response_body),
    responseBodyBase64: stringValue(value.response_body_base64),
    pauseRequest: booleanValue(value.pause_request, false),
    pauseResponse: booleanValue(value.pause_response, false),
    pauseConditions:
      pauseConditions && !isPauseConditionsEmpty(pauseConditions)
        ? pauseConditions
        : null,
  };
  return { rule, warnings };
}

export function captureRuleFromJson(value: unknown): CaptureRule {
  if (!isRecord(value)) return createEmptyRule('');
  return parseRule(value).rule;
}

export function captureRuleToJson(rule: CaptureRule): Record<string, unknown> {
  const json: Record<string, unknown> = {};
  if (rule.id !== '') json.id = rule.id;
  json.name = rule.name === '' ? 'Untitled rule' : rule.name;
  json.enabled = rule.enabled;
  if (rule.host !== '') json.host = rule.host;
  if (rule.hostRegex !== '') json.host_regex = rule.hostRegex;
  if (rule.method !== '') json.method = rule.method;
  if (rule.pathContains !== '') json.path_contains = rule.pathContains;
  if (rule.pathRegex !== '') json.path_regex = rule.pathRegex;
  if (rule.delayMs > 0) json.delay_ms = rule.delayMs;
  if (rule.setRequestHeaders.length > 0) {
    json.set_request_headers = serializeHeaders(rule.setRequestHeaders);
  }
  if (rule.removeRequestHeaders.length > 0) {
    json.remove_request_headers = [...rule.removeRequestHeaders];
  }
  if (rule.requestBody !== '') json.request_body = rule.requestBody;
  if (rule.requestBodyBase64 !== '') {
    json.request_body_base64 = rule.requestBodyBase64;
  }
  if (rule.redirect !== '') json.redirect = rule.redirect;
  if (rule.mock) json.mock = serializeRuleMock(rule.mock);
  if (rule.mockSequence.length > 0) {
    json.mock_sequence = rule.mockSequence.map(serializeRuleMock);
  }
  if (rule.webSocketMock) {
    json.mock_websocket = serializeRuleWebSocketMock(rule.webSocketMock);
  }
  if (rule.setResponseHeaders.length > 0) {
    json.set_response_headers = serializeHeaders(rule.setResponseHeaders);
  }
  if (rule.removeResponseHeaders.length > 0) {
    json.remove_response_headers = [...rule.removeResponseHeaders];
  }
  if (rule.responseStatus !== null) json.response_status = rule.responseStatus;
  if (rule.responseBody !== '') json.response_body = rule.responseBody;
  if (rule.responseBodyBase64 !== '') {
    json.response_body_base64 = rule.responseBodyBase64;
  }
  if (rule.pauseRequest) json.pause_request = true;
  if (rule.pauseResponse) json.pause_response = true;
  if (rule.pauseConditions && !isPauseConditionsEmpty(rule.pauseConditions)) {
    json.pause_conditions = pauseConditionsToJson(rule.pauseConditions);
  }
  return json;
}

export function cloneRule(rule: CaptureRule): CaptureRule {
  return captureRuleFromJson(captureRuleToJson(rule));
}

/** Tolerant parse of the daemon's rules document; malformed input yields []. */
export function parseRules(json: string): CaptureRule[] {
  if (!json || json.trim() === '') return [];
  let decoded: unknown;
  try {
    decoded = JSON.parse(json);
  } catch {
    return [];
  }
  if (!isRecord(decoded)) return [];
  const items = decoded.rules;
  if (!Array.isArray(items)) return [];
  const rules: CaptureRule[] = [];
  for (const item of items) {
    if (!isRecord(item)) continue;
    rules.push(parseRule(item).rule);
  }
  return rules;
}

/**
 * Tolerant load of a daemon rules document: malformed JSON or shape is
 * reported as an error, but individual rule validation issues do not block
 * opening the editor (unlike import, which validates before replacing).
 */
export function parseRulesForLoad(json: string): {
  rules: CaptureRule[];
  warnings: string[];
  error: string | null;
} {
  if (json.trim() === '') return { rules: [], warnings: [], error: null };
  let decoded: unknown;
  try {
    decoded = JSON.parse(json);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { rules: [], warnings: [], error: `Invalid JSON: ${message}` };
  }
  if (!isRecord(decoded)) {
    return {
      rules: [],
      warnings: [],
      error: 'Expected a JSON object with a "rules" array',
    };
  }
  const warnings: string[] = [];
  for (const key of Object.keys(decoded)) {
    if (!KNOWN_DOCUMENT_FIELDS.has(key)) {
      warnings.push(`Unsupported top-level field "${key}" will be ignored`);
    }
  }
  const raw = decoded.rules;
  if (raw !== undefined && raw !== null && !Array.isArray(raw)) {
    return {
      rules: [],
      warnings,
      error: '"rules" must be an array',
    };
  }
  const items = Array.isArray(raw) ? raw : [];
  const rules: CaptureRule[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (!isRecord(item)) {
      warnings.push(`Rule ${index + 1}: expected an object; skipped`);
      continue;
    }
    const parsed = parseRule(item);
    rules.push(parsed.rule);
    for (const warning of parsed.warnings) {
      warnings.push(
        `Rule ${index + 1} (${parsed.rule.name || 'Untitled'}): ${warning}`,
      );
    }
  }
  return { rules, warnings, error: null };
}

/** Serialise rules in the daemon's document format. */
export function encodeRules(rules: CaptureRule[]): string {
  return JSON.stringify(
    { rules: rules.map((rule) => captureRuleToJson(rule)) },
    null,
    2,
  );
}

/**
 * Validate a pasted/edited document without touching the daemon. Validation
 * errors block import/save; unsupported-field warnings are informational.
 */
export function parseRulesDocument(json: string): RulesParseResult {
  if (json.trim() === '') {
    return { ok: true, rules: [], problems: [], warnings: [] };
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(json);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      rules: [],
      problems: [`Invalid JSON: ${message}`],
      warnings: [],
    };
  }
  if (!isRecord(decoded)) {
    return {
      ok: false,
      rules: [],
      problems: ['Expected a JSON object with a "rules" array'],
      warnings: [],
    };
  }
  const warnings: string[] = [];
  for (const key of Object.keys(decoded)) {
    if (!KNOWN_DOCUMENT_FIELDS.has(key)) {
      warnings.push(`Unsupported top-level field "${key}" will be ignored`);
    }
  }
  const raw = decoded.rules;
  if (raw !== undefined && raw !== null && !Array.isArray(raw)) {
    return {
      ok: false,
      rules: [],
      problems: ['"rules" must be an array'],
      warnings,
    };
  }
  const items = Array.isArray(raw) ? raw : [];
  const rules: CaptureRule[] = [];
  const problems: string[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (!isRecord(item)) {
      problems.push(`Rule ${index + 1}: expected an object`);
      continue;
    }
    try {
      const parsed = parseRule(item);
      for (const problem of validateRule(parsed.rule)) {
        problems.push(`Rule ${index + 1}: ${problem}`);
      }
      for (const warning of parsed.warnings) {
        warnings.push(`Rule ${index + 1} (${parsed.rule.name || 'Untitled'}): ${warning}`);
      }
      rules.push(parsed.rule);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      problems.push(`Rule ${index + 1}: ${message}`);
    }
  }
  return { ok: problems.length === 0, rules, problems, warnings };
}

/** Parse `Name: value` lines (blank lines and malformed rows are skipped). */
export function parseHeaderBlock(text: string): RuleHeader[] {
  const headers: RuleHeader[] = [];
  for (const line of text.split('\n')) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const name = line.slice(0, colon).trim();
    if (name === '') continue;
    headers.push({ name, value: line.slice(colon + 1).trim() });
  }
  return headers;
}

export function headerBlock(headers: RuleHeader[]): string {
  return headers.map((header) => `${header.name}: ${header.value}`).join('\n');
}

export function parseNameBlock(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

export function nameBlock(names: string[]): string {
  return names.join('\n');
}

/** `null` when pattern is empty or compiles as a regular expression. */
export function regexProblem(pattern: string): string | null {
  if (pattern === '') return null;
  try {
    new RegExp(pattern);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const STANDARD_BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Decode standard base64, tolerating whitespace and omitted padding. */
export function decodeStandardBase64(value: string): Uint8Array | null {
  const compact = value.replace(/\s+/g, '');
  if (compact === '') return new Uint8Array();
  if (!STANDARD_BASE64.test(compact)) return null;
  const remainder = compact.length % 4;
  if (remainder === 1) return null;
  const padded = remainder === 0 ? compact : compact + '='.repeat(4 - remainder);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

/** `null` when value is empty or decodes as standard base64. */
export function base64Problem(value: string): string | null {
  return decodeStandardBase64(value) === null
    ? 'not valid standard base64'
    : null;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

export function textToBase64(text: string): string {
  return bytesToBase64(new TextEncoder().encode(text));
}

export function decodeUtf8(bytes: Uint8Array, fatal = false): string {
  return new TextDecoder('utf-8', { fatal }).decode(bytes);
}

export function base64ToUtf8(value: string, fatal = false): string | null {
  const bytes = decodeStandardBase64(value);
  if (bytes === null) return null;
  try {
    return decodeUtf8(bytes, fatal);
  } catch {
    return null;
  }
}

/** Validate a text/base64 body pair. */
export function bodyPairProblem(text: string, base64: string): string | null {
  const encoded = base64Problem(base64);
  if (encoded !== null) return `base64 body: ${encoded}`;
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)) {
    return 'text body is not valid UTF-8';
  }
  return null;
}

function validRedirect(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== '';
  } catch {
    return false;
  }
}

/** Every problem the daemon would reject for this rule, in display order. */
export function validateRule(rule: CaptureRule): string[] {
  const problems: string[] = [];

  const hostPattern = regexProblem(rule.hostRegex);
  if (hostPattern !== null) problems.push(`host regex: ${hostPattern}`);
  const pathPattern = regexProblem(rule.pathRegex);
  if (pathPattern !== null) problems.push(`path regex: ${pathPattern}`);

  const requestBody = bodyPairProblem(rule.requestBody, rule.requestBodyBase64);
  if (requestBody !== null) problems.push(`request ${requestBody}`);
  const responseBody = bodyPairProblem(rule.responseBody, rule.responseBodyBase64);
  if (responseBody !== null) problems.push(`response ${responseBody}`);

  if (rule.delayMs < 0) problems.push('delay must not be negative');

  const mock = rule.mock;
  if (mock && (mock.status < 100 || mock.status > 599)) {
    problems.push(`mock status ${mock.status} is outside 100..599`);
  }
  for (let index = 0; index < rule.mockSequence.length; index += 1) {
    const response = rule.mockSequence[index];
    if (response.status < 100 || response.status > 599) {
      problems.push(
        `mock sequence response ${index + 1} status ${response.status} is outside 100..599`,
      );
    }
  }
  const status = rule.responseStatus;
  if (status !== null && (status < 100 || status > 599)) {
    problems.push(`response status ${status} is outside 100..599`);
  }

  const conditions = rule.pauseConditions ?? emptyPauseConditions();
  const pauseMin = conditions.statusMin;
  const pauseMax = conditions.statusMax;
  if (pauseMin !== null && (pauseMin < 100 || pauseMin > 599)) {
    problems.push(`pause status min ${pauseMin} is outside 100..599`);
  }
  if (pauseMax !== null && (pauseMax < 100 || pauseMax > 599)) {
    problems.push(`pause status max ${pauseMax} is outside 100..599`);
  }
  if (pauseMin !== null && pauseMax !== null && pauseMin > pauseMax) {
    problems.push(`pause status range ${pauseMin}..${pauseMax} is reversed`);
  }

  if (rule.redirect !== '' && !validRedirect(rule.redirect)) {
    problems.push('redirect must be an absolute http(s) URL');
  }

  const webSocket = rule.webSocketMock;
  if (webSocket) {
    for (let index = 0; index < webSocket.frames.length; index += 1) {
      const frame = webSocket.frames[index];
      if (frame.binaryBase64 === '') continue;
      const problem = base64Problem(frame.binaryBase64);
      if (problem !== null) {
        problems.push(`WebSocket frame ${index + 1} ${problem}`);
      }
    }
  }

  return problems;
}

/** Exact host, `*.suffix` (which also matches the apex) or `*`. */
export function hostMatches(host: string, pattern: string): boolean {
  const lowerHost = host.toLowerCase();
  const lowerPattern = pattern.toLowerCase();
  if (lowerPattern === '*') return true;
  if (lowerPattern.startsWith('*.')) {
    const suffix = lowerPattern.slice(2);
    return lowerHost === suffix || lowerHost.endsWith(`.${suffix}`);
  }
  return lowerHost === lowerPattern;
}

function compilePattern(pattern: string): RegExp | null {
  if (pattern === '') return null;
  try {
    return new RegExp(pattern);
  } catch {
    return null;
  }
}

/** True when the rule applies to this request. */
export function ruleMatches(
  rule: CaptureRule,
  {
    method,
    host,
    path,
  }: {
    method: string;
    host: string;
    path: string;
  },
): boolean {
  if (!rule.enabled) return false;
  if (rule.host !== '' && !hostMatches(host, rule.host)) return false;
  if (rule.hostRegex !== '') {
    const pattern = compilePattern(rule.hostRegex);
    if (pattern === null || !pattern.test(host)) return false;
  }
  if (
    rule.method !== '' &&
    rule.method.toLowerCase() !== method.toLowerCase()
  ) {
    return false;
  }
  if (rule.pathContains !== '' && !path.includes(rule.pathContains)) {
    return false;
  }
  if (rule.pathRegex !== '') {
    const pattern = compilePattern(rule.pathRegex);
    if (pattern === null || !pattern.test(path)) return false;
  }
  return true;
}

/** Host/path regex problem prefixed for display. */
export function rulesPatternProblem(pattern: string): string | null {
  const problem = regexProblem(pattern);
  return problem === null ? null : `invalid regex: ${problem}`;
}

/** Regex problems that would make the rule unusable, for the tester warning. */
export function ruleMatchProblems(rule: CaptureRule): string[] {
  const problems: string[] = [];
  const host = rulesPatternProblem(rule.hostRegex);
  if (host !== null) problems.push(`host ${host}`);
  const path = rulesPatternProblem(rule.pathRegex);
  if (path !== null) problems.push(`path ${path}`);
  return problems;
}

export interface RuleMatch {
  /** 1-based position in the saved rules array. */
  position: number;
  rule: CaptureRule;
  actions: string;
  /** False once an earlier mock has answered the request. */
  applies: boolean;
  /** This rule is the first matching mock, so nothing after it applies. */
  stopsHere: boolean;
  status: 'stops here' | 'applies' | 'after mock';
}

/** Every rule that matches method/host/path, in saved order. */
export function matchRules(
  rules: CaptureRule[],
  test: { method: string; host: string; path: string },
): RuleMatch[] {
  const matches: RuleMatch[] = [];
  let stopped = false;
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index];
    if (!ruleMatches(rule, test)) continue;
    const applies = !stopped;
    const hasMock = rule.mock !== null || rule.mockSequence.length > 0;
    const stopsHere = applies && hasMock;
    matches.push({
      position: index + 1,
      rule,
      actions: ruleActionSummary(rule),
      applies,
      stopsHere,
      status: stopsHere ? 'stops here' : applies ? 'applies' : 'after mock',
    });
    if (stopsHere) stopped = true;
  }
  return matches;
}

/** Compact description of everything a rule does, for the tester and list. */
export function ruleActionSummary(rule: CaptureRule): string {
  const requestHeaders = rule.setRequestHeaders.length;
  const removedRequestHeaders = rule.removeRequestHeaders.length;
  const responseHeaders = rule.setResponseHeaders.length;
  const removedResponseHeaders = rule.removeResponseHeaders.length;
  const frames = rule.webSocketMock?.frames.length ?? 0;
  const conditions = rule.pauseConditions ?? emptyPauseConditions();
  const parts: string[] = [];
  if (requestHeaders > 0) {
    parts.push(`set ${requestHeaders} request header${requestHeaders === 1 ? '' : 's'}`);
  }
  if (removedRequestHeaders > 0) {
    parts.push(
      `remove ${removedRequestHeaders} request header${removedRequestHeaders === 1 ? '' : 's'}`,
    );
  }
  if (rule.requestBodyBase64 !== '') parts.push('request body (base64)');
  else if (rule.requestBody !== '') parts.push('request body (text)');
  if (rule.redirect !== '') parts.push('redirect');
  if (rule.mockSequence.length > 0) {
    parts.push(
      `mock sequence (${rule.mockSequence.length} response${rule.mockSequence.length === 1 ? '' : 's'})`,
    );
  } else if (rule.mock) {
    parts.push(`mock ${rule.mock.status}`);
  }
  if (rule.webSocketMock) {
    parts.push(
      `WebSocket mock (${frames} frame${frames === 1 ? '' : 's'})`,
    );
  }
  if (rule.pauseRequest) {
    parts.push(
      hasConditionsFor(conditions, false)
        ? 'pause request (conditional)'
        : 'pause request',
    );
  }
  if (rule.delayMs > 0) parts.push(`delay ${rule.delayMs} ms`);
  if (responseHeaders > 0) {
    parts.push(
      `set ${responseHeaders} response header${responseHeaders === 1 ? '' : 's'}`,
    );
  }
  if (removedResponseHeaders > 0) {
    parts.push(
      `remove ${removedResponseHeaders} response header${removedResponseHeaders === 1 ? '' : 's'}`,
    );
  }
  if (rule.responseStatus !== null) parts.push(`status ${rule.responseStatus}`);
  if (rule.responseBodyBase64 !== '') parts.push('response body (base64)');
  else if (rule.responseBody !== '') parts.push('response body (text)');
  if (rule.pauseResponse) {
    parts.push(
      hasConditionsFor(conditions, true)
        ? 'pause response (conditional)'
        : 'pause response',
    );
  }
  return parts.length === 0 ? 'no actions' : parts.join(' · ');
}

/** Short constraint summary shown in the rule list. */
export function ruleListSummary(rule: CaptureRule): string {
  const parts: string[] = [];
  if (rule.method !== '') parts.push(rule.method);
  if (rule.host !== '') parts.push(rule.host);
  if (rule.hostRegex !== '') parts.push(`host~${rule.hostRegex}`);
  if (rule.pathContains !== '') parts.push(rule.pathContains);
  if (rule.pathRegex !== '') parts.push(`path~${rule.pathRegex}`);
  if (rule.requestBody !== '' || rule.requestBodyBase64 !== '') parts.push('req body');
  if (rule.mockSequence.length > 0) {
    parts.push(`seq mock ${rule.mockSequence.length}`);
  } else if (rule.mock) {
    parts.push(`mock ${rule.mock.status}`);
  }
  if (rule.webSocketMock) parts.push('ws mock');
  if (rule.redirect !== '') parts.push('redirect');
  if (rule.pauseConditions && !isPauseConditionsEmpty(rule.pauseConditions)) {
    parts.push('conditional pause');
  }
  return parts.length === 0 ? 'everything' : parts.join(' · ');
}
