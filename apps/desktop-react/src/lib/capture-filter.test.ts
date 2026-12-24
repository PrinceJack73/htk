import { describe, expect, it } from 'vitest';
import type { ExchangeRow, Header } from '@shared/contract';
import {
  EMPTY_CAPTURE_FILTER,
  annotationKey,
  annotationTagsForRow,
  captureFilterFromJson,
  captureFilterSummary,
  captureFilterToJson,
  captureTagCounts,
  filterExchanges,
  isCaptureFilterActive,
  normalizeTag,
  parseAnnotationsDocument,
  parseAnnotationTags,
  parseSavedViews,
  pruneInvalidTags,
  rowMatchesFilter,
  rowMatchesQuery,
  serializeAnnotationsDocument,
  serializeSavedViews,
  sessionTagKeys,
  tagsByExchangeId,
  tagCountsForSession,
  type CaptureFilterState,
} from './capture-filter';

function row(overrides: Partial<ExchangeRow> & { id: string; url: string }): ExchangeRow {
  return {
    startedAtUnixMs: 1000,
    method: 'GET',
    status: 200,
    durationMs: 10,
    requestBodyBytes: 0,
    responseBodyBytes: 0,
    tls: false,
    requestHeaders: [],
    responseHeaders: [],
    requestBody: null,
    responseBody: null,
    httpVersion: 'http/1.1',
    trailers: [],
    requestTrailers: [],
    parentExchangeId: '',
    ...overrides,
  };
}

const rows = [
  row({ id: '1', url: 'https://api.test/users?page=1', method: 'GET', status: 200 }),
  row({
    id: '2',
    url: 'http://localhost:8080/login',
    method: 'POST',
    status: 401,
    requestHeaders: [{ name: 'X-Trace', value: 'abc-123' }],
  }),
  row({ id: '3', url: 'https://api.test/users', method: 'DELETE', status: 500 }),
  row({ id: '4', url: 'https://cdn.other/x', method: 'HEAD', status: 302 }),
];

describe('capture filters', () => {
  it('matches method/status/host dimensions', () => {
    const filter: CaptureFilterState = { method: 'post', status: 'clientError', host: 'LOCAL', tags: [] };
    expect(isCaptureFilterActive(filter)).toBe(true);
    expect(rows.filter((r) => rowMatchesFilter(r, filter)).map((r) => r.id)).toEqual(['2']);
    expect(
      rows.filter((r) => rowMatchesFilter(r, { ...EMPTY_CAPTURE_FILTER, method: 'other' })).map((r) => r.id),
    ).toEqual(['4']);
    expect(
      rows.filter((r) => rowMatchesFilter(r, { ...EMPTY_CAPTURE_FILTER, status: 'redirect' })).map((r) => r.id),
    ).toEqual(['4']);
    expect(
      rows.filter((r) => rowMatchesFilter(r, { ...EMPTY_CAPTURE_FILTER, status: 'serverError' })).map((r) => r.id),
    ).toEqual(['3']);
  });

  it('matches tags case-insensitively with OR semantics', () => {
    const filter: CaptureFilterState = { ...EMPTY_CAPTURE_FILTER, tags: ['Bug', 'slow'] };
    const tags = new Map<string, string[]>([
      ['1', [' bug ']],
      ['2', []],
      ['3', ['SLOW']],
      ['4', ['other']],
    ]);
    expect(filterExchanges(rows, filter, { tagsOf: (r) => tags.get(r.id) ?? [] }).map((r) => r.id)).toEqual([
      '1',
      '3',
    ]);
  });

  it('filters local query against URL and headers, and honours includeQuery=false', () => {
    expect(rows.filter((r) => rowMatchesQuery(r, 'abc-123')).map((r) => r.id)).toEqual(['2']);
    expect(rows.filter((r) => rowMatchesQuery(r, 'page=1')).map((r) => r.id)).toEqual(['1']);
    const filter = { ...EMPTY_CAPTURE_FILTER, host: 'api.test' };
    expect(filterExchanges(rows, filter, { query: 'abc-123', includeQuery: false }).map((r) => r.id)).toEqual([
      '1',
      '3',
    ]);
    expect(filterExchanges(rows, filter, { query: 'abc-123', includeQuery: true }).map((r) => r.id)).toEqual([]);
  });

  it('summarises filters and round-trips JSON tolerantly', () => {
    const filter: CaptureFilterState = { method: 'get', status: 'success', host: 'api', tags: ['Bug', 'auth'] };
    expect(captureFilterSummary(filter)).toBe('GET · 2xx · host ~ "api" · tags: auth, Bug');
    expect(captureFilterSummary(EMPTY_CAPTURE_FILTER)).toBe('no filters');
    expect(captureFilterFromJson(captureFilterToJson(filter))).toEqual(filter);
    expect(captureFilterFromJson({ method: 'bogus', status: 4, host: 9, tags: ['a', ' A ', 'b'] })).toEqual({
      method: 'any',
      status: 'any',
      host: '',
      tags: ['a', 'b'],
    });
    expect(captureFilterFromJson(null)).toEqual(EMPTY_CAPTURE_FILTER);
  });
});

describe('saved views', () => {
  it('parses valid entries and ignores unusable ones', () => {
    const raw = JSON.stringify({
      version: 1,
      views: [
        { name: 'Errors', filter: { method: 'any', status: 'serverError', host: '', tags: [] } },
        { name: '  ', filter: {} },
        'nonsense',
      ],
    });
    const views = parseSavedViews(raw);
    expect(views).toHaveLength(1);
    expect(views[0].name).toBe('Errors');
    expect(views[0].filter.status).toBe('serverError');
    expect(parseSavedViews('{bad')).toEqual([]);
    expect(parseSavedViews(serializeSavedViews(views))).toEqual(views);
  });
});

describe('annotations', () => {
  it('parses and serialises notes and tags in the Flutter layout', () => {
    const doc = JSON.stringify({
      annotations: {
        's1/e1': { note: 'Retries too often', tags: [' flaky ', '', 'auth'] },
        's1/e2': { note: '   ', tags: [] },
        's1/e3': 'bad',
      },
    });
    const parsed = parseAnnotationsDocument(doc);
    expect(Object.keys(parsed)).toEqual(['s1/e1', 's1/e2']);
    expect(parsed['s1/e1']).toEqual({ note: 'Retries too often', tags: ['flaky', 'auth'] });
    const serialized = serializeAnnotationsDocument({
      ...parsed,
      's2/e9': { note: 'keep', tags: ['bug'] },
    });
    const round = JSON.parse(serialized) as { annotations: Record<string, unknown> };
    expect(round.annotations['s1/e2']).toBeUndefined();
    expect(round.annotations['s2/e9']).toEqual({ note: 'keep', tags: ['bug'] });
  });

  it('normalises annotation tag input', () => {
    expect(parseAnnotationTags('bug, bug  auth\nslow')).toEqual(['bug', 'auth', 'slow']);
  });

  it('looks up tags per session and by exchange id for search results', () => {
    const annotations = {
      's1/e1': { note: '', tags: ['bug'] },
      's2/e1': { note: '', tags: ['other'] },
      's1/e2': { note: '', tags: ['slow', 'bug'] },
    };
    expect(tagsByExchangeId(annotations).get('e1')).toEqual(['bug']);
    const searchRow = row({ id: 'e1', url: 'https://x' });
    expect(annotationTagsForRow(annotations, 's1', searchRow, false)).toEqual(['bug']);
    expect(annotationTagsForRow(annotations, 's3', searchRow, true)).toEqual(['bug']);
    expect(annotationTagsForRow(annotations, 's3', searchRow, false)).toEqual([]);
    expect(tagCountsForSession(annotations, 's1')).toEqual([
      { tag: 'bug', count: 2, key: 'bug' },
      { tag: 'slow', count: 1, key: 'slow' },
    ]);
    expect([...sessionTagKeys(annotations, 's1')].sort()).toEqual(['bug', 'slow']);
    expect(pruneInvalidTags(['bug', 'missing'], annotations, 's1')).toEqual(['bug']);
    expect(annotationKey('s1', 'e1')).toBe('s1/e1');
    expect(normalizeTag('  Bug ')).toBe('bug');
    expect(captureTagCounts([['A', 'a'], ['a', 'b']])).toEqual([
      { tag: 'A', count: 2, key: 'a' },
      { tag: 'b', count: 1, key: 'b' },
    ]);
  });
});
