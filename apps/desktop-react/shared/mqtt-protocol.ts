/**
 * Pure MQTT 3.1.1 / 5.0 packet codec shared by the Electron transport, the
 * renderer and unit tests. Keep this file free of Node/Electron imports so both
 * tsconfigs can compile it.
 */

export type MqttQos = 0 | 1 | 2;
export type MqttProtocolVersion = 4 | 5;
export type MqttPayloadEncoding = 'text' | 'base64' | 'hex';

export const MQTT_PROTOCOL_NAME = 'MQTT';
export const MQTT_PROTOCOL_LEVEL = 4; // MQTT 3.1.1
export const MQTT_PROTOCOL_LEVEL_5 = 5; // MQTT 5.0
export const MQTT_DEFAULT_MAX_PACKET_BYTES = 8 * 1024 * 1024;
export const MQTT_MAX_REMAINING_LENGTH = 268_435_455;
export const MQTT_MAX_VARIABLE_BYTE_INTEGER = 268_435_455;
export const MQTT_UINT32_MAX = 0xffff_ffff;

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
export const MQTT_PACKET_AUTH = 15;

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
  | 'DISCONNECT'
  | 'AUTH';

export interface MqttUserProperty {
  key: string;
  value: string;
}

/** MQTT 5 property bag. Context-specific allowed identifiers are enforced by the codec. */
export interface MqttProperties {
  payloadFormatIndicator?: 0 | 1;
  messageExpiryInterval?: number;
  contentType?: string;
  responseTopic?: string;
  correlationData?: Uint8Array;
  /** Single subscription identifier (SUBSCRIBE / AUTH packets). */
  subscriptionIdentifier?: number;
  /** Repeated subscription identifiers (PUBLISH packets). */
  subscriptionIdentifiers?: number[];
  sessionExpiryInterval?: number;
  assignedClientIdentifier?: string;
  serverKeepAlive?: number;
  authenticationMethod?: string;
  authenticationData?: Uint8Array;
  requestProblemInformation?: boolean;
  willDelayInterval?: number;
  requestResponseInformation?: boolean;
  responseInformation?: string;
  serverReference?: string;
  reasonString?: string;
  receiveMaximum?: number;
  topicAliasMaximum?: number;
  topicAlias?: number;
  maximumQos?: 0 | 1;
  retainAvailable?: boolean;
  userProperties?: MqttUserProperty[];
  maximumPacketSize?: number;
  wildcardSubscriptionAvailable?: boolean;
  subscriptionIdentifierAvailable?: boolean;
  sharedSubscriptionAvailable?: boolean;
}

export interface MqttWill {
  topic: string;
  payload: Uint8Array;
  qos: MqttQos;
  retain: boolean;
  properties?: MqttProperties;
}

export interface MqttConnectPacket {
  type: 'CONNECT';
  protocolName?: string;
  protocolLevel?: number;
  cleanSession: boolean;
  keepalive: number;
  clientId: string;
  username?: string;
  password?: string;
  properties?: MqttProperties;
  will?: MqttWill;
}

export interface MqttConnackPacket {
  type: 'CONNACK';
  sessionPresent: boolean;
  returnCode: number;
  reasonCode?: number;
  properties?: MqttProperties;
}

export interface MqttPublishPacket {
  type: 'PUBLISH';
  dup: boolean;
  qos: MqttQos;
  retain: boolean;
  topic: string;
  packetId?: number;
  payload: Uint8Array;
  properties?: MqttProperties;
}

export interface MqttPacketIdPacket {
  type: 'PUBACK' | 'PUBREC' | 'PUBREL' | 'PUBCOMP' | 'UNSUBACK';
  packetId: number;
  reasonCode?: number;
  properties?: MqttProperties;
  /** Present on MQTT 5 UNSUBACK packets (one reason code per topic filter). */
  reasonCodes?: number[];
}

export interface MqttSubscriptionOptions {
  noLocal?: boolean;
  retainAsPublished?: boolean;
  retainHandling?: 0 | 1 | 2;
}

export interface MqttSubscription {
  topic: string;
  qos: MqttQos;
  options?: MqttSubscriptionOptions;
}

export interface MqttSubscribePacket {
  type: 'SUBSCRIBE';
  packetId: number;
  subscriptions: MqttSubscription[];
  properties?: MqttProperties;
}

export interface MqttSubackPacket {
  type: 'SUBACK';
  packetId: number;
  returnCodes: number[];
  reasonCodes?: number[];
  properties?: MqttProperties;
}

export interface MqttUnsubscribePacket {
  type: 'UNSUBSCRIBE';
  packetId: number;
  topics: string[];
  properties?: MqttProperties;
}

export interface MqttEmptyPacket {
  type: 'PINGREQ' | 'PINGRESP' | 'DISCONNECT';
  reasonCode?: number;
  properties?: MqttProperties;
}

export interface MqttAuthPacket {
  type: 'AUTH';
  reasonCode?: number;
  properties?: MqttProperties;
}

export type MqttPacket =
  | MqttConnectPacket
  | MqttConnackPacket
  | MqttPublishPacket
  | MqttPacketIdPacket
  | MqttSubscribePacket
  | MqttSubackPacket
  | MqttUnsubscribePacket
  | MqttEmptyPacket
  | MqttAuthPacket;

export interface MqttCodecOptions {
  protocolVersion?: MqttProtocolVersion;
}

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
  15: 'AUTH',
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
  AUTH: 15,
};

// MQTT 5 property identifiers.
const PROP_PAYLOAD_FORMAT = 0x01;
const PROP_MESSAGE_EXPIRY = 0x02;
const PROP_CONTENT_TYPE = 0x03;
const PROP_RESPONSE_TOPIC = 0x08;
const PROP_CORRELATION_DATA = 0x09;
const PROP_SUBSCRIPTION_IDENTIFIER = 0x0b;
const PROP_SESSION_EXPIRY = 0x11;
const PROP_ASSIGNED_CLIENT_ID = 0x12;
const PROP_SERVER_KEEP_ALIVE = 0x13;
const PROP_AUTH_METHOD = 0x15;
const PROP_AUTH_DATA = 0x16;
const PROP_REQUEST_PROBLEM_INFO = 0x17;
const PROP_WILL_DELAY = 0x18;
const PROP_REQUEST_RESPONSE_INFO = 0x19;
const PROP_RESPONSE_INFO = 0x1a;
const PROP_SERVER_REFERENCE = 0x1c;
const PROP_REASON_STRING = 0x1f;
const PROP_RECEIVE_MAXIMUM = 0x21;
const PROP_TOPIC_ALIAS_MAXIMUM = 0x22;
const PROP_TOPIC_ALIAS = 0x23;
const PROP_MAXIMUM_QOS = 0x24;
const PROP_RETAIN_AVAILABLE = 0x25;
const PROP_USER_PROPERTY = 0x26;
const PROP_MAXIMUM_PACKET_SIZE = 0x27;
const PROP_WILDCARD_AVAILABLE = 0x28;
const PROP_SUBSCRIPTION_ID_AVAILABLE = 0x29;
const PROP_SHARED_AVAILABLE = 0x2a;

const CONNECT_PROPERTIES = [
  PROP_SESSION_EXPIRY,
  PROP_RECEIVE_MAXIMUM,
  PROP_MAXIMUM_PACKET_SIZE,
  PROP_TOPIC_ALIAS_MAXIMUM,
  PROP_REQUEST_RESPONSE_INFO,
  PROP_REQUEST_PROBLEM_INFO,
  PROP_USER_PROPERTY,
  PROP_AUTH_METHOD,
  PROP_AUTH_DATA,
] as const;
const WILL_PROPERTIES = [
  PROP_WILL_DELAY,
  PROP_PAYLOAD_FORMAT,
  PROP_MESSAGE_EXPIRY,
  PROP_CONTENT_TYPE,
  PROP_RESPONSE_TOPIC,
  PROP_CORRELATION_DATA,
  PROP_USER_PROPERTY,
] as const;
const CONNACK_PROPERTIES = [
  PROP_SESSION_EXPIRY,
  PROP_RECEIVE_MAXIMUM,
  PROP_MAXIMUM_QOS,
  PROP_RETAIN_AVAILABLE,
  PROP_MAXIMUM_PACKET_SIZE,
  PROP_ASSIGNED_CLIENT_ID,
  PROP_TOPIC_ALIAS_MAXIMUM,
  PROP_REASON_STRING,
  PROP_USER_PROPERTY,
  PROP_WILDCARD_AVAILABLE,
  PROP_SUBSCRIPTION_ID_AVAILABLE,
  PROP_SHARED_AVAILABLE,
  PROP_SERVER_KEEP_ALIVE,
  PROP_RESPONSE_INFO,
  PROP_SERVER_REFERENCE,
  PROP_AUTH_METHOD,
  PROP_AUTH_DATA,
] as const;
const PUBLISH_PROPERTIES = [
  PROP_PAYLOAD_FORMAT,
  PROP_MESSAGE_EXPIRY,
  PROP_TOPIC_ALIAS,
  PROP_RESPONSE_TOPIC,
  PROP_CORRELATION_DATA,
  PROP_USER_PROPERTY,
  PROP_SUBSCRIPTION_IDENTIFIER,
  PROP_CONTENT_TYPE,
] as const;
const PUBACK_PROPERTIES = [PROP_REASON_STRING, PROP_USER_PROPERTY] as const;
const SUBSCRIBE_PROPERTIES = [
  PROP_SUBSCRIPTION_IDENTIFIER,
  PROP_USER_PROPERTY,
] as const;
const SUBACK_PROPERTIES = [PROP_REASON_STRING, PROP_USER_PROPERTY] as const;
const UNSUBSCRIBE_PROPERTIES = [PROP_USER_PROPERTY] as const;
const UNSUBACK_PROPERTIES = [PROP_REASON_STRING, PROP_USER_PROPERTY] as const;
const DISCONNECT_PROPERTIES = [
  PROP_SESSION_EXPIRY,
  PROP_REASON_STRING,
  PROP_USER_PROPERTY,
  PROP_SERVER_REFERENCE,
] as const;
const AUTH_PROPERTIES = [
  PROP_AUTH_METHOD,
  PROP_AUTH_DATA,
  PROP_REASON_STRING,
  PROP_USER_PROPERTY,
] as const;

const MQTT5_SUBACK_REASON_CODES = new Set([
  0, 1, 2, 0x80, 0x83, 0x87, 0x8f, 0x91, 0x97, 0x9e, 0xa1, 0xa2,
]);
const MQTT5_UNSUBACK_REASON_CODES = new Set([
  0, 0x11, 0x80, 0x83, 0x87, 0x8f, 0x91,
]);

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

function assertProtocolVersion(value: number): asserts value is MqttProtocolVersion {
  if (value !== 4 && value !== 5) {
    throw new MqttProtocolError(
      `Unsupported MQTT protocol level: ${String(value)} (use 4 for 3.1.1 or 5 for 5.0).`,
    );
  }
}

function assertUint32(value: number, label: string): void {
  if (
    !Number.isInteger(value) ||
    value < 0 ||
    value > MQTT_UINT32_MAX
  ) {
    throw new MqttProtocolError(`${label} must be an unsigned 32-bit integer.`);
  }
}

function assertUint16(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new MqttProtocolError(`${label} must be between 0 and 65535.`);
  }
}

function assertBooleanProperty(value: boolean, label: string): void {
  if (typeof value !== 'boolean') {
    throw new MqttProtocolError(`${label} must be a boolean.`);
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

function writeBinary(parts: number[][], value: Uint8Array, label: string): void {
  if (!(value instanceof Uint8Array)) {
    throw new MqttProtocolError(`${label} must be a byte array.`);
  }
  if (value.length > 0xffff) {
    throw new MqttProtocolError(`${label} exceeds 65535 bytes.`);
  }
  parts.push([(value.length >>> 8) & 0xff, value.length & 0xff]);
  parts.push(Array.from(value));
}

function writeTwoByte(value: number): number[] {
  return [(value >>> 8) & 0xff, value & 0xff];
}

function writeFourByte(value: number): number[] {
  return [
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ];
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

function writeVariableByteInteger(value: number, label: string): number[] {
  if (
    !Number.isInteger(value) ||
    value < 0 ||
    value > MQTT_MAX_VARIABLE_BYTE_INTEGER
  ) {
    throw new MqttProtocolError(`${label} must be a valid MQTT variable byte integer.`);
  }
  return encodeRemainingLength(value);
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

function encodeProperties(
  properties: MqttProperties | undefined,
  allowed: readonly number[],
): number[] {
  const allow = new Set<number>(allowed);
  const body: number[] = [];
  const props = properties ?? {};
  const pushByte = (id: number, value: number) => body.push(id, value & 0xff);
  const pushTwo = (id: number, value: number, label: string) => {
    assertUint16(value, label);
    body.push(id, ...writeTwoByte(value));
  };
  const pushFour = (id: number, value: number, label: string) => {
    assertUint32(value, label);
    body.push(id, ...writeFourByte(value));
  };
  const pushString = (id: number, value: string, label: string) => {
    if (typeof value !== 'string') {
      throw new MqttProtocolError(`${label} must be a string.`);
    }
    body.push(id);
    const parts: number[][] = [];
    writeUtf8String(parts, value);
    for (const part of parts) body.push(...part);
  };
  const pushBinary = (id: number, value: Uint8Array, label: string) => {
    body.push(id);
    const parts: number[][] = [];
    writeBinary(parts, value, label);
    for (const part of parts) body.push(...part);
  };
  const pushUserProperties = () => {
    if (!allow.has(PROP_USER_PROPERTY) || props.userProperties == null) return;
    for (const entry of props.userProperties) {
      if (!entry || typeof entry.key !== 'string') {
        throw new MqttProtocolError('MQTT user property key must be a string.');
      }
      body.push(PROP_USER_PROPERTY);
      const parts: number[][] = [];
      writeUtf8String(parts, entry.key);
      writeUtf8String(parts, String(entry.value ?? ''));
      for (const part of parts) body.push(...part);
    }
  };

  if (props.payloadFormatIndicator !== undefined) {
    if (!allow.has(PROP_PAYLOAD_FORMAT)) {
      throw new MqttProtocolError('payloadFormatIndicator is not valid for this MQTT packet.');
    }
    if (props.payloadFormatIndicator !== 0 && props.payloadFormatIndicator !== 1) {
      throw new MqttProtocolError('MQTT payload format indicator must be 0 or 1.');
    }
    pushByte(PROP_PAYLOAD_FORMAT, props.payloadFormatIndicator);
  }
  if (props.messageExpiryInterval !== undefined) {
    if (!allow.has(PROP_MESSAGE_EXPIRY)) {
      throw new MqttProtocolError('messageExpiryInterval is not valid for this MQTT packet.');
    }
    pushFour(PROP_MESSAGE_EXPIRY, props.messageExpiryInterval, 'MQTT message expiry interval');
  }
  if (props.contentType !== undefined) {
    if (!allow.has(PROP_CONTENT_TYPE)) {
      throw new MqttProtocolError('contentType is not valid for this MQTT packet.');
    }
    pushString(PROP_CONTENT_TYPE, props.contentType, 'MQTT content type');
  }
  if (props.responseTopic !== undefined) {
    if (!allow.has(PROP_RESPONSE_TOPIC)) {
      throw new MqttProtocolError('responseTopic is not valid for this MQTT packet.');
    }
    validateMqttTopicName(props.responseTopic);
    pushString(PROP_RESPONSE_TOPIC, props.responseTopic, 'MQTT response topic');
  }
  if (props.correlationData !== undefined) {
    if (!allow.has(PROP_CORRELATION_DATA)) {
      throw new MqttProtocolError('correlationData is not valid for this MQTT packet.');
    }
    pushBinary(PROP_CORRELATION_DATA, props.correlationData, 'MQTT correlation data');
  }
  if (props.subscriptionIdentifier !== undefined) {
    if (!allow.has(PROP_SUBSCRIPTION_IDENTIFIER)) {
      throw new MqttProtocolError('subscriptionIdentifier is not valid for this MQTT packet.');
    }
    body.push(PROP_SUBSCRIPTION_IDENTIFIER);
    body.push(
      ...writeVariableByteInteger(
        props.subscriptionIdentifier,
        'MQTT subscription identifier',
      ),
    );
    if (props.subscriptionIdentifier === 0) {
      throw new MqttProtocolError('MQTT subscription identifier must be at least 1.');
    }
  }
  if (props.subscriptionIdentifiers !== undefined) {
    if (!allow.has(PROP_SUBSCRIPTION_IDENTIFIER)) {
      throw new MqttProtocolError('subscriptionIdentifiers is not valid for this MQTT packet.');
    }
    for (const id of props.subscriptionIdentifiers) {
      if (!Number.isInteger(id) || id < 1) {
        throw new MqttProtocolError('MQTT subscription identifier must be at least 1.');
      }
      body.push(PROP_SUBSCRIPTION_IDENTIFIER);
      body.push(...writeVariableByteInteger(id, 'MQTT subscription identifier'));
    }
  }
  if (props.sessionExpiryInterval !== undefined) {
    if (!allow.has(PROP_SESSION_EXPIRY)) {
      throw new MqttProtocolError('sessionExpiryInterval is not valid for this MQTT packet.');
    }
    pushFour(PROP_SESSION_EXPIRY, props.sessionExpiryInterval, 'MQTT session expiry interval');
  }
  if (props.assignedClientIdentifier !== undefined) {
    if (!allow.has(PROP_ASSIGNED_CLIENT_ID)) {
      throw new MqttProtocolError('assignedClientIdentifier is not valid for this MQTT packet.');
    }
    pushString(PROP_ASSIGNED_CLIENT_ID, props.assignedClientIdentifier, 'MQTT assigned client identifier');
  }
  if (props.serverKeepAlive !== undefined) {
    if (!allow.has(PROP_SERVER_KEEP_ALIVE)) {
      throw new MqttProtocolError('serverKeepAlive is not valid for this MQTT packet.');
    }
    pushTwo(PROP_SERVER_KEEP_ALIVE, props.serverKeepAlive, 'MQTT server keepalive');
  }
  if (props.authenticationMethod !== undefined) {
    if (!allow.has(PROP_AUTH_METHOD)) {
      throw new MqttProtocolError('authenticationMethod is not valid for this MQTT packet.');
    }
    pushString(PROP_AUTH_METHOD, props.authenticationMethod, 'MQTT authentication method');
  }
  if (props.authenticationData !== undefined) {
    if (!allow.has(PROP_AUTH_DATA)) {
      throw new MqttProtocolError('authenticationData is not valid for this MQTT packet.');
    }
    pushBinary(PROP_AUTH_DATA, props.authenticationData, 'MQTT authentication data');
  }
  if (props.requestProblemInformation !== undefined) {
    if (!allow.has(PROP_REQUEST_PROBLEM_INFO)) {
      throw new MqttProtocolError('requestProblemInformation is not valid for this MQTT packet.');
    }
    assertBooleanProperty(props.requestProblemInformation, 'MQTT request problem information');
    pushByte(PROP_REQUEST_PROBLEM_INFO, props.requestProblemInformation ? 1 : 0);
  }
  if (props.willDelayInterval !== undefined) {
    if (!allow.has(PROP_WILL_DELAY)) {
      throw new MqttProtocolError('willDelayInterval is not valid for this MQTT packet.');
    }
    pushFour(PROP_WILL_DELAY, props.willDelayInterval, 'MQTT will delay interval');
  }
  if (props.requestResponseInformation !== undefined) {
    if (!allow.has(PROP_REQUEST_RESPONSE_INFO)) {
      throw new MqttProtocolError('requestResponseInformation is not valid for this MQTT packet.');
    }
    assertBooleanProperty(props.requestResponseInformation, 'MQTT request response information');
    pushByte(PROP_REQUEST_RESPONSE_INFO, props.requestResponseInformation ? 1 : 0);
  }
  if (props.responseInformation !== undefined) {
    if (!allow.has(PROP_RESPONSE_INFO)) {
      throw new MqttProtocolError('responseInformation is not valid for this MQTT packet.');
    }
    pushString(PROP_RESPONSE_INFO, props.responseInformation, 'MQTT response information');
  }
  if (props.serverReference !== undefined) {
    if (!allow.has(PROP_SERVER_REFERENCE)) {
      throw new MqttProtocolError('serverReference is not valid for this MQTT packet.');
    }
    pushString(PROP_SERVER_REFERENCE, props.serverReference, 'MQTT server reference');
  }
  if (props.reasonString !== undefined) {
    if (!allow.has(PROP_REASON_STRING)) {
      throw new MqttProtocolError('reasonString is not valid for this MQTT packet.');
    }
    pushString(PROP_REASON_STRING, props.reasonString, 'MQTT reason string');
  }
  if (props.receiveMaximum !== undefined) {
    if (!allow.has(PROP_RECEIVE_MAXIMUM)) {
      throw new MqttProtocolError('receiveMaximum is not valid for this MQTT packet.');
    }
    if (props.receiveMaximum === 0) {
      throw new MqttProtocolError('MQTT receive maximum must be between 1 and 65535.');
    }
    pushTwo(PROP_RECEIVE_MAXIMUM, props.receiveMaximum, 'MQTT receive maximum');
  }
  if (props.topicAliasMaximum !== undefined) {
    if (!allow.has(PROP_TOPIC_ALIAS_MAXIMUM)) {
      throw new MqttProtocolError('topicAliasMaximum is not valid for this MQTT packet.');
    }
    pushTwo(PROP_TOPIC_ALIAS_MAXIMUM, props.topicAliasMaximum, 'MQTT topic alias maximum');
  }
  if (props.topicAlias !== undefined) {
    if (!allow.has(PROP_TOPIC_ALIAS)) {
      throw new MqttProtocolError('topicAlias is not valid for this MQTT packet.');
    }
    if (props.topicAlias === 0) {
      throw new MqttProtocolError('MQTT topic alias must be between 1 and 65535.');
    }
    pushTwo(PROP_TOPIC_ALIAS, props.topicAlias, 'MQTT topic alias');
  }
  if (props.maximumQos !== undefined) {
    if (!allow.has(PROP_MAXIMUM_QOS)) {
      throw new MqttProtocolError('maximumQos is not valid for this MQTT packet.');
    }
    if (props.maximumQos !== 0 && props.maximumQos !== 1) {
      throw new MqttProtocolError('MQTT maximum QoS property must be 0 or 1.');
    }
    pushByte(PROP_MAXIMUM_QOS, props.maximumQos);
  }
  if (props.retainAvailable !== undefined) {
    if (!allow.has(PROP_RETAIN_AVAILABLE)) {
      throw new MqttProtocolError('retainAvailable is not valid for this MQTT packet.');
    }
    assertBooleanProperty(props.retainAvailable, 'MQTT retain available');
    pushByte(PROP_RETAIN_AVAILABLE, props.retainAvailable ? 1 : 0);
  }
  pushUserProperties();
  if (props.maximumPacketSize !== undefined) {
    if (!allow.has(PROP_MAXIMUM_PACKET_SIZE)) {
      throw new MqttProtocolError('maximumPacketSize is not valid for this MQTT packet.');
    }
    if (props.maximumPacketSize === 0) {
      throw new MqttProtocolError('MQTT maximum packet size must be at least 1 byte.');
    }
    pushFour(PROP_MAXIMUM_PACKET_SIZE, props.maximumPacketSize, 'MQTT maximum packet size');
  }
  if (props.wildcardSubscriptionAvailable !== undefined) {
    if (!allow.has(PROP_WILDCARD_AVAILABLE)) {
      throw new MqttProtocolError('wildcardSubscriptionAvailable is not valid for this MQTT packet.');
    }
    assertBooleanProperty(props.wildcardSubscriptionAvailable, 'MQTT wildcard subscription available');
    pushByte(PROP_WILDCARD_AVAILABLE, props.wildcardSubscriptionAvailable ? 1 : 0);
  }
  if (props.subscriptionIdentifierAvailable !== undefined) {
    if (!allow.has(PROP_SUBSCRIPTION_ID_AVAILABLE)) {
      throw new MqttProtocolError('subscriptionIdentifierAvailable is not valid for this MQTT packet.');
    }
    assertBooleanProperty(props.subscriptionIdentifierAvailable, 'MQTT subscription identifier available');
    pushByte(PROP_SUBSCRIPTION_ID_AVAILABLE, props.subscriptionIdentifierAvailable ? 1 : 0);
  }
  if (props.sharedSubscriptionAvailable !== undefined) {
    if (!allow.has(PROP_SHARED_AVAILABLE)) {
      throw new MqttProtocolError('sharedSubscriptionAvailable is not valid for this MQTT packet.');
    }
    assertBooleanProperty(props.sharedSubscriptionAvailable, 'MQTT shared subscription available');
    pushByte(PROP_SHARED_AVAILABLE, props.sharedSubscriptionAvailable ? 1 : 0);
  }
  return [...writeVariableByteInteger(body.length, 'MQTT property length'), ...body];
}

function encodeBody(packet: MqttPacket, protocolVersion: MqttProtocolVersion): {
  type: MqttPacketTypeName;
  flags: number;
  body: Uint8Array;
} {
  switch (packet.type) {
    case 'CONNECT': {
      const name = packet.protocolName ?? MQTT_PROTOCOL_NAME;
      const level = packet.protocolLevel ?? MQTT_PROTOCOL_LEVEL;
      if (level !== 4 && level !== 5) {
        throw new MqttProtocolError(
          `Unsupported MQTT protocol level: ${String(level)} (use 4 for 3.1.1 or 5 for 5.0).`,
        );
      }
      const parts: number[][] = [];
      writeUtf8String(parts, name);
      parts.push([level & 0xff]);
      let flags = packet.cleanSession ? 0x02 : 0x00;
      if (packet.username != null) flags |= 0x80;
      if (packet.password != null) flags |= 0x40;
      if (packet.will != null) {
        assertQos(packet.will.qos);
        validateMqttTopicName(packet.will.topic);
        flags |= 0x04 | ((packet.will.qos & 0x03) << 3);
        if (packet.will.retain) flags |= 0x20;
      }
      parts.push([flags]);
      if (!Number.isInteger(packet.keepalive) || packet.keepalive < 0 || packet.keepalive > 0xffff) {
        throw new MqttProtocolError('MQTT keepalive must be between 0 and 65535 seconds.');
      }
      parts.push(writeTwoByte(packet.keepalive));
      if (level === 5) {
        parts.push(encodeProperties(packet.properties, CONNECT_PROPERTIES));
      }
      const clientId = String(packet.clientId ?? '');
      writeUtf8String(parts, clientId);
      if (packet.will != null) {
        if (level === 5) {
          parts.push(encodeProperties(packet.will.properties, WILL_PROPERTIES));
        }
        writeUtf8String(parts, packet.will.topic);
        writeBinary(parts, packet.will.payload, 'MQTT will payload');
      }
      if (packet.username != null) writeUtf8String(parts, packet.username);
      if (packet.password != null) writeUtf8String(parts, packet.password);
      return { type: 'CONNECT', flags: 0, body: concatArrays(parts) };
    }
    case 'CONNACK': {
      const code = packet.reasonCode ?? packet.returnCode;
      if (!Number.isInteger(code) || code < 0 || code > 0xff) {
        throw new MqttProtocolError('Invalid MQTT CONNACK reason code.');
      }
      if (protocolVersion === 4 && code > 5) {
        throw new MqttProtocolError('Invalid MQTT CONNACK return code.');
      }
      const parts: number[][] = [
        [packet.sessionPresent ? 1 : 0, code & 0xff],
      ];
      if (protocolVersion === 5) {
        parts.push(encodeProperties(packet.properties, CONNACK_PROPERTIES));
      }
      return { type: 'CONNACK', flags: 0, body: concatArrays(parts) };
    }
    case 'PUBLISH': {
      assertQos(packet.qos);
      if (packet.qos === 0 && packet.packetId != null) {
        throw new MqttProtocolError('QoS 0 PUBLISH must not include a packet identifier.');
      }
      if (packet.qos > 0) assertPacketId(packet.packetId as number);
      if (packet.qos === 0 && packet.dup) {
        throw new MqttProtocolError('QoS 0 PUBLISH must not set DUP.');
      }
      if (protocolVersion === 5 && packet.topic === '' && packet.properties?.topicAlias != null) {
        // Topic Alias reuse allows a zero-length topic with a pre-registered alias.
      } else {
        validateMqttTopicName(packet.topic);
      }
      const parts: number[][] = [];
      writeUtf8String(parts, packet.topic);
      if (packet.qos > 0) parts.push(writeTwoByte(packet.packetId as number));
      if (protocolVersion === 5) {
        parts.push(encodeProperties(packet.properties, PUBLISH_PROPERTIES));
      }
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
    case 'PUBCOMP': {
      assertPacketId(packet.packetId);
      const parts: number[][] = [writeTwoByte(packet.packetId)];
      if (protocolVersion === 5) {
        const hasProps =
          packet.properties != null &&
          encodeProperties(packet.properties, PUBACK_PROPERTIES).length > 1;
        if (packet.reasonCode != null || hasProps) {
          const code = packet.reasonCode ?? 0;
          if (!Number.isInteger(code) || code < 0 || code > 0xff) {
            throw new MqttProtocolError('Invalid MQTT acknowledgement reason code.');
          }
          parts.push([code & 0xff]);
          parts.push(encodeProperties(packet.properties, PUBACK_PROPERTIES));
        }
      } else if (packet.reasonCode != null || packet.properties != null) {
        throw new MqttProtocolError('MQTT 3.1.1 acknowledgement packets cannot carry MQTT 5 fields.');
      }
      return {
        type: packet.type,
        flags: packet.type === 'PUBREL' ? 0x02 : 0,
        body: concatArrays(parts),
      };
    }
    case 'UNSUBACK': {
      assertPacketId(packet.packetId);
      const parts: number[][] = [writeTwoByte(packet.packetId)];
      if (protocolVersion === 5) {
        const codes = packet.reasonCodes;
        if (codes != null) {
          if (!Array.isArray(codes)) {
            throw new MqttProtocolError('MQTT UNSUBACK reason codes must be an array.');
          }
          for (const code of codes) {
            if (!MQTT5_UNSUBACK_REASON_CODES.has(code)) {
              throw new MqttProtocolError(`Invalid MQTT 5 UNSUBACK reason code: ${code}`);
            }
          }
          parts.push(encodeProperties(packet.properties, UNSUBACK_PROPERTIES));
          parts.push(codes.map((code) => code & 0xff));
        } else if (packet.properties != null || packet.reasonCode != null) {
          parts.push(encodeProperties(packet.properties, UNSUBACK_PROPERTIES));
        }
      } else if (packet.properties != null || packet.reasonCodes != null) {
        throw new MqttProtocolError('MQTT 3.1.1 UNSUBACK cannot carry MQTT 5 fields.');
      }
      return { type: 'UNSUBACK', flags: 0, body: concatArrays(parts) };
    }
    case 'SUBSCRIBE': {
      assertPacketId(packet.packetId);
      if (!Array.isArray(packet.subscriptions) || packet.subscriptions.length === 0) {
        throw new MqttProtocolError('MQTT SUBSCRIBE needs at least one topic filter.');
      }
      const parts: number[][] = [writeTwoByte(packet.packetId)];
      if (protocolVersion === 5) {
        parts.push(encodeProperties(packet.properties, SUBSCRIBE_PROPERTIES));
      }
      for (const subscription of packet.subscriptions) {
        validateMqttTopicFilter(subscription.topic);
        assertQos(subscription.qos);
        writeUtf8String(parts, subscription.topic);
        if (protocolVersion === 5) {
          const options = subscription.options ?? {};
          let byte = subscription.qos & 0x03;
          if (options.noLocal) byte |= 0x04;
          if (options.retainAsPublished) byte |= 0x08;
          const retainHandling = options.retainHandling ?? 0;
          if (retainHandling !== 0 && retainHandling !== 1 && retainHandling !== 2) {
            throw new MqttProtocolError('MQTT retain handling must be 0, 1 or 2.');
          }
          byte |= (retainHandling & 0x03) << 4;
          parts.push([byte]);
        } else {
          if (subscription.options && (
            subscription.options.noLocal ||
            subscription.options.retainAsPublished ||
            (subscription.options.retainHandling ?? 0) !== 0
          )) {
            throw new MqttProtocolError('MQTT 3.1.1 SUBSCRIBE does not support MQTT 5 subscription options.');
          }
          parts.push([subscription.qos & 0xff]);
        }
      }
      return { type: 'SUBSCRIBE', flags: 0x02, body: concatArrays(parts) };
    }
    case 'SUBACK': {
      assertPacketId(packet.packetId);
      const codes = packet.reasonCodes ?? packet.returnCodes;
      if (!Array.isArray(codes) || codes.length === 0) {
        throw new MqttProtocolError('MQTT SUBACK needs at least one return code.');
      }
      for (const code of codes) {
        if (protocolVersion === 5) {
          if (!MQTT5_SUBACK_REASON_CODES.has(code)) {
            throw new MqttProtocolError(`Invalid MQTT 5 SUBACK reason code: ${code}`);
          }
        } else if (code !== 0 && code !== 1 && code !== 2 && code !== 0x80) {
          throw new MqttProtocolError('Invalid MQTT SUBACK return code.');
        }
      }
      const parts: number[][] = [
        writeTwoByte(packet.packetId),
        ...(protocolVersion === 5
          ? [encodeProperties(packet.properties, SUBACK_PROPERTIES)]
          : []),
        codes.map((code) => code & 0xff),
      ];
      return { type: 'SUBACK', flags: 0, body: concatArrays(parts) };
    }
    case 'UNSUBSCRIBE': {
      assertPacketId(packet.packetId);
      if (!Array.isArray(packet.topics) || packet.topics.length === 0) {
        throw new MqttProtocolError('MQTT UNSUBSCRIBE needs at least one topic filter.');
      }
      const parts: number[][] = [writeTwoByte(packet.packetId)];
      if (protocolVersion === 5) {
        parts.push(encodeProperties(packet.properties, UNSUBSCRIBE_PROPERTIES));
      }
      for (const topic of packet.topics) {
        validateMqttTopicFilter(topic);
        writeUtf8String(parts, topic);
      }
      return { type: 'UNSUBSCRIBE', flags: 0x02, body: concatArrays(parts) };
    }
    case 'PINGREQ':
    case 'PINGRESP':
      return { type: packet.type, flags: 0, body: new Uint8Array() };
    case 'DISCONNECT': {
      if (protocolVersion === 4) {
        if (packet.reasonCode != null || packet.properties != null) {
          throw new MqttProtocolError('MQTT 3.1.1 DISCONNECT cannot carry MQTT 5 fields.');
        }
        return { type: 'DISCONNECT', flags: 0, body: new Uint8Array() };
      }
      const hasProps =
        packet.properties != null &&
        encodeProperties(packet.properties, DISCONNECT_PROPERTIES).length > 1;
      if (packet.reasonCode == null && !hasProps) {
        return { type: 'DISCONNECT', flags: 0, body: new Uint8Array() };
      }
      const code = packet.reasonCode ?? 0;
      if (!Number.isInteger(code) || code < 0 || code > 0xff) {
        throw new MqttProtocolError('Invalid MQTT DISCONNECT reason code.');
      }
      const parts: number[][] = [[code & 0xff]];
      if (hasProps || packet.reasonCode != null) {
        parts.push(encodeProperties(packet.properties, DISCONNECT_PROPERTIES));
      }
      return { type: 'DISCONNECT', flags: 0, body: concatArrays(parts) };
    }
    case 'AUTH': {
      if (protocolVersion !== 5) {
        throw new MqttProtocolError('MQTT AUTH packets require MQTT 5.0.');
      }
      const hasProps =
        packet.properties != null &&
        encodeProperties(packet.properties, AUTH_PROPERTIES).length > 1;
      if (packet.reasonCode == null && !hasProps) {
        return { type: 'AUTH', flags: 0, body: new Uint8Array() };
      }
      const code = packet.reasonCode ?? 0;
      if (!Number.isInteger(code) || code < 0 || code > 0xff) {
        throw new MqttProtocolError('Invalid MQTT AUTH reason code.');
      }
      return {
        type: 'AUTH',
        flags: 0,
        body: concatArrays([
          [code & 0xff],
          encodeProperties(packet.properties, AUTH_PROPERTIES),
        ]),
      };
    }
    default:
      throw new MqttProtocolError('Unsupported MQTT packet.');
  }
}

function inferProtocolVersion(packet: MqttPacket): MqttProtocolVersion {
  if (packet.type === 'CONNECT') {
    return packet.protocolLevel === 5 ? 5 : 4;
  }
  if (packet.type === 'AUTH') return 5;
  if (
    ('properties' in packet && packet.properties != null) ||
    ('reasonCode' in packet && packet.reasonCode != null) ||
    (packet.type === 'UNSUBACK' && packet.reasonCodes != null)
  ) {
    return 5;
  }
  return 4;
}

export function encodeMqttPacket(
  packet: MqttPacket,
  maxPacketBytes = MQTT_DEFAULT_MAX_PACKET_BYTES,
  options?: MqttCodecOptions,
): Uint8Array {
  const protocolVersion = options?.protocolVersion ?? inferProtocolVersion(packet);
  const { type, flags, body } = encodeBody(packet, protocolVersion);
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
  readUint32(): number {
    return (
      ((this.readByte() << 24) >>> 0) +
      (this.readByte() << 16) +
      (this.readByte() << 8) +
      this.readByte()
    ) >>> 0;
  }
  readVariableByteInteger(): number {
    let multiplier = 1;
    let value = 0;
    for (let digits = 0; digits < 4; digits += 1) {
      const byte = this.readByte();
      value += (byte & 0x7f) * multiplier;
      if ((byte & 0x80) === 0) return value;
      multiplier *= 128;
    }
    throw new MqttProtocolError('Malformed MQTT variable byte integer.');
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
  readBinary(): Uint8Array {
    const length = this.readUint16();
    return this.readBytes(length);
  }
  rest(): Uint8Array {
    return this.readBytes(this.remaining);
  }
}

function readProperties(
  reader: PacketReader,
  allowed: readonly number[],
  options?: { repeatedSubscriptionId?: boolean },
): MqttProperties | undefined {
  const length = reader.readVariableByteInteger();
  if (length > reader.remaining) {
    throw new MqttProtocolError('MQTT properties exceed the packet length.');
  }
  const data = reader.readBytes(length);
  if (length === 0) return undefined;
  const allow = new Set<number>(allowed);
  const props = new PacketReader(data);
  const out: MqttProperties = {};
  const seen = new Set<number>();
  const mark = (id: number) => {
    if (!allow.has(id)) {
      throw new MqttProtocolError(
        `MQTT 5 property 0x${id.toString(16)} is not valid for this packet.`,
      );
    }
    if (id !== PROP_USER_PROPERTY && id !== PROP_SUBSCRIPTION_IDENTIFIER) {
      if (seen.has(id)) {
        throw new MqttProtocolError(
          `Duplicate MQTT 5 property 0x${id.toString(16)}.`,
        );
      }
    }
    seen.add(id);
  };
  const readBool = (label: string): boolean => {
    const value = props.readByte();
    if (value !== 0 && value !== 1) {
      throw new MqttProtocolError(`${label} must be 0 or 1.`);
    }
    return value === 1;
  };
  while (props.remaining > 0) {
    const id = props.readByte();
    mark(id);
    switch (id) {
      case PROP_PAYLOAD_FORMAT: {
        const value = props.readByte();
        if (value !== 0 && value !== 1) {
          throw new MqttProtocolError('MQTT payload format indicator must be 0 or 1.');
        }
        out.payloadFormatIndicator = value as 0 | 1;
        break;
      }
      case PROP_MESSAGE_EXPIRY:
        out.messageExpiryInterval = props.readUint32();
        break;
      case PROP_CONTENT_TYPE:
        out.contentType = props.readString();
        break;
      case PROP_RESPONSE_TOPIC: {
        const topic = props.readString();
        validateMqttTopicName(topic);
        out.responseTopic = topic;
        break;
      }
      case PROP_CORRELATION_DATA:
        out.correlationData = props.readBinary();
        break;
      case PROP_SUBSCRIPTION_IDENTIFIER: {
        const value = props.readVariableByteInteger();
        if (value === 0) {
          throw new MqttProtocolError('MQTT subscription identifier must be at least 1.');
        }
        if (options?.repeatedSubscriptionId) {
          out.subscriptionIdentifiers = [
            ...(out.subscriptionIdentifiers ?? []),
            value,
          ];
        } else {
          out.subscriptionIdentifier = value;
        }
        break;
      }
      case PROP_SESSION_EXPIRY:
        out.sessionExpiryInterval = props.readUint32();
        break;
      case PROP_ASSIGNED_CLIENT_ID:
        out.assignedClientIdentifier = props.readString();
        break;
      case PROP_SERVER_KEEP_ALIVE:
        out.serverKeepAlive = props.readUint16();
        break;
      case PROP_AUTH_METHOD:
        out.authenticationMethod = props.readString();
        break;
      case PROP_AUTH_DATA:
        out.authenticationData = props.readBinary();
        break;
      case PROP_REQUEST_PROBLEM_INFO:
        out.requestProblemInformation = readBool('MQTT request problem information');
        break;
      case PROP_WILL_DELAY:
        out.willDelayInterval = props.readUint32();
        break;
      case PROP_REQUEST_RESPONSE_INFO:
        out.requestResponseInformation = readBool('MQTT request response information');
        break;
      case PROP_RESPONSE_INFO:
        out.responseInformation = props.readString();
        break;
      case PROP_SERVER_REFERENCE:
        out.serverReference = props.readString();
        break;
      case PROP_REASON_STRING:
        out.reasonString = props.readString();
        break;
      case PROP_RECEIVE_MAXIMUM: {
        const value = props.readUint16();
        if (value === 0) {
          throw new MqttProtocolError('MQTT receive maximum must be at least 1.');
        }
        out.receiveMaximum = value;
        break;
      }
      case PROP_TOPIC_ALIAS_MAXIMUM:
        out.topicAliasMaximum = props.readUint16();
        break;
      case PROP_TOPIC_ALIAS: {
        const value = props.readUint16();
        if (value === 0) {
          throw new MqttProtocolError('MQTT topic alias must be at least 1.');
        }
        out.topicAlias = value;
        break;
      }
      case PROP_MAXIMUM_QOS: {
        const value = props.readByte();
        if (value !== 0 && value !== 1) {
          throw new MqttProtocolError('MQTT maximum QoS property must be 0 or 1.');
        }
        out.maximumQos = value as 0 | 1;
        break;
      }
      case PROP_RETAIN_AVAILABLE:
        out.retainAvailable = readBool('MQTT retain available');
        break;
      case PROP_USER_PROPERTY: {
        const key = props.readString();
        const value = props.readString();
        out.userProperties = [...(out.userProperties ?? []), { key, value }];
        break;
      }
      case PROP_MAXIMUM_PACKET_SIZE: {
        const value = props.readUint32();
        if (value === 0) {
          throw new MqttProtocolError('MQTT maximum packet size must be at least 1 byte.');
        }
        out.maximumPacketSize = value;
        break;
      }
      case PROP_WILDCARD_AVAILABLE:
        out.wildcardSubscriptionAvailable = readBool('MQTT wildcard subscription available');
        break;
      case PROP_SUBSCRIPTION_ID_AVAILABLE:
        out.subscriptionIdentifierAvailable = readBool('MQTT subscription identifier available');
        break;
      case PROP_SHARED_AVAILABLE:
        out.sharedSubscriptionAvailable = readBool('MQTT shared subscription available');
        break;
      default:
        throw new MqttProtocolError(
          `Unsupported MQTT 5 property identifier: 0x${id.toString(16)}`,
        );
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function decodeBody(
  header: ParsedFixedHeader,
  bodyBytes: Uint8Array,
  protocolVersion: MqttProtocolVersion,
): MqttPacket {
  const reader = new PacketReader(bodyBytes);
  switch (header.typeName) {
    case 'CONNECT': {
      const protocolName = reader.readString();
      const protocolLevel = reader.readByte();
      const levelVersion = protocolLevel === 5 ? 5 : 4;
      const flags = reader.readByte();
      if ((flags & 0x01) !== 0) {
        throw new MqttProtocolError('MQTT CONNECT reserved flag must be zero.');
      }
      const cleanSession = (flags & 0x02) !== 0;
      const hasWill = (flags & 0x04) !== 0;
      const willQos = ((flags >> 3) & 0x03) as MqttQos;
      const willRetain = (flags & 0x20) !== 0;
      if (!hasWill && (willQos !== 0 || willRetain)) {
        throw new MqttProtocolError('MQTT CONNECT will QoS/retain set without the will flag.');
      }
      if (hasWill) assertQos(willQos);
      const keepalive = reader.readUint16();
      const properties =
        levelVersion === 5
          ? readProperties(reader, CONNECT_PROPERTIES)
          : undefined;
      const clientId = reader.readString();
      let will: MqttWill | undefined;
      if (hasWill) {
        const willProperties =
          levelVersion === 5
            ? readProperties(reader, WILL_PROPERTIES)
            : undefined;
        const topic = reader.readString();
        validateMqttTopicName(topic);
        const payload = reader.readBinary();
        will = {
          topic,
          payload,
          qos: willQos,
          retain: willRetain,
          ...(willProperties ? { properties: willProperties } : {}),
        };
      }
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
        ...(will ? { will } : {}),
        ...(properties ? { properties } : {}),
      };
    }
    case 'CONNACK': {
      if (protocolVersion === 4) {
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
      if (bodyBytes.length < 2) {
        throw new MqttProtocolError('MQTT 5 CONNACK must be at least 2 bytes long.');
      }
      const ackFlags = reader.readByte();
      if ((ackFlags & 0xfe) !== 0) {
        throw new MqttProtocolError('MQTT CONNACK reserved flags must be zero.');
      }
      const reasonCode = reader.readByte();
      const properties = readProperties(reader, CONNACK_PROPERTIES);
      if (reader.remaining !== 0) {
        throw new MqttProtocolError('MQTT CONNACK has trailing bytes.');
      }
      return {
        type: 'CONNACK',
        sessionPresent: (ackFlags & 1) !== 0,
        returnCode: reasonCode,
        reasonCode,
        ...(properties ? { properties } : {}),
      };
    }
    case 'PUBLISH': {
      const qos = ((header.flags >> 1) & 0x03) as MqttQos;
      const dup = (header.flags & 0x08) !== 0;
      const retain = (header.flags & 0x01) !== 0;
      const topic = reader.readString();
      const packetId = qos > 0 ? reader.readUint16() : undefined;
      if (qos > 0) assertPacketId(packetId as number);
      const properties =
        protocolVersion === 5
          ? readProperties(reader, PUBLISH_PROPERTIES, { repeatedSubscriptionId: true })
          : undefined;
      if (
        protocolVersion === 5 &&
        topic === '' &&
        properties?.topicAlias == null
      ) {
        throw new MqttProtocolError('MQTT 5 PUBLISH with an empty topic requires a topic alias.');
      }
      if (topic !== '' || protocolVersion !== 5) {
        validateMqttTopicName(topic);
      }
      return {
        type: 'PUBLISH',
        dup,
        qos,
        retain,
        topic,
        ...(packetId != null ? { packetId } : {}),
        ...(properties ? { properties } : {}),
        payload: reader.rest(),
      };
    }
    case 'PUBACK':
    case 'PUBREC':
    case 'PUBREL':
    case 'PUBCOMP': {
      if (protocolVersion === 4) {
        if (bodyBytes.length !== 2) {
          throw new MqttProtocolError(`MQTT ${header.typeName} must be 2 bytes long.`);
        }
        const packetId = reader.readUint16();
        assertPacketId(packetId);
        return { type: header.typeName, packetId };
      }
      if (bodyBytes.length < 2) {
        throw new MqttProtocolError(`MQTT ${header.typeName} must be at least 2 bytes long.`);
      }
      const packetId = reader.readUint16();
      assertPacketId(packetId);
      if (reader.remaining === 0) {
        return { type: header.typeName, packetId };
      }
      const reasonCode = reader.readByte();
      const properties =
        reader.remaining > 0
          ? readProperties(reader, PUBACK_PROPERTIES)
          : undefined;
      if (reader.remaining !== 0) {
        throw new MqttProtocolError(`MQTT ${header.typeName} has trailing bytes.`);
      }
      return {
        type: header.typeName,
        packetId,
        ...(reasonCode !== 0 ? { reasonCode } : {}),
        ...(properties ? { properties } : {}),
      };
    }
    case 'UNSUBACK': {
      if (protocolVersion === 4) {
        if (bodyBytes.length !== 2) {
          throw new MqttProtocolError('MQTT UNSUBACK must be 2 bytes long.');
        }
        const packetId = reader.readUint16();
        assertPacketId(packetId);
        return { type: 'UNSUBACK', packetId };
      }
      if (bodyBytes.length < 2) {
        throw new MqttProtocolError('MQTT 5 UNSUBACK must be at least 2 bytes long.');
      }
      const packetId = reader.readUint16();
      assertPacketId(packetId);
      if (reader.remaining === 0) {
        return { type: 'UNSUBACK', packetId };
      }
      const properties = readProperties(reader, UNSUBACK_PROPERTIES);
      const reasonCodes: number[] = [];
      while (reader.remaining > 0) {
        const code = reader.readByte();
        if (!MQTT5_UNSUBACK_REASON_CODES.has(code)) {
          throw new MqttProtocolError(`Invalid MQTT 5 UNSUBACK reason code: ${code}`);
        }
        reasonCodes.push(code);
      }
      if (reasonCodes.length === 0) {
        throw new MqttProtocolError('MQTT 5 UNSUBACK has no reason codes.');
      }
      return {
        type: 'UNSUBACK',
        packetId,
        properties,
        reasonCodes,
      };
    }
    case 'SUBSCRIBE': {
      const packetId = reader.readUint16();
      assertPacketId(packetId);
      const properties =
        protocolVersion === 5
          ? readProperties(reader, SUBSCRIBE_PROPERTIES)
          : undefined;
      const subscriptions: MqttSubscription[] = [];
      while (reader.remaining > 0) {
        const topic = reader.readString();
        validateMqttTopicFilter(topic);
        const optionsByte = reader.readByte();
        if (protocolVersion === 4) {
          if ((optionsByte & 0xfc) !== 0) {
            throw new MqttProtocolError('Invalid MQTT SUBSCRIBE QoS byte.');
          }
          assertQos(optionsByte as MqttQos);
          subscriptions.push({ topic, qos: optionsByte as MqttQos });
          continue;
        }
        if ((optionsByte & 0xc0) !== 0) {
          throw new MqttProtocolError('MQTT 5 SUBSCRIBE reserved option bits must be zero.');
        }
        const qos = optionsByte & 0x03;
        assertQos(qos);
        const noLocal = (optionsByte & 0x04) !== 0;
        const retainAsPublished = (optionsByte & 0x08) !== 0;
        const retainHandling = ((optionsByte >> 4) & 0x03) as 0 | 1 | 2 | 3;
        if (retainHandling === 3) {
          throw new MqttProtocolError('Invalid MQTT 5 retain handling value (3).');
        }
        const options =
          noLocal || retainAsPublished || retainHandling !== 0
            ? { noLocal, retainAsPublished, retainHandling }
            : undefined;
        subscriptions.push({
          topic,
          qos,
          ...(options ? { options } : {}),
        });
      }
      if (subscriptions.length === 0) {
        throw new MqttProtocolError('MQTT SUBSCRIBE has no topic filters.');
      }
      return {
        type: 'SUBSCRIBE',
        packetId,
        subscriptions,
        ...(properties ? { properties } : {}),
      };
    }
    case 'SUBACK': {
      const packetId = reader.readUint16();
      assertPacketId(packetId);
      const properties =
        protocolVersion === 5
          ? readProperties(reader, SUBACK_PROPERTIES)
          : undefined;
      const returnCodes: number[] = [];
      while (reader.remaining > 0) {
        const code = reader.readByte();
        if (protocolVersion === 5) {
          if (!MQTT5_SUBACK_REASON_CODES.has(code)) {
            throw new MqttProtocolError(`Invalid MQTT 5 SUBACK reason code: ${code}`);
          }
        } else if (code !== 0 && code !== 1 && code !== 2 && code !== 0x80) {
          throw new MqttProtocolError('Invalid MQTT SUBACK return code.');
        }
        returnCodes.push(code);
      }
      if (returnCodes.length === 0) {
        throw new MqttProtocolError('MQTT SUBACK has no return codes.');
      }
      return {
        type: 'SUBACK',
        packetId,
        returnCodes,
        ...(protocolVersion === 5 ? { reasonCodes: returnCodes } : {}),
        ...(properties ? { properties } : {}),
      };
    }
    case 'UNSUBSCRIBE': {
      const packetId = reader.readUint16();
      assertPacketId(packetId);
      const properties =
        protocolVersion === 5
          ? readProperties(reader, UNSUBSCRIBE_PROPERTIES)
          : undefined;
      const topics: string[] = [];
      while (reader.remaining > 0) {
        const topic = reader.readString();
        validateMqttTopicFilter(topic);
        topics.push(topic);
      }
      if (topics.length === 0) {
        throw new MqttProtocolError('MQTT UNSUBSCRIBE has no topic filters.');
      }
      return {
        type: 'UNSUBSCRIBE',
        packetId,
        topics,
        ...(properties ? { properties } : {}),
      };
    }
    case 'PINGREQ':
    case 'PINGRESP':
      if (bodyBytes.length !== 0) {
        throw new MqttProtocolError(`MQTT ${header.typeName} must have an empty body.`);
      }
      return { type: header.typeName };
    case 'DISCONNECT': {
      if (protocolVersion === 4) {
        if (bodyBytes.length !== 0) {
          throw new MqttProtocolError('MQTT DISCONNECT must have an empty body.');
        }
        return { type: 'DISCONNECT' };
      }
      if (bodyBytes.length === 0) return { type: 'DISCONNECT' };
      const reasonCode = reader.readByte();
      const properties =
        reader.remaining > 0
          ? readProperties(reader, DISCONNECT_PROPERTIES)
          : undefined;
      if (reader.remaining !== 0) {
        throw new MqttProtocolError('MQTT DISCONNECT has trailing bytes.');
      }
      return {
        type: 'DISCONNECT',
        ...(reasonCode !== 0 ? { reasonCode } : {}),
        ...(properties ? { properties } : {}),
      };
    }
    case 'AUTH': {
      if (protocolVersion !== 5) {
        throw new MqttProtocolError('MQTT AUTH packets require MQTT 5.0.');
      }
      if (bodyBytes.length === 0) return { type: 'AUTH' };
      const reasonCode = reader.readByte();
      const properties =
        reader.remaining > 0
          ? readProperties(reader, AUTH_PROPERTIES)
          : undefined;
      if (reader.remaining !== 0) {
        throw new MqttProtocolError('MQTT AUTH has trailing bytes.');
      }
      return {
        type: 'AUTH',
        ...(reasonCode !== 0 ? { reasonCode } : {}),
        ...(properties ? { properties } : {}),
      };
    }
  }
}

export function decodeMqttPacket(
  input: Uint8Array,
  maxPacketBytes = MQTT_DEFAULT_MAX_PACKET_BYTES,
  options?: MqttCodecOptions,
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
  return decodeBody(
    header,
    input.slice(header.headerLength),
    options?.protocolVersion ?? 4,
  );
}

export class MqttStreamDecoder {
  private buffer: Uint8Array = new Uint8Array();

  constructor(
    private readonly maxPacketBytes = MQTT_DEFAULT_MAX_PACKET_BYTES,
    private readonly protocolVersion: MqttProtocolVersion = 4,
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
        decodeBody(
          header,
          packetBytes.slice(header.headerLength),
          this.protocolVersion,
        ),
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

/** MQTT 5 reason codes used by CONNACK, PUBACK/PUBREC/PUBREL/PUBCOMP, SUBACK, UNSUBACK and DISCONNECT. */
export const MQTT5_REASON_NAMES: Record<number, string> = {
  0x00: 'Success',
  0x04: 'Disconnect with Will Message',
  0x10: 'No matching subscribers',
  0x11: 'No subscription existed',
  0x18: 'Continue authentication',
  0x19: 'Re-authenticate',
  0x1c: 'Server reference',
  0x80: 'Unspecified error',
  0x81: 'Malformed Packet',
  0x82: 'Protocol Error',
  0x83: 'Implementation specific error',
  0x84: 'Unsupported Protocol Version',
  0x85: 'Client Identifier not valid',
  0x86: 'Bad User Name or Password',
  0x87: 'Not authorized',
  0x88: 'Server unavailable',
  0x89: 'Server busy',
  0x8a: 'Banned',
  0x8b: 'Server shutting down',
  0x8c: 'Bad authentication method',
  0x8d: 'Keep Alive timeout',
  0x8e: 'Session taken over',
  0x8f: 'Topic Filter invalid',
  0x90: 'Topic Name invalid',
  0x91: 'Packet Identifier in use',
  0x92: 'Packet Identifier not found',
  0x93: 'Receive Maximum exceeded',
  0x94: 'Topic Alias invalid',
  0x95: 'Packet too large',
  0x96: 'Message rate too high',
  0x97: 'Quota exceeded',
  0x98: 'Administrative action',
  0x99: 'Payload format invalid',
  0x9a: 'Retain not supported',
  0x9b: 'QoS not supported',
  0x9c: 'Use another server',
  0x9d: 'Server moved',
  0x9e: 'Shared Subscriptions not supported',
  0x9f: 'Connection rate exceeded',
  0xa0: 'Maximum connect time',
  0xa1: 'Subscription Identifiers not supported',
  0xa2: 'Wildcard Subscriptions not supported',
};

export function mqttReasonName(code: number | undefined): string {
  if (code == null) return '';
  return MQTT5_REASON_NAMES[code] ?? MQTT_CONNACK_REASONS[code] ?? `reason ${code}`;
}

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function mqttBytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const b0 = bytes[index] ?? 0;
    const b1 = bytes[index + 1];
    const b2 = bytes[index + 2];
    out += BASE64_ALPHABET[b0 >> 2];
    out += BASE64_ALPHABET[((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4)];
    out += b1 === undefined ? '=' : BASE64_ALPHABET[((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6)];
    out += b2 === undefined ? '=' : BASE64_ALPHABET[b2 & 0x3f];
  }
  return out;
}

export function mqttBase64ToBytes(value: string): Uint8Array {
  const compact = String(value ?? '').replace(/\s+/g, '');
  if (compact.length === 0) return new Uint8Array();
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.length % 4 === 1) {
    throw new MqttProtocolError('Payload is not valid base64.');
  }
  const unpadded = compact.replace(/=+$/, '');
  if (unpadded.length % 4 === 1) {
    throw new MqttProtocolError('Payload is not valid base64.');
  }
  if (compact.includes('=') && compact.length % 4 !== 0) {
    throw new MqttProtocolError('Payload is not valid base64.');
  }
  const padded = unpadded.padEnd(unpadded.length + ((4 - (unpadded.length % 4)) % 4), '=');
  const out: number[] = [];
  for (let index = 0; index < padded.length; index += 4) {
    const c0 = BASE64_ALPHABET.indexOf(padded[index]);
    const c1 = BASE64_ALPHABET.indexOf(padded[index + 1]);
    if (c0 < 0 || c1 < 0) throw new MqttProtocolError('Payload is not valid base64.');
    const c2 = padded[index + 2] === '=' ? -1 : BASE64_ALPHABET.indexOf(padded[index + 2]);
    const c3 = padded[index + 3] === '=' ? -1 : BASE64_ALPHABET.indexOf(padded[index + 3]);
    if ((c2 < 0 && c3 >= 0) || (padded[index + 2] === '=' && padded[index + 3] !== '=')) {
      throw new MqttProtocolError('Payload is not valid base64.');
    }
    out.push((c0 << 2) | (c1 >> 4));
    if (c2 >= 0) {
      out.push(((c1 & 0x0f) << 4) | (c2 >> 2));
      if (c3 >= 0) out.push(((c2 & 0x03) << 6) | c3);
    }
  }
  return new Uint8Array(out);
}

export function mqttBytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

export function mqttHexToBytes(value: string): Uint8Array {
  const compact = String(value ?? '').replace(/\s+/g, '').replace(/^0x/i, '');
  if (compact.length === 0) return new Uint8Array();
  if (!/^[0-9a-fA-F]+$/.test(compact) || compact.length % 2 !== 0) {
    throw new MqttProtocolError('Payload is not valid hex (use an even number of hex digits).');
  }
  const out = new Uint8Array(compact.length / 2);
  for (let index = 0; index < out.length; index += 1) {
    out[index] = Number.parseInt(compact.slice(index * 2, index * 2 + 2), 16);
  }
  return out;
}

/** Decode a composer/draft payload string using its declared format. */
export function decodeMqttPayloadInput(
  value: string,
  encoding: MqttPayloadEncoding = 'text',
): Uint8Array {
  if (encoding === 'base64') return mqttBase64ToBytes(value);
  if (encoding === 'hex') return mqttHexToBytes(value);
  return encodeUtf8(String(value ?? ''));
}

export function mqttPayloadIsUtf8Text(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return true;
  for (const byte of bytes) {
    if (
      (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) ||
      byte === 0x7f
    ) {
      return false;
    }
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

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
