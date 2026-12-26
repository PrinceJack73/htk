/** Requestly API Client export import (v1.1.0 + legacy v1.0.0). */
import {
  normalizeKeyValueDataType,
  keyValueToRaw,
  normalizeRawBodyType,
  parseAuth,
  parseKeyValues,
  parseMqttMessages,
  parseMqttPayloadEncoding,
  parseMqttProtocolVersion,
  parseMqttSubscriptions,
  parseSocketIoEvents,
  parseWebSocketMessages,
  type ApiAuthModel,
  type ApiItemModel,
  type CollectionModel,
  type KeyValue,
  type MultipartFieldModel,
  type RequestBodyModel,
  type RequestModel,
  type ApiScriptsModel,
} from '../../api-model';
import {
  asBool,
  asList,
  asMap,
  asString,
  bodyGraphql,
  bodyJson,
  bodyMqtt,
  bodyMultipart,
  bodyNone,
  bodyRaw,
  bodySocketIo,
  bodyWebsocket,
  emptyMultipartField,
  ensureHeader,
  makeAuth,
  makeImportedCollection,
  makeImportedRequest,
} from './common';
import { parseWebSocketSubprotocols } from '../websocket';
import {
  normalizeSocketIoTransportMode,
  normalizeSocketIoVersion,
} from '@shared/socketio-protocol';
import {
  newApiVariable,
  newEnvironment,
  type ApiEnvironmentModel,
  type ApiVariableModel as ApiEnvironmentVariableModel,
} from '../environments';
import { applyImportedCollectionScriptTrust } from '../scripts';
import { classifyRequiredModule } from '../script-require';
import {
  extractRequestlyRequireSpecifiers,
  isRequestlyBuiltin,
  isRequestlyRelativeSpecifier,
  type RequestlyPackageResolution,
  type RequestlyResolvedPackage,
} from '@shared/requestly-packages';

export const DEFAULT_REQUESTLY_COLLECTION_NAME = 'Imported Requestly collections';
const MAX_RECORDS = 5000;
const MAX_REQUESTS = 5000;
const MAX_PACKAGES = 200;
const MAX_PACKAGE_SOURCE_CHARS = 256 * 1024;
const MAX_TOTAL_PACKAGE_SOURCE_CHARS = 2 * 1024 * 1024;
const REQUESTLY_PACKAGE_PRELUDE_MARKER = '/* htk:requestly-packages */';
const REQUESTLY_PACKAGE_REQUIRE_CALL =
  /(^|[^A-Za-z0-9_$.])require\s*\(\s*(?:(['"])([^'"\\\r\n]+)\2|`([^`$\\\r\n]*)`)\s*\)/g;

export interface RequestlyImportOptions {
  fallbackName?: string;
  trustScripts?: boolean;
  /**
   * Resolved/bundled npm package information from the Electron main process
   * (or a synchronous resolver in tests). Used to report bundled, blocked,
   * missing and unbundlable packages accurately at import.
   */
  packageResolution?:
    | RequestlyPackageResolution
    | ((specifiers: string[]) => RequestlyPackageResolution);
}

export interface RequestlyImportResult {
  collections: CollectionModel[];
  environments: ApiEnvironmentModel[];
  warnings: string[];
  requestCount: number;
  packageResolution?: RequestlyPackageResolution;
}

function stringify(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function supportedMetaVersion(raw: unknown): boolean {
  if (typeof raw === 'number') return raw === 1;
  if (typeof raw === 'string') {
    const text = raw.trim();
    return text === '1.1.0' || text === '1' || text === '1.0.0';
  }
  return false;
}

export function looksLikeRequestlyDocument(source: string): boolean {
  try {
    const normalized = source.replace(/^\uFEFF/, '').trim();
    if (!normalized) return false;
    let decoded: unknown;
    try {
      decoded = JSON.parse(normalized);
    } catch {
      return false;
    }
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return false;
    const root = asMap(decoded);
    if (!Array.isArray(root['records'])) return false;
    const meta = root['meta'];
    if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
      if (supportedMetaVersion(asMap(meta)['version'])) return true;
    }
    return typeof root['schema_version'] === 'string' && root['schema_version'].trim() === '1.0.0';
  } catch {
    return false;
  }
}

function enabledRow(row: Record<string, any>): boolean {
  if (typeof row['isEnabled'] === 'boolean') return row['isEnabled'];
  if (typeof row['disabled'] === 'boolean') return !row['disabled'];
  if (typeof row['enabled'] === 'boolean') return row['enabled'];
  return true;
}

function mappedPairs(raw: unknown, headers: boolean): KeyValue[] {
  const result: KeyValue[] = [];
  for (const item of asList(raw)) {
    const row = asMap(item);
    if (Object.keys(row).length === 0) continue;
    const key = stringify(row['key'] ?? row['name']).trim();
    if (!key) continue;
    if (headers) {
      const lower = key.toLowerCase();
      if (lower === 'host' || lower === 'content-length') continue;
    }
    const id = stringify(row['id']).trim();
    const dataType = normalizeKeyValueDataType(
      row['dataType'] ?? row['data_type'] ?? row['valueType'] ?? row['value_type'],
    );
    result.push({
      ...(id ? { id } : {}),
      key,
      value: stringify(row['value']),
      enabled: enabledRow(row),
      ...(dataType ? { dataType } : {}),
    });
  }
  return result;
}

function applyPathVariables(url: string, raw: unknown): string {
  const entries: [string, string][] = [];
  for (const item of asList(raw)) {
    const row = asMap(item);
    const key = stringify(row['key'] ?? row['name']).trim();
    const value = stringify(row['value']);
    if (key && value) entries.push([key, value]);
  }
  if (entries.length === 0) return url;
  entries.sort((a, b) => b[0].length - a[0].length);
  let result = url;
  for (const [key, value] of entries) {
    result = result.split(`{${key}}`).join(value).split(`:${key}`).join(value);
  }
  return result;
}

function multipartFields(entries: unknown[], warnings: string[]): MultipartFieldModel[] {
  const fields: MultipartFieldModel[] = [];
  for (const raw of entries) {
    const row = asMap(raw);
    if (Object.keys(row).length === 0) continue;
    const name = stringify(row['key'] ?? row['name']).trim();
    if (!name) continue;
    const enabled = enabledRow(row);
    const contentType = stringify(row['contentType']).trim();
    const id = stringify(row['id']).trim();
    const value = row['value'];
    if (typeof value === 'string') {
      fields.push(
        emptyMultipartField({
          ...(id ? { id } : {}),
          name,
          value,
          contentType,
          enabled,
        }),
      );
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') {
          fields.push(emptyMultipartField({ name, value: item, contentType, enabled }));
        } else if (item && typeof item === 'object') {
          fields.push(fileField(name, asMap(item), contentType, enabled, warnings));
        } else if (item != null) {
          fields.push(
            emptyMultipartField({ name, value: stringify(item), contentType, enabled }),
          );
        }
      }
    } else if (value && typeof value === 'object') {
      fields.push(fileField(name, asMap(value), contentType, enabled, warnings));
    } else {
      fields.push(
        emptyMultipartField({
          ...(id ? { id } : {}),
          name,
          value: stringify(value),
          contentType,
          enabled,
        }),
      );
    }
  }
  return fields;
}

function fileField(
  fieldName: string,
  ref: Record<string, any>,
  parentContentType: string,
  enabled: boolean,
  warnings: string[],
): MultipartFieldModel {
  const name = stringify(ref['name']).trim();
  let path = stringify(ref['path']).trim();
  if (!path) {
    warnings.push(
      `A Requestly multipart file "${fieldName}" had no path; using its filename instead.`,
    );
    path = name;
  }
  const refContentType = stringify(ref['contentType']).trim();
  const contentType = refContentType || parentContentType;
  let filename = name;
  if (!filename && path) {
    const segments = path.split(/[/\\]/);
    filename = segments[segments.length - 1] ?? '';
  }
  const id = stringify(ref['id']).trim();
  return emptyMultipartField({
    ...(id ? { id } : {}),
    name: fieldName,
    path,
    filename,
    contentType,
    isFile: true,
    enabled,
  });
}

function bodyType(raw: unknown): string {
  const text = stringify(raw).trim().toLowerCase();
  switch (text) {
    case '':
    case 'none':
      return 'none';
    case 'json':
    case 'application/json':
      return 'json';
    case 'raw':
      return 'raw';
    case 'form':
    case 'application/x-www-form-urlencoded':
    case 'x-www-form-urlencoded':
      return 'form';
    case 'multipart/form-data':
    case 'multipart':
    case 'form-data':
      return 'multipart';
    case 'binary':
    case 'application/octet-stream':
    case 'octet-stream':
      return 'binary';
    default:
      return text;
  }
}

function mimeKind(contentType: string): string {
  const text = contentType.trim().toLowerCase();
  if (!text || text === 'none') return 'none';
  if (text === 'json' || text.includes('json')) return 'json';
  if (text === 'raw') return 'raw';
  if (text === 'form' || text.includes('x-www-form-urlencoded')) return 'form';
  if (text === 'multipart' || text === 'form-data' || text.includes('multipart/form-data')) {
    return 'multipart';
  }
  if (
    text === 'binary' ||
    text.includes('octet-stream') ||
    text.startsWith('image/') ||
    text.startsWith('audio/') ||
    text.startsWith('video/') ||
    text.includes('pdf') ||
    text.includes('zip')
  ) {
    return 'binary';
  }
  return 'raw';
}

function parseCurrentBody(
  request: Record<string, any>,
  headers: KeyValue[],
  warnings: string[],
): RequestBodyModel {
  const bodyRaw = request['body'];
  const body = bodyRaw && typeof bodyRaw === 'object' && !Array.isArray(bodyRaw) ? asMap(bodyRaw) : {};
  const raw = typeof bodyRaw === 'string' ? bodyRaw : stringify(body['raw']);
  let typeRaw = body['contentType'];
  if (!stringify(typeRaw).trim()) typeRaw = request['contentType'];
  const type = bodyType(typeRaw);
  const formDataList = Array.isArray(body['formData']) ? body['formData'] : null;
  const formUrlList = Array.isArray(body['formUrlEncoded']) ? body['formUrlEncoded'] : null;
  if (type === 'multipart' || (formDataList && formDataList.length > 0)) {
    if (formDataList && formDataList.length > 0) {
      const fields = multipartFields(formDataList, warnings);
      if (fields.length) return bodyMultipart(fields);
      if (raw) {
        warnings.push(
          'A Requestly multipart request had no usable form fields; its raw body was imported as text.',
        );
        return bodyRaw(raw);
      }
      return bodyMultipart(fields);
    }
    if (raw) {
      warnings.push('A Requestly multipart body without form fields was imported as raw text.');
      return bodyRaw(raw);
    }
    return bodyNone();
  }
  if (type === 'form' || (type === 'none' && formUrlList && formUrlList.length > 0)) {
    ensureHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded');
    if (formUrlList) {
      const parts: string[] = [];
      for (const entry of formUrlList) {
        const row = asMap(entry);
        if (Object.keys(row).length === 0 || !enabledRow(row)) continue;
        const key = stringify(row['key'] ?? row['name']);
        if (!key.trim()) continue;
        parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(stringify(row['value']))}`);
      }
      return bodyRaw(parts.join('&'));
    }
    return bodyRaw(raw);
  }
  if (type === 'json') return bodyJson(raw);
  if (type === 'raw') {
    const rawContentType = stringify(body['rawContentType']).trim();
    if (rawContentType) ensureHeader(headers, 'Content-Type', rawContentType);
    const rawOptions = asMap(body['options']);
    const rawSettings = asMap(rawOptions['raw']);
    const rawType = normalizeRawBodyType(
      rawSettings['language'] ?? body['rawType'] ?? body['language'] ?? rawContentType,
    );
    return bodyRaw(raw, rawType);
  }
  if (type === 'binary') {
    const binary = stringify(body['binary']) || raw;
    if (!binary) return bodyNone();
    warnings.push(
      'A Requestly binary body was imported as raw text; review it before sending.',
    );
    return bodyRaw(binary);
  }
  if (type === 'none') return raw ? bodyRaw(raw) : bodyNone();
  if (raw) {
    warnings.push(
      `Unsupported Requestly body content type "${stringify(typeRaw)}"; imported as raw text.`,
    );
    return bodyRaw(raw);
  }
  warnings.push(
    `Unsupported Requestly body content type "${stringify(typeRaw)}"; the body was imported empty.`,
  );
  return bodyNone();
}

function legacyFormValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  if (Array.isArray(value)) {
    return value
      .map((item) =>
        item && typeof item === 'object'
          ? stringify(asMap(item)['name'] ?? asMap(item)['path'] ?? asMap(item)['id'])
          : stringify(item),
      )
      .join(',');
  }
  if (typeof value === 'object') {
    const map = asMap(value);
    return stringify(map['name'] ?? map['path'] ?? map['value'] ?? map['id']);
  }
  return stringify(value);
}

function legacyTextBody(
  text: string,
  contentType: string,
  kind: string,
  headers: KeyValue[],
  warnings: string[],
): RequestBodyModel {
  switch (kind) {
    case 'json':
      return bodyJson(text);
    case 'form':
      ensureHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded');
      return bodyRaw(text);
    case 'multipart':
      warnings.push(
        'A Requestly multipart body was imported as raw text; review it before sending.',
      );
      return bodyRaw(text);
    case 'binary':
      warnings.push(
        'A Requestly binary body was imported as raw text; review it before sending.',
      );
      return bodyRaw(text);
    case 'raw':
      if (contentType) ensureHeader(headers, 'Content-Type', contentType);
      return bodyRaw(text);
    case 'none':
      return text ? bodyRaw(text) : bodyNone();
    default:
      if (contentType) ensureHeader(headers, 'Content-Type', contentType);
      return bodyRaw(text);
  }
}

function hasContainerValue(raw: unknown): boolean {
  if (raw == null) return false;
  if (Array.isArray(raw)) return raw.length > 0;
  if (typeof raw === 'string') return raw.length > 0;
  if (typeof raw === 'object') return Object.keys(asMap(raw)).length > 0;
  return true;
}

function legacyFormValueBody(
  raw: unknown,
  headers: KeyValue[],
): RequestBodyModel | null {
  ensureHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded');
  const parts: string[] = [];
  const addPair = (key: unknown, value: unknown) => {
    const keyText = stringify(key);
    if (!keyText.trim()) return;
    parts.push(`${encodeURIComponent(keyText)}=${encodeURIComponent(legacyFormValue(value))}`);
  };
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const row = asMap(entry);
      if (Object.keys(row).length === 0) continue;
      if (!enabledRow(row)) continue;
      addPair(row['key'] ?? row['name'], row['value']);
    }
  } else if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(asMap(raw))) addPair(key, value);
  } else if (typeof raw === 'string') {
    return bodyRaw(raw);
  } else {
    return null;
  }
  return bodyRaw(parts.join('&'));
}

function legacyContainerBody(
  container: Record<string, any>,
  contentType: string,
  kind: string,
  headers: KeyValue[],
  warnings: string[],
): RequestBodyModel | null {
  if (Object.keys(container).length === 0) return null;
  const textRaw = container['text'];
  const formRaw = container['form'];
  const multipartRaw = container['multipartForm'];
  if (kind === 'multipart' && Array.isArray(multipartRaw)) {
    return bodyMultipart(multipartFields(multipartRaw, warnings));
  }
  if (kind === 'form' && hasContainerValue(formRaw)) {
    const body = legacyFormValueBody(formRaw, headers);
    if (body) return body;
  }
  if (Array.isArray(multipartRaw) && multipartRaw.length > 0) {
    return bodyMultipart(multipartFields(multipartRaw, warnings));
  }
  if (hasContainerValue(formRaw)) {
    const body = legacyFormValueBody(formRaw, headers);
    if (body) return body;
  }
  if (textRaw != null && (kind !== 'none' || stringify(textRaw))) {
    return legacyTextBody(stringify(textRaw), contentType, kind, headers, warnings);
  }
  return null;
}

function parseLegacyBody(
  request: Record<string, any>,
  headers: KeyValue[],
  warnings: string[],
): RequestBodyModel {
  const contentType = stringify(request['contentType']).trim();
  const kind = mimeKind(contentType);
  const body = request['body'];
  const container = asMap(request['bodyContainer']);
  if (typeof body === 'string') {
    if (body || kind !== 'none') {
      return legacyTextBody(body, contentType, kind, headers, warnings);
    }
  } else if (Array.isArray(body)) {
    if (kind === 'multipart') {
      return bodyMultipart(multipartFields(body, warnings));
    }
    ensureHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded');
    const parts: string[] = [];
    for (const entry of body) {
      const row = asMap(entry);
      if (Object.keys(row).length === 0 || !enabledRow(row)) continue;
      const key = stringify(row['key'] ?? row['name']);
      if (!key.trim()) continue;
      parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(legacyFormValue(row['value']))}`);
    }
    return bodyRaw(parts.join('&'));
  } else if (body && typeof body === 'object') {
    const bodyMap = asMap(body);
    const currentKeys = ['raw', 'formData', 'formUrlEncoded', 'binary', 'rawContentType'];
    if (Object.keys(bodyMap).some((key) => currentKeys.includes(key))) {
      return parseCurrentBody({ ...request, body: bodyMap }, headers, warnings);
    }
    const fromBody = legacyContainerBody(bodyMap, contentType, kind, headers, warnings);
    if (fromBody) return fromBody;
  }
  if (Object.keys(container).length > 0) {
    const fromContainer = legacyContainerBody(container, contentType, kind, headers, warnings);
    if (fromContainer) return fromContainer;
  }
  return bodyNone();
}

function parseLegacyAuth(map: Record<string, any>, warnings: string[]): ApiAuthModel {
  const current = stringify(map['currentAuthType']).trim().toUpperCase();
  const store = asMap(map['authConfigStore']);
  switch (current) {
    case 'NO_AUTH':
      return makeAuth({ type: 'none' });
    case 'INHERIT':
      return makeAuth({ type: 'inherit' });
    case 'BEARER_TOKEN': {
      const config = asMap(store['BEARER_TOKEN']);
      return makeAuth({
        type: 'bearer',
        token: stringify(config['bearer'] ?? config['token']),
      });
    }
    case 'BASIC_AUTH': {
      const config = asMap(store['BASIC_AUTH']);
      return makeAuth({
        type: 'basic',
        username: stringify(config['username']),
        password: stringify(config['password']),
      });
    }
    case 'API_KEY': {
      const config = asMap(store['API_KEY']);
      const addTo = stringify(config['addTo']).trim().toUpperCase();
      return makeAuth({
        type: 'apikey',
        apiKeyName: stringify(config['key'] ?? config['name']),
        apiKeyValue: stringify(config['value']),
        apiKeyInHeader: addTo !== 'QUERY' && addTo !== 'QUERY_PARAM',
      });
    }
    case '':
      return makeAuth({ type: 'inherit' });
    default:
      warnings.push(
        `Unsupported Requestly auth type "${current}" was imported as inherited auth.`,
      );
      return makeAuth({ type: 'inherit' });
  }
}

function parseRequestlyAuth(raw: unknown, warnings: string[]): ApiAuthModel {
  if (raw == null) return makeAuth({ type: 'inherit' });
  const map = asMap(raw);
  if (Object.keys(map).length === 0) return makeAuth({ type: 'inherit' });
  if (
    Object.prototype.hasOwnProperty.call(map, 'currentAuthType') ||
    Object.prototype.hasOwnProperty.call(map, 'authConfigStore')
  ) {
    return parseLegacyAuth(map, warnings);
  }
  const rawType = stringify(map['type']).trim();
  const type = rawType.toLowerCase();
  if (!type) return makeAuth({ type: 'inherit' });
  if (type === 'bearer_token' || type === 'bearer') {
    const prefix = map['headerPrefix'];
    if (prefix == null) {
      warnings.push(
        'Requestly bearer auth headerPrefix was missing; imported using the standard "Bearer" prefix.',
      );
    } else {
      const prefixText = stringify(prefix).trim();
      if (prefixText && prefixText !== 'Bearer') {
        warnings.push(
          `Requestly bearer auth headerPrefix "${prefixText}" was not imported; using "Bearer".`,
        );
      }
    }
    return makeAuth({
      type: 'bearer',
      token: stringify(map['token'] ?? map['bearer']),
    });
  }
  const known = new Set([
    'inherit',
    'no_auth',
    'none',
    'noauth',
    'basic_auth',
    'basic',
    'api_key',
    'apikey',
    'oauth_2',
    'oauth2',
    'oauth',
    'oauth_1',
    'oauth1',
    'jwt_bearer',
    'jwt',
    'digest_auth',
    'digest',
    'hawk',
    'aws_sig_v4',
    'awsv4',
    'aws4',
    'aws_signature_v4',
    'ntlm',
    'akamai',
    'edgegrid',
    'akamai_edgegrid',
    'asap',
    'custom',
  ]);
  if (!known.has(type)) {
    warnings.push(
      `Unsupported Requestly auth type "${rawType}" was imported as inherited auth.`,
    );
    return makeAuth({ type: 'inherit' });
  }
  const auth = parseAuth(map, warnings);
  if (auth.type === 'none' && type === 'no_auth') return auth;
  return auth;
}

function httpMethod(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const value = raw.trim().toUpperCase();
  if (!value || !/^[A-Za-z!#$%&'*+\-.^_`|~0-9]+$/.test(value)) return fallback;
  return value;
}

function requestName(recordName: string, url: string): string {
  const name = recordName.trim();
  if (name) return name;
  const trimmedUrl = url.trim();
  if (!trimmedUrl) return 'Untitled request';
  try {
    const parsed = new URL(trimmedUrl.replace(/\{\{[^}]+\}\}/g, 'placeholder'));
    if (parsed.pathname && parsed.pathname !== '/') {
      const segments = parsed.pathname.split('/').filter(Boolean);
      if (segments.length) return segments[segments.length - 1];
    }
    if (parsed.hostname) return parsed.hostname;
  } catch {
    // Fall through.
  }
  return trimmedUrl;
}

function readRequestlyScripts(
  data: Record<string, any>,
  record: Record<string, any>,
): ApiScriptsModel {
  const sources = [
    asMap(data['scripts']),
    asMap(record['scripts']),
    data,
    record,
  ];
  const pick = (...keys: string[]): string => {
    for (const source of sources) {
      for (const key of keys) {
        const value = source[key];
        if (typeof value === 'string' && value.trim() !== '') return value;
      }
    }
    return '';
  };
  return {
    preRequest: pick('preRequest', 'preRequestScript', 'pre_request_script', 'pre_request'),
    postResponse: pick('postResponse', 'postResponseScript', 'post_response_script', 'post_response'),
  };
}

function parseHttpApi(
  record: Record<string, any>,
  data: Record<string, any>,
  legacy: boolean,
  warnings: string[],
): RequestModel {
  const requestRaw = data['request'];
  if (!requestRaw || typeof requestRaw !== 'object' || Array.isArray(requestRaw)) {
    throw new Error('Missing Requestly request object.');
  }
  const request = asMap(requestRaw);
  const headers = mappedPairs(request['headers'], true);
  const params = mappedPairs(request['queryParams'] ?? request['query_params'], false);
  const url = applyPathVariables(
    stringify(request['url']),
    request['pathVariables'] ?? request['path_variables'],
  );
  const method = httpMethod(request['method'], 'GET');
  const body = legacy
    ? parseLegacyBody(request, headers, warnings)
    : parseCurrentBody(request, headers, warnings);
  const auth = parseRequestlyAuth(data['auth'] ?? request['auth'], warnings);
  const scripts = readRequestlyScripts(data, record);
  const id = stringify(record['id']).trim();
  return makeImportedRequest({
    id: id || undefined,
    name: requestName(stringify(record['name']), url),
    method,
    url,
    headers,
    params,
    body,
    auth,
    scripts,
  });
}

function parseWebsocketApi(
  record: Record<string, any>,
  data: Record<string, any>,
  legacy: boolean,
  warnings: string[],
): RequestModel {
  const requestRaw = data['request'];
  const request =
    requestRaw && typeof requestRaw === 'object' && !Array.isArray(requestRaw)
      ? asMap(requestRaw)
      : data;
  const headers = mappedPairs(request['headers'], true);
  let subprotocols = '';
  const extension = asMap(data['websocket'] ?? request['websocket']);
  const rawSubs = request['subprotocols'] ?? data['subprotocols'] ?? extension['subprotocols'];
  if (Array.isArray(rawSubs)) {
    subprotocols = rawSubs.map((entry) => stringify(entry).trim()).filter(Boolean).join(', ');
  } else {
    subprotocols = stringify(rawSubs).trim();
  }
  for (let index = headers.length - 1; index >= 0; index -= 1) {
    const key = (headers[index].key ?? '').trim();
    if (key.toLowerCase() === 'sec-websocket-protocol') {
      if (!subprotocols) subprotocols = headers[index].value;
      headers.splice(index, 1);
    }
  }
  let url = applyPathVariables(
    stringify(request['url']),
    request['pathVariables'] ?? request['path_variables'],
  );
  const queryParams = mappedPairs(request['queryParams'] ?? request['query_params'], false);
  for (const param of queryParams) {
    if (!param.enabled || !param.key.trim()) continue;
    const separator = url.includes('?') ? '&' : '?';
    url += `${separator}${encodeURIComponent(param.key)}=${encodeURIComponent(param.value)}`;
  }
  let text = '';
  let base64 = '';
  const rawBody = request['body'] ?? data['body'];
  if (typeof rawBody === 'string') {
    text = rawBody;
  } else if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
    const bodyMap = asMap(rawBody);
    const binary = stringify(bodyMap['base64'] ?? bodyMap['binary']).trim();
    if (binary) base64 = binary;
    else text = stringify(bodyMap['raw'] ?? bodyMap['text'] ?? bodyMap['data'] ?? bodyMap['message']);
  } else if (rawBody != null) {
    text = stringify(rawBody);
  }
  const messages = parseWebSocketMessages(
    request['messages'] ??
      data['messages'] ??
      data['websocketMessages'] ??
      extension['messages'],
  );
  const auth = parseRequestlyAuth(data['auth'] ?? request['auth'], warnings);
  const scripts = readRequestlyScripts(data, record);
  const id = stringify(record['id']).trim();
  return makeImportedRequest({
    id: id || undefined,
    name: requestName(stringify(record['name']), url),
    method: httpMethod(request['method'], 'GET'),
    url,
    headers,
    params: [],
    body: bodyWebsocket({ subprotocols, messages, text, base64 }),
    auth,
    scripts,
  });
}

function appendQueryParams(
  url: string,
  raw: unknown,
): string {
  const queryParams = mappedPairs(raw, false);
  let result = url;
  for (const param of queryParams) {
    if (!param.enabled || !param.key.trim()) continue;
    const separator = result.includes('?') ? '&' : '?';
    result += `${separator}${encodeURIComponent(param.key)}=${encodeURIComponent(param.value)}`;
  }
  return result;
}

function parseSocketIoApi(
  record: Record<string, any>,
  data: Record<string, any>,
  _legacy: boolean,
  warnings: string[],
): RequestModel {
  const requestRaw = data['request'];
  const request =
    requestRaw && typeof requestRaw === 'object' && !Array.isArray(requestRaw)
      ? asMap(requestRaw)
      : data;
  const headers = mappedPairs(request['headers'], true);
  let url = applyPathVariables(
    stringify(request['url']),
    request['pathVariables'] ?? request['path_variables'],
  );
  url = appendQueryParams(url, request['queryParams'] ?? request['query_params']);
  const rawNamespaces =
    request['namespaces'] ?? data['namespaces'];
  const namespaces = Array.isArray(rawNamespaces)
    ? rawNamespaces.map((entry) => stringify(entry).trim()).filter(Boolean).join(', ')
    : stringify(rawNamespaces).trim() || '/';
  const rawAuth =
    request['authPayload'] ??
    request['socketioAuth'] ??
    request['auth_payload'] ??
    data['authPayload'] ??
    data['socketioAuth'];
  const authText =
    rawAuth == null
      ? ''
      : typeof rawAuth === 'string'
        ? rawAuth
        : (() => {
            try {
              return JSON.stringify(rawAuth);
            } catch {
              return '';
            }
          })();
  const events = parseSocketIoEvents(
    request['events'] ??
      request['savedEvents'] ??
      request['messages'] ??
      data['events'] ??
      data['savedEvents'],
  );
  const settings: Partial<RequestModel['settings']> = {};
  const timeoutRaw = Number(request['timeoutMs'] ?? data['timeoutMs']);
  if (Number.isFinite(timeoutRaw) && timeoutRaw > 0) {
    settings.timeoutMs = Math.min(600000, Math.max(1, Math.trunc(timeoutRaw)));
  }
  if (typeof request['verifyTls'] === 'boolean') {
    settings.verifyTls = request['verifyTls'];
  }
  const auth = parseRequestlyAuth(data['auth'] ?? request['auth'], warnings);
  const scripts = readRequestlyScripts(data, record);
  const id = stringify(record['id']).trim();
  const reconnectAttemptsRaw = Number(
    request['reconnectMaxAttempts'] ??
      request['reconnect_max_attempts'] ??
      data['reconnectMaxAttempts'],
  );
  return makeImportedRequest({
    id: id || undefined,
    name: requestName(stringify(record['name']), url),
    method: httpMethod(request['method'], 'GET'),
    url,
    headers,
    params: [],
    body: bodySocketIo({
      version: normalizeSocketIoVersion(
        request['version'] ?? data['version'] ?? request['socketioVersion'],
      ),
      transport: normalizeSocketIoTransportMode(
        request['transport'] ??
          request['transportMode'] ??
          data['transport'],
      ),
      reconnect: asBool(
        request['reconnect'] ??
          request['autoReconnect'] ??
          data['reconnect'],
        false,
      ),
      reconnectMaxAttempts: Number.isFinite(reconnectAttemptsRaw)
        ? Math.min(100, Math.max(1, Math.trunc(reconnectAttemptsRaw)))
        : 5,
      namespaces,
      auth: authText,
      eventNamespace:
        stringify(
          request['eventNamespace'] ??
            request['event_namespace'] ??
            data['eventNamespace'],
        ).trim() || '/',
      eventName: stringify(
        request['eventName'] ?? request['event_name'] ?? data['eventName'],
      ),
      eventArgs:
        stringify(
          request['eventArgs'] ??
            request['event_args'] ??
            data['eventArgs'] ??
            stringify(asMap(request['body'])['raw'] ?? '[]'),
        ) || '[]',
      events,
    }),
    settings,
    auth,
    scripts,
  });
}

function parseMqttApi(
  record: Record<string, any>,
  data: Record<string, any>,
  _legacy: boolean,
  warnings: string[],
): RequestModel {
  const requestRaw = data['request'];
  const request =
    requestRaw && typeof requestRaw === 'object' && !Array.isArray(requestRaw)
      ? asMap(requestRaw)
      : data;
  const headers = mappedPairs(request['headers'], true);
  let url = applyPathVariables(
    stringify(
      request['url'] ??
        request['brokerUrl'] ??
        request['broker_url'] ??
        request['broker'] ??
        data['url'],
    ),
    request['pathVariables'] ?? request['path_variables'],
  );
  url = appendQueryParams(url, request['queryParams'] ?? request['query_params']);
  const publish = asMap(request['publish'] ?? data['publish']);
  const will = asMap(request['will'] ?? publish['will'] ?? data['will']);
  const keepaliveRaw = Number(
    request['keepalive'] ?? request['keepAlive'] ?? data['keepalive'] ?? 60,
  );
  const keepalive = Number.isFinite(keepaliveRaw)
    ? Math.min(65535, Math.max(0, Math.trunc(keepaliveRaw)))
    : 60;
  const qosRaw = Number(
    request['publishQos'] ??
      request['publish_qos'] ??
      publish['qos'] ??
      data['publishQos'] ??
      0,
  );
  const publishQos = qosRaw === 1 || qosRaw === 2 ? qosRaw : 0;
  const settings: Partial<RequestModel['settings']> = {};
  const timeoutRaw = Number(request['timeoutMs'] ?? data['timeoutMs']);
  if (Number.isFinite(timeoutRaw) && timeoutRaw > 0) {
    settings.timeoutMs = Math.min(600000, Math.max(1, Math.trunc(timeoutRaw)));
  }
  if (typeof request['verifyTls'] === 'boolean') {
    settings.verifyTls = request['verifyTls'];
  }
  const auth = parseRequestlyAuth(data['auth'] ?? request['auth'], warnings);
  const scripts = readRequestlyScripts(data, record);
  const id = stringify(record['id']).trim();
  return makeImportedRequest({
    id: id || undefined,
    name: requestName(stringify(record['name']), url),
    method: httpMethod(request['method'], 'GET'),
    url,
    headers,
    params: [],
    body: bodyMqtt({
      clientId: stringify(
        request['clientId'] ??
          request['client_id'] ??
          data['clientId'] ??
          data['client_id'],
      ),
      username: stringify(
        request['username'] ?? request['user'] ?? data['username'] ?? data['user'],
      ),
      password: stringify(
        request['password'] ?? request['pass'] ?? data['password'] ?? data['pass'],
      ),
      authenticationMethod: stringify(
        request['authenticationMethod'] ??
          request['authentication_method'] ??
          request['authMethod'] ??
          data['authenticationMethod'] ??
          data['authentication_method'],
      ),
      authenticationData: stringify(
        request['authenticationData'] ??
          request['authentication_data'] ??
          request['authData'] ??
          data['authenticationData'] ??
          data['authentication_data'],
      ),
      keepalive,
      protocolVersion: parseMqttProtocolVersion(
        request['protocolVersion'] ??
          request['protocol_version'] ??
          data['protocolVersion'],
        4,
      ),
      cleanSession: asBool(
        request['cleanSession'] ?? request['clean_session'] ?? data['cleanSession'],
        true,
      ),
      sessionExpiryInterval: Number(
        request['sessionExpiryInterval'] ??
          request['session_expiry_interval'] ??
          data['sessionExpiryInterval'] ??
          0,
      ),
      receiveMaximum: Number(
        request['receiveMaximum'] ??
          request['receive_maximum'] ??
          data['receiveMaximum'] ??
          65535,
      ),
      maximumPacketSize: Number(
        request['maximumPacketSize'] ??
          request['maximum_packet_size'] ??
          data['maximumPacketSize'] ??
          0,
      ),
      topicAliasMaximum: Number(
        request['topicAliasMaximum'] ??
          request['topic_alias_maximum'] ??
          data['topicAliasMaximum'] ??
          0,
      ),
      willEnabled: asBool(
        request['willEnabled'] ??
          request['will_enabled'] ??
          will['enabled'],
        asString(will['topic'] ?? request['willTopic']).trim() !== '',
      ),
      willTopic: stringify(will['topic'] ?? request['willTopic'] ?? request['will_topic']),
      willPayload: stringify(will['payload'] ?? request['willPayload'] ?? request['will_payload']),
      willPayloadEncoding: parseMqttPayloadEncoding(
        will['payloadEncoding'] ??
          will['encoding'] ??
          request['willPayloadEncoding'],
        'text',
      ),
      willQos: Number(will['qos'] ?? request['willQos'] ?? 0) as RequestBodyModel['mqttWillQos'],
      willRetain: asBool(will['retain'] ?? request['willRetain'], false),
      willDelayInterval: Number(
        will['delayInterval'] ??
          will['delay_interval'] ??
          request['willDelayInterval'] ??
          0,
      ),
      willMessageExpiryInterval: Number(
        will['messageExpiryInterval'] ??
          will['message_expiry_interval'] ??
          request['willMessageExpiryInterval'] ??
          0,
      ),
      willContentType: stringify(will['contentType'] ?? will['content_type'] ?? request['willContentType']),
      willResponseTopic: stringify(will['responseTopic'] ?? will['response_topic'] ?? request['willResponseTopic']),
      willCorrelationData: stringify(will['correlationData'] ?? will['correlation_data'] ?? request['willCorrelationData']),
      willUserProperties: parseKeyValues(
        will['userProperties'] ?? will['user_properties'] ?? request['willUserProperties'],
      ),
      subscriptions: parseMqttSubscriptions(
        request['subscriptions'] ??
          request['topics'] ??
          data['subscriptions'] ??
          data['topics'],
      ),
      messages: parseMqttMessages(
        request['messages'] ?? request['savedMessages'] ?? data['messages'],
      ),
      publishTopic: stringify(
        request['publishTopic'] ??
          request['publish_topic'] ??
          publish['topic'] ??
          request['topic'] ??
          data['publishTopic'],
      ),
      publishPayload: stringify(
        request['publishPayload'] ??
          request['publish_payload'] ??
          publish['payload'] ??
          publish['message'] ??
          data['publishPayload'],
      ),
      publishPayloadEncoding: parseMqttPayloadEncoding(
        publish['payloadEncoding'] ??
          publish['encoding'] ??
          request['publishPayloadEncoding'],
        'text',
      ),
      publishQos,
      publishRetain: asBool(
        request['publishRetain'] ??
          request['publish_retain'] ??
          publish['retain'] ??
          data['publishRetain'],
        false,
      ),
      publishContentType: stringify(
        publish['contentType'] ?? publish['content_type'] ?? request['publishContentType'],
      ),
      publishResponseTopic: stringify(
        publish['responseTopic'] ??
          publish['response_topic'] ??
          request['publishResponseTopic'],
      ),
      publishCorrelationData: stringify(
        publish['correlationData'] ??
          publish['correlation_data'] ??
          request['publishCorrelationData'],
      ),
      publishMessageExpiryInterval: Number(
        publish['messageExpiryInterval'] ??
          publish['message_expiry_interval'] ??
          request['publishMessageExpiryInterval'] ??
          0,
      ),
      publishTopicAlias: Number(
        publish['topicAlias'] ??
          publish['topic_alias'] ??
          request['publishTopicAlias'] ??
          0,
      ),
      publishPayloadFormatIndicator: asBool(
        publish['payloadFormatIndicator'] ?? request['publishPayloadFormatIndicator'],
        false,
      ),
      publishUserProperties: parseKeyValues(
        publish['userProperties'] ??
          publish['user_properties'] ??
          request['publishUserProperties'],
      ),
    }),
    settings,
    auth,
    scripts,
  });
}

function parseGraphqlApi(
  record: Record<string, any>,
  data: Record<string, any>,
  legacy: boolean,
  warnings: string[],
): RequestModel {
  const requestRaw = data['request'];
  if (!requestRaw || typeof requestRaw !== 'object' || Array.isArray(requestRaw)) {
    throw new Error('Missing Requestly GraphQL request object.');
  }
  const request = asMap(requestRaw);
  const headers = mappedPairs(request['headers'], true);
  const params = mappedPairs(request['queryParams'] ?? request['query_params'], false);
  const url = applyPathVariables(
    stringify(request['url']),
    request['pathVariables'] ?? request['path_variables'],
  );
  const method = httpMethod(request['method'], 'POST');
  const query = stringify(request['query'] ?? request['operation']);
  const variables = request['variables'];
  const variablesText =
    typeof variables === 'string'
      ? variables
      : variables && typeof variables === 'object'
        ? JSON.stringify(variables, null, 2)
        : variables != null
          ? stringify(variables)
          : '';
  const body = bodyGraphql(query, variablesText, {
    operationName: stringify(request['operationName']).trim(),
  });
  const auth = parseRequestlyAuth(data['auth'] ?? request['auth'], warnings);
  const schemaSource = asMap(data['schemaSource'] ?? request['schemaSource']);
  const schemaKind = stringify(schemaSource['kind']).trim().toLowerCase();
  let schemaUrl = '';
  if (schemaKind === 'url') schemaUrl = stringify(schemaSource['documentUrl']).trim();
  else if (schemaKind === 'file') {
    warnings.push(
      'A Requestly GraphQL schema file was not attached; re-attach it in the GraphQL tab.',
    );
  }
  const scripts = readRequestlyScripts(data, record);
  const id = stringify(record['id']).trim();
  return makeImportedRequest({
    id: id || undefined,
    name: requestName(stringify(record['name']), url),
    method,
    url,
    headers,
    params,
    body,
    auth,
    scripts,
    graphqlSchemaUrl: schemaUrl,
  });
}

function isDeleted(
  record: Record<string, any>,
  byId: Record<string, Record<string, any>>,
): boolean {
  if (record['deleted'] === true) return true;
  const stack = [record];
  const visited = new Set<string>();
  while (stack.length) {
    const current = stack.pop()!;
    if (current['deleted'] === true) return true;
    for (const field of ['parentId', 'collectionId']) {
      const parentId = stringify(current[field]).trim();
      if (!parentId || visited.has(parentId)) continue;
      visited.add(parentId);
      const parent = byId[parentId];
      if (parent) {
        if (parent['deleted'] === true) return true;
        stack.push(parent);
      }
    }
  }
  return false;
}

function hasScripts(raw: unknown): boolean {
  if (raw == null) return false;
  if (typeof raw === 'string') return raw.trim().length > 0;
  if (Array.isArray(raw)) return raw.length > 0;
  if (typeof raw === 'object') return Object.keys(asMap(raw)).length > 0;
  return true;
}

function unsupportedTypeLabel(type: string): string {
  switch (type) {
    case 'grpc':
      return 'gRPC';
    case 'websocket':
      return 'WebSocket';
    case 'mqtt':
      return 'MQTT';
    case 'socketio':
      return 'Socket.IO';
    default:
      return type;
  }
}

class CollectionNode {
  key: string;
  id: string;
  name: string;
  record: Record<string, any>;
  parentKey: string | null = null;
  children: (string | RequestModel)[] = [];
  constructor(key: string, id: string, name: string, record: Record<string, any>) {
    this.key = key;
    this.id = id;
    this.name = name;
    this.record = record;
  }
}

function requestlyVariableText(valueMap: Record<string, any>): string {
  const local = valueMap['localValue'];
  const sync = valueMap['syncValue'];
  const localText = local == null ? '' : stringify(local);
  if (localText !== '') return localText;
  const syncText = sync == null ? '' : stringify(sync);
  if (syncText !== '') return syncText;
  if (local != null) return localText;
  if (sync != null) return syncText;
  if (valueMap['value'] != null) return stringify(valueMap['value']);
  return '';
}

function requestlyVariableIsSecret(valueMap: Record<string, any>): boolean {
  const type = stringify(valueMap['type']).trim().toLowerCase();
  if (type === 'secret' || type === 'vault' || type === 'sensitive') return true;
  return (
    valueMap['secret'] === true ||
    valueMap['isSecret'] === true ||
    valueMap['sensitive'] === true ||
    valueMap['isSensitive'] === true
  );
}

function collectionVariables(raw: unknown): KeyValue[] {
  const map = asMap(raw);
  const result: KeyValue[] = [];
  for (const [rawKey, rawValue] of Object.entries(map)) {
    const key = stringify(rawKey).trim();
    if (!key) continue;
    const valueMap = asMap(rawValue);
    const value =
      rawValue && typeof rawValue === 'object'
        ? requestlyVariableText(valueMap)
        : stringify(rawValue);
    const isEnabled = valueMap['isEnabled'];
    const id = stringify(valueMap['id']).trim();
    const secret = requestlyVariableIsSecret(valueMap);
    result.push({
      ...(id ? { id } : {}),
      key,
      value,
      enabled: typeof isEnabled === 'boolean' ? isEnabled : true,
      ...(secret ? { secret: true } : {}),
    });
  }
  return result;
}

function requestlyEnvironmentVariables(
  raw: unknown,
  warnings: string[],
): ApiEnvironmentVariableModel[] {
  const variables: ApiEnvironmentVariableModel[] = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        warnings.push('Skipped a malformed Requestly environment variable.');
        continue;
      }
      const row = asMap(entry);
      const key = stringify(row['key'] ?? row['name']).trim();
      if (!key) continue;
      const value = requestlyVariableText(row);
      const id = stringify(row['id']).trim();
      variables.push(
        newApiVariable({
          ...(id ? { id } : {}),
          key,
          value,
          secret: requestlyVariableIsSecret(row),
          enabled: enabledRow(row),
        }),
      );
    }
    return variables;
  }
  if (!raw || typeof raw !== 'object') return variables;
  for (const [rawKey, rawValue] of Object.entries(asMap(raw))) {
    const key = stringify(rawKey).trim();
    if (!key) continue;
    if (rawValue == null || typeof rawValue !== 'object' || Array.isArray(rawValue)) {
      variables.push(
        newApiVariable({
          key,
          value: stringify(rawValue),
          secret: false,
          enabled: true,
        }),
      );
      continue;
    }
    const row = asMap(rawValue);
    const id = stringify(row['id']).trim();
    variables.push(
      newApiVariable({
        ...(id ? { id } : {}),
        key,
        value: requestlyVariableText(row),
        secret: requestlyVariableIsSecret(row),
        enabled: enabledRow(row),
      }),
    );
  }
  return variables;
}

function parseRequestlyEnvironment(
  raw: unknown,
  fallbackName: string,
  warnings: string[],
  fallbackId = '',
): ApiEnvironmentModel | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    warnings.push('Skipped a malformed Requestly environment.');
    return null;
  }
  const map = asMap(raw);
  const data = asMap(map['data']);
  const rawVariables =
    map['variables'] ??
    map['values'] ??
    data['variables'] ??
    data['values'];
  const environment = newEnvironment(
    stringify(map['name'] ?? data['name']).trim() || fallbackName,
  );
  const id = stringify(map['id'] ?? data['id']).trim() || fallbackId.trim();
  if (id) environment.id = id;
  environment.variables = requestlyEnvironmentVariables(rawVariables, warnings);
  return environment;
}


interface RequestlyPackageRecord {
  id?: string;
  name: string;
  content: string;
}

function normalizeRequestlyPackageId(raw: string): string {
  const segments: string[] = [];
  for (const segment of raw.trim().replace(/\\/g, '/').split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join('/').replace(/\.(?:c|m)?js$/i, '');
}

function validRequestlyPackageName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 100 &&
    name === name.trim() &&
    name !== '.' &&
    name !== '..' &&
    !/[/\\\u0000-\u001f\u007f]/.test(name)
  );
}

function firstPackageString(
  map: Record<string, any>,
  keys: string[],
): string | null {
  for (const key of keys) {
    const value = map[key];
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && value.every((entry) => typeof entry === 'string')) {
      return value.join('\n');
    }
  }
  return null;
}

function packageContentFromFiles(
  raw: unknown,
  packageName: string,
): string | null {
  type PackageFile = { path: string; content: string };
  const files: PackageFile[] = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry === 'string') {
        files.push({ path: '', content: entry });
        continue;
      }
      const file = asMap(entry);
      if (Object.keys(file).length === 0) continue;
      const path = stringify(file['path'] ?? file['name'] ?? file['filename']).trim();
      const content = firstPackageString(file, [
        'content',
        'source',
        'code',
        'text',
        'body',
        'value',
      ]);
      if (content != null) files.push({ path, content });
    }
  } else if (raw && typeof raw === 'object') {
    for (const [rawPath, entry] of Object.entries(asMap(raw))) {
      const path = rawPath.trim();
      if (typeof entry === 'string') {
        files.push({ path, content: entry });
        continue;
      }
      const file = asMap(entry);
      const content = firstPackageString(file, [
        'content',
        'source',
        'code',
        'text',
        'body',
        'value',
      ]);
      if (content != null) files.push({ path, content });
    }
  }
  if (files.length === 0) return null;
  const baseName = normalizeRequestlyPackageId(packageName);
  const exact = files.find((file) => {
    const segments = file.path.split(/[/\\]/).filter(Boolean);
    const fileName = (segments[segments.length - 1] ?? '').toLowerCase();
    return (
      fileName === `${baseName.toLowerCase()}.js` ||
      fileName === `${baseName.toLowerCase()}.cjs` ||
      fileName === `${baseName.toLowerCase()}.mjs`
    );
  });
  if (exact) return exact.content;
  const js = files.find((file) => /\.(?:c|m)?js$/i.test(file.path));
  if (js) return js.content;
  return files[0].content;
}

function packageContentFromEntry(entry: Record<string, any>, name: string): string | null {
  const direct = firstPackageString(entry, [
    'content',
    'code',
    'source',
    'script',
    'body',
    'text',
    'js',
    'value',
  ]);
  if (direct != null) return direct;
  const data = asMap(entry['data']);
  if (Object.keys(data).length > 0) {
    const nested = firstPackageString(data, [
      'content',
      'code',
      'source',
      'script',
      'body',
      'text',
      'js',
      'value',
    ]);
    if (nested != null) return nested;
    if (data['files'] != null) {
      const fromDataFiles = packageContentFromFiles(data['files'], name);
      if (fromDataFiles != null) return fromDataFiles;
    }
  }
  if (entry['files'] != null) {
    const fromFiles = packageContentFromFiles(entry['files'], name);
    if (fromFiles != null) return fromFiles;
  }
  return null;
}

function parseRequestlyPackages(raw: unknown, warnings: string[]): RequestlyPackageRecord[] {
  if (raw == null) return [];
  const entries: { entry: unknown; fallbackName: string }[] = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) entries.push({ entry, fallbackName: '' });
  } else if (typeof raw === 'object') {
    for (const [key, entry] of Object.entries(asMap(raw))) {
      entries.push({ entry, fallbackName: key });
    }
  } else {
    warnings.push('Skipped malformed Requestly packages.');
    return [];
  }
  let sourceEntries = entries;
  if (sourceEntries.length > MAX_PACKAGES) {
    warnings.push(
      `Requestly export contained ${sourceEntries.length} packages; only the first ${MAX_PACKAGES} were imported.`,
    );
    sourceEntries = sourceEntries.slice(0, MAX_PACKAGES);
  }
  const packages: RequestlyPackageRecord[] = [];
  const seen = new Set<string>();
  let totalChars = 0;
  for (const { entry, fallbackName } of sourceEntries) {
    let name = fallbackName.trim();
    let content: string | null = null;
    let id = '';
    if (typeof entry === 'string') {
      content = entry;
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const map = asMap(entry);
      const metadata = asMap(map['metadata']);
      name = stringify(
        map['name'] ?? map['packageName'] ?? metadata['name'] ?? name,
      ).trim();
      id = stringify(map['id'] ?? metadata['id']).trim();
      content = packageContentFromEntry(map, name);
    } else {
      warnings.push('Skipped a malformed Requestly package entry.');
      continue;
    }
    if (!name) {
      warnings.push('Skipped a Requestly package without a name.');
      continue;
    }
    if (!validRequestlyPackageName(name)) {
      warnings.push(
        `Skipped Requestly custom package "${name}": package names must be 1-100 characters without path separators or control characters.`,
      );
      continue;
    }
    if (content == null) {
      warnings.push(
        `Skipped Requestly custom package "${name}": no JavaScript module source was found.`,
      );
      continue;
    }
    const key = normalizeRequestlyPackageId(name);
    if (seen.has(key)) {
      warnings.push(`Skipped duplicate Requestly custom package "${name}".`);
      continue;
    }
    if (content.length > MAX_PACKAGE_SOURCE_CHARS) {
      warnings.push(
        `Skipped Requestly custom package "${name}": source exceeds the ${Math.round(MAX_PACKAGE_SOURCE_CHARS / 1024)} KiB import limit.`,
      );
      continue;
    }
    if (totalChars + content.length > MAX_TOTAL_PACKAGE_SOURCE_CHARS) {
      warnings.push(
        `Skipped Requestly custom package "${name}": total package source exceeds the ${Math.round(MAX_TOTAL_PACKAGE_SOURCE_CHARS / (1024 * 1024))} MiB import limit.`,
      );
      continue;
    }
    seen.add(key);
    totalChars += content.length;
    packages.push({ ...(id ? { id } : {}), name, content });
  }
  return packages;
}

function requestlyPackageRequires(source: string): string[] {
  return extractRequestlyRequireSpecifiers(source);
}

function buildRequestlyPackageRuntime(
  keys: string[],
  packageMap: Map<string, RequestlyPackageRecord>,
): string {
  const modules = keys
    .map((key) => {
      const pkg = packageMap.get(key);
      if (!pkg) return '';
      return `    ${JSON.stringify(key)}: function (module, exports, require) {\n${pkg.content}\n    }`;
    })
    .filter(Boolean)
    .join(',\n');
  const names = keys
    .map((key) => {
      const pkg = packageMap.get(key);
      if (!pkg) return '';
      return `    ${JSON.stringify(key)}: ${JSON.stringify(pkg.name.replace(/\.(?:c|m)?js$/i, ''))}`;
    })
    .filter(Boolean)
    .join(',\n');
  return [
    REQUESTLY_PACKAGE_PRELUDE_MARKER,
    '// Inlined from Requestly custom packages so require() works inside HTK API scripts.',
    'const __htkHostRequire = typeof require === "function" ? require : null;',
    'const __htkRequestlyRequire = (() => {',
    '  const __modules = {',
    modules,
    '  };',
    '  const __names = {',
    names,
    '  };',
    '  const __cache = {};',
    '  const __normalize = (id) => {',
    '    const parts = [];',
    '    for (const segment of String(id || "").trim().replace(/\\\\/g, "/").split("/")) {',
    '      if (!segment || segment === ".") continue;',
    '      if (segment === "..") { parts.pop(); continue; }',
    '      parts.push(segment);',
    '    }',
    '    return parts.join("/").replace(/\\.(?:c|m)?js$/i, "");',
    '  };',
    '  const __load = (id) => {',
    '    const key = __normalize(id);',
    '    if (!Object.prototype.hasOwnProperty.call(__modules, key)) {',
    '      if (__htkHostRequire) return __htkHostRequire(id);',
    '      throw new Error("Cannot find package \'" + id + "\'");',
    '    }',
    '    if (Object.prototype.hasOwnProperty.call(__cache, key)) return __cache[key].exports;',
    '    const module = { id: __names[key] || key, exports: {} };',
    '    __cache[key] = module;',
    '    try {',
    '      __modules[key].call(module.exports, module, module.exports, __load);',
    '    } catch (error) {',
    '      delete __cache[key];',
    '      throw error;',
    '    }',
    '    return module.exports;',
    '  };',
    '  return __load;',
    '})();',
    'try { require = __htkRequestlyRequire; } catch (__htkRequireBindError) {}',
  ].join('\n');
}

function requestlyExternalRequireWarning(
  subject: string,
  rawId: string,
  verb = 'calls require',
  resolutionMap?: Map<string, RequestlyResolvedPackage>,
): string | null {
  const resolutionEntry = resolutionMap?.get(rawId);
  if (resolutionEntry?.status === 'bundled' || resolutionEntry?.status === 'shim') return null;
  const info = classifyRequiredModule(rawId);
  if (info.kind === 'builtin' || info.kind === 'package') return null;
  const subjectAction =
    verb === 'requires' ? `${subject} requires "${rawId}"` : `${subject} calls require("${rawId}")`;
  if (resolutionEntry?.status === 'blocked' || info.kind === 'blocked') {
    return `${subjectAction}, which is blocked in HTK API scripts (${resolutionEntry?.reason ?? info.reason}).`;
  }
  if (resolutionEntry && (resolutionEntry.status === 'error' || resolutionEntry.status === 'missing')) {
    return `${subjectAction}, which is not available in HTK API scripts (${resolutionEntry.reason ?? info.reason}).`;
  }
  return `${subjectAction}, which is not available in HTK API scripts (${info.reason}${info.hint ? `; ${info.hint}` : ''}).`;
}

function applyRequestlyPackagesToScript(
  source: string,
  label: string,
  packageMap: Map<string, RequestlyPackageRecord>,
  warnings: string[],
  warningKeys: Set<string>,
  usedPackages: Set<string>,
  resolutionMap?: Map<string, RequestlyResolvedPackage>,
): string {
  if (!source.trim()) return source;
  const scriptUsed = new Set<string>();
  const unresolved = new Set<string>();
  REQUESTLY_PACKAGE_REQUIRE_CALL.lastIndex = 0;
  const rewritten = source.replace(
    REQUESTLY_PACKAGE_REQUIRE_CALL,
    (match, lead: string, _quote: string, quoted: string | undefined, template: string | undefined) => {
      const rawId = (quoted ?? template ?? '').trim();
      if (!rawId) return match;
      const key = normalizeRequestlyPackageId(rawId);
      if (!packageMap.has(key)) {
        unresolved.add(rawId);
        return match;
      }
      scriptUsed.add(key);
      usedPackages.add(key);
      return `${lead}__htkRequestlyRequire(${JSON.stringify(key)})`;
    },
  );
  for (const rawId of unresolved) {
    const message = requestlyExternalRequireWarning(
      `Requestly script (${label})`,
      rawId,
      'calls require',
      resolutionMap,
    );
    if (message && !warningKeys.has(message)) {
      warningKeys.add(message);
      warnings.push(message);
    }
  }
  if (scriptUsed.size === 0) return source;
  const ordered: string[] = [];
  const seen = new Set<string>();
  const queue = [...scriptUsed];
  while (queue.length > 0) {
    const key = queue.shift()!;
    if (seen.has(key)) continue;
    seen.add(key);
    const pkg = packageMap.get(key);
    if (!pkg) continue;
    ordered.push(key);
    for (const rawDep of requestlyPackageRequires(pkg.content)) {
      const depKey = normalizeRequestlyPackageId(rawDep);
      if (packageMap.has(depKey)) {
        if (!seen.has(depKey)) queue.push(depKey);
      } else {
        const message = requestlyExternalRequireWarning(
          `Requestly custom package "${pkg.name}"`,
          rawDep,
          'requires',
          resolutionMap,
        );
        if (message && !warningKeys.has(message)) {
          warningKeys.add(message);
          warnings.push(message);
        }
      }
    }
  }
  return `${buildRequestlyPackageRuntime(ordered, packageMap)}\n\n${rewritten}`;
}

function applyRequestlyPackagesToScripts(
  scripts: ApiScriptsModel,
  label: string,
  packageMap: Map<string, RequestlyPackageRecord>,
  warnings: string[],
  warningKeys: Set<string>,
  usedPackages: Set<string>,
  resolutionMap?: Map<string, RequestlyResolvedPackage>,
): ApiScriptsModel {
  return {
    preRequest: applyRequestlyPackagesToScript(
      scripts.preRequest,
      `${label} pre-request script`,
      packageMap,
      warnings,
      warningKeys,
      usedPackages,
      resolutionMap,
    ),
    postResponse: applyRequestlyPackagesToScript(
      scripts.postResponse,
      `${label} post-response script`,
      packageMap,
      warnings,
      warningKeys,
      usedPackages,
      resolutionMap,
    ),
  };
}

function applyRequestlyPackagesToItems(
  items: ApiItemModel[],
  collectionName: string,
  packageMap: Map<string, RequestlyPackageRecord>,
  warnings: string[],
  warningKeys: Set<string>,
  usedPackages: Set<string>,
  resolutionMap?: Map<string, RequestlyResolvedPackage>,
): void {
  for (const item of items) {
    if (item.kind === 'folder') {
      item.scripts = applyRequestlyPackagesToScripts(
        item.scripts,
        `folder "${item.name}" in "${collectionName}"`,
        packageMap,
        warnings,
        warningKeys,
        usedPackages,
        resolutionMap,
      );
      applyRequestlyPackagesToItems(
        item.items,
        collectionName,
        packageMap,
        warnings,
        warningKeys,
        usedPackages,
        resolutionMap,
      );
    } else {
      item.scripts = applyRequestlyPackagesToScripts(
        item.scripts,
        `request "${item.name}" in "${collectionName}"`,
        packageMap,
        warnings,
        warningKeys,
        usedPackages,
        resolutionMap,
      );
    }
  }
}

function collectRequestlyScriptTexts(collection: CollectionModel): string[] {
  const texts: string[] = [];
  const pushScripts = (scripts: ApiScriptsModel) => {
    if (scripts.preRequest) texts.push(scripts.preRequest);
    if (scripts.postResponse) texts.push(scripts.postResponse);
  };
  pushScripts(collection.scripts);
  const walk = (items: ApiItemModel[]) => {
    for (const item of items) {
      pushScripts(item.scripts);
      if (item.kind === 'folder') walk(item.items);
    }
  };
  walk(collection.items);
  return texts;
}

function collectRequestlyNpmSpecifiers(
  packages: RequestlyPackageRecord[],
  collections: CollectionModel[],
  packageMap: Map<string, RequestlyPackageRecord>,
): string[] {
  const sources: string[] = [];
  for (const pkg of packages) sources.push(pkg.content);
  for (const collection of collections) sources.push(...collectRequestlyScriptTexts(collection));
  const result: string[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    for (const rawId of extractRequestlyRequireSpecifiers(source)) {
      const trimmed = rawId.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      if (isRequestlyRelativeSpecifier(trimmed) || isRequestlyBuiltin(trimmed)) continue;
      if (packageMap.has(normalizeRequestlyPackageId(trimmed))) continue;
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

export function importRequestly(
  document: string,
  options?: RequestlyImportOptions,
): RequestlyImportResult {
  const normalized = document.replace(/^\uFEFF/, '');
  if (!normalized.trim()) throw new Error('The Requestly export is empty.');
  let decoded: unknown;
  try {
    decoded = JSON.parse(normalized);
  } catch (error) {
    throw new Error(
      `Requestly export is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new Error('Requestly export must be a JSON object.');
  }
  const root = asMap(decoded);
  const warnings: string[] = [];
  const hasMeta = Object.prototype.hasOwnProperty.call(root, 'meta');
  const metaRaw = root['meta'];
  const schemaText = typeof root['schema_version'] === 'string' ? root['schema_version'].trim() : '';
  let legacy: boolean;
  if (hasMeta) {
    if (!metaRaw || typeof metaRaw !== 'object' || Array.isArray(metaRaw)) {
      throw new Error('Requestly export has an invalid "meta" block.');
    }
    const version = asMap(metaRaw)['version'];
    if (typeof version === 'number' && version === 1) legacy = false;
    else if (typeof version === 'string') {
      const text = version.trim();
      if (text === '1.1.0' || text === '1') legacy = false;
      else if (text === '1.0.0') legacy = true;
      else {
        throw new Error(
          `Unsupported Requestly export version "${text}". Only 1.1.0 and 1.0.0 exports are supported.`,
        );
      }
    } else {
      throw new Error(
        `Unsupported Requestly export version "${version ?? ''}". Only 1.1.0 and 1.0.0 exports are supported.`,
      );
    }
  } else {
    if (schemaText && schemaText !== '1.0.0') {
      throw new Error(
        `Unsupported Requestly export version "${schemaText}". Only 1.1.0 and 1.0.0 exports are supported.`,
      );
    }
    if (schemaText !== '1.0.0') {
      throw new Error(
        'Document is not a Requestly export (missing meta or schema_version "1.0.0").',
      );
    }
    legacy = true;
  }
  const rawRecords = root['records'];
  if (!Array.isArray(rawRecords)) {
    throw new Error('Requestly export is missing a records list.');
  }
  if (rawRecords.length === 0) {
    const hasObjectOrArrayEntries = (raw: unknown): boolean =>
      Array.isArray(raw)
        ? raw.length > 0
        : raw != null &&
          typeof raw === 'object' &&
          Object.keys(asMap(raw)).length > 0;
    const hasEnvironmentEntries = hasObjectOrArrayEntries(root['environments']);
    const hasPackageEntries = hasObjectOrArrayEntries(root['packages']);
    if (!hasEnvironmentEntries && !hasPackageEntries) {
      throw new Error('The Requestly export contains no records to import.');
    }
  }
  let sourceRecords = rawRecords;
  if (rawRecords.length > MAX_RECORDS) {
    warnings.push(
      `Requestly export was truncated to the first ${MAX_RECORDS} records.`,
    );
    sourceRecords = rawRecords.slice(0, MAX_RECORDS);
  }
  const records: Record<string, any>[] = [];
  let malformedRecords = 0;
  for (const raw of sourceRecords) {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) records.push(asMap(raw));
    else malformedRecords++;
  }
  const byId: Record<string, Record<string, any>> = {};
  for (const record of records) {
    const id = stringify(record['id']).trim();
    if (id && !byId[id]) byId[id] = record;
  }
  const activeRecords = records.filter((record) => !isDeleted(record, byId));
  const environments: ApiEnvironmentModel[] = [];
  const rawEnvironments = root['environments'];
  if (Array.isArray(rawEnvironments)) {
    rawEnvironments.forEach((rawEnvironment, index) => {
      const parsed = parseRequestlyEnvironment(
        rawEnvironment,
        `Requestly environment ${index + 1}`,
        warnings,
      );
      if (parsed) environments.push(parsed);
    });
  } else if (rawEnvironments && typeof rawEnvironments === 'object') {
    let index = 0;
    for (const [rawKey, rawEnvironment] of Object.entries(asMap(rawEnvironments))) {
      index++;
      const parsed = parseRequestlyEnvironment(
        rawEnvironment,
        `Requestly environment ${index}`,
        warnings,
        rawKey,
      );
      if (parsed) environments.push(parsed);
    }
  } else if (rawEnvironments != null) {
    warnings.push('Skipped malformed Requestly environments.');
  }
  const packages = parseRequestlyPackages(root['packages'], warnings);
  const packageMap = new Map<string, RequestlyPackageRecord>();
  for (const pkg of packages) {
    packageMap.set(normalizeRequestlyPackageId(pkg.name), pkg);
  }
  let exampleCount = 0;
  const nodesByKey: Record<string, CollectionNode> = {};
  const orderedNodes: CollectionNode[] = [];
  const nodeByRecord = new Map<Record<string, any>, CollectionNode>();
  let anonymousCollections = 0;
  for (const record of activeRecords) {
    const type = stringify(record['type']).trim().toLowerCase();
    if (type === 'example' || type === 'example_api') {
      exampleCount++;
      continue;
    }
    if (type !== 'collection') continue;
    const id = stringify(record['id']).trim();
    let key = id || `__requestly_collection_${anonymousCollections++}`;
    if (id && nodesByKey[key]) {
      key = `${id}__requestly_dup_${anonymousCollections++}`;
    }
    const node = new CollectionNode(key, id, stringify(record['name']).trim(), record);
    nodesByKey[key] = node;
    orderedNodes.push(node);
    nodeByRecord.set(record, node);
  }
  for (const node of orderedNodes) {
    const record = node.record;
    let candidate: string | null = null;
    if (legacy) {
      const collectionId = stringify(record['collectionId']).trim();
      const parentId = stringify(record['parentId']).trim();
      if (collectionId && nodesByKey[collectionId]) candidate = collectionId;
      else if (parentId && nodesByKey[parentId]) candidate = parentId;
    } else {
      const parentId = stringify(record['parentId']).trim();
      if (parentId && nodesByKey[parentId]) candidate = parentId;
    }
    if (candidate) node.parentKey = candidate;
  }
  for (const node of orderedNodes) {
    let guard = 0;
    while (guard <= orderedNodes.length) {
      const path: string[] = [];
      const positions: Record<string, number> = {};
      let currentKey = node.key;
      let repeated: string | null = null;
      while (true) {
        if (positions[currentKey] != null) {
          repeated = currentKey;
          break;
        }
        positions[currentKey] = path.length;
        path.push(currentKey);
        const parent = nodesByKey[currentKey]?.parentKey ?? null;
        if (parent == null) break;
        currentKey = parent;
      }
      if (!repeated) break;
      const start = positions[repeated];
      const detachNode = nodesByKey[path[start]];
      if (!detachNode) break;
      detachNode.parentKey = null;
      const displayName = detachNode.name || 'Untitled collection';
      warnings.push(`Moved cyclic Requestly collection "${displayName}" to the root.`);
      guard++;
    }
  }
  const unsupportedTypes: Record<string, number> = {};
  let acceptedRequests = 0;
  let truncatedRequests = false;
  const orphanRequests: RequestModel[] = [];
  const targetForRecord = (record: Record<string, any>): string | null => {
    if (legacy) {
      const collectionId = stringify(record['collectionId']).trim();
      if (collectionId && nodesByKey[collectionId]) return collectionId;
    }
    const parentId = stringify(record['parentId']).trim();
    return parentId && nodesByKey[parentId] ? parentId : null;
  };
  for (const record of activeRecords) {
    const recordType = stringify(record['type']).trim().toLowerCase();
    if (recordType === 'example' || recordType === 'example_api') continue;
    if (recordType === 'environment') {
      const parsed = parseRequestlyEnvironment(
        {
          ...record,
          ...asMap(record['data']),
        },
        `Requestly environment ${environments.length + 1}`,
        warnings,
      );
      if (parsed) environments.push(parsed);
      continue;
    }
    if (recordType === 'collection') {
      const node = nodeByRecord.get(record);
      if (node && node.parentKey) {
        nodesByKey[node.parentKey]?.children.push(node.key);
      }
      continue;
    }
    if (recordType !== 'api') {
      malformedRecords++;
      continue;
    }
    const dataRaw = record['data'];
    if (!dataRaw || typeof dataRaw !== 'object' || Array.isArray(dataRaw)) {
      malformedRecords++;
      continue;
    }
    const data = asMap(dataRaw);
    const dataTypeRaw = stringify(data['type']).trim();
    const dataType = dataTypeRaw.toLowerCase();
    const isHttp = dataType === 'http' || (legacy && !dataType);
    const isGraphql = dataType === 'graphql';
    const isWebsocket = dataType === 'websocket';
    const isSocketio =
      dataType === 'socketio' || dataType === 'socket.io' || dataType === 'socket_io';
    const isMqtt = dataType === 'mqtt';
    if (!isHttp && !isGraphql && !isWebsocket && !isSocketio && !isMqtt) {
      if (!dataType) malformedRecords++;
      else {
        const label = unsupportedTypeLabel(dataType);
        unsupportedTypes[label] = (unsupportedTypes[label] ?? 0) + 1;
      }
      continue;
    }
    if (acceptedRequests >= MAX_REQUESTS) {
      truncatedRequests = true;
      continue;
    }
    try {
      const request = isSocketio
        ? parseSocketIoApi(record, data, legacy, warnings)
        : isMqtt
          ? parseMqttApi(record, data, legacy, warnings)
          : isWebsocket
            ? parseWebsocketApi(record, data, legacy, warnings)
            : isGraphql
              ? parseGraphqlApi(record, data, legacy, warnings)
              : parseHttpApi(record, data, legacy, warnings);
      acceptedRequests++;
      const targetKey = targetForRecord(record);
      if (targetKey) nodesByKey[targetKey].children.push(request);
      else orphanRequests.push(request);
    } catch {
      malformedRecords++;
    }
  }
  const buildItems = (nodeKey: string, visiting = new Set<string>()): ApiItemModel[] => {
    const node = nodesByKey[nodeKey];
    if (!node) return [];
    const items: ApiItemModel[] = [];
    for (const child of node.children) {
      if (typeof child === 'string') {
        const folder = nodesByKey[child];
        if (!folder || visiting.has(child)) continue;
        visiting.add(child);
        items.push({
          kind: 'folder',
          id: folder.id || `fld_${child}`,
          name: folder.name || 'Untitled folder',
          scripts: readRequestlyScripts(asMap(folder.record['data']), folder.record),
          items: buildItems(child, visiting),
          raw: { type: 'folder' },
        });
        visiting.delete(child);
      } else {
        items.push(child);
      }
    }
    return items;
  };
  const collections: CollectionModel[] = [];
  for (const node of orderedNodes) {
    if (node.parentKey != null) continue;
    const data = asMap(node.record['data']);
    collections.push(
      makeImportedCollection(
        node.name || 'Untitled collection',
        buildItems(node.key),
        {
          ...(node.id ? { id: node.id } : {}),
          auth: parseRequestlyAuth(data['auth'], warnings),
          variables: collectionVariables(data['variables']),
          scripts: readRequestlyScripts(data, node.record),
        },
      ),
    );
  }
  const fallback =
    (options?.fallbackName ?? '').trim() || DEFAULT_REQUESTLY_COLLECTION_NAME;
  if (orphanRequests.length) {
    const count = orphanRequests.length;
    warnings.push(
      `${count} Requestly ${count === 1 ? 'request had' : 'requests had'} no collection parent and ${count === 1 ? 'was' : 'were'} placed in "${fallback}".`,
    );
    collections.push(
      makeImportedCollection(fallback, orphanRequests, {
        auth: makeAuth({ type: 'inherit' }),
      }),
    );
  }
  if (packages.length > 0) {
    const packageSnapshot = packages.map((pkg) => ({
      ...(pkg.id ? { id: pkg.id } : {}),
      name: pkg.name,
      content: pkg.content,
    }));
    for (const collection of collections) {
      collection.raw = {
        ...collection.raw,
        _requestly_packages: packageSnapshot,
      };
    }
  }
  let packageResolution: RequestlyPackageResolution | undefined;
  if (options?.packageResolution) {
    try {
      packageResolution =
        typeof options.packageResolution === 'function'
          ? options.packageResolution(
              collectRequestlyNpmSpecifiers(packages, collections, packageMap),
            )
          : options.packageResolution;
    } catch (error) {
      warnings.push(
        `Requestly npm package resolution failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const resolutionMap = packageResolution
    ? new Map(packageResolution.resolved.map((entry) => [entry.specifier, entry]))
    : undefined;

  const usedPackages = new Set<string>();
  const packageWarningKeys = new Set<string>();
  for (const collection of collections) {
    collection.scripts = applyRequestlyPackagesToScripts(
      collection.scripts,
      `collection "${collection.name}"`,
      packageMap,
      warnings,
      packageWarningKeys,
      usedPackages,
      resolutionMap,
    );
    applyRequestlyPackagesToItems(
      collection.items,
      collection.name,
      packageMap,
      warnings,
      packageWarningKeys,
      usedPackages,
      resolutionMap,
    );
  }
  if (packageResolution) {
    const seenWarnings = new Set(warnings);
    for (const warning of packageResolution.warnings) {
      if (!warning || seenWarnings.has(warning)) continue;
      const topLevelFailure = packageResolution.resolved.find(
        (entry) =>
          (entry.status === 'missing' || entry.status === 'error') &&
          warning.startsWith('Requestly package "') &&
          warning.includes(`"${entry.specifier}"`),
      );
      if (
        topLevelFailure &&
        warnings.some(
          (existing) =>
            existing.includes(`require("${topLevelFailure.specifier}")`) ||
            existing.includes(`requires "${topLevelFailure.specifier}"`),
        )
      ) {
        continue;
      }
      seenWarnings.add(warning);
      warnings.push(warning);
    }
  }
  for (const pkg of packages) {
    const key = normalizeRequestlyPackageId(pkg.name);
    if (usedPackages.has(key)) continue;
    warnings.push(
      `Requestly custom package "${pkg.name}" was not required by any imported script; HTK has no standalone package library, so its source was preserved only in collection metadata and is not re-exported to Requestly.`,
    );
  }
  if (collections.length === 0 && environments.length === 0 && packages.length > 0) {
    const packageOnly = makeImportedCollection(
      (options?.fallbackName ?? '').trim() || 'Imported Requestly packages',
      [],
      { auth: makeAuth({ type: 'inherit' }) },
    );
    packageOnly.raw = {
      ...packageOnly.raw,
      _requestly_packages: packages.map((pkg) => ({
        ...(pkg.id ? { id: pkg.id } : {}),
        name: pkg.name,
        content: pkg.content,
      })),
    };
    collections.push(packageOnly);
  }
  if (exampleCount) {
    warnings.push(`${exampleCount} saved Requestly examples were skipped.`);
  }
  for (const [label, count] of Object.entries(unsupportedTypes)) {
    warnings.push(
      `${count} Requestly ${label} ${count === 1 ? 'request was' : 'requests were'} skipped: only HTTP, GraphQL, WebSocket, Socket.IO and MQTT requests are supported.`,
    );
  }
  if (malformedRecords) {
    warnings.push(
      `Skipped ${malformedRecords} malformed Requestly ${malformedRecords === 1 ? 'record' : 'records'}.`,
    );
  }
  if (truncatedRequests) {
    warnings.push(
      `Requestly export was truncated to the first ${MAX_REQUESTS} requests.`,
    );
  }
  let requestCount = 0;
  const countItems = (items: ApiItemModel[]) => {
    for (const item of items) {
      if (item.kind === 'folder') countItems(item.items);
      else requestCount++;
    }
  };
  for (const collection of collections) countItems(collection.items);
  const hasPackageOnlyCollection =
    collections.length > 0 && requestCount === 0 && packages.length > 0;
  if (
    (collections.length === 0 || requestCount === 0) &&
    environments.length === 0 &&
    !hasPackageOnlyCollection
  ) {
    throw new Error(
      'The Requestly export contains no importable HTTP, GraphQL, WebSocket, Socket.IO or MQTT requests, environments or custom packages.',
    );
  }
  return {
    collections: collections.map((collection) =>
      applyImportedCollectionScriptTrust(collection, options?.trustScripts === true),
    ),
    environments,
    warnings,
    requestCount,
    ...(packageResolution ? { packageResolution } : {}),
  };
}

function requestlyAuth(auth: ApiAuthModel, warnings: string[]): Record<string, unknown> {
  switch (auth.type) {
    case 'none':
      return { type: 'no_auth' };
    case 'inherit':
    case 'session':
      return { type: 'inherit' };
    case 'bearer':
      return { type: 'bearer_token', token: auth.token, headerPrefix: 'Bearer' };
    case 'basic':
      return { type: 'basic_auth', username: auth.username, password: auth.password };
    case 'apikey':
      return {
        type: 'api_key',
        key: auth.apiKeyName,
        value: auth.apiKeyValue,
        addTo: auth.apiKeyInHeader ? 'HEADER' : 'QUERY',
      };
    default:
      warnings.push(
        `Requestly export does not preserve ${auth.type} auth; exported as inherited auth.`,
      );
      return { type: 'inherit' };
  }
}

function requestlyScripts(scripts: ApiScriptsModel): Record<string, unknown> | null {
  if (!scripts.preRequest && !scripts.postResponse) return null;
  return {
    preRequest: scripts.preRequest,
    postResponse: scripts.postResponse,
  };
}

function encodeRequestlyBody(body: RequestBodyModel, warnings: string[]): Record<string, unknown> | null {
  if (body.mode === 'none') return null;
  if (body.mode === 'graphql') return null;
  if (body.mode === 'socketio' || body.mode === 'mqtt') return null;
  if (body.mode === 'multipart') {
    return {
      contentType: 'multipart/form-data',
      formData: body.multipart
        .filter((field) => field.name)
        .map((field) => ({
          key: field.name,
          value: field.isFile ? field.path : field.value,
          isEnabled: field.enabled,
        })),
    };
  }
  if (body.mode === 'base64') {
    return { contentType: 'binary', binary: body.base64 };
  }
  if (body.mode === 'json') {
    return { contentType: 'application/json', raw: body.text };
  }
  if (body.mode === 'raw') {
    return {
      contentType: 'text/plain',
      raw: body.text,
      options: { raw: { language: body.rawType } },
    };
  }
  if (body.mode === 'websocket') {
    return { raw: body.text, base64: body.base64 };
  }
  warnings.push(`Requestly export skipped an unsupported ${body.mode} body.`);
  return null;
}

function encodeRequestlyRequest(
  request: RequestModel,
  warnings: string[],
): Record<string, unknown> {
  const headers = request.headers.map((header) => ({
    key: header.key,
    value: header.value,
    isEnabled: header.enabled,
  }));
  const queryParams = request.params.map((param) => ({
    key: param.key,
    value: param.value,
    isEnabled: param.enabled,
  }));
  const scripts = requestlyScripts(request.scripts);
  if (request.body.mode === 'socketio') {
    const body = request.body;
    return {
      type: 'socketio',
      request: {
        url: request.url,
        method: request.method || 'GET',
        headers,
        queryParams,
        version: body.socketioVersion,
        transport: body.socketioTransport,
        reconnect: body.socketioReconnect,
        reconnectMaxAttempts: body.socketioReconnectMaxAttempts,
        namespaces: body.socketioNamespaces
          .split(/[,\n]+/)
          .map((entry) => entry.trim())
          .filter(Boolean),
        authPayload: body.socketioAuth,
        eventNamespace: body.socketioEventNamespace,
        eventName: body.socketioEventName,
        eventArgs: body.socketioEventArgs,
        events: body.socketioEvents.map((event) => ({
          id: event.id,
          name: event.name,
          event: event.event,
          args: event.args,
          namespace: event.namespace,
          ack: event.ack,
        })),
        timeoutMs: request.settings.timeoutMs,
        verifyTls: request.settings.verifyTls,
      },
      auth: requestlyAuth(request.auth, warnings),
      ...(scripts ? { scripts } : {}),
    };
  }
  if (request.body.mode === 'mqtt') {
    const body = request.body;
    return {
      type: 'mqtt',
      request: {
        url: request.url,
        method: request.method || 'GET',
        headers,
        queryParams,
        clientId: body.mqttClientId,
        username: body.mqttUsername,
        password: body.mqttPassword,
        authenticationMethod: body.mqttAuthenticationMethod,
        authenticationData: body.mqttAuthenticationData,
        keepalive: body.mqttKeepalive,
        protocolVersion: body.mqttProtocolVersion,
        cleanSession: body.mqttCleanSession,
        sessionExpiryInterval: body.mqttSessionExpiryInterval,
        receiveMaximum: body.mqttReceiveMaximum,
        maximumPacketSize: body.mqttMaximumPacketSize,
        topicAliasMaximum: body.mqttTopicAliasMaximum,
        will: {
          enabled: body.mqttWillEnabled,
          topic: body.mqttWillTopic,
          payload: body.mqttWillPayload,
          payloadEncoding: body.mqttWillPayloadEncoding,
          qos: body.mqttWillQos,
          retain: body.mqttWillRetain,
          delayInterval: body.mqttWillDelayInterval,
          messageExpiryInterval: body.mqttWillMessageExpiryInterval,
          contentType: body.mqttWillContentType,
          responseTopic: body.mqttWillResponseTopic,
          correlationData: body.mqttWillCorrelationData,
          userProperties: body.mqttWillUserProperties.map(keyValueToRaw),
        },
        subscriptions: body.mqttSubscriptions.map((subscription) => ({
          id: subscription.id,
          topic: subscription.topic,
          qos: subscription.qos,
          isEnabled: subscription.enabled,
        })),
        messages: body.mqttMessages.map((message) => ({
          id: message.id,
          name: message.name,
          topic: message.topic,
          payload: message.payload,
          payloadEncoding: message.payloadEncoding,
          qos: message.qos,
          retain: message.retain,
        })),
        publish: {
          topic: body.mqttPublishTopic,
          payload: body.mqttPublishPayload,
          payloadEncoding: body.mqttPublishPayloadEncoding,
          qos: body.mqttPublishQos,
          retain: body.mqttPublishRetain,
          contentType: body.mqttPublishContentType,
          responseTopic: body.mqttPublishResponseTopic,
          correlationData: body.mqttPublishCorrelationData,
          messageExpiryInterval: body.mqttPublishMessageExpiryInterval,
          topicAlias: body.mqttPublishTopicAlias,
          payloadFormatIndicator: body.mqttPublishPayloadFormatIndicator,
          userProperties: body.mqttPublishUserProperties.map(keyValueToRaw),
        },
        timeoutMs: request.settings.timeoutMs,
        verifyTls: request.settings.verifyTls,
      },
      auth: requestlyAuth(request.auth, warnings),
      ...(scripts ? { scripts } : {}),
    };
  }
  if (request.body.mode === 'websocket') {
    const body = request.body;
    return {
      type: 'websocket',
      request: {
        url: request.url,
        method: request.method || 'GET',
        headers,
        queryParams,
        subprotocols: parseWebSocketSubprotocols(body.websocketSubprotocols),
        body: { raw: body.text, base64: body.base64 },
        messages: body.websocketMessages.map((message) => ({
          id: message.id,
          name: message.name,
          kind: message.kind,
          payload: message.payload,
        })),
      },
      auth: requestlyAuth(request.auth, warnings),
      ...(scripts ? { scripts } : {}),
    };
  }
  if (request.body.mode === 'graphql') {
    return {
      type: 'graphql',
      request: {
        url: request.url,
        method: request.method || 'POST',
        headers,
        queryParams,
        query: request.body.text,
        variables: request.body.graphqlVariables,
        ...(request.body.operationName
          ? { operationName: request.body.operationName }
          : {}),
        ...(request.graphqlSchemaUrl
          ? { schemaSource: { kind: 'url', documentUrl: request.graphqlSchemaUrl } }
          : {}),
      },
      auth: requestlyAuth(request.auth, warnings),
      ...(scripts ? { scripts } : {}),
    };
  }
  const body = encodeRequestlyBody(request.body, warnings);
  return {
    type: 'http',
    request: {
      url: request.url,
      method: request.method,
      headers,
      queryParams,
      ...(body ? { body } : {}),
    },
    auth: requestlyAuth(request.auth, warnings),
    ...(scripts ? { scripts } : {}),
  };
}

export function encodeRequestlyCollection(
  collection: CollectionModel,
  warnings: string[] = [],
): string {
  const rootId = collection.docId || stringify(collection.raw.id) || 'collection_root';
  const records: Record<string, unknown>[] = [];
  const variables: Record<string, unknown> = {};
  for (const variable of collection.variables) {
    if (!variable.key.trim()) continue;
    variables[variable.key] = {
      ...(variable.id ? { id: variable.id } : {}),
      syncValue: variable.value,
      localValue: variable.value,
      isEnabled: variable.enabled,
    };
  }
  const collectionScripts = requestlyScripts(collection.scripts);
  records.push({
    id: rootId,
    type: 'collection',
    name: collection.name,
    data: {
      ...(Object.keys(variables).length ? { variables } : {}),
      auth: requestlyAuth(collection.auth, warnings),
      ...(collectionScripts ? { scripts: collectionScripts } : {}),
    },
  });
  const walk = (items: ApiItemModel[], parentId: string) => {
    for (const item of items) {
      if (item.kind === 'folder') {
        const folderId = item.id || `folder_${records.length}`;
        const scripts = requestlyScripts(item.scripts);
        records.push({
          id: folderId,
          type: 'collection',
          parentId,
          name: item.name,
          data: {
            ...(scripts ? { scripts } : {}),
          },
        });
        walk(item.items, folderId);
      } else {
        records.push({
          id: item.id,
          type: 'api',
          parentId,
          name: item.name,
          data: encodeRequestlyRequest(item, warnings),
        });
      }
    }
  };
  walk(collection.items, rootId);
  return JSON.stringify(
    {
      meta: { version: '1.1.0' },
      records,
    },
    null,
    2,
  );
}
