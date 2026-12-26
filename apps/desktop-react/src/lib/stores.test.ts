import { describe, expect, it } from 'vitest';
import {
  AiAssistSettingsStore,
  AppearanceStore,
  CookieJarStore,
  MemorySecrets,
  MemoryStorage,
  ProtoSchemaStore,
  TeamShareSettingsStore,
  activeJarCookies,
  aiAssistEndpoint,
  cookieHeaderValue,
  daemonSettingsToJson,
  defaultDaemonSettings,
  encodeDaemonSettings,
  jarCookiesFromRequestHeaders,
  jarCookiesFromResponseHeaders,
  jarCookieMatchesHost,
  normalizeTeamRelayUrl,
  parseAiAssistSettings,
  parseCookieExpiry,
  parseDaemonSettings,
  parseThemePreference,
  teamRelayUrlProblem,
  upsertJarCookies,
  validateAiAssistSettings,
  validateDaemonSettings,
  validateTeamShareSettings,
  withJarCookieHeader,
  type JarCookie,
} from './stores';

describe('appearance and desktop stores', () => {
  it('round-trips the theme in ui.json and parses tolerant values', async () => {
    const storage = new MemoryStorage();
    const store = new AppearanceStore(storage);
    expect(await store.load()).toBe('system');
    await store.save('light');
    expect(JSON.parse((await storage.read('ui.json'))!)).toEqual({ theme: 'light' });
    expect(await store.load()).toBe('light');
    expect(parseThemePreference('auto')).toBe('system');
    expect(parseThemePreference('DARK')).toBe('dark');
    expect(parseThemePreference('bogus')).toBe('system');
  });

  it('persists the primary accent color alongside the theme', async () => {
    const storage = new MemoryStorage();
    const store = new AppearanceStore(storage);
    await store.save('dark');
    await store.saveAccent('violet');
    expect(JSON.parse((await storage.read('ui.json'))!)).toEqual({
      theme: 'dark',
      accent: 'violet',
    });
    expect(await store.load()).toBe('dark');
    expect(await store.loadAccent()).toBe('violet');
    await store.save('light');
    expect(JSON.parse((await storage.read('ui.json'))!)).toEqual({
      theme: 'light',
      accent: 'violet',
    });
    expect(await store.loadAccent()).toBe('violet');
  });
});

describe('daemon settings', () => {
  it('parses JSON defaults and serialises h3 switches as on/off', () => {
    const parsed = parseDaemonSettings(
      JSON.stringify({
        max_sessions: '12',
        max_session_exchanges: 99,
        h3_listen: '127.0.0.1:9443',
        h3_svcb: 'off',
        h3_0rtt: 'on',
        h3_push: false,
        upstream_cas: ['/tmp/a.pem', '  ', '/tmp/b.pem'],
      }),
    )!;
    expect(parsed.maxSessions).toBe(12);
    expect(parsed.maxSessionExchanges).toBe(99);
    expect(parsed.h3Listen).toBe('127.0.0.1:9443');
    expect(parsed.h3Svcb).toBe(false);
    expect(parsed.h3ZeroRtt).toBe(true);
    expect(parsed.h3Push).toBe(false);
    expect(parsed.upstreamCas).toEqual(['/tmp/a.pem', '/tmp/b.pem']);
    expect(parseDaemonSettings('not json')).toBeNull();
    expect(parseDaemonSettings('')).toBeNull();
    const json = daemonSettingsToJson({ ...defaultDaemonSettings, h3Svcb: false });
    expect(json.h3_svcb).toBe('off');
    expect(json.h3_0rtt).toBe('on');
    const reparsed = parseDaemonSettings(encodeDaemonSettings(defaultDaemonSettings))!;
    expect(reparsed).toEqual(defaultDaemonSettings);
  });

  it('validates bounds and h3 listener syntax', () => {
    expect(validateDaemonSettings(defaultDaemonSettings)).toBeNull();
    expect(
      validateDaemonSettings({ ...defaultDaemonSettings, maxSessions: -1 }),
    ).toContain('Max sessions');
    expect(
      validateDaemonSettings({ ...defaultDaemonSettings, pauseTimeoutSecs: 0 }),
    ).toContain('Pause timeout');
    expect(
      validateDaemonSettings({ ...defaultDaemonSettings, h3Listen: 'off' }),
    ).toBeNull();
    expect(
      validateDaemonSettings({ ...defaultDaemonSettings, h3Listen: 'bad' }),
    ).toContain('HTTP/3 listener');
    expect(
      validateDaemonSettings({
        ...defaultDaemonSettings,
        upstreamCas: [''],
      }),
    ).toContain('Upstream CA');
  });
});

describe('team sharing and AI assist settings stores', () => {
  it('persists relay settings in team_share.json and token in secrets', async () => {
    const storage = new MemoryStorage();
    const secrets = new MemorySecrets();
    const store = new TeamShareSettingsStore(storage, secrets);
    await store.save({
      enabled: true,
      relayUrl: 'https://relay.example.com/',
      sharedNotesEnabled: false,
      workspaceKey: '',
    });
    expect(JSON.parse((await storage.read('team_share.json'))!)).toEqual({
      enabled: true,
      relay_url: 'https://relay.example.com',
      shared_notes_enabled: false,
      workspace_key: '',
    });
    expect(await store.load()).toEqual({
      enabled: true,
      relayUrl: 'https://relay.example.com',
      sharedNotesEnabled: false,
      workspaceKey: '',
    });
    expect(await store.writeToken('secret-token')).toBe(true);
    expect(await store.readToken()).toBe('secret-token');
    expect(await store.clearToken()).toBe(true);
    expect(await store.readToken()).toBeNull();
  });

  it('validates relay URLs', () => {
    expect(normalizeTeamRelayUrl('  https://relay.example.com/team/// ')).toBe(
      'https://relay.example.com/team',
    );
    expect(teamRelayUrlProblem('https://relay.example.com')).toBeNull();
    expect(teamRelayUrlProblem('ftp://relay.example.com')).toContain('http(s)');
    expect(teamRelayUrlProblem('https://user:pass@relay.example.com')).toContain(
      'credentials',
    );
    expect(teamRelayUrlProblem('https://relay.example.com?a=1')).toContain('query');
    expect(
      validateTeamShareSettings({
        enabled: true,
        relayUrl: '',
        sharedNotesEnabled: false,
        workspaceKey: '',
      }),
    ).toContain('Relay URL is required');
    expect(
      validateTeamShareSettings({
        enabled: false,
        relayUrl: '',
        sharedNotesEnabled: false,
        workspaceKey: '',
      }),
    ).toBeNull();
    expect(
      validateTeamShareSettings({
        enabled: false,
        relayUrl: 'https://relay.example.com',
        sharedNotesEnabled: true,
        workspaceKey: '',
      }),
    ).toContain('Workspace key');
    expect(
      validateTeamShareSettings({
        enabled: false,
        relayUrl: 'https://relay.example.com',
        sharedNotesEnabled: true,
        workspaceKey: 'team-a_1',
      }),
    ).toBeNull();
    expect(
      validateTeamShareSettings({
        enabled: false,
        relayUrl: 'https://relay.example.com',
        sharedNotesEnabled: true,
        workspaceKey: 'bad/key',
      }),
    ).toContain('Workspace key');
  });

  it('persists AI settings and validates enabled config', async () => {
    const storage = new MemoryStorage();
    const secrets = new MemorySecrets();
    const store = new AiAssistSettingsStore(storage, secrets);
    expect(await store.load()).toEqual({
      enabled: false,
      baseUrl: 'https://api.openai.com/v1',
      model: '',
    });
    await store.save({
      enabled: true,
      baseUrl: ' https://api.example.com/v1/ ',
      model: ' model-a ',
    });
    expect(JSON.parse((await storage.read('ai_assist.json'))!)).toEqual({
      enabled: true,
      base_url: 'https://api.example.com/v1/',
      model: 'model-a',
    });
    expect(await store.writeKey('sk-test')).toBe(true);
    expect(await store.readKey()).toBe('sk-test');
    expect(aiAssistEndpoint('https://api.example.com/v1/')).toBe(
      'https://api.example.com/v1/chat/completions',
    );
    expect(aiAssistEndpoint('https://api.example.com/v1/chat/completions')).toBe(
      'https://api.example.com/v1/chat/completions',
    );
    expect(validateAiAssistSettings({ enabled: true, baseUrl: 'not a url', model: 'x' })).toContain(
      'Base URL',
    );
    expect(validateAiAssistSettings({ enabled: true, baseUrl: 'https://x.test', model: '' })).toContain(
      'Model',
    );
    expect(validateAiAssistSettings({ enabled: false, baseUrl: '', model: '' })).toBeNull();
    expect(parseAiAssistSettings({ enabled: true, base_url: 42 })).toMatchObject({
      enabled: true,
      model: '',
    });
  });
});

describe('cookie jar', () => {
  const base = { secure: false, httpOnly: false, sameSite: '', expires: null };

  it('imports request and response cookies and matches host/path rules', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    const req = jarCookiesFromRequestHeaders('api.example.com', {
      Cookie: 'a=1; b=2; empty=',
    });
    expect(req.map((cookie) => `${cookie.name}=${cookie.value}`)).toEqual([
      'a=1',
      'b=2',
      'empty=',
    ]);
    const res = jarCookiesFromResponseHeaders(
      'api.example.com',
      {
        'Set-Cookie':
          'sid=abc; Path=/app; Domain=.example.com; Secure; HttpOnly; SameSite=Lax; Max-Age=60',
      },
      now,
    );
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({
      host: 'api.example.com',
      name: 'sid',
      value: 'abc',
      path: '/app',
      domain: '.example.com',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    });
    expect(res[0].expires?.toISOString()).toBe('2026-01-01T00:01:00.000Z');

    const combined = upsertJarCookies(req, res);
    expect(activeJarCookies(combined, 'api.example.com', now).map((c) => c.name)).toEqual([
      'sid',
      'a',
      'b',
      'empty',
    ]);
    const hostOnly: JarCookie = { host: 'api.example.com', name: 'h', value: '1', path: '/', domain: '', ...base };
    expect(jarCookieMatchesHost(hostOnly, 'api.example.com')).toBe(true);
    expect(jarCookieMatchesHost(hostOnly, 'sub.api.example.com')).toBe(false);
    const domainCookie: JarCookie = { ...hostOnly, domain: '.example.com' };
    expect(jarCookieMatchesHost(domainCookie, 'sub.api.example.com')).toBe(true);
    const expired = { ...hostOnly, expires: new Date('2025-01-01T00:00:00Z') };
    expect(activeJarCookies([expired], 'api.example.com', now)).toHaveLength(0);
  });

  it('builds Cookie headers and only adds when absent', () => {
    const cookies: JarCookie[] = [
      { host: 'api.example.com', name: 'a', value: '1', path: '/', domain: '', secure: false, httpOnly: false, sameSite: '', expires: null },
      { host: 'api.example.com', name: 'b', value: '2', path: '/x', domain: '', secure: false, httpOnly: false, sameSite: '', expires: null },
    ];
    // Longer paths sort first so the most specific cookie is sent first.
    expect(cookieHeaderValue(activeJarCookies(cookies, 'api.example.com'))).toBe('b=2; a=1');
    expect(withJarCookieHeader({ Accept: 'json' }, 'api.example.com', cookies)).toEqual({
      Accept: 'json',
      Cookie: 'b=2; a=1',
    });
    expect(
      withJarCookieHeader({ Cookie: 'manual=1' }, 'api.example.com', cookies),
    ).toEqual({ Cookie: 'manual=1' });
    expect(parseCookieExpiry('2026-01-01T00:00:00Z')?.toISOString()).toBe(
      '2026-01-01T00:00:00.000Z',
    );
    expect(parseCookieExpiry(0)).toBeNull();
    expect(parseCookieExpiry('nonsense')).toBeNull();
  });

  it('round-trips the cookie jar document', async () => {
    const storage = new MemoryStorage();
    const store = new CookieJarStore(storage);
    const cookie: JarCookie = {
      host: 'api.example.com',
      name: 'sid',
      value: 'v',
      path: '/',
      domain: '',
      secure: true,
      httpOnly: true,
      sameSite: 'Strict',
      expires: new Date('2027-01-01T00:00:00Z'),
    };
    await store.save([cookie]);
    const loaded = await store.load();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toMatchObject({ ...cookie, expires: cookie.expires });
    expect(loaded[0].expires?.toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });
});

describe('proto schema store', () => {
  it('saves, replaces and removes schemas', async () => {
    const storage = new MemoryStorage();
    const store = new ProtoSchemaStore(storage);
    await store.save('Demo', 'syntax = "proto3"; message A {}');
    await store.save('Demo', 'syntax = "proto3"; message B {}');
    let loaded = await store.load();
    expect(loaded).toHaveLength(1);
    expect(loaded[0].source).toContain('message B');
    await store.save('Other', 'syntax = "proto3"; message C {}');
    loaded = await store.load();
    expect(loaded.map((item) => item.name)).toEqual(['Demo', 'Other']);
    await store.remove('Demo');
    expect((await store.load()).map((item) => item.name)).toEqual(['Other']);
  });
});
