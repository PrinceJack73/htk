import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ExchangeRow } from '@shared/contract';
import { CaptureRow } from './CaptureRow';

const row = (httpVersion: string, requestHeaders: ExchangeRow['requestHeaders']) =>
  ({
    id: 'ex_1',
    method: 'CONNECT',
    url: 'https://youtubei.googleapis.com/',
    status: 200,
    httpVersion,
    tls: true,
    durationMs: 1,
    startedAtUnixMs: 0,
    requestHeaders,
    responseHeaders: [],
    requestTrailers: [],
    trailers: [],
  }) as unknown as ExchangeRow;

const render = (value: ExchangeRow) =>
  renderToStaticMarkup(<CaptureRow row={value} selected={false} onSelect={() => {}} />);

describe('CaptureRow', () => {
  it('says which phone app could not be read', () => {
    expect(render(row('tls', [{ name: 'x-htk-app', value: 'YouTube' }]))).toContain(
      'Not readable: YouTube doesn',
    );
    expect(render(row('tls', []))).toContain('Not readable: this app doesn');
    expect(render(row('h2', []))).not.toContain('Not readable');
  });
});
