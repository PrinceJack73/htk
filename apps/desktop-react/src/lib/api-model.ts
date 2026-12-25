import type { ApiCollectionDocument } from '@shared/contract';
import {
  apiBuildVariableScope,
  type ApiVariableScope,
} from './api/variables';
import {
  parseApiAssertion,
  parseApiExtraction,
  serializeAssertion,
  serializeExtraction,
  type ApiAssertionModel,
  type ApiExtractionModel,
} from './api/assertions';
import {
  effectiveGraphqlOperationName,
  persistedQueryIdError,
  validateGraphqlQuery,
} from './api/graphql';
import { normalizeApiBearerToken } from './api/session';
import { bytesToBase64, utf8ToBytes } from './api/encoding';

export type { ApiAssertionModel, ApiExtractionModel } from './api/assertions';

export type KeyValueDataType = 'String' | 'Number' | 'Integer' | 'Boolean';
export const KEY_VALUE_DATA_TYPES: KeyValueDataType[] = [
  'String',
  'Number',
  'Integer',
  'Boolean',
];

export type KeyValue = {
  id?: string;
  key: string;
  value: string;
  enabled: boolean;
  secret?: boolean;
  dataType?: KeyValueDataType;
};

export type BodyMode = 'none' | 'raw' | 'json' | 'base64' | 'multipart' | 'graphql' | 'grpc';
export type RawBodyType = 'text' | 'html' | 'json' | 'xml' | 'javascript';
export const RAW_BODY_TYPES: RawBodyType[] = ['text', 'html', 'json', 'xml', 'javascript'];
export const RAW_BODY_CONTENT_TYPES: Record<RawBodyType, string> = {
  text: 'text/plain',
  html: 'text/html',
  json: 'application/json',
  xml: 'application/xml',
  javascript: 'application/javascript',
};
export const RAW_BODY_TYPE_LABELS: Record<RawBodyType, string> = {
  text: 'Text',
  html: 'HTML',
  json: 'JSON',
  xml: 'XML',
  javascript: 'JavaScript',
};
export type GrpcCallMode = 'unary' | 'serverStreaming' | 'clientStreaming' | 'bidi';

export interface MultipartFieldModel {
  id: string;
  name: string;
  value: string;
  path: string;
  filename: string;
  contentType: string;
  isFile: boolean;
  enabled: boolean;
}

export interface RequestBodyModel {
  mode: BodyMode;
  rawType: RawBodyType;
  text: string;
  base64: string;
  multipart: MultipartFieldModel[];
  graphqlVariables: string;
  persistedQueryId: string;
  operationName: string;
  grpcMode: GrpcCallMode;
  grpcSchemaName: string;
  grpcSchemaText: string;
  grpcMessageName: string;
  grpcMetadata: string;
  grpcCompression: string;
  grpcTransport: string;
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

export type ApiOAuth2Grant = 'clientCredentials' | 'password' | 'refreshToken';

export interface ApiAuthModel {
  type: string;
  username: string;
  password: string;
  token: string;
  apiKeyName: string;
  apiKeyValue: string;
  apiKeyInHeader: boolean;
  oauthTokenUrl: string;
  oauthClientId: string;
  oauthClientSecret: string;
  oauthScope: string;
  oauthGrant: ApiOAuth2Grant;
  oauthRefreshToken: string;
  oauthLastRefreshAt: string | null;
  oauthAccessTokenExpiresAt: string | null;
}

export interface ApiCommentModel {
  id: string;
  author: string;
  text: string;
  createdAt: string;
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
  tests: ApiAssertionModel[];
  extract: ApiExtractionModel[];
  comments: ApiCommentModel[];
  requestPluginIds: string[];
  responsePluginIds: string[];
  documentation: Record<string, any> | null;
  graphqlSchemaUrl: string;
  disabledAutoHeaders: string[];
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

export type JsonMap = Record<string, any>;

export const API_COLLECTION_VERSION = 3;
export const API_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
export const API_HTTP_VERSIONS = ['auto', 'h1', 'h2', 'h3'];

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
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const lower = value.toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0') return false;
  }
  return fallback;
}

function int(value: unknown, fallback: number): number {
  const parsed =
    typeof value === 'number' ? Math.trunc(value) : Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function nullableString(value: unknown): string | null {
  if (value == null) return null;
  const text = String(value);
  return text === '' ? null : text;
}

export function newId(prefix: string): string {
  const random =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
  return `${prefix}_${random}`;
}

export function safeApiFileName(label: string): string {
  let safe = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+/, '')
    .replace(/[-.]+$/, '');
  if (safe.length > 80) safe = safe.slice(0, 80);
  return safe || 'collection';
}

export function apiPostmanFileName(name: string): string {
  return `htk-${safeApiFileName(name)}.postman.json`;
}

// ---------------------------------------------------------------------------
// Key/value rows
// ---------------------------------------------------------------------------

export function normalizeKeyValueDataType(value: unknown): KeyValueDataType | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === 'string' || normalized === 'str' || normalized === 'text') {
    return 'String';
  }
  if (normalized === 'number' || normalized === 'float' || normalized === 'double') {
    return 'Number';
  }
  if (normalized === 'integer' || normalized === 'int') {
    return 'Integer';
  }
  if (normalized === 'boolean' || normalized === 'bool') {
    return 'Boolean';
  }
  return undefined;
}

export function inferKeyValueDataType(value: string): KeyValueDataType {
  const trimmed = value.trim();
  if (!trimmed) return 'String';
  if (/^(true|false)$/i.test(trimmed)) return 'Boolean';
  if (/^[+-]?\d+$/.test(trimmed)) return 'Integer';
  if (/^[+-]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    return 'Number';
  }
  return 'String';
}

export function keyValueDataTypeValid(value: string, dataType: KeyValueDataType): boolean {
  if (dataType === 'String') return true;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('{{')) return true;
  if (dataType === 'Boolean') return /^(true|false)$/i.test(trimmed);
  if (dataType === 'Integer') return /^[+-]?\d+$/.test(trimmed);
  return /^[+-]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?$/.test(trimmed);
}

export function serializeKeyValuesForBulk(rows: KeyValue[]): string {
  return rows
    .filter((row) => row.key !== '' || row.value !== '')
    .map((row) => `${row.enabled ? '' : '// '}${row.key}:${row.value}`)
    .join('\n');
}

export function parseKeyValuesBulk(text: string, previous: KeyValue[]): KeyValue[] {
  const existingByKey = new Map<string, KeyValue[]>();
  for (const row of previous) {
    const queue = existingByKey.get(row.key) ?? [];
    queue.push(row);
    existingByKey.set(row.key, queue);
  }
  const rows: KeyValue[] = [];
  const errors: string[] = [];
  text.split(/\r?\n/).forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const disabled = trimmed.startsWith('//');
    const body = disabled ? trimmed.slice(2).trim() : trimmed;
    if (!body) return;
    const colon = body.indexOf(':');
    const key = (colon >= 0 ? body.slice(0, colon) : body).trim();
    if (!key) {
      errors.push(`Line ${index + 1} needs a parameter name.`);
      return;
    }
    const value = colon >= 0 ? body.slice(colon + 1).trim() : '';
    const existing = existingByKey.get(key)?.shift();
    rows.push({
      id: existing?.id ?? newId('kv'),
      key,
      value,
      enabled: !disabled,
      ...(existing?.secret ? { secret: true } : {}),
      dataType: existing?.dataType ?? inferKeyValueDataType(value),
    });
  });
  if (errors.length) throw new Error(errors.join(' '));
  return rows;
}

export function parseKeyValues(value: unknown): KeyValue[] {
  return list(value)
    .map((entry) => map(entry))
    .filter((entry) => Object.keys(entry).length > 0)
    .map((entry) => {
      const key = str(entry.key ?? entry.name);
      const val = str(entry.value ?? entry.val);
      const secret = bool(entry.secret, false) || str(entry.type).toLowerCase() === 'secret';
      const dataType = normalizeKeyValueDataType(entry.data_type ?? entry.dataType);
      return {
        id: typeof entry.id === 'string' && entry.id ? entry.id : undefined,
        key,
        value: val,
        enabled: !bool(entry.disabled, false) && bool(entry.enabled, true),
        ...(secret ? { secret: true } : {}),
        ...(dataType ? { dataType } : {}),
      };
    });
}

export function keyValueToRaw(row: KeyValue): JsonMap {
  return {
    ...(row.id ? { id: row.id } : {}),
    key: row.key,
    value: row.secret ? '' : row.value,
    enabled: row.enabled,
    ...(row.secret ? { secret: true } : {}),
    ...(row.dataType ? { data_type: row.dataType } : {}),
  };
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

const AUTH_TYPES = [
  'inherit',
  'session',
  'none',
  'basic',
  'bearer',
  'apikey',
  'oauth2',
  'digest',
];

function emptyAuth(type = 'none'): ApiAuthModel {
  return {
    type,
    username: '',
    password: '',
    token: '',
    apiKeyName: '',
    apiKeyValue: '',
    apiKeyInHeader: true,
    oauthTokenUrl: '',
    oauthClientId: '',
    oauthClientSecret: '',
    oauthScope: '',
    oauthGrant: 'clientCredentials',
    oauthRefreshToken: '',
    oauthLastRefreshAt: null,
    oauthAccessTokenExpiresAt: null,
  };
}

export function parseAuth(rawValue: unknown, warnings?: string[]): ApiAuthModel {
  const raw = map(rawValue);
  const rawType = str(raw.type).toLowerCase().replace(/_/g, '');
  let parsed: string | null;
  switch (rawType) {
    case '':
    case 'none':
    case 'noauth':
      parsed = 'none';
      break;
    case 'inherit':
    case 'inherited':
      parsed = 'inherit';
      break;
    case 'session':
      parsed = 'session';
      break;
    case 'basic':
      parsed = 'basic';
      break;
    case 'bearer':
      parsed = 'bearer';
      break;
    case 'apikey':
      parsed = 'apikey';
      break;
    case 'oauth2':
    case 'oauth':
      parsed = 'oauth2';
      break;
    case 'digest':
      parsed = 'digest';
      break;
    default:
      parsed = null;
  }
  if (parsed == null) {
    warnings?.push(`Unsupported auth type "${rawType}"; kept as none.`);
  }
  const arrayType = rawType || 'none';
  const field = (name: string): string => {
    const direct = nullableString(raw[name]);
    if (direct != null) return direct;
    for (const entry of list(raw[arrayType])) {
      const item = map(entry);
      if (str(item.key) === name) return str(item.value);
    }
    return '';
  };
  const oauthField = (name: string, internalKey: string, aliases: string[] = []): string => {
    const direct = field(name);
    if (direct) return direct;
    for (const alias of aliases) {
      const value = field(alias);
      if (value) return value;
    }
    return str(raw[internalKey]);
  };
  const keyLocationRaw = field('in').toLowerCase() || str(raw.api_key_in, 'header');
  const postmanTokenUrl =
    field('accessTokenUrl') || field('authUrl');
  const grantRaw = (
    field('grant_type') || str(raw.oauth_grant)
  )
    .toLowerCase()
    .replace(/_/g, '');
  const oauthTime = (key: string): string | null => {
    const value = raw[key];
    if (value == null) return null;
    const time = Date.parse(String(value));
    return Number.isFinite(time) ? new Date(time).toISOString() : null;
  };
  return {
    type: parsed ?? 'none',
    username: field('username'),
    password: field('password'),
    token: field('token') || field('accessToken'),
    apiKeyName: field('key'),
    apiKeyValue: field('value'),
    apiKeyInHeader: keyLocationRaw.toLowerCase() !== 'query',
    oauthTokenUrl: postmanTokenUrl || str(raw.oauth_token_url),
    oauthClientId: oauthField('clientId', 'oauth_client_id'),
    oauthClientSecret: oauthField('clientSecret', 'oauth_client_secret'),
    oauthScope: oauthField('scope', 'oauth_scope'),
    oauthGrant:
      grantRaw === 'password'
        ? 'password'
        : grantRaw === 'refreshtoken'
          ? 'refreshToken'
          : 'clientCredentials',
    oauthRefreshToken: oauthField('refreshToken', 'oauth_refresh_token', [
      'refresh_token',
    ]),
    oauthLastRefreshAt: oauthTime('oauth_last_refresh_at'),
    oauthAccessTokenExpiresAt: oauthTime('oauth_access_token_expires_at'),
  };
}

export function authToRaw(auth: ApiAuthModel): JsonMap {
  return {
    type: auth.type === 'apikey' ? 'apikey' : auth.type,
    username: auth.username,
    password: auth.password,
    token: auth.token,
    api_key_name: auth.apiKeyName,
    api_key_value: auth.apiKeyValue,
    api_key_in: auth.apiKeyInHeader ? 'header' : 'query',
    oauth_token_url: auth.oauthTokenUrl,
    oauth_client_id: auth.oauthClientId,
    oauth_client_secret: auth.oauthClientSecret,
    oauth_scope: auth.oauthScope,
    oauth_grant: auth.oauthGrant,
    oauth_refresh_token: auth.oauthRefreshToken,
    ...(auth.oauthLastRefreshAt
      ? { oauth_last_refresh_at: auth.oauthLastRefreshAt }
      : {}),
    ...(auth.oauthAccessTokenExpiresAt
      ? { oauth_access_token_expires_at: auth.oauthAccessTokenExpiresAt }
      : {}),
  };
}

export function effectiveAuth(
  requestAuth: ApiAuthModel,
  collectionAuth?: ApiAuthModel | null,
): ApiAuthModel {
  if (requestAuth.type !== 'inherit') return requestAuth;
  if (!collectionAuth || collectionAuth.type === 'inherit') {
    return emptyAuth('none');
  }
  return collectionAuth;
}

export function authIsConfigured(auth: ApiAuthModel): boolean {
  switch (auth.type) {
    case 'inherit':
    case 'none':
      return false;
    case 'session':
      return true;
    case 'basic':
    case 'digest':
      return !!auth.username || !!auth.password;
    case 'bearer':
      return !!auth.token;
    case 'apikey':
      return !!auth.apiKeyName;
    case 'oauth2':
      return (
        !!auth.oauthTokenUrl &&
        (!!auth.oauthClientId ||
          (auth.oauthGrant === 'refreshToken' && !!auth.oauthRefreshToken))
      );
    default:
      return false;
  }
}

export function authAuthorizationValue(auth: ApiAuthModel): string | null {
  switch (auth.type) {
    case 'oauth2':
    case 'bearer': {
      const token = normalizeApiBearerToken(auth.token);
      return token ? `Bearer ${token}` : null;
    }
    case 'basic': {
      const encoded = bytesToBase64(utf8ToBytes(`${auth.username}:${auth.password}`));
      return `Basic ${encoded}`;
    }
    default:
      return null;
  }
}

export function resolveAuthStrings(
  auth: ApiAuthModel,
  resolve: (value: string) => string,
): ApiAuthModel {
  return {
    ...auth,
    username: resolve(auth.username),
    password: resolve(auth.password),
    token: resolve(auth.token),
    apiKeyName: resolve(auth.apiKeyName),
    apiKeyValue: resolve(auth.apiKeyValue),
    oauthTokenUrl: resolve(auth.oauthTokenUrl),
    oauthClientId: resolve(auth.oauthClientId),
    oauthClientSecret: resolve(auth.oauthClientSecret),
    oauthScope: resolve(auth.oauthScope),
    oauthRefreshToken: resolve(auth.oauthRefreshToken),
  };
}

// ---------------------------------------------------------------------------
// Body / settings / comments
// ---------------------------------------------------------------------------

export function parseMultipartField(rawValue: unknown): MultipartFieldModel | null {
  const raw = map(rawValue);
  if (Object.keys(raw).length === 0) return null;
  const rawType = str(raw.type).toLowerCase();
  const path = str(raw.path ?? (typeof raw.src === 'string' ? raw.src : ''));
  return {
    id: nullableString(raw.id) ?? newId('mp'),
    name: str(raw.name ?? raw.key),
    value: str(raw.value),
    path,
    filename: str(raw.filename),
    contentType: str(raw.content_type ?? raw.contentType),
    isFile:
      bool(raw.is_file, false) ||
      rawType === 'file' ||
      (path !== '' && str(raw.value) === ''),
    enabled: !bool(raw.disabled, false) && bool(raw.enabled, true),
  };
}

function multipartFieldToRaw(field: MultipartFieldModel): JsonMap {
  return {
    id: field.id,
    name: field.name,
    value: field.value,
    path: field.path,
    filename: field.filename,
    content_type: field.contentType,
    is_file: field.isFile,
    enabled: field.enabled,
  };
}

function multipartFieldToWire(field: MultipartFieldModel): JsonMap {
  return {
    name: field.name,
    ...(field.isFile
      ? {
          path: field.path,
          ...(field.filename ? { filename: field.filename } : {}),
          ...(field.contentType ? { content_type: field.contentType } : {}),
        }
      : { value: field.value }),
  };
}

export function normalizeRawBodyType(value: unknown): RawBodyType {
  const normalized = str(value).trim().toLowerCase();
  switch (normalized) {
    case 'html':
    case 'text/html':
      return 'html';
    case 'json':
    case 'application/json':
      return 'json';
    case 'xml':
    case 'application/xml':
    case 'text/xml':
    case 'html/xml':
      return 'xml';
    case 'javascript':
    case 'js':
    case 'application/javascript':
    case 'text/javascript':
    case 'application/x-javascript':
      return 'javascript';
    case 'text':
    case 'txt':
    case 'plain':
    case 'plaintext':
    case 'text/plain':
    default:
      return 'text';
  }
}

export function rawBodyLanguage(rawType: RawBodyType): string {
  switch (rawType) {
    case 'html':
      return 'html';
    case 'json':
      return 'json';
    case 'xml':
      return 'xml';
    case 'javascript':
      return 'javascript';
    case 'text':
    default:
      return 'plaintext';
  }
}

export function parseBody(rawValue: unknown, warnings?: string[]): RequestBodyModel {
  const raw = map(rawValue);
  const modeText = str(raw.mode).toLowerCase();
  let mode: BodyMode | null;
  switch (modeText) {
    case '':
    case 'none':
      mode = 'none';
      break;
    case 'raw':
      mode = 'raw';
      break;
    case 'json':
      mode = 'json';
      break;
    case 'base64':
      mode = 'base64';
      break;
    case 'multipart':
    case 'formdata':
      mode = 'multipart';
      break;
    case 'graphql':
      mode = 'graphql';
      break;
    case 'grpc':
      mode = 'grpc';
      break;
    default:
      warnings?.push(`Unsupported body mode "${modeText}"; kept as raw.`);
      mode = null;
  }
  let text = str(raw.text ?? raw.raw);
  let graphqlVariables = str(raw.graphql_variables);
  let persistedQueryId = str(
    raw.persisted_query_id ?? raw.persistedQueryId,
  ).trim();
  let operationName = str(raw.operation_name ?? raw.operationName).trim();
  if ((mode ?? 'raw') === 'graphql') {
    try {
      const decoded = JSON.parse(text);
      if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
        const mapDecoded = decoded as Record<string, unknown>;
        if (typeof mapDecoded['query'] === 'string') {
          text = mapDecoded['query'];
        }
        if (graphqlVariables === '' && mapDecoded['variables'] != null) {
          const variables = mapDecoded['variables'];
          graphqlVariables =
            typeof variables === 'string'
              ? variables
              : JSON.stringify(variables, null, 2);
        }
        if (persistedQueryId === '') {
          const extensions = map(mapDecoded['extensions']);
          const persisted = map(extensions['persistedQuery']);
          persistedQueryId = str(
            persisted['sha256Hash'] ?? persisted['id'],
          ).trim();
        }
        if (
          operationName === '' &&
          typeof mapDecoded['operationName'] === 'string'
        ) {
          operationName = mapDecoded['operationName'].trim();
        }
      }
    } catch {
      // Plain query text is the normal storage form.
    }
  }
  const multipart = list(map(raw.multipart)['fields'])
    .map(parseMultipartField)
    .filter((field): field is MultipartFieldModel => field !== null);
  const grpcModeRaw = str(raw.grpc_mode, 'unary');
  const grpcMode: GrpcCallMode =
    grpcModeRaw === 'serverStreaming' ||
    grpcModeRaw === 'clientStreaming' ||
    grpcModeRaw === 'bidi'
      ? grpcModeRaw
      : 'unary';
  const rawTypeSource =
    raw.raw_type ??
    raw.rawType ??
    raw.language ??
    raw.raw_content_type ??
    raw.rawContentType ??
    raw.content_type ??
    raw.contentType;
  const rawType: RawBodyType = normalizeRawBodyType(rawTypeSource);
  return {
    mode: mode ?? 'raw',
    rawType,
    text,
    base64: str(raw.base64),
    multipart,
    graphqlVariables,
    persistedQueryId,
    operationName,
    grpcMode,
    grpcSchemaName: str(raw.grpc_schema_name),
    grpcSchemaText: str(raw.grpc_schema),
    grpcMessageName: str(raw.grpc_message),
    grpcMetadata: str(raw.grpc_metadata),
    grpcCompression: str(raw.grpc_compression, 'identity') || 'identity',
    grpcTransport: str(raw.grpc_transport, 'auto') || 'auto',
  };
}

function bodyToRaw(body: RequestBodyModel, previous: unknown): JsonMap {
  const prev = { ...map(previous) };
  delete prev['multipart'];
  delete prev['graphql_variables'];
  delete prev['persisted_query_id'];
  delete prev['operation_name'];
  delete prev['raw_type'];
  delete prev['grpc_mode'];
  delete prev['grpc_schema_name'];
  delete prev['grpc_schema'];
  delete prev['grpc_message'];
  delete prev['grpc_metadata'];
  delete prev['grpc_compression'];
  delete prev['grpc_transport'];
  if (body.mode === 'grpc') {
    return {
      ...prev,
      mode: 'grpc',
      text: body.text,
      base64: body.base64,
      grpc_mode: body.grpcMode,
      grpc_schema_name: body.grpcSchemaName,
      grpc_schema: body.grpcSchemaText,
      grpc_message: body.grpcMessageName,
      grpc_metadata: body.grpcMetadata,
      grpc_compression: body.grpcCompression,
      grpc_transport: body.grpcTransport,
    };
  }
  if (body.mode === 'multipart') {
    return {
      ...prev,
      mode: 'multipart',
      text: body.text,
      base64: body.base64,
      multipart: {
        fields: body.multipart.map(multipartFieldToRaw),
      },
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
      ...(body.operationName.trim()
        ? { operation_name: body.operationName }
        : {}),
    };
  }
  if (body.mode === 'raw') {
    return {
      ...prev,
      mode: 'raw',
      text: body.text,
      base64: body.base64,
      raw_type: body.rawType,
    };
  }
  return { ...prev, mode: body.mode, text: body.text, base64: body.base64 };
}

export function parseSettings(rawValue: unknown, warnings?: string[]): RequestSettingsModel {
  const raw = map(rawValue);
  const timeout = int(raw.timeout_ms ?? raw.timeoutMs, 30000);
  const maxRedirects = int(raw.max_redirects ?? raw.maxRedirects, 5);
  const version = str(raw.http_version ?? raw.httpVersion).toLowerCase();
  let resolved = 'auto';
  if (API_HTTP_VERSIONS.includes(version)) resolved = version;
  else if (version) {
    warnings?.push(`Unsupported HTTP version "${version}"; using auto.`);
  }
  return {
    timeoutMs: Math.min(600000, Math.max(1, timeout)),
    followRedirects: bool(raw.follow_redirects ?? raw.followRedirects, true),
    maxRedirects: Math.min(50, Math.max(0, maxRedirects)),
    httpVersion: resolved,
    verifyTls: bool(raw.verify_tls ?? raw.verifyTls, true),
    cookies: bool(raw.cookies, true),
    attachLocalCookieJar: bool(
      raw.attach_local_cookie_jar ?? raw.attachLocalCookieJar,
      false,
    ),
  };
}

function settingsToRaw(settings: RequestSettingsModel): JsonMap {
  return {
    timeout_ms: settings.timeoutMs,
    follow_redirects: settings.followRedirects,
    max_redirects: settings.maxRedirects,
    http_version: settings.httpVersion,
    verify_tls: settings.verifyTls,
    cookies: settings.cookies,
  };
}

function parsePluginIds(raw: unknown): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of list(raw)) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function parseComments(raw: unknown, warnings?: string[]): ApiCommentModel[] {
  const comments: ApiCommentModel[] = [];
  for (const item of list(raw)) {
    const mapItem = map(item);
    const text = str(mapItem['text'] ?? mapItem['comment'] ?? mapItem['body']);
    if (Object.keys(mapItem).length === 0 || !text.trim()) {
      warnings?.push('Skipped an empty request comment.');
      continue;
    }
    const rawTime =
      mapItem['created_at'] ??
      mapItem['createdAt'] ??
      mapItem['timestamp'] ??
      mapItem['created_at_ms'];
    let created = new Date();
    if (rawTime != null) {
      if (typeof rawTime === 'number') {
        created = new Date(
          Math.abs(rawTime) < 100000000000 ? rawTime * 1000 : rawTime,
        );
      } else {
        const parsed = Date.parse(String(rawTime));
        if (Number.isFinite(parsed)) created = new Date(parsed);
      }
    }
    comments.push({
      id: nullableString(mapItem['id']) ?? newId('cmt'),
      author: str(mapItem['author'] ?? mapItem['user'] ?? mapItem['created_by']),
      text,
      createdAt: created.toISOString(),
    });
  }
  return comments;
}

function commentToRaw(comment: ApiCommentModel) {
  return {
    id: comment.id,
    author: comment.author,
    text: comment.text,
    created_at: comment.createdAt,
  };
}

// ---------------------------------------------------------------------------
// URL helpers
// ---------------------------------------------------------------------------

export function splitUrlQuery(url: string): [string, KeyValue[]] {
  const trimmed = url.trim();
  if (!trimmed) return ['', []];
  const hash = trimmed.indexOf('#');
  const fragment = hash >= 0 ? trimmed.slice(hash) : '';
  const withoutFragment = hash >= 0 ? trimmed.slice(0, hash) : trimmed;
  const question = withoutFragment.indexOf('?');
  if (question < 0) return [withoutFragment + fragment, []];
  const base = withoutFragment.slice(0, question) + fragment;
  const query = withoutFragment.slice(question + 1);
  const params: KeyValue[] = [];
  for (const pair of query.split('&')) {
    if (!pair) continue;
    const equals = pair.indexOf('=');
    const rawKey = equals < 0 ? pair : pair.slice(0, equals);
    const rawValue = equals < 0 ? '' : pair.slice(equals + 1);
    const decode = (value: string) => {
      try {
        return decodeURIComponent(value.replace(/\+/g, ' '));
      } catch {
        return value;
      }
    };
    params.push({
      key: decode(rawKey),
      value: decode(rawValue),
      enabled: true,
    });
  }
  return [base, params];
}

function encodeQueryComponent(value: string): string {
  if (!value.includes('{{')) return encodeURIComponent(value);
  return encodeURIComponent(value)
    .replace(/%7B%7B/g, '{{')
    .replace(/%7D%7D/g, '}}');
}

export function mergeUrlParams(url: string, params: KeyValue[]): string {
  const enabled = params.filter((param) => param.enabled && param.key !== '');
  if (enabled.length === 0) return url;
  const [base] = splitUrlQuery(url);
  const hash = base.indexOf('#');
  const fragment = hash >= 0 ? base.slice(hash) : '';
  const path = hash >= 0 ? base.slice(0, hash) : base;
  const query = enabled
    .map(
      (param) =>
        `${encodeQueryComponent(param.key)}=${encodeQueryComponent(param.value)}`,
    )
    .join('&');
  return `${path}?${query}${fragment}`;
}

function defaultRequestName(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return 'New request';
  try {
    const parsed = new URL(trimmed.replace(/\{\{[^}]+\}\}/g, 'placeholder'));
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length) return segments[segments.length - 1];
    if (parsed.hostname) return parsed.hostname;
  } catch {
    // Fall through.
  }
  return trimmed;
}

// ---------------------------------------------------------------------------
// Requests / folders / collections
// ---------------------------------------------------------------------------

function parseItem(rawValue: unknown, warnings?: string[]): ApiItemModel | null {
  const raw = map(rawValue);
  if (Object.keys(raw).length === 0) {
    warnings?.push('Skipped an empty collection item.');
    return null;
  }
  const type = str(raw.type).toLowerCase();
  if (type === 'folder' || Array.isArray(raw.items)) {
    return {
      kind: 'folder',
      id: str(raw.id) || newId('folder'),
      name: str(raw.name, 'Untitled folder'),
      items: list(raw.items)
        .map((item) => parseItem(item, warnings))
        .filter((item): item is ApiItemModel => item !== null),
      raw,
    };
  }
  try {
    const rawUrl = str(raw.url ?? raw.raw);
    const [baseUrl, inlineQuery] = splitUrlQuery(rawUrl);
    const hasParams = Array.isArray(raw.params);
    const requestId = nullableString(raw.id) ?? newId('req');
    const headers = parseKeyValues(raw.headers ?? raw.header);
    const tests = list(raw.tests)
      .map((entry) => map(entry))
      .filter((entry) => Object.keys(entry).length > 0)
      .map((entry) => parseApiAssertion(entry, warnings));
    const extract = list(raw.extract ?? raw.extractVariables)
      .map((entry) => map(entry))
      .filter((entry) => Object.keys(entry).length > 0)
      .map((entry) => parseApiExtraction(entry, warnings));
    const plugins = map(raw.plugins);
    return {
      kind: 'request',
      id: requestId,
      name: str(raw.name) || defaultRequestName(rawUrl),
      method: str(raw.method, 'GET').toUpperCase(),
      url: baseUrl,
      headers,
      params: hasParams ? parseKeyValues(raw.params) : inlineQuery,
      body: parseBody(raw.body, warnings),
      settings: parseSettings(raw.settings, warnings),
      auth:
        raw.auth == null
          ? emptyAuth('inherit')
          : parseAuth(raw.auth, warnings),
      variables: parseKeyValues(raw.variables),
      tests,
      extract,
      comments: parseComments(raw.comments, warnings),
      requestPluginIds: parsePluginIds(plugins.request ?? raw.request_plugins),
      responsePluginIds: parsePluginIds(plugins.response ?? raw.response_plugins),
      documentation:
        raw.documentation && typeof raw.documentation === 'object'
          ? { ...map(raw.documentation) }
          : null,
      graphqlSchemaUrl: str(raw.graphql_schema_url ?? raw.graphqlSchemaUrl).trim(),
      disabledAutoHeaders: list(
        raw.disabled_auto_headers ?? raw.disabledAutoHeaders,
      )
        .map((value) => str(value).trim().toLowerCase())
        .filter(Boolean),
      raw,
    };
  } catch (error) {
    warnings?.push(
      `Skipped an unreadable collection item: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

export function parseCollection(
  doc: ApiCollectionDocument,
  warnings?: string[],
): CollectionModel {
  let raw: JsonMap = {};
  try {
    raw = map(JSON.parse(doc.document || '{}'));
  } catch (error) {
    warnings?.push(
      `Collection document was not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
    raw = {};
  }
  const version = int(raw.version, 1);
  if (version > API_COLLECTION_VERSION) {
    warnings?.push(
      `Collection version ${version} is newer than this app; unknown fields were kept best-effort.`,
    );
  }
  const rawAuth = raw.auth;
  let auth =
    rawAuth == null || (typeof rawAuth === 'object' && Object.keys(map(rawAuth)).length === 0)
      ? emptyAuth('session')
      : parseAuth(rawAuth, warnings);
  const items = list(raw.items)
    .map((item) => parseItem(item, warnings))
    .filter((item): item is ApiItemModel => item !== null);
  if (version < 2) {
    const migrate = (listItems: ApiItemModel[]) => {
      for (const item of listItems) {
        if (item.kind === 'request' && item.auth.type === 'none') {
          item.auth = { ...item.auth, type: 'inherit' };
        } else if (item.kind === 'folder') {
          migrate(item.items);
        }
      }
    };
    migrate(items);
  }
  if (version < 3 && auth.type === 'inherit') {
    auth = emptyAuth('session');
  }
  const rawWithId: JsonMap = doc.id ? { ...raw, id: doc.id } : raw;
  return {
    docId: doc.id,
    name: doc.name || str(raw.name, 'Untitled collection'),
    updatedAtUnixMs: doc.updatedAtUnixMs,
    items,
    variables: parseKeyValues(raw.variables),
    auth,
    raw: rawWithId,
  };
}

export function requestToRaw(request: RequestModel): JsonMap {
  const raw = { ...request.raw };
  delete raw['disabled_auto_headers'];
  delete raw['disabledAutoHeaders'];
  return {
    ...raw,
    type: 'request',
    id: request.id,
    name: request.name,
    method: request.method,
    url: request.url,
    headers: request.headers.map(keyValueToRaw),
    params: request.params.map(keyValueToRaw),
    body: bodyToRaw(request.body, request.raw.body),
    settings: settingsToRaw(request.settings),
    auth: {
      ...map(request.raw.auth),
      ...authToRaw(request.auth),
    },
    variables: request.variables.map((variable) =>
      variable.secret
        ? { ...keyValueToRaw(variable), secret: true }
        : keyValueToRaw(variable),
    ),
    tests: request.tests.map(serializeAssertion),
    extract: request.extract.map(serializeExtraction),
    comments: request.comments.map(commentToRaw),
    plugins: {
      request: request.requestPluginIds,
      response: request.responsePluginIds,
    },
    ...(request.documentation != null
      ? { documentation: request.documentation }
      : {}),
    ...(request.graphqlSchemaUrl.trim()
      ? { graphql_schema_url: request.graphqlSchemaUrl }
      : {}),
    ...(request.disabledAutoHeaders.length > 0
      ? {
          disabled_auto_headers: request.disabledAutoHeaders.map((name) =>
            name.toLowerCase(),
          ),
        }
      : {}),
  };
}

function folderToRaw(folder: FolderModel): JsonMap {
  return {
    ...folder.raw,
    type: 'folder',
    id: folder.id,
    name: folder.name,
    items: folder.items.map(serializeItem),
  };
}

function serializeItem(item: ApiItemModel): JsonMap {
  return item.kind === 'folder' ? folderToRaw(item) : requestToRaw(item);
}

export function collectionToRaw(collection: CollectionModel): JsonMap {
  return {
    ...collection.raw,
    version: int(collection.raw.version, API_COLLECTION_VERSION),
    id: collection.raw.id || collection.docId,
    name: collection.name,
    variables: collection.variables.map(keyValueToRaw),
    auth: {
      ...map(collection.raw.auth),
      ...authToRaw(collection.auth),
    },
    items: collection.items.map(serializeItem),
  };
}

export function collectionToDocument(collection: CollectionModel): ApiCollectionDocument {
  return {
    id: collection.docId,
    name: collection.name,
    document: JSON.stringify(collectionToRaw(collection)),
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

export function flattenFolders(
  collection: CollectionModel,
): { folder: FolderModel; path: string }[] {
  const out: { folder: FolderModel; path: string }[] = [];
  const walk = (items: ApiItemModel[], prefix: string[]) => {
    for (const item of items) {
      if (item.kind === 'folder') {
        const path = [...prefix, item.name];
        out.push({ folder: item, path: path.join(' / ') });
        walk(item.items, path);
      }
    }
  };
  walk(collection.items, []);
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

export function findItem(
  collection: CollectionModel | undefined,
  itemId: string | null,
): ApiItemModel | null {
  if (!collection || !itemId) return null;
  let found: ApiItemModel | null = null;
  const walk = (items: ApiItemModel[]) => {
    for (const item of items) {
      if (found) return;
      if (item.id === itemId) {
        found = item;
        return;
      }
      if (item.kind === 'folder') walk(item.items);
    }
  };
  walk(collection.items);
  return found;
}

export function findFolder(
  collection: CollectionModel,
  folderId: string | null,
): FolderModel | null {
  const item = findItem(collection, folderId);
  return item && item.kind === 'folder' ? item : null;
}

export function parentFolder(
  collection: CollectionModel,
  itemId: string,
): FolderModel | null {
  let found: FolderModel | null = null;
  const walk = (items: ApiItemModel[]): boolean => {
    for (const item of items) {
      if (item.id === itemId) return true;
      if (item.kind === 'folder') {
        if (item.items.some((child) => child.id === itemId)) {
          found = item;
          return true;
        }
        if (walk(item.items)) return true;
      }
    }
    return false;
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

export function removeItemFromCollection(
  collection: CollectionModel,
  itemId: string,
): CollectionModel {
  const removeFrom = (items: ApiItemModel[]): [ApiItemModel[], boolean] => {
    let removed = false;
    const next: ApiItemModel[] = [];
    for (const item of items) {
      if (item.id === itemId) {
        removed = true;
        continue;
      }
      if (item.kind === 'folder') {
        const [children, childRemoved] = removeFrom(item.items);
        if (childRemoved) {
          removed = true;
          next.push({ ...item, items: children });
        } else {
          next.push(item);
        }
      } else {
        next.push(item);
      }
    }
    return [next, removed];
  };
  const [items, removed] = removeFrom(collection.items);
  return removed ? { ...collection, items } : collection;
}

export function addItemToCollection(
  collection: CollectionModel,
  item: ApiItemModel,
  folderId?: string | null,
): CollectionModel {
  const addTo = (items: ApiItemModel[]): [ApiItemModel[], boolean] => {
    let added = false;
    const next = items.map((existing) => {
      if (!added && folderId && existing.kind === 'folder' && existing.id === folderId) {
        added = true;
        return { ...existing, items: [...existing.items, item] };
      }
      if (existing.kind === 'folder') {
        const [children, childAdded] = addTo(existing.items);
        if (childAdded) {
          added = true;
          return { ...existing, items: children };
        }
      }
      return existing;
    });
    return [next, added];
  };
  if (folderId) {
    const [items, added] = addTo(collection.items);
    if (added) return { ...collection, items };
  }
  return { ...collection, items: [...collection.items, item] };
}

export function moveItemInCollection(
  collection: CollectionModel,
  itemId: string,
  targetFolderId: string | null,
): CollectionModel {
  const item = findItem(collection, itemId);
  if (!item) return collection;
  if (item.kind === 'folder' && targetFolderId) {
    // Prevent moving a folder into itself or a descendant.
    const contains = (folder: FolderModel, id: string): boolean =>
      folder.items.some(
        (child) =>
          child.id === id ||
          (child.kind === 'folder' && contains(child, id)),
      );
    if (item.id === targetFolderId || contains(item, targetFolderId)) {
      return collection;
    }
  }
  const without = removeItemFromCollection(collection, itemId);
  return addItemToCollection(without, item, targetFolderId);
}

export function makeNewRequest(
  name = 'New request',
  options?: { graphql?: boolean; grpc?: boolean; method?: string; url?: string },
): RequestModel {
  const graphql = options?.graphql ?? false;
  const grpc = options?.grpc ?? false;
  return {
    kind: 'request',
    id: newId('req'),
    name,
    method: options?.method ?? (graphql || grpc ? 'POST' : 'GET'),
    url: options?.url ?? '',
    headers: [],
    params: [],
    body: {
      mode: grpc ? 'grpc' : graphql ? 'graphql' : 'none',
      rawType: 'text',
      text: grpc ? '{}' : graphql ? 'query MyQuery {\n  \n}' : '',
      base64: '',
      multipart: [],
      graphqlVariables: graphql ? '{}' : '',
      persistedQueryId: '',
      operationName: graphql ? 'MyQuery' : '',
      grpcMode: 'unary',
      grpcSchemaName: '',
      grpcSchemaText: '',
      grpcMessageName: '',
      grpcMetadata: '',
      grpcCompression: 'identity',
      grpcTransport: 'auto',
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
    auth: emptyAuth('inherit'),
    variables: [],
    tests: [],
    extract: [],
    comments: [],
    requestPluginIds: [],
    responsePluginIds: [],
    documentation: null,
    graphqlSchemaUrl: '',
    disabledAutoHeaders: [],
    raw: { type: 'request' },
  };
}

export function makeNewFolder(name = 'New folder'): FolderModel {
  return {
    kind: 'folder',
    id: newId('fld'),
    name,
    items: [],
    raw: { type: 'folder' },
  };
}

export function addRequestToCollection(
  collection: CollectionModel,
  name = 'New request',
  graphql = false,
  parentFolderId?: string | null,
  grpc = false,
): { collection: CollectionModel; request: RequestModel } {
  const request = makeNewRequest(name, { graphql, grpc });
  return {
    collection: addItemToCollection(collection, request, parentFolderId),
    request,
  };
}

export function addFolderToCollection(
  collection: CollectionModel,
  name = 'New folder',
  parentFolderId?: string | null,
): { collection: CollectionModel; folder: FolderModel } {
  const folder = makeNewFolder(name);
  return {
    collection: addItemToCollection(collection, folder, parentFolderId),
    folder,
  };
}

export function newCollectionModel(name = 'New collection'): CollectionModel {
  const id = newId('col');
  return {
    docId: '',
    name,
    updatedAtUnixMs: 0,
    items: [],
    variables: [],
    auth: emptyAuth('session'),
    raw: { version: API_COLLECTION_VERSION, id },
  };
}

export function requestFromHistoryDocument(document: string): {
  request: RequestModel | null;
  warnings: string[];
} {
  const warnings: string[] = [];
  if (!document.trim()) return { request: null, warnings };
  let decoded: unknown;
  try {
    decoded = JSON.parse(document);
  } catch {
    warnings.push('Ignored a history entry with invalid JSON.');
    return { request: null, warnings };
  }
  const raw = map(decoded);
  const promoted: JsonMap = {
    ...raw,
    type: 'request',
    id: str(raw.id) || newId('req'),
    name:
      str(raw.name).trim() ||
      (raw.url || raw.raw ? defaultRequestName(str(raw.url ?? raw.raw)) : 'History request'),
  };
  const parsed = parseItem(promoted, warnings);
  return { request: parsed && parsed.kind === 'request' ? parsed : null, warnings };
}

// ---------------------------------------------------------------------------
// Variable resolution / send document
// ---------------------------------------------------------------------------

export interface SendBuildContext {
  environment?: { id?: string; name: string; variables: KeyValue[] } | null;
  globals?: { variables: KeyValue[] } | null;
  runVariables?: Record<string, string>;
  resolvedSecrets?: Record<string, string>;
  secretNames?: Set<string>;
  oauthToken?: string | null;
}

export interface BuiltSendDocument {
  document: JsonMap;
  scope: ApiVariableScope;
  auth: ApiAuthModel;
}

function bodyWireJson(body: RequestBodyModel): JsonMap {
  if (body.mode === 'multipart') {
    return {
      mode: 'multipart',
      multipart: {
        fields: body.multipart
          .filter((field) => field.enabled && field.name !== '')
          .map(multipartFieldToWire),
      },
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
    const persistedError = persistedQueryIdError(body.persistedQueryId);
    const persistedId = body.persistedQueryId.trim();
    const usesPersisted = persistedError == null && persistedId !== '';
    const operationName = effectiveGraphqlOperationName(
      body.text,
      body.operationName,
    );
    const payload: JsonMap = usesPersisted
      ? {
          extensions: {
            persistedQuery: { version: 1, sha256Hash: persistedId },
          },
          variables,
        }
      : { query: body.text, variables };
    if (operationName) payload.operationName = operationName;
    return { mode: 'graphql', text: JSON.stringify(payload) };
  }
  if (body.mode === 'none') {
    return { mode: 'none', text: '', base64: '' };
  }
  if (body.mode === 'base64') {
    return { mode: 'base64', text: '', base64: body.base64 };
  }
  if (body.mode === 'json') {
    return { mode: 'json', text: body.text, base64: '' };
  }
  return { mode: 'raw', text: body.text, base64: '' };
}

export function bodyImpliedContentType(body: RequestBodyModel): string | null {
  if (body.mode === 'json' || body.mode === 'graphql') return 'application/json';
  if (body.mode === 'base64') return 'application/octet-stream';
  if (body.mode === 'raw') return RAW_BODY_CONTENT_TYPES[body.rawType] ?? 'text/plain';
  return null;
}

export interface AutoRequestHeader {
  name: string;
  value: string;
  enabled: boolean;
  overridden: boolean;
}

export const DEFAULT_ACCEPT_HEADER = '*/*';
export const DEFAULT_ACCEPT_ENCODING_HEADER = 'gzip, deflate, br, zstd';

export function requestAutoHeaders(
  request: Pick<
    RequestModel,
    'headers' | 'body' | 'auth' | 'disabledAutoHeaders'
  >,
  collectionAuth?: ApiAuthModel | null,
  oauthToken?: string | null,
): AutoRequestHeader[] {
  const explicit = new Set(
    request.headers
      .filter((header) => header.enabled && header.key.trim() !== '')
      .map((header) => header.key.trim().toLowerCase()),
  );
  const disabled = new Set(
    request.disabledAutoHeaders.map((name) => name.toLowerCase()),
  );
  const auth = effectiveAuth(request.auth, collectionAuth ?? null);
  const candidates: { name: string; value: string }[] = [
    { name: 'Accept', value: DEFAULT_ACCEPT_HEADER },
    { name: 'Accept-Encoding', value: DEFAULT_ACCEPT_ENCODING_HEADER },
  ];
  const implied = bodyImpliedContentType(request.body);
  if (implied) candidates.push({ name: 'Content-Type', value: implied });
  const authorization = oauthToken ?? authAuthorizationValue(auth);
  if (authorization) {
    candidates.push({ name: 'Authorization', value: authorization });
  }
  if (auth.type === 'apikey' && auth.apiKeyName && auth.apiKeyInHeader) {
    candidates.push({ name: auth.apiKeyName, value: auth.apiKeyValue });
  }
  const seen = new Set<string>();
  return candidates.map((candidate) => {
    const lower = candidate.name.toLowerCase();
    const overridden = explicit.has(lower);
    const enabled = !disabled.has(lower) && !seen.has(lower);
    seen.add(lower);
    return {
      name: candidate.name,
      value: candidate.value,
      enabled,
      overridden,
    };
  });
}

export function hasInvalidGraphqlVariables(body: RequestBodyModel): boolean {
  const trimmed = body.graphqlVariables.trim();
  if (!trimmed) return false;
  try {
    JSON.parse(trimmed);
    return false;
  } catch {
    return true;
  }
}

export function validateRequestForSend(request: RequestModel): string | null {
  const body = request.body;
  if (body.mode === 'multipart') {
    const enabled = body.multipart.filter(
      (field) => field.enabled && field.name !== '',
    );
    if (enabled.length === 0) return 'Multipart body has no enabled fields.';
    for (const field of enabled) {
      if (!field.isFile) continue;
      if (!field.path.trim()) {
        return `Multipart file field "${field.name}" has no file path.`;
      }
    }
    return null;
  }
  if (body.mode === 'graphql') {
    if (hasInvalidGraphqlVariables(body)) {
      return 'GraphQL variables are not valid JSON.';
    }
    if (!body.text.trim()) {
      if (persistedQueryIdError(body.persistedQueryId) != null || !body.persistedQueryId.trim()) {
        return 'GraphQL query is empty.';
      }
      return null;
    }
    const operationName = effectiveGraphqlOperationName(body.text, body.operationName);
    const validation = validateGraphqlQuery({
      query: body.text,
      operationName: operationName || null,
      schema: null,
    });
    if (validation.hasErrors) {
      return validation.firstError?.message ?? validation.findings[0]?.message ?? 'Invalid GraphQL query.';
    }
  }
  return null;
}

export function resolveRequestStrings(
  request: RequestModel,
  resolve: (value: string) => string,
): RequestModel {
  const body = request.body;
  const resolvedBody: RequestBodyModel = {
    ...body,
    text: resolve(body.text),
    base64: resolve(body.base64),
    graphqlVariables: resolve(body.graphqlVariables),
    persistedQueryId: resolve(body.persistedQueryId),
    multipart: body.multipart.map((field) => ({
      ...field,
      name: resolve(field.name),
      value: resolve(field.value),
      path: resolve(field.path),
      filename: resolve(field.filename),
      contentType: resolve(field.contentType),
    })),
  };
  const timeoutParsed = Number.parseInt(resolve(String(request.settings.timeoutMs)).trim(), 10);
  const redirectsParsed = Number.parseInt(resolve(String(request.settings.maxRedirects)).trim(), 10);
  return {
    ...request,
    method: resolve(request.method),
    url: resolve(request.url),
    headers: request.headers.map((header) => ({
      ...header,
      key: resolve(header.key),
      value: resolve(header.value),
    })),
    params: request.params.map((param) => ({
      ...param,
      key: resolve(param.key),
      value: resolve(param.value),
    })),
    body: resolvedBody,
    settings: {
      ...request.settings,
      timeoutMs: Number.isFinite(timeoutParsed)
        ? Math.min(600000, Math.max(1, timeoutParsed))
        : request.settings.timeoutMs,
      maxRedirects: Number.isFinite(redirectsParsed)
        ? Math.min(50, Math.max(0, redirectsParsed))
        : request.settings.maxRedirects,
      httpVersion: resolve(request.settings.httpVersion),
    },
    auth: resolveAuthStrings(request.auth, resolve),
  };
}

export function buildSendDocumentWithContext(
  collection: CollectionModel,
  request: RequestModel,
  context: SendBuildContext = {},
): BuiltSendDocument {
  const scope = apiBuildVariableScope({
    request,
    collection,
    environment: context.environment,
    globals: context.globals,
    runVariables: context.runVariables,
    resolvedSecrets: context.resolvedSecrets,
    secretNames: context.secretNames,
  });
  const resolve = (value: string) => scope.resolve(value);
  const resolved = resolveRequestStrings(request, resolve);
  const resolvedCollectionAuth = resolveAuthStrings(collection.auth, resolve);
  const auth = effectiveAuth(resolved.auth, resolvedCollectionAuth);
  const headers: JsonMap[] = resolved.headers
    .filter((header) => header.enabled && header.key !== '')
    .map((header) => ({ name: header.key, value: header.value }));
  const ensureHeader = (name: string, value: string) => {
    if (
      headers.some(
        (header) => String(header.name).toLowerCase() === name.toLowerCase(),
      )
    ) {
      return;
    }
    headers.push({ name, value });
  };
  for (const header of requestAutoHeaders(
    resolved,
    resolvedCollectionAuth,
    context.oauthToken,
  )) {
    if (header.enabled && !header.overridden) {
      ensureHeader(header.name, header.value);
    }
  }

  let url = mergeUrlParams(resolved.url, resolved.params);
  if (auth.type === 'apikey' && auth.apiKeyName && !auth.apiKeyInHeader) {
    const separator = url.includes('?') ? '&' : '?';
    url += `${separator}${encodeQueryComponent(auth.apiKeyName)}=${encodeQueryComponent(auth.apiKeyValue)}`;
  }
  const document: JsonMap = {
    method:
      resolved.body.mode === 'graphql'
        ? 'POST'
        : resolved.method.toUpperCase(),
    url,
    headers,
    body: bodyWireJson(resolved.body),
    settings: settingsToRaw(resolved.settings),
  };
  if (auth.type === 'digest') {
    document.auth = {
      type: 'digest',
      username: auth.username,
      password: auth.password,
    };
  }
  const contextId = collection.docId || str(collection.raw.id);
  if (contextId) document.context_id = contextId;
  return { document, scope, auth };
}

export function buildSendDocument(
  collection: CollectionModel,
  request: RequestModel,
  context?: SendBuildContext,
): JsonMap {
  return buildSendDocumentWithContext(collection, request, context).document;
}

export function requestPath(
  collection: CollectionModel,
  itemId: string,
): { folderId: string | null; path: string } {
  const folder = parentFolder(collection, itemId);
  if (!folder) return { folderId: null, path: '' };
  const findPath = (items: ApiItemModel[], prefix: string[]): string | null => {
    for (const item of items) {
      if (item.kind !== 'folder') continue;
      const path = [...prefix, item.name];
      if (item.id === folder.id) return path.join(' / ');
      const nested = findPath(item.items, path);
      if (nested != null) return nested;
    }
    return null;
  };
  return { folderId: folder.id, path: findPath(collection.items, []) ?? '' };
}
