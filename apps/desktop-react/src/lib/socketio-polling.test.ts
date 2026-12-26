import http from 'node:http';
import net from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  SocketIoConnectParams,
  SocketIoEventRow,
} from '@shared/contract';
import {
  ENGINE_IO_MESSAGE,
  decodeEngineIoPollingPayload,
  encodeEngineIoPollingPayload,
  encodeSocketIoAckPacket,
  encodeSocketIoEventPacket,
  parseSocketIoPacket,
  resolveSocketIoBinaryPlaceholders,
  type EngineIoPayloadPacket,
  type SocketIoVersion,
} from '@shared/socketio-protocol';
import {
  WS_OPCODE_BINARY,
  WS_OPCODE_CLOSE,
  WS_OPCODE_TEXT,
  WsMessageAssembler,
  concatBytes,
  decodeWsFrames,
  encodeWsFrame,
  type RawWsFrame,
} from '@shared/ws-protocol';
import { websocketAcceptKey } from '../../electron/websocket';
import { SocketIoManager, socketIoReconnectDelay } from '../../electron/socketio';
import type { ProxyConnectOptions } from '../../electron/proxy-route';

function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('Timed out waiting for condition'));
      }
    }, 5);
  });
}

function waitForEvent(
  events: SocketIoEventRow[],
  predicate: (event: SocketIoEventRow) => boolean,
  timeoutMs = 4000,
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
        reject(
          new Error(
            `Timed out waiting for Socket.IO event. Seen: ${events.map((event) => `${event.kind}:${event.text ?? event.event ?? event.error ?? ''}`).join(', ')}`,
          ),
        );
      }
    }, 5);
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface PendingBinaryServer {
  kind: 'binary_event' | 'binary_ack';
  namespace: string;
  ackId?: number;
  event?: string;
  args: unknown[];
  attachments: number;
  received: Uint8Array[];
}

interface PollingSession {
  id: string;
  outgoing: EngineIoPayloadPacket[];
  pendingGets: http.ServerResponse[];
  pendingBinary: PendingBinaryServer | null;
}

interface PollingServerOptions {
  version?: SocketIoVersion;
  upgrades?: string[];
  pingInterval?: number;
  ws?: {
    rejectWithoutSid?: boolean;
    rejectAll?: boolean;
    respondProbe?: boolean;
    onAfterUpgrade?: (send: (text: string) => void) => void;
  };
}

class PollingMockServer {
  readonly urls: string[] = [];
  readonly headers: http.IncomingHttpHeaders[] = [];
  readonly connectPackets: ReturnType<typeof parseSocketIoPacket>[] = [];
  readonly eventPackets: ReturnType<typeof parseSocketIoPacket>[] = [];
  readonly ackPackets: ReturnType<typeof parseSocketIoPacket>[] = [];
  readonly disconnectPackets: ReturnType<typeof parseSocketIoPacket>[] = [];
  readonly wsTexts: string[] = [];
  readonly wsBinary: Uint8Array[] = [];
  readonly sessions = new Map<string, PollingSession>();
  private readonly server: http.Server;
  private readonly sockets = new Set<Socket>();
  private readonly wsSockets = new Set<Socket>();
  private readonly wsAssemblers = new Map<Socket, { buffer: Uint8Array; assembler: WsMessageAssembler }>();
  private counter = 0;
  private readonly version: SocketIoVersion;

  constructor(private readonly options: PollingServerOptions = {}) {
    this.version = options.version ?? 'v4';
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((error) => {
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end(String(error));
      });
    });
    this.server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
    });
    this.server.on('upgrade', (req, socket) => {
      this.handleUpgrade(req, socket as unknown as Socket);
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const address = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${address.port}`;
  }

  private engineVersion(): number {
    return this.version === 'v2' ? 3 : 4;
  }

  private sendTextPacket(session: PollingSession, text: string): void {
    this.pushPackets(session, [{ kind: 'text', text }]);
  }

  private pushPackets(session: PollingSession, packets: EngineIoPayloadPacket[]): void {
    session.outgoing.push(...packets);
    this.flush(session);
  }

  private flush(session: PollingSession): void {
    while (session.pendingGets.length > 0 && session.outgoing.length > 0) {
      const response = session.pendingGets.shift()!;
      const packets = session.outgoing.splice(0);
      const body = encodeEngineIoPollingPayload(packets, this.version);
      try {
        response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end(body);
      } catch {
        // Client aborted while responding.
      }
    }
  }

  private respondPayload(response: http.ServerResponse, packets: EngineIoPayloadPacket[]): void {
    const body = encodeEngineIoPollingPayload(packets, this.version);
    response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end(body);
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    this.urls.push(req.url ?? '');
    this.headers.push(req.headers);
    const sid = url.searchParams.get('sid');
    if (req.method === 'GET') {
      if (!sid) {
        const id = `poll-${++this.counter}`;
        const session: PollingSession = {
          id,
          outgoing: [],
          pendingGets: [],
          pendingBinary: null,
        };
        this.sessions.set(id, session);
        const open = `0${JSON.stringify({
          sid: id,
          upgrades: this.options.upgrades ?? [],
          pingInterval: this.options.pingInterval ?? 25000,
          pingTimeout: 20000,
          maxPayload: 1000000,
        })}`;
        this.respondPayload(res, [{ kind: 'text', text: open }]);
        return;
      }
      const session = this.sessions.get(sid);
      if (!session) {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('unknown sid');
        return;
      }
      if (session.outgoing.length > 0) {
        this.respondPayload(res, session.outgoing.splice(0));
        return;
      }
      session.pendingGets.push(res);
      req.on('close', () => {
        session.pendingGets = session.pendingGets.filter((entry) => entry !== res);
      });
      return;
    }
    if (req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks);
      const session = sid ? this.sessions.get(sid) : undefined;
      if (!session) {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('unknown sid');
        return;
      }
      const packets = decodeEngineIoPollingPayload(
        new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
        req.headers['content-type'],
        this.version,
      );
      for (const packet of packets) {
        if (packet.kind === 'text') {
          this.handleEngineText(session, packet.text);
        } else {
          this.handleBinaryAttachment(session, packet.data);
        }
      }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('ok');
      return;
    }
    res.writeHead(405, { 'Content-Type': 'text/plain' });
    res.end('method not allowed');
  }

  private handleEngineText(session: PollingSession, text: string): void {
    if (!text) return;
    const engineType = text.charCodeAt(0) - 48;
    if (engineType === 2) {
      this.sendTextPacket(session, '3');
      return;
    }
    if (engineType !== ENGINE_IO_MESSAGE) return;
    const packet = parseSocketIoPacket(text);
    if (packet.kind === 'engine') return;
    if (packet.kind === 'binary_event' || packet.kind === 'binary_ack') {
      session.pendingBinary = {
        kind: packet.kind,
        namespace: packet.namespace,
        ackId: packet.ackId,
        event: packet.kind === 'binary_event' ? packet.event : undefined,
        args: packet.args ?? [],
        attachments: packet.attachments ?? 0,
        received: [],
      };
      return;
    }
    this.handleSocketPacket(session, packet);
  }

  private handleBinaryAttachment(session: PollingSession, data: Uint8Array): void {
    const pending = session.pendingBinary;
    if (!pending) return;
    pending.received.push(data);
    if (pending.received.length < pending.attachments) return;
    const resolved = resolveSocketIoBinaryPlaceholders(pending.args, pending.received);
    const args = Array.isArray(resolved) ? resolved : pending.args;
    session.pendingBinary = null;
    if (pending.kind === 'binary_event') {
      this.handleSocketPacket(session, {
        kind: 'event',
        namespace: pending.namespace,
        event: pending.event ?? '',
        args,
        ...(pending.ackId != null ? { ackId: pending.ackId } : {}),
      });
    } else {
      this.handleSocketPacket(session, {
        kind: 'ack',
        namespace: pending.namespace,
        ackId: pending.ackId ?? 0,
        args,
      });
    }
  }

  private handleSocketPacket(
    session: PollingSession,
    packet: Exclude<ReturnType<typeof parseSocketIoPacket>, { kind: 'engine' | 'binary_event' | 'binary_ack' }>,
  ): void {
    if (packet.kind === 'connect') {
      this.connectPackets.push(packet);
      const prefix = packet.namespace === '/' ? '' : `${packet.namespace},`;
      this.sendTextPacket(session, `40${prefix}${JSON.stringify({ sid: `sio-${packet.namespace.slice(1) || 'root'}` })}`);
      return;
    }
    if (packet.kind === 'event') {
      this.eventPackets.push(packet);
      if (packet.ackId != null) {
        const args: unknown[] = [`ack:${packet.event}`];
        for (const arg of packet.args) {
          if (arg instanceof Uint8Array) args.push(arg);
        }
        const encoded = encodeSocketIoAckPacket(packet.namespace, packet.ackId, args);
        this.pushPackets(session, [
          { kind: 'text', text: encoded.text },
          ...encoded.attachments.map((data) => ({ kind: 'binary' as const, data })),
        ]);
      }
      if (packet.event === 'echo') {
        const encoded = encodeSocketIoEventPacket(packet.namespace, 'echoed', packet.args);
        this.pushPackets(session, [
          { kind: 'text', text: encoded.text },
          ...encoded.attachments.map((data) => ({ kind: 'binary' as const, data })),
        ]);
      }
      return;
    }
    if (packet.kind === 'ack') {
      this.ackPackets.push(packet);
      return;
    }
    if (packet.kind === 'disconnect') {
      this.disconnectPackets.push(packet);
    }
  }

  sendEvent(namespace: string, event: string, args: unknown[], ackId?: number): void {
    const encoded = encodeSocketIoEventPacket(namespace, event, args, ackId);
    for (const session of this.sessions.values()) {
      this.pushPackets(session, [
        { kind: 'text', text: encoded.text },
        ...encoded.attachments.map((data) => ({ kind: 'binary' as const, data })),
      ]);
    }
  }

  sendAck(namespace: string, ackId: number, args: unknown[]): void {
    const encoded = encodeSocketIoAckPacket(namespace, ackId, args);
    for (const session of this.sessions.values()) {
      this.pushPackets(session, [
        { kind: 'text', text: encoded.text },
        ...encoded.attachments.map((data) => ({ kind: 'binary' as const, data })),
      ]);
    }
  }

  sendWsText(text: string): void {
    for (const socket of this.wsSockets) this.writeWsFrame(socket, WS_OPCODE_TEXT, Buffer.from(text, 'utf8'));
  }

  private writeWsFrame(socket: Socket, opcode: number, payload: Uint8Array): void {
    if (socket.destroyed) return;
    socket.write(
      Buffer.from(
        encodeWsFrame({
          opcode,
          payload,
        }),
      ),
    );
  }

  private handleUpgrade(req: http.IncomingMessage, socket: Socket): void {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const sid = url.searchParams.get('sid');
    const wsOptions = this.options.ws;
    if (
      !wsOptions ||
      wsOptions.rejectAll ||
      (wsOptions.rejectWithoutSid && !sid)
    ) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.end();
      return;
    }
    const key = String(req.headers['sec-websocket-key'] ?? '');
    const lines = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${websocketAcceptKey(key)}`,
      'X-Sio-Upgrade: yes',
    ];
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    socket.setNoDelay?.(true);
    this.wsSockets.add(socket);
    const state: { buffer: Uint8Array; assembler: WsMessageAssembler } = {
      buffer: new Uint8Array(),
      assembler: new WsMessageAssembler(1024 * 1024),
    };
    this.wsAssemblers.set(socket, state);
    socket.on('close', () => {
      this.wsSockets.delete(socket);
      this.wsAssemblers.delete(socket);
    });
    socket.on('error', () => undefined);
    socket.on('data', (chunk: Buffer) => {
      state.buffer = concatBytes(
        state.buffer,
        new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
      );
      let decoded;
      try {
        decoded = decodeWsFrames(state.buffer);
      } catch {
        socket.destroy();
        return;
      }
      state.buffer = decoded.remainder;
      for (const frame of decoded.frames) {
        let messages;
        try {
          messages = state.assembler.push(frame);
        } catch {
          socket.destroy();
          return;
        }
        for (const message of messages) {
          if (message.opcode === WS_OPCODE_TEXT) {
            const text = Buffer.from(message.payload).toString('utf8');
            this.wsTexts.push(text);
            if (text === '2probe' && wsOptions.respondProbe !== false) {
              this.writeWsFrame(socket, WS_OPCODE_TEXT, Buffer.from('3probe'));
            } else if (text === '5') {
              if (wsOptions.onAfterUpgrade) {
                wsOptions.onAfterUpgrade((out) =>
                  this.writeWsFrame(socket, WS_OPCODE_TEXT, Buffer.from(out, 'utf8')),
                );
              }
            }
          } else if (message.opcode === WS_OPCODE_BINARY) {
            let data = message.payload;
            if (this.version === 'v2') {
              if (data.length > 0 && data[0] === ENGINE_IO_MESSAGE) data = data.slice(1);
            }
            this.wsBinary.push(data);
          } else if (message.opcode === WS_OPCODE_CLOSE) {
            try {
              this.writeWsFrame(socket, WS_OPCODE_CLOSE, message.payload);
            } catch {
              // Ignore.
            }
            socket.end();
          }
        }
      }
    });
  }

  async close(): Promise<void> {
    for (const session of this.sessions.values()) {
      for (const res of session.pendingGets) {
        try {
          res.end();
        } catch {
          // Ignore.
        }
      }
      session.pendingGets = [];
    }
    for (const socket of this.sockets) socket.destroy();
    for (const socket of this.wsSockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

interface WsConnectionState {
  index: number;
  socket: Socket;
  buffer: Uint8Array;
  assembler: WsMessageAssembler;
  pendingBinary: PendingBinaryServer | null;
  closed: boolean;
}

interface WsServerOptions {
  version?: SocketIoVersion;
  dropFirstAfterConnect?: boolean;
  rejectAfterFirst?: boolean;
}

class WsMockServer {
  readonly connectionUrls: string[] = [];
  readonly connectionHeaders: http.IncomingHttpHeaders[] = [];
  readonly connections: WsConnectionState[] = [];
  readonly eventPackets: ReturnType<typeof parseSocketIoPacket>[] = [];
  readonly ackPackets: ReturnType<typeof parseSocketIoPacket>[] = [];
  readonly connectPackets: ReturnType<typeof parseSocketIoPacket>[] = [];
  private readonly server: http.Server;
  private readonly sockets = new Set<Socket>();
  private accepted = 0;
  private readonly version: SocketIoVersion;

  constructor(private readonly options: WsServerOptions = {}) {
    this.version = options.version ?? 'v4';
    this.server = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end('not found');
    });
    this.server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
    });
    this.server.on('upgrade', (req, socket) =>
      this.accept(req, socket as unknown as Socket),
    );
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const address = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${address.port}`;
  }

  private writeFrame(socket: Socket, opcode: number, payload: Uint8Array): void {
    if (socket.destroyed) return;
    try {
      socket.write(Buffer.from(encodeWsFrame({ opcode, payload })));
    } catch {
      // Ignore.
    }
  }

  private sendText(conn: WsConnectionState, text: string): void {
    this.writeFrame(conn.socket, WS_OPCODE_TEXT, Buffer.from(text, 'utf8'));
  }

  private accept(req: http.IncomingMessage, socket: Socket): void {
    this.connectionUrls.push(req.url ?? '');
    this.connectionHeaders.push(req.headers);
    this.accepted += 1;
    if (
      this.options.rejectAfterFirst &&
      this.accepted > 1
    ) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.end();
      return;
    }
    const key = String(req.headers['sec-websocket-key'] ?? '');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${websocketAcceptKey(key)}`,
        'X-Sio-Test: yes',
      ].join('\r\n') + '\r\n\r\n',
    );
    socket.setNoDelay?.(true);
    const conn: WsConnectionState = {
      index: this.accepted,
      socket,
      buffer: new Uint8Array(),
      assembler: new WsMessageAssembler(1024 * 1024),
      pendingBinary: null,
      closed: false,
    };
    this.connections.push(conn);
    const pingInterval = 25000;
    this.sendText(
      conn,
      `0${JSON.stringify({
        sid: `engine-ws-${conn.index}`,
        upgrades: ['websocket'],
        pingInterval,
        pingTimeout: 20000,
        maxPayload: 1000000,
      })}`,
    );
    socket.on('close', () => {
      conn.closed = true;
    });
    socket.on('error', () => undefined);
    socket.on('data', (chunk: Buffer) => this.onData(conn, chunk));
  }

  private onData(conn: WsConnectionState, chunk: Buffer): void {
    conn.buffer = concatBytes(
      conn.buffer,
      new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
    );
    let decoded;
    try {
      decoded = decodeWsFrames(conn.buffer);
    } catch {
      conn.socket.destroy();
      return;
    }
    conn.buffer = decoded.remainder;
    for (const frame of decoded.frames) {
      let messages;
      try {
        messages = conn.assembler.push(frame);
      } catch {
        conn.socket.destroy();
        return;
      }
      for (const message of messages) {
        if (message.opcode === WS_OPCODE_TEXT) {
          this.onText(conn, Buffer.from(message.payload).toString('utf8'));
        } else if (message.opcode === WS_OPCODE_BINARY) {
          let data = message.payload;
          if (this.version === 'v2') {
            if (data.length > 0 && data[0] === ENGINE_IO_MESSAGE) data = data.slice(1);
          }
          this.onBinary(conn, data);
        } else if (message.opcode === WS_OPCODE_CLOSE) {
          try {
            this.writeFrame(conn.socket, WS_OPCODE_CLOSE, message.payload);
          } catch {
            // Ignore.
          }
          conn.socket.end();
        }
      }
    }
  }

  private onText(conn: WsConnectionState, text: string): void {
    if (!text) return;
    const engineType = text.charCodeAt(0) - 48;
    if (engineType === 2) {
      this.sendText(conn, '3');
      return;
    }
    if (engineType !== ENGINE_IO_MESSAGE) return;
    const packet = parseSocketIoPacket(text);
    if (packet.kind === 'engine') return;
    if (packet.kind === 'binary_event' || packet.kind === 'binary_ack') {
      conn.pendingBinary = {
        kind: packet.kind,
        namespace: packet.namespace,
        ackId: packet.ackId,
        event: packet.kind === 'binary_event' ? packet.event : undefined,
        args: packet.args ?? [],
        attachments: packet.attachments ?? 0,
        received: [],
      };
      return;
    }
    this.handlePacket(conn, packet);
  }

  private onBinary(conn: WsConnectionState, data: Uint8Array): void {
    const pending = conn.pendingBinary;
    if (!pending) return;
    pending.received.push(data);
    if (pending.received.length < pending.attachments) return;
    const resolved = resolveSocketIoBinaryPlaceholders(pending.args, pending.received);
    const args = Array.isArray(resolved) ? resolved : pending.args;
    conn.pendingBinary = null;
    if (pending.kind === 'binary_event') {
      this.handlePacket(conn, {
        kind: 'event',
        namespace: pending.namespace,
        event: pending.event ?? '',
        args,
        ...(pending.ackId != null ? { ackId: pending.ackId } : {}),
      });
    } else {
      this.handlePacket(conn, {
        kind: 'ack',
        namespace: pending.namespace,
        ackId: pending.ackId ?? 0,
        args,
      });
    }
  }

  private handlePacket(
    conn: WsConnectionState,
    packet: Exclude<ReturnType<typeof parseSocketIoPacket>, { kind: 'engine' | 'binary_event' | 'binary_ack' }>,
  ): void {
    if (packet.kind === 'connect') {
      this.connectPackets.push(packet);
      const prefix = packet.namespace === '/' ? '' : `${packet.namespace},`;
      this.sendText(conn, `40${prefix}${JSON.stringify({ sid: `sio-${packet.namespace.slice(1) || 'root'}` })}`);
      if (
        this.options.dropFirstAfterConnect &&
        conn.index === 1 &&
        packet.namespace === '/'
      ) {
        setTimeout(() => {
          if (!conn.socket.destroyed) conn.socket.destroy();
        }, 25);
      }
      return;
    }
    if (packet.kind === 'event') {
      this.eventPackets.push(packet);
      if (packet.ackId != null) {
        this.sendText(conn, `43${packet.namespace === '/' ? '' : `${packet.namespace},`}${packet.ackId}${JSON.stringify([`ack:${packet.event}`])}`);
      }
      if (packet.event === 'echo') {
        const encoded = encodeSocketIoEventPacket(packet.namespace, 'echoed', packet.args);
        this.sendText(conn, encoded.text);
        for (const attachment of encoded.attachments) {
          this.writeFrame(conn.socket, WS_OPCODE_BINARY, attachment);
        }
      }
      return;
    }
    if (packet.kind === 'ack') {
      this.ackPackets.push(packet);
    }
  }

  sendTextToConnection(conn: WsConnectionState, text: string): void {
    this.sendText(conn, text);
  }

  sendBinaryEvent(
    conn: WsConnectionState,
    namespace: string,
    event: string,
    args: unknown[],
    ackId?: number,
  ): void {
    const encoded = encodeSocketIoEventPacket(namespace, event, args, ackId);
    this.sendText(conn, encoded.text);
    for (const attachment of encoded.attachments) {
      let payload = attachment;
      if (this.version === 'v2') {
        const prefixed = new Uint8Array(attachment.length + 1);
        prefixed[0] = ENGINE_IO_MESSAGE;
        prefixed.set(attachment, 1);
        payload = prefixed;
      }
      this.writeFrame(conn.socket, WS_OPCODE_BINARY, payload);
    }
  }

  sendBinaryAck(
    conn: WsConnectionState,
    namespace: string,
    ackId: number,
    args: unknown[],
  ): void {
    const encoded = encodeSocketIoAckPacket(namespace, ackId, args);
    this.sendText(conn, encoded.text);
    for (const attachment of encoded.attachments) {
      let payload = attachment;
      if (this.version === 'v2') {
        const prefixed = new Uint8Array(attachment.length + 1);
        prefixed[0] = ENGINE_IO_MESSAGE;
        prefixed.set(attachment, 1);
        payload = prefixed;
      }
      this.writeFrame(conn.socket, WS_OPCODE_BINARY, payload);
    }
  }

  closeAllConnections(): void {
    for (const conn of this.connections) {
      if (!conn.socket.destroyed) conn.socket.destroy();
    }
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

interface ProxyHarnessOptions {
  onRequest?: (url: string, method: string) => void;
}

class LocalProxyHarness {
  readonly requests: { method: string; target: string; marker: boolean }[] = [];
  readonly exchangeIds: string[] = [];
  private readonly server: net.Server;
  private readonly sockets = new Set<Socket>();
  private counter = 0;

  constructor(private readonly options: ProxyHarnessOptions = {}) {
    this.server = net.createServer((socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      socket.on('error', () => undefined);
      this.handleClient(socket).catch(() => {
        try {
          socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        } catch {
          // Ignore.
        }
      });
    });
  }

  async start(): Promise<{ host: string; port: number }> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const address = this.server.address() as AddressInfo;
    return { host: '127.0.0.1', port: address.port };
  }

  private parseHead(buffer: Buffer): { text: string; rest: Buffer } | null {
    const index = buffer.indexOf('\r\n\r\n');
    if (index < 0) return null;
    return {
      text: buffer.subarray(0, index).toString('utf8'),
      rest: buffer.subarray(index + 4),
    };
  }

  private async readHead(socket: Socket): Promise<{ text: string; rest: Buffer }> {
    return new Promise((resolve, reject) => {
      let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      const cleanup = () => {
        socket.off('data', onData);
        socket.off('error', onError);
        socket.off('close', onClose);
      };
      const onData = (chunk: Buffer) => {
        buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
        const parsed = this.parseHead(buffer);
        if (parsed) {
          cleanup();
          socket.pause();
          resolve(parsed);
        }
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onClose = () => {
        cleanup();
        reject(new Error('proxy client closed'));
      };
      socket.on('data', onData);
      socket.once('error', onError);
      socket.once('close', onClose);
    });
  }

  private async handleClient(client: Socket): Promise<void> {
    let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    const parsed = await new Promise<{ text: string; rest: Buffer }>((resolve, reject) => {
      const onData = (chunk: Buffer) => {
        buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
        const head = this.parseHead(buffer);
        if (head) {
          client.off('data', onData);
          client.pause();
          resolve(head);
        }
      };
      client.on('data', onData);
      client.once('error', reject);
      client.once('close', () => reject(new Error('proxy client closed early')));
    });
    const lines = parsed.text.split('\r\n');
    const [method, target] = (lines[0] ?? '').split(' ');
    let marker = false;
    const headers: string[] = [];
    for (const line of lines.slice(1)) {
      const colon = line.indexOf(':');
      if (colon <= 0) continue;
      const name = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      if (name.toLowerCase() === 'x-htk-return-exchange-id') {
        marker = true;
        continue;
      }
      if (name.toLowerCase() === 'proxy-connection') continue;
      headers.push(`${name}: ${value}`);
    }
    this.requests.push({ method, target, marker });
    this.options.onRequest?.(target, method);
    const isUpgrade = lines.some((line) => /^upgrade:\s*websocket/i.test(line));
    let originUrl: URL;
    let originPath: string;
    if (/^https?:\/\//i.test(target)) {
      originUrl = new URL(target);
      originPath = `${originUrl.pathname}${originUrl.search}`;
    } else {
      const hostHeader = headers
        .find((line) => /^host:/i.test(line))
        ?.split(':')
        .slice(1)
        .join(':')
        .trim();
      if (!hostHeader) throw new Error('missing host header');
      originUrl = new URL(`http://${hostHeader}`);
      originPath = target;
    }
    if (!isUpgrade) {
      headers.push('Connection: close');
    }
    const originHost = originUrl.hostname.replace(/^\[|\]$/g, '');
    const originPort = originUrl.port ? Number(originUrl.port) : 80;
    const origin = net.connect({ host: originHost, port: originPort });
    await new Promise<void>((resolve, reject) => {
      origin.once('connect', () => resolve());
      origin.once('error', reject);
    });
    origin.setNoDelay?.(true);
    const requestHead = `${method} ${originPath} HTTP/1.1\r\n${headers.join('\r\n')}\r\n\r\n`;
    const exchangeId = `ex_proxy_${++this.counter}`;
    this.exchangeIds.push(exchangeId);
    origin.write(Buffer.concat([Buffer.from(requestHead, 'utf8'), parsed.rest]));
    if (parsed.rest.length === 0) {
      // pause client data until after response head processing? forward chunks.
    }
    client.on('data', (chunk: Buffer) => {
      if (!origin.destroyed) origin.write(chunk);
    });
    client.on('close', () => {
      if (!origin.destroyed) origin.destroy();
    });
    const originResponseHead = await this.readHead(origin);
    const responseLines = originResponseHead.text.split('\r\n');
    const injected = [...responseLines];
    injected.push(`X-Htk-Exchange-Id: ${exchangeId}`);
    client.write(
      Buffer.concat([
        Buffer.from(`${injected.join('\r\n')}\r\n\r\n`, 'utf8'),
        originResponseHead.rest,
      ]),
    );
    origin.on('data', (chunk: Buffer) => {
      if (!client.destroyed) client.write(chunk);
    });
    origin.on('close', () => {
      if (!client.destroyed) client.end();
    });
    origin.resume();
    client.resume();
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

function managerFor(events: SocketIoEventRow[]) {
  const manager = new SocketIoManager<object>((_sender, event) => events.push(event));
  return manager;
}

describe('Socket.IO HTTP polling, binary, upgrade, reconnect and proxy routing', () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  it('runs Engine.IO v4 polling handshake, events, acks and binary payloads end-to-end', async () => {
    const server = new PollingMockServer();
    const url = await server.start();
    cleanups.push(() => server.close());
    const events: SocketIoEventRow[] = [];
    const manager = managerFor(events);
    cleanups.push(() => manager.closeAll());
    const result = await manager.connect(
      {},
      {
        url,
        version: 'v4',
        transport: 'polling',
        namespaces: ['/', '/chat'],
        auth: '{"token":"abc"}',
        headers: [{ name: 'X-Test', value: 'poll-yes' }],
        timeoutMs: 2500,
      },
    );
    expect(result).toMatchObject({
      version: 'v4',
      engineVersion: 4,
      transport: 'polling',
      requestedTransport: 'polling',
      sid: 'poll-1',
      maxPayload: 1000000,
      route: 'direct',
    });
    expect(result.url).toContain('transport=polling');
    expect(server.headers[0]?.['x-test']).toBe('poll-yes');
    await waitFor(() => server.connectPackets.some((packet) => packet.kind === 'connect' && packet.namespace === '/chat'));
    await waitForEvent(
      events,
      (event) => event.kind === 'connect' && event.namespace === '/chat' && event.direction === 'in',
    );

    const bytes = new Uint8Array([1, 2, 3, 4]);
    await manager.emit({
      connectionId: result.connectionId,
      namespace: '/',
      event: 'echo',
      argsJson: '["hello",{"n":1}]',
      ack: true,
    });
    const outgoing = await waitForEvent(
      events,
      (event) => event.kind === 'event' && event.direction === 'out' && event.event === 'echo',
    );
    expect(outgoing.ackId).toBeGreaterThan(0);
    const ack = await waitForEvent(
      events,
      (event) => event.kind === 'ack' && event.direction === 'in' && event.ackId === outgoing.ackId,
    );
    expect(ack.argsJson).toBe('["ack:echo"]');
    await waitForEvent(
      events,
      (event) => event.kind === 'event' && event.direction === 'in' && event.event === 'echoed',
    );

    // Binary event outbound: ACK comes back with a binary attachment.
    await manager.emit({
      connectionId: result.connectionId,
      namespace: '/',
      event: 'upload',
      argsJson: '["file",{"n":1}]',
      binaryAttachments: [Buffer.from(bytes).toString('base64')],
      ack: true,
    });
    const binaryOutgoing = await waitForEvent(
      events,
      (event) => event.kind === 'event' && event.direction === 'out' && event.event === 'upload',
    );
    expect(binaryOutgoing.binary).toBe(true);
    expect(binaryOutgoing.attachments).toBe(1);
    expect(binaryOutgoing.argsJson).toContain('"$binary":"AQIDBA=="');
    const binaryAck = await waitForEvent(
      events,
      (event) => event.kind === 'ack' && event.direction === 'in' && event.ackId === binaryOutgoing.ackId,
    );
    expect(binaryAck.binary).toBe(true);
    expect(binaryAck.attachments).toBe(1);
    expect(binaryAck.argsJson).toContain('"$binary":"AQIDBA=="');

    // Binary event inbound with ack id, then manual binary ACK.
    server.sendEvent('/', 'download', [new Uint8Array([9, 8, 7])], 42);
    const incomingBinary = await waitForEvent(
      events,
      (event) => event.kind === 'event' && event.direction === 'in' && event.event === 'download',
    );
    expect(incomingBinary).toMatchObject({
      binary: true,
      attachments: 1,
      ackId: 42,
      argsJson: '[{"$binary":"CQgH"}]',
    });
    await manager.ack({
      connectionId: result.connectionId,
      namespace: '/',
      ackId: 42,
      argsJson: '["done"]',
      binaryAttachments: [Buffer.from([5, 6]).toString('base64')],
    });
    const ackOut = await waitForEvent(
      events,
      (event) => event.kind === 'ack' && event.direction === 'out' && event.ackId === 42,
    );
    expect(ackOut.binary).toBe(true);
    expect(ackOut.attachments).toBe(1);
    await waitFor(() => server.ackPackets.some((packet) => packet.kind === 'ack' && packet.ackId === 42));

    // Placeholder-mode binary args are also accepted.
    await manager.emit({
      connectionId: result.connectionId,
      namespace: '/chat',
      event: 'asset',
      argsJson: '[{"name":"x","data":{"_placeholder":true,"num":0}}]',
      binaryAttachments: [Buffer.from([7]).toString('base64')],
    });
    await waitFor(() =>
      server.eventPackets.some(
        (packet) => packet.kind === 'event' && packet.event === 'asset' && packet.namespace === '/chat',
      ),
    );
    await expect(
      manager.emit({
        connectionId: result.connectionId,
        event: 'bad',
        argsJson: '[{"_placeholder":true,"num":2}]',
        binaryAttachments: [Buffer.from([1]).toString('base64')],
      }),
    ).rejects.toThrow(/no matching attachment/i);
    await expect(
      manager.emit({
        connectionId: result.connectionId,
        event: 'bad',
        argsJson: '[]',
        binaryAttachments: ['not base64!'],
      }),
    ).rejects.toThrow(/base64/i);

    manager.close(result.connectionId);
    const closed = await waitForEvent(events, (event) => event.kind === 'close');
    expect(closed.reason).toBe('Client closed');
    await waitFor(() => server.disconnectPackets.length >= 1);
    await expect(
      manager.emit({ connectionId: result.connectionId, event: 'late', argsJson: '[]' }),
    ).rejects.toThrow(/not open/i);
  });

  it('uses Engine.IO v3 length-prefixed polling payloads for Socket.IO v2', async () => {
    const server = new PollingMockServer({ version: 'v2' });
    const url = await server.start();
    cleanups.push(() => server.close());
    const events: SocketIoEventRow[] = [];
    const manager = managerFor(events);
    cleanups.push(() => manager.closeAll());
    const result = await manager.connect({}, {
      url,
      version: 'v2',
      transport: 'polling',
      timeoutMs: 2500,
    });
    expect(result.engineVersion).toBe(3);
    expect(result.transport).toBe('polling');
    await manager.emit({
      connectionId: result.connectionId,
      event: 'echo',
      argsJson: '["v2"]',
      binaryAttachments: [Buffer.from([1, 2]).toString('base64')],
    });
    const received = await waitForEvent(
      events,
      (event) => event.kind === 'event' && event.direction === 'in' && event.event === 'echoed',
    );
    expect(received.binary).toBe(true);
    expect(received.argsJson).toContain('"$binary":"AQI="');
    manager.close(result.connectionId);
    await waitForEvent(events, (event) => event.kind === 'close');
  });

  it('auto mode falls back to polling and upgrades to WebSocket after a probe/upgrade handshake', async () => {
    const server = new PollingMockServer({
      upgrades: ['websocket'],
      ws: {
        rejectWithoutSid: true,
        respondProbe: true,
        onAfterUpgrade: (send) => {
          setTimeout(() => send('42["after-upgrade",{"ok":true}]'), 10);
        },
      },
    });
    const url = await server.start();
    cleanups.push(() => server.close());
    const events: SocketIoEventRow[] = [];
    const manager = managerFor(events);
    cleanups.push(() => manager.closeAll());
    const result = await manager.connect({}, {
      url,
      transport: 'auto',
      timeoutMs: 3000,
    });
    expect(result.transport).toBe('polling');
    expect(result.requestedTransport).toBe('auto');
    expect(events.some((event) => event.kind === 'transport' && /falling back to HTTP polling/.test(event.text ?? ''))).toBe(true);
    const upgraded = await waitForEvent(
      events,
      (event) => event.kind === 'transport' && /upgraded to WebSocket/i.test(event.text ?? ''),
    );
    expect(upgraded.handshake?.transport).toBe('websocket');
    expect(upgraded.handshake?.upgraded).toBe(true);
    expect(server.wsTexts).toContain('2probe');
    expect(server.wsTexts).toContain('5');
    const afterUpgrade = await waitForEvent(
      events,
      (event) => event.kind === 'event' && event.direction === 'in' && event.event === 'after-upgrade',
    );
    expect(afterUpgrade.argsJson).toBe('[{"ok":true}]');

    await manager.emit({
      connectionId: result.connectionId,
      event: 'post-upgrade',
      argsJson: '["ws"]',
    });
    await waitFor(() => server.wsTexts.some((text) => text.includes('post-upgrade')));
    manager.close(result.connectionId);
    await waitForEvent(events, (event) => event.kind === 'close');
  });

  it('stays on polling with a labelled upgrade error when the WebSocket probe is rejected', async () => {
    const server = new PollingMockServer({
      upgrades: ['websocket'],
      ws: { rejectWithoutSid: true, rejectAll: true },
    });
    const url = await server.start();
    cleanups.push(() => server.close());
    const events: SocketIoEventRow[] = [];
    const manager = managerFor(events);
    cleanups.push(() => manager.closeAll());
    const result = await manager.connect({}, {
      url,
      transport: 'auto',
      timeoutMs: 3000,
    });
    expect(result.transport).toBe('polling');
    const failedUpgrade = await waitForEvent(
      events,
      (event) => event.kind === 'transport' && /upgrade failed/i.test(event.text ?? ''),
    );
    expect(failedUpgrade.handshake?.transport).toBe('polling');
    expect(failedUpgrade.handshake?.upgradeError).toBeTruthy();
    await manager.emit({
      connectionId: result.connectionId,
      event: 'echo',
      argsJson: '["still-polling"]',
    });
    const echoed = await waitForEvent(
      events,
      (event) => event.kind === 'event' && event.direction === 'in' && event.event === 'echoed',
    );
    expect(echoed.argsJson).toBe('["still-polling"]');
    manager.close(result.connectionId);
    await waitForEvent(events, (event) => event.kind === 'close');
  });

  it('auto mode falls back to polling when direct WebSocket is unavailable', async () => {
    const server = new PollingMockServer({ upgrades: [], ws: { rejectAll: true } });
    const url = await server.start();
    cleanups.push(() => server.close());
    const events: SocketIoEventRow[] = [];
    const manager = managerFor(events);
    cleanups.push(() => manager.closeAll());
    const result = await manager.connect({}, {
      url,
      transport: 'auto',
      timeoutMs: 2500,
    });
    expect(result.transport).toBe('polling');
    await manager.emit({
      connectionId: result.connectionId,
      event: 'echo',
      argsJson: '["fallback"]',
    });
    await waitForEvent(
      events,
      (event) => event.kind === 'event' && event.direction === 'in' && event.event === 'echoed',
    );
    manager.close(result.connectionId);
    await waitForEvent(events, (event) => event.kind === 'close');
  });

  it('reconnects with exponential backoff and stops when manually closed', async () => {
    expect(socketIoReconnectDelay(1)).toBe(250);
    expect(socketIoReconnectDelay(2)).toBe(500);
    expect(socketIoReconnectDelay(3)).toBe(1000);

    const server = new WsMockServer({ dropFirstAfterConnect: true });
    const url = await server.start();
    cleanups.push(() => server.close());
    const events: SocketIoEventRow[] = [];
    const manager = managerFor(events);
    cleanups.push(() => manager.closeAll());
    const result = await manager.connect({}, {
      url,
      transport: 'websocket',
      reconnect: true,
      reconnectMaxAttempts: 3,
      timeoutMs: 2500,
    });
    expect(result.reconnect).toBe(true);
    expect(result.reconnectMaxAttempts).toBe(3);
    const reconnecting = await waitForEvent(events, (event) => event.kind === 'reconnecting');
    expect(reconnecting).toMatchObject({
      attempt: 1,
      maxAttempts: 3,
      delayMs: 250,
    });
    expect(reconnecting.nextRetryAtMs).toBeGreaterThan(reconnecting.timestampMs);
    const reconnected = await waitForEvent(
      events,
      (event) => event.kind === 'transport' && /Reconnected/i.test(event.text ?? ''),
    );
    expect(reconnected.handshake?.connectionId).toBe(result.connectionId);
    await waitFor(() => server.connections.length === 2);
    await manager.emit({
      connectionId: result.connectionId,
      event: 'after-reconnect',
      argsJson: '["ok"]',
    });
    await waitFor(() =>
      server.eventPackets.some(
        (packet) => packet.kind === 'event' && packet.event === 'after-reconnect',
      ),
    );

    // Manual close while connected stops further reconnect attempts.
    manager.close(result.connectionId);
    await waitForEvent(events, (event) => event.kind === 'close' && event.reason === 'Client closed');
    await delay(100);
    expect(server.connections.length).toBe(2);
  });

  it('cancels a scheduled reconnect on manual disconnect and exposes retry metadata', async () => {
    const server = new WsMockServer({ dropFirstAfterConnect: true });
    const url = await server.start();
    cleanups.push(() => server.close());
    const events: SocketIoEventRow[] = [];
    const manager = managerFor(events);
    cleanups.push(() => manager.closeAll());
    const result = await manager.connect({}, {
      url,
      reconnect: true,
      reconnectMaxAttempts: 5,
      timeoutMs: 2500,
    });
    const reconnecting = await waitForEvent(events, (event) => event.kind === 'reconnecting');
    expect(reconnecting.attempt).toBe(1);
    manager.close(result.connectionId);
    const closed = await waitForEvent(events, (event) => event.kind === 'close');
    expect(closed.reason).toBe('Client closed');
    await delay(420);
    expect(server.connections.length).toBe(1);
    expect(events.some((event) => event.kind === 'transport' && /Reconnected/.test(event.text ?? ''))).toBe(false);
  });

  it('gives up after the configured reconnect attempts and emits a final close', async () => {
    const server = new WsMockServer({
      dropFirstAfterConnect: true,
      rejectAfterFirst: true,
    });
    const url = await server.start();
    cleanups.push(() => server.close());
    const events: SocketIoEventRow[] = [];
    const manager = managerFor(events);
    cleanups.push(() => manager.closeAll());
    const result = await manager.connect({}, {
      url,
      reconnect: true,
      reconnectMaxAttempts: 2,
      timeoutMs: 2500,
    });
    await waitForEvent(events, (event) => event.kind === 'reconnecting' && event.attempt === 1);
    await waitForEvent(events, (event) => event.kind === 'reconnecting' && event.attempt === 2);
    const close = await waitForEvent(events, (event) => event.kind === 'close', 5000);
    expect(close.reason).toMatch(/Reconnect failed/i);
    expect(server.connectionHeaders.length).toBeGreaterThanOrEqual(3);
    manager.close(result.connectionId);
  });

  it('sends and receives binary events/acks over WebSocket and rejects malformed attachments', async () => {
    const server = new WsMockServer();
    const url = await server.start();
    cleanups.push(() => server.close());
    const events: SocketIoEventRow[] = [];
    const manager = managerFor(events);
    cleanups.push(() => manager.closeAll());
    const result = await manager.connect({}, {
      url,
      transport: 'websocket',
      timeoutMs: 2500,
    });
    await waitFor(() => server.connections.length === 1);
    const conn = server.connections[0];

    await manager.emit({
      connectionId: result.connectionId,
      event: 'upload',
      argsJson: '["ws-file"]',
      binaryAttachments: [Buffer.from([10, 20, 30]).toString('base64')],
      ack: true,
    });
    const outbound = await waitForEvent(
      events,
      (event) => event.kind === 'event' && event.direction === 'out' && event.event === 'upload',
    );
    expect(outbound.binary).toBe(true);
    expect(outbound.attachments).toBe(1);
    await waitFor(() =>
      server.eventPackets.some(
        (packet) =>
          packet.kind === 'event' &&
          packet.event === 'upload' &&
          packet.args.some((arg) => arg instanceof Uint8Array),
      ),
    );

    server.sendBinaryEvent(conn, '/', 'download', [new Uint8Array([4, 5])], 11);
    const incoming = await waitForEvent(
      events,
      (event) => event.kind === 'event' && event.direction === 'in' && event.event === 'download',
    );
    expect(incoming).toMatchObject({
      binary: true,
      attachments: 1,
      ackId: 11,
      argsJson: '[{"$binary":"BAU="}]',
    });
    await manager.ack({
      connectionId: result.connectionId,
      namespace: '/',
      ackId: 11,
      argsJson: '["ok"]',
      binaryAttachments: [Buffer.from([6, 7]).toString('base64')],
    });
    await waitFor(() =>
      server.ackPackets.some(
        (packet) =>
          packet.kind === 'ack' &&
          packet.ackId === 11 &&
          packet.args.some((arg) => arg instanceof Uint8Array),
      ),
    );

    server.sendBinaryAck(conn, '/', 12, [new Uint8Array([8, 9])]);
    const binaryAck = await waitForEvent(
      events,
      (event) => event.kind === 'ack' && event.direction === 'in' && event.ackId === 12,
    );
    expect(binaryAck).toMatchObject({
      binary: true,
      attachments: 1,
      argsJson: '[{"$binary":"CAk="}]',
    });

    // Malformed binary placeholder must fail safely with an error row.
    server.sendTextToConnection(
      conn,
      '451-["bad",{"_placeholder":true,"num":4}]',
    );
    const error = await waitForEvent(
      events,
      (event) => event.kind === 'error' && /no matching attachment/i.test(event.error ?? ''),
    );
    expect(error.error).toMatch(/no matching attachment/i);
    await waitForEvent(events, (event) => event.kind === 'close');
  });

  it('routes WebSocket and HTTP polling through a local proxy harness with exchange ids', async () => {
    const wsOrigin = new WsMockServer();
    const wsUrl = await wsOrigin.start();
    cleanups.push(() => wsOrigin.close());
    const pollingOrigin = new PollingMockServer();
    const pollingUrl = await pollingOrigin.start();
    cleanups.push(() => pollingOrigin.close());
    const proxy = new LocalProxyHarness();
    const proxyAddress = await proxy.start();
    cleanups.push(() => proxy.close());
    const routeOptions: ProxyConnectOptions = { proxy: proxyAddress };

    const wsEvents: SocketIoEventRow[] = [];
    const wsManager = managerFor(wsEvents);
    cleanups.push(() => wsManager.closeAll());
    const wsResult = await wsManager.connect(
      {},
      { url: wsUrl, transport: 'websocket', timeoutMs: 2500 },
      routeOptions,
    );
    expect(wsResult.route).toBe('proxy');
    expect(wsResult.proxyHost).toBe('127.0.0.1');
    expect(wsResult.proxyPort).toBe(proxyAddress.port);
    expect(wsResult.exchangeId).toBe('ex_proxy_1');
    expect(wsResult.responseHeaders.some((header) => header.name.toLowerCase() === 'x-htk-exchange-id')).toBe(false);
    expect(wsOrigin.connectionHeaders[0]?.['x-htk-return-exchange-id']).toBeUndefined();
    expect(proxy.requests.some((request) => request.marker)).toBe(true);
    wsManager.close(wsResult.connectionId);
    await waitForEvent(wsEvents, (event) => event.kind === 'close');

    const pollEvents: SocketIoEventRow[] = [];
    const pollManager = managerFor(pollEvents);
    cleanups.push(() => pollManager.closeAll());
    const pollResult = await pollManager.connect(
      {},
      { url: pollingUrl, transport: 'polling', timeoutMs: 2500 },
      routeOptions,
    );
    expect(pollResult.route).toBe('proxy');
    expect(pollResult.transport).toBe('polling');
    expect(pollResult.exchangeId).toMatch(/^ex_proxy_/);
    expect(pollResult.responseHeaders.some((header) => header.name.toLowerCase() === 'x-htk-exchange-id')).toBe(false);
    expect(pollingOrigin.headers[0]?.['x-htk-return-exchange-id']).toBeUndefined();
    await pollManager.emit({
      connectionId: pollResult.connectionId,
      event: 'echo',
      argsJson: '["proxied"]',
    });
    const echoed = await waitForEvent(
      pollEvents,
      (event) => event.kind === 'event' && event.direction === 'in' && event.event === 'echoed',
    );
    expect(echoed.exchangeId).toMatch(/^ex_proxy_/);
    expect(pollingOrigin.headers.every((headers) => headers['x-htk-return-exchange-id'] === undefined)).toBe(true);
    pollManager.close(pollResult.connectionId);
    await waitForEvent(pollEvents, (event) => event.kind === 'close');
  });

  it('labels direct fallback when no daemon proxy is available', async () => {
    const server = new WsMockServer();
    const url = await server.start();
    cleanups.push(() => server.close());
    const events: SocketIoEventRow[] = [];
    const manager = managerFor(events);
    cleanups.push(() => manager.closeAll());
    const result = await manager.connect(
      {},
      { url, transport: 'websocket', timeoutMs: 2500 },
      { directReason: 'Daemon is stopped; connected directly without capture.' },
    );
    expect(result.route).toBe('direct');
    expect(result.fallbackReason).toBe('Daemon is stopped; connected directly without capture.');
    manager.close(result.connectionId);
    await waitForEvent(events, (event) => event.kind === 'close');
  });
});
