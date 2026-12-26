import crypto from 'node:crypto';
import type {
  Header,
  SocketIoAckParams,
  SocketIoConnectParams,
  SocketIoConnectResult,
  SocketIoEmitParams,
  SocketIoEventRow,
  SocketIoTransport,
  SocketIoTransportMode,
  SocketIoVersion,
  WebSocketConnectResult,
  WebSocketEventRow,
} from '../shared/contract';
import {
  ENGINE_IO_CLOSE,
  ENGINE_IO_MESSAGE,
  ENGINE_IO_OPEN,
  ENGINE_IO_PING,
  ENGINE_IO_PONG,
  ENGINE_IO_UPGRADE,
  SOCKETIO_DEFAULT_MAX_PACKET_BYTES,
  SOCKETIO_ENGINE_PACKET_SEPARATOR,
  SOCKETIO_MAX_BINARY_ATTACHMENTS,
  SOCKETIO_MAX_NAMESPACES,
  buildSocketIoEndpoint,
  containsSocketIoBinaryPlaceholders,
  encodeEngineIoPing,
  encodeEngineIoPong,
  encodeSocketIoAckPacket,
  encodeSocketIoConnect,
  encodeSocketIoDisconnect,
  encodeSocketIoEventPacket,
  normalizeSocketIoTransportMode,
  normalizeSocketIoVersion,
  parseEngineIoHandshake,
  parseSocketIoAuth,
  parseSocketIoNamespaces,
  parseSocketIoPacket,
  resolveSocketIoBinaryPlaceholders,
  serializeSocketIoArgsForDisplay,
  socketIoBase64ToBytes,
  splitEngineIoPacketText,
  validateSocketIoBinaryPlaceholders,
  validateSocketIoNamespace,
  validateSocketIoUrl,
  type EngineIoHandshake,
} from '../shared/socketio-protocol';
import { WS_OPCODE_BINARY, WS_OPCODE_TEXT } from '../shared/ws-protocol';
import {
  EngineIoPollingTransport,
  type EngineIoOutgoingPacket,
  type EngineIoTransport,
} from './polling';
import type { ProxyConnectOptions, ProxyRouteConfig } from './proxy-route';
import { describeError } from './proxy-route';
import { WebSocketManager } from './websocket';

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const MAX_CONNECT_TIMEOUT_MS = 5 * 60_000;
const MAX_EVENT_NAME_BYTES = 4096;
const RECONNECT_BASE_DELAY_MS = 250;
const RECONNECT_MAX_DELAY_MS = 15_000;
const DEFAULT_RECONNECT_MAX_ATTEMPTS = 5;
const MAX_RECONNECT_MAX_ATTEMPTS = 100;
const PROBE_TIMEOUT_CAP_MS = 5000;
const PROBE_PAUSE_GRACE_MS = 300;

export function socketIoReconnectDelay(attempt: number): number {
  const safeAttempt = Math.max(1, Math.trunc(attempt));
  return Math.min(
    RECONNECT_MAX_DELAY_MS,
    RECONNECT_BASE_DELAY_MS * 2 ** (safeAttempt - 1),
  );
}

interface PendingConnect {
  promise: Promise<SocketIoConnectResult>;
  resolve: (result: SocketIoConnectResult) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingBinaryAssembly {
  kind: 'binary_event' | 'binary_ack';
  namespace: string;
  ackId?: number;
  eventName?: string;
  rawArgs: unknown[];
  attachmentsCount: number;
  received: Uint8Array[];
  totalBytes: number;
  exchangeId?: string;
}

interface WsTransportCallbacks {
  onText(text: string, exchangeId?: string): void;
  onBinary(data: Uint8Array, exchangeId?: string): void;
  onError(error: Error): void;
  onClose(reason: string, code: number): void;
}

class WsClientTransport implements EngineIoTransport {
  readonly kind = 'websocket' as const;
  private state: 'probe' | 'active' | 'closed';
  private probeBuffer: (
    | { kind: 'text'; text: string }
    | { kind: 'binary'; data: Uint8Array }
  )[] = [];
  private probePongWaiter: {
    resolve: () => void;
    reject: (error: Error) => void;
  } | null = null;
  private probeTimer: NodeJS.Timeout | null = null;

  constructor(
    readonly wsId: string,
    private readonly wsManager: WebSocketManager<unknown>,
    private readonly engineVersion: 3 | 4,
    private readonly callbacks: WsTransportCallbacks,
    private readonly exchangeId: string | undefined,
    probe: boolean,
  ) {
    this.state = probe ? 'probe' : 'active';
  }

  waitForProbePong(timeoutMs: number): Promise<void> {
    if (this.state !== 'probe') {
      return Promise.reject(new Error('WebSocket transport is not probing.'));
    }
    return new Promise<void>((resolve, reject) => {
      this.clearProbeTimeout();
      const settle = (
        action: 'resolve' | 'reject',
        error?: Error,
      ) => {
        this.clearProbeTimeout();
        this.probePongWaiter = null;
        if (action === 'resolve') resolve();
        else reject(error ?? new Error('Engine.IO WebSocket probe failed.'));
      };
      this.probePongWaiter = {
        resolve: () => settle('resolve'),
        reject: (error) => settle('reject', error),
      };
      this.probeTimer = setTimeout(() => {
        this.probePongWaiter?.reject(
          new Error('Engine.IO WebSocket upgrade probe timed out.'),
        );
      }, timeoutMs);
      this.probeTimer.unref?.();
    });
  }

  private clearProbeTimeout(): void {
    if (this.probeTimer) {
      clearTimeout(this.probeTimer);
      this.probeTimer = null;
    }
  }

  private rejectProbe(error: Error): void {
    const waiter = this.probePongWaiter;
    if (!waiter) return;
    waiter.reject(error);
  }

  handleEvent(event: WebSocketEventRow): void {
    if (this.state === 'closed') return;
    if (event.kind === 'error') {
      const error = new Error(
        event.error || 'Socket.IO WebSocket transport error.',
      );
      if (this.state === 'probe') {
        this.rejectProbe(error);
        this.close();
      } else {
        this.callbacks.onError(error);
      }
      return;
    }
    if (event.kind === 'close') {
      const reason = event.reason || 'Connection closed';
      const code = event.code ?? 1006;
      if (this.state === 'probe') {
        this.state = 'closed';
        this.clearProbeTimeout();
        this.rejectProbe(new Error(reason));
        this.wsManager.close(this.wsId);
      } else {
        this.state = 'closed';
        this.callbacks.onClose(reason, code);
      }
      return;
    }
    if (event.kind !== 'message' || event.direction !== 'in') return;
    if (event.opcode === WS_OPCODE_BINARY) {
      let data: Uint8Array;
      try {
        data = socketIoBase64ToBytes(event.payloadBase64 ?? '');
        if (this.engineVersion === 3) {
          if (data.length === 0 || data[0] !== ENGINE_IO_MESSAGE) {
            throw new Error('Malformed Engine.IO v3 binary frame.');
          }
          data = data.slice(1);
        }
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        if (this.state === 'probe') {
          this.rejectProbe(failure);
          this.close();
        } else {
          this.callbacks.onError(failure);
        }
        return;
      }
      if (this.state === 'probe') {
        this.probeBuffer.push({ kind: 'binary', data });
      } else {
        this.callbacks.onBinary(data, this.exchangeId);
      }
      return;
    }
    if (event.opcode === WS_OPCODE_TEXT && event.text != null) {
      if (this.state === 'probe') {
        const rest: string[] = [];
        for (const frame of splitEngineIoPacketText(event.text)) {
          if (frame === '3probe') {
            this.probePongWaiter?.resolve();
          } else {
            rest.push(frame);
          }
        }
        if (rest.length > 0) {
          this.probeBuffer.push({
            kind: 'text',
            text: rest.join(SOCKETIO_ENGINE_PACKET_SEPARATOR),
          });
        }
      } else {
        this.callbacks.onText(event.text, this.exchangeId);
      }
    }
  }

  activate(): void {
    if (this.state !== 'probe') return;
    this.state = 'active';
    const buffered = this.probeBuffer.splice(0);
    for (const frame of buffered) {
      if ((this.state as string) === 'closed') break;
      if (frame.kind === 'text') {
        this.callbacks.onText(frame.text, this.exchangeId);
      } else {
        this.callbacks.onBinary(frame.data, this.exchangeId);
      }
    }
  }

  async sendPackets(
    packets: EngineIoOutgoingPacket[],
  ): Promise<{ exchangeId?: string }> {
    if (this.state === 'closed') {
      throw new Error('WebSocket transport is not open.');
    }
    for (const packet of packets) {
      if (packet.kind === 'binary') {
        let data = packet.data ?? new Uint8Array();
        if (this.engineVersion === 3) {
          const prefixed = new Uint8Array(data.length + 1);
          prefixed[0] = ENGINE_IO_MESSAGE;
          prefixed.set(data, 1);
          data = prefixed;
        }
        await this.wsManager.send({
          connectionId: this.wsId,
          kind: 'binary',
          payload: Buffer.from(data).toString('base64'),
        });
      } else {
        await this.wsManager.send({
          connectionId: this.wsId,
          kind: 'text',
          payload: packet.text ?? '',
        });
      }
    }
    return this.exchangeId ? { exchangeId: this.exchangeId } : {};
  }

  close(): void {
    if (this.state === 'closed') return;
    const wasProbe = this.state === 'probe';
    this.state = 'closed';
    this.clearProbeTimeout();
    if (wasProbe) {
      const waiter = this.probePongWaiter;
      this.probePongWaiter = null;
      waiter?.reject(new Error('WebSocket transport closed.'));
    }
    try {
      this.wsManager.close(this.wsId);
    } catch {
      // Ignore transport close errors during cleanup.
    }
  }
}

interface WsEntry<TSender> {
  transport: WsClientTransport;
  sender: TSender;
  managedId: string;
}

interface ManagedSocketIo<TSender> {
  id: string;
  sender: TSender;
  url: string;
  version: SocketIoVersion;
  engineVersion: 3 | 4;
  auth: Record<string, unknown> | null;
  namespaces: string[];
  firstNamespace: string;
  transportMode: SocketIoTransportMode;
  headers: Header[];
  verifyTls: boolean;
  timeoutMs: number;
  reconnect: boolean;
  reconnectMaxAttempts: number;
  routeOptions: ProxyConnectOptions;
  connectedNamespaces: Set<string>;
  handshake: EngineIoHandshake | null;
  responseHeaders: Header[];
  activeTransport: EngineIoTransport | null;
  activeKind: SocketIoTransport | null;
  probeTransport: WsClientTransport | null;
  pendingBinary: PendingBinaryAssembly | null;
  closedFinal: boolean;
  closing: boolean;
  phase: 'initial' | 'connected' | 'reconnecting';
  pendingConnect: PendingConnect | null;
  nextAckId: number;
  pingTimer: NodeJS.Timeout | null;
  generation: number;
  route: 'proxy' | 'direct';
  proxyHost?: string;
  proxyPort?: number;
  fallbackReason?: string;
  lastExchangeId?: string;
  upgraded: boolean;
  upgradeError?: string;
  reconnectAttempt: number;
  reconnectTimer: NodeJS.Timeout | null;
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

function normalizeReconnectAttempts(value: number | undefined): number {
  if (!Number.isFinite(value) || (value ?? 0) <= 0) {
    return DEFAULT_RECONNECT_MAX_ATTEMPTS;
  }
  return Math.min(
    MAX_RECONNECT_MAX_ATTEMPTS,
    Math.max(1, Math.round(value as number)),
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

function parseBinaryAttachments(raw: unknown): Uint8Array[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) {
    throw new Error('Socket.IO binary attachments must be an array of base64 strings.');
  }
  if (raw.length > SOCKETIO_MAX_BINARY_ATTACHMENTS) {
    throw new Error(
      `At most ${SOCKETIO_MAX_BINARY_ATTACHMENTS} binary attachments are supported.`,
    );
  }
  return raw.map((entry, index) => {
    if (typeof entry !== 'string') {
      throw new Error(`Socket.IO binary attachment ${index + 1} must be base64 text.`);
    }
    try {
      return socketIoBase64ToBytes(entry);
    } catch {
      throw new Error(`Socket.IO binary attachment ${index + 1} is not valid base64.`);
    }
  });
}

function attachBinaryArgs(
  args: unknown[],
  attachments: Uint8Array[],
  label: string,
): unknown[] {
  if (attachments.length === 0) {
    if (containsSocketIoBinaryPlaceholders(args)) {
      throw new Error(
        `${label} contains binary placeholders but no binaryAttachments were provided.`,
      );
    }
    return args;
  }
  if (containsSocketIoBinaryPlaceholders(args)) {
    validateSocketIoBinaryPlaceholders(args, attachments.length);
    return resolveSocketIoBinaryPlaceholders(args, attachments) as unknown[];
  }
  return [...args, ...attachments];
}

export class SocketIoManager<TSender = unknown> {
  private readonly connections = new Map<string, ManagedSocketIo<TSender>>();
  private readonly wsEntries = new Map<string, WsEntry<TSender>>();
  private readonly pendingWsEvents = new Map<string, WebSocketEventRow[]>();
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
    const withDefaults: SocketIoEventRow = {
      connectionId: managed.id,
      timestampMs: Date.now(),
      ...(managed.activeKind && event.transport === undefined
        ? { transport: managed.activeKind }
        : {}),
      ...(managed.lastExchangeId && event.exchangeId === undefined
        ? { exchangeId: managed.lastExchangeId }
        : {}),
      ...event,
    };
    this.emitEvent(managed.sender, withDefaults);
  }

  private onWsEvent(sender: TSender, event: WebSocketEventRow): void {
    const entry = this.wsEntries.get(event.connectionId);
    if (!entry) {
      if (
        event.kind === 'message' ||
        event.kind === 'control' ||
        ((event.kind === 'close' || event.kind === 'error') &&
          this.pendingWsEvents.has(event.connectionId))
      ) {
        const queued = this.pendingWsEvents.get(event.connectionId) ?? [];
        if (queued.length < 512) {
          queued.push(event);
          this.pendingWsEvents.set(event.connectionId, queued);
        }
      }
      return;
    }
    if (
      entry.sender !== sender &&
      event.kind !== 'close' &&
      event.kind !== 'error'
    ) {
      return;
    }
    entry.transport.handleEvent(event);
  }

  private registerWsTransport(
    managed: ManagedSocketIo<TSender>,
    transport: WsClientTransport,
  ): void {
    this.wsEntries.set(transport.wsId, {
      transport,
      sender: managed.sender,
      managedId: managed.id,
    });
  }

  private flushQueuedWsEvents(wsId: string): void {
    const queued = this.pendingWsEvents.get(wsId) ?? [];
    this.pendingWsEvents.delete(wsId);
    const entry = this.wsEntries.get(wsId);
    if (!entry) return;
    for (const event of queued) entry.transport.handleEvent(event);
  }

  private removeWsTransport(transport: EngineIoTransport | null): void {
    if (!(transport instanceof WsClientTransport)) return;
    this.wsEntries.delete(transport.wsId);
    this.pendingWsEvents.delete(transport.wsId);
  }

  private clearPingTimer(managed: ManagedSocketIo<TSender>): void {
    if (managed.pingTimer) {
      clearInterval(managed.pingTimer);
      managed.pingTimer = null;
    }
  }

  private closeTransport(managed: ManagedSocketIo<TSender>, transport: EngineIoTransport | null): void {
    if (!transport) return;
    this.removeWsTransport(transport);
    try {
      transport.close();
    } catch {
      // Ignore transport close errors during cleanup.
    }
  }

  private closeActiveTransport(managed: ManagedSocketIo<TSender>): void {
    this.clearPingTimer(managed);
    const probe = managed.probeTransport;
    managed.probeTransport = null;
    if (probe) this.closeTransport(managed, probe);
    const active = managed.activeTransport;
    managed.activeTransport = null;
    managed.pendingBinary = null;
    if (active) this.closeTransport(managed, active);
  }

  private applyRouteOptions(managed: ManagedSocketIo<TSender>): void {
    const proxy = managed.routeOptions.proxy;
    if (proxy) {
      managed.route = 'proxy';
      managed.proxyHost = proxy.host;
      managed.proxyPort = proxy.port;
      managed.fallbackReason = undefined;
    } else {
      managed.route = 'direct';
      managed.proxyHost = undefined;
      managed.proxyPort = undefined;
      managed.fallbackReason = managed.routeOptions.directReason;
    }
  }

  private applyWsResult(
    managed: ManagedSocketIo<TSender>,
    result: WebSocketConnectResult,
  ): void {
    managed.route = result.route;
    if (result.route === 'proxy') {
      managed.proxyHost = result.proxyHost;
      managed.proxyPort = result.proxyPort;
      managed.fallbackReason = undefined;
    } else {
      managed.proxyHost = undefined;
      managed.proxyPort = undefined;
      managed.fallbackReason = result.fallbackReason ?? managed.routeOptions.directReason;
    }
    if (result.exchangeId) managed.lastExchangeId = result.exchangeId;
  }

  private buildResult(
    managed: ManagedSocketIo<TSender>,
  ): SocketIoConnectResult {
    const handshake = managed.handshake;
    if (!handshake) {
      throw new Error('Socket.IO connected before the Engine.IO handshake.');
    }
    const transport = managed.activeKind ?? 'websocket';
    return {
      connectionId: managed.id,
      url: buildSocketIoEndpoint(managed.url, managed.version, transport),
      version: managed.version,
      engineVersion: managed.engineVersion,
      sid: handshake.sid,
      namespaces: managed.namespaces,
      pingInterval: handshake.pingInterval,
      pingTimeout: handshake.pingTimeout,
      maxPayload: handshake.maxPayload,
      upgrades: handshake.upgrades,
      responseHeaders: managed.responseHeaders,
      requestedTransport: managed.transportMode,
      transport,
      route: managed.route,
      ...(managed.route === 'proxy'
        ? { proxyHost: managed.proxyHost, proxyPort: managed.proxyPort }
        : managed.fallbackReason
          ? { fallbackReason: managed.fallbackReason }
          : {}),
      ...(managed.lastExchangeId ? { exchangeId: managed.lastExchangeId } : {}),
      ...(managed.upgraded ? { upgraded: true } : {}),
      ...(managed.upgradeError ? { upgradeError: managed.upgradeError } : {}),
      reconnect: managed.reconnect,
      reconnectMaxAttempts: managed.reconnectMaxAttempts,
    };
  }

  private createPendingConnect(managed: ManagedSocketIo<TSender>): PendingConnect {
    let resolve!: (result: SocketIoConnectResult) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<SocketIoConnectResult>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // Avoid unhandled rejections while connectTransport is still running.
    promise.catch(() => undefined);
    const timer = setTimeout(() => {
      if (managed.closedFinal || managed.closing) return;
      const error = new Error(
        `Socket.IO namespace connect timed out after ${managed.timeoutMs} ms`,
      );
      this.rejectPendingConnect(managed, error);
      this.handleConnectionError(managed, managed.generation, error.message);
    }, managed.timeoutMs);
    timer.unref?.();
    const pending: PendingConnect = { promise, resolve, reject, timer };
    managed.pendingConnect = pending;
    return pending;
  }

  private resolvePendingConnect(managed: ManagedSocketIo<TSender>): void {
    const pending = managed.pendingConnect;
    if (!pending) return;
    managed.pendingConnect = null;
    clearTimeout(pending.timer);
    let result: SocketIoConnectResult;
    try {
      result = this.buildResult(managed);
    } catch (error) {
      pending.reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    pending.resolve(result);
    if (
      managed.transportMode === 'auto' &&
      managed.activeKind === 'polling' &&
      managed.activeTransport instanceof EngineIoPollingTransport &&
      managed.handshake?.upgrades.includes('websocket')
    ) {
      void this.tryUpgradeToWebSocket(
        managed,
        managed.generation,
        managed.activeTransport,
      );
    }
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

  private openWsTransport(
    managed: ManagedSocketIo<TSender>,
    gen: number,
    wsResult: WebSocketConnectResult,
    probe: boolean,
  ): WsClientTransport {
    let transport!: WsClientTransport;
    transport = new WsClientTransport(
      wsResult.connectionId,
      this.wsManager as WebSocketManager<unknown>,
      managed.engineVersion,
      {
        onText: (text, exchangeId) => {
          if (exchangeId) managed.lastExchangeId = exchangeId;
          this.onTransportText(managed, gen, transport, text, exchangeId);
        },
        onBinary: (data, exchangeId) => {
          if (exchangeId) managed.lastExchangeId = exchangeId;
          this.onTransportBinary(managed, gen, transport, data, exchangeId);
        },
        onError: (error) => this.onTransportError(managed, gen, transport, error),
        onClose: (reason, code) =>
          this.onTransportClose(managed, gen, transport, reason, code),
      },
      wsResult.exchangeId ?? managed.lastExchangeId,
      probe,
    );
    this.registerWsTransport(managed, transport);
    return transport;
  }

  private async openWebSocketConnection(
    managed: ManagedSocketIo<TSender>,
    gen: number,
  ): Promise<void> {
    const endpointUrl = buildSocketIoEndpoint(
      managed.url,
      managed.version,
      'websocket',
    );
    const wsResult = await this.wsManager.connect(managed.sender, {
      url: endpointUrl,
      headers: managed.headers,
      timeoutMs: managed.timeoutMs,
      verifyTls: managed.verifyTls,
    }, managed.routeOptions);
    if (managed.closedFinal || managed.closing || managed.generation !== gen) {
      try {
        this.wsManager.close(wsResult.connectionId);
      } catch {
        // Ignore.
      }
      throw new Error('Socket.IO connection was closed before it opened.');
    }
    this.applyWsResult(managed, wsResult);
    managed.responseHeaders = wsResult.responseHeaders;
    const transport = this.openWsTransport(managed, gen, wsResult, false);
    managed.activeTransport = transport;
    managed.activeKind = 'websocket';
    this.flushQueuedWsEvents(wsResult.connectionId);
  }

  private async openPollingConnection(
    managed: ManagedSocketIo<TSender>,
    gen: number,
  ): Promise<void> {
    this.applyRouteOptions(managed);
    let transport!: EngineIoPollingTransport;
    transport = new EngineIoPollingTransport({
      rawUrl: managed.url,
      version: managed.version,
      headers: managed.headers,
      timeoutMs: managed.timeoutMs,
      verifyTls: managed.verifyTls,
      proxy: managed.routeOptions.proxy,
      returnExchangeId: !!managed.routeOptions.proxy,
      maxPacketBytes: SOCKETIO_DEFAULT_MAX_PACKET_BYTES,
      callbacks: {
        onHandshake: (handshake, responseHeaders, exchangeId) => {
          if (
            managed.closedFinal ||
            managed.closing ||
            managed.generation !== gen ||
            managed.activeTransport !== transport
          ) {
            return;
          }
          if (exchangeId) managed.lastExchangeId = exchangeId;
          this.handleEngineOpen(
            managed,
            gen,
            transport,
            handshake,
            responseHeaders,
            exchangeId,
          );
        },
        onText: (text, exchangeId) => {
          if (exchangeId) managed.lastExchangeId = exchangeId;
          this.onTransportText(managed, gen, transport, text, exchangeId);
        },
        onBinary: (data, exchangeId) => {
          if (exchangeId) managed.lastExchangeId = exchangeId;
          this.onTransportBinary(managed, gen, transport, data, exchangeId);
        },
        onError: (error) =>
          this.onTransportError(managed, gen, transport, error),
        onExchangeId: (exchangeId) => {
          if (
            !managed.closedFinal &&
            managed.generation === gen &&
            managed.activeTransport === transport
          ) {
            managed.lastExchangeId = exchangeId;
          }
        },
      },
    });
    managed.activeTransport = transport;
    managed.activeKind = 'polling';
    await transport.start();
    if (managed.closedFinal || managed.closing || managed.generation !== gen) {
      if (managed.activeTransport === transport) managed.activeTransport = null;
      this.closeTransport(managed, transport);
      throw new Error('Socket.IO connection was closed before it opened.');
    }
  }

  private async connectTransport(
    managed: ManagedSocketIo<TSender>,
    gen: number,
  ): Promise<void> {
    if (managed.transportMode === 'websocket') {
      await this.openWebSocketConnection(managed, gen);
      return;
    }
    if (managed.transportMode === 'polling') {
      await this.openPollingConnection(managed, gen);
      return;
    }
    try {
      await this.openWebSocketConnection(managed, gen);
    } catch (wsError) {
      if (
        managed.closedFinal ||
        managed.closing ||
        managed.generation !== gen
      ) {
        throw wsError;
      }
      this.closeActiveTransport(managed);
      managed.handshake = null;
      managed.connectedNamespaces.clear();
      managed.pendingBinary = null;
      const wsMessage = describeError(wsError);
      this.emitFor(managed, {
        kind: 'transport',
        transport: 'polling',
        text: `WebSocket transport failed (${wsMessage}); falling back to HTTP polling.`,
      });
      try {
        await this.openPollingConnection(managed, gen);
      } catch (pollError) {
        throw new Error(
          `WebSocket connection failed: ${wsMessage}; HTTP polling fallback failed: ${describeError(pollError)}`,
        );
      }
    }
  }

  private handleEngineOpen(
    managed: ManagedSocketIo<TSender>,
    gen: number,
    transport: EngineIoTransport,
    handshake: EngineIoHandshake,
    responseHeaders: Header[],
    exchangeId?: string,
  ): void {
    if (managed.closedFinal || managed.generation !== gen) return;
    if (managed.activeTransport !== transport) return;
    if (managed.handshake) {
      throw new Error('Received a duplicate Engine.IO handshake.');
    }
    managed.handshake = handshake;
    managed.responseHeaders = responseHeaders;
    if (exchangeId) managed.lastExchangeId = exchangeId;
    this.emitFor(managed, {
      kind: 'connect',
      direction: 'in',
      transport: transport.kind,
      text: `Engine.IO ${managed.engineVersion} session ${handshake.sid} (${transport.kind})`,
      ...(managed.handshake ? { handshake: this.buildResult(managed) } : {}),
    });
    void this.sendConnectNamespace(managed, gen, managed.firstNamespace).catch(
      (error) => {
        if (managed.closedFinal || managed.generation !== gen) return;
        const message = describeError(error);
        this.emitFor(managed, { kind: 'error', error: message });
        this.handleConnectionError(managed, gen, message);
      },
    );
    for (const namespace of managed.namespaces.slice(1)) {
      void this.sendConnectNamespace(managed, gen, namespace).catch((error) => {
        if (managed.closedFinal || managed.generation !== gen) return;
        this.emitFor(managed, {
          kind: 'error',
          namespace,
          error: describeError(error),
        });
      });
    }
    if (managed.version === 'v2') this.startV2Ping(managed);
  }

  private async sendConnectNamespace(
    managed: ManagedSocketIo<TSender>,
    gen: number,
    namespace: string,
  ): Promise<void> {
    if (managed.closedFinal || managed.generation !== gen) return;
    const packet = encodeSocketIoConnect(namespace, managed.auth);
    await this.sendRawText(managed, packet);
  }

  private async sendRawText(
    managed: ManagedSocketIo<TSender>,
    text: string,
  ): Promise<{ exchangeId?: string }> {
    if (managed.closedFinal || !managed.activeTransport) {
      throw new Error('Socket.IO connection is not open.');
    }
    if (Buffer.byteLength(text, 'utf8') > SOCKETIO_DEFAULT_MAX_PACKET_BYTES) {
      throw new Error('Socket.IO packet exceeds the maximum packet size.');
    }
    const result = await managed.activeTransport.sendPackets([
      { kind: 'text', text },
    ]);
    if (result.exchangeId) managed.lastExchangeId = result.exchangeId;
    return result;
  }

  private startV2Ping(managed: ManagedSocketIo<TSender>): void {
    this.clearPingTimer(managed);
    const interval = managed.handshake?.pingInterval ?? 0;
    if (!(interval > 0)) return;
    const delay = Math.max(50, Math.round(interval));
    managed.pingTimer = setInterval(() => {
      if (managed.closedFinal || !managed.connectedNamespaces.size) return;
      const gen = managed.generation;
      this.emitFor(managed, { kind: 'ping', direction: 'out', text: 'ping', size: 1 });
      void this.sendRawText(managed, encodeEngineIoPing()).catch((error) => {
        if (managed.closedFinal || managed.generation !== gen) return;
        const message = describeError(error);
        this.emitFor(managed, { kind: 'error', error: message });
        this.handleConnectionError(managed, gen, message);
      });
    }, delay);
    managed.pingTimer.unref?.();
  }

  private onTransportText(
    managed: ManagedSocketIo<TSender>,
    gen: number,
    transport: EngineIoTransport,
    text: string,
    exchangeId?: string,
  ): void {
    if (
      managed.closedFinal ||
      managed.generation !== gen ||
      managed.activeTransport !== transport
    ) {
      return;
    }
    if (exchangeId) managed.lastExchangeId = exchangeId;
    if (Buffer.byteLength(text, 'utf8') > SOCKETIO_DEFAULT_MAX_PACKET_BYTES) {
      const message = 'Socket.IO packet exceeds the maximum packet size.';
      this.emitFor(managed, { kind: 'error', error: message });
      this.handleConnectionError(managed, gen, message);
      return;
    }
    for (const frame of splitEngineIoPacketText(text)) {
      if (managed.closedFinal || managed.generation !== gen) return;
      try {
        this.handleEnginePacket(managed, gen, transport, frame, exchangeId);
      } catch (error) {
        const message = describeError(error);
        this.emitFor(managed, { kind: 'error', error: message });
        this.handleConnectionError(managed, gen, message);
        return;
      }
    }
  }

  private onTransportBinary(
    managed: ManagedSocketIo<TSender>,
    gen: number,
    transport: EngineIoTransport,
    data: Uint8Array,
    exchangeId?: string,
  ): void {
    if (
      managed.closedFinal ||
      managed.generation !== gen ||
      managed.activeTransport !== transport
    ) {
      return;
    }
    if (exchangeId) managed.lastExchangeId = exchangeId;
    try {
      this.handleBinaryAttachment(managed, data, exchangeId);
    } catch (error) {
      const message = describeError(error);
      this.emitFor(managed, { kind: 'error', error: message });
      this.handleConnectionError(managed, gen, message);
    }
  }

  private handleEnginePacket(
    managed: ManagedSocketIo<TSender>,
    gen: number,
    transport: EngineIoTransport,
    frame: string,
    exchangeId?: string,
  ): void {
    const engineType = frame.charCodeAt(0) - 48;
    if (engineType === ENGINE_IO_OPEN) {
      if (managed.handshake) {
        throw new Error('Received a duplicate Engine.IO handshake.');
      }
      const handshake = parseEngineIoHandshake(frame);
      this.handleEngineOpen(
        managed,
        gen,
        transport,
        handshake,
        managed.responseHeaders,
        exchangeId,
      );
      return;
    }
    if (engineType < 0 || engineType > 6) {
      throw new Error(`Unsupported Engine.IO packet type: ${frame[0] ?? ''}`);
    }
    if (engineType !== ENGINE_IO_MESSAGE) {
      if (engineType === ENGINE_IO_PING) {
        this.emitFor(managed, {
          kind: 'ping',
          direction: 'in',
          text: 'ping',
          size: 1,
          ...(exchangeId ? { exchangeId } : {}),
        });
        void this.sendRawText(managed, encodeEngineIoPong())
          .then(() => {
            if (managed.closedFinal || managed.generation !== gen) return;
            this.emitFor(managed, {
              kind: 'pong',
              direction: 'out',
              text: 'pong',
              size: 1,
            });
          })
          .catch((error) => {
            if (managed.closedFinal || managed.generation !== gen) return;
            const message = describeError(error);
            this.emitFor(managed, { kind: 'error', error: message });
            this.handleConnectionError(managed, gen, message);
          });
      } else if (engineType === ENGINE_IO_PONG) {
        this.emitFor(managed, {
          kind: 'pong',
          direction: 'in',
          text: 'pong',
          size: 1,
          ...(exchangeId ? { exchangeId } : {}),
        });
      } else if (engineType === ENGINE_IO_CLOSE) {
        if (managed.closing) {
          this.finish(managed, 'Client closed', 1000);
        } else {
          this.handleConnectionError(
            managed,
            gen,
            'Engine.IO close packet',
            1000,
          );
        }
      }
      // ENGINE_IO_UPGRADE / ENGINE_IO_NOOP are ignored.
      return;
    }

    const packet = parseSocketIoPacket(frame);
    if (packet.kind === 'engine') return;
    if (packet.kind === 'binary_event' || packet.kind === 'binary_ack') {
      if (managed.pendingBinary) {
        throw new Error(
          'Received a new Socket.IO binary packet before previous attachments arrived.',
        );
      }
      if (
        packet.attachments == null ||
        packet.attachments <= 0 ||
        packet.attachments > SOCKETIO_MAX_BINARY_ATTACHMENTS
      ) {
        throw new Error('Malformed Socket.IO binary packet attachments header.');
      }
      const rawArgs = packet.args ?? [];
      const limit = managed.handshake?.maxPayload != null
        ? Math.min(managed.handshake.maxPayload, SOCKETIO_DEFAULT_MAX_PACKET_BYTES)
        : SOCKETIO_DEFAULT_MAX_PACKET_BYTES;
      const argsBytes = Buffer.byteLength(JSON.stringify(rawArgs), 'utf8');
      if (argsBytes > limit) {
        throw new Error(`Socket.IO payload exceeds the ${limit} byte limit.`);
      }
      managed.pendingBinary = {
        kind: packet.kind,
        namespace: packet.namespace,
        ackId: packet.ackId,
        eventName: packet.kind === 'binary_event' ? packet.event : undefined,
        rawArgs,
        attachmentsCount: packet.attachments,
        received: [],
        totalBytes: argsBytes,
        exchangeId,
      };
      return;
    }
    if (managed.pendingBinary) {
      throw new Error(
        'Received a Socket.IO packet before all binary attachments arrived.',
      );
    }
    this.handleSocketIoPacket(managed, gen, packet, exchangeId);
  }

  private handleSocketIoPacket(
    managed: ManagedSocketIo<TSender>,
    gen: number,
    packet: Exclude<
      ReturnType<typeof parseSocketIoPacket>,
      { kind: 'engine' | 'binary_event' | 'binary_ack' }
    >,
    exchangeId?: string,
  ): void {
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
        ...(exchangeId ? { exchangeId } : {}),
        ...(managed.handshake ? { handshake: this.buildResult(managed) } : {}),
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
        ...(exchangeId ? { exchangeId } : {}),
      });
      if (managed.pendingConnect && packet.namespace === managed.firstNamespace) {
        const error = new Error(
          `Namespace ${packet.namespace} was disconnected before connecting.`,
        );
        this.rejectPendingConnect(managed, error);
        this.handleConnectionError(
          managed,
          gen,
          'Namespace disconnected during connect',
        );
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
        ...(exchangeId ? { exchangeId } : {}),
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
        ...(exchangeId ? { exchangeId } : {}),
      });
      return;
    }
    if (packet.kind === 'connect_error') {
      this.emitFor(managed, {
        kind: 'error',
        namespace: packet.namespace,
        error: packet.message,
        ...(exchangeId ? { exchangeId } : {}),
      });
      if (managed.pendingConnect && packet.namespace === managed.firstNamespace) {
        const error = new Error(packet.message);
        this.rejectPendingConnect(managed, error);
        this.handleConnectionError(managed, gen, packet.message);
      }
    }
  }

  private handleBinaryAttachment(
    managed: ManagedSocketIo<TSender>,
    data: Uint8Array,
    exchangeId?: string,
  ): void {
    const pending = managed.pendingBinary;
    if (!pending) {
      throw new Error('Received an unexpected Socket.IO binary attachment.');
    }
    if (exchangeId) {
      pending.exchangeId = exchangeId;
      managed.lastExchangeId = exchangeId;
    }
    const limit = managed.handshake?.maxPayload != null
      ? Math.min(managed.handshake.maxPayload, SOCKETIO_DEFAULT_MAX_PACKET_BYTES)
      : SOCKETIO_DEFAULT_MAX_PACKET_BYTES;
    if (data.length > limit || pending.totalBytes + data.length > limit) {
      managed.pendingBinary = null;
      throw new Error(`Socket.IO binary attachment exceeds the ${limit} byte limit.`);
    }
    pending.received.push(data);
    pending.totalBytes += data.length;
    if (pending.received.length < pending.attachmentsCount) return;
    if (pending.received.length > pending.attachmentsCount) {
      managed.pendingBinary = null;
      throw new Error('Received too many Socket.IO binary attachments.');
    }
    managed.pendingBinary = null;
    const resolved = resolveSocketIoBinaryPlaceholders(
      pending.rawArgs,
      pending.received,
    );
    const args = Array.isArray(resolved) ? resolved : pending.rawArgs;
    const argsJson = serializeSocketIoArgsForDisplay(args);
    if (pending.kind === 'binary_event') {
      if (!pending.eventName) {
        throw new Error('Socket.IO binary event is missing its event name.');
      }
      this.emitFor(managed, {
        kind: 'event',
        direction: 'in',
        namespace: pending.namespace,
        event: pending.eventName,
        argsJson,
        ...(pending.ackId != null ? { ackId: pending.ackId } : {}),
        size: Buffer.byteLength(argsJson, 'utf8'),
        binary: true,
        attachments: pending.attachmentsCount,
        ...(pending.exchangeId ? { exchangeId: pending.exchangeId } : {}),
      });
      return;
    }
    if (pending.ackId == null) {
      throw new Error('Socket.IO binary ACK packet is missing an ack id.');
    }
    this.emitFor(managed, {
      kind: 'ack',
      direction: 'in',
      namespace: pending.namespace,
      ackId: pending.ackId,
      argsJson,
      size: Buffer.byteLength(argsJson, 'utf8'),
      binary: true,
      attachments: pending.attachmentsCount,
      ...(pending.exchangeId ? { exchangeId: pending.exchangeId } : {}),
    });
  }

  private onTransportError(
    managed: ManagedSocketIo<TSender>,
    gen: number,
    transport: EngineIoTransport,
    error: Error,
  ): void {
    if (
      managed.closedFinal ||
      managed.generation !== gen ||
      managed.activeTransport !== transport
    ) {
      return;
    }
    const message = error.message || 'Socket.IO transport error.';
    this.emitFor(managed, { kind: 'error', error: message });
    this.handleConnectionError(managed, gen, message);
  }

  private onTransportClose(
    managed: ManagedSocketIo<TSender>,
    gen: number,
    transport: EngineIoTransport,
    reason: string,
    code: number,
  ): void {
    if (
      managed.closedFinal ||
      managed.generation !== gen ||
      managed.activeTransport !== transport
    ) {
      return;
    }
    if (managed.closing) {
      this.finish(managed, reason || 'Client closed', code || 1000);
      return;
    }
    this.handleConnectionError(managed, gen, reason || 'Connection closed', code);
  }

  private handleConnectionError(
    managed: ManagedSocketIo<TSender>,
    gen: number,
    reason: string,
    code = 1006,
  ): void {
    if (managed.closedFinal || managed.closing || managed.generation !== gen) {
      return;
    }
    this.closeActiveTransport(managed);
    managed.handshake = null;
    managed.connectedNamespaces.clear();
    managed.pendingBinary = null;
    if (managed.phase === 'initial') {
      this.rejectPendingConnect(managed, new Error(reason));
      this.finish(managed, reason, code);
      return;
    }
    if (managed.phase === 'reconnecting') {
      this.rejectPendingConnect(managed, new Error(reason));
      return;
    }
    if (
      managed.reconnect &&
      managed.reconnectAttempt < managed.reconnectMaxAttempts
    ) {
      this.scheduleReconnect(managed, reason);
      return;
    }
    this.finish(managed, reason, code);
  }

  private scheduleReconnect(
    managed: ManagedSocketIo<TSender>,
    reason: string,
  ): void {
    if (managed.closedFinal || managed.closing) return;
    const nextAttempt = managed.reconnectAttempt + 1;
    if (nextAttempt > managed.reconnectMaxAttempts) {
      this.finish(managed, reason, 1006);
      return;
    }
    managed.reconnectAttempt = nextAttempt;
    managed.phase = 'reconnecting';
    const delayMs = socketIoReconnectDelay(nextAttempt);
    const nextRetryAtMs = Date.now() + delayMs;
    this.emitFor(managed, {
      kind: 'reconnecting',
      transport: managed.activeKind ?? 'websocket',
      ...(managed.lastExchangeId
        ? { exchangeId: managed.lastExchangeId }
        : {}),
      text: `Connection lost (${reason}). Reconnecting in ${delayMs} ms (attempt ${nextAttempt}/${managed.reconnectMaxAttempts}).`,
      attempt: nextAttempt,
      maxAttempts: managed.reconnectMaxAttempts,
      delayMs,
      nextRetryAtMs,
    });
    managed.reconnectTimer = setTimeout(() => {
      managed.reconnectTimer = null;
      void this.attemptReconnect(managed, nextAttempt);
    }, delayMs);
    managed.reconnectTimer.unref?.();
  }

  private async attemptReconnect(
    managed: ManagedSocketIo<TSender>,
    attempt: number,
  ): Promise<void> {
    if (managed.closedFinal || managed.closing) return;
    this.closeActiveTransport(managed);
    managed.handshake = null;
    managed.responseHeaders = [];
    managed.connectedNamespaces.clear();
    managed.pendingBinary = null;
    managed.upgraded = false;
    managed.upgradeError = undefined;
    const gen = ++managed.generation;
    const pending = this.createPendingConnect(managed);
    try {
      await this.connectTransport(managed, gen);
      const result = await pending.promise;
      if (managed.closedFinal || managed.closing) return;
      managed.phase = 'connected';
      managed.reconnectAttempt = 0;
      this.emitFor(managed, {
        kind: 'transport',
        transport: managed.activeKind ?? 'websocket',
        text: `Reconnected (attempt ${attempt}) via ${managed.activeKind ?? 'websocket'}.`,
        handshake: result,
        ...(result.exchangeId ? { exchangeId: result.exchangeId } : {}),
      });
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.rejectPendingConnect(managed, failure);
      if (managed.closedFinal || managed.closing) return;
      this.closeActiveTransport(managed);
      managed.handshake = null;
      managed.connectedNamespaces.clear();
      managed.pendingBinary = null;
      const message = describeError(failure);
      if (managed.reconnectAttempt < managed.reconnectMaxAttempts) {
        this.scheduleReconnect(managed, message);
      } else {
        this.finish(managed, `Reconnect failed: ${message}`, 1006);
      }
    }
  }

  private finish(
    managed: ManagedSocketIo<TSender>,
    reason: string,
    code: number,
  ): void {
    if (managed.closedFinal) return;
    managed.closedFinal = true;
    if (managed.reconnectTimer) {
      clearTimeout(managed.reconnectTimer);
      managed.reconnectTimer = null;
    }
    this.rejectPendingConnect(managed, new Error(reason));
    this.closeActiveTransport(managed);
    this.connections.delete(managed.id);
    this.emitFor(managed, {
      kind: 'close',
      code: code || 1005,
      reason,
    });
  }

  async connect(
    sender: TSender,
    params: SocketIoConnectParams,
    options: ProxyConnectOptions = {},
  ): Promise<SocketIoConnectResult> {
    const rawUrl = typeof params?.url === 'string' ? params.url.trim() : '';
    const urlError = validateSocketIoUrl(rawUrl);
    if (urlError) throw new Error(urlError);
    const version = normalizeSocketIoVersion(params.version);
    const authParsed = parseSocketIoAuth(params.auth);
    if (authParsed.error) throw new Error(authParsed.error);
    const namespaces = parseSocketIoNamespaces(
      params.namespaces && params.namespaces.length > 0
        ? params.namespaces
        : ['/'],
    );
    if (namespaces.length > SOCKETIO_MAX_NAMESPACES) {
      throw new Error(`At most ${SOCKETIO_MAX_NAMESPACES} namespaces can be connected.`);
    }
    for (const namespace of namespaces) {
      const nsError = validateSocketIoNamespace(namespace);
      if (nsError) throw new Error(nsError);
    }
    const timeoutMs = normalizeTimeout(params.timeoutMs);
    const reconnect = params.reconnect === true;
    const reconnectMaxAttempts = normalizeReconnectAttempts(
      params.reconnectMaxAttempts,
    );
    const headers: Header[] = [];
    for (const header of params.headers ?? []) {
      if (!header) continue;
      const name = String(header.name ?? '').trim();
      if (!name) continue;
      headers.push({ name, value: String(header.value ?? '') });
    }
    const managed: ManagedSocketIo<TSender> = {
      id: crypto.randomUUID(),
      sender,
      url: rawUrl,
      version,
      engineVersion: version === 'v2' ? 3 : 4,
      auth: authParsed.auth,
      namespaces,
      firstNamespace: namespaces[0] ?? '/',
      transportMode: normalizeSocketIoTransportMode(params.transport),
      headers,
      verifyTls: params.verifyTls !== false,
      timeoutMs,
      reconnect,
      reconnectMaxAttempts,
      routeOptions: options,
      connectedNamespaces: new Set(),
      handshake: null,
      responseHeaders: [],
      activeTransport: null,
      activeKind: null,
      probeTransport: null,
      pendingBinary: null,
      closedFinal: false,
      closing: false,
      phase: 'initial',
      pendingConnect: null,
      nextAckId: 1,
      pingTimer: null,
      generation: 0,
      route: options.proxy ? 'proxy' : 'direct',
      proxyHost: options.proxy?.host,
      proxyPort: options.proxy?.port,
      fallbackReason: options.proxy ? undefined : options.directReason,
      lastExchangeId: undefined,
      upgraded: false,
      upgradeError: undefined,
      reconnectAttempt: 0,
      reconnectTimer: null,
    };
    this.connections.set(managed.id, managed);
    const gen = ++managed.generation;
    const pending = this.createPendingConnect(managed);
    try {
      await this.connectTransport(managed, gen);
      const result = await pending.promise;
      if (managed.closedFinal || managed.closing) {
        throw new Error('Socket.IO connection was closed before it opened.');
      }
      managed.phase = 'connected';
      managed.reconnectAttempt = 0;
      return result;
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(describeError(error));
      this.rejectPendingConnect(managed, failure);
      if (!managed.closedFinal) {
        this.closeActiveTransport(managed);
        managed.handshake = null;
        managed.connectedNamespaces.clear();
        this.finish(managed, failure.message, 1006);
      }
      throw failure;
    }
  }

  private async maybeUpgradeToWebSocket(
    managed: ManagedSocketIo<TSender>,
    gen: number,
    polling: EngineIoPollingTransport,
  ): Promise<void> {
    if (
      managed.closedFinal ||
      managed.closing ||
      managed.generation !== gen ||
      managed.activeTransport !== polling ||
      managed.transportMode !== 'auto'
    ) {
      return;
    }
    const handshake = managed.handshake;
    if (!handshake || !handshake.upgrades.includes('websocket')) return;
    let probe: WsClientTransport | null = null;
    const failUpgrade = (message: string) => {
      if (probe) {
        if (managed.probeTransport === probe) managed.probeTransport = null;
        this.closeTransport(managed, probe);
        probe = null;
      }
      if (
        managed.closedFinal ||
        managed.closing ||
        managed.generation !== gen ||
        managed.activeTransport !== polling
      ) {
        return;
      }
      managed.upgradeError = message;
      this.emitFor(managed, {
        kind: 'transport',
        transport: 'polling',
        text: `WebSocket upgrade failed (${message}); continuing on HTTP polling.`,
        ...(managed.handshake ? { handshake: this.buildResult(managed) } : {}),
      });
    };
    try {
      const endpoint = new URL(
        buildSocketIoEndpoint(managed.url, managed.version, 'websocket'),
      );
      endpoint.searchParams.set('sid', handshake.sid);
      const probeTimeout = Math.max(
        500,
        Math.min(managed.timeoutMs, PROBE_TIMEOUT_CAP_MS),
      );
      const wsResult = await this.wsManager.connect(
        managed.sender,
        {
          url: endpoint.toString(),
          headers: managed.headers,
          timeoutMs: probeTimeout,
          verifyTls: managed.verifyTls,
        },
        managed.routeOptions,
      );
      if (
        managed.closedFinal ||
        managed.closing ||
        managed.generation !== gen ||
        managed.activeTransport !== polling
      ) {
        try {
          this.wsManager.close(wsResult.connectionId);
        } catch {
          // Ignore.
        }
        return;
      }
      probe = this.openWsTransport(managed, gen, wsResult, true);
      managed.probeTransport = probe;
      this.flushQueuedWsEvents(wsResult.connectionId);
      const pong = probe.waitForProbePong(probeTimeout);
      await probe.sendPackets([{ kind: 'text', text: '2probe' }]);
      await pong;
      if (
        managed.closedFinal ||
        managed.closing ||
        managed.generation !== gen ||
        managed.activeTransport !== polling
      ) {
        if (probe) {
          if (managed.probeTransport === probe) managed.probeTransport = null;
          this.closeTransport(managed, probe);
        }
        return;
      }
      await probe.sendPackets([{ kind: 'text', text: String(ENGINE_IO_UPGRADE) }]);
      await polling.pauseForUpgrade?.(PROBE_PAUSE_GRACE_MS);
      if (
        managed.closedFinal ||
        managed.closing ||
        managed.generation !== gen ||
        managed.activeTransport !== polling
      ) {
        if (probe) {
          if (managed.probeTransport === probe) managed.probeTransport = null;
          this.closeTransport(managed, probe);
        }
        return;
      }
      const activeProbe = probe;
      managed.probeTransport = null;
      managed.activeTransport = activeProbe;
      managed.activeKind = 'websocket';
      managed.upgraded = true;
      managed.upgradeError = undefined;
      if (wsResult.exchangeId) managed.lastExchangeId = wsResult.exchangeId;
      this.applyWsResult(managed, wsResult);
      managed.responseHeaders = wsResult.responseHeaders;
      activeProbe.activate();
      // Stop the old polling transport now that the WS probe is active.
      this.closeTransport(managed, polling);
      this.emitFor(managed, {
        kind: 'transport',
        transport: 'websocket',
        text: `Transport upgraded to WebSocket (${managed.route === 'proxy' ? 'daemon proxy' : 'direct'}).`,
        handshake: this.buildResult(managed),
        ...(managed.lastExchangeId
          ? { exchangeId: managed.lastExchangeId }
          : {}),
      });
    } catch (error) {
      const message = describeError(error);
      this.closeActiveProbe(managed, probe);
      failUpgrade(message);
    }
  }

  private closeActiveProbe(
    managed: ManagedSocketIo<TSender>,
    probe: WsClientTransport | null,
  ): void {
    if (!probe) return;
    if (managed.probeTransport === probe) managed.probeTransport = null;
    this.closeTransport(managed, probe);
  }

  private async tryUpgradeToWebSocket(
    managed: ManagedSocketIo<TSender>,
    gen: number,
    polling: EngineIoPollingTransport,
  ): Promise<void> {
    try {
      await this.maybeUpgradeToWebSocket(managed, gen, polling);
    } catch (error) {
      if (managed.closedFinal || managed.closing || managed.generation !== gen) {
        return;
      }
      if (managed.activeTransport !== polling) return;
      managed.upgradeError = describeError(error);
      this.emitFor(managed, {
        kind: 'transport',
        transport: 'polling',
        text: `WebSocket upgrade failed (${managed.upgradeError}); continuing on HTTP polling.`,
        ...(managed.handshake ? { handshake: this.buildResult(managed) } : {}),
      });
    }
  }

  async emit(params: SocketIoEmitParams): Promise<void> {
    const managed = this.connections.get(params?.connectionId);
    if (!managed || managed.closedFinal || !managed.activeTransport) {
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
    const { args } = parseArgsJson(params.argsJson, 'Socket.IO event arguments');
    const attachments = parseBinaryAttachments(params.binaryAttachments);
    const processedArgs = attachBinaryArgs(args, attachments, 'Socket.IO event arguments');
    const limit =
      managed.handshake?.maxPayload != null
        ? Math.min(managed.handshake.maxPayload, SOCKETIO_DEFAULT_MAX_PACKET_BYTES)
        : SOCKETIO_DEFAULT_MAX_PACKET_BYTES;
    let ackId: number | undefined;
    if (params.ack) {
      if (managed.nextAckId > 2_000_000_000) managed.nextAckId = 1;
      ackId = managed.nextAckId++;
    }
    const encoded = encodeSocketIoEventPacket(namespace, event, processedArgs, ackId);
    const totalSize =
      Buffer.byteLength(encoded.text, 'utf8') +
      encoded.attachments.reduce((sum, entry) => sum + entry.length, 0);
    if (totalSize > limit) {
      throw new Error(`Socket.IO event exceeds the ${limit} byte payload limit.`);
    }
    const packets: EngineIoOutgoingPacket[] = [
      { kind: 'text', text: encoded.text },
      ...encoded.attachments.map((data) => ({ kind: 'binary' as const, data })),
    ];
    const result = await this.sendPacketsCurrent(managed, packets);
    const argsJson = serializeSocketIoArgsForDisplay(processedArgs);
    this.emitFor(managed, {
      kind: 'event',
      direction: 'out',
      namespace,
      event,
      argsJson,
      ...(ackId != null ? { ackId } : {}),
      size: Buffer.byteLength(argsJson, 'utf8'),
      ...(encoded.binary
        ? { binary: true, attachments: encoded.attachments.length }
        : {}),
      ...(result.exchangeId ? { exchangeId: result.exchangeId } : {}),
    });
  }

  private async sendPacketsCurrent(
    managed: ManagedSocketIo<TSender>,
    packets: EngineIoOutgoingPacket[],
  ): Promise<{ exchangeId?: string }> {
    if (managed.closedFinal || !managed.activeTransport) {
      throw new Error('Socket.IO connection is not open.');
    }
    const transport = managed.activeTransport;
    const result = await transport.sendPackets(packets);
    if (result.exchangeId) managed.lastExchangeId = result.exchangeId;
    return result;
  }

  async ack(params: SocketIoAckParams): Promise<void> {
    const managed = this.connections.get(params?.connectionId);
    if (!managed || managed.closedFinal || !managed.activeTransport) {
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
    const { args } = parseArgsJson(params.argsJson, 'Socket.IO ack arguments');
    const attachments = parseBinaryAttachments(params.binaryAttachments);
    const processedArgs = attachBinaryArgs(args, attachments, 'Socket.IO ack arguments');
    const encoded = encodeSocketIoAckPacket(namespace, params.ackId, processedArgs);
    const limit =
      managed.handshake?.maxPayload != null
        ? Math.min(managed.handshake.maxPayload, SOCKETIO_DEFAULT_MAX_PACKET_BYTES)
        : SOCKETIO_DEFAULT_MAX_PACKET_BYTES;
    const totalSize =
      Buffer.byteLength(encoded.text, 'utf8') +
      encoded.attachments.reduce((sum, entry) => sum + entry.length, 0);
    if (totalSize > limit) {
      throw new Error(`Socket.IO ack exceeds the ${limit} byte payload limit.`);
    }
    const packets: EngineIoOutgoingPacket[] = [
      { kind: 'text', text: encoded.text },
      ...encoded.attachments.map((data) => ({ kind: 'binary' as const, data })),
    ];
    const result = await this.sendPacketsCurrent(managed, packets);
    const argsJson = serializeSocketIoArgsForDisplay(processedArgs);
    this.emitFor(managed, {
      kind: 'ack',
      direction: 'out',
      namespace,
      ackId: params.ackId,
      argsJson,
      size: Buffer.byteLength(argsJson, 'utf8'),
      ...(encoded.binary
        ? { binary: true, attachments: encoded.attachments.length }
        : {}),
      ...(result.exchangeId ? { exchangeId: result.exchangeId } : {}),
    });
  }

  close(connectionId: string): void {
    const managed = this.connections.get(connectionId);
    if (!managed || managed.closedFinal) return;
    managed.closing = true;
    if (managed.reconnectTimer) {
      clearTimeout(managed.reconnectTimer);
      managed.reconnectTimer = null;
    }
    const disconnectPackets = [...managed.connectedNamespaces].map((namespace) =>
      encodeSocketIoDisconnect(namespace),
    );
    if (!managed.activeTransport) {
      this.finish(managed, 'Client closed', 1000);
      return;
    }
    void (async () => {
      for (const packet of disconnectPackets) {
        if (managed.closedFinal) return;
        try {
          await this.sendRawText(managed, packet);
        } catch {
          // Best effort namespace disconnect before closing the transport.
        }
      }
      if (managed.closedFinal) return;
      this.closeActiveTransport(managed);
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
