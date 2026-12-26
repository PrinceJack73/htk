import crypto from 'node:crypto';
import net from 'node:net';
import type { Socket } from 'node:net';
import { isIP } from 'node:net';
import tls from 'node:tls';
import type {
  MqttConnectParams,
  MqttConnectResult,
  MqttEventRow,
  MqttPublishParams,
  MqttPublishResult,
  MqttSubackRow,
  MqttSubscribeParams,
  MqttTransportScheme,
} from '../shared/contract';
import {
  MQTT_CONNACK_REASONS,
  MQTT_DEFAULT_MAX_PACKET_BYTES,
  MqttStreamDecoder,
  encodeMqttPacket,
  parseMqttBrokerUrl,
  validateMqttTopicFilter,
  validateMqttTopicName,
  type MqttPacket,
  type MqttQos,
  type MqttSubscription,
} from '../shared/mqtt-protocol';
import { WS_OPCODE_BINARY, WS_OPCODE_TEXT } from '../shared/ws-protocol';
import { WebSocketManager } from './websocket';

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const MAX_CONNECT_TIMEOUT_MS = 5 * 60_000;
const MAX_SUBSCRIPTIONS_PER_REQUEST = 100;
const MAX_PENDING_OPERATIONS = 1024;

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

interface PendingPublish {
  stage: 'puback' | 'pubrec' | 'pubcomp';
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
  cleanSession: boolean;
  timeoutMs: number;
  connected: boolean;
  closing: boolean;
  closedFinal: boolean;
  sessionPresent: boolean;
  pendingConnect: PendingConnect | null;
  pendingSubscribes: Map<number, PendingSubscribe>;
  pendingPublishes: Map<number, PendingPublish>;
  pendingPing: PendingPing | null;
  keepaliveTimer: NodeJS.Timeout | null;
  nextPacketId: number;
  inboundQos2: Set<number>;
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

export class MqttManager<TSender = unknown> {
  private readonly connections = new Map<string, ManagedMqtt<TSender>>();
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

  private finish(managed: ManagedMqtt<TSender>, reason: string, code: number): void {
    if (managed.closedFinal) return;
    managed.closedFinal = true;
    managed.connected = false;
    if (managed.keepaliveTimer) {
      clearTimeout(managed.keepaliveTimer);
      managed.keepaliveTimer = null;
    }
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
    managed.inboundQos2.clear();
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
    const bytes = encodeMqttPacket(packet, managed.maxPacketBytes);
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
        !managed.pendingPublishes.has(id)
      ) {
        return id;
      }
    }
    throw new Error('No MQTT packet identifiers are available.');
  }

  private handlePacket(managed: ManagedMqtt<TSender>, packet: MqttPacket): void {
    switch (packet.type) {
      case 'CONNACK': {
        if (packet.returnCode !== 0) {
          const message =
            MQTT_CONNACK_REASONS[packet.returnCode] ||
            `MQTT connection refused (code ${packet.returnCode})`;
          const error = new Error(message);
          this.emitFor(managed, {
            kind: 'error',
            code: packet.returnCode,
            error: message,
          });
          this.rejectPendingConnect(managed, error);
          this.finish(managed, message, 1006);
          return;
        }
        managed.connected = true;
        managed.sessionPresent = packet.sessionPresent;
        const pending = managed.pendingConnect;
        const result: MqttConnectResult = {
          connectionId: managed.id,
          url: managed.url,
          scheme: managed.scheme,
          clientId: managed.clientId,
          sessionPresent: packet.sessionPresent,
          keepalive: managed.keepalive,
        };
        this.emitFor(managed, {
          kind: 'connect',
          direction: 'in',
          sessionPresent: packet.sessionPresent,
          text: `Connected to ${managed.url} as ${managed.clientId}${packet.sessionPresent ? ' · session present' : ''}`,
        });
        this.resetKeepalive(managed);
        if (pending) {
          managed.pendingConnect = null;
          clearTimeout(pending.timer);
          pending.resolve(result);
        }
        return;
      }
      case 'PUBLISH': {
        const payload = new TextDecoder('utf-8', { fatal: false }).decode(
          packet.payload,
        );
        this.emitFor(managed, {
          kind: 'message',
          direction: 'in',
          topic: packet.topic,
          payload,
          qos: packet.qos,
          retain: packet.retain,
          ...(packet.packetId != null ? { packetId: packet.packetId } : {}),
          size: packet.payload.length,
        });
        if (packet.qos === 1 && packet.packetId != null) {
          void this.writePacket(managed, {
            type: 'PUBACK',
            packetId: packet.packetId,
          })
            .then(() => {
              if (managed.closedFinal) return;
              this.emitFor(managed, {
                kind: 'control',
                direction: 'out',
                packetId: packet.packetId,
                text: `PUBACK ${packet.packetId}`,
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
        this.emitFor(managed, {
          kind: 'control',
          direction: 'in',
          packetId: packet.packetId,
          text: `PUBACK ${packet.packetId}`,
        });
        const pending = managed.pendingPublishes.get(packet.packetId);
        if (pending) {
          managed.pendingPublishes.delete(packet.packetId);
          clearTimeout(pending.timer);
          pending.resolve({ packetId: packet.packetId });
        }
        return;
      }
      case 'PUBREC': {
        this.emitFor(managed, {
          kind: 'control',
          direction: 'in',
          packetId: packet.packetId,
          text: `PUBREC ${packet.packetId}`,
        });
        const pending = managed.pendingPublishes.get(packet.packetId);
        if (pending) {
          pending.stage = 'pubcomp';
          clearTimeout(pending.timer);
          pending.timer = this.publishTimeout(managed, packet.packetId, pending);
        }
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
        this.emitFor(managed, {
          kind: 'control',
          direction: 'in',
          packetId: packet.packetId,
          text: `PUBREL ${packet.packetId}`,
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
        this.emitFor(managed, {
          kind: 'control',
          direction: 'in',
          packetId: packet.packetId,
          text: `PUBCOMP ${packet.packetId}`,
        });
        const pending = managed.pendingPublishes.get(packet.packetId);
        if (pending) {
          managed.pendingPublishes.delete(packet.packetId);
          clearTimeout(pending.timer);
          pending.resolve({ packetId: packet.packetId });
        }
        return;
      }
      case 'SUBACK': {
        const pending = managed.pendingSubscribes.get(packet.packetId);
        const rows: MqttSubackRow[] = [];
        if (pending) {
          for (let index = 0; index < pending.topics.length; index += 1) {
            const subscription = pending.topics[index];
            const code = packet.returnCodes[index] ?? 0x80;
            const granted = code !== 0x80;
            rows.push({
              topic: subscription.topic,
              qos: subscription.qos,
              granted,
              code,
              ...(granted ? {} : { reason: 'Broker rejected the subscription.' }),
            });
          }
        }
        this.emitFor(managed, {
          kind: 'control',
          direction: 'in',
          packetId: packet.packetId,
          code: packet.returnCodes[0],
          text: `SUBACK ${packet.returnCodes
            .map((code) => (code === 0x80 ? 'FAILED' : `QoS ${code}`))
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
        this.emitFor(managed, {
          kind: 'control',
          direction: 'in',
          packetId: packet.packetId,
          text: `UNSUBACK ${packet.packetId}`,
        });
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
      case 'PINGREQ':
        throw new Error('Received an unexpected PINGREQ from the broker.');
      case 'CONNECT':
      case 'SUBSCRIBE':
      case 'UNSUBSCRIBE':
      case 'DISCONNECT':
      default:
        throw new Error(`Unexpected MQTT packet from broker: ${packet.type}`);
    }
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
      const error = new Error(
        `MQTT publish ${packetId} timed out waiting for acknowledgement.`,
      );
      pending.reject(error);
    }, managed.timeoutMs);
    timer.unref?.();
    return timer;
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
  ): Promise<MqttConnectResult> {
    const rawUrl = typeof params?.url === 'string' ? params.url.trim() : '';
    const parsed = parseMqttBrokerUrl(rawUrl);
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
    encodeMqttPacket(
      {
        type: 'CONNECT',
        cleanSession,
        keepalive,
        clientId,
        ...(username != null ? { username } : {}),
        ...(password != null ? { password } : {}),
      },
      MQTT_DEFAULT_MAX_PACKET_BYTES,
    );
    const managed: ManagedMqtt<TSender> = {
      id: crypto.randomUUID(),
      sender,
      url: rawUrl,
      scheme: parsed.scheme,
      transport: null,
      decoder: new MqttStreamDecoder(MQTT_DEFAULT_MAX_PACKET_BYTES),
      maxPacketBytes: MQTT_DEFAULT_MAX_PACKET_BYTES,
      clientId,
      keepalive,
      cleanSession,
      timeoutMs,
      connected: false,
      closing: false,
      closedFinal: false,
      sessionPresent: false,
      pendingConnect: null,
      pendingSubscribes: new Map(),
      pendingPublishes: new Map(),
      pendingPing: null,
      keepaliveTimer: null,
      nextPacketId: 1,
      inboundQos2: new Set(),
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
        const wsResult = await this.wsManager.connect(sender, {
          url: parsed.url.toString(),
          headers: params.headers,
          subprotocols: ['mqtt'],
          timeoutMs,
          verifyTls: params.verifyTls,
        });
        if (managed.closedFinal) {
          this.wsManager.close(wsResult.connectionId);
          throw new Error('MQTT connection was closed before it opened.');
        }
        managed.transport = { kind: 'ws', wsId: wsResult.connectionId };
        this.wsByWsId.set(wsResult.connectionId, managed);
        const queued = this.pendingWsEvents.get(wsResult.connectionId) ?? [];
        this.pendingWsEvents.delete(wsResult.connectionId);
        for (const event of queued) this.onWsEvent(sender, event);
      } else {
        const socket = parsed.secure
          ? tls.connect({
              host: parsed.hostname,
              port: parsed.port,
              rejectUnauthorized: params.verifyTls !== false,
              ...(isIP(parsed.hostname) === 0
                ? { servername: parsed.hostname }
                : {}),
            })
          : net.connect({ host: parsed.hostname, port: parsed.port });
        socket.setNoDelay?.(true);
        managed.transport = { kind: 'tcp', socket };
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const cleanup = () => {
            clearTimeout(timer);
            socket.off('error', onError);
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
          socket.once(parsed.secure ? 'secureConnect' : 'connect', onReady);
          socket.once('error', onError);
        });
        if (managed.closedFinal) {
          throw new Error('MQTT connection was closed before it opened.');
        }
        this.attachTcpSocket(managed, socket);
      }

      await this.writePacket(managed, {
        type: 'CONNECT',
        cleanSession,
        keepalive,
        clientId,
        ...(username != null ? { username } : {}),
        ...(password != null ? { password } : {}),
      });
      const result = await connectPromise;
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
      return { topic, qos: normalizeQos(entry?.qos) };
    });
    if (managed.pendingSubscribes.size >= MAX_PENDING_OPERATIONS) {
      throw new Error('Too many pending MQTT subscribe requests.');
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

  async publish(params: MqttPublishParams): Promise<MqttPublishResult> {
    const managed = this.connections.get(params?.connectionId);
    if (!managed || managed.closedFinal || !managed.connected) {
      throw new Error('MQTT connection is not open.');
    }
    const topic = String(params.topic ?? '').trim();
    validateMqttTopicName(topic);
    const qos = normalizeQos(params.qos);
    const retain = params.retain === true;
    const payloadText = String(params.payload ?? '');
    const payloadBytes = new TextEncoder().encode(payloadText);
    const packetId =
      qos === 0 ? undefined : this.allocatePacketId(managed);
    if (packetId != null) {
      if (managed.pendingPublishes.size >= MAX_PENDING_OPERATIONS) {
        throw new Error('Too many pending MQTT publishes.');
      }
    }
    const encoded = encodeMqttPacket(
      {
        type: 'PUBLISH',
        dup: false,
        qos,
        retain,
        topic,
        payload: payloadBytes,
        ...(packetId != null ? { packetId } : {}),
      },
      managed.maxPacketBytes,
    );
    if (encoded.length > managed.maxPacketBytes) {
      throw new Error('MQTT publish exceeds the maximum packet size.');
    }
    if (qos === 0 || packetId == null) {
      await this.writePacket(managed, {
        type: 'PUBLISH',
        dup: false,
        qos,
        retain,
        topic,
        payload: payloadBytes,
      });
      this.emitFor(managed, {
        kind: 'sent',
        direction: 'out',
        topic,
        payload: payloadText,
        qos,
        retain,
        size: payloadBytes.length,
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
      resolve: resolvePublish,
      reject: rejectPublish,
      timer: null as unknown as NodeJS.Timeout,
    };
    pending.timer = this.publishTimeout(managed, packetId, pending);
    managed.pendingPublishes.set(packetId, pending);
    try {
      await this.writePacket(managed, {
        type: 'PUBLISH',
        dup: false,
        qos,
        retain,
        topic,
        payload: payloadBytes,
        packetId,
      });
    } catch (error) {
      const active = managed.pendingPublishes.get(packetId);
      if (active) {
        managed.pendingPublishes.delete(packetId);
        clearTimeout(active.timer);
      }
      throw error;
    }
    this.emitFor(managed, {
      kind: 'sent',
      direction: 'out',
      topic,
      payload: payloadText,
      qos,
      retain,
      packetId,
      size: payloadBytes.length,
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
          await this.writePacket(managed, { type: 'DISCONNECT' });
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
  }
}
