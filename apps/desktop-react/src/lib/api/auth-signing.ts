/**
 * Request signing for the API client's computed authorization types.
 *
 * The document builder resolves variables and adds static auth headers
 * (Basic/Bearer/API key/OAuth 2.0). Everything that needs a digest, nonce,
 * timestamp or private key is signed asynchronously here, immediately before
 * the document is handed to the daemon.
 */
import type { ApiAuthModel } from '../api-model';
import {
  base64ToBytes,
  bytesToBase64,
  bytesToBase64Url,
  bytesToHex,
  randomBytes,
  utf8ToBytes,
} from './encoding';

type JsonMap = Record<string, any>;

export interface AuthSigningAwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface AuthSigningContext {
  /** Deterministic clock for tests. */
  now?: Date;
  /** Deterministic nonce for tests (Hawk, OAuth 1.0, EdgeGrid, ASAP jti). */
  nonce?: string;
  /** Deterministic jti for ASAP tests. */
  jti?: string;
  /** Injectable randomness for tests. */
  random?: (length: number) => Uint8Array;
  /** Resolved AWS profile credentials, supplied by the desktop shell. */
  awsCredentials?: AuthSigningAwsCredentials | null;
  /** Environment fallback for AWS credentials (Requestly checks these). */
  awsEnv?: Record<string, string | undefined>;
  /** Disabled auto-generated headers from the request. */
  disabledAutoHeaders?: string[];
}

export interface AuthSigningResult {
  document: JsonMap;
  warnings: string[];
}

const SHA_1 = 'SHA-1';

function bytes(length: number, ctx: AuthSigningContext): Uint8Array {
  return ctx.random ? ctx.random(length) : randomBytes(length);
}

function nowOf(ctx: AuthSigningContext): Date {
  return ctx.now ? new Date(ctx.now.getTime()) : new Date();
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((total, part) => total + part.length, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function toBytes(value: Uint8Array | string): Uint8Array {
  return typeof value === 'string' ? utf8ToBytes(value) : value;
}

function toBufferSource(value: Uint8Array | string): Uint8Array<ArrayBuffer> {
  return toBytes(value) as Uint8Array<ArrayBuffer>;
}

async function digest(
  algorithm: string,
  data: Uint8Array | string,
): Promise<Uint8Array> {
  const result = await crypto.subtle.digest(algorithm, toBufferSource(data));
  return new Uint8Array(result);
}

async function hmac(
  algorithm: string,
  key: Uint8Array | string,
  data: Uint8Array | string,
): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    toBufferSource(key),
    { name: 'HMAC', hash: algorithm },
    false,
    ['sign'],
  );
  const result = await crypto.subtle.sign('HMAC', cryptoKey, toBufferSource(data));
  return new Uint8Array(result);
}

async function sha256Base64(data: Uint8Array | string): Promise<string> {
  return bytesToBase64(await digest('SHA-256', data));
}

async function sha256Hex(data: Uint8Array | string): Promise<string> {
  return bytesToHex(await digest('SHA-256', data));
}

function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function decodePercent(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return value;
  }
}

function parseEncodedPairs(raw: string): [string, string][] {
  if (!raw) return [];
  return raw
    .split('&')
    .filter((part) => part !== '')
    .map((part) => {
      const equals = part.indexOf('=');
      if (equals < 0) return [decodePercent(part), ''];
      return [decodePercent(part.slice(0, equals)), decodePercent(part.slice(equals + 1))];
    });
}

function parseUrlQuery(url: URL): [string, string][] {
  return parseEncodedPairs(url.search.replace(/^\?/, ''));
}

function headerEntries(document: JsonMap): { name: string; value: string }[] {
  const raw = document.headers;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry) => ({
      name: String(entry.name ?? ''),
      value: String(entry.value ?? ''),
    }))
    .filter((entry) => entry.name !== '');
}

function setHeader(
  document: JsonMap,
  name: string,
  value: string,
  mode: 'set' | 'ensure' = 'set',
): void {
  const headers = headerEntries(document);
  const lower = name.toLowerCase();
  const existing = headers.find((header) => header.name.toLowerCase() === lower);
  if (existing) {
    if (mode === 'ensure') return;
    existing.value = value;
  } else {
    headers.push({ name, value });
  }
  document.headers = headers;
}

function hasHeader(document: JsonMap, name: string): boolean {
  const lower = name.toLowerCase();
  return headerEntries(document).some((header) => header.name.toLowerCase() === lower);
}

function getHeader(document: JsonMap, name: string): string | null {
  const lower = name.toLowerCase();
  const found = headerEntries(document).find(
    (header) => header.name.toLowerCase() === lower,
  );
  return found ? found.value : null;
}

function removeHeader(document: JsonMap, name: string): void {
  const lower = name.toLowerCase();
  document.headers = headerEntries(document).filter(
    (header) => header.name.toLowerCase() !== lower,
  );
}

function encodeQueryValue(value: string): string {
  return encodeURIComponent(value).replace(/%20/g, '%20');
}

export function setUrlQueryParam(
  rawUrl: string,
  name: string,
  value: string,
  encode: (value: string) => string = encodeQueryValue,
): string {
  const url = new URL(rawUrl);
  const parts = url.search.replace(/^\?/, '');
  const kept = parts
    ? parts.split('&').filter((part) => {
        if (!part) return false;
        const key = part.split('=')[0] ?? '';
        return decodePercent(key) !== name;
      })
    : [];
  kept.push(`${encode(name)}=${encode(value)}`);
  url.search = `?${kept.join('&')}`;
  return url.toString();
}

function setUrlQueryParams(
  rawUrl: string,
  params: [string, string][],
  encode: (value: string) => string = encodeQueryValue,
): string {
  const url = new URL(rawUrl);
  const existing = url.search.replace(/^\?/, '');
  const names = new Set(params.map(([name]) => name));
  const kept = existing
    ? existing.split('&').filter((part) => {
        if (!part) return false;
        const key = part.split('=')[0] ?? '';
        return !names.has(decodePercent(key));
      })
    : [];
  const next = params.map(([name, value]) => `${encode(name)}=${encode(value)}`);
  url.search = kept.length || next.length ? `?${[...kept, ...next].join('&')}` : '';
  return url.toString();
}

function bodyBytes(document: JsonMap): Uint8Array {
  const body = (document.body ?? {}) as JsonMap;
  switch (String(body.mode ?? 'none')) {
    case 'none':
    case '':
      return new Uint8Array();
    case 'raw':
    case 'json':
    case 'graphql':
      return utf8ToBytes(String(body.text ?? ''));
    case 'base64':
      return base64ToBytes(String(body.base64 ?? ''));
    case 'multipart':
      throw new Error('request body hash cannot be computed for multipart bodies');
    default:
      return utf8ToBytes(String(body.text ?? ''));
  }
}

function bodyText(document: JsonMap): string {
  const body = (document.body ?? {}) as JsonMap;
  const mode = String(body.mode ?? 'none');
  if (mode === 'none' || mode === '') return '';
  if (mode === 'base64') {
    throw new Error('form body cannot be added to a base64 body');
  }
  if (mode === 'multipart') {
    throw new Error('form body cannot be added to a multipart body');
  }
  return String(body.text ?? '');
}

function setRawBody(document: JsonMap, text: string): void {
  document.body = { mode: 'raw', text, base64: '' };
}

// ---------------------------------------------------------------------------
// JWT helpers
// ---------------------------------------------------------------------------

type JwtFamily = 'HS' | 'RS' | 'PS' | 'ES';

interface JwtAlgorithmInfo {
  algorithm: string;
  family: JwtFamily;
  hash: 'SHA-256' | 'SHA-384' | 'SHA-512';
  hashBytes: number;
  curve?: 'P-256' | 'P-384' | 'P-521';
}

const JWT_ALGORITHMS: Record<string, JwtAlgorithmInfo> = {
  HS256: { algorithm: 'HS256', family: 'HS', hash: 'SHA-256', hashBytes: 32 },
  HS384: { algorithm: 'HS384', family: 'HS', hash: 'SHA-384', hashBytes: 48 },
  HS512: { algorithm: 'HS512', family: 'HS', hash: 'SHA-512', hashBytes: 64 },
  RS256: { algorithm: 'RS256', family: 'RS', hash: 'SHA-256', hashBytes: 32 },
  RS384: { algorithm: 'RS384', family: 'RS', hash: 'SHA-384', hashBytes: 48 },
  RS512: { algorithm: 'RS512', family: 'RS', hash: 'SHA-512', hashBytes: 64 },
  PS256: { algorithm: 'PS256', family: 'PS', hash: 'SHA-256', hashBytes: 32 },
  PS384: { algorithm: 'PS384', family: 'PS', hash: 'SHA-384', hashBytes: 48 },
  PS512: { algorithm: 'PS512', family: 'PS', hash: 'SHA-512', hashBytes: 64 },
  ES256: { algorithm: 'ES256', family: 'ES', hash: 'SHA-256', hashBytes: 32, curve: 'P-256' },
  ES384: { algorithm: 'ES384', family: 'ES', hash: 'SHA-384', hashBytes: 48, curve: 'P-384' },
  ES512: { algorithm: 'ES512', family: 'ES', hash: 'SHA-512', hashBytes: 64, curve: 'P-521' },
};

export function jwtAlgorithmInfo(algorithm: string): JwtAlgorithmInfo {
  const info = JWT_ALGORITHMS[algorithm.trim().toUpperCase()];
  if (!info) {
    throw new Error(
      `Unsupported JWT algorithm "${algorithm}". Use HS256/384/512, RS256/384/512, ES256/384/512 or PS256/384/512.`,
    );
  }
  return info;
}

function decodeBase64Flexible(input: string): Uint8Array {
  const clean = input.trim().replace(/\s+/g, '');
  if (!clean) return new Uint8Array();
  if (/[-_]/.test(clean) && /^[A-Za-z0-9_-]+=*$/.test(clean)) {
    return base64ToBytes(clean.replace(/-/g, '+').replace(/_/g, '/'));
  }
  return base64ToBytes(clean);
}

function derLength(length: number): number[] {
  if (length < 0x80) return [length];
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return [0x80 | bytes.length, ...bytes];
}

function derWrap(tag: number, content: Uint8Array): Uint8Array {
  return Uint8Array.from([tag, ...derLength(content.length), ...content]);
}

function wrapPkcs1RsaInPkcs8(pkcs1: Uint8Array): Uint8Array {
  const version = Uint8Array.from([0x02, 0x01, 0x00]);
  const algorithm = Uint8Array.from([
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01,
    0x01, 0x05, 0x00,
  ]);
  const octet = derWrap(0x04, pkcs1);
  return derWrap(0x30, concatBytes(version, algorithm, octet));
}

function decodePemOrBase64(input: string): Uint8Array {
  const trimmed = input.trim();
  if (!trimmed) throw new Error('Private key is empty.');
  if (trimmed.startsWith('{')) {
    throw new Error('JWK keys are handled separately.');
  }
  if (trimmed.includes('-----BEGIN')) {
    const match = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/.exec(trimmed);
    if (!match) throw new Error('Private key PEM block is malformed.');
    const label = match[1].trim();
    if (label === 'ENCRYPTED PRIVATE KEY') {
      throw new Error('Encrypted private keys are not supported; decrypt the key first.');
    }
    if (label === 'EC PRIVATE KEY') {
      throw new Error(
        'SEC1 EC private keys are not supported; convert the key to PKCS#8 (BEGIN PRIVATE KEY).',
      );
    }
    const body = match[2].replace(/\s+/g, '');
    let der: Uint8Array;
    try {
      der = base64ToBytes(body);
    } catch {
      throw new Error('Private key PEM block is not valid base64.');
    }
    if (label === 'RSA PRIVATE KEY') return wrapPkcs1RsaInPkcs8(der);
    if (label === 'PRIVATE KEY') return der;
    throw new Error(`Unsupported private key PEM type "${label}".`);
  }
  try {
    return decodeBase64Flexible(trimmed);
  } catch {
    throw new Error(
      'Private key is neither a PEM block nor base64-encoded DER.',
    );
  }
}

interface LoadedSigningKey {
  key: CryptoKey;
  signAlgorithm: AlgorithmIdentifier | RsaPssParams | EcdsaParams;
  info: JwtAlgorithmInfo;
}

async function loadSigningKey(
  algorithm: string,
  keyText: string,
  options?: { secretBase64?: boolean },
): Promise<LoadedSigningKey> {
  const info = jwtAlgorithmInfo(algorithm);
  if (info.family === 'HS') {
    if (/-----BEGIN [A-Z0-9 ]+-----/.test(keyText)) {
      throw new Error(
        'JWT HMAC signing refuses PEM key material; use the shared secret or an asymmetric algorithm.',
      );
    }
    const raw = options?.secretBase64
      ? decodeBase64Flexible(keyText)
      : utf8ToBytes(keyText);
    if (raw.length === 0) throw new Error('JWT signing key is empty.');
    const key = await crypto.subtle.importKey(
      'raw',
      toBufferSource(raw),
      { name: 'HMAC', hash: info.hash },
      false,
      ['sign'],
    );
    return { key, signAlgorithm: { name: 'HMAC' }, info };
  }
  const trimmed = keyText.trim();
  if (!trimmed) throw new Error('Private key is empty.');
  let importAlgorithm: AlgorithmIdentifier | RsaHashedImportParams | EcKeyImportParams;
  let signAlgorithm: AlgorithmIdentifier | RsaPssParams | EcdsaParams;
  if (info.family === 'RS') {
    importAlgorithm = { name: 'RSASSA-PKCS1-v1_5', hash: info.hash };
    signAlgorithm = { name: 'RSASSA-PKCS1-v1_5' };
  } else if (info.family === 'PS') {
    importAlgorithm = { name: 'RSA-PSS', hash: info.hash };
    signAlgorithm = { name: 'RSA-PSS', saltLength: info.hashBytes };
  } else {
    importAlgorithm = { name: 'ECDSA', namedCurve: info.curve! };
    signAlgorithm = { name: 'ECDSA', hash: info.hash };
  }
  let key: CryptoKey;
  if (trimmed.startsWith('{')) {
    let jwk: JsonWebKey;
    try {
      jwk = JSON.parse(trimmed) as JsonWebKey;
    } catch {
      throw new Error('Private key JWK is not valid JSON.');
    }
    if (!jwk || typeof jwk !== 'object' || !('kty' in jwk)) {
      throw new Error('Private key JWK is missing "kty".');
    }
    try {
      key = await crypto.subtle.importKey('jwk', jwk, importAlgorithm, false, ['sign']);
    } catch (error) {
      throw new Error(
        `Could not import private key JWK: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else {
    const der = decodePemOrBase64(trimmed);
    try {
      key = await crypto.subtle.importKey('pkcs8', toBufferSource(der), importAlgorithm, false, ['sign']);
    } catch (error) {
      throw new Error(
        `Could not import PKCS#8 private key for ${info.algorithm}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  return { key, signAlgorithm, info };
}

export async function createSignedJwt(input: {
  header: JsonMap;
  payload: JsonMap;
  algorithm: string;
  key: string;
  secretBase64?: boolean;
}): Promise<string> {
  const loaded = await loadSigningKey(input.algorithm, input.key, {
    secretBase64: input.secretBase64,
  });
  const header = {
    ...input.header,
    alg: loaded.info.algorithm,
    typ: 'JWT',
  };
  const encodedHeader = bytesToBase64Url(utf8ToBytes(JSON.stringify(header)));
  const encodedPayload = bytesToBase64Url(utf8ToBytes(JSON.stringify(input.payload)));
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      loaded.signAlgorithm as any,
      loaded.key,
      toBufferSource(signingInput),
    ),
  );
  return `${signingInput}.${bytesToBase64Url(signature)}`;
}

function parseJsonObject(value: string, label: string): JsonMap {
  let decoded: unknown;
  try {
    decoded = JSON.parse(value || '{}');
  } catch (error) {
    throw new Error(
      `${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new Error(`${label} must be a JSON object.`);
  }
  return decoded as JsonMap;
}

const EXPIRES_IN_PATTERN = /^\{\{expiresIn:(\d+)([smhd])\}\}$/;
const EXPIRES_IN_MENTION_PATTERN = /\{\{[^}]*expiresIn[^}]*\}\}/;
const EXPIRES_UNIT_SECONDS: Record<string, number> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
};

export async function buildJwtBearerToken(
  auth: ApiAuthModel,
  ctx: AuthSigningContext = {},
): Promise<string> {
  const algorithm = auth.jwtAlgorithm || 'HS256';
  const payload = parseJsonObject(auth.jwtPayload || '{}', 'JWT payload');
  const nowSeconds = Math.floor(nowOf(ctx).getTime() / 1000);
  if (
    !Object.prototype.hasOwnProperty.call(payload, 'iat') ||
    payload['iat'] == null ||
    payload['iat'] === ''
  ) {
    payload['iat'] = nowSeconds;
  }
  for (const [claim, value] of Object.entries(payload)) {
    if (typeof value !== 'string' || !EXPIRES_IN_MENTION_PATTERN.test(value)) continue;
    const match = EXPIRES_IN_PATTERN.exec(value);
    if (!match) {
      throw new Error(
        `JWT payload claim "${claim}" has a malformed expiresIn directive; use {{expiresIn:<number><s|m|h|d>}}.`,
      );
    }
    payload[claim] = nowSeconds + Number(match[1]) * EXPIRES_UNIT_SECONDS[match[2]];
  }
  const headers = parseJsonObject(auth.jwtHeaders || '{}', 'JWT headers');
  return createSignedJwt({
    header: headers,
    payload,
    algorithm,
    key: auth.jwtSecret,
    secretBase64: auth.jwtSecretBase64,
  });
}

// ---------------------------------------------------------------------------
// OAuth 1.0
// ---------------------------------------------------------------------------

function parseFormBody(body: string): [string, string][] {
  return parseEncodedPairs(body);
}

async function oauth1SignatureBaseString(input: {
  method: string;
  url: URL;
  bodyParams: [string, string][];
  oauthParams: Record<string, string>;
  includeEmptyParams: boolean;
}): Promise<string> {
  const pairs: [string, string][] = [];
  const addNonOAuth = (key: string, value: string) => {
    if (value === '' && !input.includeEmptyParams) return;
    pairs.push([key, value]);
  };
  for (const [key, value] of parseUrlQuery(input.url)) addNonOAuth(key, value);
  for (const [key, value] of input.bodyParams) addNonOAuth(key, value);
  for (const [key, value] of Object.entries(input.oauthParams)) {
    if (key === 'oauth_signature' || key === 'realm') continue;
    pairs.push([key, value]);
  }
  const encoded = pairs
    .map(([key, value]) => [rfc3986(key), rfc3986(value)] as [string, string])
    .sort((left, right) => {
      if (left[0] < right[0]) return -1;
      if (left[0] > right[0]) return 1;
      if (left[1] < right[1]) return -1;
      if (left[1] > right[1]) return 1;
      return 0;
    })
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
  const baseUrl = `${input.url.protocol}//${input.url.host}${input.url.pathname || '/'}`;
  return [
    input.method.toUpperCase(),
    rfc3986(baseUrl),
    rfc3986(encoded),
  ].join('&');
}

function oauth1HeaderValue(
  params: Record<string, string>,
  realm: string,
  doubleEncode: boolean,
): string {
  const encode = doubleEncode
    ? (value: string) => rfc3986(rfc3986(value))
    : (value: string) => rfc3986(value);
  const parts: string[] = [];
  if (realm) parts.push(`realm="${encode(realm)}"`);
  for (const key of Object.keys(params).sort()) {
    parts.push(`${key}="${encode(params[key])}"`);
  }
  return `OAuth ${parts.join(', ')}`;
}

async function applyOAuth1(
  document: JsonMap,
  auth: ApiAuthModel,
  ctx: AuthSigningContext,
): Promise<void> {
  const method = String(document.method ?? 'GET').toUpperCase();
  const url = new URL(String(document.url ?? ''));
  const bodyPlacement = auth.oauth1AddTo === 'body';
  const contentType = (getHeader(document, 'content-type') ?? '').toLowerCase();
  const existingBody = bodyText(document);
  const formBody = contentType.startsWith('application/x-www-form-urlencoded');
  if (bodyPlacement) {
    if (!formBody && existingBody.trim() !== '') {
      throw new Error(
        'OAuth 1.0 body placement requires an application/x-www-form-urlencoded body.',
      );
    }
    if (!formBody && existingBody === '') {
      setHeader(document, 'Content-Type', 'application/x-www-form-urlencoded', 'ensure');
    }
  }
  const bodyParams: [string, string][] = formBody ? parseFormBody(existingBody) : [];
  const methodName = auth.oauth1SignatureMethod || 'HMAC-SHA256';
  const uniformMethod = methodName.toUpperCase();
  const oauthParams: Record<string, string> = {
    oauth_consumer_key: auth.oauth1ConsumerKey,
    oauth_nonce: ctx.nonce || bytesToHex(bytes(8, ctx)),
    oauth_signature_method: uniformMethod,
    oauth_timestamp: String(Math.floor(nowOf(ctx).getTime() / 1000)),
    oauth_version: '1.0',
  };
  if (auth.oauth1Token) oauthParams['oauth_token'] = auth.oauth1Token;
  if (auth.oauth1IncludeBodyHash) {
    let hashInput: Uint8Array;
    if (bodyPlacement || formBody) {
      hashInput = utf8ToBytes(existingBody);
    } else {
      try {
        hashInput = bodyBytes(document);
      } catch {
        throw new Error(
          'OAuth 1.0 body hash cannot be computed for multipart bodies because the boundary is generated at send time.',
        );
      }
    }
    const bodyHashAlgorithm = uniformMethod.endsWith('SHA1') ? SHA_1 : 'SHA-256';
    const hash = await digest(bodyHashAlgorithm, hashInput);
    oauthParams['oauth_body_hash'] = bytesToBase64(hash);
  }
  const baseString = await oauth1SignatureBaseString({
    method,
    url,
    bodyParams,
    oauthParams,
    includeEmptyParams: auth.oauth1AddEmptyParams,
  });
  let signature: string;
  if (uniformMethod === 'PLAINTEXT') {
    signature = `${rfc3986(auth.oauth1ConsumerSecret)}&${rfc3986(auth.oauth1TokenSecret)}`;
  } else if (uniformMethod.startsWith('HMAC-')) {
    const hash =
      uniformMethod === 'HMAC-SHA1'
        ? SHA_1
        : uniformMethod === 'HMAC-SHA512'
          ? 'SHA-512'
          : 'SHA-256';
    const key = `${rfc3986(auth.oauth1ConsumerSecret)}&${rfc3986(auth.oauth1TokenSecret)}`;
    signature = bytesToBase64(await hmac(hash, key, baseString));
  } else if (uniformMethod.startsWith('RSA-')) {
    // RSA-SHA1 is not a JWT algorithm; import and sign directly.
    const hash =
      uniformMethod === 'RSA-SHA1'
        ? SHA_1
        : uniformMethod === 'RSA-SHA512'
          ? 'SHA-512'
          : 'SHA-256';
    const der = decodePemOrBase64(auth.oauth1PrivateKey);
    const key = await crypto.subtle.importKey(
      'pkcs8',
      toBufferSource(der),
      { name: 'RSASSA-PKCS1-v1_5', hash },
      false,
      ['sign'],
    );
    const signed = await crypto.subtle.sign(
      'RSASSA-PKCS1-v1_5',
      key,
      toBufferSource(baseString),
    );
    signature = bytesToBase64(new Uint8Array(signed));
  } else {
    throw new Error(`Unsupported OAuth 1.0 signature method "${methodName}".`);
  }
  const signedParams: Record<string, string> = { ...oauthParams, oauth_signature: signature };
  if (bodyPlacement) {
    const addition = Object.keys(signedParams)
      .sort()
      .map((key) => `${rfc3986(key)}=${rfc3986(signedParams[key])}`)
      .join('&');
    setRawBody(document, existingBody ? `${existingBody}&${addition}` : addition);
  } else {
    const headerValue = oauth1HeaderValue(
      signedParams,
      auth.oauth1Realm,
      auth.oauth1EncodeHeader,
    );
    if (hasHeader(document, 'authorization')) return;
    setHeader(document, 'Authorization', headerValue);
  }
}

// ---------------------------------------------------------------------------
// Hawk
// ---------------------------------------------------------------------------

function parseHawkContentType(value: string | null): string {
  if (!value) return '';
  return value.split(';')[0].trim().toLowerCase();
}

function escapeHawkExt(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

function hawkHeaderAttribute(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export async function computeHawkHeader(
  document: JsonMap,
  auth: ApiAuthModel,
  ctx: AuthSigningContext = {},
): Promise<string> {
  const url = new URL(String(document.url ?? ''));
  const host = url.hostname.toLowerCase();
  const port = url.port
    ? Number.parseInt(url.port, 10)
    : url.protocol === 'https:'
      ? 443
      : 80;
  const resource = `${url.pathname || '/'}${url.search}`;
  const algorithm = (auth.hawkAlgorithm || 'sha256').toLowerCase() === 'sha1' ? 'sha1' : 'sha256';
  const ts = auth.hawkTimestamp.trim() || String(Math.floor(nowOf(ctx).getTime() / 1000));
  const nonce = auth.hawkNonce.trim() || ctx.nonce || bytesToHex(bytes(8, ctx));
  const ext = auth.hawkExt ?? '';
  const app = auth.hawkApp ?? '';
  const dlg = app ? auth.hawkDlg ?? '' : '';
  let payloadHash = '';
  if (auth.hawkIncludePayloadHash) {
    let data: Uint8Array;
    try {
      data = bodyBytes(document);
    } catch {
      throw new Error(
        'Hawk payload hash cannot be computed for multipart bodies because the boundary is generated at send time.',
      );
    }
    const contentType = parseHawkContentType(getHeader(document, 'content-type'));
    const hashInput = concatBytes(
      utf8ToBytes(`hawk.1.payload\n${contentType}\n`),
      data,
      utf8ToBytes('\n'),
    );
    payloadHash = bytesToBase64(await digest(algorithm === 'sha1' ? SHA_1 : 'SHA-256', hashInput));
  }
  let normalized =
    `hawk.1.header\n${ts}\n${nonce}\n${String(document.method ?? 'GET').toUpperCase()}\n` +
    `${resource}\n${host}\n${port}\n${payloadHash}\n`;
  if (ext) normalized += escapeHawkExt(ext);
  normalized += '\n';
  if (app) normalized += `${app}\n${dlg}\n`;
  const mac = bytesToBase64(
    await hmac(
      algorithm === 'sha1' ? SHA_1 : 'SHA-256',
      utf8ToBytes(auth.hawkAuthKey),
      utf8ToBytes(normalized),
    ),
  );
  const parts = [
    `id="${hawkHeaderAttribute(auth.hawkAuthId)}"`,
    `ts="${ts}"`,
    `nonce="${hawkHeaderAttribute(nonce)}"`,
  ];
  if (payloadHash) parts.push(`hash="${payloadHash}"`);
  if (ext) parts.push(`ext="${hawkHeaderAttribute(ext)}"`);
  parts.push(`mac="${mac}"`);
  if (app) parts.push(`app="${hawkHeaderAttribute(app)}"`);
  if (app && dlg) parts.push(`dlg="${hawkHeaderAttribute(dlg)}"`);
  return `Hawk ${parts.join(', ')}`;
}

// ---------------------------------------------------------------------------
// AWS Signature v4
// ---------------------------------------------------------------------------

function awsEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function awsCanonicalUri(pathname: string): string {
  if (!pathname) return '/';
  return pathname
    .split('/')
    .map((segment) => {
      let decoded = segment;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        decoded = segment;
      }
      return awsEncode(decoded);
    })
    .join('/');
}

function awsTimestamp(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString();
  const dateStamp = iso.slice(0, 10).replace(/-/g, '');
  const time = iso.slice(11, 19).replace(/:/g, '');
  return { amzDate: `${dateStamp}T${time}Z`, dateStamp };
}

function awsRawQueryPairs(url: URL): [string, string][] {
  return parseUrlQuery(url);
}

function awsCanonicalQuery(pairs: [string, string][]): string {
  return pairs
    .map(([key, value]) => [awsEncode(key), awsEncode(value)] as [string, string])
    .sort((left, right) => {
      if (left[0] < right[0]) return -1;
      if (left[0] > right[0]) return 1;
      if (left[1] < right[1]) return -1;
      if (left[1] > right[1]) return 1;
      return 0;
    })
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
}

function awsHeaderValue(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

async function applyAwsSignature(
  document: JsonMap,
  auth: ApiAuthModel,
  ctx: AuthSigningContext,
): Promise<void> {
  let accessKey = auth.awsAccessKey.trim();
  let secretKey = auth.awsSecretKey.trim();
  let sessionToken = auth.awsSessionToken.trim();
  if ((!accessKey || !secretKey) && ctx.awsCredentials) {
    accessKey = ctx.awsCredentials.accessKeyId;
    secretKey = ctx.awsCredentials.secretAccessKey;
    sessionToken = ctx.awsCredentials.sessionToken ?? '';
  }
  if (!accessKey || !secretKey) {
    const env = ctx.awsEnv;
    if (env?.['AWS_ACCESS_KEY_ID'] && env['AWS_SECRET_ACCESS_KEY']) {
      accessKey = env['AWS_ACCESS_KEY_ID']!;
      secretKey = env['AWS_SECRET_ACCESS_KEY']!;
      sessionToken = env['AWS_SESSION_TOKEN'] ?? sessionToken;
    }
  }
  if (!accessKey || !secretKey) {
    throw new Error(
      auth.awsProfile
        ? `AWS Signature v4 could not load credentials for profile "${auth.awsProfile}". Enter an access key and secret key or configure the profile.`
        : 'AWS Signature v4 requires an access key ID and secret access key.',
    );
  }
  const region = auth.awsRegion.trim() || 'us-east-1';
  const service = auth.awsService.trim() || 'execute-api';
  const presigned = auth.awsAttachment === 'presigned';
  const { amzDate, dateStamp } = awsTimestamp(nowOf(ctx));
  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const url = new URL(String(document.url ?? ''));
  const method = String(document.method ?? 'GET').toUpperCase();
  const startingHeaders = headerEntries(document);
  const canonicalHeaderMap = new Map<string, string[]>();
  const addCanonical = (name: string, value: string) => {
    const lower = name.toLowerCase();
    const list = canonicalHeaderMap.get(lower) ?? [];
    list.push(awsHeaderValue(value));
    canonicalHeaderMap.set(lower, list);
  };
  addCanonical('host', url.host);
  let payloadHash: string;
  if (presigned) {
    payloadHash = 'UNSIGNED-PAYLOAD';
  } else {
    try {
      payloadHash = await sha256Hex(bodyBytes(document));
    } catch {
      throw new Error(
        'AWS Signature v4 cannot sign a multipart body because the boundary is generated at send time. Use a raw, JSON or base64 body, or choose Presigned URL.',
      );
    }
  }
  if (!presigned) {
    setHeader(document, 'X-Amz-Date', amzDate);
    if (sessionToken) setHeader(document, 'X-Amz-Security-Token', sessionToken);
    if (service.toLowerCase() === 's3') {
      setHeader(document, 'X-Amz-Content-Sha256', payloadHash);
    }
  }
  const signingHeaders = headerEntries(document).filter((header) => {
    const lower = header.name.toLowerCase();
    if (presigned) return false;
    if (lower === 'authorization' || lower === 'host') return false;
    if (lower === 'content-length' || lower === 'connection' || lower === 'transfer-encoding') {
      return false;
    }
    if (lower === 'user-agent' || lower === 'expect') return false;
    if (lower.startsWith('x-amz-')) return true;
    return lower === 'content-type' || lower === 'content-md5';
  });
  for (const header of signingHeaders) addCanonical(header.name, header.value);
  const signedHeaderNames = Array.from(canonicalHeaderMap.keys()).sort();
  const signedHeaders = signedHeaderNames.join(';');
  const canonicalHeaders = signedHeaderNames
    .map((name) => `${name}:${(canonicalHeaderMap.get(name) ?? []).join(',')}\n`)
    .join('');
  const queryPairs = awsRawQueryPairs(url);
  if (presigned) {
    const expiryParsed = Number.parseInt(auth.awsExpiry, 10);
    const expiry = Number.isFinite(expiryParsed)
      ? Math.min(604800, Math.max(1, expiryParsed))
      : 3600;
    const presignParams: [string, string][] = [
      ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
      ['X-Amz-Credential', `${accessKey}/${scope}`],
      ['X-Amz-Date', amzDate],
      ['X-Amz-Expires', String(expiry)],
      ['X-Amz-SignedHeaders', signedHeaders],
    ];
    if (sessionToken) presignParams.push(['X-Amz-Security-Token', sessionToken]);
    const names = new Set(presignParams.map(([name]) => name.toLowerCase()));
    const merged = queryPairs.filter(
      ([name]) => !names.has(name.toLowerCase()),
    );
    merged.push(...presignParams);
    const canonicalQuery = awsCanonicalQuery(merged);
    const canonicalRequest = [
      method,
      awsCanonicalUri(url.pathname),
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      scope,
      await sha256Hex(canonicalRequest),
    ].join('\n');
    const signingKey = await awsSigningKey(secretKey, dateStamp, region, service);
    const signature = bytesToHex(
      await hmac('SHA-256', signingKey, utf8ToBytes(stringToSign)),
    );
    url.search = `?${canonicalQuery}&X-Amz-Signature=${signature}`;
    document.url = url.toString();
    return;
  }
  const canonicalQuery = awsCanonicalQuery(queryPairs);
  const canonicalRequest = [
    method,
    awsCanonicalUri(url.pathname),
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    await sha256Hex(canonicalRequest),
  ].join('\n');
  const signingKey = await awsSigningKey(secretKey, dateStamp, region, service);
  const signature = bytesToHex(
    await hmac('SHA-256', signingKey, utf8ToBytes(stringToSign)),
  );
  const authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;
  if (hasHeader(document, 'authorization')) return;
  setHeader(document, 'Authorization', authorization);
}

async function awsSigningKey(
  secretKey: string,
  dateStamp: string,
  region: string,
  service: string,
): Promise<Uint8Array> {
  const kDate = await hmac('SHA-256', utf8ToBytes(`AWS4${secretKey}`), utf8ToBytes(dateStamp));
  const kRegion = await hmac('SHA-256', kDate, utf8ToBytes(region));
  const kService = await hmac('SHA-256', kRegion, utf8ToBytes(service));
  return hmac('SHA-256', kService, utf8ToBytes('aws4_request'));
}

// ---------------------------------------------------------------------------
// Akamai EdgeGrid
// ---------------------------------------------------------------------------

function edgeGridTimestamp(date: Date): string {
  const iso = date.toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}:${iso.slice(14, 16)}:${iso.slice(17, 19)}+0000`;
}

export async function computeEdgeGridAuthorization(
  document: JsonMap,
  auth: ApiAuthModel,
  ctx: AuthSigningContext = {},
): Promise<string> {
  const url = new URL(String(document.url ?? ''));
  const prefix = auth.edgeGridHeaderPrefix.trim() || 'EG1-HMAC-SHA256';
  const timestamp = auth.edgeGridTimestamp.trim() || edgeGridTimestamp(nowOf(ctx));
  const nonce =
    auth.edgeGridNonce.trim() || ctx.nonce || bytesToHex(bytes(16, ctx));
  const authBase =
    `${prefix} client_token=${auth.edgeGridClientToken};` +
    `access_token=${auth.edgeGridAccessToken};` +
    `timestamp=${timestamp};nonce=${nonce};`;
  const signingKey = bytesToBase64(
    await hmac('SHA-256', utf8ToBytes(auth.edgeGridClientSecret), utf8ToBytes(timestamp)),
  );
  let contentHash = '';
  let body: Uint8Array;
  try {
    body = bodyBytes(document);
  } catch {
    throw new Error(
      'Akamai EdgeGrid content hash cannot be computed for multipart bodies because the boundary is generated at send time.',
    );
  }
  if (body.length > 0) contentHash = await sha256Base64(body);
  const method = String(document.method ?? 'GET').toUpperCase();
  const path = `${url.pathname || '/'}${url.search}`;
  const dataToSign = [
    method,
    url.protocol.replace(/:$/, ''),
    url.host,
    path,
    '',
    contentHash,
    authBase,
  ].join('\t');
  const signature = bytesToBase64(
    await hmac('SHA-256', utf8ToBytes(signingKey), utf8ToBytes(dataToSign)),
  );
  return `${authBase}signature=${signature}`;
}

// ---------------------------------------------------------------------------
// Atlassian ASAP
// ---------------------------------------------------------------------------

function parseAudience(value: string): string | string[] {
  const trimmed = value.trim();
  if (trimmed.startsWith('[')) {
    try {
      const decoded = JSON.parse(trimmed);
      if (Array.isArray(decoded) && decoded.every((entry) => typeof entry === 'string')) {
        return decoded;
      }
    } catch {
      // Fall through to literal audience string.
    }
  }
  return trimmed;
}

export async function buildAsapToken(
  auth: ApiAuthModel,
  ctx: AuthSigningContext = {},
): Promise<string> {
  const nowSeconds = Math.floor(nowOf(ctx).getTime() / 1000);
  const expiryParsed = Number.parseInt(auth.asapExpiry || '3600', 10);
  const expirySeconds = Number.isFinite(expiryParsed)
    ? Math.min(3600, Math.max(1, expiryParsed))
    : 3600;
  const jti =
    ctx.jti ||
    ctx.nonce ||
    bytesToHex(bytes(16, ctx));
  const claims: JsonMap = {
    iss: auth.asapIssuer,
    aud: parseAudience(auth.asapAudience),
    iat: nowSeconds,
    exp: nowSeconds + expirySeconds,
    jti,
  };
  if (auth.asapSubject.trim()) claims['sub'] = auth.asapSubject.trim();
  const additional = parseJsonObject(auth.asapAdditionalClaims || '{}', 'ASAP additional claims');
  const payload = { ...claims, ...additional };
  const algorithm = (auth.asapAlgorithm || 'RS256').toUpperCase();
  if (!/^(RS|PS|ES)(256|384|512)$/.test(algorithm)) {
    throw new Error(
      `ASAP requires an asymmetric algorithm (RS/PS/ES), got "${algorithm}".`,
    );
  }
  return createSignedJwt({
    header: { alg: algorithm, kid: auth.asapKeyId },
    payload,
    algorithm,
    key: auth.asapPrivateKey,
  });
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export const COMPUTED_AUTH_TYPES = new Set([
  'jwtBearer',
  'oauth1',
  'hawk',
  'awsSignature',
  'akamaiEdgeGrid',
  'asap',
  'custom',
]);

export function authPrimaryHeaderName(auth: ApiAuthModel): string | null {
  switch (auth.type) {
    case 'jwtBearer':
      return auth.jwtAddTo === 'query' ? null : auth.jwtHeaderName.trim() || 'Authorization';
    case 'oauth1':
      return auth.oauth1AddTo === 'body' ? null : 'Authorization';
    case 'hawk':
    case 'akamaiEdgeGrid':
    case 'asap':
      return 'Authorization';
    case 'awsSignature':
      return auth.awsAttachment === 'presigned' ? null : 'Authorization';
    case 'custom':
      return auth.customHeaderName.trim() || 'Authorization';
    default:
      return null;
  }
}

function primaryHeaderBlocked(
  document: JsonMap,
  auth: ApiAuthModel,
  ctx: AuthSigningContext,
): boolean {
  const target = authPrimaryHeaderName(auth);
  if (!target) return false;
  const disabled = new Set(
    (ctx.disabledAutoHeaders ?? []).map((name) => name.toLowerCase()),
  );
  if (disabled.has(target.toLowerCase())) return true;
  return hasHeader(document, target);
}

export async function applyAuthSigning(
  document: JsonMap,
  auth: ApiAuthModel,
  ctx: AuthSigningContext = {},
): Promise<JsonMap> {
  if (!COMPUTED_AUTH_TYPES.has(auth.type)) return document;
  // Work on a shallow clone so the caller's built document is never mutated
  // when signing fails half-way through.
  document = {
    ...document,
    headers: headerEntries(document).map((header) => ({ ...header })),
    body:
      document.body &&
      typeof document.body === 'object' &&
      !Array.isArray(document.body)
        ? { ...(document.body as JsonMap) }
        : document.body,
  };
  const disabledAuto = new Set(
    (ctx.disabledAutoHeaders ?? []).map((name) => name.toLowerCase()),
  );
  if (auth.type === 'custom') {
    const name = auth.customHeaderName.trim() || 'Authorization';
    if (!auth.customHeaderValue || primaryHeaderBlocked(document, auth, ctx)) {
      return document;
    }
    setHeader(document, name, auth.customHeaderValue, 'ensure');
    return document;
  }
  if (
    auth.type === 'jwtBearer' &&
    auth.jwtAddTo === 'query' &&
    disabledAuto.has(`?${(auth.jwtQueryParam.trim() || 'token').toLowerCase()}`)
  ) {
    return document;
  }
  if (
    auth.type === 'awsSignature' &&
    auth.awsAttachment === 'presigned' &&
    disabledAuto.has('?x-amz-signature')
  ) {
    return document;
  }
  if (
    auth.type === 'jwtBearer' ||
    auth.type === 'oauth1' ||
    auth.type === 'hawk' ||
    auth.type === 'akamaiEdgeGrid' ||
    auth.type === 'asap' ||
    (auth.type === 'awsSignature' && auth.awsAttachment !== 'presigned')
  ) {
    if (primaryHeaderBlocked(document, auth, ctx)) return document;
  }
  if (auth.type === 'jwtBearer') {
    const token = await buildJwtBearerToken(auth, ctx);
    if (auth.jwtAddTo === 'query') {
      document.url = setUrlQueryParam(
        String(document.url ?? ''),
        auth.jwtQueryParam.trim() || 'token',
        token,
      );
    } else {
      const name = auth.jwtHeaderName.trim() || 'Authorization';
      const prefix = auth.jwtPrefix.trim();
      setHeader(document, name, prefix ? `${prefix} ${token}` : token, 'ensure');
    }
    return document;
  }
  if (auth.type === 'oauth1') {
    await applyOAuth1(document, auth, ctx);
    return document;
  }
  if (auth.type === 'hawk') {
    const value = await computeHawkHeader(document, auth, ctx);
    if (!hasHeader(document, 'authorization')) setHeader(document, 'Authorization', value);
    return document;
  }
  if (auth.type === 'awsSignature') {
    await applyAwsSignature(document, auth, ctx);
    return document;
  }
  if (auth.type === 'akamaiEdgeGrid') {
    const value = await computeEdgeGridAuthorization(document, auth, ctx);
    if (!hasHeader(document, 'authorization')) setHeader(document, 'Authorization', value);
    return document;
  }
  if (auth.type === 'asap') {
    const token = await buildAsapToken(auth, ctx);
    if (!hasHeader(document, 'authorization')) {
      setHeader(document, 'Authorization', `Bearer ${token}`);
    }
    return document;
  }
  return document;
}

/** Exposed for tests and diagnostics. */
export const __authSigningInternals = {
  rfc3986,
  parseEncodedPairs,
  decodePemOrBase64,
  wrapPkcs1RsaInPkcs8,
};
