import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  beginOAuthLoopback,
  OAuthLoopbackError,
  runOAuthLoopbackFlow,
} from '../../../electron/oauth-loopback';

const sessions: { close: () => void }[] = [];

afterEach(() => {
  for (const session of sessions.splice(0)) {
    try {
      session.close();
    } catch {
      // Already closed.
    }
  }
});

async function begin(
  options: Partial<Parameters<typeof beginOAuthLoopback>[0]> = {},
) {
  const session = await beginOAuthLoopback({
    authorizationUrl: 'https://provider.test/authorize?client_id=cid&prompt=consent',
    expectedState: 'state-1',
    responseType: 'code',
    timeoutMs: 5000,
    ...options,
  });
  sessions.push(session);
  // Mark the result as observed; tests still await/assert its rejection.
  void session.result.catch(() => undefined);
  return session;
}

describe('Electron OAuth loopback callback server', () => {
  it('starts on a free localhost port and resolves an authorization code', async () => {
    const session = await begin();
    const redirect = new URL(session.redirectUri);
    expect(redirect.protocol).toBe('http:');
    expect(redirect.hostname).toBe('127.0.0.1');
    expect(Number(redirect.port)).toBeGreaterThan(0);
    expect(redirect.pathname).toBe('/callback');

    const authorize = new URL(session.authorizationUrl);
    expect(authorize.origin + authorize.pathname).toBe('https://provider.test/authorize');
    expect(authorize.searchParams.get('client_id')).toBe('cid');
    expect(authorize.searchParams.get('prompt')).toBe('consent');
    expect(authorize.searchParams.get('redirect_uri')).toBe(session.redirectUri);
    expect(authorize.searchParams.get('state')).toBe('state-1');
    expect(authorize.searchParams.get('response_type')).toBe('code');

    const response = await fetch(
      `${session.redirectUri}?code=code-123&state=state-1`,
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toMatch(/Authorization complete/i);
    const result = await session.result;
    expect(result).toEqual({
      code: 'code-123',
      state: 'state-1',
      redirectUri: session.redirectUri,
    });
    // The callback server is closed after resolving.
    await expect(fetch(session.redirectUri)).rejects.toThrow();
  });

  it('rejects callbacks with a missing or mismatched state and cleans up', async () => {
    const session = await begin({ expectedState: 'expected-state' });
    const response = await fetch(
      `${session.redirectUri}?code=code-123&state=wrong-state`,
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toMatch(/state/i);
    await expect(session.result).rejects.toMatchObject({
      name: 'OAuthLoopbackError',
      code: 'state_mismatch',
    });
    await expect(fetch(session.redirectUri)).rejects.toThrow();

    const missing = await begin();
    const missingResponse = await fetch(`${missing.redirectUri}?code=code-123`);
    expect(missingResponse.status).toBe(400);
    await expect(missing.result).rejects.toMatchObject({ code: 'state_mismatch' });
  });

  it('surfaces provider errors with their description', async () => {
    const session = await begin();
    const response = await fetch(
      `${session.redirectUri}?error=access_denied&error_description=User%20denied&state=state-1`,
    );
    expect(response.status).toBe(400);
    await expect(session.result).rejects.toThrow(
      /Authorization failed: access_denied \(User denied\)/,
    );
  });

  it('rejects callbacks without a code for authorization-code flows', async () => {
    const session = await begin();
    const response = await fetch(`${session.redirectUri}?state=state-1`);
    expect(response.status).toBe(400);
    expect(await response.text()).toMatch(/authorization code/i);
    await expect(session.result).rejects.toMatchObject({ code: 'callback_error' });
  });

  it('times out pending flows and closes the server', async () => {
    const session = await begin({ timeoutMs: 40 });
    await expect(session.result).rejects.toMatchObject({
      name: 'OAuthLoopbackError',
      code: 'timeout',
    });
    await expect(session.result).rejects.toThrow(/timed out/i);
    await expect(fetch(session.redirectUri)).rejects.toThrow();
  });

  it('cancels pending flows and closes the server', async () => {
    const session = await begin();
    session.cancel('User cancelled.');
    await expect(session.result).rejects.toMatchObject({
      code: 'cancelled',
      message: 'User cancelled.',
    });
    await expect(fetch(session.redirectUri)).rejects.toThrow();
    // Cancelling again is a no-op.
    session.cancel();
    session.close();
  });

  it('resolves implicit tokens via query or fragment bridge POST', async () => {
    const querySession = await begin({ responseType: 'token' });
    const queryResponse = await fetch(
      `${querySession.redirectUri}?access_token=implicit-query&token_type=Bearer&expires_in=600&scope=read%20write&state=state-1`,
    );
    expect(queryResponse.status).toBe(200);
    expect(await querySession.result).toMatchObject({
      accessToken: 'implicit-query',
      tokenType: 'Bearer',
      expiresIn: 600,
      scope: 'read write',
      state: 'state-1',
    });

    const fragmentSession = await begin({
      responseType: 'token',
      callbackPath: '/oauth/callback',
    });
    expect(new URL(fragmentSession.redirectUri).pathname).toBe('/oauth/callback');
    const bridge = await fetch(fragmentSession.redirectUri);
    expect(bridge.status).toBe(200);
    const html = await bridge.text();
    expect(html).toContain('/oauth/callback/collect');
    expect(html).toContain('window.location.hash');
    const collect = await fetch(`${fragmentSession.redirectUri}/collect`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: 'access_token=implicit-fragment&token_type=Bearer&expires_in=300&scope=openid&state=state-1',
    });
    expect(collect.status).toBe(200);
    await expect(fragmentSession.result).resolves.toMatchObject({
      accessToken: 'implicit-fragment',
      tokenType: 'Bearer',
      expiresIn: 300,
      scope: 'openid',
      state: 'state-1',
    });
  });

  it('rejects fragment POSTs with the wrong state', async () => {
    const session = await begin({ responseType: 'token' });
    const collect = await fetch(`${session.redirectUri}/collect`, {
      method: 'POST',
      body: 'access_token=stolen&state=wrong',
    });
    expect(collect.status).toBe(400);
    await expect(session.result).rejects.toMatchObject({ code: 'state_mismatch' });
  });

  it('returns 404 for unknown paths and validates options', async () => {
    const session = await begin();
    const origin = new URL(session.redirectUri).origin;
    const notFound = await fetch(`${origin}/somewhere-else`);
    expect(notFound.status).toBe(404);
    session.cancel();
    await expect(session.result).rejects.toMatchObject({ code: 'cancelled' });

    await expect(
      begin({ callbackPath: 'relative/path' }),
    ).rejects.toMatchObject({ code: 'invalid_request', name: 'OAuthLoopbackError' });
    await expect(
      begin({ callbackPath: '/callback?x=1' }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(begin({ authorizationUrl: 'ftp://provider.test/authorize' })).rejects.toBeInstanceOf(
      OAuthLoopbackError,
    );
    await expect(begin({ expectedState: '' })).rejects.toBeInstanceOf(OAuthLoopbackError);
  });

  it('runs the main-process orchestration with openExternal and cleanup', async () => {
    const openExternal = vi.fn();
    const onSession = vi.fn();
    const onSessionClosed = vi.fn();
    let openedUrl = '';
    openExternal.mockImplementation(async (url: string) => {
      openedUrl = url;
      const parsed = new URL(url);
      const redirectUri = parsed.searchParams.get('redirect_uri')!;
      const state = parsed.searchParams.get('state')!;
      // Simulate the provider redirect from the system browser.
      const response = await fetch(`${redirectUri}?code=browser-code&state=${state}`);
      expect(response.status).toBe(200);
    });
    const result = await runOAuthLoopbackFlow({
      authorizationUrl: 'https://provider.test/authorize',
      expectedState: 'flow-state',
      responseType: 'code',
      timeoutMs: 5000,
      openExternal,
      onSession,
      onSessionClosed,
    });
    expect(result.code).toBe('browser-code');
    expect(result.state).toBe('flow-state');
    expect(openedUrl).toContain('redirect_uri=http%3A%2F%2F127.0.0.1%3A');
    expect(onSession).toHaveBeenCalledTimes(1);
    expect(onSessionClosed).toHaveBeenCalledTimes(1);
    const redirectUri = new URL(openedUrl).searchParams.get('redirect_uri')!;
    await expect(fetch(redirectUri)).rejects.toThrow();
  });

  it('cleans up when the system browser cannot be opened', async () => {
    let redirectUri = '';
    const closed = vi.fn();
    await expect(
      runOAuthLoopbackFlow({
        authorizationUrl: 'https://provider.test/authorize',
        expectedState: 'state-1',
        responseType: 'code',
        timeoutMs: 5000,
        openExternal: async (url: string) => {
          redirectUri = new URL(url).searchParams.get('redirect_uri')!;
          throw new Error('no browser available');
        },
        onSessionClosed: closed,
      }),
    ).rejects.toThrow(/Could not open the system browser.*no browser available/);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:/);
    await expect(fetch(redirectUri)).rejects.toThrow();
  });

  it('supports cancelling through a registered session handler', async () => {
    let cancelFn: (() => void) | null = null;
    const pending = runOAuthLoopbackFlow({
      authorizationUrl: 'https://provider.test/authorize',
      expectedState: 'state-1',
      responseType: 'code',
      timeoutMs: 5000,
      openExternal: async () => undefined,
      onSession: (session) => {
        cancelFn = () => session.cancel('Authorization cancelled.');
      },
      onSessionClosed: () => {
        cancelFn = null;
      },
    });
    void pending.catch(() => undefined);
    // Wait a tick for the loopback server to start and fire openExternal.
    for (let i = 0; i < 50 && !cancelFn; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(cancelFn).toBeTruthy();
    (cancelFn as unknown as () => void)();
    await expect(pending).rejects.toThrow(/cancelled/i);
    expect(cancelFn).toBeNull();
  });
});
