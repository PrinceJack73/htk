/**
 * Encrypted, portable team bundles of API collections.
 *
 * Envelope format matches the Flutter desktop implementation:
 * {
 *   "format": "htk.team-bundle.encrypted",
 *   "version": 1,
 *   "kdf": "PBKDF2-HMAC-SHA256",
 *   "iterations": 200000,
 *   "salt": "base64 (16 bytes)",
 *   "cipher": "AES-256-GCM",
 *   "nonce": "base64 (12 bytes)",
 *   "ciphertext": "base64",
 *   "mac": "base64 (16 bytes GCM tag)"
 * }
 *
 * Plaintext payload:
 * {
 *   "format": "htk.team-bundle",
 *   "version": 1,
 *   "created_at": ISO-8601,
 *   "app_version": "...",
 *   "collections": [ ...storage documents... ]
 * }
 */
import type { HttpRequestParams, HttpResponseData } from '@shared/contract';
import { normalizeTeamRelayUrl, teamRelayUrlProblem } from './stores';

export const TEAM_BUNDLE_FORMAT_ID = 'htk.team-bundle';
export const TEAM_BUNDLE_ENVELOPE_FORMAT_ID = 'htk.team-bundle.encrypted';
export const TEAM_BUNDLE_VERSION = 1;
export const TEAM_BUNDLE_KDF = 'PBKDF2-HMAC-SHA256';
export const TEAM_BUNDLE_CIPHER = 'AES-256-GCM';
export const TEAM_BUNDLE_KDF_ITERATIONS = 200000;
export const TEAM_BUNDLE_SALT_LENGTH = 16;
export const TEAM_BUNDLE_NONCE_LENGTH = 12;
export const TEAM_BUNDLE_FILE_EXTENSION = 'htkb';

export class TeamBundleException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TeamBundleException';
  }
}

export class TeamShareException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TeamShareException';
  }
}

// ---------------------------------------------------------------------------
// Binary/base64 helpers (no Node Buffer dependency)
// ---------------------------------------------------------------------------

const BASE64_CHARS =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += BASE64_CHARS[a >> 2];
    out += BASE64_CHARS[((a & 3) << 4) | (b >> 4)];
    out += i + 1 < bytes.length ? BASE64_CHARS[((b & 15) << 2) | (c >> 6)] : '=';
    out += i + 2 < bytes.length ? BASE64_CHARS[c & 63] : '=';
  }
  return out;
}

export function base64ToBytes(text: string): Uint8Array {
  const clean = text.replace(/\s+/g, '');
  if (clean.length % 4 === 1) throw new Error('Invalid base64 length');
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const ch of clean) {
    if (ch === '=') break;
    const value = BASE64_CHARS.indexOf(ch);
    if (value < 0) {
      if (ch === '-') {
        // Tolerate base64url input.
        buffer = (buffer << 6) | 62;
        bits += 6;
        continue;
      }
      if (ch === '_') {
        buffer = (buffer << 6) | 63;
        bits += 6;
        continue;
      }
      throw new Error('Invalid base64 character');
    }
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

export function utf8ToBase64(text: string): string {
  return bytesToBase64(new TextEncoder().encode(text));
}

export function base64ToUtf8(text: string): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(base64ToBytes(text));
}

function getSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new TeamBundleException('WebCrypto is not available in this environment.');
  }
  return subtle;
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  const cryptoObj = globalThis.crypto;
  if (cryptoObj?.getRandomValues) {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// Payload
// ---------------------------------------------------------------------------

export type BundleCollectionDocument = Record<string, unknown>;

export interface TeamBundlePayloadData {
  version: number;
  createdAt: Date;
  appVersion: string;
  collections: BundleCollectionDocument[];
}

function jsonMap(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function intValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function collectionName(document: BundleCollectionDocument): string {
  const name = document.name;
  return typeof name === 'string' && name.trim() ? name.trim() : 'Untitled collection';
}

export class TeamBundlePayload implements TeamBundlePayloadData {
  readonly version: number;
  readonly createdAt: Date;
  readonly appVersion: string;
  readonly collections: BundleCollectionDocument[];

  constructor(data: TeamBundlePayloadData) {
    this.version = data.version;
    this.createdAt = data.createdAt;
    this.appVersion = data.appVersion;
    this.collections = [...data.collections];
  }

  static fromCollections(
    collections: Iterable<BundleCollectionDocument>,
    options: { appVersion: string; createdAt?: Date },
  ): TeamBundlePayload {
    const documents = Array.from(collections);
    if (documents.length === 0) {
      throw new TeamBundleException('There are no collections to export.');
    }
    return new TeamBundlePayload({
      version: TEAM_BUNDLE_VERSION,
      createdAt: options.createdAt ?? new Date(),
      appVersion: options.appVersion,
      collections: documents,
    });
  }

  static fromJson(raw: unknown): TeamBundlePayload {
    const map = jsonMap(raw);
    if (!map) {
      throw new TeamBundleException('The decrypted team bundle is not a JSON object.');
    }
    if (map.format !== TEAM_BUNDLE_FORMAT_ID) {
      throw new TeamBundleException('The decrypted data is not a team bundle payload.');
    }
    const version = intValue(map.version);
    if (version === null) {
      throw new TeamBundleException('The team bundle has no version.');
    }
    if (version > TEAM_BUNDLE_VERSION) {
      throw new TeamBundleException(
        `This team bundle uses unsupported payload version ${version}. Update the app to import it.`,
      );
    }
    if (version < 1) {
      throw new TeamBundleException(`This team bundle uses invalid payload version ${version}.`);
    }
    if (!Array.isArray(map.collections)) {
      throw new TeamBundleException('The team bundle has no collection list.');
    }
    const collections: BundleCollectionDocument[] = [];
    for (const entry of map.collections) {
      const doc = jsonMap(entry);
      if (!doc) {
        throw new TeamBundleException('The team bundle contains an invalid collection document.');
      }
      collections.push(doc);
    }
    if (collections.length === 0) {
      throw new TeamBundleException('The team bundle contains no collections.');
    }
    const createdRaw = typeof map.created_at === 'string' ? map.created_at.trim() : '';
    const created = createdRaw ? new Date(createdRaw) : null;
    if (!created || Number.isNaN(created.getTime())) {
      throw new TeamBundleException('The team bundle has an invalid creation time.');
    }
    const appVersion = typeof map.app_version === 'string' ? map.app_version.trim() : '';
    if (!appVersion) {
      throw new TeamBundleException('The team bundle has no app version.');
    }
    return new TeamBundlePayload({
      version,
      createdAt: created,
      appVersion,
      collections,
    });
  }

  get collectionCount(): number {
    return this.collections.length;
  }

  get collectionNames(): string[] {
    return this.collections.map(collectionName);
  }

  toJson(): Record<string, unknown> {
    return {
      format: TEAM_BUNDLE_FORMAT_ID,
      version: this.version,
      created_at: this.createdAt.toISOString(),
      app_version: this.appVersion,
      collections: this.collections,
    };
  }

  toJsonString(): string {
    return JSON.stringify(this.toJson());
  }
}

// ---------------------------------------------------------------------------
// Encryption / decryption
// ---------------------------------------------------------------------------

async function deriveKey(
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
): Promise<CryptoKey> {
  const subtle = getSubtle();
  const material = await subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as unknown as BufferSource,
      iterations,
      hash: 'SHA-256',
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export interface EncryptTeamBundleOptions {
  passphrase: string;
  /** Injectable deterministic salt+nonce for tests. */
  salt?: Uint8Array;
  nonce?: Uint8Array;
  iterations?: number;
}

export async function encryptTeamBundlePayload(
  payload: TeamBundlePayload,
  options: EncryptTeamBundleOptions,
): Promise<string> {
  const iterations = options.iterations ?? TEAM_BUNDLE_KDF_ITERATIONS;
  if (!options.passphrase) {
    throw new TeamBundleException('Enter a passphrase to export the bundle.');
  }
  if (payload.collections.length === 0) {
    throw new TeamBundleException('There are no collections to export.');
  }
  if (iterations < 1000) {
    throw new TeamBundleException('The key derivation work factor is too low.');
  }
  const salt = options.salt ?? randomBytes(TEAM_BUNDLE_SALT_LENGTH);
  const nonce = options.nonce ?? randomBytes(TEAM_BUNDLE_NONCE_LENGTH);
  if (salt.length !== TEAM_BUNDLE_SALT_LENGTH) {
    throw new TeamBundleException('Invalid salt length.');
  }
  if (nonce.length !== TEAM_BUNDLE_NONCE_LENGTH) {
    throw new TeamBundleException('Invalid nonce length.');
  }
  const subtle = getSubtle();
  const key = await deriveKey(options.passphrase, salt, iterations);
  const plaintext = new TextEncoder().encode(payload.toJsonString());
  const encrypted = new Uint8Array(
    await subtle.encrypt(
      { name: 'AES-GCM', iv: nonce as unknown as BufferSource, tagLength: 128 },
      key,
      plaintext,
    ),
  );
  const ciphertext = encrypted.slice(0, Math.max(0, encrypted.length - 16));
  const mac = encrypted.slice(encrypted.length - 16);
  const envelope = {
    format: TEAM_BUNDLE_ENVELOPE_FORMAT_ID,
    version: TEAM_BUNDLE_VERSION,
    kdf: TEAM_BUNDLE_KDF,
    iterations,
    salt: bytesToBase64(salt),
    cipher: TEAM_BUNDLE_CIPHER,
    nonce: bytesToBase64(nonce),
    ciphertext: bytesToBase64(ciphertext),
    mac: bytesToBase64(mac),
  };
  return JSON.stringify(envelope);
}

export async function createTeamBundleEnvelope(options: {
  collections: Iterable<BundleCollectionDocument>;
  appVersion: string;
  passphrase: string;
  createdAt?: Date;
  salt?: Uint8Array;
  nonce?: Uint8Array;
  iterations?: number;
}): Promise<string> {
  const payload = TeamBundlePayload.fromCollections(options.collections, {
    appVersion: options.appVersion,
    createdAt: options.createdAt,
  });
  return encryptTeamBundlePayload(payload, {
    passphrase: options.passphrase,
    salt: options.salt,
    nonce: options.nonce,
    iterations: options.iterations,
  });
}

function decodeBase64Field(value: unknown, label: string): Uint8Array {
  if (typeof value !== 'string' || !value) {
    throw new TeamBundleException(`This team bundle has an invalid ${label}.`);
  }
  try {
    return base64ToBytes(value);
  } catch {
    throw new TeamBundleException(`This team bundle has an invalid ${label}.`);
  }
}

export async function decryptTeamBundleEnvelope(
  envelopeText: string,
  passphrase: string,
): Promise<TeamBundlePayload> {
  if (!passphrase) {
    throw new TeamBundleException('Enter the bundle passphrase.');
  }
  const trimmed = envelopeText.trim();
  if (!trimmed) {
    throw new TeamBundleException('Paste a team bundle or enter a path.');
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(trimmed);
  } catch {
    throw new TeamBundleException(
      'This is not a valid team bundle: the envelope is not JSON.',
    );
  }
  const map = jsonMap(decoded);
  if (!map) {
    throw new TeamBundleException(
      'This is not a valid team bundle: the envelope must be a JSON object.',
    );
  }
  if (map.format !== TEAM_BUNDLE_ENVELOPE_FORMAT_ID) {
    throw new TeamBundleException('This is not an HTK team bundle envelope.');
  }
  const version = intValue(map.version);
  if (version === null) {
    throw new TeamBundleException('The team bundle has no envelope version.');
  }
  if (version > TEAM_BUNDLE_VERSION) {
    throw new TeamBundleException(
      `This team bundle uses unsupported envelope version ${version}. Update the app to import it.`,
    );
  }
  if (version < 1) {
    throw new TeamBundleException(`This team bundle uses invalid envelope version ${version}.`);
  }
  if (map.kdf !== TEAM_BUNDLE_KDF) {
    throw new TeamBundleException(
      'This team bundle uses an unsupported key derivation method.',
    );
  }
  if (map.cipher !== TEAM_BUNDLE_CIPHER) {
    throw new TeamBundleException('This team bundle uses an unsupported encryption method.');
  }
  const iterations = intValue(map.iterations);
  if (iterations === null || iterations < 1000) {
    throw new TeamBundleException('This team bundle has invalid key derivation parameters.');
  }
  const salt = decodeBase64Field(map.salt, 'salt');
  if (salt.length !== TEAM_BUNDLE_SALT_LENGTH) {
    throw new TeamBundleException('This team bundle has an invalid salt.');
  }
  const nonce = decodeBase64Field(map.nonce, 'nonce');
  if (nonce.length !== TEAM_BUNDLE_NONCE_LENGTH) {
    throw new TeamBundleException('This team bundle has an invalid nonce.');
  }
  const ciphertext = decodeBase64Field(map.ciphertext, 'encrypted payload');
  if (ciphertext.length === 0) {
    throw new TeamBundleException('This team bundle has no encrypted payload.');
  }
  const mac = decodeBase64Field(map.mac, 'authentication code');
  if (mac.length !== 16) {
    throw new TeamBundleException('This team bundle has an invalid authentication code.');
  }
  const subtle = getSubtle();
  const key = await deriveKey(passphrase, salt, iterations);
  const combined = new Uint8Array(ciphertext.length + mac.length);
  combined.set(ciphertext, 0);
  combined.set(mac, ciphertext.length);
  let clearText: ArrayBuffer;
  try {
    clearText = await subtle.decrypt(
      { name: 'AES-GCM', iv: nonce as unknown as BufferSource, tagLength: 128 },
      key,
      combined as unknown as BufferSource,
    );
  } catch {
    throw new TeamBundleException(
      'Could not decrypt the team bundle. Check the passphrase and that the file was not modified.',
    );
  }
  let payloadJson: unknown;
  try {
    payloadJson = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(clearText));
  } catch {
    throw new TeamBundleException('The decrypted team bundle payload is not valid JSON.');
  }
  return TeamBundlePayload.fromJson(payloadJson);
}

export function teamBundleFileName(time: Date = new Date()): string {
  const utc = new Date(time.getTime());
  const pad = (value: number) => String(value).padStart(2, '0');
  const stamp = `${utc.getUTCFullYear()}${pad(utc.getUTCMonth() + 1)}${pad(
    utc.getUTCDate(),
  )}T${pad(utc.getUTCHours())}${pad(utc.getUTCMinutes())}${pad(utc.getUTCSeconds())}Z`;
  return `htk-team-bundle-${stamp}.${TEAM_BUNDLE_FILE_EXTENSION}`;
}

// ---------------------------------------------------------------------------
// Relay client helpers (via window.htk.http.request)
// ---------------------------------------------------------------------------

export interface TeamShareUpload {
  id: string;
  relayUrl: string;
  shareLink: string;
  expiresAt: Date | null;
}

export interface TeamShareLink {
  relayUrl: string;
  id: string;
  downloadUrl: string;
  shareLink: string;
}

function normalizeRelay(raw: string): string {
  let value = normalizeTeamRelayUrl(raw);
  try {
    const url = new URL(value);
    if (url.pathname === '/' && value.endsWith('/')) value = value.slice(0, -1);
  } catch {
    // Validation reports the problem later.
  }
  return value;
}

function relayProblem(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return 'Relay URL must be an http(s) URL.';
    }
    if (url.search || url.hash || url.username || url.password) {
      return 'Relay URL must not contain a query, fragment or credentials.';
    }
    return null;
  } catch {
    return 'Relay URL must be an http(s) URL.';
  }
}

function appendSegments(relay: string, extra: string[]): string {
  const url = new URL(relay);
  const segments = url.pathname
    .split('/')
    .filter(Boolean)
    .concat(extra)
    .map(encodeURIComponent);
  return `${url.origin}/${segments.join('/')}`;
}

export function parseTeamShareLink(raw: string): TeamShareLink | null {
  const value = raw.trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password || url.search || url.hash) return null;
  const segments = url.pathname.split('/').filter(Boolean);
  let marker: number;
  if (segments.length >= 2 && segments[segments.length - 2] === 's') {
    marker = segments.length - 2;
  } else if (
    segments.length >= 3 &&
    segments[segments.length - 3] === 'v1' &&
    segments[segments.length - 2] === 'bundles'
  ) {
    marker = segments.length - 3;
  } else {
    return null;
  }
  const id = segments[segments.length - 1].trim();
  if (!id) return null;
  const prefixSegments = segments.slice(0, marker);
  const relayBase = new URL(`${url.origin}/${prefixSegments.join('/')}`);
  if (prefixSegments.length === 0) relayBase.pathname = '';
  return {
    relayUrl: normalizeRelay(relayBase.toString().replace(/\/$/, '')),
    id,
    downloadUrl: appendSegments(relayBase.toString(), ['s', id]),
    shareLink: appendSegments(relayBase.toString(), ['s', id]),
  };
}

function sameRelay(first: string, second: string): boolean {
  return normalizeRelay(first).toLowerCase() === normalizeRelay(second).toLowerCase();
}

function looksLikeHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && Boolean(url.hostname);
  } catch {
    return false;
  }
}

function relayErrorDetail(body: string): string | null {
  const text = body.trim();
  if (!text) return null;
  try {
    const decoded = JSON.parse(text) as unknown;
    if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
      const map = decoded as Record<string, unknown>;
      for (const key of ['error', 'message', 'detail']) {
        const value = map[key];
        if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 160);
      }
    }
  } catch {
    // Plain-text relay errors below.
  }
  if (text.startsWith('<') || text.startsWith('{') || text.startsWith('[')) return null;
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length <= 160 ? collapsed : `${collapsed.slice(0, 157)}…`;
}

function relayHttpError(status: number, body: string): TeamShareException {
  if (status === 401 || status === 403) {
    return new TeamShareException(
      `The relay rejected the share token (HTTP ${status}). Check the bearer token in Settings → Team sharing.`,
    );
  }
  if (status === 404) {
    return new TeamShareException(
      'The relay has no bundle with that id (HTTP 404). The link may have expired or already been deleted.',
    );
  }
  if (status === 429) {
    return new TeamShareException('The relay is rate limiting uploads (HTTP 429). Try again later.');
  }
  if (status === 413) {
    return new TeamShareException('The relay rejected the bundle as too large (HTTP 413).');
  }
  const detail = relayErrorDetail(body);
  return new TeamShareException(
    `The relay returned HTTP ${status}${detail ? `: ${detail}` : ''}.`,
  );
}

async function httpRequest(params: HttpRequestParams): Promise<HttpResponseData> {
  const http = typeof window !== 'undefined' ? window.htk?.http : undefined;
  if (!http?.request) {
    throw new TeamShareException('HTTP requests are unavailable outside the desktop app.');
  }
  return http.request(params);
}

export interface RelayOptions {
  relayUrl: string;
  token?: string | null;
}

export async function uploadTeamBundleEnvelope(
  envelope: string,
  options: RelayOptions,
): Promise<TeamShareUpload> {
  const relayUrl = normalizeRelay(options.relayUrl);
  const problem = relayProblem(relayUrl);
  if (problem) throw new TeamShareException(problem);
  const body = envelope.trim();
  if (!body) throw new TeamShareException('There is no encrypted bundle to upload.');
  const token = options.token?.trim();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  let response: HttpResponseData;
  try {
    response = await httpRequest({
      url: appendSegments(relayUrl, ['v1', 'bundles']),
      method: 'POST',
      headers,
      bodyBase64: utf8ToBase64(body),
      timeoutMs: 20000,
    });
  } catch (error) {
    if (error instanceof TeamShareException) throw error;
    throw new TeamShareException(`Could not reach the relay at ${relayUrl}: ${String(error)}`);
  }
  const text = base64ToUtf8(response.bodyBase64 ?? '');
  if (response.error) {
    throw new TeamShareException(`Could not reach the relay at ${relayUrl}: ${response.error}.`);
  }
  if (response.status < 200 || response.status >= 300) {
    throw relayHttpError(response.status, text);
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch {
    throw new TeamShareException('The relay returned invalid JSON instead of an upload result.');
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new TeamShareException('The relay upload result is not a JSON object.');
  }
  const map = decoded as Record<string, unknown>;
  const id = typeof map.id === 'string' ? map.id.trim() : '';
  if (!id) throw new TeamShareException('The relay upload result has no bundle id.');
  let expiresAt: Date | null = null;
  const rawExpiry = map.expires_at_unix_ms;
  if (typeof rawExpiry === 'number' && Number.isFinite(rawExpiry)) {
    expiresAt = new Date(rawExpiry);
  } else if (typeof rawExpiry === 'string' && /^\d+$/.test(rawExpiry.trim())) {
    expiresAt = new Date(Number.parseInt(rawExpiry.trim(), 10));
  }
  return {
    id,
    relayUrl,
    shareLink: appendSegments(relayUrl, ['s', id]),
    expiresAt,
  };
}

export async function downloadTeamBundleEnvelope(
  source: string,
  options: RelayOptions,
): Promise<string> {
  const relayUrl = normalizeRelay(options.relayUrl);
  const value = source.trim();
  if (!value) throw new TeamShareException('Enter a relay bundle id or share link.');
  const parsedLink = parseTeamShareLink(value);
  let url: string;
  let includeToken = false;
  if (parsedLink) {
    url = parsedLink.downloadUrl;
    includeToken = sameRelay(parsedLink.relayUrl, relayUrl);
  } else if (looksLikeHttpUrl(value)) {
    throw new TeamShareException(
      'That relay URL has no bundle id. Paste a share link ending in /s/<id>.',
    );
  } else {
    if (value.includes('/') || value.includes('\\')) {
      throw new TeamShareException('Enter a relay bundle id or share link.');
    }
    const problem = relayProblem(relayUrl);
    if (problem) throw new TeamShareException(problem);
    url = appendSegments(relayUrl, ['v1', 'bundles', value]);
    includeToken = true;
  }
  const token = options.token?.trim();
  const headers: Record<string, string> = {
    Accept: 'application/json, application/octet-stream;q=0.9, */*;q=0.1',
  };
  if (includeToken && token) headers.Authorization = `Bearer ${token}`;
  let response: HttpResponseData;
  try {
    response = await httpRequest({ url, method: 'GET', headers, timeoutMs: 20000 });
  } catch (error) {
    if (error instanceof TeamShareException) throw error;
    throw new TeamShareException(`Could not reach the relay at ${url}: ${String(error)}`);
  }
  const text = base64ToUtf8(response.bodyBase64 ?? '');
  if (response.error) {
    throw new TeamShareException(`Could not reach the relay at ${url}: ${response.error}.`);
  }
  if (response.status < 200 || response.status >= 300) {
    throw relayHttpError(response.status, text);
  }
  const envelope = text.trim();
  if (!envelope) throw new TeamShareException('The relay returned an empty bundle.');
  return envelope;
}

export { teamRelayUrlProblem };
