import http from 'node:http';
import net from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { MqttEventRow } from '@shared/contract';
import {
  MqttStreamDecoder,
  encodeMqttPacket,
  type MqttConnectPacket,
  type MqttPacket,
  type MqttPacketIdPacket,
  type MqttPublishPacket,
  type MqttSubscribePacket,
  type MqttUnsubscribePacket,
} from '@shared/mqtt-protocol';
import {
  WS_OPCODE_BINARY,
  WS_OPCODE_CLOSE,
  WsMessageAssembler,
  concatBytes,
  decodeWsFrames,
  encodeWsFrame,
} from '@shared/ws-protocol';
import { websocketAcceptKey } from '../../electron/websocket';
import { MqttManager } from '../../electron/mqtt';

interface MockMqttBroker {
  url: string;
  connects: MqttConnectPacket[];
  subscribes: MqttSubscribePacket[];
  publishes: MqttPublishPacket[];
  packetsFromClient: MqttPacket[];
  pingRequests: number;
  disconnects: number;
  subscribeDenied: boolean;
  sendToClients(packet: MqttPacket): void;
  close(): Promise<void>;
}

interface BrokerOptions {
  refuseCode?: number;
  silentConnack?: boolean;
  subscribeDenied?: boolean;
}

async function startMockBroker(options: BrokerOptions = {}): Promise<MockMqttBroker> {
  const sockets = new Set<Socket>();
  const broker: MockMqttBroker = {
    url: '',
    connects: [],
    subscribes: [],
    publishes: [],
    packetsFromClient: [],
    pingRequests: 0,
    disconnects: 0,
    subscribeDenied: options.subscribeDenied === true,
    sendToClients(packet) {
      const bytes = Buffer.from(encodeMqttPacket(packet));
      for (const socket of sockets) {
        if (!socket.destroyed) socket.write(bytes);
      }
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setNoDelay(true);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    const decoder = new MqttStreamDecoder(1024 * 1024);
    const send = (packet: MqttPacket) => {
      if (!socket.destroyed) socket.write(Buffer.from(encodeMqttPacket(packet)));
    };
    socket.on('data', (chunk: Buffer) => {
      let packets: MqttPacket[];
      try {
        packets = decoder.push(
          new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
        );
      } catch {
        socket.destroy();
        return;
      }
      for (const packet of packets) {
        broker.packetsFromClient.push(packet);
        if (packet.type === 'CONNECT') {
          broker.connects.push(packet);
          if (!options.silentConnack) {
            send({
              type: 'CONNACK',
              sessionPresent: false,
              returnCode: options.refuseCode ?? 0,
            });
          }
          continue;
        }
        if (packet.type === 'SUBSCRIBE') {
          broker.subscribes.push(packet);
          send({
            type: 'SUBACK',
            packetId: packet.packetId,
            returnCodes: packet.subscriptions.map((subscription) =>
              broker.subscribeDenied ? 0x80 : subscription.qos,
            ),
          });
          continue;
        }
        if (packet.type === 'PUBLISH') {
          broker.publishes.push(packet);
          if (packet.qos === 1 && packet.packetId != null) {
            send({ type: 'PUBACK', packetId: packet.packetId });
          } else if (packet.qos === 2 && packet.packetId != null) {
            send({ type: 'PUBREC', packetId: packet.packetId });
          }
          continue;
        }
        if (packet.type === 'PUBREL') {
          send({ type: 'PUBCOMP', packetId: packet.packetId });
          continue;
        }
        if (packet.type === 'PINGREQ') {
          broker.pingRequests += 1;
          send({ type: 'PINGRESP' });
          continue;
        }
        if (packet.type === 'DISCONNECT') {
          broker.disconnects += 1;
          continue;
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  broker.url = `mqtt://127.0.0.1:${address.port}`;
  return broker;
}

interface MockMqttWsBroker {
  url: string;
  paths: string[];
  headers: http.IncomingHttpHeaders[];
  connects: MqttConnectPacket[];
  subscribes: MqttSubscribePacket[];
  publishes: MqttPublishPacket[];
  pingRequests: number;
  disconnects: number;
  close(): Promise<void>;
}

async function startMockMqttWsBroker(): Promise<MockMqttWsBroker> {
  const sockets = new Set<Duplex>();
  const paths: string[] = [];
  const headers: http.IncomingHttpHeaders[] = [];
  const connects: MqttConnectPacket[] = [];
  const subscribes: MqttSubscribePacket[] = [];
  const publishes: MqttPublishPacket[] = [];
  let pingRequests = 0;
  let disconnects = 0;
  const server = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end('not an mqtt websocket endpoint');
  });
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    paths.push(req.url ?? '');
    headers.push(req.headers);
    const key = String(req.headers['sec-websocket-key'] ?? '');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${websocketAcceptKey(key)}`,
        'Sec-WebSocket-Protocol: mqtt',
        '',
        '',
      ].join('\r\n'),
    );
    const send = (packet: MqttPacket) => {
      if (socket.destroyed) return;
      socket.write(
        Buffer.from(
          encodeWsFrame({
            opcode: WS_OPCODE_BINARY,
            payload: Buffer.from(encodeMqttPacket(packet)),
          }),
        ),
      );
    };
    const decoder = new MqttStreamDecoder(1024 * 1024);
    let buffer: Uint8Array = new Uint8Array();
    const assembler = new WsMessageAssembler(1024 * 1024);
    const handlePacket = (packet: MqttPacket) => {
      if (packet.type === 'CONNECT') {
        connects.push(packet);
        send({ type: 'CONNACK', sessionPresent: false, returnCode: 0 });
      } else if (packet.type === 'SUBSCRIBE') {
        subscribes.push(packet);
        send({
          type: 'SUBACK',
          packetId: packet.packetId,
          returnCodes: packet.subscriptions.map((subscription) => subscription.qos),
        });
      } else if (packet.type === 'PUBLISH') {
        publishes.push(packet);
        if (packet.qos === 1 && packet.packetId != null) {
          send({ type: 'PUBACK', packetId: packet.packetId });
        }
      } else if (packet.type === 'PINGREQ') {
        pingRequests += 1;
        send({ type: 'PINGRESP' });
      } else if (packet.type === 'DISCONNECT') {
        disconnects += 1;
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
          if (message.opcode === WS_OPCODE_BINARY) {
            try {
              for (const packet of decoder.push(message.payload)) {
                handlePacket(packet);
              }
            } catch {
              socket.destroy();
              return;
            }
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
    url: `ws://127.0.0.1:${address.port}/mqtt`,
    paths,
    headers,
    connects,
    subscribes,
    publishes,
    get pingRequests() {
      return pingRequests;
    },
    get disconnects() {
      return disconnects;
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function waitForEvent(
  events: MqttEventRow[],
  predicate: (event: MqttEventRow) => boolean,
  timeoutMs = 2000,
): Promise<MqttEventRow> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const match = events.find(predicate);
      if (match) {
        clearInterval(timer);
        resolve(match);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('Timed out waiting for MQTT event'));
      }
    }, 5);
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('MqttManager transport', () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  it('connects, subscribes, publishes QoS 0/1/2, receives messages and pings over localhost TCP', async () => {
    const broker = await startMockBroker();
    cleanups.push(() => broker.close());
    const events: MqttEventRow[] = [];
    const manager = new MqttManager<object>((_sender, event) => events.push(event));
    cleanups.push(() => manager.closeAll());
    const sender = {};

    const result = await manager.connect(sender, {
      url: broker.url,
      clientId: 'htk-test-client',
      username: 'alice',
      password: 'secret',
      keepalive: 0,
      cleanSession: false,
      timeoutMs: 2000,
    });
    expect(result).toMatchObject({
      scheme: 'mqtt',
      clientId: 'htk-test-client',
      sessionPresent: false,
      keepalive: 0,
    });
    expect(broker.connects).toHaveLength(1);
    expect(broker.connects[0]).toMatchObject({
      clientId: 'htk-test-client',
      username: 'alice',
      password: 'secret',
      cleanSession: false,
      keepalive: 0,
    });
    await waitForEvent(events, (event) => event.kind === 'connect');

    const subacks = await manager.subscribe({
      connectionId: result.connectionId,
      subscriptions: [
        { topic: 'sensors/+/temp', qos: 1 },
        { topic: 'alerts/#', qos: 2 },
      ],
    });
    expect(subacks).toEqual([
      { topic: 'sensors/+/temp', qos: 1, granted: true, code: 1 },
      { topic: 'alerts/#', qos: 2, granted: true, code: 2 },
    ]);
    expect(broker.subscribes[0].subscriptions).toEqual([
      { topic: 'sensors/+/temp', qos: 1 },
      { topic: 'alerts/#', qos: 2 },
    ]);

    const qos0 = await manager.publish({
      connectionId: result.connectionId,
      topic: 'out/qos0',
      payload: 'fire-and-forget',
      qos: 0,
      retain: false,
    });
    expect(qos0.packetId).toBeUndefined();

    const qos1 = await manager.publish({
      connectionId: result.connectionId,
      topic: 'out/qos1',
      payload: 'hello',
      qos: 1,
      retain: true,
    });
    expect(qos1.packetId).toBeGreaterThan(0);

    const qos2 = await manager.publish({
      connectionId: result.connectionId,
      topic: 'out/qos2',
      payload: 'exactly-once',
      qos: 2,
      retain: false,
    });
    expect(qos2.packetId).toBeGreaterThan(qos1.packetId as number);
    await waitFor(() =>
      broker.packetsFromClient.some(
        (packet) => packet.type === 'PUBREL' && packet.packetId === qos2.packetId,
      ),
    );
    expect(broker.publishes).toHaveLength(3);
    expect(broker.publishes.find((publish) => publish.topic === 'out/qos1')).toMatchObject({
      qos: 1,
      retain: true,
    });
    await waitForEvent(
      events,
      (event) =>
        event.kind === 'sent' &&
        event.topic === 'out/qos1' &&
        event.payload === 'hello' &&
        event.retain === true,
    );
    await waitForEvent(
      events,
      (event) => event.kind === 'control' && event.text === 'PUBACK 2',
    );

    broker.sendToClients({
      type: 'PUBLISH',
      dup: false,
      qos: 1,
      retain: false,
      topic: 'sensors/kitchen/temp',
      packetId: 77,
      payload: new TextEncoder().encode('21.5'),
    });
    const received = await waitForEvent(
      events,
      (event) =>
        event.kind === 'message' && event.topic === 'sensors/kitchen/temp',
    );
    expect(received).toMatchObject({
      direction: 'in',
      qos: 1,
      payload: '21.5',
      packetId: 77,
      size: 4,
    });
    await waitFor(() =>
      broker.packetsFromClient.some(
        (packet) => packet.type === 'PUBACK' && packet.packetId === 77,
      ),
    );

    broker.sendToClients({
      type: 'PUBLISH',
      dup: false,
      qos: 2,
      retain: true,
      topic: 'alerts/#'.replace('#', 'fire'),
      packetId: 88,
      payload: new TextEncoder().encode('smoke'),
    });
    const receivedQos2 = await waitForEvent(
      events,
      (event) => event.kind === 'message' && event.packetId === 88,
    );
    expect(receivedQos2).toMatchObject({ qos: 2, retain: true, payload: 'smoke' });
    await waitFor(() =>
      broker.packetsFromClient.some(
        (packet) => packet.type === 'PUBREC' && packet.packetId === 88,
      ),
    );
    broker.sendToClients({ type: 'PUBREL', packetId: 88 });
    await waitFor(() =>
      broker.packetsFromClient.some(
        (packet) => packet.type === 'PUBCOMP' && packet.packetId === 88,
      ),
    );

    const beforePing = broker.pingRequests;
    await manager.ping(result.connectionId);
    expect(broker.pingRequests).toBe(beforePing + 1);
    await waitForEvent(
      events,
      (event) => event.kind === 'control' && event.text === 'PINGRESP',
    );

    manager.close(result.connectionId);
    const close = await waitForEvent(events, (event) => event.kind === 'close');
    expect(close.reason).toBe('Client closed');
    await waitFor(() => broker.disconnects === 1);
    await expect(
      manager.publish({
        connectionId: result.connectionId,
        topic: 'out/late',
        payload: 'late',
        qos: 0,
        retain: false,
      }),
    ).rejects.toThrow(/not open/i);
    await expect(manager.connect(sender, { url: 'http://not-mqtt.test' })).rejects.toThrow(
      /scheme/i,
    );
  });

  it('returns failed SUBACK rows and rejects invalid topics', async () => {
    const broker = await startMockBroker({ subscribeDenied: true });
    cleanups.push(() => broker.close());
    const manager = new MqttManager<object>(() => undefined);
    cleanups.push(() => manager.closeAll());
    const result = await manager.connect({}, { url: broker.url, keepalive: 0, timeoutMs: 2000 });
    const rows = await manager.subscribe({
      connectionId: result.connectionId,
      subscriptions: [{ topic: 'denied/topic', qos: 1 }],
    });
    expect(rows[0]).toMatchObject({
      topic: 'denied/topic',
      granted: false,
      code: 0x80,
    });
    expect(rows[0].reason).toMatch(/rejected/i);
    await expect(
      manager.subscribe({
        connectionId: result.connectionId,
        subscriptions: [{ topic: 'bad/#/topic', qos: 1 }],
      }),
    ).rejects.toThrow(/final/i);
    await expect(
      manager.publish({
        connectionId: result.connectionId,
        topic: 'bad/+',
        payload: 'x',
        qos: 0,
        retain: false,
      }),
    ).rejects.toThrow(/wildcards/i);
  });

  it('connects over MQTT WebSocket transport with custom upgrade headers', async () => {
    const broker = await startMockMqttWsBroker();
    cleanups.push(() => broker.close());
    const events: MqttEventRow[] = [];
    const manager = new MqttManager<object>((_sender, event) => events.push(event));
    cleanups.push(() => manager.closeAll());

    const result = await manager.connect({}, {
      url: broker.url,
      headers: [{ name: 'X-Test', value: 'yes' }],
      clientId: 'ws-client',
      keepalive: 0,
      timeoutMs: 2000,
    });
    expect(result).toMatchObject({
      scheme: 'ws',
      clientId: 'ws-client',
      sessionPresent: false,
    });
    expect(broker.paths[0]).toBe('/mqtt');
    expect(broker.headers[0]['x-test']).toBe('yes');
    expect(broker.headers[0]['sec-websocket-protocol']).toBe('mqtt');
    expect(broker.connects[0].clientId).toBe('ws-client');

    const rows = await manager.subscribe({
      connectionId: result.connectionId,
      subscriptions: [{ topic: 'ws/#', qos: 1 }],
    });
    expect(rows[0]).toMatchObject({ topic: 'ws/#', qos: 1, granted: true });
    expect(broker.subscribes[0].subscriptions).toEqual([{ topic: 'ws/#', qos: 1 }]);

    const published = await manager.publish({
      connectionId: result.connectionId,
      topic: 'ws/out',
      payload: 'hello-ws',
      qos: 1,
      retain: false,
    });
    expect(published.packetId).toBeGreaterThan(0);
    expect(broker.publishes.find((publish) => publish.topic === 'ws/out')).toMatchObject({
      qos: 1,
    });

    await manager.ping(result.connectionId);
    expect(broker.pingRequests).toBe(1);
    await waitForEvent(
      events,
      (event) => event.kind === 'control' && event.text === 'PINGRESP',
    );
    manager.close(result.connectionId);
    await waitForEvent(events, (event) => event.kind === 'close');
    expect(broker.disconnects).toBe(1);
  });

  it('surfaces broker refusal, timeout and validation errors', async () => {
    const refusing = await startMockBroker({ refuseCode: 5 });
    cleanups.push(() => refusing.close());
    const silent = await startMockBroker({ silentConnack: true });
    cleanups.push(() => silent.close());
    const events: MqttEventRow[] = [];
    const manager = new MqttManager<object>((_sender, event) => events.push(event));
    cleanups.push(() => manager.closeAll());

    await expect(
      manager.connect({}, { url: refusing.url, timeoutMs: 1500 }),
    ).rejects.toThrow(/not authorized/i);
    expect(events.some((event) => event.kind === 'error')).toBe(true);

    await expect(
      manager.connect({}, { url: silent.url, timeoutMs: 150 }),
    ).rejects.toThrow(/timed out/i);
    await expect(
      manager.connect({}, {
        url: silent.url,
        cleanSession: false,
        clientId: '',
      }),
    ).rejects.toThrow(/client id is required/i);
    await expect(
      manager.connect({}, {
        url: silent.url,
        username: '',
        password: 'secret',
      }),
    ).rejects.toThrow(/password requires a username/i);
    await expect(manager.connect({}, { url: silent.url, keepalive: 70000 })).rejects.toThrow(
      /keepalive/i,
    );
    await expect(
      manager.publish({
        connectionId: 'missing',
        topic: 'a',
        payload: 'b',
        qos: 0,
        retain: false,
      }),
    ).rejects.toThrow(/not open/i);
  });
});

interface AdvancedBroker {
  url: string;
  connects: MqttConnectPacket[];
  subscribes: MqttSubscribePacket[];
  unsubscribes: MqttUnsubscribePacket[];
  publishes: MqttPublishPacket[];
  pubrels: MqttPacketIdPacket[];
  disconnects: number;
  willsPublished: Array<{
    topic: string;
    payload: Uint8Array;
    qos: number;
    retain: boolean;
  }>;
  sessionPresent: boolean;
  dropQos1OnPublishOnce: boolean;
  dropPubrelOnce: boolean;
  subscribeCodes?: number[];
  unsubackCodes?: number[];
  sendToClients(packet: MqttPacket): void;
  destroyClients(): void;
  close(): Promise<void>;
}

async function startAdvancedBroker(options: {
  protocolVersion?: 4 | 5;
} = {}): Promise<AdvancedBroker> {
  const version = options.protocolVersion ?? 5;
  const sockets = new Set<Socket>();
  const socketWills = new Map<
    Socket,
    { will: NonNullable<MqttConnectPacket['will']>; graceful: boolean }
  >();
  const broker: AdvancedBroker = {
    url: '',
    connects: [],
    subscribes: [],
    unsubscribes: [],
    publishes: [],
    pubrels: [],
    disconnects: 0,
    willsPublished: [],
    sessionPresent: false,
    dropQos1OnPublishOnce: false,
    dropPubrelOnce: false,
    sendToClients(packet) {
      const bytes = Buffer.from(
        encodeMqttPacket(packet, undefined, { protocolVersion: version }),
      );
      for (const socket of sockets) {
        if (!socket.destroyed) socket.write(bytes);
      }
    },
    destroyClients() {
      for (const socket of sockets) socket.destroy();
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setNoDelay(true);
    const decoder = new MqttStreamDecoder(1024 * 1024, version);
    const send = (packet: MqttPacket) => {
      if (!socket.destroyed) {
        socket.write(
          Buffer.from(
            encodeMqttPacket(packet, undefined, { protocolVersion: version }),
          ),
        );
      }
    };
    socket.on('close', () => {
      sockets.delete(socket);
      const entry = socketWills.get(socket);
      socketWills.delete(socket);
      if (entry && !entry.graceful) {
        broker.willsPublished.push({
          topic: entry.will.topic,
          payload: entry.will.payload,
          qos: entry.will.qos,
          retain: entry.will.retain,
        });
      }
    });
    socket.on('error', () => undefined);
    socket.on('data', (chunk: Buffer) => {
      let packets: MqttPacket[];
      try {
        packets = decoder.push(
          new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
        );
      } catch {
        socket.destroy();
        return;
      }
      for (const packet of packets) {
        if (packet.type === 'CONNECT') {
          broker.connects.push(packet);
          if (packet.will) {
            socketWills.set(socket, { will: packet.will, graceful: false });
          }
          send({
            type: 'CONNACK',
            sessionPresent: broker.sessionPresent,
            returnCode: 0,
            ...(version === 5 ? { reasonCode: 0, properties: { receiveMaximum: 10 } } : {}),
          });
          continue;
        }
        if (packet.type === 'SUBSCRIBE') {
          broker.subscribes.push(packet);
          const returnCodes =
            broker.subscribeCodes ??
            packet.subscriptions.map((subscription) => subscription.qos);
          send({
            type: 'SUBACK',
            packetId: packet.packetId,
            returnCodes,
            ...(version === 5
              ? { reasonCodes: returnCodes, properties: { reasonString: 'granted' } }
              : {}),
          });
          continue;
        }
        if (packet.type === 'UNSUBSCRIBE') {
          broker.unsubscribes.push(packet);
          send({
            type: 'UNSUBACK',
            packetId: packet.packetId,
            ...(version === 5
              ? {
                  reasonCodes: broker.unsubackCodes ?? packet.topics.map(() => 0),
                  properties: { reasonString: 'removed' },
                }
              : {}),
          });
          continue;
        }
        if (packet.type === 'PUBLISH') {
          if (packet.qos > 0 && broker.dropQos1OnPublishOnce) {
            broker.dropQos1OnPublishOnce = false;
            socket.destroy();
            return;
          }
          broker.publishes.push(packet);
          if (packet.qos === 1 && packet.packetId != null) {
            send({
              type: 'PUBACK',
              packetId: packet.packetId,
              ...(version === 5 ? { reasonCode: 0 } : {}),
            });
          } else if (packet.qos === 2 && packet.packetId != null) {
            send({ type: 'PUBREC', packetId: packet.packetId });
          }
          continue;
        }
        if (packet.type === 'PUBREL') {
          if (broker.dropPubrelOnce) {
            broker.dropPubrelOnce = false;
            socket.destroy();
            return;
          }
          broker.pubrels.push(packet);
          send({ type: 'PUBCOMP', packetId: packet.packetId });
          continue;
        }
        if (packet.type === 'PINGREQ') {
          send({ type: 'PINGRESP' });
          continue;
        }
        if (packet.type === 'DISCONNECT') {
          broker.disconnects += 1;
          const entry = socketWills.get(socket);
          if (entry) entry.graceful = true;
          socket.end();
          continue;
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  broker.url = `mqtt://127.0.0.1:${address.port}`;
  return broker;
}

async function startMqttConnectProxy(options: {
  exchangeId?: string;
  websocketExchangeId?: string;
} = {}): Promise<{
  host: string;
  port: number;
  connectRequests: string[];
  wsRequests: string[];
  close(): Promise<void>;
}> {
  const connectRequests: string[] = [];
  const wsRequests: string[] = [];
  const sockets = new Set<Socket>();
  const server = net.createServer((client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => undefined);
    let buffer = Buffer.alloc(0);
    let established = false;
    let upstream: Socket | null = null;
    const handleHead = (head: string) => {
      const lines = head.split('\r\n');
      const [method, target] = (lines[0] ?? '').split(' ');
      if (method === 'CONNECT') {
        connectRequests.push(head);
        const colon = target.lastIndexOf(':');
        const host = target.slice(0, colon);
        const port = Number(target.slice(colon + 1));
        upstream = net.connect({ host, port }, () => {
          let response = 'HTTP/1.1 200 Connection Established\r\n';
          if (options.exchangeId) {
            response += `X-Htk-Exchange-Id: ${options.exchangeId}\r\n`;
          }
          response += '\r\n';
          client.write(response);
          established = true;
          if (buffer.length > 0) {
            upstream?.write(buffer);
            buffer = Buffer.alloc(0);
          }
        });
        upstream.on('data', (chunk: Buffer) => client.write(chunk));
        upstream.on('error', () => client.destroy());
        upstream.on('close', () => client.destroy());
        client.on('data', (chunk: Buffer) => {
          if (established) upstream?.write(chunk);
          else buffer = Buffer.concat([buffer, chunk]);
        });
        client.on('close', () => upstream?.destroy());
        return;
      }
      // Absolute-form HTTP GET proxy path used for ws:// upgrades.
      wsRequests.push(head);
      let absolute: URL;
      try {
        absolute = new URL(target);
      } catch {
        client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return;
      }
      const upstreamSocket = net.connect(
        { host: absolute.hostname, port: Number(absolute.port || 80) },
        () => {
          const forwarded = [
            `GET ${absolute.pathname}${absolute.search} HTTP/1.1`,
            ...lines.slice(1),
            '',
            '',
          ].join('\r\n');
          upstreamSocket.write(forwarded);
        },
      );
      upstream = upstreamSocket;
      let responseBuffer = Buffer.alloc(0);
      let responseHeadSent = false;
      upstreamSocket.on('data', (chunk: Buffer) => {
        if (!responseHeadSent) {
          responseBuffer = Buffer.concat([responseBuffer, chunk]);
          const index = responseBuffer.indexOf('\r\n\r\n');
          if (index < 0) return;
          let headText = responseBuffer.subarray(0, index).toString('utf8');
          if (options.websocketExchangeId && headText.startsWith('HTTP/1.1 101')) {
            headText += `\r\nX-Htk-Exchange-Id: ${options.websocketExchangeId}`;
          }
          responseHeadSent = true;
          client.write(`${headText}\r\n\r\n`);
          client.write(responseBuffer.subarray(index + 4));
          responseBuffer = Buffer.alloc(0);
          return;
        }
        client.write(chunk);
      });
      client.on('data', (chunk: Buffer) => {
        if (responseHeadSent) upstreamSocket.write(chunk);
      });
      upstreamSocket.on('error', () => client.destroy());
      upstreamSocket.on('close', () => client.destroy());
      client.on('close', () => upstreamSocket.destroy());
    };
    let headerBuffer = Buffer.alloc(0);
    const onHeadData = (chunk: Buffer) => {
      headerBuffer = Buffer.concat([headerBuffer, chunk]);
      const index = headerBuffer.indexOf('\r\n\r\n');
      if (index < 0) return;
      const head = headerBuffer.subarray(0, index).toString('utf8');
      const rest = headerBuffer.subarray(index + 4);
      client.off('data', onHeadData);
      buffer = Buffer.from(rest);
      handleHead(head);
    };
    client.on('data', onHeadData);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    host: '127.0.0.1',
    port: address.port,
    connectRequests,
    wsRequests,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('MqttManager MQTT 5, wills, sessions, unsubscribe, binary and routing', () => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  it('connects with MQTT 5 properties and will, subscribes, unsubscribes and publishes binary payloads', async () => {
    const broker = await startAdvancedBroker({ protocolVersion: 5 });
    cleanups.push(() => broker.close());
    broker.unsubackCodes = [0, 0x11];
    const events: MqttEventRow[] = [];
    const manager = new MqttManager<object>((_sender, event) => events.push(event));
    cleanups.push(() => manager.closeAll());
    const sender = {};

    const result = await manager.connect(sender, {
      url: broker.url,
      protocolVersion: 5,
      clientId: 'v5-client',
      username: 'alice',
      password: 'secret',
      keepalive: 0,
      cleanSession: true,
      sessionExpiryInterval: 120,
      receiveMaximum: 5,
      maximumPacketSize: 1024 * 1024,
      topicAliasMaximum: 4,
      userProperties: [{ key: 'client', value: 'desktop' }],
      timeoutMs: 2000,
      will: {
        topic: 'clients/v5/status',
        payload: 'gone',
        payloadEncoding: 'text',
        qos: 1,
        retain: true,
        properties: {
          willDelayInterval: 5,
          messageExpiryInterval: 60,
          contentType: 'text/plain',
          responseTopic: 'status/reply',
          correlationData: 'trace-1',
          userProperties: [{ key: 'env', value: 'test' }],
        },
      },
    });
    expect(result).toMatchObject({
      scheme: 'mqtt',
      protocolVersion: 5,
      clientId: 'v5-client',
      route: 'direct',
      captured: false,
      willConfigured: true,
    });
    expect(broker.connects).toHaveLength(1);
    expect(broker.connects[0]).toMatchObject({
      protocolLevel: 5,
      cleanSession: true,
      clientId: 'v5-client',
      keepalive: 0,
      properties: {
        sessionExpiryInterval: 120,
        receiveMaximum: 5,
        maximumPacketSize: 1024 * 1024,
        topicAliasMaximum: 4,
        userProperties: [{ key: 'client', value: 'desktop' }],
      },
      will: {
        topic: 'clients/v5/status',
        qos: 1,
        retain: true,
        properties: {
          willDelayInterval: 5,
          messageExpiryInterval: 60,
          contentType: 'text/plain',
          responseTopic: 'status/reply',
          correlationData: new TextEncoder().encode('trace-1'),
          userProperties: [{ key: 'env', value: 'test' }],
        },
      },
    });
    expect(
      new TextDecoder().decode(broker.connects[0].will?.payload),
    ).toBe('gone');

    const rows = await manager.subscribe({
      connectionId: result.connectionId,
      subscriptionIdentifier: 7,
      userProperties: [{ key: 'sub', value: 'desk' }],
      subscriptions: [
        {
          topic: 'sensors/#',
          qos: 1,
          noLocal: true,
          retainAsPublished: true,
          retainHandling: 2,
        },
      ],
    });
    expect(rows).toEqual([
      { topic: 'sensors/#', qos: 1, granted: true, code: 1 },
    ]);
    expect(broker.subscribes[0]).toMatchObject({
      packetId: expect.any(Number),
      properties: {
        subscriptionIdentifier: 7,
        userProperties: [{ key: 'sub', value: 'desk' }],
      },
      subscriptions: [
        {
          topic: 'sensors/#',
          qos: 1,
          options: {
            noLocal: true,
            retainAsPublished: true,
            retainHandling: 2,
          },
        },
      ],
    });

    const binaryPayload = await manager.publish({
      connectionId: result.connectionId,
      topic: 'out/binary',
      payload: 'AQIDBA==',
      payloadEncoding: 'base64',
      qos: 1,
      retain: true,
      payloadFormatIndicator: 1,
      messageExpiryInterval: 60,
      contentType: 'application/octet-stream',
      responseTopic: 'reply/here',
      correlationData: 'corr-1',
      topicAlias: 2,
      userProperties: [{ key: 'trace', value: 'abc' }],
    });
    expect(binaryPayload.packetId).toBeGreaterThan(0);
    const published = broker.publishes.find((packet) => packet.topic === 'out/binary');
    expect(published).toBeDefined();
    expect(Array.from(published!.payload)).toEqual([1, 2, 3, 4]);
    expect(published).toMatchObject({
      qos: 1,
      retain: true,
      dup: false,
      properties: {
        payloadFormatIndicator: 1,
        messageExpiryInterval: 60,
        contentType: 'application/octet-stream',
        responseTopic: 'reply/here',
        correlationData: new TextEncoder().encode('corr-1'),
        topicAlias: 2,
        userProperties: [{ key: 'trace', value: 'abc' }],
      },
    });
    const sentBinary = await waitForEvent(
      events,
      (event) => event.kind === 'sent' && event.topic === 'out/binary',
    );
    expect(sentBinary).toMatchObject({
      payloadFormat: 'binary',
      payloadBase64: 'AQIDBA==',
      size: 4,
      qos: 1,
      retain: true,
      packetId: binaryPayload.packetId,
    });
    expect(sentBinary.propertiesText).toMatch(/contentType=application\/octet-stream/);
    expect(sentBinary.propertiesText).toMatch(/trace=abc/);

    await manager.publish({
      connectionId: result.connectionId,
      topic: 'out/hex',
      payload: '0a0b',
      payloadEncoding: 'hex',
      qos: 0,
      retain: false,
    });
    await waitFor(() =>
      broker.publishes.some((packet) => packet.topic === 'out/hex'),
    );
    expect(
      Array.from(broker.publishes.find((packet) => packet.topic === 'out/hex')!.payload),
    ).toEqual([10, 11]);

    broker.sendToClients({
      type: 'PUBLISH',
      dup: false,
      qos: 0,
      retain: false,
      topic: 'in/binary',
      payload: new Uint8Array([0xff, 0x00, 0x01]),
      properties: {
        contentType: 'application/octet-stream',
        userProperties: [{ key: 'from', value: 'broker' }],
      },
    });
    const incomingBinary = await waitForEvent(
      events,
      (event) => event.kind === 'message' && event.topic === 'in/binary',
    );
    expect(incomingBinary).toMatchObject({
      payloadFormat: 'binary',
      payloadBase64: '/wAB',
      size: 3,
    });
    expect(incomingBinary.propertiesText).toMatch(/from=broker/);

    broker.sendToClients({
      type: 'PUBLISH',
      dup: false,
      qos: 0,
      retain: false,
      topic: 'in/text',
      payload: new TextEncoder().encode('hello'),
    });
    const incomingText = await waitForEvent(
      events,
      (event) => event.kind === 'message' && event.topic === 'in/text',
    );
    expect(incomingText).toMatchObject({
      payload: 'hello',
      payloadFormat: 'text',
      payloadBase64: 'aGVsbG8=',
      size: 5,
    });

    const unsubRows = await manager.unsubscribe({
      connectionId: result.connectionId,
      topics: ['sensors/#', 'alerts/#'],
      userProperties: [{ key: 'why', value: 'cleanup' }],
    });
    expect(unsubRows).toEqual([
      { topic: 'sensors/#', success: true, code: 0 },
      { topic: 'alerts/#', success: true, code: 0x11 },
    ]);
    expect(broker.unsubscribes[0]).toMatchObject({
      topics: ['sensors/#', 'alerts/#'],
      properties: { userProperties: [{ key: 'why', value: 'cleanup' }] },
    });
    await waitForEvent(
      events,
      (event) =>
        event.kind === 'control' &&
        event.direction === 'out' &&
        event.text === 'UNSUBSCRIBE sensors/#, alerts/#',
    );

    manager.close(result.connectionId);
    await waitForEvent(events, (event) => event.kind === 'close');
    await waitFor(() => broker.disconnects === 1);
    expect(broker.willsPublished).toEqual([]);
  });

  it('sends will messages and publishes them on abrupt disconnect but not graceful close (3.1.1 and 5.0)', async () => {
    for (const protocolVersion of [4, 5] as const) {
      const broker = await startAdvancedBroker({ protocolVersion });
      cleanups.push(() => broker.close());
      const events: MqttEventRow[] = [];
      const manager = new MqttManager<object>((_sender, event) => events.push(event));
      cleanups.push(() => manager.closeAll());
      const result = await manager.connect({}, {
        url: broker.url,
        protocolVersion,
        clientId: `will-${protocolVersion}`,
        keepalive: 0,
        timeoutMs: 2000,
        will: {
          topic: `will/${protocolVersion}`,
          payload: protocolVersion === 5 ? 'bye-v5' : 'bye-v4',
          payloadEncoding: 'text',
          qos: 1,
          retain: true,
          ...(protocolVersion === 5
            ? {
                properties: {
                  willDelayInterval: 3,
                  contentType: 'text/plain',
                },
              }
            : {}),
        },
      });
      expect(result.willConfigured).toBe(true);
      expect(broker.connects[0].will).toMatchObject({
        topic: `will/${protocolVersion}`,
        qos: 1,
        retain: true,
      });
      if (protocolVersion === 5) {
        expect(broker.connects[0].will?.properties).toMatchObject({
          willDelayInterval: 3,
          contentType: 'text/plain',
        });
      }
      broker.destroyClients();
      await waitForEvent(events, (event) => event.kind === 'close');
      await waitFor(() => broker.willsPublished.length === 1);
      expect(broker.willsPublished[0]).toMatchObject({
        topic: `will/${protocolVersion}`,
        qos: 1,
        retain: true,
      });
      expect(new TextDecoder().decode(broker.willsPublished[0].payload)).toBe(
        protocolVersion === 5 ? 'bye-v5' : 'bye-v4',
      );

      const graceful = await manager.connect({}, {
        url: broker.url,
        protocolVersion,
        clientId: `will-graceful-${protocolVersion}`,
        keepalive: 0,
        timeoutMs: 2000,
        will: {
          topic: `will/graceful/${protocolVersion}`,
          payload: 'should-not-publish',
          qos: 0,
          retain: false,
        },
      });
      manager.close(graceful.connectionId);
      await waitFor(() => broker.disconnects === 1);
      await waitForEvent(events, (event) => event.kind === 'close');
      expect(broker.willsPublished).toHaveLength(1);
    }
  });

  it('replays unacknowledged QoS 1 PUBLISH and QoS 2 PUBREL after reconnect with DUP', async () => {
    const broker = await startAdvancedBroker({ protocolVersion: 5 });
    cleanups.push(() => broker.close());
    const events: MqttEventRow[] = [];
    const manager = new MqttManager<object>((_sender, event) => events.push(event));
    cleanups.push(() => manager.closeAll());
    const params = {
      url: broker.url,
      protocolVersion: 5 as const,
      clientId: 'session-client',
      keepalive: 0,
      cleanSession: false,
      sessionExpiryInterval: 300,
      timeoutMs: 2000,
    };
    const first = await manager.connect({}, params);
    expect(first.sessionPresent).toBe(false);

    broker.dropQos1OnPublishOnce = true;
    await expect(
      manager.publish({
        connectionId: first.connectionId,
        topic: 'out/qos1',
        payload: 'one',
        qos: 1,
        retain: false,
      }),
    ).rejects.toThrow(/closed|ECONNRESET|socket/i);
    await waitForEvent(events, (event) => event.kind === 'close');
    expect(broker.publishes).toHaveLength(0);

    broker.sessionPresent = true;
    const second = await manager.connect({}, params);
    expect(second.sessionPresent).toBe(true);
    await waitFor(() =>
      broker.publishes.some(
        (packet) => packet.topic === 'out/qos1' && packet.dup === true,
      ),
    );
    const replayed = broker.publishes.find((packet) => packet.topic === 'out/qos1')!;
    expect(replayed).toMatchObject({ qos: 1, dup: true });
    await waitForEvent(
      events,
      (event) =>
        event.kind === 'sent' &&
        event.topic === 'out/qos1' &&
        event.replayed === true &&
        event.dup === true,
    );
    await waitForEvent(
      events,
      (event) => event.kind === 'control' && event.text === `PUBACK ${replayed.packetId}`,
    );

    broker.dropPubrelOnce = true;
    await expect(
      manager.publish({
        connectionId: second.connectionId,
        topic: 'out/qos2',
        payload: 'two',
        qos: 2,
        retain: false,
      }),
    ).rejects.toThrow(/closed|ECONNRESET|socket/i);
    await waitForEvent(
      events,
      (event) =>
        event.kind === 'control' &&
        event.direction === 'out' &&
        typeof event.text === 'string' &&
        event.text.startsWith('PUBREL ') &&
        event.text.endsWith('(replayed)') === false,
    );
    const firstQos2 = broker.publishes.find((packet) => packet.topic === 'out/qos2')!;
    expect(firstQos2).toBeDefined();

    const third = await manager.connect({}, params);
    expect(third.sessionPresent).toBe(true);
    await waitFor(() =>
      broker.pubrels.some((packet) => packet.packetId === firstQos2.packetId),
    );
    expect(
      broker.publishes.filter((packet) => packet.topic === 'out/qos2'),
    ).toHaveLength(1);
    await waitForEvent(
      events,
      (event) =>
        event.kind === 'control' &&
        event.direction === 'out' &&
        event.text === `PUBREL ${firstQos2.packetId} (replayed)`,
    );
    await waitForEvent(
      events,
      (event) =>
        event.kind === 'control' &&
        event.direction === 'in' &&
        event.text === `PUBCOMP ${firstQos2.packetId}`,
    );
    manager.close(third.connectionId);
    await waitForEvent(events, (event) => event.kind === 'close');
  });

  it('clears stored session state on clean start and replays MQTT 3.1.1 sessions with cleanSession=false', async () => {
    const broker = await startAdvancedBroker({ protocolVersion: 5 });
    cleanups.push(() => broker.close());
    const events: MqttEventRow[] = [];
    const manager = new MqttManager<object>((_sender, event) => events.push(event));
    cleanups.push(() => manager.closeAll());
    const base = {
      url: broker.url,
      protocolVersion: 5 as const,
      clientId: 'clean-start-client',
      keepalive: 0,
      sessionExpiryInterval: 300,
      timeoutMs: 2000,
    };
    const first = await manager.connect({}, { ...base, cleanSession: false });
    broker.dropQos1OnPublishOnce = true;
    await expect(
      manager.publish({
        connectionId: first.connectionId,
        topic: 'out/drop',
        payload: 'drop',
        qos: 1,
        retain: false,
      }),
    ).rejects.toThrow(/closed|ECONNRESET|socket/i);
    await waitForEvent(events, (event) => event.kind === 'close');

    broker.sessionPresent = false;
    const cleaned = await manager.connect({}, { ...base, cleanSession: true });
    expect(cleaned.sessionPresent).toBe(false);
    expect(broker.connects[broker.connects.length - 1]).toMatchObject({
      cleanSession: true,
      protocolLevel: 5,
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(
      broker.publishes.filter((packet) => packet.topic === 'out/drop'),
    ).toHaveLength(0);
    manager.close(cleaned.connectionId);
    await waitForEvent(events, (event) => event.kind === 'close');

    // MQTT 3.1.1 persistent session replay.
    const v4Broker = await startAdvancedBroker({ protocolVersion: 4 });
    cleanups.push(() => v4Broker.close());
    const v4Events: MqttEventRow[] = [];
    const v4Manager = new MqttManager<object>((_sender, event) => v4Events.push(event));
    cleanups.push(() => v4Manager.closeAll());
    const v4Params = {
      url: v4Broker.url,
      protocolVersion: 4 as const,
      clientId: 'v4-session-client',
      keepalive: 0,
      cleanSession: false,
      timeoutMs: 2000,
    };
    const v4First = await v4Manager.connect({}, v4Params);
    v4Broker.dropQos1OnPublishOnce = true;
    await expect(
      v4Manager.publish({
        connectionId: v4First.connectionId,
        topic: 'v4/qos1',
        payload: 'one',
        qos: 1,
        retain: false,
      }),
    ).rejects.toThrow(/closed|ECONNRESET|socket/i);
    await waitForEvent(v4Events, (event) => event.kind === 'close');
    v4Broker.sessionPresent = true;
    const v4Second = await v4Manager.connect({}, v4Params);
    expect(v4Second.sessionPresent).toBe(true);
    await waitFor(() =>
      v4Broker.publishes.some(
        (packet) => packet.topic === 'v4/qos1' && packet.dup === true && packet.qos === 1,
      ),
    );
    await waitForEvent(
      v4Events,
      (event) =>
        event.kind === 'sent' && event.topic === 'v4/qos1' && event.replayed === true,
    );
    v4Manager.close(v4Second.connectionId);
    await waitForEvent(v4Events, (event) => event.kind === 'close');
  });

  it('routes raw TCP MQTT through the daemon CONNECT proxy and labels direct fallbacks', async () => {
    const broker = await startAdvancedBroker({ protocolVersion: 4 });
    cleanups.push(() => broker.close());
    const proxy = await startMqttConnectProxy();
    cleanups.push(() => proxy.close());
    const events: MqttEventRow[] = [];
    const manager = new MqttManager<object>((_sender, event) => events.push(event));
    cleanups.push(() => manager.closeAll());

    const result = await manager.connect({}, {
      url: broker.url,
      clientId: 'proxy-client',
      keepalive: 0,
      timeoutMs: 2000,
    }, { proxy: { host: proxy.host, port: proxy.port } });
    expect(result).toMatchObject({
      route: 'proxy',
      proxyHost: proxy.host,
      proxyPort: proxy.port,
      captured: false,
      protocolVersion: 4,
    });
    expect(result.exchangeId).toBeUndefined();
    expect(proxy.connectRequests).toHaveLength(1);
    expect(proxy.connectRequests[0]).toContain('X-Htk-Tunnel-Protocol: mqtt');
    expect(proxy.connectRequests[0]).toContain('X-Htk-Return-Exchange-Id: 1');
    expect(broker.connects).toHaveLength(1);
    const subs = await manager.subscribe({
      connectionId: result.connectionId,
      subscriptions: [{ topic: 'proxy/#', qos: 1 }],
    });
    expect(subs[0]).toMatchObject({ granted: true });
    await manager.publish({
      connectionId: result.connectionId,
      topic: 'proxy/out',
      payload: 'through-proxy',
      qos: 1,
      retain: false,
    });
    expect(broker.publishes.find((packet) => packet.topic === 'proxy/out')).toBeDefined();
    const unsub = await manager.unsubscribe({
      connectionId: result.connectionId,
      topics: ['proxy/#'],
    });
    expect(unsub).toEqual([{ topic: 'proxy/#', success: true, code: 0 }]);
    manager.close(result.connectionId);
    await waitForEvent(events, (event) => event.kind === 'close');

    const directEvents: MqttEventRow[] = [];
    const directManager = new MqttManager<object>((_sender, event) => directEvents.push(event));
    cleanups.push(() => directManager.closeAll());
    const direct = await directManager.connect({}, {
      url: broker.url,
      clientId: 'direct-client',
      keepalive: 0,
      timeoutMs: 2000,
    }, { directReason: 'Daemon is idle; connected directly without capture.' });
    expect(direct).toMatchObject({
      route: 'direct',
      fallbackReason: 'Daemon is idle; connected directly without capture.',
      captured: false,
    });
    expect(direct.exchangeId).toBeUndefined();
    directManager.close(direct.connectionId);
    await waitForEvent(directEvents, (event) => event.kind === 'close');
  });

  it('routes MQTT over WebSocket through the daemon proxy with an exchange id', async () => {
    const broker = await startMockMqttWsBroker();
    cleanups.push(() => broker.close());
    const proxy = await startMqttConnectProxy({
      websocketExchangeId: 'ex_mqtt_ws_capture',
    });
    cleanups.push(() => proxy.close());
    const events: MqttEventRow[] = [];
    const manager = new MqttManager<object>((_sender, event) => events.push(event));
    cleanups.push(() => manager.closeAll());
    const result = await manager.connect({}, {
      url: broker.url,
      clientId: 'ws-proxy-client',
      keepalive: 0,
      timeoutMs: 2000,
    }, { proxy: { host: proxy.host, port: proxy.port } });
    expect(result).toMatchObject({
      scheme: 'ws',
      route: 'proxy',
      proxyHost: proxy.host,
      proxyPort: proxy.port,
      exchangeId: 'ex_mqtt_ws_capture',
      captured: true,
    });
    expect(proxy.wsRequests).toHaveLength(1);
    expect(proxy.wsRequests[0]).toContain('X-Htk-Return-Exchange-Id: 1');
    expect(proxy.wsRequests[0]).toContain('Sec-WebSocket-Protocol: mqtt');
    expect(broker.connects[0].clientId).toBe('ws-proxy-client');
    await manager.publish({
      connectionId: result.connectionId,
      topic: 'ws/proxy',
      payload: 'hello',
      qos: 1,
      retain: false,
    });
    await waitFor(() =>
      broker.publishes.some((packet) => packet.topic === 'ws/proxy'),
    );
    manager.close(result.connectionId);
    await waitForEvent(events, (event) => event.kind === 'close');
  });
});
