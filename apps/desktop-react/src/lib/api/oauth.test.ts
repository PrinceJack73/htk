import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertOAuth2State,
  buildOAuth2AuthorizationRequest,
  formatOAuthError,
  isBareOAuth2CodeInput,
  OAUTH2_MANUAL_CALLBACK_COPY,
  OAuth2ManualPendingTransaction,
  oauth2TokenExpiryStatus,
  oauth2TokenMetadata,
  OAuth2Exception,
  OAuth2TokenProvider,
  parseOAuth2ManualCallback,
  parseStoredOAuth2Token,
  runOAuth2InteractiveFlow,
  serializeOAuth2Token,
  type OAuthAuthFields,
} from './oauth';

const requestMock = vi.fn();

function baseFields(partial: Partial<OAuthAuthFields> = {}): OAuthAuthFields {
  return {
    type: 'oauth2',
    username: '',
    password: '',
    token: '',
    oauthTokenUrl: 'https://auth.example.test/token',
    oauthClientId: 'client-id',
    oauthClientSecret: 'client-secret',
    oauthScope: 'read write',
    oauthGrant: 'clientCredentials',
    oauthRefreshToken: '',
    oauthHeaderPrefix: 'Bearer',
    ...partial,
  };
}

function jsonResponse(value: unknown, status = 200) {
  return {
    status,
    headers: [{ name: 'content-type', value: 'application/json' }],
    bodyBase64: Buffer.from(JSON.stringify(value)).toString('base64'),
    error: '',
  };
}

function formOf(callIndex = 0): Record<string, string> {
  const body = requestMock.mock.calls[callIndex][0].bodyBase64 as string;
  return Object.fromEntries(new URLSearchParams(Buffer.from(body, 'base64').toString('utf8')));
}

beforeEach(() => {
  requestMock.mockReset();
  vi.stubGlobal('window', { htk: { http: { request: requestMock } } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('OAuth 2.0 token provider', () => {
  it('exchanges client credentials and caches the token until expiry', async () => {
    requestMock.mockResolvedValue(
      jsonResponse({
        access_token: 'access-1',
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: 'refresh-1',
        scope: 'read',
      }),
    );
    let now = new Date('2026-01-01T00:00:00Z');
    const provider = new OAuth2TokenProvider({ clock: () => now, cacheSkewSeconds: 30 });
    const fields = baseFields({ oauthHeaderPrefix: undefined });
    const first = await provider.obtainToken(fields);
    expect(first.accessToken).toBe('access-1');
    expect(first.headerValue).toBe('Bearer access-1');
    expect(first.refreshToken).toBe('refresh-1');
    expect(first.expiresAt?.toISOString()).toBe('2026-01-01T01:00:00.000Z');
    expect(requestMock).toHaveBeenCalledTimes(1);
    const request = requestMock.mock.calls[0][0];
    expect(request.method).toBe('POST');
    expect(request.url).toBe('https://auth.example.test/token');
    expect(request.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(formOf()).toEqual({
      grant_type: 'client_credentials',
      client_id: 'client-id',
      client_secret: 'client-secret',
      scope: 'read write',
    });

    now = new Date('2026-01-01T00:30:00Z');
    const cached = await provider.obtain(fields);
    expect(cached).toBe('Bearer access-1');
    expect(requestMock).toHaveBeenCalledTimes(1);

    now = new Date('2026-01-01T00:59:40Z'); // inside 30 second cache skew
    await provider.obtain(fields);
    expect(requestMock).toHaveBeenCalledTimes(2);
  });

  it('supports password and refresh-token grants plus forceRefresh', async () => {
    requestMock
      .mockResolvedValueOnce(jsonResponse({ access_token: 'pw-token', token_type: 'Bearer' }))
      .mockResolvedValueOnce(
        jsonResponse({ access_token: 'rotated', token_type: 'Bearer', refresh_token: 'refresh-2' }),
      )
      .mockResolvedValueOnce(jsonResponse({ access_token: 'forced', token_type: 'Bearer' }));
    const provider = new OAuth2TokenProvider({ clock: () => new Date('2026-01-01T00:00:00Z') });
    const password = await provider.obtainToken(
      baseFields({ oauthGrant: 'password', username: 'ada', password: 'secret' }),
    );
    expect(password.headerValue).toBe('Bearer pw-token');
    expect(formOf(0)).toEqual({
      grant_type: 'password',
      client_id: 'client-id',
      client_secret: 'client-secret',
      scope: 'read write',
      username: 'ada',
      password: 'secret',
    });

    const refreshed = await provider.obtainToken(
      baseFields({ oauthGrant: 'refreshToken', oauthRefreshToken: 'refresh-1' }),
    );
    expect(refreshed.accessToken).toBe('rotated');
    expect(refreshed.refreshToken).toBe('refresh-2');
    expect(formOf(1)).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-1',
    });

    await provider.obtainToken(baseFields(), { forceRefresh: true });
    expect(requestMock).toHaveBeenCalledTimes(3);
  });

  it('supports id token selection, custom prefix/empty prefix and manual token grants', async () => {
    requestMock.mockResolvedValue(
      jsonResponse({
        access_token: 'access',
        id_token: 'id-token-value',
        token_type: 'Bearer',
      }),
    );
    const provider = new OAuth2TokenProvider();
    const id = await provider.obtainToken(
      baseFields({ oauthTokenType: 'idToken', oauthHeaderPrefix: 'Token' }),
    );
    expect(id.accessToken).toBe('id-token-value');
    expect(id.headerValue).toBe('Token id-token-value');

    const bare = await provider.obtainToken(baseFields({ oauthHeaderPrefix: '' }));
    expect(bare.headerValue).toBe('access');

    for (const grant of ['manual', 'authorizationCode', 'authorizationCodePkce', 'implicit'] as const) {
      const manual = await provider.obtainToken(
        baseFields({ oauthGrant: grant, token: 'pasted-token', oauthHeaderPrefix: 'Bearer' }),
      );
      expect(manual.headerValue).toBe('Bearer pasted-token');
      expect(manual.accessToken).toBe('pasted-token');
    }
    await expect(
      provider.obtainToken(baseFields({ oauthGrant: 'manual', token: '' })),
    ).rejects.toThrow(/manual token is empty/i);
    await expect(
      provider.obtainToken(baseFields({ oauthGrant: 'authorizationCode', token: '' })),
    ).rejects.toThrow(/needs an access token/i);
  });

  it('reports token endpoint failures clearly', async () => {
    requestMock.mockResolvedValue({
      status: 400,
      headers: [],
      bodyBase64: Buffer.from('{"error":"invalid_client"}').toString('base64'),
      error: '',
    });
    const provider = new OAuth2TokenProvider();
    await expect(provider.obtainToken(baseFields())).rejects.toThrow(OAuth2Exception);
    await expect(provider.obtainToken(baseFields())).rejects.toThrow(/HTTP 400/);
    requestMock.mockReset();

    requestMock.mockResolvedValueOnce({
      status: 200,
      headers: [],
      bodyBase64: Buffer.from('not json').toString('base64'),
      error: '',
    });
    await expect(provider.obtainToken(baseFields())).rejects.toThrow(/did not return JSON/);

    requestMock.mockResolvedValueOnce(jsonResponse({ token_type: 'Bearer' }));
    await expect(provider.obtainToken(baseFields())).rejects.toThrow(/no access_token/);

    requestMock.mockResolvedValueOnce(jsonResponse({ error: 'invalid_grant' }));
    await expect(provider.obtainToken(baseFields())).rejects.toThrow(/invalid_grant/);

    requestMock.mockRejectedValueOnce(new Error('network down'));
    await expect(provider.obtainToken(baseFields())).rejects.toThrow(/Token request failed/);

    await expect(
      provider.obtainToken(baseFields({ oauthTokenUrl: '' })),
    ).rejects.toThrow(/token URL is empty/i);
    await expect(
      provider.obtainToken(baseFields({ oauthGrant: 'refreshToken', oauthRefreshToken: '' })),
    ).rejects.toThrow(/refresh token is empty/i);
  });

  it('sends custom token request parameters and headers on every token grant', async () => {
    requestMock.mockResolvedValue(
      jsonResponse({
        access_token: 'custom-token',
        token_type: 'Bearer',
        expires_in: 3600,
      }),
    );
    const extras = {
      oauthCustomTokenParams: [
        { key: 'audience', value: 'https://api.example.test', enabled: true },
        { key: 'disabled_param', value: 'off', enabled: false },
        { key: '   ', value: 'ignored', enabled: true },
      ],
      oauthCustomTokenHeaders: [
        { key: 'X-Tenant', value: 'demo', enabled: true },
        { key: 'X-Disabled', value: 'no', enabled: false },
      ],
    };
    const provider = new OAuth2TokenProvider({
      clock: () => new Date('2026-01-01T00:00:00Z'),
    });

    await provider.obtainToken(baseFields(extras));
    expect(formOf(0)).toEqual({
      grant_type: 'client_credentials',
      client_id: 'client-id',
      client_secret: 'client-secret',
      scope: 'read write',
      audience: 'https://api.example.test',
    });
    expect(formOf(0)).not.toHaveProperty('disabled_param');
    expect(requestMock.mock.calls[0][0].headers).toEqual({
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'X-Tenant': 'demo',
    });

    await provider.obtainToken(
      baseFields({
        ...extras,
        oauthGrant: 'password',
        username: 'ada',
        password: 'secret',
      }),
    );
    expect(formOf(1)).toMatchObject({
      grant_type: 'password',
      username: 'ada',
      password: 'secret',
      audience: 'https://api.example.test',
    });

    await provider.obtainToken(
      baseFields({
        ...extras,
        oauthGrant: 'refreshToken',
        oauthRefreshToken: 'refresh-1',
      }),
    );
    expect(formOf(2)).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-1',
      audience: 'https://api.example.test',
    });

    await provider.exchangeAuthorizationCode(
      baseFields({
        ...extras,
        oauthGrant: 'authorizationCodePkce',
        oauthClientSecret: '',
        token: '',
      }),
      'code-1',
      { codeVerifier: 'verifier-1', redirectUri: 'https://app.test/cb' },
    );
    expect(formOf(3)).toEqual({
      grant_type: 'authorization_code',
      code: 'code-1',
      client_id: 'client-id',
      redirect_uri: 'https://app.test/cb',
      code_verifier: 'verifier-1',
      audience: 'https://api.example.test',
    });
    expect(requestMock.mock.calls[3][0].headers['X-Tenant']).toBe('demo');
    expect(requestMock.mock.calls[3][0].headers).not.toHaveProperty('X-Disabled');

    await provider.refreshInteractiveToken(
      baseFields({
        ...extras,
        oauthGrant: 'authorizationCodePkce',
        oauthClientSecret: '',
        oauthRefreshToken: 'refresh-interactive',
        token: '',
      }),
    );
    expect(formOf(4)).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-interactive',
      client_id: 'client-id',
      audience: 'https://api.example.test',
    });
    expect(requestMock.mock.calls[4][0].headers['X-Tenant']).toBe('demo');

    await expect(
      provider.obtainToken(
        baseFields({
          oauthCustomTokenHeaders: [
            { key: 'X-Bad', value: 'line1\r\nline2', enabled: true },
          ],
        }),
      ),
    ).rejects.toThrow(/invalid newline/i);
  });
});

describe('OAuth 2.0 authorization URL builder', () => {
  const fixedRandom = (length: number) => new Uint8Array(length).fill(11);

  it('builds authorization-code and PKCE URLs with state and S256 challenge', async () => {
    const code = await buildOAuth2AuthorizationRequest(
      {
        oauthGrant: 'authorizationCode',
        oauthAuthorizationUrl: 'https://provider.test/authorize?prompt=consent',
        oauthClientId: 'cid',
        oauthScope: 'read write',
        oauthCallbackUrl: 'https://app.test/callback',
        oauthState: 'state-1',
      },
      { random: fixedRandom },
    );
    const url = new URL(code.url);
    expect(url.origin + url.pathname).toBe('https://provider.test/authorize');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('cid');
    expect(url.searchParams.get('redirect_uri')).toBe('https://app.test/callback');
    expect(url.searchParams.get('scope')).toBe('read write');
    expect(url.searchParams.get('state')).toBe('state-1');
    expect(code.codeVerifier).toBeUndefined();

    const pkce = await buildOAuth2AuthorizationRequest(
      {
        oauthGrant: 'authorizationCodePkce',
        oauthAuthorizationUrl: 'https://provider.test/authorize',
        oauthClientId: 'cid',
        oauthScope: '',
        oauthCallbackUrl: 'https://app.test/callback',
        oauthState: '',
        oauthCodeChallengeMethod: 'S256',
      },
      { random: fixedRandom, codeVerifier: 'fixed-verifier' },
    );
    const pkceUrl = new URL(pkce.url);
    const expectedChallenge = createHash('sha256')
      .update('fixed-verifier')
      .digest('base64url');
    expect(pkce.codeVerifier).toBe('fixed-verifier');
    expect(pkce.codeChallenge).toBe(expectedChallenge);
    expect(pkceUrl.searchParams.get('code_challenge')).toBe(expectedChallenge);
    expect(pkceUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(pkceUrl.searchParams.get('state')).toBeTruthy();

    const plain = await buildOAuth2AuthorizationRequest(
      {
        oauthGrant: 'authorizationCodePkce',
        oauthAuthorizationUrl: 'https://provider.test/authorize',
        oauthClientId: 'cid',
        oauthScope: '',
        oauthCallbackUrl: 'https://app.test/callback',
        oauthState: '',
        oauthCodeChallengeMethod: 'plain',
      },
      { random: fixedRandom, codeVerifier: 'fixed-verifier' },
    );
    expect(new URL(plain.url).searchParams.get('code_challenge')).toBe('fixed-verifier');
    expect(new URL(plain.url).searchParams.get('code_challenge_method')).toBe('plain');

    const implicit = await buildOAuth2AuthorizationRequest(
      {
        oauthGrant: 'implicit',
        oauthAuthorizationUrl: 'https://provider.test/authorize',
        oauthClientId: 'cid',
        oauthScope: 'openid',
        oauthCallbackUrl: 'https://app.test/callback',
      },
      { random: fixedRandom, state: 'state-2' },
    );
    const implicitUrl = new URL(implicit.url);
    expect(implicitUrl.searchParams.get('response_type')).toBe('token');
    expect(implicitUrl.searchParams.get('state')).toBe('state-2');
    expect(implicit.codeVerifier).toBeUndefined();
  });

  it('rejects non-interactive grants and invalid authorization URLs', async () => {
    await expect(
      buildOAuth2AuthorizationRequest({
        oauthGrant: 'clientCredentials',
        oauthAuthorizationUrl: 'https://provider.test/authorize',
        oauthClientId: 'cid',
        oauthScope: '',
      }),
    ).rejects.toThrow(/does not use a browser authorization URL/i);
    await expect(
      buildOAuth2AuthorizationRequest({
        oauthGrant: 'authorizationCode',
        oauthAuthorizationUrl: '',
        oauthClientId: 'cid',
        oauthScope: '',
      }),
    ).rejects.toThrow(/authorization URL is empty/i);
    await expect(
      buildOAuth2AuthorizationRequest({
        oauthGrant: 'authorizationCode',
        oauthAuthorizationUrl: 'not a url',
        oauthClientId: 'cid',
        oauthScope: '',
      }),
    ).rejects.toThrow(/not valid/i);
    await expect(
      buildOAuth2AuthorizationRequest({
        oauthGrant: 'authorizationCode',
        oauthAuthorizationUrl: 'https://provider.test/authorize',
        oauthClientId: '',
        oauthScope: '',
      }),
    ).rejects.toThrow(/client ID is empty/i);
  });
});


describe('OAuth 2.0 interactive token exchange and persistence helpers', () => {
  it('exchanges authorization codes with PKCE and optional client secret', async () => {
    requestMock.mockResolvedValueOnce(
      jsonResponse({
        access_token: 'code-access',
        refresh_token: 'refresh-new',
        expires_in: 3600,
        token_type: 'Bearer',
        scope: 'read',
      }),
    );
    let now = new Date('2026-02-01T00:00:00Z');
    const provider = new OAuth2TokenProvider({ clock: () => now, cacheSkewSeconds: 30 });
    const auth = baseFields({
      oauthGrant: 'authorizationCodePkce',
      oauthClientSecret: '',
      oauthTokenUrl: 'https://auth.example.test/token?resource=api',
      token: '',
    });
    const token = await provider.exchangeAuthorizationCode(auth, 'code-123', {
      codeVerifier: 'verifier-abc',
      redirectUri: 'http://127.0.0.1:4321/callback',
    });
    expect(token.accessToken).toBe('code-access');
    expect(token.headerValue).toBe('Bearer code-access');
    expect(token.refreshToken).toBe('refresh-new');
    expect(token.expiresAt?.toISOString()).toBe('2026-02-01T01:00:00.000Z');
    expect(requestMock).toHaveBeenCalledTimes(1);
    const request = requestMock.mock.calls[0][0];
    expect(request.url).toBe('https://auth.example.test/token?resource=api');
    expect(formOf(0)).toEqual({
      grant_type: 'authorization_code',
      code: 'code-123',
      client_id: 'client-id',
      redirect_uri: 'http://127.0.0.1:4321/callback',
      code_verifier: 'verifier-abc',
    });
    expect(formOf(0)).not.toHaveProperty('client_secret');

    // The exchanged token is cached in memory and reused for requests.
    const reused = await provider.obtainToken(auth);
    expect(reused.accessToken).toBe('code-access');
    expect(requestMock).toHaveBeenCalledTimes(1);
    now = new Date('2026-02-01T00:30:00Z');
    expect((await provider.obtainToken(auth)).headerValue).toBe('Bearer code-access');

    // Confidential clients still send a client secret when configured.
    requestMock.mockResolvedValueOnce(
      jsonResponse({ access_token: 'confidential-code', token_type: 'Bearer' }),
    );
    const confidential = await provider.exchangeAuthorizationCode(
      baseFields({
        oauthGrant: 'authorizationCode',
        token: '',
      }),
      'code-confidential',
      { redirectUri: 'https://app.test/callback' },
    );
    expect(confidential.accessToken).toBe('confidential-code');
    expect(formOf(1)).toEqual({
      grant_type: 'authorization_code',
      code: 'code-confidential',
      client_id: 'client-id',
      redirect_uri: 'https://app.test/callback',
      client_secret: 'client-secret',
    });

    await expect(
      provider.exchangeAuthorizationCode(
        baseFields({ oauthGrant: 'authorizationCodePkce', token: '' }),
        'code-123',
      ),
    ).rejects.toThrow(/code verifier is missing/i);
    await expect(
      provider.exchangeAuthorizationCode(
        baseFields({ oauthGrant: 'clientCredentials', token: '' }),
        'code-123',
      ),
    ).rejects.toThrow(/does not exchange/i);
    await expect(
      provider.exchangeAuthorizationCode(
        baseFields({ oauthGrant: 'authorizationCode', token: '' }),
        '   ',
      ),
    ).rejects.toThrow(/authorization code is empty/i);
    await expect(
      provider.exchangeAuthorizationCode(
        baseFields({ oauthGrant: 'authorizationCode', token: '', oauthTokenUrl: '' }),
        'code-123',
      ),
    ).rejects.toThrow(/token URL is empty/i);
    await expect(
      provider.exchangeAuthorizationCode(
        baseFields({ oauthGrant: 'authorizationCode', token: '', oauthClientId: '' }),
        'code-123',
      ),
    ).rejects.toThrow(/client ID is empty/i);
  });

  it('builds implicit tokens and serializes/parses them for encrypted storage', async () => {
    const now = new Date('2026-03-01T00:00:00Z');
    const provider = new OAuth2TokenProvider({ clock: () => now });
    const auth = baseFields({
      oauthGrant: 'implicit',
      token: '',
      oauthHeaderPrefix: '',
    });
    const token = provider.createImplicitToken(auth, {
      accessToken: 'Bearer implicit-token',
      tokenType: 'Bearer',
      expiresIn: 120,
      scope: 'openid profile',
    });
    expect(token.accessToken).toBe('implicit-token');
    expect(token.headerValue).toBe('implicit-token');
    expect(token.tokenType).toBe('');
    expect(token.scope).toBe('openid profile');
    expect(token.expiresAt?.toISOString()).toBe('2026-03-01T00:02:00.000Z');
    expect((await provider.obtainToken(auth)).accessToken).toBe('implicit-token');
    expect(requestMock).not.toHaveBeenCalled();

    expect(oauth2TokenMetadata(token)).toEqual({
      oauthRefreshToken: null,
      oauthLastRefreshAt: '2026-03-01T00:00:00.000Z',
      oauthAccessTokenExpiresAt: '2026-03-01T00:02:00.000Z',
    });

    const serialized = serializeOAuth2Token(token);
    expect(serialized).not.toContain('refresh');
    const parsed = parseStoredOAuth2Token(serialized, auth);
    expect(parsed?.accessToken).toBe('implicit-token');
    expect(parsed?.headerValue).toBe('implicit-token');
    expect(parsed?.issuedAt.toISOString()).toBe('2026-03-01T00:00:00.000Z');
    expect(parsed?.expiresAt?.toISOString()).toBe('2026-03-01T00:02:00.000Z');
    expect(parsed?.scope).toBe('openid profile');

    // Parsing tolerates missing/corrupt values and defaults prefix from auth.
    expect(parseStoredOAuth2Token(null)).toBeNull();
    expect(parseStoredOAuth2Token('not-json')).toBeNull();
    expect(parseStoredOAuth2Token(JSON.stringify({ accessToken: 'x' }))).toBeNull();
    expect(
      parseStoredOAuth2Token(
        JSON.stringify({
          accessToken: 'stored',
          issuedAt: now.toISOString(),
          expiresAt: null,
        }),
        baseFields({ oauthHeaderPrefix: 'Token' }),
      )?.headerValue,
    ).toBe('Token stored');

    expect(() =>
      provider.createImplicitToken(auth, { accessToken: '   ' }),
    ).toThrow(/empty access token/i);
  });

  it('refreshes expired interactive tokens and reports expiry errors clearly', async () => {
    let now = new Date('2026-04-01T00:00:00Z');
    const provider = new OAuth2TokenProvider({
      clock: () => now,
      cacheSkewSeconds: 30,
    });
    const tokenUrl = 'https://auth.example.test/token';
    const auth = baseFields({
      oauthGrant: 'authorizationCodePkce',
      token: '',
      oauthClientSecret: '',
      oauthTokenUrl: tokenUrl,
      oauthRefreshToken: '',
    });
    provider.createImplicitToken(auth, { accessToken: 'old-token', expiresIn: 60 });
    expect((await provider.obtainToken(auth)).accessToken).toBe('old-token');
    expect(requestMock).not.toHaveBeenCalled();

    // Inside the skew window with a refresh token, proactively refresh.
    now = new Date('2026-04-01T00:00:40Z');
    requestMock.mockResolvedValueOnce(
      jsonResponse({
        access_token: 'fresh-token',
        refresh_token: 'refresh-rotated',
        expires_in: 3600,
        token_type: 'Bearer',
      }),
    );
    const refreshed = await provider.obtainToken({
      ...auth,
      oauthRefreshToken: 'refresh-1',
    });
    expect(refreshed.accessToken).toBe('fresh-token');
    expect(refreshed.refreshToken).toBe('refresh-rotated');
    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(formOf(0)).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-1',
      client_id: 'client-id',
      scope: 'read write',
    });
    // Cached after refresh.
    expect((await provider.obtainToken({ ...auth, oauthRefreshToken: 'refresh-1' })).accessToken).toBe(
      'fresh-token',
    );
    expect(requestMock).toHaveBeenCalledTimes(1);

    // Actually expired without refresh token gives a clear expiry error.
    let expiryNow = new Date('2026-04-01T00:00:00Z');
    const expiredProvider = new OAuth2TokenProvider({
      clock: () => expiryNow,
      cacheSkewSeconds: 30,
    });
    expiredProvider.createImplicitToken(auth, { accessToken: 'old-token', expiresIn: 60 });
    expiryNow = new Date('2026-04-01T00:01:00Z');
    now = expiryNow;
    await expect(expiredProvider.obtainToken(auth)).rejects.toThrow(
      /access token has expired/i,
    );

    // Expired token with a failing refresh reports both expiry and failure.
    requestMock.mockResolvedValueOnce({
      status: 400,
      headers: [],
      bodyBase64: Buffer.from('{"error":"invalid_grant"}').toString('base64'),
      error: '',
    });
    await expect(
      expiredProvider.obtainToken({ ...auth, oauthRefreshToken: 'bad-refresh' }),
    ).rejects.toThrow(/expired and refresh failed/i);

    // Refresh token alone (after reload) works without a cached access token.
    const reloadedProvider = new OAuth2TokenProvider({ clock: () => now });
    requestMock.mockResolvedValueOnce(
      jsonResponse({ access_token: 'reloaded-token', expires_in: 600 }),
    );
    const reloaded = await reloadedProvider.obtainToken({
      ...auth,
      oauthRefreshToken: 'refresh-reload',
    });
    expect(reloaded.accessToken).toBe('reloaded-token');
    expect(reloaded.refreshToken).toBe('refresh-reload');
  });

  it('runs interactive code/PKCE and implicit flows through loopback authorization', async () => {
    const authorizeLoopback = vi.fn();
    (window.htk as any).oauth = { authorizeLoopback };
    requestMock.mockResolvedValueOnce(
      jsonResponse({
        access_token: 'flow-token',
        refresh_token: 'flow-refresh',
        expires_in: 900,
        token_type: 'Bearer',
      }),
    );
    const auth = baseFields({
      oauthGrant: 'authorizationCodePkce',
      oauthAuthorizationUrl: 'https://provider.test/authorize',
      oauthCallbackUrl: '',
      oauthClientId: 'client-id',
      oauthClientSecret: '',
      oauthTokenUrl: 'https://auth.example.test/token',
      oauthState: 'state-fixed',
      oauthHeaderPrefix: 'Bearer',
      token: '',
    });
    authorizeLoopback.mockResolvedValueOnce({
      state: 'state-fixed',
      code: 'loopback-code',
      redirectUri: 'http://127.0.0.1:54321/callback',
    });
    const fixedNow = new Date('2026-05-01T00:00:00Z');
    const provider = new OAuth2TokenProvider({ clock: () => fixedNow });
    const result = await runOAuth2InteractiveFlow(auth, {
      provider,
      flowId: 'flow-1',
    });
    expect(authorizeLoopback).toHaveBeenCalledTimes(1);
    const params = authorizeLoopback.mock.calls[0][0];
    expect(params.flowId).toBe('flow-1');
    expect(params.responseType).toBe('code');
    expect(params.state).toBe('state-fixed');
    const authorizeUrl = new URL(params.authorizationUrl);
    expect(authorizeUrl.searchParams.get('state')).toBe('state-fixed');
    expect(authorizeUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorizeUrl.searchParams.get('code_challenge')).toBe(result.authorization.codeChallenge);
    expect(result.redirectUri).toBe('http://127.0.0.1:54321/callback');
    expect(result.token.accessToken).toBe('flow-token');
    expect(formOf(0)).toMatchObject({
      grant_type: 'authorization_code',
      code: 'loopback-code',
      redirect_uri: 'http://127.0.0.1:54321/callback',
      code_verifier: result.authorization.codeVerifier,
    });
    expect((await provider.obtainToken(auth)).accessToken).toBe('flow-token');

    // State mismatch in the loopback result fails before exchanging the code.
    requestMock.mockClear();
    authorizeLoopback.mockResolvedValueOnce({
      state: 'tampered',
      code: 'loopback-code',
      redirectUri: 'http://127.0.0.1:54321/callback',
    });
    await expect(runOAuth2InteractiveFlow(auth, { provider })).rejects.toThrow(
      /state mismatch/i,
    );
    expect(requestMock).not.toHaveBeenCalled();

    // Implicit flow stores the callback token directly without a token request.
    authorizeLoopback.mockResolvedValueOnce({
      state: 'state-fixed',
      accessToken: 'implicit-loopback',
      tokenType: 'Bearer',
      expiresIn: 600,
      scope: 'read',
      redirectUri: 'http://127.0.0.1:54321/callback',
    });
    const implicitAuth = baseFields({
      oauthGrant: 'implicit',
      oauthAuthorizationUrl: 'https://provider.test/authorize',
      oauthState: 'state-fixed',
      token: '',
    });
    const implicit = await runOAuth2InteractiveFlow(implicitAuth, { provider });
    expect(implicit.token.accessToken).toBe('implicit-loopback');
    expect(implicit.token.expiresAt?.toISOString()).toBe('2026-05-01T00:10:00.000Z');
    expect(authorizeLoopback.mock.calls.at(-1)?.[0].responseType).toBe('token');
    expect(requestMock).not.toHaveBeenCalled();

    // Cancellation/errors reject with the main-process message.
    authorizeLoopback.mockRejectedValueOnce(new Error('Authorization cancelled.'));
    await expect(runOAuth2InteractiveFlow(auth, { provider })).rejects.toThrow(
      /cancelled/i,
    );
    authorizeLoopback.mockResolvedValueOnce({
      state: 'state-fixed',
      redirectUri: 'http://127.0.0.1:54321/callback',
    });
    await expect(runOAuth2InteractiveFlow(auth, { provider })).rejects.toThrow(
      /authorization code/i,
    );

    // Without the Electron bridge, interactive authorization reports a clear error.
    vi.stubGlobal('window', { htk: { http: { request: requestMock } } });
    await expect(runOAuth2InteractiveFlow(auth, { provider })).rejects.toThrow(
      /desktop app/i,
    );
    await expect(
      runOAuth2InteractiveFlow(baseFields({ oauthGrant: 'clientCredentials' }), { provider }),
    ).rejects.toThrow(/does not use interactive/i);
  });

  it('honors exact configured loopback and custom-scheme callback URLs', async () => {
    const authorizeLoopback = vi.fn();
    (window.htk as any).oauth = { authorizeLoopback };
    const provider = new OAuth2TokenProvider({
      clock: () => new Date('2026-05-01T00:00:00Z'),
    });

    const loopbackAuth = baseFields({
      oauthGrant: 'authorizationCodePkce',
      oauthAuthorizationUrl: 'https://provider.test/authorize',
      oauthCallbackUrl: 'http://localhost:8123/oauth/callback',
      oauthClientSecret: '',
      oauthState: 'state-loopback',
      token: '',
    });
    requestMock.mockResolvedValueOnce(
      jsonResponse({ access_token: 'loopback-token', token_type: 'Bearer' }),
    );
    authorizeLoopback.mockResolvedValueOnce({
      state: 'state-loopback',
      code: 'loopback-code',
      redirectUri: 'http://localhost:8123/oauth/callback',
    });
    const loopbackResult = await runOAuth2InteractiveFlow(loopbackAuth, {
      provider,
      flowId: 'flow-loopback',
    });
    const loopbackParams = authorizeLoopback.mock.calls[0][0];
    expect(loopbackParams.redirectUri).toBe('http://localhost:8123/oauth/callback');
    expect(
      new URL(loopbackParams.authorizationUrl).searchParams.get('redirect_uri'),
    ).toBe('http://localhost:8123/oauth/callback');
    expect(formOf(0)).toMatchObject({
      grant_type: 'authorization_code',
      code: 'loopback-code',
      redirect_uri: 'http://localhost:8123/oauth/callback',
    });
    expect(loopbackResult.redirectUri).toBe('http://localhost:8123/oauth/callback');

    requestMock.mockReset();
    requestMock.mockResolvedValueOnce(
      jsonResponse({ access_token: 'scheme-token', token_type: 'Bearer' }),
    );
    const schemeAuth = baseFields({
      oauthGrant: 'authorizationCode',
      oauthAuthorizationUrl: 'https://provider.test/authorize',
      oauthCallbackUrl: 'myapp://callback',
      oauthState: 'state-scheme',
      token: '',
    });
    authorizeLoopback.mockResolvedValueOnce({
      state: 'state-scheme',
      code: 'scheme-code',
      redirectUri: 'myapp://callback',
    });
    const schemeResult = await runOAuth2InteractiveFlow(schemeAuth, {
      provider,
      flowId: 'flow-scheme',
    });
    const schemeParams = authorizeLoopback.mock.calls[1][0];
    expect(schemeParams.redirectUri).toBe('myapp://callback');
    expect(
      new URL(schemeParams.authorizationUrl).searchParams.get('redirect_uri'),
    ).toBe('myapp://callback');
    expect(formOf(0)).toMatchObject({
      grant_type: 'authorization_code',
      code: 'scheme-code',
      redirect_uri: 'myapp://callback',
    });
    expect(schemeResult.redirectUri).toBe('myapp://callback');
  });

  it('supports manual callback completion and validates state for non-loopback redirects', async () => {
    const authorizeLoopback = vi.fn();
    (window.htk as any).oauth = { authorizeLoopback };
    requestMock.mockReset();
    const provider = new OAuth2TokenProvider({
      clock: () => new Date('2026-05-01T00:00:00Z'),
    });
    const auth = baseFields({
      oauthGrant: 'authorizationCodePkce',
      oauthAuthorizationUrl: 'https://provider.test/authorize',
      oauthCallbackUrl: 'https://app.test/callback',
      oauthClientSecret: '',
      oauthState: 'state-manual',
      token: '',
    });
    const openExternal = vi.fn().mockResolvedValue(undefined);
    const manualCallback = vi.fn().mockResolvedValue(
      'https://app.test/callback?code=manual-code&state=state-manual',
    );
    requestMock.mockResolvedValueOnce(
      jsonResponse({ access_token: 'manual-token', token_type: 'Bearer' }),
    );
    const result = await runOAuth2InteractiveFlow(auth, {
      provider,
      flowId: 'flow-manual',
      manualCallback,
      openExternal,
    });
    expect(authorizeLoopback).not.toHaveBeenCalled();
    expect(manualCallback).toHaveBeenCalledTimes(1);
    const context = manualCallback.mock.calls[0][0];
    expect(context.flowId).toBe('flow-manual');
    expect(context.responseType).toBe('code');
    expect(context.authorization.redirectUri).toBe('https://app.test/callback');
    expect(
      new URL(context.authorization.url).searchParams.get('redirect_uri'),
    ).toBe('https://app.test/callback');
    expect(openExternal).toHaveBeenCalledWith(context.authorization.url);
    expect(formOf(0)).toMatchObject({
      grant_type: 'authorization_code',
      code: 'manual-code',
      redirect_uri: 'https://app.test/callback',
      code_verifier: result.authorization.codeVerifier,
    });
    expect(result.token.accessToken).toBe('manual-token');
    expect(result.redirectUri).toBe('https://app.test/callback');

    // A bare code is rejected when a non-empty state is configured because
    // the CSRF state cannot be checked.
    requestMock.mockReset();
    manualCallback.mockResolvedValueOnce('bare-manual-code');
    await expect(
      runOAuth2InteractiveFlow(auth, { provider, manualCallback, openExternal }),
    ).rejects.toThrow(/full redirected callback URL|state/i);
    expect(requestMock).not.toHaveBeenCalled();

    // Explicit user confirmation bound to the pending flow/state/code allows
    // the bare-code fallback once; the transaction is then consumed.
    requestMock.mockResolvedValueOnce(
      jsonResponse({ access_token: 'bare-code-token', token_type: 'Bearer' }),
    );
    manualCallback.mockResolvedValueOnce({
      input: 'bare-manual-code',
      bareCodeConfirmation: {
        flowId: 'flow-bare',
        state: 'state-manual',
        code: 'bare-manual-code',
      },
    });
    const bareResult = await runOAuth2InteractiveFlow(auth, {
      provider,
      flowId: 'flow-bare',
      manualCallback,
      openExternal,
    });
    expect(bareResult.token.accessToken).toBe('bare-code-token');
    expect(formOf(0)).toMatchObject({
      code: 'bare-manual-code',
      redirect_uri: 'https://app.test/callback',
    });
    expect(requestMock).toHaveBeenCalledTimes(1);

    // A confirmation for another flow/state does not authorize the bare code.
    requestMock.mockReset();
    manualCallback.mockResolvedValueOnce({
      input: 'bare-manual-code',
      bareCodeConfirmation: {
        flowId: 'flow-other',
        state: 'state-manual',
        code: 'bare-manual-code',
      },
    });
    await expect(
      runOAuth2InteractiveFlow(auth, {
        provider,
        flowId: 'flow-bare-2',
        manualCallback,
        openExternal,
      }),
    ).rejects.toThrow(/confirmation does not match/i);
    expect(requestMock).not.toHaveBeenCalled();

    requestMock.mockReset();
    manualCallback.mockResolvedValueOnce(
      'https://app.test/callback?code=bad&state=wrong',
    );
    await expect(
      runOAuth2InteractiveFlow(auth, { provider, manualCallback, openExternal }),
    ).rejects.toThrow(/state mismatch/i);
    expect(requestMock).not.toHaveBeenCalled();

    manualCallback.mockResolvedValueOnce(
      'https://app.test/callback?error=access_denied&error_description=User%20denied&state=state-manual',
    );
    await expect(
      runOAuth2InteractiveFlow(auth, { provider, manualCallback, openExternal }),
    ).rejects.toThrow(/Authorization failed: access_denied \(User denied\)/);
    expect(requestMock).not.toHaveBeenCalled();

    manualCallback.mockResolvedValueOnce(null);
    await expect(
      runOAuth2InteractiveFlow(auth, { provider, manualCallback, openExternal }),
    ).rejects.toThrow(/cancelled/i);

    await expect(runOAuth2InteractiveFlow(auth, { provider })).rejects.toThrow(
      /manual completion/i,
    );

    await expect(
      runOAuth2InteractiveFlow(auth, {
        provider,
        timeoutMs: 40,
        manualCallback: () => new Promise<string>(() => undefined),
      }),
    ).rejects.toThrow(/timed out/i);

    const implicitAuth = baseFields({
      oauthGrant: 'implicit',
      oauthAuthorizationUrl: 'https://provider.test/authorize',
      oauthCallbackUrl: 'https://app.test/callback',
      oauthState: 'state-implicit',
      token: '',
    });
    const implicit = await runOAuth2InteractiveFlow(implicitAuth, {
      provider,
      manualCallback: async () =>
        '#access_token=manual-implicit&token_type=Bearer&expires_in=600&state=state-implicit',
    });
    expect(implicit.token.accessToken).toBe('manual-implicit');
    expect(implicit.redirectUri).toBe('https://app.test/callback');
    expect(requestMock).not.toHaveBeenCalled();
  });

  it('parses manual callback query and fragment forms and rejects unconfirmed bare codes', () => {
    const options = {
      expectedState: 'state-1',
      responseType: 'code' as const,
      redirectUri: 'https://app.test/cb',
      flowId: 'flow-1',
    };
    expect(
      parseOAuth2ManualCallback('?code=abc&state=state-1', options),
    ).toEqual({
      code: 'abc',
      state: 'state-1',
      redirectUri: 'https://app.test/cb',
    });
    expect(
      parseOAuth2ManualCallback('code=abc&state=state-1', options),
    ).toEqual({
      code: 'abc',
      state: 'state-1',
      redirectUri: 'https://app.test/cb',
    });
    expect(() => parseOAuth2ManualCallback('bare-code', options)).toThrow(
      /full redirected callback URL/i,
    );
    expect(() => parseOAuth2ManualCallback('bare-code', options)).toThrow(
      /Paste code without state/,
    );
    expect(isBareOAuth2CodeInput('bare-code')).toBe(true);
    expect(isBareOAuth2CodeInput('https://app.test/cb?code=abc&state=state-1')).toBe(false);
    expect(isBareOAuth2CodeInput('?code=abc&state=state-1')).toBe(false);
    expect(isBareOAuth2CodeInput('#access_token=tok&state=state-1')).toBe(false);

    // Explicit confirmation is bound to flow id, displayed state and code.
    const confirmation = {
      flowId: 'flow-1',
      state: 'state-1',
      code: 'bare-code',
    };
    expect(
      parseOAuth2ManualCallback('bare-code', {
        ...options,
        bareCodeConfirmation: confirmation,
      }),
    ).toEqual({
      code: 'bare-code',
      state: 'state-1',
      redirectUri: 'https://app.test/cb',
    });
    expect(() =>
      parseOAuth2ManualCallback('bare-code', {
        ...options,
        bareCodeConfirmation: { ...confirmation, flowId: 'flow-stale' },
      }),
    ).toThrow(/pending authorization transaction/i);
    expect(() =>
      parseOAuth2ManualCallback('bare-code', {
        ...options,
        bareCodeConfirmation: { ...confirmation, state: 'state-other' },
      }),
    ).toThrow(/displayed OAuth state/i);
    expect(() =>
      parseOAuth2ManualCallback('different-code', {
        ...options,
        bareCodeConfirmation: confirmation,
      }),
    ).toThrow(/code changed/i);
    expect(() =>
      parseOAuth2ManualCallback('bare-code', {
        ...options,
        flowId: undefined,
        bareCodeConfirmation: confirmation,
      }),
    ).toThrow(/pending authorization transaction/i);

    // Without a configured state, a bare code is accepted and preserves state-free behavior.
    expect(
      parseOAuth2ManualCallback('bare-code', {
        ...options,
        expectedState: '',
        flowId: undefined,
      }),
    ).toEqual({
      code: 'bare-code',
      state: '',
      redirectUri: 'https://app.test/cb',
    });
    expect(
      parseOAuth2ManualCallback('https://app.test/cb?code=abc', {
        ...options,
        expectedState: '',
      }),
    ).toEqual({
      code: 'abc',
      state: '',
      redirectUri: 'https://app.test/cb',
    });

    expect(() => parseOAuth2ManualCallback('?code=abc', options)).toThrow(
      /missing the state/i,
    );
    expect(() =>
      parseOAuth2ManualCallback(
        'https://app.test/cb?code=abc&state=wrong',
        options,
      ),
    ).toThrow(/state mismatch/i);
    expect(
      parseOAuth2ManualCallback('#access_token=tok&state=state-1&expires_in=60', {
        ...options,
        responseType: 'token',
      }),
    ).toMatchObject({ accessToken: 'tok', expiresIn: 60, state: 'state-1' });
  });

  it('expires and consumes pending manual transactions once with no state leak', () => {
    let now = 10_000;
    const make = (flowId: string, expectedState = 'state-a') =>
      new OAuth2ManualPendingTransaction({
        flowId,
        expectedState,
        redirectUri: 'https://app.test/callback',
        responseType: 'code',
        timeoutMs: 1000,
        now: () => now,
      });

    const transaction = make('flow-a');
    expect(transaction.pending).toBe(true);
    const result = transaction.consume(
      'https://app.test/callback?code=abc&state=state-a',
    );
    expect(result.code).toBe('abc');
    expect(transaction.status).toBe('consumed');
    expect(() => transaction.consume('https://app.test/callback?code=abc&state=state-a')).toThrow(
      /already been completed/i,
    );
    // A new request/transaction cannot reuse the previous state confirmation.
    const next = make('flow-b', 'state-b');
    expect(() =>
      next.consume('bare-code', {
        bareCodeConfirmation: {
          flowId: 'flow-a',
          state: 'state-a',
          code: 'bare-code',
        },
      }),
    ).toThrow(/confirmation does not match/i);
    expect(next.pending).toBe(false);

    const expiring = make('flow-c');
    now += 1000;
    expect(expiring.status).toBe('expired');
    expect(expiring.pending).toBe(false);
    expect(() => expiring.consume('https://app.test/callback?code=abc&state=state-a')).toThrow(
      /timed out/i,
    );
    expect(() =>
      expiring.consume('bare-code', {
        bareCodeConfirmation: { flowId: 'flow-c', state: 'state-a', code: 'bare-code' },
      }),
    ).toThrow(/timed out/i);

    const cancelled = make('flow-d');
    cancelled.cancel();
    expect(cancelled.status).toBe('cancelled');
    expect(() => cancelled.consume('bare-code')).toThrow(/cancelled/i);
  });

  it('exposes manual callback UI copy for full-URL and explicit bare-code fallback', () => {
    expect(OAUTH2_MANUAL_CALLBACK_COPY.title).toBe('Manual callback');
    expect(OAUTH2_MANUAL_CALLBACK_COPY.instructions).toMatch(/full redirected URL/i);
    expect(OAUTH2_MANUAL_CALLBACK_COPY.instructions).toMatch(/state/i);
    expect(OAUTH2_MANUAL_CALLBACK_COPY.copyFullUrlHint).toMatch(/address bar/i);
    expect(OAUTH2_MANUAL_CALLBACK_COPY.bareCodeTitle).toMatch(/only shows/i);
    expect(OAUTH2_MANUAL_CALLBACK_COPY.bareCodeWarning).toMatch(/cannot be verified/i);
    expect(OAUTH2_MANUAL_CALLBACK_COPY.bareCodeCheckbox).toBe('Paste code without state');
    expect(OAUTH2_MANUAL_CALLBACK_COPY.bareCodeSubmit).toBe('Paste code without state');
    expect(OAUTH2_MANUAL_CALLBACK_COPY.bareCodeBindState('state-xyz')).toContain('state-xyz');
    expect(OAUTH2_MANUAL_CALLBACK_COPY.bareCodeStateLabel).toBe('Expected OAuth state');
  });

  it('validates state and formats token expiry status', () => {
    expect(() => assertOAuth2State('state-1', 'state-1')).not.toThrow();
    expect(() => assertOAuth2State('', 'state-1')).toThrow(/state is empty/i);
    expect(() => assertOAuth2State('state-1', null)).toThrow(/missing the state/i);
    expect(() => assertOAuth2State('state-1', 'state-2')).toThrow(/state mismatch/i);

    const now = new Date('2026-06-01T12:00:00Z');
    expect(oauth2TokenExpiryStatus(null, now)).toMatchObject({
      state: 'none',
      label: '',
    });
    expect(oauth2TokenExpiryStatus('not-a-date', now).state).toBe('none');
    expect(
      oauth2TokenExpiryStatus(new Date('2026-06-01T12:30:00Z'), now),
    ).toMatchObject({ state: 'active', label: 'Expires in 30m' });
    expect(
      oauth2TokenExpiryStatus('2026-06-01T11:55:00Z', now),
    ).toMatchObject({ state: 'expired', label: 'Expired 5m ago' });
    expect(
      oauth2TokenExpiryStatus('2026-06-02T14:00:00Z', now).label,
    ).toBe('Expires in 1d 2h');
    expect(oauth2TokenExpiryStatus('2026-06-01T12:00:20Z', now).label).toBe(
      'Expires in 20s',
    );

    expect(
      formatOAuthError(
        new Error("Error invoking remote method 'oauth:authorizeLoopback': Error: Authorization cancelled."),
      ),
    ).toBe('Authorization cancelled.');
    expect(formatOAuthError('OAuth2Exception: bad state')).toBe('bad state');
  });
});
