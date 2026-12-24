import { describe, expect, it } from 'vitest';
import {
  applyMocksToRules,
  applyMocksToRulesDocument,
  createMockEntry,
  encodeMocksStore,
  loadMocksStore,
  mockFromCapture,
  mockToRule,
  parseMocksDocument,
  parseMocksStore,
  saveMocksStore,
  validateMock,
  type MockEntry,
} from './mocks-model';
import { createEmptyRule, parseRules } from './rules-model';

describe('mocks model', () => {
  it('builds a mock from a capture without framing headers', () => {
    const mock = mockFromCapture({
      id: 'm1',
      method: 'post',
      host: 'api.example.com',
      path: '/v1/items?x=1',
      status: 201,
      responseHeaders: {
        'content-type': 'application/json',
        'content-length': '12',
        connection: 'keep-alive',
      },
      body: '{"ok":true}',
    });
    expect(mock.method).toBe('POST');
    expect(mock.status).toBe(201);
    expect(mock.headers.map((header) => header.name)).toEqual(['content-type']);
    const rule = mockToRule(mock);
    expect(rule.id).toBe('mock:m1');
    expect(rule.host).toBe('api.example.com');
    expect(rule.method).toBe('POST');
    expect(rule.pathRegex).toBe('^/v1/items(\\?.*)?$');
    expect(rule.mock?.status).toBe(201);
    expect(rule.mock?.body).toBe('{"ok":true}');
  });

  it('merges generated rules without dropping hand-written rules', () => {
    const hand = { ...createEmptyRule('Hand'), id: 'hand', host: 'api.test' };
    const old = { ...createEmptyRule('Old'), id: 'mock:old' };
    const mock = createMockEntry({
      id: 'new',
      name: 'New',
      method: 'GET',
      host: 'api.test',
      path: '/x',
      status: 200,
    });
    const disabled = createMockEntry({
      id: 'off',
      name: 'Off',
      method: 'GET',
      host: 'api.test',
      path: '/y',
      enabled: false,
    });
    const merged = applyMocksToRules([hand, old], [mock, disabled]);
    expect(merged.map((rule) => rule.id)).toEqual(['hand', 'mock:new']);
    expect(merged[0].name).toBe('Hand');
    expect(merged[1].pathRegex).toBe('^/x(\\?.*)?$');

    const { document, merged: fromDoc } = applyMocksToRulesDocument(
      JSON.stringify({ rules: [{ id: 'hand', name: 'Hand', host: 'api.test' }] }),
      [mock],
    );
    expect(fromDoc.map((rule) => rule.id)).toEqual(['hand', 'mock:new']);
    expect(parseRules(document).map((rule) => rule.id)).toEqual([
      'hand',
      'mock:new',
    ]);
  });

  it('escapes path templates and defaults status/path', () => {
    const mock = createMockEntry({
      id: 'm2',
      name: '',
      method: 'get',
      host: 'api.test',
      path: '/a.b+c?q=1',
      status: 0,
    });
    const rule = mockToRule(mock);
    expect(rule.pathRegex).toBe('^/a\\.b\\+c(\\?.*)?$');
    expect(rule.mock?.status).toBe(200);
    expect(rule.name).toBe('Mock GET api.test/a.b+c?q=1');
  });

  it('persists and reloads the mock library', async () => {
    let writtenName = '';
    let written = '';
    const bridge = {
      read: async () => written || null,
      write: async (name: string, text: string) => {
        writtenName = name;
        written = text;
      },
    };
    const mock: MockEntry = {
      id: 'm1',
      name: 'Mock GET /x',
      method: 'GET',
      host: 'api.test',
      path: '/x',
      status: 503,
      headers: [{ name: 'retry-after', value: '5' }],
      body: 'busy',
      delayMs: 250,
      enabled: true,
    };
    await saveMocksStore([mock], bridge);
    expect(writtenName).toBe('mocks.json');
    const decoded = JSON.parse(written) as { mocks: Record<string, any>[] };
    expect(decoded.mocks[0].delay_ms).toBe(250);
    expect(decoded.mocks[0].headers).toEqual([
      { name: 'retry-after', value: '5' },
    ]);
    const loaded = await loadMocksStore(bridge);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].status).toBe(503);
    expect(loaded[0].headers[0].value).toBe('5');
    expect(loaded[0].delayMs).toBe(250);
    expect(parseMocksStore('{"mocks":"bad"}')).toEqual([]);
    expect(parseMocksStore('nope')).toEqual([]);
    expect(parseMocksStore(encodeMocksStore([mock]))).toEqual([mock]);
  });

  it('validates mock targets and parses mock documents', () => {
    expect(
      validateMock(
        createMockEntry({
          method: 'GET',
          host: '',
          path: '/',
          status: 200,
          delayMs: 0,
        }),
      ),
    ).toContain('host is required');
    expect(
      validateMock(
        createMockEntry({
          method: 'GET',
          host: 'api.test',
          path: '/',
          status: 42,
          delayMs: -1,
        }),
      ),
    ).toEqual(['status must be 100..599', 'delay must not be negative']);
    expect(parseMocksDocument('').ok).toBe(true);
    expect(parseMocksDocument('{').ok).toBe(false);
    const parsed = parseMocksDocument('{"mocks":[{"id":"a"}]}');
    expect(parsed.ok).toBe(false);
    expect(parsed.problems[0]).toContain('host is required');
  });
});
