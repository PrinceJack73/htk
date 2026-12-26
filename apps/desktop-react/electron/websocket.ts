import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net, { type Socket, isIP } from 'node:net';
import tls from 'node:tls';
import type {
  Header,
  WebSocketConnectParams,
  WebSocketConnectResult,
  WebSocketEventRow,
  WebSocketSendParams,
} from '../shared/contract';
import {
  WS_DEFAULT_MAX_MESSAGE_BYTES,
  WS_OPCODE_BINARY,
  WS_OPCODE_CLOSE,
  WS_OPCODE_PING,
  WS_OPCODE_PONG,
  WS_OPCODE_TEXT,
  WsMessageAssembler,
  buildWsClosePayload,
  concatBytes,
  decodeWsFrames,
  encodeWsFrame,
  parseWsClosePayload,
} from '../shared/ws-protocol';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 30_000;
const MAX_HANDSHAKE_TIMEOUT_MS = 5 * 60_000;
const RESERVED_HANDSHAKE_HEADERS = new Set([
  'upgrade',
  'connection',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-protocol',
  'sec-websocket-extensions',
]);
const PROTOCOL_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const MAX_HANDSHAKE_HEAD_BYTES = 64 * 1024;
const HEADER_SEPARATOR = Buffer.from('\r\n\r\n');
const INTERNAL_EXCHANGE_HEADER = 'x-htk-exchange-id';
const REQUEST_EXCHANGE_HEADER = 'X-Htk-Return-Exchange-Id';

export interface WebSocketProxyConfig {
  host: string;
  port: number;
  /** PEM path to the daemon CA used to verify the proxy's leaf for wss. */
  caPath?: string;
}

export interface WebSocketConnectOptions {
  /** Route the upgrade through the daemon's local HTTP proxy. */
  proxy?: WebSocketProxyConfig;
  /** Set when the caller had to fall back to a direct connection. */
  directReason?: string;
}

interface HandshakeResult {
  socket: Socket;
  head?: Uint8Array;
  status: number;
  responseHeaders: Header[];
  subprotocol: string;
  exchangeId?: string;
}

interface RawHttpResponseHead {
  status: number;
  headers: Header[];
  rest: Buffer;
}

export function websocketAcceptKey(key: string): string {
  return crypto
    .createHash('sha1')
    .update(`${key}${WS_GUID}`)
    .digest('base64');
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function flattenResponseHeaders(headers: http.IncomingHttpHeaders): Header[] {
  const out: Header[] = [];
  for (const [name, value] of Object.entries(headers)) {
    if (value == null) continue;
    if (Array.isArray(value)) {
      for (const item of value) out.push({ name, value: String(item) });
    } else {
      out.push({ name, value: String(value) });
    }
  }
  return out;
}

function headerValue(
  headers: http.IncomingHttpHeaders,
  name: string,
): string {
  const value = headers[name.toLowerCase()];
  if (Array.isArray(value)) return String(value[0] ?? '');
  return value == null ? '' : String(value);
}

function headerListValue(headers: Header[], name: string): string {
  const lower = name.toLowerCase();
  const found = headers.find((header) => header.name.toLowerCase() === lower);
  return found ? found.value : '';
}

function formatHost(hostname: string): string {
  return hostname.includes(':') && !hostname.startsWith('[')
    ? `[${hostname}]`
    : hostname;
}

function formatAuthority(
  hostname: string,
  port: number,
  defaultPort: number,
): string {
  const host = formatHost(hostname);
  return port === defaultPort ? host : `${host}:${port}`;
}

function validateUpgradeResponse(
  status: number,
  responseHeaders: Header[],
  expectedAccept: string,
  protocols: string[],
): { ok: true; subprotocol: string } | { ok: false; message: string } {
  const accept = headerListValue(responseHeaders, 'sec-websocket-accept').trim();
  if (status !== 101 || accept !== expectedAccept) {
    return {
      ok: false,
      message:
        status !== 101
          ? `WebSocket handshake failed: HTTP ${status}`
          : 'WebSocket handshake failed: invalid Sec-WebSocket-Accept header.',
    };
  }
  const negotiated = headerListValue(
    responseHeaders,
    'sec-websocket-protocol',
  ).trim();
  if (negotiated && !protocols.includes(negotiated)) {
    return {
      ok: false,
      message: `WebSocket handshake failed: server selected unrequested subprotocol "${negotiated}".`,
    };
  }
  return { ok: true, subprotocol: negotiated };
}

function buildRawRequestHead(
  method: string,
  target: string,
  headers: Record<string, string>,
  hostHeader: string,
): string {
  const lines = [`${method} ${target} HTTP/1.1`];
  let hasHost = false;
  for (const [name, value] of Object.entries(headers)) {
    if (!name) continue;
    if (!PROTOCOL_TOKEN.test(name)) {
      throw new Error(`Invalid WebSocket handshake header name "${name}".`);
    }
    const text = String(value ?? '');
    if (/[\r\n]/.test(text)) {
      throw new Error(`Invalid WebSocket handshake header value for "${name}".`);
    }
    if (name.toLowerCase() === 'host') hasHost = true;
    lines.push(`${name}: ${text}`);
  }
  if (!hasHost) lines.push(`Host: ${hostHeader}`);
  lines.push('', '');
  return lines.join('\r\n');
}

function parseRawHttpResponseHead(buffer: Buffer): RawHttpResponseHead | null {
  const index = buffer.indexOf(HEADER_SEPARATOR);
  if (index < 0) return null;
  const text = buffer.subarray(0, index).toString('utf8');
  const lines = text.split('\r\n');
  const statusLine = lines.shift() ?? '';
  const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\b/.exec(statusLine);
  if (!match) {
    throw new Error(
      `Malformed HTTP response status line: ${statusLine || '(empty)'}`,
    );
  }
  const headers: Header[] = [];
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    headers.push({
      name: line.slice(0, colon).trim().toLowerCase(),
      value: line.slice(colon + 1).trim(),
    });
  }
  return {
    status: Number(match[1]),
    headers,
    rest: buffer.subarray(index + HEADER_SEPARATOR.length),
  };
}

function readRawHttpHead(
  socket: Socket,
  label: string,
): Promise<RawHttpResponseHead> {
  return new Promise((resolve, reject) => {
    let buffer: Buffer = Buffer.alloc(0);
    let settled = false;
    const cleanup = () => {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onData = (chunk: Buffer) => {
      if (settled) return;
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      let parsed: RawHttpResponseHead | null;
      try {
        parsed = parseRawHttpResponseHead(buffer);
      } catch (error) {
        fail(new Error(`${label}: ${describeError(error)}`));
        return;
      }
      if (!parsed) {
        if (buffer.length > MAX_HANDSHAKE_HEAD_BYTES) {
          fail(
            new Error(`${label} headers exceeded ${MAX_HANDSHAKE_HEAD_BYTES} bytes.`),
          );
        }
        return;
      }
      settled = true;
      cleanup();
      socket.pause();
      resolve(parsed);
    };
    const onError = (error: Error) =>
      fail(new Error(`${label} failed: ${describeError(error)}`));
    const onClose = () =>
      fail(new Error(`${label} failed: connection closed before headers completed.`));
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

function openTcpSocket(host: string, port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const cleanup = () => {
      socket.off('error', onError);
      socket.off('close', onClose);
      socket.off('connect', onConnect);
    };
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(
        new Error(`WebSocket proxy connection failed: ${describeError(error)}`),
      );
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new Error('WebSocket proxy connection failed: connection closed before connect.'),
      );
    };
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.setNoDelay?.(true);
      resolve(socket);
    };
    socket.once('error', onError);
    socket.once('close', onClose);
    socket.once('connect', onConnect);
  });
}

function filterInternalResponseHeaders(headers: Header[]): Header[] {
  return headers.filter(
    (header) => header.name.toLowerCase() !== INTERNAL_EXCHANGE_HEADER,
  );
}

function normalizeSubprotocols(raw: string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of raw ?? []) {
    const token = String(value ?? '').trim();
    if (!token) continue;
    if (!PROTOCOL_TOKEN.test(token)) {
      throw new Error(`Invalid WebSocket subprotocol "${token}".`);
    }
    if (seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

function normalizeHandshakeHeaders(
  raw: Header[] | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const header of raw ?? []) {
    if (!header) continue;
    const name = String(header.name ?? '').trim();
    if (!name) continue;
    if (RESERVED_HANDSHAKE_HEADERS.has(name.toLowerCase())) continue;
    headers[name] = String(header.value ?? '');
  }
  return headers;
}

function normalizeHandshakeTimeout(value: number | undefined): number {
  if (!Number.isFinite(value) || (value ?? 0) <= 0) {
    return DEFAULT_HANDSHAKE_TIMEOUT_MS;
  }
  return Math.min(
    MAX_HANDSHAKE_TIMEOUT_MS,
    Math.max(1, Math.round(value as number)),
  );
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function base64Of(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

class ActiveWebSocketConnection<TSender> {
  readonly id = crypto.randomUUID();
  private readonly assembler = new WsMessageAssembler(WS_DEFAULT_MAX_MESSAGE_BYTES);
  private buffer: Uint8Array = new Uint8Array();
  private closeSent = false;
  private closed = false;

  constructor(
    readonly sender: TSender,
    private readonly socket: Socket,
    private readonly emit: (sender: TSender, event: WebSocketEventRow) => void,
    private readonly onClosed: (id: string) => void,
    head?: Uint8Array,
  ) {
    socket.setNoDelay?.(true);
    socket.on('data', (chunk: Buffer) => {
      this.onData(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    });
    socket.on('error', (error) => {
      if (this.closed) return;
      this.emitEvent({ kind: 'error', error: describeError(error) });
      this.finish(1006, describeError(error));
    });
    socket.on('end', () => {
      if (!this.closed) this.finish(1006, 'Connection ended');
    });
    socket.on('close', () => {
      if (!this.closed) this.finish(1006, 'Connection closed');
    });
    if (head && head.length > 0) this.onData(head);
    socket.resume?.();
  }

  private emitEvent(
    event: Omit<WebSocketEventRow, 'connectionId' | 'timestampMs'>,
  ): void {
    this.emit(this.sender, {
      connectionId: this.id,
      timestampMs: Date.now(),
      ...event,
    });
  }

  private onData(chunk: Uint8Array): void {
    if (this.closed) return;
    this.buffer = concatBytes(this.buffer, chunk);
    let decoded;
    try {
      decoded = decodeWsFrames(this.buffer);
    } catch (error) {
      this.protocolError(describeError(error));
      return;
    }
    this.buffer = decoded.remainder;
    for (const frame of decoded.frames) {
      if (this.closed) return;
      if (frame.masked) {
        this.protocolError('Server WebSocket frames must not be masked.');
        return;
      }
      let messages;
      try {
        messages = this.assembler.push(frame);
      } catch (error) {
        this.protocolError(describeError(error));
        return;
      }
      for (const message of messages) {
        if (message.opcode === WS_OPCODE_TEXT) {
          this.emitEvent({
            kind: 'message',
            direction: 'in',
            opcode: WS_OPCODE_TEXT,
            text: decodeUtf8(message.payload),
            size: message.payload.length,
          });
        } else if (message.opcode === WS_OPCODE_BINARY) {
          this.emitEvent({
            kind: 'message',
            direction: 'in',
            opcode: WS_OPCODE_BINARY,
            payloadBase64: base64Of(message.payload),
            size: message.payload.length,
          });
        } else if (message.opcode === WS_OPCODE_PING) {
          this.emitEvent({
            kind: 'control',
            direction: 'in',
            opcode: WS_OPCODE_PING,
            payloadBase64: base64Of(message.payload),
            size: message.payload.length,
          });
          void this.writeFrame(
            encodeWsFrame({
              opcode: WS_OPCODE_PONG,
              payload: message.payload,
              mask: crypto.randomBytes(4),
            }),
          )
            .then(() => {
              if (this.closed) return;
              this.emitEvent({
                kind: 'control',
                direction: 'out',
                opcode: WS_OPCODE_PONG,
                payloadBase64: base64Of(message.payload),
                size: message.payload.length,
              });
            })
            .catch(() => undefined);
        } else if (message.opcode === WS_OPCODE_PONG) {
          this.emitEvent({
            kind: 'control',
            direction: 'in',
            opcode: WS_OPCODE_PONG,
            payloadBase64: base64Of(message.payload),
            size: message.payload.length,
          });
        } else if (message.opcode === WS_OPCODE_CLOSE) {
          const info = parseWsClosePayload(message.payload);
          if (!this.closeSent) {
            this.closeSent = true;
            try {
              this.socket.write(
                Buffer.from(
                  encodeWsFrame({
                    opcode: WS_OPCODE_CLOSE,
                    payload: message.payload,
                    mask: crypto.randomBytes(4),
                  }),
                ),
              );
            } catch {
              // Best effort close reply.
            }
          }
          try {
            this.socket.end();
          } catch {
            // Ignore.
          }
          this.finish(info.code, info.reason);
          return;
        }
      }
    }
  }

  private writeFrame(frame: Uint8Array): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.closed || this.socket.destroyed || !this.socket.writable) {
        reject(new Error('WebSocket is not connected.'));
        return;
      }
      this.socket.write(Buffer.from(frame), (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  private protocolError(message: string): void {
    this.emitEvent({ kind: 'error', error: message });
    if (!this.closeSent) {
      this.closeSent = true;
      try {
        if (this.socket.writable) {
          this.socket.write(
            Buffer.from(
              encodeWsFrame({
                opcode: WS_OPCODE_CLOSE,
                payload: buildWsClosePayload(1002, 'Protocol error'),
                mask: crypto.randomBytes(4),
              }),
            ),
          );
        }
      } catch {
        // Best effort protocol close.
      }
    }
    try {
      this.socket.end();
    } catch {
      // Ignore.
    }
    this.finish(1002, message);
  }

  private finish(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.onClosed(this.id);
    this.emitEvent({
      kind: 'close',
      code: code || 1005,
      reason,
    });
    const timer = setTimeout(() => {
      if (!this.socket.destroyed) this.socket.destroy();
    }, 50);
    timer.unref?.();
  }

  async send(params: WebSocketSendParams): Promise<void> {
    if (this.closed || this.socket.destroyed || !this.socket.writable) {
      throw new Error('WebSocket is not connected.');
    }
    if (params.kind === 'text') {
      const text = String(params.payload ?? '');
      const payload = Buffer.from(text, 'utf8');
      if (payload.length > WS_DEFAULT_MAX_MESSAGE_BYTES) {
        throw new Error('Message exceeds the maximum WebSocket message size.');
      }
      const frame = encodeWsFrame({
        opcode: WS_OPCODE_TEXT,
        payload,
        mask: crypto.randomBytes(4),
      });
      await this.writeFrame(frame);
      this.emitEvent({
        kind: 'sent',
        direction: 'out',
        opcode: WS_OPCODE_TEXT,
        text,
        size: payload.length,
      });
      return;
    }
    if (params.kind === 'binary') {
      const compact = String(params.payload ?? '').replace(/\s+/g, '');
      if (
        compact.length > 0 &&
        (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 === 1)
      ) {
        throw new Error('Binary payload is not valid base64.');
      }
      const padded = compact.padEnd(
        compact.length + ((4 - (compact.length % 4)) % 4),
        '=',
      );
      const payload = Buffer.from(padded, 'base64');
      if (payload.length > WS_DEFAULT_MAX_MESSAGE_BYTES) {
        throw new Error('Message exceeds the maximum WebSocket message size.');
      }
      const frame = encodeWsFrame({
        opcode: WS_OPCODE_BINARY,
        payload,
        mask: crypto.randomBytes(4),
      });
      await this.writeFrame(frame);
      this.emitEvent({
        kind: 'sent',
        direction: 'out',
        opcode: WS_OPCODE_BINARY,
        payloadBase64: payload.toString('base64'),
        size: payload.length,
      });
      return;
    }
    throw new Error(`Unsupported WebSocket send kind: ${String(params.kind)}`);
  }

  close(code = 1000, reason = 'Client closed'): void {
    if (this.closed) return;
    if (!this.closeSent) {
      this.closeSent = true;
      try {
        if (this.socket.writable) {
          this.socket.write(
            Buffer.from(
              encodeWsFrame({
                opcode: WS_OPCODE_CLOSE,
                payload: buildWsClosePayload(code, reason),
                mask: crypto.randomBytes(4),
              }),
            ),
            () => {
              try {
                this.socket.end();
              } catch {
                // Ignore.
              }
            },
          );
        }
      } catch {
        // Best effort close frame.
      }
    }
    this.finish(code, reason);
  }
}

function connectDirect(
  url: URL,
  hostname: string,
  port: number,
  secure: boolean,
  headers: Record<string, string>,
  key: string,
  protocols: string[],
  timeoutMs: number,
  verifyTls: boolean,
): Promise<HandshakeResult> {
  const requestOptions: https.RequestOptions = {
    protocol: secure ? 'https:' : 'http:',
    hostname,
    port,
    path: `${url.pathname || '/'}${url.search}`,
    method: 'GET',
    headers,
    agent: false,
    ...(secure
      ? {
          rejectUnauthorized: verifyTls,
          ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
        }
      : {}),
  };

  return new Promise<HandshakeResult>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finishReject = (error: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(error);
    };
    const transport = secure ? https : http;
    const request = transport.request(requestOptions);
    timer = setTimeout(() => {
      finishReject(
        new Error(`WebSocket handshake timed out after ${timeoutMs} ms`),
      );
      request.destroy();
    }, timeoutMs);

    request.on('upgrade', (response, socket, head) => {
      if (settled) {
        socket.destroy();
        return;
      }
      const status = response.statusCode ?? 0;
      const responseHeaders = flattenResponseHeaders(response.headers);
      const expectedAccept = websocketAcceptKey(key);
      const validation = validateUpgradeResponse(
        status,
        responseHeaders,
        expectedAccept,
        protocols,
      );
      if (!validation.ok) {
        socket.destroy();
        finishReject(new Error(validation.message));
        return;
      }
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        socket,
        head: head && head.length > 0 ? head : undefined,
        status,
        responseHeaders,
        subprotocol: validation.subprotocol,
      });
    });

    request.on('response', (response) => {
      const chunks: Buffer[] = [];
      let total = 0;
      response.on('data', (chunk: Buffer) => {
        if (total >= 4096) return;
        const slice = chunk.subarray(0, Math.max(0, 4096 - total));
        chunks.push(slice);
        total += slice.length;
      });
      response.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8').trim();
        const status = response.statusCode ?? 0;
        finishReject(
          new Error(
            `WebSocket handshake failed: HTTP ${status}${body ? `: ${body.slice(0, 240)}` : ''}`,
          ),
        );
      });
      response.on('error', (error) => {
        finishReject(
          new Error(`WebSocket handshake failed: ${describeError(error)}`),
        );
      });
    });

    request.on('error', (error) => {
      finishReject(
        new Error(`WebSocket connection failed: ${describeError(error)}`),
      );
    });

    request.end();
  });
}

function connectThroughProxy(
  url: URL,
  hostname: string,
  port: number,
  secure: boolean,
  headers: Record<string, string>,
  key: string,
  protocols: string[],
  timeoutMs: number,
  verifyTls: boolean,
  proxy: WebSocketProxyConfig,
): Promise<HandshakeResult> {
  const path = `${url.pathname || '/'}${url.search}`;
  const authority = formatAuthority(hostname, port, secure ? 443 : 80);
  const connectAuthority = `${formatHost(hostname)}:${port}`;
  const expectedAccept = websocketAcceptKey(key);
  const rawHeaders: Record<string, string> = {
    ...headers,
    [REQUEST_EXCHANGE_HEADER]: '1',
  };
  let caPem: string | undefined;
  if (secure && verifyTls && proxy.caPath?.trim()) {
    try {
      caPem = fs.readFileSync(proxy.caPath, 'utf8');
    } catch (error) {
      return Promise.reject(
        new Error(
          `Could not read daemon CA certificate at ${proxy.caPath}: ${describeError(error)}`,
        ),
      );
    }
  }

  return new Promise<HandshakeResult>((resolve, reject) => {
    let settled = false;
    let raw: Socket | null = null;
    let active: Socket | null = null;
    let timer: NodeJS.Timeout | undefined;

    const destroySockets = () => {
      try {
        active?.destroy();
      } catch {
        // ignore
      }
      if (raw && raw !== active) {
        try {
          raw.destroy();
        } catch {
          // ignore
        }
      }
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      destroySockets();
      reject(error);
    };
    const succeed = (result: HandshakeResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    timer = setTimeout(() => {
      fail(new Error(`WebSocket handshake timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    timer.unref?.();

    const completeUpgrade = (
      socket: Socket,
      parsed: RawHttpResponseHead,
      label: string,
    ) => {
      if (parsed.status !== 101) {
        const body = parsed.rest.toString('utf8').trim();
        throw new Error(
          `${label}: HTTP ${parsed.status}${body ? `: ${body.slice(0, 240)}` : ''}`,
        );
      }
      const exchangeId =
        headerListValue(parsed.headers, INTERNAL_EXCHANGE_HEADER).trim() ||
        undefined;
      const responseHeaders = filterInternalResponseHeaders(parsed.headers);
      const validation = validateUpgradeResponse(
        parsed.status,
        responseHeaders,
        expectedAccept,
        protocols,
      );
      if (!validation.ok) throw new Error(validation.message);
      succeed({
        socket,
        head: parsed.rest.length > 0 ? parsed.rest : undefined,
        status: parsed.status,
        responseHeaders,
        subprotocol: validation.subprotocol,
        exchangeId,
      });
    };

    void (async () => {
      try {
        raw = await openTcpSocket(proxy.host, proxy.port);
        if (settled) {
          raw.destroy();
          return;
        }
        active = raw;

        if (!secure) {
          const absoluteTarget = `http://${formatAuthority(hostname, port, 80)}${path}`;
          raw.write(
            buildRawRequestHead('GET', absoluteTarget, rawHeaders, authority),
          );
          const parsed = await readRawHttpHead(raw, 'WebSocket handshake');
          if (settled) return;
          completeUpgrade(raw, parsed, 'WebSocket handshake failed');
          return;
        }

        raw.write(
          `CONNECT ${connectAuthority} HTTP/1.1\r\nHost: ${connectAuthority}\r\n\r\n`,
        );
        const connectResponse = await readRawHttpHead(
          raw,
          'WebSocket proxy CONNECT',
        );
        if (settled) return;
        if (connectResponse.status !== 200) {
          const body = connectResponse.rest.toString('utf8').trim();
          throw new Error(
            `WebSocket proxy CONNECT failed: HTTP ${connectResponse.status}${body ? `: ${body.slice(0, 240)}` : ''}`,
          );
        }
        if (connectResponse.rest.length > 0) {
          throw new Error(
            'WebSocket proxy sent unexpected data after the CONNECT response.',
          );
        }

        const tlsSocket = tls.connect({
          socket: raw,
          host: hostname,
          ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
          ALPNProtocols: ['http/1.1'],
          rejectUnauthorized: verifyTls,
          ...(caPem ? { ca: caPem } : {}),
        });
        active = tlsSocket;
        await new Promise<void>((resolveTls, rejectTls) => {
          const cleanup = () => {
            tlsSocket.off('secureConnect', onSecure);
            tlsSocket.off('error', onError);
            tlsSocket.off('close', onClose);
          };
          const onSecure = () => {
            cleanup();
            resolveTls();
          };
          const onError = (error: Error) => {
            cleanup();
            rejectTls(
              new Error(
                `WebSocket proxy TLS handshake failed: ${describeError(error)}`,
              ),
            );
          };
          const onClose = () => {
            cleanup();
            rejectTls(
              new Error(
                'WebSocket proxy TLS handshake failed: connection closed.',
              ),
            );
          };
          tlsSocket.once('secureConnect', onSecure);
          tlsSocket.once('error', onError);
          tlsSocket.once('close', onClose);
          raw?.resume();
        });
        if (settled) return;
        tlsSocket.write(buildRawRequestHead('GET', path, rawHeaders, authority));
        const parsed = await readRawHttpHead(tlsSocket, 'WebSocket handshake');
        if (settled) return;
        completeUpgrade(tlsSocket, parsed, 'WebSocket handshake failed');
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    })();
  });
}

export class WebSocketManager<TSender = unknown> {
  private readonly connections = new Map<string, ActiveWebSocketConnection<TSender>>();

  constructor(
    private readonly emitEvent: (sender: TSender, event: WebSocketEventRow) => void,
  ) {}

  async connect(
    sender: TSender,
    params: WebSocketConnectParams,
    options?: WebSocketConnectOptions,
  ): Promise<WebSocketConnectResult> {
    const rawUrl = typeof params?.url === 'string' ? params.url.trim() : '';
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new Error(`Invalid WebSocket URL: ${rawUrl || '(empty)'}`);
    }
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
      throw new Error(
        `Unsupported WebSocket URL scheme: ${url.protocol} (use ws:// or wss://)`,
      );
    }

    let protocols: string[];
    let headers: Record<string, string>;
    try {
      protocols = normalizeSubprotocols(params.subprotocols);
      headers = normalizeHandshakeHeaders(params.headers);
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error));
    }

    const key = crypto.randomBytes(16).toString('base64');
    headers['Upgrade'] = 'websocket';
    headers['Connection'] = 'Upgrade';
    headers['Sec-WebSocket-Key'] = key;
    headers['Sec-WebSocket-Version'] = '13';
    if (protocols.length > 0) {
      headers['Sec-WebSocket-Protocol'] = protocols.join(', ');
    }

    const secure = url.protocol === 'wss:';
    const timeoutMs = normalizeHandshakeTimeout(params.timeoutMs);
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const port = url.port ? Number(url.port) : secure ? 443 : 80;
    const verifyTls = params.verifyTls !== false;

    const handshake = options?.proxy
      ? await connectThroughProxy(
          url,
          hostname,
          port,
          secure,
          headers,
          key,
          protocols,
          timeoutMs,
          verifyTls,
          options.proxy,
        )
      : await connectDirect(
          url,
          hostname,
          port,
          secure,
          headers,
          key,
          protocols,
          timeoutMs,
          verifyTls,
        );

    const connection = new ActiveWebSocketConnection<TSender>(
      sender,
      handshake.socket,
      this.emitEvent,
      (id) => this.connections.delete(id),
      handshake.head,
    );
    this.connections.set(connection.id, connection);
    return {
      connectionId: connection.id,
      url: url.toString(),
      status: handshake.status,
      responseHeaders: handshake.responseHeaders,
      subprotocol: handshake.subprotocol,
      route: options?.proxy ? 'proxy' : 'direct',
      ...(options?.proxy
        ? { proxyHost: options.proxy.host, proxyPort: options.proxy.port }
        : {}),
      ...(handshake.exchangeId ? { exchangeId: handshake.exchangeId } : {}),
      ...(options?.proxy
        ? {}
        : options?.directReason
          ? { fallbackReason: options.directReason }
          : {}),
    };
  }

  async send(params: WebSocketSendParams): Promise<void> {
    const connection = this.connections.get(params.connectionId);
    if (!connection) throw new Error('WebSocket connection is not open.');
    await connection.send(params);
  }

  close(connectionId: string): void {
    const connection = this.connections.get(connectionId);
    if (!connection) return;
    connection.close(1000, 'Client closed');
  }

  closeSender(sender: TSender): void {
    for (const connection of [...this.connections.values()]) {
      if (connection.sender === sender) {
        connection.close(1000, 'Window closed');
      }
    }
  }

  closeAll(): void {
    for (const connection of [...this.connections.values()]) {
      connection.close(1001, 'Application closing');
    }
  }
}
