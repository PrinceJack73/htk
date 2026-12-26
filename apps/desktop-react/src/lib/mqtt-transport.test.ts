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
  type MqttPublishPacket,
  type MqttSubscribePacket,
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
