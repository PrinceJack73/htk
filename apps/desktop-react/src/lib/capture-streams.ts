/**
 * Pure helpers for the WebSocket Frames tab and SSE Events tab.
 */
import type { SseEventRow, WebSocketFrameRow } from '@shared/contract';
import { decodeBase64 } from './format';

// ---------------------------------------------------------------------------
// WebSocket frames
// ---------------------------------------------------------------------------

export function frameDirectionLabel(frame: WebSocketFrameRow): string {
  return frame.clientToServer ? 'Client→Server' : 'Server→Client';
}

export function frameOpcodeLabel(opcode: number): string {
  switch (opcode) {
    case 0:
      return 'cont';
    case 1:
      return 'text';
    case 2:
      return 'binary';
    case 8:
      return 'close';
    case 9:
      return 'ping';
    case 10:
      return 'pong';
    default:
      return `0x${opcode.toString(16)}`;
  }
}

export function frameOpcodeLongLabel(opcode: number): string {
  switch (opcode) {
    case 0:
      return 'Continuation';
    case 1:
      return 'Text';
    case 2:
      return 'Binary';
    case 8:
      return 'Close';
    case 9:
      return 'Ping';
    case 10:
      return 'Pong';
    default:
      return `0x${opcode.toString(16)}`;
  }
}

export function frameSizeBytes(frame: WebSocketFrameRow): number {
  return frame.payloadSize > 0 ? frame.payloadSize : frame.length;
}

export function frameSizeLabel(frame: WebSocketFrameRow): string {
  return `${frameSizeBytes(frame)} B`;
}

/** One-line preview: hex for binary, sanitised UTF-8 for everything else. */
export function framePreview(frame: WebSocketFrameRow): string {
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64(frame.previewBase64);
  } catch {
    bytes = new Uint8Array();
  }
  if (frame.opcode === 2) {
    return Array.from(bytes)
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join(' ');
  }
  const text = new TextDecoder('utf-8', { fatal: false })
    .decode(bytes)
    .replace(/[\x00-\x1F\x7F]/g, '·');
  return frame.truncated ? `${text}…` : text;
}

export function frameMatchesSearch(frame: WebSocketFrameRow, query: string | null | undefined): boolean {
  const needle = (query ?? '').trim().toLowerCase();
  if (!needle) return true;
  return framePreview(frame).toLowerCase().includes(needle);
}

export type FrameDirectionFilter = 'all' | 'clientToServer' | 'serverToClient';
export type FrameKindFilter = 'all' | 'text' | 'binary' | 'control';

export function frameMatchesDirection(frame: WebSocketFrameRow, filter: FrameDirectionFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'clientToServer') return frame.clientToServer;
  return !frame.clientToServer;
}

export function frameMatchesKind(frame: WebSocketFrameRow, filter: FrameKindFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'text':
      return frame.opcode === 1;
    case 'binary':
      return frame.opcode === 2;
    case 'control':
      return frame.opcode === 0 || frame.opcode === 8 || frame.opcode === 9 || frame.opcode === 10;
  }
}

export const MAX_CONTROL_PAYLOAD_BYTES = 125;
export const MAX_COMPOSER_FRAGMENTS = 256;

// ---------------------------------------------------------------------------
// Base64 payloads
// ---------------------------------------------------------------------------

export function bytesToBase64Local(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function decodeBase64Payload(raw: string): { bytes: Uint8Array | null; error?: string } {
  const compact = raw.replace(/\s+/g, '');
  if (!compact) return { bytes: new Uint8Array() };
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    return { bytes: null, error: 'Invalid base64 payload' };
  }
  const striped = compact.replace(/=+$/, '');
  if (striped.length % 4 === 1) {
    return { bytes: null, error: 'Invalid base64 payload' };
  }
  const padded = striped.padEnd(striped.length + ((4 - (striped.length % 4)) % 4), '=');
  try {
    return { bytes: decodeBase64Local(padded) };
  } catch {
    return { bytes: null, error: 'Invalid base64 payload' };
  }
}

function decodeBase64Local(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export interface WsFrameSpecOut {
  opcode: number;
  payloadBase64: string;
  fin: boolean;
}

/**
 * Split a payload into count frames carrying exactly one message: first keeps
 * the opcode, the rest are continuations and only the last sets FIN.
 */
export function splitMessage(options: {
  opcode: number;
  payload: Uint8Array;
  count: number;
}): WsFrameSpecOut[] {
  const total = options.count < 1 ? 1 : options.count;
  const frames: WsFrameSpecOut[] = [];
  let offset = 0;
  for (let index = 0; index < total; index += 1) {
    const remaining = options.payload.length - offset;
    const left = total - index;
    const size = remaining <= 0 ? 0 : Math.ceil(remaining / left);
    const end = size === 0 ? offset : Math.min(options.payload.length, offset + size);
    frames.push({
      opcode: index === 0 ? options.opcode : 0,
      payloadBase64: bytesToBase64Local(options.payload.subarray(offset, end)),
      fin: index === total - 1,
    });
    offset = end;
  }
  return frames;
}

// ---------------------------------------------------------------------------
// Server-Sent Events
// ---------------------------------------------------------------------------

export function sseEventName(event: SseEventRow): string {
  return event.event || 'message';
}

export function sseIsLive(event: SseEventRow): boolean {
  return Boolean(event.dataBase64);
}

export function sseInlineBase64(event: SseEventRow): string {
  if (event.dataBase64) return event.dataBase64;
  return event.dataPreviewBase64 || '';
}

export function ssePreview(event: SseEventRow, maxLength = 160): string {
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64(sseInlineBase64(event));
  } catch {
    bytes = new Uint8Array();
  }
  let text = new TextDecoder('utf-8', { fatal: false })
    .decode(bytes)
    .replace(/[\x00-\x1F\x7F]/g, '·');
  if (text.length > maxLength) text = `${text.slice(0, maxLength)}…`;
  else if (event.truncated) text = `${text}…`;
  return text;
}

export function sseSizeBytes(event: SseEventRow): number {
  return event.dataSize > 0 ? event.dataSize : event.dataBytes;
}

export function sseSizeLabel(event: SseEventRow): string {
  return `${sseSizeBytes(event)} B`;
}

export function sseMatchesSearch(event: SseEventRow, query: string | null | undefined): boolean {
  const needle = (query ?? '').trim().toLowerCase();
  if (!needle) return true;
  return (
    ssePreview(event, 10000).toLowerCase().includes(needle) ||
    sseEventName(event).toLowerCase().includes(needle) ||
    event.id.toLowerCase().includes(needle)
  );
}

/** Merge stored events with live ones by sequence, keeping stored objects. */
export function mergeSseEvents(stored: SseEventRow[], live: SseEventRow[]): SseEventRow[] {
  if (live.length === 0) return [...stored].sort((a, b) => a.sequence - b.sequence);
  const bySequence = new Map<number, SseEventRow>();
  for (const event of stored) bySequence.set(event.sequence, event);
  for (const event of live) {
    if (!bySequence.has(event.sequence)) bySequence.set(event.sequence, event);
  }
  return Array.from(bySequence.values()).sort((a, b) => a.sequence - b.sequence);
}

export function filterSseEvents(
  events: SseEventRow[],
  options: { query?: string; eventName?: string } = {},
): SseEventRow[] {
  const query = options.query ?? '';
  const name = options.eventName ?? '';
  return events.filter((event) => {
    if (name && sseEventName(event) !== name) return false;
    return sseMatchesSearch(event, query);
  });
}
