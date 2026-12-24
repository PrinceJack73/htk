import { describe, expect, it } from 'vitest';
import type { SseEventRow, WebSocketFrameRow } from '@shared/contract';
import {
  bytesToBase64Local,
  decodeBase64Payload,
  filterSseEvents,
  frameMatchesDirection,
  frameMatchesKind,
  frameMatchesSearch,
  frameOpcodeLabel,
  framePreview,
  mergeSseEvents,
  sseEventName,
  sseIsLive,
  ssePreview,
  sseSizeBytes,
  splitMessage,
} from './capture-streams';

function frame(overrides: Partial<WebSocketFrameRow>): WebSocketFrameRow {
  return {
    sequence: 1,
    clientToServer: true,
    opcode: 1,
    length: 5,
    timestampMs: 1000,
    previewBase64: bytesToBase64Local(new TextEncoder().encode('hello')),
    truncated: false,
    payloadBlobId: 'blob-1',
    payloadTruncated: false,
    payloadSize: 5,
    messageFirstSequence: 1,
    messageBytes: 5,
    reassembled: false,
    payloadHexTruncated: false,
    injected: false,
    ...overrides,
  };
}

function sse(overrides: Partial<SseEventRow>): SseEventRow {
  return {
    exchangeId: 'e1',
    sequence: 1,
    event: 'message',
    id: '',
    dataPreviewBase64: bytesToBase64Local(new TextEncoder().encode('{"a":1}')),
    dataBlobId: '',
    dataSize: 7,
    dataBytes: 7,
    truncated: false,
    timestampMs: 1000,
    dataBase64: '',
    ...overrides,
  };
}

describe('frame helpers', () => {
  it('labels and previews frames', () => {
    expect(frameOpcodeLabel(1)).toBe('text');
    expect(frameOpcodeLabel(9)).toBe('ping');
    expect(frameOpcodeLabel(15)).toBe('0xf');
    expect(framePreview(frame({}))).toBe('hello');
    expect(framePreview(frame({ truncated: true }))).toBe('hello…');
    const binary = frame({
      opcode: 2,
      previewBase64: bytesToBase64Local(new Uint8Array([0, 0xff])),
    });
    expect(framePreview(binary)).toBe('00 ff');
    expect(frameMatchesSearch(frame({}), 'ELL')).toBe(true);
    expect(frameMatchesSearch(frame({}), 'nope')).toBe(false);
    expect(frameMatchesDirection(frame({ clientToServer: false }), 'serverToClient')).toBe(true);
    expect(frameMatchesKind(frame({ opcode: 8 }), 'control')).toBe(true);
    expect(frameMatchesKind(frame({ opcode: 1 }), 'text')).toBe(true);
  });

  it('validates and splits base64 payloads into fragments', () => {
    expect(decodeBase64Payload('aGVsbG8=').bytes).toEqual(new TextEncoder().encode('hello'));
    expect(decodeBase64Payload(' aGVs bG8 ').bytes).toEqual(new TextEncoder().encode('hello'));
    expect(decodeBase64Payload('bad!').error).toBeTruthy();
    expect(decodeBase64Payload('abcde').error).toBeTruthy();

    const parts = splitMessage({
      opcode: 1,
      payload: new TextEncoder().encode('abcdef'),
      count: 3,
    });
    expect(parts).toEqual([
      { opcode: 1, payloadBase64: bytesToBase64Local(new TextEncoder().encode('ab')), fin: false },
      { opcode: 0, payloadBase64: bytesToBase64Local(new TextEncoder().encode('cd')), fin: false },
      { opcode: 0, payloadBase64: bytesToBase64Local(new TextEncoder().encode('ef')), fin: true },
    ]);
  });
});

describe('SSE helpers', () => {
  it('previews, labels and detects live events', () => {
    const stored = sse({});
    expect(sseEventName(sse({ event: '' }))).toBe('message');
    expect(sseEventName(stored)).toBe('message');
    expect(sseIsLive(stored)).toBe(false);
    expect(ssePreview(stored)).toBe('{"a":1}');
    expect(sseSizeBytes(stored)).toBe(7);
    const live = sse({
      dataBase64: bytesToBase64Local(new TextEncoder().encode('live data')),
      dataPreviewBase64: '',
    });
    expect(sseIsLive(live)).toBe(true);
    expect(ssePreview(live)).toBe('live data');
  });

  it('merges stored and live events by sequence and filters', () => {
    const stored = [sse({ sequence: 1, event: 'open' }), sse({ sequence: 3, id: 'c' })];
    const live = [sse({ sequence: 2, event: 'ping', dataBase64: 'ZGF0YQ==' }), sse({ sequence: 3, dataBase64: 'ZHVw' })];
    const merged = mergeSseEvents(stored, live);
    expect(merged.map((event) => event.sequence)).toEqual([1, 2, 3]);
    expect(merged[2].dataBase64).toBe('');
    expect(filterSseEvents(merged, { query: 'data' }).map((e) => e.sequence)).toEqual([2]);
    expect(filterSseEvents(merged, { eventName: 'open' }).map((e) => e.sequence)).toEqual([1]);
    expect(filterSseEvents(merged, { query: 'c' }).map((e) => e.sequence)).toEqual([3]);
  });
});
