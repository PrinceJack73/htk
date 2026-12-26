import crypto from 'node:crypto';
import type {
  Header,
  SocketIoAckParams,
  SocketIoConnectParams,
  SocketIoConnectResult,
  SocketIoEmitParams,
  SocketIoEventRow,
  SocketIoVersion,
} from '../shared/contract';
import {
  ENGINE_IO_CLOSE,
  ENGINE_IO_MESSAGE,
  ENGINE_IO_OPEN,
  ENGINE_IO_PING,
  ENGINE_IO_PONG,
  SOCKETIO_DEFAULT_MAX_PACKET_BYTES,
  SOCKETIO_MAX_NAMESPACES,
  buildSocketIoEndpoint,
  encodeEngineIoPing,
  encodeEngineIoPong,
  encodeSocketIoAck,
  encodeSocketIoConnect,
  encodeSocketIoDisconnect,
  encodeSocketIoEvent,
  normalizeSocketIoVersion,
  parseEngineIoHandshake,
  parseSocketIoAuth,
  parseSocketIoNamespaces,
  parseSocketIoPacket,
  splitEngineIoPacketText,
  validateSocketIoNamespace,
  validateSocketIoUrl,
  type EngineIoHandshake,
} from '../shared/socketio-protocol';
import { WS_OPCODE_BINARY, WS_OPCODE_TEXT } from '../shared/ws-protocol';
import { WebSocketManager } from './websocket';

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const MAX_CONNECT_TIMEOUT_MS = 5 * 60_000;
const MAX_EVENT_NAME_BYTES = 4096;

interface PendingConnect {
  resolve: (result: SocketIoConnectResult) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface ManagedSocketIo<TSender> {
  id: string;
  sender: TSender;
  url: string;
  endpointUrl: string;
  version: SocketIoVersion;
  engineVersion: 3 | 4;
  auth: Record<string, unknown> | null;
  namespaces: string[];
  firstNamespace: string;
  connectedNamespaces: Set<string>;
  handshake: EngineIoHandshake | null;
  responseHeaders: Header[];
  wsId: string | null;
  closedFinal: boolean;
  closing: boolean;
  pendingConnect: PendingConnect | null;
  nextAckId: number;
  pingTimer: NodeJS.Timeout | null;
  timeoutMs: number;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeTimeout(value: number | undefined): number {
  if (!Number.isFinite(value) || (value ?? 0) <= 0) {
    return DEFAULT_CONNECT_TIMEOUT_MS;
  }
  return Math.min(
    MAX_CONNECT_TIMEOUT_MS,
    Math.max(50, Math.round(value as number)),
  );
}

function parseArgsJson(raw: unknown, label: string): { args: unknown[]; json: string } {
  const text = String(raw ?? '').trim();
  let decoded: unknown;
  if (!text) {
    decoded = [];
  } else {
    try {
      decoded = JSON.parse(text);
    } catch {
      throw new Error(`${label} is not valid JSON.`);
    }
  }
  if (!Array.isArray(decoded)) {
    throw new Error(`${label} must be a JSON array.`);
  }
  return { args: decoded, json: JSON.stringify(decoded) };
}

export class SocketIoManager<TSender = unknown> {
  private readonly connections = new Map<string, ManagedSocketIo<TSender>>();
  private readonly wsByWsId = new Map<string, ManagedSocketIo<TSender>>();
  private readonly pendingWsEvents = new Map<string, import('../shared/contract').WebSocketEventRow[]>();
  private readonly wsManager: WebSocketManager<TSender>;

  constructor(
    private readonly emitEvent: (sender: TSender, event: SocketIoEventRow) => void,
  ) {
    this.wsManager = new WebSocketManager<TSender>((sender, event) => {
      this.onWsEvent(sender, event);
    });
  }

  private emitFor(
    managed: ManagedSocketIo<TSender>,
    event: Omit<SocketIoEventRow, 'connectionId' | 'timestampMs'>,
  ): void {
    this.emitEvent(managed.sender, {
      connectionId: managed.id,
      timestampMs: Date.now(),
      ...event,
    });
  }

  private onWsEvent(
    sender: TSender,
    event: import('../shared/contract').WebSocketEventRow,
  ): void {
    const managed = this.wsByWsId.get(event.connectionId);
    if (!managed) {
      const existing = this.pendingWsEvents.get(event.connectionId);
      if (
        event.kind === 'message' ||
        event.kind === 'control' ||
        ((event.kind === 'close' || event.kind === 'error') && existing)
      ) {
        const queued = existing ?? [];
        if (queued.length < 512) {
          queued.push(event);
          this.pendingWsEvents.set(event.connectionId, queued);
        }
      }
      return;
    }
    if (managed.sender !== sender && event.kind !== 'close' && event.kind !== 'error') {
      // Sender identity is stable per connection; mismatches indicate a stale event.
      return;
    }
    if (event.kind === 'message' && event.direction === 'in') {
      this.onWsMessage(managed, event);
      return;
    }
    if (event.kind === 'error') {
      this.emitFor(managed, {
        kind: 'error',
        error: event.error || 'Socket.IO transport error.',
      });
      return;
    }
    if (event.kind === 'close') {
      if (managed.closing) {
        this.finish(managed, event.reason || 'Client closed', event.code ?? 1000);
      } else {
        this.finish(managed, event.reason || 'Connection closed', event.code ?? 1006);
      }
    }
  }

  private onWsMessage(
    managed: ManagedSocketIo<TSender>,
    event: import('../shared/contract').WebSocketEventRow,
  ): void {
    if (managed.closedFinal) return;
    if (event.opcode === WS_OPCODE_BINARY) {
      this.emitFor(managed, {
        kind: 'error',
        error: 'Binary Engine.IO frames are not supported by this client.',
      });
      return;
    }
    if (event.opcode !== WS_OPCODE_TEXT || event.text == null) return;
    if (
      Buffer.byteLength(event.text, 'utf8') >
      SOCKETIO_DEFAULT_MAX_PACKET_BYTES
    ) {
      const message = 'Socket.IO packet exceeds the maximum packet size.';
      this.emitFor(managed, { kind: 'error', error: message });
      this.failConnection(managed, message);
      return;
    }
    for (const frame of splitEngineIoPacketText(event.text)) {
      if (managed.closedFinal) return;
      try {
        this.handleEnginePacket(managed, frame);
      } catch (error) {
        const message = describeError(error);
        this.emitFor(managed, { kind: 'error', error: message });
        this.failConnection(managed, message);
        return;
      }
    }
  }

  private handleEnginePacket(managed: ManagedSocketIo<TSender>, frame: string): void {
    const engineType = frame.charCodeAt(0) - 48;
    if (engineType === ENGINE_IO_OPEN) {
      if (managed.handshake) {
        throw new Error('Received a duplicate Engine.IO handshake.');
      }
      const handshake = parseEngineIoHandshake(frame);
      managed.handshake = handshake;
      this.emitFor(managed, {
        kind: 'connect',
        direction: 'in',
        text: `Engine.IO ${managed.engineVersion} session ${handshake.sid}`,
      });
      void this.sendConnectNamespace(managed, managed.firstNamespace).catch((error) => {
        const message = describeError(error);
        this.emitFor(managed, { kind: 'error', error: message });
        this.failConnection(managed, message);
      });
      for (const namespace of managed.namespaces.slice(1)) {
        void this.sendConnectNamespace(managed, namespace).catch((error) => {
          this.emitFor(managed, {
            kind: 'error',
            namespace,
            error: describeError(error),
          });
        });
      }
      if (managed.version === 'v2') this.startV2Ping(managed);
      return;
    }
    if (engineType < 0 || engineType > 6) {
      throw new Error(`Unsupported Engine.IO packet type: ${frame[0] ?? ''}`);
    }
    if (engineType !== ENGINE_IO_MESSAGE) {
      if (engineType === ENGINE_IO_PING) {
        this.emitFor(managed, { kind: 'ping', direction: 'in', text: 'ping', size: 1 });
        void this.sendRawText(managed, encodeEngineIoPong())
          .then(() => {
            if (managed.closedFinal) return;
            this.emitFor(managed, {
              kind: 'pong',
              direction: 'out',
              text: 'pong',
              size: 1,
            });
          })
          .catch(() => undefined);
      } else if (engineType === ENGINE_IO_PONG) {
        this.emitFor(managed, { kind: 'pong', direction: 'in', text: 'pong', size: 1 });
      } else if (engineType === ENGINE_IO_CLOSE) {
        this.finish(managed, 'Engine.IO close packet', 1000);
      }
      // ENGINE_IO_UPGRADE / ENGINE_IO_NOOP are ignored.
      return;
    }

    const packet = parseSocketIoPacket(frame);
    if (packet.kind === 'engine') return;
    if (packet.kind === 'connect') {
      managed.connectedNamespaces.add(packet.namespace);
      const auth = packet.auth as Record<string, unknown> | null;
      const sid =
        auth && typeof auth === 'object' && typeof auth['sid'] === 'string'
          ? auth['sid']
          : managed.handshake?.sid ?? '';
      this.emitFor(managed, {
        kind: 'connect',
        direction: 'in',
        namespace: packet.namespace,
        text: `Connected to ${packet.namespace}${sid ? ` · sid ${sid}` : ''}`,
      });
      if (managed.pendingConnect && packet.namespace === managed.firstNamespace) {
        this.resolvePendingConnect(managed);
      }
      return;
    }
    if (packet.kind === 'disconnect') {
      managed.connectedNamespaces.delete(packet.namespace);
      this.emitFor(managed, {
        kind: 'disconnect',
        direction: 'in',
        namespace: packet.namespace,
        reason: 'Server disconnected namespace',
      });
      if (managed.pendingConnect && packet.namespace === managed.firstNamespace) {
        this.rejectPendingConnect(
          managed,
          new Error(`Namespace ${packet.namespace} was disconnected before connecting.`),
        );
        this.failConnection(managed, 'Namespace disconnected during connect');
      }
      return;
    }
    if (packet.kind === 'event') {
      const argsJson = JSON.stringify(packet.args);
      this.emitFor(managed, {
        kind: 'event',
        direction: 'in',
        namespace: packet.namespace,
        event: packet.event,
        argsJson,
        ...(packet.ackId != null ? { ackId: packet.ackId } : {}),
        size: Buffer.byteLength(argsJson, 'utf8'),
      });
      return;
    }
    if (packet.kind === 'ack') {
      const argsJson = JSON.stringify(packet.args);
      this.emitFor(managed, {
        kind: 'ack',
        direction: 'in',
        namespace: packet.namespace,
        ackId: packet.ackId,
        argsJson,
        size: Buffer.byteLength(argsJson, 'utf8'),
      });
      return;
    }
    if (packet.kind === 'connect_error') {
      this.emitFor(managed, {
        kind: 'error',
        namespace: packet.namespace,
        error: packet.message,
      });
      if (managed.pendingConnect && packet.namespace === managed.firstNamespace) {
        this.rejectPendingConnect(managed, new Error(packet.message));
        this.failConnection(managed, packet.message);
      }
      return;
    }
    if (packet.kind === 'binary_event' || packet.kind === 'binary_ack') {
      this.emitFor(managed, {
        kind: 'error',
        namespace: packet.namespace,
        ...(packet.ackId != null ? { ackId: packet.ackId } : {}),
        error: 'Binary Socket.IO packets are not supported by this client.',
      });
    }
  }

  private startV2Ping(managed: ManagedSocketIo<TSender>): void {
    if (managed.pingTimer) {
      clearInterval(managed.pingTimer);
      managed.pingTimer = null;
    }
    const interval = managed.handshake?.pingInterval ?? 0;
    if (!(interval > 0)) return;
    const delay = Math.max(50, Math.round(interval));
    managed.pingTimer = setInterval(() => {
      if (managed.closedFinal || !managed.connectedNamespaces.size) return;
      this.emitFor(managed, { kind: 'ping', direction: 'out', text: 'ping', size: 1 });
      void this.sendRawText(managed, encodeEngineIoPing()).catch((error) => {
        this.emitFor(managed, { kind: 'error', error: describeError(error) });
      });
    }, delay);
    managed.pingTimer.unref?.();
  }

  private async sendConnectNamespace(
    managed: ManagedSocketIo<TSender>,
    namespace: string,
  ): Promise<void> {
    if (managed.closedFinal) return;
    const packet = encodeSocketIoConnect(namespace, managed.auth);
    await this.sendRawText(managed, packet);
  }

  private async sendRawText(managed: ManagedSocketIo<TSender>, text: string): Promise<void> {
    if (managed.closedFinal || !managed.wsId) {
      throw new Error('Socket.IO connection is not open.');
    }
    if (Buffer.byteLength(text, 'utf8') > SOCKETIO_DEFAULT_MAX_PACKET_BYTES) {
      throw new Error('Socket.IO packet exceeds the maximum packet size.');
    }
    await this.wsManager.send({
      connectionId: managed.wsId,
      kind: 'text',
      payload: text,
    });
  }

  private resolvePendingConnect(managed: ManagedSocketIo<TSender>): void {
    const pending = managed.pendingConnect;
    if (!pending) return;
    managed.pendingConnect = null;
    clearTimeout(pending.timer);
    const handshake = managed.handshake;
    if (!handshake) {
      pending.reject(new Error('Socket.IO connected before the Engine.IO handshake.'));
      return;
    }
    pending.resolve({
      connectionId: managed.id,
      url: managed.endpointUrl,
      version: managed.version,
      engineVersion: managed.engineVersion,
      sid: handshake.sid,
      namespaces: managed.namespaces,
      pingInterval: handshake.pingInterval,
      pingTimeout: handshake.pingTimeout,
      maxPayload: handshake.maxPayload,
      upgrades: handshake.upgrades,
      responseHeaders: managed.responseHeaders,
    });
  }

  private rejectPendingConnect(
    managed: ManagedSocketIo<TSender>,
    error: Error,
  ): void {
    const pending = managed.pendingConnect;
    if (!pending) return;
    managed.pendingConnect = null;
    clearTimeout(pending.timer);
    pending.reject(error);
  }

  private failConnection(managed: ManagedSocketIo<TSender>, reason: string): void {
    if (managed.closedFinal) return;
    this.rejectPendingConnect(managed, new Error(reason));
    const wsId = managed.wsId;
    if (wsId) {
      this.wsByWsId.delete(wsId);
      try {
        this.wsManager.close(wsId);
      } catch {
        // Ignore transport close errors during cleanup.
      }
    }
    this.finish(managed, reason, 1006);
  }

  private finish(
    managed: ManagedSocketIo<TSender>,
    reason: string,
    code: number,
  ): void {
    if (managed.closedFinal) return;
    managed.closedFinal = true;
    if (managed.pingTimer) {
      clearInterval(managed.pingTimer);
      managed.pingTimer = null;
    }
    this.rejectPendingConnect(managed, new Error(reason));
    this.connections.delete(managed.id);
    if (managed.wsId) {
      this.wsByWsId.delete(managed.wsId);
      this.pendingWsEvents.delete(managed.wsId);
    }
    this.emitFor(managed, {
      kind: 'close',
      code: code || 1005,
      reason,
    });
  }

  async connect(
    sender: TSender,
    params: SocketIoConnectParams,
  ): Promise<SocketIoConnectResult> {
    const rawUrl = typeof params?.url === 'string' ? params.url.trim() : '';
    const urlError = validateSocketIoUrl(rawUrl);
    if (urlError) throw new Error(urlError);
    const version = normalizeSocketIoVersion(params.version);
    const endpointUrl = buildSocketIoEndpoint(rawUrl, version);
    const authParsed = parseSocketIoAuth(params.auth);
    if (authParsed.error) throw new Error(authParsed.error);
    const namespaces = parseSocketIoNamespaces(
      params.namespaces && params.namespaces.length > 0 ? params.namespaces : ['/'],
    );
    if (namespaces.length > SOCKETIO_MAX_NAMESPACES) {
      throw new Error(`At most ${SOCKETIO_MAX_NAMESPACES} namespaces can be connected.`);
    }
    for (const namespace of namespaces) {
      const nsError = validateSocketIoNamespace(namespace);
      if (nsError) throw new Error(nsError);
    }
    const timeoutMs = normalizeTimeout(params.timeoutMs);
    const managed: ManagedSocketIo<TSender> = {
      id: crypto.randomUUID(),
      sender,
      url: rawUrl,
      endpointUrl,
      version,
      engineVersion: version === 'v2' ? 3 : 4,
      auth: authParsed.auth,
      namespaces,
      firstNamespace: namespaces[0] ?? '/',
      connectedNamespaces: new Set(),
      handshake: null,
      responseHeaders: [],
      wsId: null,
      closedFinal: false,
      closing: false,
      pendingConnect: null,
      nextAckId: 1,
      pingTimer: null,
      timeoutMs,
    };
    this.connections.set(managed.id, managed);
    let wsConnectionId: string | null = null;
    try {
      const wsResult = await this.wsManager.connect(sender, {
        url: endpointUrl,
        headers: params.headers,
        timeoutMs,
        verifyTls: params.verifyTls,
      });
      wsConnectionId = wsResult.connectionId;
      if (managed.closedFinal) {
        this.wsManager.close(wsConnectionId);
        throw new Error('Socket.IO connection was closed before it opened.');
      }
      managed.wsId = wsConnectionId;
      managed.responseHeaders = wsResult.responseHeaders;
      this.wsByWsId.set(wsConnectionId, managed);
      const connectPromise = new Promise<SocketIoConnectResult>((resolve, reject) => {
        const timer = setTimeout(() => {
          const error = new Error(
            `Socket.IO namespace connect timed out after ${managed.timeoutMs} ms`,
          );
          this.rejectPendingConnect(managed, error);
          this.failConnection(managed, error.message);
        }, managed.timeoutMs);
        timer.unref?.();
        managed.pendingConnect = { resolve, reject, timer };
      });
      const queued = this.pendingWsEvents.get(wsConnectionId) ?? [];
      this.pendingWsEvents.delete(wsConnectionId);
      for (const event of queued) this.onWsEvent(sender, event);
      const result = await connectPromise;
      return result;
    } catch (error) {
      const message = describeError(error);
      this.rejectPendingConnect(managed, error instanceof Error ? error : new Error(message));
      if (!managed.closedFinal) {
        const wsId = managed.wsId ?? wsConnectionId;
        if (wsId) {
          this.wsByWsId.delete(wsId);
          try {
            this.wsManager.close(wsId);
          } catch {
            // Ignore.
          }
        }
        this.finish(managed, message, 1006);
      }
      throw error instanceof Error ? error : new Error(message);
    }
  }

  async emit(params: SocketIoEmitParams): Promise<void> {
    const managed = this.connections.get(params?.connectionId);
    if (!managed || managed.closedFinal || !managed.wsId) {
      throw new Error('Socket.IO connection is not open.');
    }
    const namespace = params.namespace?.trim() || '/';
    const nsError = validateSocketIoNamespace(namespace);
    if (nsError) throw new Error(nsError);
    if (!managed.connectedNamespaces.has(namespace)) {
      throw new Error(`Socket.IO namespace ${namespace} is not connected.`);
    }
    const event = String(params.event ?? '').trim();
    if (!event) throw new Error('Socket.IO event name is required.');
    if (Buffer.byteLength(event, 'utf8') > MAX_EVENT_NAME_BYTES) {
      throw new Error('Socket.IO event name is too long.');
    }
    const { args, json } = parseArgsJson(params.argsJson, 'Socket.IO event arguments');
    const limit =
      managed.handshake?.maxPayload != null
        ? Math.min(managed.handshake.maxPayload, SOCKETIO_DEFAULT_MAX_PACKET_BYTES)
        : SOCKETIO_DEFAULT_MAX_PACKET_BYTES;
    const size = Buffer.byteLength(json, 'utf8');
    let ackId: number | undefined;
    if (params.ack) {
      if (managed.nextAckId > 2_000_000_000) managed.nextAckId = 1;
      ackId = managed.nextAckId++;
    }
    const packet = encodeSocketIoEvent(namespace, event, args, ackId);
    if (Buffer.byteLength(packet, 'utf8') > limit) {
      throw new Error(`Socket.IO event exceeds the ${limit} byte payload limit.`);
    }
    await this.sendRawText(managed, packet);
    this.emitFor(managed, {
      kind: 'event',
      direction: 'out',
      namespace,
      event,
      argsJson: json,
      ...(ackId != null ? { ackId } : {}),
      size,
    });
  }

  async ack(params: SocketIoAckParams): Promise<void> {
    const managed = this.connections.get(params?.connectionId);
    if (!managed || managed.closedFinal || !managed.wsId) {
      throw new Error('Socket.IO connection is not open.');
    }
    const namespace = params.namespace?.trim() || '/';
    const nsError = validateSocketIoNamespace(namespace);
    if (nsError) throw new Error(nsError);
    if (!managed.connectedNamespaces.has(namespace)) {
      throw new Error(`Socket.IO namespace ${namespace} is not connected.`);
    }
    if (!Number.isSafeInteger(params.ackId) || params.ackId < 0) {
      throw new Error('Socket.IO ack id must be a non-negative integer.');
    }
    const { args, json } = parseArgsJson(params.argsJson, 'Socket.IO ack arguments');
    const packet = encodeSocketIoAck(namespace, params.ackId, args);
    if (Buffer.byteLength(packet, 'utf8') > SOCKETIO_DEFAULT_MAX_PACKET_BYTES) {
      throw new Error('Socket.IO ack exceeds the maximum packet size.');
    }
    await this.sendRawText(managed, packet);
    this.emitFor(managed, {
      kind: 'ack',
      direction: 'out',
      namespace,
      ackId: params.ackId,
      argsJson: json,
      size: Buffer.byteLength(json, 'utf8'),
    });
  }

  close(connectionId: string): void {
    const managed = this.connections.get(connectionId);
    if (!managed || managed.closedFinal) return;
    managed.closing = true;
    const wsId = managed.wsId;
    const disconnectPackets = [...managed.connectedNamespaces].map((namespace) =>
      encodeSocketIoDisconnect(namespace),
    );
    if (!wsId) {
      this.finish(managed, 'Client closed', 1000);
      return;
    }
    void (async () => {
      for (const packet of disconnectPackets) {
        try {
          await this.sendRawText(managed, packet);
        } catch {
          // Best effort namespace disconnect before closing the transport.
        }
      }
      if (managed.closedFinal) return;
      try {
        this.wsManager.close(wsId);
      } catch {
        // Ignore.
      }
      if (!managed.closedFinal) this.finish(managed, 'Client closed', 1000);
    })();
  }

  closeSender(sender: TSender): void {
    for (const managed of [...this.connections.values()]) {
      if (managed.sender === sender) this.close(managed.id);
    }
  }

  closeAll(): void {
    for (const managed of [...this.connections.values()]) {
      this.close(managed.id);
    }
    this.wsManager.closeAll();
  }
}

