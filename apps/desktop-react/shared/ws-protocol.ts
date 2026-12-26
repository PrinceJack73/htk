/**
 * Pure RFC 6455 frame helpers shared by the Electron WebSocket transport and
 * unit tests. Keep this file free of Node/Electron imports so both tsconfigs
 * can compile it.
 */

export const WS_OPCODE_CONTINUATION = 0x0;
export const WS_OPCODE_TEXT = 0x1;
export const WS_OPCODE_BINARY = 0x2;
export const WS_OPCODE_CLOSE = 0x8;
export const WS_OPCODE_PING = 0x9;
export const WS_OPCODE_PONG = 0xa;

export const WS_MAX_CONTROL_PAYLOAD_BYTES = 125;
export const WS_DEFAULT_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

export interface RawWsFrame {
  fin: boolean;
  opcode: number;
  masked: boolean;
  payload: Uint8Array;
}

export interface EncodeWsFrameOptions {
  fin?: boolean;
  opcode: number;
  payload: Uint8Array;
  /** Four-byte masking key. Required for client-to-server frames. */
  mask?: Uint8Array | null;
}

export interface DecodeWsFramesResult {
  frames: RawWsFrame[];
  remainder: Uint8Array;
}

export interface AssembledWsMessage {
  /** Data opcode (1 text / 2 binary) or control opcode (8/9/10). */
  opcode: number;
  payload: Uint8Array;
  /** True when the message arrived as more than one data fragment. */
  fragmented: boolean;
}

export function encodeWsFrame(options: EncodeWsFrameOptions): Uint8Array {
  const fin = options.fin !== false;
  const opcode = options.opcode & 0x0f;
  if (opcode > 0x0f) throw new Error(`Invalid WebSocket opcode: ${options.opcode}`);
  const payload = options.payload;
  const mask = options.mask ?? null;
  if (mask && mask.length !== 4) {
    throw new Error('WebSocket masking key must be 4 bytes');
  }

  let headerLength = 2;
  let lengthCode: number;
  if (payload.length < 126) {
    lengthCode = payload.length;
  } else if (payload.length <= 0xffff) {
    lengthCode = 126;
    headerLength += 2;
  } else {
    lengthCode = 127;
    headerLength += 8;
  }
  if (mask) headerLength += 4;

  const out = new Uint8Array(headerLength + payload.length);
  out[0] = (fin ? 0x80 : 0) | opcode;
  out[1] = (mask ? 0x80 : 0) | lengthCode;
  let offset = 2;
  if (lengthCode === 126) {
    out[offset++] = (payload.length >>> 8) & 0xff;
    out[offset++] = payload.length & 0xff;
  } else if (lengthCode === 127) {
    const length = BigInt(payload.length);
    for (let shift = 56; shift >= 0; shift -= 8) {
      out[offset++] = Number((length >> BigInt(shift)) & 0xffn);
    }
  }
  if (mask) {
    out.set(mask, offset);
    offset += 4;
  }
  for (let index = 0; index < payload.length; index += 1) {
    out[offset + index] = mask
      ? payload[index] ^ mask[index % 4]
      : payload[index];
  }
  return out;
}

export function decodeWsFrames(input: Uint8Array): DecodeWsFramesResult {
  const frames: RawWsFrame[] = [];
  let offset = 0;
  while (offset + 2 <= input.length) {
    const b0 = input[offset];
    const b1 = input[offset + 1];
    if ((b0 & 0x70) !== 0) {
      throw new Error('WebSocket frame has non-zero reserved bits');
    }
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    const lengthCode = b1 & 0x7f;
    let cursor = offset + 2;
    let payloadLength = lengthCode;
    if (lengthCode === 126) {
      if (cursor + 2 > input.length) break;
      payloadLength = (input[cursor] << 8) | input[cursor + 1];
      cursor += 2;
    } else if (lengthCode === 127) {
      if (cursor + 8 > input.length) break;
      let length = 0n;
      for (let index = 0; index < 8; index += 1) {
        length = (length << 8n) | BigInt(input[cursor + index]);
      }
      cursor += 8;
      if (length > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error('WebSocket frame payload is too large');
      }
      payloadLength = Number(length);
    }
    let maskKey: Uint8Array | null = null;
    if (masked) {
      if (cursor + 4 > input.length) break;
      maskKey = input.slice(cursor, cursor + 4);
      cursor += 4;
    }
    if (cursor + payloadLength > input.length) break;
    let payload = input.slice(cursor, cursor + payloadLength);
    if (maskKey) {
      const unmasked = new Uint8Array(payload.length);
      for (let index = 0; index < payload.length; index += 1) {
        unmasked[index] = payload[index] ^ maskKey[index % 4];
      }
      payload = unmasked;
    }
    frames.push({ fin, opcode, masked, payload });
    offset = cursor + payloadLength;
  }
  return { frames, remainder: input.slice(offset) };
}

export function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * Reassemble fragmented text/binary messages while passing control frames
 * through immediately. Throws on protocol violations.
 */
export class WsMessageAssembler {
  private fragments: {
    opcode: number;
    chunks: Uint8Array[];
    size: number;
  } | null = null;
  private readonly maxMessageBytes: number;

  constructor(maxMessageBytes = WS_DEFAULT_MAX_MESSAGE_BYTES) {
    this.maxMessageBytes = maxMessageBytes;
  }

  push(frame: RawWsFrame): AssembledWsMessage[] {
    const { opcode, fin, payload } = frame;
    if (opcode >= 0x8) {
      if (!fin) throw new Error('WebSocket control frames must not be fragmented');
      if (payload.length > WS_MAX_CONTROL_PAYLOAD_BYTES) {
        throw new Error('WebSocket control frame payload exceeds 125 bytes');
      }
      if (opcode !== WS_OPCODE_CLOSE && opcode !== WS_OPCODE_PING && opcode !== WS_OPCODE_PONG) {
        throw new Error(`Unsupported WebSocket control opcode: ${opcode}`);
      }
      return [{ opcode, payload, fragmented: false }];
    }
    if (opcode === WS_OPCODE_TEXT || opcode === WS_OPCODE_BINARY) {
      if (this.fragments) {
        throw new Error('Received a new data frame before the fragmented message finished');
      }
      if (fin) {
        if (payload.length > this.maxMessageBytes) {
          throw new Error('WebSocket message exceeds the configured size limit');
        }
        return [{ opcode, payload, fragmented: false }];
      }
      this.fragments = {
        opcode,
        chunks: [payload],
        size: payload.length,
      };
      return [];
    }
    if (opcode === WS_OPCODE_CONTINUATION) {
      if (!this.fragments) {
        throw new Error('Received a continuation frame without a starting message');
      }
      this.fragments.chunks.push(payload);
      this.fragments.size += payload.length;
      if (this.fragments.size > this.maxMessageBytes) {
        throw new Error('WebSocket message exceeds the configured size limit');
      }
      if (!fin) return [];
      const complete = this.fragments;
      this.fragments = null;
      return [
        {
          opcode: complete.opcode,
          payload: concatBytes(...complete.chunks),
          fragmented: true,
        },
      ];
    }
    throw new Error(`Unsupported WebSocket data opcode: ${opcode}`);
  }
}

export function parseWsClosePayload(payload: Uint8Array): {
  code: number;
  reason: string;
} {
  if (payload.length < 2) {
    return { code: 1005, reason: '' };
  }
  const code = (payload[0] << 8) | payload[1];
  const reason = new TextDecoder('utf-8', { fatal: false }).decode(payload.slice(2));
  return { code, reason };
}

export function buildWsClosePayload(code = 1000, reason = ''): Uint8Array {
  const reasonBytes = new TextEncoder().encode(reason).slice(0, 123);
  const out = new Uint8Array(2 + reasonBytes.length);
  out[0] = (code >>> 8) & 0xff;
  out[1] = code & 0xff;
  out.set(reasonBytes, 2);
  return out;
}
