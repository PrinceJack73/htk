/**
 * Pure Engine.IO / Socket.IO v2-v4 protocol helpers shared by the Electron
 * transport, the renderer and unit tests. Keep this file free of Node/Electron
 * imports so both tsconfigs can compile it.
 */

export type SocketIoVersion = 'v4' | 'v3' | 'v2';

export const SOCKETIO_DEFAULT_MAX_PACKET_BYTES = 16 * 1024 * 1024;
export const SOCKETIO_MAX_NAMESPACES = 16;
export const SOCKETIO_ENGINE_PACKET_SEPARATOR = '\x1e';

export const ENGINE_IO_OPEN = 0;
export const ENGINE_IO_CLOSE = 1;
export const ENGINE_IO_PING = 2;
export const ENGINE_IO_PONG = 3;
export const ENGINE_IO_MESSAGE = 4;
export const ENGINE_IO_UPGRADE = 5;
export const ENGINE_IO_NOOP = 6;

export const SOCKET_IO_CONNECT = 0;
export const SOCKET_IO_DISCONNECT = 1;
export const SOCKET_IO_EVENT = 2;
export const SOCKET_IO_ACK = 3;
export const SOCKET_IO_CONNECT_ERROR = 4;
export const SOCKET_IO_BINARY_EVENT = 5;
export const SOCKET_IO_BINARY_ACK = 6;

export interface EngineIoHandshake {
  sid: string;
  upgrades: string[];
  pingInterval: number;
  pingTimeout: number;
  maxPayload: number | null;
}

export type SocketIoPacket =
  | { kind: 'engine'; engineType: number }
  | { kind: 'connect'; namespace: string; auth: unknown }
  | { kind: 'disconnect'; namespace: string }
  | {
      kind: 'event';
      namespace: string;
      ackId?: number;
      event: string;
      args: unknown[];
    }
  | { kind: 'ack'; namespace: string; ackId: number; args: unknown[] }
  | {
      kind: 'connect_error';
      namespace: string;
      message: string;
      data: unknown;
    }
  | {
      kind: 'binary_event';
      namespace: string;
      ackId?: number;
    }
  | {
      kind: 'binary_ack';
      namespace: string;
      ackId?: number;
    };

export function normalizeSocketIoVersion(raw: unknown): SocketIoVersion {
  const text = String(raw ?? '').trim().toLowerCase();
  if (text === 'v2' || text === '2' || text === 'eio3' || text === 'engine.io3') {
    return 'v2';
  }
  if (text === 'v3' || text === '3') return 'v3';
  return 'v4';
}

export function socketIoEngineVersion(version: SocketIoVersion): 3 | 4 {
  return version === 'v2' ? 3 : 4;
}

export function validateSocketIoUrl(rawUrl: string): string | null {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return 'Enter a Socket.IO URL.';
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return `Invalid Socket.IO URL: ${trimmed}`;
  }
  if (
    url.protocol !== 'http:' &&
    url.protocol !== 'https:' &&
    url.protocol !== 'ws:' &&
    url.protocol !== 'wss:'
  ) {
    return `Unsupported Socket.IO URL scheme: ${url.protocol} (use http://, https://, ws:// or wss://)`;
  }
  if (!url.hostname) return 'Socket.IO URL needs a host.';
  return null;
}

/**
 * Convert a user supplied server URL into the Engine.IO WebSocket endpoint
 * (`/socket.io/?EIO=4&transport=websocket` by default).
 */
export function buildSocketIoEndpoint(rawUrl: string, version: SocketIoVersion): string {
  const error = validateSocketIoUrl(rawUrl);
  if (error) throw new Error(error);
  const parsed = new URL(rawUrl.trim());
  const secure = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
  let pathname = parsed.pathname || '/';
  if (pathname === '/') {
    pathname = '/socket.io/';
  } else if (/\/socket\.io$/i.test(pathname)) {
    pathname = `${pathname}/`;
  } else if (!pathname.endsWith('/')) {
    pathname = `${pathname}/`;
  }
  const query = new URLSearchParams(parsed.search);
  query.set('EIO', String(socketIoEngineVersion(version)));
  query.set('transport', 'websocket');
  query.delete('sid');
  const search = query.toString();
  return `${secure ? 'wss:' : 'ws:'}//${parsed.host}${pathname}${search ? `?${search}` : ''}`;
}

export function normalizeSocketIoNamespace(raw: string): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '/';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

export function validateSocketIoNamespace(namespace: string): string | null {
  if (!namespace.startsWith('/')) return `Namespace "${namespace}" must start with "/".`;
  if (namespace.length > 256) return 'Namespace is too long.';
  if (/[\s,]/.test(namespace)) {
    return `Namespace "${namespace}" cannot contain whitespace or commas.`;
  }
  return null;
}

export function parseSocketIoNamespaces(raw: string | string[] | undefined): string[] {
  const parts = Array.isArray(raw)
    ? raw
    : String(raw ?? '').split(/[,\n]+/);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const namespace = normalizeSocketIoNamespace(String(part ?? '').trim());
    if (seen.has(namespace)) continue;
    seen.add(namespace);
    out.push(namespace);
  }
  return out.length ? out : ['/'];
}

export function parseSocketIoAuth(
  raw: string | undefined,
): { auth: Record<string, unknown> | null; error: string | null } {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return { auth: null, error: null };
  let decoded: unknown;
  try {
    decoded = JSON.parse(trimmed);
  } catch {
    return { auth: null, error: 'Socket.IO auth payload is not valid JSON.' };
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    return { auth: null, error: 'Socket.IO auth payload must be a JSON object.' };
  }
  return { auth: decoded as Record<string, unknown>, error: null };
}

function namespacePrefix(namespace: string): string {
  const normalized = normalizeSocketIoNamespace(namespace);
  const error = validateSocketIoNamespace(normalized);
  if (error) throw new Error(error);
  return normalized === '/' ? '' : `${normalized},`;
}

export function encodeSocketIoConnect(
  namespace = '/',
  auth?: Record<string, unknown> | null,
): string {
  const payload =
    auth && auth != null ? JSON.stringify(auth) : '';
  return `4${SOCKET_IO_CONNECT}${namespacePrefix(namespace)}${payload}`;
}

export function encodeSocketIoDisconnect(namespace = '/'): string {
  return `4${SOCKET_IO_DISCONNECT}${namespacePrefix(namespace)}`;
}

export function encodeSocketIoEvent(
  namespace: string,
  event: string,
  args: unknown[],
  ackId?: number,
): string {
  const name = String(event ?? '');
  if (!name) throw new Error('Socket.IO event name is required.');
  if (!Array.isArray(args)) throw new Error('Socket.IO event arguments must be an array.');
  if (ackId != null) {
    if (!Number.isInteger(ackId) || ackId < 0) {
      throw new Error('Socket.IO ack id must be a non-negative integer.');
    }
  }
  const packet = JSON.stringify([name, ...args]);
  return `4${SOCKET_IO_EVENT}${namespacePrefix(namespace)}${ackId != null ? String(ackId) : ''}${packet}`;
}

export function encodeSocketIoAck(
  namespace: string,
  ackId: number,
  args: unknown[],
): string {
  if (!Number.isInteger(ackId) || ackId < 0) {
    throw new Error('Socket.IO ack id must be a non-negative integer.');
  }
  if (!Array.isArray(args)) throw new Error('Socket.IO ack arguments must be an array.');
  return `4${SOCKET_IO_ACK}${namespacePrefix(namespace)}${String(ackId)}${JSON.stringify(args)}`;
}

export function encodeEngineIoPing(): string {
  return String(ENGINE_IO_PING);
}

export function encodeEngineIoPong(): string {
  return String(ENGINE_IO_PONG);
}

export function parseEngineIoHandshake(text: string): EngineIoHandshake {
  const raw = String(text ?? '');
  if (!raw.startsWith(String(ENGINE_IO_OPEN))) {
    throw new Error('Expected an Engine.IO OPEN packet.');
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw.slice(1));
  } catch {
    throw new Error('Engine.IO handshake payload is not valid JSON.');
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new Error('Engine.IO handshake payload must be an object.');
  }
  const map = decoded as Record<string, unknown>;
  const sid = typeof map['sid'] === 'string' ? map['sid'].trim() : '';
  if (!sid) throw new Error('Engine.IO handshake is missing a session id.');
  const pingInterval = Number(map['pingInterval']);
  const pingTimeout = Number(map['pingTimeout']);
  if (!Number.isFinite(pingInterval) || pingInterval < 0) {
    throw new Error('Engine.IO handshake has an invalid pingInterval.');
  }
  if (!Number.isFinite(pingTimeout) || pingTimeout < 0) {
    throw new Error('Engine.IO handshake has an invalid pingTimeout.');
  }
  const upgrades = Array.isArray(map['upgrades'])
    ? map['upgrades'].filter((entry): entry is string => typeof entry === 'string')
    : [];
  const maxPayloadRaw = map['maxPayload'];
  const maxPayload =
    typeof maxPayloadRaw === 'number' &&
    Number.isFinite(maxPayloadRaw) &&
    maxPayloadRaw > 0
      ? Math.trunc(maxPayloadRaw)
      : null;
  return { sid, upgrades, pingInterval, pingTimeout, maxPayload };
}

export function splitEngineIoPacketText(text: string): string[] {
  return String(text ?? '')
    .split(SOCKETIO_ENGINE_PACKET_SEPARATOR)
    .filter((entry) => entry.length > 0);
}

export function parseSocketIoPacket(text: string): SocketIoPacket {
  const raw = String(text ?? '');
  if (!raw) throw new Error('Empty Engine.IO packet.');
  const engineType = raw.charCodeAt(0) - 48;
  if (engineType < 0 || engineType > 6) {
    throw new Error(`Unsupported Engine.IO packet type: ${raw[0]}`);
  }
  if (engineType !== ENGINE_IO_MESSAGE) {
    return { kind: 'engine', engineType };
  }
  if (raw.length < 2) {
    throw new Error('Engine.IO message packet is missing its Socket.IO type.');
  }
  const socketType = raw.charCodeAt(1) - 48;
  if (socketType < 0 || socketType > 6) {
    throw new Error(`Unsupported Socket.IO packet type: ${raw[1]}`);
  }
  let rest = raw.slice(2);
  const isBinary =
    socketType === SOCKET_IO_BINARY_EVENT || socketType === SOCKET_IO_BINARY_ACK;
  if (isBinary) {
    const attachmentMatch = /^(?:\d+)?-/.exec(rest);
    if (!attachmentMatch) {
      throw new Error('Malformed Socket.IO binary attachment header.');
    }
    rest = rest.slice(attachmentMatch[0].length);
  }
  let namespace = '/';
  if (rest.startsWith('/')) {
    const comma = rest.indexOf(',');
    if (comma < 0) {
      throw new Error('Socket.IO namespace prefix is missing a comma.');
    }
    namespace = normalizeSocketIoNamespace(rest.slice(0, comma));
    const nsError = validateSocketIoNamespace(namespace);
    if (nsError) throw new Error(nsError);
    rest = rest.slice(comma + 1);
  }
  let ackId: number | undefined;
  const idMatch = /^(\d+)/.exec(rest);
  if (idMatch) {
    ackId = parseAckId(idMatch[1]);
    rest = rest.slice(idMatch[0].length);
  }
  if (isBinary) {
    return socketType === SOCKET_IO_BINARY_EVENT
      ? { kind: 'binary_event', namespace, ...(ackId != null ? { ackId } : {}) }
      : { kind: 'binary_ack', namespace, ...(ackId != null ? { ackId } : {}) };
  }
  let data: unknown = undefined;
  if (rest.length > 0) {
    try {
      data = JSON.parse(rest);
    } catch {
      throw new Error('Socket.IO packet payload is not valid JSON.');
    }
  }
  switch (socketType) {
    case SOCKET_IO_CONNECT:
      return {
        kind: 'connect',
        namespace,
        auth: data && typeof data === 'object' ? data : {},
      };
    case SOCKET_IO_DISCONNECT:
      return { kind: 'disconnect', namespace };
    case SOCKET_IO_EVENT: {
      if (!Array.isArray(data) || typeof data[0] !== 'string' || !data[0]) {
        throw new Error('Socket.IO EVENT packet must be a JSON array starting with an event name.');
      }
      return {
        kind: 'event',
        namespace,
        ...(ackId != null ? { ackId } : {}),
        event: data[0],
        args: data.slice(1),
      };
    }
    case SOCKET_IO_ACK: {
      if (ackId == null) throw new Error('Socket.IO ACK packet is missing an ack id.');
      if (!Array.isArray(data)) {
        throw new Error('Socket.IO ACK packet payload must be a JSON array.');
      }
      return { kind: 'ack', namespace, ackId, args: data };
    }
    case SOCKET_IO_CONNECT_ERROR: {
      const record =
        data && typeof data === 'object' && !Array.isArray(data)
          ? (data as Record<string, unknown>)
          : {};
      const message =
        typeof record['message'] === 'string' && record['message'].trim()
          ? record['message'].trim()
          : typeof data === 'string'
            ? data
            : 'Socket.IO connection error';
      return { kind: 'connect_error', namespace, message, data };
    }
    default:
      throw new Error(`Unsupported Socket.IO packet type: ${socketType}`);
  }
}

function parseAckId(text: string): number {
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid Socket.IO ack id: ${text}`);
  }
  return value;
}
