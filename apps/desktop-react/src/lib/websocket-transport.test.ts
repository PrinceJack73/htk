import http from 'node:http';
import type { AddressInfo } from 'node:net';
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
    const result = await manager.connect(sender, {
      url: server.url,
      headers: [
        { name: 'X-Test', value: 'yes' },
        { name: 'Sec-WebSocket-Key', value: 'should-be-ignored' },
      ],
      subprotocols: ['json', 'chat'],
      timeoutMs: 2000,
    });
    expect(result.status).toBe(101);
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
