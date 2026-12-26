/**
 * Lightweight MQTT packet summaries for captured raw MQTT tunnel frames.
 *
 * Raw MQTT frames store the complete bounded MQTT packet in their payload
 * (opcode 2 in the shared frame store). These helpers decode just enough of
 * the fixed/variable header for the Frames tab and never throw on truncated
 * previews or binary payloads.
 */
import type { WebSocketFrameRow } from '@shared/contract';
import { mqttReasonName } from '@shared/mqtt-protocol';
import { decodeBase64 } from './format';

export interface MqttFrameInfo {
  packetType: number;
  typeName: string;
  detail: string;
  label: string;
}

const MQTT_PACKET_NAMES: Record<number, string> = {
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

export function mqttPacketTypeName(packetType: number): string {
  return MQTT_PACKET_NAMES[packetType] ?? `TYPE ${packetType}`;
}

export function isMqttExchangeProtocol(protocol: string | undefined): boolean {
  const value = (protocol ?? '').toLowerCase();
  return value === 'mqtt' || value === 'mqtts' || value.startsWith('mqtt-');
}

export function mqttFrameDirectionLabel(clientToServer: boolean): string {
  return clientToServer ? 'Client→Broker' : 'Broker→Client';
}

function readRemainingLength(
  bytes: Uint8Array,
  start: number,
): { length: number; bodyStart: number } | null {
  let value = 0;
  let multiplier = 1;
  let cursor = start;
  for (let digits = 0; digits < 4; digits += 1) {
    if (cursor >= bytes.length) return null;
    const byte = bytes[cursor];
    cursor += 1;
    value += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) return { length: value, bodyStart: cursor };
    multiplier *= 128;
  }
  return null;
}

function readUint16(bytes: Uint8Array, offset: number): number | null {
  if (offset + 2 > bytes.length) return null;
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readUtf8String(
  bytes: Uint8Array,
  offset: number,
): { value: string; next: number } | null {
  const length = readUint16(bytes, offset);
  if (length == null) return null;
  const start = offset + 2;
  if (start + length > bytes.length) return null;
  try {
    const value = new TextDecoder('utf-8', { fatal: false }).decode(
      bytes.subarray(start, start + length),
    );
    return { value, next: start + length };
  } catch {
    return null;
  }
}

export function decodeMqttFrameBytes(
  frame: Pick<WebSocketFrameRow, 'previewBase64'>,
  payloadBytes?: Uint8Array | null,
): Uint8Array {
  if (payloadBytes && payloadBytes.length > 0) return payloadBytes;
  try {
    return decodeBase64(frame.previewBase64);
  } catch {
    return new Uint8Array();
  }
}

export function mqttPacketInfo(bytes: Uint8Array): MqttFrameInfo {
  if (bytes.length === 0) {
    return { packetType: 0, typeName: 'MQTT', detail: '(empty)', label: 'MQTT (empty)' };
  }
  const first = bytes[0];
  const packetType = first >> 4;
  const flags = first & 0x0f;
  const typeName = mqttPacketTypeName(packetType);
  const remaining = readRemainingLength(bytes, 1);
  const bodyStart = remaining?.bodyStart ?? bytes.length;
  const detailParts: string[] = [];
  const totalLength = remaining
    ? remaining.bodyStart + remaining.length
    : bytes.length;
  switch (packetType) {
    case 1: {
      const protocol = readUtf8String(bytes, bodyStart);
      if (protocol && protocol.next < bytes.length) {
        const level = bytes[protocol.next];
        detailParts.push(`${protocol.value} level ${level}`);
      }
      break;
    }
    case 2: {
      if (bodyStart + 2 <= bytes.length) {
        const ackFlags = bytes[bodyStart];
        const code = bytes[bodyStart + 1];
        detailParts.push(ackFlags & 1 ? 'session present' : 'no session');
        detailParts.push(`${mqttReasonName(code)} (${code})`);
      }
      break;
    }
    case 3: {
      const qos = (flags >> 1) & 0x03;
      const dup = (flags & 0x08) !== 0;
      const retain = (flags & 0x01) !== 0;
      const topic = readUtf8String(bytes, bodyStart);
      let cursor = topic?.next ?? bodyStart;
      detailParts.push(topic ? topic.value || '(empty topic alias)' : '(truncated topic)');
      detailParts.push(`QoS ${qos}`);
      if (retain) detailParts.push('retain');
      if (dup) detailParts.push('DUP');
      if (qos > 0) {
        const packetId = readUint16(bytes, cursor);
        if (packetId != null) {
          detailParts.push(`id ${packetId}`);
          cursor += 2;
        }
      }
      detailParts.push(`${totalLength} B`);
      break;
    }
    case 4:
    case 5:
    case 6:
    case 7:
    case 8:
    case 9:
    case 10:
    case 11: {
      const packetId = readUint16(bytes, bodyStart);
      if (packetId != null) detailParts.push(`id ${packetId}`);
      if ([4, 5, 6, 7].includes(packetType) && bodyStart + 3 <= bytes.length) {
        const code = bytes[bodyStart + 2];
        if (code !== 0) detailParts.push(`${mqttReasonName(code)} (${code})`);
      }
      detailParts.push(`${totalLength} B`);
      break;
    }
    case 12:
    case 13:
      break;
    case 14:
    case 15: {
      if (bodyStart < bytes.length) {
        const code = bytes[bodyStart];
        detailParts.push(`${mqttReasonName(code)} (${code})`);
      } else if (packetType === 14) {
        detailParts.push('Normal disconnection');
      }
      break;
    }
    default:
      detailParts.push(`${totalLength} B`);
      break;
  }
  const detail = detailParts.join(' · ');
  return {
    packetType,
    typeName,
    detail,
    label: detail ? `${typeName} · ${detail}` : typeName,
  };
}

export function mqttFrameInfo(
  frame: Pick<WebSocketFrameRow, 'previewBase64'>,
  payloadBytes?: Uint8Array | null,
): MqttFrameInfo {
  return mqttPacketInfo(decodeMqttFrameBytes(frame, payloadBytes));
}

export function mqttFramePreview(frame: WebSocketFrameRow): string {
  const info = mqttFrameInfo(frame);
  return frame.truncated ? `${info.label} …` : info.label;
}

export function mqttFrameMatchesSearch(
  frame: WebSocketFrameRow,
  query: string | null | undefined,
): boolean {
  const needle = (query ?? '').trim().toLowerCase();
  if (!needle) return true;
  const text = mqttFramePreview(frame).toLowerCase();
  if (text.includes(needle)) return true;
  try {
    const bytes = decodeBase64(frame.previewBase64);
    return Array.from(bytes)
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join(' ')
      .includes(needle);
  } catch {
    return false;
  }
}
