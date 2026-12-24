import type { ApiCollectionDocument } from '@shared/contract';

export type KeyValue = { id?: string; key: string; value: string; enabled: boolean };

export type BodyMode = 'none' | 'raw' | 'json' | 'base64' | 'multipart' | 'graphql';

export interface RequestBodyModel {
  mode: BodyMode;
  text: string;
  base64: string;
  graphqlVariables: string;
  persistedQueryId: string;
  operationName: string;
}

export interface RequestSettingsModel {
  timeoutMs: number;
  followRedirects: boolean;
  maxRedirects: number;
  httpVersion: string;
  verifyTls: boolean;
  cookies: boolean;
  attachLocalCookieJar: boolean;
}

export interface ApiAuthModel {
  type: string;
  username: string;
  password: string;
  token: string;
  apiKeyName: string;
  apiKeyValue: string;
  apiKeyInHeader: boolean;
}

export interface RequestModel {
  kind: 'request';
  id: string;
  name: string;
  method: string;
  url: string;
  headers: KeyValue[];
  params: KeyValue[];
  body: RequestBodyModel;
  settings: RequestSettingsModel;
  auth: ApiAuthModel;
  variables: KeyValue[];
  raw: Record<string, any>;
}

export interface FolderModel {
  kind: 'folder';
  id: string;
  name: string;
  items: ApiItemModel[];
  raw: Record<string, any>;
}

export type ApiItemModel = RequestModel | FolderModel;

export interface CollectionModel {
  docId: string;
  name: string;
  updatedAtUnixMs: number;
  items: ApiItemModel[];
  variables: KeyValue[];
  auth: ApiAuthModel;
  raw: Record<string, any>;
}

type JsonMap = Record<string, any>;

function map(value: unknown): JsonMap {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonMap)
    : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function str(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function int(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function newId(prefix: string): string {
  const random =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
  return `${prefix}_${random}`;
}

export function parseKeyValues(value: unknown): KeyValue[] {
  return list(value)
    .map((entry) => map(entry))
    .filter((entry) => Object.keys(entry).length > 0)
    .map((entry) => ({
      id: typeof entry.id === 'string' ? entry.id : undefined,
      key: str(entry.key ?? entry.name),
      value: str(entry.value ?? entry.val),
      enabled: bool(entry.enabled, true) && !bool(entry.disabled, false),
    }));
}

export function parseAuth(rawValue: unknown): ApiAuthModel {
  const raw = map(rawValue);
  const type = str(raw.type, 'none').toLowerCase().replaceAll('_', '');
  return {
    type:
      type === 'apikey'
        ? 'apikey'
        : ['inherit', 'session', 'none', 'basic', 'bearer', 'apikey', 'oauth2', 'digest'].includes(type)
          ? type
          : 'none',
    username: str(raw.username),
    password: str(raw.password),
    token: str(raw.token),
    apiKeyName: str(raw.api_key_name),
    apiKeyValue: str(raw.api_key_value),
    apiKeyInHeader: str(raw.api_key_in, 'header').toLowerCase() !== 'query',
  };
}

export function parseBody(rawValue: unknown): RequestBodyModel {
  const raw = map(rawValue);
  const modeText = str(raw.mode, 'none').toLowerCase();
  const mode: BodyMode =
    modeText === 'raw' ||
    modeText === 'json' ||
    modeText === 'base64' ||
    modeText === 'multipart' ||
    modeText === 'graphql'
      ? modeText
      : 'none';
  return {
    mode,
    text: str(raw.text ?? raw.raw),
    base64: str(raw.base64),
    graphqlVariables: str(raw.graphql_variables),
    persistedQueryId: str(raw.persisted_query_id).trim(),
    operationName: str(raw.operation_name).trim(),
  };
}

export function parseSettings(rawValue: unknown): RequestSettingsModel {
  const raw = map(rawValue);
  return {
    timeoutMs: int(raw.timeout_ms, 30000),
    followRedirects: bool(raw.follow_redirects, true),
    maxRedirects: int(raw.max_redirects, 5),
    httpVersion: str(raw.http_version, 'auto'),
    verifyTls: bool(raw.verify_tls, true),
    cookies: bool(raw.cookies, true),
    attachLocalCookieJar: bool(raw.attach_local_cookie_jar, false),
  };
}

function parseItem(rawValue: unknown): ApiItemModel | null {
  const raw = map(rawValue);
  if (Object.keys(raw).length === 0) return null;
  const type = str(raw.type).toLowerCase();
  if (type === 'folder' || Array.isArray(raw.items)) {
    return {
      kind: 'folder',
      id: str(raw.id) || newId('folder'),
      name: str(raw.name, 'Folder'),
      items: list(raw.items)
        .map(parseItem)
        .filter((item): item is ApiItemModel => item !== null),
      raw,
    };
  }
  const id = str(raw.id) || newId('req');
  return {
    kind: 'request',
    id,
    name: str(raw.name, 'New request'),
    method: str(raw.method, 'GET').toUpperCase(),
    url: str(raw.url ?? raw.raw),
    headers: parseKeyValues(raw.headers),
    params: parseKeyValues(raw.params),
    body: parseBody(raw.body),
    settings: parseSettings(raw.settings),
    auth: parseAuth(raw.auth),
    variables: parseKeyValues(raw.variables),
    raw,
  };
}

export function parseCollection(doc: ApiCollectionDocument): CollectionModel {
  let raw: JsonMap = {};
  try {
    raw = map(JSON.parse(doc.document || '{}'));
  } catch {
    raw = {};
  }
  return {
    docId: doc.id,
    name: doc.name || str(raw.name, 'Untitled collection'),
    updatedAtUnixMs: doc.updatedAtUnixMs,
    items: list(raw.items)
      .map(parseItem)
      .filter((item): item is ApiItemModel => item !== null),
    variables: parseKeyValues(raw.variables),
    auth: parseAuth(raw.auth),
    raw,
  };
}

export function keyValueToRaw(row: KeyValue): JsonMap {
  return {
    ...(row.id ? { id: row.id } : {}),
    key: row.key,
    value: row.value,
    enabled: row.enabled,
  };
}

function bodyToRaw(body: RequestBodyModel, previous: unknown): JsonMap {
  const prev = map(previous);
  if (body.mode === 'multipart') {
    return {
      ...prev,
      mode: 'multipart',
      text: body.text,
      base64: body.base64,
      multipart: prev.multipart ?? { fields: [] },
    };
  }
  if (body.mode === 'graphql') {
    return {
      ...prev,
      mode: 'graphql',
      text: body.text,
      base64: body.base64,
      graphql_variables: body.graphqlVariables,
      ...(body.persistedQueryId.trim()
        ? { persisted_query_id: body.persistedQueryId }
        : {}),
      ...(body.operationName.trim() ? { operation_name: body.operationName } : {}),
    };
  }
  return { ...prev, mode: body.mode, text: body.text, base64: body.base64 };
}

export function requestToRaw(request: RequestModel): JsonMap {
  return {
    ...request.raw,
    type: 'request',
    id: request.id,
    name: request.name,
    method: request.method,
    url: request.url,
    headers: request.headers.map(keyValueToRaw),
    params: request.params.map(keyValueToRaw),
    body: bodyToRaw(request.body, request.raw.body),
    settings: {
      ...map(request.raw.settings),
      timeout_ms: request.settings.timeoutMs,
      follow_redirects: request.settings.followRedirects,
      max_redirects: request.settings.maxRedirects,
      http_version: request.settings.httpVersion,
      verify_tls: request.settings.verifyTls,
      cookies: request.settings.cookies,
      attach_local_cookie_jar: request.settings.attachLocalCookieJar,
    },
    auth: {
      ...map(request.raw.auth),
      type: request.auth.type,
      username: request.auth.username,
      password: request.auth.password,
      token: request.auth.token,
      api_key_name: request.auth.apiKeyName,
      api_key_value: request.auth.apiKeyValue,
      api_key_in: request.auth.apiKeyInHeader ? 'header' : 'query',
    },
    variables: request.variables.map(keyValueToRaw),
  };
}

function serializeItem(item: ApiItemModel): JsonMap {
  if (item.kind === 'folder') {
    return {
      ...item.raw,
      type: 'folder',
      id: item.id,
      name: item.name,
      items: item.items.map(serializeItem),
    };
  }
  return requestToRaw(item);
}

export function collectionToDocument(collection: CollectionModel): ApiCollectionDocument {
  const raw: JsonMap = {
    ...collection.raw,
    version: int(collection.raw.version, 3),
    id: collection.raw.id || collection.docId,
    name: collection.name,
    variables: collection.variables.map(keyValueToRaw),
    auth: {
      ...map(collection.raw.auth),
      type: collection.auth.type,
      username: collection.auth.username,
      password: collection.auth.password,
      token: collection.auth.token,
      api_key_name: collection.auth.apiKeyName,
      api_key_value: collection.auth.apiKeyValue,
      api_key_in: collection.auth.apiKeyInHeader ? 'header' : 'query',
    },
    items: collection.items.map(serializeItem),
  };
  return {
    id: collection.docId,
    name: collection.name,
    document: JSON.stringify(raw),
    updatedAtUnixMs: collection.updatedAtUnixMs,
  };
}

export function flattenRequests(collection: CollectionModel): RequestModel[] {
  const out: RequestModel[] = [];
  const walk = (items: ApiItemModel[]) => {
    for (const item of items) {
      if (item.kind === 'request') out.push(item);
      else walk(item.items);
    }
  };
  walk(collection.items);
  return out;
}

export function findRequest(
  collection: CollectionModel | undefined,
  requestId: string | null,
): RequestModel | null {
  if (!collection || !requestId) return null;
  let found: RequestModel | null = null;
  const walk = (items: ApiItemModel[]) => {
    for (const item of items) {
      if (found) return;
      if (item.kind === 'request') {
        if (item.id === requestId) found = item;
      } else {
        walk(item.items);
      }
    }
  };
  walk(collection.items);
  return found;
}

function updateItem(
  items: ApiItemModel[],
  requestId: string,
  updater: (request: RequestModel) => RequestModel,
): { items: ApiItemModel[]; changed: boolean } {
  let changed = false;
  const next = items.map((item) => {
    if (item.kind === 'request') {
      if (item.id !== requestId) return item;
      changed = true;
      return updater(item);
    }
    const updated = updateItem(item.items, requestId, updater);
    if (!updated.changed) return item;
    changed = true;
    return { ...item, items: updated.items };
  });
  return { items: next, changed };
}

export function updateRequest(
  collection: CollectionModel,
  requestId: string,
  updater: (request: RequestModel) => RequestModel,
): CollectionModel {
  const result = updateItem(collection.items, requestId, updater);
  if (!result.changed) return collection;
  return { ...collection, items: result.items };
}

export function updateItemMeta(
  collection: CollectionModel,
  itemId: string,
  updater: (item: ApiItemModel) => ApiItemModel,
): CollectionModel {
  let changed = false;
  const walk = (items: ApiItemModel[]): ApiItemModel[] =>
    items.map((item) => {
      if (item.id === itemId) {
        changed = true;
        return updater(item);
      }
      if (item.kind === 'folder') {
        const children = walk(item.items);
        if (children !== item.items) {
          changed = true;
          return { ...item, items: children };
        }
      }
      return item;
    });
  const items = walk(collection.items);
  return changed ? { ...collection, items } : collection;
}

export function addRequestToCollection(
  collection: CollectionModel,
  name = 'New request',
  graphql = false,
): { collection: CollectionModel; request: RequestModel } {
  const request: RequestModel = {
    kind: 'request',
    id: newId('req'),
    name,
    method: graphql ? 'POST' : 'GET',
    url: '',
    headers: [],
    params: [],
    body: {
      mode: graphql ? 'graphql' : 'none',
      text: graphql ? 'query MyQuery {\n  \n}' : '',
      base64: '',
      graphqlVariables: graphql ? '{}' : '',
      persistedQueryId: '',
      operationName: graphql ? 'MyQuery' : '',
    },
    settings: {
      timeoutMs: 30000,
      followRedirects: true,
      maxRedirects: 5,
      httpVersion: 'auto',
      verifyTls: true,
      cookies: true,
      attachLocalCookieJar: false,
    },
    auth: {
      type: 'inherit',
      username: '',
      password: '',
      token: '',
      apiKeyName: '',
      apiKeyValue: '',
      apiKeyInHeader: true,
    },
    variables: [],
    raw: { type: 'request' },
  };
  return {
    collection: { ...collection, items: [...collection.items, request] },
    request,
  };
}

export function newCollectionModel(): CollectionModel {
  const docId = '';
  const id = newId('col');
  return {
    docId,
    name: 'New collection',
    updatedAtUnixMs: 0,
    items: [],
    variables: [],
    auth: {
      type: 'session',
      username: '',
      password: '',
      token: '',
      apiKeyName: '',
      apiKeyValue: '',
      apiKeyInHeader: true,
    },
    raw: { version: 3, id },
  };
}

function resolveVars(text: string, values: Record<string, string>): string {
  return text.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(values, name) ? values[name] : match,
  );
}

function wireBody(body: RequestBodyModel, rawBody: unknown): JsonMap {
  if (body.mode === 'multipart') {
    const stored = map(map(rawBody).multipart);
    return {
      mode: 'multipart',
      multipart: { fields: list(stored.fields) },
    };
  }
  if (body.mode === 'graphql') {
    let variables: unknown = {};
    const trimmed = body.graphqlVariables.trim();
    if (trimmed) {
      try {
        variables = JSON.parse(trimmed);
      } catch {
        variables = {};
      }
    }
    const payload: JsonMap = { variables };
    if (body.persistedQueryId.trim()) {
      payload.extensions = {
        persistedQuery: { version: 1, sha256Hash: body.persistedQueryId.trim() },
      };
    } else {
      payload.query = body.text;
    }
    if (body.operationName.trim()) payload.operationName = body.operationName.trim();
    return { mode: 'graphql', text: JSON.stringify(payload) };
  }
  if (body.mode === 'none') {
    return { mode: 'none', text: '', base64: '' };
  }
  if (body.mode === 'base64') {
    return { mode: 'base64', text: '', base64: body.base64 };
  }
  return { mode: body.mode, text: body.text, base64: '' };
}

export function buildSendDocument(
  collection: CollectionModel,
  request: RequestModel,
): JsonMap {
  const values: Record<string, string> = {};
  const collect = (rows: KeyValue[]) => {
    for (const row of rows) {
      if (row.enabled && row.key) values[row.key] = row.value;
    }
  };
  collect(collection.variables);
  collect(request.variables);
  const resolve = (value: string) => resolveVars(value, values);

  const headers = request.headers
    .filter((header) => header.enabled && header.key)
    .map((header) => ({
      name: resolve(header.key),
      value: resolve(header.value),
    }));
  const ensureHeader = (name: string, value: string) => {
    if (!headers.some((header) => header.name.toLowerCase() === name.toLowerCase())) {
      headers.push({ name, value });
    }
  };

  const auth = request.auth.type === 'inherit' || !request.auth.type
    ? collection.auth
    : request.auth;
  if (auth.type === 'basic') {
    const encoded = btoa(`${resolve(auth.username)}:${resolve(auth.password)}`);
    ensureHeader('Authorization', `Basic ${encoded}`);
  } else if (auth.type === 'bearer' || auth.type === 'oauth2') {
    const token = resolve(auth.token);
    if (token) ensureHeader('Authorization', `Bearer ${token}`);
  } else if (auth.type === 'apikey' && auth.apiKeyName) {
    const name = resolve(auth.apiKeyName);
    const value = resolve(auth.apiKeyValue);
    if (auth.apiKeyInHeader) ensureHeader(name, value);
  }

  if (request.body.mode === 'json' || request.body.mode === 'graphql') {
    ensureHeader('Content-Type', 'application/json');
  }

  let url = resolve(request.url);
  for (const param of request.params) {
    if (!param.enabled || !param.key) continue;
    const separator = url.includes('?') ? '&' : '?';
    url += `${separator}${encodeURIComponent(resolve(param.key))}=${encodeURIComponent(resolve(param.value))}`;
  }
  if (auth.type === 'apikey' && auth.apiKeyName && !auth.apiKeyInHeader) {
    const separator = url.includes('?') ? '&' : '?';
    url += `${separator}${encodeURIComponent(resolve(auth.apiKeyName))}=${encodeURIComponent(resolve(auth.apiKeyValue))}`;
  }

  const wireBodyValue = wireBody(request.body, request.raw.body);
  if (wireBodyValue.text && typeof wireBodyValue.text === 'string') {
    wireBodyValue.text = resolve(wireBodyValue.text);
  }
  const document: JsonMap = {
    method: request.body.mode === 'graphql' ? 'POST' : resolve(request.method).toUpperCase(),
    url,
    headers,
    body: wireBodyValue,
    settings: {
      timeout_ms: request.settings.timeoutMs,
      follow_redirects: request.settings.followRedirects,
      max_redirects: request.settings.maxRedirects,
      http_version: request.settings.httpVersion,
      verify_tls: request.settings.verifyTls,
      cookies: request.settings.cookies,
    },
  };
  if (auth.type === 'digest') {
    document.auth = {
      type: 'digest',
      username: resolve(auth.username),
      password: resolve(auth.password),
    };
  }
  if (collection.docId) document.context_id = collection.docId;
  return document;
}
