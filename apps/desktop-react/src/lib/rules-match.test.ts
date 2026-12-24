import { describe, expect, it } from 'vitest';
import {
  createEmptyRule,
  hostMatches,
  matchRules,
  ruleActionSummary,
  ruleListSummary,
  ruleMatches,
  ruleMatchProblems,
  type CaptureRule,
} from './rules-model';

function rule(overrides: Partial<CaptureRule> = {}): CaptureRule {
  return { ...createEmptyRule('rule'), ...overrides };
}

describe('rules match', () => {
  it('matches exact, wildcard and catch-all hosts', () => {
    expect(hostMatches('api.example.com', 'api.example.com')).toBe(true);
    expect(hostMatches('API.EXAMPLE.COM', 'api.example.com')).toBe(true);
    expect(hostMatches('other.example.com', 'api.example.com')).toBe(false);
    expect(hostMatches('api.example.com', '*.example.com')).toBe(true);
    expect(hostMatches('deep.api.example.com', '*.example.com')).toBe(true);
    // `*.suffix` also matches the apex, like the daemon.
    expect(hostMatches('example.com', '*.example.com')).toBe(true);
    expect(hostMatches('example.com.evil', '*.example.com')).toBe(false);
    expect(hostMatches('anything.test', '*')).toBe(true);
    expect(hostMatches('anything.test', '*.test')).toBe(true);
    expect(hostMatches('test', '*.test')).toBe(true);
    expect(hostMatches('anything.test.evil', '*.test')).toBe(false);
  });

  it('combines host/method/path constraints and regexes', () => {
    const subject = rule({
      host: '*.example.com',
      hostRegex: '^api\\.',
      method: 'get',
      pathContains: '/v1/',
      pathRegex: '/items/\\d+$',
    });
    expect(
      ruleMatches(subject, {
        method: 'GET',
        host: 'api.example.com',
        path: '/v1/items/42',
      }),
    ).toBe(true);
    expect(
      ruleMatches(subject, {
        method: 'POST',
        host: 'api.example.com',
        path: '/v1/items/42',
      }),
    ).toBe(false);
    expect(
      ruleMatches(subject, {
        method: 'GET',
        host: 'web.example.com',
        path: '/v1/items/42',
      }),
    ).toBe(false);
    expect(
      ruleMatches(subject, {
        method: 'GET',
        host: 'api.example.com',
        path: '/v1/items',
      }),
    ).toBe(false);
    expect(
      ruleMatches(subject, {
        method: 'GET',
        host: 'api.example.com',
        path: '/v1/items/42?x=1',
      }),
    ).toBe(false);

    // Path contains is case-sensitive; method is not.
    expect(
      ruleMatches(rule({ pathContains: '/Items' }), {
        method: 'GET',
        host: 'h',
        path: '/items',
      }),
    ).toBe(false);
    expect(
      ruleMatches(rule({ method: 'PoSt' }), {
        method: 'post',
        host: 'h',
        path: '/',
      }),
    ).toBe(true);
  });

  it('never matches disabled or invalid-regex rules and reports regex problems', () => {
    expect(
      ruleMatches(rule({ enabled: false, host: '*' }), {
        method: 'GET',
        host: 'api.test',
        path: '/',
      }),
    ).toBe(false);
    const broken = rule({ hostRegex: '(', pathRegex: '[' });
    expect(
      ruleMatches(broken, { method: 'GET', host: 'api.test', path: '/' }),
    ).toBe(false);
    expect(ruleMatchProblems(broken)).toHaveLength(2);
    expect(ruleMatchProblems(rule({ hostRegex: '^api' }))).toEqual([]);
  });

  it('returns matches in order and stops after the first mock', () => {
    const rules: CaptureRule[] = [
      rule({
        name: 'mock',
        host: '*.test',
        mock: { status: 418, headers: [], body: 'teapot' },
      }),
      rule({
        name: 'regex',
        hostRegex: '^api',
        setRequestHeaders: [{ name: 'x-rule', value: '1' }],
      }),
      rule({ name: 'post', method: 'POST' }),
      rule({ name: 'admin', pathContains: '/admin' }),
    ];

    const matches = matchRules(rules, {
      method: 'GET',
      host: 'api.test',
      path: '/v1/items',
    });
    expect(matches.map((match) => match.rule.name)).toEqual(['mock', 'regex']);
    expect(matches.map((match) => match.position)).toEqual([1, 2]);
    expect(matches[0].applies).toBe(true);
    expect(matches[0].stopsHere).toBe(true);
    expect(matches[0].status).toBe('stops here');
    expect(matches[1].applies).toBe(false);
    expect(matches[1].stopsHere).toBe(false);
    expect(matches[1].status).toBe('after mock');

    const post = matchRules(rules, {
      method: 'post',
      host: 'api.test',
      path: '/admin',
    });
    expect(post.map((match) => match.rule.name)).toEqual([
      'mock',
      'regex',
      'post',
      'admin',
    ]);
    expect(post.map((match) => match.position)).toEqual([1, 2, 3, 4]);
  });

  it('a mock sequence stops later rules like a single mock', () => {
    const rules = [
      rule({
        name: 'sequence',
        mockSequence: [
          { status: 201, headers: [], body: 'one' },
          { status: 202, headers: [], body: 'two' },
        ],
      }),
      rule({
        name: 'later',
        setRequestHeaders: [{ name: 'x', value: '1' }],
      }),
    ];
    const matches = matchRules(rules, {
      method: 'GET',
      host: 'api.test',
      path: '/',
    });
    expect(matches).toHaveLength(2);
    expect(matches[0].stopsHere).toBe(true);
    expect(matches[0].status).toBe('stops here');
    expect(matches[1].status).toBe('after mock');
    expect(matches[0].actions).toContain('mock sequence (2 responses)');
  });

  it('summarises request, websocket, response and list actions', () => {
    const summary = ruleActionSummary(
      rule({
        setRequestHeaders: [{ name: 'a', value: '1' }],
        removeRequestHeaders: ['cookie'],
        requestBody: 'text',
        redirect: 'https://other.test',
        mock: { status: 418, headers: [], body: '' },
        webSocketMock: {
          subprotocol: '',
          frames: [
            { text: 'one', binaryBase64: '' },
            { text: '', binaryBase64: 'AAEC' },
          ],
          closeAfter: false,
        },
        pauseRequest: true,
        delayMs: 250,
        setResponseHeaders: [{ name: 'b', value: '2' }],
        removeResponseHeaders: ['server'],
        responseStatus: 201,
        responseBodyBase64: 'AAEC',
        pauseResponse: true,
      }),
    );
    for (const fragment of [
      'set 1 request header',
      'remove 1 request header',
      'request body (text)',
      'redirect',
      'mock 418',
      'WebSocket mock (2 frames)',
      'pause request',
      'delay 250 ms',
      'set 1 response header',
      'remove 1 response header',
      'status 201',
      'response body (base64)',
      'pause response',
    ]) {
      expect(summary).toContain(fragment);
    }
    expect(ruleActionSummary(rule({ name: 'noop' }))).toBe('no actions');
    expect(ruleListSummary(rule({ name: 'noop' }))).toBe('everything');
  });
});
