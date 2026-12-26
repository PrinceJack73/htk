/**
 * Encrypted, portable team bundles of API collections (PKCS#5 PBKDF2-HMAC-SHA256
 * + AES-256-GCM via WebCrypto), plus an optional self-hosted relay client.
 */
import {
  base64ToBytes,
  base64ToUtf8,
  bytesToBase64,
  randomBytes,
  utf8ToBase64,
  utf8ToBytes,
} from './encoding';
import { collectionToDocument, type CollectionModel } from '../api-model';

export const TEAM_BUNDLE_FORMAT_ID = 'htk.team-bundle';
export const TEAM_BUNDLE_ENVELOPE_FORMAT_ID = 'htk.team-bundle.encrypted';
export const TEAM_BUNDLE_VERSION = 1;
export const TEAM_BUNDLE_KDF_ALGORITHM = 'PBKDF2-HMAC-SHA256';
export const TEAM_BUNDLE_CIPHER_ALGORITHM = 'AES-256-GCM';
export const TEAM_BUNDLE_KDF_ITERATIONS = 200000;
export const TEAM_BUNDLE_SALT_LENGTH = 16;
export const TEAM_BUNDLE_NONCE_LENGTH = 12;
export const TEAM_BUNDLE_FILE_EXTENSION = 'htkb';
export const TEAM_SHARE_SETTINGS_FILE = 'team_share.json';
export const TEAM_SHARE_TOKEN_ACCOUNT = 'team.share.token';

export class TeamBundleException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TeamBundleException';
  }
}

export interface TeamBundlePayload {
  version: number;
  createdAt: string;
  appVersion: string;
  collections: Record<string, unknown>[];
}

function jsonMap(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function intValue(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function teamBundlePayloadFromCollections(
  collections: CollectionModel[],
  appVersion: string,
  createdAt?: Date,
): TeamBundlePayload {
  if (collections.length === 0) {
    throw new TeamBundleException('There are no collections to export.');
  }
  return {
    version: TEAM_BUNDLE_VERSION,
    createdAt: (createdAt ?? new Date()).toISOString(),
    appVersion,
    collections: collections.map(
      (collection) => JSON.parse(collectionToDocument(collection).document) as Record<string, unknown>,
    ),
  };
}

export function teamBundlePayloadFromJson(raw: unknown): TeamBundlePayload {
  const map = jsonMap(raw);
  if (!map) {
    throw new TeamBundleException(
      'The decrypted team bundle is not a JSON object.',
    );
  }
  if (map['format'] !== TEAM_BUNDLE_FORMAT_ID) {
    throw new TeamBundleException(
      'The decrypted data is not a team bundle payload.',
    );
  }
  const version = intValue(map['version']);
  if (version == null) {
    throw new TeamBundleException('The team bundle has no version.');
  }
  if (version > TEAM_BUNDLE_VERSION) {
    throw new TeamBundleException(
      `This team bundle uses unsupported payload version ${version}. Update the app to import it.`,
    );
  }
  if (version < 1) {
    throw new TeamBundleException(
      `This team bundle uses invalid payload version ${version}.`,
    );
  }
  const rawCollections = map['collections'];
  if (!Array.isArray(rawCollections)) {
    throw new TeamBundleException('The team bundle has no collection list.');
  }
  const collections: Record<string, unknown>[] = [];
  for (const entry of rawCollections) {
    const document = jsonMap(entry);
    if (!document) {
      throw new TeamBundleException(
        'The team bundle contains an invalid collection document.',
      );
    }
    collections.push(document);
  }
  if (collections.length === 0) {
    throw new TeamBundleException('The team bundle contains no collections.');
  }
  const rawCreated = map['created_at'];
  const createdTime =
    typeof rawCreated === 'string' && rawCreated.trim()
      ? Date.parse(rawCreated.trim())
      : NaN;
  if (!Number.isFinite(createdTime)) {
    throw new TeamBundleException(
      'The team bundle has an invalid creation time.',
    );
  }
  const appVersion =
    typeof map['app_version'] === 'string' ? map['app_version'].trim() : '';
  if (!appVersion) {
    throw new TeamBundleException('The team bundle has no app version.');
  }
  return {
    version,
    createdAt: new Date(createdTime).toISOString(),
    appVersion,
    collections,
  };
}

function payloadJson(payload: TeamBundlePayload) {
  return {
    format: TEAM_BUNDLE_FORMAT_ID,
    version: payload.version,
    created_at: payload.createdAt,
    app_version: payload.appVersion,
    collections: payload.collections,
  };
}

async function deriveKey(
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    utf8ToBytes(passphrase) as unknown as BufferSource,
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as unknown as BufferSource,
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptTeamBundlePayload(
  payload: TeamBundlePayload,
  options: { passphrase: string; iterations?: number },
): Promise<string> {
  const { passphrase } = options;
  const iterations = options.iterations ?? TEAM_BUNDLE_KDF_ITERATIONS;
  if (!passphrase) {
    throw new TeamBundleException('Enter a passphrase to export the bundle.');
  }
  if (payload.collections.length === 0) {
    throw new TeamBundleException('There are no collections to export.');
  }
  if (iterations < 1000) {
    throw new TeamBundleException('The key derivation work factor is too low.');
  }
  const salt = randomBytes(TEAM_BUNDLE_SALT_LENGTH);
  const nonce = randomBytes(TEAM_BUNDLE_NONCE_LENGTH);
  const key = await deriveKey(passphrase, salt, iterations);
  const clearText = utf8ToBytes(JSON.stringify(payloadJson(payload)));
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: nonce as unknown as BufferSource,
        tagLength: 128,
      },
      key,
      clearText as unknown as BufferSource,
    ),
  );
  const ciphertext = encrypted.slice(0, encrypted.length - 16);
  const mac = encrypted.slice(encrypted.length - 16);
  return JSON.stringify({
    format: TEAM_BUNDLE_ENVELOPE_FORMAT_ID,
    version: TEAM_BUNDLE_VERSION,
    kdf: TEAM_BUNDLE_KDF_ALGORITHM,
    iterations,
    salt: bytesToBase64(salt),
    cipher: TEAM_BUNDLE_CIPHER_ALGORITHM,
    nonce: bytesToBase64(nonce),
    ciphertext: bytesToBase64(ciphertext),
    mac: bytesToBase64(mac),
  });
}

export async function createTeamBundleEnvelope(config: {
  collections: CollectionModel[];
  appVersion: string;
  passphrase: string;
  createdAt?: Date;
  iterations?: number;
}): Promise<string> {
  return encryptTeamBundlePayload(
    teamBundlePayloadFromCollections(
      config.collections,
      config.appVersion,
      config.createdAt,
    ),
    { passphrase: config.passphrase, iterations: config.iterations },
  );
}

function decodeBase64Strict(value: unknown): Uint8Array | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    return base64ToBytes(value);
  } catch {
    return null;
  }
}

export async function decryptTeamBundleEnvelope(
  envelope: string,
  passphrase: string,
): Promise<TeamBundlePayload> {
  if (!passphrase) {
    throw new TeamBundleException('Enter the bundle passphrase.');
  }
  const trimmed = envelope.trim();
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
  if (map['format'] !== TEAM_BUNDLE_ENVELOPE_FORMAT_ID) {
    throw new TeamBundleException('This is not an HTK team bundle envelope.');
  }
  const version = intValue(map['version']);
  if (version == null) {
    throw new TeamBundleException('The team bundle has no envelope version.');
  }
  if (version > TEAM_BUNDLE_VERSION) {
    throw new TeamBundleException(
      `This team bundle uses unsupported envelope version ${version}. Update the app to import it.`,
    );
  }
  if (version < 1) {
    throw new TeamBundleException(
      `This team bundle uses invalid envelope version ${version}.`,
    );
  }
  if (map['kdf'] !== TEAM_BUNDLE_KDF_ALGORITHM) {
    throw new TeamBundleException(
      'This team bundle uses an unsupported key derivation method.',
    );
  }
  if (map['cipher'] !== TEAM_BUNDLE_CIPHER_ALGORITHM) {
    throw new TeamBundleException(
      'This team bundle uses an unsupported encryption method.',
    );
  }
  const iterations = intValue(map['iterations']);
  if (iterations == null || iterations < 1000) {
    throw new TeamBundleException(
      'This team bundle has invalid key derivation parameters.',
    );
  }
  const salt = decodeBase64Strict(map['salt']);
  const nonce = decodeBase64Strict(map['nonce']);
  const ciphertext = decodeBase64Strict(map['ciphertext']);
  const mac = decodeBase64Strict(map['mac']);
  if (!salt || salt.length !== TEAM_BUNDLE_SALT_LENGTH) {
    throw new TeamBundleException('This team bundle has an invalid salt.');
  }
  if (!nonce || nonce.length !== TEAM_BUNDLE_NONCE_LENGTH) {
    throw new TeamBundleException('This team bundle has an invalid nonce.');
  }
  if (!ciphertext || ciphertext.length === 0) {
    throw new TeamBundleException('This team bundle has no encrypted payload.');
  }
  if (!mac || mac.length !== 16) {
    throw new TeamBundleException(
      'This team bundle has an invalid authentication code.',
    );
  }
  const combined = new Uint8Array(ciphertext.length + mac.length);
  combined.set(ciphertext, 0);
  combined.set(mac, ciphertext.length);
  const key = await deriveKey(passphrase, salt, iterations);
  let clearText: ArrayBuffer;
  try {
    clearText = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: nonce as unknown as BufferSource,
        tagLength: 128,
      },
      key,
      combined as unknown as BufferSource,
    );
  } catch {
    throw new TeamBundleException(
      'Could not decrypt the team bundle. Check the passphrase and that the file was not modified.',
    );
  }
  let payloadJsonValue: unknown;
  try {
    payloadJsonValue = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(clearText));
  } catch {
    throw new TeamBundleException(
      'The decrypted team bundle payload is not valid JSON.',
    );
  }
  return teamBundlePayloadFromJson(payloadJsonValue);
}

export function teamBundleFileName(time: Date): string {
  const iso = time.toISOString();
  const stamp = `${iso.slice(0, 10).replace(/-/g, '')}T${iso.slice(11, 19).replace(/:/g, '')}Z`;
  return `htk-team-bundle-${stamp}.${TEAM_BUNDLE_FILE_EXTENSION}`;
}

// ---------------------------------------------------------------------------
// Relay settings + client
// ---------------------------------------------------------------------------

export interface TeamShareSettings {
  enabled: boolean;
  relayUrl: string;
  sharedNotesEnabled: boolean;
  workspaceKey: string;
}

export function normalizeTeamRelayUrl(raw: string): string {
  let value = raw.trim();
  while (value.endsWith('/')) value = value.slice(0, -1);
  return value;
}

export function teamRelayUrlProblem(raw: string): string | null {
  const value = normalizeTeamRelayUrl(raw);
  if (!value) return 'Relay URL is required.';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'Relay URL must be an http(s) URL.';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return 'Relay URL must be an http(s) URL.';
  }
  if (!url.hostname) return 'Relay URL must be an http(s) URL.';
  if (url.search || url.hash || url.username || url.password) {
    return 'Relay URL must not contain a query, fragment or credentials.';
  }
  return null;
}

export async function loadTeamShareSettings(): Promise<{
  settings: TeamShareSettings;
  token: string | null;
}> {
  let settings: TeamShareSettings = {
    enabled: false,
    relayUrl: '',
    sharedNotesEnabled: false,
    workspaceKey: '',
  };
  try {
    const raw = await window.htk.storage.read(TEAM_SHARE_SETTINGS_FILE);
    if (raw) {
      const decoded = jsonMap(JSON.parse(raw));
      if (decoded) {
        settings = {
          enabled: decoded['enabled'] === true,
          relayUrl: normalizeTeamRelayUrl(
            typeof decoded['relay_url'] === 'string' ? decoded['relay_url'] : '',
          ),
          sharedNotesEnabled: decoded['shared_notes_enabled'] === true,
          workspaceKey:
            typeof decoded['workspace_key'] === 'string'
              ? decoded['workspace_key'].trim()
              : '',
        };
      }
    }
  } catch {
    // Ignore unreadable settings.
  }
  let token: string | null = null;
  try {
    token = await window.htk.secrets.get(TEAM_SHARE_TOKEN_ACCOUNT);
  } catch {
    token = null;
  }
  return { settings, token };
}

export interface TeamShareUpload {
  id: string;
  relayUrl: string;
  shareLink: string;
  expiresAt: Date | null;
}

export interface TeamShareLink {
  relayUrl: string;
  id: string;
  downloadUri: string;
  shareLink: string;
}

export function parseTeamShareLink(raw: string): TeamShareLink | null {
  const trimmed = raw.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const parts = url.pathname.split('/').filter(Boolean);
  let id = '';
  let relayPathParts: string[] = [];
  if (parts.length >= 2 && parts[parts.length - 2] === 's') {
    id = parts[parts.length - 1];
    relayPathParts = parts.slice(0, -2);
  } else if (
    parts.length >= 3 &&
    parts[parts.length - 3] === 'v1' &&
    parts[parts.length - 2] === 'bundles'
  ) {
    id = parts[parts.length - 1];
    relayPathParts = parts.slice(0, -3);
  } else {
    return null;
  }
  if (!id) return null;
  const relayUrl =
    `${url.protocol}//${url.host}${relayPathParts.length ? `/${relayPathParts.join('/')}` : ''}`.replace(/\/+$/, '');
  const downloadUri = `${relayUrl}/s/${encodeURIComponent(id)}`;
  return { relayUrl, id, downloadUri, shareLink: downloadUri };
}

function sameRelay(a: string, b: string): boolean {
  return normalizeTeamRelayUrl(a).toLowerCase() === normalizeTeamRelayUrl(b).toLowerCase();
}

export async function uploadTeamBundle(
  relayUrl: string,
  envelope: string,
  bearerToken?: string | null,
): Promise<TeamShareUpload> {
  const relay = normalizeTeamRelayUrl(relayUrl);
  const problem = teamRelayUrlProblem(relay);
  if (problem) throw new TeamBundleException(problem);
  const response = await window.htk.http.request({
    url: `${relay}/v1/bundles`,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}),
    },
    bodyBase64: utf8ToBase64(envelope),
    timeoutMs: 20000,
  });
  if (response.error) {
    throw new TeamBundleException(`Could not reach the relay: ${response.error}`);
  }
  const text = response.bodyBase64 ? base64ToUtf8(response.bodyBase64) : '';
  if (response.status < 200 || response.status >= 300) {
    throw new TeamBundleException(
      `The relay returned HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : '.'}`,
    );
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch {
    throw new TeamBundleException('The relay returned an invalid upload response.');
  }
  const map = jsonMap(decoded);
  const id = map && typeof map['id'] === 'string' ? map['id'].trim() : '';
  if (!map || !id) {
    throw new TeamBundleException('The relay returned an invalid upload response.');
  }
  const expiresRaw = map['expires_at_unix_ms'];
  const expiresAt =
    typeof expiresRaw === 'number' && Number.isFinite(expiresRaw)
      ? new Date(expiresRaw)
      : null;
  return {
    id,
    relayUrl: relay,
    shareLink: `${relay}/s/${encodeURIComponent(id)}`,
    expiresAt,
  };
}

export async function downloadTeamBundleLink(
  link: TeamShareLink,
  options?: { configuredRelay?: string; bearerToken?: string | null },
): Promise<string> {
  const token =
    options?.configuredRelay &&
    sameRelay(options.configuredRelay, link.relayUrl)
      ? options.bearerToken
      : null;
  const response = await window.htk.http.request({
    url: link.downloadUri,
    method: 'GET',
    headers: {
      Accept: 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    timeoutMs: 20000,
  });
  if (response.error) {
    throw new TeamBundleException(`Could not reach the relay: ${response.error}`);
  }
  const text = response.bodyBase64 ? base64ToUtf8(response.bodyBase64) : '';
  if (response.status < 200 || response.status >= 300) {
    throw new TeamBundleException(
      `The relay returned HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : '.'}`,
    );
  }
  return text;
}
