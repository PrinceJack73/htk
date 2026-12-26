import fs from 'node:fs';
import net, { type Socket, isIP } from 'node:net';
import tls from 'node:tls';
import type { Header } from '../shared/contract';

export interface ProxyRouteConfig {
  host: string;
  port: number;
  /** PEM path to the daemon CA used to verify the proxy's leaf for TLS. */
  caPath?: string;
}

export interface ProxyConnectOptions {
  /** Route the connection through the daemon's local HTTP proxy. */
  proxy?: ProxyRouteConfig;
  /** Set when the caller had to fall back to a direct connection. */
  directReason?: string;
}

export const INTERNAL_EXCHANGE_HEADER = 'x-htk-exchange-id';
export const REQUEST_EXCHANGE_HEADER = 'X-Htk-Return-Exchange-Id';
export const TUNNEL_PROTOCOL_HEADER = 'X-Htk-Tunnel-Protocol';
export const MAX_HANDSHAKE_HEAD_BYTES = 64 * 1024;
export const HEADER_SEPARATOR = Buffer.from('\r\n\r\n');
const PROTOCOL_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export interface RawHttpResponseHead {
  status: number;
  headers: Header[];
  rest: Buffer;
}

export interface RawHttpRequestOptions {
  url: URL;
  method: string;
  headers?: Record<string, string>;
  body?: Buffer;
  timeoutMs: number;
  signal?: AbortSignal;
  proxy?: ProxyRouteConfig;
  verifyTls: boolean;
  maxResponseBytes: number;
  returnExchangeId?: boolean;
  label?: string;
}

export interface RawHttpResponse {
  status: number;
  headers: Header[];
  body: Buffer;
  exchangeId?: string;
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const describeProxyError = describeError;

export function formatHost(hostname: string): string {
  return hostname.includes(':') && !hostname.startsWith('[')
    ? `[${hostname}]`
    : hostname;
}

export function formatAuthority(
  hostname: string,
  port: number,
  defaultPort: number,
): string {
  const host = formatHost(hostname);
  return port === defaultPort ? host : `${host}:${port}`;
}

export function headerListValue(headers: Header[], name: string): string {
  const lower = name.toLowerCase();
  const found = headers.find((header) => header.name.toLowerCase() === lower);
  return found ? found.value : '';
}

export function filterInternalResponseHeaders(headers: Header[]): Header[] {
  return headers.filter(
    (header) => header.name.toLowerCase() !== INTERNAL_EXCHANGE_HEADER,
  );
}

export function buildRawRequestHead(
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
      throw new Error(`Invalid handshake header name "${name}".`);
    }
    const text = String(value ?? '');
    if (/[\r\n]/.test(text)) {
      throw new Error(`Invalid handshake header value for "${name}".`);
    }
    if (name.toLowerCase() === 'host') hasHost = true;
    lines.push(`${name}: ${text}`);
  }
  if (!hasHost) lines.push(`Host: ${hostHeader}`);
  lines.push('', '');
  return lines.join('\r\n');
}

export function parseRawHttpResponseHead(
  buffer: Buffer,
): RawHttpResponseHead | null {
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

export function readRawHttpHead(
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

export function openTcpSocket(
  host: string,
  port: number,
  label = 'Proxy',
): Promise<Socket> {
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
        new Error(`${label} connection failed: ${describeError(error)}`),
      );
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new Error(`${label} connection failed: connection closed before connect.`),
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

export function readProxyCaPem(
  proxy: ProxyRouteConfig,
  secure: boolean,
  verifyTls: boolean,
): string | undefined {
  if (!secure || !verifyTls || !proxy.caPath?.trim()) return undefined;
  try {
    return fs.readFileSync(proxy.caPath, 'utf8');
  } catch (error) {
    throw new Error(
      `Could not read daemon CA certificate at ${proxy.caPath}: ${describeError(error)}`,
    );
  }
}

export function connectTlsSocket(
  socket: Socket,
  hostname: string,
  options: { caPem?: string; verifyTls: boolean; label?: string },
): Promise<tls.TLSSocket> {
  const label = options.label ?? 'TLS';
  return new Promise((resolve, reject) => {
    const tlsSocket = tls.connect({
      socket,
      host: hostname,
      ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
      ALPNProtocols: ['http/1.1'],
      rejectUnauthorized: options.verifyTls,
      ...(options.caPem ? { ca: options.caPem } : {}),
    });
    let settled = false;
    const cleanup = () => {
      tlsSocket.off('secureConnect', onSecure);
      tlsSocket.off('error', onError);
      tlsSocket.off('close', onClose);
    };
    const onSecure = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(tlsSocket);
    };
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`${label} handshake failed: ${describeError(error)}`));
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`${label} handshake failed: connection closed.`));
    };
    tlsSocket.once('secureConnect', onSecure);
    tlsSocket.once('error', onError);
    tlsSocket.once('close', onClose);
    socket.resume();
  });
}

class SocketReader {
  private buffer: Buffer = Buffer.alloc(0);
  private ended = false;
  private failure: Error | null = null;
  private notify: (() => void) | null = null;

  constructor(private readonly socket: Socket) {
    socket.on('data', (chunk: Buffer) => {
      this.buffer =
        this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
      this.wake();
    });
    socket.on('error', (error) => {
      this.failure = error;
      this.wake();
    });
    socket.on('end', () => {
      this.ended = true;
      this.wake();
    });
    socket.on('close', () => {
      this.ended = true;
      this.wake();
    });
    socket.resume();
  }

  private wake(): void {
    const wake = this.notify;
    this.notify = null;
    wake?.();
  }

  private wait(): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.ended) return Promise.resolve();
    return new Promise((resolve) => {
      this.notify = resolve;
    });
  }

  async readHead(label: string): Promise<RawHttpResponseHead> {
    for (;;) {
      if (this.failure) {
        throw new Error(`${label} failed: ${describeError(this.failure)}`);
      }
      let parsed: RawHttpResponseHead | null;
      try {
        parsed = parseRawHttpResponseHead(this.buffer);
      } catch (error) {
        throw new Error(`${label}: ${describeError(error)}`);
      }
      if (parsed) {
        this.buffer = Buffer.from(parsed.rest);
        return { ...parsed, rest: this.buffer };
      }
      if (this.buffer.length > MAX_HANDSHAKE_HEAD_BYTES) {
        throw new Error(
          `${label} headers exceeded ${MAX_HANDSHAKE_HEAD_BYTES} bytes.`,
        );
      }
      if (this.ended) {
        throw new Error(`${label} failed: connection closed before headers completed.`);
      }
      await this.wait();
    }
  }

  async readExact(length: number, label: string): Promise<Buffer> {
    while (this.buffer.length < length) {
      if (this.failure) {
        throw new Error(`${label} failed: ${describeError(this.failure)}`);
      }
      if (this.ended) {
        throw new Error(`${label} failed: connection closed while reading body.`);
      }
      await this.wait();
    }
    const out = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return Buffer.from(out);
  }

  async readLine(label: string): Promise<Buffer> {
    for (;;) {
      const index = this.buffer.indexOf('\r\n');
      if (index >= 0) {
        const line = this.buffer.subarray(0, index);
        this.buffer = this.buffer.subarray(index + 2);
        return Buffer.from(line);
      }
      if (this.buffer.length > 64 * 1024) {
        throw new Error(`${label} failed: response line is too long.`);
      }
      if (this.failure) {
        throw new Error(`${label} failed: ${describeError(this.failure)}`);
      }
      if (this.ended) {
        throw new Error(`${label} failed: connection closed while reading body.`);
      }
      await this.wait();
    }
  }

  async readToClose(): Promise<Buffer> {
    while (!this.ended) {
      if (this.failure) {
        throw new Error(`Request failed: ${describeError(this.failure)}`);
      }
      await this.wait();
    }
    if (this.failure) {
      throw new Error(`Request failed: ${describeError(this.failure)}`);
    }
    const out = this.buffer;
    this.buffer = Buffer.alloc(0);
    return out;
  }
}

function headerRecordValue(
  headers: Record<string, string>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function deleteHeaderRecord(
  headers: Record<string, string>,
  name: string,
): void {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) delete headers[key];
  }
}

/**
 * Send one HTTP/1.1 request over a fresh connection, optionally through the
 * daemon's local HTTP proxy (absolute-form for http, CONNECT + TLS for https).
 * Each request owns its connection and socket, which keeps long-polling abort
 * and cleanup straightforward.
 */
export function sendRawHttpRequest(
  options: RawHttpRequestOptions,
): Promise<RawHttpResponse> {
  const label = options.label ?? 'HTTP request';
  const secure = options.url.protocol === 'https:';
  const hostname = options.url.hostname.replace(/^\[|\]$/g, '');
  const port = options.url.port
    ? Number(options.url.port)
    : secure
      ? 443
      : 80;
  const authority = formatAuthority(hostname, port, secure ? 443 : 80);
  const path = `${options.url.pathname || '/'}${options.url.search}`;

  return new Promise<RawHttpResponse>((resolve, reject) => {
    let settled = false;
    let rawSocket: Socket | null = null;
    let tlsSocket: tls.TLSSocket | null = null;
    let timer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
      options.signal?.removeEventListener('abort', onAbort);
    };
    const destroySockets = () => {
      try {
        tlsSocket?.destroy();
      } catch {
        // Ignore.
      }
      if (rawSocket && rawSocket !== tlsSocket) {
        try {
          rawSocket.destroy();
        } catch {
          // Ignore.
        }
      }
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      destroySockets();
      reject(error);
    };
    const succeed = (response: RawHttpResponse) => {
      if (settled) return;
      settled = true;
      cleanup();
      destroySockets();
      resolve(response);
    };
    const onAbort = () => fail(new Error(`${label} aborted.`));

    if (options.signal?.aborted) {
      reject(new Error(`${label} aborted.`));
      return;
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      fail(new Error(`${label} timed out after ${options.timeoutMs} ms`));
    }, options.timeoutMs);
    timer.unref?.();

    void (async () => {
      try {
        const requestHeaders: Record<string, string> = {};
        for (const [key, value] of Object.entries(options.headers ?? {})) {
          requestHeaders[key] = value;
        }
        deleteHeaderRecord(requestHeaders, 'connection');
        deleteHeaderRecord(requestHeaders, 'content-length');
        deleteHeaderRecord(requestHeaders, 'proxy-connection');
        deleteHeaderRecord(requestHeaders, 'transfer-encoding');
        requestHeaders['Host'] = authority;
        requestHeaders['Connection'] = 'close';
        const body = options.body ?? Buffer.alloc(0);
        if (body.length > 0 || options.method !== 'GET') {
          requestHeaders['Content-Length'] = String(body.length);
        }
        if (
          options.proxy &&
          options.returnExchangeId !== false &&
          headerRecordValue(requestHeaders, REQUEST_EXCHANGE_HEADER) == null
        ) {
          requestHeaders[REQUEST_EXCHANGE_HEADER] = '1';
        }

        let connectionSocket: Socket;
        if (options.proxy) {
          const proxy = options.proxy;
          rawSocket = await openTcpSocket(
            proxy.host,
            proxy.port,
            `${label} proxy`,
          );
          if (settled) {
            rawSocket.destroy();
            return;
          }
          if (secure) {
            const connectAuthority = `${formatHost(hostname)}:${port}`;
            rawSocket.write(
              `CONNECT ${connectAuthority} HTTP/1.1\r\nHost: ${connectAuthority}\r\n\r\n`,
            );
            const connectResponse = await readRawHttpHead(
              rawSocket,
              `${label} proxy CONNECT`,
            );
            if (settled) return;
            if (connectResponse.status !== 200) {
              const responseBody = connectResponse.rest.toString('utf8').trim();
              throw new Error(
                `${label} proxy CONNECT failed: HTTP ${connectResponse.status}${responseBody ? `: ${responseBody.slice(0, 240)}` : ''}`,
              );
            }
            if (connectResponse.rest.length > 0) {
              throw new Error(
                `${label} proxy sent unexpected data after the CONNECT response.`,
              );
            }
            const caPem = readProxyCaPem(proxy, secure, options.verifyTls);
            tlsSocket = await connectTlsSocket(rawSocket, hostname, {
              caPem,
              verifyTls: options.verifyTls,
              label: `${label} proxy TLS`,
            });
            if (settled) return;
            connectionSocket = tlsSocket;
          } else {
            connectionSocket = rawSocket;
          }
        } else {
          rawSocket = await openTcpSocket(hostname, port, label);
          if (settled) {
            rawSocket.destroy();
            return;
          }
          if (secure) {
            tlsSocket = await connectTlsSocket(rawSocket, hostname, {
              verifyTls: options.verifyTls,
              label: `${label} TLS`,
            });
            if (settled) return;
            connectionSocket = tlsSocket;
          } else {
            connectionSocket = rawSocket;
          }
        }

        const target =
          options.proxy && !secure ? `http://${authority}${path}` : path;
        const head = buildRawRequestHead(
          options.method.toUpperCase(),
          target,
          requestHeaders,
          authority,
        );
        const reader = new SocketReader(connectionSocket);
        connectionSocket.write(
          body.length > 0
            ? Buffer.concat([Buffer.from(head, 'utf8'), body])
            : Buffer.from(head, 'utf8'),
        );

        const responseHead = await reader.readHead(label);
        const responseHeaders = responseHead.headers;
        const exchangeId =
          headerListValue(responseHeaders, INTERNAL_EXCHANGE_HEADER).trim() ||
          undefined;
        const publicHeaders = filterInternalResponseHeaders(responseHeaders);
        const contentLengthValue = headerListValue(responseHeaders, 'content-length');
        const transferEncoding = headerListValue(
          responseHeaders,
          'transfer-encoding',
        ).toLowerCase();
        const noBody =
          options.method.toUpperCase() === 'HEAD' ||
          responseHead.status === 204 ||
          responseHead.status === 304 ||
          (responseHead.status >= 100 && responseHead.status < 200);
        let responseBody: Buffer = Buffer.alloc(0);
        if (!noBody) {
          if (transferEncoding.includes('chunked')) {
            const chunks: Buffer[] = [];
            let total = 0;
            for (;;) {
              const sizeLine = (await reader.readLine(label)).toString('utf8');
              const sizeText = sizeLine.split(';')[0].trim();
              const size = Number.parseInt(sizeText, 16);
              if (!Number.isFinite(size) || size < 0) {
                throw new Error(`${label} failed: invalid chunk size.`);
              }
              if (size === 0) {
                for (;;) {
                  const trailer = await reader.readLine(label);
                  if (trailer.length === 0) break;
                }
                break;
              }
              total += size;
              if (total > options.maxResponseBytes) {
                throw new Error(
                  `${label} response exceeded the ${options.maxResponseBytes} byte limit.`,
                );
              }
              chunks.push(await reader.readExact(size, label));
              const crlf = await reader.readExact(2, label);
              if (crlf[0] !== 13 || crlf[1] !== 10) {
                throw new Error(`${label} failed: invalid chunk terminator.`);
              }
            }
            responseBody = Buffer.concat(chunks);
          } else if (contentLengthValue && /^\d+$/.test(contentLengthValue.trim())) {
            const length = Number(contentLengthValue.trim());
            if (!Number.isSafeInteger(length) || length < 0) {
              throw new Error(`${label} failed: invalid Content-Length.`);
            }
            if (length > options.maxResponseBytes) {
              throw new Error(
                `${label} response exceeded the ${options.maxResponseBytes} byte limit.`,
              );
            }
            responseBody = await reader.readExact(length, label);
          } else {
            responseBody = await reader.readToClose();
            if (responseBody.length > options.maxResponseBytes) {
              throw new Error(
                `${label} response exceeded the ${options.maxResponseBytes} byte limit.`,
              );
            }
          }
        }
        succeed({
          status: responseHead.status,
          headers: publicHeaders,
          body: responseBody,
          ...(exchangeId ? { exchangeId } : {}),
        });
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    })();
  });
}

export interface RawProxyTunnel {
  socket: Socket;
  exchangeId?: string;
  responseHeaders: Header[];
}

/**
 * Open a raw TCP tunnel through the daemon's HTTP CONNECT proxy.
 *
 * `X-Htk-Tunnel-Protocol: mqtt` (or `mqtts`) opts into the daemon's byte-relay
 * path for MQTT-over-TCP/TLS: the proxy connects to the broker and relays
 * bytes verbatim (TLS stays end-to-end between the client and the broker).
 * The daemon records a tunnel exchange (MQTT packets for plaintext `mqtt`,
 * opaque directional byte counts for `mqtts`) and returns its id through
 * `X-Htk-Exchange-Id` when `X-Htk-Return-Exchange-Id: 1` is present.
 */
export async function openRawProxyTunnel(
  proxy: ProxyRouteConfig,
  hostname: string,
  port: number,
  protocol: string,
  timeoutMs: number,
): Promise<RawProxyTunnel> {
  const socket = await openTcpSocket(proxy.host, proxy.port);
  const timer = setTimeout(() => {
    const error = new Error(
      `${protocol.toUpperCase()} proxy CONNECT timed out after ${timeoutMs} ms`,
    );
    try {
      socket.destroy(error);
    } catch {
      // Ignore.
    }
  }, timeoutMs);
  timer.unref?.();
  try {
    const authority = `${formatHost(hostname)}:${port}`;
    const head = buildRawRequestHead(
      'CONNECT',
      authority,
      {
        Host: authority,
        [REQUEST_EXCHANGE_HEADER]: '1',
        [TUNNEL_PROTOCOL_HEADER]: protocol,
      },
      authority,
    );
    socket.write(head);
    const response = await readRawHttpHead(socket, `${protocol.toUpperCase()} proxy CONNECT`);
    if (response.status !== 200) {
      const body = response.rest.toString('utf8').trim();
      throw new Error(
        `${protocol.toUpperCase()} proxy CONNECT failed: HTTP ${response.status}${body ? `: ${body.slice(0, 240)}` : ''}`,
      );
    }
    if (response.rest.length > 0) {
      throw new Error(
        `${protocol.toUpperCase()} proxy sent unexpected data after the CONNECT response.`,
      );
    }
    const exchangeId =
      headerListValue(response.headers, INTERNAL_EXCHANGE_HEADER).trim() ||
      undefined;
    clearTimeout(timer);
    socket.resume();
    return {
      socket,
      responseHeaders: filterInternalResponseHeaders(response.headers),
      ...(exchangeId ? { exchangeId } : {}),
    };
  } catch (error) {
    clearTimeout(timer);
    try {
      socket.destroy();
    } catch {
      // Ignore.
    }
    throw new Error(describeProxyError(error));
  }
}
