import type {
  ApiCollectionDocument,
  MqttPayloadEncoding,
  MqttProtocolVersion,
  MqttQos,
  SocketIoTransportMode,
  SocketIoVersion,
} from '@shared/contract';
import {
  normalizeSocketIoTransportMode,
  normalizeSocketIoVersion,
} from '@shared/socketio-protocol';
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
  buildGraphqlWirePayload,
  effectiveGraphqlOperationName,
  graphqlVariablesError,
  normalizeGraphqlSseMethod,
  normalizeGraphqlSubscriptionTransport,
  persistedQueryIdError,
  validateGraphqlQuery,
  type GraphqlSseMethod,
  type GraphqlSubscriptionTransport,
} from './api/graphql';
import { GRAPHQL_INCREMENTAL_ACCEPT } from './api/graphql-incremental';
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
  /** URL query entry written without `=` (`?wsdl`), kept that way when sent. */
  bare?: boolean;
  id?: string;
  key: string;
  value: string;
  enabled: boolean;
  secret?: boolean;
  dataType?: KeyValueDataType;
};

export type BodyMode =
  | 'none'
  | 'raw'
  | 'json'
  | 'base64'
  | 'multipart'
  | 'graphql'
  | 'grpc'
  | 'websocket'
  | 'socketio'
  | 'mqtt';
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
export type WebSocketMessageKind = 'text' | 'binary';

export interface WebSocketMessageModel {
  id: string;
  name: string;
  kind: WebSocketMessageKind;
  /** UTF-8 text for `text`, base64 bytes for `binary`. */
  payload: string;
}

export interface SocketIoEventModel {
  id: string;
  name: string;
  event: string;
  /** JSON array text for the event arguments. */
  args: string;
  namespace: string;
  ack: boolean;
}

export interface MqttSubscriptionModel {
  id: string;
  topic: string;
  qos: MqttQos;
  enabled: boolean;
}

export interface MqttMessageModel {
  id: string;
  name: string;
  topic: string;
  payload: string;
  payloadEncoding: MqttPayloadEncoding;
  qos: MqttQos;
  retain: boolean;
}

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
  /** Request incremental delivery (`@defer`/`@stream`) via multipart/SSE. */
  graphqlIncremental: boolean;
  /** Subscription transport preference: Auto (WS then SSE), WebSocket or SSE. */
  graphqlSubscriptionTransport: GraphqlSubscriptionTransport;
  /** SSE request method preference: Auto (POST then GET), POST or GET. */
  graphqlSseMethod: GraphqlSseMethod;
  grpcMode: GrpcCallMode;
  grpcSchemaName: string;
  grpcSchemaText: string;
  grpcMessageName: string;
  grpcMetadata: string;
  grpcCompression: string;
  grpcTransport: string;
  /** TLS toggle for gRPC targets (reflection; bare host:port targets). */
  grpcTls: boolean;
  /** Custom root CA PEM or file path for gRPC reflection/sends. */
  grpcRootCa: string;
  /** Client certificate PEM or file path for mTLS. */
  grpcClientCert: string;
  /** Client private key PEM, secret reference or file path (never logged). */
  grpcClientKey: string;
  /** TLS server-name override (SNI/hostname verification). */
  grpcServerName: string;
  /** Comma or newline separated Sec-WebSocket-Protocol offers. */
  websocketSubprotocols: string;
  /** Saved outgoing WebSocket message presets persisted with the request. */
  websocketMessages: WebSocketMessageModel[];
  socketioVersion: SocketIoVersion;
  /** Transport selection: auto (WS then polling + upgrade), websocket or polling. */
  socketioTransport: SocketIoTransportMode;
  /** Retry unexpected disconnects with exponential backoff. */
  socketioReconnect: boolean;
  socketioReconnectMaxAttempts: number;
  /** Comma or newline separated Socket.IO namespaces (default `/`). */
  socketioNamespaces: string;
  /** JSON object text sent as the Socket.IO auth payload. */
  socketioAuth: string;
  socketioEventNamespace: string;
  socketioEventName: string;
  /** JSON array text for the composer arguments. */
  socketioEventArgs: string;
  socketioEvents: SocketIoEventModel[];
  mqttClientId: string;
  mqttUsername: string;
  mqttPassword: string;
  /** MQTT 5 enhanced authentication method (for example SCRAM-SHA-256). */
  mqttAuthenticationMethod: string;
  /** Base64-encoded MQTT 5 initial Authentication Data (sensitive like password). */
  mqttAuthenticationData: string;
  mqttKeepalive: number;
  mqttProtocolVersion: MqttProtocolVersion;
  mqttCleanSession: boolean;
  mqttSessionExpiryInterval: number;
  mqttReceiveMaximum: number;
  mqttMaximumPacketSize: number;
  mqttTopicAliasMaximum: number;
  mqttWillEnabled: boolean;
  mqttWillTopic: string;
  mqttWillPayload: string;
  mqttWillPayloadEncoding: MqttPayloadEncoding;
  mqttWillQos: MqttQos;
  mqttWillRetain: boolean;
  mqttWillDelayInterval: number;
  mqttWillMessageExpiryInterval: number;
  mqttWillContentType: string;
  mqttWillResponseTopic: string;
  mqttWillCorrelationData: string;
  mqttWillUserProperties: KeyValue[];
  mqttSubscriptions: MqttSubscriptionModel[];
  mqttPublishTopic: string;
  mqttPublishPayload: string;
  mqttPublishPayloadEncoding: MqttPayloadEncoding;
  mqttPublishQos: MqttQos;
  mqttPublishRetain: boolean;
  mqttPublishContentType: string;
  mqttPublishResponseTopic: string;
  mqttPublishCorrelationData: string;
  mqttPublishMessageExpiryInterval: number;
  mqttPublishTopicAlias: number;
  mqttPublishPayloadFormatIndicator: boolean;
  mqttPublishUserProperties: KeyValue[];
  mqttMessages: MqttMessageModel[];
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

export type ApiOAuth2Grant =
  | 'clientCredentials'
  | 'password'
  | 'refreshToken'
  | 'authorizationCode'
  | 'authorizationCodePkce'
  | 'implicit'
  | 'manual';

export type ApiOAuth1AddTo = 'header' | 'body';
export type ApiJwtAddTo = 'header' | 'query';
export type ApiAwsAttachment = 'header' | 'presigned';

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
  // OAuth 2.0 extended
  oauthAuthorizationUrl: string;
  oauthCallbackUrl: string;
  oauthHeaderPrefix: string;
  oauthTokenType: 'accessToken' | 'idToken';
  oauthCodeChallengeMethod: 'S256' | 'plain';
  oauthState: string;
  /** Extra form parameters appended to OAuth 2.0 token requests. */
  oauthCustomTokenParams: KeyValue[];
  /** Extra HTTP headers appended to OAuth 2.0 token requests. */
  oauthCustomTokenHeaders: KeyValue[];
  // Digest
  digestAlgorithm: string;
  digestQop: string;
  digestDisableRetry: boolean;
  // NTLM
  ntlmDomain: string;
  ntlmWorkstation: string;
  // OAuth 1.0
  oauth1ConsumerKey: string;
  oauth1ConsumerSecret: string;
  oauth1Token: string;
  oauth1TokenSecret: string;
  oauth1SignatureMethod: string;
  oauth1Realm: string;
  oauth1PrivateKey: string;
  oauth1AddTo: ApiOAuth1AddTo;
  oauth1IncludeBodyHash: boolean;
  oauth1AddEmptyParams: boolean;
  oauth1EncodeHeader: boolean;
  // Hawk
  hawkAuthId: string;
  hawkAuthKey: string;
  hawkAlgorithm: string;
  hawkUser: string;
  hawkNonce: string;
  hawkTimestamp: string;
  hawkExt: string;
  hawkApp: string;
  hawkDlg: string;
  hawkIncludePayloadHash: boolean;
  // AWS Signature v4
  awsAccessKey: string;
  awsSecretKey: string;
  awsSessionToken: string;
  awsRegion: string;
  awsService: string;
  awsProfile: string;
  awsAttachment: ApiAwsAttachment;
  awsExpiry: string;
  // Akamai EdgeGrid
  edgeGridAccessToken: string;
  edgeGridClientToken: string;
  edgeGridClientSecret: string;
  edgeGridHeaderPrefix: string;
  edgeGridNonce: string;
  edgeGridTimestamp: string;
  // Atlassian ASAP
  asapIssuer: string;
  asapAudience: string;
  asapKeyId: string;
  asapSubject: string;
  asapAdditionalClaims: string;
  asapPrivateKey: string;
  asapAlgorithm: string;
  asapExpiry: string;
  // JWT Bearer
  jwtAlgorithm: string;
  jwtSecret: string;
  jwtSecretBase64: boolean;
  jwtPayload: string;
  jwtHeaders: string;
  jwtAddTo: ApiJwtAddTo;
  jwtHeaderName: string;
  jwtPrefix: string;
  jwtQueryParam: string;
  // Custom / raw header
  customHeaderName: string;
  customHeaderValue: string;
}

export interface ApiScriptsModel {
  preRequest: string;
  postResponse: string;
}

export function emptyScripts(): ApiScriptsModel {
  return { preRequest: '', postResponse: '' };
}

function scriptText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map((entry) => (typeof entry === 'string' ? entry : '')).join('\n');
  }
  if (value == null) return '';
  return String(value);
}

export function parseScripts(rawValue: unknown): ApiScriptsModel {
  const raw = map(rawValue);
  const pre =
    raw['preRequest'] ??
    raw['pre_request'] ??
    raw['prerequest'] ??
    raw['preRequestScript'] ??
    raw['pre_request_script'];
  const post =
    raw['postResponse'] ??
    raw['post_response'] ??
    raw['postResponseScript'] ??
    raw['post_response_script'] ??
    raw['post-response'] ??
    raw['test'];
  return {
    preRequest: scriptText(pre),
    postResponse: scriptText(post),
  };
}

/** Read canonical `scripts` first, falling back to legacy top-level keys. */
export function parseScriptsFromRaw(rawValue: unknown): ApiScriptsModel {
  const raw = map(rawValue);
  const nestedRaw = raw['scripts'];
  const nested = parseScripts(nestedRaw);
  const top = parseScripts(raw);
  const nestedMap = map(nestedRaw);
  const hasNestedPre =
    nestedMap['preRequest'] != null ||
    nestedMap['pre_request'] != null ||
    nestedMap['prerequest'] != null ||
    nestedMap['preRequestScript'] != null ||
    nestedMap['pre_request_script'] != null;
  const hasNestedPost =
    nestedMap['postResponse'] != null ||
    nestedMap['post_response'] != null ||
    nestedMap['post-response'] != null ||
    nestedMap['postResponseScript'] != null ||
    nestedMap['post_response_script'] != null ||
    nestedMap['test'] != null;
  return {
    preRequest: hasNestedPre ? nested.preRequest : top.preRequest,
    postResponse: hasNestedPost ? nested.postResponse : top.postResponse,
  };
}

export function scriptsToRaw(scripts: ApiScriptsModel): JsonMap {
  return {
    preRequest: scripts.preRequest,
    postResponse: scripts.postResponse,
  };
}

export function hasApiScripts(scripts: ApiScriptsModel): boolean {
  return scripts.preRequest.trim() !== '' || scripts.postResponse.trim() !== '';
}

function stripLegacyScriptFields(raw: JsonMap): JsonMap {
  const next = { ...raw };
  for (const key of [
    'preRequestScript',
    'postResponseScript',
    'pre_request_script',
    'post_response_script',
    'preRequest',
    'postResponse',
    'pre_request',
    'post_response',
  ]) {
    delete next[key];
  }
  return next;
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
  scripts: ApiScriptsModel;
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
  scripts: ApiScriptsModel;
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
  scripts: ApiScriptsModel;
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
        ...(bool(entry.bare, false) ? { bare: true } : {}),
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
    ...(row.bare ? { bare: true } : {}),
  };
}

function parseOAuthRequestKeyValues(...values: unknown[]): KeyValue[] {
  for (const value of values) {
    if (value == null || value === '') continue;
    let decoded: unknown = value;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed) continue;
      try {
        decoded = JSON.parse(trimmed);
      } catch {
        continue;
      }
    }
    if (Array.isArray(decoded)) {
      const rows = parseKeyValues(decoded);
      if (rows.length > 0) return rows;
    } else if (decoded && typeof decoded === 'object') {
      const rows = Object.entries(decoded as Record<string, unknown>).map(
        ([key, entry]) => ({
          key,
          value: str(entry),
          enabled: true,
        }),
      );
      if (rows.length > 0) return rows;
    }
  }
  return [];
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

export const AUTH_TYPE_VALUES = [
  'inherit',
  'none',
  'session',
  'basic',
  'bearer',
  'jwtBearer',
  'apikey',
  'oauth2',
  'digest',
  'ntlm',
  'oauth1',
  'hawk',
  'awsSignature',
  'akamaiEdgeGrid',
  'asap',
  'custom',
] as const;

export function emptyAuth(type = 'none'): ApiAuthModel {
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
    oauthAuthorizationUrl: '',
    oauthCallbackUrl: '',
    oauthHeaderPrefix: 'Bearer',
    oauthTokenType: 'accessToken',
    oauthCodeChallengeMethod: 'S256',
    oauthState: '',
    oauthCustomTokenParams: [],
    oauthCustomTokenHeaders: [],
    digestAlgorithm: 'MD5',
    digestQop: 'auth',
    digestDisableRetry: false,
    ntlmDomain: '',
    ntlmWorkstation: '',
    oauth1ConsumerKey: '',
    oauth1ConsumerSecret: '',
    oauth1Token: '',
    oauth1TokenSecret: '',
    oauth1SignatureMethod: 'HMAC-SHA256',
    oauth1Realm: '',
    oauth1PrivateKey: '',
    oauth1AddTo: 'header',
    oauth1IncludeBodyHash: false,
    oauth1AddEmptyParams: false,
    oauth1EncodeHeader: false,
    hawkAuthId: '',
    hawkAuthKey: '',
    hawkAlgorithm: 'sha256',
    hawkUser: '',
    hawkNonce: '',
    hawkTimestamp: '',
    hawkExt: '',
    hawkApp: '',
    hawkDlg: '',
    hawkIncludePayloadHash: false,
    awsAccessKey: '',
    awsSecretKey: '',
    awsSessionToken: '',
    awsRegion: 'us-east-1',
    awsService: 'execute-api',
    awsProfile: '',
    awsAttachment: 'header',
    awsExpiry: '3600',
    edgeGridAccessToken: '',
    edgeGridClientToken: '',
    edgeGridClientSecret: '',
    edgeGridHeaderPrefix: 'EG1-HMAC-SHA256',
    edgeGridNonce: '',
    edgeGridTimestamp: '',
    asapIssuer: '',
    asapAudience: '',
    asapKeyId: '',
    asapSubject: '',
    asapAdditionalClaims: '',
    asapPrivateKey: '',
    asapAlgorithm: 'RS256',
    asapExpiry: '3600',
    jwtAlgorithm: 'HS256',
    jwtSecret: '',
    jwtSecretBase64: false,
    jwtPayload: '{\n  "sub": ""\n}',
    jwtHeaders: '{}',
    jwtAddTo: 'header',
    jwtHeaderName: 'Authorization',
    jwtPrefix: 'Bearer',
    jwtQueryParam: 'token',
    customHeaderName: 'Authorization',
    customHeaderValue: '',
  };
}

function normalizeAuthKind(raw: string): string | null {
  const normalized = raw.trim().toLowerCase().replace(/[\s_-]+/g, '');
  switch (normalized) {
    case '':
    case 'none':
    case 'noauth':
      return 'none';
    case 'inherit':
    case 'inherited':
      return 'inherit';
    case 'session':
      return 'session';
    case 'basic':
    case 'basicauth':
      return 'basic';
    case 'bearer':
    case 'bearertoken':
      return 'bearer';
    case 'jwt':
    case 'jwtbearer':
    case 'jwtb':
      return 'jwtBearer';
    case 'apikey':
    case 'apikeyheader':
      return 'apikey';
    case 'oauth2':
    case 'oauth20':
      return 'oauth2';
    case 'digest':
    case 'digestauth':
      return 'digest';
    case 'ntlm':
    case 'ntlmauth':
      return 'ntlm';
    case 'oauth1':
    case 'oauth10':
      return 'oauth1';
    case 'hawk':
    case 'hawkauth':
      return 'hawk';
    case 'aws':
    case 'aws4':
    case 'awsv4':
    case 'aws-sigv4':
    case 'awssignature':
    case 'awssignaturev4':
    case 'awssigv4':
      return 'awsSignature';
    case 'akamai':
    case 'akamaiedgegrid':
    case 'edgegrid':
      return 'akamaiEdgeGrid';
    case 'asap':
    case 'atlassianasap':
      return 'asap';
    case 'custom':
    case 'customheader':
    case 'raw':
    case 'rawauth':
    case 'header':
      return 'custom';
    default:
      return null;
  }
}

export function parseAuth(rawValue: unknown, warnings?: string[]): ApiAuthModel {
  const raw = map(rawValue);
  const rawType = str(raw.type).trim();
  const folded = rawType.toLowerCase().replace(/[\s_-]+/g, '');
  const parsed = normalizeAuthKind(rawType);
  if (parsed == null) {
    warnings?.push(`Unsupported auth type "${rawType}"; kept as none.`);
  }
  const arrayType =
    folded ||
    rawType.toLowerCase().replace(/[\s-]+/g, '_') ||
    'none';
  const arrayFields = list(raw[arrayType])
    .map((entry) => map(entry))
    .filter((entry) => Object.keys(entry).length > 0);
  const field = (name: string): string => {
    const direct = nullableString(raw[name]);
    if (direct != null) return direct;
    for (const item of arrayFields) {
      if (str(item.key) === name) return str(item.value);
    }
    return '';
  };
  const config =
    raw.config && typeof raw.config === 'object' && !Array.isArray(raw.config)
      ? map(raw.config)
      : {};
  const signing =
    raw.signing && typeof raw.signing === 'object' && !Array.isArray(raw.signing)
      ? map(raw.signing)
      : {};
  const attachment =
    raw.attachment && typeof raw.attachment === 'object' && !Array.isArray(raw.attachment)
      ? map(raw.attachment)
      : {};
  const configStr = (name: string): string => {
    const value = config[name];
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    return '';
  };
  const pick = (...names: string[]): string => {
    for (const name of names) {
      const value = field(name);
      if (value !== '') return value;
    }
    return '';
  };
  const pickBool = (fallback: boolean, ...names: string[]): boolean => {
    for (const name of names) {
      const direct = raw[name];
      if (typeof direct === 'boolean' || typeof direct === 'number') {
        return bool(direct, fallback);
      }
      const value = field(name);
      if (value !== '') return bool(value, fallback);
    }
    return fallback;
  };
  const oauthField = (name: string, internalKey: string, aliases: string[] = []): string => {
    const value = pick(name, ...aliases);
    return value || str(raw[internalKey]);
  };
  const oauthConfigField = (
    name: string,
    internalKey: string,
    aliases: string[] = [],
    configNames: string[] = [],
  ): string => {
    const value = pick(name, ...aliases);
    if (value !== '') return value;
    if (internalKey && str(raw[internalKey]) !== '') return str(raw[internalKey]);
    for (const configName of configNames) {
      const found = configStr(configName);
      if (found !== '') return found;
    }
    return '';
  };
  const keyLocationRaw = (pick('in', 'api_key_in', 'placement', 'addTo') || 'header')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  const postmanTokenUrl = pick('accessTokenUrl', 'authUrl', 'oauth_token_url');
  const grantRaw = (pick('grant_type', 'grantType', 'oauth_grant') || configStr('grantType'))
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
  const oauthGrant: ApiOAuth2Grant =
    grantRaw === 'password' || grantRaw === 'passwordcredentials'
      ? 'password'
      : grantRaw === 'refreshtoken'
        ? 'refreshToken'
        : grantRaw === 'authorizationcodepkce' ||
            grantRaw === 'authorizationcodewithpkce' ||
            grantRaw === 'pkce'
          ? 'authorizationCodePkce'
          : grantRaw === 'implicit'
            ? 'implicit'
            : grantRaw === 'authorizationcode' || grantRaw === 'code'
              ? 'authorizationCode'
              : grantRaw === 'manual' || grantRaw === 'manualtoken'
                ? 'manual'
                : 'clientCredentials';
  const oauthTime = (key: string): string | null => {
    const value = raw[key];
    if (value == null) return null;
    const time = Date.parse(String(value));
    return Number.isFinite(time) ? new Date(time).toISOString() : null;
  };
  const signatureMethodRaw = (
    pick(
      'signatureMethod',
      'signature_method',
      'oauth1_signature_method',
    ) || str(signing['signatureMethod'])
  ).toUpperCase();
  const oauth1SignatureMethod = [
    'HMAC-SHA1',
    'HMAC-SHA256',
    'HMAC-SHA512',
    'PLAINTEXT',
    'RSA-SHA1',
    'RSA-SHA256',
    'RSA-SHA512',
  ].includes(signatureMethodRaw)
    ? signatureMethodRaw
    : 'HMAC-SHA256';
  const jwtAlgorithmRaw = pick('algorithm', 'jwt_algorithm').toUpperCase();
  const jwtAlgorithms = [
    'HS256',
    'HS384',
    'HS512',
    'RS256',
    'RS384',
    'RS512',
    'ES256',
    'ES384',
    'ES512',
    'PS256',
    'PS384',
    'PS512',
  ];
  const jwtAlgorithm = jwtAlgorithms.includes(jwtAlgorithmRaw)
    ? jwtAlgorithmRaw
    : 'HS256';
  const hawkAlgorithmRaw = pick('algorithm', 'hawk_algorithm').toLowerCase();
  const hawkAlgorithm =
    hawkAlgorithmRaw === 'sha1' || hawkAlgorithmRaw === 'sha-1' ? 'sha1' : 'sha256';
  const oauthTokenTypeRaw = (
    pick('tokenType', 'token_type', 'oauth_token_type', 'tokenSelection') ||
    configStr('tokenSelection')
  ).toLowerCase();
  const oauthCallbackUrl =
    pick(
      'callbackUrl',
      'redirectUri',
      'redirect_uri',
      'oauth_callback_url',
    ) || configStr('callbackUrl');
  const oauthAuthorizationUrl =
    pick(
      'authUrl',
      'authorizationUrl',
      'authorization_url',
      'oauth_authorization_url',
    ) || configStr('authUrl');
  const oauthTokenUrl =
    pick(
      'accessTokenUrl',
      'tokenUrl',
      'token_url',
      'oauth_token_url',
    ) ||
    configStr('tokenUrl') ||
    postmanTokenUrl;
  const digestAlgorithmRaw = pick('algorithm', 'digest_algorithm')
    .trim()
    .toUpperCase()
    .replace(/_/g, '-');
  const digestAlgorithms = [
    'MD5',
    'MD5-SESS',
    'SHA-256',
    'SHA-256-SESS',
    'SHA-512-256',
    'SHA-512-256-SESS',
  ];
  const digestAlgorithm = digestAlgorithms.includes(digestAlgorithmRaw)
    ? digestAlgorithmRaw.replace(/-SESS$/, '-sess').replace(/^MD5-SESS$/, 'MD5-sess')
    : 'MD5';
  const digestQop =
    pick('qop', 'digest_qop').trim().toLowerCase() === 'auth-int' ? 'auth-int' : 'auth';
  const asapAlgorithmRaw = pick('algorithm', 'asap_algorithm', 'alg').toUpperCase();
  const asapAlgorithms = [
    'RS256',
    'RS384',
    'RS512',
    'ES256',
    'ES384',
    'ES512',
    'PS256',
    'PS384',
    'PS512',
  ];
  const asapAlgorithm = asapAlgorithms.includes(asapAlgorithmRaw)
    ? asapAlgorithmRaw
    : 'RS256';
  const prefixValue = (fallback: string, ...names: string[]): string => {
    for (const name of names) {
      if (Object.prototype.hasOwnProperty.call(raw, name)) {
        const direct = raw[name];
        if (direct == null) return '';
        return String(direct);
      }
      for (const item of arrayFields) {
        if (str(item.key) === name) return str(item.value);
      }
    }
    return fallback;
  };
  const oauth1AddToRaw = pick(
    'addTo',
    'add_to',
    'oauth1_add_to',
    'parameterTransmission',
    'parameter_transmission',
  ).toLowerCase();
  const oauth1AddParamsToHeader = (() => {
    const direct = raw['addParamsToHeader'];
    if (typeof direct === 'boolean' || typeof direct === 'number') {
      return bool(direct, true);
    }
    const value = field('addParamsToHeader');
    return value === '' ? null : bool(value, true);
  })();
  const jwtAttachmentPrefixPresent = Object.prototype.hasOwnProperty.call(
    attachment,
    'prefix',
  );
  const jwtPrefixValue = jwtAttachmentPrefixPresent
    ? attachment['prefix'] == null
      ? ''
      : String(attachment['prefix'])
    : prefixValue('Bearer', 'prefix', 'headerPrefix', 'header_prefix', 'jwt_prefix');
  const jwtPlacementRaw = (
    str(attachment['placement']) ||
    pick('addTokenTo', 'add_to', 'jwt_add_to', 'jwt_in', 'placement')
  ).toLowerCase();
  const jwtAddTo =
    jwtPlacementRaw === 'query' ||
    jwtPlacementRaw === 'queryparams' ||
    jwtPlacementRaw === 'query_param' ||
    jwtPlacementRaw === 'queryparam'
      ? 'query'
      : 'header';
  const jwtHeaderName =
    str(attachment['headerName']) ||
    pick('headerName', 'header_name', 'jwt_header_name') ||
    'Authorization';
  const jwtQueryParam =
    str(attachment['paramName']) ||
    pick('queryParam', 'query_param', 'jwt_query_param', 'queryParamKey') ||
    'token';
  const awsAttachmentRaw = (
    pick(
      'attachment',
      'aws_attachment',
      'aws_attachment_mode',
      'addAuthDataTo',
    ) ||
    (typeof raw['attachment'] === 'string' ? String(raw['attachment']) : '')
  ).toLowerCase();
  const oauthCustomTokenParams = parseOAuthRequestKeyValues(
    raw['oauth_custom_token_params'],
    raw['oauthCustomTokenParams'],
    raw['customTokenParams'],
    raw['custom_token_params'],
    field('customTokenParams'),
    field('custom_token_params'),
    config['customTokenParams'],
    config['custom_token_params'],
  );
  const oauthCustomTokenHeaders = parseOAuthRequestKeyValues(
    raw['oauth_custom_token_headers'],
    raw['oauthCustomTokenHeaders'],
    raw['customTokenHeaders'],
    raw['custom_token_headers'],
    field('customTokenHeaders'),
    field('custom_token_headers'),
    config['customTokenHeaders'],
    config['custom_token_headers'],
  );
  return {
    type: parsed ?? 'none',
    username: pick('username') || configStr('username'),
    password: pick('password') || configStr('password'),
    token: pick('token', 'accessToken', 'access_token') || configStr('token'),
    apiKeyName: pick('key', 'apiKeyName', 'api_key_name'),
    apiKeyValue: pick('value', 'apiKeyValue', 'api_key_value'),
    apiKeyInHeader:
      keyLocationRaw !== 'query' &&
      keyLocationRaw !== 'queryparam' &&
      keyLocationRaw !== 'query_param' &&
      keyLocationRaw !== 'queryparams',
    oauthTokenUrl,
    oauthClientId: oauthConfigField(
      'clientId',
      'oauth_client_id',
      ['client_id', 'oauthClientId'],
      ['clientId'],
    ),
    oauthClientSecret: oauthConfigField(
      'clientSecret',
      'oauth_client_secret',
      ['client_secret', 'oauthClientSecret'],
      ['clientSecret'],
    ),
    oauthScope: oauthConfigField('scope', 'oauth_scope', ['oauthScope'], ['scope']),
    oauthGrant,
    oauthRefreshToken: oauthConfigField(
      'refreshToken',
      'oauth_refresh_token',
      ['refresh_token', 'oauthRefreshToken'],
      ['refreshToken'],
    ),
    oauthLastRefreshAt: oauthTime('oauth_last_refresh_at'),
    oauthAccessTokenExpiresAt: oauthTime('oauth_access_token_expires_at'),
    oauthAuthorizationUrl,
    oauthCallbackUrl,
    oauthHeaderPrefix: prefixValue(
      'Bearer',
      'headerPrefix',
      'header_prefix',
      'oauth_header_prefix',
      'tokenHeaderPrefix',
    ),
    oauthTokenType:
      oauthTokenTypeRaw === 'idtoken' ||
      oauthTokenTypeRaw === 'id_token' ||
      oauthTokenTypeRaw === 'id'
        ? 'idToken'
        : 'accessToken',
    oauthCodeChallengeMethod:
      (
        pick(
          'codeChallengeMethod',
          'code_challenge_method',
          'oauth_code_challenge_method',
          'challengeMethod',
        ) || configStr('challengeMethod')
      ).toLowerCase() === 'plain'
        ? 'plain'
        : 'S256',
    oauthState: pick('state', 'oauth_state') || configStr('state'),
    oauthCustomTokenParams,
    oauthCustomTokenHeaders,
    digestAlgorithm,
    digestQop,
    digestDisableRetry: pickBool(false, 'disableRetry', 'disable_retry', 'digest_disable_retry'),
    ntlmDomain: pick('domain', 'ntlm_domain'),
    ntlmWorkstation: pick('workstation', 'ntlm_workstation'),
    oauth1ConsumerKey: pick(
      'consumerKey',
      'consumer_key',
      'oauth1_consumer_key',
    ),
    oauth1ConsumerSecret: pick(
      'consumerSecret',
      'consumer_secret',
      'oauth1_consumer_secret',
    ),
    oauth1Token: pick('oauth1_token', 'accessToken', 'token'),
    oauth1TokenSecret:
      pick('oauth1_token_secret', 'tokenSecret', 'token_secret') ||
      (parsed === 'oauth1' ? pick('token') : ''),
    oauth1SignatureMethod,
    oauth1Realm: pick('realm', 'oauth1_realm'),
    oauth1PrivateKey:
      pick('privateKey', 'private_key', 'oauth1_private_key') ||
      str(signing['privateKey']),
    oauth1AddTo:
      oauth1AddToRaw === 'body' || oauth1AddParamsToHeader === false ? 'body' : 'header',
    oauth1IncludeBodyHash: pickBool(
      false,
      'includeBodyHash',
      'include_body_hash',
      'oauth1_include_body_hash',
    ),
    oauth1AddEmptyParams: pickBool(
      false,
      'addEmptyParams',
      'add_empty_params',
      'addEmptyParametersToSignature',
      'addEmptyParamsToSign',
      'oauth1_add_empty_params',
    ),
    oauth1EncodeHeader: pickBool(
      false,
      'encodeHeader',
      'encode_header',
      'encodeOAuthParametersInHeader',
      'encodeOAuthParamsInHeader',
      'oauth1_encode_header',
    ),
    hawkAuthId: pick('authId', 'auth_id', 'hawk_auth_id'),
    hawkAuthKey: pick('authKey', 'auth_key', 'hawk_auth_key'),
    hawkAlgorithm,
    hawkUser: pick('user', 'hawk_user'),
    hawkNonce: pick('nonce', 'hawk_nonce'),
    hawkTimestamp: pick('timestamp', 'hawk_timestamp'),
    hawkExt: pick('ext', 'hawk_ext'),
    hawkApp: pick('app', 'hawk_app'),
    hawkDlg: pick('dlg', 'hawk_dlg'),
    hawkIncludePayloadHash: pickBool(
      false,
      'includePayloadHash',
      'include_payload_hash',
      'hawk_include_payload_hash',
    ),
    awsAccessKey: pick('accessKey', 'accessKeyId', 'access_key', 'aws_access_key'),
    awsSecretKey: pick('secretKey', 'secretAccessKey', 'secret_key', 'aws_secret_key'),
    awsSessionToken: pick('sessionToken', 'session_token', 'aws_session_token'),
    awsRegion: pick('region', 'aws_region') || 'us-east-1',
    awsService: pick('service', 'aws_service') || 'execute-api',
    awsProfile: pick('profile', 'profileName', 'profile_name', 'aws_profile'),
    awsAttachment:
      awsAttachmentRaw === 'presigned' ||
      awsAttachmentRaw === 'presignedurl' ||
      awsAttachmentRaw === 'presigned_url' ||
      awsAttachmentRaw === 'queryparams' ||
      awsAttachmentRaw === 'query'
        ? 'presigned'
        : 'header',
    awsExpiry: pick('expiry', 'expirySeconds', 'expiry_seconds', 'aws_expiry') || '3600',
    edgeGridAccessToken: pick(
      'accessToken',
      'access_token',
      'edgegrid_access_token',
      'edge_grid_access_token',
    ),
    edgeGridClientToken: pick(
      'clientToken',
      'client_token',
      'edgegrid_client_token',
      'edge_grid_client_token',
    ),
    edgeGridClientSecret: pick(
      'clientSecret',
      'client_secret',
      'edgegrid_client_secret',
      'edge_grid_client_secret',
    ),
    edgeGridHeaderPrefix:
      pick('headerPrefix', 'header_prefix', 'edgegrid_header_prefix') ||
      'EG1-HMAC-SHA256',
    edgeGridNonce: pick('nonce', 'edgegrid_nonce'),
    edgeGridTimestamp: pick('timestamp', 'edgegrid_timestamp'),
    asapIssuer: pick('issuer', 'iss', 'asap_issuer'),
    asapAudience: pick('audience', 'aud', 'asap_audience'),
    asapKeyId: pick('keyId', 'key_id', 'kid', 'asap_key_id'),
    asapSubject: pick('subject', 'sub', 'asap_subject'),
    asapAdditionalClaims: pick(
      'additionalClaims',
      'additional_claims',
      'asap_additional_claims',
    ),
    asapPrivateKey: pick('privateKey', 'private_key', 'asap_private_key'),
    asapAlgorithm,
    asapExpiry:
      pick('expiry', 'expirySeconds', 'exp', 'asap_expiry') || '3600',
    jwtAlgorithm,
    jwtSecret: pick(
      'secret',
      'secretKey',
      'secret_key',
      'signingKey',
      'jwt_secret',
    ),
    jwtSecretBase64: pickBool(
      false,
      'secretBase64',
      'secretBase64Encoded',
      'isSecretBase64Encoded',
      'secret_base64',
      'jwt_secret_base64',
    ),
    jwtPayload: pick('payload', 'claims', 'jwt_payload') || '{\n  "sub": ""\n}',
    jwtHeaders: pick('headers', 'jwtHeader', 'jwt_headers') || '{}',
    jwtAddTo,
    jwtHeaderName,
    jwtPrefix: jwtPrefixValue,
    jwtQueryParam,
    customHeaderName:
      pick('headerName', 'header_name', 'custom_header_name', 'name') ||
      (parsed === 'custom' ? pick('key') : '') ||
      'Authorization',
    customHeaderValue:
      pick('headerValue', 'header_value', 'custom_header_value') ||
      (parsed === 'custom' ? pick('value') : ''),
  };
}

export function authToRaw(auth: ApiAuthModel): JsonMap {
  return {
    type: auth.type,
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
    oauth_authorization_url: auth.oauthAuthorizationUrl,
    oauth_callback_url: auth.oauthCallbackUrl,
    oauth_header_prefix: auth.oauthHeaderPrefix,
    oauth_token_type: auth.oauthTokenType,
    oauth_code_challenge_method: auth.oauthCodeChallengeMethod,
    oauth_state: auth.oauthState,
    oauth_custom_token_params: auth.oauthCustomTokenParams.map(keyValueToRaw),
    oauth_custom_token_headers: auth.oauthCustomTokenHeaders.map(keyValueToRaw),
    digest_algorithm: auth.digestAlgorithm,
    digest_qop: auth.digestQop,
    digest_disable_retry: auth.digestDisableRetry,
    ntlm_domain: auth.ntlmDomain,
    ntlm_workstation: auth.ntlmWorkstation,
    oauth1_consumer_key: auth.oauth1ConsumerKey,
    oauth1_consumer_secret: auth.oauth1ConsumerSecret,
    oauth1_token: auth.oauth1Token,
    oauth1_token_secret: auth.oauth1TokenSecret,
    oauth1_signature_method: auth.oauth1SignatureMethod,
    oauth1_realm: auth.oauth1Realm,
    oauth1_private_key: auth.oauth1PrivateKey,
    oauth1_add_to: auth.oauth1AddTo,
    oauth1_include_body_hash: auth.oauth1IncludeBodyHash,
    oauth1_add_empty_params: auth.oauth1AddEmptyParams,
    oauth1_encode_header: auth.oauth1EncodeHeader,
    hawk_auth_id: auth.hawkAuthId,
    hawk_auth_key: auth.hawkAuthKey,
    hawk_algorithm: auth.hawkAlgorithm,
    hawk_user: auth.hawkUser,
    hawk_nonce: auth.hawkNonce,
    hawk_timestamp: auth.hawkTimestamp,
    hawk_ext: auth.hawkExt,
    hawk_app: auth.hawkApp,
    hawk_dlg: auth.hawkDlg,
    hawk_include_payload_hash: auth.hawkIncludePayloadHash,
    aws_access_key: auth.awsAccessKey,
    aws_secret_key: auth.awsSecretKey,
    aws_session_token: auth.awsSessionToken,
    aws_region: auth.awsRegion,
    aws_service: auth.awsService,
    aws_profile: auth.awsProfile,
    aws_attachment: auth.awsAttachment,
    aws_expiry: auth.awsExpiry,
    edgegrid_access_token: auth.edgeGridAccessToken,
    edgegrid_client_token: auth.edgeGridClientToken,
    edgegrid_client_secret: auth.edgeGridClientSecret,
    edgegrid_header_prefix: auth.edgeGridHeaderPrefix,
    edgegrid_nonce: auth.edgeGridNonce,
    edgegrid_timestamp: auth.edgeGridTimestamp,
    asap_issuer: auth.asapIssuer,
    asap_audience: auth.asapAudience,
    asap_key_id: auth.asapKeyId,
    asap_subject: auth.asapSubject,
    asap_additional_claims: auth.asapAdditionalClaims,
    asap_private_key: auth.asapPrivateKey,
    asap_algorithm: auth.asapAlgorithm,
    asap_expiry: auth.asapExpiry,
    jwt_algorithm: auth.jwtAlgorithm,
    jwt_secret: auth.jwtSecret,
    jwt_secret_base64: auth.jwtSecretBase64,
    jwt_payload: auth.jwtPayload,
    jwt_headers: auth.jwtHeaders,
    jwt_add_to: auth.jwtAddTo,
    jwt_header_name: auth.jwtHeaderName,
    jwt_prefix: auth.jwtPrefix,
    jwt_query_param: auth.jwtQueryParam,
    custom_header_name: auth.customHeaderName,
    custom_header_value: auth.customHeaderValue,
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
    case 'ntlm':
      return !!auth.username || !!auth.password;
    case 'bearer':
      return !!auth.token;
    case 'jwtBearer':
      return !!auth.jwtSecret && !!auth.jwtPayload.trim();
    case 'apikey':
      return !!auth.apiKeyName;
    case 'oauth2':
      if (auth.oauthGrant === 'manual') return !!auth.token;
      if (
        auth.oauthGrant === 'authorizationCode' ||
        auth.oauthGrant === 'authorizationCodePkce' ||
        auth.oauthGrant === 'implicit'
      ) {
        return !!auth.oauthAuthorizationUrl && !!auth.oauthClientId && !!auth.token;
      }
      return (
        !!auth.oauthTokenUrl &&
        (!!auth.oauthClientId ||
          (auth.oauthGrant === 'refreshToken' && !!auth.oauthRefreshToken))
      );
    case 'oauth1':
      return !!auth.oauth1ConsumerKey && !!auth.oauth1SignatureMethod;
    case 'hawk':
      return !!auth.hawkAuthId && !!auth.hawkAuthKey;
    case 'awsSignature':
      return (
        (!!auth.awsAccessKey && !!auth.awsSecretKey) || !!auth.awsProfile
      );
    case 'akamaiEdgeGrid':
      return (
        !!auth.edgeGridAccessToken &&
        !!auth.edgeGridClientToken &&
        !!auth.edgeGridClientSecret
      );
    case 'asap':
      return (
        !!auth.asapIssuer &&
        !!auth.asapAudience &&
        !!auth.asapKeyId &&
        !!auth.asapPrivateKey
      );
    case 'custom':
      return !!auth.customHeaderName && !!auth.customHeaderValue;
    default:
      return false;
  }
}

export function authAuthorizationValue(auth: ApiAuthModel): string | null {
  switch (auth.type) {
    case 'oauth2':
    case 'bearer': {
      const token = normalizeApiBearerToken(auth.token);
      if (!token) return null;
      const prefix =
        auth.type === 'oauth2' ? auth.oauthHeaderPrefix.trim() : 'Bearer';
      return prefix ? `${prefix} ${token}` : token;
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
    oauthAuthorizationUrl: resolve(auth.oauthAuthorizationUrl),
    oauthCallbackUrl: resolve(auth.oauthCallbackUrl),
    oauthHeaderPrefix: resolve(auth.oauthHeaderPrefix),
    oauthState: resolve(auth.oauthState),
    oauthCustomTokenParams: auth.oauthCustomTokenParams.map((row) => ({
      ...row,
      key: resolve(row.key),
      value: resolve(row.value),
    })),
    oauthCustomTokenHeaders: auth.oauthCustomTokenHeaders.map((row) => ({
      ...row,
      key: resolve(row.key),
      value: resolve(row.value),
    })),
    ntlmDomain: resolve(auth.ntlmDomain),
    ntlmWorkstation: resolve(auth.ntlmWorkstation),
    oauth1ConsumerKey: resolve(auth.oauth1ConsumerKey),
    oauth1ConsumerSecret: resolve(auth.oauth1ConsumerSecret),
    oauth1Token: resolve(auth.oauth1Token),
    oauth1TokenSecret: resolve(auth.oauth1TokenSecret),
    oauth1Realm: resolve(auth.oauth1Realm),
    oauth1PrivateKey: resolve(auth.oauth1PrivateKey),
    hawkAuthId: resolve(auth.hawkAuthId),
    hawkAuthKey: resolve(auth.hawkAuthKey),
    hawkUser: resolve(auth.hawkUser),
    hawkNonce: resolve(auth.hawkNonce),
    hawkTimestamp: resolve(auth.hawkTimestamp),
    hawkExt: resolve(auth.hawkExt),
    hawkApp: resolve(auth.hawkApp),
    hawkDlg: resolve(auth.hawkDlg),
    awsAccessKey: resolve(auth.awsAccessKey),
    awsSecretKey: resolve(auth.awsSecretKey),
    awsSessionToken: resolve(auth.awsSessionToken),
    awsRegion: resolve(auth.awsRegion),
    awsService: resolve(auth.awsService),
    awsProfile: resolve(auth.awsProfile),
    awsExpiry: resolve(auth.awsExpiry),
    edgeGridAccessToken: resolve(auth.edgeGridAccessToken),
    edgeGridClientToken: resolve(auth.edgeGridClientToken),
    edgeGridClientSecret: resolve(auth.edgeGridClientSecret),
    edgeGridHeaderPrefix: resolve(auth.edgeGridHeaderPrefix),
    edgeGridNonce: resolve(auth.edgeGridNonce),
    edgeGridTimestamp: resolve(auth.edgeGridTimestamp),
    asapIssuer: resolve(auth.asapIssuer),
    asapAudience: resolve(auth.asapAudience),
    asapKeyId: resolve(auth.asapKeyId),
    asapSubject: resolve(auth.asapSubject),
    asapAdditionalClaims: resolve(auth.asapAdditionalClaims),
    asapPrivateKey: resolve(auth.asapPrivateKey),
    asapExpiry: resolve(auth.asapExpiry),
    jwtSecret: resolve(auth.jwtSecret),
    jwtPayload: resolve(auth.jwtPayload),
    jwtHeaders: resolve(auth.jwtHeaders),
    jwtHeaderName: resolve(auth.jwtHeaderName),
    jwtPrefix: resolve(auth.jwtPrefix),
    jwtQueryParam: resolve(auth.jwtQueryParam),
    customHeaderName: resolve(auth.customHeaderName),
    customHeaderValue: resolve(auth.customHeaderValue),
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

function parseWebSocketSubprotocols(raw: unknown): string {
  if (Array.isArray(raw)) {
    return raw
      .map((entry) => str(entry).trim())
      .filter(Boolean)
      .join(', ');
  }
  return str(raw).trim();
}

function parseWebSocketMessage(rawValue: unknown, index: number): WebSocketMessageModel | null {
  if (typeof rawValue === 'string') {
    return {
      id: newId('wsm'),
      name: `Message ${index + 1}`,
      kind: 'text',
      payload: rawValue,
    };
  }
  const raw = map(rawValue);
  if (Object.keys(raw).length === 0) return null;
  const kindRaw = str(raw.kind ?? raw.mode ?? raw.type, 'text').trim().toLowerCase();
  const kind: WebSocketMessageKind = kindRaw === 'binary' || kindRaw === 'base64' ? 'binary' : 'text';
  const payload =
    kind === 'binary'
      ? str(raw.payload ?? raw.base64 ?? raw.data)
      : str(raw.payload ?? raw.text ?? raw.data);
  return {
    id: str(raw.id) || newId('wsm'),
    name: str(raw.name) || `Message ${index + 1}`,
    kind,
    payload,
  };
}

export function parseWebSocketMessages(raw: unknown): WebSocketMessageModel[] {
  return list(raw)
    .map((entry, index) => parseWebSocketMessage(entry, index))
    .filter((entry): entry is WebSocketMessageModel => entry !== null);
}

function websocketMessageToRaw(message: WebSocketMessageModel): JsonMap {
  return {
    id: message.id,
    name: message.name,
    kind: message.kind,
    payload: message.payload,
  };
}

function parseSocketIoNamespacesValue(raw: unknown): string {
  if (Array.isArray(raw)) {
    return raw
      .map((entry) => str(entry).trim())
      .filter(Boolean)
      .join(', ');
  }
  return str(raw).trim() || '/';
}

function parseSocketIoEvent(rawValue: unknown, index: number): SocketIoEventModel | null {
  if (typeof rawValue === 'string') {
    const event = rawValue.trim();
    if (!event) return null;
    return {
      id: newId('sioe'),
      name: event,
      event,
      args: '[]',
      namespace: '/',
      ack: false,
    };
  }
  const raw = map(rawValue);
  if (Object.keys(raw).length === 0) return null;
  const event = str(raw.event ?? raw.eventName ?? raw.name).trim();
  if (!event) return null;
  const argsRaw = raw.args ?? raw.arguments ?? raw.payload;
  let args = '[]';
  if (typeof argsRaw === 'string') {
    args = argsRaw.trim() || '[]';
  } else if (argsRaw != null) {
    try {
      args = JSON.stringify(argsRaw);
    } catch {
      args = '[]';
    }
  }
  return {
    id: str(raw.id) || newId('sioe'),
    name: str(raw.name).trim() || event,
    event,
    args,
    namespace: str(raw.namespace).trim() || '/',
    ack: bool(raw.ack ?? raw.withAck ?? raw.requiresAck, false),
  };
}

export function parseSocketIoEvents(raw: unknown): SocketIoEventModel[] {
  return list(raw)
    .map((entry, index) => parseSocketIoEvent(entry, index))
    .filter((entry): entry is SocketIoEventModel => entry !== null);
}

function socketIoEventToRaw(event: SocketIoEventModel): JsonMap {
  return {
    id: event.id,
    name: event.name,
    event: event.event,
    args: event.args,
    namespace: event.namespace,
    ack: event.ack,
  };
}

function parseMqttQos(raw: unknown, fallback: MqttQos = 0): MqttQos {
  const parser = (value: unknown): MqttQos | null => {
    const numeric = typeof value === 'number' ? value : Number(str(value).trim());
    if (numeric === 0 || numeric === 1 || numeric === 2) return numeric;
    return null;
  };
  return parser(raw) ?? fallback;
}

function parseMqttSubscription(rawValue: unknown): MqttSubscriptionModel | null {
  if (typeof rawValue === 'string') {
    const topic = rawValue.trim();
    if (!topic) return null;
    return { id: newId('mqtts'), topic, qos: 0, enabled: true };
  }
  const raw = map(rawValue);
  if (Object.keys(raw).length === 0) return null;
  const topic = str(raw.topic ?? raw.filter).trim();
  if (!topic) return null;
  return {
    id: str(raw.id) || newId('mqtts'),
    topic,
    qos: parseMqttQos(raw.qos, 0),
    enabled: bool(raw.enabled ?? raw.isEnabled, true),
  };
}

export function parseMqttSubscriptions(raw: unknown): MqttSubscriptionModel[] {
  return list(raw)
    .map(parseMqttSubscription)
    .filter((entry): entry is MqttSubscriptionModel => entry !== null);
}

function mqttSubscriptionToRaw(subscription: MqttSubscriptionModel): JsonMap {
  return {
    id: subscription.id,
    topic: subscription.topic,
    qos: subscription.qos,
    enabled: subscription.enabled,
  };
}

export function parseMqttPayloadEncoding(
  raw: unknown,
  fallback: MqttPayloadEncoding = 'text',
): MqttPayloadEncoding {
  const value = str(raw).trim().toLowerCase();
  if (value === 'text' || value === 'utf8' || value === 'utf-8') return 'text';
  if (value === 'base64' || value === 'b64') return 'base64';
  if (value === 'hex' || value === 'base16') return 'hex';
  return fallback;
}

export function parseMqttProtocolVersion(
  raw: unknown,
  fallback: MqttProtocolVersion = 4,
): MqttProtocolVersion {
  if (raw === 5 || raw === '5') return 5;
  if (raw === 4 || raw === '4') return 4;
  const value = str(raw).trim().toLowerCase();
  if (
    value === '5' ||
    value === '5.0' ||
    value === 'mqtt5' ||
    value === 'mqttv5' ||
    value === 'v5'
  ) {
    return 5;
  }
  if (
    value === '4' ||
    value === '3.1.1' ||
    value === 'mqtt3.1.1' ||
    value === 'mqttv3.1.1' ||
    value === 'v3.1.1'
  ) {
    return 4;
  }
  return fallback;
}

function parseMqttMessage(rawValue: unknown): MqttMessageModel | null {
  const raw = map(rawValue);
  if (Object.keys(raw).length === 0) return null;
  const payloadSource =
    raw.payload ?? raw.body ?? raw.value ?? raw.message ?? raw.text ?? '';
  const name = str(raw.name ?? raw.label).trim();
  const topic = str(raw.topic ?? raw.publishTopic).trim();
  if (!name && payloadSource === '' && !topic) return null;
  return {
    id: str(raw.id) || newId('mqttm'),
    name: name || 'Saved message',
    topic,
    payload: typeof payloadSource === 'string' ? payloadSource : JSON.stringify(payloadSource),
    payloadEncoding: parseMqttPayloadEncoding(
      raw.payloadEncoding ??
        raw.payload_encoding ??
        raw.encoding ??
        raw.payloadFormat ??
        raw.format,
      'text',
    ),
    qos: parseMqttQos(raw.qos ?? raw.publishQos, 0),
    retain: bool(raw.retain ?? raw.publishRetain, false),
  };
}

export function parseMqttMessages(raw: unknown): MqttMessageModel[] {
  return list(raw)
    .map(parseMqttMessage)
    .filter((entry): entry is MqttMessageModel => entry !== null);
}

function mqttMessageToRaw(message: MqttMessageModel): JsonMap {
  return {
    id: message.id,
    name: message.name,
    topic: message.topic,
    payload: message.payload,
    payload_encoding: message.payloadEncoding,
    qos: message.qos,
    retain: message.retain,
  };
}

function parseMqttUserProperties(raw: unknown): KeyValue[] {
  return parseKeyValues(raw);
}

function mqttUserPropertiesToRaw(rows: KeyValue[]): JsonMap[] {
  return rows.map(keyValueToRaw);
}

function clampUint(raw: unknown, fallback: number, min: number, max: number): number {
  const value = int(raw, fallback);
  return Math.min(max, Math.max(min, value));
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
    case 'websocket':
      mode = 'websocket';
      break;
    case 'socketio':
    case 'socket.io':
    case 'socket_io':
      mode = 'socketio';
      break;
    case 'mqtt':
      mode = 'mqtt';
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
    graphqlIncremental: bool(
      raw.graphql_incremental ?? raw.graphqlIncremental,
      false,
    ),
    graphqlSubscriptionTransport: normalizeGraphqlSubscriptionTransport(
      raw.graphql_subscription_transport ?? raw.graphqlSubscriptionTransport,
    ),
    graphqlSseMethod: normalizeGraphqlSseMethod(
      raw.graphql_sse_method ?? raw.graphqlSseMethod,
    ),
    grpcMode,
    grpcSchemaName: str(raw.grpc_schema_name),
    grpcSchemaText: str(raw.grpc_schema),
    grpcMessageName: str(raw.grpc_message),
    grpcMetadata: str(raw.grpc_metadata),
    grpcCompression: str(raw.grpc_compression, 'identity') || 'identity',
    grpcTransport: str(raw.grpc_transport, 'auto') || 'auto',
    grpcTls: bool(raw.grpc_tls ?? raw.grpcTls, true),
    grpcRootCa: str(raw.grpc_root_ca ?? raw.grpcRootCa),
    grpcClientCert: str(raw.grpc_client_cert ?? raw.grpcClientCert),
    grpcClientKey: str(raw.grpc_client_key ?? raw.grpcClientKey),
    grpcServerName: str(raw.grpc_server_name ?? raw.grpcServerName),
    websocketSubprotocols: parseWebSocketSubprotocols(
      raw.websocket_subprotocols ?? raw.websocketSubprotocols,
    ),
    websocketMessages: parseWebSocketMessages(
      raw.websocket_messages ?? raw.websocketMessages,
    ),
    socketioVersion: normalizeSocketIoVersion(
      raw.socketio_version ?? raw.socketioVersion,
    ),
    socketioTransport: normalizeSocketIoTransportMode(
      raw.socketio_transport ?? raw.socketioTransport,
    ),
    socketioReconnect: bool(
      raw.socketio_reconnect ?? raw.socketioReconnect,
      false,
    ),
    socketioReconnectMaxAttempts: Math.min(
      100,
      Math.max(
        1,
        int(
          raw.socketio_reconnect_max_attempts ??
            raw.socketioReconnectMaxAttempts,
          5,
        ),
      ),
    ),
    socketioNamespaces: parseSocketIoNamespacesValue(
      raw.socketio_namespaces ?? raw.socketioNamespaces,
    ),
    socketioAuth: (() => {
      const value = raw.socketio_auth ?? raw.socketioAuth;
      if (value == null) return '';
      if (typeof value === 'string') return value;
      try {
        return JSON.stringify(value);
      } catch {
        return '';
      }
    })(),
    socketioEventNamespace:
      str(raw.socketio_event_namespace ?? raw.socketioEventNamespace).trim() || '/',
    socketioEventName: str(
      raw.socketio_event_name ?? raw.socketioEventName,
    ),
    socketioEventArgs: str(
      raw.socketio_event_args ?? raw.socketioEventArgs,
      '[]',
    ) || '[]',
    socketioEvents: parseSocketIoEvents(
      raw.socketio_events ?? raw.socketioEvents,
    ),
    mqttClientId: str(raw.mqtt_client_id ?? raw.mqttClientId),
    mqttUsername: str(raw.mqtt_username ?? raw.mqttUsername),
    mqttPassword: str(raw.mqtt_password ?? raw.mqttPassword),
    mqttAuthenticationMethod: str(
      raw.mqtt_authentication_method ?? raw.mqttAuthenticationMethod,
    ),
    mqttAuthenticationData: str(
      raw.mqtt_authentication_data ?? raw.mqttAuthenticationData,
    ),
    mqttKeepalive: Math.min(
      65535,
      Math.max(0, int(raw.mqtt_keepalive ?? raw.mqttKeepalive, 60)),
    ),
    mqttProtocolVersion: parseMqttProtocolVersion(
      raw.mqtt_protocol_version ?? raw.mqttProtocolVersion,
      4,
    ),
    mqttCleanSession: bool(
      raw.mqtt_clean_session ?? raw.mqttCleanSession,
      true,
    ),
    mqttSessionExpiryInterval: clampUint(
      raw.mqtt_session_expiry_interval ?? raw.mqttSessionExpiryInterval,
      0,
      0,
      0xffff_ffff,
    ),
    mqttReceiveMaximum: clampUint(
      raw.mqtt_receive_maximum ?? raw.mqttReceiveMaximum,
      65535,
      1,
      65535,
    ),
    mqttMaximumPacketSize: clampUint(
      raw.mqtt_maximum_packet_size ?? raw.mqttMaximumPacketSize,
      0,
      0,
      0xffff_ffff,
    ),
    mqttTopicAliasMaximum: clampUint(
      raw.mqtt_topic_alias_maximum ?? raw.mqttTopicAliasMaximum,
      0,
      0,
      65535,
    ),
    mqttWillEnabled: bool(raw.mqtt_will_enabled ?? raw.mqttWillEnabled, false),
    mqttWillTopic: str(raw.mqtt_will_topic ?? raw.mqttWillTopic),
    mqttWillPayload: str(raw.mqtt_will_payload ?? raw.mqttWillPayload),
    mqttWillPayloadEncoding: parseMqttPayloadEncoding(
      raw.mqtt_will_payload_encoding ?? raw.mqttWillPayloadEncoding,
      'text',
    ),
    mqttWillQos: parseMqttQos(raw.mqtt_will_qos ?? raw.mqttWillQos, 0),
    mqttWillRetain: bool(raw.mqtt_will_retain ?? raw.mqttWillRetain, false),
    mqttWillDelayInterval: clampUint(
      raw.mqtt_will_delay_interval ?? raw.mqttWillDelayInterval,
      0,
      0,
      0xffff_ffff,
    ),
    mqttWillMessageExpiryInterval: clampUint(
      raw.mqtt_will_message_expiry_interval ?? raw.mqttWillMessageExpiryInterval,
      0,
      0,
      0xffff_ffff,
    ),
    mqttWillContentType: str(
      raw.mqtt_will_content_type ?? raw.mqttWillContentType,
    ),
    mqttWillResponseTopic: str(
      raw.mqtt_will_response_topic ?? raw.mqttWillResponseTopic,
    ),
    mqttWillCorrelationData: str(
      raw.mqtt_will_correlation_data ?? raw.mqttWillCorrelationData,
    ),
    mqttWillUserProperties: parseMqttUserProperties(
      raw.mqtt_will_user_properties ?? raw.mqttWillUserProperties,
    ),
    mqttSubscriptions: parseMqttSubscriptions(
      raw.mqtt_subscriptions ?? raw.mqttSubscriptions,
    ),
    mqttPublishTopic: str(raw.mqtt_publish_topic ?? raw.mqttPublishTopic),
    mqttPublishPayload: str(
      raw.mqtt_publish_payload ?? raw.mqttPublishPayload,
    ),
    mqttPublishPayloadEncoding: parseMqttPayloadEncoding(
      raw.mqtt_publish_payload_encoding ??
        raw.mqttPublishPayloadEncoding ??
        raw.mqtt_publish_payload_format ??
        raw.mqttPublishPayloadFormat,
      'text',
    ),
    mqttPublishQos: parseMqttQos(
      raw.mqtt_publish_qos ?? raw.mqttPublishQos,
      0,
    ),
    mqttPublishRetain: bool(
      raw.mqtt_publish_retain ?? raw.mqttPublishRetain,
      false,
    ),
    mqttPublishContentType: str(
      raw.mqtt_publish_content_type ?? raw.mqttPublishContentType,
    ),
    mqttPublishResponseTopic: str(
      raw.mqtt_publish_response_topic ?? raw.mqttPublishResponseTopic,
    ),
    mqttPublishCorrelationData: str(
      raw.mqtt_publish_correlation_data ?? raw.mqttPublishCorrelationData,
    ),
    mqttPublishMessageExpiryInterval: clampUint(
      raw.mqtt_publish_message_expiry_interval ??
        raw.mqttPublishMessageExpiryInterval,
      0,
      0,
      0xffff_ffff,
    ),
    mqttPublishTopicAlias: clampUint(
      raw.mqtt_publish_topic_alias ?? raw.mqttPublishTopicAlias,
      0,
      0,
      65535,
    ),
    mqttPublishPayloadFormatIndicator: bool(
      raw.mqtt_publish_payload_format_indicator ??
        raw.mqttPublishPayloadFormatIndicator,
      false,
    ),
    mqttPublishUserProperties: parseMqttUserProperties(
      raw.mqtt_publish_user_properties ?? raw.mqttPublishUserProperties,
    ),
    mqttMessages: parseMqttMessages(raw.mqtt_messages ?? raw.mqttMessages),
  };
}

function bodyToRaw(body: RequestBodyModel, previous: unknown): JsonMap {
  const prev = { ...map(previous) };
  delete prev['multipart'];
  delete prev['graphql_variables'];
  delete prev['persisted_query_id'];
  delete prev['operation_name'];
  delete prev['graphql_incremental'];
  delete prev['graphql_subscription_transport'];
  delete prev['graphql_sse_method'];
  delete prev['raw_type'];
  delete prev['grpc_mode'];
  delete prev['grpc_schema_name'];
  delete prev['grpc_schema'];
  delete prev['grpc_message'];
  delete prev['grpc_metadata'];
  delete prev['grpc_compression'];
  delete prev['grpc_transport'];
  delete prev['grpc_tls'];
  delete prev['grpc_root_ca'];
  delete prev['grpc_client_cert'];
  delete prev['grpc_client_key'];
  delete prev['grpc_server_name'];
  delete prev['websocket_subprotocols'];
  delete prev['websocket_messages'];
  delete prev['socketio_version'];
  delete prev['socketio_transport'];
  delete prev['socketio_reconnect'];
  delete prev['socketio_reconnect_max_attempts'];
  delete prev['socketio_namespaces'];
  delete prev['socketio_auth'];
  delete prev['socketio_event_namespace'];
  delete prev['socketio_event_name'];
  delete prev['socketio_event_args'];
  delete prev['socketio_events'];
  delete prev['mqtt_client_id'];
  delete prev['mqtt_username'];
  delete prev['mqtt_password'];
  delete prev['mqtt_authentication_method'];
  delete prev['mqtt_authentication_data'];
  delete prev['mqtt_keepalive'];
  delete prev['mqtt_protocol_version'];
  delete prev['mqtt_clean_session'];
  delete prev['mqtt_session_expiry_interval'];
  delete prev['mqtt_receive_maximum'];
  delete prev['mqtt_maximum_packet_size'];
  delete prev['mqtt_topic_alias_maximum'];
  delete prev['mqtt_will_enabled'];
  delete prev['mqtt_will_topic'];
  delete prev['mqtt_will_payload'];
  delete prev['mqtt_will_payload_encoding'];
  delete prev['mqtt_will_qos'];
  delete prev['mqtt_will_retain'];
  delete prev['mqtt_will_delay_interval'];
  delete prev['mqtt_will_message_expiry_interval'];
  delete prev['mqtt_will_content_type'];
  delete prev['mqtt_will_response_topic'];
  delete prev['mqtt_will_correlation_data'];
  delete prev['mqtt_will_user_properties'];
  delete prev['mqtt_subscriptions'];
  delete prev['mqtt_publish_topic'];
  delete prev['mqtt_publish_payload'];
  delete prev['mqtt_publish_payload_encoding'];
  delete prev['mqtt_publish_payload_format'];
  delete prev['mqtt_publish_qos'];
  delete prev['mqtt_publish_retain'];
  delete prev['mqtt_publish_content_type'];
  delete prev['mqtt_publish_response_topic'];
  delete prev['mqtt_publish_correlation_data'];
  delete prev['mqtt_publish_message_expiry_interval'];
  delete prev['mqtt_publish_topic_alias'];
  delete prev['mqtt_publish_payload_format_indicator'];
  delete prev['mqtt_publish_user_properties'];
  delete prev['mqtt_messages'];
  if (body.mode === 'socketio') {
    return {
      ...prev,
      mode: 'socketio',
      text: body.text,
      base64: body.base64,
      socketio_version: body.socketioVersion,
      socketio_transport: body.socketioTransport,
      socketio_reconnect: body.socketioReconnect,
      socketio_reconnect_max_attempts: body.socketioReconnectMaxAttempts,
      socketio_namespaces: body.socketioNamespaces,
      socketio_auth: body.socketioAuth,
      socketio_event_namespace: body.socketioEventNamespace,
      socketio_event_name: body.socketioEventName,
      socketio_event_args: body.socketioEventArgs,
      socketio_events: body.socketioEvents.map(socketIoEventToRaw),
    };
  }
  if (body.mode === 'mqtt') {
    return {
      ...prev,
      mode: 'mqtt',
      text: body.text,
      base64: body.base64,
      mqtt_client_id: body.mqttClientId,
      mqtt_username: body.mqttUsername,
      mqtt_password: body.mqttPassword,
      mqtt_authentication_method: body.mqttAuthenticationMethod,
      mqtt_authentication_data: body.mqttAuthenticationData,
      mqtt_keepalive: body.mqttKeepalive,
      mqtt_protocol_version: body.mqttProtocolVersion,
      mqtt_clean_session: body.mqttCleanSession,
      mqtt_session_expiry_interval: body.mqttSessionExpiryInterval,
      mqtt_receive_maximum: body.mqttReceiveMaximum,
      mqtt_maximum_packet_size: body.mqttMaximumPacketSize,
      mqtt_topic_alias_maximum: body.mqttTopicAliasMaximum,
      mqtt_will_enabled: body.mqttWillEnabled,
      mqtt_will_topic: body.mqttWillTopic,
      mqtt_will_payload: body.mqttWillPayload,
      mqtt_will_payload_encoding: body.mqttWillPayloadEncoding,
      mqtt_will_qos: body.mqttWillQos,
      mqtt_will_retain: body.mqttWillRetain,
      mqtt_will_delay_interval: body.mqttWillDelayInterval,
      mqtt_will_message_expiry_interval: body.mqttWillMessageExpiryInterval,
      mqtt_will_content_type: body.mqttWillContentType,
      mqtt_will_response_topic: body.mqttWillResponseTopic,
      mqtt_will_correlation_data: body.mqttWillCorrelationData,
      mqtt_will_user_properties: mqttUserPropertiesToRaw(
        body.mqttWillUserProperties,
      ),
      mqtt_subscriptions: body.mqttSubscriptions.map(mqttSubscriptionToRaw),
      mqtt_publish_topic: body.mqttPublishTopic,
      mqtt_publish_payload: body.mqttPublishPayload,
      mqtt_publish_payload_encoding: body.mqttPublishPayloadEncoding,
      mqtt_publish_qos: body.mqttPublishQos,
      mqtt_publish_retain: body.mqttPublishRetain,
      mqtt_publish_content_type: body.mqttPublishContentType,
      mqtt_publish_response_topic: body.mqttPublishResponseTopic,
      mqtt_publish_correlation_data: body.mqttPublishCorrelationData,
      mqtt_publish_message_expiry_interval:
        body.mqttPublishMessageExpiryInterval,
      mqtt_publish_topic_alias: body.mqttPublishTopicAlias,
      mqtt_publish_payload_format_indicator:
        body.mqttPublishPayloadFormatIndicator,
      mqtt_publish_user_properties: mqttUserPropertiesToRaw(
        body.mqttPublishUserProperties,
      ),
      mqtt_messages: body.mqttMessages.map(mqttMessageToRaw),
    };
  }
  if (body.mode === 'websocket') {
    return {
      ...prev,
      mode: 'websocket',
      text: body.text,
      base64: body.base64,
      websocket_subprotocols: body.websocketSubprotocols,
      websocket_messages: body.websocketMessages.map(websocketMessageToRaw),
    };
  }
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
      grpc_tls: body.grpcTls,
      grpc_root_ca: body.grpcRootCa,
      grpc_client_cert: body.grpcClientCert,
      grpc_client_key: body.grpcClientKey,
      grpc_server_name: body.grpcServerName,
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
      ...(body.graphqlIncremental ? { graphql_incremental: true } : {}),
      ...(body.graphqlSubscriptionTransport !== 'auto'
        ? { graphql_subscription_transport: body.graphqlSubscriptionTransport }
        : {}),
      ...(body.graphqlSseMethod !== 'auto'
        ? { graphql_sse_method: body.graphqlSseMethod }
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
    ...(settings.attachLocalCookieJar ? { attach_local_cookie_jar: true } : {}),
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
      ...(equals < 0 ? { bare: true } : {}),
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

function setUrlQueryParameter(rawUrl: string, name: string, value: string): string {
  const hashIndex = rawUrl.indexOf('#');
  const fragment = hashIndex >= 0 ? rawUrl.slice(hashIndex) : '';
  const withoutHash = hashIndex >= 0 ? rawUrl.slice(0, hashIndex) : rawUrl;
  const queryIndex = withoutHash.indexOf('?');
  const base = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
  const query = queryIndex >= 0 ? withoutHash.slice(queryIndex + 1) : '';
  const kept = (query ? query.split('&') : []).filter((part) => {
    if (!part) return false;
    const rawKey = part.split('=')[0] ?? '';
    let key = rawKey;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
    } catch {
      key = rawKey;
    }
    return key !== name;
  });
  kept.push(`${encodeQueryComponent(name)}=${encodeQueryComponent(value)}`);
  return `${base}?${kept.join('&')}${fragment}`;
}

/**
 * Append the enabled params to a URL. A query already in the URL is kept
 * verbatim (it can come from a variable such as `{{baseUrl}}` or a script);
 * a param row replaces an inline entry with the same name.
 */
export function mergeUrlParams(url: string, params: KeyValue[]): string {
  const enabled = params.filter((param) => param.enabled && param.key !== '');
  if (enabled.length === 0) return url;
  const trimmed = url.trim();
  const hash = trimmed.indexOf('#');
  const fragment = hash >= 0 ? trimmed.slice(hash) : '';
  const withoutFragment = hash >= 0 ? trimmed.slice(0, hash) : trimmed;
  const question = withoutFragment.indexOf('?');
  const path = question >= 0 ? withoutFragment.slice(0, question) : withoutFragment;
  const keys = new Set(enabled.map((param) => param.key));
  const inline = (question >= 0 ? withoutFragment.slice(question + 1) : '')
    .split('&')
    .filter((pair) => {
      if (!pair) return false;
      const [, [entry]] = splitUrlQuery(`?${pair}`);
      return !keys.has(entry.key);
    });
  const query = [
    ...inline,
    ...enabled.map((param) =>
      param.bare && param.value === ''
        ? encodeQueryComponent(param.key)
        : `${encodeQueryComponent(param.key)}=${encodeQueryComponent(param.value)}`,
    ),
  ].join('&');
  return `${path}?${query}${fragment}`;
}

/** The full URL shown in the URL bar: the stored URL plus the enabled params. */
export function requestUrlText(request: Pick<RequestModel, 'url' | 'params'>): string {
  return mergeUrlParams(request.url, request.params);
}

/**
 * Apply text typed in the URL bar: its query becomes the enabled param rows.
 * Disabled and still-unnamed rows are kept, since the URL cannot show them.
 */
export function applyRequestUrlText(request: RequestModel, text: string): RequestModel {
  const [url, entries] = splitUrlQuery(text);
  const parsed = entries.filter((entry) => entry.key !== '');
  const shown = (param: KeyValue) => param.enabled && param.key !== '';
  const previous = request.params.filter(shown);
  return {
    ...request,
    url,
    params: [
      ...parsed.map((row, index) => {
        const { bare: _bare, ...existing } = previous[index] ?? {};
        return previous[index]?.key === row.key
          ? { ...existing, ...row }
          : { ...(previous[index]?.id ? { id: previous[index].id } : {}), ...row };
      }),
      ...request.params.filter((param) => !shown(param)),
    ],
  };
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
      scripts: parseScriptsFromRaw(raw),
      raw,
    };
  }
  try {
    const rawUrl = str(raw.url ?? raw.raw);
    const [baseUrl, inlineQuery] = splitUrlQuery(rawUrl);
    const hasParams = Array.isArray(raw.params);
    const savedParams = hasParams ? parseKeyValues(raw.params) : [];
    const savedKeys = new Set(savedParams.map((param) => param.key));
    const body = parseBody(raw.body, warnings);
    // These workspaces connect to the URL exactly as typed and have no params
    // table, so their query must stay in the URL.
    const urlOnly =
      body.mode === 'websocket' || body.mode === 'socketio' || body.mode === 'mqtt';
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
      url: urlOnly ? rawUrl.trim() : baseUrl,
      headers,
      params: urlOnly
        ? savedParams
        : [...inlineQuery.filter((param) => !savedKeys.has(param.key)), ...savedParams],
      body,
      settings: parseSettings(raw.settings, warnings),
      auth:
        raw.auth == null
          ? emptyAuth('inherit')
          : parseAuth(raw.auth, warnings),
      variables: parseKeyValues(raw.variables),
      tests,
      extract,
      scripts: parseScriptsFromRaw(raw),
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
    scripts: parseScriptsFromRaw(raw),
    raw: rawWithId,
  };
}

export function requestToRaw(request: RequestModel): JsonMap {
  const raw = stripLegacyScriptFields(request.raw);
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
    scripts: scriptsToRaw(request.scripts),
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
    ...stripLegacyScriptFields(folder.raw),
    type: 'folder',
    id: folder.id,
    name: folder.name,
    items: folder.items.map(serializeItem),
    scripts: scriptsToRaw(folder.scripts),
  };
}

function serializeItem(item: ApiItemModel): JsonMap {
  return item.kind === 'folder' ? folderToRaw(item) : requestToRaw(item);
}

export function collectionToRaw(collection: CollectionModel): JsonMap {
  return {
    ...stripLegacyScriptFields(collection.raw),
    version: int(collection.raw.version, API_COLLECTION_VERSION),
    id: collection.raw.id || collection.docId,
    name: collection.name,
    variables: collection.variables.map(keyValueToRaw),
    auth: {
      ...map(collection.raw.auth),
      ...authToRaw(collection.auth),
    },
    scripts: scriptsToRaw(collection.scripts),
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

export function collectionKey(collection: CollectionModel): string {
  return collection.docId || String(collection.raw.id ?? collection.name);
}

/**
 * Give `item` the identity the daemon assigned when `submitted` was saved,
 * keeping any edits made to `item` while that save was in flight.
 */
export function applySavedIdentity(
  item: CollectionModel,
  submitted: CollectionModel,
  saved: Pick<ApiCollectionDocument, 'id' | 'name' | 'updatedAtUnixMs'>,
): CollectionModel {
  return {
    ...item,
    docId: saved.id,
    name: item.name === submitted.name ? saved.name || item.name : item.name,
    updatedAtUnixMs: saved.updatedAtUnixMs,
    raw: { ...item.raw, id: saved.id || item.raw.id },
  };
}

/**
 * `collection` with the variable values stored right now. Runs and scripts hold
 * an older copy, which would hide values that a script has set since.
 */
export function withLiveVariables(
  collection: CollectionModel,
  collections: CollectionModel[],
): CollectionModel {
  const key = collectionKey(collection);
  const live = collections.find((item) => collectionKey(item) === key);
  return live && live.variables !== collection.variables
    ? { ...collection, variables: live.variables }
    : collection;
}

/**
 * Reloading (for example after a daemon restart) must not replace edits that
 * have not been saved yet.
 */
export function preferUnsavedCollections(
  remote: CollectionModel[],
  local: CollectionModel[],
  dirtyKeys: ReadonlySet<string>,
): CollectionModel[] {
  const unsaved = new Map(
    local
      .map((collection) => [collectionKey(collection), collection] as const)
      .filter(([key]) => dirtyKeys.has(key)),
  );
  return remote.map((collection) => unsaved.get(collectionKey(collection)) ?? collection);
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
  options?: {
    graphql?: boolean;
    grpc?: boolean;
    websocket?: boolean;
    socketio?: boolean;
    mqtt?: boolean;
    method?: string;
    url?: string;
  },
): RequestModel {
  const graphql = options?.graphql ?? false;
  const grpc = options?.grpc ?? false;
  const websocket = options?.websocket ?? false;
  const socketio = options?.socketio ?? false;
  const mqtt = options?.mqtt ?? false;
  return {
    kind: 'request',
    id: newId('req'),
    name,
    method: options?.method ?? (graphql || grpc ? 'POST' : 'GET'),
    url: options?.url ?? '',
    headers: [],
    params: [],
    body: {
      mode: socketio
        ? 'socketio'
        : mqtt
          ? 'mqtt'
          : websocket
            ? 'websocket'
            : grpc
              ? 'grpc'
              : graphql
                ? 'graphql'
                : 'none',
      rawType: 'text',
      text: grpc ? '{}' : graphql ? 'query MyQuery {\n  \n}' : '',
      base64: '',
      multipart: [],
      graphqlVariables: graphql ? '{}' : '',
      persistedQueryId: '',
      operationName: graphql ? 'MyQuery' : '',
      graphqlIncremental: false,
      graphqlSubscriptionTransport: 'auto',
      graphqlSseMethod: 'auto',
      grpcMode: 'unary',
      grpcSchemaName: '',
      grpcSchemaText: '',
      grpcMessageName: '',
      grpcMetadata: '',
      grpcCompression: 'identity',
      grpcTransport: 'auto',
      grpcTls: true,
      grpcRootCa: '',
      grpcClientCert: '',
      grpcClientKey: '',
      grpcServerName: '',
      websocketSubprotocols: '',
      websocketMessages: [],
      socketioVersion: 'v4',
      socketioTransport: 'auto',
      socketioReconnect: false,
      socketioReconnectMaxAttempts: 5,
      socketioNamespaces: '/',
      socketioAuth: '',
      socketioEventNamespace: '/',
      socketioEventName: '',
      socketioEventArgs: '[]',
      socketioEvents: [],
      mqttClientId: '',
      mqttUsername: '',
      mqttPassword: '',
      mqttAuthenticationMethod: '',
      mqttAuthenticationData: '',
      mqttKeepalive: 60,
      mqttProtocolVersion: 4,
      mqttCleanSession: true,
      mqttSessionExpiryInterval: 0,
      mqttReceiveMaximum: 65535,
      mqttMaximumPacketSize: 0,
      mqttTopicAliasMaximum: 0,
      mqttWillEnabled: false,
      mqttWillTopic: '',
      mqttWillPayload: '',
      mqttWillPayloadEncoding: 'text',
      mqttWillQos: 0,
      mqttWillRetain: false,
      mqttWillDelayInterval: 0,
      mqttWillMessageExpiryInterval: 0,
      mqttWillContentType: '',
      mqttWillResponseTopic: '',
      mqttWillCorrelationData: '',
      mqttWillUserProperties: [],
      mqttSubscriptions: [],
      mqttPublishTopic: '',
      mqttPublishPayload: '',
      mqttPublishPayloadEncoding: 'text',
      mqttPublishQos: 0,
      mqttPublishRetain: false,
      mqttPublishContentType: '',
      mqttPublishResponseTopic: '',
      mqttPublishCorrelationData: '',
      mqttPublishMessageExpiryInterval: 0,
      mqttPublishTopicAlias: 0,
      mqttPublishPayloadFormatIndicator: false,
      mqttPublishUserProperties: [],
      mqttMessages: [],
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
    scripts: emptyScripts(),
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
    scripts: emptyScripts(),
    raw: { type: 'folder' },
  };
}

export function addRequestToCollection(
  collection: CollectionModel,
  name = 'New request',
  graphql = false,
  parentFolderId?: string | null,
  grpc = false,
  websocket = false,
  socketio = false,
  mqtt = false,
): { collection: CollectionModel; request: RequestModel } {
  const request = makeNewRequest(name, {
    graphql,
    grpc,
    websocket,
    socketio,
    mqtt,
  });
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
    scripts: emptyScripts(),
    raw: { version: API_COLLECTION_VERSION, id },
  };
}

const REDACTED = '[redacted]';

/**
 * History never stores secret values, only a placeholder. Blank it (and turn
 * off headers that need it) so reopening an entry cannot send the placeholder.
 */
function dropRedactedValues(document: JsonMap): { document: JsonMap; found: boolean } {
  let found = false;
  const clean = (value: unknown): unknown => {
    if (typeof value === 'string') {
      if (!value.includes(REDACTED)) return value;
      found = true;
      return value.split(REDACTED).join('');
    }
    if (Array.isArray(value)) return value.map(clean);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [key, clean(entry)]),
      );
    }
    return value;
  };
  const headers = Array.isArray(document.headers)
    ? document.headers.map((header) =>
        map(header).value === REDACTED ? { ...map(header), enabled: false } : header,
      )
    : document.headers;
  return {
    document: clean({ ...document, ...(headers === undefined ? {} : { headers }) }) as JsonMap,
    found,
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
  const { document: raw, found } = dropRedactedValues(map(decoded));
  if (found) {
    warnings.push(
      'Secret values are not kept in history. Fill them in again before sending this request.',
    );
  }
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
  runtimeVariables?: Record<string, string>;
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
  if (body.mode === 'socketio') {
    return {
      mode: 'socketio',
      socketio_version: body.socketioVersion,
      socketio_transport: body.socketioTransport,
      socketio_reconnect: body.socketioReconnect,
      socketio_reconnect_max_attempts: body.socketioReconnectMaxAttempts,
      socketio_namespaces: body.socketioNamespaces,
      socketio_auth: body.socketioAuth,
      socketio_event_namespace: body.socketioEventNamespace,
      socketio_event_name: body.socketioEventName,
      socketio_event_args: body.socketioEventArgs,
      socketio_events: body.socketioEvents.map(socketIoEventToRaw),
    };
  }
  if (body.mode === 'mqtt') {
    return {
      mode: 'mqtt',
      mqtt_protocol_version: body.mqttProtocolVersion,
      mqtt_client_id: body.mqttClientId,
      mqtt_username: body.mqttUsername,
      mqtt_password: body.mqttPassword,
      mqtt_authentication_method: body.mqttAuthenticationMethod,
      mqtt_authentication_data: body.mqttAuthenticationData,
      mqtt_keepalive: body.mqttKeepalive,
      mqtt_clean_session: body.mqttCleanSession,
      mqtt_session_expiry_interval: body.mqttSessionExpiryInterval,
      mqtt_receive_maximum: body.mqttReceiveMaximum,
      mqtt_maximum_packet_size: body.mqttMaximumPacketSize,
      mqtt_topic_alias_maximum: body.mqttTopicAliasMaximum,
      mqtt_will_enabled: body.mqttWillEnabled,
      mqtt_will_topic: body.mqttWillTopic,
      mqtt_will_payload: body.mqttWillPayload,
      mqtt_will_payload_encoding: body.mqttWillPayloadEncoding,
      mqtt_will_qos: body.mqttWillQos,
      mqtt_will_retain: body.mqttWillRetain,
      mqtt_will_delay_interval: body.mqttWillDelayInterval,
      mqtt_will_message_expiry_interval: body.mqttWillMessageExpiryInterval,
      mqtt_will_content_type: body.mqttWillContentType,
      mqtt_will_response_topic: body.mqttWillResponseTopic,
      mqtt_will_correlation_data: body.mqttWillCorrelationData,
      mqtt_will_user_properties: mqttUserPropertiesToRaw(
        body.mqttWillUserProperties,
      ),
      mqtt_subscriptions: body.mqttSubscriptions.map(mqttSubscriptionToRaw),
      mqtt_publish_topic: body.mqttPublishTopic,
      mqtt_publish_payload: body.mqttPublishPayload,
      mqtt_publish_payload_encoding: body.mqttPublishPayloadEncoding,
      mqtt_publish_qos: body.mqttPublishQos,
      mqtt_publish_retain: body.mqttPublishRetain,
      mqtt_publish_content_type: body.mqttPublishContentType,
      mqtt_publish_response_topic: body.mqttPublishResponseTopic,
      mqtt_publish_correlation_data: body.mqttPublishCorrelationData,
      mqtt_publish_message_expiry_interval:
        body.mqttPublishMessageExpiryInterval,
      mqtt_publish_topic_alias: body.mqttPublishTopicAlias,
      mqtt_publish_payload_format_indicator:
        body.mqttPublishPayloadFormatIndicator,
      mqtt_publish_user_properties: mqttUserPropertiesToRaw(
        body.mqttPublishUserProperties,
      ),
      mqtt_messages: body.mqttMessages.map(mqttMessageToRaw),
    };
  }
  if (body.mode === 'websocket') {
    return { mode: 'websocket', text: body.text, base64: '' };
  }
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
    return {
      mode: 'graphql',
      text: JSON.stringify(buildGraphqlWirePayload(body)),
    };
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
  /** Computed and attached at send time (signed auth); not sent literally. */
  pending?: boolean;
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
  if (
    request.body.mode === 'websocket' ||
    request.body.mode === 'socketio' ||
    request.body.mode === 'mqtt'
  ) {
    return [];
  }
  const explicit = new Set(
    request.headers
      .filter((header) => header.enabled && header.key.trim() !== '')
      .map((header) => header.key.trim().toLowerCase()),
  );
  const disabled = new Set(
    request.disabledAutoHeaders.map((name) => name.toLowerCase()),
  );
  const auth = effectiveAuth(request.auth, collectionAuth ?? null);
  const candidates: { name: string; value: string; pending?: boolean }[] = [
    {
      name: 'Accept',
      value:
        request.body.mode === 'graphql' && request.body.graphqlIncremental
          ? GRAPHQL_INCREMENTAL_ACCEPT
          : DEFAULT_ACCEPT_HEADER,
    },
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
  const pending = (name: string, value: string) => {
    if (name.trim()) candidates.push({ name: name.trim(), value, pending: true });
  };
  switch (auth.type) {
    case 'jwtBearer':
      if (auth.jwtAddTo === 'query') {
        pending(
          `?${auth.jwtQueryParam || 'token'}`,
          `Signed JWT query parameter (${auth.jwtAlgorithm}) — generated at send time`,
        );
      } else {
        pending(
          auth.jwtHeaderName || 'Authorization',
          `Signed JWT (${auth.jwtAlgorithm}) — generated at send time`,
        );
      }
      break;
    case 'oauth1':
      if (auth.oauth1AddTo === 'body') {
        pending('Content-Type', 'application/x-www-form-urlencoded (OAuth 1.0 body params)');
      } else {
        pending('Authorization', `OAuth 1.0 ${auth.oauth1SignatureMethod} — signed at send time`);
      }
      break;
    case 'hawk':
      pending('Authorization', `Hawk (${auth.hawkAlgorithm}) — signed at send time`);
      break;
    case 'awsSignature':
      if (auth.awsAttachment === 'presigned') {
        pending('?X-Amz-Signature', 'AWS SigV4 presigned URL — signed at send time');
      } else {
        pending(
          'Authorization',
          `AWS SigV4 ${auth.awsService}/${auth.awsRegion} — signed at send time`,
        );
      }
      break;
    case 'akamaiEdgeGrid':
      pending('Authorization', `${auth.edgeGridHeaderPrefix} — signed at send time`);
      break;
    case 'asap':
      pending('Authorization', `ASAP ${auth.asapAlgorithm} Bearer JWT — signed at send time`);
      break;
    case 'custom':
      pending(auth.customHeaderName || 'Authorization', auth.customHeaderValue);
      break;
    case 'digest':
      pending(
        'Authorization',
        `Digest ${auth.digestAlgorithm}/${auth.digestQop} — challenge handshake`,
      );
      break;
    case 'ntlm':
      pending('Authorization', 'NTLMv2 — challenge handshake');
      break;
    default:
      break;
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
      ...(candidate.pending ? { pending: true } : {}),
    };
  });
}

export function hasInvalidGraphqlVariables(body: RequestBodyModel): boolean {
  return graphqlVariablesError(body.graphqlVariables) !== null;
}

export function validateRequestForSend(request: RequestModel): string | null {
  const body = request.body;
  if (body.mode === 'websocket') {
    return 'WebSocket requests connect and send from the WebSocket request workspace.';
  }
  if (body.mode === 'socketio') {
    return 'Socket.IO requests connect and emit from the Socket.IO request workspace.';
  }
  if (body.mode === 'mqtt') {
    return 'MQTT requests connect, subscribe and publish from the MQTT request workspace.';
  }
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
    const variablesError = graphqlVariablesError(body.graphqlVariables);
    if (variablesError) {
      return variablesError.includes('JSON object')
        ? variablesError
        : `GraphQL variables are not valid JSON: ${variablesError}`;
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
    operationName: resolve(body.operationName),
    websocketSubprotocols: resolve(body.websocketSubprotocols),
    websocketMessages: body.websocketMessages.map((message) => ({
      ...message,
      name: resolve(message.name),
      payload: resolve(message.payload),
    })),
    socketioNamespaces: resolve(body.socketioNamespaces),
    socketioAuth: resolve(body.socketioAuth),
    socketioEventNamespace: resolve(body.socketioEventNamespace),
    socketioEventName: resolve(body.socketioEventName),
    socketioEventArgs: resolve(body.socketioEventArgs),
    socketioEvents: body.socketioEvents.map((event) => ({
      ...event,
      name: resolve(event.name),
      event: resolve(event.event),
      args: resolve(event.args),
      namespace: resolve(event.namespace),
    })),
    mqttClientId: resolve(body.mqttClientId),
    mqttUsername: resolve(body.mqttUsername),
    mqttPassword: resolve(body.mqttPassword),
    mqttAuthenticationMethod: resolve(body.mqttAuthenticationMethod),
    mqttAuthenticationData: resolve(body.mqttAuthenticationData),
    mqttWillTopic: resolve(body.mqttWillTopic),
    mqttWillPayload: resolve(body.mqttWillPayload),
    mqttWillContentType: resolve(body.mqttWillContentType),
    mqttWillResponseTopic: resolve(body.mqttWillResponseTopic),
    mqttWillCorrelationData: resolve(body.mqttWillCorrelationData),
    mqttWillUserProperties: body.mqttWillUserProperties.map((row) => ({
      ...row,
      key: resolve(row.key),
      value: resolve(row.value),
    })),
    mqttSubscriptions: body.mqttSubscriptions.map((subscription) => ({
      ...subscription,
      topic: resolve(subscription.topic),
    })),
    mqttPublishTopic: resolve(body.mqttPublishTopic),
    mqttPublishPayload: resolve(body.mqttPublishPayload),
    mqttPublishContentType: resolve(body.mqttPublishContentType),
    mqttPublishResponseTopic: resolve(body.mqttPublishResponseTopic),
    mqttPublishCorrelationData: resolve(body.mqttPublishCorrelationData),
    mqttPublishUserProperties: body.mqttPublishUserProperties.map((row) => ({
      ...row,
      key: resolve(row.key),
      value: resolve(row.value),
    })),
    mqttMessages: body.mqttMessages.map((message) => ({
      ...message,
      name: resolve(message.name),
      topic: resolve(message.topic),
      payload: resolve(message.payload),
    })),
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

/**
 * Names of auth headers the user named themselves. The engine drops them when
 * a redirect leaves the origin; it already knows the standard ones.
 */
function credentialHeaderSettings(auth: ApiAuthModel): JsonMap {
  const name = (
    auth.type === 'apikey' && auth.apiKeyInHeader
      ? auth.apiKeyName
      : auth.type === 'custom'
        ? auth.customHeaderName
        : auth.type === 'jwtBearer' && auth.jwtAddTo !== 'query'
          ? auth.jwtHeaderName
          : ''
  ).trim();
  return name && name.toLowerCase() !== 'authorization'
    ? { credential_headers: [name] }
    : {};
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
    runtimeVariables: context.runtimeVariables,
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
    if (header.enabled && !header.overridden && !header.pending) {
      ensureHeader(header.name, header.value);
    }
  }
  if (resolved.body.mode === 'graphql' && resolved.body.graphqlIncremental) {
    const acceptIndex = headers.findIndex(
      (header) => String(header.name).trim().toLowerCase() === 'accept',
    );
    if (acceptIndex >= 0) {
      const acceptValue = String(headers[acceptIndex].value ?? '');
      if (!acceptValue.toLowerCase().includes('multipart/mixed')) {
        headers[acceptIndex] = {
          name: String(headers[acceptIndex].name),
          value: GRAPHQL_INCREMENTAL_ACCEPT,
        };
      }
    } else {
      headers.push({ name: 'Accept', value: GRAPHQL_INCREMENTAL_ACCEPT });
    }
  }

  let url = mergeUrlParams(resolved.url, resolved.params);
  if (auth.type === 'apikey' && auth.apiKeyName && !auth.apiKeyInHeader) {
    url = setUrlQueryParameter(url, auth.apiKeyName, auth.apiKeyValue);
  }
  const document: JsonMap = {
    method:
      resolved.body.mode === 'graphql'
        ? 'POST'
        : resolved.method.toUpperCase(),
    url,
    headers,
    body: bodyWireJson(resolved.body),
    settings: {
      ...settingsToRaw(resolved.settings),
      ...credentialHeaderSettings(auth),
    },
  };
  if (auth.type === 'digest' || auth.type === 'ntlm') {
    const authAuto = requestAutoHeaders(
      resolved,
      resolvedCollectionAuth,
      context.oauthToken,
    ).find((header) => header.name.toLowerCase() === 'authorization');
    if (!authAuto || (authAuto.enabled && !authAuto.overridden)) {
      document.auth =
        auth.type === 'digest'
          ? {
              type: 'digest',
              username: auth.username,
              password: auth.password,
              algorithm: auth.digestAlgorithm,
              qop: auth.digestQop,
              disable_retry: auth.digestDisableRetry,
            }
          : {
              type: 'ntlm',
              username: auth.username,
              password: auth.password,
              domain: auth.ntlmDomain,
              workstation: auth.ntlmWorkstation,
            };
    }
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
