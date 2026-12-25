import { describe, expect, it } from 'vitest';
import type { ApiSendResponse, ExchangeRow } from '@shared/contract';
import type { RequestModel } from './api-model';
import {
  apiResponseSizes,
  exchangeSizes,
  responseTimingPhases,
  totalTimingMs,
} from './response-insights';

function row(): ExchangeRow {
  return {
    id: 'r1',
    startedAtUnixMs: 1,
    method: 'GET',
    url: 'https://example.test/',
    status: 200,
    durationMs: 120,
    requestBodyBytes: 0,
    responseBodyBytes: 100,
    tls: true,
    requestHeaders: [
      { name: 'Accept', value: '*/*' },
      { name: 'Cookie', value: 'a=1' },
    ],
    responseHeaders: [
      { name: 'Content-Type', value: 'application/json' },
      { name: 'Set-Cookie', value: 'sid=abc; Path=/' },
    ],
    requestBody: null,
    responseBody: null,
    httpVersion: 'h2',
    trailers: [],
    requestTrailers: [],
    parentExchangeId: '',
  };
}

describe('response insights', () => {
  it('splits captured exchange size into headers, cookies and body', () => {
    const sizes = exchangeSizes(row());
    expect(sizes.requestHeaders).toBe('Accept: */*\r\n'.length);
    expect(sizes.requestCookies).toBe('Cookie: a=1\r\n'.length);
    expect(sizes.responseHeaders).toBe('Content-Type: application/json\r\n'.length);
    expect(sizes.responseCookies).toBe('Set-Cookie: sid=abc; Path=/\r\n'.length);
    expect(sizes.requestTotal).toBe(sizes.requestHeaders + sizes.requestCookies);
    expect(sizes.responseTotal).toBe(
      sizes.responseHeaders + sizes.responseCookies + 100,
    );
  });

  it('computes API request and response sizes', () => {
    const request = {
      headers: [
        { key: 'Accept', value: '*/*', enabled: true },
        { key: 'Cookie', value: 'a=1', enabled: true },
        { key: 'X-Off', value: 'no', enabled: false },
      ],
      body: { mode: 'json', text: '{"x":1}' },
    } as unknown as RequestModel;
    const response = {
      status: 200,
      headers: [
        { name: 'Content-Type', value: 'application/json' },
        { name: 'Set-Cookie', value: 'sid=abc' },
      ],
      bodyBase64: btoa('hello'),
      trailers: [],
      durationMs: 90,
      finalUrl: '',
      redirectCount: 0,
      protocol: 'h2',
      error: '',
      redirectSetCookies: [{ name: 'Set-Cookie', value: 'r=1' }],
    } as ApiSendResponse;
    const sizes = apiResponseSizes(request, response);
    expect(sizes.requestBody).toBe(7);
    expect(sizes.requestHeaders).toBe('Accept: */*\r\n'.length);
    expect(sizes.requestCookies).toBe('Cookie: a=1\r\n'.length);
    expect(sizes.responseBody).toBe(5);
    expect(sizes.responseCookies).toBe(
      'Set-Cookie: sid=abc\r\n'.length + 'set-cookie: r=1\r\n'.length,
    );
    expect(sizes.responseTotal).toBe(
      sizes.responseHeaders + sizes.responseCookies + sizes.responseBody,
    );
  });

  it('builds Postman-style timing phases with and without detail', () => {
    const fallback = responseTimingPhases(120);
    expect(fallback.map((p) => p.label)).toEqual([
      'Prepare',
      'Socket Initialization',
      'DNS Lookup',
      'TCP Handshake',
      'SSL Handshake',
      'Waiting (TTFB)',
      'Download',
      'Process',
    ]);
    expect(fallback.find((p) => p.id === 'ttfb')?.ms).toBe(120);
    expect(fallback.find((p) => p.id === 'dns')?.ms).toBe(0);
    const detailed = responseTimingPhases(100, {
      prepareMs: 5,
      dnsMs: 10,
      connectMs: 15,
      tlsMs: 20,
      downloadMs: 10,
    });
    expect(detailed.find((p) => p.id === 'ttfb')?.ms).toBe(40);
    expect(totalTimingMs({ prepareMs: 1, ttfbMs: 2.5, downloadMs: 0.5 }, 99)).toBe(4);
    expect(totalTimingMs({ tcpMs: 10, ttfbMs: 5 }, 99)).toBe(15);
    expect(
      responseTimingPhases(25, { tcpMs: 10, ttfbMs: 15 }).find((p) => p.id === 'connect')?.ms,
    ).toBe(10);
    expect(totalTimingMs(undefined, 45)).toBe(45);
  });
});
