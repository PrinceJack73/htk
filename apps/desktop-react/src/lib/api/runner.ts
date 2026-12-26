/**
 * Collection runner data files, extraction evaluation and report formatting.
 */
import {
  evaluateApiExtractions,
  type ApiExtractionResult,
  type ApiTestResult,
} from './assertions';

export type ApiRunReportFormat = 'json' | 'junit' | 'sarif';

export const API_RUN_REPORT_FORMATS: Record<
  ApiRunReportFormat,
  { extension: string; label: string }
> = {
  json: { extension: 'json', label: 'JSON' },
  junit: { extension: 'xml', label: 'JUnit XML' },
  sarif: { extension: 'sarif', label: 'SARIF' },
};

export class ApiRunDataException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApiRunDataException';
  }
}

export interface ApiRunData {
  columns: string[];
  rows: Record<string, string>[];
  format: 'csv' | 'json';
  length: number;
  summary: string;
}

function makeRunData(
  columns: string[],
  rows: Record<string, string>[],
  format: 'csv' | 'json',
): ApiRunData {
  return {
    columns,
    rows,
    format,
    length: rows.length,
    summary: `${rows.length} ${rows.length === 1 ? 'row' : 'rows'} · ${columns.length} ${columns.length === 1 ? 'column' : 'columns'}`,
  };
}

function validateColumns(columns: string[], label: string) {
  if (columns.length === 0) {
    throw new ApiRunDataException(`${label} has no columns.`);
  }
  const seen = new Set<string>();
  for (const column of columns) {
    if (!column) throw new ApiRunDataException(`${label} has an empty column name.`);
    if (seen.has(column)) {
      throw new ApiRunDataException(`${label} repeats the column "${column}".`);
    }
    seen.add(column);
  }
}

export function parseApiRunData(content: string, fileName?: string): ApiRunData {
  const body = content.startsWith('\uFEFF') ? content.slice(1) : content;
  const name = (fileName ?? '').toLowerCase().trim();
  if (name.endsWith('.csv')) return parseCsvData(body);
  if (name.endsWith('.json')) return parseJsonData(body);
  const trimmed = body.trimStart();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) return parseJsonData(body);
  return parseCsvData(body);
}

function parseCsvData(content: string): ApiRunData {
  if (!content.trim()) {
    throw new ApiRunDataException('The CSV data file is empty.');
  }
  const records: string[][] = [];
  let field = '';
  let record: string[] = [];
  let inQuotes = false;
  let index = 0;
  const endField = () => {
    record.push(field);
    field = '';
  };
  const endRecord = () => {
    endField();
    records.push(record);
    record = [];
  };
  while (index < content.length) {
    const char = content[index];
    if (inQuotes) {
      if (char === '"') {
        if (index + 1 < content.length && content[index + 1] === '"') {
          field += '"';
          index += 2;
          continue;
        }
        inQuotes = false;
        index++;
        continue;
      }
      field += char;
      index++;
      continue;
    }
    if (char === '"') {
      inQuotes = true;
      index++;
      continue;
    }
    if (char === ',') {
      endField();
      index++;
      continue;
    }
    if (char === '\r' || char === '\n') {
      if (char === '\r' && index + 1 < content.length && content[index + 1] === '\n') {
        index++;
      }
      endRecord();
      index++;
      continue;
    }
    field += char;
    index++;
  }
  if (inQuotes) {
    throw new ApiRunDataException('The CSV data file has an unterminated quote.');
  }
  if (field || record.length > 0) endRecord();
  while (
    records.length > 0 &&
    records[records.length - 1].every((cell) => cell.trim() === '')
  ) {
    records.pop();
  }
  if (records.length === 0) {
    throw new ApiRunDataException('The CSV data file has no header row.');
  }
  const header = records[0].map((cell) => cell.trim());
  validateColumns(header, 'CSV header');
  const rows: Record<string, string>[] = [];
  for (let rowIndex = 1; rowIndex < records.length; rowIndex++) {
    const cells = records[rowIndex];
    if (cells.every((cell) => cell.trim() === '')) continue;
    if (cells.length > header.length) {
      throw new ApiRunDataException(
        `CSV row ${rowIndex + 1} has ${cells.length} cells but the header has ${header.length} columns.`,
      );
    }
    const row: Record<string, string> = {};
    header.forEach((column, index) => {
      row[column] = index < cells.length ? cells[index] : '';
    });
    rows.push(row);
  }
  return makeRunData(header, rows, 'csv');
}

function parseJsonData(content: string): ApiRunData {
  let decoded: unknown;
  try {
    decoded = JSON.parse(content);
  } catch (error) {
    throw new ApiRunDataException(
      `JSON data is not valid: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!Array.isArray(decoded)) {
    throw new ApiRunDataException(
      'JSON data must be an array of objects, e.g. [{"id": 1}].',
    );
  }
  if (decoded.length === 0) {
    throw new ApiRunDataException('The JSON data array has no rows.');
  }
  const columns: string[] = [];
  const columnSet = new Set<string>();
  const rows: Record<string, string>[] = [];
  decoded.forEach((entry, rowIndex) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new ApiRunDataException(`JSON row ${rowIndex + 1} is not an object.`);
    }
    const row: Record<string, string> = {};
    for (const [rawKey, value] of Object.entries(entry as Record<string, unknown>)) {
      const key = rawKey.trim();
      if (!key) {
        throw new ApiRunDataException(
          `JSON row ${rowIndex + 1} has an empty column name.`,
        );
      }
      if (!columnSet.has(key)) {
        columnSet.add(key);
        columns.push(key);
      }
      if (value == null) row[key] = '';
      else if (typeof value === 'string') row[key] = value;
      else if (typeof value === 'number' || typeof value === 'boolean') {
        row[key] = String(value);
      } else {
        throw new ApiRunDataException(
          `JSON row ${rowIndex + 1} column "${key}" must be a string, number, boolean or null.`,
        );
      }
    }
    rows.push(row);
  });
  validateColumns(columns, 'JSON data');
  for (const row of rows) {
    for (const column of columns) {
      if (!(column in row)) row[column] = '';
    }
  }
  return makeRunData(columns, rows, 'json');
}

export { evaluateApiExtractions };

export interface ApiRunRow {
  iteration: number;
  requestId: string;
  name: string;
  method: string;
  url: string;
  folderPath: string;
  totalAssertions: number;
  totalExtractions: number;
  done: boolean;
  skipped: boolean;
  nextRequestSet: boolean;
  nextRequest: string | null;
  status: number;
  durationMs: number;
  error: string;
  assertions: ApiTestResult[];
  extractions: ApiExtractionResult[];
  missingVariables: string[];
  extracted: Record<string, string>;
  passedAssertions: number;
  failedAssertions: number;
  assertionFailed: boolean;
  failed: boolean;
  passed: boolean;
  assertionSummary: string;
}

export function makeRunRow(init: {
  iteration: number;
  requestId: string;
  name: string;
  method: string;
  url: string;
  folderPath?: string;
  totalAssertions?: number;
  totalExtractions?: number;
}): ApiRunRow {
  const row: ApiRunRow = {
    iteration: init.iteration,
    requestId: init.requestId,
    name: init.name,
    method: init.method,
    url: init.url,
    folderPath: init.folderPath ?? '',
    totalAssertions: init.totalAssertions ?? 0,
    totalExtractions: init.totalExtractions ?? 0,
    done: false,
    skipped: false,
    nextRequestSet: false,
    nextRequest: null,
    status: 0,
    durationMs: 0,
    error: '',
    assertions: [],
    extractions: [],
    missingVariables: [],
    extracted: {},
    get passedAssertions() {
      return this.assertions.filter((result) => result.passed).length;
    },
    get failedAssertions() {
      return this.assertions.filter((result) => result.failed).length;
    },
    get assertionFailed() {
      return this.failedAssertions > 0;
    },
    get failed() {
      return (
        this.done &&
        !this.skipped &&
        (this.error !== '' ||
          this.assertionFailed ||
          this.missingVariables.length > 0)
      );
    },
    get passed() {
      return this.done && !this.failed && !this.skipped;
    },
    get assertionSummary() {
      return `${this.passedAssertions} passed / ${this.failedAssertions} failed`;
    },
  };
  return row;
}

export interface ApiCollectionRunInit {
  collectionId: string;
  collectionName: string;
  folderId: string | null;
  folderName: string | null;
  requestCount: number;
  iterations: number;
  dataFileName: string | null;
  startedAt: Date;
  expectedRows: number;
}

export class ApiCollectionRun {
  collectionId: string;
  collectionName: string;
  folderId: string | null;
  folderName: string | null;
  requestCount: number;
  iterations: number;
  dataFileName: string | null;
  startedAt: Date;
  expectedRows: number;
  finishedAt: Date | null = null;
  finished = false;
  stopped = false;
  reportPath: string | null = null;
  reportError: string | null = null;
  rows: ApiRunRow[] = [];

  constructor(init: ApiCollectionRunInit) {
    this.collectionId = init.collectionId;
    this.collectionName = init.collectionName;
    this.folderId = init.folderId;
    this.folderName = init.folderName;
    this.requestCount = init.requestCount;
    this.iterations = init.iterations;
    this.dataFileName = init.dataFileName;
    this.startedAt = init.startedAt;
    this.expectedRows = init.expectedRows;
  }

  get passed(): number {
    return this.rows.filter((row) => row.passed).length;
  }
  get failed(): number {
    return this.rows.filter((row) => row.failed).length;
  }
  get completed(): number {
    return this.rows.filter((row) => row.done).length;
  }
  get passedAssertions(): number {
    return this.rows.reduce((total, row) => total + row.passedAssertions, 0);
  }
  get failedAssertions(): number {
    return this.rows.reduce((total, row) => total + row.failedAssertions, 0);
  }
  get current(): ApiRunRow | null {
    return this.rows.length ? this.rows[this.rows.length - 1] : null;
  }
  get summary(): string {
    return `${this.passed} passed / ${this.failed} failed`;
  }

  toJson(secrets: Iterable<string> = []) {
    const secretList = [...secrets];
    const redact = (value: string) => redactApiRunText(value, secretList);
    return {
      format: 'htk-api-run',
      version: 1,
      collection: { id: this.collectionId, name: redact(this.collectionName) },
      ...(this.folderId != null
        ? {
            folder: {
              id: this.folderId,
              name: redact(this.folderName ?? ''),
            },
          }
        : {}),
      started_at: this.startedAt.toISOString(),
      ...(this.finishedAt ? { finished_at: this.finishedAt.toISOString() } : {}),
      iterations: this.iterations,
      data_file: this.dataFileName,
      stopped: this.stopped,
      summary: {
        requests: this.rows.length,
        passed: this.passed,
        failed: this.failed,
        assertions_passed: this.passedAssertions,
        assertions_failed: this.failedAssertions,
      },
      requests: this.rows.map((row) => ({
        iteration: row.iteration,
        name: redact(row.name),
        request_id: row.requestId,
        ...(row.folderPath ? { folder: redact(row.folderPath) } : {}),
        method: row.method,
        url: redact(row.url),
        status: row.status,
        duration_ms: row.durationMs,
        passed: row.passed,
        skipped: row.skipped,
        ...(row.error ? { error: redact(row.error) } : {}),
        assertions: row.assertions.map((result) => ({
          name: redact(result.name),
          passed: result.passed,
          expected: redact(result.expected),
          actual: redact(result.actual),
          description: redact(result.description),
        })),
        extracted: row.extractions.map((result) => ({
          name: result.name,
          source: result.source,
          path: redact(result.path),
          found: result.found,
          value: reportExtractionValue(result, secretList),
          ...(result.error ? { error: redact(result.error) } : {}),
        })),
        missing_variables: [...row.missingVariables],
      })),
    };
  }

  toJUnitXml(secrets: Iterable<string> = []): string {
    const secretList = [...secrets];
    const redact = (value: string) => redactApiRunText(value, secretList);
    const redactUrl = (value: string) => redactRunUrl(redact(value));
    const totalSeconds =
      this.rows.reduce((sum, row) => sum + row.durationMs, 0) / 1000;
    const lines: string[] = [];
    lines.push('<?xml version="1.0" encoding="UTF-8"?>');
    lines.push(
      `<testsuite name="${xmlEscape(redact(this.collectionName))}" tests="${this.rows.length}" failures="${this.failed}" skipped="0" time="${totalSeconds.toFixed(3)}">`,
    );
    for (const row of this.rows) {
      const failures: string[] = [];
      if (row.error) failures.push(redact(row.error));
      for (const assertion of row.assertions) {
        if (assertion.failed) {
          failures.push(
            `${redact(assertion.name)}: expected ${redact(assertion.expected)}, got ${redact(assertion.actual)}`,
          );
        }
      }
      for (const name of row.missingVariables) {
        failures.push(`Missing variable ${redact(name)}`);
      }
      const classname = row.folderPath
        ? `${redact(this.collectionName)} / ${redact(row.folderPath)}`
        : redact(this.collectionName);
      lines.push(
        `  <testcase classname="${xmlEscape(classname)}" name="${xmlEscape(redact(row.name))}" time="${(row.durationMs / 1000).toFixed(3)}">`,
      );
      if (failures.length > 0) {
        lines.push(
          `    <failure message="${xmlEscape(failures[0])}">${xmlEscape(failures.join('\n'))}</failure>`,
        );
      }
      lines.push(
        `    <system-out>${xmlEscape(`${row.method} ${redactUrl(row.url)}\nstatus=${row.status} iteration=${row.iteration}`)}</system-out>`,
      );
      lines.push('  </testcase>');
    }
    lines.push('</testsuite>');
    return lines.join('\n') + '\n';
  }

  toSarif(secrets: Iterable<string> = []): string {
    const secretList = [...secrets];
    const redact = (value: string) => redactApiRunText(value, secretList);
    const redactUrl = (value: string) => redactRunUrl(redact(value));
    const results: Record<string, unknown>[] = [];
    for (const row of this.rows) {
      if (row.error) {
        results.push(
          sarifResult(
            'htk-api-run-request',
            `${redact(row.name)}: ${redact(row.error)}`,
            redactUrl(row.url),
            row,
          ),
        );
      }
      for (const assertion of row.assertions) {
        if (!assertion.failed) continue;
        results.push(
          sarifResult(
            'htk-api-run-assertion',
            `${redact(row.name)} / ${redact(assertion.name)}: expected ${redact(assertion.expected)}, got ${redact(assertion.actual)}`,
            redactUrl(row.url),
            row,
          ),
        );
      }
    }
    return JSON.stringify(
      {
        version: '2.1.0',
        $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
        runs: [
          {
            tool: {
              driver: {
                name: 'HTK API Runner',
                informationUri: 'https://httptoolkit.com',
              },
            },
            invocations: [
              {
                executionSuccessful: this.failed === 0,
                startTimeUtc: this.startedAt.toISOString(),
                ...(this.finishedAt
                  ? { endTimeUtc: this.finishedAt.toISOString() }
                  : {}),
              },
            ],
            results,
          },
        ],
      },
      null,
      2,
    );
  }
}

function sarifResult(
  ruleId: string,
  message: string,
  url: string,
  row: ApiRunRow,
): Record<string, unknown> {
  return {
    ruleId,
    level: 'error',
    message: { text: message },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: url },
          region: { startLine: 1 },
        },
      },
    ],
    properties: {
      iteration: row.iteration,
      method: row.method,
      status: row.status,
      request: row.name,
    },
  };
}

export function redactRunUrl(value: string): string {
  return value.replace(
    /([?&](?:token|secret|password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token)=)[^&#]+/gi,
    '$1[redacted]',
  );
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function apiRunReportFileName(
  collectionName: string,
  startedAt?: Date,
  format: ApiRunReportFormat = 'json',
): string {
  const at = (startedAt ?? new Date()).toISOString();
  const date = at.slice(0, 10).replace(/-/g, '');
  const time = at.slice(11, 19).replace(/:/g, '');
  let safe = collectionName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+/, '')
    .replace(/[-.]+$/, '');
  if (safe.length > 80) safe = safe.slice(0, 80);
  if (!safe) safe = 'collection';
  return `htk-run-${safe}-${date}-${time}.${API_RUN_REPORT_FORMATS[format].extension}`;
}

function reportExtractionValue(
  result: ApiExtractionResult,
  secrets: string[],
): string {
  if (!result.found) return '';
  const name = result.name.toLowerCase();
  const sensitive = [
    'token',
    'secret',
    'password',
    'passwd',
    'authorization',
    'cookie',
    'apikey',
    'api_key',
    'access_key',
    'private_key',
  ];
  if (sensitive.some((word) => name.includes(word))) return '••••';
  return redactApiRunText(result.value, secrets);
}

export function redactApiRunText(text: string, secrets: Iterable<string>): string {
  let result = text;
  const ordered = [...secrets].filter((secret) => secret.length > 0).sort(
    (a, b) => b.length - a.length,
  );
  for (const secret of ordered) {
    result = result.split(secret).join('••••');
  }
  result = result.replace(
    /(authorization|proxy-authorization|cookie|set-cookie)\s*[:=]\s*[^\r\n]+/gi,
    '$1: ••••',
  );
  result = result.replace(
    /("(?:authorization|proxy-authorization|cookie|set-cookie|token|access_token|refresh_token|password|secret|client_secret)"\s*:\s*")[^"]*(")/gi,
    '$1••••$2',
  );
  return result;
}
