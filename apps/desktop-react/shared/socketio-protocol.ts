/**
 * Pure Engine.IO / Socket.IO v2-v4 protocol helpers shared by the Electron
 * transport, the renderer and unit tests. Keep this file free of Node/Electron
 * imports so both tsconfigs can compile it.
 */

export type SocketIoVersion = 'v4' | 'v3' | 'v2';
export type SocketIoTransport = 'websocket' | 'polling';
export type SocketIoTransportMode = 'auto' | SocketIoTransport;

export const SOCKETIO_DEFAULT_MAX_PACKET_BYTES = 16 * 1024 * 1024;
export const SOCKETIO_MAX_NAMESPACES = 16;
export const SOCKETIO_MAX_BINARY_ATTACHMENTS = 64;
export const SOCKETIO_ENGINE_PACKET_SEPARATOR = '\x1e';
export const SOCKETIO_BINARY_PLACEHOLDER_KEY = '_placeholder';
export const SOCKETIO_BINARY_DISPLAY_KEY = '$binary';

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
      attachments?: number;
      event?: string;
      args?: unknown[];
    }
  | {
      kind: 'binary_ack';
      namespace: string;
      ackId?: number;
      attachments?: number;
      args?: unknown[];
    };

export interface SocketIoBinaryPlaceholder {
  _placeholder: true;
  num: number;
}

export interface SocketIoEncodedPacket {
  text: string;
  attachments: Uint8Array[];
  binary: boolean;
}

export type EngineIoPayloadPacket =
  | { kind: 'text'; text: string }
  | { kind: 'binary'; data: Uint8Array };

export function normalizeSocketIoTransportMode(
  raw: unknown,
): SocketIoTransportMode {
  const text = String(raw ?? '').trim().toLowerCase();
  if (text === 'websocket' || text === 'ws') return 'websocket';
  if (text === 'polling' || text === 'poll' || text === 'long-polling' || text === 'longpolling') {
    return 'polling';
  }
  return 'auto';
}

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
 * Convert a user supplied server URL into an Engine.IO endpoint
 * (`/socket.io/?EIO=4&transport=websocket` by default). Polling endpoints keep
 * the http(s) scheme and select `transport=polling`.
 */
export function buildSocketIoEndpoint(
  rawUrl: string,
  version: SocketIoVersion,
  transport: SocketIoTransport = 'websocket',
): string {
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
  query.set('transport', transport);
  query.delete('sid');
  const search = query.toString();
  const scheme =
    transport === 'polling'
      ? secure
        ? 'https:'
        : 'http:'
      : secure
        ? 'wss:'
        : 'ws:';
  return `${scheme}//${parsed.host}${pathname}${search ? `?${search}` : ''}`;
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
  let attachments: number | undefined;
  if (isBinary) {
    const attachmentMatch = /^(\d+)-/.exec(rest);
    if (!attachmentMatch) {
      throw new Error('Malformed Socket.IO binary attachment header.');
    }
    attachments = Number(attachmentMatch[1]);
    if (
      !Number.isSafeInteger(attachments) ||
      attachments < 0 ||
      attachments > SOCKETIO_MAX_BINARY_ATTACHMENTS
    ) {
      throw new Error(
        `Socket.IO binary attachments must be between 0 and ${SOCKETIO_MAX_BINARY_ATTACHMENTS}.`,
      );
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
    if (rest.length === 0) {
      // Preserve the minimal header-only shape used by older callers/tests.
      return socketType === SOCKET_IO_BINARY_EVENT
        ? { kind: 'binary_event', namespace, ...(ackId != null ? { ackId } : {}) }
        : { kind: 'binary_ack', namespace, ...(ackId != null ? { ackId } : {}) };
    }
    let binaryData: unknown;
    try {
      binaryData = JSON.parse(rest);
    } catch {
      throw new Error('Socket.IO binary packet payload is not valid JSON.');
    }
    if (!Array.isArray(binaryData)) {
      throw new Error('Socket.IO binary packet payload must be a JSON array.');
    }
    validateSocketIoBinaryPlaceholders(binaryData, attachments ?? 0);
    if (socketType === SOCKET_IO_BINARY_EVENT) {
      if (typeof binaryData[0] !== 'string' || !binaryData[0]) {
        throw new Error(
          'Socket.IO binary EVENT packet must be a JSON array starting with an event name.',
        );
      }
      return {
        kind: 'binary_event',
        namespace,
        ...(ackId != null ? { ackId } : {}),
        attachments: attachments ?? 0,
        event: binaryData[0],
        args: binaryData.slice(1),
      };
    }
    if (ackId == null) {
      throw new Error('Socket.IO binary ACK packet is missing an ack id.');
    }
    return {
      kind: 'binary_ack',
      namespace,
      ackId,
      attachments: attachments ?? 0,
      args: binaryData,
    };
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

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    const slice = bytes.subarray(offset, Math.min(bytes.length, offset + chunk));
    let part = '';
    for (let index = 0; index < slice.length; index += 1) {
      part += String.fromCharCode(slice[index]);
    }
    binary += part;
  }
  return btoa(binary);
}

function base64ToBytes(text: string): Uint8Array {
  const compact = String(text ?? '').replace(/\s+/g, '');
  if (!compact) return new Uint8Array();
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    throw new Error('Invalid base64 payload.');
  }
  const unpadded = compact.replace(/=+$/, '');
  if (unpadded.length % 4 === 1) {
    throw new Error('Invalid base64 payload.');
  }
  const padded = unpadded.padEnd(unpadded.length + ((4 - (unpadded.length % 4)) % 4), '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

export function socketIoBytesToBase64(bytes: Uint8Array): string {
  return bytesToBase64(bytes);
}

export function socketIoBase64ToBytes(text: string): Uint8Array {
  return base64ToBytes(text);
}

export function isSocketIoBinaryPlaceholder(value: unknown): value is SocketIoBinaryPlaceholder {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>)['_placeholder'] === true
  );
}

function collectPlaceholders(value: unknown, out: number[]): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectPlaceholders(entry, out);
    return;
  }
  if (!value || typeof value !== 'object' || value instanceof Uint8Array) return;
  const record = value as Record<string, unknown>;
  if (record['_placeholder'] === true) {
    const num = record['num'];
    if (typeof num !== 'number' || !Number.isSafeInteger(num) || num < 0) {
      throw new Error('Socket.IO binary placeholder has an invalid num.');
    }
    out.push(num);
    return;
  }
  for (const entry of Object.values(record)) collectPlaceholders(entry, out);
}

export function containsSocketIoBinaryPlaceholders(value: unknown): boolean {
  const out: number[] = [];
  collectPlaceholders(value, out);
  return out.length > 0;
}

export function validateSocketIoBinaryPlaceholders(
  value: unknown,
  attachments: number,
): void {
  const out: number[] = [];
  collectPlaceholders(value, out);
  if (attachments < 0 || attachments > SOCKETIO_MAX_BINARY_ATTACHMENTS) {
    throw new Error(
      `Socket.IO binary attachments must be between 0 and ${SOCKETIO_MAX_BINARY_ATTACHMENTS}.`,
    );
  }
  for (const num of out) {
    if (num >= attachments) {
      throw new Error(
        `Socket.IO binary placeholder ${num} has no matching attachment (got ${attachments}).`,
      );
    }
  }
}

/**
 * Replace binary placeholder objects and Uint8Array values with actual bytes
 * after all Engine.IO attachments have been received.
 */
export function resolveSocketIoBinaryPlaceholders(
  value: unknown,
  attachments: Uint8Array[],
): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => resolveSocketIoBinaryPlaceholders(entry, attachments));
  }
  if (!value || typeof value !== 'object' || value instanceof Uint8Array) return value;
  const record = value as Record<string, unknown>;
  if (record['_placeholder'] === true) {
    const num = record['num'];
    if (
      typeof num !== 'number' ||
      !Number.isSafeInteger(num) ||
      num < 0 ||
      num >= attachments.length
    ) {
      throw new Error('Socket.IO binary placeholder does not match any attachment.');
    }
    return attachments[num];
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    out[key] = resolveSocketIoBinaryPlaceholders(entry, attachments);
  }
  return out;
}

function deconstructSocketIoBinary(
  value: unknown,
  attachments: Uint8Array[],
): unknown {
  if (value instanceof Uint8Array) {
    if (attachments.length >= SOCKETIO_MAX_BINARY_ATTACHMENTS) {
      throw new Error(
        `At most ${SOCKETIO_MAX_BINARY_ATTACHMENTS} binary attachments are supported.`,
      );
    }
    const num = attachments.length;
    attachments.push(value);
    return { _placeholder: true, num };
  }
  if (Array.isArray(value)) {
    return value.map((entry) => deconstructSocketIoBinary(entry, attachments));
  }
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out[key] = deconstructSocketIoBinary(entry, attachments);
  }
  return out;
}

export function encodeSocketIoEventPacket(
  namespace: string,
  event: string,
  args: unknown[],
  ackId?: number,
): SocketIoEncodedPacket {
  const name = String(event ?? '');
  if (!name) throw new Error('Socket.IO event name is required.');
  if (!Array.isArray(args)) throw new Error('Socket.IO event arguments must be an array.');
  if (ackId != null) {
    if (!Number.isInteger(ackId) || ackId < 0) {
      throw new Error('Socket.IO ack id must be a non-negative integer.');
    }
  }
  const attachments: Uint8Array[] = [];
  const payload = deconstructSocketIoBinary([name, ...args], attachments);
  if (attachments.length === 0) {
    return {
      text: encodeSocketIoEvent(namespace, event, args, ackId),
      attachments,
      binary: false,
    };
  }
  const body = JSON.stringify(payload);
  const text = `4${SOCKET_IO_BINARY_EVENT}${attachments.length}-${namespacePrefix(namespace)}${ackId != null ? String(ackId) : ''}${body}`;
  return { text, attachments, binary: true };
}

export function encodeSocketIoAckPacket(
  namespace: string,
  ackId: number,
  args: unknown[],
): SocketIoEncodedPacket {
  if (!Number.isInteger(ackId) || ackId < 0) {
    throw new Error('Socket.IO ack id must be a non-negative integer.');
  }
  if (!Array.isArray(args)) throw new Error('Socket.IO ack arguments must be an array.');
  const attachments: Uint8Array[] = [];
  const payload = deconstructSocketIoBinary(args, attachments);
  if (attachments.length === 0) {
    return {
      text: encodeSocketIoAck(namespace, ackId, args),
      attachments,
      binary: false,
    };
  }
  const body = JSON.stringify(payload);
  const text = `4${SOCKET_IO_BINARY_ACK}${attachments.length}-${namespacePrefix(namespace)}${String(ackId)}${body}`;
  return { text, attachments, binary: true };
}

/** Convert Uint8Array values inside args into JSON-friendly base64 markers. */
export function serializeSocketIoArgsForDisplay(args: unknown[]): string {
  return JSON.stringify(args, (_key, value) => {
    if (value instanceof Uint8Array) {
      return { [SOCKETIO_BINARY_DISPLAY_KEY]: bytesToBase64(value) };
    }
    return value;
  });
}

export function encodeEngineIoPollingPayload(
  packets: EngineIoPayloadPacket[],
  version: SocketIoVersion,
): string {
  const engineVersion = socketIoEngineVersion(version);
  const encoded = packets.map((packet) => {
    if (packet.kind === 'text') return packet.text;
    const base64 = bytesToBase64(packet.data);
    return engineVersion === 3 ? `b4${base64}` : `b${base64}`;
  });
  if (engineVersion === 3) {
    return encoded.map((packet) => `${packet.length}:${packet}`).join('');
  }
  return encoded.join(SOCKETIO_ENGINE_PACKET_SEPARATOR);
}

function decodeEngineIoBinaryPayload(
  data: Uint8Array,
  version: SocketIoVersion,
): EngineIoPayloadPacket[] {
  const out: EngineIoPayloadPacket[] = [];
  let offset = 0;
  const decoder = new TextDecoder('utf-8', { fatal: false });
  while (offset < data.length) {
    const flag = data[offset];
    if (flag !== 0 && flag !== 1) {
      throw new Error('Malformed Engine.IO binary polling payload.');
    }
    offset += 1;
    let lengthText = '';
    while (offset < data.length && data[offset] !== 0xff) {
      const char = String.fromCharCode(data[offset]);
      if (!/[0-9]/.test(char)) {
        throw new Error('Malformed Engine.IO binary polling payload length.');
      }
      lengthText += char;
      offset += 1;
      if (lengthText.length > 10) {
        throw new Error('Engine.IO binary polling packet length is too large.');
      }
    }
    if (offset >= data.length || data[offset] !== 0xff || !lengthText) {
      throw new Error('Malformed Engine.IO binary polling payload.');
    }
    offset += 1;
    const length = Number(lengthText);
    if (!Number.isSafeInteger(length) || length < 0 || offset + length > data.length) {
      throw new Error('Malformed Engine.IO binary polling payload body.');
    }
    let payload = data.slice(offset, offset + length);
    offset += length;
    if (flag === 0) {
      out.push({ kind: 'text', text: decoder.decode(payload) });
    } else {
      if (version === 'v2' && payload.length > 0 && payload[0] === ENGINE_IO_MESSAGE) {
        payload = payload.slice(1);
      }
      out.push({ kind: 'binary', data: payload });
    }
  }
  return out;
}

function decodeEngineIoTextPacket(
  packet: string,
  version: SocketIoVersion,
): EngineIoPayloadPacket {
  if (!packet.startsWith('b')) {
    return { kind: 'text', text: packet };
  }
  if (socketIoEngineVersion(version) === 3) {
    const typeChar = packet[1];
    if (typeChar == null || !/^\d$/.test(typeChar)) {
      throw new Error('Malformed Engine.IO base64 packet.');
    }
    if (Number(typeChar) !== ENGINE_IO_MESSAGE) {
      throw new Error(`Unsupported Engine.IO binary packet type: ${typeChar}`);
    }
    return { kind: 'binary', data: base64ToBytes(packet.slice(2)) };
  }
  return { kind: 'binary', data: base64ToBytes(packet.slice(1)) };
}

function splitEngineIoV3StringPayload(text: string): string[] {
  const out: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    let digits = '';
    while (offset < text.length && /[0-9]/.test(text[offset])) {
      digits += text[offset];
      offset += 1;
    }
    if (!digits || text[offset] !== ':') {
      throw new Error('Malformed Engine.IO v3 polling payload length.');
    }
    offset += 1;
    const length = Number(digits);
    if (!Number.isSafeInteger(length) || length < 0 || offset + length > text.length) {
      throw new Error('Malformed Engine.IO v3 polling payload body.');
    }
    out.push(text.slice(offset, offset + length));
    offset += length;
  }
  return out;
}

export function decodeEngineIoPollingPayload(
  data: Uint8Array,
  contentType: string | null | undefined,
  version: SocketIoVersion,
): EngineIoPayloadPacket[] {
  const lowerType = String(contentType ?? '').toLowerCase();
  const looksBinary =
    lowerType.includes('application/octet-stream') ||
    (data.length > 0 &&
      (data[0] === 0 || data[0] === 1) &&
      !(data.length >= 2 && data[1] >= 48 && data[1] <= 57 && lowerType.includes('text/plain')));
  if (looksBinary && data.length > 0 && (data[0] === 0 || data[0] === 1)) {
    return decodeEngineIoBinaryPayload(data, version);
  }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(data);
  if (!text) return [];
  let packets: string[];
  if (socketIoEngineVersion(version) === 3) {
    packets = splitEngineIoV3StringPayload(text);
  } else {
    packets = splitEngineIoPacketText(text);
  }
  return packets.map((packet) => decodeEngineIoTextPacket(packet, version));
}

function parseAckId(text: string): number {
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid Socket.IO ack id: ${text}`);
  }
  return value;
}
