import net, { type Socket } from 'node:net';
import type { Header } from '../shared/contract';

export interface ProxyRouteConfig {
  host: string;
  port: number;
  /** PEM path to the daemon CA used to verify the proxy's leaf for TLS routes. */
  caPath?: string;
}

export interface RawHttpResponseHead {
  status: number;
  headers: Header[];
  rest: Buffer;
}

export const INTERNAL_EXCHANGE_HEADER = 'x-htk-exchange-id';
export const REQUEST_EXCHANGE_HEADER = 'X-Htk-Return-Exchange-Id';
export const TUNNEL_PROTOCOL_HEADER = 'X-Htk-Tunnel-Protocol';

const PROTOCOL_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_SEPARATOR = Buffer.from('\r\n\r\n');
const MAX_HANDSHAKE_HEAD_BYTES = 64 * 1024;

export function describeProxyError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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
      throw new Error(`Invalid HTTP handshake header name "${name}".`);
    }
    const text = String(value ?? '');
    if (/[\r\n]/.test(text)) {
      throw new Error(`Invalid HTTP handshake header value for "${name}".`);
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
        fail(new Error(`${label}: ${describeProxyError(error)}`));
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
      fail(new Error(`${label} failed: ${describeProxyError(error)}`));
    const onClose = () =>
      fail(new Error(`${label} failed: connection closed before headers completed.`));
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

export function openTcpSocket(host: string, port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const cleanup = () => {
      socket.off('connect', onConnect);
      socket.off('error', onError);
    };
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.setNoDelay?.(true);
      resolve(socket);
    };
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    socket.once('connect', onConnect);
    socket.once('error', onError);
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
 * `X-Htk-Tunnel-Protocol: mqtt` opts into the daemon's byte-relay path for
 * MQTT-over-TCP/TLS: the proxy connects to the broker and relays bytes
 * verbatim (TLS stays end-to-end between the client and the broker). The
 * current proxy does not synthesize an HTTP exchange for raw MQTT tunnels, so
 * `exchangeId` is usually absent; it is returned when a future/updated daemon
 * emits `X-Htk-Exchange-Id`.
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
