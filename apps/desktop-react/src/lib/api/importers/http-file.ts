/** JetBrains / VS Code .http request-file import. */
import {
  API_METHODS,
  splitUrlQuery,
  type KeyValue,
  type RequestModel,
  type CollectionModel,
} from '../../api-model';
import {
  bodyJson,
  bodyNone,
  bodyRaw,
  fallbackRequestName,
  makeImportedCollection,
  makeImportedRequest,
} from './common';

export const DEFAULT_HTTP_FILE_COLLECTION_NAME = 'Imported .http requests';

export interface HttpFileImportResult {
  collection: CollectionModel;
  warnings: string[];
  requestCount: number;
}

const SEPARATOR = /^#{3,}\s*(.*)$/;
const VARIABLE = /^@([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/;
const REQUEST_LINE = /^([A-Za-z][A-Za-z0-9_-]*)\s+(.+)$/;
const HEADER = /^([^:]+?)\s*:\s*(.*)$/;
const PLACEHOLDER = /\{\{\s*([^{}]+?)\s*\}\}/g;
const HTTP_VERSION_SUFFIX = /\s+HTTP\/\d(?:\.\d)?\s*$/i;

export function looksLikeHttpFileDocument(source: string): boolean {
  const trimmed = source.trimStart();
  if (!trimmed) return false;
  if (trimmed.includes('\n')) return true;
  if (
    trimmed.startsWith('#') ||
    trimmed.startsWith('@') ||
    trimmed.startsWith('//')
  ) {
    return true;
  }
  const firstToken = trimmed.split(/\s+/)[0].toUpperCase();
  if (API_METHODS.includes(firstToken)) return true;
  return trimmed.includes('://') || trimmed.startsWith('{{');
}

function splitSegments(document: string) {
  const lines = document.split('\n');
  const segments: { name: string; lines: string[] }[] = [];
  let start = 0;
  let name = '';
  lines.forEach((line, index) => {
    const match = SEPARATOR.exec(line.trimStart());
    if (!match) return;
    segments.push({ name, lines: lines.slice(start, index) });
    name = match[1].trim();
    start = index + 1;
  });
  segments.push({ name, lines: lines.slice(start) });
  return segments;
}

function isComment(trimmed: string): boolean {
  return trimmed.startsWith('#') || trimmed.startsWith('//');
}

const startsResponseHandler = (trimmed: string) => trimmed.startsWith('>');
const startsBodyFileDirective = (trimmed: string) => /^<\s+\S/.test(trimmed);
const isDirectiveBlock = (trimmed: string) =>
  trimmed.startsWith('<') || trimmed.startsWith('>');

function skipDirectiveBlock(lines: string[], index: number): number {
  const start = lines[index].trim();
  if (start.includes('{%') && !start.includes('%}')) {
    let next = index + 1;
    while (next < lines.length) {
      const done = lines[next].includes('%}');
      next++;
      if (done) break;
    }
    return next;
  }
  return index + 1;
}

function unquote(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  return value;
}

function substitute(text: string, variables: Record<string, string>): string {
  if (!text || Object.keys(variables).length === 0 || !text.includes('{{')) {
    return text;
  }
  let result = text;
  for (let pass = 0; pass < 8; pass++) {
    let changed = false;
    result = result.replace(PLACEHOLDER, (match, rawName: string) => {
      const name = rawName.trim();
      if (!(name in variables)) return match;
      changed = true;
      return variables[name];
    });
    if (!changed) break;
  }
  return result;
}

function stripHttpVersion(url: string): string {
  return url.replace(HTTP_VERSION_SUFFIX, '').trim();
}

function parseRequestLine(raw: string): [string, string] {
  const line = raw.trim();
  const match = REQUEST_LINE.exec(line);
  if (match) {
    const candidate = match[1].toUpperCase();
    if (API_METHODS.includes(candidate)) {
      return [candidate, stripHttpVersion(match[2].trim())];
    }
  }
  return ['GET', stripHttpVersion(line)];
}

function bodyFor(headers: KeyValue[], text: string, warnings: string[]) {
  if (!text.trim()) return bodyNone();
  let contentType: string | null = null;
  for (const header of headers) {
    if (header.key.toLowerCase() === 'content-type') {
      contentType = header.value.toLowerCase();
      break;
    }
  }
  const looksJson = text.trimStart().startsWith('{') || text.trimStart().startsWith('[');
  if (
    contentType != null &&
    (contentType.includes('multipart/form-data') || contentType.includes('boundary='))
  ) {
    warnings.push(
      'A multipart body was imported as raw text; re-create the fields in the Body tab before sending.',
    );
    return bodyRaw(text);
  }
  const isJson = contentType == null ? looksJson : contentType.includes('json');
  return isJson ? bodyJson(text) : bodyRaw(text);
}

export function parseHttpFile(
  document: string,
  options?: { fallbackName?: string },
): HttpFileImportResult {
  const normalized = document.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!normalized.trim()) {
    throw new Error(
      'The .http file is empty. Paste a request file or enter a path to one.',
    );
  }
  const warnings: string[] = [];
  const variables: Record<string, string> = {};
  const requests: RequestModel[] = [];
  const segments = splitSegments(normalized);

  for (const segment of segments) {
    const lines = segment.lines;
    let index = 0;
    while (index < lines.length) {
      const raw = lines[index];
      const trimmed = raw.trim();
      if (!trimmed || isComment(trimmed)) {
        index++;
        continue;
      }
      if (isDirectiveBlock(trimmed)) {
        index = skipDirectiveBlock(lines, index);
        continue;
      }
      const variable = VARIABLE.exec(trimmed);
      if (variable) {
        variables[variable[1]] = unquote(variable[2].trim());
        index++;
        continue;
      }
      break;
    }
    if (index >= lines.length) continue;

    const [method, rawUrl] = parseRequestLine(lines[index]);
    index++;
    if (!rawUrl) {
      warnings.push('Skipped a request with an empty URL.');
      continue;
    }
    const headers: KeyValue[] = [];
    let lastHeader: KeyValue | null = null;
    let bodyStartsAt = lines.length;
    while (index < lines.length) {
      const raw = lines[index];
      const trimmed = raw.trim();
      if (!trimmed) {
        bodyStartsAt = index + 1;
        index++;
        break;
      }
      if (isComment(trimmed)) {
        index++;
        continue;
      }
      if (startsResponseHandler(trimmed)) {
        bodyStartsAt = lines.length;
        index = lines.length;
        break;
      }
      if (startsBodyFileDirective(trimmed)) {
        warnings.push(
          'Ignored a body-from-file directive; the request has no body.',
        );
        index = skipDirectiveBlock(lines, index);
        bodyStartsAt = lines.length;
        continue;
      }
      if (isDirectiveBlock(trimmed)) {
        index = skipDirectiveBlock(lines, index);
        continue;
      }
      if (raw.startsWith(' ') || raw.startsWith('\t')) {
        if (lastHeader) {
          lastHeader.value = `${lastHeader.value} ${substitute(trimmed, variables)}`.trim();
          index++;
          continue;
        }
      }
      const header = HEADER.exec(raw);
      if (!header) {
        bodyStartsAt = index;
        break;
      }
      lastHeader = {
        key: substitute(header[1].trim(), variables),
        value: substitute(header[2].trim(), variables),
        enabled: true,
      };
      headers.push(lastHeader);
      index++;
    }
    const bodyLines: string[] = [];
    if (bodyStartsAt < lines.length) {
      for (let bodyIndex = bodyStartsAt; bodyIndex < lines.length; bodyIndex++) {
        const trimmed = lines[bodyIndex].trim();
        if (startsResponseHandler(trimmed)) break;
        if (startsBodyFileDirective(trimmed)) {
          warnings.push(
            'Ignored a body-from-file directive; the request has no body.',
          );
          break;
        }
        bodyLines.push(lines[bodyIndex]);
      }
    }
    while (bodyLines.length && !bodyLines[bodyLines.length - 1].trim()) {
      bodyLines.pop();
    }
    const resolvedUrl = substitute(rawUrl, variables);
    const [url, params] = splitUrlQuery(resolvedUrl);
    const name = segment.name.trim()
      ? substitute(segment.name.trim(), variables)
      : fallbackRequestName(resolvedUrl);
    const bodyText = substitute(bodyLines.join('\n'), variables).trimEnd();
    const body = bodyFor(headers, bodyText, warnings);
    requests.push(
      makeImportedRequest({
        name,
        method,
        url,
        headers,
        params,
        body,
      }),
    );
  }

  if (requests.length === 0) {
    throw new Error(
      'No requests were found. Add a request line such as "GET https://api.example.com/users".',
    );
  }
  const name =
    (options?.fallbackName ?? '').trim() || DEFAULT_HTTP_FILE_COLLECTION_NAME;
  const collection = makeImportedCollection(
    name,
    requests,
    {
      variables: Object.entries(variables).map(([key, value]) => ({
        key,
        value,
        enabled: true,
      })),
    },
  );
  return { collection, warnings, requestCount: requests.length };
}

export const importHttpFile = parseHttpFile;
