import type {
  WebSocketConnectParams,
  WebSocketConnectResult,
  WebSocketEventRow,
} from '@shared/contract';
import {
  newId,
  type RequestModel,
  type WebSocketMessageKind,
  type WebSocketMessageModel,
} from '../api-model';

const PROTOCOL_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Split a comma/newline separated Sec-WebSocket-Protocol list. */
export function parseWebSocketSubprotocols(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of String(text ?? '').split(/[,\n]+/)) {
    const token = part.trim();
    if (!token) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

export function validateWebSocketSubprotocols(tokens: string[]): string | null {
  for (const token of tokens) {
    if (!PROTOCOL_TOKEN.test(token)) {
      return `Invalid WebSocket subprotocol "${token}". Use RFC 6455 token characters.`;
    }
  }
  return null;
}

export function validateWebSocketUrl(rawUrl: string): string | null {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return 'Enter a WebSocket URL.';
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return `Invalid WebSocket URL: ${trimmed}`;
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    return `Unsupported WebSocket URL scheme: ${url.protocol} (use ws:// or wss://)`;
  }
  if (!url.hostname) return 'WebSocket URL needs a host.';
  return null;
}

export interface WebSocketConnectBuild {
  params: WebSocketConnectParams | null;
  error: string | null;
}

/** Resolve variables in the request and build the transport connect payload. */
export function buildWebSocketConnectParams(
  request: RequestModel,
  resolve: (value: string) => string,
): WebSocketConnectBuild {
  const url = resolve(request.url).trim();
  const urlError = validateWebSocketUrl(url);
  if (urlError) return { params: null, error: urlError };
  const protocols = parseWebSocketSubprotocols(
    resolve(request.body.websocketSubprotocols),
  );
  const protocolError = validateWebSocketSubprotocols(protocols);
  if (protocolError) return { params: null, error: protocolError };
  const headers = request.headers
    .filter((header) => header.enabled && header.key.trim() !== '')
    .map((header) => ({
      name: resolve(header.key).trim(),
      value: resolve(header.value),
    }))
    .filter((header) => header.name !== '');
  return {
    error: null,
    params: {
      url,
      headers,
      subprotocols: protocols,
      timeoutMs: request.settings.timeoutMs,
      verifyTls: request.settings.verifyTls,
    },
  };
}

export function makeWebSocketMessage(
  name: string,
  kind: WebSocketMessageKind,
  payload: string,
): WebSocketMessageModel {
  return {
    id: newId('wsm'),
    name: name.trim() || (kind === 'binary' ? 'Binary message' : 'Text message'),
    kind,
    payload,
  };
}

export function webSocketMessageSummary(message: WebSocketMessageModel): string {
  const text = message.kind === 'binary' ? message.payload : message.payload;
  const compact = text.replace(/\s+/g, ' ').trim();
  if (!compact) return message.kind === 'binary' ? '(empty binary)' : '(empty text)';
  return compact.length > 80 ? `${compact.slice(0, 80)}…` : compact;
}

export function webSocketRouteLabel(
  result: Pick<
    WebSocketConnectResult,
    'route' | 'proxyHost' | 'proxyPort' | 'fallbackReason'
  >,
): string {
  if (result.route === 'proxy') {
    const host = result.proxyHost || '127.0.0.1';
    return result.proxyPort
      ? `daemon proxy ${host}:${result.proxyPort}`
      : `daemon proxy ${host}`;
  }
  return 'direct';
}

export function webSocketEventDirectionLabel(
  event: Pick<WebSocketEventRow, 'kind' | 'direction'>,
): string {
  if (event.kind === 'close' || event.kind === 'error') return 'system';
  return event.direction === 'out' ? 'sent' : 'received';
}

export function webSocketEventKindLabel(
  event: { kind: string; opcode?: number },
): string {
  if (event.kind === 'close') return 'close';
  if (event.kind === 'error') return 'error';
  if (event.opcode === 2) return 'binary';
  if (event.opcode === 9) return 'ping';
  if (event.opcode === 10) return 'pong';
  if (event.opcode === 8) return 'close';
  return 'text';
}

export function webSocketEventPreview(event: WebSocketEventRow): string {
  if (event.kind === 'close') {
    return `Closed${event.code ? ` (${event.code})` : ''}${event.reason ? `: ${event.reason}` : ''}`;
  }
  if (event.kind === 'error') return event.error || 'WebSocket error';
  if (event.text != null) {
    const compact = event.text.replace(/\s+/g, ' ').trim();
    return compact.length > 120 ? `${compact.slice(0, 120)}…` : compact;
  }
  if (event.payloadBase64) {
    const compact = event.payloadBase64;
    return compact.length > 120 ? `${compact.slice(0, 120)}…` : compact;
  }
  return '';
}

export function formatWebSocketEventForCopy(event: WebSocketEventRow): string {
  const time = new Date(event.timestampMs).toISOString();
  const arrow =
    event.kind === 'close' || event.kind === 'error'
      ? '•'
      : event.direction === 'out'
        ? '→'
        : '←';
  const label = webSocketEventKindLabel(event);
  const payload =
    event.text != null ? event.text : event.payloadBase64 ?? '';
  const suffix =
    event.kind === 'close'
      ? `${event.code ?? ''}${event.reason ? ` ${event.reason}` : ''}`.trim()
      : event.kind === 'error'
        ? event.error ?? ''
        : payload;
  return `[${time}] ${arrow} ${label}${suffix ? ` ${suffix}` : ''}`;
}
