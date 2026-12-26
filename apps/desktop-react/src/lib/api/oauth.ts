/**
 * OAuth 2.0 flows for the API client.
 *
 * Token requests go through window.htk.http.request (form-urlencoded). Short
 * lived access tokens obtained through browser authorization or token
 * endpoints are cached in memory only; interactive tokens can additionally be
 * persisted through the encrypted `window.htk.secrets` storage by the caller.
 */
import type { OAuthLoopbackParams, OAuthLoopbackResult } from '@shared/contract';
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
    let response;
    try {
      response = await window.htk.http.request({
        url: auth.oauthTokenUrl,
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        bodyBase64: utf8ToBase64(formEncode(form)),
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

export interface OAuth2InteractiveFlowResult {
  token: OAuth2Token;
  authorization: OAuth2AuthorizationRequest;
  redirectUri: string;
  flowId: string;
}

/**
 * Run a full interactive authorization flow: generate the authorize URL and
 * PKCE material, ask the Electron main process for a loopback callback, then
 * exchange the code / build the implicit token.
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
  },
): Promise<OAuth2InteractiveFlowResult> {
  if (!isInteractiveOAuth2Grant(auth.oauthGrant)) {
    throw new OAuth2Exception(
      'This OAuth 2.0 grant does not use interactive browser authorization.',
    );
  }
  const provider = options?.provider ?? new OAuth2TokenProvider();
  const authorization = await buildOAuth2AuthorizationRequest(auth);
  const flowId = options?.flowId || createOAuthFlowId();
  const authorizeLoopback =
    options?.authorizeLoopback ??
    (typeof window !== 'undefined' && window.htk?.oauth?.authorizeLoopback
      ? window.htk.oauth.authorizeLoopback.bind(window.htk.oauth)
      : null);
  if (!authorizeLoopback) {
    throw new OAuth2Exception(
      'Interactive OAuth authorization requires the desktop app main process (loopback callback server is unavailable).',
    );
  }
  const responseType = auth.oauthGrant === 'implicit' ? 'token' : 'code';
  const result = await authorizeLoopback({
    flowId,
    authorizationUrl: authorization.url,
    state: authorization.state,
    responseType,
    timeoutMs: options?.timeoutMs ?? OAUTH2_INTERACTIVE_TIMEOUT_MS,
  });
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
