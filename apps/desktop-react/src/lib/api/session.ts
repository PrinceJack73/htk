/**
 * Token detection and persistent collection sessions.
 */
import type { ApiSendResponse } from '@shared/contract';
import { apiSessionSecretAccount } from './variables';

export const SESSIONS_FILE = 'api-sessions.json';

export type ApiSessionTokenKind = 'body' | 'cookie';
export type ApiSessionExpirySource = 'jwt' | 'body' | 'cookie';

export function apiOriginOfUrl(rawUrl: string | null | undefined): string | null {
  const raw = rawUrl?.trim() ?? '';
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const scheme = url.protocol.replace(':', '').toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') return null;
  const host = url.hostname.toLowerCase();
  if (!host) return null;
  const defaultPort = scheme === 'https' ? 443 : 80;
  const port = url.port ? Number.parseInt(url.port, 10) : defaultPort;
  if (!Number.isFinite(port) || port < 1 || port > 65535) return null;
  const displayHost = host.includes(':') ? `[${host}]` : host;
  return port === defaultPort
    ? `${scheme}://${displayHost}`
    : `${scheme}://${displayHost}:${port}`;
}

export function apiNormalizeOrigins(origins: Iterable<string>): string[] {
  const normalized = new Set<string>();
  for (const origin of origins) {
    const value = apiOriginOfUrl(origin);
    if (value) normalized.add(value);
  }
  return [...normalized];
}

export interface ApiSessionModel {
  collectionId: string;
  token: string;
  kind: ApiSessionTokenKind;
  path: string;
  allowedOrigins: string[];
  expiresAt: string | null;
  expirySource: ApiSessionExpirySource | null;
  createdAt: string;
}

export interface ApiSessionCandidate {
  token: string;
  kind: ApiSessionTokenKind;
  path: string;
  expiresAt: string | null;
  expirySource: ApiSessionExpirySource | null;
  isBody: boolean;
  isCookie: boolean;
  isJwtShaped: boolean;
}

export function sessionFromCandidate(input: {
  collectionId: string;
  candidate: ApiSessionCandidate;
  originUrl: string;
  allowedOrigins?: string[];
  createdAt?: Date;
}): ApiSessionModel {
  return {
    collectionId: input.collectionId.trim(),
    token: input.candidate.token,
    kind: input.candidate.kind,
    path: input.candidate.path,
    allowedOrigins: apiNormalizeOrigins([
      ...(input.allowedOrigins ?? []),
      input.originUrl,
    ]),
    expiresAt: input.candidate.expiresAt,
    expirySource: input.candidate.expirySource,
    createdAt: (input.createdAt ?? new Date()).toISOString(),
  };
}

export function isSessionExpired(session: ApiSessionModel, now = Date.now()): boolean {
  if (!session.expiresAt) return false;
  const time = Date.parse(session.expiresAt);
  return Number.isFinite(time) && time <= now;
}

export function sessionAllowsUrl(session: ApiSessionModel, url: string): boolean {
  const origin = apiOriginOfUrl(url);
  return !!origin && session.allowedOrigins.includes(origin);
}

export function sessionMetadataJson(session: ApiSessionModel) {
  return {
    kind: session.kind,
    path: session.path,
    created_at: session.createdAt,
    expires_at: session.expiresAt,
    ...(session.expirySource ? { expiry_source: session.expirySource } : {}),
    allowed_origins: session.allowedOrigins,
  };
}

export function sessionFromMetadata(
  collectionId: string,
  raw: unknown,
  token: string,
): ApiSessionModel {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Session metadata is not an object.');
  }
  const map = raw as Record<string, unknown>;
  const kind = map['kind'];
  if (kind !== 'body' && kind !== 'cookie') {
    throw new Error('Unknown session token kind.');
  }
  const path = map['path'];
  if (typeof path !== 'string' || !path.trim()) {
    throw new Error('Session token path is missing.');
  }
  const rawOrigins = map['allowed_origins'];
  if (!Array.isArray(rawOrigins)) {
    throw new Error('Session origin allow-list is missing.');
  }
  const origins = apiNormalizeOrigins(
    rawOrigins.filter((origin): origin is string => typeof origin === 'string'),
  );
  if (origins.length === 0) {
    throw new Error('Session origin allow-list is empty.');
  }
  const parseTime = (key: string): string => {
    const value = map[key];
    if (typeof value !== 'string') throw new Error(`Session ${key} is invalid.`);
    const time = Date.parse(value);
    if (!Number.isFinite(time)) throw new Error(`Session ${key} is invalid.`);
    return new Date(time).toISOString();
  };
  const expiresAt =
    map['expires_at'] == null ? null : parseTime('expires_at');
  const createdAt = parseTime('created_at');
  const rawSource = map['expiry_source'];
  const expirySource: ApiSessionExpirySource | null =
    rawSource === 'jwt' || rawSource === 'body' || rawSource === 'cookie'
      ? rawSource
      : null;
  return {
    collectionId,
    token,
    kind,
    path: path.trim(),
    allowedOrigins: origins,
    expiresAt,
    expirySource,
    createdAt,
  };
}

// ---------------------------------------------------------------------------
// Token detection
// ---------------------------------------------------------------------------

const PREFERRED_NAMES = [
  'accesstoken',
  'authtoken',
  'bearertoken',
  'jwt',
  'token',
  'sessiontoken',
  'idtoken',
];
const COOKIE_FRAGMENTS = ['token', 'jwt', 'session', 'auth'];
const EXCLUDED_FRAGMENTS = ['refresh', 'csrf', 'xsrf', 'reset', 'verif'];
const JWT_SHAPE =
  /^[A-Za-z0-9_-]+={0,2}\.[A-Za-z0-9_-]+={0,2}\.[A-Za-z0-9_-]*={0,2}$/;
const BEARER_PREFIX = /^bearer\s+/i;
const DURATION_PATTERN = /^([0-9]+(?:\.[0-9]+)?)\s*([smhd])$/;

function normalizeName(value: string): string {
  return value.trim().toLowerCase().replace(/_/g, '').replace(/-/g, '');
}

function isExcludedName(normalized: string): boolean {
  return EXCLUDED_FRAGMENTS.some((fragment) => normalized.includes(fragment));
}

function looksLikeOpaqueSessionCookie(normalized: string): boolean {
  return normalized === 'sid' || normalized.endsWith('sid');
}

function cleanTokenValue(raw: string): string | null {
  let value = raw.trimStart();
  const prefix = BEARER_PREFIX.exec(value);
  if (prefix) value = value.slice(prefix[0].length);
  value = value.trim();
  return value || null;
}

function jwtExpiry(token: string): string | null {
  if (!JWT_SHAPE.test(token)) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const decoded = JSON.parse(atob(padded));
    if (!decoded || typeof decoded !== 'object') return null;
    const exp = (decoded as Record<string, unknown>)['exp'];
    let seconds: number | null = null;
    if (typeof exp === 'number' && Number.isFinite(exp)) seconds = exp;
    else if (typeof exp === 'string' && exp.trim() && Number.isFinite(Number(exp))) {
      seconds = Number(exp);
    }
    if (seconds == null) return null;
    return new Date(seconds * 1000).toISOString();
  } catch {
    return null;
  }
}

function parseDurationSeconds(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  if (!text) return null;
  const numeric = Number(text);
  if (Number.isFinite(numeric)) return numeric;
  const match = DURATION_PATTERN.exec(text);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount)) return null;
  const multiplier =
    match[2] === 'm' ? 60 : match[2] === 'h' ? 3600 : match[2] === 'd' ? 86400 : 1;
  return amount * multiplier;
}

function epochToIso(value: number): string | null {
  if (!Number.isFinite(value)) return null;
  const millis = value >= 1e11 ? value : value * 1000;
  return new Date(millis).toISOString();
}

function parseAbsoluteExpiry(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === 'number') return epochToIso(value);
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  const numeric = Number(text);
  if (Number.isFinite(numeric)) return epochToIso(numeric);
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function bodyExpiry(
  object: Record<string, unknown>,
  parent: Record<string, unknown> | null,
  receivedAt: Date,
): string | null {
  const scopes = parent ? [object, parent] : [object];
  for (const scope of scopes) {
    const normalized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(scope)) {
      normalized[normalizeName(key)] = value;
    }
    if (Object.prototype.hasOwnProperty.call(normalized, 'expiresin')) {
      const seconds = parseDurationSeconds(normalized['expiresin']);
      if (seconds != null) {
        return new Date(receivedAt.getTime() + Math.round(seconds * 1000)).toISOString();
      }
    }
    for (const key of ['expiresat', 'expires']) {
      if (!Object.prototype.hasOwnProperty.call(normalized, key)) continue;
      const absolute = parseAbsoluteExpiry(normalized[key]);
      if (absolute) return absolute;
    }
  }
  return null;
}

interface ParsedCookie {
  name: string;
  value: string;
  expiresAt: string | null;
}

function parseCookie(raw: string, now: Date): ParsedCookie | null {
  const text = raw.trim();
  if (!text) return null;
  const parts = text.split(';');
  const first = parts[0];
  const equals = first.indexOf('=');
  if (equals <= 0) return null;
  const name = first.slice(0, equals).trim();
  let value = first.slice(equals + 1).trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1);
  }
  if (!name || !value) return null;
  let maxAge: number | null = null;
  let expires: string | null = null;
  for (const part of parts.slice(1)) {
    const split = part.indexOf('=');
    if (split <= 0) continue;
    const attribute = part.slice(0, split).trim().toLowerCase();
    const attributeValue = part.slice(split + 1).trim();
    if (attribute === 'max-age') {
      const parsed = Number.parseInt(attributeValue, 10);
      if (Number.isFinite(parsed)) maxAge = parsed;
    } else if (attribute === 'expires') {
      const parsed = Date.parse(attributeValue);
      if (Number.isFinite(parsed)) expires = new Date(parsed).toISOString();
    }
  }
  let expiresAt: string | null = null;
  if (maxAge != null) {
    if (maxAge <= 0) return null;
    expiresAt = new Date(now.getTime() + maxAge * 1000).toISOString();
  } else if (expires) {
    if (!(Date.parse(expires) > now.getTime())) return null;
    expiresAt = expires;
  }
  return { name, value, expiresAt };
}

interface RawCandidate {
  candidate: ApiSessionCandidate;
  normalizedName: string;
  order: number;
}

export interface DetectionHeader {
  name?: string;
  key?: string;
  value: string;
}

export interface ApiResponseLike {
  status: number;
  headers: DetectionHeader[];
  redirectSetCookies?: DetectionHeader[];
  bodyBase64?: string;
  body?: string | Uint8Array;
}

function decodeBodyText(response: ApiResponseLike): string {
  if (typeof response.body === 'string') return response.body;
  if (response.body instanceof Uint8Array) {
    return new TextDecoder('utf-8', { fatal: false }).decode(response.body);
  }
  if (response.bodyBase64) {
    try {
      const binary = atob(response.bodyBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    } catch {
      return '';
    }
  }
  return '';
}

function headerNameOf(header: DetectionHeader): string {
  return (header.name ?? header.key ?? '').trim();
}

export function detectApiSessionTokens(
  response: ApiResponseLike,
  options?: { receivedAt?: Date },
): ApiSessionCandidate[] {
  if (response.status < 200 || response.status >= 300) return [];
  const now = options?.receivedAt ?? new Date();
  const raw: RawCandidate[] = [];
  let order = 0;
  const addBody = (
    token: string,
    path: string,
    normalizedName: string,
    object: Record<string, unknown>,
    parent: Record<string, unknown> | null,
  ) => {
    let expiresAt: string | null = null;
    let source: ApiSessionExpirySource | null = null;
    const jwt = jwtExpiry(token);
    if (jwt) {
      expiresAt = jwt;
      source = 'jwt';
    } else {
      const exp = bodyExpiry(object, parent, now);
      if (exp) {
        expiresAt = exp;
        source = 'body';
      }
    }
    raw.push({
      candidate: candidateOf(token, 'body', path, expiresAt, source),
      normalizedName,
      order: order++,
    });
  };
  const bodyText = decodeBodyText(response).trim();
  if (bodyText) {
    let decoded: unknown = null;
    try {
      decoded = JSON.parse(bodyText);
    } catch {
      decoded = null;
    }
    if (decoded && typeof decoded === 'object') {
      const walk = (
        node: unknown,
        path: string,
        depth: number,
        parent: Record<string, unknown> | null,
      ) => {
        if (depth > 5) return;
        if (Array.isArray(node)) {
          node.forEach((item, index) => {
            if (depth < 5 && item && typeof item === 'object') {
              walk(item, `${path}[${index}]`, depth + 1, parent);
            }
          });
          return;
        }
        if (!node || typeof node !== 'object') return;
        const map = node as Record<string, unknown>;
        for (const [key, value] of Object.entries(map)) {
          const normalized = normalizeName(key);
          const childPath = path ? `${path}.${key}` : key;
          if (
            !isExcludedName(normalized) &&
            PREFERRED_NAMES.includes(normalized) &&
            typeof value === 'string'
          ) {
            const token = cleanTokenValue(value);
            if (token) addBody(token, childPath, normalized, map, parent);
          }
          if (
            depth < 5 &&
            value &&
            typeof value === 'object'
          ) {
            walk(value, childPath, depth + 1, map);
          }
        }
      };
      walk(decoded, '', 0, null);
    }
  }
  const cookieHeaders = [
    ...response.headers,
    ...(response.redirectSetCookies ?? []),
  ];
  for (const header of cookieHeaders) {
    if (headerNameOf(header).toLowerCase() !== 'set-cookie') continue;
    const cookie = parseCookie(header.value, now);
    if (!cookie) continue;
    const normalizedName = normalizeName(cookie.name);
    if (isExcludedName(normalizedName)) continue;
    const exact = PREFERRED_NAMES.includes(normalizedName);
    if (
      !exact &&
      !COOKIE_FRAGMENTS.some((fragment) => normalizedName.includes(fragment)) &&
      !looksLikeOpaqueSessionCookie(normalizedName)
    ) {
      continue;
    }
    const token = cleanTokenValue(cookie.value);
    if (!token) continue;
    let expiresAt: string | null = null;
    let source: ApiSessionExpirySource | null = null;
    const jwt = jwtExpiry(token);
    if (jwt) {
      expiresAt = jwt;
      source = 'jwt';
    } else if (cookie.expiresAt) {
      expiresAt = cookie.expiresAt;
      source = 'cookie';
    }
    raw.push({
      candidate: candidateOf(token, 'cookie', cookie.name, expiresAt, source),
      normalizedName,
      order: order++,
    });
  }
  const nameRank = (name: string) => {
    const index = PREFERRED_NAMES.indexOf(name);
    return index >= 0 ? index : PREFERRED_NAMES.length;
  };
  const compare = (a: RawCandidate, b: RawCandidate) => {
    const kindA = a.candidate.isBody ? 0 : 1;
    const kindB = b.candidate.isBody ? 0 : 1;
    if (kindA !== kindB) return kindA - kindB;
    const jwtA = a.candidate.isJwtShaped ? 0 : 1;
    const jwtB = b.candidate.isJwtShaped ? 0 : 1;
    if (jwtA !== jwtB) return jwtA - jwtB;
    const rankA = nameRank(a.normalizedName);
    const rankB = nameRank(b.normalizedName);
    if (rankA !== rankB) return rankA - rankB;
    const nameOrder = a.normalizedName.localeCompare(b.normalizedName);
    if (nameOrder !== 0) return nameOrder;
    return a.order - b.order;
  };
  raw.sort(compare);
  const seen = new Set<string>();
  const result: ApiSessionCandidate[] = [];
  for (const entry of raw) {
    if (seen.has(entry.candidate.token)) continue;
    seen.add(entry.candidate.token);
    result.push(entry.candidate);
  }
  return result;
}

function candidateOf(
  token: string,
  kind: ApiSessionTokenKind,
  path: string,
  expiresAt: string | null,
  expirySource: ApiSessionExpirySource | null,
): ApiSessionCandidate {
  return {
    token,
    kind,
    path,
    expiresAt,
    expirySource,
    isBody: kind === 'body',
    isCookie: kind === 'cookie',
    isJwtShaped: JWT_SHAPE.test(token),
  };
}

export function detectTokensFromSendResponse(
  response: ApiSendResponse,
  receivedAt?: Date,
): ApiSessionCandidate[] {
  return detectApiSessionTokens(
    {
      status: response.status,
      headers: response.headers,
      redirectSetCookies: response.redirectSetCookies,
      bodyBase64: response.bodyBase64,
    },
    { receivedAt },
  );
}

// ---------------------------------------------------------------------------
// Session store
// ---------------------------------------------------------------------------

async function readSessions(
  warnings?: string[],
): Promise<Record<string, unknown>> {
  try {
    const raw = await window.htk.storage.read(SESSIONS_FILE);
    if (!raw) return {};
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      warnings?.push(
        'Could not read API sessions: the metadata file is not valid JSON.',
      );
      return {};
    }
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      warnings?.push('Could not read API sessions: expected a JSON object.');
      return {};
    }
    const sessions = (decoded as Record<string, unknown>)['sessions'];
    if (sessions == null) return {};
    if (typeof sessions !== 'object' || Array.isArray(sessions)) {
      warnings?.push('Could not read API sessions: sessions is not an object.');
      return {};
    }
    return { ...(sessions as Record<string, unknown>) };
  } catch {
    warnings?.push('Could not read API sessions: the metadata file is unreadable.');
    return {};
  }
}

async function writeSessions(sessions: Record<string, unknown>) {
  const sanitized: Record<string, unknown> = {};
  for (const [id, value] of Object.entries(sessions)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const metadata = { ...(value as Record<string, unknown>) };
      delete metadata['token'];
      sanitized[id] = metadata;
    } else {
      sanitized[id] = value;
    }
  }
  await window.htk.storage.write(
    SESSIONS_FILE,
    JSON.stringify({ version: 1, sessions: sanitized }, null, 2),
  );
}

async function removeEntry(
  id: string,
  sessions: Record<string, unknown>,
  warnings?: string[],
) {
  delete sessions[id];
  try {
    await writeSessions(sessions);
  } catch (error) {
    warnings?.push(
      `Could not update the stored collection sessions: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    await window.htk.secrets.delete(apiSessionSecretAccount(id));
  } catch {
    warnings?.push(
      'Could not remove the expired or unreadable session token from secure storage.',
    );
  }
}

export async function loadCollectionSession(
  collectionId: string,
  options?: { now?: Date; warnings?: string[] },
): Promise<ApiSessionModel | null> {
  const warnings = options?.warnings;
  const id = collectionId.trim();
  if (!id) return null;
  const sessions = await readSessions(warnings);
  if (!Object.prototype.hasOwnProperty.call(sessions, id)) return null;
  const account = apiSessionSecretAccount(id);
  let token: string | null = null;
  try {
    token = await window.htk.secrets.get(account);
  } catch {
    token = null;
  }
  if (!token) {
    warnings?.push('The stored session token is unavailable; the session was cleared.');
    await removeEntry(id, sessions, warnings);
    return null;
  }
  let session: ApiSessionModel;
  try {
    session = sessionFromMetadata(id, sessions[id], token);
  } catch (error) {
    warnings?.push(
      `Skipped an unreadable session: ${error instanceof Error ? error.message : String(error)}`,
    );
    await removeEntry(id, sessions, warnings);
    return null;
  }
  if (isSessionExpired(session, (options?.now ?? new Date()).getTime())) {
    warnings?.push('The stored session expired and was cleared.');
    await removeEntry(id, sessions, warnings);
    return null;
  }
  const rawMetadata = sessions[id];
  if (
    rawMetadata &&
    typeof rawMetadata === 'object' &&
    Object.prototype.hasOwnProperty.call(rawMetadata, 'token')
  ) {
    try {
      await writeSessions(sessions);
    } catch {
      await removeEntry(id, sessions, warnings);
      warnings?.push(
        'Could not remove a plaintext token from the session metadata; the session was cleared.',
      );
      return null;
    }
  }
  return session;
}

export async function saveCollectionSession(
  session: ApiSessionModel,
  warnings?: string[],
): Promise<boolean> {
  const id = session.collectionId;
  if (!id || !session.token || session.allowedOrigins.length === 0) {
    warnings?.push('Session is incomplete and was not saved.');
    return false;
  }
  const sessions = await readSessions(warnings);
  const account = apiSessionSecretAccount(id);
  let previousSecret: string | null = null;
  try {
    previousSecret = await window.htk.secrets.get(account);
  } catch {
    previousSecret = null;
  }
  try {
    await window.htk.secrets.set(account, session.token);
  } catch {
    warnings?.push(
      'Session token could not be stored securely; the session was not saved.',
    );
    return false;
  }
  const previousMetadata = sessions[id];
  sessions[id] = sessionMetadataJson(session);
  try {
    await writeSessions(sessions);
  } catch (error) {
    if (previousMetadata === undefined) delete sessions[id];
    else sessions[id] = previousMetadata;
    try {
      if (previousSecret) await window.htk.secrets.set(account, previousSecret);
      else await window.htk.secrets.delete(account);
    } catch {
      // Best effort rollback.
    }
    warnings?.push(
      `Could not save the collection session: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
  return true;
}

export async function clearCollectionSession(
  collectionId: string,
  warnings?: string[],
): Promise<boolean> {
  const id = collectionId.trim();
  if (!id) {
    warnings?.push('Collection id is required to clear a session.');
    return false;
  }
  const sessions = await readSessions(warnings);
  const removed = delete sessions[id];
  let ok = true;
  if (removed) {
    try {
      await writeSessions(sessions);
    } catch (error) {
      ok = false;
      warnings?.push(
        `Could not update the stored collection sessions: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  try {
    await window.htk.secrets.delete(apiSessionSecretAccount(id));
  } catch {
    ok = false;
    warnings?.push('Could not remove the session token from secure storage.');
  }
  return ok;
}

// ---------------------------------------------------------------------------
// Session token normalization (shared with OAuth)
// ---------------------------------------------------------------------------

const TOKEN_NOISE_CHARS =
  '\\s\\u0000-\\u001F\\u007F-\\u009F\\u00A0\\u1680\\u2000-\\u200F' +
  '\\u2028-\\u202F\\u205F\\u2060\\u2066-\\u2069\\u3000\\uFEFF';
const TOKEN_NOISE = new RegExp(`[${TOKEN_NOISE_CHARS}]+`, 'gu');
const BEARER_TOKEN_PREFIX = new RegExp(
  `^bearer(?:[${TOKEN_NOISE_CHARS}]+|$)`,
  'iu',
);
const TOKEN_LEADING_NOISE = new RegExp(`^[${TOKEN_NOISE_CHARS}]+`, 'u');

export function normalizeApiBearerToken(raw: string): string {
  let value = raw.replace(TOKEN_LEADING_NOISE, '');
  const prefix = BEARER_TOKEN_PREFIX.exec(value);
  if (prefix) value = value.slice(prefix[0].length);
  return value.replace(TOKEN_NOISE, '');
}

export function bearerHeaderValue(raw: string): string | null {
  const token = normalizeApiBearerToken(raw);
  return token ? `Bearer ${token}` : null;
}
