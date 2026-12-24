import { describe, expect, it } from 'vitest';
import {
  autoResumeNonMatchingPauses,
  describePauseConditionsFor,
  encodePauseConditionStore,
  evaluatePauseConditions,
  loadPauseConditionStore,
  parsePauseConditionStore,
  pauseConditionKey,
  pauseConditionsSummary,
  savePauseConditionStore,
  type PauseConditions,
} from './pause-conditions';
import {
  createEmptyRule,
  textToBase64,
  type CaptureRule,
} from './rules-model';

function rule(overrides: Partial<CaptureRule> = {}): CaptureRule {
  return { ...createEmptyRule('rule'), ...overrides };
}

function conditions(overrides: Partial<PauseConditions> = {}): PauseConditions {
  return {
    requestHeaders: [],
    requestBodyContains: '',
    responseHeaders: [],
    responseBodyContains: '',
    statusMin: null,
    statusMax: null,
    urlContains: '',
    ...overrides,
  };
}

function pause(options: {
  response?: boolean;
  url?: string;
  headers?: { name: string; value: string }[];
  body?: string;
  status?: number;
}) {
  return {
    direction: options.response ? 'response' : 'request',
    url: options.url ?? 'https://api.test/items',
    headers: options.headers ?? [],
    bodyBase64: textToBase64(options.body ?? ''),
    status: options.status ?? 0,
  };
}

describe('pause conditions', () => {
  it('a rule without conditions never auto-resumes', () => {
    const result = evaluatePauseConditions(rule({ pauseRequest: true }), pause({}));
    expect(result.hasConditions).toBe(false);
    expect(result.matches).toBe(true);
    expect(result.shouldAutoResume).toBe(false);
  });

  it('empty conditions for this direction do not auto-resume', () => {
    const result = evaluatePauseConditions(
      rule({
        name: 'rule',
        pauseResponse: true,
        pauseConditions: conditions({
          requestHeaders: [{ name: 'x-request', value: '1' }],
        }),
      }),
      pause({ response: true, status: 500 }),
    );
    expect(result.hasConditions).toBe(false);
    expect(result.shouldAutoResume).toBe(false);
  });

  it('request header conditions are exact names with contains values', () => {
    const subject = rule({
      pauseRequest: true,
      pauseConditions: conditions({
        requestHeaders: [
          { name: 'X-Debug', value: 'YES' },
          { name: 'x-trace', value: '' },
        ],
      }),
    });
    const match = evaluatePauseConditions(
      subject,
      pause({
        headers: [
          { name: 'x-debug', value: 'yes please' },
          { name: 'X-Trace', value: 'anything' },
        ],
      }),
    );
    expect(match.hasConditions).toBe(true);
    expect(match.matches).toBe(true);
    expect(match.shouldAutoResume).toBe(false);

    const missing = evaluatePauseConditions(
      subject,
      pause({
        headers: [
          { name: 'x-debug', value: 'yes please' },
          { name: 'x-other', value: '1' },
        ],
      }),
    );
    expect(missing.matches).toBe(false);
    expect(missing.shouldAutoResume).toBe(true);
    expect(missing.reason).toContain('x-trace');
  });

  it('request body contains is case-insensitive', () => {
    const subject = rule({
      pauseRequest: true,
      pauseConditions: conditions({ requestBodyContains: 'ADMIN' }),
    });
    expect(
      evaluatePauseConditions(subject, pause({ body: 'POST /admin/users' })).matches,
    ).toBe(true);
    expect(
      evaluatePauseConditions(subject, pause({ body: 'POST /public/users' }))
        .shouldAutoResume,
    ).toBe(true);
  });

  it('response conditions check headers, body and inclusive status', () => {
    const subject = rule({
      pauseResponse: true,
      pauseConditions: conditions({
        responseHeaders: [{ name: 'content-type', value: 'json' }],
        responseBodyContains: 'error',
        statusMin: 500,
        statusMax: 503,
      }),
    });
    const match = evaluatePauseConditions(
      subject,
      pause({
        response: true,
        status: 503,
        headers: [{ name: 'content-type', value: 'application/json' }],
        body: '{"error":"boom"}',
      }),
    );
    expect(match.matches).toBe(true);

    const low = evaluatePauseConditions(
      subject,
      pause({
        response: true,
        status: 404,
        headers: [{ name: 'content-type', value: 'application/json' }],
        body: '{"error":"missing"}',
      }),
    );
    expect(low.shouldAutoResume).toBe(true);
    expect(low.reason).toContain('404');

    const wrongBody = evaluatePauseConditions(
      subject,
      pause({
        response: true,
        status: 500,
        headers: [{ name: 'content-type', value: 'application/json' }],
        body: '{"ok":true}',
      }),
    );
    expect(wrongBody.shouldAutoResume).toBe(true);
    expect(wrongBody.reason).toContain('response body');
  });

  it('ignores request conditions on response pauses and vice versa', () => {
    const subject = rule({
      pauseRequest: true,
      pauseResponse: true,
      pauseConditions: conditions({
        requestHeaders: [{ name: 'x-never', value: '1' }],
        responseHeaders: [{ name: 'x-response', value: 'ok' }],
      }),
    });
    const request = evaluatePauseConditions(
      subject,
      pause({ headers: [{ name: 'x-never', value: '1' }] }),
    );
    expect(request.matches).toBe(true);

    const response = evaluatePauseConditions(
      subject,
      pause({
        response: true,
        status: 200,
        headers: [{ name: 'x-response', value: 'nope' }],
      }),
    );
    expect(response.shouldAutoResume).toBe(true);
    expect(response.reason).toContain('x-response');
  });

  it('URL conditions apply to both directions', () => {
    const subject = rule({
      pauseRequest: true,
      pauseResponse: true,
      pauseConditions: conditions({ urlContains: '/ADMIN/' }),
    });
    expect(
      evaluatePauseConditions(
        subject,
        pause({ url: 'https://api.test/admin/users' }),
      ).matches,
    ).toBe(true);
    expect(
      evaluatePauseConditions(
        subject,
        pause({
          response: true,
          status: 200,
          url: 'https://api.test/public',
        }),
      ).shouldAutoResume,
    ).toBe(true);
  });

  it('auto-resumes non-matching pauses and keeps failures visible', async () => {
    const rulesByName: Record<string, CaptureRule> = {
      conditional: rule({
        name: 'conditional',
        pauseRequest: true,
        pauseConditions: conditions({
          requestHeaders: [{ name: 'x-debug', value: 'yes' }],
        }),
      }),
      failing: rule({
        name: 'failing',
        pauseRequest: true,
        pauseConditions: conditions({ requestBodyContains: 'never' }),
      }),
      matching: rule({
        name: 'matching',
        pauseRequest: true,
        pauseConditions: conditions({ urlContains: '/items' }),
      }),
    };
    const paused = [
      {
        id: 'stays',
        method: 'POST',
        url: 'https://api.test/items',
        headers: [{ name: 'x-debug', value: 'yes' }],
        bodyBase64: textToBase64('body'),
        bodyBytes: 4,
        bodyTruncated: false,
        ruleName: 'conditional',
        pausedAtUnixMs: 1,
        direction: 'request',
        status: 0,
        bodyLimitBytes: 0,
      },
      {
        id: 'auto',
        method: 'POST',
        url: 'https://api.test/other',
        headers: [],
        bodyBase64: textToBase64('body'),
        bodyBytes: 4,
        bodyTruncated: false,
        ruleName: 'conditional',
        pausedAtUnixMs: 1,
        direction: 'request',
        status: 0,
        bodyLimitBytes: 0,
      },
      {
        id: 'fail',
        method: 'POST',
        url: 'https://api.test/items',
        headers: [],
        bodyBase64: textToBase64('body'),
        bodyBytes: 4,
        bodyTruncated: false,
        ruleName: 'failing',
        pausedAtUnixMs: 1,
        direction: 'request',
        status: 0,
        bodyLimitBytes: 0,
      },
      {
        id: 'kept',
        method: 'POST',
        url: 'https://api.test/items',
        headers: [],
        bodyBase64: textToBase64('body'),
        bodyBytes: 4,
        bodyTruncated: false,
        ruleName: 'matching',
        pausedAtUnixMs: 1,
        direction: 'request',
        status: 0,
        bodyLimitBytes: 0,
      },
      {
        id: 'orphan',
        method: 'POST',
        url: 'https://api.test/items',
        headers: [],
        bodyBase64: textToBase64('body'),
        bodyBytes: 4,
        bodyTruncated: false,
        ruleName: 'deleted-rule',
        pausedAtUnixMs: 1,
        direction: 'request',
        status: 0,
        bodyLimitBytes: 0,
      },
    ];
    const resolved: string[] = [];
    const resolvedIds = new Set<string>();
    const outcome = await autoResumeNonMatchingPauses(
      paused,
      rulesByName,
      resolvedIds,
      async (id) => {
        if (id === 'fail') throw new Error('rpc down');
        resolved.push(id);
      },
    );
    expect(resolved).toEqual(['auto']);
    expect(Array.from(resolvedIds)).toEqual(['auto']);
    expect(outcome.resolvedIds).toEqual(['auto']);
    expect(outcome.remaining.map((item) => item.id)).toEqual([
      'stays',
      'fail',
      'kept',
      'orphan',
    ]);
    expect(outcome.failure).toContain('Auto-resume failed');
    expect(outcome.failure).toContain('rpc down');

    // Successfully resolved ids that still appear in a stale list are skipped.
    const stale = await autoResumeNonMatchingPauses(
      paused.filter((item) => item.id === 'auto'),
      rulesByName,
      resolvedIds,
      async () => {
        throw new Error('should not resolve twice');
      },
    );
    expect(stale.remaining).toEqual([]);
    expect(stale.resolvedIds).toEqual([]);
  });

  it('summarises and stores conditions keyed by rule name', async () => {
    const stored: PauseConditions = conditions({
      requestHeaders: [{ name: 'x-debug', value: 'yes' }],
      requestBodyContains: 'needle',
      responseHeaders: [{ name: 'content-type', value: 'json' }],
      responseBodyContains: 'error',
      statusMin: 500,
      statusMax: 599,
      urlContains: '/admin',
    });
    expect(describePauseConditionsFor(stored, false)).toBe(
      'URL contains "/admin" · request header x-debug contains "yes" · request body contains "needle"',
    );
    expect(describePauseConditionsFor(stored, true)).toContain(
      'status 500..599',
    );
    expect(pauseConditionsSummary(stored)).toContain('Request:');
    expect(pauseConditionsSummary(conditions())).toContain('No conditions');
    expect(pauseConditionKey('  ')).toBe('Untitled rule');
    expect(pauseConditionKey('  Rule A ')).toBe('Rule A');

    const document = encodePauseConditionStore({
      'Rule A': stored,
      Empty: conditions(),
    });
    const decoded = JSON.parse(document) as { rules: Record<string, any> };
    expect(Object.keys(decoded.rules)).toEqual(['Rule A']);
    expect(decoded.rules['Rule A'].status_min).toBe(500);
    expect(decoded.rules['Rule A'].request_headers).toEqual([
      { name: 'x-debug', value: 'yes' },
    ]);
    const parsed = parsePauseConditionStore(document);
    expect(parsed['Rule A']).toEqual(stored);
    expect(parsePauseConditionStore('not json')).toEqual({});

    let writtenName = '';
    let writtenText = '';
    const bridge = {
      read: async () => document,
      write: async (name: string, text: string) => {
        writtenName = name;
        writtenText = text;
      },
    };
    const loaded = await loadPauseConditionStore(bridge);
    expect(loaded['Rule A']).toEqual(stored);
    await savePauseConditionStore({ 'Rule A': stored }, bridge);
    expect(writtenName).toBe('pause_conditions.json');
    expect(parsePauseConditionStore(writtenText)['Rule A']).toEqual(stored);
  });
});
