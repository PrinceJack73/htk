import {
  emptyAuth,
  newId,
  makeNewRequest,
  newCollectionModel,
  type ApiAuthModel,
  type ApiScriptsModel,
  type ApiItemModel,
  type CollectionModel,
  type KeyValue,
  type MqttMessageModel,
  type MqttSubscriptionModel,
  type MultipartFieldModel,
  type RawBodyType,
  type RequestBodyModel,
  type RequestModel,
  type RequestSettingsModel,
  type SocketIoEventModel,
  type WebSocketMessageModel,
} from '../../api-model';

export function asMap(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {};
}

export function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asString(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (value == null) return fallback;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

export function asBool(value: unknown, fallback = false): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const lower = value.toLowerCase();
    if (lower === 'true' || lower === '1' || lower === 'yes') return true;
    if (lower === 'false' || lower === '0' || lower === 'no') return false;
  }
  return fallback;
}

export function optionalBool(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true' || lower === 'yes' || lower === '1') return true;
    if (lower === 'false' || lower === 'no' || lower === '0') return false;
  }
  return null;
}

export function optionalInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function optionalNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number.parseFloat(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function stringify(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function makeImportedCollection(
  name: string,
  items: ApiItemModel[] = [],
  options?: {
    variables?: KeyValue[];
    auth?: ApiAuthModel;
    scripts?: ApiScriptsModel;
    id?: string;
  },
): CollectionModel {
  const base = newCollectionModel(name);
  return {
    ...base,
    name,
    items,
    variables: options?.variables ?? [],
    ...(options?.auth ? { auth: options.auth } : {}),
    ...(options?.scripts ? { scripts: options.scripts } : {}),
    raw: {
      version: 3,
      id: options?.id ?? base.raw.id ?? newId('col'),
    },
  };
}

export function emptyMultipartField(init?: Partial<MultipartFieldModel>): MultipartFieldModel {
  return {
    id: init?.id ?? newId('mp'),
    name: init?.name ?? '',
    value: init?.value ?? '',
    path: init?.path ?? '',
    filename: init?.filename ?? '',
    contentType: init?.contentType ?? '',
    isFile: init?.isFile ?? false,
    enabled: init?.enabled ?? true,
  };
}

export function bodyNone(): RequestBodyModel {
  return {
    mode: 'none',
    rawType: 'text',
    text: '',
    base64: '',
    multipart: [],
    graphqlVariables: '',
    persistedQueryId: '',
    operationName: '',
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
  };
}

export function bodyWebsocket(init?: {
  subprotocols?: string;
  messages?: WebSocketMessageModel[];
  text?: string;
  base64?: string;
}): RequestBodyModel {
  return {
    ...bodyNone(),
    mode: 'websocket',
    text: init?.text ?? '',
    base64: init?.base64 ?? '',
    websocketSubprotocols: init?.subprotocols ?? '',
    websocketMessages: init?.messages ?? [],
  };
}

export function bodySocketIo(init?: {
  version?: RequestBodyModel['socketioVersion'];
  transport?: RequestBodyModel['socketioTransport'];
  reconnect?: boolean;
  reconnectMaxAttempts?: number;
  namespaces?: string;
  auth?: string;
  eventNamespace?: string;
  eventName?: string;
  eventArgs?: string;
  events?: SocketIoEventModel[];
}): RequestBodyModel {
  return {
    ...bodyNone(),
    mode: 'socketio',
    socketioVersion: init?.version ?? 'v4',
    socketioTransport: init?.transport ?? 'auto',
    socketioReconnect: init?.reconnect ?? false,
    socketioReconnectMaxAttempts: init?.reconnectMaxAttempts ?? 5,
    socketioNamespaces: init?.namespaces ?? '/',
    socketioAuth: init?.auth ?? '',
    socketioEventNamespace: init?.eventNamespace ?? '/',
    socketioEventName: init?.eventName ?? '',
    socketioEventArgs: init?.eventArgs ?? '[]',
    socketioEvents: init?.events ?? [],
  };
}

export function bodyMqtt(init?: {
  clientId?: string;
  username?: string;
  password?: string;
  authenticationMethod?: string;
  authenticationData?: string;
  keepalive?: number;
  protocolVersion?: RequestBodyModel['mqttProtocolVersion'];
  cleanSession?: boolean;
  sessionExpiryInterval?: number;
  receiveMaximum?: number;
  maximumPacketSize?: number;
  topicAliasMaximum?: number;
  willEnabled?: boolean;
  willTopic?: string;
  willPayload?: string;
  willPayloadEncoding?: RequestBodyModel['mqttWillPayloadEncoding'];
  willQos?: RequestBodyModel['mqttWillQos'];
  willRetain?: boolean;
  willDelayInterval?: number;
  willMessageExpiryInterval?: number;
  willContentType?: string;
  willResponseTopic?: string;
  willCorrelationData?: string;
  willUserProperties?: RequestBodyModel['mqttWillUserProperties'];
  subscriptions?: MqttSubscriptionModel[];
  messages?: MqttMessageModel[];
  publishTopic?: string;
  publishPayload?: string;
  publishPayloadEncoding?: RequestBodyModel['mqttPublishPayloadEncoding'];
  publishQos?: RequestBodyModel['mqttPublishQos'];
  publishRetain?: boolean;
  publishContentType?: string;
  publishResponseTopic?: string;
  publishCorrelationData?: string;
  publishMessageExpiryInterval?: number;
  publishTopicAlias?: number;
  publishPayloadFormatIndicator?: boolean;
  publishUserProperties?: RequestBodyModel['mqttPublishUserProperties'];
}): RequestBodyModel {
  return {
    ...bodyNone(),
    mode: 'mqtt',
    mqttClientId: init?.clientId ?? '',
    mqttUsername: init?.username ?? '',
    mqttPassword: init?.password ?? '',
    mqttAuthenticationMethod: init?.authenticationMethod ?? '',
    mqttAuthenticationData: init?.authenticationData ?? '',
    mqttKeepalive: init?.keepalive ?? 60,
    mqttProtocolVersion: init?.protocolVersion ?? 4,
    mqttCleanSession: init?.cleanSession ?? true,
    mqttSessionExpiryInterval: init?.sessionExpiryInterval ?? 0,
    mqttReceiveMaximum: init?.receiveMaximum ?? 65535,
    mqttMaximumPacketSize: init?.maximumPacketSize ?? 0,
    mqttTopicAliasMaximum: init?.topicAliasMaximum ?? 0,
    mqttWillEnabled: init?.willEnabled ?? false,
    mqttWillTopic: init?.willTopic ?? '',
    mqttWillPayload: init?.willPayload ?? '',
    mqttWillPayloadEncoding: init?.willPayloadEncoding ?? 'text',
    mqttWillQos: init?.willQos ?? 0,
    mqttWillRetain: init?.willRetain ?? false,
    mqttWillDelayInterval: init?.willDelayInterval ?? 0,
    mqttWillMessageExpiryInterval: init?.willMessageExpiryInterval ?? 0,
    mqttWillContentType: init?.willContentType ?? '',
    mqttWillResponseTopic: init?.willResponseTopic ?? '',
    mqttWillCorrelationData: init?.willCorrelationData ?? '',
    mqttWillUserProperties: init?.willUserProperties ?? [],
    mqttSubscriptions: init?.subscriptions ?? [],
    mqttMessages: init?.messages ?? [],
    mqttPublishTopic: init?.publishTopic ?? '',
    mqttPublishPayload: init?.publishPayload ?? '',
    mqttPublishPayloadEncoding: init?.publishPayloadEncoding ?? 'text',
    mqttPublishQos: init?.publishQos ?? 0,
    mqttPublishRetain: init?.publishRetain ?? false,
    mqttPublishContentType: init?.publishContentType ?? '',
    mqttPublishResponseTopic: init?.publishResponseTopic ?? '',
    mqttPublishCorrelationData: init?.publishCorrelationData ?? '',
    mqttPublishMessageExpiryInterval: init?.publishMessageExpiryInterval ?? 0,
    mqttPublishTopicAlias: init?.publishTopicAlias ?? 0,
    mqttPublishPayloadFormatIndicator:
      init?.publishPayloadFormatIndicator ?? false,
    mqttPublishUserProperties: init?.publishUserProperties ?? [],
  };
}

export function bodyJson(text: string): RequestBodyModel {
  return { ...bodyNone(), mode: 'json', text };
}

export function bodyRaw(text: string, rawType: RawBodyType = 'text'): RequestBodyModel {
  return { ...bodyNone(), mode: 'raw', rawType, text };
}

export function bodyBase64(base64: string): RequestBodyModel {
  return { ...bodyNone(), mode: 'base64', base64 };
}

export function bodyMultipart(fields: MultipartFieldModel[]): RequestBodyModel {
  return { ...bodyNone(), mode: 'multipart', multipart: fields };
}

export function bodyGraphql(
  query: string,
  variables = '',
  options?: {
    operationName?: string;
    persistedQueryId?: string;
    graphqlIncremental?: boolean;
    graphqlSubscriptionTransport?: RequestBodyModel['graphqlSubscriptionTransport'];
    graphqlSseMethod?: RequestBodyModel['graphqlSseMethod'];
  },
): RequestBodyModel {
  return {
    ...bodyNone(),
    mode: 'graphql',
    text: query,
    graphqlVariables: variables,
    operationName: options?.operationName ?? '',
    persistedQueryId: options?.persistedQueryId ?? '',
    graphqlIncremental: options?.graphqlIncremental ?? false,
    graphqlSubscriptionTransport:
      options?.graphqlSubscriptionTransport ?? 'auto',
    graphqlSseMethod: options?.graphqlSseMethod ?? 'auto',
  };
}

export function makeAuth(
  partial?: Partial<ApiAuthModel>,
): ApiAuthModel {
  return { ...emptyAuth('none'), ...partial };
}

export function makeImportedRequest(init: {
  id?: string;
  name: string;
  method?: string;
  url: string;
  headers?: KeyValue[];
  params?: KeyValue[];
  body?: RequestBodyModel;
  settings?: Partial<RequestSettingsModel>;
  auth?: ApiAuthModel;
  variables?: KeyValue[];
  scripts?: ApiScriptsModel;
  graphqlSchemaUrl?: string;
}): RequestModel {
  const base = makeNewRequest(init.name, {
    method: (init.method || 'GET').toUpperCase(),
    url: init.url,
  });
  return {
    ...base,
    id: init.id ?? base.id,
    headers: init.headers ?? [],
    params: init.params ?? [],
    body: init.body ?? bodyNone(),
    settings: { ...base.settings, ...(init.settings ?? {}) },
    auth: init.auth ?? makeAuth({ type: 'inherit' }),
    variables: init.variables ?? [],
    ...(init.scripts ? { scripts: init.scripts } : {}),
    ...(init.graphqlSchemaUrl
      ? { graphqlSchemaUrl: init.graphqlSchemaUrl }
      : {}),
  };
}

export function fallbackRequestName(url: string): string {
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

export class ImportWarningLog {
  private items: string[] = [];
  private seen = new Set<string>();
  private dropped = 0;
  private max: number;
  constructor(max = 200) {
    this.max = max;
  }
  add(message: string) {
    if (this.seen.has(message)) return;
    this.seen.add(message);
    if (this.items.length >= this.max) {
      this.dropped++;
      return;
    }
    this.items.push(message);
  }
  finish(): string[] {
    if (this.dropped === 0) return [...this.items];
    return [...this.items, `${this.dropped} further warnings were dropped.`];
  }
}

export const HTTP_METHODS = new Set([
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
]);

export function makeNewIdSafe(prefix: string): string {
  return newId(prefix);
}

export function ensureHeader(
  headers: KeyValue[],
  name: string,
  value: string,
) {
  if (headers.some((header) => header.key.trim().toLowerCase() === name.toLowerCase())) {
    return;
  }
  headers.push({ id: newId('kv'), key: name, value, enabled: true });
}

export function findHeader(headers: KeyValue[], name: string): string {
  const match = headers.find(
    (header) => header.key.toLowerCase() === name.toLowerCase(),
  );
  return match?.value ?? '';
}
