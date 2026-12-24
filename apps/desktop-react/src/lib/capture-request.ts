/**
 * Pure helpers behind capture actions: cURL/code snippets, JWT decoding,
 * captured-cookie inspection and the persisted cookie jar.
 */
import type { Header } from '@shared/contract';

export const CURL_SKIPPED_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'upgrade',
  'proxy-connection',
]);

export function headerValueOf(headers: Header[], name: string): string | null {
  const lower = name.toLowerCase();
  for (const header of headers) {
    if (header.name.toLowerCase() === lower) return header.value;
  }
  return null;
}

export function headersToRecord(headers: Header[]): Record<string, string> {
  const record: Record<string, string> = {};
  for (const header of headers) record[header.name] = header.value;
  return record;
}

export function headersForDisplay(headers: Header[]): Header[] {
  return headers.filter((header) => header.name.length > 0);
}

function isLoopback(host: string): boolean {
  const lower = host.toLowerCase();
  return (
    lower === 'localhost' ||
    lower.startsWith('localhost:') ||
    lower === '127.0.0.1' ||
    lower.startsWith('127.0.0.1:') ||
    lower === '::1' ||
    lower === '[::1]' ||
    lower.startsWith('[::1]') ||
    lower.startsWith('[::1]:')
  );
}

/** Absolute URL for a capture row (scheme inferred when absent). */
export function capturedUrl(options: { host: string; path: string; scheme?: string | null }): string {
  const { host, path } = options;
  if (!host) return path;
  if (host.includes('://')) return host;
  const scheme = options.scheme || (isLoopback(host) ? 'http' : 'https');
  return `${scheme}://${host}${path}`;
}

/** Quote a value for a POSIX shell as a single-quoted string. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Single-line curl command; hop-by-hop and pseudo headers are skipped. */
export function buildCurlCommand(options: {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string | null;
}): string {
  const method = options.method.toUpperCase();
  const headers = options.headers ?? {};
  let out = `curl -X ${method} ${shellQuote(options.url)}`;
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (!name || lower.startsWith(':')) continue;
    if (CURL_SKIPPED_HEADERS.has(lower)) continue;
    if (value.includes("'") || value.includes('\n') || value.includes('\r')) continue;
    out += ` -H ${shellQuote(`${name}: ${value}`)}`;
  }
  if (options.body) out += ` --data-raw ${shellQuote(options.body)}`;
  return out;
}

export type SnippetFormat =
  | 'curl'
  | 'httpie'
  | 'fetch'
  | 'pythonRequests'
  | 'pythonHttpx'
  | 'go'
  | 'rust'
  | 'raw'
  | 'pytest'
  | 'jest'
  | 'goTest';

export interface SnippetFormatInfo {
  value: SnippetFormat;
  label: string;
  isTest: boolean;
}

export const SNIPPET_FORMATS: SnippetFormatInfo[] = [
  { value: 'curl', label: 'cURL', isTest: false },
  { value: 'httpie', label: 'HTTPie', isTest: false },
  { value: 'fetch', label: 'JavaScript fetch', isTest: false },
  { value: 'pythonRequests', label: 'Python requests', isTest: false },
  { value: 'pythonHttpx', label: 'Python httpx', isTest: false },
  { value: 'go', label: 'Go', isTest: false },
  { value: 'rust', label: 'Rust reqwest', isTest: false },
  { value: 'raw', label: 'Raw HTTP', isTest: false },
  { value: 'pytest', label: 'pytest', isTest: true },
  { value: 'jest', label: 'Jest', isTest: true },
  { value: 'goTest', label: 'Go test', isTest: true },
];

export interface SnippetRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string | null;
  status?: number;
}

function snippetHeaders(request: SnippetRequest): [string, string][] {
  const headers = request.headers ?? {};
  return Object.entries(headers).filter(
    ([name]) => name.length > 0 && !name.startsWith(':') && !CURL_SKIPPED_HEADERS.has(name.toLowerCase()),
  );
}

function js(value: string): string {
  return JSON.stringify(value);
}

function py(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
  return `'${escaped}'`;
}

function goString(value: string): string {
  return JSON.stringify(value);
}

function rustString(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
  return `"${escaped}"`;
}

export function buildSnippet(format: SnippetFormat, request: SnippetRequest): string {
  const method = request.method.toUpperCase();
  const body = request.body ?? '';
  const hasBody = body.length > 0;
  const headers = snippetHeaders(request);
  switch (format) {
    case 'curl':
      return buildCurlCommand({ method, url: request.url, headers: request.headers, body: hasBody ? body : null });
    case 'httpie': {
      let out = `http ${method} ${shellQuote(request.url)}`;
      for (const [name, value] of headers) {
        out += ` \\\n  ${shellQuote(`${name}: ${value}`)}`;
      }
      if (hasBody) out += ` \\\n  --raw ${shellQuote(body)}`;
      return out;
    }
    case 'fetch': {
      const lines: string[] = [];
      lines.push(`const response = await fetch(${js(request.url)}, {`);
      lines.push(`  method: ${js(method)},`);
      if (headers.length > 0) {
        lines.push('  headers: {');
        for (const [name, value] of headers) lines.push(`    ${js(name)}: ${js(value)},`);
        lines.push('  },');
      }
      if (hasBody) lines.push(`  body: ${js(body)},`);
      lines.push('});', '', 'const text = await response.text();', 'console.log(response.status, text);');
      return `${lines.join('\n')}\n`;
    }
    case 'pythonRequests':
    case 'pythonHttpx': {
      const pkg = format === 'pythonRequests' ? 'requests' : 'httpx';
      const lines: string[] = [`import ${pkg}`, ''];
      if (headers.length > 0) {
        lines.push('headers = {');
        for (const [name, value] of headers) lines.push(`    ${py(name)}: ${py(value)},`);
        lines.push('}', '');
      }
      lines.push(`response = ${pkg}.request(`);
      lines.push(`    ${py(method)},`);
      lines.push(`    ${py(request.url)},`);
      if (headers.length > 0) lines.push('    headers=headers,');
      if (hasBody) lines.push(`    data=${py(body)},`);
      lines.push(')', '', 'print(response.status_code)', 'print(response.text)');
      return `${lines.join('\n')}\n`;
    }
    case 'go': {
      const lines: string[] = [
        'package main',
        '',
        'import (',
        '    "fmt"',
        '    "io"',
        '    "net/http"',
        '    "strings"',
        ')',
        '',
        'func main() {',
      ];
      if (hasBody) lines.push(`    body := strings.NewReader(${goString(body)})`);
      else lines.push('    var body io.Reader');
      lines.push(`    req, err := http.NewRequest(${goString(method)}, ${goString(request.url)}, body)`);
      lines.push('    if err != nil {', '        panic(err)', '    }');
      for (const [name, value] of headers) {
        lines.push(`    req.Header.Set(${goString(name)}, ${goString(value)})`);
      }
      lines.push(
        '    resp, err := http.DefaultClient.Do(req)',
        '    if err != nil {',
        '        panic(err)',
        '    }',
        '    defer resp.Body.Close()',
        '    data, _ := io.ReadAll(resp.Body)',
        '    fmt.Println(resp.StatusCode, string(data))',
        '}',
      );
      return `${lines.join('\n')}\n`;
    }
    case 'rust': {
      const rustMethod =
        method === 'GET'
          ? 'get'
          : method === 'POST'
            ? 'post'
            : method === 'PUT'
              ? 'put'
              : method === 'PATCH'
                ? 'patch'
                : method === 'DELETE'
                  ? 'delete'
                  : method === 'HEAD'
                    ? 'head'
                    : 'request';
      const lines: string[] = ['let client = reqwest::Client::new();', 'let response = client'];
      if (rustMethod === 'request') {
        lines.push(`    .request(reqwest::Method::from_bytes(b${rustString(method)}).unwrap(), ${rustString(request.url)})`);
      } else {
        lines.push(`    .${rustMethod}(${rustString(request.url)})`);
      }
      for (const [name, value] of headers) lines.push(`    .header(${rustString(name)}, ${rustString(value)})`);
      if (hasBody) lines.push(`    .body(${rustString(body)})`);
      lines.push(
        '    .send()',
        '    .await?;',
        'println!("{}", response.status());',
        'println!("{}", response.text().await?);',
      );
      return `${lines.join('\n')}\n`;
    }
    case 'raw': {
      let path = request.url;
      try {
        const parsed = new URL(request.url);
        path = `${parsed.pathname || '/'}${parsed.search}`;
      } catch {
        // keep raw URL
      }
      const rawHeaders: [string, string][] = [...headers];
      try {
        const parsed = new URL(request.url);
        if (parsed.host) rawHeaders.push(['Host', parsed.host]);
      } catch {
        // ignore invalid URL authority
      }
      if (hasBody) rawHeaders.push(['Content-Length', String(new TextEncoder().encode(body).length)]);
      const lines = [`${method} ${path} HTTP/1.1`];
      for (const [name, value] of rawHeaders) lines.push(`${name}: ${value}`);
      lines.push('', body);
      return lines.join('\n');
    }
    case 'pytest': {
      const lines = ['import requests', '', 'def test_request():', '    response = requests.request('];
      lines.push(`        ${py(method)},`, `        ${py(request.url)},`);
      if (headers.length > 0) {
        lines.push('        headers={');
        for (const [name, value] of headers) lines.push(`            ${py(name)}: ${py(value)},`);
        lines.push('        },');
      }
      if (hasBody) lines.push(`        data=${py(body)},`);
      lines.push('    )');
      if ((request.status ?? 0) > 0) lines.push(`    assert response.status_code == ${request.status}`);
      else lines.push('    assert response.ok');
      return `${lines.join('\n')}\n`;
    }
    case 'jest': {
      const lines = [
        "test('request', async () => {",
        `  const response = await fetch(${js(request.url)}, {`,
        `    method: ${js(method)},`,
      ];
      if (headers.length > 0) {
        lines.push('    headers: {');
        for (const [name, value] of headers) lines.push(`      ${js(name)}: ${js(value)},`);
        lines.push('    },');
      }
      if (hasBody) lines.push(`    body: ${js(body)},`);
      lines.push('  });');
      if ((request.status ?? 0) > 0) lines.push(`  expect(response.status).toBe(${request.status});`);
      else lines.push('  expect(response.ok).toBe(true);');
      lines.push('  expect(await response.text()).toBeDefined();', '});');
      return `${lines.join('\n')}\n`;
    }
    case 'goTest': {
      const lines = [
        'package main',
        '',
        'import (',
        '    "io"',
        '    "net/http"',
        '    "strings"',
        '    "testing"',
        ')',
        '',
        'func TestRequest(t *testing.T) {',
      ];
      if (hasBody) lines.push(`    body := strings.NewReader(${goString(body)})`);
      else lines.push('    var body io.Reader');
      lines.push(`    req, err := http.NewRequest(${goString(method)}, ${goString(request.url)}, body)`);
      lines.push('    if err != nil {', '        t.Fatal(err)', '    }');
      for (const [name, value] of headers) {
        lines.push(`    req.Header.Set(${goString(name)}, ${goString(value)})`);
      }
      lines.push('    resp, err := http.DefaultClient.Do(req)', '    if err != nil {', '        t.Fatal(err)', '    }', '    defer resp.Body.Close()');
      if ((request.status ?? 0) > 0) {
        lines.push(`    if resp.StatusCode != ${request.status} {`);
        lines.push(`        t.Fatalf("expected ${request.status}, got %d", resp.StatusCode)`);
        lines.push('    }');
      }
      lines.push('    _, _ = io.Copy(io.Discard, resp.Body)', '}');
      return `${lines.join('\n')}\n`;
    }
  }
}

// ---------------------------------------------------------------------------
// Relative time / selection stepping
// ---------------------------------------------------------------------------

export function relativeTimeLabel(timeMs: number, nowMs = Date.now()): string {
  const delta = Math.max(0, nowMs - timeMs);
  const minutes = Math.floor(delta / 60000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  const date = new Date(timeMs);
  const two = (v: number) => String(v).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

export function steppedSelection(options: { current: number; delta: number; count: number }): number {
  const { current, delta, count } = options;
  if (count <= 0) return -1;
  if (current < 0) return delta < 0 ? count - 1 : 0;
  return Math.min(count - 1, Math.max(0, current + delta));
}

export function safeHarName(label: string): string {
  let safe = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+/, '')
    .replace(/[-.]+$/, '');
  if (safe.length > 80) safe = safe.slice(0, 80);
  return safe || 'session';
}

// ---------------------------------------------------------------------------
// Captured cookies
// ---------------------------------------------------------------------------

export interface SessionCookie {
  name: string;
  value: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: string;
  domain: string;
  path: string;
  expires: number | null;
  maxAge: number | null;
}

export function isCookieExpired(cookie: SessionCookie, nowMs = Date.now()): boolean {
  return cookie.expires !== null && cookie.expires <= nowMs;
}

export function cookieFlags(cookie: SessionCookie): string[] {
  const flags: string[] = [];
  if (cookie.secure) flags.push('Secure');
  if (cookie.httpOnly) flags.push('HttpOnly');
  if (cookie.sameSite) flags.push(`SameSite=${cookie.sameSite}`);
  if (cookie.domain) flags.push(`Domain=${cookie.domain}`);
  if (cookie.path) flags.push(`Path=${cookie.path}`);
  if (cookie.maxAge !== null) flags.push(`Max-Age=${cookie.maxAge}`);
  if (cookie.expires !== null) flags.push(`Expires=${new Date(cookie.expires).toISOString()}`);
  return flags;
}

function emptyCookie(name: string, value: string): SessionCookie {
  return {
    name,
    value,
    secure: false,
    httpOnly: false,
    sameSite: '',
    domain: '',
    path: '',
    expires: null,
    maxAge: null,
  };
}

export function requestCookies(headers: Header[]): SessionCookie[] {
  const header = headerValueOf(headers, 'cookie');
  if (!header || !header.trim()) return [];
  const result: SessionCookie[] = [];
  for (const pair of header.split(';')) {
    const equals = pair.indexOf('=');
    if (equals < 0) continue;
    const name = pair.slice(0, equals).trim();
    if (!name) continue;
    result.push(emptyCookie(name, pair.slice(equals + 1).trim()));
  }
  return result;
}

export function parseSetCookie(value: string): SessionCookie | null {
  const parts = value.split(';');
  const first = parts[0] ?? '';
  const equals = first.indexOf('=');
  if (equals < 0) return null;
  const cookie = emptyCookie(first.slice(0, equals).trim(), first.slice(equals + 1).trim());
  if (!cookie.name) return null;
  for (const rawAttribute of parts.slice(1)) {
    const attribute = rawAttribute.trim();
    if (!attribute) continue;
    const index = attribute.indexOf('=');
    const name = (index < 0 ? attribute : attribute.slice(0, index)).trim().toLowerCase();
    const attrValue = index < 0 ? '' : attribute.slice(index + 1).trim();
    switch (name) {
      case 'secure':
        cookie.secure = true;
        break;
      case 'httponly':
        cookie.httpOnly = true;
        break;
      case 'samesite':
        cookie.sameSite = attrValue;
        break;
      case 'domain':
        cookie.domain = attrValue;
        break;
      case 'path':
        cookie.path = attrValue;
        break;
      case 'max-age': {
        const parsed = Number.parseInt(attrValue, 10);
        if (Number.isFinite(parsed)) cookie.maxAge = parsed;
        break;
      }
      case 'expires': {
        const parsed = Date.parse(attrValue);
        if (Number.isFinite(parsed)) cookie.expires = parsed;
        break;
      }
      default:
        break;
    }
  }
  return cookie;
}

export function responseCookies(headers: Header[]): SessionCookie[] {
  const result: SessionCookie[] = [];
  for (const header of headers) {
    if (header.name.toLowerCase() !== 'set-cookie') continue;
    const cookie = parseSetCookie(header.value);
    if (cookie) result.push(cookie);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Persisted cookie jar (~/.htk/cookies.json)
// ---------------------------------------------------------------------------

export interface JarCookie {
  host: string;
  name: string;
  value: string;
  path: string;
  domain: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite: string;
  /** ISO-8601 UTC string, or null. */
  expires: string | null;
}

export function parseCookieExpiry(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return new Date(raw).toISOString();
  }
  const text = String(raw).trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const epoch = Number.parseInt(text, 10);
    if (!Number.isFinite(epoch) || epoch <= 0) return null;
    return new Date(epoch).toISOString();
  }
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

function bareHost(value: string): string {
  let host = value.trim().toLowerCase();
  if (host.startsWith('[')) return host;
  const colon = host.indexOf(':');
  if (colon >= 0) host = host.slice(0, colon);
  return host.startsWith('.') ? host.slice(1) : host;
}

export function jarCookieEffectiveDomain(cookie: JarCookie): string {
  return (cookie.domain.trim() || cookie.host).trim().toLowerCase();
}

export function jarCookieKey(cookie: JarCookie): string {
  return [
    bareHost(cookie.host),
    bareHost(jarCookieEffectiveDomain(cookie)),
    cookie.path.trim() || '/',
    cookie.name,
  ].join('\u0000');
}

export function jarCookieMatchesHost(cookie: JarCookie, targetHost: string): boolean {
  const target = bareHost(targetHost);
  if (!target) return false;
  if (!cookie.domain.trim()) return target === bareHost(cookie.host);
  const domain = bareHost(cookie.domain);
  if (!domain) return false;
  return target === domain || target.endsWith(`.${domain}`);
}

export function jarCookieExpired(cookie: JarCookie, nowMs = Date.now()): boolean {
  if (!cookie.expires) return false;
  const expiry = Date.parse(cookie.expires);
  return Number.isFinite(expiry) && expiry <= nowMs;
}

export function jarCookieAttributes(cookie: JarCookie): string[] {
  return [
    `host=${cookie.host}`,
    ...(cookie.domain ? [`domain=${cookie.domain}`] : []),
    ...(cookie.path ? [`path=${cookie.path}`] : []),
    ...(cookie.secure ? ['Secure'] : []),
    ...(cookie.httpOnly ? ['HttpOnly'] : []),
    ...(cookie.sameSite ? [`SameSite=${cookie.sameSite}`] : []),
    ...(cookie.expires ? [`expires=${cookie.expires}`] : []),
  ];
}

export function jarCookieToJson(cookie: JarCookie): Record<string, unknown> {
  return {
    host: cookie.host,
    name: cookie.name,
    value: cookie.value,
    path: cookie.path,
    domain: cookie.domain,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite,
    expires: cookie.expires,
  };
}

export function jarCookieFromJson(raw: unknown): JarCookie {
  const map = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const text = (value: unknown, fallback = '') => {
    if (value === null || value === undefined) return fallback;
    return typeof value === 'string' ? value : String(value);
  };
  return {
    host: text(map.host),
    name: text(map.name),
    value: text(map.value),
    path: text(map.path, '/') || '/',
    domain: text(map.domain),
    secure: map.secure === true,
    httpOnly: map.httpOnly === true || map.http_only === true,
    sameSite: text(map.sameSite ?? map.same_site),
    expires: parseCookieExpiry(map.expires),
  };
}

export function parseJarCookies(raw: string | null): JarCookie[] {
  if (!raw) return [];
  try {
    const decoded: unknown = JSON.parse(raw);
    const rows = Array.isArray(decoded)
      ? decoded
      : decoded && typeof decoded === 'object'
        ? (decoded as Record<string, unknown>).cookies
        : null;
    if (!Array.isArray(rows)) return [];
    return rows
      .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object')
      .map(jarCookieFromJson)
      .filter((cookie) => cookie.name.length > 0);
  } catch {
    return [];
  }
}

export function serializeJarCookies(cookies: JarCookie[]): string {
  return JSON.stringify({ cookies: cookies.map(jarCookieToJson) }, null, 2);
}

export function jarCookiesFromRequest(host: string, headers: Header[]): JarCookie[] {
  return requestCookies(headers)
    .filter((cookie) => cookie.name.length > 0)
    .map((cookie) => ({
      host,
      name: cookie.name,
      value: cookie.value,
      path: '/',
      domain: '',
      secure: false,
      httpOnly: false,
      sameSite: '',
      expires: null,
    }));
}

export function jarCookiesFromResponse(
  host: string,
  headers: Header[],
  nowMs = Date.now(),
): JarCookie[] {
  return responseCookies(headers)
    .filter((cookie) => cookie.name.length > 0)
    .map((cookie) => {
      const expiresMs =
        cookie.expires ?? (cookie.maxAge !== null ? nowMs + cookie.maxAge * 1000 : null);
      return {
        host,
        name: cookie.name,
        value: cookie.value,
        path: cookie.path.trim() || '/',
        domain: cookie.domain,
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        sameSite: cookie.sameSite,
        expires: expiresMs !== null ? new Date(expiresMs).toISOString() : null,
      };
    });
}

export function activeJarCookies(cookies: JarCookie[], host: string, nowMs = Date.now()): JarCookie[] {
  return cookies
    .filter((cookie) => jarCookieMatchesHost(cookie, host) && !jarCookieExpired(cookie, nowMs))
    .sort((a, b) => {
      const byPath = b.path.length - a.path.length;
      return byPath !== 0 ? byPath : a.name.localeCompare(b.name);
    });
}

export function cookieHeaderValue(cookies: JarCookie[]): string {
  return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
}

export function withJarCookieHeader(headers: Header[], host: string, cookies: JarCookie[], nowMs = Date.now()): Header[] {
  if (headers.some((header) => header.name.toLowerCase() === 'cookie')) return headers;
  const value = cookieHeaderValue(activeJarCookies(cookies, host, nowMs));
  if (!value) return headers;
  return [...headers, { name: 'Cookie', value }];
}

export function upsertJarCookies(existing: JarCookie[], additions: JarCookie[]): JarCookie[] {
  const byKey = new Map<string, JarCookie>();
  for (const cookie of existing) byKey.set(jarCookieKey(cookie), cookie);
  for (const cookie of additions) byKey.set(jarCookieKey(cookie), cookie);
  return Array.from(byKey.values()).sort((a, b) => {
    const byHost = a.host.toLowerCase().localeCompare(b.host.toLowerCase());
    if (byHost !== 0) return byHost;
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });
}

// ---------------------------------------------------------------------------
// JWT decoding
// ---------------------------------------------------------------------------

export type JwtValidity = 'valid' | 'expired' | 'notYetValid' | 'noExpiry';

function decodeBase64UrlToText(part: string): string {
  const normalized = part.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function jwtString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function jwtDate(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value * 1000);
  if (typeof value === 'string') {
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed)) return parsed * 1000;
  }
  return null;
}

export class JwtToken {
  constructor(
    readonly raw: string,
    readonly header: Record<string, unknown>,
    readonly payload: Record<string, unknown>,
  ) {}

  get algorithm(): string | null {
    return jwtString(this.header.alg);
  }

  get type(): string | null {
    return jwtString(this.header.typ);
  }

  get issuer(): string | null {
    return jwtString(this.payload.iss);
  }

  get subject(): string | null {
    return jwtString(this.payload.sub);
  }

  get tokenId(): string | null {
    return jwtString(this.payload.jti);
  }

  get audience(): string[] {
    const value = this.payload.aud;
    if (typeof value === 'string' && value) return [value];
    if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
    return [];
  }

  get expiresAt(): number | null {
    return jwtDate(this.payload.exp);
  }

  get issuedAt(): number | null {
    return jwtDate(this.payload.iat);
  }

  get notBefore(): number | null {
    return jwtDate(this.payload.nbf);
  }

  get scopes(): string[] {
    const value = this.payload.scope ?? this.payload.scp;
    if (typeof value === 'string') return value.split(/\s+/).filter((part) => part.length > 0);
    if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
    return [];
  }

  validityAt(nowMs = Date.now()): JwtValidity {
    if (this.expiresAt !== null && this.expiresAt <= nowMs) return 'expired';
    if (this.notBefore !== null && this.notBefore > nowMs) return 'notYetValid';
    if (this.expiresAt === null) return 'noExpiry';
    return 'valid';
  }

  expiryLabel(nowMs = Date.now()): string {
    if (this.expiresAt === null) return 'no expiry';
    const delta = this.expiresAt - nowMs;
    if (delta <= 0) return `expired ${formatDurationShort(-delta)} ago`;
    return `expires in ${formatDurationShort(delta)}`;
  }

  prettyHeader(): string {
    return JSON.stringify(this.header, null, 2);
  }

  prettyPayload(): string {
    return JSON.stringify(this.payload, null, 2);
  }
}

function formatDurationShort(deltaMs: number): string {
  const seconds = Math.floor(deltaMs / 1000);
  if (seconds >= 86400) return `${Math.floor(seconds / 86400)}d`;
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h`;
  if (seconds >= 60) return `${Math.floor(seconds / 60)}m`;
  return `${seconds}s`;
}

function jsonObjectFromPart(part: string): Record<string, unknown> | null {
  try {
    const decoded = JSON.parse(decodeBase64UrlToText(part)) as unknown;
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null;
    return decoded as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function parseJwt(value: string): JwtToken | null {
  const token = value
    .trim()
    .replace(/^(Bearer|Token|JWT)\s+/i, '')
    .trim();
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) return null;
  const header = jsonObjectFromPart(parts[0]);
  const payload = jsonObjectFromPart(parts[1]);
  if (!header || !payload) return null;
  return new JwtToken(token, header, payload);
}

/** Find the first JWT on a request: auth headers, token headers, or cookie. */
export function jwtFromHeaders(headers: Header[]): JwtToken | null {
  const authorization = headerValueOf(headers, 'authorization');
  if (authorization) {
    const token = parseJwt(authorization);
    if (token) return token;
  }
  for (const name of ['x-access-token', 'x-auth-token', 'x-jwt', 'x-id-token']) {
    const value = headerValueOf(headers, name);
    if (!value) continue;
    const token = parseJwt(value);
    if (token) return token;
  }
  const cookie = headerValueOf(headers, 'cookie');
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
