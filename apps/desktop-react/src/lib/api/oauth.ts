/**
 * OAuth 2.0 flows for the API client.
 *
 * Token requests go through window.htk.http.request (form-urlencoded). Short
 * lived access tokens obtained through browser authorization or token
 * endpoints are cached in memory only; interactive tokens can additionally be
 * persisted through the encrypted `window.htk.secrets` storage by the caller.
 */
import type { OAuthLoopbackParams, OAuthLoopbackResult } from '@shared/contract';
import { analyzeOAuthCallbackUrl } from '@shared/oauth-callback';
import { base64ToUtf8, bytesToBase64Url, bytesToHex, randomBytes, utf8ToBase64, utf8ToBytes } from './encoding';
import { normalizeApiBearerToken } from './session';

export class OAuth2Exception extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OAuth2Exception';
  }
}

import type { ApiOAuth2Grant } from '../api-model';

export type { ApiOAuth2Grant };

export interface OAuth2TokenRequestField {
  key: string;
  value: string;
  enabled?: boolean;
}

export interface OAuthAuthFields {
  type: string;
  username: string;
  password: string;
  token: string;
  oauthTokenUrl: string;
  oauthClientId: string;
  oauthClientSecret: string;
  oauthScope: string;
  oauthGrant: ApiOAuth2Grant;
  oauthRefreshToken: string;
  oauthHeaderPrefix?: string;
  oauthTokenType?: 'accessToken' | 'idToken';
  oauthAuthorizationUrl?: string;
  oauthCallbackUrl?: string;
  oauthState?: string;
  oauthCodeChallengeMethod?: 'S256' | 'plain';
  oauthCustomTokenParams?: OAuth2TokenRequestField[];
  oauthCustomTokenHeaders?: OAuth2TokenRequestField[];
}

export interface OAuth2Token {
  accessToken: string;
  headerValue: string;
  issuedAt: Date;
  refreshToken: string | null;
  tokenType: string;
  scope: string;
  expiresAt: Date | null;
}

export interface OAuth2TokenMetadata {
  oauthRefreshToken: string | null;
  oauthLastRefreshAt: string;
  oauthAccessTokenExpiresAt: string | null;
}

interface CachedToken {
  token: OAuth2Token;
  validUntil: number;
}

interface RequestedToken {
  token: OAuth2Token;
  lifetimeSeconds: number | null;
}

const formEncode = (form: Record<string, string>) =>
  Object.entries(form)
    .map(
      ([key, value]) =>
        `${encodeURIComponent(key).replace(/%20/g, '+')}=${encodeURIComponent(value).replace(/%20/g, '+')}`,
    )
    .join('&');

function snippet(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.length <= 160 ? compact : `${compact.slice(0, 160)}…`;
}

export function isInteractiveOAuth2Grant(grant: ApiOAuth2Grant): boolean {
  return (
    grant === 'authorizationCode' ||
    grant === 'authorizationCodePkce' ||
    grant === 'implicit'
  );
}

function configuredHeaderPrefix(auth: Pick<OAuthAuthFields, 'oauthHeaderPrefix'>): string {
  return typeof auth.oauthHeaderPrefix === 'string'
    ? auth.oauthHeaderPrefix.trim()
    : 'Bearer';
}

function enabledRequestFields(
  fields: OAuth2TokenRequestField[] | undefined,
): OAuth2TokenRequestField[] {
  return (fields ?? []).filter(
    (field) =>
      field &&
      field.enabled !== false &&
      typeof field.key === 'string' &&
      field.key.trim() !== '',
  );
}

function customTokenRequestSignature(auth: OAuthAuthFields): string {
  const params = enabledRequestFields(auth.oauthCustomTokenParams).map((field) => [
    field.key.trim(),
    typeof field.value === 'string' ? field.value : String(field.value ?? ''),
  ]);
  const headers = enabledRequestFields(auth.oauthCustomTokenHeaders).map((field) => [
    field.key.trim(),
    typeof field.value === 'string' ? field.value : String(field.value ?? ''),
  ]);
  return JSON.stringify([params, headers]);
}

const FORBIDDEN_TOKEN_FORM_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const TOKEN_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function applyCustomTokenParams(
  auth: Pick<OAuthAuthFields, 'oauthCustomTokenParams'>,
  form: Record<string, string>,
): Record<string, string> {
  const entries = new Map<string, string>(Object.entries(form));
  for (const field of enabledRequestFields(auth.oauthCustomTokenParams)) {
    const key = field.key.trim();
    if (!key || FORBIDDEN_TOKEN_FORM_KEYS.has(key)) continue;
    entries.set(key, typeof field.value === 'string' ? field.value : String(field.value ?? ''));
  }
  return Object.fromEntries(entries);
}

function applyCustomTokenHeaders(
  auth: Pick<OAuthAuthFields, 'oauthCustomTokenHeaders'>,
  baseHeaders: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...baseHeaders };
  for (const field of enabledRequestFields(auth.oauthCustomTokenHeaders)) {
    const name = field.key.trim();
    if (!name) continue;
    if (!TOKEN_HEADER_NAME.test(name)) {
      throw new OAuth2Exception(
        `OAuth 2.0 custom token header name "${name}" is invalid.`,
      );
    }
    const value = typeof field.value === 'string' ? field.value : String(field.value ?? '');
    if (/[\r\n\0]/.test(value)) {
      throw new OAuth2Exception(
        `OAuth 2.0 custom token header "${name}" contains an invalid newline or NUL character.`,
      );
    }
    headers[name] = value;
  }
  return headers;
}

export class OAuth2TokenProvider {
  private cache = new Map<string, CachedToken>();
  private interactiveCache = new Map<string, CachedToken>();
  requestCount = 0;
  cacheSkewSeconds: number;
  private clock: () => Date;

  constructor(options?: { cacheSkewSeconds?: number; clock?: () => Date }) {
    this.cacheSkewSeconds = options?.cacheSkewSeconds ?? 30;
    this.clock = options?.clock ?? (() => new Date());
  }

  private cacheKey(auth: OAuthAuthFields, refreshToken?: string | null): string {
    return [
      auth.oauthTokenUrl,
      auth.oauthClientId,
      auth.oauthClientSecret,
      auth.oauthScope,
      auth.oauthGrant,
      auth.oauthHeaderPrefix ?? '',
      auth.oauthTokenType ?? 'accessToken',
      refreshToken ?? auth.oauthRefreshToken,
      auth.username,
      auth.password,
      customTokenRequestSignature(auth),
    ].join('\u0000');
  }

  private interactiveKey(auth: OAuthAuthFields): string {
    return [
      'interactive',
      auth.oauthTokenUrl,
      auth.oauthClientId,
      auth.oauthClientSecret,
      auth.oauthScope,
      auth.oauthGrant,
      auth.oauthHeaderPrefix ?? '',
      auth.oauthTokenType ?? 'accessToken',
      customTokenRequestSignature(auth),
    ].join('\u0000');
  }

  clearCache() {
    this.cache.clear();
    this.interactiveCache.clear();
  }

  /** Whether an interactive token (possibly expired) is cached in memory. */
  hasInteractiveToken(auth: OAuthAuthFields): boolean {
    return this.interactiveCache.has(this.interactiveKey(auth));
  }

  /** Replace the in-memory interactive access token (never persisted here). */
  seedInteractiveToken(auth: OAuthAuthFields, token: OAuth2Token): void {
    this.interactiveCache.set(this.interactiveKey(auth), {
      token,
      validUntil: this.validUntilForInteractiveToken(token),
    });
  }

  private validUntilForInteractiveToken(token: OAuth2Token): number {
    if (!token.expiresAt) return Number.POSITIVE_INFINITY;
    return token.expiresAt.getTime() - this.cacheSkewSeconds * 1000;
  }

  private tokenCacheValidUntil(token: OAuth2Token, lifetimeSeconds: number | null): number | null {
    if (lifetimeSeconds == null) return null;
    const skew = this.cacheSkewSeconds;
    const lifetime = lifetimeSeconds - (skew < lifetimeSeconds ? skew : 0);
    return token.issuedAt.getTime() + lifetime * 1000;
  }

  private async requestTokenEndpoint(
    auth: OAuthAuthFields,
    form: Record<string, string>,
  ): Promise<RequestedToken> {
    this.requestCount++;
    const headers = applyCustomTokenHeaders(auth, {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    });
    const body = formEncode(applyCustomTokenParams(auth, form));
    let response;
    try {
      response = await window.htk.http.request({
        url: auth.oauthTokenUrl,
        method: 'POST',
        headers,
        bodyBase64: utf8ToBase64(body),
        timeoutMs: 30000,
      });
    } catch (error) {
      throw new OAuth2Exception(
        `Token request failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (response.error) {
      throw new OAuth2Exception(`Token request failed: ${response.error}`);
    }
    const text = response.bodyBase64 ? base64ToUtf8(response.bodyBase64) : '';
    if (response.status < 200 || response.status >= 300) {
      throw new OAuth2Exception(
        `Token endpoint returned HTTP ${response.status}${text ? `: ${snippet(text)}` : '.'}`,
      );
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(text);
    } catch {
      throw new OAuth2Exception('Token endpoint did not return JSON.');
    }
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      throw new OAuth2Exception('Token endpoint returned a non-object JSON body.');
    }
    const map = decoded as Record<string, unknown>;
    const wantsIdToken = auth.oauthTokenType === 'idToken';
    const rawAccess = wantsIdToken
      ? map['id_token'] ?? map['access_token']
      : map['access_token'];
    if (typeof rawAccess !== 'string' || !rawAccess) {
      const err = map['error'];
      throw new OAuth2Exception(
        typeof err === 'string' && err
          ? `Token endpoint error: ${err}`
          : wantsIdToken
            ? 'Token endpoint response has no id_token.'
            : 'Token endpoint response has no access_token.',
      );
    }
    const configuredPrefix = configuredHeaderPrefix(auth);
    const tokenType = map['token_type'];
    const prefix = auth.oauthHeaderPrefix !== undefined
      ? configuredPrefix
      : typeof tokenType === 'string' && tokenType
        ? tokenType.trim()
        : 'Bearer';
    const accessToken = normalizeApiBearerToken(rawAccess);
    if (!accessToken) {
      throw new OAuth2Exception('Token endpoint returned an empty access_token.');
    }
    const headerValue = prefix ? `${prefix} ${accessToken}` : accessToken;
    const rotated = map['refresh_token'];
    const refreshToken =
      typeof rotated === 'string' && rotated ? rotated : null;
    const scope = typeof map['scope'] === 'string' ? map['scope'] : '';
    const issuedAt = this.clock();
    const rawExpires = map['expires_in'];
    const seconds =
      typeof rawExpires === 'number'
        ? Math.trunc(rawExpires)
        : Number.parseInt(String(rawExpires ?? ''), 10);
    let expiresAt: Date | null = null;
    let lifetimeSeconds: number | null = null;
    if (Number.isFinite(seconds) && seconds > 0) {
      expiresAt = new Date(issuedAt.getTime() + seconds * 1000);
      lifetimeSeconds = seconds;
    }
    return {
      token: {
        accessToken,
        headerValue,
        issuedAt,
        refreshToken,
        tokenType: prefix,
        scope,
        expiresAt,
      },
      lifetimeSeconds,
    };
  }

  async obtain(
    auth: OAuthAuthFields,
    options?: { forceRefresh?: boolean },
  ): Promise<string> {
    return (await this.obtainToken(auth, options)).headerValue;
  }

  async obtainToken(
    auth: OAuthAuthFields,
    options?: { forceRefresh?: boolean },
  ): Promise<OAuth2Token> {
    const configuredPrefix = configuredHeaderPrefix(auth);
    const manualToken = normalizeApiBearerToken(auth.token);
    if (auth.oauthGrant === 'manual' || isInteractiveOAuth2Grant(auth.oauthGrant)) {
      if (manualToken) {
        const now = this.clock();
        return {
          accessToken: manualToken,
          headerValue: configuredPrefix
            ? `${configuredPrefix} ${manualToken}`
            : manualToken,
          issuedAt: now,
          refreshToken: auth.oauthRefreshToken || null,
          tokenType: configuredPrefix,
          scope: auth.oauthScope,
          expiresAt: null,
        };
      }
      if (auth.oauthGrant === 'manual') {
        throw new OAuth2Exception('OAuth 2.0 manual token is empty.');
      }
      const cached = this.interactiveCache.get(this.interactiveKey(auth));
      if (cached) {
        const now = this.clock().getTime();
        if (now < cached.validUntil) return cached.token;
        const actualExpiry = cached.token.expiresAt?.getTime() ?? null;
        const actuallyExpired = actualExpiry == null || now >= actualExpiry;
        if (auth.oauthRefreshToken.trim()) {
          if (!auth.oauthTokenUrl.trim()) {
            throw new OAuth2Exception('OAuth 2.0 token URL is empty.');
          }
          try {
            return await this.refreshInteractiveToken(auth);
          } catch (error) {
            if (!actuallyExpired) return cached.token;
            throw new OAuth2Exception(
              `OAuth 2.0 access token expired and refresh failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
        if (!actuallyExpired) return cached.token;
        throw new OAuth2Exception(
          'OAuth 2.0 access token has expired. Authorize again or paste an access token.',
        );
      }
      if (auth.oauthRefreshToken.trim()) {
        if (!auth.oauthTokenUrl.trim()) {
          throw new OAuth2Exception('OAuth 2.0 token URL is empty.');
        }
        return await this.refreshInteractiveToken(auth);
      }
      throw new OAuth2Exception(
        'OAuth 2.0 interactive authorization needs an access token. Use Authorize or paste one in the Access token field.',
      );
    }
    if (!auth.oauthTokenUrl.trim()) {
      throw new OAuth2Exception('OAuth 2.0 token URL is empty.');
    }
    if (
      auth.oauthGrant === 'refreshToken' &&
      !auth.oauthRefreshToken.trim()
    ) {
      throw new OAuth2Exception('OAuth 2.0 refresh token is empty.');
    }
    const key = this.cacheKey(auth);
    const cached = this.cache.get(key);
    if (!options?.forceRefresh && cached && this.clock().getTime() < cached.validUntil) {
      return cached.token;
    }
    const form: Record<string, string> = {
      grant_type:
        auth.oauthGrant === 'password'
          ? 'password'
          : auth.oauthGrant === 'refreshToken'
            ? 'refresh_token'
            : 'client_credentials',
    };
    if (auth.oauthClientId) form.client_id = auth.oauthClientId;
    if (auth.oauthClientSecret) form.client_secret = auth.oauthClientSecret;
    if (auth.oauthScope) form.scope = auth.oauthScope;
    if (auth.oauthGrant === 'password') {
      form.username = auth.username;
      form.password = auth.password;
    }
    if (auth.oauthGrant === 'refreshToken') {
      form.refresh_token = auth.oauthRefreshToken;
    }

    const { token, lifetimeSeconds } = await this.requestTokenEndpoint(auth, form);
    const validUntil = this.tokenCacheValidUntil(token, lifetimeSeconds);
    if (validUntil != null) {
      const entry: CachedToken = { token, validUntil };
      this.cache.set(key, entry);
      const rotatedKey = this.cacheKey(auth, token.refreshToken);
      if (rotatedKey !== key) this.cache.set(rotatedKey, entry);
      return token;
    }
    this.cache.delete(key);
    return token;
  }

  /**
   * Exchange an authorization code for tokens. Client secret is optional so
   * public PKCE clients work without one; the verifier is included for PKCE.
   */
  async exchangeAuthorizationCode(
    auth: OAuthAuthFields,
    code: string,
    options?: { codeVerifier?: string; redirectUri?: string },
  ): Promise<OAuth2Token> {
    if (
      auth.oauthGrant !== 'authorizationCode' &&
      auth.oauthGrant !== 'authorizationCodePkce'
    ) {
      throw new OAuth2Exception(
        'This OAuth 2.0 grant does not exchange an authorization code.',
      );
    }
    const trimmedCode = code.trim();
    if (!trimmedCode) {
      throw new OAuth2Exception('OAuth 2.0 authorization code is empty.');
    }
    if (!auth.oauthTokenUrl.trim()) {
      throw new OAuth2Exception('OAuth 2.0 token URL is empty.');
    }
    if (!auth.oauthClientId.trim()) {
      throw new OAuth2Exception('OAuth 2.0 client ID is empty.');
    }
    const form: Record<string, string> = {
      grant_type: 'authorization_code',
      code: trimmedCode,
      client_id: auth.oauthClientId.trim(),
    };
    const redirectUri = (options?.redirectUri ?? auth.oauthCallbackUrl ?? '').trim();
    if (redirectUri) form.redirect_uri = redirectUri;
    if (auth.oauthClientSecret.trim()) form.client_secret = auth.oauthClientSecret;
    if (auth.oauthGrant === 'authorizationCodePkce') {
      const verifier = options?.codeVerifier?.trim() ?? '';
      if (!verifier) {
        throw new OAuth2Exception('OAuth 2.0 PKCE code verifier is missing.');
      }
      form.code_verifier = verifier;
    }
    const { token } = await this.requestTokenEndpoint(auth, form);
    this.seedInteractiveToken(auth, token);
    return token;
  }

  /** Build an interactive token from an implicit-flow callback response. */
  createImplicitToken(
    auth: OAuthAuthFields,
    response: {
      accessToken: string;
      tokenType?: string;
      expiresIn?: number | null;
      scope?: string;
    },
    options?: { now?: Date },
  ): OAuth2Token {
    const accessToken = normalizeApiBearerToken(response.accessToken);
    if (!accessToken) {
      throw new OAuth2Exception('Authorization response has an empty access token.');
    }
    const configuredPrefix = configuredHeaderPrefix(auth);
    const runtimePrefix = response.tokenType?.trim() ?? '';
    const prefix = auth.oauthHeaderPrefix !== undefined
      ? configuredPrefix
      : runtimePrefix || 'Bearer';
    const issuedAt = options?.now ?? this.clock();
    const seconds = response.expiresIn ?? null;
    const expiresAt =
      typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0
        ? new Date(issuedAt.getTime() + Math.trunc(seconds) * 1000)
        : null;
    const token: OAuth2Token = {
      accessToken,
      headerValue: prefix ? `${prefix} ${accessToken}` : accessToken,
      issuedAt,
      refreshToken: null,
      tokenType: prefix,
      scope: response.scope ?? auth.oauthScope ?? '',
      expiresAt,
    };
    this.seedInteractiveToken(auth, token);
    return token;
  }

  /** Refresh an interactive grant using the stored refresh token. */
  async refreshInteractiveToken(auth: OAuthAuthFields): Promise<OAuth2Token> {
    if (!auth.oauthRefreshToken.trim()) {
      throw new OAuth2Exception('OAuth 2.0 refresh token is empty.');
    }
    if (!auth.oauthTokenUrl.trim()) {
      throw new OAuth2Exception('OAuth 2.0 token URL is empty.');
    }
    const form: Record<string, string> = {
      grant_type: 'refresh_token',
      refresh_token: auth.oauthRefreshToken,
    };
    if (auth.oauthClientId.trim()) form.client_id = auth.oauthClientId.trim();
    if (auth.oauthClientSecret.trim()) form.client_secret = auth.oauthClientSecret;
    if (auth.oauthScope.trim()) form.scope = auth.oauthScope;
    const { token } = await this.requestTokenEndpoint(auth, form);
    const finalToken = token.refreshToken
      ? token
      : { ...token, refreshToken: auth.oauthRefreshToken };
    this.seedInteractiveToken(auth, finalToken);
    return finalToken;
  }
}

/**
 * Persistable representation of an interactive access token. Callers store
 * this in the encrypted desktop secret store, never in the collection JSON.
 */
export function serializeOAuth2Token(token: OAuth2Token): string {
  return JSON.stringify({
    version: 1,
    accessToken: token.accessToken,
    tokenType: token.tokenType,
    scope: token.scope,
    issuedAt: token.issuedAt.toISOString(),
    expiresAt: token.expiresAt ? token.expiresAt.toISOString() : null,
  });
}

export function parseStoredOAuth2Token(
  raw: string | null | undefined,
  auth?: Pick<OAuthAuthFields, 'oauthHeaderPrefix' | 'oauthScope'>,
): OAuth2Token | null {
  if (!raw) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null;
  const map = decoded as Record<string, unknown>;
  const accessToken =
    typeof map['accessToken'] === 'string'
      ? normalizeApiBearerToken(map['accessToken'])
      : '';
  if (!accessToken) return null;
  const issuedAtMs =
    typeof map['issuedAt'] === 'string' ? Date.parse(map['issuedAt']) : NaN;
  if (!Number.isFinite(issuedAtMs)) return null;
  let expiresAt: Date | null = null;
  if (map['expiresAt'] != null) {
    if (typeof map['expiresAt'] !== 'string') return null;
    const expiresMs = Date.parse(map['expiresAt']);
    if (!Number.isFinite(expiresMs)) return null;
    expiresAt = new Date(expiresMs);
  }
  const fallbackPrefix =
    auth?.oauthHeaderPrefix !== undefined ? configuredHeaderPrefix(auth) : 'Bearer';
  const tokenType =
    typeof map['tokenType'] === 'string' ? map['tokenType'] : fallbackPrefix;
  const scope =
    typeof map['scope'] === 'string' ? map['scope'] : auth?.oauthScope ?? '';
  return {
    accessToken,
    headerValue: tokenType ? `${tokenType} ${accessToken}` : accessToken,
    issuedAt: new Date(issuedAtMs),
    refreshToken: null,
    tokenType,
    scope,
    expiresAt,
  };
}

/** Secret-store account key for an interactive OAuth 2.0 access token. */
export function oauth2SecretAccount(scopeId: string): string {
  return `api.oauth2.${scopeId}`;
}

export function oauth2TokenMetadata(token: OAuth2Token): OAuth2TokenMetadata {
  return {
    oauthRefreshToken: token.refreshToken,
    oauthLastRefreshAt: token.issuedAt.toISOString(),
    oauthAccessTokenExpiresAt: token.expiresAt
      ? token.expiresAt.toISOString()
      : null,
  };
}

export interface OAuth2TokenExpiryStatus {
  state: 'none' | 'active' | 'expired';
  expiresAt: Date | null;
  remainingMs: number | null;
  label: string;
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const restMinutes = minutes % 60;
    return restMinutes ? `${hours}h ${restMinutes}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours ? `${days}d ${restHours}h` : `${days}d`;
}

export function oauth2TokenExpiryStatus(
  expiresAt: string | Date | number | null | undefined,
  now: Date | number = new Date(),
): OAuth2TokenExpiryStatus {
  if (expiresAt == null || expiresAt === '') {
    return { state: 'none', expiresAt: null, remainingMs: null, label: '' };
  }
  const expiresDate = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
  const expiresMs = expiresDate.getTime();
  if (!Number.isFinite(expiresMs)) {
    return { state: 'none', expiresAt: null, remainingMs: null, label: '' };
  }
  const nowMs = now instanceof Date ? now.getTime() : now;
  const remainingMs = expiresMs - nowMs;
  if (remainingMs <= 0) {
    return {
      state: 'expired',
      expiresAt: expiresDate,
      remainingMs,
      label: `Expired ${formatDuration(-remainingMs)} ago`,
    };
  }
  return {
    state: 'active',
    expiresAt: expiresDate,
    remainingMs,
    label: `Expires in ${formatDuration(remainingMs)}`,
  };
}

function constantTimeStringEqual(left: string, right: string): boolean {
  const leftBytes = utf8ToBytes(left);
  const rightBytes = utf8ToBytes(right);
  let diff = leftBytes.length ^ rightBytes.length;
  const max = Math.max(leftBytes.length, rightBytes.length);
  for (let index = 0; index < max; index++) {
    diff |= (leftBytes[index] ?? 0) ^ (rightBytes[index] ?? 0);
  }
  return diff === 0;
}

export function assertOAuth2State(
  expected: string,
  actual: string | null | undefined,
): void {
  const expectedState = expected ?? '';
  const actualState = actual ?? '';
  if (!expectedState) {
    throw new OAuth2Exception('OAuth 2.0 state is empty.');
  }
  if (!actualState) {
    throw new OAuth2Exception('OAuth 2.0 callback is missing the state parameter.');
  }
  if (!constantTimeStringEqual(expectedState, actualState)) {
    throw new OAuth2Exception(
      'OAuth 2.0 state mismatch. The callback does not match this authorization request.',
    );
  }
}

export function formatOAuthError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text
    .replace(/^Error invoking remote method '[^']+':\s*/, '')
    .replace(/^(?:Error|OAuth2Exception):\s*/, '');
}

export const OAUTH2_INTERACTIVE_TIMEOUT_MS = 5 * 60_000;

export function createOAuthFlowId(): string {
  return `oauth_${bytesToHex(randomBytes(16))}`;
}

export interface OAuth2AuthorizationRequest {
  url: string;
  state: string;
  redirectUri: string;
  codeVerifier?: string;
  codeChallenge?: string;
  grant: ApiOAuth2Grant;
}

/**
 * Build the provider authorization URL for the browser-based OAuth 2.0
 * grants. PKCE verifier/challenge generation happens here as well.
 */
export async function buildOAuth2AuthorizationRequest(
  auth: Pick<
    OAuthAuthFields,
    | 'oauthGrant'
    | 'oauthAuthorizationUrl'
    | 'oauthClientId'
    | 'oauthScope'
    | 'oauthCallbackUrl'
    | 'oauthState'
    | 'oauthCodeChallengeMethod'
  >,
  options?: {
    state?: string;
    codeVerifier?: string;
    random?: (length: number) => Uint8Array;
  },
): Promise<OAuth2AuthorizationRequest> {
  if (
    auth.oauthGrant !== 'authorizationCode' &&
    auth.oauthGrant !== 'authorizationCodePkce' &&
    auth.oauthGrant !== 'implicit'
  ) {
    throw new OAuth2Exception(
      'This OAuth 2.0 grant does not use a browser authorization URL.',
    );
  }
  const rawUrl = (auth.oauthAuthorizationUrl ?? '').trim();
  if (!rawUrl) throw new OAuth2Exception('OAuth 2.0 authorization URL is empty.');
  if (!auth.oauthClientId.trim()) {
    throw new OAuth2Exception('OAuth 2.0 client ID is empty.');
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new OAuth2Exception('OAuth 2.0 authorization URL is not valid.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new OAuth2Exception('OAuth 2.0 authorization URL must be HTTP(S).');
  }
  const generate = options?.random ?? randomBytes;
  const state =
    (auth.oauthState ?? '').trim() ||
    options?.state ||
    bytesToHex(generate(16));
  const redirectUri = (auth.oauthCallbackUrl ?? '').trim();
  if (redirectUri) {
    const callback = analyzeOAuthCallbackUrl(redirectUri);
    if (callback.kind === 'invalid') {
      throw new OAuth2Exception(
        callback.reason ?? 'OAuth 2.0 callback URL is not valid.',
      );
    }
  }
  const params = new URLSearchParams();
  params.set('response_type', auth.oauthGrant === 'implicit' ? 'token' : 'code');
  params.set('client_id', auth.oauthClientId.trim());
  if (redirectUri) params.set('redirect_uri', redirectUri);
  if (auth.oauthScope.trim()) params.set('scope', auth.oauthScope.trim());
  params.set('state', state);
  let codeVerifier: string | undefined;
  let codeChallenge: string | undefined;
  if (auth.oauthGrant === 'authorizationCodePkce') {
    codeVerifier = options?.codeVerifier || bytesToBase64Url(generate(32));
    const method = auth.oauthCodeChallengeMethod === 'plain' ? 'plain' : 'S256';
    if (method === 'plain') {
      codeChallenge = codeVerifier;
    } else {
      const digest = await crypto.subtle.digest(
        'SHA-256',
        utf8ToBytes(codeVerifier) as Uint8Array<ArrayBuffer>,
      );
      codeChallenge = bytesToBase64Url(new Uint8Array(digest));
    }
    params.set('code_challenge', codeChallenge);
    params.set('code_challenge_method', method);
  }
  for (const [key, value] of params.entries()) url.searchParams.set(key, value);
  return {
    url: url.toString(),
    state,
    redirectUri,
    codeVerifier,
    codeChallenge,
    grant: auth.oauthGrant,
  };
}

export interface OAuth2BareCodeConfirmation {
  /** Pending flow id the confirmation was issued for. */
  flowId: string;
  /** Exact expected OAuth state displayed to the user at confirmation time. */
  state: string;
  /** Exact pasted code the user confirmed. */
  code: string;
}

export interface OAuth2ManualCallbackOptions {
  expectedState: string;
  responseType: 'code' | 'token';
  redirectUri: string;
  /** Pending flow id; required when bareCodeConfirmation is provided. */
  flowId?: string;
  /**
   * Explicit user confirmation for pasting a bare authorization code when a
   * non-empty OAuth state is configured. It must match the pending flow id,
   * expected state and pasted code exactly.
   */
  bareCodeConfirmation?: OAuth2BareCodeConfirmation;
}

/**
 * UI copy for manual callback completion, kept testable outside the component.
 */
export const OAUTH2_MANUAL_CALLBACK_COPY = {
  title: 'Manual callback',
  instructions:
    'Complete consent in the browser. Copy the full redirected URL from the browser address bar (including the code and state parameters) and paste it below. The OAuth state is verified before the code is exchanged.',
  copyFullUrlHint:
    'Providers that return the callback in the address bar work best: copy the entire redirected URL, not only the code.',
  complete: 'Complete authorization',
  openInBrowser: 'Open in browser',
  copyAuthorizationUrl: 'Copy authorization URL',
  cancel: 'Cancel',
  bareCodeTitle: 'Browser only shows the authorization code?',
  bareCodeWarning:
    'A bare code has no state parameter, so the OAuth state cannot be verified. Copy the full redirected URL from the address bar when possible. Only continue if you copied this exact code directly from the provider authorization you just completed.',
  bareCodeCheckbox: 'Paste code without state',
  bareCodeBindState: (state: string) =>
    `Accept the bare code only for the displayed OAuth state: ${state}`,
  bareCodeStateLabel: 'Expected OAuth state',
  bareCodeSubmit: 'Paste code without state',
} as const;

function parseExpiresInSeconds(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function isBareCodeCandidate(raw: string): boolean {
  if (!raw) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return false;
  if (raw.startsWith('?') || raw.startsWith('#')) return false;
  return !/(?:^|[?&#])(?:code|state|error|error_description|access_token|token_type|expires_in|scope)=/.test(
    raw,
  );
}

/**
 * True when the pasted value looks like a single bare authorization code
 * (rather than a callback URL, query or fragment string).
 */
export function isBareOAuth2CodeInput(input: string): boolean {
  const raw = (input ?? '').trim();
  if (!isBareCodeCandidate(raw)) return false;
  return raw.length <= 4096 && !/[\s#?]/.test(raw);
}

function validateBareCodeConfirmation(
  raw: string,
  expectedState: string,
  options: OAuth2ManualCallbackOptions,
): void {
  const confirmation = options.bareCodeConfirmation;
  if (!confirmation) {
    throw new OAuth2Exception(
      'Paste the full redirected callback URL (including the state parameter) so the OAuth state can be verified. If the browser only shows the authorization code, explicitly confirm "Paste code without state" for this request.',
    );
  }
  const flowId = (options.flowId ?? '').trim();
  if (!flowId || confirmation.flowId !== flowId) {
    throw new OAuth2Exception(
      'The bare-code confirmation does not match the pending authorization transaction. Restart authorization and confirm again.',
    );
  }
  if (
    !confirmation.state ||
    !constantTimeStringEqual(expectedState, confirmation.state)
  ) {
    throw new OAuth2Exception(
      'The bare-code confirmation does not match the displayed OAuth state. Restart authorization and confirm the newly displayed state.',
    );
  }
  if (confirmation.code !== raw) {
    throw new OAuth2Exception(
      'The code changed after bare-code confirmation. Review the pasted code and confirm again.',
    );
  }
}

/**
 * Parse a manually pasted OAuth redirect URL (or query/fragment string) and
 * validate its state against the pending authorization request. A bare code
 * is accepted only when no state is configured or after an explicit
 * confirmation bound to the pending flow, displayed state and code.
 */
export function parseOAuth2ManualCallback(
  input: string,
  options: OAuth2ManualCallbackOptions,
): OAuthLoopbackResult {
  const raw = (input ?? '').trim();
  if (!raw) {
    throw new OAuth2Exception(
      'Paste the redirected callback URL (including the state parameter) to complete authorization.',
    );
  }
  const expectedState = options.expectedState ?? '';
  const hasConfiguredState = expectedState.trim().length > 0;
  let candidate: string | null = null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    candidate = raw;
  } else if (raw.startsWith('?')) {
    candidate = `https://oauth-callback.invalid/${raw}`;
  } else if (raw.startsWith('#')) {
    candidate = `https://oauth-callback.invalid/${raw}`;
  } else if (
    /(?:^|[?&#])(?:code|state|error|error_description|access_token|token_type|expires_in|scope)=/.test(
      raw,
    )
  ) {
    candidate = `https://oauth-callback.invalid/?${raw}`;
  } else {
    if (options.responseType === 'token') {
      throw new OAuth2Exception(
        'Paste the full implicit callback URL (including the access token and state).',
      );
    }
    if (raw.length > 4096 || /[\s#?]/.test(raw)) {
      throw new OAuth2Exception('The pasted authorization code is not valid.');
    }
    if (!hasConfiguredState) {
      return {
        code: raw,
        state: '',
        redirectUri: options.redirectUri,
      };
    }
    validateBareCodeConfirmation(raw, expectedState, options);
    return {
      code: raw,
      state: expectedState,
      redirectUri: options.redirectUri,
    };
  }
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new OAuth2Exception('The pasted callback URL is not valid.');
  }
  const params = new URLSearchParams(url.search);
  if (url.hash && url.hash.length > 1) {
    const fragment = new URLSearchParams(url.hash.slice(1));
    for (const [key, value] of fragment.entries()) {
      if (!params.has(key)) params.set(key, value);
    }
  }
  const state = params.get('state') ?? '';
  if (hasConfiguredState) {
    assertOAuth2State(expectedState, state);
  }
  const providerError = params.get('error');
  if (providerError) {
    const description = params.get('error_description');
    throw new OAuth2Exception(
      `Authorization failed: ${providerError}${description ? ` (${description})` : ''}`,
    );
  }
  if (options.responseType === 'token') {
    const accessToken = params.get('access_token');
    if (!accessToken) {
      throw new OAuth2Exception(
        'The pasted callback did not include an access token.',
      );
    }
    return {
      accessToken,
      tokenType: params.get('token_type') ?? undefined,
      expiresIn: parseExpiresInSeconds(params.get('expires_in')),
      scope: params.get('scope') ?? undefined,
      state,
      redirectUri: options.redirectUri,
    };
  }
  const code = params.get('code');
  if (!code) {
    throw new OAuth2Exception(
      'The pasted callback did not include an authorization code.',
    );
  }
  return { code, state, redirectUri: options.redirectUri };
}

export interface OAuth2ManualPendingTransactionOptions {
  flowId: string;
  expectedState: string;
  redirectUri: string;
  responseType: 'code' | 'token';
  timeoutMs: number;
  /** Test hook; defaults to Date.now. */
  now?: () => number;
}

/**
 * Single-use pending manual callback transaction. A confirmation for a bare
 * code is only accepted while this exact transaction is pending, unexpired
 * and bound to its flow id and expected state.
 */
export class OAuth2ManualPendingTransaction {
  readonly flowId: string;
  readonly expectedState: string;
  readonly redirectUri: string;
  readonly responseType: 'code' | 'token';
  readonly timeoutMs: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  private state: 'pending' | 'consumed' | 'cancelled' | 'expired' = 'pending';
  private readonly now: () => number;

  constructor(options: OAuth2ManualPendingTransactionOptions) {
    const flowId = (options.flowId ?? '').trim();
    if (!flowId) {
      throw new OAuth2Exception('OAuth flow id is required.');
    }
    this.flowId = flowId;
    this.expectedState = options.expectedState ?? '';
    this.redirectUri = options.redirectUri;
    this.responseType = options.responseType;
    this.timeoutMs = Math.max(0, options.timeoutMs);
    this.now = options.now ?? Date.now;
    this.createdAt = this.now();
    this.expiresAt = this.createdAt + this.timeoutMs;
  }

  get status(): 'pending' | 'consumed' | 'cancelled' | 'expired' {
    if (this.state === 'pending' && this.now() >= this.expiresAt) {
      this.state = 'expired';
    }
    return this.state;
  }

  get pending(): boolean {
    return this.status === 'pending';
  }

  consume(
    input: string,
    options?: { bareCodeConfirmation?: OAuth2BareCodeConfirmation },
  ): OAuthLoopbackResult {
    const status = this.status;
    if (status !== 'pending') {
      if (status === 'consumed') {
        throw new OAuth2Exception(
          'This manual authorization transaction has already been completed. Start authorization again.',
        );
      }
      if (status === 'expired') {
        throw new OAuth2Exception(
          `OAuth authorization timed out after ${formatOAuthTimeout(this.timeoutMs)}. Start authorization again.`,
        );
      }
      throw new OAuth2Exception('Authorization cancelled.');
    }
    try {
      const result = parseOAuth2ManualCallback(input, {
        expectedState: this.expectedState,
        responseType: this.responseType,
        redirectUri: this.redirectUri,
        flowId: this.flowId,
        bareCodeConfirmation: options?.bareCodeConfirmation,
      });
      this.state = 'consumed';
      return result;
    } catch (error) {
      this.state = 'consumed';
      throw error;
    }
  }

  cancel(): void {
    if (this.state === 'pending') this.state = 'cancelled';
  }
}

function formatOAuthTimeout(timeoutMs: number): string {
  return timeoutMs >= 1000
    ? `${Math.round(timeoutMs / 1000)}s`
    : `${timeoutMs}ms`;
}

export interface OAuth2ManualCallbackContext {
  authorization: OAuth2AuthorizationRequest;
  flowId: string;
  responseType: 'code' | 'token';
}

export interface OAuth2ManualCallbackSubmission {
  input: string;
  /** Explicit user confirmation when submitting a bare code with state configured. */
  bareCodeConfirmation?: OAuth2BareCodeConfirmation;
}

export type OAuth2ManualCallbackResult =
  | string
  | OAuth2ManualCallbackSubmission
  | null
  | undefined;

export interface OAuth2InteractiveFlowResult {
  token: OAuth2Token;
  authorization: OAuth2AuthorizationRequest;
  redirectUri: string;
  flowId: string;
}

/**
 * Run a full interactive authorization flow: generate the authorize URL and
 * PKCE material, receive the callback through an exact loopback URL, a
 * custom-scheme deep link, or a manually pasted redirect, then exchange the
 * code / build the implicit token.
 */
export async function runOAuth2InteractiveFlow(
  auth: Pick<
    OAuthAuthFields,
    | 'oauthGrant'
    | 'oauthAuthorizationUrl'
    | 'oauthClientId'
    | 'oauthClientSecret'
    | 'oauthScope'
    | 'oauthCallbackUrl'
    | 'oauthState'
    | 'oauthCodeChallengeMethod'
    | 'oauthTokenUrl'
    | 'oauthTokenType'
    | 'oauthHeaderPrefix'
    | 'oauthRefreshToken'
    | 'oauthCustomTokenParams'
    | 'oauthCustomTokenHeaders'
    | 'type'
    | 'username'
    | 'password'
    | 'token'
  >,
  options?: {
    flowId?: string;
    timeoutMs?: number;
    provider?: OAuth2TokenProvider;
    authorizeLoopback?: (params: OAuthLoopbackParams) => Promise<OAuthLoopbackResult>;
    manualCallback?: (
      context: OAuth2ManualCallbackContext,
    ) =>
      | Promise<OAuth2ManualCallbackResult>
      | OAuth2ManualCallbackResult;
    openExternal?: (url: string) => Promise<void>;
  },
): Promise<OAuth2InteractiveFlowResult> {
  if (!isInteractiveOAuth2Grant(auth.oauthGrant)) {
    throw new OAuth2Exception(
      'This OAuth 2.0 grant does not use interactive browser authorization.',
    );
  }
  const provider = options?.provider ?? new OAuth2TokenProvider();
  const callback = analyzeOAuthCallbackUrl(auth.oauthCallbackUrl);
  if (callback.kind === 'invalid') {
    throw new OAuth2Exception(
      callback.reason ?? 'OAuth 2.0 callback URL is not valid.',
    );
  }
  const authorization = await buildOAuth2AuthorizationRequest(auth);
  const flowId = options?.flowId || createOAuthFlowId();
  const responseType = auth.oauthGrant === 'implicit' ? 'token' : 'code';
  let result: OAuthLoopbackResult;

  if (callback.kind === 'manual') {
    const openExternal =
      options?.openExternal ??
      (typeof window !== 'undefined' && window.htk?.app?.openExternal
        ? window.htk.app.openExternal.bind(window.htk.app)
        : null);
    if (openExternal) {
      try {
        await openExternal(authorization.url);
      } catch {
        // The manual UI still offers the URL and copy/open controls.
      }
    }
    if (!options?.manualCallback) {
      throw new OAuth2Exception(
        'This OAuth 2.0 callback URL requires manual completion. Open the authorization URL, then paste the redirected URL (or code) to finish.',
      );
    }
    const timeoutMs = options?.timeoutMs ?? OAUTH2_INTERACTIVE_TIMEOUT_MS;
    const transaction = new OAuth2ManualPendingTransaction({
      flowId,
      expectedState: authorization.state,
      redirectUri: authorization.redirectUri,
      responseType,
      timeoutMs,
    });
    let pasted: OAuth2ManualCallbackResult;
    let manualTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const callbackPromise = Promise.resolve().then(() =>
        options.manualCallback!({
          authorization,
          flowId,
          responseType,
        }),
      );
      const timeoutPromise = new Promise<never>((_, reject) => {
        manualTimer = setTimeout(() => {
          transaction.cancel();
          reject(
            new OAuth2Exception(
              `OAuth authorization timed out after ${formatOAuthTimeout(timeoutMs)}. Try again.`,
            ),
          );
        }, timeoutMs);
      });
      pasted = await Promise.race([callbackPromise, timeoutPromise]);
    } catch (error) {
      transaction.cancel();
      if (error instanceof OAuth2Exception) throw error;
      throw new OAuth2Exception(
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      if (manualTimer) clearTimeout(manualTimer);
    }
    const submission =
      typeof pasted === 'string'
        ? { input: pasted }
        : pasted && typeof pasted === 'object'
          ? pasted
          : null;
    if (!submission || !submission.input || !submission.input.trim()) {
      transaction.cancel();
      throw new OAuth2Exception('Authorization cancelled.');
    }
    result = transaction.consume(submission.input, {
      bareCodeConfirmation: submission.bareCodeConfirmation,
    });
  } else {
    const authorizeLoopback =
      options?.authorizeLoopback ??
      (typeof window !== 'undefined' && window.htk?.oauth?.authorizeLoopback
        ? window.htk.oauth.authorizeLoopback.bind(window.htk.oauth)
        : null);
    if (!authorizeLoopback) {
      throw new OAuth2Exception(
        'Interactive OAuth authorization requires the desktop app main process (callback listener is unavailable).',
      );
    }
    const params: OAuthLoopbackParams = {
      flowId,
      authorizationUrl: authorization.url,
      state: authorization.state,
      responseType,
      timeoutMs: options?.timeoutMs ?? OAUTH2_INTERACTIVE_TIMEOUT_MS,
    };
    if (callback.kind === 'loopback' || callback.kind === 'custom-scheme') {
      params.redirectUri = callback.redirectUri;
    }
    result = await authorizeLoopback(params);
  }
  assertOAuth2State(authorization.state, result?.state ?? null);
  let token: OAuth2Token;
  if (auth.oauthGrant === 'implicit') {
    if (!result.accessToken) {
      throw new OAuth2Exception(
        'Authorization response did not include an access token.',
      );
    }
    token = provider.createImplicitToken(
      {
        ...auth,
        oauthTokenType: auth.oauthTokenType ?? 'accessToken',
        oauthRefreshToken: auth.oauthRefreshToken ?? '',
        oauthHeaderPrefix: auth.oauthHeaderPrefix,
      },
      {
        accessToken: result.accessToken,
        tokenType: result.tokenType,
        expiresIn: result.expiresIn ?? null,
        scope: result.scope,
      },
    );
  } else {
    if (!result.code) {
      throw new OAuth2Exception(
        'Authorization response did not include an authorization code.',
      );
    }
    token = await provider.exchangeAuthorizationCode(
      {
        ...auth,
        oauthTokenType: auth.oauthTokenType ?? 'accessToken',
        oauthRefreshToken: auth.oauthRefreshToken ?? '',
      },
      result.code,
      {
        codeVerifier: authorization.codeVerifier,
        redirectUri: result.redirectUri,
      },
    );
  }
  return {
    token,
    authorization,
    redirectUri: result.redirectUri,
    flowId,
  };
}
