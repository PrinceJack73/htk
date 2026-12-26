import type { ExchangeRow, Header } from '@shared/contract';

export function formatTime(ms: number): string {
  if (!ms) return '—';
  const date = new Date(ms);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  const milli = String(date.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${milli}`;
}

export function formatClock(ms: number): string {
  if (!ms) return '—';
  const date = new Date(ms);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function splitUrl(url: string): { host: string; path: string; scheme: string } {
  try {
    const parsed = new URL(url);
    return {
      scheme: parsed.protocol.replace(':', ''),
      host: parsed.host,
      path: `${parsed.pathname}${parsed.search}`,
    };
  } catch {
    return { scheme: '', host: '', path: url };
  }
}

export function statusTone(status: number): string {
  if (status >= 500) return 'var(--htk-danger)';
  if (status >= 400) return 'var(--htk-warn)';
  if (status >= 300) return 'var(--htk-info)';
  if (status >= 200) return 'var(--htk-signal)';
  if (status >= 100) return 'var(--htk-info)';
  return 'var(--htk-text-tertiary)';
}

export function methodTone(method: string): string {
  switch (method.toUpperCase()) {
    case 'GET':
    case 'HEAD':
      return 'var(--htk-method-get)';
    case 'POST':
      return 'var(--htk-method-post)';
    case 'PUT':
      return 'var(--htk-method-put)';
    case 'DELETE':
      return 'var(--htk-method-delete)';
    case 'PATCH':
      return 'var(--htk-method-patch)';
    default:
      return 'var(--htk-method-other)';
  }
}

export function headerValue(headers: Header[], name: string): string {
  const match = headers.find((header) => header.name.toLowerCase() === name.toLowerCase());
  return match?.value ?? '';
}

export function decodeBase64(base64: string): Uint8Array {
  if (!base64) return new Uint8Array();
  // atob() on a 100 MB+ body creates a second full-size binary string. Decode
  // clean base64 in chunk-aligned slices instead so huge bodies stay within a
  // reasonable peak memory budget; whitespace-containing input keeps the
  // forgiving full atob() path.
  if (/[\t\n\f\r ]/.test(base64)) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const expected = Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
  const bytes = new Uint8Array(expected);
  const chunkChars = 65_536;
  let written = 0;
  for (let start = 0; start < base64.length; start += chunkChars) {
    const binary = atob(base64.slice(start, Math.min(base64.length, start + chunkChars)));
    for (let i = 0; i < binary.length && written < bytes.length; i += 1) {
      bytes[written] = binary.charCodeAt(i);
      written += 1;
    }
  }
  if (written !== expected) return bytes.subarray(0, written);
  return bytes;
}

export function bytesToText(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

export function looksBinary(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, Math.min(bytes.length, 512));
  let control = 0;
  for (const byte of sample) {
    if (byte === 0) return true;
    if (byte < 7 || (byte > 13 && byte < 32)) control += 1;
  }
  return sample.length > 0 && control / sample.length > 0.2;
}

export function toHexDump(bytes: Uint8Array, limit = 4096): string {
  const view = bytes.subarray(0, Math.min(bytes.length, limit));
  const lines: string[] = [];
  for (let offset = 0; offset < view.length; offset += 16) {
    const slice = view.subarray(offset, offset + 16);
    const hex = Array.from(slice)
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join(' ')
      .padEnd(47, ' ');
    const ascii = Array.from(slice)
      .map((byte) => (byte >= 32 && byte < 127 ? String.fromCharCode(byte) : '.'))
      .join('');
    lines.push(`${offset.toString(16).padStart(8, '0')}  ${hex}  ${ascii}`);
  }
  return lines.join('\n');
}

export function prettyJson(text: string): { pretty: string; isJson: boolean } {
  const trimmed = text.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
    return { pretty: text, isJson: false };
  }
  try {
    return { pretty: JSON.stringify(JSON.parse(trimmed), null, 2), isJson: true };
  } catch {
    return { pretty: text, isJson: false };
  }
}

export function rowFromEventPatch(
  current: ExchangeRow | undefined,
  patch: Partial<ExchangeRow> & { id: string },
): ExchangeRow {
  const url = patch.url ?? current?.url ?? '';
  const parts = splitUrl(url);
  const base: ExchangeRow =
    current ??
    {
      id: patch.id,
      startedAtUnixMs: Date.now(),
      method: 'GET',
      url,
      status: 0,
      durationMs: 0,
      requestBodyBytes: 0,
      responseBodyBytes: 0,
      tls: parts.scheme === 'https',
      requestHeaders: [],
      responseHeaders: [],
      requestBody: null,
      responseBody: null,
      httpVersion: '',
      trailers: [],
      requestTrailers: [],
      parentExchangeId: '',
    };
  if (!current) {
    const { scheme } = splitUrl(url);
    base.tls = patch.tls ?? (scheme === 'https');
  }
  return { ...base, ...patch };
}
