import { describe, expect, it } from 'vitest';
import type { ExchangeRow } from '@shared/contract';
import {
  CAPTURE_GROUP_MIN_SIZE,
  UNKNOWN_CAPTURE_DOMAIN,
  buildCaptureList,
  captureGroupDomain,
  groupDomainForHostname,
} from './capture-groups';

function row(
  id: string,
  url: string,
  overrides: Partial<ExchangeRow> = {},
): ExchangeRow {
  return {
    id,
    startedAtUnixMs: 1000,
    method: 'GET',
    url,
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

const expandedNone = new Set<string>();

describe('capture website grouping', () => {
  it('groups subdomains by registrable domain and keeps special hosts intact', () => {
    expect(groupDomainForHostname('api.example.com')).toBe('example.com');
    expect(groupDomainForHostname('cdn.example.com')).toBe('example.com');
    expect(groupDomainForHostname('www.example.co.uk')).toBe('example.co.uk');
    expect(groupDomainForHostname('EDGE.Example.COM.')).toBe('example.com');
    expect(groupDomainForHostname('localhost')).toBe('localhost');
    expect(groupDomainForHostname('127.0.0.1')).toBe('127.0.0.1');
    expect(groupDomainForHostname('::1')).toBe('::1');
    expect(groupDomainForHostname('')).toBe(UNKNOWN_CAPTURE_DOMAIN);
    expect(captureGroupDomain(row('1', 'not a url'))).toBe(UNKNOWN_CAPTURE_DOMAIN);
  });

  it('keeps one or two requests flat and promotes a website on the third', () => {
    const first = row('1', 'https://api.example.com/a', { startedAtUnixMs: 3000 });
    const second = row('2', 'https://cdn.example.com/b', { startedAtUnixMs: 2000 });
    const two = buildCaptureList([first, second], [first, second], {
      expandedDomains: expandedNone,
    });
    expect(CAPTURE_GROUP_MIN_SIZE).toBe(3);
    expect(two.map((item) => item.kind)).toEqual(['row', 'row']);

    const third = row('3', 'https://www.example.com/c', { startedAtUnixMs: 1000 });
    const three = buildCaptureList([first, second, third], [first, second, third], {
      expandedDomains: expandedNone,
    });
    expect(three).toHaveLength(1);
    expect(three[0]).toMatchObject({
      kind: 'group',
      group: {
        domain: 'example.com',
        totalCount: 3,
        matchingCount: 3,
        expanded: false,
        lastSeenAt: 3000,
      },
    });
  });

  it('summarises errors, response bytes and last activity across the group', () => {
    const rows = [
      row('1', 'https://api.example.com/ok', { startedAtUnixMs: 3000, responseBodyBytes: 1024 }),
      row('2', 'https://cdn.example.com/missing', {
        startedAtUnixMs: 2000,
        status: 404,
        responseBodyBytes: 2048,
      }),
      row('3', 'https://www.example.com/boom', {
        startedAtUnixMs: 4000,
        status: 500,
        responseBodyBytes: 4096,
      }),
    ];
    const [group] = buildCaptureList(rows, rows, { expandedDomains: expandedNone });
    expect(group.kind).toBe('group');
    if (group.kind !== 'group') return;
    expect(group.group.totalCount).toBe(3);
    expect(group.group.errorCount).toBe(2);
    expect(group.group.totalBytes).toBe(7168);
    expect(group.group.lastSeenAt).toBe(4000);
  });

  it('expands matching rows in order while preserving group counts under filters', () => {
    const newest = row('1', 'https://api.example.com/newest', { startedAtUnixMs: 3000 });
    const middle = row('2', 'https://cdn.example.com/middle', { startedAtUnixMs: 2000 });
    const oldest = row('3', 'https://www.example.com/oldest', { startedAtUnixMs: 1000 });
    const twoOnly = [
      row('4', 'https://small.test/a', { startedAtUnixMs: 2500 }),
      row('5', 'https://small.test/b', { startedAtUnixMs: 500 }),
    ];
    const all = [newest, middle, oldest, ...twoOnly];
    const visible = [newest, twoOnly[0]];

    const collapsed = buildCaptureList(all, visible, { expandedDomains: expandedNone });
    expect(collapsed.map((item) => item.kind)).toEqual(['group', 'row']);
    expect(collapsed[0]).toMatchObject({
      kind: 'group',
      group: { domain: 'example.com', totalCount: 3, matchingCount: 1, expanded: false },
    });
    expect(collapsed[1]).toMatchObject({ kind: 'row', key: 'row:4' });

    const expanded = buildCaptureList(all, visible, {
      expandedDomains: new Set(['example.com']),
    });
    expect(expanded.map((item) => (item.kind === 'group' ? `group:${item.group.domain}` : item.row.id))).toEqual([
      'group:example.com',
      '1',
      '4',
    ]);
    expect(expanded[0]).toMatchObject({ group: { matchingCount: 1, expanded: true } });
  });

  it('buckets malformed and hostless requests into Unknown and orders groups by newest activity', () => {
    const rows = [
      row('g3', 'https://c.example.com/3', { startedAtUnixMs: 6000 }),
      row('u1', 'not a url', { startedAtUnixMs: 5000 }),
      row('flat', 'https://single.test/one', { startedAtUnixMs: 4500 }),
      row('g2', 'https://b.example.com/2', { startedAtUnixMs: 4000 }),
      row('g1', 'https://a.example.com/1', { startedAtUnixMs: 3000 }),
      row('u2', 'also not a url', { startedAtUnixMs: 2000 }),
      row('u3', '', { startedAtUnixMs: 1000 }),
    ];
    const items = buildCaptureList(rows, rows, { expandedDomains: new Set(['example.com']) });
    expect(
      items.map((item) => {
        if (item.kind === 'group') return `group:${item.group.domain}`;
        return `row:${item.row.id}`;
      }),
    ).toEqual([
      'group:example.com',
      'row:g3',
      'row:g2',
      'row:g1',
      'group:Unknown',
      'row:flat',
    ]);
  });
});
