import crypto from 'node:crypto';
import net from 'node:net';
import type { Socket } from 'node:net';
import { isIP } from 'node:net';
import tls from 'node:tls';
import type {
  MqttAuthResponseParams,
  MqttConnectParams,
  MqttConnectResult,
  MqttEventRow,
  MqttPublishParams,
  MqttReauthenticateParams,
  MqttPublishResult,
  MqttSubackRow,
  MqttSubscribeParams,
  MqttTransportScheme,
  MqttUnsubackRow,
  MqttUnsubscribeParams,
  MqttUserProperty,
  MqttWillParams,
} from '../shared/contract';
import {
  MQTT_CONNACK_REASONS,
  MQTT_DEFAULT_MAX_PACKET_BYTES,
  MqttStreamDecoder,
  decodeMqttPayloadInput,
  encodeMqttPacket,
  mqttBytesToBase64,
  mqttPayloadIsUtf8Text,
  mqttReasonName,
  parseMqttBrokerUrl,
  validateMqttTopicFilter,
  validateMqttTopicName,
  type MqttAuthPacket,
  type MqttConnectPacket,
  type MqttPacket,
  type MqttProperties,
  type MqttProtocolVersion,
  type MqttPublishPacket,
  type MqttQos,
  type MqttSubscription,
  type MqttWill,
} from '../shared/mqtt-protocol';
import { WS_OPCODE_BINARY, WS_OPCODE_TEXT } from '../shared/ws-protocol';
import { WebSocketManager, type WebSocketConnectOptions } from './websocket';
import { openRawProxyTunnel, type ProxyRouteConfig } from './proxy-route';

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const MAX_CONNECT_TIMEOUT_MS = 5 * 60_000;
const MAX_SUBSCRIPTIONS_PER_REQUEST = 100;
const MAX_PENDING_OPERATIONS = 1024;

export type MqttAuthPhase = 'connect' | 'reauthenticate';

export interface MqttAuthChallenge {
  connectionId: string;
  challengeId: string;
  phase: MqttAuthPhase;
  step: number;
  method: string;
  /** Server AUTH Authentication Data (may be empty). */
  data: Uint8Array;
  dataBase64: string;
  reasonCode: number;
  /** Aborted when the connection closes, times out or the challenge is cancelled. */
  signal: AbortSignal;
}

export type MqttAuthHandlerResult =
  | Uint8Array
  | string
  | { data?: string; dataBase64?: string; encoding?: 'text' | 'base64' | 'hex'; cancel?: boolean }
  | null
  | undefined;

export type MqttAuthHandler = (
  challenge: MqttAuthChallenge,
) => Promise<MqttAuthHandlerResult> | MqttAuthHandlerResult;

export interface MqttConnectOptions {
  /** Route the MQTT connection through the daemon's local HTTP proxy. */
  proxy?: ProxyRouteConfig;
  /** Set when the caller had to fall back to a direct connection. */
  directReason?: string;
  /**
   * Optional programmatic response hook for MQTT 5 enhanced authentication
   * challenges (SCRAM, Kerberos, custom SASL, ...). When omitted, the manager
   * emits an auth challenge event and waits for `respondAuth(...)`.
   */
  authHandler?: MqttAuthHandler;
}

interface PendingAuthWait {
  challengeId: string;
  controller: AbortController;
  resolve: (result: MqttAuthHandlerResult) => void;
  reject: (error: Error) => void;
  external: boolean;
}

interface PendingReauth {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingConnect {
  resolve: (result: MqttConnectResult) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingSubscribe {
  topics: MqttSubscription[];
  resolve: (rows: MqttSubackRow[]) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingUnsubscribe {
  topics: string[];
  resolve: (rows: MqttUnsubackRow[]) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingPublish {
  stage: 'puback' | 'pubrec' | 'pubcomp';
  packet: MqttPublishPacket;
  resolve: (result: MqttPublishResult) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingPing {
  auto: boolean;
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface StoredPublish {
  packetId: number;
  packet: MqttPublishPacket;
  stage: 'puback' | 'pubrec' | 'pubcomp';
}

interface MqttSessionState {
  key: string;
  outbound: Map<number, StoredPublish>;
  inboundQos2: Set<number>;
  nextPacketId: number;
  expiryTimer: NodeJS.Timeout | null;
}

type ManagedTransport =
  | { kind: 'tcp'; socket: Socket }
  | { kind: 'ws'; wsId: string };

interface ManagedMqtt<TSender> {
  id: string;
  sender: TSender;
  url: string;
  scheme: MqttTransportScheme;
  transport: ManagedTransport | null;
  decoder: MqttStreamDecoder;
  maxPacketBytes: number;
  clientId: string;
  keepalive: number;
  protocolVersion: MqttProtocolVersion;
  cleanSession: boolean;
  sessionExpiryInterval: number;
  sessionKey: string;
  sessionState: MqttSessionState;
  serverReceiveMaximum: number;
  timeoutMs: number;
  connected: boolean;
  closing: boolean;
  closedFinal: boolean;
  sessionPresent: boolean;
  pendingConnect: PendingConnect | null;
  pendingSubscribes: Map<number, PendingSubscribe>;
  pendingUnsubscribes: Map<number, PendingUnsubscribe>;
  pendingPublishes: Map<number, PendingPublish>;
  pendingPing: PendingPing | null;
  keepaliveTimer: NodeJS.Timeout | null;
  nextPacketId: number;
  inboundQos2: Set<number>;
  inboundTopicAliases: Map<number, string>;
  route: 'proxy' | 'direct';
  proxyHost?: string;
  proxyPort?: number;
  exchangeId?: string;
  fallbackReason?: string;
  willConfigured: boolean;
  authMethod?: string;
  authHandler?: MqttAuthHandler;
  authPhase: MqttAuthPhase | null;
  authState: 'idle' | 'awaiting-server' | 'awaiting-client' | 'success';
  authSuccessSeen: boolean;
  authStep: number;
  pendingAuth: PendingAuthWait | null;
  pendingReauth: PendingReauth | null;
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

function normalizeKeepalive(value: number | undefined): number {
  if (value == null) return 60;
  if (!Number.isFinite(value)) throw new Error('MQTT keepalive must be a number.');
  const rounded = Math.round(value);
  if (rounded < 0 || rounded > 65535) {
    throw new Error('MQTT keepalive must be between 0 and 65535 seconds.');
  }
  return rounded;
}

function normalizeQos(value: unknown): MqttQos {
  if (value === 0 || value === 1 || value === 2) return value;
  throw new Error('MQTT QoS must be 0, 1 or 2.');
}

function normalizeProtocolVersion(value: unknown): MqttProtocolVersion {
  if (value === undefined || value === null) return 4;
  if (value === 4 || value === 5) return value;
  throw new Error('MQTT protocol version must be 4 (3.1.1) or 5 (5.0).');
}

function normalizeUint32(
  value: unknown,
  fallback: number,
  label: string,
): number {
  if (value === undefined || value === null) return fallback;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > 0xffff_ffff
  ) {
    throw new Error(`${label} must be an integer between 0 and 4294967295.`);
  }
  return value;
}

function normalizeUint16(
  value: unknown,
  fallback: number,
  label: string,
  min = 0,
): number {
  if (value === undefined || value === null) return fallback;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < min ||
    value > 0xffff
  ) {
    throw new Error(`${label} must be an integer between ${min} and 65535.`);
  }
  return value;
}

function normalizeUserProperties(
  raw: MqttUserProperty[] | undefined,
  label: string,
): MqttUserProperty[] | undefined {
  if (raw == null) return undefined;
  if (!Array.isArray(raw)) throw new Error(`${label} must be an array.`);
  const out: MqttUserProperty[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry.key !== 'string' || entry.key.length === 0) {
      throw new Error(`${label} require a non-empty key.`);
    }
    out.push({ key: entry.key, value: String(entry.value ?? '') });
  }
  return out.length > 0 ? out : undefined;
}

function encodeCorrelationData(
  value: string | undefined,
  label: string,
): Uint8Array | undefined {
  if (value == null || value === '') return undefined;
  return new TextEncoder().encode(value);
}

function buildWill(will: MqttWillParams | undefined, version: MqttProtocolVersion): MqttWill | undefined {
  if (!will) return undefined;
  const topic = String(will.topic ?? '').trim();
  validateMqttTopicName(topic);
  const qos = normalizeQos(will.qos);
  const payload = decodeMqttPayloadInput(
    String(will.payload ?? ''),
    will.payloadEncoding ?? 'text',
  );
  if (version !== 5) {
    return { topic, payload, qos, retain: will.retain === true };
  }
  const props = will.properties ?? {};
  const properties: MqttProperties = {};
  if (props.willDelayInterval !== undefined) {
    properties.willDelayInterval = normalizeUint32(
      props.willDelayInterval,
      0,
      'MQTT will delay interval',
    );
  }
  if (props.payloadFormatIndicator !== undefined) {
    if (props.payloadFormatIndicator !== 0 && props.payloadFormatIndicator !== 1) {
      throw new Error('MQTT will payload format indicator must be 0 or 1.');
    }
    properties.payloadFormatIndicator = props.payloadFormatIndicator;
  }
  if (props.messageExpiryInterval !== undefined) {
    properties.messageExpiryInterval = normalizeUint32(
      props.messageExpiryInterval,
      0,
      'MQTT will message expiry interval',
    );
  }
  if (props.contentType) properties.contentType = String(props.contentType);
  if (props.responseTopic) {
    const responseTopic = String(props.responseTopic).trim();
    validateMqttTopicName(responseTopic);
    properties.responseTopic = responseTopic;
  }
  const correlation = encodeCorrelationData(
    props.correlationData,
    'MQTT will correlation data',
  );
  if (correlation) properties.correlationData = correlation;
  const userProperties = normalizeUserProperties(
    props.userProperties,
    'MQTT will user properties',
  );
  if (userProperties) properties.userProperties = userProperties;
  return {
    topic,
    payload,
    qos,
    retain: will.retain === true,
    ...(Object.keys(properties).length > 0 ? { properties } : {}),
  };
}

function summarizeMqttProperties(properties: MqttProperties | undefined): string {
  if (!properties) return '';
  const parts: string[] = [];
  if (properties.sessionExpiryInterval !== undefined) {
    parts.push(`sessionExpiry=${properties.sessionExpiryInterval}s`);
  }
  if (properties.receiveMaximum !== undefined) {
    parts.push(`receiveMax=${properties.receiveMaximum}`);
  }
  if (properties.maximumPacketSize !== undefined) {
    parts.push(`maxPacketSize=${properties.maximumPacketSize}`);
  }
  if (properties.topicAliasMaximum !== undefined) {
    parts.push(`topicAliasMax=${properties.topicAliasMaximum}`);
  }
  if (properties.topicAlias !== undefined) {
    parts.push(`topicAlias=${properties.topicAlias}`);
  }
  if (properties.willDelayInterval !== undefined) {
    parts.push(`willDelay=${properties.willDelayInterval}s`);
  }
  if (properties.messageExpiryInterval !== undefined) {
    parts.push(`messageExpiry=${properties.messageExpiryInterval}s`);
  }
  if (properties.payloadFormatIndicator !== undefined) {
    parts.push(`payloadFormat=${properties.payloadFormatIndicator}`);
  }
  if (properties.contentType) parts.push(`contentType=${properties.contentType}`);
  if (properties.responseTopic) parts.push(`responseTopic=${properties.responseTopic}`);
  if (properties.correlationData) {
    parts.push(`correlationData=${properties.correlationData.length}B`);
  }
  if (properties.reasonString) parts.push(`reason=${properties.reasonString}`);
  if (properties.userProperties?.length) {
    parts.push(
      `userProperties=${properties.userProperties
        .map((entry) => `${entry.key}=${entry.value}`)
        .join(',')}`,
    );
  }
  if (properties.assignedClientIdentifier) {
    parts.push(`assignedClientId=${properties.assignedClientIdentifier}`);
  }
  if (properties.serverKeepAlive !== undefined) {
    parts.push(`serverKeepAlive=${properties.serverKeepAlive}`);
  }
  if (properties.reasonString === undefined && properties.responseInformation) {
    parts.push(`responseInfo=${properties.responseInformation}`);
  }
  if (properties.authenticationMethod) {
    parts.push(`authMethod=${properties.authenticationMethod}`);
  }
  if (properties.authenticationData) {
    parts.push(`authData=${properties.authenticationData.length}B`);
  }
  return parts.join(' · ');
}

function payloadEventFields(bytes: Uint8Array): Pick<
  MqttEventRow,
  'payload' | 'payloadBase64' | 'payloadFormat' | 'size'
> {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  const format = mqttPayloadIsUtf8Text(bytes) ? 'text' : 'binary';
  return {
    payload: text,
    payloadBase64: mqttBytesToBase64(bytes),
    payloadFormat: format,
    size: bytes.length,
  };
}

function normalizeAuthResponse(
  value: MqttAuthHandlerResult,
): Uint8Array | null {
  if (value == null) return null;
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'string') {
    return decodeMqttPayloadInput(value, 'text');
  }
  if (typeof value === 'object') {
    if (value.cancel === true) return null;
    if (typeof value.dataBase64 === 'string') {
      return decodeMqttPayloadInput(value.dataBase64, 'base64');
    }
    if (typeof value.data === 'string') {
      return decodeMqttPayloadInput(value.data, value.encoding ?? 'text');
    }
  }
  throw new Error('MQTT authentication handler returned an unsupported response.');
}

function sessionKeyFor(
  protocolVersion: MqttProtocolVersion,
  scheme: string,
  hostname: string,
  port: number,
  path: string,
  clientId: string,
): string {
  return `${protocolVersion}|${scheme}|${hostname.toLowerCase()}|${port}|${path}|${clientId}`;
}

function newSessionState(key: string): MqttSessionState {
  return {
    key,
    outbound: new Map(),
    inboundQos2: new Set(),
    nextPacketId: 1,
    expiryTimer: null,
  };
}

export class MqttManager<TSender = unknown> {
  private readonly connections = new Map<string, ManagedMqtt<TSender>>();
  private readonly sessions = new Map<string, MqttSessionState>();
  private readonly wsByWsId = new Map<string, ManagedMqtt<TSender>>();
  private readonly pendingWsEvents = new Map<
    string,
    import('../shared/contract').WebSocketEventRow[]
  >();
  private readonly wsManager: WebSocketManager<TSender>;

  constructor(
    private readonly emitEvent: (sender: TSender, event: MqttEventRow) => void,
  ) {
    this.wsManager = new WebSocketManager<TSender>((sender, event) => {
      this.onWsEvent(sender, event);
    });
  }

  private emitFor(
    managed: ManagedMqtt<TSender>,
    event: Omit<MqttEventRow, 'connectionId' | 'timestampMs'>,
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
      return;
    }
    if (event.kind === 'message' && event.direction === 'in') {
      if (event.opcode === WS_OPCODE_BINARY && event.payloadBase64) {
        const bytes = new Uint8Array(Buffer.from(event.payloadBase64, 'base64'));
        this.onStreamData(managed, bytes);
      } else if (event.opcode === WS_OPCODE_TEXT) {
        this.handleWsTextFrame(managed, event.text ?? '');
      }
      return;
    }
    if (event.kind === 'error') {
      const message = event.error || 'MQTT WebSocket transport error.';
      this.emitFor(managed, { kind: 'error', error: message });
      this.finish(managed, message, 1006);
      return;
    }
    if (event.kind === 'close') {
      if (!managed.closedFinal) {
        this.finish(
          managed,
          managed.closing ? 'Client closed' : event.reason || 'Connection closed',
          managed.closing ? 1000 : event.code ?? 1006,
        );
      }
    }
  }

  private handleWsTextFrame(managed: ManagedMqtt<TSender>, text: string): void {
    // Some MQTT-over-WebSocket implementations accidentally send base64 text.
    if (!text) return;
    const raw = text.trim();
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(raw) && raw.length % 4 === 0) {
      this.onStreamData(managed, new Uint8Array(Buffer.from(raw, 'base64')));
      return;
    }
    this.emitFor(managed, {
      kind: 'error',
      error: 'MQTT over WebSocket expects binary frames.',
    });
  }

  private onStreamData(managed: ManagedMqtt<TSender>, bytes: Uint8Array): void {
    if (managed.closedFinal) return;
    let packets: MqttPacket[];
    try {
      packets = managed.decoder.push(bytes);
    } catch (error) {
      this.failConnection(managed, describeError(error));
      return;
    }
    for (const packet of packets) {
      if (managed.closedFinal) return;
      try {
        this.handlePacket(managed, packet);
      } catch (error) {
        this.failConnection(managed, describeError(error));
        return;
      }
    }
  }

  private attachTcpSocket(managed: ManagedMqtt<TSender>, socket: Socket): void {
    managed.decoder.reset();
    socket.on('data', (chunk: Buffer) => {
      if (managed.closedFinal) return;
      this.onStreamData(
        managed,
        new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
      );
    });
    socket.on('error', (error) => {
      const message = describeError(error);
      if (managed.closedFinal) return;
      this.emitFor(managed, { kind: 'error', error: message });
      this.finish(managed, message, 1006);
    });
    socket.on('end', () => {
      if (!managed.closedFinal) {
        this.finish(
          managed,
          managed.closing ? 'Client closed' : 'Broker closed the connection',
          managed.closing ? 1000 : 1006,
        );
      }
    });
    socket.on('close', () => {
      if (!managed.closedFinal) {
        this.finish(
          managed,
          managed.closing ? 'Client closed' : 'Connection closed',
          managed.closing ? 1000 : 1006,
        );
      }
    });
  }

  private failConnection(managed: ManagedMqtt<TSender>, message: string): void {
    if (managed.closedFinal) return;
    this.emitFor(managed, { kind: 'error', error: message });
    this.finish(managed, message, 1006);
  }

  private shouldPersistSession(managed: ManagedMqtt<TSender>): boolean {
    if (managed.protocolVersion === 4) return !managed.cleanSession;
    return managed.sessionExpiryInterval > 0;
  }

  private clearStoredSession(key: string): void {
    const existing = this.sessions.get(key);
    if (!existing) return;
    if (existing.expiryTimer) {
      clearTimeout(existing.expiryTimer);
      existing.expiryTimer = null;
    }
    this.sessions.delete(key);
  }

  private scheduleSessionExpiry(managed: ManagedMqtt<TSender>): void {
    if (managed.protocolVersion !== 5) return;
    const state = managed.sessionState;
    if (state.expiryTimer) {
      clearTimeout(state.expiryTimer);
      state.expiryTimer = null;
    }
    if (managed.sessionExpiryInterval === 0xffff_ffff) return;
    const delayMs = Math.max(0, managed.sessionExpiryInterval * 1000);
    const timer = setTimeout(() => {
      state.expiryTimer = null;
      if (this.sessions.get(state.key) === state) {
        this.sessions.delete(state.key);
      }
    }, delayMs);
    timer.unref?.();
    state.expiryTimer = timer;
  }

  private persistPendingSession(managed: ManagedMqtt<TSender>): void {
    const state = managed.sessionState;
    for (const [packetId, pending] of managed.pendingPublishes) {
      if (pending.packet.qos === 0) continue;
      state.outbound.set(packetId, {
        packetId,
        packet: pending.packet,
        stage: pending.stage,
      });
    }
    state.nextPacketId = managed.nextPacketId;
    if (this.shouldPersistSession(managed)) {
      if (state.expiryTimer) {
        clearTimeout(state.expiryTimer);
        state.expiryTimer = null;
      }
      this.sessions.set(state.key, state);
      this.scheduleSessionExpiry(managed);
    } else if (this.sessions.get(state.key) === state) {
      if (state.expiryTimer) clearTimeout(state.expiryTimer);
      state.expiryTimer = null;
      this.sessions.delete(state.key);
    }
  }

  private abortPendingAuth(managed: ManagedMqtt<TSender>, reason: string): void {
    const pending = managed.pendingAuth;
    if (!pending) return;
    managed.pendingAuth = null;
    managed.authState = 'idle';
    pending.controller.abort();
    pending.reject(new Error(reason));
  }

  private finish(managed: ManagedMqtt<TSender>, reason: string, code: number): void {
    if (managed.closedFinal) return;
    managed.closedFinal = true;
    managed.connected = false;
    if (managed.keepaliveTimer) {
      clearTimeout(managed.keepaliveTimer);
      managed.keepaliveTimer = null;
    }
    this.abortPendingAuth(managed, reason);
    if (managed.pendingReauth) {
      const pending = managed.pendingReauth;
      managed.pendingReauth = null;
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    this.persistPendingSession(managed);
    if (managed.pendingConnect) {
      const pending = managed.pendingConnect;
      managed.pendingConnect = null;
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    for (const pending of managed.pendingSubscribes.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    managed.pendingSubscribes.clear();
    for (const pending of managed.pendingUnsubscribes.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    managed.pendingUnsubscribes.clear();
    for (const pending of managed.pendingPublishes.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    managed.pendingPublishes.clear();
    if (managed.pendingPing) {
      clearTimeout(managed.pendingPing.timer);
      managed.pendingPing.reject(new Error(reason));
      managed.pendingPing = null;
    }
    managed.inboundTopicAliases.clear();
    this.connections.delete(managed.id);
    const transport = managed.transport;
    managed.transport = null;
    if (transport?.kind === 'tcp') {
      try {
        transport.socket.destroy();
      } catch {
        // Ignore.
      }
    } else if (transport?.kind === 'ws') {
      this.wsByWsId.delete(transport.wsId);
      this.pendingWsEvents.delete(transport.wsId);
      try {
        this.wsManager.close(transport.wsId);
      } catch {
        // Ignore.
      }
    }
    this.emitFor(managed, {
      kind: 'close',
      code: code || 1005,
      reason,
    });
  }

  private async writePacket(
    managed: ManagedMqtt<TSender>,
    packet: MqttPacket,
  ): Promise<void> {
    if (managed.closedFinal || !managed.transport) {
      throw new Error('MQTT connection is not open.');
    }
    const bytes = encodeMqttPacket(packet, managed.maxPacketBytes, {
      protocolVersion: managed.protocolVersion,
    });
    const transport = managed.transport;
    if (transport.kind === 'tcp') {
      const socket = transport.socket;
      if (socket.destroyed || !socket.writable) {
        throw new Error('MQTT connection is not open.');
      }
      await new Promise<void>((resolve, reject) => {
        socket.write(Buffer.from(bytes), (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    } else {
      await this.wsManager.send({
        connectionId: transport.wsId,
        kind: 'binary',
        payload: Buffer.from(bytes).toString('base64'),
      });
    }
    if (managed.connected) this.resetKeepalive(managed);
  }

  private resetKeepalive(managed: ManagedMqtt<TSender>): void {
    if (managed.keepaliveTimer) {
      clearTimeout(managed.keepaliveTimer);
      managed.keepaliveTimer = null;
    }
    if (
      managed.closedFinal ||
      !managed.connected ||
      managed.keepalive <= 0
    ) {
      return;
    }
    const delay = Math.max(50, managed.keepalive * 1000);
    managed.keepaliveTimer = setTimeout(() => {
      managed.keepaliveTimer = null;
      if (managed.closedFinal || !managed.connected) return;
      if (managed.pendingPing) return;
      void this.sendPing(managed, true).catch(() => undefined);
    }, delay);
    managed.keepaliveTimer.unref?.();
  }

  private rejectPendingConnect(
    managed: ManagedMqtt<TSender>,
    error: Error,
  ): void {
    const pending = managed.pendingConnect;
    if (!pending) return;
    managed.pendingConnect = null;
    clearTimeout(pending.timer);
    pending.reject(error);
  }

  private allocatePacketId(managed: ManagedMqtt<TSender>): number {
    for (let attempts = 0; attempts < 65535; attempts += 1) {
      const id = managed.nextPacketId;
      managed.nextPacketId = id >= 65535 ? 1 : id + 1;
      if (
        !managed.pendingSubscribes.has(id) &&
        !managed.pendingUnsubscribes.has(id) &&
        !managed.pendingPublishes.has(id) &&
        !managed.sessionState.outbound.has(id)
      ) {
        return id;
      }
    }
    throw new Error('No MQTT packet identifiers are available.');
  }

  private publishTimeout(
    managed: ManagedMqtt<TSender>,
    packetId: number,
    pending: PendingPublish,
  ): NodeJS.Timeout {
    const timer = setTimeout(() => {
      const current = managed.pendingPublishes.get(packetId);
      if (!current || current !== pending) return;
      managed.pendingPublishes.delete(packetId);
      managed.sessionState.outbound.delete(packetId);
      const error = new Error(
        `MQTT publish ${packetId} timed out waiting for acknowledgement.`,
      );
      pending.reject(error);
    }, managed.timeoutMs);
    timer.unref?.();
    return timer;
  }

  private makeReplayPending(
    managed: ManagedMqtt<TSender>,
    packetId: number,
    packet: MqttPublishPacket,
    stage: PendingPublish['stage'],
  ): PendingPublish {
    let resolvePublish!: (result: MqttPublishResult) => void;
    let rejectPublish!: (error: Error) => void;
    const promise = new Promise<MqttPublishResult>((resolve, reject) => {
      resolvePublish = resolve;
      rejectPublish = reject;
    });
    void promise.catch(() => undefined);
    const pending: PendingPublish = {
      stage,
      packet,
      resolve: resolvePublish,
      reject: rejectPublish,
      timer: null as unknown as NodeJS.Timeout,
    };
    pending.timer = this.publishTimeout(managed, packetId, pending);
    managed.pendingPublishes.set(packetId, pending);
    return pending;
  }

  private replaySessionState(managed: ManagedMqtt<TSender>): void {
    if (managed.closedFinal || !managed.connected) return;
    const entries = [...managed.sessionState.outbound.entries()];
    for (const [packetId, stored] of entries) {
      if (managed.closedFinal || !managed.connected) return;
      if (managed.pendingPublishes.has(packetId)) continue;
      if (stored.stage === 'pubcomp') {
        const pending = this.makeReplayPending(
          managed,
          packetId,
          { ...stored.packet, dup: true },
          'pubcomp',
        );
        void this.writePacket(managed, { type: 'PUBREL', packetId })
          .then(() => {
            if (managed.closedFinal) return;
            this.emitFor(managed, {
              kind: 'control',
              direction: 'out',
              packetId,
              text: `PUBREL ${packetId} (replayed)`,
              replayed: true,
            });
          })
          .catch((error) => {
            clearTimeout(pending.timer);
            if (!managed.closedFinal) {
              this.failConnection(managed, describeError(error));
            }
          });
      } else {
        const publishedPacket: MqttPublishPacket = {
          ...stored.packet,
          dup: true,
        };
        this.makeReplayPending(
          managed,
          packetId,
          publishedPacket,
          stored.stage,
        );
        void this.writePacket(managed, publishedPacket)
          .then(() => {
            if (managed.closedFinal) return;
            const fields = payloadEventFields(publishedPacket.payload);
            this.emitFor(managed, {
              kind: 'sent',
              direction: 'out',
              topic: publishedPacket.topic,
              ...fields,
              qos: publishedPacket.qos,
              retain: publishedPacket.retain,
              packetId,
              dup: true,
              replayed: true,
              ...(publishedPacket.properties
                ? { propertiesText: summarizeMqttProperties(publishedPacket.properties) }
                : {}),
            });
          })
          .catch((error) => {
            if (!managed.closedFinal) {
              this.failConnection(managed, describeError(error));
            }
          });
      }
    }
  }

  private failAuthProtocol(managed: ManagedMqtt<TSender>, message: string): void {
    this.emitFor(managed, {
      kind: 'error',
      authState: 'error',
      error: message,
    });
    this.failConnection(managed, message);
  }

  private handleAuthPacket(
    managed: ManagedMqtt<TSender>,
    packet: MqttAuthPacket,
  ): void {
    const code = packet.reasonCode ?? 0x00;
    const props = summarizeMqttProperties(packet.properties);
    const method = packet.properties?.authenticationMethod;
    const data = packet.properties?.authenticationData ?? new Uint8Array();
    const dataBase64 = mqttBytesToBase64(data);
    if (managed.protocolVersion !== 5 || !managed.authMethod) {
      this.failAuthProtocol(
        managed,
        'Received an unexpected MQTT AUTH packet: MQTT 5 enhanced authentication was not negotiated on CONNECT.',
      );
      return;
    }
    if (method != null && method !== managed.authMethod) {
      this.failAuthProtocol(
        managed,
        `MQTT AUTH authentication method mismatch: expected "${managed.authMethod}", received "${method}".`,
      );
      return;
    }
    if (code === 0x19) {
      this.failAuthProtocol(
        managed,
        'MQTT broker sent AUTH Re-authenticate (0x19); only clients may initiate re-authentication.',
      );
      return;
    }
    if (code === 0x18) {
      if (managed.authState !== 'awaiting-server' || managed.authSuccessSeen) {
        this.failAuthProtocol(
          managed,
          `Unexpected MQTT AUTH challenge (state ${managed.authState}).`,
        );
        return;
      }
      if (managed.connected && managed.authPhase !== 'reauthenticate') {
        this.failAuthProtocol(
          managed,
          'MQTT broker sent an unsolicited AUTH challenge on an established connection.',
        );
        return;
      }
      if (!managed.connected && managed.authPhase !== 'connect') {
        this.failAuthProtocol(
          managed,
          'MQTT broker sent an AUTH challenge outside the CONNECT handshake.',
        );
        return;
      }
      managed.authState = 'awaiting-client';
      this.startAuthChallenge(managed, method ?? managed.authMethod, data, managed.authPhase ?? 'connect');
      return;
    }
    if (code === 0x00) {
      if (managed.authState !== 'awaiting-server' || managed.authSuccessSeen) {
        this.failAuthProtocol(
          managed,
          `Unexpected MQTT AUTH Success (0x00) in state ${managed.authState}.`,
        );
        return;
      }
      if (managed.connected) {
        if (managed.authPhase !== 'reauthenticate' || !managed.pendingReauth) {
          this.failAuthProtocol(
            managed,
            'MQTT broker sent an unsolicited AUTH Success (0x00) on an established connection.',
          );
          return;
        }
        const pending = managed.pendingReauth;
        managed.pendingReauth = null;
        clearTimeout(pending.timer);
        managed.authState = 'idle';
        managed.authPhase = null;
        managed.authSuccessSeen = false;
        managed.authStep = 0;
        this.emitFor(managed, {
          kind: 'control',
          direction: 'in',
          code: 0x00,
          authState: 'success',
          authPhase: 'reauthenticate',
          authMethod: managed.authMethod,
          authDataBase64: dataBase64,
          ...(props ? { propertiesText: props } : {}),
          text: `AUTH Success (0)${props ? ` · ${props}` : ''} · method=${managed.authMethod}`,
        });
        pending.resolve();
        return;
      }
      if (managed.authPhase !== 'connect') {
        this.failAuthProtocol(
          managed,
          'MQTT broker sent AUTH Success outside the CONNECT handshake.',
        );
        return;
      }
      managed.authSuccessSeen = true;
      managed.authState = 'success';
      this.emitFor(managed, {
        kind: 'control',
        direction: 'in',
        code: 0x00,
        authState: 'success',
        authPhase: 'connect',
        authMethod: managed.authMethod,
        authDataBase64: dataBase64,
        ...(props ? { propertiesText: props } : {}),
        text: `AUTH Success (0)${props ? ` · ${props}` : ''} · method=${managed.authMethod}`,
      });
      return;
    }
    this.failAuthProtocol(
      managed,
      `Unexpected MQTT AUTH reason code: ${code} (${mqttReasonName(code)}).`,
    );
  }

  private startAuthChallenge(
    managed: ManagedMqtt<TSender>,
    method: string,
    data: Uint8Array,
    phase: MqttAuthPhase,
  ): void {
    const step = managed.authStep + 1;
    managed.authStep = step;
    const challengeId = crypto.randomUUID();
    const controller = new AbortController();
    const dataBase64 = mqttBytesToBase64(data);
    const challenge: MqttAuthChallenge = {
      connectionId: managed.id,
      challengeId,
      phase,
      step,
      method,
      data: Uint8Array.from(data),
      dataBase64,
      reasonCode: 0x18,
      signal: controller.signal,
    };
    this.emitFor(managed, {
      kind: 'control',
      direction: 'in',
      code: 0x18,
      authChallengeId: challengeId,
      authState: 'challenge',
      authPhase: phase,
      authStep: step,
      authMethod: method,
      authDataBase64: dataBase64,
      text: `AUTH Continue authentication (24) · method=${method} · challenge ${data.length}B`,
    });
    const handler = managed.authHandler;
    const wait = new Promise<MqttAuthHandlerResult>((resolve, reject) => {
      const pending: PendingAuthWait = {
        challengeId,
        controller,
        resolve,
        reject,
        external: Boolean(handler),
      };
      managed.pendingAuth = pending;
      if (handler) {
        Promise.resolve()
          .then(() => handler(challenge))
          .then(resolve, reject);
      }
    });
    wait
      .then((result) => {
        if (managed.closedFinal) return;
        const pending = managed.pendingAuth;
        if (!pending || pending.challengeId !== challengeId) return;
        managed.pendingAuth = null;
        let responseBytes: Uint8Array | null;
        try {
          responseBytes = normalizeAuthResponse(result);
        } catch (error) {
          this.failConnection(managed, describeError(error));
          return;
        }
        if (responseBytes == null) {
          this.failConnection(
            managed,
            phase === 'connect'
              ? 'MQTT enhanced authentication challenge was cancelled.'
              : 'MQTT re-authentication challenge was cancelled.',
          );
          return;
        }
        void this.sendAuthResponse(managed, method, responseBytes, phase, step).catch(
          (error) => {
            if (!managed.closedFinal) {
              this.failConnection(managed, describeError(error));
            }
          },
        );
      })
      .catch((error) => {
        if (managed.closedFinal) return;
        const pending = managed.pendingAuth;
        if (!pending || pending.challengeId !== challengeId) return;
        managed.pendingAuth = null;
        this.failConnection(managed, describeError(error));
      });
  }

  private async sendAuthResponse(
    managed: ManagedMqtt<TSender>,
    method: string,
    responseBytes: Uint8Array,
    phase: MqttAuthPhase,
    step: number,
  ): Promise<void> {
    if (responseBytes.length > 0xffff) {
      throw new Error('MQTT authentication response data exceeds 65535 bytes.');
    }
    managed.authState = 'awaiting-server';
    const packet: MqttAuthPacket = {
      type: 'AUTH',
      reasonCode: 0x18,
      properties: {
        authenticationMethod: method,
        authenticationData: responseBytes,
      },
    };
    encodeMqttPacket(packet, managed.maxPacketBytes, {
      protocolVersion: managed.protocolVersion,
    });
    await this.writePacket(managed, packet);
    if (managed.closedFinal) return;
    this.emitFor(managed, {
      kind: 'control',
      direction: 'out',
      code: 0x18,
      authState: 'response',
      authPhase: phase,
      authStep: step,
      authMethod: method,
      authDataBase64: mqttBytesToBase64(responseBytes),
      text: `AUTH Continue authentication (24) · method=${method} · response ${responseBytes.length}B`,
    });
  }

  async respondAuth(params: MqttAuthResponseParams): Promise<void> {
    const managed = this.connections.get(params?.connectionId);
    if (!managed || managed.closedFinal) {
      throw new Error('MQTT connection is not open.');
    }
    const pending = managed.pendingAuth;
    if (!pending || pending.challengeId !== params.challengeId || pending.external) {
      throw new Error('No matching MQTT authentication challenge is pending.');
    }
    if (params.cancel === true) {
      pending.controller.abort();
      pending.resolve({ cancel: true });
      return;
    }
    const raw = typeof params.dataBase64 === 'string' ? params.dataBase64.trim() : '';
    let bytes: Uint8Array;
    try {
      bytes = decodeMqttPayloadInput(raw, 'base64');
    } catch (error) {
      throw new Error(
        `MQTT authentication response data is not valid base64: ${describeError(error)}`,
      );
    }
    if (bytes.length > 0xffff) {
      throw new Error('MQTT authentication response data exceeds 65535 bytes.');
    }
    pending.resolve({ dataBase64: raw });
  }

  reauthenticate(params: MqttReauthenticateParams): Promise<void> {
    const managed = this.connections.get(params?.connectionId);
    if (!managed || managed.closedFinal || !managed.connected) {
      return Promise.reject(new Error('MQTT connection is not open.'));
    }
    if (managed.protocolVersion !== 5 || !managed.authMethod) {
      return Promise.reject(
        new Error('MQTT 5 enhanced authentication is not configured for this connection.'),
      );
    }
    if (managed.pendingReauth) {
      return Promise.reject(new Error('MQTT re-authentication is already in progress.'));
    }
    if (managed.pendingAuth || managed.authState !== 'idle') {
      return Promise.reject(
        new Error('MQTT enhanced authentication is already in progress.'),
      );
    }
    let resolveReauth!: () => void;
    let rejectReauth!: (error: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveReauth = resolve;
      rejectReauth = reject;
    });
    void promise.catch(() => undefined);
    const timer = setTimeout(() => {
      if (!managed.pendingReauth) return;
      this.failConnection(managed, 'MQTT re-authentication timed out.');
    }, managed.timeoutMs);
    timer.unref?.();
    managed.pendingReauth = {
      resolve: resolveReauth,
      reject: rejectReauth,
      timer,
    };
    managed.authState = 'awaiting-server';
    managed.authPhase = 'reauthenticate';
    managed.authSuccessSeen = false;
    managed.authStep = 0;
    this.emitFor(managed, {
      kind: 'control',
      direction: 'out',
      code: 0x19,
      authState: 'reauthenticate',
      authPhase: 'reauthenticate',
      authStep: 0,
      authMethod: managed.authMethod,
      text: `AUTH Re-authenticate (25) · method=${managed.authMethod}`,
    });
    void this.writePacket(managed, {
      type: 'AUTH',
      reasonCode: 0x19,
      properties: { authenticationMethod: managed.authMethod },
    }).catch((error) => {
      if (!managed.closedFinal) {
        this.failConnection(managed, describeError(error));
      }
    });
    return promise;
  }

  private handlePacket(managed: ManagedMqtt<TSender>, packet: MqttPacket): void {
    switch (packet.type) {
      case 'CONNACK': {
        const code = packet.reasonCode ?? packet.returnCode;
        if (managed.authMethod && managed.pendingConnect && managed.authState === 'awaiting-client') {
          const message =
            'MQTT broker sent CONNACK before the enhanced authentication challenge was answered.';
          this.emitFor(managed, { kind: 'error', error: message });
          this.rejectPendingConnect(managed, new Error(message));
          this.finish(managed, message, 1006);
          return;
        }
        if (code !== 0) {
          const message =
            managed.protocolVersion === 5
              ? `MQTT 5 connection refused: ${mqttReasonName(code)} (${code})`
              : MQTT_CONNACK_REASONS[code] ||
                `MQTT connection refused (code ${code})`;
          const error = new Error(message);
          this.emitFor(managed, {
            kind: 'error',
            code,
            error: message,
          });
          this.rejectPendingConnect(managed, error);
          this.finish(managed, message, 1006);
          return;
        }
        const connackAuthMethod = packet.properties?.authenticationMethod;
        if (
          managed.authMethod &&
          connackAuthMethod != null &&
          connackAuthMethod !== managed.authMethod
        ) {
          const message = `MQTT broker acknowledged unexpected authentication method "${connackAuthMethod}" (expected "${managed.authMethod}").`;
          this.emitFor(managed, { kind: 'error', error: message });
          this.rejectPendingConnect(managed, new Error(message));
          this.finish(managed, message, 1006);
          return;
        }
        if (
          !managed.authMethod &&
          (connackAuthMethod != null || packet.properties?.authenticationData != null)
        ) {
          const message =
            'MQTT broker sent enhanced authentication properties but no authentication method was configured.';
          this.emitFor(managed, { kind: 'error', error: message });
          this.rejectPendingConnect(managed, new Error(message));
          this.finish(managed, message, 1006);
          return;
        }
        if (managed.authMethod) {
          if (!managed.authSuccessSeen) {
            this.emitFor(managed, {
              kind: 'control',
              direction: 'in',
              code: 0x00,
              authState: 'success',
              authPhase: 'connect',
              authMethod: managed.authMethod,
              ...(packet.properties?.authenticationData
                ? {
                    authDataBase64: mqttBytesToBase64(
                      packet.properties.authenticationData,
                    ),
                  }
                : {}),
              text: `AUTH Success (0) · method=${managed.authMethod} · CONNACK accepted`,
            });
          }
          managed.authState = 'idle';
          managed.authPhase = null;
          managed.authSuccessSeen = false;
          managed.authStep = 0;
        }
        managed.connected = true;
        managed.sessionPresent = packet.sessionPresent;
        if (packet.properties?.maximumPacketSize !== undefined) {
          managed.maxPacketBytes = Math.min(
            managed.maxPacketBytes,
            packet.properties.maximumPacketSize,
          );
        }
        if (packet.properties?.receiveMaximum !== undefined) {
          managed.serverReceiveMaximum = packet.properties.receiveMaximum;
        }
        if (packet.properties?.serverKeepAlive !== undefined) {
          managed.keepalive = packet.properties.serverKeepAlive;
        }
        if (packet.properties?.assignedClientIdentifier) {
          managed.clientId = packet.properties.assignedClientIdentifier;
        }
        if (!packet.sessionPresent && managed.cleanSession === false) {
          // The broker discarded the previous session: drop stale replay state.
          managed.sessionState.outbound.clear();
          managed.sessionState.inboundQos2.clear();
          managed.sessionState.nextPacketId = 1;
          managed.nextPacketId = 1;
        }
        const pending = managed.pendingConnect;
        const result: MqttConnectResult = {
          connectionId: managed.id,
          url: managed.url,
          scheme: managed.scheme,
          clientId: managed.clientId,
          sessionPresent: packet.sessionPresent,
          keepalive: managed.keepalive,
          protocolVersion: managed.protocolVersion,
          route: managed.route,
          ...(managed.proxyHost ? { proxyHost: managed.proxyHost } : {}),
          ...(managed.proxyPort ? { proxyPort: managed.proxyPort } : {}),
          ...(managed.exchangeId ? { exchangeId: managed.exchangeId } : {}),
          captured: Boolean(managed.exchangeId),
          ...(managed.route === 'direct' && managed.fallbackReason
            ? { fallbackReason: managed.fallbackReason }
            : {}),
          willConfigured: managed.willConfigured,
          ...(managed.authMethod ? { authenticationMethod: managed.authMethod } : {}),
        };
        const connackProps = summarizeMqttProperties(packet.properties);
        this.emitFor(managed, {
          kind: 'connect',
          direction: 'in',
          sessionPresent: packet.sessionPresent,
          ...(managed.authMethod ? { authMethod: managed.authMethod } : {}),
          ...(connackProps ? { propertiesText: connackProps } : {}),
          text: `Connected to ${managed.url} as ${managed.clientId}${packet.sessionPresent ? ' · session present' : ''} · MQTT ${managed.protocolVersion === 5 ? '5.0' : '3.1.1'}${managed.authMethod ? ` · enhanced auth ${managed.authMethod}` : ''}${managed.route === 'proxy' ? ' · via daemon proxy' : ''}`,
        });
        this.resetKeepalive(managed);
        if (pending) {
          managed.pendingConnect = null;
          clearTimeout(pending.timer);
          pending.resolve(result);
        }
        if (packet.sessionPresent) {
          this.replaySessionState(managed);
        }
        return;
      }
      case 'AUTH': {
        this.handleAuthPacket(managed, packet);
        return;
      }
      case 'PUBLISH': {
        let topic = packet.topic;
        const alias = packet.properties?.topicAlias;
        if (managed.protocolVersion === 5 && alias != null) {
          if (topic !== '') {
            managed.inboundTopicAliases.set(alias, topic);
          } else {
            const mapped = managed.inboundTopicAliases.get(alias);
            if (!mapped) {
              throw new Error(
                `MQTT 5 PUBLISH uses unknown topic alias ${alias}.`,
              );
            }
            topic = mapped;
          }
        }
        if (!topic) throw new Error('MQTT PUBLISH has an empty topic.');
        validateMqttTopicName(topic);
        const duplicateQos2 =
          packet.qos === 2 &&
          packet.packetId != null &&
          managed.inboundQos2.has(packet.packetId);
        if (!duplicateQos2) {
          const fields = payloadEventFields(packet.payload);
          const props = summarizeMqttProperties(packet.properties);
          this.emitFor(managed, {
            kind: 'message',
            direction: 'in',
            topic,
            ...fields,
            qos: packet.qos,
            retain: packet.retain,
            ...(packet.dup ? { dup: true } : {}),
            ...(packet.packetId != null ? { packetId: packet.packetId } : {}),
            ...(props ? { propertiesText: props } : {}),
          });
        }
        if (packet.qos === 1 && packet.packetId != null) {
          const packetId = packet.packetId;
          void this.writePacket(managed, {
            type: 'PUBACK',
            packetId,
          })
            .then(() => {
              if (managed.closedFinal) return;
              this.emitFor(managed, {
                kind: 'control',
                direction: 'out',
                packetId,
                text: `PUBACK ${packetId}`,
              });
            })
            .catch((error) => {
              if (!managed.closedFinal) {
                this.failConnection(managed, describeError(error));
              }
            });
        } else if (packet.qos === 2 && packet.packetId != null) {
          const packetId = packet.packetId;
          if (!managed.inboundQos2.has(packetId)) {
            managed.inboundQos2.add(packetId);
          }
          void this.writePacket(managed, { type: 'PUBREC', packetId })
            .then(() => {
              if (managed.closedFinal) return;
              this.emitFor(managed, {
                kind: 'control',
                direction: 'out',
                packetId,
                text: `PUBREC ${packetId}`,
              });
            })
            .catch((error) => {
              if (!managed.closedFinal) {
                this.failConnection(managed, describeError(error));
              }
            });
        }
        return;
      }
      case 'PUBACK': {
        const code = packet.reasonCode ?? 0;
        const props = summarizeMqttProperties(packet.properties);
        this.emitFor(managed, {
          kind: 'control',
          direction: 'in',
          packetId: packet.packetId,
          ...(packet.reasonCode != null ? { code } : {}),
          ...(props ? { propertiesText: props } : {}),
          text: `PUBACK ${packet.packetId}${packet.reasonCode ? ` ${mqttReasonName(code)} (${code})` : ''}`,
        });
        const pending = managed.pendingPublishes.get(packet.packetId);
        if (pending) {
          managed.pendingPublishes.delete(packet.packetId);
          managed.sessionState.outbound.delete(packet.packetId);
          clearTimeout(pending.timer);
          if (code >= 0x80) {
            pending.reject(
              new Error(
                `MQTT PUBACK ${packet.packetId} failed: ${mqttReasonName(code)} (${code}).`,
              ),
            );
          } else {
            pending.resolve({ packetId: packet.packetId });
          }
        } else {
          managed.sessionState.outbound.delete(packet.packetId);
        }
        return;
      }
      case 'PUBREC': {
        const code = packet.reasonCode ?? 0;
        const props = summarizeMqttProperties(packet.properties);
        this.emitFor(managed, {
          kind: 'control',
          direction: 'in',
          packetId: packet.packetId,
          ...(packet.reasonCode != null ? { code } : {}),
          ...(props ? { propertiesText: props } : {}),
          text: `PUBREC ${packet.packetId}${packet.reasonCode ? ` ${mqttReasonName(code)} (${code})` : ''}`,
        });
        const pending = managed.pendingPublishes.get(packet.packetId);
        if (code >= 0x80) {
          if (pending) {
            managed.pendingPublishes.delete(packet.packetId);
            clearTimeout(pending.timer);
            managed.sessionState.outbound.delete(packet.packetId);
            pending.reject(
              new Error(
                `MQTT PUBREC ${packet.packetId} failed: ${mqttReasonName(code)} (${code}).`,
              ),
            );
          } else {
            managed.sessionState.outbound.delete(packet.packetId);
          }
          return;
        }
        if (pending) {
          pending.stage = 'pubcomp';
          clearTimeout(pending.timer);
          pending.timer = this.publishTimeout(managed, packet.packetId, pending);
        }
        const stored = managed.sessionState.outbound.get(packet.packetId);
        if (stored) stored.stage = 'pubcomp';
        void this.writePacket(managed, {
          type: 'PUBREL',
          packetId: packet.packetId,
        })
          .then(() => {
            if (managed.closedFinal) return;
            this.emitFor(managed, {
              kind: 'control',
              direction: 'out',
              packetId: packet.packetId,
              text: `PUBREL ${packet.packetId}`,
            });
          })
          .catch((error) => {
            if (!managed.closedFinal) {
              this.failConnection(managed, describeError(error));
            }
          });
        return;
      }
      case 'PUBREL': {
        const code = packet.reasonCode ?? 0;
        this.emitFor(managed, {
          kind: 'control',
          direction: 'in',
          packetId: packet.packetId,
          ...(packet.reasonCode != null ? { code } : {}),
          text: `PUBREL ${packet.packetId}${packet.reasonCode ? ` ${mqttReasonName(code)} (${code})` : ''}`,
        });
        managed.inboundQos2.delete(packet.packetId);
        void this.writePacket(managed, {
          type: 'PUBCOMP',
          packetId: packet.packetId,
        })
          .then(() => {
            if (managed.closedFinal) return;
            this.emitFor(managed, {
              kind: 'control',
              direction: 'out',
              packetId: packet.packetId,
              text: `PUBCOMP ${packet.packetId}`,
            });
          })
          .catch((error) => {
            if (!managed.closedFinal) {
              this.failConnection(managed, describeError(error));
            }
          });
        return;
      }
      case 'PUBCOMP': {
        const code = packet.reasonCode ?? 0;
        const props = summarizeMqttProperties(packet.properties);
        this.emitFor(managed, {
          kind: 'control',
          direction: 'in',
          packetId: packet.packetId,
          ...(packet.reasonCode != null ? { code } : {}),
          ...(props ? { propertiesText: props } : {}),
          text: `PUBCOMP ${packet.packetId}${packet.reasonCode ? ` ${mqttReasonName(code)} (${code})` : ''}`,
        });
        const pending = managed.pendingPublishes.get(packet.packetId);
        if (pending) {
          managed.pendingPublishes.delete(packet.packetId);
          managed.sessionState.outbound.delete(packet.packetId);
          clearTimeout(pending.timer);
          if (code >= 0x80) {
            pending.reject(
              new Error(
                `MQTT PUBCOMP ${packet.packetId} failed: ${mqttReasonName(code)} (${code}).`,
              ),
            );
          } else {
            pending.resolve({ packetId: packet.packetId });
          }
        } else {
          managed.sessionState.outbound.delete(packet.packetId);
        }
        return;
      }
      case 'SUBACK': {
        const pending = managed.pendingSubscribes.get(packet.packetId);
        const rows: MqttSubackRow[] = [];
        const codes = packet.reasonCodes ?? packet.returnCodes;
        if (pending) {
          for (let index = 0; index < pending.topics.length; index += 1) {
            const subscription = pending.topics[index];
            const code = codes[index] ?? 0x80;
            const granted = code < 0x80;
            rows.push({
              topic: subscription.topic,
              qos: subscription.qos,
              granted,
              code,
              ...(granted
                ? {}
                : {
                    reason:
                      managed.protocolVersion === 5
                        ? mqttReasonName(code)
                        : 'Broker rejected the subscription.',
                  }),
            });
          }
        }
        const props = summarizeMqttProperties(packet.properties);
        this.emitFor(managed, {
          kind: 'control',
          direction: 'in',
          packetId: packet.packetId,
          code: codes[0],
          ...(props ? { propertiesText: props } : {}),
          text: `SUBACK ${codes
            .map((code) =>
              code === 0x80 || code >= 0x80
                ? `FAILED${code !== 0x80 ? ` (${mqttReasonName(code)})` : ''}`
                : `QoS ${code}`,
            )
            .join(', ')}`,
        });
        if (pending) {
          managed.pendingSubscribes.delete(packet.packetId);
          clearTimeout(pending.timer);
          pending.resolve(rows);
        }
        return;
      }
      case 'UNSUBACK': {
        const pending = managed.pendingUnsubscribes.get(packet.packetId);
        const rows: MqttUnsubackRow[] = [];
        if (pending) {
          for (let index = 0; index < pending.topics.length; index += 1) {
            const topic = pending.topics[index];
            const code =
              managed.protocolVersion === 5
                ? packet.reasonCodes?.[index] ?? 0
                : 0;
            const success = code < 0x80;
            rows.push({
              topic,
              success,
              code,
              ...(success
                ? {}
                : {
                    reason:
                      managed.protocolVersion === 5
                        ? mqttReasonName(code)
                        : 'Broker rejected the unsubscribe.',
                  }),
            });
          }
        }
        const props = summarizeMqttProperties(packet.properties);
        this.emitFor(managed, {
          kind: 'control',
          direction: 'in',
          packetId: packet.packetId,
          ...(props ? { propertiesText: props } : {}),
          text: `UNSUBACK ${packet.packetId}${packet.reasonCodes?.length ? ` ${packet.reasonCodes.map((code) => mqttReasonName(code)).join(', ')}` : ''}`,
        });
        if (pending) {
          managed.pendingUnsubscribes.delete(packet.packetId);
          clearTimeout(pending.timer);
          pending.resolve(rows);
        }
        return;
      }
      case 'PINGRESP': {
        this.emitFor(managed, {
          kind: 'control',
          direction: 'in',
          text: 'PINGRESP',
        });
        const pending = managed.pendingPing;
        if (pending) {
          managed.pendingPing = null;
          clearTimeout(pending.timer);
          pending.resolve();
        }
        this.resetKeepalive(managed);
        return;
      }
      case 'DISCONNECT': {
        const reason = mqttReasonName(packet.reasonCode);
        this.emitFor(managed, {
          kind: 'close',
          direction: 'in',
          code: packet.reasonCode,
          reason: packet.reasonCode != null ? `Broker disconnected: ${reason}` : 'Broker disconnected',
        });
        this.finish(
          managed,
          packet.reasonCode != null
            ? `Broker disconnected: ${reason}`
            : 'Broker disconnected',
          packet.reasonCode ?? 1000,
        );
        return;
      }
      case 'PINGREQ':
        throw new Error('Received an unexpected PINGREQ from the broker.');
      case 'CONNECT':
      case 'SUBSCRIBE':
      case 'UNSUBSCRIBE':
      default:
        throw new Error(`Unexpected MQTT packet from broker: ${packet.type}`);
    }
  }

  private async sendPing(
    managed: ManagedMqtt<TSender>,
    auto: boolean,
  ): Promise<void> {
    if (!managed.connected || managed.closedFinal) {
      throw new Error('MQTT connection is not open.');
    }
    if (managed.pendingPing) {
      throw new Error('An MQTT PINGREQ is already pending.');
    }
    let resolvePing!: () => void;
    let rejectPing!: (error: Error) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolvePing = resolve;
      rejectPing = reject;
    });
    void promise.catch(() => undefined);
    const timeoutMs = auto
      ? Math.max(200, managed.keepalive * 1000)
      : managed.timeoutMs;
    const timer = setTimeout(() => {
      const current = managed.pendingPing;
      if (!current) return;
      managed.pendingPing = null;
      const error = new Error('MQTT PINGRESP timed out.');
      current.reject(error);
      if (current.auto && !managed.closedFinal) {
        this.failConnection(managed, error.message);
      }
    }, timeoutMs);
    timer.unref?.();
    const pending: PendingPing = {
      auto,
      resolve: resolvePing,
      reject: rejectPing,
      timer,
    };
    managed.pendingPing = pending;
    try {
      await this.writePacket(managed, { type: 'PINGREQ' });
    } catch (error) {
      if (managed.pendingPing === pending) {
        managed.pendingPing = null;
        clearTimeout(timer);
      }
      throw error;
    }
    if (managed.closedFinal) {
      pending.reject(new Error('MQTT connection closed.'));
      return promise;
    }
    this.emitFor(managed, {
      kind: 'control',
      direction: 'out',
      text: 'PINGREQ',
    });
    await promise;
  }

  async connect(
    sender: TSender,
    params: MqttConnectParams,
    options?: MqttConnectOptions,
  ): Promise<MqttConnectResult> {
    const rawUrl = typeof params?.url === 'string' ? params.url.trim() : '';
    const parsed = parseMqttBrokerUrl(rawUrl);
    const protocolVersion = normalizeProtocolVersion(params.protocolVersion);
    const cleanSession = params.cleanSession !== false;
    const rawClientId = typeof params.clientId === 'string' ? params.clientId : '';
    if (Buffer.byteLength(rawClientId, 'utf8') > 0xffff) {
      throw new Error('MQTT client id exceeds 65535 bytes.');
    }
    if (!cleanSession && rawClientId.length === 0) {
      throw new Error('MQTT client id is required when clean session is disabled.');
    }
    const clientId =
      rawClientId ||
      `htk-${crypto.randomBytes(6).toString('hex')}`;
    const username =
      typeof params.username === 'string' && params.username.length > 0
        ? params.username
        : undefined;
    const password =
      typeof params.password === 'string' && params.password.length > 0
        ? params.password
        : undefined;
    if (password != null && username == null) {
      throw new Error('MQTT password requires a username.');
    }
    if (username != null && Buffer.byteLength(username, 'utf8') > 0xffff) {
      throw new Error('MQTT username exceeds 65535 bytes.');
    }
    if (password != null && Buffer.byteLength(password, 'utf8') > 0xffff) {
      throw new Error('MQTT password exceeds 65535 bytes.');
    }
    const keepalive = normalizeKeepalive(params.keepalive);
    const timeoutMs = normalizeTimeout(params.timeoutMs);
    const sessionExpiryInterval =
      protocolVersion === 5
        ? normalizeUint32(
            params.sessionExpiryInterval,
            0,
            'MQTT session expiry interval',
          )
        : 0;
    const receiveMaximum =
      protocolVersion === 5
        ? normalizeUint16(
            params.receiveMaximum,
            65535,
            'MQTT receive maximum',
            1,
          )
        : 65535;
    const maximumPacketSize =
      protocolVersion === 5
        ? normalizeUint32(
            params.maximumPacketSize,
            0,
            'MQTT maximum packet size',
          )
        : 0;
    const topicAliasMaximum =
      protocolVersion === 5
        ? normalizeUint16(
            params.topicAliasMaximum,
            0,
            'MQTT topic alias maximum',
          )
        : 0;
    const authMethodRaw =
      typeof params.authenticationMethod === 'string'
        ? params.authenticationMethod
        : '';
    const authMethod = authMethodRaw.length > 0 ? authMethodRaw : undefined;
    if (authMethod != null && authMethod.trim().length === 0) {
      throw new Error('MQTT authentication method cannot be blank.');
    }
    if (authMethod != null && authMethod.includes('\u0000')) {
      throw new Error('MQTT authentication method cannot contain a null character.');
    }
    if (authMethod != null && Buffer.byteLength(authMethod, 'utf8') > 0xffff) {
      throw new Error('MQTT authentication method exceeds 65535 bytes.');
    }
    const authDataRaw =
      typeof params.authenticationData === 'string'
        ? params.authenticationData.trim()
        : '';
    if (protocolVersion !== 5 && (authMethod != null || authDataRaw.length > 0)) {
      throw new Error(
        'MQTT enhanced authentication (authentication method/data) requires MQTT 5.0.',
      );
    }
    if (authDataRaw.length > 0 && authMethod == null) {
      throw new Error('MQTT authentication data requires an authentication method.');
    }
    let authDataBytes: Uint8Array | undefined;
    if (authDataRaw.length > 0) {
      try {
        authDataBytes = decodeMqttPayloadInput(authDataRaw, 'base64');
      } catch (error) {
        throw new Error(`MQTT authentication data is invalid base64: ${describeError(error)}`);
      }
      if (authDataBytes.length > 0xffff) {
        throw new Error('MQTT authentication data exceeds 65535 bytes.');
      }
    }
    const userProperties = normalizeUserProperties(
      params.userProperties,
      'MQTT CONNECT user properties',
    );
    const properties: MqttProperties = {};
    if (protocolVersion === 5) {
      if (params.sessionExpiryInterval !== undefined) {
        properties.sessionExpiryInterval = sessionExpiryInterval;
      }
      if (params.receiveMaximum !== undefined) {
        properties.receiveMaximum = receiveMaximum;
      }
      if (maximumPacketSize > 0) properties.maximumPacketSize = maximumPacketSize;
      if (topicAliasMaximum > 0) properties.topicAliasMaximum = topicAliasMaximum;
      if (params.requestResponseInformation !== undefined) {
        properties.requestResponseInformation = params.requestResponseInformation;
      }
      if (params.requestProblemInformation !== undefined) {
        properties.requestProblemInformation = params.requestProblemInformation;
      }
      if (userProperties) properties.userProperties = userProperties;
      if (authMethod != null) {
        properties.authenticationMethod = authMethod;
      }
      if (authDataBytes != null) {
        properties.authenticationData = authDataBytes;
      }
    }
    const will = buildWill(params.will, protocolVersion);
    const connectPacket: MqttConnectPacket = {
      type: 'CONNECT',
      protocolLevel: protocolVersion,
      cleanSession,
      keepalive,
      clientId,
      ...(username != null ? { username } : {}),
      ...(password != null ? { password } : {}),
      ...(will ? { will } : {}),
      ...(Object.keys(properties).length > 0 ? { properties } : {}),
    };
    const maxPacketBytes =
      maximumPacketSize > 0
        ? Math.min(MQTT_DEFAULT_MAX_PACKET_BYTES, maximumPacketSize)
        : MQTT_DEFAULT_MAX_PACKET_BYTES;
    encodeMqttPacket(connectPacket, maxPacketBytes, { protocolVersion });

    const sessionKey = sessionKeyFor(
      protocolVersion,
      parsed.scheme,
      parsed.hostname,
      parsed.port,
      `${parsed.url.pathname}${parsed.url.search}`,
      clientId,
    );
    let sessionState: MqttSessionState;
    if (cleanSession) {
      this.clearStoredSession(sessionKey);
      sessionState = newSessionState(sessionKey);
    } else {
      const existing = this.sessions.get(sessionKey);
      if (existing) {
        if (existing.expiryTimer) {
          clearTimeout(existing.expiryTimer);
          existing.expiryTimer = null;
        }
        sessionState = existing;
      } else {
        sessionState = newSessionState(sessionKey);
      }
    }

    const managed: ManagedMqtt<TSender> = {
      id: crypto.randomUUID(),
      sender,
      url: rawUrl,
      scheme: parsed.scheme,
      transport: null,
      decoder: new MqttStreamDecoder(maxPacketBytes, protocolVersion),
      maxPacketBytes,
      clientId,
      keepalive,
      protocolVersion,
      cleanSession,
      sessionExpiryInterval,
      sessionKey,
      sessionState,
      serverReceiveMaximum: 65535,
      timeoutMs,
      connected: false,
      closing: false,
      closedFinal: false,
      sessionPresent: false,
      pendingConnect: null,
      pendingSubscribes: new Map(),
      pendingUnsubscribes: new Map(),
      pendingPublishes: new Map(),
      pendingPing: null,
      keepaliveTimer: null,
      nextPacketId: sessionState.nextPacketId,
      inboundQos2: sessionState.inboundQos2,
      inboundTopicAliases: new Map(),
      route: 'direct',
      willConfigured: will != null,
      authMethod,
      authHandler: options?.authHandler,
      authPhase: authMethod ? 'connect' : null,
      authState: authMethod ? 'awaiting-server' : 'idle',
      authSuccessSeen: false,
      authStep: 0,
      pendingAuth: null,
      pendingReauth: null,
    };
    this.connections.set(managed.id, managed);
    try {
      const connectPromise = new Promise<MqttConnectResult>((resolve, reject) => {
        const timer = setTimeout(() => {
          const error = new Error(
            `MQTT connection timed out after ${timeoutMs} ms`,
          );
          this.rejectPendingConnect(managed, error);
          this.failConnection(managed, error.message);
        }, timeoutMs);
        timer.unref?.();
        managed.pendingConnect = { resolve, reject, timer };
      });
      void connectPromise.catch(() => undefined);

      if (parsed.websocket) {
        const wsOptions: WebSocketConnectOptions | undefined = options?.proxy
          ? { proxy: options.proxy }
          : options?.directReason
            ? { directReason: options.directReason }
            : undefined;
        const wsResult = await this.wsManager.connect(
          sender,
          {
            url: parsed.url.toString(),
            headers: params.headers,
            subprotocols: ['mqtt'],
            timeoutMs,
            verifyTls: params.verifyTls,
          },
          wsOptions,
        );
        if (managed.closedFinal) {
          this.wsManager.close(wsResult.connectionId);
          throw new Error('MQTT connection was closed before it opened.');
        }
        managed.transport = { kind: 'ws', wsId: wsResult.connectionId };
        managed.route = wsResult.route;
        managed.proxyHost = wsResult.proxyHost;
        managed.proxyPort = wsResult.proxyPort;
        managed.exchangeId = wsResult.exchangeId;
        managed.fallbackReason = wsResult.fallbackReason;
        this.wsByWsId.set(wsResult.connectionId, managed);
        const queued = this.pendingWsEvents.get(wsResult.connectionId) ?? [];
        this.pendingWsEvents.delete(wsResult.connectionId);
        for (const event of queued) this.onWsEvent(sender, event);
      } else {
        let socket: Socket;
        if (options?.proxy) {
          const tunnel = await openRawProxyTunnel(
            options.proxy,
            parsed.hostname,
            parsed.port,
            parsed.secure ? 'mqtts' : 'mqtt',
            timeoutMs,
          );
          socket = tunnel.socket;
          managed.route = 'proxy';
          managed.proxyHost = options.proxy.host;
          managed.proxyPort = options.proxy.port;
          managed.exchangeId = tunnel.exchangeId;
          if (parsed.secure) {
            const tlsSocket = tls.connect({
              socket,
              host: parsed.hostname,
              ...(isIP(parsed.hostname) === 0
                ? { servername: parsed.hostname }
                : {}),
              rejectUnauthorized: params.verifyTls !== false,
            });
            await new Promise<void>((resolve, reject) => {
              let settled = false;
              const cleanup = () => {
                tlsSocket.off('secureConnect', onReady);
                tlsSocket.off('error', onError);
                tlsSocket.off('close', onClose);
              };
              const onReady = () => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve();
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
                reject(new Error('MQTT proxy TLS handshake closed.'));
              };
              tlsSocket.once('secureConnect', onReady);
              tlsSocket.once('error', onError);
              tlsSocket.once('close', onClose);
            });
            socket = tlsSocket;
          }
          if (managed.closedFinal) {
            throw new Error('MQTT connection was closed before it opened.');
          }
          managed.transport = { kind: 'tcp', socket };
          this.attachTcpSocket(managed, socket);
        } else {
          const directSocket = parsed.secure
            ? tls.connect({
                host: parsed.hostname,
                port: parsed.port,
                rejectUnauthorized: params.verifyTls !== false,
                ...(isIP(parsed.hostname) === 0
                  ? { servername: parsed.hostname }
                  : {}),
              })
            : net.connect({ host: parsed.hostname, port: parsed.port });
          directSocket.setNoDelay?.(true);
          managed.transport = { kind: 'tcp', socket: directSocket };
          managed.route = 'direct';
          managed.fallbackReason = options?.directReason;
          await new Promise<void>((resolve, reject) => {
            let settled = false;
            const cleanup = () => {
              clearTimeout(timer);
              directSocket.off('error', onError);
            };
            const onReady = () => {
              if (settled) return;
              settled = true;
              cleanup();
              resolve();
            };
            const onError = (error: Error) => {
              if (settled) return;
              settled = true;
              cleanup();
              reject(error);
            };
            const timer = setTimeout(() => {
              onError(
                new Error(`MQTT transport connect timed out after ${timeoutMs} ms`),
              );
            }, timeoutMs);
            timer.unref?.();
            directSocket.once(parsed.secure ? 'secureConnect' : 'connect', onReady);
            directSocket.once('error', onError);
          });
          if (managed.closedFinal) {
            throw new Error('MQTT connection was closed before it opened.');
          }
          this.attachTcpSocket(managed, directSocket);
          socket = directSocket;
        }
      }

      await this.writePacket(managed, connectPacket);
      const result = await connectPromise;
      if (this.shouldPersistSession(managed)) {
        this.sessions.set(sessionKey, sessionState);
      } else if (this.sessions.get(sessionKey) === sessionState) {
        this.sessions.delete(sessionKey);
      }
      return result;
    } catch (error) {
      const message = describeError(error);
      if (!managed.closedFinal) {
        const err = error instanceof Error ? error : new Error(message);
        this.rejectPendingConnect(managed, err);
        if (!managed.closedFinal) {
          this.emitFor(managed, { kind: 'error', error: message });
          this.finish(managed, message, 1006);
        }
      }
      throw error instanceof Error ? error : new Error(message);
    }
  }

  async subscribe(params: MqttSubscribeParams): Promise<MqttSubackRow[]> {
    const managed = this.connections.get(params?.connectionId);
    if (!managed || managed.closedFinal || !managed.connected) {
      throw new Error('MQTT connection is not open.');
    }
    const rawSubscriptions = Array.isArray(params.subscriptions)
      ? params.subscriptions
      : [];
    if (rawSubscriptions.length === 0) {
      throw new Error('Add at least one MQTT subscription topic.');
    }
    if (rawSubscriptions.length > MAX_SUBSCRIPTIONS_PER_REQUEST) {
      throw new Error(
        `At most ${MAX_SUBSCRIPTIONS_PER_REQUEST} subscriptions can be sent at once.`,
      );
    }
    const subscriptions: MqttSubscription[] = rawSubscriptions.map((entry) => {
      const topic = String(entry?.topic ?? '').trim();
      validateMqttTopicFilter(topic);
      const qos = normalizeQos(entry?.qos);
      if (managed.protocolVersion !== 5) return { topic, qos };
      const options: MqttSubscription['options'] = {};
      if (entry?.noLocal) options.noLocal = true;
      if (entry?.retainAsPublished) options.retainAsPublished = true;
      if (entry?.retainHandling === 1 || entry?.retainHandling === 2) {
        options.retainHandling = entry.retainHandling;
      }
      return Object.keys(options).length > 0
        ? { topic, qos, options }
        : { topic, qos };
    });
    if (managed.pendingSubscribes.size >= MAX_PENDING_OPERATIONS) {
      throw new Error('Too many pending MQTT subscribe requests.');
    }
    const properties: MqttProperties = {};
    if (managed.protocolVersion === 5) {
      if (params.subscriptionIdentifier !== undefined) {
        if (
          !Number.isInteger(params.subscriptionIdentifier) ||
          params.subscriptionIdentifier < 1 ||
          params.subscriptionIdentifier > 268_435_455
        ) {
          throw new Error('MQTT subscription identifier must be between 1 and 268435455.');
        }
        properties.subscriptionIdentifier = params.subscriptionIdentifier;
      }
      const userProperties = normalizeUserProperties(
        params.userProperties,
        'MQTT SUBSCRIBE user properties',
      );
      if (userProperties) properties.userProperties = userProperties;
    }
    const packetId = this.allocatePacketId(managed);
    let resolveSub!: (rows: MqttSubackRow[]) => void;
    let rejectSub!: (error: Error) => void;
    const promise = new Promise<MqttSubackRow[]>((resolve, reject) => {
      resolveSub = resolve;
      rejectSub = reject;
    });
    void promise.catch(() => undefined);
    const timer = setTimeout(() => {
      const pending = managed.pendingSubscribes.get(packetId);
      if (!pending) return;
      managed.pendingSubscribes.delete(packetId);
      pending.reject(
        new Error(`MQTT SUBACK ${packetId} timed out.`),
      );
    }, managed.timeoutMs);
    timer.unref?.();
    managed.pendingSubscribes.set(packetId, {
      topics: subscriptions,
      resolve: resolveSub,
      reject: rejectSub,
      timer,
    });
    try {
      await this.writePacket(managed, {
        type: 'SUBSCRIBE',
        packetId,
        subscriptions,
        ...(Object.keys(properties).length > 0 ? { properties } : {}),
      });
    } catch (error) {
      const pending = managed.pendingSubscribes.get(packetId);
      if (pending) {
        managed.pendingSubscribes.delete(packetId);
        clearTimeout(pending.timer);
      }
      throw error;
    }
    this.emitFor(managed, {
      kind: 'control',
      direction: 'out',
      packetId,
      text: `SUBSCRIBE ${subscriptions
        .map((entry) => `${entry.topic} (QoS ${entry.qos})`)
        .join(', ')}`,
    });
    return promise;
  }

  async unsubscribe(params: MqttUnsubscribeParams): Promise<MqttUnsubackRow[]> {
    const managed = this.connections.get(params?.connectionId);
    if (!managed || managed.closedFinal || !managed.connected) {
      throw new Error('MQTT connection is not open.');
    }
    const rawTopics = Array.isArray(params.topics) ? params.topics : [];
    if (rawTopics.length === 0) {
      throw new Error('Add at least one MQTT topic filter to unsubscribe from.');
    }
    if (rawTopics.length > MAX_SUBSCRIPTIONS_PER_REQUEST) {
      throw new Error(
        `At most ${MAX_SUBSCRIPTIONS_PER_REQUEST} subscriptions can be removed at once.`,
      );
    }
    const topics = rawTopics.map((topic) => {
      const trimmed = String(topic ?? '').trim();
      validateMqttTopicFilter(trimmed);
      return trimmed;
    });
    if (managed.pendingUnsubscribes.size >= MAX_PENDING_OPERATIONS) {
      throw new Error('Too many pending MQTT unsubscribe requests.');
    }
    const properties: MqttProperties = {};
    if (managed.protocolVersion === 5) {
      const userProperties = normalizeUserProperties(
        params.userProperties,
        'MQTT UNSUBSCRIBE user properties',
      );
      if (userProperties) properties.userProperties = userProperties;
    }
    const packetId = this.allocatePacketId(managed);
    let resolveUnsub!: (rows: MqttUnsubackRow[]) => void;
    let rejectUnsub!: (error: Error) => void;
    const promise = new Promise<MqttUnsubackRow[]>((resolve, reject) => {
      resolveUnsub = resolve;
      rejectUnsub = reject;
    });
    void promise.catch(() => undefined);
    const timer = setTimeout(() => {
      const pending = managed.pendingUnsubscribes.get(packetId);
      if (!pending) return;
      managed.pendingUnsubscribes.delete(packetId);
      pending.reject(new Error(`MQTT UNSUBACK ${packetId} timed out.`));
    }, managed.timeoutMs);
    timer.unref?.();
    managed.pendingUnsubscribes.set(packetId, {
      topics,
      resolve: resolveUnsub,
      reject: rejectUnsub,
      timer,
    });
    try {
      await this.writePacket(managed, {
        type: 'UNSUBSCRIBE',
        packetId,
        topics,
        ...(Object.keys(properties).length > 0 ? { properties } : {}),
      });
    } catch (error) {
      const pending = managed.pendingUnsubscribes.get(packetId);
      if (pending) {
        managed.pendingUnsubscribes.delete(packetId);
        clearTimeout(pending.timer);
      }
      throw error;
    }
    this.emitFor(managed, {
      kind: 'control',
      direction: 'out',
      packetId,
      text: `UNSUBSCRIBE ${topics.join(', ')}`,
    });
    return promise;
  }

  async publish(params: MqttPublishParams): Promise<MqttPublishResult> {
    const managed = this.connections.get(params?.connectionId);
    if (!managed || managed.closedFinal || !managed.connected) {
      throw new Error('MQTT connection is not open.');
    }
    const topic = String(params.topic ?? '').trim();
    const topicAlias = params.topicAlias;
    if (
      managed.protocolVersion === 5 &&
      topic === '' &&
      topicAlias != null
    ) {
      // Existing topic alias reuse with an empty topic.
    } else {
      validateMqttTopicName(topic);
    }
    const qos = normalizeQos(params.qos);
    const retain = params.retain === true;
    const dup = params.dup === true;
    if (qos === 0 && dup) {
      throw new Error('QoS 0 MQTT PUBLISH must not set DUP.');
    }
    if (qos > 0 && managed.pendingPublishes.size >= managed.serverReceiveMaximum) {
      throw new Error('MQTT receive maximum exceeded for in-flight publishes.');
    }
    const payloadBytes = decodeMqttPayloadInput(
      String(params.payload ?? ''),
      params.payloadEncoding ?? 'text',
    );
    const properties: MqttProperties = {};
    if (managed.protocolVersion === 5) {
      if (params.payloadFormatIndicator !== undefined) {
        if (
          params.payloadFormatIndicator !== 0 &&
          params.payloadFormatIndicator !== 1
        ) {
          throw new Error('MQTT payload format indicator must be 0 or 1.');
        }
        properties.payloadFormatIndicator = params.payloadFormatIndicator;
      }
      if (params.messageExpiryInterval !== undefined) {
        properties.messageExpiryInterval = normalizeUint32(
          params.messageExpiryInterval,
          0,
          'MQTT message expiry interval',
        );
      }
      if (params.contentType) properties.contentType = String(params.contentType);
      if (params.responseTopic) {
        const responseTopic = String(params.responseTopic).trim();
        validateMqttTopicName(responseTopic);
        properties.responseTopic = responseTopic;
      }
      if (params.correlationData) {
        properties.correlationData = decodeMqttPayloadInput(
          params.correlationData,
          params.correlationDataEncoding ?? 'text',
        );
      }
      const userProperties = normalizeUserProperties(
        params.userProperties,
        'MQTT PUBLISH user properties',
      );
      if (userProperties) properties.userProperties = userProperties;
      if (topicAlias !== undefined) {
        if (!Number.isInteger(topicAlias) || topicAlias < 1 || topicAlias > 0xffff) {
          throw new Error('MQTT topic alias must be between 1 and 65535.');
        }
        properties.topicAlias = topicAlias;
      }
    } else if (
      params.payloadFormatIndicator !== undefined ||
      params.messageExpiryInterval !== undefined ||
      params.contentType ||
      params.responseTopic ||
      params.correlationData ||
      params.userProperties?.length ||
      params.topicAlias !== undefined
    ) {
      throw new Error('MQTT 5 publish properties require protocol version 5.');
    }
    const packetId =
      qos === 0 ? undefined : this.allocatePacketId(managed);
    if (packetId != null) {
      if (managed.pendingPublishes.size >= MAX_PENDING_OPERATIONS) {
        throw new Error('Too many pending MQTT publishes.');
      }
    }
    const publishPacket: MqttPublishPacket = {
      type: 'PUBLISH',
      dup,
      qos,
      retain,
      topic,
      payload: payloadBytes,
      ...(packetId != null ? { packetId } : {}),
      ...(Object.keys(properties).length > 0 ? { properties } : {}),
    };
    const encoded = encodeMqttPacket(publishPacket, managed.maxPacketBytes, {
      protocolVersion: managed.protocolVersion,
    });
    if (encoded.length > managed.maxPacketBytes) {
      throw new Error('MQTT publish exceeds the maximum packet size.');
    }
    if (qos === 0 || packetId == null) {
      await this.writePacket(managed, publishPacket);
      const fields = payloadEventFields(payloadBytes);
      this.emitFor(managed, {
        kind: 'sent',
        direction: 'out',
        topic,
        ...fields,
        qos,
        retain,
        ...(dup ? { dup: true } : {}),
        ...(publishPacket.properties
          ? { propertiesText: summarizeMqttProperties(publishPacket.properties) }
          : {}),
      });
      return {};
    }
    let resolvePublish!: (result: MqttPublishResult) => void;
    let rejectPublish!: (error: Error) => void;
    const promise = new Promise<MqttPublishResult>((resolve, reject) => {
      resolvePublish = resolve;
      rejectPublish = reject;
    });
    void promise.catch(() => undefined);
    const pending: PendingPublish = {
      stage: qos === 1 ? 'puback' : 'pubrec',
      packet: publishPacket,
      resolve: resolvePublish,
      reject: rejectPublish,
      timer: null as unknown as NodeJS.Timeout,
    };
    pending.timer = this.publishTimeout(managed, packetId, pending);
    managed.pendingPublishes.set(packetId, pending);
    try {
      await this.writePacket(managed, publishPacket);
    } catch (error) {
      const active = managed.pendingPublishes.get(packetId);
      if (active) {
        managed.pendingPublishes.delete(packetId);
        clearTimeout(active.timer);
      }
      throw error;
    }
    const fields = payloadEventFields(payloadBytes);
    this.emitFor(managed, {
      kind: 'sent',
      direction: 'out',
      topic,
      ...fields,
      qos,
      retain,
      ...(dup ? { dup: true } : {}),
      packetId,
      ...(publishPacket.properties
        ? { propertiesText: summarizeMqttProperties(publishPacket.properties) }
        : {}),
    });
    return promise;
  }

  ping(connectionId: string): Promise<void> {
    const managed = this.connections.get(connectionId);
    if (!managed || managed.closedFinal || !managed.connected) {
      return Promise.reject(new Error('MQTT connection is not open.'));
    }
    return this.sendPing(managed, false);
  }

  close(connectionId: string): void {
    const managed = this.connections.get(connectionId);
    if (!managed || managed.closedFinal) return;
    managed.closing = true;
    void (async () => {
      if (managed.connected) {
        try {
          const disconnectProperties: MqttProperties | undefined =
            managed.protocolVersion === 5 && managed.sessionExpiryInterval === 0
              ? { sessionExpiryInterval: 0 }
              : undefined;
          await this.writePacket(managed, {
            type: 'DISCONNECT',
            ...(disconnectProperties ? { properties: disconnectProperties } : {}),
          });
        } catch {
          // Best effort DISCONNECT before closing the socket.
        }
      }
      if (!managed.closedFinal) {
        this.finish(managed, 'Client closed', 1000);
      }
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
    for (const state of this.sessions.values()) {
      if (state.expiryTimer) clearTimeout(state.expiryTimer);
    }
    this.sessions.clear();
  }
}

