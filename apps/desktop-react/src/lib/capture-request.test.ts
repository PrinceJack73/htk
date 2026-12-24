import { describe, expect, it } from 'vitest';
import type { Header } from '@shared/contract';
import {
  activeJarCookies,
  buildCurlCommand,
  buildSnippet,
  cookieHeaderValue,
  jarCookiesFromRequest,
  jarCookiesFromResponse,
  jarCookieMatchesHost,
  jwtFromHeaders,
  parseJarCookies,
  parseJwt,
  parseSetCookie,
  relativeTimeLabel,
  requestCookies,
  responseCookies,
  serializeJarCookies,
  shellQuote,
  steppedSelection,
  upsertJarCookies,
  withJarCookieHeader,
} from './capture-request';

describe('cURL and snippets', () => {
  it('quotes shell values and skips transport headers', () => {
    expect(shellQuote("it's fine")).toBe("'it'\\''s fine'");
    const curl = buildCurlCommand({
      method: 'post',
      url: 'https://api.test/a',
      headers: {
        Host: 'api.test',
        'Content-Length': '4',
        'Content-Type': 'application/json',
        'X-Quote': "can't",
      },
      body: '{"a":1}',
    });
    expect(curl).toContain("curl -X POST 'https://api.test/a'");
    expect(curl).not.toContain('Host:');
    expect(curl).not.toContain('X-Quote');
    expect(curl).toContain("-H 'Content-Type: application/json'");
    expect(curl).toContain(`--data-raw '{"a":1}'`);
  });

  it('builds each snippet format', () => {
    const request = {
      method: 'GET',
      url: 'https://api.test/users',
      headers: { Accept: 'application/json' },
      status: 200,
    };
    expect(buildSnippet('fetch', request)).toContain('const response = await fetch("https://api.test/users"');
    expect(buildSnippet('pythonRequests', request)).toContain('requests.request(');
    expect(buildSnippet('pythonHttpx', request)).toContain('import httpx');
    expect(buildSnippet('go', request)).toContain('http.NewRequest("GET"');
    expect(buildSnippet('rust', request)).toContain('.get("https://api.test/users")');
    expect(buildSnippet('raw', request)).toContain('GET /users HTTP/1.1');
    expect(buildSnippet('pytest', request)).toContain('assert response.status_code == 200');
    expect(buildSnippet('jest', request)).toContain('expect(response.status).toBe(200);');
    expect(buildSnippet('goTest', request)).toContain('func TestRequest(t *testing.T)');
    expect(buildSnippet('httpie', request)).toContain('http GET');
  });
});

describe('time and selection helpers', () => {
  it('formats relative labels', () => {
    const now = Date.UTC(2026, 0, 10, 12, 0, 0);
    expect(relativeTimeLabel(now - 5000, now)).toBe('now');
    expect(relativeTimeLabel(now - 5 * 60000, now)).toBe('5m ago');
    expect(relativeTimeLabel(now - 3 * 3600000, now)).toBe('3h ago');
    expect(relativeTimeLabel(now - 2 * 86400000, now)).toBe('2d ago');
  });

  it('clamps stepped selection', () => {
    expect(steppedSelection({ current: -1, delta: 1, count: 3 })).toBe(0);
    expect(steppedSelection({ current: -1, delta: -1, count: 3 })).toBe(2);
    expect(steppedSelection({ current: 2, delta: 1, count: 3 })).toBe(2);
    expect(steppedSelection({ current: 0, delta: -1, count: 3 })).toBe(0);
    expect(steppedSelection({ current: 0, delta: 1, count: 0 })).toBe(-1);
  });
});

describe('JWT parsing', () => {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).replace(/=+$/, '');
  const payload = btoa(JSON.stringify({ sub: 'user-1', exp: 100, scope: 'read write', aud: ['a', 'b'] }))
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
  const token = `${header}.${payload}.sig`;

  it('decodes claims without verifying the signature', () => {
    const parsed = parseJwt(`Bearer ${token}`);
    expect(parsed?.algorithm).toBe('HS256');
    expect(parsed?.subject).toBe('user-1');
    expect(parsed?.audience).toEqual(['a', 'b']);
    expect(parsed?.scopes).toEqual(['read', 'write']);
    expect(parsed?.expiresAt).toBe(100000);
    expect(parsed?.validityAt(90_000)).toBe('valid');
    expect(parsed?.validityAt(200_000)).toBe('expired');
    expect(parsed?.expiryLabel(90_000)).toContain('expires in');
    expect(parseJwt('opaque-token')).toBeNull();
  });

  it('finds tokens in auth headers and cookies', () => {
    const headers: Header[] = [{ name: 'Cookie', value: `other=1; session=${token}` }];
    expect(jwtFromHeaders(headers)?.subject).toBe('user-1');
    expect(jwtFromHeaders([{ name: 'Authorization', value: `Bearer ${token}` }])?.subject).toBe('user-1');
    expect(jwtFromHeaders([{ name: 'Authorization', value: 'Basic abc' }])).toBeNull();
  });
});

describe('cookies and jar', () => {
  const requestHeaders: Header[] = [{ name: 'Cookie', value: 'a=1; session=xyz' }];
  const responseHeaders: Header[] = [
    {
      name: 'Set-Cookie',
      value: 'sid=abc; Path=/; Domain=.api.test; Secure; HttpOnly; SameSite=Lax; Max-Age=60',
    },
  ];

  it('parses captured request and response cookies', () => {
    expect(requestCookies(requestHeaders).map((cookie) => [cookie.name, cookie.value])).toEqual([
      ['a', '1'],
      ['session', 'xyz'],
    ]);
    const cookies = responseCookies(responseHeaders);
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatchObject({
      name: 'sid',
      value: 'abc',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
      domain: '.api.test',
      path: '/',
      maxAge: 60,
    });
    expect(parseSetCookie('broken')).toBeNull();
  });

  it('imports, matches hosts, upserts and serialises the jar', () => {
    const now = Date.UTC(2026, 0, 1);
    const fromResponse = jarCookiesFromResponse('api.test', responseHeaders, now);
    expect(fromResponse[0].expires).toBe(new Date(now + 60000).toISOString());
    const fromRequest = jarCookiesFromRequest('api.test', requestHeaders);
    const jar = upsertJarCookies([], [...fromRequest, ...fromResponse]);
    expect(jar).toHaveLength(3);
    expect(jarCookieMatchesHost(jar.find((c) => c.name === 'sid')!, 'sub.api.test')).toBe(true);
    expect(jarCookieMatchesHost(jar.find((c) => c.name === 'a')!, 'sub.api.test')).toBe(false);
    const active = activeJarCookies(jar, 'api.test', now);
    expect(cookieHeaderValue(active)).toContain('sid=abc');
    const headers = withJarCookieHeader([], 'api.test', jar, now);
    expect(headers[0].name).toBe('Cookie');
    expect(withJarCookieHeader(requestHeaders, 'api.test', jar, now)).toBe(requestHeaders);
    const round = parseJarCookies(serializeJarCookies(jar));
    expect(round).toHaveLength(3);
    expect(round.find((c) => c.name === 'sid')?.secure).toBe(true);
    expect(parseJarCookies('{bad')).toEqual([]);
  });
});
