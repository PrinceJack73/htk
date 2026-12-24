/**
 * OAuth 2.0 token exchange for the API client.
 *
 * Token requests go through window.htk.http.request (form-urlencoded) and the
 * short-lived access token is cached in memory only.
 */
import { base64ToUtf8, utf8ToBase64 } from './encoding';
import { normalizeApiBearerToken } from './session';

export class OAuth2Exception extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OAuth2Exception';
  }
}

export type ApiOAuth2Grant = 'clientCredentials' | 'password' | 'refreshToken';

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
    const rawAccess = map['access_token'];
    if (typeof rawAccess !== 'string' || !rawAccess) {
      const err = map['error'];
      throw new OAuth2Exception(
        typeof err === 'string' && err
          ? `Token endpoint error: ${err}`
          : 'Token endpoint response has no access_token.',
      );
    }
    const tokenType = map['token_type'];
    const prefix =
      typeof tokenType === 'string' && tokenType ? tokenType.trim() : 'Bearer';
    const accessToken = normalizeApiBearerToken(rawAccess);
    if (!accessToken) {
      throw new OAuth2Exception('Token endpoint returned an empty access_token.');
    }
    const headerValue = `${prefix} ${accessToken}`;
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
