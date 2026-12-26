/**
 * GraphQL subscriptions over the existing WebSocket transport.
 *
 * Supports the modern `graphql-transport-ws` protocol and falls back to the
 * legacy `graphql-ws` (subscriptions-transport-ws) subprotocol when that is
 * what the server negotiates.
 */
import type { Header, WebSocketConnectParams } from '@shared/contract';
import {
  authAuthorizationValue,
  effectiveAuth,
  type ApiAuthModel,
  type RequestModel,
} from '../api-model';
import {
  buildGraphqlWirePayload,
  graphqlVariablesError,
  normalizeGraphqlSseMethod,
  resolveGraphqlOperationSelection,
  type GraphqlOperationType,
  type GraphqlSseMethod,
} from './graphql';
import {
  interpretGraphqlIncrementalSseEvent,
  type IncrementalSseGraphqlAction,
} from './graphql-incremental';
import type { SseEvent } from './sse';
import {
  parseWebSocketSubprotocols,
  validateWebSocketSubprotocols,
  validateWebSocketUrl,
} from './websocket';

export type GraphqlWsProtocol = 'graphql-transport-ws' | 'graphql-ws';

export const GRAPHQL_WS_PROTOCOL: GraphqlWsProtocol = 'graphql-transport-ws';
export const GRAPHQL_WS_LEGACY_PROTOCOL: GraphqlWsProtocol = 'graphql-ws';

export function resolveGraphqlWsProtocol(
  negotiated: string | undefined | null,
): GraphqlWsProtocol | null {
  const value = (negotiated ?? '').trim();
  if (!value) return GRAPHQL_WS_PROTOCOL;
  if (value === GRAPHQL_WS_PROTOCOL) return GRAPHQL_WS_PROTOCOL;
  if (value === GRAPHQL_WS_LEGACY_PROTOCOL) return GRAPHQL_WS_LEGACY_PROTOCOL;
  return null;
}

export function graphqlSubscriptionWebSocketUrl(rawUrl: string): {
  url: string;
  error: string | null;
} {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return {
      url: '',
      error: 'Enter a GraphQL endpoint URL before subscribing.',
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      url: '',
      error: `Invalid GraphQL endpoint URL: ${trimmed}`,
    };
  }
  if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
  else if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    return {
      url: '',
      error: `Unsupported GraphQL subscription URL scheme: ${parsed.protocol} (use http, https, ws or wss).`,
    };
  }
  const urlError = validateWebSocketUrl(parsed.toString());
  if (urlError) return { url: '', error: urlError };
  return { url: parsed.toString(), error: null };
}

export interface GraphqlSubscriptionBuild {
  params: WebSocketConnectParams | null;
  payload: Record<string, unknown> | null;
  operationName: string;
  operationType: GraphqlOperationType | null;
  error: string | null;
}

/** Explicit request headers plus resolved auth headers for the WS upgrade. */
export function graphqlSubscriptionHeaders(
  request: RequestModel,
  resolve: (value: string) => string,
  collectionAuth?: ApiAuthModel | null,
): Header[] {
  const headers: Header[] = [];
  const seen = new Set<string>();
  const add = (rawName: string, value: string) => {
    const name = rawName.trim();
    if (!name) return;
    const lower = name.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    headers.push({ name, value });
  };
  for (const header of request.headers) {
    if (!header.enabled) continue;
    add(resolve(header.key), resolve(header.value));
  }
  const auth = effectiveAuth(request.auth, collectionAuth ?? null);
  const resolvedAuth: ApiAuthModel = {
    ...auth,
    username: resolve(auth.username),
    password: resolve(auth.password),
    token: resolve(auth.token),
    apiKeyName: resolve(auth.apiKeyName),
    apiKeyValue: resolve(auth.apiKeyValue),
    oauthHeaderPrefix: resolve(auth.oauthHeaderPrefix),
  };
  const authorization = authAuthorizationValue(resolvedAuth);
  if (authorization) add('Authorization', authorization);
  if (
    resolvedAuth.type === 'apikey' &&
    resolvedAuth.apiKeyName &&
    resolvedAuth.apiKeyInHeader
  ) {
    add(resolvedAuth.apiKeyName, resolvedAuth.apiKeyValue);
  }
  return headers;
}

export interface ResolvedGraphqlSubscriptionDocument {
  url: string;
  headers: Header[];
  payload: Record<string, unknown>;
}

/** Resolve variables and build the WebSocket connect + subscribe payload. */
export function buildGraphqlSubscriptionParams(
  request: RequestModel,
  resolve: (value: string) => string,
  collectionAuth?: ApiAuthModel | null,
  resolved?: ResolvedGraphqlSubscriptionDocument | null,
): GraphqlSubscriptionBuild {
  const fail = (error: string): GraphqlSubscriptionBuild => ({
    params: null,
    payload: null,
    operationName: '',
    operationType: null,
    error,
  });
  const { url: wsUrl, error: urlError } = graphqlSubscriptionWebSocketUrl(
    resolved?.url ?? resolve(request.url),
  );
  if (urlError || !wsUrl) {
    return fail(urlError ?? 'Enter a GraphQL endpoint URL before subscribing.');
  }
  const query = resolve(request.body.text);
  const persistedId = resolve(request.body.persistedQueryId).trim();
  if (!query.trim() && !persistedId) {
    return fail('The GraphQL subscription query is empty.');
  }
  const variablesError = graphqlVariablesError(
    resolve(request.body.graphqlVariables),
  );
  if (variablesError) {
    return fail(`GraphQL variables are not valid JSON: ${variablesError}`);
  }
  const selection = resolveGraphqlOperationSelection(
    query,
    resolve(request.body.operationName),
  );
  if (selection.missing) {
    return fail(
      `The document has no operation named '${selection.operationName}'.`,
    );
  }
  if (selection.ambiguous) {
    return fail(
      'The document declares multiple operations; choose an operation to subscribe.',
    );
  }
  if (!selection.operation) {
    return fail('The query does not contain a subscription operation.');
  }
  if (selection.operation.type !== 'subscription') {
    return fail(
      `Selected operation is a ${selection.operation.type}, not a subscription.`,
    );
  }
  const payload =
    resolved?.payload ??
    buildGraphqlWirePayload(
      {
        text: request.body.text,
        graphqlVariables: request.body.graphqlVariables,
        operationName: request.body.operationName,
        persistedQueryId: request.body.persistedQueryId,
      },
      resolve,
    );
  const headers =
    resolved?.headers ??
    graphqlSubscriptionHeaders(request, resolve, collectionAuth);
  const custom = parseWebSocketSubprotocols(
    resolve(request.body.websocketSubprotocols),
  );
  const subprotocols = [
    GRAPHQL_WS_PROTOCOL,
    GRAPHQL_WS_LEGACY_PROTOCOL,
    ...custom.filter(
      (protocol) =>
        protocol !== GRAPHQL_WS_PROTOCOL &&
        protocol !== GRAPHQL_WS_LEGACY_PROTOCOL,
    ),
  ];
  const protocolError = validateWebSocketSubprotocols(subprotocols);
  if (protocolError) return fail(protocolError);
  return {
    params: {
      url: wsUrl,
      headers,
      subprotocols,
      timeoutMs: request.settings.timeoutMs,
      verifyTls: request.settings.verifyTls,
    },
    payload,
    operationName: selection.operationName,
    operationType: selection.operation.type,
    error: null,
  };
}

export function graphqlSubscriptionHttpUrl(rawUrl: string): {
  url: string;
  error: string | null;
} {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return {
      url: '',
      error: 'Enter a GraphQL endpoint URL before subscribing.',
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { url: '', error: `Invalid GraphQL endpoint URL: ${trimmed}` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      url: '',
      error: `Unsupported GraphQL SSE URL scheme: ${parsed.protocol} (use http or https).`,
    };
  }
  if (!parsed.hostname) {
    return { url: '', error: 'GraphQL endpoint URL needs a host.' };
  }
  return { url: parsed.toString(), error: null };
}

function setHeaderCaseInsensitive(
  headers: Header[],
  name: string,
  value: string,
): void {
  const lower = name.toLowerCase();
  const index = headers.findIndex(
    (header) => header.name.trim().toLowerCase() === lower,
  );
  if (index >= 0) {
    headers[index] = { ...headers[index], name, value };
  } else {
    headers.push({ name, value });
  }
}

function deleteHeaderCaseInsensitive(headers: Header[], name: string): void {
  const lower = name.toLowerCase();
  for (let index = headers.length - 1; index >= 0; index -= 1) {
    if (headers[index].name.trim().toLowerCase() === lower) {
      headers.splice(index, 1);
    }
  }
}

export interface GraphqlSseSubscriptionParams {
  url: string;
  method: 'POST' | 'GET';
  headers: Header[];
  body?: string;
  timeoutMs: number;
  verifyTls: boolean;
}

export interface GraphqlSseSubscriptionBuild {
  params: GraphqlSseSubscriptionParams | null;
  payload: Record<string, unknown> | null;
  operationName: string;
  operationType: GraphqlOperationType | null;
  error: string | null;
}

function appendPayloadQueryParams(
  url: URL,
  payload: Record<string, unknown>,
): void {
  const query = payload['query'];
  if (typeof query === 'string') url.searchParams.set('query', query);
  const variables = payload['variables'];
  if (variables !== undefined && variables !== null) {
    url.searchParams.set(
      'variables',
      typeof variables === 'string' ? variables : JSON.stringify(variables),
    );
  }
  const operationName = payload['operationName'];
  if (typeof operationName === 'string' && operationName) {
    url.searchParams.set('operationName', operationName);
  }
  const extensions = payload['extensions'];
  if (extensions && typeof extensions === 'object') {
    url.searchParams.set('extensions', JSON.stringify(extensions));
  }
}

/**
 * Build a GraphQL-over-SSE request (distinct-connections protocol). `auto`
 * starts with POST + JSON body; the subscription panel retries with GET query
 * parameters when the server rejects POST with 405/501.
 */
export function buildGraphqlSseSubscriptionRequest(
  request: RequestModel,
  resolve: (value: string) => string,
  collectionAuth?: ApiAuthModel | null,
  options?: {
    method?: GraphqlSseMethod;
    resolved?: ResolvedGraphqlSubscriptionDocument | null;
  },
): GraphqlSseSubscriptionBuild {
  const fail = (error: string): GraphqlSseSubscriptionBuild => ({
    params: null,
    payload: null,
    operationName: '',
    operationType: null,
    error,
  });
  const { url: httpUrl, error: urlError } = graphqlSubscriptionHttpUrl(
    options?.resolved?.url ?? resolve(request.url),
  );
  if (urlError || !httpUrl) {
    return fail(urlError ?? 'Enter a GraphQL endpoint URL before subscribing.');
  }
  const query = resolve(request.body.text);
  const persistedId = resolve(request.body.persistedQueryId).trim();
  if (!query.trim() && !persistedId) {
    return fail('The GraphQL subscription query is empty.');
  }
  const variablesError = graphqlVariablesError(
    resolve(request.body.graphqlVariables),
  );
  if (variablesError) {
    return fail(`GraphQL variables are not valid JSON: ${variablesError}`);
  }
  const selection = resolveGraphqlOperationSelection(
    query,
    resolve(request.body.operationName),
  );
  if (selection.missing) {
    return fail(
      `The document has no operation named '${selection.operationName}'.`,
    );
  }
  if (selection.ambiguous) {
    return fail(
      'The document declares multiple operations; choose an operation to subscribe.',
    );
  }
  if (!selection.operation) {
    return fail('The query does not contain a subscription operation.');
  }
  if (selection.operation.type !== 'subscription') {
    return fail(
      `Selected operation is a ${selection.operation.type}, not a subscription.`,
    );
  }
  const payload =
    options?.resolved?.payload ??
    buildGraphqlWirePayload(
      {
        text: request.body.text,
        graphqlVariables: request.body.graphqlVariables,
        operationName: request.body.operationName,
        persistedQueryId: request.body.persistedQueryId,
      },
      resolve,
    );
  const headers = [
    ...(options?.resolved?.headers ??
      graphqlSubscriptionHeaders(request, resolve, collectionAuth)),
  ].map((header) => ({ ...header }));
  setHeaderCaseInsensitive(headers, 'Accept', 'text/event-stream');
  const requestedMethod = options?.method
    ? normalizeGraphqlSseMethod(options.method)
    : 'post';
  if (requestedMethod === 'get') {
    deleteHeaderCaseInsensitive(headers, 'Content-Type');
    const url = new URL(httpUrl);
    appendPayloadQueryParams(url, payload);
    return {
      params: {
        url: url.toString(),
        method: 'GET',
        headers,
        timeoutMs: request.settings.timeoutMs,
        verifyTls: request.settings.verifyTls,
      },
      payload,
      operationName: selection.operationName,
      operationType: selection.operation.type,
      error: null,
    };
  }
  setHeaderCaseInsensitive(headers, 'Content-Type', 'application/json');
  return {
    params: {
      url: httpUrl,
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      timeoutMs: request.settings.timeoutMs,
      verifyTls: request.settings.verifyTls,
    },
    payload,
    operationName: selection.operationName,
    operationType: selection.operation.type,
    error: null,
  };
}

export function graphqlSseShouldFallbackToGet(status: number | undefined): boolean {
  return status === 405 || status === 501;
}

export type GraphqlSseAction =
  | {
      kind: 'next';
      payload: unknown;
      raw: string;
      incremental: boolean;
    }
  | { kind: 'complete'; payload?: unknown }
  | { kind: 'error'; payload: unknown; error: string }
  | { kind: 'malformed'; raw: string; error: string }
  | { kind: 'ignored' };

/** Interpret one GraphQL-over-SSE event (`next`/`complete`/`error` or default `data`). */
export function interpretGraphqlSseEvent(
  event: Pick<SseEvent, 'event' | 'data'>,
): GraphqlSseAction {
  const action: IncrementalSseGraphqlAction =
    interpretGraphqlIncrementalSseEvent(event);
  switch (action.kind) {
    case 'ignored':
      return { kind: 'ignored' };
    case 'complete':
      return { kind: 'complete', payload: action.payload };
    case 'error':
      return {
        kind: 'error',
        payload: action.payload,
        error: action.error ?? 'GraphQL SSE error event',
      };
    case 'malformed':
      return {
        kind: 'malformed',
        raw: action.raw ?? '',
        error: action.error ?? 'Malformed GraphQL SSE event',
      };
    case 'next':
    case 'incremental':
      return {
        kind: 'next',
        payload: action.payload,
        raw: action.raw ?? '',
        incremental: action.kind === 'incremental',
      };
  }
}

export function formatGraphqlSsePayload(payload: unknown): string {
  return formatGraphqlWsPayload(payload);
}

export function graphqlWsConnectionInitMessage(
  headers?: Header[],
): string {
  const entries = (headers ?? [])
    .map((header) => [header.name.trim(), header.value] as const)
    .filter(([name]) => !!name);
  const payload =
    entries.length > 0
      ? { ...Object.fromEntries(entries), headers: Object.fromEntries(entries) }
      : {};
  return JSON.stringify({ type: 'connection_init', payload });
}

export function graphqlWsSubscribeMessage(
  protocol: GraphqlWsProtocol,
  id: string,
  payload: Record<string, unknown>,
): string {
  return JSON.stringify({
    type: protocol === 'graphql-ws' ? 'start' : 'subscribe',
    id,
    payload,
  });
}

export function graphqlWsCompleteMessage(
  protocol: GraphqlWsProtocol,
  id: string,
): string {
  return JSON.stringify({
    type: protocol === 'graphql-ws' ? 'stop' : 'complete',
    id,
  });
}

export function graphqlWsPongMessage(): string {
  return JSON.stringify({ type: 'pong' });
}

export type GraphqlWsAction =
  | { kind: 'ack' }
  | { kind: 'ping' }
  | { kind: 'pong' }
  | { kind: 'keepalive' }
  | { kind: 'next'; id: string; payload: unknown }
  | { kind: 'error'; id: string; payload: unknown }
  | { kind: 'complete'; id: string }
  | { kind: 'connection_error'; payload: unknown }
  | { kind: 'unknown'; raw: unknown };

/** Interpret one server text frame for either GraphQL WS subprotocol. */
export function interpretGraphqlWsMessage(raw: string): GraphqlWsAction {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return { kind: 'unknown', raw };
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    return { kind: 'unknown', raw: decoded };
  }
  const message = decoded as Record<string, unknown>;
  const type = typeof message['type'] === 'string' ? message['type'] : '';
  const id = typeof message['id'] === 'string' ? message['id'] : '';
  const payload = message['payload'];
  switch (type) {
    case 'connection_ack':
      return { kind: 'ack' };
    case 'connection_error':
      return { kind: 'connection_error', payload: payload ?? message };
    case 'ping':
      return { kind: 'ping' };
    case 'pong':
      return { kind: 'pong' };
    case 'ka':
      return { kind: 'keepalive' };
    case 'next':
    case 'data':
      if (!id) return { kind: 'unknown', raw: decoded };
      return { kind: 'next', id, payload };
    case 'error':
      if (!id) return { kind: 'connection_error', payload: payload ?? message };
      return { kind: 'error', id, payload };
    case 'complete':
      if (!id) return { kind: 'unknown', raw: decoded };
      return { kind: 'complete', id };
    default:
      return { kind: 'unknown', raw: decoded };
  }
}

export function formatGraphqlWsPayload(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  try {
    return JSON.stringify(payload, null, 2);
  } catch {
    return String(payload);
  }
}
