/**
 * Declarative response assertions and variable extraction rules for the API
 * client. Pure TypeScript, no network or UI dependencies.
 */

export type ApiAssertionType =
  | 'status'
  | 'duration'
  | 'header'
  | 'body'
  | 'contentType';

export type ApiAssertionOperator =
  | 'equals'
  | 'inRange'
  | 'oneOf'
  | 'lessThan'
  | 'atMost'
  | 'exists'
  | 'contains'
  | 'equalsJson'
  | 'jsonPathExists'
  | 'jsonPathEquals'
  | 'jsonPathContains';

export const API_ASSERTION_TYPE_LABELS: Record<ApiAssertionType, string> = {
  status: 'Status',
  duration: 'Response time',
  header: 'Header',
  body: 'Body',
  contentType: 'Content type',
};

export const API_ASSERTION_OPERATOR_LABELS: Record<ApiAssertionOperator, string> = {
  equals: 'equals',
  inRange: 'in range / class',
  oneOf: 'one of',
  lessThan: 'less than',
  atMost: 'at most',
  exists: 'exists',
  contains: 'contains',
  equalsJson: 'equals JSON',
  jsonPathExists: 'JSON path exists',
  jsonPathEquals: 'JSON path equals',
  jsonPathContains: 'JSON path contains',
};

export const API_ASSERTION_TYPES: ApiAssertionType[] = [
  'status',
  'duration',
  'header',
  'body',
  'contentType',
];

export function assertionOperators(type: ApiAssertionType): ApiAssertionOperator[] {
  switch (type) {
    case 'status':
      return ['equals', 'inRange', 'oneOf'];
    case 'duration':
      return ['lessThan', 'atMost'];
    case 'header':
      return ['exists', 'equals', 'contains'];
    case 'body':
      return [
        'contains',
        'equalsJson',
        'jsonPathExists',
        'jsonPathEquals',
        'jsonPathContains',
      ];
    case 'contentType':
      return ['contains'];
  }
}

export interface ApiAssertionModel {
  id: string;
  name: string;
  type: ApiAssertionType;
  target: string;
  operator: ApiAssertionOperator;
  expected: string;
  enabled: boolean;
}

export type ApiExtractionSource = 'json' | 'header' | 'status';

export interface ApiExtractionModel {
  id: string;
  name: string;
  source: ApiExtractionSource;
  path: string;
}

let idCounter = 0;
function localId(prefix: string): string {
  idCounter++;
  const stamp = Date.now().toString(36);
  return `${prefix}_${stamp}_${idCounter.toString(36)}`;
}

const textOf = (value: unknown, fallback = ''): string =>
  typeof value === 'string'
    ? value
    : value == null
      ? fallback
      : typeof value === 'number' || typeof value === 'boolean'
        ? String(value)
        : fallback;

const mapOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function expectedText(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function enabledText(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const lower = value.toLowerCase();
    if (lower === 'false' || lower === '0') return false;
  }
  return true;
}

export function parseApiAssertion(
  raw: unknown,
  warnings?: string[],
): ApiAssertionModel {
  const map = mapOf(raw);
  const rawType = textOf(map['type']).trim();
  let type: ApiAssertionType = 'status';
  if (API_ASSERTION_TYPES.includes(rawType as ApiAssertionType)) {
    type = rawType as ApiAssertionType;
  } else if (rawType) {
    warnings?.push(`Unsupported assertion type "${rawType}"; using status.`);
  }
  const rawOperator = textOf(map['operator']).trim();
  const operators = assertionOperators(type);
  let operator = operators[0];
  if (operators.includes(rawOperator as ApiAssertionOperator)) {
    operator = rawOperator as ApiAssertionOperator;
  } else if (rawOperator) {
    warnings?.push(
      `Assertion operator "${rawOperator}" is not valid for ${API_ASSERTION_TYPE_LABELS[type]}; using ${operator}.`,
    );
  }
  return {
    id: textOf(map['id']).trim() || localId('ast'),
    name: textOf(map['name']),
    type,
    target: textOf(map['target']),
    operator,
    expected: expectedText(map['expected']),
    enabled: enabledText(map['enabled'] ?? true),
  };
}

export function serializeAssertion(assertion: ApiAssertionModel) {
  return {
    id: assertion.id,
    name: assertion.name,
    type: assertion.type,
    target: assertion.target,
    operator: assertion.operator,
    expected: assertion.expected,
    enabled: assertion.enabled,
  };
}

export function describeApiAssertion(assertion: ApiAssertionModel): string {
  const target = assertion.target.trim();
  const expected = assertion.expected.trim();
  switch (assertion.type) {
    case 'status':
      if (assertion.operator === 'inRange') return `Status in ${target}`;
      if (assertion.operator === 'oneOf') return `Status one of [${expected}]`;
      return `Status equals ${expected}`;
    case 'duration':
      return `Response time ${API_ASSERTION_OPERATOR_LABELS[assertion.operator]} ${expected} ms`;
    case 'header': {
      const value = expected ? ` "${expected}"` : '';
      return `Header "${target}" ${API_ASSERTION_OPERATOR_LABELS[assertion.operator]}${value}`;
    }
    case 'body':
      if (assertion.operator === 'contains') return `Body contains "${expected}"`;
      if (assertion.operator === 'equalsJson') return 'Body equals JSON';
      if (assertion.operator === 'jsonPathExists') return `Body path "${target}" exists`;
      if (assertion.operator === 'jsonPathEquals') {
        return `Body path "${target}" equals ${expected}`;
      }
      if (assertion.operator === 'jsonPathContains') {
        return `Body path "${target}" contains ${expected}`;
      }
      return `Body ${API_ASSERTION_OPERATOR_LABELS[assertion.operator]} ${expected}`;
    case 'contentType':
      return `Content type contains "${expected}"`;
  }
}

export function assertionDisplayName(assertion: ApiAssertionModel): string {
  const trimmed = assertion.name.trim();
  return trimmed || describeApiAssertion(assertion);
}

export interface ApiTestResult {
  assertionId: string;
  name: string;
  passed: boolean;
  expected: string;
  actual: string;
  description: string;
  failed: boolean;
  /** Populated for script tests, including tests from nested runRequest calls. */
  requestId?: string;
  requestName?: string;
  /** 0 for the active request, 1+ for nested runRequest calls. */
  depth?: number;
}

export interface ApiExtractionResult {
  name: string;
  source: ApiExtractionSource;
  path: string;
  found: boolean;
  value: string;
  error: string;
  failed: boolean;
  display: string;
}

alignResultFlags();

function alignResultFlags() {
  // Placeholder to keep helper ordering explicit; flags are assigned at
  // construction below.
}

export interface ApiAssertionLimits {
  maxAssertions: number;
  maxJsonBytes: number;
}

export const DEFAULT_ASSERTION_LIMITS: ApiAssertionLimits = {
  maxAssertions: 100,
  maxJsonBytes: 2 * 1024 * 1024,
};

export interface HeaderLike {
  key?: string;
  name?: string;
  value: string;
  enabled?: boolean;
}

function headerName(header: HeaderLike): string {
  return (header.key ?? header.name ?? '').trim();
}

export interface EvaluateAssertionsInput {
  status: number;
  durationMs: number;
  headers?: HeaderLike[];
  body?: Uint8Array | string | null;
  contentType?: string | null;
  limits?: ApiAssertionLimits;
}

function makeTestResult(
  assertion: ApiAssertionModel,
  passed: boolean,
  expected: string,
  actual: string,
  failure?: string,
): ApiTestResult {
  const name = assertionDisplayName(assertion);
  return {
    assertionId: assertion.id,
    name,
    passed,
    expected,
    actual,
    description: passed ? name : failure ?? name,
    failed: !passed,
  };
}

function failResult(
  assertion: ApiAssertionModel,
  description: string,
  expected = '',
  actual = '',
): ApiTestResult {
  return {
    assertionId: assertion.id,
    name: assertionDisplayName(assertion),
    passed: false,
    expected,
    actual,
    description,
    failed: true,
  };
}

export function evaluateApiAssertions(
  assertions: ApiAssertionModel[],
  input: EvaluateAssertionsInput,
): ApiTestResult[] {
  const limits = input.limits ?? DEFAULT_ASSERTION_LIMITS;
  const bytes =
    input.body == null
      ? new Uint8Array()
      : typeof input.body === 'string'
        ? new TextEncoder().encode(input.body)
        : input.body;
  let bodyTextCache: string | null = null;
  const bodyText = () => {
    if (bodyTextCache == null) {
      bodyTextCache = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    }
    return bodyTextCache;
  };
  let jsonCache: { value: unknown; error: string | null; capped: boolean } | null =
    null;
  const jsonBody = () => {
    if (jsonCache) return jsonCache;
    if (limits.maxJsonBytes <= 0 || bytes.length > limits.maxJsonBytes) {
      jsonCache = {
        value: null,
        error: `Response body is ${describeBytes(bytes.length)}, above the ${describeBytes(Math.max(0, limits.maxJsonBytes))} JSON parse cap.`,
        capped: true,
      };
      return jsonCache;
    }
    let text = bodyText();
    if (text.startsWith('\uFEFF')) text = text.slice(1);
    try {
      jsonCache = { value: JSON.parse(text), error: null, capped: false };
    } catch (error) {
      jsonCache = {
        value: null,
        error: `Response body is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        capped: false,
      };
    }
    return jsonCache;
  };
  const headerValues = (name: string) => {
    const lower = name.trim().toLowerCase();
    return (input.headers ?? [])
      .filter((header) => headerName(header).toLowerCase() === lower)
      .map((header) => header.value);
  };
  const contentType = () => {
    const explicit = input.contentType?.trim();
    if (explicit) return explicit;
    const fromHeaders = headerValues('content-type');
    return fromHeaders.length ? fromHeaders[0] : null;
  };

  const evaluate = (assertion: ApiAssertionModel): ApiTestResult => {
    if (!assertionOperators(assertion.type).includes(assertion.operator)) {
      return failResult(
        assertion,
        `Operator "${assertion.operator}" is not valid for ${API_ASSERTION_TYPE_LABELS[assertion.type]}.`,
      );
    }
    if (assertion.type === 'status') {
      const expected = assertion.expected.trim();
      if (assertion.operator === 'equals') {
        const code = Number.parseInt(expected, 10);
        if (!Number.isFinite(code) || String(code) !== expected) {
          return failResult(
            assertion,
            `Status code "${expected}" is not an integer.`,
            expected,
            String(input.status),
          );
        }
        return makeTestResult(
          assertion,
          input.status === code,
          String(code),
          String(input.status),
          `Status ${input.status} is not ${code}.`,
        );
      }
      if (assertion.operator === 'inRange') {
        const rawRange = assertion.target.trim() || assertion.expected.trim();
        const range = parseStatusRange(rawRange);
        if ('error' in range) {
          return failResult(
            assertion,
            `Status range: ${range.error}`,
            rawRange,
            String(input.status),
          );
        }
        const passed = input.status >= range.min && input.status <= range.max;
        return makeTestResult(
          assertion,
          passed,
          range.label,
          String(input.status),
          `Status ${input.status} is outside ${range.label}.`,
        );
      }
      if (assertion.operator === 'oneOf') {
        const codes = parseStatusList(expected);
        if ('error' in codes) {
          return failResult(
            assertion,
            `Status list: ${codes.error}`,
            expected,
            String(input.status),
          );
        }
        return makeTestResult(
          assertion,
          codes.values.includes(input.status),
          codes.values.join(', '),
          String(input.status),
          `Status ${input.status} is not one of the listed codes.`,
        );
      }
      return failResult(assertion, 'Unsupported status operator.');
    }
    if (assertion.type === 'duration') {
      const parsed = parseMilliseconds(assertion.expected);
      if ('error' in parsed) {
        return failResult(
          assertion,
          `Response time: ${parsed.error}`,
          assertion.expected.trim(),
          `${input.durationMs} ms`,
        );
      }
      const limit = parsed.value;
      const passed =
        assertion.operator === 'lessThan'
          ? input.durationMs < limit
          : assertion.operator === 'atMost'
            ? input.durationMs <= limit
            : false;
      const comparison = assertion.operator === 'lessThan' ? '<' : '≤';
      return makeTestResult(
        assertion,
        passed,
        `${comparison} ${limit} ms`,
        `${input.durationMs} ms`,
        `Response took ${input.durationMs} ms, not ${comparison} ${limit} ms.`,
      );
    }
    if (assertion.type === 'header') {
      const name = assertion.target.trim();
      if (!name) return failResult(assertion, 'Header name is empty.');
      const values = headerValues(name);
      const joined = values.join(', ');
      const expected = assertion.expected.trim();
      if (assertion.operator === 'exists') {
        return makeTestResult(
          assertion,
          values.length > 0,
          'present',
          values.length ? joined : '(missing)',
          `Header "${name}" is missing.`,
        );
      }
      if (assertion.operator === 'equals') {
        if (!expected) {
          return failResult(
            assertion,
            'Header value to match is empty.',
            expected,
            values.length ? joined : '(missing)',
          );
        }
        const passed = values.some((value) => value === expected) || joined === expected;
        return makeTestResult(
          assertion,
          passed,
          expected,
          values.length ? joined : '(missing)',
          `Header "${name}" does not equal "${expected}".`,
        );
      }
      if (assertion.operator === 'contains') {
        if (!expected) {
          return failResult(
            assertion,
            'Header text to match is empty.',
            expected,
            values.length ? joined : '(missing)',
          );
        }
        const passed =
          values.some((value) => value.includes(expected)) || joined.includes(expected);
        return makeTestResult(
          assertion,
          passed,
          `contains "${expected}"`,
          values.length ? joined : '(missing)',
          `Header "${name}" does not contain "${expected}".`,
        );
      }
      return failResult(assertion, 'Unsupported header operator.');
    }
    if (assertion.type === 'contentType') {
      const expected = assertion.expected.trim();
      if (!expected) return failResult(assertion, 'Content type text is empty.');
      const actual = contentType();
      const passed = !!actual && actual.toLowerCase().includes(expected.toLowerCase());
      return makeTestResult(
        assertion,
        passed,
        `contains "${expected}" (case-insensitive)`,
        !actual ? '(missing)' : actual,
        `Content type does not contain "${expected}".`,
      );
    }
    // body
    if (assertion.operator === 'contains') {
      const text = assertion.expected.trim();
      if (!text) return failResult(assertion, 'Body text to match is empty.');
      const actual = bodyText();
      return makeTestResult(
        assertion,
        actual.includes(text),
        `contains "${text}"`,
        previewText(actual),
        `Body does not contain "${text}".`,
      );
    }
    if (assertion.operator === 'equalsJson') {
      const actual = jsonBody();
      if (actual.error) {
        return failResult(
          assertion,
          actual.error,
          assertion.expected,
          actual.capped ? '(not parsed)' : '(invalid JSON)',
        );
      }
      const expectedRaw = assertion.expected.trim();
      if (!expectedRaw) {
        return failResult(
          assertion,
          'Expected JSON is empty.',
          '',
          previewValue(actual.value),
        );
      }
      let expected: unknown;
      try {
        expected = JSON.parse(expectedRaw);
      } catch (error) {
        return failResult(
          assertion,
          `Expected JSON is not valid: ${error instanceof Error ? error.message : String(error)}`,
          expectedRaw,
          previewValue(actual.value),
        );
      }
      return makeTestResult(
        assertion,
        deepEquals(actual.value, expected),
        previewValue(expected),
        previewValue(actual.value),
        'Response JSON does not structurally equal the expected value.',
      );
    }
    if (
      assertion.operator === 'jsonPathExists' ||
      assertion.operator === 'jsonPathEquals' ||
      assertion.operator === 'jsonPathContains'
    ) {
      const path = assertion.target.trim();
      if (!path) return failResult(assertion, 'JSON path is empty.');
      const body = jsonBody();
      if (body.error) {
        return failResult(
          assertion,
          body.error,
          path,
          body.capped ? '(not parsed)' : '(invalid JSON)',
        );
      }
      const resolution = resolveApiJsonPath(body.value, path);
      if (resolution.error) {
        return failResult(assertion, resolution.error, path, '(invalid path)');
      }
      if (!resolution.found) {
        return failResult(
          assertion,
          `JSON path "${path}" was not found.`,
          assertion.operator === 'jsonPathExists'
            ? `${path} exists`
            : assertion.expected,
          '(missing)',
        );
      }
      if (assertion.operator === 'jsonPathExists') {
        return makeTestResult(
          assertion,
          true,
          `${path} exists`,
          previewValue(resolution.value),
        );
      }
      const expected = decodeExpected(assertion.expected);
      if (assertion.operator === 'jsonPathEquals') {
        return makeTestResult(
          assertion,
          deepEquals(resolution.value, expected),
          previewValue(expected),
          previewValue(resolution.value),
          `JSON path "${path}" does not equal the expected value.`,
        );
      }
      return makeTestResult(
        assertion,
        valueContains(resolution.value, expected, assertion.expected),
        previewValue(expected),
        previewValue(resolution.value),
        `JSON path "${path}" does not contain the expected value.`,
      );
    }
    return failResult(assertion, 'Unsupported body operator.');
  };

  const results: ApiTestResult[] = [];
  const enabled = assertions.filter((assertion) => assertion.enabled);
  const cap = Math.max(0, limits.maxAssertions);
  const runnable = enabled.length > cap ? enabled.slice(0, cap) : enabled;
  for (const assertion of runnable) {
    try {
      results.push(evaluate(assertion));
    } catch (error) {
      results.push(
        failResult(
          assertion,
          `Could not evaluate "${assertionDisplayName(assertion)}": ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    }
  }
  if (enabled.length > cap) {
    const skipped = enabled.length - cap;
    results.push({
      assertionId: '',
      name: 'Assertion limit',
      passed: false,
      expected: `at most ${cap} enabled assertions`,
      actual: `${enabled.length} enabled`,
      description: `Only the first ${cap} enabled assertions were evaluated; ${skipped} ${skipped === 1 ? 'assertion was' : 'assertions were'} skipped.`,
      failed: true,
    });
  }
  return results;
}

export function evaluateApiResponse(
  response: {
    status: number;
    durationMs: number;
    headers: HeaderLike[];
    bodyBytes?: Uint8Array;
    bodyBase64?: string;
    contentType?: string;
  },
  assertions: ApiAssertionModel[],
  limits?: ApiAssertionLimits,
): ApiTestResult[] {
  return evaluateApiAssertions(assertions, {
    status: response.status,
    durationMs: response.durationMs,
    headers: response.headers,
    body: response.bodyBytes ?? decodeMaybeBase64(response.bodyBase64),
    contentType: response.contentType,
    limits,
  });
}

function decodeMaybeBase64(value: string | undefined): Uint8Array {
  if (!value) return new Uint8Array();
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return new Uint8Array();
  }
}

function describeBytes(bytes: number): string {
  const kib = 1024;
  const mib = 1024 * 1024;
  if (bytes >= mib) return `${(bytes / mib).toFixed(1)} MiB`;
  if (bytes >= kib) return `${(bytes / kib).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function previewValue(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  let text: string;
  try {
    text = typeof value === 'string' ? JSON.stringify(value) : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function previewText(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 120 ? `${flat.slice(0, 120)}…` : flat;
}

function decodeExpected(raw: string): unknown {
  const text = raw.trim();
  if (!text) return '';
  try {
    return JSON.parse(text);
  } catch {
    return raw;
  }
}

export function deepEquals(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left === 'number' && typeof right === 'number') {
    return left === right;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    return left.every((value, index) => deepEquals(value, right[index]));
  }
  if (
    left &&
    right &&
    typeof left === 'object' &&
    typeof right === 'object' &&
    !Array.isArray(left) &&
    !Array.isArray(right)
  ) {
    const l = left as Record<string, unknown>;
    const r = right as Record<string, unknown>;
    const lk = Object.keys(l);
    if (lk.length !== Object.keys(r).length) return false;
    return lk.every(
      (key) => Object.prototype.hasOwnProperty.call(r, key) && deepEquals(l[key], r[key]),
    );
  }
  return false;
}

function valueContains(actual: unknown, expected: unknown, expectedRaw: string): boolean {
  if (typeof actual === 'string') {
    const text = typeof expected === 'string' ? expected : expectedRaw.trim();
    return actual.includes(text);
  }
  if (Array.isArray(actual)) {
    return actual.some((value) => deepEquals(value, expected));
  }
  if (actual && typeof actual === 'object') {
    if (typeof expected === 'string') {
      return Object.prototype.hasOwnProperty.call(actual, expected);
    }
    return Object.values(actual as Record<string, unknown>).some((value) =>
      deepEquals(value, expected),
    );
  }
  const text = typeof expected === 'string' ? expected : expectedRaw.trim();
  return String(actual ?? 'null').includes(text);
}

function parseStatusRange(
  raw: string,
): { min: number; max: number; label: string } | { error: string } {
  const text = raw.trim().toLowerCase().replace(/[–—]/g, '-');
  if (!text) return { error: 'range/class is empty (use 2xx or 200-299)' };
  const classMatch = /^([1-5])xx$/.exec(text);
  if (classMatch) {
    const start = Number.parseInt(classMatch[1], 10) * 100;
    return { min: start, max: start + 99, label: `${start / 100}xx` };
  }
  const rangeMatch = /^(\d{1,3})\s*(?:-|\.\.)\s*(\d{1,3})$/.exec(text);
  if (rangeMatch) {
    const min = Number.parseInt(rangeMatch[1], 10);
    const max = Number.parseInt(rangeMatch[2], 10);
    if (min > max) return { error: 'range start is greater than its end' };
    return { min, max, label: `${min}-${max}` };
  }
  if (/^\d{3}$/.test(text)) {
    const code = Number.parseInt(text, 10);
    return { min: code, max: code, label: `${code}` };
  }
  return { error: 'expected 2xx or a range like 200-299' };
}

function parseStatusList(raw: string): { values: number[] } | { error: string } {
  const text = raw.trim();
  if (!text) return { error: 'list is empty' };
  const parts: string[] = [];
  if (text.startsWith('[')) {
    try {
      const decoded = JSON.parse(text);
      if (!Array.isArray(decoded)) {
        return { error: 'expected a JSON array of status codes' };
      }
      for (const value of decoded) {
        if (typeof value === 'number' && Number.isInteger(value)) {
          parts.push(String(value));
        } else if (typeof value === 'string') {
          parts.push(value);
        } else {
          return { error: 'status list items must be whole numbers or strings' };
        }
      }
    } catch (error) {
      return {
        error: `invalid JSON array: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  } else {
    parts.push(...text.split(','));
  }
  const codes: number[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      return { error: `"${trimmed}" is not a status code` };
    }
    codes.push(Number.parseInt(trimmed, 10));
  }
  if (codes.length === 0) return { error: 'list is empty' };
  return { values: codes };
}

function parseMilliseconds(raw: string): { value: number } | { error: string } {
  let text = raw.trim().toLowerCase();
  if (text.endsWith('ms')) text = text.slice(0, -2).trim();
  if (!text) return { error: 'milliseconds are empty' };
  if (!/^-?\d+$/.test(text)) return { error: `"${raw.trim()}" is not an integer` };
  const value = Number.parseInt(text, 10);
  if (value < 0) return { error: 'milliseconds must not be negative' };
  return { value };
}

// ---------------------------------------------------------------------------
// JSON path subset
// ---------------------------------------------------------------------------

export interface ApiJsonPathResolution {
  found: boolean;
  value: unknown;
  error: string | null;
  isValid: boolean;
}

export function resolveApiJsonPath(
  document: unknown,
  path: string,
  options?: { syntaxOnly?: boolean },
): ApiJsonPathResolution {
  const syntaxOnly = options?.syntaxOnly ?? false;
  const source = path.trim();
  if (!source || source === '$') {
    return { found: true, value: document, error: null, isValid: true };
  }
  let index = source.startsWith('$') ? 1 : 0;
  let current = document;
  const invalid = (message: string): ApiJsonPathResolution => ({
    found: false,
    value: null,
    error: `Invalid JSON path "${path}": ${message}`,
    isValid: false,
  });
  const readKey = (
    target: unknown,
    key: string,
  ): { found: boolean; value: unknown; error: string | null } => {
    if (target && typeof target === 'object' && !Array.isArray(target)) {
      const record = target as Record<string, unknown>;
      if (Object.prototype.hasOwnProperty.call(record, key)) {
        return { found: true, value: record[key], error: null };
      }
      return { found: false, value: null, error: null };
    }
    return {
      found: false,
      value: null,
      error: `cannot read key "${key}" from ${jsonType(target)}`,
    };
  };

  while (index < source.length) {
    const char = source[index];
    if (char === '.') {
      index++;
      if (index >= source.length) {
        return invalid(`expected a key after "." at position ${index - 1}`);
      }
      const start = index;
      while (
        index < source.length &&
        source[index] !== '.' &&
        source[index] !== '['
      ) {
        index++;
      }
      const key = source.slice(start, index).trim();
      if (!key) return invalid(`empty key at position ${start}`);
      const step = syntaxOnly
        ? { found: true, value: null, error: null }
        : readKey(current, key);
      if (step.error) return invalid(step.error);
      if (!step.found) {
        return { found: false, value: null, error: null, isValid: true };
      }
      current = step.value;
      continue;
    }
    if (char === '[') {
      index++;
      while (index < source.length && source[index].trim() === '') index++;
      if (index >= source.length) return invalid('unterminated "["');
      const quote = source[index];
      if (quote === '"' || quote === "'") {
        index++;
        let buffer = '';
        let closed = false;
        while (index < source.length) {
          const value = source[index++];
          if (value === quote) {
            closed = true;
            break;
          }
          if (value === '\\') {
            if (index >= source.length) {
              return invalid('unterminated escape in quoted key');
            }
            const escape = source[index++];
            if (escape === 'u') {
              if (index + 4 > source.length) {
                return invalid('incomplete unicode escape in quoted key');
              }
              const hex = source.slice(index, index + 4);
              const code = Number.parseInt(hex, 16);
              if (!Number.isFinite(code)) {
                return invalid(`invalid unicode escape "\\u${hex}"`);
              }
              buffer += String.fromCharCode(code);
              index += 4;
            } else {
              buffer +=
                escape === 'n'
                  ? '\n'
                  : escape === 'r'
                    ? '\r'
                    : escape === 't'
                      ? '\t'
                      : escape === 'b'
                        ? '\b'
                        : escape === 'f'
                          ? '\f'
                          : escape;
            }
          } else {
            buffer += value;
          }
        }
        if (!closed) return invalid('unterminated quoted key');
        while (index < source.length && source[index].trim() === '') index++;
        if (index >= source.length || source[index] !== ']') {
          return invalid('expected "]" after quoted key');
        }
        index++;
        const step = syntaxOnly
          ? { found: true, value: null, error: null }
          : readKey(current, buffer);
        if (step.error) return invalid(step.error);
        if (!step.found) {
          return { found: false, value: null, error: null, isValid: true };
        }
        current = step.value;
        continue;
      }
      const start = index;
      while (index < source.length && source[index] !== ']') index++;
      if (index >= source.length) return invalid('unterminated "["');
      const raw = source.slice(start, index).trim();
      index++;
      if (!raw) return invalid('empty array index');
      if (!/^\d+$/.test(raw)) {
        return invalid(`array index "${raw}" is not a non-negative integer`);
      }
      const position = Number.parseInt(raw, 10);
      if (!Number.isFinite(position)) {
        return invalid(`array index "${raw}" is too large`);
      }
      if (Array.isArray(current)) {
        if (position >= current.length) {
          return { found: false, value: null, error: null, isValid: true };
        }
        current = current[position];
      } else if (!syntaxOnly) {
        return invalid(`cannot index ${jsonType(current)} with [${raw}]`);
      }
      continue;
    }
    if (index === 0) {
      const start = index;
      while (
        index < source.length &&
        source[index] !== '.' &&
        source[index] !== '['
      ) {
        index++;
      }
      const key = source.slice(start, index).trim();
      if (!key) return invalid(`empty key at position ${start}`);
      const step = syntaxOnly
        ? { found: true, value: null, error: null }
        : readKey(current, key);
      if (step.error) return invalid(step.error);
      if (!step.found) {
        return { found: false, value: null, error: null, isValid: true };
      }
      current = step.value;
      continue;
    }
    return invalid(`unexpected "${char}" at position ${index}`);
  }
  return { found: true, value: current, error: null, isValid: true };
}

export function validateApiJsonPathSyntax(path: string): string | null {
  const trimmed = path.trim();
  if (!trimmed) return 'JSON path is empty.';
  return resolveApiJsonPath(null, trimmed, { syntaxOnly: true }).error;
}

function jsonType(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'object') return 'an object';
  if (typeof value === 'string') return 'a string';
  if (typeof value === 'number') return 'a number';
  if (typeof value === 'boolean') return 'a boolean';
  return `a ${typeof value}`;
}

// ---------------------------------------------------------------------------
// Builders (Postman-style snippets, without scripts)
// ---------------------------------------------------------------------------

export function buildStatusAssertion(
  status: number,
  options?: { name?: string; enabled?: boolean },
): ApiAssertionModel {
  return {
    id: localId('ast'),
    name: options?.name ?? '',
    type: 'status',
    target: '',
    operator: 'equals',
    expected: String(status),
    enabled: options?.enabled ?? true,
  };
}

export function buildStatusRangeAssertion(
  range: string,
  options?: { name?: string; enabled?: boolean },
): ApiAssertionModel {
  return {
    id: localId('ast'),
    name: options?.name ?? '',
    type: 'status',
    target: range,
    operator: 'inRange',
    expected: '',
    enabled: options?.enabled ?? true,
  };
}

export function buildResponseTimeAssertion(
  maxMs: number,
  options?: { name?: string; enabled?: boolean },
): ApiAssertionModel {
  return {
    id: localId('ast'),
    name: options?.name ?? '',
    type: 'duration',
    target: '',
    operator: 'atMost',
    expected: String(maxMs),
    enabled: options?.enabled ?? true,
  };
}

export function buildHeaderContainsAssertion(
  name: string,
  text: string,
  options?: { name?: string; enabled?: boolean },
): ApiAssertionModel {
  return {
    id: localId('ast'),
    name: options?.name ?? '',
    type: 'header',
    target: name,
    operator: 'contains',
    expected: text,
    enabled: options?.enabled ?? true,
  };
}

export function buildJsonPathEqualsAssertion(
  path: string,
  expected: unknown,
  options?: { name?: string; enabled?: boolean },
): ApiAssertionModel {
  return {
    id: localId('ast'),
    name: options?.name ?? '',
    type: 'body',
    target: path,
    operator: 'jsonPathEquals',
    expected: jsonText(expected),
    enabled: options?.enabled ?? true,
  };
}

export function buildJsonPathExistsAssertion(
  path: string,
  options?: { name?: string; enabled?: boolean },
): ApiAssertionModel {
  return {
    id: localId('ast'),
    name: options?.name ?? '',
    type: 'body',
    target: path,
    operator: 'jsonPathExists',
    expected: '',
    enabled: options?.enabled ?? true,
  };
}

export function buildContentTypeAssertion(
  text: string,
  options?: { name?: string; enabled?: boolean },
): ApiAssertionModel {
  return {
    id: localId('ast'),
    name: options?.name ?? '',
    type: 'contentType',
    target: '',
    operator: 'contains',
    expected: text,
    enabled: options?.enabled ?? true,
  };
}

function jsonText(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

// ---------------------------------------------------------------------------
// Extraction parsing / evaluation
// ---------------------------------------------------------------------------

export function parseApiExtraction(
  raw: unknown,
  warnings?: string[],
): ApiExtractionModel {
  const map = mapOf(raw);
  const rawSource = textOf(map['source']).trim().toLowerCase();
  let source: ApiExtractionSource = 'json';
  if (
    rawSource === '' ||
    rawSource === 'json' ||
    rawSource === 'jsonpath' ||
    rawSource === 'json_path' ||
    rawSource === 'path'
  ) {
    source = 'json';
  } else if (rawSource === 'header') source = 'header';
  else if (rawSource === 'status') source = 'status';
  else {
    warnings?.push(`Unsupported extraction source "${rawSource}"; using JSON.`);
  }
  return {
    id: textOf(map['id']).trim() || localId('ext'),
    name: textOf(map['name'] ?? map['key']),
    source,
    path: textOf(map['path'] ?? map['target'] ?? map['json_path']),
  };
}

export function serializeExtraction(extraction: ApiExtractionModel) {
  return {
    id: extraction.id,
    name: extraction.name,
    source: extraction.source,
    path: extraction.path,
  };
}

const EXTRACTION_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function extractionValidationError(
  extraction: ApiExtractionModel,
): string | null {
  const trimmed = extraction.name.trim();
  if (!trimmed) return 'Name is required.';
  if (!EXTRACTION_NAME_PATTERN.test(trimmed)) {
    return 'Use letters, digits, "_", "." or "-"; start with a letter or "_".';
  }
  if (extraction.source === 'status') return null;
  const path = extraction.path.trim();
  if (!path) {
    return extraction.source === 'header'
      ? 'Header name is required.'
      : 'JSON path is required.';
  }
  if (extraction.source === 'json') return validateApiJsonPathSyntax(path);
  if (!HEADER_NAME_PATTERN.test(path)) {
    return 'Header name contains invalid characters.';
  }
  return null;
}

export function apiExtractionErrors(
  rows: ApiExtractionModel[],
): Record<number, string> {
  const errors: Record<number, string> = {};
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const name = row.name.trim().toLowerCase();
    if (name) counts[name] = (counts[name] ?? 0) + 1;
  }
  rows.forEach((row, index) => {
    const error = extractionValidationError(row);
    if (error) {
      errors[index] = error;
      return;
    }
    if ((counts[row.name.trim().toLowerCase()] ?? 0) > 1) {
      errors[index] = `Duplicate variable name "${row.name.trim()}".`;
    }
  });
  return errors;
}

export function evaluateApiExtractions(
  extractions: ApiExtractionModel[],
  input: {
    status: number;
    headers?: HeaderLike[];
    body?: Uint8Array | string | null;
    contentType?: string | null;
    maxJsonBytes?: number;
  },
): ApiExtractionResult[] {
  if (extractions.length === 0) return [];
  const rowErrors = apiExtractionErrors(extractions);
  const bytes =
    input.body == null
      ? new Uint8Array()
      : typeof input.body === 'string'
        ? new TextEncoder().encode(input.body)
        : input.body;
  const maxJsonBytes = input.maxJsonBytes ?? 2 * 1024 * 1024;
  let parsedJson: { value: unknown; error: string | null } | null = null;
  const jsonDoc = () => {
    if (parsedJson) return parsedJson;
    if (maxJsonBytes <= 0 || bytes.length > maxJsonBytes) {
      parsedJson = {
        value: null,
        error: 'Response body is too large to parse for extraction.',
      };
      return parsedJson;
    }
    let text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    if (text.startsWith('\uFEFF')) text = text.slice(1);
    try {
      parsedJson = { value: JSON.parse(text), error: null };
    } catch (error) {
      parsedJson = {
        value: null,
        error: `Response body is not JSON: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    return parsedJson;
  };

  const results: ApiExtractionResult[] = [];
  extractions.forEach((rule, index) => {
    const name = rule.name.trim();
    const path = rule.path.trim();
    const rowError = rowErrors[index];
    const push = (
      partial: Partial<ApiExtractionResult> & { found: boolean },
    ) => {
      const result: ApiExtractionResult = {
        name: name || rule.name,
        source: rule.source,
        path,
        found: partial.found,
        value: partial.value ?? '',
        error: partial.error ?? '',
        failed: !partial.found || !!partial.error,
        display: '',
      };
      result.display = result.found
        ? result.value
        : result.error || '(missing)';
      results.push(result);
    };
    if (rowError) {
      push({ found: false, error: rowError });
      return;
    }
    if (rule.source === 'status') {
      push({ found: true, value: String(input.status) });
      return;
    }
    if (rule.source === 'header') {
      const values = (input.headers ?? [])
        .filter(
          (header) => headerName(header).toLowerCase() === path.toLowerCase(),
        )
        .map((header) => header.value);
      if (values.length === 0) {
        push({ found: false, error: `Header "${path}" is missing.` });
      } else {
        push({ found: true, value: values.join(', ') });
      }
      return;
    }
    const doc = jsonDoc();
    if (doc.error) {
      push({ found: false, error: doc.error });
      return;
    }
    const resolution = resolveApiJsonPath(doc.value, path);
    if (resolution.error) {
      push({ found: false, error: resolution.error });
    } else if (!resolution.found) {
      push({ found: false, error: `JSON path "${path}" was not found.` });
    } else {
      push({ found: true, value: extractionValue(resolution.value) });
    }
  });
  return results;
}

function extractionValue(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
