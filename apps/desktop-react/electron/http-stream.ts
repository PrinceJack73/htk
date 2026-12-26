import type { Socket } from 'node:net';
import tls from 'node:tls';
import type {
  Header,
  StreamHttpEventRow,
  StreamHttpRoute,
  StreamHttpStartParams,
  StreamHttpStartResult,
} from '../shared/contract';
import {
  INTERNAL_EXCHANGE_HEADER,
  MAX_HANDSHAKE_HEAD_BYTES,
  REQUEST_EXCHANGE_HEADER,
  type ProxyRouteConfig,
  buildRawRequestHead,
  connectTlsSocket,
  describeError,
  filterInternalResponseHeaders,
  formatAuthority,
  formatHost,
  headerListValue,
  openTcpSocket,
  parseRawHttpResponseHead,
  readProxyCaPem,
} from './proxy-route';

export type HttpStreamProxyOptions = {
  /** Route the request through the daemon's local HTTP proxy. */
  proxy?: ProxyRouteConfig;
  /** Set when the caller had to fall back to a direct connection. */
  directReason?: string;
};

export interface StreamingHttpCallbacks {
  onHeaders(info: {
    status: number;
    headers: Header[];
    exchangeId?: string;
    route: StreamHttpRoute;
    fallbackReason?: string;
  }): void;
  onData(chunk: Buffer): void;
  onTrailers?(trailers: Header[]): void;
  onEnd(): void;
  onError(error: Error, cancelled: boolean): void;
}

export interface StreamingHttpRequestOptions {
  url: string;
  method: string;
  headers?: Header[];
  body?: Buffer;
  timeoutMs?: number;
  verifyTls?: boolean;
  label?: string;
  proxy?: ProxyRouteConfig;
  fallbackReason?: string;
}

export interface StreamingHttpHandle {
  cancel(): void;
  readonly route: StreamHttpRoute;
}

const DEFAULT_HEADER_TIMEOUT_MS = 30_000;
const MAX_HEADER_TIMEOUT_MS = 5 * 60_000;

function clampTimeout(value: number | undefined): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return DEFAULT_HEADER_TIMEOUT_MS;
  return Math.min(MAX_HEADER_TIMEOUT_MS, Math.max(1, Math.round(numeric)));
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

class StreamingSocketReader {
  private buffer: Buffer = Buffer.alloc(0);
  private ended = false;
  private failure: Error | null = null;
  private waiters: Array<{ resolve: () => void; reject: (error: Error) => void }> =
    [];

  constructor(socket: Socket) {
    socket.on('data', (chunk: Buffer) => {
      this.buffer =
        this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
      this.wakeAll();
    });
    socket.on('error', (error) => {
      if (!this.failure) this.failure = error;
      this.wakeAll();
    });
    socket.on('end', () => {
      this.ended = true;
      this.wakeAll();
    });
    socket.on('close', () => {
      this.ended = true;
      this.wakeAll();
    });
    socket.resume();
  }

  private wakeAll(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) {
      if (this.failure) waiter.reject(this.failure);
      else waiter.resolve();
    }
  }

  private wait(): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.ended) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  async readHead(label: string): Promise<{ status: number; headers: Header[] }> {
    for (;;) {
      if (this.failure) {
        throw new Error(`${label} failed: ${describeError(this.failure)}`);
      }
      let parsed: ReturnType<typeof parseRawHttpResponseHead> = null;
      try {
        parsed = parseRawHttpResponseHead(this.buffer);
      } catch (error) {
        throw new Error(`${label}: ${describeError(error)}`);
      }
      if (parsed) {
        this.buffer = Buffer.from(parsed.rest);
        return { status: parsed.status, headers: parsed.headers };
      }
      if (this.buffer.length > MAX_HANDSHAKE_HEAD_BYTES) {
        throw new Error(
          `${label} headers exceeded ${MAX_HANDSHAKE_HEAD_BYTES} bytes.`,
        );
      }
      if (this.ended) {
        throw new Error(
          `${label} failed: connection closed before headers completed.`,
        );
      }
      await this.wait();
    }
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

  async readAvailable(label: string, max?: number): Promise<Buffer | null> {
    for (;;) {
      if (this.buffer.length > 0) {
        const take =
          max && max < this.buffer.length ? max : this.buffer.length;
        const out = Buffer.from(this.buffer.subarray(0, take));
        this.buffer = this.buffer.subarray(take);
        return out;
      }
      if (this.failure) {
        throw new Error(`${label} failed: ${describeError(this.failure)}`);
      }
      if (this.ended) return null;
      await this.wait();
    }
  }
}

function parseTrailerLine(line: string): Header | null {
  const colon = line.indexOf(':');
  if (colon <= 0) return null;
  return {
    name: line.slice(0, colon).trim().toLowerCase(),
    value: line.slice(colon + 1).trim(),
  };
}

/**
 * Start a streaming HTTP/1.1 request (SSE, GraphQL multipart/mixed and other
 * incremental responses). Uses the daemon's HTTP proxy when available so
 * requests stay capturable; falls back to a direct connection like the
 * WebSocket/Socket.IO transports.
 */
export function startStreamingHttpRequest(
  params: StreamingHttpRequestOptions,
  callbacks: StreamingHttpCallbacks,
): StreamingHttpHandle {
  const label = params.label ?? 'Streaming HTTP request';
  const rawUrl = typeof params.url === 'string' ? params.url.trim() : '';
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl || '(empty)'}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported URL scheme: ${url.protocol}`);
  }
  const method = (params.method?.trim() || 'GET').toUpperCase();
  const timeoutMs = clampTimeout(params.timeoutMs);
  const verifyTls = params.verifyTls !== false;
  const secure = url.protocol === 'https:';
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const port = url.port ? Number(url.port) : secure ? 443 : 80;
  const authority = formatAuthority(hostname, port, secure ? 443 : 80);
  const path = `${url.pathname || '/'}${url.search}`;
  const route: StreamHttpRoute = params.proxy ? 'proxy' : 'direct';
  const fallbackReason = params.proxy ? undefined : params.fallbackReason;

  const requestHeaders: Record<string, string> = {};
  for (const header of params.headers ?? []) {
    if (!header) continue;
    const name = String(header.name ?? '').trim();
    if (!name || header.value === undefined || header.value === null) continue;
    requestHeaders[name] = String(header.value);
  }
  deleteHeaderRecord(requestHeaders, 'connection');
  deleteHeaderRecord(requestHeaders, 'content-length');
  deleteHeaderRecord(requestHeaders, 'proxy-connection');
  deleteHeaderRecord(requestHeaders, 'transfer-encoding');
  // Streaming parsers need the raw protocol bytes; never negotiate compression.
  deleteHeaderRecord(requestHeaders, 'accept-encoding');
  requestHeaders['Accept-Encoding'] = 'identity';
  requestHeaders['Host'] = authority;
  requestHeaders['Connection'] = 'close';
  const body = params.body ?? Buffer.alloc(0);
  if (body.length > 0 || method !== 'GET') {
    requestHeaders['Content-Length'] = String(body.length);
  }
  if (
    params.proxy &&
    headerRecordValue(requestHeaders, REQUEST_EXCHANGE_HEADER) == null
  ) {
    requestHeaders[REQUEST_EXCHANGE_HEADER] = '1';
  }

  // Validate headers before any socket is opened.
  buildRawRequestHead(method, path, requestHeaders, authority);

  let settled = false;
  let cancelled = false;
  let rawSocket: Socket | null = null;
  let tlsSocket: tls.TLSSocket | null = null;
  let timer: NodeJS.Timeout | undefined;

  const destroySockets = () => {
    try {
      tlsSocket?.destroy();
    } catch {
      // ignore
    }
    if (rawSocket && rawSocket !== tlsSocket) {
      try {
        rawSocket.destroy();
      } catch {
        // ignore
      }
    }
  };

  const finishWithError = (error: Error, wasCancelled = false) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    timer = undefined;
    destroySockets();
    callbacks.onError(error, wasCancelled || cancelled);
  };

  const finishOk = () => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    timer = undefined;
    destroySockets();
    callbacks.onEnd();
  };

  timer = setTimeout(() => {
    finishWithError(
      new Error(`${label} timed out after ${timeoutMs} ms waiting for response headers`),
    );
  }, timeoutMs);
  timer.unref?.();

  const handle: StreamingHttpHandle = {
    route,
    cancel() {
      if (settled) return;
      cancelled = true;
      finishWithError(new Error('Request cancelled.'), true);
    },
  };

  void (async () => {
    try {
      let connectionSocket: Socket;
      if (params.proxy) {
        const proxy = params.proxy;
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
          const connectHead = await readProxyConnectHead(rawSocket, `${label} proxy CONNECT`);
          if (settled) return;
          if (connectHead.status !== 200) {
            const responseBody = connectHead.rest.toString('utf8').trim();
            throw new Error(
              `${label} proxy CONNECT failed: HTTP ${connectHead.status}${responseBody ? `: ${responseBody.slice(0, 240)}` : ''}`,
            );
          }
          if (connectHead.rest.length > 0) {
            throw new Error(
              `${label} proxy sent unexpected data after the CONNECT response.`,
            );
          }
          const caPem = readProxyCaPem(proxy, secure, verifyTls);
          tlsSocket = await connectTlsSocket(rawSocket, hostname, {
            caPem,
            verifyTls,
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
            verifyTls,
            label: `${label} TLS`,
          });
          if (settled) return;
          connectionSocket = tlsSocket;
        } else {
          connectionSocket = rawSocket;
        }
      }

      const target =
        params.proxy && !secure ? `http://${authority}${path}` : path;
      const head = buildRawRequestHead(method, target, requestHeaders, authority);
      const reader = new StreamingSocketReader(connectionSocket);
      connectionSocket.write(
        body.length > 0
          ? Buffer.concat([Buffer.from(head, 'utf8'), body])
          : Buffer.from(head, 'utf8'),
      );

      const responseHead = await reader.readHead(label);
      if (settled) return;
      if (timer) clearTimeout(timer);
      timer = undefined;

      const responseHeaders = responseHead.headers;
      const exchangeId =
        headerListValue(responseHeaders, INTERNAL_EXCHANGE_HEADER).trim() ||
        undefined;
      const publicHeaders = filterInternalResponseHeaders(responseHeaders);
      callbacks.onHeaders({
        status: responseHead.status,
        headers: publicHeaders,
        ...(exchangeId ? { exchangeId } : {}),
        route,
        ...(fallbackReason ? { fallbackReason } : {}),
      });

      const noBody =
        method === 'HEAD' ||
        responseHead.status === 204 ||
        responseHead.status === 304 ||
        (responseHead.status >= 100 && responseHead.status < 200);
      if (noBody) {
        finishOk();
        return;
      }

      const contentEncoding = headerListValue(
        responseHeaders,
        'content-encoding',
      ).trim();
      if (
        contentEncoding &&
        contentEncoding.toLowerCase() !== 'identity'
      ) {
        throw new Error(
          `Streaming response used unsupported Content-Encoding "${contentEncoding}".`,
        );
      }

      const transferEncoding = headerListValue(
        responseHeaders,
        'transfer-encoding',
      ).toLowerCase();
      const contentLengthValue = headerListValue(
        responseHeaders,
        'content-length',
      );
      const emit = (chunk: Buffer) => {
        if (settled || cancelled || chunk.length === 0) return;
        callbacks.onData(chunk);
      };

      if (transferEncoding.includes('chunked')) {
        for (;;) {
          if (settled) return;
          const sizeLine = (await reader.readLine(label)).toString('utf8');
          const sizeText = sizeLine.split(';')[0].trim();
          const size = Number.parseInt(sizeText, 16);
          if (!Number.isFinite(size) || size < 0) {
            throw new Error(`${label} failed: invalid chunk size.`);
          }
          if (size === 0) {
            const trailers: Header[] = [];
            for (;;) {
              const trailerLine = (await reader.readLine(label)).toString('utf8');
              if (trailerLine.length === 0) break;
              const trailer = parseTrailerLine(trailerLine);
              if (trailer) trailers.push(trailer);
            }
            if (trailers.length > 0) callbacks.onTrailers?.(trailers);
            break;
          }
          let remaining = size;
          while (remaining > 0) {
            if (settled) return;
            const chunk = await reader.readAvailable(label, remaining);
            if (!chunk) {
              throw new Error(
                `${label} failed: connection closed while reading chunked body.`,
              );
            }
            remaining -= chunk.length;
            emit(chunk);
          }
          const crlf = await reader.readExact(2, label);
          if (crlf[0] !== 13 || crlf[1] !== 10) {
            throw new Error(`${label} failed: invalid chunk terminator.`);
          }
        }
        finishOk();
        return;
      }

      if (contentLengthValue && /^\d+$/.test(contentLengthValue.trim())) {
        let remaining = Number(contentLengthValue.trim());
        if (!Number.isSafeInteger(remaining) || remaining < 0) {
          throw new Error(`${label} failed: invalid Content-Length.`);
        }
        while (remaining > 0) {
          if (settled) return;
          const chunk = await reader.readAvailable(label, remaining);
          if (!chunk) {
            throw new Error(
              `${label} failed: connection closed before Content-Length bytes arrived.`,
            );
          }
          remaining -= chunk.length;
          emit(chunk);
        }
        finishOk();
        return;
      }

      for (;;) {
        if (settled) return;
        const chunk = await reader.readAvailable(label);
        if (!chunk) break;
        emit(chunk);
      }
      finishOk();
    } catch (error) {
      const message = error instanceof Error ? error : new Error(String(error));
      if (/aborted\.?$/i.test(message.message) && cancelled) {
        finishWithError(new Error('Request cancelled.'), true);
      } else {
        finishWithError(new Error(`${label} failed: ${describeError(error)}`));
      }
    }
  })();

  return handle;
}

/**
 * Minimal CONNECT response reader for the proxy tunnel. Returns any bytes
 * received after the response head so the caller can detect protocol
 * desynchronization.
 */
function readProxyConnectHead(
  socket: Socket,
  label: string,
): Promise<{ status: number; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let buffer: Buffer = Buffer.alloc(0);
    let settled = false;
    const cleanup = () => {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };
    const onData = (chunk: Buffer) => {
      if (settled) return;
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      try {
        const parsed = parseRawHttpResponseHead(buffer);
        if (!parsed) {
          if (buffer.length > MAX_HANDSHAKE_HEAD_BYTES) {
            throw new Error('headers too large');
          }
          return;
        }
        settled = true;
        cleanup();
        resolve({ status: parsed.status, rest: parsed.rest });
      } catch (error) {
        settled = true;
        cleanup();
        reject(new Error(`${label}: ${describeError(error)}`));
      }
    };
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`${label} failed: ${describeError(error)}`));
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`${label} failed: connection closed before headers completed.`));
    };
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
    socket.resume();
  });
}

/** Stream manager for one renderer sender. */
export class HttpStreamManager<TSender> {
  private readonly streams = new Map<
    string,
    { sender: TSender; cancel: () => void }
  >();
  private counter = 0;

  constructor(
    private readonly emit: (sender: TSender, event: StreamHttpEventRow) => void,
  ) {}

  private nextId(): string {
    this.counter += 1;
    return `http-stream-${this.counter}-${Date.now().toString(36)}`;
  }

  private send(
    sender: TSender,
    streamId: string,
    event: Omit<StreamHttpEventRow, 'streamId' | 'timestampMs'>,
  ): void {
    this.emit(sender, {
      streamId,
      timestampMs: Date.now(),
      ...event,
    });
  }

  start(
    sender: TSender,
    params: StreamHttpStartParams,
    options: HttpStreamProxyOptions = {},
  ): StreamHttpStartResult {
    const streamId = this.nextId();
    const route: StreamHttpRoute = options.proxy ? 'proxy' : 'direct';
    const fallbackReason = options.proxy ? undefined : options.directReason;
    try {
      const body = params.bodyBase64
        ? Buffer.from(params.bodyBase64, 'base64')
        : Buffer.alloc(0);
      let finished = false;
      const sendOnce = (
        event: Omit<StreamHttpEventRow, 'streamId' | 'timestampMs'>,
      ) => {
        if (finished) return;
        this.send(sender, streamId, event);
      };
      let handle: StreamingHttpHandle;
      handle = startStreamingHttpRequest(
        {
          url: params.url,
          method: params.method,
          headers: params.headers,
          body,
          timeoutMs: params.timeoutMs,
          verifyTls: params.verifyTls,
          label: params.label ?? 'Streaming HTTP request',
          ...(options.proxy ? { proxy: options.proxy } : {}),
          ...(fallbackReason ? { fallbackReason } : {}),
        },
        {
          onHeaders: (info) => {
            this.send(sender, streamId, {
              kind: 'headers',
              status: info.status,
              headers: info.headers,
              ...(info.exchangeId ? { exchangeId: info.exchangeId } : {}),
              route: info.route,
              ...(info.fallbackReason
                ? { fallbackReason: info.fallbackReason }
                : {}),
            });
          },
          onData: (chunk) => {
            if (finished) return;
            this.send(sender, streamId, {
              kind: 'data',
              dataBase64: chunk.toString('base64'),
            });
          },
          onTrailers: (trailers) => {
            sendOnce({ kind: 'trailers', trailers });
          },
          onEnd: () => {
            if (finished) return;
            finished = true;
            if (this.streams.get(streamId)?.cancel === handle.cancel) {
              this.streams.delete(streamId);
            }
            this.send(sender, streamId, { kind: 'end' });
          },
          onError: (error, wasCancelled) => {
            if (finished) return;
            finished = true;
            if (this.streams.get(streamId)?.cancel === handle.cancel) {
              this.streams.delete(streamId);
            }
            this.send(sender, streamId, {
              kind: wasCancelled ? 'cancelled' : 'error',
              error: error.message,
            });
          },
        },
      );
      this.streams.set(streamId, { sender, cancel: handle.cancel });
      return {
        streamId,
        route,
        ...(fallbackReason ? { fallbackReason } : {}),
      };
    } catch (error) {
      return {
        streamId: '',
        route,
        ...(fallbackReason ? { fallbackReason } : {}),
        error: describeError(error),
      };
    }
  }

  cancel(streamId: string): void {
    const entry = this.streams.get(streamId);
    if (!entry) return;
    // The low-level cancel emits the terminal `cancelled` event and cleans up.
    entry.cancel();
  }

  closeSender(sender: TSender): void {
    for (const [streamId, entry] of [...this.streams.entries()]) {
      if (entry.sender !== sender) continue;
      this.streams.delete(streamId);
      try {
        entry.cancel();
      } catch {
        // ignore
      }
    }
  }
}
