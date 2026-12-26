import { describe, expect, it } from 'vitest';
import {
  MQTT_CONNACK_REASONS,
  MqttProtocolError,
  MqttStreamDecoder,
  decodeMqttPacket,
  decodeMqttPayloadInput,
  encodeMqttPacket,
  mqttBase64ToBytes,
  mqttBytesToBase64,
  mqttBytesToHex,
  mqttHexToBytes,
  mqttPayloadIsUtf8Text,
  mqttReasonName,
  parseMqttBrokerUrl,
  validateMqttBrokerUrl,
  validateMqttTopicFilter,
  validateMqttTopicName,
  type MqttPacket,
} from '@shared/mqtt-protocol';

function roundTrip(packet: MqttPacket, max?: number): MqttPacket {
  return decodeMqttPacket(encodeMqttPacket(packet, max), max);
}

const text = (value: string) => new TextEncoder().encode(value);
const utf8 = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

describe('MQTT 3.1.1 packet codec', () => {
  it('encodes and decodes CONNECT and CONNACK packets', () => {
    const connect = roundTrip({
      type: 'CONNECT',
      cleanSession: true,
      keepalive: 45,
      clientId: 'htk-client',
      username: 'user',
      password: 'secret',
    });
    expect(connect).toEqual({
      type: 'CONNECT',
      protocolName: 'MQTT',
      protocolLevel: 4,
      cleanSession: true,
      keepalive: 45,
      clientId: 'htk-client',
      username: 'user',
      password: 'secret',
    });
    const encoded = encodeMqttPacket({
      type: 'CONNECT',
      cleanSession: false,
      keepalive: 0,
      clientId: 'c',
    });
    expect(encoded[0]).toBe(0x10);
    expect(roundTrip({
      type: 'CONNECT',
      cleanSession: false,
      keepalive: 0,
      clientId: 'c',
    })).toMatchObject({ cleanSession: false, keepalive: 0, clientId: 'c' });

    expect(roundTrip({ type: 'CONNACK', sessionPresent: true, returnCode: 0 })).toEqual({
      type: 'CONNACK',
      sessionPresent: true,
      returnCode: 0,
    });
    expect(MQTT_CONNACK_REASONS[5]).toMatch(/not authorized/i);
    expect(() =>
      roundTrip({ type: 'CONNECT', cleanSession: true, keepalive: 70000, clientId: 'x' }),
    ).toThrow(/keepalive/i);
    expect(() => encodeMqttPacket({ type: 'CONNACK', sessionPresent: false, returnCode: 9 })).toThrow(
      /return code/i,
    );
  });

  it('encodes and decodes PUBLISH with QoS, retain, DUP and multi-byte lengths', () => {
    const qos0 = roundTrip({
      type: 'PUBLISH',
      dup: false,
      qos: 0,
      retain: true,
      topic: 'sensors/kitchen',
      payload: text('hello'),
    });
    expect(qos0).toMatchObject({
      type: 'PUBLISH',
      qos: 0,
      retain: true,
      topic: 'sensors/kitchen',
    });
    expect(utf8((qos0 as Extract<MqttPacket, { type: 'PUBLISH' }>).payload)).toBe('hello');

    const qos1 = roundTrip({
      type: 'PUBLISH',
      dup: true,
      qos: 1,
      retain: false,
      topic: 'a/b',
      packetId: 42,
      payload: new Uint8Array(300).fill(7),
    });
    expect(qos1).toMatchObject({ qos: 1, dup: true, packetId: 42, topic: 'a/b' });
    expect((qos1 as Extract<MqttPacket, { type: 'PUBLISH' }>).payload).toHaveLength(300);

    const qos2 = roundTrip({
      type: 'PUBLISH',
      dup: false,
      qos: 2,
      retain: false,
      topic: 'a/c',
      packetId: 65535,
      payload: new Uint8Array(20_000).fill(1),
    });
    expect(qos2).toMatchObject({ qos: 2, packetId: 65535 });
    expect((qos2 as Extract<MqttPacket, { type: 'PUBLISH' }>).payload).toHaveLength(20_000);

    expect(() =>
      encodeMqttPacket({
        type: 'PUBLISH',
        dup: false,
        qos: 0,
        retain: false,
        topic: 'bad/#',
        payload: new Uint8Array(),
      }),
    ).toThrow(/wildcards/i);
    expect(() =>
      encodeMqttPacket({
        type: 'PUBLISH',
        dup: false,
        qos: 1,
        retain: false,
        topic: 'ok',
        payload: new Uint8Array(),
      }),
    ).toThrow(/packet identifier/i);
    expect(() =>
      encodeMqttPacket({
        type: 'PUBLISH',
        dup: true,
        qos: 0,
        retain: false,
        topic: 'ok',
        payload: new Uint8Array(),
      }),
    ).toThrow(/DUP/i);
  });

  it('encodes and decodes subscription and acknowledgement packets', () => {
    const subscribe = roundTrip({
      type: 'SUBSCRIBE',
      packetId: 7,
      subscriptions: [
        { topic: 'sensors/+/temp', qos: 1 },
        { topic: 'alerts/#', qos: 2 },
      ],
    });
    expect(subscribe).toEqual({
      type: 'SUBSCRIBE',
      packetId: 7,
      subscriptions: [
        { topic: 'sensors/+/temp', qos: 1 },
        { topic: 'alerts/#', qos: 2 },
      ],
    });
    expect(
      roundTrip({ type: 'SUBACK', packetId: 7, returnCodes: [1, 2] }),
    ).toEqual({ type: 'SUBACK', packetId: 7, returnCodes: [1, 2] });
    expect(roundTrip({ type: 'PUBACK', packetId: 3 })).toEqual({
      type: 'PUBACK',
      packetId: 3,
    });
    expect(roundTrip({ type: 'PUBREC', packetId: 3 })).toEqual({
      type: 'PUBREC',
      packetId: 3,
    });
    expect(roundTrip({ type: 'PUBREL', packetId: 3 })).toEqual({
      type: 'PUBREL',
      packetId: 3,
    });
    expect(roundTrip({ type: 'PUBCOMP', packetId: 3 })).toEqual({
      type: 'PUBCOMP',
      packetId: 3,
    });
    expect(roundTrip({ type: 'UNSUBSCRIBE', packetId: 9, topics: ['a/#'] })).toEqual({
      type: 'UNSUBSCRIBE',
      packetId: 9,
      topics: ['a/#'],
    });
    expect(roundTrip({ type: 'UNSUBACK', packetId: 9 })).toEqual({
      type: 'UNSUBACK',
      packetId: 9,
    });
    expect(roundTrip({ type: 'PINGREQ' })).toEqual({ type: 'PINGREQ' });
    expect(roundTrip({ type: 'PINGRESP' })).toEqual({ type: 'PINGRESP' });
    expect(roundTrip({ type: 'DISCONNECT' })).toEqual({ type: 'DISCONNECT' });
    expect(() =>
      encodeMqttPacket({ type: 'SUBSCRIBE', packetId: 1, subscriptions: [] }),
    ).toThrow(/at least one/i);
  });

  it('streams partial and concatenated packets safely', () => {
    const decoder = new MqttStreamDecoder(1024);
    const first = encodeMqttPacket({ type: 'PINGREQ' });
    const second = encodeMqttPacket({
      type: 'PUBLISH',
      dup: false,
      qos: 0,
      retain: false,
      topic: 'stream',
      payload: text('chunked'),
    });
    const combined = new Uint8Array(first.length + second.length);
    combined.set(first, 0);
    combined.set(second, first.length);

    expect(decoder.push(combined.slice(0, 1))).toEqual([]);
    expect(decoder.push(combined.slice(1, 3))).toEqual([{ type: 'PINGREQ' }]);
    const rest = decoder.push(combined.slice(3));
    expect(rest).toHaveLength(1);
    expect(rest[0]).toMatchObject({ type: 'PUBLISH', topic: 'stream' });
    expect(
      utf8((rest[0] as Extract<MqttPacket, { type: 'PUBLISH' }>).payload),
    ).toBe('chunked');
  });

  it('rejects malformed, oversized and invalid-topic packets', () => {
    expect(() => decodeMqttPacket(new Uint8Array())).toThrow(MqttProtocolError);
    expect(() => decodeMqttPacket(new Uint8Array([0x00, 0x00]))).toThrow(/type/i);
    expect(() =>
      decodeMqttPacket(new Uint8Array([0x22, 0x00])),
    ).toThrow(/flags/i);
    expect(() =>
      decodeMqttPacket(new Uint8Array([0x30, 0xff, 0xff, 0xff, 0xff, 0x01])),
    ).toThrow(/remaining length|size/i);
    const big = encodeMqttPacket({
      type: 'PUBLISH',
      dup: false,
      qos: 0,
      retain: false,
      topic: 'big',
      payload: new Uint8Array(2048),
    });
    expect(() => decodeMqttPacket(big, 1024)).toThrow(/size|limit/i);
    expect(() =>
      encodeMqttPacket(
        {
          type: 'PUBLISH',
          dup: false,
          qos: 0,
          retain: false,
          topic: 'big',
          payload: new Uint8Array(2048),
        },
        1024,
      ),
    ).toThrow(/size|limit/i);
    expect(() => validateMqttTopicName('')).toThrow(/required/i);
    expect(() => validateMqttTopicName('a/+/b')).toThrow(/wildcards/i);
    expect(() => validateMqttTopicFilter('a/#/b')).toThrow(/final/i);
    expect(() => validateMqttTopicFilter('a/b+')).toThrow(/entire/i);
    expect(() => validateMqttTopicFilter('a/+/b/#')).not.toThrow();
    const truncated = encodeMqttPacket({
      type: 'SUBACK',
      packetId: 1,
      returnCodes: [0],
    }).slice(0, 4);
    expect(() => decodeMqttPacket(truncated)).toThrow(/incomplete/i);
  });

  it('parses broker URLs and rejects unsupported schemes', () => {
    expect(parseMqttBrokerUrl('mqtt://localhost')).toMatchObject({
      scheme: 'mqtt',
      hostname: 'localhost',
      port: 1883,
      secure: false,
      websocket: false,
    });
    expect(parseMqttBrokerUrl('mqtts://broker.test:9001')).toMatchObject({
      scheme: 'mqtts',
      port: 9001,
      secure: true,
      websocket: false,
    });
    expect(parseMqttBrokerUrl('ws://broker.test/mqtt')).toMatchObject({
      scheme: 'ws',
      port: 80,
      websocket: true,
    });
    expect(parseMqttBrokerUrl('wss://broker.test/mqtt')).toMatchObject({
      scheme: 'wss',
      port: 443,
      websocket: true,
      secure: true,
    });
    expect(validateMqttBrokerUrl('http://broker.test')).toMatch(/scheme/i);
    expect(validateMqttBrokerUrl('')).toMatch(/enter/i);
    expect(validateMqttBrokerUrl('nope')).toMatch(/invalid/i);
  });
});


function roundTrip5(packet: MqttPacket, max?: number): MqttPacket {
  return decodeMqttPacket(
    encodeMqttPacket(packet, max, { protocolVersion: 5 }),
    max,
    { protocolVersion: 5 },
  );
}

describe('MQTT 5.0 packet codec', () => {
  it('round-trips CONNECT with properties, will properties and credentials', () => {
    const willPayload = text('offline');
    const authData = new Uint8Array([9, 8, 7]);
    const input: MqttPacket = {
      type: 'CONNECT',
      protocolLevel: 5,
      cleanSession: false,
      keepalive: 30,
      clientId: 'v5-client',
      username: 'alice',
      password: 'secret',
      properties: {
        sessionExpiryInterval: 3600,
        receiveMaximum: 20,
        maximumPacketSize: 65536,
        topicAliasMaximum: 8,
        requestResponseInformation: true,
        requestProblemInformation: false,
        userProperties: [
          { key: 'region', value: 'eu' },
          { key: 'region', value: 'us' },
        ],
        authenticationMethod: 'SCRAM',
        authenticationData: authData,
      },
      will: {
        topic: 'devices/v5/status',
        payload: willPayload,
        qos: 1,
        retain: true,
        properties: {
          willDelayInterval: 5,
          payloadFormatIndicator: 1,
          messageExpiryInterval: 60,
          contentType: 'text/plain',
          responseTopic: 'will/reply',
          correlationData: new Uint8Array([1, 2, 3]),
          userProperties: [{ key: 'will', value: 'yes' }],
        },
      },
    };
    const decoded = roundTrip5(input);
    expect(decoded).toEqual({
      ...input,
      protocolName: 'MQTT',
    });
    const wire = encodeMqttPacket(input, undefined, { protocolVersion: 5 });
    // First byte: CONNECT, remaining length varint follows; protocol name
    // "MQTT" is followed by protocol level 5.
    expect(wire[0]).toBe(0x10);
    const nameIndex = Buffer.from(wire).indexOf(Buffer.from('MQTT'));
    expect(nameIndex).toBeGreaterThan(0);
    expect(wire[nameIndex + 4]).toBe(5);
    expect(() =>
      encodeMqttPacket(
        {
          type: 'CONNECT',
          protocolLevel: 5,
          cleanSession: true,
          keepalive: 0,
          clientId: 'bad',
          properties: { contentType: 'not-allowed-here' },
        },
        undefined,
        { protocolVersion: 5 },
      ),
    ).toThrow(/not valid/i);
  });

  it('round-trips CONNACK, PUBLISH and acknowledgements with MQTT 5 properties', () => {
    const connack = roundTrip5({
      type: 'CONNACK',
      sessionPresent: true,
      returnCode: 0,
      reasonCode: 0,
      properties: {
        assignedClientIdentifier: 'assigned-1',
        serverKeepAlive: 45,
        maximumPacketSize: 4096,
        maximumQos: 1,
        retainAvailable: false,
        wildcardSubscriptionAvailable: true,
        subscriptionIdentifierAvailable: true,
        sharedSubscriptionAvailable: false,
        sessionExpiryInterval: 120,
        reasonString: 'accepted',
        userProperties: [{ key: 'info', value: 'ok' }],
      },
    });
    expect(connack).toMatchObject({
      type: 'CONNACK',
      sessionPresent: true,
      returnCode: 0,
      reasonCode: 0,
      properties: {
        assignedClientIdentifier: 'assigned-1',
        serverKeepAlive: 45,
        maximumPacketSize: 4096,
        maximumQos: 1,
        retainAvailable: false,
        sessionExpiryInterval: 120,
        reasonString: 'accepted',
        userProperties: [{ key: 'info', value: 'ok' }],
      },
    });

    const publish: MqttPacket = {
      type: 'PUBLISH',
      dup: false,
      qos: 1,
      retain: true,
      topic: 'sensors/kitchen',
      packetId: 7,
      payload: new Uint8Array([1, 2, 3, 4]),
      properties: {
        payloadFormatIndicator: 1,
        messageExpiryInterval: 300,
        contentType: 'application/octet-stream',
        responseTopic: 'sensors/reply',
        correlationData: new Uint8Array([0xaa, 0xbb]),
        userProperties: [{ key: 'trace', value: '123' }],
        subscriptionIdentifiers: [1, 4096],
        topicAlias: 3,
      },
    };
    expect(roundTrip5(publish)).toEqual(publish);

    const aliased = roundTrip5({
      type: 'PUBLISH',
      dup: false,
      qos: 0,
      retain: false,
      topic: '',
      payload: new Uint8Array([9]),
      properties: { topicAlias: 3 },
    });
    expect(aliased).toMatchObject({
      type: 'PUBLISH',
      topic: '',
      properties: { topicAlias: 3 },
    });

    const puback = roundTrip5({
      type: 'PUBACK',
      packetId: 9,
      reasonCode: 0x10,
      properties: {
        reasonString: 'no matching subscribers',
        userProperties: [{ key: 'k', value: 'v' }],
      },
    });
    expect(puback).toEqual({
      type: 'PUBACK',
      packetId: 9,
      reasonCode: 0x10,
      properties: {
        reasonString: 'no matching subscribers',
        userProperties: [{ key: 'k', value: 'v' }],
      },
    });
    expect(roundTrip5({ type: 'PUBREC', packetId: 10, reasonCode: 0x92 })).toEqual({
      type: 'PUBREC',
      packetId: 10,
      reasonCode: 0x92,
    });
    // Minimal 2-byte ack form omits reason code/properties on the wire.
    expect(
      decodeMqttPacket(
        encodeMqttPacket({ type: 'PUBCOMP', packetId: 11 }, undefined, {
          protocolVersion: 5,
        }),
        undefined,
        { protocolVersion: 5 },
      ),
    ).toEqual({ type: 'PUBCOMP', packetId: 11 });
  });

  it('round-trips SUBSCRIBE, SUBACK, UNSUBSCRIBE, UNSUBACK, DISCONNECT and AUTH', () => {
    const subscribe: MqttPacket = {
      type: 'SUBSCRIBE',
      packetId: 12,
      properties: {
        subscriptionIdentifier: 42,
        userProperties: [{ key: 'client', value: 'desktop' }],
      },
      subscriptions: [
        {
          topic: 'sensors/+/temp',
          qos: 1,
          options: {
            noLocal: true,
            retainAsPublished: true,
            retainHandling: 2,
          },
        },
        { topic: 'alerts/#', qos: 2 },
      ],
    };
    expect(roundTrip5(subscribe)).toEqual(subscribe);

    const suback = roundTrip5({
      type: 'SUBACK',
      packetId: 12,
      returnCodes: [1, 0x87],
      properties: { reasonString: 'partial', userProperties: [{ key: 'r', value: '1' }] },
    });
    expect(suback).toMatchObject({
      type: 'SUBACK',
      packetId: 12,
      returnCodes: [1, 0x87],
      reasonCodes: [1, 0x87],
      properties: { reasonString: 'partial' },
    });

    const unsubscribe = roundTrip5({
      type: 'UNSUBSCRIBE',
      packetId: 13,
      topics: ['sensors/#'],
      properties: { userProperties: [{ key: 'why', value: 'cleanup' }] },
    });
    expect(unsubscribe).toEqual({
      type: 'UNSUBSCRIBE',
      packetId: 13,
      topics: ['sensors/#'],
      properties: { userProperties: [{ key: 'why', value: 'cleanup' }] },
    });

    const unsuback = roundTrip5({
      type: 'UNSUBACK',
      packetId: 13,
      reasonCodes: [0, 0x11],
      properties: { reasonString: 'done' },
    });
    expect(unsuback).toEqual({
      type: 'UNSUBACK',
      packetId: 13,
      reasonCodes: [0, 0x11],
      properties: { reasonString: 'done' },
    });

    const disconnect = roundTrip5({
      type: 'DISCONNECT',
      reasonCode: 0x04,
      properties: {
        sessionExpiryInterval: 0,
        reasonString: 'going offline',
        serverReference: 'other.broker',
        userProperties: [{ key: 'bye', value: '1' }],
      },
    });
    expect(disconnect).toEqual({
      type: 'DISCONNECT',
      reasonCode: 0x04,
      properties: {
        sessionExpiryInterval: 0,
        reasonString: 'going offline',
        serverReference: 'other.broker',
        userProperties: [{ key: 'bye', value: '1' }],
      },
    });
    expect(roundTrip5({ type: 'DISCONNECT' })).toEqual({ type: 'DISCONNECT' });

    const auth = roundTrip5({
      type: 'AUTH',
      reasonCode: 0x18,
      properties: {
        authenticationMethod: 'SCRAM',
        authenticationData: new Uint8Array([1, 2]),
        reasonString: 'continue',
        userProperties: [{ key: 'step', value: '2' }],
      },
    });
    expect(auth).toEqual({
      type: 'AUTH',
      reasonCode: 0x18,
      properties: {
        authenticationMethod: 'SCRAM',
        authenticationData: new Uint8Array([1, 2]),
        reasonString: 'continue',
        userProperties: [{ key: 'step', value: '2' }],
      },
    });
    expect(() =>
      encodeMqttPacket({ type: 'AUTH', reasonCode: 0x18 }, undefined, {
        protocolVersion: 4,
      }),
    ).toThrow(/MQTT 5/i);
  });

  it('validates MQTT 5 properties, reason codes and stream decoding', () => {
    expect(() =>
      roundTrip5({
        type: 'PUBLISH',
        dup: false,
        qos: 0,
        retain: false,
        topic: 'x',
        payload: new Uint8Array(),
        properties: { receiveMaximum: 2 },
      }),
    ).toThrow(/not valid/i);
    expect(() =>
      encodeMqttPacket({
        type: 'SUBACK',
        packetId: 1,
        returnCodes: [0x03],
      }, undefined, { protocolVersion: 5 }),
    ).toThrow(/reason code/i);
    expect(() =>
      encodeMqttPacket({
        type: 'CONNECT',
        protocolLevel: 5,
        cleanSession: true,
        keepalive: 0,
        clientId: 'x',
        properties: { receiveMaximum: 0 },
      }),
    ).toThrow(/receive maximum/i);
    expect(() =>
      decodeMqttPacket(new Uint8Array([0x30, 0x03, 0x00, 0x00, 0x00]), undefined, {
        protocolVersion: 5,
      }),
    ).toThrow(/topic/i);
    const encoder = new MqttStreamDecoder(1024 * 1024, 5);
    const first = encodeMqttPacket(
      {
        type: 'PUBLISH',
        dup: false,
        qos: 0,
        retain: false,
        topic: 'v5/stream',
        payload: text('a'),
        properties: { contentType: 'text/plain' },
      },
      undefined,
      { protocolVersion: 5 },
    );
    const second = encodeMqttPacket(
      { type: 'PUBACK', packetId: 3, reasonCode: 0x10 },
      undefined,
      { protocolVersion: 5 },
    );
    const combined = new Uint8Array(first.length + second.length);
    combined.set(first);
    combined.set(second, first.length);
    const packets = encoder.push(combined);
    expect(packets).toHaveLength(2);
    expect(packets[0]).toMatchObject({
      type: 'PUBLISH',
      topic: 'v5/stream',
      properties: { contentType: 'text/plain' },
    });
    expect(packets[1]).toMatchObject({
      type: 'PUBACK',
      packetId: 3,
      reasonCode: 0x10,
    });
    expect(mqttReasonName(0x87)).toMatch(/not authorized/i);
    expect(mqttReasonName(0x18)).toMatch(/continue/i);
  });
});

describe('MQTT payload encoding helpers', () => {
  it('decodes text, base64 and hex payloads and rejects malformed input', () => {
    expect(Array.from(decodeMqttPayloadInput('hello', 'text'))).toEqual([
      104, 101, 108, 108, 111,
    ]);
    expect(Array.from(decodeMqttPayloadInput('AQID', 'base64'))).toEqual([1, 2, 3]);
    expect(Array.from(decodeMqttPayloadInput('0102ff', 'hex'))).toEqual([1, 2, 255]);
    expect(() => decodeMqttPayloadInput('not base64!', 'base64')).toThrow(/base64/i);
    expect(() => decodeMqttPayloadInput('abc', 'hex')).toThrow(/hex/i);
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    expect(mqttBytesToBase64(bytes)).toBe('AAEC+v8=');
    expect(Array.from(mqttBase64ToBytes('AAEC+v8='))).toEqual([0, 1, 2, 250, 255]);
    expect(mqttBytesToHex(bytes)).toBe('000102faff');
    expect(Array.from(mqttHexToBytes('00 01 02 fa ff'))).toEqual([0, 1, 2, 250, 255]);
    expect(mqttPayloadIsUtf8Text(text('ok'))).toBe(true);
    expect(mqttPayloadIsUtf8Text(new Uint8Array([0xff, 0xfe]))).toBe(false);
    expect(mqttPayloadIsUtf8Text(new Uint8Array([0, 1]))).toBe(false);
  });
});
