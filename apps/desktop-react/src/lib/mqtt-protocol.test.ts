import { describe, expect, it } from 'vitest';
import {
  MQTT_CONNACK_REASONS,
  MqttProtocolError,
  MqttStreamDecoder,
  decodeMqttPacket,
  encodeMqttPacket,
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
