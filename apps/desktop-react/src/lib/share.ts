/**
 * Share-report redaction, JWT decoding, code snippets, response diffs,
 * exchange diagnosis/explanation, OpenAPI contract checks, HAR previews and a
 * lightweight .proto parser.
 *
 * All helpers in this file are pure (apart from optional WebCrypto signature
 * verification) and are shared by the dialogs and unit tests.
 */
import type { Header } from '@shared/contract';
import { APP_VERSION } from './app-version';

export type HeaderMap = Record<string, string>;
export type HeaderInput = Header[] | HeaderMap | undefined | null;

// ---------------------------------------------------------------------------
// Shared header/exchange adapters
// ---------------------------------------------------------------------------

export function headersToMap(input: HeaderInput): HeaderMap {
  if (!input) return {};
  if (Array.isArray(input)) {
    const result: HeaderMap = {};
    for (const header of input) {
      if (!header || !header.name) continue;
      if (result[header.name] !== undefined) {
        result[header.name] = `${result[header.name]}, ${header.value}`;
      } else {
        result[header.name] = header.value;
      }
    }
    return result;
  }
  return { ...input };
}

export function headerValue(input: HeaderInput, name: string): string | null {
  const lower = name.toLowerCase();
  if (Array.isArray(input)) {
    const entry = input.find((item) => item.name.toLowerCase() === lower);
    return entry ? entry.value : null;
  }
  if (input) {
    for (const [key, value] of Object.entries(input)) {
      if (key.toLowerCase() === lower) return value;
    }
  }
  return null;
}

export function mapToHeaders(map: HeaderMap): Header[] {
  return Object.entries(map).map(([name, value]) => ({ name, value }));
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function isLoopbackHost(host: string): boolean {
  const lower = host.trim().toLowerCase();
  if (LOOPBACK_HOSTS.has(lower)) return true;
  return (
    lower.startsWith('localhost:') ||
    lower.startsWith('127.0.0.1:') ||
    lower.startsWith('[::1]')
  );
}

export function capturedUrl(host: string, path: string, scheme?: string): string {
  if (!host) return path;
  if (host.includes('://')) return host;
  const resolved = scheme || (isLoopbackHost(host) ? 'http' : 'https');
  return `${resolved}://${host}${path}`;
}

export interface ExchangeLike {
  id?: string;
  time?: string;
  startedAtUnixMs?: number;
  method: string;
  url?: string;
  host?: string;
  path?: string;
  scheme?: string;
  protocol?: string;
  httpVersion?: string;
  status: number;
  durationMs: number;
  size?: number;
  requestBodyBytes?: number;
  responseBodyBytes?: number;
  requestHeaders: HeaderInput;
  responseHeaders: HeaderInput;
  requestBody?: string | null;
  responseBody?: string | null;
  timings?: { label: string; ms: number }[];
}

export function normalizeExchange(exchange: ExchangeLike): {
  id: string;
  time: string;
  method: string;
  url: string;
  host: string;
  path: string;
  scheme: string;
  protocol: string;
  status: number;
  durationMs: number;
  size: number;
  requestHeaders: HeaderMap;
  responseHeaders: HeaderMap;
  requestBody: string;
  responseBody: string;
  timings: { label: string; ms: number }[];
} {
  let host = exchange.host ?? '';
  let path = exchange.path ?? '';
  let scheme = exchange.scheme ?? '';
  const rawUrl = exchange.url ?? '';
  if (rawUrl && (!host || !path)) {
    try {
      const parsed = new URL(rawUrl);
      if (!host) host = parsed.host;
      if (!path) path = `${parsed.pathname}${parsed.search}`;
      if (!scheme) scheme = parsed.protocol.replace(':', '');
    } catch {
      if (!path) path = rawUrl;
    }
  }
  const url = rawUrl || capturedUrl(host, path, scheme || undefined);
  const started = exchange.startedAtUnixMs
    ? new Date(exchange.startedAtUnixMs)
    : new Date();
  const time =
    exchange.time ??
    `${String(started.getHours()).padStart(2, '0')}:${String(
      started.getMinutes(),
    ).padStart(2, '0')}:${String(started.getSeconds()).padStart(2, '0')}.${String(
      started.getMilliseconds(),
    ).padStart(3, '0')}`;
  const responseBody =
    exchange.responseBody ??
    (exchange.responseBodyBytes !== undefined
      ? ''
      : '');
  const size =
    exchange.size ??
    (exchange.requestBodyBytes ?? 0) + (exchange.responseBodyBytes ?? 0);
  return {
    id: exchange.id ?? '',
    time,
    method: exchange.method || 'GET',
    url,
    host,
    path,
    scheme: scheme || (url.startsWith('http://') ? 'http' : 'https'),
    protocol: exchange.protocol ?? exchange.httpVersion ?? '',
    status: exchange.status ?? 0,
    durationMs: exchange.durationMs ?? 0,
    size,
    requestHeaders: headersToMap(exchange.requestHeaders),
    responseHeaders: headersToMap(exchange.responseHeaders),
    requestBody: exchange.requestBody ?? '',
    responseBody,
    timings: exchange.timings ?? [],
  };
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

export const redactedValue = '[redacted]';

const SENSITIVE_NAME =
  /(authorization|proxy-authorization|cookie|set-cookie|x-api[_-]?key|api[_-]?key|x-auth-token|x-access-token|x-amz-security-token|x-goog-api-key|access[_-]?token|refresh[_-]?token|token|secret|passw(or)?d|credential|private[_-]?key|client[_-]?secret|session[_-]?key)/i;

const BEARER_OR_BASIC = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const KEY_VALUE_SECRET =
  /(\b(?:access[_-]?token|refresh[_-]?token|token|secret|password|passwd|api[_-]?key)\b\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi;

export function isSensitiveName(name: string): boolean {
  return SENSITIVE_NAME.test(name);
}

export interface RedactedText {
  value: string;
  redactions: number;
}

export interface RedactedBody {
  text: string;
  redactions: number;
  binary: boolean;
  truncated: boolean;
}

export interface RedactedHeaders {
  value: HeaderMap;
  redactions: number;
}

export function redactText(text: string): RedactedText {
  let redactions = 0;
  let output = text;
  output = output.replace(BEARER_OR_BASIC, (_match, scheme: string) => {
    redactions += 1;
    return `${scheme} ${redactedValue}`;
  });
  output = output.replace(JWT_PATTERN, () => {
    redactions += 1;
    return redactedValue;
  });
  output = output.replace(
    KEY_VALUE_SECRET,
    (_match, prefix: string) => {
      redactions += 1;
      return `${prefix}${redactedValue}`;
    },
  );
  return { value: output, redactions };
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, '%20'));
  } catch {
    return value;
  }
}

export function redactUrl(url: string): RedactedText {
  let redactions = 0;
  let redacted = url;
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) {
      const userInfo = `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}`;
      if (userInfo && redacted.includes(userInfo)) {
        redacted = redacted.replace(userInfo, redactedValue);
        redactions += 1;
      }
    }
  } catch {
    // Leave non-URL strings alone apart from query scrubbing below.
  }
  const queryStart = redacted.indexOf('?');
  if (queryStart >= 0) {
    const hashStart = redacted.indexOf('#', queryStart);
    const queryEnd = hashStart < 0 ? redacted.length : hashStart;
    const query = redacted.slice(queryStart + 1, queryEnd);
    const parts = query.split('&');
    let changed = false;
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index];
      if (!part) continue;
      const equals = part.indexOf('=');
      const rawName = equals < 0 ? part : part.slice(0, equals);
      const name = safeDecode(rawName);
      if (!isSensitiveName(name)) continue;
      parts[index] = `${rawName}=${redactedValue}`;
      redactions += 1;
      changed = true;
    }
    if (changed) {
      redacted = `${redacted.slice(0, queryStart + 1)}${parts.join('&')}${redacted.slice(queryEnd)}`;
    }
  }
  return { value: redacted, redactions };
}

export function redactHeaders(headers: HeaderInput): RedactedHeaders {
  const map = headersToMap(headers);
  let redactions = 0;
  const result: HeaderMap = {};
  for (const [key, value] of Object.entries(map)) {
    if (isSensitiveName(key)) {
      result[key] = redactedValue;
      redactions += 1;
      continue;
    }
    const scrubbed = redactText(value);
    redactions += scrubbed.redactions;
    result[key] = scrubbed.value;
  }
  return { value: result, redactions };
}

function looksBinary(text: string): boolean {
  return text.startsWith('<binary ') || text.includes('\uFFFD');
}

function looksJson(contentType: string | null, text: string): boolean {
  if ((contentType ?? '').toLowerCase().includes('json')) return true;
  const trimmed = text.trimStart();
  return trimmed.startsWith('{') || trimmed.startsWith('[');
}

function redactForm(body: string): RedactedText {
  let redactions = 0;
  const parts = body.split('&');
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    const equals = part.indexOf('=');
    if (equals < 0) continue;
    const rawName = part.slice(0, equals);
    const name = safeDecode(rawName);
    if (!isSensitiveName(name)) continue;
    parts[index] = `${rawName}=${redactedValue}`;
    redactions += 1;
  }
  return { value: parts.join('&'), redactions };
}

function redactJsonValue(
  value: unknown,
  count: () => void,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValue(item, count));
  }
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveName(key)) {
        count();
        result[key] = redactedValue;
      } else {
        result[key] = redactJsonValue(entry, count);
      }
    }
    return result;
  }
  if (typeof value === 'string') {
    const redacted = redactText(value);
    for (let i = 0; i < redacted.redactions; i += 1) count();
    return redacted.value;
  }
  return value;
}

export function redactBody(
  text: string | null | undefined,
  contentType?: string | null,
  options: { maxChars?: number } = {},
): RedactedBody {
  const maxChars = options.maxChars ?? 64 * 1024;
  if (text === null || text === undefined || text === '') {
    return { text: '', redactions: 0, binary: false, truncated: false };
  }
  if (looksBinary(text)) {
    return {
      text: '<binary body omitted from shared report>',
      redactions: 0,
      binary: true,
      truncated: false,
    };
  }
  let truncated = false;
  let work = text;
  if (work.length > maxChars) {
    work = work.slice(0, maxChars);
    truncated = true;
  }
  let redactions = 0;
  let redacted: string;
  if (!truncated && looksJson(contentType ?? null, work)) {
    try {
      const decoded: unknown = JSON.parse(work);
      redacted = JSON.stringify(
        redactJsonValue(decoded, () => {
          redactions += 1;
        }),
        null,
        2,
      );
    } catch {
      const textResult = redactText(work);
      redacted = textResult.value;
      redactions += textResult.redactions;
    }
  } else if (
    (contentType ?? '').toLowerCase().includes('application/x-www-form-urlencoded')
  ) {
    const form = redactForm(work);
    redacted = form.value;
    redactions += form.redactions;
  } else {
    const textResult = redactText(work);
    redacted = textResult.value;
    redactions += textResult.redactions;
  }
  if (truncated) {
    redacted = `${redacted}\n… [truncated at ${Math.floor(maxChars / 1024)} KiB for sharing]`;
  }
  return { text: redacted, redactions, binary: false, truncated };
}

// ---------------------------------------------------------------------------
// Share report
// ---------------------------------------------------------------------------

export type ShareReportFormat = 'markdown' | 'html' | 'json';

export interface ShareReportComment {
  author: string;
  text: string;
  createdAt?: Date | string;
}

export interface ShareReportOptions {
  exchange: ExchangeLike;
  sessionLabel?: string;
  appVersion?: string;
  appBuild?: string;
  platform?: string;
  requestBody?: string | null;
  responseBody?: string | null;
  comments?: ShareReportComment[];
  generatedAt?: Date;
}

export interface ShareReportDocument {
  generatedAt: Date;
  markdown: string;
  html: string;
  json: string;
  redactions: number;
  textFor(format: ShareReportFormat): string;
  fileName(format: ShareReportFormat): string;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function timestampLocal(time: Date): string {
  const local = new Date(time.getTime());
  return `${local.getFullYear()}-${pad2(local.getMonth() + 1)}-${pad2(
    local.getDate(),
  )} ${pad2(local.getHours())}:${pad2(local.getMinutes())}:${pad2(
    local.getSeconds(),
  )}`;
}

function htmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fenceFor(body: string): string {
  let longest = 0;
  let run = 0;
  for (let i = 0; i < body.length; i += 1) {
    if (body.charCodeAt(i) === 0x60) {
      run += 1;
      if (run > longest) longest = run;
    } else {
      run = 0;
    }
  }
  return '`'.repeat(longest < 3 ? 3 : longest + 1);
}

function writeHeaderBlock(lines: string[], headers: HeaderMap): void {
  if (Object.keys(headers).length === 0) {
    lines.push('_No headers captured._');
    return;
  }
  lines.push('```http');
  for (const [key, value] of Object.entries(headers)) {
    lines.push(`${key}: ${value}`);
  }
  lines.push('```');
}

function writeBodyBlock(lines: string[], body: string): void {
  if (!body) {
    lines.push('_Empty._');
    return;
  }
  const fence = fenceFor(body);
  lines.push(fence, body, fence);
}

function formatReportStamp(time: Date): string {
  const utc = new Date(time.getTime());
  return `${utc.getUTCFullYear()}${pad2(utc.getUTCMonth() + 1)}${pad2(
    utc.getUTCDate(),
  )}T${pad2(utc.getUTCHours())}${pad2(utc.getUTCMinutes())}${pad2(
    utc.getUTCSeconds(),
  )}Z`;
}

export function buildShareReport(options: ShareReportOptions): ShareReportDocument {
  const normalized = normalizeExchange(options.exchange);
  const now = options.generatedAt ?? new Date();
  const sessionLabel = options.sessionLabel ?? '';
  const appVersion = options.appVersion ?? APP_VERSION;
  const appBuild = options.appBuild ?? 'desktop';
  const platform = options.platform ?? 'desktop';
  const url = redactUrl(normalized.url);
  const requestHeaders = redactHeaders(normalized.requestHeaders);
  const responseHeaders = redactHeaders(normalized.responseHeaders);
  const request = redactBody(
    options.requestBody ?? normalized.requestBody,
    headerValue(normalized.requestHeaders, 'content-type'),
  );
  const response = redactBody(
    options.responseBody ?? normalized.responseBody,
    headerValue(normalized.responseHeaders, 'content-type'),
  );
  const redactedComments = (options.comments ?? []).map((comment) => {
    const text = redactText(comment.text);
    return {
      author: comment.author.trim() || 'Unknown',
      text: text.value,
      redactions: text.redactions,
      createdAt: comment.createdAt ? new Date(comment.createdAt) : now,
    };
  });
  const redactions =
    url.redactions +
    requestHeaders.redactions +
    responseHeaders.redactions +
    request.redactions +
    response.redactions +
    redactedComments.reduce((sum, item) => sum + item.redactions, 0);

  const curl = buildCurlCommand({
    method: normalized.method,
    url: url.value,
    headers: requestHeaders.value,
    body: request.binary || !request.text ? null : request.text,
  });
  const status = normalized.status === 0 ? 'incomplete' : String(normalized.status);

  const md: string[] = [];
  md.push('# HTK request report', '');
  md.push(
    `> **Redacted:** ${redactions} sensitive value${redactions === 1 ? '' : 's'} replaced. Review before sharing.`,
    '',
  );
  md.push(`- **Generated:** ${timestampLocal(now)}`);
  md.push(`- **HTK:** ${appVersion} (${appBuild})`);
  md.push(`- **Platform:** ${platform}`);
  md.push(`- **Session:** ${sessionLabel || '(none)'}`, '');
  md.push('## Request', '');
  md.push(`- **Method:** ${normalized.method}`);
  md.push(`- **URL:** ${url.value}`);
  md.push(`- **Status:** ${status}`);
  md.push(`- **Protocol:** ${normalized.protocol}`);
  md.push(`- **Duration:** ${normalized.durationMs} ms`);
  md.push(`- **Size:** ${normalized.size}`, '');
  md.push('### Request headers', '');
  writeHeaderBlock(md, requestHeaders.value);
  md.push('', '### Request body', '');
  writeBodyBlock(md, request.text);
  if (request.truncated) md.push('_Request body truncated for sharing._');
  if (redactedComments.length > 0) {
    md.push('', '## Team comments', '');
    for (const comment of redactedComments) {
      md.push(`### ${comment.author}`);
      md.push(`_${timestampLocal(comment.createdAt)}_`, '', comment.text, '');
    }
  }
  md.push('', '## Response', '', '### Response headers', '');
  writeHeaderBlock(md, responseHeaders.value);
  md.push('', '### Response body', '');
  writeBodyBlock(md, response.text);
  if (response.truncated) md.push('_Response body truncated for sharing._');
  md.push('', '## Reproduce with cURL', '', '```sh', curl, '```', '');
  const markdown = md.join('\n');

  const ht: string[] = [];
  ht.push('<!doctype html>');
  ht.push('<html><head><meta charset="utf-8">');
  ht.push('<title>HTK request report</title>');
  ht.push('<style>');
  ht.push(
    'body{font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;max-width:920px;margin:32px auto;padding:0 20px;color:#1d232b;background:#fff}',
  );
  ht.push(
    'h1{font-size:22px}h2{margin-top:28px;border-bottom:1px solid #e4e8ee;padding-bottom:6px}pre{background:#f5f7fa;border:1px solid #e4e8ee;border-radius:6px;padding:12px;overflow:auto;white-space:pre-wrap;word-break:break-word}code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}.note{background:#fff7e6;border:1px solid #f2c46d;padding:10px 12px;border-radius:6px}',
  );
  ht.push('</style></head><body>');
  ht.push('<h1>HTK request report</h1>');
  ht.push(
    `<p class="note"><strong>Redacted:</strong> ${redactions} sensitive value${redactions === 1 ? '' : 's'} replaced. Review before sharing.</p>`,
  );
  ht.push('<ul>');
  ht.push(`<li><strong>Generated:</strong> ${htmlEscape(timestampLocal(now))}</li>`);
  ht.push(`<li><strong>HTK:</strong> ${htmlEscape(`${appVersion} (${appBuild})`)}</li>`);
  ht.push(`<li><strong>Platform:</strong> ${htmlEscape(platform)}</li>`);
  ht.push(`<li><strong>Session:</strong> ${htmlEscape(sessionLabel || '(none)')}</li>`);
  ht.push('</ul>');
  ht.push('<h2>Request</h2>', '<ul>');
  ht.push(`<li><strong>Method:</strong> ${htmlEscape(normalized.method)}</li>`);
  ht.push(`<li><strong>URL:</strong> ${htmlEscape(url.value)}</li>`);
  ht.push(`<li><strong>Status:</strong> ${htmlEscape(status)}</li>`);
  ht.push(`<li><strong>Protocol:</strong> ${htmlEscape(normalized.protocol)}</li>`);
  ht.push(`<li><strong>Duration:</strong> ${normalized.durationMs} ms</li>`);
  ht.push(`<li><strong>Size:</strong> ${htmlEscape(String(normalized.size))}</li>`);
  ht.push('</ul>', '<h3>Request headers</h3>');
  if (Object.keys(requestHeaders.value).length === 0) {
    ht.push('<p><em>No headers captured.</em></p>');
  } else {
    ht.push('<pre><code>');
    for (const [key, value] of Object.entries(requestHeaders.value)) {
      ht.push(`${htmlEscape(key)}: ${htmlEscape(value)}`);
    }
    ht.push('</code></pre>');
  }
  ht.push('<h3>Request body</h3>');
  ht.push(`<pre><code>${htmlEscape(request.text)}</code></pre>`);
  if (request.truncated) ht.push('<p><em>Request body truncated for sharing.</em></p>');
  if (redactedComments.length > 0) {
    ht.push('<h2>Team comments</h2>');
    for (const comment of redactedComments) {
      ht.push(`<h3>${htmlEscape(comment.author)}</h3>`);
      ht.push(`<p><em>${htmlEscape(timestampLocal(comment.createdAt))}</em></p>`);
      ht.push(`<pre><code>${htmlEscape(comment.text)}</code></pre>`);
    }
  }
  ht.push('<h2>Response</h2>', '<h3>Response headers</h3>');
  if (Object.keys(responseHeaders.value).length === 0) {
    ht.push('<p><em>No headers captured.</em></p>');
  } else {
    ht.push('<pre><code>');
    for (const [key, value] of Object.entries(responseHeaders.value)) {
      ht.push(`${htmlEscape(key)}: ${htmlEscape(value)}`);
    }
    ht.push('</code></pre>');
  }
  ht.push('<h3>Response body</h3>');
  ht.push(`<pre><code>${htmlEscape(response.text)}</code></pre>`);
  if (response.truncated) ht.push('<p><em>Response body truncated for sharing.</em></p>');
  ht.push('<h2>Reproduce with cURL</h2>');
  ht.push(`<pre><code>${htmlEscape(curl)}</code></pre>`);
  ht.push('</body></html>');
  const html = ht.join('\n');

  const json = JSON.stringify(
    {
      format: 'htk.share-report',
      version: 1,
      generated_at: now.toISOString(),
      redactions,
      app: { version: appVersion, build: appBuild, platform },
      session: sessionLabel || null,
      request: {
        method: normalized.method,
        url: url.value,
        headers: requestHeaders.value,
        body: request.text,
        body_truncated: request.truncated,
      },
      response: {
        status: normalized.status,
        headers: responseHeaders.value,
        body: response.text,
        body_truncated: response.truncated,
      },
      protocol: normalized.protocol,
      duration_ms: normalized.durationMs,
      size: normalized.size,
      comments: redactedComments.map((comment) => ({
        author: comment.author,
        text: comment.text,
        created_at: comment.createdAt.toISOString(),
      })),
      curl,
    },
    null,
    2,
  );

  const stamp = formatReportStamp(now);
  const ext: Record<ShareReportFormat, string> = {
    markdown: 'md',
    html: 'html',
    json: 'json',
  };
  const texts: Record<ShareReportFormat, string> = { markdown, html, json };
  return {
    generatedAt: now,
    markdown,
    html,
    json,
    redactions,
    textFor(format) {
      return texts[format];
    },
    fileName(format) {
      return `htk-report-${stamp}.${ext[format]}`;
    },
  };
}

// ---------------------------------------------------------------------------
// JWT decoding
// ---------------------------------------------------------------------------

export type JwtValidity = 'valid' | 'expired' | 'notYetValid' | 'noExpiry';
export type JwtSignatureStatus =
  | 'unverified'
  | 'verified'
  | 'invalid'
  | 'unsecured'
  | 'missing';

export interface JwtToken {
  raw: string;
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  algorithm: string | null;
  type: string | null;
  issuer: string | null;
  subject: string | null;
  tokenId: string | null;
  audience: string[];
  scopes: string[];
  expiresAt: Date | null;
  issuedAt: Date | null;
  notBefore: Date | null;
  validityAt(now: Date): JwtValidity;
  expiryLabel(now: Date): string;
  prettyHeader(): string;
  prettyPayload(): string;
}

function decodeBase64UrlUtf8(part: string): string {
  const normalized = part.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function jwtJsonObject(part: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(decodeBase64UrlUtf8(part));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

function jwtDate(value: unknown): Date | null {
  let seconds: number | null = null;
  if (typeof value === 'number' && Number.isFinite(value)) seconds = value;
  if (typeof value === 'string') {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isFinite(parsed)) seconds = parsed;
  }
  if (seconds === null) return null;
  return new Date(Math.round(seconds * 1000));
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function durationLabel(ms: number): string {
  const value = Math.max(0, ms);
  const seconds = Math.floor(value / 1000);
  if (seconds >= 86400) return `${Math.floor(seconds / 86400)}d`;
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h`;
  if (seconds >= 60) return `${Math.floor(seconds / 60)}m`;
  return `${seconds}s`;
}

export function parseJwt(value: string): JwtToken | null {
  const raw = value.trim().replace(/^(Bearer|Token|JWT)\s+/i, '');
  const parts = raw.split('.');
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) return null;
  const header = jwtJsonObject(parts[0]);
  const payload = jwtJsonObject(parts[1]);
  if (!header || !payload) return null;
  const audienceValue = payload.aud;
  const audience =
    typeof audienceValue === 'string' && audienceValue
      ? [audienceValue]
      : Array.isArray(audienceValue)
        ? audienceValue.filter((item): item is string => typeof item === 'string')
        : [];
  const scopeValue = payload.scope ?? payload.scp;
  const scopes =
    typeof scopeValue === 'string'
      ? scopeValue.split(/\s+/).filter(Boolean)
      : Array.isArray(scopeValue)
        ? scopeValue.filter((item): item is string => typeof item === 'string')
        : [];
  const expiresAt = jwtDate(payload.exp);
  const issuedAt = jwtDate(payload.iat);
  const notBefore = jwtDate(payload.nbf);
  const algorithm = nonEmptyString(header.alg);
  const token: JwtToken = {
    raw,
    header,
    payload,
    algorithm,
    type: nonEmptyString(header.typ),
    issuer: nonEmptyString(payload.iss),
    subject: nonEmptyString(payload.sub),
    tokenId: nonEmptyString(payload.jti),
    audience,
    scopes,
    expiresAt,
    issuedAt,
    notBefore,
    validityAt(now: Date): JwtValidity {
      if (expiresAt && expiresAt.getTime() <= now.getTime()) return 'expired';
      if (notBefore && notBefore.getTime() > now.getTime()) return 'notYetValid';
      if (!expiresAt) return 'noExpiry';
      return 'valid';
    },
    expiryLabel(now: Date): string {
      if (!expiresAt) return 'no expiry';
      const delta = expiresAt.getTime() - now.getTime();
      if (delta < 0) return `expired ${durationLabel(-delta)} ago`;
      return `expires in ${durationLabel(delta)}`;
    },
    prettyHeader() {
      return JSON.stringify(header, null, 2);
    },
    prettyPayload() {
      return JSON.stringify(payload, null, 2);
    },
  };
  return token;
}

export function jwtFromHeaders(headers: HeaderInput): JwtToken | null {
  const map = headersToMap(headers);
  const lower = new Map(Object.entries(map).map(([key, value]) => [key.toLowerCase(), value]));
  const authorization = lower.get('authorization');
  if (authorization) {
    const token = parseJwt(authorization);
    if (token) return token;
  }
  for (const name of ['x-access-token', 'x-auth-token', 'x-jwt', 'x-id-token']) {
    const value = lower.get(name);
    if (!value) continue;
    const token = parseJwt(value);
    if (token) return token;
  }
  const cookie = lower.get('cookie');
  if (cookie) {
    for (const pair of cookie.split(';')) {
      const equals = pair.indexOf('=');
      if (equals < 0) continue;
      const token = parseJwt(pair.slice(equals + 1));
      if (token) return token;
    }
  }
  return null;
}

export function jwtSignatureStatus(token: JwtToken): JwtSignatureStatus {
  const parts = token.raw.split('.');
  if (parts.length !== 3) return 'missing';
  if (!parts[2]) return 'missing';
  if ((token.algorithm ?? '').toLowerCase() === 'none') return 'unsecured';
  return 'unverified';
}

/**
 * Verify an HMAC-signed JWT (HS256/HS384/HS512) with WebCrypto. Returns
 * `unverified` for algorithms that need a public key or when WebCrypto is
 * unavailable, and `invalid` when an HMAC signature does not match.
 */
export async function verifyJwtHmac(
  token: JwtToken,
  secret: string,
): Promise<JwtSignatureStatus> {
  const alg = (token.algorithm ?? '').toUpperCase();
  const hash = alg === 'HS256' ? 'SHA-256' : alg === 'HS384' ? 'SHA-384' : alg === 'HS512' ? 'SHA-512' : null;
  if (!hash) return jwtSignatureStatus(token);
  if (jwtSignatureStatus(token) === 'unsecured') return 'unsecured';
  if (!secret) return 'unverified';
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return 'unverified';
  try {
    const parts = token.raw.split('.');
    const key = await subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash },
      false,
      ['verify'],
    );
    const sigPart = parts[2].replace(/-/g, '+').replace(/_/g, '/');
    const padded = sigPart + '='.repeat((4 - (sigPart.length % 4)) % 4);
    const binary = atob(padded);
    const signature = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) signature[i] = binary.charCodeAt(i);
    const ok = await subtle.verify(
      'HMAC',
      key,
      signature,
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    return ok ? 'verified' : 'invalid';
  } catch {
    return 'unverified';
  }
}

// ---------------------------------------------------------------------------
// Code snippets
// ---------------------------------------------------------------------------

export const curlSkippedHeaders = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'upgrade',
  'proxy-connection',
]);

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildCurlCommand(options: {
  method: string;
  url: string;
  headers?: HeaderMap;
  body?: string | null;
}): string {
  let out = `curl -X ${options.method.toUpperCase()} ${shellQuote(options.url)}`;
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    const lower = name.toLowerCase();
    if (!name || lower.startsWith(':')) continue;
    if (curlSkippedHeaders.has(lower)) continue;
    if (value.includes("'") || value.includes('\n') || value.includes('\r')) {
      continue;
    }
    out += ` -H ${shellQuote(`${name}: ${value}`)}`;
  }
  if (options.body) {
    out += ` --data-raw ${shellQuote(options.body)}`;
  }
  return out;
}

export type SnippetFormat =
  | 'curl'
  | 'httpie'
  | 'fetch'
  | 'node'
  | 'pythonRequests'
  | 'pythonHttpx'
  | 'go'
  | 'rust'
  | 'raw'
  | 'pytest'
  | 'jest'
  | 'goTest';

export const SNIPPET_FORMATS: { id: SnippetFormat; label: string; isTest: boolean }[] = [
  { id: 'curl', label: 'cURL', isTest: false },
  { id: 'httpie', label: 'HTTPie', isTest: false },
  { id: 'fetch', label: 'JavaScript fetch', isTest: false },
  { id: 'node', label: 'Node.js', isTest: false },
  { id: 'pythonRequests', label: 'Python requests', isTest: false },
  { id: 'pythonHttpx', label: 'Python httpx', isTest: false },
  { id: 'go', label: 'Go', isTest: false },
  { id: 'rust', label: 'Rust reqwest', isTest: false },
  { id: 'raw', label: 'Raw HTTP', isTest: false },
  { id: 'pytest', label: 'pytest', isTest: true },
  { id: 'jest', label: 'Jest', isTest: true },
  { id: 'goTest', label: 'Go test', isTest: true },
];

export interface SnippetRequest {
  method: string;
  url: string;
  headers?: HeaderMap | Header[];
  body?: string | null;
  status?: number;
}

function snippetHeadersFor(request: SnippetRequest): [string, string][] {
  return Object.entries(headersToMap(request.headers)).filter(
    ([key]) =>
      Boolean(key) && !key.startsWith(':') && !curlSkippedHeaders.has(key.toLowerCase()),
  );
}

const jsString = (value: string): string => JSON.stringify(value);
const goString = (value: string): string => JSON.stringify(value);
const pyString = (value: string): string =>
  `'${value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')}'`;
const rustString = (value: string): string =>
  `"${value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')}"`;

function snippetCurl(request: SnippetRequest, headers: [string, string][], body: string): string {
  return buildCurlCommand({
    method: request.method.toUpperCase(),
    url: request.url,
    headers: Object.fromEntries(headers),
    body,
  });
}

function snippetHttpie(request: SnippetRequest, headers: [string, string][], body: string): string {
  const lines = [`http ${request.method.toUpperCase()} ${shellQuote(request.url)}`];
  for (const [name, value] of headers) {
    lines.push(`  ${shellQuote(`${name}: ${value}`)}`);
  }
  if (body) lines.push(`  --raw ${shellQuote(body)}`);
  return lines.join(' \\\n');
}

function snippetFetch(request: SnippetRequest, headers: [string, string][], body: string): string {
  const lines: string[] = [];
  lines.push(`const response = await fetch(${jsString(request.url)}, {`);
  lines.push(`  method: ${jsString(request.method.toUpperCase())},`);
  if (headers.length > 0) {
    lines.push('  headers: {');
    for (const [name, value] of headers) {
      lines.push(`    ${jsString(name)}: ${jsString(value)},`);
    }
    lines.push('  },');
  }
  if (body) lines.push(`  body: ${jsString(body)},`);
  lines.push('});', '', 'const text = await response.text();');
  lines.push('console.log(response.status, text);');
  return `${lines.join('\n')}\n`;
}

function snippetNode(request: SnippetRequest, headers: [string, string][], body: string): string {
  const lines: string[] = [];
  lines.push("import https from 'node:https';", '');
  lines.push(`const url = new URL(${jsString(request.url)});`);
  lines.push('const headers = {');
  for (const [name, value] of headers) {
    lines.push(`  ${jsString(name)}: ${jsString(value)},`);
  }
  lines.push('};');
  lines.push('const req = https.request(url, {');
  lines.push(`  method: ${jsString(request.method.toUpperCase())},`);
  lines.push('  headers,');
  lines.push('}, (res) => {');
  lines.push('  let data = "";');
  lines.push('  res.setEncoding("utf8");');
  lines.push('  res.on("data", (chunk) => { data += chunk; });');
  lines.push('  res.on("end", () => console.log(res.statusCode, data));');
  lines.push('});');
  if (body) lines.push(`req.write(${jsString(body)});`);
  lines.push('req.end();');
  return `${lines.join('\n')}\n`;
}

function snippetPython(request: SnippetRequest, headers: [string, string][], body: string, pkg: string): string {
  const lines: string[] = [];
  lines.push(`import ${pkg}`, '');
  if (headers.length > 0) {
    lines.push('headers = {');
    for (const [name, value] of headers) {
      lines.push(`    ${pyString(name)}: ${pyString(value)},`);
    }
    lines.push('}', '');
  }
  lines.push(`response = ${pkg}.request(`);
  lines.push(`    ${pyString(request.method.toUpperCase())},`);
  lines.push(`    ${pyString(request.url)},`);
  if (headers.length > 0) lines.push('    headers=headers,');
  if (body) lines.push(`    data=${pyString(body)},`);
  lines.push(')', '', 'print(response.status_code)', 'print(response.text)');
  return `${lines.join('\n')}\n`;
}

function snippetGo(request: SnippetRequest, headers: [string, string][], body: string): string {
  const lines: string[] = [];
  lines.push('package main', '', 'import (');
  lines.push('    "fmt"', '    "io"', '    "net/http"', '    "strings"', ')', '', 'func main() {');
  if (body) lines.push(`    body := strings.NewReader(${goString(body)})`);
  else lines.push('    var body io.Reader');
  lines.push(
    `    req, err := http.NewRequest(${goString(request.method.toUpperCase())}, ${goString(request.url)}, body)`,
  );
  lines.push('    if err != nil {', '        panic(err)', '    }');
  for (const [name, value] of headers) {
    lines.push(`    req.Header.Set(${goString(name)}, ${goString(value)})`);
  }
  lines.push('    resp, err := http.DefaultClient.Do(req)');
  lines.push('    if err != nil {', '        panic(err)', '    }');
  lines.push('    defer resp.Body.Close()');
  lines.push('    data, _ := io.ReadAll(resp.Body)');
  lines.push('    fmt.Println(resp.StatusCode, string(data))', '}');
  return `${lines.join('\n')}\n`;
}

function snippetRust(request: SnippetRequest, headers: [string, string][], body: string): string {
  const method = request.method.toUpperCase();
  const methodName = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(method)
    ? method.toLowerCase()
    : null;
  const lines: string[] = [];
  lines.push('let client = reqwest::Client::new();', 'let response = client');
  if (methodName) lines.push(`    .${methodName}(${rustString(request.url)})`);
  else {
    lines.push(
      `    .request(reqwest::Method::from_bytes(b${rustString(method)}).unwrap(), ${rustString(request.url)})`,
    );
  }
  for (const [name, value] of headers) {
    lines.push(`    .header(${rustString(name)}, ${rustString(value)})`);
  }
  if (body) lines.push(`    .body(${rustString(body)})`);
  lines.push('    .send()', '    .await?;');
  lines.push('println!("{}", response.status());');
  lines.push('println!("{}", response.text().await?);');
  return `${lines.join('\n')}\n`;
}

function snippetRaw(request: SnippetRequest, headers: [string, string][], body: string): string {
  let path = request.url;
  let authority = '';
  try {
    const uri = new URL(request.url);
    path = `${uri.pathname || '/'}${uri.search}`;
    authority = uri.host;
  } catch {
    // Keep the raw URL.
  }
  const lines: string[] = [`${request.method.toUpperCase()} ${path} HTTP/1.1`];
  for (const [name, value] of headers) lines.push(`${name}: ${value}`);
  if (authority) lines.push(`Host: ${authority}`);
  if (body) lines.push(`Content-Length: ${new TextEncoder().encode(body).length}`);
  lines.push('', body);
  return lines.join('\n');
}

function snippetPytest(request: SnippetRequest, headers: [string, string][], body: string): string {
  const lines: string[] = [];
  lines.push('import requests', '', 'def test_request():', '    response = requests.request(');
  lines.push(`        ${pyString(request.method.toUpperCase())},`, `        ${pyString(request.url)},`);
  if (headers.length > 0) {
    lines.push('        headers={');
    for (const [name, value] of headers) {
      lines.push(`            ${pyString(name)}: ${pyString(value)},`);
    }
    lines.push('        },');
  }
  if (body) lines.push(`        data=${pyString(body)},`);
  lines.push('    )');
  if ((request.status ?? 0) > 0) lines.push(`    assert response.status_code == ${request.status}`);
  else lines.push('    assert response.ok');
  return `${lines.join('\n')}\n`;
}

function snippetJest(request: SnippetRequest, headers: [string, string][], body: string): string {
  const lines: string[] = [];
  lines.push("test('request', async () => {");
  lines.push(`  const response = await fetch(${jsString(request.url)}, {`);
  lines.push(`    method: ${jsString(request.method.toUpperCase())},`);
  if (headers.length > 0) {
    lines.push('    headers: {');
    for (const [name, value] of headers) {
      lines.push(`      ${jsString(name)}: ${jsString(value)},`);
    }
    lines.push('    },');
  }
  if (body) lines.push(`    body: ${jsString(body)},`);
  lines.push('  });');
  if ((request.status ?? 0) > 0) lines.push(`  expect(response.status).toBe(${request.status});`);
  else lines.push('  expect(response.ok).toBe(true);');
  lines.push('  expect(await response.text()).toBeDefined();', '});');
  return `${lines.join('\n')}\n`;
}

function snippetGoTest(request: SnippetRequest, headers: [string, string][], body: string): string {
  const lines: string[] = [];
  lines.push('package main', '', 'import (');
  lines.push('    "io"', '    "net/http"', '    "strings"', '    "testing"', ')', '');
  lines.push('func TestRequest(t *testing.T) {');
  if (body) lines.push(`    body := strings.NewReader(${goString(body)})`);
  else lines.push('    var body io.Reader');
  lines.push(
    `    req, err := http.NewRequest(${goString(request.method.toUpperCase())}, ${goString(request.url)}, body)`,
  );
  lines.push('    if err != nil {', '        t.Fatal(err)', '    }');
  for (const [name, value] of headers) {
    lines.push(`    req.Header.Set(${goString(name)}, ${goString(value)})`);
  }
  lines.push('    resp, err := http.DefaultClient.Do(req)');
  lines.push('    if err != nil {', '        t.Fatal(err)', '    }');
  lines.push('    defer resp.Body.Close()');
  if ((request.status ?? 0) > 0) {
    lines.push(`    if resp.StatusCode != ${request.status} {`);
    lines.push(`        t.Fatalf("expected ${request.status}, got %d", resp.StatusCode)`);
    lines.push('    }');
  }
  lines.push('    _, _ = io.Copy(io.Discard, resp.Body)', '}');
  return `${lines.join('\n')}\n`;
}

export function buildSnippet(format: SnippetFormat, request: SnippetRequest): string {
  const headers = snippetHeadersFor(request);
  const body = request.body ?? '';
  switch (format) {
    case 'curl':
      return snippetCurl(request, headers, body);
    case 'httpie':
      return snippetHttpie(request, headers, body);
    case 'fetch':
      return snippetFetch(request, headers, body);
    case 'node':
      return snippetNode(request, headers, body);
    case 'pythonRequests':
      return snippetPython(request, headers, body, 'requests');
    case 'pythonHttpx':
      return snippetPython(request, headers, body, 'httpx');
    case 'go':
      return snippetGo(request, headers, body);
    case 'rust':
      return snippetRust(request, headers, body);
    case 'raw':
      return snippetRaw(request, headers, body);
    case 'pytest':
      return snippetPytest(request, headers, body);
    case 'jest':
      return snippetJest(request, headers, body);
    case 'goTest':
      return snippetGoTest(request, headers, body);
  }
}

// ---------------------------------------------------------------------------
// Response diff
// ---------------------------------------------------------------------------

export interface DiffExchange {
  method: string;
  path?: string;
  url?: string;
  status: number;
  durationMs: number;
  responseHeaders: HeaderInput;
}

function diffHeaderLines(previous: HeaderMap, current: HeaderMap): string[] {
  const lines: string[] = [];
  const previousLower = new Map(Object.entries(previous).map(([k, v]) => [k.toLowerCase(), [k, v] as const]));
  const currentLower = new Map(Object.entries(current).map(([k, v]) => [k.toLowerCase(), [k, v] as const]));
  for (const [key, value] of Object.entries(previous)) {
    const other = currentLower.get(key.toLowerCase());
    if (!other) lines.push(`- ${key}: ${value}`);
    else if (other[1] !== value) {
      lines.push(`- ${key}: ${value}`);
      lines.push(`+ ${other[0]}: ${other[1]}`);
    }
  }
  for (const [key, value] of Object.entries(current)) {
    if (!previousLower.has(key.toLowerCase())) lines.push(`+ ${key}: ${value}`);
  }
  return lines;
}

function diffBodyText(previous: string, current: string, maxLines = 800): string {
  if (previous === current) return '(no body changes)';
  const leftAll = previous === '' ? [''] : previous.split('\n');
  const rightAll = current === '' ? [''] : current.split('\n');
  const truncated = leftAll.length > maxLines || rightAll.length > maxLines;
  const a = leftAll.slice(0, maxLines);
  const b = rightAll.slice(0, maxLines);
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] =
        a[i] === b[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: string[] = ['--- previous', '+++ current'];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      out.push(` ${a[i]}`);
      i += 1;
      j += 1;
    } else if (j < m && (i === n || dp[i][j + 1] >= dp[i + 1][j])) {
      out.push(`+${b[j]}`);
      j += 1;
    } else if (i < n) {
      out.push(`-${a[i]}`);
      i += 1;
    }
  }
  if (truncated) out.push(`… [diff truncated at ${maxLines} lines]`);
  return out.join('\n');
}

function diffPath(exchange: DiffExchange): string {
  if (exchange.path) return exchange.path;
  if (exchange.url) {
    try {
      const parsed = new URL(exchange.url);
      return `${parsed.pathname}${parsed.search}`;
    } catch {
      return exchange.url;
    }
  }
  return '';
}

export function buildResponseDiff(options: {
  previous: DiffExchange;
  current: DiffExchange;
  previousBody?: string | null;
  currentBody?: string | null;
}): string {
  const { previous, current } = options;
  const lines: string[] = [];
  lines.push(
    `Previous: ${previous.method} ${diffPath(previous)}  ${previous.status}  ${previous.durationMs} ms`,
  );
  lines.push(
    `Current:  ${current.method} ${diffPath(current)}  ${current.status}  ${current.durationMs} ms`,
  );
  lines.push('');
  lines.push(
    previous.status !== current.status
      ? `Status: ${previous.status} -> ${current.status}`
      : `Status: ${current.status} (unchanged)`,
  );
  const headers = diffHeaderLines(
    headersToMap(previous.responseHeaders),
    headersToMap(current.responseHeaders),
  );
  lines.push('', 'Headers');
  lines.push(headers.length === 0 ? '(no header changes)' : headers.join('\n'));
  lines.push('', 'Body');
  lines.push(diffBodyText(options.previousBody ?? '', options.currentBody ?? ''));
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Diagnosis and local explanation
// ---------------------------------------------------------------------------

export type FindingSeverity = 'info' | 'warning' | 'error';

export interface ExchangeFinding {
  title: string;
  detail: string;
  severity: FindingSeverity;
}

export interface ExchangeEvidence {
  label: string;
  value: string;
}

export interface ExchangeExplanation {
  headline: string;
  summary: string;
  likelyCause: string;
  evidence: ExchangeEvidence[];
  nextSteps: string[];
  findings: ExchangeFinding[];
  localOnly: true;
  toPlainText(): string;
  toPromptText(): string;
}

function lowerHeaders(headers: HeaderMap): Map<string, string> {
  return new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
}

function looksLikeErrorBody(body: string): boolean {
  if (!body) return false;
  const lower = body.toLowerCase();
  return (
    lower.includes('"error"') ||
    lower.includes('"exception"') ||
    lower.includes('"failed"') ||
    lower.includes('stack trace')
  );
}

export function diagnoseExchange(exchange: ExchangeLike): ExchangeFinding[] {
  const normalized = normalizeExchange(exchange);
  const findings: ExchangeFinding[] = [];
  const status = normalized.status;
  const request = lowerHeaders(normalized.requestHeaders);
  const response = lowerHeaders(normalized.responseHeaders);
  const body = normalized.responseBody;

  if (status === 0) {
    findings.push({
      title: 'Request did not complete',
      detail:
        'No status was captured. Check the desktop connection and the upstream error shown in the row.',
      severity: 'warning',
    });
  } else if (status >= 500) {
    findings.push({
      title: `Server error (${status})`,
      detail:
        'The origin returned a server error. Check the response body and the origin logs; this is usually not a client-side bug.',
      severity: 'error',
    });
  } else if (status === 401 || status === 403) {
    const challenge = response.get('www-authenticate');
    findings.push({
      title: status === 401 ? 'Authentication required' : 'Forbidden',
      detail: challenge
        ? `Authentication challenge: ${challenge}`
        : 'The request was rejected. Check the Authorization header, token expiry and the account permissions.',
      severity: 'error',
    });
  } else if (status === 404) {
    findings.push({
      title: 'Endpoint not found',
      detail:
        'Check the path, base URL and API version. A proxy or gateway may also be rewriting the route.',
      severity: 'warning',
    });
  } else if (status === 429) {
    const retry = response.get('retry-after');
    findings.push({
      title: 'Rate limited',
      detail: retry
        ? `Retry after ${retry}.`
        : 'The origin is throttling requests. Add backoff or check the rate-limit headers.',
      severity: 'warning',
    });
  } else if (status >= 400) {
    findings.push({
      title: `Client error (${status})`,
      detail:
        'The origin rejected the request. Check the body, query and headers against the API contract.',
      severity: 'warning',
    });
  }

  const location = response.get('location');
  if (status >= 300 && status < 400 && location) {
    let loops = false;
    try {
      const target = new URL(location, normalized.url);
      const current = new URL(normalized.url);
      loops = target.pathname === current.pathname && target.host === current.host;
    } catch {
      loops = false;
    }
    findings.push({
      title: loops ? 'Redirect loop' : `Redirect (${status})`,
      detail: loops
        ? 'The response redirects to the same path. Check the server or your rules for a redirect loop.'
        : `Location: ${location}. The client will follow this automatically.`,
      severity: loops ? 'error' : 'info',
    });
  }

  const origin = request.get('origin');
  if (origin) {
    const allowOrigin = response.get('access-control-allow-origin');
    const allowCredentials = response.get('access-control-allow-credentials');
    if (!allowOrigin) {
      findings.push({
        title: 'CORS header missing',
        detail:
          'The request has an Origin header but the response has no Access-Control-Allow-Origin. A browser will block the response.',
        severity: 'warning',
      });
    } else if (allowOrigin === '*' && allowCredentials?.toLowerCase() === 'true') {
      findings.push({
        title: 'CORS wildcard with credentials',
        detail:
          'Access-Control-Allow-Origin: * cannot be used with credentials. Echo the specific Origin instead.',
        severity: 'warning',
      });
    }
  }

  const setCookie = response.get('set-cookie');
  if (setCookie) {
    const lower = setCookie.toLowerCase();
    const https = normalized.scheme.toLowerCase() === 'https' || normalized.host.includes('://https');
    if (https && !lower.includes('secure')) {
      findings.push({
        title: 'Cookie missing Secure',
        detail:
          'A Set-Cookie on HTTPS does not include Secure. The cookie can be sent over plain HTTP.',
        severity: 'warning',
      });
    }
    if (!lower.includes('httponly')) {
      findings.push({
        title: 'Cookie missing HttpOnly',
        detail:
          'The cookie is readable from JavaScript. Use HttpOnly for session cookies unless the client needs access.',
        severity: 'info',
      });
    }
    if (lower.includes('samesite=none') && !lower.includes('secure')) {
      findings.push({
        title: 'SameSite=None without Secure',
        detail: 'Browsers reject SameSite=None cookies that are not Secure.',
        severity: 'error',
      });
    }
  }

  const contentType = response.get('content-type') ?? '';
  const trimmed = body.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    if (!contentType.toLowerCase().includes('json')) {
      findings.push({
        title: 'JSON body with a non-JSON content type',
        detail: contentType
          ? `Content-Type is "${contentType}" but the body looks like JSON.`
          : 'The response body looks like JSON but Content-Type is missing.',
        severity: 'info',
      });
    }
  }
  if (status >= 200 && status < 300 && looksLikeErrorBody(body)) {
    findings.push({
      title: 'Error-shaped body with a success status',
      detail:
        'The body mentions an error or exception. Some APIs return errors inside 200 responses; check the application-level result.',
      severity: 'info',
    });
  }
  if (normalized.durationMs >= 1000) {
    findings.push({
      title: `Slow request (${normalized.durationMs} ms)`,
      detail:
        'The request took over a second. Check the timeline for the phase that dominates.',
      severity: 'info',
    });
  }
  if (normalized.scheme.toLowerCase() === 'http' && !isLoopbackHost(normalized.host)) {
    findings.push({
      title: 'Plain HTTP to a remote host',
      detail:
        'Traffic is not encrypted. Use HTTPS unless this is a local development endpoint.',
      severity: 'warning',
    });
  }
  return findings;
}

export function explainExchange(exchange: ExchangeLike): ExchangeExplanation {
  const normalized = normalizeExchange(exchange);
  const findings = diagnoseExchange(exchange);
  const primary =
    findings.find((item) => item.severity === 'error') ??
    findings.find((item) => item.severity === 'warning') ??
    findings.find((item) => item.severity === 'info') ??
    null;
  const request = lowerHeaders(normalized.requestHeaders);
  const response = lowerHeaders(normalized.responseHeaders);
  const safeUrl = redactUrl(normalized.url).value;
  const status = normalized.status;
  const outcome = status === 0 ? 'did not complete' : `returned ${status}`;
  const contentType = response.get('content-type');
  const slowest = normalized.timings.length
    ? normalized.timings.reduce((a, b) => (a.ms >= b.ms ? a : b))
    : null;
  const evidence: ExchangeEvidence[] = [
    { label: 'Request', value: `${normalized.method} ${safeUrl}` },
    { label: 'Outcome', value: status === 0 ? 'No response status' : `HTTP ${status}` },
    {
      label: 'Duration',
      value: `${normalized.durationMs} ms${slowest ? ` · slowest: ${slowest.label} (${slowest.ms} ms)` : ''}`,
    },
    { label: 'Protocol', value: normalized.protocol || 'not reported' },
    { label: 'Response type', value: contentType || 'not declared' },
  ];
  if (request.has('authorization')) {
    evidence.push({ label: 'Authorization', value: 'present (value not shown)' });
  }
  if (request.has('cookie')) {
    evidence.push({ label: 'Request cookie', value: 'present (value not shown)' });
  }
  if (response.has('set-cookie')) {
    evidence.push({ label: 'Set-Cookie', value: 'present (value not shown)' });
  }
  if (response.get('retry-after') !== undefined) {
    evidence.push({ label: 'Retry-After', value: response.get('retry-after') ?? '' });
  }
  if (response.get('location') !== undefined) {
    evidence.push({ label: 'Location', value: redactUrl(response.get('location') ?? '').value });
  }
  if (response.get('access-control-allow-origin') !== undefined) {
    evidence.push({
      label: 'CORS allow origin',
      value: response.get('access-control-allow-origin') ?? '',
    });
  }
  evidence.push({
    label: 'Response body',
    value: normalized.responseBody.trim().length === 0
      ? 'empty'
      : `${normalized.responseBody.length} characters captured`,
  });

  const headline =
    primary?.title ??
    (status >= 200 && status < 300 ? 'No obvious issue detected' : 'Exchange captured');
  const summary = `${normalized.method} ${safeUrl} ${outcome} in ${normalized.durationMs} ms.${contentType ? ` Response type: ${contentType}.` : ''}`;
  let likelyCause: string;
  if (primary) {
    likelyCause = primary.detail;
    if (primary.title.startsWith('Redirect')) {
      const location = response.get('location');
      if (location) {
        const safe = redactUrl(location).value;
        if (primary.title === 'Redirect loop') {
          likelyCause = `The response redirects to the same path (${safe}). Check the server or your rules for a redirect loop.`;
        } else {
          likelyCause = `Location: ${safe}. The client will follow this automatically.`;
        }
      }
    }
  } else if (status >= 200 && status < 300) {
    likelyCause =
      'Nothing in the captured status, headers or body points to a server or protocol problem. If the client still fails, the issue is likely in response parsing, schema validation or application state.';
  } else {
    likelyCause =
      'The capture contains too little information to name a cause. Check the status, timing and body panes for the first failing detail.';
  }

  const steps: string[] = [];
  const add = (step: string) => {
    if (!steps.includes(step) && steps.length < 6) steps.push(step);
  };
  if (status === 0) {
    add('Check the daemon connection and the upstream error shown on the row.');
    add('Retry the request once and compare the new row.');
  } else if (status >= 500) {
    add('Open the response body and look for an error code or request id.');
    add('Compare with a successful request to the same endpoint.');
    add('Check origin or gateway logs for the matching request id.');
  } else if (status === 401 || status === 403) {
    add('Inspect the Authorization header and JWT expiry in the Session section.');
    add('Confirm the account has permission for this route and tenant.');
    add('Replay with a known-good token or cookie to isolate the credential.');
  } else if (status === 404) {
    add('Verify the path, base URL and API version against the API contract.');
    add('Check whether a gateway or mock rule is rewriting the route.');
  } else if (status === 429) {
    const retry = response.get('retry-after');
    add(retry ? `Retry after ${retry}; add backoff to the client.` : 'Read the rate-limit headers and add backoff.');
  } else if (status >= 300 && status < 400) {
    add('Check the Location target and whether the client follows redirects.');
    add('Look for a redirect loop or an auth redirect that drops the body.');
  } else if (status >= 400) {
    add('Compare the request body, query and headers with the API contract.');
    add('Check validation errors in the response body.');
  }
  if (findings.some((finding) => finding.title.includes('CORS'))) {
    add('Compare the request Origin with Access-Control-Allow-Origin.');
    add('If credentials are used, echo the exact Origin instead of *.');
  }
  if (normalized.durationMs >= 1000) {
    add('Use the timeline to find the dominant phase before changing code.');
  }
  if (normalized.scheme.toLowerCase() === 'http') {
    add('Repeat over HTTPS if this is not a local development endpoint.');
  }
  if (steps.length === 0) {
    add('Send the request to the API client and replay it with one change.');
    add('Validate the response against the OpenAPI contract.');
    add('Add a regression test or mock from this captured exchange.');
  }

  const render = (includeFooter: boolean): string => {
    const out: string[] = [];
    out.push('HTK local explanation', headline, '', summary, '', 'Likely cause', likelyCause, '', 'Evidence');
    for (const item of evidence) out.push(`- ${item.label}: ${item.value}`);
    out.push('', 'Next checks');
    steps.forEach((step, index) => out.push(`${index + 1}. ${step}`));
    if (includeFooter) {
      out.push(
        '',
        'Generated locally by HTK from the captured request/response. No data left this machine.',
      );
    }
    return out.join('\n').trimEnd();
  };

  return {
    headline,
    summary,
    likelyCause,
    evidence,
    nextSteps: steps,
    findings,
    localOnly: true,
    toPlainText: () => render(true),
    toPromptText: () => render(false),
  };
}

// ---------------------------------------------------------------------------
// OpenAPI contract parsing and validation
// ---------------------------------------------------------------------------

export type ContractSeverity = 'info' | 'warning' | 'error';

export interface ContractFinding {
  title: string;
  detail: string;
  severity: ContractSeverity;
}

export interface ContractRequest {
  method: string;
  url: string;
  status: number;
  requestHeaders?: HeaderInput;
  responseHeaders?: HeaderInput;
  requestBody?: string | null;
  responseBody?: string | null;
}

export interface ContractValidation {
  specTitle: string;
  operation: string | null;
  findings: ContractFinding[];
  matched: boolean;
  clean: boolean;
}

type JsonMap = Record<string, unknown>;

function asMap(value: unknown): JsonMap {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as JsonMap;
  }
  return {};
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asText(value: unknown): string {
  return value === null || value === undefined ? '' : String(value);
}

// --- Minimal YAML 1.2 subset parser (maps, sequences, scalars, flow) --------

interface YamlLine {
  indent: number;
  text: string;
}

function stripYamlComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function parseYamlScalar(raw: string): unknown {
  const value = raw.trim();
  if (value === '' || value === '~' || /^null$/i.test(value)) return null;
  if (/^(true|false)$/i.test(value)) return value.toLowerCase() === 'true';
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)) {
    const num = Number(value);
    if (Number.isFinite(num)) return num;
  }
  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.startsWith('[') && value.endsWith(']')) {
    return splitFlow(value.slice(1, -1)).map(parseYamlScalar);
  }
  if (value.startsWith('{') && value.endsWith('}')) {
    const result: JsonMap = {};
    for (const part of splitFlow(value.slice(1, -1))) {
      const colon = findFlowColon(part);
      if (colon < 0) continue;
      const key = asText(parseYamlScalar(part.slice(0, colon)));
      result[key] = parseYamlScalar(part.slice(colon + 1));
    }
    return result;
  }
  return value;
}

function splitFlow(text: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && quote === '"') {
        current += text[i + 1] ?? '';
        i += 1;
      } else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === '[' || ch === '{') {
      depth += 1;
      current += ch;
    } else if (ch === ']' || ch === '}') {
      depth -= 1;
      current += ch;
    } else if (ch === ',' && depth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function findFlowColon(text: string): number {
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '[' || ch === '{') depth += 1;
    else if (ch === ']' || ch === '}') depth -= 1;
    else if (ch === ':' && depth === 0) return i;
  }
  return -1;
}

export function parseYamlSubset(source: string): unknown {
  const lines: YamlLine[] = [];
  for (const raw of source.replace(/\r\n/g, '\n').split('\n')) {
    const cleaned = stripYamlComment(raw);
    if (!cleaned.trim()) continue;
    if (cleaned.trim() === '---' || cleaned.trim() === '...') continue;
    const indent = cleaned.length - cleaned.trimStart().length;
    lines.push({ indent, text: cleaned.trim() });
  }
  if (lines.length === 0) return null;
  let index = 0;

  const parseBlock = (minIndent: number): unknown => {
    if (index >= lines.length) return null;
    const first = lines[index];
    if (first.indent < minIndent) return null;
    if (first.text.startsWith('- ') || first.text === '-') {
      const arr: unknown[] = [];
      const baseIndent = first.indent;
      while (index < lines.length && lines[index].indent === baseIndent) {
        const line = lines[index];
        if (!line.text.startsWith('-')) break;
        const rest = line.text.slice(1).trim();
        index += 1;
        if (!rest) {
          arr.push(index < lines.length && lines[index].indent > baseIndent ? parseBlock(lines[index].indent) : null);
        } else {
          const colon = findFlowColon(rest);
          if (colon > 0 && !rest.startsWith('{') && !rest.startsWith('[') && !rest.startsWith('"') && !rest.startsWith("'")) {
            const key = asText(parseYamlScalar(rest.slice(0, colon)));
            const valueText = rest.slice(colon + 1).trim();
            const obj: JsonMap = {};
            if (valueText) obj[key] = parseYamlScalar(valueText);
            else if (index < lines.length && lines[index].indent > baseIndent) obj[key] = parseBlock(lines[index].indent);
            else obj[key] = null;
            while (index < lines.length && lines[index].indent > baseIndent) {
              const subIndent = lines[index].indent;
              const subLine = lines[index];
              const subColon = findFlowColon(subLine.text);
              if (subColon <= 0 || subLine.text.startsWith('-')) break;
              index += 1;
              const subKey = asText(parseYamlScalar(subLine.text.slice(0, subColon)));
              const subValue = subLine.text.slice(subColon + 1).trim();
              if (subValue) obj[subKey] = parseYamlScalar(subValue);
              else if (index < lines.length && lines[index].indent > subIndent) {
                obj[subKey] = parseBlock(lines[index].indent);
              } else obj[subKey] = null;
            }
            arr.push(obj);
          } else {
            arr.push(parseYamlScalar(rest));
          }
        }
      }
      return arr;
    }
    const obj: JsonMap = {};
    const baseIndent = first.indent;
    while (index < lines.length && lines[index].indent === baseIndent) {
      const line = lines[index];
      if (line.text.startsWith('-')) break;
      const colon = findFlowColon(line.text);
      if (colon < 0) break;
      const key = asText(parseYamlScalar(line.text.slice(0, colon)));
      const valueText = line.text.slice(colon + 1).trim();
      index += 1;
      if (valueText) {
        obj[key] = parseYamlScalar(valueText);
      } else if (index < lines.length && lines[index].indent > baseIndent) {
        obj[key] = parseBlock(lines[index].indent);
      } else if (index < lines.length && lines[index].indent === baseIndent && lines[index].text.startsWith('-')) {
        obj[key] = parseBlock(baseIndent);
      } else {
        obj[key] = null;
      }
    }
    return obj;
  };

  return parseBlock(lines[0].indent);
}

export interface OpenApiOperationSummary {
  method: string;
  path: string;
  operationId: string;
  summary: string;
}

export class OpenApiContract {
  private constructor(
    private readonly root: JsonMap,
    readonly title: string,
    readonly version: string,
  ) {}

  static parse(document: string): OpenApiContract {
    const trimmed = document.trim();
    if (!trimmed) throw new Error('OpenAPI document is empty.');
    let decoded: unknown;
    if (trimmed.startsWith('{')) {
      try {
        decoded = JSON.parse(trimmed);
      } catch (error) {
        throw new Error(`OpenAPI document is not valid JSON: ${String(error)}`);
      }
    } else {
      try {
        decoded = parseYamlSubset(trimmed);
      } catch (error) {
        throw new Error(`OpenAPI document is not valid YAML: ${String(error)}`);
      }
    }
    const root = asMap(decoded);
    const version = asText(root.openapi).trim();
    if (!version || !version.startsWith('3.')) {
      throw new Error('Not an OpenAPI 3 document (missing or unsupported "openapi" field).');
    }
    const info = asMap(root.info);
    const title = asText(info.title).trim() || 'OpenAPI document';
    return new OpenApiContract(root, title, version);
  }

  operations(): OpenApiOperationSummary[] {
    const result: OpenApiOperationSummary[] = [];
    const paths = asMap(this.root.paths);
    const methods = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
    for (const [path, rawItem] of Object.entries(paths)) {
      if (path.startsWith('x-')) continue;
      const item = this.resolve(asMap(rawItem));
      for (const method of methods) {
        const op = asMap(item[method]);
        if (Object.keys(op).length === 0) continue;
        result.push({
          method: method.toUpperCase(),
          path,
          operationId: asText(op.operationId),
          summary: asText(op.summary),
        });
      }
    }
    return result;
  }

  validate(request: ContractRequest): ContractValidation {
    const findings: ContractFinding[] = [];
    let uri: URL;
    try {
      uri = new URL(request.url);
    } catch {
      return {
        specTitle: this.title,
        operation: null,
        findings: [
          {
            title: 'Invalid request URL',
            detail: 'The captured URL could not be parsed.',
            severity: 'error',
          },
        ],
        matched: false,
        clean: false,
      };
    }
    const paths = asMap(this.root.paths);
    const candidates = this.pathCandidates(uri.pathname);
    let matchedTemplate: string | null = null;
    let pathItem: JsonMap = {};
    for (const [template, rawItem] of Object.entries(paths)) {
      if (template.startsWith('x-')) continue;
      for (const candidate of candidates) {
        if (matchPath(template, candidate)) {
          matchedTemplate = template;
          pathItem = this.resolve(asMap(rawItem));
          break;
        }
      }
      if (matchedTemplate) break;
    }
    if (!matchedTemplate) {
      return {
        specTitle: this.title,
        operation: null,
        findings: [
          {
            title: 'Path not documented',
            detail: `No OpenAPI path matches ${uri.pathname}. Check the base URL and API version.`,
            severity: 'error',
          },
        ],
        matched: false,
        clean: false,
      };
    }
    const method = request.method.toLowerCase();
    const operation = this.resolve(asMap(pathItem[method]));
    if (Object.keys(operation).length === 0) {
      return {
        specTitle: this.title,
        operation: null,
        findings: [
          {
            title: 'Method not documented',
            detail: `${request.method.toUpperCase()} ${matchedTemplate} is not in the OpenAPI document.`,
            severity: 'error',
          },
        ],
        matched: false,
        clean: false,
      };
    }
    const label = `${request.method.toUpperCase()} ${matchedTemplate}`;
    this.checkRequiredParameters(pathItem, operation, uri, headersToMap(request.requestHeaders), findings);
    this.checkRequestBody(operation, request, findings);
    this.checkResponse(operation, request, findings);
    return {
      specTitle: this.title,
      operation: label,
      findings,
      matched: true,
      clean: findings.length === 0,
    };
  }

  private pathCandidates(path: string): string[] {
    const result = [path];
    for (const server of asList(this.root.servers)) {
      const url = asText(asMap(server).url);
      if (!url) continue;
      let serverPath = '';
      try {
        serverPath = new URL(url, 'http://localhost').pathname;
      } catch {
        serverPath = '';
      }
      if (!serverPath || serverPath === '/') continue;
      if (path.startsWith(serverPath)) {
        const stripped = path.slice(serverPath.length);
        result.push(stripped || '/');
      }
    }
    return result;
  }

  private checkRequiredParameters(
    pathItem: JsonMap,
    operation: JsonMap,
    uri: URL,
    headers: HeaderMap,
    findings: ContractFinding[],
  ): void {
    const parameters = [
      ...asList(pathItem.parameters).map((item) => this.resolve(asMap(item))),
      ...asList(operation.parameters).map((item) => this.resolve(asMap(item))),
    ];
    const lower = new Set(Object.keys(headers).map((key) => key.toLowerCase()));
    for (const parameter of parameters) {
      if (parameter.required !== true) continue;
      const location = asText(parameter.in);
      const name = asText(parameter.name);
      if (!name) continue;
      let present: boolean;
      switch (location) {
        case 'query':
          present = uri.searchParams.has(name);
          break;
        case 'header':
          present = lower.has(name.toLowerCase());
          break;
        case 'cookie':
          present = false;
          break;
        default:
          present = true;
      }
      if (!present) {
        findings.push({
          title: `Missing required ${location} parameter`,
          detail: `"${name}" is required by the OpenAPI operation.`,
          severity: 'error',
        });
      }
    }
  }

  private checkRequestBody(
    operation: JsonMap,
    request: ContractRequest,
    findings: ContractFinding[],
  ): void {
    if (!request.requestBody) return;
    const requestBody = this.resolve(asMap(operation.requestBody));
    if (Object.keys(requestBody).length === 0) {
      findings.push({
        title: 'Request body not documented',
        detail: 'The captured request has a body but the operation documents no requestBody.',
        severity: 'warning',
      });
      return;
    }
    const content = asMap(requestBody.content);
    const contentType = headerValue(request.requestHeaders, 'content-type');
    const entry = contentEntry(content, contentType);
    if (!entry) {
      findings.push({
        title: 'Request content type not documented',
        detail: contentType
          ? `"${contentType}" is not documented for this operation.`
          : 'The request has no Content-Type and the operation documents no matching media type.',
        severity: 'warning',
      });
      return;
    }
    const schema = this.resolve(asMap(entry.schema));
    if (Object.keys(schema).length === 0) return;
    const value = parseBodyForMedia(request.requestBody, entry.mediaType);
    if (value === undefined) {
      findings.push({
        title: `Request body is not valid ${entry.mediaType}`,
        detail: 'Could not parse the captured request body.',
        severity: 'error',
      });
      return;
    }
    this.validateSchema(schema, value, 'request', findings, 0);
  }

  private checkResponse(
    operation: JsonMap,
    request: ContractRequest,
    findings: ContractFinding[],
  ): void {
    const responses = asMap(operation.responses);
    const statusKey = String(request.status);
    const classKey = `${Math.floor(request.status / 100)}XX`;
    const responseEntry = responses[statusKey] ?? responses[classKey] ?? responses.default;
    if (responseEntry === undefined) {
      findings.push({
        title: 'Status not documented',
        detail: `HTTP ${request.status} is not listed in the operation responses.`,
        severity: 'warning',
      });
      return;
    }
    const response = this.resolve(asMap(responseEntry));
    const content = asMap(response.content);
    if (Object.keys(content).length === 0) return;
    const contentType = headerValue(request.responseHeaders, 'content-type');
    const entry = contentEntry(content, contentType);
    if (!entry) {
      findings.push({
        title: 'Response content type not documented',
        detail: contentType
          ? `"${contentType}" is not documented for HTTP ${request.status}.`
          : 'The response has no Content-Type and the operation documents no matching media type.',
        severity: 'warning',
      });
      return;
    }
    const schema = this.resolve(asMap(entry.schema));
    if (Object.keys(schema).length === 0 || request.responseBody == null) return;
    const value = parseBodyForMedia(request.responseBody, entry.mediaType);
    if (value === undefined) {
      findings.push({
        title: `Response body is not valid ${entry.mediaType}`,
        detail: 'Could not parse the captured response body.',
        severity: 'error',
      });
      return;
    }
    this.validateSchema(schema, value, 'response', findings, 0);
  }

  private resolve(node: JsonMap): JsonMap {
    let current = node;
    for (let depth = 0; depth < 32; depth += 1) {
      const ref = asText(current.$ref);
      if (!ref.startsWith('#/')) return current;
      let target: unknown = this.root;
      for (const rawPart of ref.slice(2).split('/')) {
        const part = rawPart.replace(/~1/g, '/').replace(/~0/g, '~');
        if (!target || typeof target !== 'object' || Array.isArray(target)) return {};
        target = (target as JsonMap)[part];
      }
      current = asMap(target);
      if (Object.keys(current).length === 0) return current;
    }
    return current;
  }

  private validateSchema(
    schema: JsonMap,
    value: unknown,
    path: string,
    findings: ContractFinding[],
    depth: number,
  ): void {
    if (depth > 32 || Object.keys(schema).length === 0) return;
    if (schema.nullable === true && value === null) return;
    for (const item of asList(schema.allOf)) {
      this.validateSchema(this.resolve(asMap(item)), value, path, findings, depth + 1);
    }
    for (const key of ['anyOf', 'oneOf'] as const) {
      const alternatives = asList(schema[key]);
      if (alternatives.length > 0 && !this.anySchemaPasses(alternatives, value, depth)) {
        findings.push({
          title: 'Value does not match any allowed schema',
          detail: `Path: ${path}.`,
          severity: 'error',
        });
      }
    }
    const types: string[] = [];
    if (typeof schema.type === 'string' && schema.type) types.push(schema.type);
    else if (Array.isArray(schema.type)) {
      for (const item of schema.type) if (typeof item === 'string' && item) types.push(item);
    }
    if (types.length === 0 && (schema.properties !== undefined || schema.required !== undefined)) {
      types.push('object');
    }
    if (types.length === 0 && schema.items !== undefined) types.push('array');
    if (types.length > 0 && !types.some((type) => matchesSchemaType(type, value))) {
      findings.push({
        title: 'Unexpected type',
        detail: `Path: ${path}. Expected ${types.join(' or ')}, got ${typeOf(value)}.`,
        severity: 'error',
      });
      return;
    }
    const enumValues = asList(schema.enum);
    if (enumValues.length > 0 && !enumValues.some((item) => deepEqual(item, value))) {
      findings.push({
        title: 'Value not in enum',
        detail: `Path: ${path}. Got ${JSON.stringify(value)}.`,
        severity: 'error',
      });
    }
    if (types.includes('object') && value && typeof value === 'object' && !Array.isArray(value)) {
      const object = value as JsonMap;
      const properties = asMap(schema.properties);
      for (const name of asList(schema.required)) {
        const key = asText(name);
        if (key && !(key in object)) {
          findings.push({
            title: 'Missing required property',
            detail: `Path: ${path}.${key} is required by the schema.`,
            severity: 'error',
          });
        }
      }
      for (const [key, rawSchema] of Object.entries(properties)) {
        if (!(key in object)) continue;
        this.validateSchema(this.resolve(asMap(rawSchema)), object[key], `${path}.${key}`, findings, depth + 1);
      }
    }
    if (types.includes('array') && Array.isArray(value)) {
      const items = this.resolve(asMap(schema.items));
      value.forEach((item, index) => {
        this.validateSchema(items, item, `${path}[${index}]`, findings, depth + 1);
      });
    }
  }

  private anySchemaPasses(schemas: unknown[], value: unknown, depth: number): boolean {
    for (const item of schemas) {
      const findings: ContractFinding[] = [];
      this.validateSchema(this.resolve(asMap(item)), value, 'value', findings, depth + 1);
      if (findings.length === 0) return true;
    }
    return false;
  }
}

function matchPath(template: string, path: string): boolean {
  if (template === path) return true;
  const pattern = template
    .split('/')
    .map((segment) =>
      segment.startsWith('{') && segment.endsWith('}') ? '[^/]+' : escapeRegExp(segment),
    )
    .join('/');
  try {
    return new RegExp(`^${pattern}$`).test(path);
  } catch {
    return false;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function contentEntry(
  content: JsonMap,
  contentType: string | null,
): { mediaType: string; schema: unknown } | null {
  const keys = Object.keys(content);
  if (keys.length === 0) return null;
  const type = (contentType ?? '').toLowerCase().split(';')[0].trim();
  if (type) {
    for (const key of keys) {
      const candidate = key.toLowerCase();
      if (
        candidate === type ||
        candidate === '*/*' ||
        (candidate.endsWith('/*') && type.startsWith(candidate.slice(0, -1)))
      ) {
        return { mediaType: key, schema: asMap(asMap(content[key]).schema) };
      }
    }
    return null;
  }
  const first = keys[0];
  return { mediaType: first, schema: asMap(asMap(content[first]).schema) };
}

function parseBodyForMedia(body: string, mediaType: string): unknown {
  const type = mediaType.toLowerCase();
  if (type.includes('json') || type.endsWith('+json')) {
    try {
      return JSON.parse(body);
    } catch {
      return undefined;
    }
  }
  if (type.includes('x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(body).entries());
  }
  return body;
}

function matchesSchemaType(type: string, value: unknown): boolean {
  switch (type) {
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return true;
  }
}

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a && b && typeof a === 'object') {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return false;
}

export function parseOpenApiDocument(document: string): OpenApiContract {
  return OpenApiContract.parse(document);
}

// ---------------------------------------------------------------------------
// Proto schema parser
// ---------------------------------------------------------------------------

export class ProtoSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtoSchemaError';
  }
}

export interface ProtoField {
  name: string;
  number: number;
  type: string;
  label: string;
  mapKey?: string;
  mapValue?: string;
}

export interface ProtoMessage {
  name: string;
  fullName: string;
  fields: ProtoField[];
  nested: string[];
  enums: string[];
}

export interface ProtoEnum {
  name: string;
  fullName: string;
  values: { name: string; number: number }[];
}

export interface ProtoRpc {
  name: string;
  input: string;
  output: string;
  clientStreaming: boolean;
  serverStreaming: boolean;
  service: string;
}

export interface ProtoService {
  name: string;
  fullName: string;
  rpcs: ProtoRpc[];
}

export interface ParsedProtoSchema {
  package: string;
  messages: ProtoMessage[];
  enums: ProtoEnum[];
  services: ProtoService[];
  messageNames: string[];
}

interface ProtoToken {
  value: string;
  kind: 'ident' | 'number' | 'string' | 'symbol';
}

function tokenizeProto(source: string): ProtoToken[] {
  let text = source.replace(/\/\*[\s\S]*?\*\//g, ' ');
  text = text.replace(/\/\/[^\n]*/g, ' ');
  const tokens: ProtoToken[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let value = '';
      i += 1;
      while (i < text.length && text[i] !== quote) {
        if (text[i] === '\\' && i + 1 < text.length) {
          value += text[i + 1];
          i += 2;
        } else {
          value += text[i];
          i += 1;
        }
      }
      i += 1;
      tokens.push({ value, kind: 'string' });
      continue;
    }
    if (/[A-Za-z_.]/.test(ch)) {
      let value = '';
      while (i < text.length && /[A-Za-z0-9_.]/.test(text[i])) {
        value += text[i];
        i += 1;
      }
      tokens.push({ value, kind: 'ident' });
      continue;
    }
    if (/[0-9-]/.test(ch) && (ch !== '-' || /[0-9]/.test(text[i + 1] ?? ''))) {
      let value = '';
      while (i < text.length && /[0-9a-fA-FxX.]/.test(text[i])) {
        value += text[i];
        i += 1;
      }
      tokens.push({ value, kind: 'number' });
      continue;
    }
    tokens.push({ value: ch, kind: 'symbol' });
    i += 1;
  }
  return tokens;
}

export function parseProtoSchema(source: string): ParsedProtoSchema {
  const tokens = tokenizeProto(source);
  if (tokens.length === 0) throw new ProtoSchemaError('The .proto file is empty.');
  let index = 0;
  const peek = () => tokens[index];
  const next = () => tokens[index++];
  const expect = (value: string) => {
    const token = next();
    if (!token || token.value !== value) {
      throw new ProtoSchemaError(`Expected "${value}" near "${token?.value ?? 'end of file'}".`);
    }
  };
  const skipBlock = () => {
    expect('{');
    let depth = 1;
    while (index < tokens.length && depth > 0) {
      const token = next();
      if (token.value === '{') depth += 1;
      else if (token.value === '}') depth -= 1;
    }
  };
  const skipStatement = () => {
    while (index < tokens.length) {
      const token = next();
      if (token.value === ';') return;
      if (token.value === '{') {
        let depth = 1;
        while (index < tokens.length && depth > 0) {
          const inner = next();
          if (inner.value === '{') depth += 1;
          else if (inner.value === '}') depth -= 1;
        }
        return;
      }
    }
  };
  const skipFieldOptions = () => {
    if (peek()?.value !== '[') return;
    expect('[');
    let depth = 1;
    while (index < tokens.length && depth > 0) {
      const token = next();
      if (token.value === '[') depth += 1;
      else if (token.value === ']') depth -= 1;
    }
  };

  let pkg = '';
  const messages: ProtoMessage[] = [];
  const enums: ProtoEnum[] = [];
  const services: ProtoService[] = [];

  const parseEnum = (scope: string[]): ProtoEnum => {
    const nameToken = next();
    if (!nameToken || nameToken.kind !== 'ident') {
      throw new ProtoSchemaError('Enum name expected.');
    }
    const name = nameToken.value;
    const fullName = [...scope, name].join('.');
    const values: { name: string; number: number }[] = [];
    expect('{');
    while (index < tokens.length && peek()?.value !== '}') {
      const token = next();
      if (!token) break;
      if (token.value === ';') continue;
      if (token.value === 'option' || token.value === 'reserved') {
        skipStatement();
        continue;
      }
      if (token.kind !== 'ident') {
        skipStatement();
        continue;
      }
      if (peek()?.value === '=') {
        next();
        const numberToken = next();
        const number = Number.parseInt(numberToken?.value ?? '', 10);
        if (!Number.isFinite(number)) {
          throw new ProtoSchemaError(`Invalid enum value near ${token.value}.`);
        }
        values.push({ name: token.value, number });
        skipFieldOptions();
        if (peek()?.value === ';') next();
      } else {
        skipStatement();
      }
    }
    if (peek()?.value === '}') next();
    const result = { name, fullName, values };
    enums.push(result);
    return result;
  };

  const parseMessage = (scope: string[]): ProtoMessage => {
    const nameToken = next();
    if (!nameToken || nameToken.kind !== 'ident') {
      throw new ProtoSchemaError('Message name expected.');
    }
    const name = nameToken.value;
    const fullName = [...scope, name].join('.');
    const fields: ProtoField[] = [];
    const nested: string[] = [];
    const nestedEnums: string[] = [];
    expect('{');
    while (index < tokens.length && peek()?.value !== '}') {
      const token = peek();
      if (!token) break;
      if (token.value === ';') {
        next();
        continue;
      }
      if (token.value === 'message') {
        next();
        const child = parseMessage([...scope, name]);
        nested.push(child.fullName);
        continue;
      }
      if (token.value === 'enum') {
        next();
        const child = parseEnum([...scope, name]);
        nestedEnums.push(child.fullName);
        continue;
      }
      if (token.value === 'option' || token.value === 'reserved' || token.value === 'extensions' || token.value === 'extend') {
        next();
        skipStatement();
        continue;
      }
      if (token.value === 'oneof') {
        next();
        if (peek()?.kind === 'ident') next();
        expect('{');
        while (index < tokens.length && peek()?.value !== '}') {
          if (peek()?.value === ';') {
            next();
            continue;
          }
          if (peek()?.value === 'option') {
            next();
            skipStatement();
            continue;
          }
          const field = parseField([]);
          if (field) fields.push(field);
        }
        if (peek()?.value === '}') next();
        continue;
      }
      if (token.value === 'map') {
        next();
        expect('<');
        const key = next()?.value ?? '';
        expect(',');
        let valueType = next()?.value ?? '';
        while (peek()?.value === '.' && peek()?.kind === 'ident') {
          valueType += next()?.value ?? '';
        }
        expect('>');
        const fieldName = next()?.value ?? '';
        expect('=');
        const number = Number.parseInt(next()?.value ?? '', 10);
        skipFieldOptions();
        if (peek()?.value === ';') next();
        if (fieldName) {
          fields.push({
            name: fieldName,
            number: Number.isFinite(number) ? number : 0,
            type: `map<${key}, ${valueType}>`,
            label: 'repeated',
            mapKey: key,
            mapValue: valueType,
          });
        }
        continue;
      }
      const field = parseField([]);
      if (field) fields.push(field);
    }
    if (peek()?.value === '}') next();
    const result: ProtoMessage = { name, fullName, fields, nested, enums: nestedEnums };
    messages.push(result);
    return result;
  };

  const parseField = (labels: string[]): ProtoField | null => {
    let label = labels[0] ?? '';
    let token = next();
    if (!token) return null;
    if (token.value === 'optional' || token.value === 'repeated' || token.value === 'required') {
      label = token.value;
      token = next();
    }
    if (!token) return null;
    let type = token.value;
    while (peek()?.value === '.' && peek()?.kind === 'ident') {
      type += next()?.value ?? '';
    }
    const nameToken = next();
    if (!nameToken || nameToken.kind !== 'ident') {
      skipStatement();
      return null;
    }
    if (peek()?.value !== '=') {
      skipStatement();
      return null;
    }
    next();
    const numberToken = next();
    const number = Number.parseInt(numberToken?.value ?? '', 10);
    skipFieldOptions();
    if (peek()?.value === ';') next();
    return {
      name: nameToken.value,
      number: Number.isFinite(number) ? number : 0,
      type,
      label: label || 'singular',
    };
  };

  const parseService = (): ProtoService => {
    const nameToken = next();
    if (!nameToken || nameToken.kind !== 'ident') {
      throw new ProtoSchemaError('Service name expected.');
    }
    const name = nameToken.value;
    const fullName = pkg ? `${pkg}.${name}` : name;
    const rpcs: ProtoRpc[] = [];
    expect('{');
    while (index < tokens.length && peek()?.value !== '}') {
      const token = next();
      if (!token) break;
      if (token.value === ';') continue;
      if (token.value === 'option') {
        skipStatement();
        continue;
      }
      if (token.value !== 'rpc') {
        skipStatement();
        continue;
      }
      const rpcName = next()?.value ?? '';
      expect('(');
      let clientStreaming = false;
      if (peek()?.value === 'stream') {
        next();
        clientStreaming = true;
      }
      let input = next()?.value ?? '';
      while (peek()?.value === '.' && peek()?.kind === 'ident') {
        input += next()?.value ?? '';
      }
      expect(')');
      if (peek()?.value === 'returns') next();
      expect('(');
      let serverStreaming = false;
      if (peek()?.value === 'stream') {
        next();
        serverStreaming = true;
      }
      let output = next()?.value ?? '';
      while (peek()?.value === '.' && peek()?.kind === 'ident') {
        output += next()?.value ?? '';
      }
      expect(')');
      if (peek()?.value === '{') {
        skipBlock();
      } else if (peek()?.value === ';') {
        next();
      }
      rpcs.push({
        name: rpcName,
        input,
        output,
        clientStreaming,
        serverStreaming,
        service: fullName,
      });
    }
    if (peek()?.value === '}') next();
    const result = { name, fullName, rpcs };
    services.push(result);
    return result;
  };

  while (index < tokens.length) {
    const token = next();
    if (!token) break;
    if (token.value === ';') continue;
    if (token.value === 'syntax' || token.value === 'edition') {
      skipStatement();
      continue;
    }
    if (token.value === 'package') {
      const value = next();
      pkg = value?.value ?? '';
      if (peek()?.value === ';') next();
      continue;
    }
    if (token.value === 'import' || token.value === 'option') {
      skipStatement();
      continue;
    }
    const scope = pkg ? pkg.split('.') : [];
    if (token.value === 'message') {
      parseMessage(scope);
      continue;
    }
    if (token.value === 'enum') {
      parseEnum(scope);
      continue;
    }
    if (token.value === 'service') {
      parseService();
      continue;
    }
    if (token.value === 'extend') {
      skipStatement();
      continue;
    }
    // Unknown top-level token; skip a statement/block defensively.
    skipStatement();
  }

  return {
    package: pkg,
    messages,
    enums,
    services,
    messageNames: messages.map((message) => message.fullName),
  };
}

// ---------------------------------------------------------------------------
// HAR preview
// ---------------------------------------------------------------------------

export interface HarEntryPreview {
  index: number;
  method: string;
  url: string;
  status: number;
  statusText: string;
  mimeType: string;
  startedDateTime: string;
  durationMs: number;
  requestHeaders: { name: string; value: string }[];
  responseHeaders: { name: string; value: string }[];
  requestBodySize: number;
  responseBodySize: number;
}

export interface HarPreview {
  version: string;
  creator: string;
  entries: HarEntryPreview[];
}

export function parseHarDocument(text: string): HarPreview {
  const trimmed = text.trim();
  if (!trimmed) throw new Error('Paste a HAR document or choose a .har file.');
  let decoded: unknown;
  try {
    decoded = JSON.parse(trimmed);
  } catch (error) {
    throw new Error(`HAR document is not valid JSON: ${String(error)}`);
  }
  const root = asMap(decoded);
  const log = asMap(root.log);
  if (Object.keys(log).length === 0) {
    throw new Error('HAR document is missing its "log" object.');
  }
  const entriesRaw = asList(log.entries);
  if (!Array.isArray(log.entries)) {
    throw new Error('HAR document has no "log.entries" list.');
  }
  const entries: HarEntryPreview[] = entriesRaw.map((item, index) => {
    const entry = asMap(item);
    const request = asMap(entry.request);
    const response = asMap(entry.response);
    const content = asMap(response.content);
    const headers = (value: unknown) =>
      asList(value).map((header) => {
        const map = asMap(header);
        return { name: asText(map.name), value: asText(map.value) };
      });
    const requestHeaders = headers(request.headers);
    const responseHeaders = headers(response.headers);
    const requestBody = asMap(request.postData);
    const requestText = asText(requestBody.text);
    const responseText = asText(content.text);
    return {
      index,
      method: asText(request.method).toUpperCase() || 'GET',
      url: asText(request.url),
      status: Number(response.status) || 0,
      statusText: asText(response.statusText),
      mimeType: asText(content.mimeType),
      startedDateTime: asText(entry.startedDateTime),
      durationMs: Number(entry.time) || 0,
      requestHeaders,
      responseHeaders,
      requestBodySize:
        Number(requestBody.text ? new TextEncoder().encode(requestText).length : 0),
      responseBodySize:
        Number(content.size) ||
        new TextEncoder().encode(content.encoding === 'base64' ? '' : responseText).length,
    };
  });
  const creatorMap = asMap(log.creator);
  return {
    version: asText(log.version),
    creator: [asText(creatorMap.name), asText(creatorMap.version)]
      .filter(Boolean)
      .join(' '),
    entries,
  };
}
