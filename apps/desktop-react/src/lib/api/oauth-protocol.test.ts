import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  dispatchDeepLinkArgs,
  registerOAuthProtocol,
  resolveOAuthProtocolRegistration,
  unregisterOAuthProtocol,
} from '../../../electron/oauth-protocol';
import { OAuthDeepLinkDispatcher } from '../../../electron/oauth-loopback';

function mockProtocolClient() {
  return {
    setAsDefaultProtocolClient: vi.fn(() => true),
    removeAsDefaultProtocolClient: vi.fn(() => true),
  };
}

describe('Electron OAuth custom-scheme protocol registration helpers', () => {
  it('registers packaged builds with the scheme only', () => {
    const client = mockProtocolClient();
    const context = {
      isPackaged: true,
      defaultApp: false,
      execPath: '/Applications/HTK.app/Contents/MacOS/HTK',
      argv: ['/Applications/HTK.app/Contents/MacOS/HTK', '--flag'],
    };
    expect(resolveOAuthProtocolRegistration('htk-oauth', context)).toEqual({});
    expect(registerOAuthProtocol(client, 'htk-oauth', context)).toBe(true);
    expect(client.setAsDefaultProtocolClient).toHaveBeenCalledTimes(1);
    expect(client.setAsDefaultProtocolClient.mock.calls[0]).toEqual(['htk-oauth']);
  });

  it('registers development Electron builds with the Electron executable and app entry', () => {
    const client = mockProtocolClient();
    const context = {
      isPackaged: false,
      defaultApp: true,
      execPath: '/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
      argv: ['/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron', '.'],
    };
    const expectedEntry = path.resolve('.');
    expect(resolveOAuthProtocolRegistration('myapp', context)).toEqual({
      executablePath: context.execPath,
      args: [expectedEntry],
    });
    expect(registerOAuthProtocol(client, 'myapp', context)).toBe(true);
    expect(client.setAsDefaultProtocolClient).toHaveBeenCalledWith(
      'myapp',
      context.execPath,
      [expectedEntry],
    );
  });

  it('rejects invalid schemes and missing dev app entries clearly', () => {
    const context = {
      isPackaged: false,
      defaultApp: true,
      execPath: '/electron',
      argv: ['/electron'],
    };
    expect(() => resolveOAuthProtocolRegistration('bad scheme', context)).toThrow(
      /invalid custom OAuth callback scheme/i,
    );
    expect(() => resolveOAuthProtocolRegistration('myapp', context)).toThrow(
      /entry script is unknown/i,
    );
    expect(() =>
      resolveOAuthProtocolRegistration('myapp', {
        ...context,
        defaultApp: false,
      }),
    ).not.toThrow();
  });

  it('unregisters schemes on cleanup and tolerates failures', () => {
    const client = mockProtocolClient();
    expect(unregisterOAuthProtocol(client, 'myapp')).toBe(true);
    expect(client.removeAsDefaultProtocolClient).toHaveBeenCalledWith('myapp');

    client.removeAsDefaultProtocolClient.mockImplementation(() => {
      throw new Error('registry unavailable');
    });
    expect(() => unregisterOAuthProtocol(client, 'myapp')).not.toThrow();
    expect(unregisterOAuthProtocol(client, 'myapp')).toBe(false);
  });

  it('routes second-instance argv deep links and ignores flags/malformed args', () => {
    const handleUrl = vi.fn((url: string) => url.startsWith('myapp://callback'));
    const dispatcher = { handleUrl };
    expect(
      dispatchDeepLinkArgs(
        [
          '/Applications/HTK.app/Contents/MacOS/HTK',
          '--some-flag',
          '',
          'not-a-url',
          'myapp://other?code=x&state=s',
          'myapp://callback?code=c&state=s',
          'myapp://callback?code=duplicate&state=s',
        ],
        dispatcher,
      ),
    ).toBe('myapp://callback?code=c&state=s');
    expect(handleUrl).toHaveBeenCalledWith('myapp://other?code=x&state=s');
    expect(handleUrl).toHaveBeenCalledWith('myapp://callback?code=c&state=s');
    // Stops after the first handled deep link.
    expect(handleUrl).toHaveBeenCalledTimes(2);
    expect(dispatchDeepLinkArgs(undefined, dispatcher)).toBeNull();
  });
});

describe('OAuthDeepLinkDispatcher protocol lifecycle and routing', () => {
  it('routes callbacks to the matching pending flow when flows share a scheme', async () => {
    const registerProtocol = vi.fn();
    const unregisterProtocol = vi.fn();
    const dispatcher = new OAuthDeepLinkDispatcher({
      registerProtocol,
      unregisterProtocol,
    });
    const flowA = await dispatcher.begin('flow-a', {
      authorizationUrl: 'https://provider.test/authorize',
      expectedState: 'state-a',
      redirectUri: 'myapp://callback',
      timeoutMs: 5000,
    });
    void flowA.result.catch(() => undefined);
    const flowB = await dispatcher.begin('flow-b', {
      authorizationUrl: 'https://provider.test/authorize',
      expectedState: 'state-b',
      redirectUri: 'myapp://callback',
      timeoutMs: 5000,
    });
    void flowB.result.catch(() => undefined);
    expect(registerProtocol).toHaveBeenCalledTimes(1);

    expect(
      dispatcher.handleUrl('myapp://callback?code=code-b&state=state-b'),
    ).toBe(true);
    await expect(flowB.result).resolves.toMatchObject({
      code: 'code-b',
      state: 'state-b',
    });
    // Flow A is still pending until its own state arrives.
    expect(dispatcher.handleUrl('myapp://wrong-host?code=x&state=state-a')).toBe(false);
    expect(unregisterProtocol).not.toHaveBeenCalled();
    expect(
      dispatcher.handleUrl('myapp://callback?code=code-a&state=state-a'),
    ).toBe(true);
    await expect(flowA.result).resolves.toMatchObject({
      code: 'code-a',
      state: 'state-a',
    });
    await Promise.resolve();
    expect(unregisterProtocol).toHaveBeenCalledTimes(1);
    expect(unregisterProtocol).toHaveBeenCalledWith('myapp');

    // Duplicate deliveries after completion and malformed input are ignored.
    expect(
      dispatcher.handleUrl('myapp://callback?code=code-a&state=state-a'),
    ).toBe(false);
    expect(dispatcher.handleUrl('myapp://callback?code=x&state=state-b')).toBe(false);
    expect(dispatcher.handleUrl('not a url')).toBe(false);
    expect(dispatcher.handleUrl('myapp://user@callback?code=x&state=state-a')).toBe(false);
  });

  it('registers a shared scheme only once under concurrent begins and unregisters after the last', async () => {
    let releaseRegistration!: () => void;
    const registerProtocol = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseRegistration = resolve;
        }),
    );
    const unregisterProtocol = vi.fn();
    const dispatcher = new OAuthDeepLinkDispatcher({
      registerProtocol,
      unregisterProtocol,
    });
    const beginA = dispatcher.begin('flow-a', {
      authorizationUrl: 'https://provider.test/authorize',
      expectedState: 'state-a',
      redirectUri: 'myapp://callback',
      timeoutMs: 5000,
    });
    const beginB = dispatcher.begin('flow-b', {
      authorizationUrl: 'https://provider.test/authorize',
      expectedState: 'state-b',
      redirectUri: 'myapp://callback',
      timeoutMs: 5000,
    });
    await Promise.resolve();
    expect(registerProtocol).toHaveBeenCalledTimes(1);
    releaseRegistration();
    const [sessionA, sessionB] = await Promise.all([beginA, beginB]);
    void sessionA.result.catch(() => undefined);
    void sessionB.result.catch(() => undefined);

    dispatcher.dispose();
    await Promise.all([
      sessionA.result.catch(() => undefined),
      sessionB.result.catch(() => undefined),
    ]);
    await Promise.resolve();
    await Promise.resolve();
    expect(unregisterProtocol).toHaveBeenCalledTimes(1);
    expect(unregisterProtocol).toHaveBeenCalledWith('myapp');
  });

  it('does not unregister while a flow failed validation after registering', async () => {
    const registerProtocol = vi.fn();
    const unregisterProtocol = vi.fn();
    const dispatcher = new OAuthDeepLinkDispatcher({
      registerProtocol,
      unregisterProtocol,
    });
    await expect(
      dispatcher.begin('flow-invalid', {
        authorizationUrl: 'https://provider.test/authorize',
        expectedState: '',
        redirectUri: 'myapp://callback',
        timeoutMs: 5000,
      }),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(registerProtocol).toHaveBeenCalledTimes(1);
    expect(unregisterProtocol).toHaveBeenCalledTimes(1);
  });
});

describe('Packaged app OAuth custom-scheme configuration', () => {
  it('declares the built-in OAuth callback scheme in electron-builder protocols', () => {
    const packageJsonPath = path.resolve(import.meta.dirname, '../../../package.json');
    const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')) as {
      build?: { protocols?: Array<{ name?: string; schemes?: string[]; role?: string }> };
    };
    expect(Array.isArray(pkg.build?.protocols)).toBe(true);
    const oauthProtocol = pkg.build?.protocols?.find((entry) =>
      entry.schemes?.includes('htk-oauth'),
    );
    expect(oauthProtocol).toBeTruthy();
    expect(oauthProtocol?.role).toBe('Viewer');
    expect(oauthProtocol?.name).toMatch(/OAuth/i);
  });
});
