/** Bruno .bru and OpenCollection YAML request import. */
import { parse as parseYaml } from 'yaml';
import {
  splitUrlQuery,
  type ApiItemModel,
  type CollectionModel,
  type KeyValue,
  type MultipartFieldModel,
  type RequestBodyModel,
  type RequestModel,
} from '../../api-model';
import {
  asList,
  asMap,
  asString,
  bodyGraphql,
  bodyJson,
  bodyMultipart,
  bodyNone,
  bodyRaw,
  emptyMultipartField,
  ensureHeader,
  makeAuth,
  makeImportedCollection,
  makeImportedRequest,
  optionalBool,
  optionalInt,
} from './common';
import type { ApiAuthModel } from '../../api-model';
import { applyImportedCollectionScriptTrust } from '../scripts';

export const DEFAULT_BRUNO_COLLECTION_NAME = 'Imported Bruno requests';

export interface BrunoImportResult {
  collection: CollectionModel;
  warnings: string[];
  requestCount: number;
}

const BRU_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options']);
const BRU_BLOCK_HEADER = /^[ \t]*([A-Za-z][A-Za-z0-9_-]*(?::[A-Za-z0-9_-]+)*)[ \t]*\{[ \t\r]*$/gm;
const BRU_URL_LINE = /^[ \t]*url[ \t]*:/im;

function hasBruBlockHeader(source: string): boolean {
  BRU_BLOCK_HEADER.lastIndex = 0;
  return BRU_BLOCK_HEADER.test(source);
}

function looksLikeBruDocumentText(source: string): boolean {
  const matches = [...source.matchAll(BRU_BLOCK_HEADER)];
  const hasNamedBlock = matches.some((match) => {
    const name = match[1].toLowerCase();
    return name === 'meta' || BRU_METHODS.has(name);
  });
  if (!hasNamedBlock) return false;
  const hasMethod = matches.some((match) => BRU_METHODS.has(match[1].toLowerCase()));
  return hasMethod || BRU_URL_LINE.test(source);
}

function looksLikeOpenApiRoot(root: Record<string, any>): boolean {
  return (
    Object.prototype.hasOwnProperty.call(root, 'openapi') ||
    Object.prototype.hasOwnProperty.call(root, 'swagger') ||
    Object.prototype.hasOwnProperty.call(root, 'paths')
  );
}

function looksLikeOpenCollectionYaml(source: string): boolean {
  let raw: unknown;
  try {
    raw = parseYaml(source);
  } catch {
    return false;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const root = asMap(raw);
  if (looksLikeOpenApiRoot(root)) return false;
  const http = root['http'];
  if (!http || typeof http !== 'object' || Array.isArray(http)) return false;
  const httpMap = asMap(http);
  if (httpMap['method'] != null || httpMap['url'] != null) return true;
  const info = asMap(root['info']);
  const type = asString(info['type']).trim().toLowerCase();
  return type === 'http' || type === 'graphql';
}

export function looksLikeBrunoDocument(source: string): boolean {
  try {
    const trimmed = source.trim();
    if (!trimmed) return false;
    if (looksLikeBruDocumentText(trimmed)) return true;
    return looksLikeOpenCollectionYaml(trimmed);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Classic .bru parser
// ---------------------------------------------------------------------------

interface BruBlock {
  name: string;
  lines: string[];
}

function isCommentLine(trimmed: string): boolean {
  return trimmed.startsWith('#') || trimmed.startsWith('//');
}

function parseBruBlocks(document: string): BruBlock[] {
  const lines = document.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const header = /^([ \t]*)([A-Za-z][A-Za-z0-9_-]*(?::[A-Za-z0-9_-]+)*)[ \t]*\{(.*)$/;
  const blocks: BruBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const raw = lines[index];
    const trimmed = raw.trim();
    if (!trimmed || isCommentLine(trimmed)) {
      index++;
      continue;
    }
    const match = header.exec(raw);
    if (!match) {
      throw new Error(
        `Malformed Bruno document: expected a block header at line ${index + 1}.`,
      );
    }
    const indent = match[1].length;
    const name = match[2];
    const lowerName = name.toLowerCase();
    const rest = match[3].trim();
    index++;
    if (rest.endsWith('}')) {
      const inner = rest.slice(0, -1).trim();
      blocks.push({ name, lines: inner ? [inner] : [] });
      continue;
    }
    if (rest && !rest.startsWith('#') && !rest.startsWith('//')) {
      throw new Error(
        `Malformed Bruno block "${name}" at line ${index}: unexpected text after the opening brace.`,
      );
    }
    const content: string[] = [];
    const trackBraces =
      lowerName === 'body:json' || lowerName === 'body:graphql:vars';
    let depth = 0;
    let closed = false;
    while (index < lines.length) {
      const line = lines[index];
      const lineTrimmed = line.trim();
      if (lineTrimmed === '}') {
        if (trackBraces && depth > 0) {
          content.push(line);
          depth = trackBraceDepth(line, depth);
          index++;
          continue;
        }
        const lineIndent = line.length - line.trimStart().length;
        if (lineIndent <= indent) {
          closed = true;
          index++;
          break;
        }
      }
      content.push(line);
      if (trackBraces) depth = trackBraceDepth(line, depth);
      index++;
    }
    if (!closed) throw new Error(`Unterminated Bruno block "${name}".`);
    blocks.push({ name, lines: content });
  }
  return blocks;
}

function trackBraceDepth(line: string, depth: number): number {
  let inString = false;
  let escaped = false;
  for (const char of line) {
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '{' || char === '[') depth++;
    else if (char === '}' || char === ']') {
      if (depth > 0) depth--;
    }
  }
  return depth;
}

function keyValues(lines: string[]): [string, string][] {
  const entries: [string, string][] = [];
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed || isCommentLine(trimmed)) continue;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    const key = trimmed.slice(0, colon).trim();
    const value = trimmed.slice(colon + 1).trim();
    if (key) entries.push([key, value]);
  }
  return entries;
}

function firstKeyValue(entries: [string, string][], keyLower: string): string | null {
  const target = keyLower.toLowerCase();
  for (const [key, value] of entries) {
    if (key.toLowerCase() === target) return value;
  }
  return null;
}

function blockText(lines: string[]): string {
  const cleaned = [...lines];
  while (cleaned.length && !cleaned[0].trim()) cleaned.shift();
  while (cleaned.length && !cleaned[cleaned.length - 1].trim()) cleaned.pop();
  if (!cleaned.length) return '';
  let minIndent: number | null = null;
  for (const line of cleaned) {
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    if (minIndent == null || indent < minIndent) minIndent = indent;
  }
  const cut = minIndent ?? 0;
  return cleaned
    .map((line) => (line.trim() ? line.slice(Math.min(cut, line.length)) : ''))
    .join('\n');
}

function substitutePathParam(url: string, key: string, value: string): string {
  if (!key || !value || !url) return url;
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let result = url.replace(
    new RegExp(`(^|[/?#]):${escaped}(?=[/?#]|$)`, 'g'),
    `$1${value}`,
  );
  result = result.split(`{${key}}`).join(value);
  return result;
}

function parseBruMultipartField(key: string, value: string): MultipartFieldModel {
  const prefix = '@file(';
  if (!value.startsWith(prefix)) {
    return emptyMultipartField({ name: key, value, isFile: false });
  }
  const close = value.lastIndexOf(')');
  let path: string;
  let rest = '';
  if (close >= prefix.length) {
    path = value.slice(prefix.length, close).trim();
    rest = value.slice(close + 1).trim();
  } else {
    path = value.slice(prefix.length).trim();
  }
  let filename = '';
  let contentType = '';
  for (const part of rest.split(';')) {
    const token = part.trim();
    if (!token) continue;
    const equals = token.indexOf('=');
    const colon = token.indexOf(':');
    const separator = equals >= 0 ? equals : colon >= 0 ? colon : -1;
    if (separator <= 0) continue;
    const name = token.slice(0, separator).trim().toLowerCase();
    const paramValue = token.slice(separator + 1).trim();
    if (['type', 'content-type', 'contenttype'].includes(name)) {
      contentType = paramValue;
    } else if (['filename', 'file-name', 'name'].includes(name)) {
      filename = paramValue;
    }
  }
  return emptyMultipartField({
    name: key,
    path,
    filename,
    contentType,
    isFile: true,
  });
}

function parseBruGraphqlBlock(lines: string[]): { query: string; variables: string } {
  const text = blockText(lines);
  const blockLines = text.split('\n');
  const markerPattern = /^\s*(query|variables)\s*:\s*(.*)$/i;
  const markers: { index: number; key: string; value: string }[] = [];
  blockLines.forEach((line, index) => {
    const match = markerPattern.exec(line);
    if (!match) return;
    markers.push({ index, key: match[1].toLowerCase(), value: match[2].trim() });
  });
  if (markers.length === 0) return { query: text.trim(), variables: '' };
  const sectionText = (markerIndex: number) => {
    const marker = markers[markerIndex];
    const end = markerIndex + 1 < markers.length ? markers[markerIndex + 1].index : blockLines.length;
    if (marker.value && !['|', '>', '|-', '>-'].includes(marker.value)) {
      return marker.value;
    }
    return blockText(blockLines.slice(marker.index + 1, end)).trim();
  };
  const sections: Record<string, string> = {};
  markers.forEach((marker, index) => {
    sections[marker.key] = sectionText(index);
  });
  let query = sections['query'] ?? '';
  if (!query) {
    const before = blockText(blockLines.slice(0, markers[0].index)).trim();
    if (before) query = before;
  }
  return { query, variables: sections['variables'] ?? '' };
}

function parseBruBody(
  blocks: Record<string, string[]>,
  declaredBody: string | null,
  headers: KeyValue[],
  warnings: string[],
): RequestBodyModel {
  const declared = declaredBody?.trim().toLowerCase() ?? '';
  if (declared === 'none') return bodyNone();
  const resolveBlockName = (): string | null => {
    if (declared) {
      switch (declared) {
        case 'json':
        case 'text':
        case 'xml':
        case 'form-urlencoded':
        case 'multipart-form':
          return `body:${declared}`;
        case 'graphql':
          return blocks['body:graphql'] ? 'body:graphql' : blocks['graphql'] ? 'graphql' : null;
        default:
          return null;
      }
    }
    for (const candidate of [
      'body:json',
      'body:text',
      'body:xml',
      'body:form-urlencoded',
      'body:multipart-form',
      'body:graphql',
      'graphql',
    ]) {
      if (blocks[candidate]) return candidate;
    }
    return null;
  };
  if (
    declared &&
    !['json', 'text', 'xml', 'form-urlencoded', 'multipart-form', 'graphql'].includes(declared)
  ) {
    warnings.push(
      `Unsupported Bruno body type "${declared}"; the request was imported without a body.`,
    );
    return bodyNone();
  }
  const blockName = resolveBlockName();
  if (!blockName) {
    if (declared === 'json') return bodyJson('');
    if (declared === 'graphql') return bodyGraphql('', '');
    return bodyNone();
  }
  const lines = blocks[blockName] ?? [];
  switch (blockName) {
    case 'body:json':
      return bodyJson(blockText(lines).trim());
    case 'body:text':
      return bodyRaw(blockText(lines));
    case 'body:xml':
      ensureHeader(headers, 'Content-Type', 'application/xml');
      return bodyRaw(blockText(lines));
    case 'body:form-urlencoded': {
      const fields: string[] = [];
      for (const [key, value] of keyValues(lines)) {
        if (!key) continue;
        fields.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
      }
      ensureHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded');
      return bodyRaw(fields.join('&'));
    }
    case 'body:multipart-form': {
      const fields: MultipartFieldModel[] = [];
      for (const [key, value] of keyValues(lines)) {
        if (!key) continue;
        fields.push(parseBruMultipartField(key, value));
      }
      return bodyMultipart(fields);
    }
    case 'body:graphql':
    case 'graphql': {
      const parsed = parseBruGraphqlBlock(lines);
      let variables = parsed.variables;
      const varsLines = blocks['body:graphql:vars'];
      if (varsLines) {
        const rawVars = blockText(varsLines).trim();
        if (rawVars) variables = rawVars;
      }
      return bodyGraphql(parsed.query.trim(), variables.trim());
    }
    default:
      return bodyNone();
  }
}

function parseBruAuth(
  blocks: BruBlock[],
  directive: string | null,
  warnings: string[],
): ApiAuthModel {
  const supported = new Set(['bearer', 'basic', 'apikey', 'digest']);
  const unsupported = ['awsv4', 'ntlm', 'oauth2', 'wsse'];
  let warnedUnsupported = false;
  const warnUnsupported = (type: string) => {
    if (warnedUnsupported) return;
    warnedUnsupported = true;
    warnings.push(
      `Unsupported Bruno auth type "${type}"; the request was imported without auth.`,
    );
  };
  const isUnsupported = (type: string) =>
    unsupported.some((item) => type === item || type.startsWith(`${item}:`));
  const authBlocks: Record<string, string[]> = {};
  for (const block of blocks) {
    const lower = block.name.toLowerCase();
    if (!lower.startsWith('auth:')) continue;
    if (!authBlocks[lower.slice(5)]) authBlocks[lower.slice(5)] = block.lines;
  }
  const directiveLower = directive?.trim().toLowerCase() ?? '';
  if (isUnsupported(directiveLower)) {
    warnUnsupported(directiveLower);
    return makeAuth({ type: 'none' });
  }
  if (directiveLower === 'none') return makeAuth({ type: 'none' });
  if (directiveLower === 'inherit') return makeAuth({ type: 'inherit' });
  if (directiveLower && !supported.has(directiveLower)) {
    warnUnsupported(directiveLower);
    return makeAuth({ type: 'none' });
  }
  let selected: string | null = null;
  if (supported.has(directiveLower)) selected = directiveLower;
  else {
    for (const block of blocks) {
      const lower = block.name.toLowerCase();
      if (!lower.startsWith('auth:')) continue;
      const type = lower.slice(5);
      if (supported.has(type) || type === 'inherit' || type === 'none') {
        selected = type;
        break;
      }
      if (isUnsupported(type) || type) {
        warnUnsupported(type);
        return makeAuth({ type: 'none' });
      }
    }
  }
  if (!selected) {
    for (const type of Object.keys(authBlocks)) {
      if (isUnsupported(type)) {
        warnUnsupported(type);
        return makeAuth({ type: 'none' });
      }
    }
    return makeAuth({ type: 'none' });
  }
  if (selected === 'none') return makeAuth({ type: 'none' });
  if (selected === 'inherit') return makeAuth({ type: 'inherit' });
  const entries = keyValues(authBlocks[selected] ?? []);
  const field = (names: string[]) => {
    for (const name of names) {
      const value = firstKeyValue(entries, name);
      if (value != null) return value;
    }
    return '';
  };
  switch (selected) {
    case 'bearer':
      return makeAuth({
        type: 'bearer',
        token: field(['token', 'accessToken', 'access_token']),
      });
    case 'basic':
      return makeAuth({
        type: 'basic',
        username: field(['username', 'user']),
        password: field(['password', 'pass']),
      });
    case 'apikey': {
      const placement = field(['placement', 'in', 'addTo']).toLowerCase();
      return makeAuth({
        type: 'apikey',
        apiKeyName: field(['key', 'name', 'apiKeyName']),
        apiKeyValue: field(['value', 'apiKeyValue']),
        apiKeyInHeader: placement !== 'query',
      });
    }
    case 'digest':
      return makeAuth({
        type: 'digest',
        username: field(['username', 'user']),
        password: field(['password', 'pass']),
      });
    default:
      return makeAuth({ type: 'none' });
  }
}

function fallbackBrunoName(url: string): string {
  const withoutQuery = url.split('?')[0].split('#')[0].trim();
  if (!withoutQuery) return 'Bruno request';
  let path = withoutQuery;
  const scheme = withoutQuery.indexOf('://');
  if (scheme >= 0) {
    const afterScheme = withoutQuery.slice(scheme + 3);
    const slash = afterScheme.indexOf('/');
    path = slash >= 0 ? afterScheme.slice(slash + 1) : '';
  } else if (path.startsWith('/')) path = path.slice(1);
  const segments = path.split('/').filter(Boolean);
  return segments.length ? segments[segments.length - 1] : 'Bruno request';
}

function importBruDocument(document: string, collectionName: string): BrunoImportResult {
  const warnings: string[] = [];
  const blocks = parseBruBlocks(document);
  if (!blocks.length) {
    throw new Error('Document is not a Bruno request (no request blocks were found).');
  }
  let methodBlock: BruBlock | null = null;
  for (const block of blocks) {
    if (BRU_METHODS.has(block.name.toLowerCase())) {
      if (!methodBlock) methodBlock = block;
      else {
        warnings.push(
          `The .bru document contains multiple HTTP method blocks; only "${methodBlock.name}" was imported.`,
        );
      }
    }
  }
  if (!methodBlock) {
    throw new Error(
      'Document is not a Bruno request (missing an HTTP method block such as "get { ... }").',
    );
  }
  const blocksByName: Record<string, string[]> = {};
  for (const block of blocks) {
    const lower = block.name.toLowerCase();
    if (!blocksByName[lower]) blocksByName[lower] = block.lines;
  }
  const known = new Set([
    'meta', 'headers', 'params:query', 'params:path', 'graphql',
    'body:json', 'body:text', 'body:xml', 'body:form-urlencoded',
    'body:multipart-form', 'body:graphql', 'body:graphql:vars',
    'script:pre-request', 'script:post-response',
  ]);
  const harmless = new Set([
    'tests', 'test', 'assert',
    'assertions', 'vars', 'vars:pre-request', 'vars:post-response', 'docs',
    'doc', 'examples', 'example',
  ]);
  for (const block of blocks) {
    const lower = block.name.toLowerCase();
    if (known.has(lower) || BRU_METHODS.has(lower) || lower.startsWith('auth:') || harmless.has(lower)) {
      continue;
    }
    warnings.push(`Ignored unsupported Bruno block "${block.name}".`);
  }
  const methodEntries = keyValues(methodBlock.lines);
  const rawUrl = (firstKeyValue(methodEntries, 'url') ?? '').trim();
  if (!rawUrl) throw new Error('Bruno request has no URL.');
  let url = rawUrl;
  for (const [key, value] of keyValues(blocksByName['params:path'] ?? [])) {
    if (!key || !value) continue;
    url = substitutePathParam(url, key, value);
  }
  const [baseUrl, inlineQuery] = splitUrlQuery(url);
  const params: KeyValue[] = [...inlineQuery];
  for (const [key, value] of keyValues(blocksByName['params:query'] ?? [])) {
    if (!key) continue;
    params.push({ key, value, enabled: true });
  }
  const headers: KeyValue[] = [];
  for (const [key, value] of keyValues(blocksByName['headers'] ?? [])) {
    const lowerKey = key.toLowerCase();
    if (!key || lowerKey === 'host' || lowerKey === 'content-length') continue;
    headers.push({ key, value, enabled: true });
  }
  const body = parseBruBody(
    blocksByName,
    firstKeyValue(methodEntries, 'body'),
    headers,
    warnings,
  );
  const auth = parseBruAuth(blocks, firstKeyValue(methodEntries, 'auth'), warnings);
  const scriptLines = (name: string): string => {
    const lines = blocksByName[name];
    return lines ? blockText(lines) : '';
  };
  const scripts = {
    preRequest: scriptLines('script:pre-request'),
    postResponse: scriptLines('script:post-response'),
  };
  let name = '';
  for (const [key, value] of keyValues(blocksByName['meta'] ?? [])) {
    if (key.toLowerCase() === 'name' && value.trim()) {
      name = value.trim();
      break;
    }
  }
  if (!name) name = fallbackBrunoName(baseUrl);
  const request = makeImportedRequest({
    name,
    method: methodBlock.name.toUpperCase(),
    url: baseUrl,
    headers,
    params,
    body,
    auth,
    scripts,
  });
  return {
    collection: makeImportedCollection(collectionName, [request]),
    warnings,
    requestCount: 1,
  };
}

// ---------------------------------------------------------------------------
// OpenCollection YAML parser
// ---------------------------------------------------------------------------

function normalizeAuthKey(value: string): string {
  return value.toLowerCase().replace(/[-_\s]/g, '');
}

function lookupMapValue(map: Record<string, any>, name: string): unknown {
  if (Object.prototype.hasOwnProperty.call(map, name)) return map[name];
  const normalized = normalizeAuthKey(name);
  for (const [key, value] of Object.entries(map)) {
    if (normalizeAuthKey(key) === normalized) return value;
  }
  return undefined;
}

function bodyDataText(data: unknown): string {
  if (data == null) return '';
  if (typeof data === 'string') return data;
  if (typeof data === 'number' || typeof data === 'boolean') return String(data);
  try {
    return JSON.stringify(data, null, 2);
  } catch {
    return String(data);
  }
}

function formatGraphqlVariables(raw: unknown): string {
  if (raw == null) return '';
  if (typeof raw === 'string') return raw.trim();
  try {
    return JSON.stringify(raw, null, 2);
  } catch {
    return String(raw);
  }
}

function parseYamlGraphql(map: Record<string, any>): { query: string; variables: string } {
  const data = map['data'];
  let query = '';
  let variables = map['variables'];
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const dataMap = asMap(data);
    query = asString(lookupMapValue(dataMap, 'query'));
    if (Object.prototype.hasOwnProperty.call(dataMap, 'variables')) {
      variables = dataMap['variables'];
    }
  } else if (typeof data === 'string') {
    let parsedEnvelope = false;
    const trimmed = data.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const decoded = JSON.parse(trimmed);
        if (
          decoded &&
          typeof decoded === 'object' &&
          !Array.isArray(decoded) &&
          (Object.prototype.hasOwnProperty.call(decoded, 'query') ||
            Object.prototype.hasOwnProperty.call(decoded, 'variables'))
        ) {
          const mapDecoded = decoded as Record<string, any>;
          query = asString(mapDecoded['query']);
          if (Object.prototype.hasOwnProperty.call(mapDecoded, 'variables')) {
            variables = mapDecoded['variables'];
          }
          parsedEnvelope = true;
        }
      } catch {
        // Plain query text.
      }
    }
    if (!parsedEnvelope) query = data;
  } else if (data == null) {
    query = asString(lookupMapValue(map, 'query'));
  } else {
    query = asString(data);
  }
  if (!query) query = asString(lookupMapValue(map, 'query'));
  return { query, variables: formatGraphqlVariables(variables) };
}

function parseYamlGraphqlBody(map: Record<string, any>) {
  return parseYamlGraphql(map);
}

function parseYamlBody(input: {
  rawBody: unknown;
  http: Record<string, any>;
  root: Record<string, any>;
  infoType: string;
  headers: KeyValue[];
  warnings: string[];
}): RequestBodyModel {
  const { rawBody, root, infoType, headers, warnings } = input;
  if (typeof rawBody === 'string') {
    const trimmed = rawBody.trim().toLowerCase();
    if (!trimmed || trimmed === 'none') return bodyNone();
    if (rawBody.trimStart().startsWith('{') || rawBody.trimStart().startsWith('[')) {
      return bodyJson(rawBody);
    }
    return bodyRaw(rawBody);
  }
  const bodyMap = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
    ? asMap(rawBody)
    : {};
  const rawType = asString(bodyMap['type']).trim().toLowerCase();
  const type = rawType.replace(/_/g, '-');
  const hasGraphqlKeys =
    Object.prototype.hasOwnProperty.call(bodyMap, 'query') ||
    Object.prototype.hasOwnProperty.call(bodyMap, 'variables');
  if (type === 'graphql' || (infoType === 'graphql' && hasGraphqlKeys)) {
    const parsed = parseYamlGraphqlBody(bodyMap);
    return bodyGraphql(parsed.query, parsed.variables);
  }
  switch (type) {
    case '':
    case 'none': {
      if (Object.keys(bodyMap).length === 0) break;
      const data = bodyMap['data'];
      if (data != null && bodyDataText(data)) {
        const text = bodyDataText(data);
        return text.trimStart().startsWith('{') || text.trimStart().startsWith('[')
          ? bodyJson(text)
          : bodyRaw(text);
      }
      break;
    }
    case 'json':
      return bodyJson(bodyDataText(bodyMap['data']));
    case 'text':
    case 'xml':
    case 'raw':
    case 'string':
      if (type === 'xml') ensureHeader(headers, 'Content-Type', 'application/xml');
      return bodyRaw(bodyDataText(bodyMap['data']));
    case 'form-urlencoded':
    case 'x-www-form-urlencoded': {
      ensureHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded');
      const data = bodyMap['data'];
      let encoded: string;
      if (typeof data === 'string') encoded = data;
      else if (Array.isArray(data)) {
        const fields: string[] = [];
        for (const rawField of data) {
          if (!rawField || typeof rawField !== 'object') continue;
          const field = asMap(rawField);
          if (optionalBool(field['disabled']) === true) continue;
          const name = asString(field['name'] ?? field['key']);
          if (!name) continue;
          fields.push(`${encodeURIComponent(name)}=${encodeURIComponent(asString(field['value']))}`);
        }
        encoded = fields.join('&');
      } else if (data && typeof data === 'object') {
        encoded = Object.entries(asMap(data))
          .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(asString(value))}`)
          .join('&');
      } else {
        encoded = asString(data);
      }
      return bodyRaw(encoded);
    }
    case 'multipart-form':
    case 'multipart':
    case 'formdata': {
      const fields: MultipartFieldModel[] = [];
      const data = bodyMap['data'];
      if (Array.isArray(data)) {
        for (const rawField of data) {
          if (!rawField || typeof rawField !== 'object') continue;
          const field = asMap(rawField);
          const name = asString(field['name'] ?? field['key']).trim();
          if (!name) continue;
          const rawFieldType = asString(field['type']).trim().toLowerCase();
          const path = asString(
            field['path'] ?? field['filePath'] ?? field['file_path'] ?? field['file'],
          ).trim();
          const value = asString(field['value']);
          const isMimeType = rawFieldType.includes('/');
          const isFile =
            rawFieldType === 'file' ||
            rawFieldType === 'binary' ||
            (!rawFieldType && !!path && !value) ||
            (isMimeType && !!path);
          let contentType = asString(
            field['contentType'] ?? field['content_type'] ?? field['content-type'],
          ).trim();
          if (!contentType && isMimeType) contentType = rawFieldType;
          fields.push(
            emptyMultipartField({
              name,
              value: isFile ? '' : value,
              path: isFile ? path : '',
              filename: asString(field['filename'] ?? field['fileName'] ?? field['file_name']).trim(),
              contentType,
              isFile,
              enabled: optionalBool(field['disabled']) !== true,
            }),
          );
        }
      }
      return bodyMultipart(fields);
    }
    default:
      warnings.push(`Unsupported Bruno body type "${rawType}"; kept as raw text.`);
      return bodyRaw(bodyDataText(bodyMap['data']));
  }
  if (infoType === 'graphql') {
    const topGraphql = root['graphql'];
    if (topGraphql && typeof topGraphql === 'object' && !Array.isArray(topGraphql)) {
      const graphqlMap = asMap(topGraphql);
      if (
        Object.prototype.hasOwnProperty.call(graphqlMap, 'query') ||
        Object.prototype.hasOwnProperty.call(graphqlMap, 'variables')
      ) {
        const parsed = parseYamlGraphqlBody(graphqlMap);
        return bodyGraphql(parsed.query, parsed.variables);
      }
    }
  }
  return bodyNone();
}

function parseYamlAuth(raw: unknown, warnings: string[]): ApiAuthModel {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return makeAuth({ type: 'none' });
  }
  const map = asMap(raw);
  if (Object.keys(map).length === 0) return makeAuth({ type: 'none' });
  if (optionalBool(map['disabled']) === true) return makeAuth({ type: 'none' });
  let rawType = asString(map['type']).trim().toLowerCase();
  let normalized = normalizeAuthKey(rawType);
  if (!normalized) {
    for (const candidate of ['bearer', 'basic', 'apikey', 'digest', 'inherit', 'none']) {
      if (Object.keys(map).some((key) => normalizeAuthKey(key) === candidate)) {
        normalized = candidate;
        rawType = candidate;
        break;
      }
    }
  }
  if (!normalized) return makeAuth({ type: 'none' });
  let nested: Record<string, any> = {};
  for (const [key, value] of Object.entries(map)) {
    if (normalizeAuthKey(key) === normalized && value && typeof value === 'object') {
      nested = asMap(value);
      break;
    }
  }
  const field = (names: string[]): string => {
    for (const name of names) {
      const direct = lookupMapValue(map, name);
      if (direct != null && typeof direct !== 'object') {
        const text = asString(direct);
        if (text) return text;
      }
    }
    for (const name of names) {
      const value = lookupMapValue(nested, name);
      if (value != null && typeof value !== 'object') {
        const text = asString(value);
        if (text) return text;
      }
    }
    return '';
  };
  switch (normalized) {
    case 'none':
      return makeAuth({ type: 'none' });
    case 'inherit':
      return makeAuth({ type: 'inherit' });
    case 'bearer':
      return makeAuth({
        type: 'bearer',
        token: field(['token', 'accessToken', 'access_token']),
      });
    case 'basic':
      return makeAuth({
        type: 'basic',
        username: field(['username', 'user']),
        password: field(['password', 'pass']),
      });
    case 'apikey': {
      const placement = field(['placement', 'in', 'addTo', 'location']).toLowerCase();
      return makeAuth({
        type: 'apikey',
        apiKeyName: field(['key', 'name', 'apiKeyName']),
        apiKeyValue: field(['value', 'apiKeyValue']),
        apiKeyInHeader: placement !== 'query',
      });
    }
    case 'digest':
      return makeAuth({
        type: 'digest',
        username: field(['username', 'user']),
        password: field(['password', 'pass']),
      });
    default:
      warnings.push(
        `Unsupported Bruno auth type "${rawType}"; the request was imported without auth.`,
      );
      return makeAuth({ type: 'none' });
  }
}

function parseYamlSettings(raw: unknown): Partial<RequestModel['settings']> {
  const settings: Partial<RequestModel['settings']> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return settings;
  const map = asMap(raw);
  const timeout = optionalInt(
    lookupMapValue(map, 'timeout') ??
      lookupMapValue(map, 'timeoutMs') ??
      lookupMapValue(map, 'timeout_ms'),
  );
  if (timeout != null && timeout > 0) {
    settings.timeoutMs = Math.max(1, Math.min(600000, timeout));
  }
  const follow = optionalBool(
    lookupMapValue(map, 'followRedirects') ?? lookupMapValue(map, 'follow_redirects'),
  );
  if (follow != null) settings.followRedirects = follow;
  const maxRedirects = optionalInt(
    lookupMapValue(map, 'maxRedirects') ?? lookupMapValue(map, 'max_redirects'),
  );
  if (maxRedirects != null) {
    settings.maxRedirects = Math.max(0, Math.min(50, maxRedirects));
  }
  return settings;
}

function convertYamlToPlain(value: unknown, counter: { value: number }, depth = 0): unknown {
  counter.value++;
  if (counter.value > 200000) {
    throw new Error('Bruno YAML document is too large to import.');
  }
  if (depth > 64) throw new Error('Bruno YAML document is nested too deeply.');
  if (Array.isArray(value)) {
    return value.map((item) => convertYamlToPlain(item, counter, depth + 1));
  }
  if (value && typeof value === 'object') {
    if (value instanceof Map) {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of value.entries()) {
        out[String(key)] = convertYamlToPlain(entry, counter, depth + 1);
      }
      return out;
    }
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = convertYamlToPlain(entry, counter, depth + 1);
    }
    return out;
  }
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'string' ||
    value == null
  ) {
    return value;
  }
  return String(value);
}

const OPEN_COLLECTION_PRE_SCRIPT_TYPES = new Set([
  'before-request',
  'before_request',
  'before-request-script',
  'pre-request',
  'pre_request',
  'pre-request-script',
  'prerequest',
]);
const OPEN_COLLECTION_POST_SCRIPT_TYPES = new Set([
  'after-response',
  'after_response',
  'after-response-script',
  'post-response',
  'post_response',
  'post-response-script',
  'postresponse',
  'tests',
  'test',
]);

function openCollectionScriptPhase(rawType: unknown): 'pre' | 'post' | null {
  const normalized = asString(rawType)
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-');
  if (OPEN_COLLECTION_PRE_SCRIPT_TYPES.has(normalized)) return 'pre';
  if (OPEN_COLLECTION_POST_SCRIPT_TYPES.has(normalized)) return 'post';
  return null;
}

function collectOpenCollectionScripts(
  rawScripts: unknown,
  target: { pre: string[]; post: string[] },
): void {
  if (Array.isArray(rawScripts)) {
    for (const entry of rawScripts) {
      const map = asMap(entry);
      if (Object.keys(map).length === 0) continue;
      const phase = openCollectionScriptPhase(
        map['type'] ?? map['phase'] ?? map['event'] ?? map['listen'],
      );
      if (!phase) continue;
      const code = asString(map['code'] ?? map['script'] ?? map['source'] ?? map['exec']);
      if (code.trim() === '') continue;
      if (phase === 'pre') target.pre.push(code);
      else target.post.push(code);
    }
    return;
  }
  if (rawScripts && typeof rawScripts === 'object') {
    for (const [rawKey, value] of Object.entries(rawScripts as Record<string, unknown>)) {
      const phase = openCollectionScriptPhase(rawKey);
      if (!phase) continue;
      if (typeof value === 'string') {
        if (value.trim() !== '') {
          if (phase === 'pre') target.pre.push(value);
          else target.post.push(value);
        }
      } else if (Array.isArray(value)) {
        for (const entry of value) {
          if (typeof entry === 'string' && entry.trim() !== '') {
            if (phase === 'pre') target.pre.push(entry);
            else target.post.push(entry);
          }
        }
      }
    }
  }
}

function readOpenCollectionScripts(
  root: Record<string, any>,
  http: Record<string, any>,
): { preRequest: string; postResponse: string } {
  const collected = { pre: [] as string[], post: [] as string[] };
  for (const container of [
    root,
    asMap(root['runtime']),
    http,
    asMap(http['runtime']),
  ]) {
    collectOpenCollectionScripts(container['scripts'], collected);
  }
  return {
    preRequest: collected.pre.join('\n\n'),
    postResponse: collected.post.join('\n\n'),
  };
}

function importOpenCollectionYaml(
  document: string,
  collectionName: string,
): BrunoImportResult {
  let raw: unknown;
  try {
    raw = parseYaml(document);
  } catch (error) {
    throw new Error(
      `Bruno OpenCollection YAML could not be parsed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (raw == null) throw new Error('The Bruno OpenCollection document is empty.');
  const converted = convertYamlToPlain(raw, { value: 0 });
  if (!converted || typeof converted !== 'object' || Array.isArray(converted)) {
    throw new Error('Document is not a Bruno request.');
  }
  const root = asMap(converted);
  if (looksLikeOpenApiRoot(root)) {
    throw new Error('Document is not a Bruno request (it looks like OpenAPI).');
  }
  const warnings: string[] = [];
  const info = asMap(root['info']);
  const infoType = asString(info['type']).trim().toLowerCase();
  if (infoType && infoType !== 'http' && infoType !== 'graphql') {
    throw new Error(
      `Document is not a Bruno request (info.type "${infoType}" is not a request).`,
    );
  }
  const httpValue = root['http'];
  if (!httpValue || typeof httpValue !== 'object' || Array.isArray(httpValue)) {
    throw new Error('Document is not a Bruno request (missing http block).');
  }
  const http = asMap(httpValue);
  const rawUrl = asString(http['url']).trim();
  if (!rawUrl) {
    throw new Error('Document is not a Bruno request (missing http.url).');
  }
  let url = rawUrl;
  const params: KeyValue[] = [];
  for (const rawParam of asList(http['params'])) {
    const entry = asMap(rawParam);
    const name = asString(entry['name'] ?? entry['key']).trim();
    if (!name) continue;
    const value = asString(entry['value']);
    const disabled = optionalBool(entry['disabled']) === true;
    const type = asString(entry['type']).trim().toLowerCase();
    if (type === 'path') {
      if (!disabled && value) url = substitutePathParam(url, name, value);
      continue;
    }
    params.push({ key: name, value, enabled: !disabled });
  }
  const [baseUrl, inlineQuery] = splitUrlQuery(url);
  const allParams = [...inlineQuery, ...params];
  const headers: KeyValue[] = [];
  for (const rawHeader of asList(http['headers'])) {
    const entry = asMap(rawHeader);
    const name = asString(entry['name'] ?? entry['key']).trim();
    if (!name) continue;
    headers.push({
      key: name,
      value: asString(entry['value']),
      enabled: optionalBool(entry['disabled']) !== true,
    });
  }
  const body = parseYamlBody({
    rawBody: http['body'],
    http,
    root,
    infoType,
    headers,
    warnings,
  });
  const auth = parseYamlAuth(http['auth'], warnings);
  const scripts = readOpenCollectionScripts(root, http);
  const settings = parseYamlSettings(root['settings']);
  let method = asString(http['method']).trim().toUpperCase();
  if (!method) method = infoType === 'graphql' ? 'POST' : 'GET';
  let name = asString(info['name']).trim();
  if (!name) name = fallbackBrunoName(baseUrl);
  const request = makeImportedRequest({
    name,
    method,
    url: baseUrl,
    headers,
    params: allParams,
    body,
    auth,
    settings,
    scripts,
  });
  return {
    collection: makeImportedCollection(collectionName, [request]),
    warnings,
    requestCount: 1,
  };
}

export function importBrunoRequest(
  document: string,
  options?: { fallbackName?: string; trustScripts?: boolean },
): BrunoImportResult {
  const normalized = document.replace(/^\uFEFF/, '');
  if (!normalized.trim()) {
    throw new Error(
      'The Bruno request is empty. Paste a .bru or OpenCollection YAML request.',
    );
  }
  const collectionName =
    (options?.fallbackName ?? '').trim() || DEFAULT_BRUNO_COLLECTION_NAME;
  const result = hasBruBlockHeader(normalized)
    ? importBruDocument(normalized, collectionName)
    : importOpenCollectionYaml(normalized, collectionName);
  return {
    ...result,
    collection: applyImportedCollectionScriptTrust(
      result.collection,
      options?.trustScripts === true,
    ),
  };
}

export type { ApiItemModel };
