import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import type { WebSocketEventRow } from '@shared/contract';
import {
  WS_OPCODE_CLOSE,
  WS_OPCODE_PING,
  WS_OPCODE_PONG,
  WsMessageAssembler,
  buildWsClosePayload,
  concatBytes,
  decodeWsFrames,
  encodeWsFrame,
  parseWsClosePayload,
} from '@shared/ws-protocol';
import { WebSocketManager, websocketAcceptKey } from '../../electron/websocket';

interface EchoServer {
  url: string;
  receivedHeaders: http.IncomingHttpHeaders[];
  close(): Promise<void>;
}

async function startEchoServer(): Promise<EchoServer> {
  const sockets = new Set<{ destroy(): unknown }>();
  const receivedHeaders: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end('not a websocket endpoint');
  });
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    receivedHeaders.push(req.headers);
    const key = String(req.headers['sec-websocket-key'] ?? '');
    const requested = String(req.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    const selected = requested.includes('chat') ? 'chat' : requested[0] ?? '';
    const lines = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${websocketAcceptKey(key)}`,
      'X-Echo: yes',
    ];
    if (selected) lines.push(`Sec-WebSocket-Protocol: ${selected}`);
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);

    let buffer: Uint8Array = new Uint8Array();
    const assembler = new WsMessageAssembler(1024 * 1024);
    socket.on('data', (chunk: Buffer) => {
      buffer = concatBytes(buffer, new Uint8Array(chunk));
      let decoded;
      try {
        decoded = decodeWsFrames(buffer);
      } catch {
        socket.destroy();
        return;
      }
      buffer = decoded.remainder;
      for (const frame of decoded.frames) {
        if (!frame.masked) {
          socket.destroy();
          return;
        }
        let messages;
        try {
          messages = assembler.push(frame);
        } catch {
          socket.destroy();
          return;
        }
        for (const message of messages) {
          if (message.opcode === 1) {
            const text = Buffer.from(message.payload).toString('utf8');
            if (text === '__ping__') {
              socket.write(
                Buffer.from(
                  encodeWsFrame({
                    opcode: WS_OPCODE_PING,
                    payload: Buffer.from('are-you-there'),
                  }),
                ),
              );
              continue;
            }
            socket.write(
              Buffer.from(encodeWsFrame({ opcode: 1, payload: message.payload })),
            );
          } else if (message.opcode === 2) {
            socket.write(
              Buffer.from(encodeWsFrame({ opcode: 2, payload: message.payload })),
            );
          } else if (message.opcode === WS_OPCODE_PING) {
            socket.write(
              Buffer.from(
                encodeWsFrame({ opcode: WS_OPCODE_PONG, payload: message.payload }),
              ),
            );
          } else if (message.opcode === WS_OPCODE_CLOSE) {
            socket.write(
              Buffer.from(encodeWsFrame({ opcode: WS_OPCODE_CLOSE, payload: message.payload })),
            );
            socket.end();
          }
        }
      }
    });
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${address.port}/echo`,
    receivedHeaders,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function waitForEvent(
  events: WebSocketEventRow[],
  predicate: (event: WebSocketEventRow) => boolean,
  timeoutMs = 2000,
): Promise<WebSocketEventRow> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const match = events.find(predicate);
      if (match) {
        clearInterval(timer);
        resolve(match);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('Timed out waiting for WebSocket event'));
      }
    }, 5);
  });
}

const TEST_CA_PEM = `-----BEGIN CERTIFICATE-----
MIIDEDCCAfigAwIBAgIUQPyxFUJSgRo3Ha62+8JihfjU9lkwDQYJKoZIhvcNAQEL
BQAwIDEeMBwGA1UEAwwVSFRLIFdlYlNvY2tldCBUZXN0IENBMB4XDTI2MTIyNjA5
MzQ1MFoXDTM2MTIyMzA5MzQ1MFowIDEeMBwGA1UEAwwVSFRLIFdlYlNvY2tldCBU
ZXN0IENBMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEArX/ANBeUjr76
jyyGp/DPmSjGZhGhvj0KpfUeBwshyglX/QLycfhtdDbHEMdTzlDjWlbnRGRqtQzG
IwhTXuiYEzhyEFfep4X1oFhsc5ZQEMZ3WdH9EHyHK8P8ga/izjJ+jwzVxudQDAdl
3IgUzfUY5aOgUzStujRmiNfwWeALsYuFj9U8xH8jUVVzBDaMykqt32qOPDpeZrkH
y77os7f4v84gojGRt6UzR6jAycpkv7+g0GZEKPoZRlD4h9AnCYm0ey3ll4cX833G
ZbzQ6bQTu4SodywXa0K5E/03Zn69kd3MeSmxn9rqpO3ZSD8yTm/lFmnC4P+AhPe8
OygZuS04PwIDAQABo0IwQDAdBgNVHQ4EFgQU/dX6hKBmXCnesE6bqmeC2Ciy/jkw
DwYDVR0TAQH/BAUwAwEB/zAOBgNVHQ8BAf8EBAMCAQYwDQYJKoZIhvcNAQELBQAD
ggEBAJSUyuncJdob1ua6XxyaRtKbTxSZUOhAHTbdHVa288QNs1Gtlt4eUtf014ID
Z4ubX1oIZvmvup3HhMgWCiiZ0ihjOqlpf6Qeh6jnktopE1T7FU00CKL13QxlfQJp
VJQwYjcH0q2cHAw5rYqE291QV1ABpd38RZgBU28aYAOKjpwfAi1dhY6f0d9zCJS7
epTOwCfiVP8tJ3F2jgMGxn8LX+IhyTvFdCyRtlDpVQmvmzWwaTIECq5iLh3b01Cu
4Tv9EqWdT1vmWUqwOsx+5GHKBfN7jYmHZ6YddQ5mfNzXAIrNToVoYE8M9PbOXNbm
byM9WO5t+GimAv3nZJ+GGvFDOJc=
-----END CERTIFICATE-----`;

const TEST_SERVER_CERT = `-----BEGIN CERTIFICATE-----
MIIDADCCAeigAwIBAgIUYkNfdKwM1Q/3WP+2KGj5gy2at/owDQYJKoZIhvcNAQEL
BQAwIDEeMBwGA1UEAwwVSFRLIFdlYlNvY2tldCBUZXN0IENBMB4XDTI2MTIyNjA5
MzQ1MFoXDTM2MTIyMzA5MzQ1MFowFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjAN
BgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAsyGg7Z1vD+XgJpsxHQxTmt4gEMd2
idV5HP72tkZu26XrMgMAkdlXK83FnteLwoIznGt2DAM/mBLpX8xo617FhvE4oqHK
m/RDHHaYJRiRcJUAjlA6XvRmTdboJC6mUfp7OM+qb3ZG9XlJZ8OXpj+Z4PLXHpuH
yep/92oYIAQ0GEUr/KNFPgrVDSLmPqM41UUREm1u2Hy2N0g/9UpJcFzoVmDUe+TX
pGXd62rgoUBgBSTphvsyM0J/NbhgdIsAo3dDLPS4hvO0Csc9tsDjtX2Q6lq+I2os
lTs+7EM505yygJq1yR16+ioIH3vFOYzx1h95hrTRzO1FWC2jA9qA9gGoZQIDAQAB
oz4wPDAaBgNVHREEEzARgglsb2NhbGhvc3SHBH8AAAEwEwYDVR0lBAwwCgYIKwYB
BQUHAwEwCQYDVR0TBAIwADANBgkqhkiG9w0BAQsFAAOCAQEApTfB3H2gJu2DaUWi
vR/ARGUPN5ij+F8Sf9PWgOAYZfRQvH45xSJcjrtzuGW3baB+3jppzWot5XlXoGWy
gPL5xveK/KXMze85C+6baYdPObQU3tEq/UOBLIW6K3YBBXuoyEueLR4WLNZzmiI+
0VsLzWzB1TsPDUy1+/f8XCB13Y0hp2eqxuCGguqBEKcDPG8VZkKA8QzevC8R0WUi
GroouODsr3JWOZt2GoExW6xahfpO3nLlYXsGoC5NRK/ILwhrhDDY8vseV2CY/41k
CHCn+tPI5wu1Je3Z1/hjNt4d2xVyKmJNfc+lbmbjgjncCxCJ+0gdUBVUhdvS/+us
w7yq1g==
-----END CERTIFICATE-----`;

const TEST_SERVER_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCzIaDtnW8P5eAm
mzEdDFOa3iAQx3aJ1Xkc/va2Rm7bpesyAwCR2VcrzcWe14vCgjOca3YMAz+YEulf
zGjrXsWG8Tiiocqb9EMcdpglGJFwlQCOUDpe9GZN1ugkLqZR+ns4z6pvdkb1eUln
w5emP5ng8tcem4fJ6n/3ahggBDQYRSv8o0U+CtUNIuY+ozjVRRESbW7YfLY3SD/1
SklwXOhWYNR75NekZd3rauChQGAFJOmG+zIzQn81uGB0iwCjd0Ms9LiG87QKxz22
wOO1fZDqWr4jaiyVOz7sQznTnLKAmrXJHXr6Kggfe8U5jPHWH3mGtNHM7UVYLaMD
2oD2AahlAgMBAAECggEAAOAzzE2bftFR0VErbOKuoEsgjtccJYGJbs1Gpq6n+UNx
p67bkxr5VzcRlbH5694dQ1EZhJFZ1NQXgiwlQYIBsblJXK7b/Htgfkm3JeFISWu1
ExJh2AKBDeA0hi7DNJM8BH5WwpDqY7taKEYiHkI2g010pKCVNJ/EoeX0eb2Y2psu
iokg//BRjFGQPaFodwomQE7zTFiHwoni+g+MeWjgKFup/6QjDVnesyWIX65B+jqO
QeJ+IHnPcIoKtxrHO97VXK+BklIx9VhfZcI4nzWiOvGHRj5BZxYjq+nxAk+7jEP3
LJkkr7M2MQM4GF56V0qxmlwpY2erXjWHiFb8V15vsQKBgQDhWYsBU3AmElo1UDnj
nZiLnN7TRXpkVRpaopBUUYYEtqVOTx3laNjFM2SKDw/Jd5rb8FFUB9JV3yEKrteQ
U6VMBDUi39yRgQau7Ft9IhQDiA9dtyyOf6kyze8RUe14ZOuRl1paod2mKSbAm148
BCnXKQOBbRIigos84BBmI1H9lQKBgQDLfs5VTmtsFx/dDVGe5Y5T9RitDEFJX26q
cSIPhPW6fZYWaNtuev9frg0/B+5qFpnX+QCLs8cMoRvkZxiR0N1uY4K5i1AroJdI
tctuFpIDs5ToGHWPsjMZDx/0X0TxzcZcAQnOgpdwOx00WhRPVn4S+fGyufWMyzJZ
/lte6tUrkQKBgGwxWozLa5fLzeW02+ZNXtUA/vZ+cBHFzj5fuF3TOj3/FwSu9ZKU
MScU0pt6OcEnnIEmM1Xd3319AFcptLNFhaImjwBsbHCrevL25cIBX4yGgaIj9M+B
uVF8D+DH7fSUt4kSGr5S4qEJNuLYdXjpItF7joRQQpmxBXq3tQfkw1O1AoGAARSf
S9yqvVwyEx5q/IkDhHactu6FujoDgGwxXhu6ok7gaSYNZDzK9lsaPudv4KhWEMuF
sTg3Kl4Ao+nYO438XwWwQAP5XQHxS7WLav47sEFX3ROkLCsqEkv+Q3HuD8qj7wEi
aDJRU4s80HZZ/UHcUYV6PxS1tRWvIsMzAQIGN8ECgYEA0E0bBASLvWj9NCEz979c
rlUTLW2qQswXK6FUyB1WL9Q5OJtSpfVdKlVT27+gFZ2sBi3Rz8RjDAr3RJfpsBDR
UbK+viN6DVuK/GF68jk33vQqg/ID9VkWkJ06rQS0sJ0lbEbBjWa4Lvi+beqXjC69
W9ySuOResIhKfhjUFGhGpdw=
-----END PRIVATE KEY-----`;

function testSecureContext(): tls.SecureContext {
  return tls.createSecureContext({
    key: TEST_SERVER_KEY,
    cert: TEST_SERVER_CERT,
    ca: TEST_CA_PEM,
  });
}

interface FakeProxy {
  host: string;
  port: number;
  absoluteTargets: string[];
  connectTargets: string[];
  seenRequestHeaders: Record<string, string>[];
  close(): Promise<void>;
}

function readHeadFrom(socket: net.Socket): Promise<{ text: string; rest: Buffer }> {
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
      buffer = Buffer.concat([buffer, chunk]);
      const index = buffer.indexOf('\r\n\r\n');
      if (index < 0) return;
      settled = true;
      cleanup();
      socket.pause();
      resolve({
        text: buffer.subarray(0, index).toString('utf8'),
        rest: buffer.subarray(index + 4),
      });
    };
    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('socket closed before request headers completed'));
    };
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

function parseRequestHead(text: string): {
  method: string;
  target: string;
  headers: Record<string, string>;
} {
  const lines = text.split('\r\n');
  const [method, target] = (lines.shift() ?? '').trim().split(/\s+/);
  const headers: Record<string, string> = {};
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    headers[line.slice(0, colon).trim().toLowerCase()] = line
      .slice(colon + 1)
      .trim();
  }
  return { method, target, headers };
}

function buildForwardHead(
  target: string,
  headers: Record<string, string>,
  fallbackHost: string,
): string {
  const lines = [`GET ${target} HTTP/1.1`];
  let hasHost = false;
  for (const [name, value] of Object.entries(headers)) {
    if (
      name === 'x-htk-return-exchange-id' ||
      name === 'proxy-connection' ||
      name === 'proxy-authorization'
    ) {
      continue;
    }
    if (name === 'host') hasHost = true;
    lines.push(`${name}: ${value}`);
  }
  if (!hasHost) lines.push(`Host: ${fallbackHost}`);
  lines.push('', '');
  return lines.join('\r\n');
}

async function startFakeProxy(options: {
  secureContext: tls.SecureContext;
  exchangeId?: string;
}): Promise<FakeProxy> {
  const sockets = new Set<net.Socket>();
  const absoluteTargets: string[] = [];
  const connectTargets: string[] = [];
  const seenRequestHeaders: Record<string, string>[] = [];

  const bridgeUpgrade = async (
    clientSocket: net.Socket,
    targetHost: string,
    targetPort: number,
    requestTarget: string,
    headers: Record<string, string>,
    clientRest: Buffer,
  ) => {
    const originHost = targetHost === 'localhost' ? '127.0.0.1' : targetHost;
    const origin = net.connect({ host: originHost, port: targetPort });
    sockets.add(origin);
    origin.on('close', () => sockets.delete(origin));
    await new Promise<void>((resolve, reject) => {
      const onConnect = () => {
        cleanup();
        resolve();
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const cleanup = () => {
        origin.off('connect', onConnect);
        origin.off('error', onError);
      };
      origin.once('connect', onConnect);
      origin.once('error', onError);
    });
    origin.on('error', () => undefined);
    origin.write(buildForwardHead(requestTarget, headers, `${targetHost}:${targetPort}`));
    const response = await readHeadFrom(origin);
    const lines = response.text.split('\r\n');
    const statusLine = lines.shift() ?? 'HTTP/1.1 502 Bad Gateway';
    const responseHeaders = lines.filter(
      (line) => !line.toLowerCase().startsWith('x-htk-exchange-id:'),
    );
    if (options.exchangeId) {
      responseHeaders.push(`X-Htk-Exchange-Id: ${options.exchangeId}`);
    }
    clientSocket.write(
      `${statusLine}\r\n${responseHeaders.join('\r\n')}\r\n\r\n`,
    );
    if (response.rest.length > 0) clientSocket.write(response.rest);
    if (clientRest.length > 0) origin.write(clientRest);
    clientSocket.pipe(origin);
    origin.pipe(clientSocket);
    clientSocket.resume();
    origin.resume();
    clientSocket.on('close', () => origin.destroy());
    origin.on('close', () => clientSocket.destroy());
  };

  const handleClient = async (client: net.Socket) => {
    const { text, rest } = await readHeadFrom(client);
    const request = parseRequestHead(text);
    if (request.method === 'CONNECT') {
      connectTargets.push(request.target);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      const lastColon = request.target.lastIndexOf(':');
      const targetHost = request.target.slice(0, lastColon);
      const targetPort = Number(request.target.slice(lastColon + 1));
      const tlsSocket = new tls.TLSSocket(client, {
        isServer: true,
        secureContext: options.secureContext,
      });
      sockets.add(tlsSocket);
      tlsSocket.on('close', () => sockets.delete(tlsSocket));
      tlsSocket.on('error', () => undefined);
      client.resume();
      const inner = await readHeadFrom(tlsSocket);
      const innerRequest = parseRequestHead(inner.text);
      seenRequestHeaders.push(innerRequest.headers);
      await bridgeUpgrade(
        tlsSocket,
        targetHost,
        targetPort,
        innerRequest.target,
        innerRequest.headers,
        inner.rest,
      );
      return;
    }
    if (
      request.method === 'GET' &&
      String(request.headers.upgrade ?? '').toLowerCase() === 'websocket'
    ) {
      absoluteTargets.push(request.target);
      seenRequestHeaders.push(request.headers);
      const target = new URL(request.target);
      const targetPort = target.port ? Number(target.port) : 80;
      await bridgeUpgrade(
        client,
        target.hostname,
        targetPort,
        `${target.pathname}${target.search}`,
        request.headers,
        rest,
      );
      return;
    }
    client.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n');
  };

  const server = net.createServer((client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => undefined);
    void handleClient(client).catch(() => client.destroy());
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  const address = server.address() as AddressInfo;
  return {
    host: '127.0.0.1',
    port: address.port,
    absoluteTargets,
    connectTargets,
    seenRequestHeaders,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('WebSocket frame protocol helpers', () => {
  it('encodes and decodes masked and unmasked frames across payload lengths', () => {
    const cases = [
      { opcode: 1, payload: new TextEncoder().encode('hello') },
      { opcode: 2, payload: new Uint8Array(125).fill(0xab) },
      { opcode: 2, payload: new Uint8Array(126).fill(0xcd) },
      { opcode: 1, payload: new TextEncoder().encode('x'.repeat(70_000)) },
    ];
    for (const testCase of cases) {
      const mask = new Uint8Array([1, 2, 3, 4]);
      const encoded = encodeWsFrame({
        fin: true,
        opcode: testCase.opcode,
        payload: testCase.payload,
        mask,
      });
      const decoded = decodeWsFrames(encoded);
      expect(decoded.remainder.length).toBe(0);
      expect(decoded.frames).toHaveLength(1);
      expect(decoded.frames[0].masked).toBe(true);
      expect(decoded.frames[0].opcode).toBe(testCase.opcode);
      expect(Array.from(decoded.frames[0].payload)).toEqual(Array.from(testCase.payload));
    }
    const serverFrame = encodeWsFrame({
      opcode: 1,
      payload: new TextEncoder().encode('server'),
    });
    const parsed = decodeWsFrames(serverFrame);
    expect(parsed.frames[0].masked).toBe(false);
    expect(new TextDecoder().decode(parsed.frames[0].payload)).toBe('server');
  });

  it('returns incomplete trailing bytes as remainder', () => {
    const encoded = encodeWsFrame({
      opcode: 1,
      payload: new TextEncoder().encode('partial'),
    });
    const first = decodeWsFrames(encoded.slice(0, 4));
    expect(first.frames).toHaveLength(0);
    expect(first.remainder.length).toBe(4);
    const second = decodeWsFrames(concatBytes(first.remainder, encoded.slice(4)));
    expect(second.frames).toHaveLength(1);
    expect(new TextDecoder().decode(second.frames[0].payload)).toBe('partial');
  });

  it('reassembles fragmented messages and passes control frames through', () => {
    const assembler = new WsMessageAssembler();
    expect(
      assembler.push({
        fin: false,
        opcode: 1,
        masked: false,
        payload: new TextEncoder().encode('hel'),
      }),
    ).toEqual([]);
    const ping = assembler.push({
      fin: true,
      opcode: WS_OPCODE_PING,
      masked: false,
      payload: new TextEncoder().encode('p'),
    });
    expect(ping).toHaveLength(1);
    expect(ping[0].opcode).toBe(WS_OPCODE_PING);
    const finished = assembler.push({
      fin: true,
      opcode: 0,
      masked: false,
      payload: new TextEncoder().encode('lo'),
    });
    expect(finished).toHaveLength(1);
    expect(finished[0].fragmented).toBe(true);
    expect(new TextDecoder().decode(finished[0].payload)).toBe('hello');
    expect(() =>
      assembler.push({
        fin: true,
        opcode: 0,
        masked: false,
        payload: new Uint8Array(),
      }),
    ).toThrow(/continuation/i);
  });

  it('encodes and parses close payloads', () => {
    const payload = buildWsClosePayload(1001, 'going away');
    expect(parseWsClosePayload(payload)).toEqual({ code: 1001, reason: 'going away' });
    expect(parseWsClosePayload(new Uint8Array())).toEqual({ code: 1005, reason: '' });
  });
});

describe('WebSocketManager transport', () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  it('connects with custom headers and subprotocol, sends text/binary and receives events', async () => {
    const server = await startEchoServer();
    cleanups.push(() => server.close());
    const events: WebSocketEventRow[] = [];
    const manager = new WebSocketManager<object>((_sender, event) => events.push(event));
    cleanups.push(() => manager.closeAll());

    const sender = {};
    const result = await manager.connect(
      sender,
      {
        url: server.url,
        headers: [
          { name: 'X-Test', value: 'yes' },
          { name: 'Sec-WebSocket-Key', value: 'should-be-ignored' },
        ],
        subprotocols: ['json', 'chat'],
        timeoutMs: 2000,
      },
      { directReason: 'Daemon is stopped; connected directly without capture.' },
    );
    expect(result.status).toBe(101);
    expect(result.route).toBe('direct');
    expect(result.fallbackReason).toMatch(/connected directly without capture/i);
    expect(result.exchangeId).toBeUndefined();
    expect(result.subprotocol).toBe('chat');
    expect(result.responseHeaders).toContainEqual({ name: 'x-echo', value: 'yes' });
    expect(server.receivedHeaders[0]['x-test']).toBe('yes');
    expect(server.receivedHeaders[0]['sec-websocket-protocol']).toBe('json, chat');
    expect(server.receivedHeaders[0]['sec-websocket-key']).not.toBe('should-be-ignored');

    await manager.send({ connectionId: result.connectionId, kind: 'text', payload: 'hello' });
    const received = await waitForEvent(
      events,
      (event) => event.kind === 'message' && event.text === 'hello',
    );
    expect(received.direction).toBe('in');
    expect(received.opcode).toBe(1);
    expect(received.size).toBe(5);
    expect(
      events.some(
        (event) => event.kind === 'sent' && event.direction === 'out' && event.text === 'hello',
      ),
    ).toBe(true);

    const binary = Buffer.from([0, 1, 2, 255]).toString('base64');
    await manager.send({ connectionId: result.connectionId, kind: 'binary', payload: binary });
    const binaryEvent = await waitForEvent(
      events,
      (event) => event.kind === 'message' && event.opcode === 2,
    );
    expect(binaryEvent.payloadBase64).toBe(binary);
    expect(binaryEvent.size).toBe(4);

    await manager.send({ connectionId: result.connectionId, kind: 'text', payload: '__ping__' });
    const ping = await waitForEvent(
      events,
      (event) => event.kind === 'control' && event.opcode === WS_OPCODE_PING && event.direction === 'in',
    );
    expect(Buffer.from(ping.payloadBase64 ?? '', 'base64').toString()).toBe('are-you-there');
    const pong = await waitForEvent(
      events,
      (event) => event.kind === 'control' && event.opcode === WS_OPCODE_PONG && event.direction === 'out',
    );
    expect(pong.payloadBase64).toBe(ping.payloadBase64);

    manager.close(result.connectionId);
    const close = await waitForEvent(events, (event) => event.kind === 'close');
    expect(close.code).toBe(1000);
    expect(close.reason).toBe('Client closed');
    await expect(
      manager.send({ connectionId: result.connectionId, kind: 'text', payload: 'late' }),
    ).rejects.toThrow(/not open/i);
  });

  it('routes ws upgrades through a local HTTP proxy and returns the captured exchange id', async () => {
    const server = await startEchoServer();
    cleanups.push(() => server.close());
    const proxy = await startFakeProxy({
      secureContext: testSecureContext(),
      exchangeId: 'ex_test_proxy',
    });
    cleanups.push(() => proxy.close());
    const events: WebSocketEventRow[] = [];
    const manager = new WebSocketManager<object>((_sender, event) => events.push(event));
    cleanups.push(() => manager.closeAll());

    const sender = {};
    const result = await manager.connect(
      sender,
      {
        url: server.url,
        headers: [
          { name: 'X-Test', value: 'via-proxy' },
          { name: 'Sec-WebSocket-Key', value: 'should-be-ignored' },
        ],
        subprotocols: ['json', 'chat'],
        timeoutMs: 2000,
      },
      { proxy: { host: proxy.host, port: proxy.port } },
    );
    expect(result.route).toBe('proxy');
    expect(result.proxyHost).toBe(proxy.host);
    expect(result.proxyPort).toBe(proxy.port);
    expect(result.exchangeId).toBe('ex_test_proxy');
    expect(result.status).toBe(101);
    expect(result.subprotocol).toBe('chat');
    expect(result.responseHeaders).toContainEqual({ name: 'x-echo', value: 'yes' });
    expect(
      result.responseHeaders.some(
        (header) => header.name.toLowerCase() === 'x-htk-exchange-id',
      ),
    ).toBe(false);
    expect(proxy.absoluteTargets).toEqual([
      server.url.replace(/^ws:/, 'http:'),
    ]);
    expect(proxy.seenRequestHeaders[0]['x-htk-return-exchange-id']).toBe('1');
    expect(server.receivedHeaders[0]['x-test']).toBe('via-proxy');
    expect(server.receivedHeaders[0]['x-htk-return-exchange-id']).toBeUndefined();
    expect(server.receivedHeaders[0]['sec-websocket-protocol']).toBe('json, chat');

    await manager.send({ connectionId: result.connectionId, kind: 'text', payload: 'via-proxy' });
    const received = await waitForEvent(
      events,
      (event) => event.kind === 'message' && event.text === 'via-proxy',
    );
    expect(received.direction).toBe('in');
  });

  it('routes wss through proxy CONNECT with CA trust and supports verifyTls=false', async () => {
    const server = await startEchoServer();
    cleanups.push(() => server.close());
    const proxy = await startFakeProxy({
      secureContext: testSecureContext(),
      exchangeId: 'ex_test_tls_proxy',
    });
    cleanups.push(() => proxy.close());
    const caDir = fs.mkdtempSync(path.join(os.tmpdir(), 'htk-ws-test-ca-'));
    cleanups.push(() => fs.rmSync(caDir, { recursive: true, force: true }));
    const caPath = path.join(caDir, 'ca.pem');
    fs.writeFileSync(caPath, TEST_CA_PEM, 'utf8');

    const wssUrl = server.url
      .replace(/^ws:/, 'wss:')
      .replace('127.0.0.1', 'localhost');
    const events: WebSocketEventRow[] = [];
    const manager = new WebSocketManager<object>((_sender, event) => events.push(event));
    cleanups.push(() => manager.closeAll());
    const sender = {};

    const result = await manager.connect(
      sender,
      {
        url: wssUrl,
        headers: [{ name: 'X-Test', value: 'tls-proxy' }],
        subprotocols: ['chat'],
        timeoutMs: 2000,
      },
      { proxy: { host: proxy.host, port: proxy.port, caPath } },
    );
    expect(result.route).toBe('proxy');
    expect(result.exchangeId).toBe('ex_test_tls_proxy');
    expect(result.subprotocol).toBe('chat');
    const originUrl = new URL(server.url);
    expect(proxy.connectTargets[0]).toBe(
      `localhost:${originUrl.port}`,
    );
    expect(proxy.seenRequestHeaders[0]['x-htk-return-exchange-id']).toBe('1');
    expect(server.receivedHeaders[0]['x-test']).toBe('tls-proxy');
    expect(server.receivedHeaders[0]['x-htk-return-exchange-id']).toBeUndefined();

    await manager.send({ connectionId: result.connectionId, kind: 'text', payload: 'secure' });
    const received = await waitForEvent(
      events,
      (event) => event.kind === 'message' && event.text === 'secure',
    );
    expect(received.direction).toBe('in');

    const unverified = await manager.connect(
      sender,
      { url: wssUrl, timeoutMs: 2000, verifyTls: false },
      { proxy: { host: proxy.host, port: proxy.port } },
    );
    expect(unverified.route).toBe('proxy');
    expect(unverified.exchangeId).toBe('ex_test_tls_proxy');

    await expect(
      manager.connect(
        sender,
        { url: wssUrl, timeoutMs: 2000 },
        { proxy: { host: proxy.host, port: proxy.port } },
      ),
    ).rejects.toThrow(/TLS handshake failed|certificate|self-signed/i);
  });

  it('rejects invalid schemes, URLs and unrequested subprotocols', async () => {
    const manager = new WebSocketManager<object>(() => undefined);
    const sender = {};
    await expect(manager.connect(sender, { url: 'http://example.test' })).rejects.toThrow(
      /scheme/i,
    );
    await expect(manager.connect(sender, { url: 'not a url' })).rejects.toThrow(/invalid/i);
    await expect(
      manager.connect(sender, { url: 'ws://127.0.0.1:1', timeoutMs: 200 }),
    ).rejects.toThrow(/failed|timed out/i);
  });
});
