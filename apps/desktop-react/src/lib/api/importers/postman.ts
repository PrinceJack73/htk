/** Postman Collection v2.1 import/export. */
import {
  parseAuth,
  parseBody,
  parseKeyValues,
  parseWebSocketMessages,
  splitUrlQuery,
  mergeUrlParams,
  API_METHODS,
  type ApiAuthModel,
  type ApiCommentModel,
  type ApiItemModel,
  type CollectionModel,
  type KeyValue,
  type MultipartFieldModel,
  type RequestModel,
  type ApiScriptsModel,
} from '../../api-model';
import {
  buildHeaderContainsAssertion,
  buildJsonPathEqualsAssertion,
  buildResponseTimeAssertion,
  buildStatusAssertion,
  buildStatusRangeAssertion,
  parseApiAssertion,
  type ApiAssertionModel,
} from '../assertions';
import {
  asBool,
  asList,
  asMap,
  asString,
  bodyGraphql,
  bodyMultipart,
  bodyNone,
  bodyRaw,
  bodyWebsocket,
  emptyMultipartField,
  ensureHeader,
  fallbackRequestName,
  makeAuth,
  makeImportedCollection,
  makeImportedRequest,
  makeNewIdSafe,
} from './common';
import { parseWebSocketSubprotocols } from '../websocket';

export const POSTMAN_COLLECTION_SCHEMA =
  'https://schema.getpostman.com/json/collection/v2.1.0/collection.json';

export interface PostmanImportResult {
  collection: CollectionModel;
  warnings: string[];
}

function mapOf(value: unknown) {
  return asMap(value);
}

function parseComments(item: Record<string, any>, warnings: string[]): ApiCommentModel[] {
  const raw = item['_htk_comments'] ?? mapOf(item['request'])['_htk_comments'];
  const comments: ApiCommentModel[] = [];
  for (const entry of asList(raw)) {
    const map = asMap(entry);
    if (Object.keys(map).length === 0 || !asString(map['text']).trim()) {
      warnings.push('Skipped an empty request comment.');
      continue;
    }
    comments.push({
      id: asString(map['id']) || `cmt_${comments.length}`,
      author: asString(map['author'] ?? map['user']),
      text: asString(map['text'] ?? map['comment']),
      createdAt: (() => {
        const rawTime = map['created_at'] ?? map['createdAt'];
        if (rawTime != null) {
          const t = typeof rawTime === 'number' ? rawTime : Date.parse(String(rawTime));
          if (Number.isFinite(t)) return new Date(t).toISOString();
        }
        return new Date().toISOString();
      })(),
    });
  }
  return comments;
}

function parsePostmanUrl(
  raw: unknown,
  warnings: string[],
): [string, KeyValue[]] {
  if (raw == null) return ['', []];
  if (typeof raw === 'string') return splitUrlQuery(raw);
  const map = asMap(raw);
  const params: KeyValue[] = [];
  for (const query of asList(map['query'])) {
    const row = asMap(query);
    if (Object.keys(row).length === 0) continue;
    const key = asString(row['key']);
    if (!key) continue;
    params.push({
      key,
      value: asString(row['value']),
      enabled: !asBool(row['disabled'], false),
    });
  }
  const rawText = asString(map['raw']);
  if (rawText) {
    const [base, inline] = splitUrlQuery(rawText);
    if (params.length === 0) return [base, inline];
    return [base, params];
  }
  const protocolValue = asString(map['protocol'], 'https') || 'https';
  const rawHost = map['host'];
  const host =
    typeof rawHost === 'string'
      ? rawHost
      : asList(rawHost).map((part) => `${part}`).join('.');
  const rawPath = map['path'];
  const path =
    typeof rawPath === 'string'
      ? rawPath.replace(/^\/+/, '')
      : asList(rawPath)
          .map((part) => `${part}`.replace(/^\/+/, ''))
          .filter(Boolean)
          .join('/');
  const base = host ? `${protocolValue}://${host}${path ? `/${path}` : ''}` : path;
  if (!base) warnings.push('A Postman request has no URL.');
  return [base, params];
}

function parsePostmanBody(
  raw: unknown,
  headers: KeyValue[],
  warnings: string[],
): RequestModel['body'] {
  if (raw == null) return bodyNone();
  const map = asMap(raw);
  const mode = asString(map['mode']).toLowerCase();
  switch (mode) {
    case '':
    case 'none':
      return bodyNone();
    case 'raw': {
      const text = asString(map['raw']);
      const rawOptions = asMap(map['options']);
      const rawOptionsMap = asMap(rawOptions['raw']);
      const language = asString(rawOptionsMap['language']);
      const isJson =
        language.toLowerCase() === 'json' ||
        findHeader(headers, 'content-type').toLowerCase().includes('json');
      if (isJson && !hasHeader(headers, 'content-type')) {
        headers.push({ key: 'Content-Type', value: 'application/json', enabled: true });
      }
      return {
        ...bodyNone(),
        mode: isJson ? 'json' : 'raw',
        text,
      };
    }
    case 'urlencoded': {
      const fields = asList(map['urlencoded'])
        .map(asMap)
        .filter((field) => Object.keys(field).length > 0);
      const text = fields
        .filter((field) => !asBool(field['disabled'], false))
        .map(
          (field) =>
            `${encodeURIComponent(asString(field['key']))}=${encodeURIComponent(asString(field['value']))}`,
        )
        .join('&');
      if (!hasHeader(headers, 'content-type')) {
        headers.push({
          key: 'Content-Type',
          value: 'application/x-www-form-urlencoded',
          enabled: true,
        });
      }
      return bodyRaw(text);
    }
    case 'formdata': {
      const fields = asList(map['formdata'])
        .map(asMap)
        .filter((field) => Object.keys(field).length > 0);
      const multipart: MultipartFieldModel[] = [];
      for (const field of fields) {
        const key = asString(field['key']);
        if (!key) continue;
        const type = asString(field['type'], 'text');
        if (type === 'file') {
          const src = field['src'];
          const path = Array.isArray(src)
            ? src.length
              ? asString(src[0])
              : ''
            : asString(src);
          multipart.push(
            emptyMultipartField({
              name: key,
              path,
              filename: asString(field['filename']),
              contentType: asString(field['contentType']),
              isFile: true,
              enabled: !asBool(field['disabled'], false),
            }),
          );
        } else {
          multipart.push(
            emptyMultipartField({
              name: key,
              value: asString(field['value']),
              contentType: asString(field['contentType']),
              enabled: !asBool(field['disabled'], false),
            }),
          );
        }
      }
      return bodyMultipart(multipart);
    }
    case 'graphql': {
      const graphql = asMap(map['graphql']);
      const query = asString(graphql['query']);
      const variables = graphql['variables'];
      const variablesText =
        typeof variables === 'string'
          ? variables
          : variables == null
            ? ''
            : JSON.stringify(variables, null, 2);
      if (!hasHeader(headers, 'content-type')) {
        headers.push({ key: 'Content-Type', value: 'application/json', enabled: true });
      }
      return bodyGraphql(query, variablesText);
    }
    case 'file':
      warnings.push(
        'Skipped a binary file body: Postman stores only a local path and the file is not read during import.',
      );
      return bodyNone();
    default:
      warnings.push(
        `Unsupported Postman body mode "${mode}"; kept as raw text.`,
      );
      return bodyRaw(asString(map['raw']));
  }
}

function hasHeader(headers: KeyValue[], name: string): boolean {
  return headers.some((header) => header.key.toLowerCase() === name.toLowerCase());
}

function findHeader(headers: KeyValue[], name: string): string {
  const header = headers.find(
    (header) => header.key.toLowerCase() === name.toLowerCase(),
  );
  return header?.value ?? '';
}

function parsePostmanRequest(
  name: string,
  rawRequest: unknown,
  collectionAuth: ApiAuthModel,
  warnings: string[],
): RequestModel | null {
  const map =
    rawRequest && typeof rawRequest === 'object' && !Array.isArray(rawRequest)
      ? asMap(rawRequest)
      : { url: rawRequest, method: 'GET' };
  let [url, params] = parsePostmanUrl(map['url'], warnings);
  const method = asString(map['method'], 'GET').toUpperCase();
  const headers: KeyValue[] = [];
  for (const rawHeader of asList(map['header'])) {
    const parsed = parseKeyValues([rawHeader])[0];
    if (parsed && parsed.key) headers.push(parsed);
  }
  const protocolHint = asString(map['protocol']).trim().toLowerCase();
  const websocket =
    /^wss?:\/\//i.test(url.trim()) ||
    protocolHint === 'websocket' ||
    protocolHint === 'ws' ||
    protocolHint === 'wss';
  const body = parsePostmanBody(
    map['body'],
    websocket ? headers.map((header) => ({ ...header })) : headers,
    warnings,
  );
  const auth =
    map['auth'] == null
      ? { ...collectionAuth }
      : parseAuth(map['auth'], warnings);
  const settings: Partial<RequestModel['settings']> = {};
  const behavior = asMap(map['protocolProfileBehavior']);
  if (typeof behavior['followRedirects'] === 'boolean') {
    settings.followRedirects = behavior['followRedirects'];
  }
  if (typeof behavior['maxRedirects'] === 'number') {
    settings.maxRedirects = Math.max(0, Math.min(50, Math.trunc(behavior['maxRedirects'])));
  }
  if (typeof map['timeout'] === 'number') {
    settings.timeoutMs = Math.max(1, Math.min(600000, Math.trunc(map['timeout'])));
  }
  if (websocket) {
    const mergedUrl = mergeUrlParams(url, params);
    url = mergedUrl;
    params = [];
    const wsExtension = asMap(map['_htk_websocket']);
    let subprotocolHeader = '';
    for (let index = headers.length - 1; index >= 0; index -= 1) {
      if (headers[index].key.trim().toLowerCase() === 'sec-websocket-protocol') {
        subprotocolHeader = headers[index].value;
        headers.splice(index, 1);
      }
    }
    const subprotocols = asString(wsExtension['subprotocols']).trim() || subprotocolHeader;
    const messages = parseWebSocketMessages(wsExtension['messages']);
    const initialText =
      body.mode === 'base64' ? '' : body.text;
    const initialBase64 = body.mode === 'base64' ? body.base64 : '';
    return makeImportedRequest({
      name: name || fallbackRequestName(url),
      method,
      url,
      headers,
      params,
      body: bodyWebsocket({
        subprotocols,
        messages,
        text: initialText,
        base64: initialBase64,
      }),
      settings,
      auth,
    });
  }
  return makeImportedRequest({
    name: name || fallbackRequestName(url),
    method,
    url,
    headers,
    params,
    body,
    settings,
    auth,
  });
}

function parseItems(
  raw: unknown,
  collectionAuth: ApiAuthModel,
  warnings: string[],
): ApiItemModel[] {
  const items: ApiItemModel[] = [];
  for (const entry of asList(raw)) {
    try {
      const map = asMap(entry);
      if (Object.keys(map).length === 0) {
        warnings.push('Skipped an empty Postman item.');
        continue;
      }
      const name = asString(map['name'], 'Untitled').trim();
      if (Array.isArray(map['item'])) {
        const folderEvents = parsePostmanEvents(map['event'], warnings, name || 'Untitled folder');
        items.push({
          kind: 'folder',
          id: makeNewIdSafe('fld'),
          name: name || 'Untitled folder',
          scripts: folderEvents.scripts,
          items: parseItems(map['item'], collectionAuth, warnings),
          raw: { type: 'folder' },
        });
        continue;
      }
      const request = parsePostmanRequest(
        name,
        map['request'] ?? map,
        collectionAuth,
        warnings,
      );
      if (request) {
        const events = parsePostmanEvents(map['event'], warnings, name || 'request');
        request.tests.push(...events.assertions);
        request.scripts = events.scripts;
        request.comments.push(...parseComments(map, warnings));
        items.push(request);
      }
    } catch (error) {
      warnings.push(
        `Skipped an unreadable Postman item: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return items;
}

export function importPostmanCollection(
  document: string,
  options?: { fallbackName?: string },
): PostmanImportResult {
  const warnings: string[] = [];
  let decoded: unknown;
  try {
    decoded = JSON.parse(document);
  } catch (error) {
    throw new Error(
      `Postman document is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new Error('Postman document must be a JSON object.');
  }
  const root = asMap(decoded);
  if (
    !(root['info'] && typeof root['info'] === 'object') &&
    !Array.isArray(root['item']) &&
    root['request'] == null
  ) {
    throw new Error(
      'Document is not a Postman v2.1 collection (missing info/item).',
    );
  }
  const info = asMap(root['info']);
  const fallbackName = options?.fallbackName ?? 'Imported collection';
  const collectionAuth =
    root['auth'] == null
      ? makeAuth({ type: 'session' })
      : parseAuth(root['auth'], warnings);
  const collectionName = asString(info['name']).trim() || fallbackName;
  const collectionEvents = parsePostmanEvents(root['event'], warnings, collectionName);
  const collection = makeImportedCollection(
    collectionName,
    parseItems(root['item'], collectionAuth, warnings),
    {
      variables: parseKeyValues(root['variable']),
      auth: collectionAuth,
      scripts: collectionEvents.scripts,
    },
  );
  return { collection, warnings };
}

// ---------------------------------------------------------------------------
// Postman test script mapping
// ---------------------------------------------------------------------------

const JS_STRING = `(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\`(?:[^\`\\\\$]|\\\\.)*\`)`;
const JS_NUMBER = `-?\\d+(?:\\.\\d+)?`;
const JS_LITERAL = `(?:${JS_STRING}|${JS_NUMBER}|true|false|null)`;

const STATUS_CALL = /pm\.response\.to\.have\.status\(\s*(\d{3})\s*\)/;
const STATUS_EQL = /pm\.expect\(\s*pm\.response\.code\s*\)\.to\.(?:be\.)?(?:eql|equal)\(\s*(\d{3})\s*\)/;
const STATUS_CLASS =
  /pm\.response\.to\.be\.(success|redirection|clientError|serverError|info|ok)\b/;
const STATUS_WITHIN =
  /pm\.expect\(\s*pm\.response\.code\s*\)\.to\.be\.within\(\s*(\d{3})\s*,\s*(\d{3})\s*\)/;
const DURATION_BELOW = new RegExp(
  `pm\\.expect\\(\\s*pm\\.response\\.responseTime\\s*\\)\\.to\\.be\\.(below|lessThan|at\\.most|within)\\(\\s*(${JS_NUMBER})(?:\\s*,\\s*(${JS_NUMBER}))?\\s*\\)`,
);
const HEADER_EQL = new RegExp(
  `pm\\.expect\\(\\s*pm\\.response\\.headers\\.get\\(\\s*(${JS_STRING})\\s*\\)\\s*\\)\\.to\\.(?:be\\.)?(eql|equal|contain|include)\\(\\s*(${JS_LITERAL})\\s*\\)`,
);
const HEADER_EXISTS = new RegExp(
  `pm\\.response\\.to\\.have\\.header\\(\\s*(${JS_STRING})\\s*\\)`,
);
const JSON_PATH_EQL = new RegExp(
  `pm\\.expect\\(\\s*pm\\.response\\.json\\(\\)((?:\\.[A-Za-z_$][A-Za-z0-9_$]*|\\[\\s*(?:\\d+|${JS_STRING})\\s*\\])+)\\s*\\)\\.to\\.(?:be\\.)?(eql|equal|contain|include)\\(\\s*(${JS_LITERAL})\\s*\\)`,
);
const TEXT_EQL = new RegExp(
  `pm\\.expect\\(\\s*pm\\.response\\.text\\(\\)\\s*\\)\\.to\\.(?:be\\.)?(?:include|contain)\\(\\s*(${JS_STRING})\\s*\\)`,
);
const SCRIPT_WRAPPER =
  /^(?:pm\.test\(|pm\.sendRequest\(|\}\)|\)\;|\};|if\s*\(|for\s*\(|while\s*\(|[{}]\s*;?\s*$)/;
const PATH_SEGMENT = new RegExp(`^\\[\\s*(?:(\\d+)|(${JS_STRING}))\\s*\\]$`);

function jsLiteral(raw: string): unknown {
  const text = raw.trim();
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text === 'null') return null;
  if (new RegExp(`^${JS_NUMBER}$`).test(text)) return Number(text);
  if (text.length < 2) throw new Error(`Not a JS literal: ${text}`);
  const quote = text[0];
  if (!['"', "'", '`'].includes(quote) || !text.endsWith(quote)) {
    throw new Error(`Not a JS literal: ${text}`);
  }
  const body = text.slice(1, -1);
  if (quote === '`' && body.includes('${')) {
    throw new Error('Template interpolation is not supported.');
  }
  let out = '';
  let index = 0;
  while (index < body.length) {
    const char = body[index++];
    if (char !== '\\') {
      out += char;
      continue;
    }
    if (index >= body.length) throw new Error('Unterminated JS escape.');
    const escape = body[index++];
    switch (escape) {
      case 'n':
        out += '\n';
        break;
      case 'r':
        out += '\r';
        break;
      case 't':
        out += '\t';
        break;
      case 'b':
        out += '\b';
        break;
      case 'f':
        out += '\f';
        break;
      case 'v':
        out += '\v';
        break;
      case '0':
        out += '\u0000';
        break;
      case 'u': {
        if (index + 4 > body.length) throw new Error('Incomplete unicode escape.');
        const code = Number.parseInt(body.slice(index, index + 4), 16);
        if (!Number.isFinite(code)) throw new Error('Invalid unicode escape.');
        out += String.fromCharCode(code);
        index += 4;
        break;
      }
      case 'x': {
        if (index + 2 > body.length) throw new Error('Incomplete hex escape.');
        const code = Number.parseInt(body.slice(index, index + 2), 16);
        if (!Number.isFinite(code)) throw new Error('Invalid hex escape.');
        out += String.fromCharCode(code);
        index += 2;
        break;
      }
      default:
        out += escape;
    }
  }
  return out;
}

const encodeJsonValue = (value: unknown) => {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
};

function normalizeJsonPath(raw: string): string {
  let path = raw.startsWith('.') ? raw.slice(1) : raw;
  let out = '';
  let index = 0;
  while (index < path.length) {
    if (path[index] !== '[') {
      out += path[index++];
      continue;
    }
    const close = path.indexOf(']', index);
    if (close < 0) return path;
    const segment = PATH_SEGMENT.exec(path.slice(index, close + 1));
    if (!segment) return path;
    if (segment[1] != null) {
      out += `[${segment[1]}]`;
    } else {
      const decoded = jsLiteral(segment[2]) as string;
      out += `[${JSON.stringify(decoded)}]`;
    }
    index = close + 1;
  }
  return out || path;
}

function mapTestLine(line: string): ApiAssertionModel | null {
  let match = STATUS_CALL.exec(line);
  if (match) return buildStatusAssertion(Number.parseInt(match[1], 10));
  match = STATUS_EQL.exec(line);
  if (match) return buildStatusAssertion(Number.parseInt(match[1], 10));
  match = STATUS_CLASS.exec(line);
  if (match) {
    const range =
      match[1] === 'info'
        ? '1xx'
        : match[1] === 'success'
          ? '2xx'
          : match[1] === 'redirection'
            ? '3xx'
            : match[1] === 'clientError'
              ? '4xx'
              : match[1] === 'serverError'
                ? '5xx'
                : '200';
    return range === '200'
      ? buildStatusAssertion(200)
      : buildStatusRangeAssertion(range);
  }
  match = STATUS_WITHIN.exec(line);
  if (match) {
    return buildStatusRangeAssertion(`${match[1]}-${match[2]}`);
  }
  match = DURATION_BELOW.exec(line);
  if (match) {
    const operator = match[1];
    const first = Number(match[2]);
    const second = match[3];
    const limit = second == null ? first : first === 0 ? Number(second) : first;
    const assertion = buildResponseTimeAssertion(Math.ceil(limit));
    if (operator === 'below' || operator === 'lessThan') {
      return { ...assertion, operator: 'lessThan' };
    }
    return assertion;
  }
  match = HEADER_EXISTS.exec(line);
  if (match) {
    const header = jsLiteral(match[1]) as string;
    return {
      ...buildStatusAssertion(200),
      type: 'header',
      target: header,
      operator: 'exists',
      expected: '',
    };
  }
  match = HEADER_EQL.exec(line);
  if (match) {
    const headerName = jsLiteral(match[1]) as string;
    const value = jsLiteral(match[3]);
    const operator = match[2];
    return {
      ...buildStatusAssertion(200),
      type: 'header',
      target: headerName,
      operator:
        operator === 'contain' || operator === 'include' ? 'contains' : 'equals',
      expected:
        typeof value === 'string' ? value : encodeJsonValue(value),
    };
  }
  match = TEXT_EQL.exec(line);
  if (match) {
    return {
      ...buildStatusAssertion(200),
      type: 'body',
      operator: 'contains',
      expected: jsLiteral(match[1]) as string,
    };
  }
  match = JSON_PATH_EQL.exec(line);
  if (match) {
    const path = normalizeJsonPath(match[1]);
    const value = jsLiteral(match[3]);
    const operator = match[2];
    return {
      ...buildStatusAssertion(200),
      type: 'body',
      target: path,
      operator:
        operator === 'contain' || operator === 'include'
          ? 'jsonPathContains'
          : 'jsonPathEquals',
      expected: encodeJsonValue(value),
    };
  }
  return null;
}

function postmanEventSource(
  rawScript: unknown,
  warnings: string[],
  label: string,
): string {
  const script = asMap(rawScript);
  const src = asString(script['src']).trim();
  if (src) {
    warnings.push(
      `Skipped Postman script on "${label}" that loads external source "${src}"; paste the code in the Scripts tab.`,
    );
    return '';
  }
  const rawExec = script['exec'];
  const exec = typeof rawExec === 'string' ? [rawExec] : asList(rawExec);
  return exec.map((source) => asString(source)).join('\n');
}

function inspectPostmanTestSource(source: string): {
  assertions: ApiAssertionModel[];
  unsupported: number;
} {
  const assertions: ApiAssertionModel[] = [];
  let unsupported = 0;
  for (const rawLine of source.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//')) continue;
    try {
      const mapped = mapTestLine(line);
      if (mapped) assertions.push(mapped);
      else if (!SCRIPT_WRAPPER.test(line)) unsupported++;
    } catch {
      unsupported++;
    }
  }
  return { assertions, unsupported };
}

export function parsePostmanEvents(
  rawEvents: unknown,
  warnings: string[],
  label: string,
): { scripts: ApiScriptsModel; assertions: ApiAssertionModel[] } {
  const preParts: string[] = [];
  const postParts: string[] = [];
  const assertions: ApiAssertionModel[] = [];
  const events = Array.isArray(rawEvents)
    ? rawEvents
    : rawEvents && typeof rawEvents === 'object'
      ? [rawEvents]
      : [];
  for (const event of events) {
    const map = asMap(event);
    const listen = asString(map['listen']).trim().toLowerCase();
    if (listen === 'prerequest' || listen === 'pre-request' || listen === 'pre_request') {
      const source = postmanEventSource(map['script'], warnings, label);
      if (source.trim()) preParts.push(source);
      continue;
    }
    if (listen !== 'test' && listen !== 'post-response' && listen !== 'postresponse') {
      continue;
    }
    const source = postmanEventSource(map['script'], warnings, label);
    if (!source.trim()) continue;
    const inspected = inspectPostmanTestSource(source);
    if (inspected.unsupported > 0) {
      // Complex Postman test scripts become real post-response scripts so
      // pm.test / pm.expect and variable updates keep working at send time.
      postParts.push(source);
    } else {
      assertions.push(...inspected.assertions);
    }
  }
  return {
    scripts: {
      preRequest: preParts.join('\n\n'),
      postResponse: postParts.join('\n\n'),
    },
    assertions,
  };
}

export function parsePostmanTests(
  name: string,
  rawEvents: unknown,
  warnings: string[],
): ApiAssertionModel[] {
  return parsePostmanEvents(rawEvents, warnings, name).assertions;
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

function commentsDescription(comments: ApiCommentModel[]): string {
  const out = ['Team comments'];
  for (const comment of comments) {
    const author = comment.author.trim() || 'Unknown';
    out.push('', `${author} · ${comment.createdAt}`, comment.text);
  }
  return out.join('\n');
}

function exportAuth(auth: ApiAuthModel) {
  const pairs = (type: string, items: [string, string][]) => ({
    type,
    [type]: items.map(([key, value]) => ({ key, value, type: 'string' })),
  });
  const boolText = (value: boolean) => (value ? 'true' : 'false');
  switch (auth.type) {
    case 'basic':
      return pairs('basic', [
        ['username', auth.username],
        ['password', auth.password],
      ]);
    case 'bearer':
      return pairs('bearer', [['token', auth.token]]);
    case 'apikey':
      return pairs('apikey', [
        ['key', auth.apiKeyName],
        ['value', auth.apiKeyValue],
        ['in', auth.apiKeyInHeader ? 'header' : 'query'],
      ]);
    case 'oauth2': {
      const grantName =
        auth.oauthGrant === 'password'
          ? 'password_credentials'
          : auth.oauthGrant === 'refreshToken'
            ? 'refresh_token'
            : auth.oauthGrant === 'authorizationCode'
              ? 'authorization_code'
              : auth.oauthGrant === 'authorizationCodePkce'
                ? 'authorization_code_pkce'
                : auth.oauthGrant === 'implicit'
                  ? 'implicit'
                  : auth.oauthGrant === 'manual'
                    ? 'manual'
                    : 'client_credentials';
      const items: [string, string][] = [
        ['accessTokenUrl', auth.oauthTokenUrl],
        ['authUrl', auth.oauthAuthorizationUrl],
        ['callbackUrl', auth.oauthCallbackUrl],
        ['clientId', auth.oauthClientId],
        ['clientSecret', auth.oauthClientSecret],
        ['scope', auth.oauthScope],
        ['grant_type', grantName],
        ['state', auth.oauthState],
        ['codeChallengeMethod', auth.oauthCodeChallengeMethod],
        ['tokenType', auth.oauthTokenType === 'idToken' ? 'id_token' : 'access_token'],
        ['headerPrefix', auth.oauthHeaderPrefix],
      ];
      if (auth.oauthGrant === 'password') {
        items.push(['username', auth.username], ['password', auth.password]);
      }
      if (auth.oauthRefreshToken) items.push(['refreshToken', auth.oauthRefreshToken]);
      if (auth.token) items.push(['token', auth.token]);
      return pairs('oauth2', items);
    }
    case 'digest':
      return pairs('digest', [
        ['username', auth.username],
        ['password', auth.password],
        ['algorithm', auth.digestAlgorithm],
        ['qop', auth.digestQop],
        ['disableRetry', boolText(auth.digestDisableRetry)],
      ]);
    case 'ntlm':
      return pairs('ntlm', [
        ['username', auth.username],
        ['password', auth.password],
        ['domain', auth.ntlmDomain],
        ['workstation', auth.ntlmWorkstation],
      ]);
    case 'jwtBearer':
      return pairs('jwt', [
        ['algorithm', auth.jwtAlgorithm],
        ['secret', auth.jwtSecret],
        ['secretBase64', boolText(auth.jwtSecretBase64)],
        ['payload', auth.jwtPayload],
        ['headers', auth.jwtHeaders],
        ['addTokenTo', auth.jwtAddTo === 'query' ? 'queryParams' : 'header'],
        ['headerName', auth.jwtHeaderName],
        ['headerPrefix', auth.jwtPrefix],
        ['queryParamKey', auth.jwtQueryParam],
      ]);
    case 'oauth1':
      return pairs('oauth1', [
        ['consumerKey', auth.oauth1ConsumerKey],
        ['consumerSecret', auth.oauth1ConsumerSecret],
        ['accessToken', auth.oauth1Token],
        ['tokenSecret', auth.oauth1TokenSecret],
        ['signatureMethod', auth.oauth1SignatureMethod],
        ['realm', auth.oauth1Realm],
        ['privateKey', auth.oauth1PrivateKey],
        ['addParamsToHeader', boolText(auth.oauth1AddTo === 'header')],
        ['includeBodyHash', boolText(auth.oauth1IncludeBodyHash)],
        ['addEmptyParamsToSign', boolText(auth.oauth1AddEmptyParams)],
        ['encodeOAuthParamsInHeader', boolText(auth.oauth1EncodeHeader)],
      ]);
    case 'hawk':
      return pairs('hawk', [
        ['authId', auth.hawkAuthId],
        ['authKey', auth.hawkAuthKey],
        ['algorithm', auth.hawkAlgorithm],
        ['user', auth.hawkUser],
        ['nonce', auth.hawkNonce],
        ['timestamp', auth.hawkTimestamp],
        ['ext', auth.hawkExt],
        ['app', auth.hawkApp],
        ['dlg', auth.hawkDlg],
        ['includePayloadHash', boolText(auth.hawkIncludePayloadHash)],
      ]);
    case 'awsSignature':
      return pairs('awsv4', [
        ['accessKey', auth.awsAccessKey],
        ['secretKey', auth.awsSecretKey],
        ['sessionToken', auth.awsSessionToken],
        ['region', auth.awsRegion],
        ['service', auth.awsService],
        ['profileName', auth.awsProfile],
        ['addAuthDataTo', auth.awsAttachment === 'presigned' ? 'queryParams' : 'header'],
        ['expirySeconds', auth.awsExpiry],
      ]);
    case 'akamaiEdgeGrid':
      return pairs('edgegrid', [
        ['accessToken', auth.edgeGridAccessToken],
        ['clientToken', auth.edgeGridClientToken],
        ['clientSecret', auth.edgeGridClientSecret],
        ['headerPrefix', auth.edgeGridHeaderPrefix],
        ['nonce', auth.edgeGridNonce],
        ['timestamp', auth.edgeGridTimestamp],
      ]);
    case 'asap':
      return pairs('asap', [
        ['algorithm', auth.asapAlgorithm],
        ['issuer', auth.asapIssuer],
        ['audience', auth.asapAudience],
        ['keyId', auth.asapKeyId],
        ['subject', auth.asapSubject],
        ['additionalClaims', auth.asapAdditionalClaims],
        ['privateKey', auth.asapPrivateKey],
        ['expiry', auth.asapExpiry],
      ]);
    case 'custom':
      return pairs('apikey', [
        ['key', auth.customHeaderName],
        ['value', auth.customHeaderValue],
        ['in', 'header'],
      ]);
    default:
      return { type: 'noauth' };
  }
}

function exportBody(request: RequestModel) {
  const body = request.body;
  if (body.mode === 'none') return null;
  if (body.mode === 'websocket') {
    if (!body.text && !body.base64) return null;
    return {
      mode: 'raw',
      raw: body.text || body.base64,
      options: { raw: { language: 'text' } },
    };
  }
  const isEmpty =
    body.mode === 'base64'
      ? !body.base64
      : body.mode === 'multipart'
        ? !body.multipart.some((field) => field.enabled && field.name)
        : body.mode === 'graphql'
          ? !body.text.trim() && !body.persistedQueryId.trim()
          : !body.text;
  if (isEmpty) return null;
  switch (body.mode) {
    case 'json':
      return {
        mode: 'raw',
        raw: body.text,
        options: { raw: { language: 'json' } },
      };
    case 'base64':
      return {
        mode: 'raw',
        raw: body.base64,
        options: { raw: { language: 'text' } },
      };
    case 'multipart':
      return {
        mode: 'formdata',
        formdata: body.multipart
          .filter((field) => field.name)
          .map((field) =>
            field.isFile
              ? {
                  key: field.name,
                  type: 'file',
                  src: field.path,
                  ...(field.filename ? { filename: field.filename } : {}),
                  ...(field.contentType ? { contentType: field.contentType } : {}),
                  ...(!field.enabled ? { disabled: true } : {}),
                }
              : {
                  key: field.name,
                  value: field.value,
                  type: 'text',
                  ...(field.contentType ? { contentType: field.contentType } : {}),
                  ...(!field.enabled ? { disabled: true } : {}),
                },
          ),
      };
    case 'graphql': {
      let variables: unknown = {};
      try {
        variables = JSON.parse(body.graphqlVariables || '');
      } catch {
        variables = {};
      }
      return {
        mode: 'graphql',
        graphql: { query: body.text, variables },
      };
    }
    case 'raw': {
      const contentType = findHeader(request.headers, 'content-type').toLowerCase();
      if (contentType.includes('application/x-www-form-urlencoded')) {
        return {
          mode: 'urlencoded',
          urlencoded: body.text
            .split('&')
            .filter(Boolean)
            .map((pair) => {
              const index = pair.indexOf('=');
              const decode = (value: string) => {
                try {
                  return decodeURIComponent(value.replace(/\+/g, ' '));
                } catch {
                  return value;
                }
              };
              return {
                key: decode(index < 0 ? pair : pair.slice(0, index)),
                value: index < 0 ? '' : decode(pair.slice(index + 1)),
              };
            }),
        };
      }
      if (contentType.includes('multipart/form-data')) {
        const parsed = parseMultipartText(body.text);
        if (parsed) return { mode: 'formdata', formdata: parsed };
      }
      return {
        mode: 'raw',
        raw: body.text,
        options: { raw: { language: 'text' } },
      };
    }
  }
}

function parseMultipartText(text: string): Record<string, unknown>[] | null {
  const firstLine = text.split('\r\n')[0];
  if (!firstLine.startsWith('--')) return null;
  const boundary = firstLine.slice(2);
  const parts: Record<string, unknown>[] = [];
  for (const segment of text.split(`--${boundary}`)) {
    const trimmed = segment.trim();
    if (!trimmed || trimmed === '--') continue;
    const split = segment.indexOf('\r\n\r\n');
    if (split < 0) continue;
    const headers = segment.slice(0, split);
    const body = segment.slice(split + 4).replace(/\r\n$/, '');
    const name = /name="([^"]*)"/.exec(headers)?.[1];
    if (!name) continue;
    const filename = /filename="([^"]*)"/.exec(headers)?.[1] ?? null;
    const part: Record<string, unknown> = {
      key: name,
      value: filename == null ? body : '',
    };
    if (filename != null) {
      part['type'] = 'file';
      part['src'] = filename;
    }
    parts.push(part);
  }
  return parts.length ? parts : null;
}

function exportRequest(request: RequestModel) {
  const mergedUrl = mergeUrlParams(request.url, request.params);
  let uri: URL | null = null;
  try {
    uri = new URL(mergedUrl.replace(/\{\{[^}]+\}\}/g, 'placeholder'));
  } catch {
    uri = null;
  }
  const query = request.params.map((param) => ({
    key: param.key,
    value: param.value,
    ...(!param.enabled ? { disabled: true } : {}),
  }));
  const url: Record<string, unknown> = {
    raw: mergedUrl,
    ...(uri ? { protocol: uri.protocol.replace(':', '') } : {}),
    ...(uri?.hostname ? { host: uri.hostname.split('.') } : {}),
    ...(uri?.pathname
      ? { path: uri.pathname.split('/').filter(Boolean) }
      : {}),
    ...(query.length ? { query } : {}),
  };
  const result: Record<string, unknown> = {
    method: request.method.toUpperCase(),
    header: request.headers.map((header) => ({
      key: header.key,
      value: header.value,
      ...(!header.enabled ? { disabled: true } : {}),
    })),
    url,
  };
  if (request.body.mode === 'websocket') {
    const isWebsocket = request.body;
    const protocols = parseWebSocketSubprotocols(isWebsocket.websocketSubprotocols);
    const headerList = result['header'] as Record<string, unknown>[];
    if (
      protocols.length > 0 &&
      !headerList.some(
        (header) =>
          String(header['key'] ?? '').trim().toLowerCase() === 'sec-websocket-protocol',
      )
    ) {
      headerList.push({
        key: 'Sec-WebSocket-Protocol',
        value: protocols.join(', '),
      });
    }
    result['_htk_websocket'] = {
      subprotocols: isWebsocket.websocketSubprotocols,
      messages: isWebsocket.websocketMessages.map((message) => ({
        id: message.id,
        name: message.name,
        kind: message.kind,
        payload: message.payload,
      })),
    };
  }
  const body = exportBody(request);
  if (body) result['body'] = body;
  if (
    request.auth.type !== 'none' &&
    request.auth.type !== 'inherit' &&
    request.auth.type !== 'session'
  ) {
    result['auth'] = exportAuth(request.auth);
  }
  return result;
}

function exportScriptEvents(scripts: ApiScriptsModel): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  if (scripts.preRequest.trim()) {
    events.push({
      listen: 'prerequest',
      script: {
        type: 'text/javascript',
        exec: scripts.preRequest.split(/\r?\n/),
      },
    });
  }
  if (scripts.postResponse.trim()) {
    events.push({
      listen: 'test',
      script: {
        type: 'text/javascript',
        exec: scripts.postResponse.split(/\r?\n/),
      },
    });
  }
  return events;
}

function exportItem(item: ApiItemModel): Record<string, unknown> {
  if (item.kind === 'folder') {
    const events = exportScriptEvents(item.scripts);
    return {
      name: item.name,
      item: item.items.map(exportItem),
      ...(events.length ? { event: events } : {}),
    };
  }
  const events = exportScriptEvents(item.scripts);
  return {
    name: item.name,
    request: exportRequest(item),
    ...(events.length ? { event: events } : {}),
    ...(item.comments.length
      ? {
          description: commentsDescription(item.comments),
          _htk_comments: item.comments.map((comment) => ({
            id: comment.id,
            author: comment.author,
            text: comment.text,
            created_at: comment.createdAt,
          })),
        }
      : {}),
  };
}

export function exportPostmanCollection(
  collection: CollectionModel,
  warnings?: string[],
): Record<string, unknown> {
  const requests: RequestModel[] = [];
  const walk = (items: ApiItemModel[]) => {
    for (const item of items) {
      if (item.kind === 'folder') walk(item.items);
      else requests.push(item);
    }
  };
  walk(collection.items);
  if (requests.some((request) => request.extract.length > 0)) {
    warnings?.push(
      'Postman export omits Extract rules; response variables will not round-trip through Postman.',
    );
  }
  if (requests.some((request) => request.tests.length > 0)) {
    warnings?.push(
      'Postman export omits declarative tests; they will not round-trip through Postman.',
    );
  }
  return {
    info: {
      name: collection.name,
      schema: POSTMAN_COLLECTION_SCHEMA,
      _postman_id: collection.docId || collection.raw.id,
    },
    ...(collection.variables.length
      ? {
          variable: collection.variables.map((variable) => ({
            key: variable.key,
            value: variable.value,
            ...(!variable.enabled ? { disabled: true } : {}),
          })),
        }
      : {}),
    ...(collection.auth.type !== 'none' &&
    collection.auth.type !== 'inherit' &&
    collection.auth.type !== 'session'
      ? { auth: exportAuth(collection.auth) }
      : {}),
    ...(() => {
      const events = exportScriptEvents(collection.scripts);
      return events.length ? { event: events } : {};
    })(),
    item: collection.items.map(exportItem),
  };
}

export function encodePostmanCollection(
  collection: CollectionModel,
  warnings?: string[],
): string {
  return JSON.stringify(exportPostmanCollection(collection, warnings), null, 2);
}

export { API_METHODS };
