import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { SocketIoEventRow } from '@shared/contract';
import {
  WS_OPCODE_CLOSE,
  WS_OPCODE_TEXT,
  WsMessageAssembler,
  concatBytes,
  decodeWsFrames,
  encodeWsFrame,
} from '@shared/ws-protocol';
import {
  encodeSocketIoAck,
  encodeSocketIoEvent,
  parseSocketIoPacket,
} from '@shared/socketio-protocol';
import { websocketAcceptKey } from '../../electron/websocket';
import { SocketIoManager } from '../../electron/socketio';

interface MockSocketIoServer {
  url: string;
  receivedHeaders: http.IncomingHttpHeaders[];
  receivedUrls: string[];
  receivedPackets: string[];
  connectPackets: string[];
  eventPackets: ReturnType<typeof parseSocketIoPacket>[];
  ackPackets: ReturnType<typeof parseSocketIoPacket>[];
  pingPackets: number;
  pongPackets: number;
  disconnectPackets: string[];
  sendRaw(text: string): void;
  sendEvent(namespace: string, event: string, args: unknown[], ackId?: number): void;
  sendPing(): void;
  close(): Promise<void>;
}

interface ServerOptions {
  refuseConnect?: boolean;
  rejectNamespaces?: string[];
  silentOpen?: boolean;
  pingInterval?: number;
}

async function startMockSocketIoServer(
  options: ServerOptions = {},
): Promise<MockSocketIoServer> {
  const sockets = new Set<Duplex>();
  const receivedHeaders: http.IncomingHttpHeaders[] = [];
  const receivedUrls: string[] = [];
  const receivedPackets: string[] = [];
  const connectPackets: string[] = [];
  const eventPackets: ReturnType<typeof parseSocketIoPacket>[] = [];
  const ackPackets: ReturnType<typeof parseSocketIoPacket>[] = [];
  const disconnectPackets: string[] = [];
  let pingPackets = 0;
  let pongPackets = 0;

  const sendFrame = (socket: Duplex, text: string) => {
    if (socket.destroyed) return;
    socket.write(
      Buffer.from(
        encodeWsFrame({
          opcode: WS_OPCODE_TEXT,
          payload: Buffer.from(text, 'utf8'),
        }),
      ),
    );
  };

  const sendRawToAll = (text: string) => {
    for (const socket of sockets) sendFrame(socket, text);
  };

  const server = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end('not a socket.io endpoint');
  });
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    receivedHeaders.push(req.headers);
    receivedUrls.push(req.url ?? '');
    const key = String(req.headers['sec-websocket-key'] ?? '');
    const lines = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${websocketAcceptKey(key)}`,
      'X-Sio-Test: yes',
    ];
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (!options.silentOpen) {
      const pingInterval = options.pingInterval ?? 25000;
      sendFrame(
        socket,
        `0${JSON.stringify({
          sid: 'engine-1',
          upgrades: ['websocket'],
          pingInterval,
          pingTimeout: 20000,
          maxPayload: 1000000,
        })}`,
      );
    }

    let buffer: Uint8Array = new Uint8Array();
    const assembler = new WsMessageAssembler(1024 * 1024);
    const handleText = (text: string) => {
      receivedPackets.push(text);
      if (text === '0' || text === '') return;
      const engineType = text.charCodeAt(0) - 48;
      if (engineType === 2) {
        pingPackets += 1;
        sendFrame(socket, '3');
        return;
      }
      if (engineType === 3) {
        pongPackets += 1;
        return;
      }
      if (engineType !== 4) return;
      const packet = parseSocketIoPacket(text);
      if (packet.kind === 'connect') {
        connectPackets.push(text);
        if (options.refuseConnect && packet.namespace === '/') {
          sendFrame(socket, `44${packet.namespace === '/' ? '' : `${packet.namespace},`}{"message":"connect refused by test"}`);
          return;
        }
        if (options.rejectNamespaces?.includes(packet.namespace)) {
          sendFrame(
            socket,
            `44${packet.namespace === '/' ? '' : `${packet.namespace},`}${JSON.stringify({ message: 'namespace rejected' })}`,
          );
          return;
        }
        if (packet.namespace === '/') {
          sendFrame(socket, '40{"sid":"sio-root"}');
        } else {
          sendFrame(socket, `40${packet.namespace},{"sid":"sio-${packet.namespace.slice(1)}"}`);
        }
        return;
      }
      if (packet.kind === 'event') {
        eventPackets.push(packet);
        if (packet.ackId != null) {
          sendFrame(
            socket,
            encodeSocketIoAck(packet.namespace, packet.ackId, [`ack:${packet.event}`]),
          );
        }
        if (packet.event === 'echo') {
          sendFrame(
            socket,
            encodeSocketIoEvent(packet.namespace, 'echoed', packet.args),
          );
        }
        return;
      }
      if (packet.kind === 'ack') {
        ackPackets.push(packet);
        return;
      }
      if (packet.kind === 'disconnect') {
        disconnectPackets.push(text);
      }
    };

    socket.on('data', (chunk: Buffer) => {
      buffer = concatBytes(
        buffer,
        new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
      );
      let decoded;
      try {
        decoded = decodeWsFrames(buffer);
      } catch {
        socket.destroy();
        return;
      }
      buffer = decoded.remainder;
      for (const frame of decoded.frames) {
        let messages;
        try {
          messages = assembler.push(frame);
        } catch {
          socket.destroy();
          return;
        }
        for (const message of messages) {
          if (message.opcode === WS_OPCODE_TEXT) {
            handleText(Buffer.from(message.payload).toString('utf8'));
          } else if (message.opcode === WS_OPCODE_CLOSE) {
            try {
              socket.write(
                Buffer.from(
                  encodeWsFrame({
                    opcode: WS_OPCODE_CLOSE,
                    payload: message.payload,
                  }),
                ),
              );
            } catch {
              // Ignore.
            }
            socket.end();
          }
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    receivedHeaders,
    receivedUrls,
    receivedPackets,
    connectPackets,
    eventPackets,
    ackPackets,
    get pingPackets() {
      return pingPackets;
    },
    get pongPackets() {
      return pongPackets;
    },
    disconnectPackets,
    sendRaw: sendRawToAll,
    sendEvent(namespace, event, args, ackId) {
      sendRawToAll(encodeSocketIoEvent(namespace, event, args, ackId));
    },
    sendPing() {
      sendRawToAll('2');
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function waitForEvent(
  events: SocketIoEventRow[],
  predicate: (event: SocketIoEventRow) => boolean,
  timeoutMs = 2500,
): Promise<SocketIoEventRow> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const match = events.find(predicate);
      if (match) {
        clearInterval(timer);
        resolve(match);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('Timed out waiting for Socket.IO event'));
      }
    }, 5);
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 2500): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('SocketIoManager transport', () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  it('performs the Engine.IO/Socket.IO handshake, namespaces, events, acks and ping/pong', async () => {
    const server = await startMockSocketIoServer();
    cleanups.push(() => server.close());
    const events: SocketIoEventRow[] = [];
    const manager = new SocketIoManager<object>((_sender, event) => events.push(event));
    cleanups.push(() => manager.closeAll());
    const sender = {};

    const result = await manager.connect(sender, {
      url: server.url,
      headers: [{ name: 'X-Test', value: 'yes' }],
      namespaces: ['/', '/chat'],
      auth: '{"token":"abc"}',
      version: 'v4',
      timeoutMs: 2500,
    });
    expect(result).toMatchObject({
      version: 'v4',
      engineVersion: 4,
      sid: 'engine-1',
      namespaces: ['/', '/chat'],
      pingInterval: 25000,
      pingTimeout: 20000,
      maxPayload: 1000000,
    });
    expect(result.url).toContain('EIO=4');
    expect(result.url).toContain('transport=websocket');
    expect(result.responseHeaders).toContainEqual({ name: 'x-sio-test', value: 'yes' });
    expect(server.receivedHeaders[0]['x-test']).toBe('yes');
    expect(server.receivedUrls[0]).toContain('/socket.io/?EIO=4&transport=websocket');

    await waitFor(() => server.connectPackets.includes('40/chat,{"token":"abc"}'));
    expect(server.connectPackets).toContain('40{"token":"abc"}');
    await waitForEvent(
      events,
      (event) =>
        event.kind === 'connect' && event.namespace === '/chat' && event.direction === 'in',
    );

    await manager.emit({
      connectionId: result.connectionId,
      namespace: '/',
      event: 'hello',
      argsJson: '["world",{"n":1}]',
      ack: true,
    });
    const sent = await waitForEvent(
      events,
      (event) => event.kind === 'event' && event.direction === 'out' && event.event === 'hello',
    );
    expect(sent).toMatchObject({
      namespace: '/',
      argsJson: '["world",{"n":1}]',
    });
    expect(sent.ackId).toBeGreaterThan(0);
    const ack = await waitForEvent(
      events,
      (event) =>
        event.kind === 'ack' && event.direction === 'in' && event.ackId === sent.ackId,
    );
    expect(ack.argsJson).toBe('["ack:hello"]');

    await manager.emit({
      connectionId: result.connectionId,
      namespace: '/chat',
      event: 'chatEvent',
      argsJson: '["x"]',
      ack: false,
    });
    await waitFor(
      () =>
        server.eventPackets.some(
          (packet) =>
            packet.kind === 'event' &&
            packet.namespace === '/chat' &&
            packet.event === 'chatEvent',
        ),
    );

    server.sendEvent('/', 'message', ['from-server'], 5);
    const incoming = await waitForEvent(
      events,
      (event) =>
        event.kind === 'event' &&
        event.direction === 'in' &&
        event.event === 'message',
    );
    expect(incoming).toMatchObject({ namespace: '/', argsJson: '["from-server"]', ackId: 5 });
    await manager.ack({
      connectionId: result.connectionId,
      namespace: '/',
      ackId: 5,
      argsJson: '["got it"]',
    });
    await waitFor(() =>
      server.ackPackets.some(
        (packet) =>
          packet.kind === 'ack' && packet.namespace === '/' && packet.ackId === 5,
      ),
    );
    await waitForEvent(
      events,
      (event) => event.kind === 'ack' && event.direction === 'out' && event.ackId === 5,
    );

    server.sendPing();
    await waitForEvent(
      events,
      (event) => event.kind === 'ping' && event.direction === 'in',
    );
    await waitForEvent(
      events,
      (event) => event.kind === 'pong' && event.direction === 'out',
    );
    await waitFor(() => server.pongPackets >= 1);

    manager.close(result.connectionId);
    const close = await waitForEvent(events, (event) => event.kind === 'close');
    expect(close.reason).toBe('Client closed');
    await waitFor(() => server.disconnectPackets.includes('41'));
    expect(server.disconnectPackets).toContain('41/chat,');
    await expect(
      manager.emit({
        connectionId: result.connectionId,
        event: 'late',
        argsJson: '[]',
      }),
    ).rejects.toThrow(/not open/i);
  });

  it('sends client pings for Socket.IO v2 / Engine.IO 3', async () => {
    const server = await startMockSocketIoServer({ pingInterval: 80 });
    cleanups.push(() => server.close());
    const events: SocketIoEventRow[] = [];
    const manager = new SocketIoManager<object>((_sender, event) => events.push(event));
    cleanups.push(() => manager.closeAll());
    const result = await manager.connect({}, {
      url: server.url,
      version: 'v2',
      timeoutMs: 2500,
    });
    expect(result.engineVersion).toBe(3);
    expect(server.receivedUrls[0]).toContain('EIO=3');
    await waitFor(() => server.pingPackets >= 1);
    await waitForEvent(events, (event) => event.kind === 'ping' && event.direction === 'out');
    await waitForEvent(events, (event) => event.kind === 'pong' && event.direction === 'in');
    manager.close(result.connectionId);
  });

  it('surfaces connect errors, timeouts and validation errors', async () => {
    const server = await startMockSocketIoServer({
      rejectNamespaces: ['/bad'],
    });
    cleanups.push(() => server.close());
    const refusing = await startMockSocketIoServer({ refuseConnect: true });
    cleanups.push(() => refusing.close());
    const silent = await startMockSocketIoServer({ silentOpen: true });
    cleanups.push(() => silent.close());
    const events: SocketIoEventRow[] = [];
    const manager = new SocketIoManager<object>((_sender, event) => events.push(event));
    cleanups.push(() => manager.closeAll());

    await expect(manager.connect({}, { url: 'http://x', auth: '[]' })).rejects.toThrow(
      /object/i,
    );
    await expect(manager.connect({}, { url: 'http://x', auth: '{bad' })).rejects.toThrow(
      /json/i,
    );
    await expect(manager.connect({}, { url: 'mqtt://x' })).rejects.toThrow(/scheme/i);
    await expect(manager.connect({}, { url: 'not a url' })).rejects.toThrow(/invalid/i);
    await expect(manager.connect({}, { url: 'http://127.0.0.1:1', timeoutMs: 200 })).rejects.toThrow(
      /failed|timed out/i,
    );

    await expect(
      manager.connect({}, {
        url: server.url,
        namespaces: ['/bad'],
        timeoutMs: 1500,
      }),
    ).rejects.toThrow(/namespace rejected/i);

    await expect(
      manager.connect({}, {
        url: refusing.url,
        timeoutMs: 1500,
      }),
    ).rejects.toThrow(/connect refused by test/i);

    await expect(
      manager.connect({}, {
        url: silent.url,
        timeoutMs: 150,
      }),
    ).rejects.toThrow(/timed out/i);

    const ok = await manager.connect({}, { url: server.url, timeoutMs: 2000 });
    await waitFor(() => server.connectPackets.length > 0);
    // The second connection uses the same mock server; /bad rejection above used a separate namespace.
    await expect(
      manager.emit({
        connectionId: ok.connectionId,
        event: '',
        argsJson: '[]',
      }),
    ).rejects.toThrow(/event name/i);
    await expect(
      manager.emit({
        connectionId: ok.connectionId,
        event: 'x',
        argsJson: '{bad',
      }),
    ).rejects.toThrow(/valid JSON/i);
    await expect(
      manager.emit({
        connectionId: ok.connectionId,
        event: 'x',
        argsJson: '{"not":"array"}',
      }),
    ).rejects.toThrow(/array/i);
    await expect(
      manager.emit({
        connectionId: ok.connectionId,
        namespace: '/missing',
        event: 'x',
        argsJson: '[]',
      }),
    ).rejects.toThrow(/not connected/i);
    await expect(
      manager.ack({
        connectionId: ok.connectionId,
        ackId: -1,
        argsJson: '[]',
      }),
    ).rejects.toThrow(/ack id/i);
    await expect(
      manager.emit({ connectionId: 'missing', event: 'x', argsJson: '[]' }),
    ).rejects.toThrow(/not open/i);
    manager.close(ok.connectionId);
    expect(events.some((event) => event.kind === 'error')).toBe(true);
  });
});
