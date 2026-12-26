/**
 * Pure MQTT 3.1.1 packet codec shared by the Electron transport, the renderer
 * and unit tests. Keep this file free of Node/Electron imports so both
 * tsconfigs can compile it.
 */

export type MqttQos = 0 | 1 | 2;

export const MQTT_PROTOCOL_NAME = 'MQTT';
export const MQTT_PROTOCOL_LEVEL = 4; // MQTT 3.1.1
export const MQTT_DEFAULT_MAX_PACKET_BYTES = 8 * 1024 * 1024;
export const MQTT_MAX_REMAINING_LENGTH = 268_435_455;

export const MQTT_PACKET_CONNECT = 1;
export const MQTT_PACKET_CONNACK = 2;
export const MQTT_PACKET_PUBLISH = 3;
export const MQTT_PACKET_PUBACK = 4;
export const MQTT_PACKET_PUBREC = 5;
export const MQTT_PACKET_PUBREL = 6;
export const MQTT_PACKET_PUBCOMP = 7;
export const MQTT_PACKET_SUBSCRIBE = 8;
export const MQTT_PACKET_SUBACK = 9;
export const MQTT_PACKET_UNSUBSCRIBE = 10;
export const MQTT_PACKET_UNSUBACK = 11;
export const MQTT_PACKET_PINGREQ = 12;
export const MQTT_PACKET_PINGRESP = 13;
export const MQTT_PACKET_DISCONNECT = 14;

export type MqttPacketTypeName =
  | 'CONNECT'
  | 'CONNACK'
  | 'PUBLISH'
  | 'PUBACK'
  | 'PUBREC'
  | 'PUBREL'
  | 'PUBCOMP'
  | 'SUBSCRIBE'
  | 'SUBACK'
  | 'UNSUBSCRIBE'
  | 'UNSUBACK'
  | 'PINGREQ'
  | 'PINGRESP'
  | 'DISCONNECT';

export interface MqttConnectPacket {
  type: 'CONNECT';
  protocolName?: string;
  protocolLevel?: number;
  cleanSession: boolean;
  keepalive: number;
  clientId: string;
  username?: string;
  password?: string;
}

export interface MqttConnackPacket {
  type: 'CONNACK';
  sessionPresent: boolean;
  returnCode: number;
}

export interface MqttPublishPacket {
  type: 'PUBLISH';
  dup: boolean;
  qos: MqttQos;
  retain: boolean;
  topic: string;
  packetId?: number;
  payload: Uint8Array;
}

export interface MqttPacketIdPacket {
  type: 'PUBACK' | 'PUBREC' | 'PUBREL' | 'PUBCOMP' | 'UNSUBACK';
  packetId: number;
}

export interface MqttSubscription {
  topic: string;
  qos: MqttQos;
}

export interface MqttSubscribePacket {
  type: 'SUBSCRIBE';
  packetId: number;
  subscriptions: MqttSubscription[];
}

export interface MqttSubackPacket {
  type: 'SUBACK';
  packetId: number;
  returnCodes: number[];
}

export interface MqttUnsubscribePacket {
  type: 'UNSUBSCRIBE';
  packetId: number;
  topics: string[];
}

export interface MqttEmptyPacket {
  type: 'PINGREQ' | 'PINGRESP' | 'DISCONNECT';
}

export type MqttPacket =
  | MqttConnectPacket
  | MqttConnackPacket
  | MqttPublishPacket
  | MqttPacketIdPacket
  | MqttSubscribePacket
  | MqttSubackPacket
  | MqttUnsubscribePacket
  | MqttEmptyPacket;

export class MqttProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MqttProtocolError';
  }
}

const PACKET_TYPE_BY_NUMBER: Record<number, MqttPacketTypeName> = {
  1: 'CONNECT',
  2: 'CONNACK',
  3: 'PUBLISH',
  4: 'PUBACK',
  5: 'PUBREC',
  6: 'PUBREL',
  7: 'PUBCOMP',
  8: 'SUBSCRIBE',
  9: 'SUBACK',
  10: 'UNSUBSCRIBE',
  11: 'UNSUBACK',
  12: 'PINGREQ',
  13: 'PINGRESP',
  14: 'DISCONNECT',
};

const PACKET_NUMBER_BY_TYPE: Record<MqttPacketTypeName, number> = {
  CONNECT: 1,
  CONNACK: 2,
  PUBLISH: 3,
  PUBACK: 4,
  PUBREC: 5,
  PUBREL: 6,
  PUBCOMP: 7,
  SUBSCRIBE: 8,
  SUBACK: 9,
  UNSUBSCRIBE: 10,
  UNSUBACK: 11,
  PINGREQ: 12,
  PINGRESP: 13,
  DISCONNECT: 14,
};

const encoder = new TextEncoder();

function encodeUtf8(value: string): Uint8Array {
  return encoder.encode(value);
}

function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new MqttProtocolError('MQTT string is not valid UTF-8.');
  }
}

function assertQos(value: number): asserts value is MqttQos {
  if (value !== 0 && value !== 1 && value !== 2) {
    throw new MqttProtocolError(`Invalid MQTT QoS: ${String(value)}`);
  }
}

function assertPacketId(value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > 0xffff) {
    throw new MqttProtocolError(`Invalid MQTT packet identifier: ${String(value)}`);
  }
}

export function validateMqttTopicName(topic: string): void {
  if (typeof topic !== 'string' || topic.length === 0) {
    throw new MqttProtocolError('MQTT topic name is required.');
  }
  if (encodeUtf8(topic).length > 0xffff) {
    throw new MqttProtocolError('MQTT topic name exceeds 65535 bytes.');
  }
  if (topic.includes('\u0000')) {
    throw new MqttProtocolError('MQTT topic name cannot contain a null character.');
  }
  if (topic.includes('+') || topic.includes('#')) {
    throw new MqttProtocolError('MQTT publish topic cannot contain wildcards.');
  }
}

export function validateMqttTopicFilter(filter: string): void {
  if (typeof filter !== 'string' || filter.length === 0) {
    throw new MqttProtocolError('MQTT topic filter is required.');
  }
  if (encodeUtf8(filter).length > 0xffff) {
    throw new MqttProtocolError('MQTT topic filter exceeds 65535 bytes.');
  }
  if (filter.includes('\u0000')) {
    throw new MqttProtocolError('MQTT topic filter cannot contain a null character.');
  }
  const levels = filter.split('/');
  for (let index = 0; index < levels.length; index += 1) {
    const level = levels[index];
    if (level.includes('#')) {
      if (level !== '#' || index !== levels.length - 1) {
        throw new MqttProtocolError(
          'MQTT multi-level wildcard "#" must occupy the final topic level.',
        );
      }
    }
    if (level.includes('+') && level !== '+') {
      throw new MqttProtocolError(
        'MQTT single-level wildcard "+" must occupy an entire topic level.',
      );
    }
  }
}

function writeUtf8String(parts: number[][], value: string): void {
  const bytes = encodeUtf8(value);
  if (bytes.length > 0xffff) {
    throw new MqttProtocolError('MQTT string exceeds 65535 bytes.');
  }
  parts.push([(bytes.length >>> 8) & 0xff, bytes.length & 0xff]);
  parts.push(Array.from(bytes));
}

function writeTwoByte(value: number): number[] {
  return [(value >>> 8) & 0xff, value & 0xff];
}

function encodeRemainingLength(length: number): number[] {
  if (!Number.isInteger(length) || length < 0 || length > MQTT_MAX_REMAINING_LENGTH) {
    throw new MqttProtocolError('MQTT remaining length is out of range.');
  }
  const bytes: number[] = [];
  let value = length;
  do {
    let digit = value % 128;
    value = Math.floor(value / 128);
    if (value > 0) digit |= 0x80;
    bytes.push(digit);
  } while (value > 0);
  return bytes;
}

function concatArrays(parts: number[][]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function encodeBody(packet: MqttPacket): {
  type: MqttPacketTypeName;
  flags: number;
  body: Uint8Array;
} {
  switch (packet.type) {
    case 'CONNECT': {
      const name = packet.protocolName ?? MQTT_PROTOCOL_NAME;
      const level = packet.protocolLevel ?? MQTT_PROTOCOL_LEVEL;
      const parts: number[][] = [];
      writeUtf8String(parts, name);
      parts.push([level & 0xff]);
      let flags = packet.cleanSession ? 0x02 : 0x00;
      if (packet.username != null) flags |= 0x80;
      if (packet.password != null) flags |= 0x40;
      parts.push([flags]);
      if (!Number.isInteger(packet.keepalive) || packet.keepalive < 0 || packet.keepalive > 0xffff) {
        throw new MqttProtocolError('MQTT keepalive must be between 0 and 65535 seconds.');
      }
      parts.push(writeTwoByte(packet.keepalive));
      const clientId = String(packet.clientId ?? '');
      writeUtf8String(parts, clientId);
      if (packet.username != null) writeUtf8String(parts, packet.username);
      if (packet.password != null) writeUtf8String(parts, packet.password);
      return { type: 'CONNECT', flags: 0, body: concatArrays(parts) };
    }
    case 'CONNACK':
      if (packet.returnCode < 0 || packet.returnCode > 5) {
        throw new MqttProtocolError('Invalid MQTT CONNACK return code.');
      }
      return {
        type: 'CONNACK',
        flags: 0,
        body: new Uint8Array([
          packet.sessionPresent ? 1 : 0,
          packet.returnCode & 0xff,
        ]),
      };
    case 'PUBLISH': {
      validateMqttTopicName(packet.topic);
      assertQos(packet.qos);
      if (packet.qos === 0 && packet.packetId != null) {
        throw new MqttProtocolError('QoS 0 PUBLISH must not include a packet identifier.');
      }
      if (packet.qos > 0) assertPacketId(packet.packetId as number);
      if (packet.qos === 0 && packet.dup) {
        throw new MqttProtocolError('QoS 0 PUBLISH must not set DUP.');
      }
      const parts: number[][] = [];
      writeUtf8String(parts, packet.topic);
      if (packet.qos > 0) parts.push(writeTwoByte(packet.packetId as number));
      parts.push(Array.from(packet.payload));
      return {
        type: 'PUBLISH',
        flags:
          (packet.dup ? 0x08 : 0) |
          ((packet.qos & 0x03) << 1) |
          (packet.retain ? 0x01 : 0),
        body: concatArrays(parts),
      };
    }
    case 'PUBACK':
    case 'PUBREC':
    case 'PUBREL':
    case 'PUBCOMP':
    case 'UNSUBACK': {
      assertPacketId(packet.packetId);
      return {
        type: packet.type,
        flags: packet.type === 'PUBREL' ? 0x02 : 0,
        body: new Uint8Array(writeTwoByte(packet.packetId)),
      };
    }
    case 'SUBSCRIBE': {
      assertPacketId(packet.packetId);
      if (!Array.isArray(packet.subscriptions) || packet.subscriptions.length === 0) {
        throw new MqttProtocolError('MQTT SUBSCRIBE needs at least one topic filter.');
      }
      const parts: number[][] = [writeTwoByte(packet.packetId)];
      for (const subscription of packet.subscriptions) {
        validateMqttTopicFilter(subscription.topic);
        assertQos(subscription.qos);
        writeUtf8String(parts, subscription.topic);
        parts.push([subscription.qos & 0xff]);
      }
      return { type: 'SUBSCRIBE', flags: 0x02, body: concatArrays(parts) };
    }
    case 'SUBACK': {
      assertPacketId(packet.packetId);
      if (!Array.isArray(packet.returnCodes) || packet.returnCodes.length === 0) {
        throw new MqttProtocolError('MQTT SUBACK needs at least one return code.');
      }
      for (const code of packet.returnCodes) {
        if (code !== 0 && code !== 1 && code !== 2 && code !== 0x80) {
          throw new MqttProtocolError('Invalid MQTT SUBACK return code.');
        }
      }
      return {
        type: 'SUBACK',
        flags: 0,
        body: new Uint8Array([
          ...writeTwoByte(packet.packetId),
          ...packet.returnCodes.map((code) => code & 0xff),
        ]),
      };
    }
    case 'UNSUBSCRIBE': {
      assertPacketId(packet.packetId);
      if (!Array.isArray(packet.topics) || packet.topics.length === 0) {
        throw new MqttProtocolError('MQTT UNSUBSCRIBE needs at least one topic filter.');
      }
      const parts: number[][] = [writeTwoByte(packet.packetId)];
      for (const topic of packet.topics) {
        validateMqttTopicFilter(topic);
        writeUtf8String(parts, topic);
      }
      return { type: 'UNSUBSCRIBE', flags: 0x02, body: concatArrays(parts) };
    }
    case 'PINGREQ':
    case 'PINGRESP':
    case 'DISCONNECT':
      return { type: packet.type, flags: 0, body: new Uint8Array() };
    default:
      throw new MqttProtocolError('Unsupported MQTT packet.');
  }
}

export function encodeMqttPacket(
  packet: MqttPacket,
  maxPacketBytes = MQTT_DEFAULT_MAX_PACKET_BYTES,
): Uint8Array {
  const { type, flags, body } = encodeBody(packet);
  const remaining = encodeRemainingLength(body.length);
  const total =
    1 +
    remaining.length +
    body.length;
  if (total > maxPacketBytes) {
    throw new MqttProtocolError(
      `MQTT packet size ${total} exceeds the ${maxPacketBytes} byte limit.`,
    );
  }
  const out = new Uint8Array(total);
  out[0] = (PACKET_NUMBER_BY_TYPE[type] << 4) | (flags & 0x0f);
  out.set(remaining, 1);
  out.set(body, 1 + remaining.length);
  return out;
}

interface ParsedFixedHeader {
  typeNumber: number;
  typeName: MqttPacketTypeName;
  flags: number;
  remainingLength: number;
  headerLength: number;
}

function parseFixedHeader(
  input: Uint8Array,
  maxPacketBytes: number,
): ParsedFixedHeader | null {
  if (input.length < 2) return null;
  const first = input[0];
  const typeNumber = first >> 4;
  const flags = first & 0x0f;
  const typeName = PACKET_TYPE_BY_NUMBER[typeNumber];
  if (!typeName) {
    throw new MqttProtocolError(`Unknown MQTT packet type: ${typeNumber}`);
  }
  if (typeNumber === MQTT_PACKET_PUBLISH) {
    const qos = (flags >> 1) & 0x03;
    if (qos === 3) throw new MqttProtocolError('Invalid MQTT PUBLISH QoS bits (3).');
    if (qos === 0 && (flags & 0x08) !== 0) {
      throw new MqttProtocolError('QoS 0 PUBLISH must not set DUP.');
    }
  } else {
    const expectedFlags =
      typeNumber === MQTT_PACKET_PUBREL ||
      typeNumber === MQTT_PACKET_SUBSCRIBE ||
      typeNumber === MQTT_PACKET_UNSUBSCRIBE
        ? 0x02
        : 0x00;
    if (flags !== expectedFlags) {
      throw new MqttProtocolError(
        `Invalid MQTT fixed header flags for ${typeName}: ${flags}`,
      );
    }
  }
  let multiplier = 1;
  let value = 0;
  let cursor = 1;
  let digits = 0;
  while (true) {
    if (cursor >= input.length) return null;
    if (digits >= 4) {
      throw new MqttProtocolError('Malformed MQTT remaining length.');
    }
    const byte = input[cursor];
    cursor += 1;
    value += (byte & 0x7f) * multiplier;
    digits += 1;
    if ((byte & 0x80) === 0) break;
    multiplier *= 128;
  }
  if (value > MQTT_MAX_REMAINING_LENGTH) {
    throw new MqttProtocolError('MQTT remaining length is too large.');
  }
  const headerLength = cursor;
  if (headerLength + value > maxPacketBytes) {
    throw new MqttProtocolError(
      `MQTT packet size ${headerLength + value} exceeds the ${maxPacketBytes} byte limit.`,
    );
  }
  return {
    typeNumber,
    typeName,
    flags,
    remainingLength: value,
    headerLength,
  };
}

class PacketReader {
  private cursor = 0;
  constructor(private readonly data: Uint8Array) {}
  get remaining(): number {
    return this.data.length - this.cursor;
  }
  readByte(): number {
    if (this.cursor >= this.data.length) {
      throw new MqttProtocolError('Unexpected end of MQTT packet.');
    }
    return this.data[this.cursor++];
  }
  readUint16(): number {
    const high = this.readByte();
    const low = this.readByte();
    return (high << 8) | low;
  }
  readBytes(length: number): Uint8Array {
    if (length < 0 || this.cursor + length > this.data.length) {
      throw new MqttProtocolError('Unexpected end of MQTT packet.');
    }
    const slice = this.data.slice(this.cursor, this.cursor + length);
    this.cursor += length;
    return slice;
  }
  readString(): string {
    const length = this.readUint16();
    return decodeUtf8(this.readBytes(length));
  }
  rest(): Uint8Array {
    return this.readBytes(this.remaining);
  }
}

function decodeBody(
  header: ParsedFixedHeader,
  bodyBytes: Uint8Array,
): MqttPacket {
  const reader = new PacketReader(bodyBytes);
  switch (header.typeName) {
    case 'CONNECT': {
      const protocolName = reader.readString();
      const protocolLevel = reader.readByte();
      const flags = reader.readByte();
      if ((flags & 0x01) !== 0) {
        throw new MqttProtocolError('MQTT CONNECT reserved flag must be zero.');
      }
      if ((flags & 0x04) !== 0) {
        throw new MqttProtocolError('MQTT CONNECT will flag is not supported by this codec.');
      }
      const cleanSession = (flags & 0x02) !== 0;
      const keepalive = reader.readUint16();
      const clientId = reader.readString();
      const username =
        (flags & 0x80) !== 0 ? reader.readString() : undefined;
      const password =
        (flags & 0x40) !== 0 ? reader.readString() : undefined;
      if (reader.remaining !== 0) {
        throw new MqttProtocolError('MQTT CONNECT has trailing bytes.');
      }
      return {
        type: 'CONNECT',
        protocolName,
        protocolLevel,
        cleanSession,
        keepalive,
        clientId,
        ...(username != null ? { username } : {}),
        ...(password != null ? { password } : {}),
      };
    }
    case 'CONNACK': {
      if (bodyBytes.length !== 2) {
        throw new MqttProtocolError('MQTT CONNACK must be 2 bytes long.');
      }
      const ackFlags = reader.readByte();
      if ((ackFlags & 0xfe) !== 0) {
        throw new MqttProtocolError('MQTT CONNACK reserved flags must be zero.');
      }
      const returnCode = reader.readByte();
      if (returnCode > 5) {
        throw new MqttProtocolError('Invalid MQTT CONNACK return code.');
      }
      return { type: 'CONNACK', sessionPresent: (ackFlags & 1) !== 0, returnCode };
    }
    case 'PUBLISH': {
      const qos = ((header.flags >> 1) & 0x03) as MqttQos;
      const dup = (header.flags & 0x08) !== 0;
      const retain = (header.flags & 0x01) !== 0;
      const topic = reader.readString();
      validateMqttTopicName(topic);
      const packetId = qos > 0 ? reader.readUint16() : undefined;
      if (qos > 0) assertPacketId(packetId as number);
      return {
        type: 'PUBLISH',
        dup,
        qos,
        retain,
        topic,
        ...(packetId != null ? { packetId } : {}),
        payload: reader.rest(),
      };
    }
    case 'PUBACK':
    case 'PUBREC':
    case 'PUBREL':
    case 'PUBCOMP':
    case 'UNSUBACK': {
      if (bodyBytes.length !== 2) {
        throw new MqttProtocolError(`MQTT ${header.typeName} must be 2 bytes long.`);
      }
      const packetId = reader.readUint16();
      assertPacketId(packetId);
      return { type: header.typeName, packetId };
    }
    case 'SUBSCRIBE': {
      const packetId = reader.readUint16();
      assertPacketId(packetId);
      const subscriptions: MqttSubscription[] = [];
      while (reader.remaining > 0) {
        const topic = reader.readString();
        validateMqttTopicFilter(topic);
        const requestedQos = reader.readByte();
        if ((requestedQos & 0xfc) !== 0) {
          throw new MqttProtocolError('Invalid MQTT SUBSCRIBE QoS byte.');
        }
        assertQos(requestedQos as MqttQos);
        subscriptions.push({ topic, qos: requestedQos as MqttQos });
      }
      if (subscriptions.length === 0) {
        throw new MqttProtocolError('MQTT SUBSCRIBE has no topic filters.');
      }
      return { type: 'SUBSCRIBE', packetId, subscriptions };
    }
    case 'SUBACK': {
      const packetId = reader.readUint16();
      assertPacketId(packetId);
      const returnCodes: number[] = [];
      while (reader.remaining > 0) {
        const code = reader.readByte();
        if (code !== 0 && code !== 1 && code !== 2 && code !== 0x80) {
          throw new MqttProtocolError('Invalid MQTT SUBACK return code.');
        }
        returnCodes.push(code);
      }
      if (returnCodes.length === 0) {
        throw new MqttProtocolError('MQTT SUBACK has no return codes.');
      }
      return { type: 'SUBACK', packetId, returnCodes };
    }
    case 'UNSUBSCRIBE': {
      const packetId = reader.readUint16();
      assertPacketId(packetId);
      const topics: string[] = [];
      while (reader.remaining > 0) {
        const topic = reader.readString();
        validateMqttTopicFilter(topic);
        topics.push(topic);
      }
      if (topics.length === 0) {
        throw new MqttProtocolError('MQTT UNSUBSCRIBE has no topic filters.');
      }
      return { type: 'UNSUBSCRIBE', packetId, topics };
    }
    case 'PINGREQ':
    case 'PINGRESP':
    case 'DISCONNECT':
      if (bodyBytes.length !== 0) {
        throw new MqttProtocolError(`MQTT ${header.typeName} must have an empty body.`);
      }
      return { type: header.typeName };
  }
}

export function decodeMqttPacket(
  input: Uint8Array,
  maxPacketBytes = MQTT_DEFAULT_MAX_PACKET_BYTES,
): MqttPacket {
  const header = parseFixedHeader(input, maxPacketBytes);
  if (!header) throw new MqttProtocolError('Incomplete MQTT packet.');
  const total = header.headerLength + header.remainingLength;
  if (input.length < total) {
    throw new MqttProtocolError('Incomplete MQTT packet.');
  }
  if (input.length > total) {
    throw new MqttProtocolError('MQTT packet has trailing bytes.');
  }
  return decodeBody(header, input.slice(header.headerLength));
}

export class MqttStreamDecoder {
  private buffer: Uint8Array = new Uint8Array();

  constructor(
    private readonly maxPacketBytes = MQTT_DEFAULT_MAX_PACKET_BYTES,
  ) {}

  push(chunk: Uint8Array): MqttPacket[] {
    if (chunk.length > 0) {
      const next = new Uint8Array(this.buffer.length + chunk.length);
      next.set(this.buffer, 0);
      next.set(chunk, this.buffer.length);
      this.buffer = next;
    }
    const packets: MqttPacket[] = [];
    let offset = 0;
    while (offset < this.buffer.length) {
      const slice = this.buffer.subarray(offset);
      const header = parseFixedHeader(slice, this.maxPacketBytes);
      if (!header) break;
      const total = header.headerLength + header.remainingLength;
      if (slice.length < total) break;
      const packetBytes = slice.subarray(0, total);
      packets.push(
        decodeBody(header, packetBytes.slice(header.headerLength)),
      );
      offset += total;
    }
    this.buffer = offset >= this.buffer.length ? new Uint8Array() : this.buffer.slice(offset);
    if (this.buffer.length > this.maxPacketBytes + 5) {
      throw new MqttProtocolError('Buffered MQTT data exceeds the configured size limit.');
    }
    return packets;
  }

  reset(): void {
    this.buffer = new Uint8Array();
  }
}

export const MQTT_CONNACK_REASONS: Record<number, string> = {
  0: 'Connection accepted',
  1: 'Connection refused: unacceptable protocol version',
  2: 'Connection refused: identifier rejected',
  3: 'Connection refused: server unavailable',
  4: 'Connection refused: bad user name or password',
  5: 'Connection refused: not authorized',
};

export interface ParsedMqttBrokerUrl {
  url: URL;
  scheme: 'mqtt' | 'mqtts' | 'ws' | 'wss';
  hostname: string;
  port: number;
  secure: boolean;
  websocket: boolean;
}

export function parseMqttBrokerUrl(rawUrl: string): ParsedMqttBrokerUrl {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) throw new Error('Enter an MQTT broker URL.');
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`Invalid MQTT broker URL: ${trimmed}`);
  }
  const protocol = url.protocol.toLowerCase();
  if (
    protocol !== 'mqtt:' &&
    protocol !== 'mqtts:' &&
    protocol !== 'ws:' &&
    protocol !== 'wss:'
  ) {
    throw new Error(
      `Unsupported MQTT broker URL scheme: ${url.protocol} (use mqtt://, mqtts://, ws:// or wss://)`,
    );
  }
  const scheme = protocol.slice(0, -1) as ParsedMqttBrokerUrl['scheme'];
  if (!url.hostname) throw new Error('MQTT broker URL needs a host.');
  const websocket = scheme === 'ws' || scheme === 'wss';
  const secure = scheme === 'mqtts' || scheme === 'wss';
  const port = url.port
    ? Number(url.port)
    : websocket
      ? secure
        ? 443
        : 80
      : secure
        ? 8883
        : 1883;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('MQTT broker URL has an invalid port.');
  }
  return { url, scheme, hostname: url.hostname.replace(/^\[|\]$/g, ''), port, secure, websocket };
}

export function validateMqttBrokerUrl(rawUrl: string): string | null {
  try {
    parseMqttBrokerUrl(rawUrl);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
