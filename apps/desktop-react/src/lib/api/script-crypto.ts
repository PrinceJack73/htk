/**
 * Small pure-JavaScript hash primitives for the API script sandbox.
 *
 * Requestly exposes a synchronous `require('crypto')` and `crypto-js` surface.
 * Web Crypto is asynchronous, so synchronous hashing is implemented here in
 * plain JS. This keeps the same behaviour in the browser Web Worker and the
 * Node worker_threads fallback without exposing Node's native `crypto`.
 */

export type ScriptHashAlgorithm = 'md5' | 'sha1' | 'sha256' | 'sha512';

const UINT32 = 0x100000000;

function u32(value: number): number {
  return value >>> 0;
}

function rotl32(value: number, bits: number): number {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}

function rotr32(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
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

export function normalizeHashAlgorithm(raw: unknown): ScriptHashAlgorithm {
  const text = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]/g, '');
  switch (text) {
    case 'md5':
      return 'md5';
    case 'sha1':
      return 'sha1';
    case 'sha256':
      return 'sha256';
    case 'sha512':
      return 'sha512';
    default:
      throw new Error(
        `Hash algorithm "${String(raw)}" is not supported in the API script sandbox (supported: md5, sha1, sha256, sha512).`,
      );
  }
}

// ---------------------------------------------------------------------------
// MD5
// ---------------------------------------------------------------------------

const MD5_SHIFTS = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4,
  11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6,
  10, 15, 21,
];
const MD5_K = Array.from({ length: 64 }, (_, index) =>
  Math.floor(Math.abs(Math.sin(index + 1)) * UINT32) >>> 0,
);

function md5Bytes(input: Uint8Array): Uint8Array {
  const bitLength = input.length * 8;
  const paddedLength = (((input.length + 8) >> 6) + 1) << 6;
  const padded = new Uint8Array(paddedLength);
  padded.set(input);
  padded[input.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, bitLength >>> 0, true);
  view.setUint32(paddedLength - 4, Math.floor(bitLength / UINT32) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const words = new Uint32Array(16);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) words[i] = view.getUint32(offset + i * 4, true);
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const sum = (a + f + MD5_K[i] + words[g]) >>> 0;
      const next = (b + rotl32(sum, MD5_SHIFTS[i])) >>> 0;
      a = d;
      d = c;
      c = b;
      b = next;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }
  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);
  return out;
}

// ---------------------------------------------------------------------------
// SHA-1
// ---------------------------------------------------------------------------

function sha1Bytes(input: Uint8Array): Uint8Array {
  const bitLength = input.length * 8;
  const paddedLength = (((input.length + 8) >> 6) + 1) << 6;
  const padded = new Uint8Array(paddedLength);
  padded.set(input);
  padded[input.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / UINT32) >>> 0, false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const words = new Uint32Array(80);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) words[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 80; i++) {
      words[i] = rotl32(
        words[i - 3] ^ words[i - 8] ^ words[i - 14] ^ words[i - 16],
        1,
      );
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let i = 0; i < 80; i++) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = (rotl32(a, 5) + f + e + k + words[i]) >>> 0;
      e = d;
      d = c;
      c = rotl32(b, 30);
      b = a;
      a = temp;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }
  const out = new Uint8Array(20);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  return out;
}

// ---------------------------------------------------------------------------
// SHA-256
// ---------------------------------------------------------------------------

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function sha256Bytes(input: Uint8Array): Uint8Array {
  const bitLength = input.length * 8;
  const paddedLength = (((input.length + 8) >> 6) + 1) << 6;
  const padded = new Uint8Array(paddedLength);
  padded.set(input);
  padded[input.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / UINT32) >>> 0, false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const words = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) words[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr32(words[i - 15], 7) ^ rotr32(words[i - 15], 18) ^ (words[i - 15] >>> 3);
      const s1 = rotr32(words[i - 2], 17) ^ rotr32(words[i - 2], 19) ^ (words[i - 2] >>> 10);
      words[i] = (words[i - 16] + s0 + words[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + words[i]) >>> 0;
      const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  const values = [h0, h1, h2, h3, h4, h5, h6, h7];
  for (let i = 0; i < 8; i++) outView.setUint32(i * 4, values[i], false);
  return out;
}

// ---------------------------------------------------------------------------
// SHA-512 (BigInt implementation, constants derived from prime roots)
// ---------------------------------------------------------------------------

const MASK64 = (1n << 64n) - 1n;

function integerRoot(value: bigint, degree: number): bigint {
  if (value < 2n) return value;
  let x = 1n << BigInt(Math.ceil(value.toString(2).length / degree) + 1);
  const k = BigInt(degree);
  while (true) {
    const divisor = x ** (k - 1n);
    const y = ((k - 1n) * x + value / divisor) / k;
    if (y >= x) break;
    x = y;
  }
  while ((x + 1n) ** k <= value) x += 1n;
  while (x ** k > value) x -= 1n;
  return x;
}

function firstPrimes(count: number): bigint[] {
  const primes: bigint[] = [];
  let candidate = 2;
  while (primes.length < count) {
    let prime = true;
    for (let divisor = 2; divisor * divisor <= candidate; divisor++) {
      if (candidate % divisor === 0) {
        prime = false;
        break;
      }
    }
    if (prime) primes.push(BigInt(candidate));
    candidate++;
  }
  return primes;
}

let sha512Constants: { h: bigint[]; k: bigint[] } | null = null;

function getSha512Constants(): { h: bigint[]; k: bigint[] } {
  if (sha512Constants) return sha512Constants;
  const primes = firstPrimes(80);
  const h = primes.slice(0, 8).map((p) => integerRoot(p << 128n, 2) & MASK64);
  const k = primes.map((p) => integerRoot(p << 192n, 3) & MASK64);
  sha512Constants = { h, k };
  return sha512Constants;
}

function rotr64(value: bigint, bits: bigint): bigint {
  return ((value >> bits) | (value << (64n - bits))) & MASK64;
}

function sha512Bytes(input: Uint8Array): Uint8Array {
  const { h: initialH, k } = getSha512Constants();
  const bitLength = BigInt(input.length) * 8n;
  const paddedLength = Math.ceil((input.length + 17) / 128) * 128;
  const padded = new Uint8Array(paddedLength);
  padded.set(input);
  padded[input.length] = 0x80;
  let length = bitLength;
  for (let i = 0; i < 16; i++) {
    padded[paddedLength - 1 - i] = Number(length & 0xffn);
    length >>= 8n;
  }

  const state = [...initialH];
  const words = new Array<bigint>(80).fill(0n);
  for (let offset = 0; offset < paddedLength; offset += 128) {
    for (let i = 0; i < 16; i++) {
      let word = 0n;
      for (let byte = 0; byte < 8; byte++) {
        word = (word << 8n) | BigInt(padded[offset + i * 8 + byte]);
      }
      words[i] = word;
    }
    for (let i = 16; i < 80; i++) {
      const w15 = words[i - 15];
      const w2 = words[i - 2];
      const s0 = rotr64(w15, 1n) ^ rotr64(w15, 8n) ^ (w15 >> 7n);
      const s1 = rotr64(w2, 19n) ^ rotr64(w2, 61n) ^ (w2 >> 6n);
      words[i] = (words[i - 16] + s0 + words[i - 7] + s1) & MASK64;
    }
    let a = state[0];
    let b = state[1];
    let c = state[2];
    let d = state[3];
    let e = state[4];
    let f = state[5];
    let g = state[6];
    let h = state[7];
    for (let i = 0; i < 80; i++) {
      const S1 = rotr64(e, 14n) ^ rotr64(e, 18n) ^ rotr64(e, 41n);
      const ch = (e & f) ^ (~e & MASK64 & g);
      const temp1 = (h + S1 + ch + k[i] + words[i]) & MASK64;
      const S0 = rotr64(a, 28n) ^ rotr64(a, 34n) ^ rotr64(a, 39n);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) & MASK64;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) & MASK64;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) & MASK64;
    }
    state[0] = (state[0] + a) & MASK64;
    state[1] = (state[1] + b) & MASK64;
    state[2] = (state[2] + c) & MASK64;
    state[3] = (state[3] + d) & MASK64;
    state[4] = (state[4] + e) & MASK64;
    state[5] = (state[5] + f) & MASK64;
    state[6] = (state[6] + g) & MASK64;
    state[7] = (state[7] + h) & MASK64;
  }
  const out = new Uint8Array(64);
  for (let i = 0; i < 8; i++) {
    let word = state[i];
    for (let byte = 7; byte >= 0; byte--) {
      out[i * 8 + byte] = Number(word & 0xffn);
      word >>= 8n;
    }
  }
  return out;
}

export function hashBytes(algorithm: ScriptHashAlgorithm, data: Uint8Array): Uint8Array {
  switch (algorithm) {
    case 'md5':
      return md5Bytes(data);
    case 'sha1':
      return sha1Bytes(data);
    case 'sha256':
      return sha256Bytes(data);
    case 'sha512':
      return sha512Bytes(data);
  }
}

export function hashBlockSize(algorithm: ScriptHashAlgorithm): number {
  return algorithm === 'sha512' ? 128 : 64;
}

export function hashOutputLength(algorithm: ScriptHashAlgorithm): number {
  switch (algorithm) {
    case 'md5':
      return 16;
    case 'sha1':
      return 20;
    case 'sha256':
      return 32;
    case 'sha512':
      return 64;
  }
}

export function hmacBytes(
  algorithm: ScriptHashAlgorithm,
  key: Uint8Array,
  data: Uint8Array,
): Uint8Array {
  const blockSize = hashBlockSize(algorithm);
  const normalizedKey =
    key.length > blockSize ? hashBytes(algorithm, key) : key;
  const innerPad = new Uint8Array(blockSize + data.length);
  const outerPadInput = new Uint8Array(blockSize + hashOutputLength(algorithm));
  const outerPad = new Uint8Array(blockSize);
  for (let i = 0; i < blockSize; i++) {
    const byte = i < normalizedKey.length ? normalizedKey[i] : 0;
    innerPad[i] = byte ^ 0x36;
    outerPad[i] = byte ^ 0x5c;
  }
  innerPad.set(data, blockSize);
  const innerHash = hashBytes(algorithm, innerPad);
  outerPadInput.set(outerPad, 0);
  outerPadInput.set(innerHash, blockSize);
  return hashBytes(algorithm, outerPadInput);
}

export function timingSafeEqualBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

export function concatHashInputs(parts: Uint8Array[]): Uint8Array {
  return concatBytes(parts);
}
