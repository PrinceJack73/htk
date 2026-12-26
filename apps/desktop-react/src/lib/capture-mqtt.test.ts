import { describe, expect, it } from 'vitest';
import type { WebSocketFrameRow } from '@shared/contract';
import {
  isMqttExchangeProtocol,
  mqttFrameMatchesSearch,
  mqttFramePreview,
  mqttPacketInfo,
} from './capture-mqtt';

function frameWithPayload(payload: number[]): WebSocketFrameRow {
  return {
    sequence: 0,
    clientToServer: true,
    opcode: 2,
    length: payload.length,
    timestampMs: 0,
    previewBase64: Buffer.from(payload).toString('base64'),
    truncated: false,
    payloadBlobId: '',
    payloadTruncated: false,
    payloadSize: payload.length,
    messageFirstSequence: 0,
    messageBytes: payload.length,
    reassembled: false,
    payloadHexTruncated: false,
    injected: false,
  };
}

describe('MQTT captured packet summaries', () => {
  it('summarizes CONNECT, CONNACK, PUBLISH and AUTH packets safely', () => {
    const connect = [
      0x10,
      0x10,
      0x00,
      0x04,
      0x4d,
      0x51,
      0x54,
      0x54,
      0x05,
      0x02,
      0x00,
      0x3c,
      0x00,
      0x00,
    ];
    expect(mqttPacketInfo(new Uint8Array(connect))).toMatchObject({
      packetType: 1,
      typeName: 'CONNECT',
    });
    expect(mqttPacketInfo(new Uint8Array(connect)).label).toMatch(/MQTT level 5/);

    expect(mqttPacketInfo(new Uint8Array([0x20, 0x03, 0x00, 0x8c, 0x00]))).toMatchObject({
      typeName: 'CONNACK',
      label: expect.stringMatching(/Bad authentication method \(140\)/),
    });

    const publish = frameWithPayload([
      0x32,
      0x0b,
      0x00,
      0x03,
      0x61,
      0x2f,
      0x62,
      0x00,
      0x07,
      0x68,
      0x69,
    ]);
    expect(mqttFramePreview(publish)).toMatch(/PUBLISH · a\/b · QoS 1 · id 7/);
    expect(mqttFrameMatchesSearch(publish, 'qos 1')).toBe(true);
    expect(mqttFrameMatchesSearch(publish, '61 2f 62')).toBe(true);

    expect(
      mqttPacketInfo(new Uint8Array([0xf0, 0x03, 0x18, 0x01, 0x00])).label,
    ).toMatch(/AUTH · Continue authentication \(24\)/);
    expect(mqttFramePreview(frameWithPayload([]))).toContain('MQTT');
    expect(mqttFramePreview(frameWithPayload([0x00]))).toMatch(/TYPE 0/);
  });

  it('recognizes MQTT exchange protocols', () => {
    expect(isMqttExchangeProtocol('mqtt')).toBe(true);
    expect(isMqttExchangeProtocol('MQTTS')).toBe(true);
    expect(isMqttExchangeProtocol('http/1.1')).toBe(false);
  });
});
