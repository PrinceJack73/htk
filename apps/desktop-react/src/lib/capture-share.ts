/**
 * Redacted, shareable request reports (port of Flutter share_report.dart).
 */
import type { ExchangeRow, Header } from '@shared/contract';
import { formatBytes } from './format';
import { buildCurlCommand, headerValueOf, headersToRecord } from './capture-request';

export type ShareReportFormat = 'markdown' | 'html';

export const REDACTED_VALUE = '[redacted]';

const SENSITIVE_NAME =
  /(authorization|proxy-authorization|cookie|set-cookie|x-api[_-]?key|api[_-]?key|x-auth-token|x-access-token|x-amz-security-token|x-goog-api-key|access[_-]?token|refresh[_-]?token|token|secret|passw(or)?d|credential|private[_-]?key|client[_-]?secret|session[_-]?key)/i;

const BEARER_OR_BASIC = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;
const KEY_VALUE_SECRET =
  /(\b(?:access[_-]?token|refresh[_-]?token|token|secret|password|passwd|api[_-]?key)\b\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi;

export function isSensitiveName(name: string): boolean {
  return SENSITIVE_NAME.test(name);
}

export interface RedactedText {
  value: string;
  redactions: number;
}

export interface RedactedHeaders {
  value: Record<string, string>;
  redactions: number;
}

export interface RedactedBody {
  text: string;
  redactions: number;
  binary: boolean;
  truncated: boolean;
}

function decodeComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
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
      const userInfo = parsed.username + (parsed.password ? `:${parsed.password}` : '');
      redacted = redacted.replace(userInfo, REDACTED_VALUE);
      redactions += 1;
    }
  } catch {
    // relative / malformed URL: still redact query parameters below
  }
  const queryStart = redacted.indexOf('?');
  if (queryStart >= 0) {
    const hashStart = redacted.indexOf('#', queryStart);
    const queryEnd = hashStart < 0 ? redacted.length : hashStart;
    const query = redacted.slice(queryStart + 1, queryEnd);
    const parts = query.split('&');
    let changed = false;
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (!part) continue;
      const equals = part.indexOf('=');
      const rawName = equals < 0 ? part : part.slice(0, equals);
      const name = decodeComponentSafe(rawName);
      if (!isSensitiveName(name)) continue;
      parts[i] = `${rawName}=${REDACTED_VALUE}`;
      redactions += 1;
      changed = true;
    }
    if (changed) {
      redacted = `${redacted.slice(0, queryStart + 1)}${parts.join('&')}${redacted.slice(queryEnd)}`;
    }
  }
  return { value: redacted, redactions };
}

export function redactText(text: string): RedactedText {
  let redactions = 0;
  let output = text.replace(BEARER_OR_BASIC, (_match, scheme: string) => {
    redactions += 1;
    return `${scheme} ${REDACTED_VALUE}`;
  });
  output = output.replace(JWT, () => {
    redactions += 1;
    return REDACTED_VALUE;
  });
  output = output.replace(KEY_VALUE_SECRET, (_match, prefix: string) => {
    redactions += 1;
    return `${prefix}${REDACTED_VALUE}`;
  });
  return { value: output, redactions };
}

export function redactHeadersMap(headers: Record<string, string>): RedactedHeaders {
  let redactions = 0;
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (isSensitiveName(name)) {
      result[name] = REDACTED_VALUE;
      redactions += 1;
      continue;
    }
    const scrubbed = redactText(value);
    redactions += scrubbed.redactions;
    result[name] = scrubbed.value;
  }
  return { value: result, redactions };
}

export function redactHeaders(headers: Header[]): RedactedHeaders {
  return redactHeadersMap(headersToRecord(headers));
}

function redactForm(body: string): RedactedText {
  let redactions = 0;
  const parts = body.split('&');
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const equals = part.indexOf('=');
    if (equals < 0) continue;
    const rawName = part.slice(0, equals);
    const name = decodeComponentSafe(rawName);
    if (!isSensitiveName(name)) continue;
    parts[i] = `${rawName}=${REDACTED_VALUE}`;
    redactions += 1;
  }
  return { value: parts.join('&'), redactions };
}

function redactJson(value: unknown, count: () => void): unknown {
  if (Array.isArray(value)) return value.map((item) => redactJson(item, count));
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveName(key)) {
        count();
        result[key] = REDACTED_VALUE;
      } else {
        result[key] = redactJson(child, count);
      }
    }
    return result;
  }
  if (typeof value === 'string') {
    const result = redactText(value);
    for (let i = 0; i < result.redactions; i += 1) count();
    return result.value;
  }
  return value;
}

function looksBinary(text: string): boolean {
  return text.startsWith('<binary ') || text.includes('\uFFFD');
}

function looksJson(contentType: string | null, text: string): boolean {
  if ((contentType ?? '').toLowerCase().includes('json')) return true;
  const trimmed = text.trimStart();
  return trimmed.startsWith('{') || trimmed.startsWith('[');
}

export function redactBody(
  text: string | null | undefined,
  contentType: string | null,
  maxChars = 64 * 1024,
): RedactedBody {
  if (!text) return { text: '', redactions: 0, binary: false, truncated: false };
  if (looksBinary(text)) {
    return { text: '<binary body omitted from shared report>', redactions: 0, binary: true, truncated: false };
  }
  let truncated = false;
  let work = text;
  if (work.length > maxChars) {
    work = work.slice(0, maxChars);
    truncated = true;
  }
  let redactions = 0;
  let redacted: string;
  if (!truncated && looksJson(contentType, work)) {
    try {
      const decoded = JSON.parse(work) as unknown;
      redacted = JSON.stringify(redactJson(decoded, () => { redactions += 1; }), null, 2);
    } catch {
      const result = redactText(work);
      redacted = result.value;
      redactions += result.redactions;
    }
  } else if ((contentType ?? '').toLowerCase().includes('application/x-www-form-urlencoded')) {
    const result = redactForm(work);
    redacted = result.value;
    redactions += result.redactions;
  } else {
    const result = redactText(work);
    redacted = result.value;
    redactions += result.redactions;
  }
  if (truncated) {
    redacted = `${redacted}\n… [truncated at ${Math.floor(maxChars / 1024)} KiB for sharing]`;
  }
  return { text: redacted, redactions, binary: false, truncated };
}

function escapeHtml(value: string): string {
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
  for (const char of body) {
    if (char === '`') {
      run += 1;
      if (run > longest) longest = run;
    } else {
      run = 0;
    }
  }
  return '`'.repeat(longest < 3 ? 3 : longest + 1);
}

function timestamp(date: Date): string {
  const two = (v: number) => String(v).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

export interface ShareReportOptions {
  exchange: ExchangeRow;
  sessionLabel: string;
  appVersion: string;
  appBuild?: string;
  platform: string;
  requestBody?: string | null;
  responseBody?: string | null;
  generatedAt?: Date;
}

export class ShareReport {
  readonly generatedAt: Date;
  readonly markdown: string;
  readonly html: string;
  readonly redactions: number;

  constructor(options: ShareReportOptions) {
    const now = options.generatedAt ?? new Date();
    this.generatedAt = now;
    const row = options.exchange;
    const url = redactUrl(row.url || '');
    const requestHeaders = redactHeaders(row.requestHeaders);
    const responseHeaders = redactHeaders(row.responseHeaders);
    const requestContentType = headerValueOf(row.requestHeaders, 'content-type');
    const responseContentType = headerValueOf(row.responseHeaders, 'content-type');
    const request = redactBody(options.requestBody, requestContentType);
    const response = redactBody(options.responseBody, responseContentType);
    const curl = buildCurlCommand({
      method: row.method,
      url: url.value,
      headers: requestHeaders.value,
      body: request.binary || request.text === '' ? null : request.text,
    });
    const redactions =
      url.redactions +
      requestHeaders.redactions +
      responseHeaders.redactions +
      request.redactions +
      response.redactions;
    this.redactions = redactions;

    const status = row.status === 0 ? 'incomplete' : String(row.status);
    const size = row.responseBodyBytes > 0 ? formatBytes(row.responseBodyBytes) : '—';
    const session = options.sessionLabel || '';

    const md: string[] = [];
    md.push('# HTK request report', '');
    md.push(`> **Redacted:** ${redactions} sensitive value${redactions === 1 ? '' : 's'} replaced. Review before sharing.`, '');
    md.push(`- **Generated:** ${timestamp(now)}`);
    md.push(`- **HTK:** ${options.appVersion}${options.appBuild ? ` (${options.appBuild})` : ''}`);
    md.push(`- **Platform:** ${options.platform}`);
    md.push(`- **Session:** ${session || '(none)'}`, '');
    md.push('## Request', '');
    md.push(`- **Method:** ${row.method}`);
    md.push(`- **URL:** ${url.value}`);
    md.push(`- **Status:** ${status}`);
    md.push(`- **Protocol:** ${row.httpVersion || '—'}`);
    md.push(`- **Duration:** ${row.durationMs} ms`);
    md.push(`- **Size:** ${size}`, '');
    md.push('### Request headers', '');
    writeHeaderBlock(md, requestHeaders.value);
    md.push('', '### Request body', '');
    writeBodyBlock(md, request.text);
    if (request.truncated) md.push('_Request body truncated for sharing._');
    md.push('', '## Response', '', '### Response headers', '');
    writeHeaderBlock(md, responseHeaders.value);
    md.push('', '### Response body', '');
    writeBodyBlock(md, response.text);
    if (response.truncated) md.push('_Response body truncated for sharing._');
    md.push('', '## Reproduce with cURL', '', '```sh', curl, '```');
    this.markdown = md.join('\n');

    const h: string[] = [];
    h.push('<!doctype html>');
    h.push('<html><head><meta charset="utf-8">');
    h.push('<title>HTK request report</title>');
    h.push('<style>');
    h.push(
      'body{font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;max-width:920px;margin:32px auto;padding:0 20px;color:#1d232b;background:#fff}',
    );
    h.push(
      'h1{font-size:22px}h2{margin-top:28px;border-bottom:1px solid #e4e8ee;padding-bottom:6px}pre{background:#f5f7fa;border:1px solid #e4e8ee;border-radius:6px;padding:12px;overflow:auto;white-space:pre-wrap;word-break:break-word}code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}.note{background:#fff7e6;border:1px solid #f2c46d;padding:10px 12px;border-radius:6px}',
    );
    h.push('</style></head><body>');
    h.push('<h1>HTK request report</h1>');
    h.push(
      `<p class="note"><strong>Redacted:</strong> ${redactions} sensitive value${redactions === 1 ? '' : 's'} replaced. Review before sharing.</p>`,
    );
    h.push('<ul>');
    h.push(`<li><strong>Generated:</strong> ${escapeHtml(timestamp(now))}</li>`);
    h.push(
      `<li><strong>HTK:</strong> ${escapeHtml(`${options.appVersion}${options.appBuild ? ` (${options.appBuild})` : ''}`)}</li>`,
    );
    h.push(`<li><strong>Platform:</strong> ${escapeHtml(options.platform)}</li>`);
    h.push(`<li><strong>Session:</strong> ${escapeHtml(session || '(none)')}</li>`);
    h.push('</ul>');
    h.push('<h2>Request</h2>');
    h.push('<ul>');
    h.push(`<li><strong>Method:</strong> ${escapeHtml(row.method)}</li>`);
    h.push(`<li><strong>URL:</strong> ${escapeHtml(url.value)}</li>`);
    h.push(`<li><strong>Status:</strong> ${escapeHtml(status)}</li>`);
    h.push(`<li><strong>Protocol:</strong> ${escapeHtml(row.httpVersion || '—')}</li>`);
    h.push(`<li><strong>Duration:</strong> ${row.durationMs} ms</li>`);
    h.push(`<li><strong>Size:</strong> ${escapeHtml(size)}</li>`);
    h.push('</ul>');
    h.push('<h3>Request headers</h3>');
    writeHtmlHeaders(h, requestHeaders.value);
    h.push('<h3>Request body</h3>');
    h.push(`<pre><code>${escapeHtml(request.text)}</code></pre>`);
    if (request.truncated) h.push('<p><em>Request body truncated for sharing.</em></p>');
    h.push('<h2>Response</h2>');
    h.push('<h3>Response headers</h3>');
    writeHtmlHeaders(h, responseHeaders.value);
    h.push('<h3>Response body</h3>');
    h.push(`<pre><code>${escapeHtml(response.text)}</code></pre>`);
    if (response.truncated) h.push('<p><em>Response body truncated for sharing.</em></p>');
    h.push('<h2>Reproduce with cURL</h2>');
    h.push(`<pre><code>${escapeHtml(curl)}</code></pre>`);
    h.push('</body></html>');
    this.html = h.join('\n');
  }

  textFor(format: ShareReportFormat): string {
    return format === 'markdown' ? this.markdown : this.html;
  }

  fileName(format: ShareReportFormat): string {
    const utc = this.generatedAt;
    const two = (v: number) => String(v).padStart(2, '0');
    const stamp = `${utc.getUTCFullYear()}${two(utc.getUTCMonth() + 1)}${two(utc.getUTCDate())}T${two(
      utc.getUTCHours(),
    )}${two(utc.getUTCMinutes())}${two(utc.getUTCSeconds())}Z`;
    return `htk-report-${stamp}.${format === 'markdown' ? 'md' : 'html'}`;
  }
}

function writeHeaderBlock(out: string[], headers: Record<string, string>): void {
  const entries = Object.entries(headers);
  if (entries.length === 0) {
    out.push('_No headers captured._');
    return;
  }
  out.push('```http');
  for (const [name, value] of entries) out.push(`${name}: ${value}`);
  out.push('```');
}

function writeHtmlHeaders(out: string[], headers: Record<string, string>): void {
  const entries = Object.entries(headers);
  if (entries.length === 0) {
    out.push('<p><em>No headers captured.</em></p>');
    return;
  }
  out.push('<pre><code>');
  for (const [name, value] of entries) out.push(`${escapeHtml(name)}: ${escapeHtml(value)}`);
  out.push('</code></pre>');
}

function writeBodyBlock(out: string[], body: string): void {
  if (!body) {
    out.push('_Empty._');
    return;
  }
  const fence = fenceFor(body);
  out.push(fence, body, fence);
}
