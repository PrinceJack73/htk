import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildOAuth2AuthorizationRequest,
  OAuth2Exception,
  OAuth2TokenProvider,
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
