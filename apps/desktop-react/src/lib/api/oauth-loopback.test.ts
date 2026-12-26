import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { analyzeOAuthCallbackUrl } from '../../../shared/oauth-callback';
import {
  beginOAuthLoopback,
  OAuthDeepLinkDispatcher,
  OAuthLoopbackError,
  runOAuthCustomSchemeFlow,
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

async function freePort(host = '127.0.0.1'): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Could not allocate a test port.'));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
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

  it('binds and uses the exact configured loopback callback URL and port', async () => {
    const port = await freePort();
    const redirectUri = `http://127.0.0.1:${port}/oauth/cb`;
    const session = await begin({ redirectUri });
    expect(session.redirectUri).toBe(redirectUri);
    expect(new URL(session.redirectUri).port).toBe(String(port));
    expect(new URL(session.authorizationUrl).searchParams.get('redirect_uri')).toBe(
      redirectUri,
    );
    const response = await fetch(`${redirectUri}?code=exact-code&state=state-1`);
    expect(response.status).toBe(200);
    await expect(session.result).resolves.toEqual({
      code: 'exact-code',
      state: 'state-1',
      redirectUri,
    });
    await expect(fetch(redirectUri)).rejects.toThrow();
  });

  it('supports localhost callback URLs with a user-specified port and path', async () => {
    const port = await freePort();
    const redirectUri = `http://localhost:${port}/custom/callback`;
    const session = await begin({ redirectUri });
    expect(session.redirectUri).toBe(redirectUri);
    expect(new URL(session.authorizationUrl).searchParams.get('redirect_uri')).toBe(
      redirectUri,
    );
    const response = await fetch(`${redirectUri}?code=localhost-code&state=state-1`);
    expect(response.status).toBe(200);
    await expect(session.result).resolves.toMatchObject({
      code: 'localhost-code',
      redirectUri,
    });
  });

  it('reports a clear error when the configured loopback port is unavailable', async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', () => resolve());
    });
    const address = blocker.address();
    if (!address || typeof address === 'string') {
      blocker.close();
      throw new Error('Could not allocate a blocking test port.');
    }
    const redirectUri = `http://127.0.0.1:${address.port}/callback`;
    try {
      const error = await begin({ redirectUri }).then(
        () => null,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(OAuthLoopbackError);
      expect(error).toMatchObject({
        code: 'redirect_uri_unavailable',
        name: 'OAuthLoopbackError',
      });
      expect((error as Error).message).toContain(redirectUri);
      expect((error as Error).message).toMatch(/port/i);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it('classifies loopback, custom-scheme and manual callbacks', () => {
    expect(analyzeOAuthCallbackUrl('')).toMatchObject({ kind: 'default-loopback' });
    expect(analyzeOAuthCallbackUrl('http://localhost:8080/cb')).toMatchObject({
      kind: 'loopback',
      hostname: 'localhost',
      port: 8080,
      path: '/cb',
    });
    expect(analyzeOAuthCallbackUrl('http://[::1]:9000/cb')).toMatchObject({
      kind: 'loopback',
      hostname: '[::1]',
      port: 9000,
      path: '/cb',
    });
    expect(analyzeOAuthCallbackUrl('myapp://callback')).toMatchObject({
      kind: 'custom-scheme',
      scheme: 'myapp',
      redirectUri: 'myapp://callback',
    });
    expect(analyzeOAuthCallbackUrl('https://app.test/callback')).toMatchObject({
      kind: 'manual',
    });
    expect(analyzeOAuthCallbackUrl('https://localhost:8443/callback')).toMatchObject({
      kind: 'manual',
    });
    expect(analyzeOAuthCallbackUrl('not a url')).toMatchObject({ kind: 'invalid' });
    expect(analyzeOAuthCallbackUrl('http://localhost:8080/cb?x=1')).toMatchObject({
      kind: 'invalid',
    });
  });

  it('rejects unsupported callback URLs passed directly to the loopback server', async () => {
    await expect(
      begin({ redirectUri: 'https://app.test/callback' }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(
      begin({ redirectUri: 'myapp://callback' }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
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

describe('Electron OAuth custom-scheme deep-link flow', () => {
  it('registers the protocol and resolves matching deep links in the dispatcher', async () => {
    const registerProtocol = vi.fn();
    const unregisterProtocol = vi.fn();
    const dispatcher = new OAuthDeepLinkDispatcher({
      registerProtocol,
      unregisterProtocol,
    });
    const session = await dispatcher.begin('flow-custom', {
      authorizationUrl: 'https://provider.test/authorize?client_id=cid',
      expectedState: 'state-custom',
      redirectUri: 'myapp://callback',
      responseType: 'code',
      timeoutMs: 5000,
    });
    expect(registerProtocol).toHaveBeenCalledWith('myapp');
    expect(session.redirectUri).toBe('myapp://callback');
    const authorizationUrl = new URL(session.authorizationUrl);
    expect(authorizationUrl.searchParams.get('redirect_uri')).toBe('myapp://callback');
    expect(authorizationUrl.searchParams.get('state')).toBe('state-custom');

    expect(dispatcher.handleUrl('myapp://other?code=x&state=state-custom')).toBe(false);
    expect(dispatcher.handleUrl('not a url')).toBe(false);
    expect(
      dispatcher.handleUrl(
        'myapp://user:pass@callback?code=x&state=state-custom',
      ),
    ).toBe(false);
    expect(
      dispatcher.handleUrl('myapp://callback?code=deep-code&state=state-custom'),
    ).toBe(true);
    await expect(session.result).resolves.toEqual({
      code: 'deep-code',
      state: 'state-custom',
      redirectUri: 'myapp://callback',
    });
    await Promise.resolve();
    expect(unregisterProtocol).toHaveBeenCalledWith('myapp');
  });

  it('validates state, provider errors, implicit fragments, timeouts and cancellation', async () => {
    const unregisterProtocol = vi.fn();
    const dispatcher = new OAuthDeepLinkDispatcher({ unregisterProtocol });

    const wrongState = await dispatcher.begin('flow-state', {
      authorizationUrl: 'https://provider.test/authorize',
      expectedState: 'expected-state',
      redirectUri: 'myapp://callback',
      timeoutMs: 5000,
    });
    void wrongState.result.catch(() => undefined);
    expect(dispatcher.handleUrl('myapp://callback?code=1&state=wrong')).toBe(true);
    await expect(wrongState.result).rejects.toMatchObject({ code: 'state_mismatch' });

    const providerError = await dispatcher.begin('flow-provider', {
      authorizationUrl: 'https://provider.test/authorize',
      expectedState: 'expected-state',
      redirectUri: 'myapp://callback',
      timeoutMs: 5000,
    });
    void providerError.result.catch(() => undefined);
    expect(
      dispatcher.handleUrl(
        'myapp://callback?error=access_denied&error_description=User%20denied&state=expected-state',
      ),
    ).toBe(true);
    await expect(providerError.result).rejects.toThrow(
      /Authorization failed: access_denied \(User denied\)/,
    );

    const implicit = await dispatcher.begin('flow-implicit', {
      authorizationUrl: 'https://provider.test/authorize',
      expectedState: 'state-implicit',
      redirectUri: 'myapp://callback',
      responseType: 'token',
      timeoutMs: 5000,
    });
    expect(
      dispatcher.handleUrl(
        'myapp://callback#access_token=implicit-token&token_type=Bearer&expires_in=300&scope=openid&state=state-implicit',
      ),
    ).toBe(true);
    await expect(implicit.result).resolves.toMatchObject({
      accessToken: 'implicit-token',
      tokenType: 'Bearer',
      expiresIn: 300,
      scope: 'openid',
      state: 'state-implicit',
      redirectUri: 'myapp://callback',
    });

    const timeout = await dispatcher.begin('flow-timeout', {
      authorizationUrl: 'https://provider.test/authorize',
      expectedState: 'expected-state',
      redirectUri: 'myapp://timeout',
      timeoutMs: 40,
    });
    void timeout.result.catch(() => undefined);
    await expect(timeout.result).rejects.toMatchObject({ code: 'timeout' });
    await expect(timeout.result).rejects.toThrow(/timed out/i);

    const cancelled = await dispatcher.begin('flow-cancel', {
      authorizationUrl: 'https://provider.test/authorize',
      expectedState: 'expected-state',
      redirectUri: 'myapp://cancel',
      timeoutMs: 5000,
    });
    void cancelled.result.catch(() => undefined);
    expect(dispatcher.cancel('flow-cancel', 'User cancelled.')).toBe(true);
    await expect(cancelled.result).rejects.toMatchObject({
      code: 'cancelled',
      message: 'User cancelled.',
    });
    await Promise.resolve();
    expect(unregisterProtocol).toHaveBeenCalledWith('myapp');
  });

  it('reports protocol registration failures and duplicate flow ids clearly', async () => {
    const dispatcher = new OAuthDeepLinkDispatcher({
      registerProtocol: () => false,
    });
    await expect(
      dispatcher.begin('flow-fail', {
        authorizationUrl: 'https://provider.test/authorize',
        expectedState: 'state-1',
        redirectUri: 'myapp://callback',
        timeoutMs: 5000,
      }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(
      dispatcher.begin('flow-fail', {
        authorizationUrl: 'https://provider.test/authorize',
        expectedState: 'state-1',
        redirectUri: 'myapp://callback',
        timeoutMs: 5000,
      }),
    ).rejects.toThrow(/Could not register custom OAuth callback scheme "myapp"/i);

    const working = new OAuthDeepLinkDispatcher();
    const session = await working.begin('flow-1', {
      authorizationUrl: 'https://provider.test/authorize',
      expectedState: 'state-1',
      redirectUri: 'myapp://callback',
      timeoutMs: 5000,
    });
    void session.result.catch(() => undefined);
    await expect(
      working.begin('flow-1', {
        authorizationUrl: 'https://provider.test/authorize',
        expectedState: 'state-1',
        redirectUri: 'myapp://callback',
        timeoutMs: 5000,
      }),
    ).rejects.toThrow(/already running/i);
    working.cancel('flow-1');
    await expect(session.result).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('runs custom-scheme orchestration and cleans up when the browser cannot open', async () => {
    const dispatcher = new OAuthDeepLinkDispatcher();
    const closed = vi.fn();
    let openedUrl = '';
    const result = await runOAuthCustomSchemeFlow({
      dispatcher,
      flowId: 'flow-run',
      authorizationUrl: 'https://provider.test/authorize',
      expectedState: 'state-run',
      redirectUri: 'myapp://run/callback',
      timeoutMs: 5000,
      openExternal: async (url: string) => {
        openedUrl = url;
        const parsed = new URL(url);
        const redirectUri = parsed.searchParams.get('redirect_uri')!;
        const state = parsed.searchParams.get('state')!;
        expect(redirectUri).toBe('myapp://run/callback');
        expect(dispatcher.handleUrl(`${redirectUri}?code=run-code&state=${state}`)).toBe(true);
      },
      onSessionClosed: closed,
    });
    expect(result).toEqual({
      code: 'run-code',
      state: 'state-run',
      redirectUri: 'myapp://run/callback',
    });
    expect(openedUrl).toContain('redirect_uri=myapp%3A%2F%2Frun%2Fcallback');
    expect(closed).toHaveBeenCalledTimes(1);

    const closedOnFailure = vi.fn();
    await expect(
      runOAuthCustomSchemeFlow({
        dispatcher,
        flowId: 'flow-run-fail',
        authorizationUrl: 'https://provider.test/authorize',
        expectedState: 'state-run',
        redirectUri: 'myapp://run/callback',
        timeoutMs: 5000,
        openExternal: async () => {
          throw new Error('no browser available');
        },
        onSessionClosed: closedOnFailure,
      }),
    ).rejects.toThrow(/Could not open the system browser.*no browser available/);
    expect(closedOnFailure).toHaveBeenCalledTimes(1);
  });
});
