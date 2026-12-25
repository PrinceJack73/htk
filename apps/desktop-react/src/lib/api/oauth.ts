/**
 * OAuth 2.0 token exchange for the API client.
 *
 * Token requests go through window.htk.http.request (form-urlencoded) and the
 * short-lived access token is cached in memory only.
 */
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

interface CachedToken {
  token: OAuth2Token;
  validUntil: number;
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

export class OAuth2TokenProvider {
  private cache = new Map<string, CachedToken>();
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

  clearCache() {
    this.cache.clear();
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
    const configuredPrefix =
      typeof auth.oauthHeaderPrefix === 'string'
        ? auth.oauthHeaderPrefix.trim()
        : 'Bearer';
    const manualToken = normalizeApiBearerToken(auth.token);
    if (
      auth.oauthGrant === 'manual' ||
      auth.oauthGrant === 'authorizationCode' ||
      auth.oauthGrant === 'authorizationCodePkce' ||
      auth.oauthGrant === 'implicit'
    ) {
      if (!manualToken) {
        throw new OAuth2Exception(
          auth.oauthGrant === 'manual'
            ? 'OAuth 2.0 manual token is empty.'
            : 'OAuth 2.0 interactive authorization needs an access token. Paste one in the Access token field.',
        );
      }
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
    if (Number.isFinite(seconds) && seconds > 0) {
      expiresAt = new Date(issuedAt.getTime() + seconds * 1000);
      const skew = this.cacheSkewSeconds;
      const lifetime = seconds - (skew < seconds ? skew : 0);
      const token: OAuth2Token = {
        accessToken,
        headerValue,
        issuedAt,
        refreshToken,
        tokenType: prefix,
        scope,
        expiresAt,
      };
      const entry: CachedToken = {
        token,
        validUntil: issuedAt.getTime() + lifetime * 1000,
      };
      this.cache.set(key, entry);
      const rotatedKey = this.cacheKey(auth, refreshToken);
      if (rotatedKey !== key) this.cache.set(rotatedKey, entry);
      return token;
    }
    this.cache.delete(key);
    return {
      accessToken,
      headerValue,
      issuedAt,
      refreshToken,
      tokenType: prefix,
      scope,
      expiresAt,
    };
  }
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
 * grants. The token endpoint exchange still requires the resulting code /
 * token; the desktop auth panel lets the user paste it back as the token.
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
