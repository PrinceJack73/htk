import { describe, expect, it } from 'vitest';
import type { ExchangeRow } from '@shared/contract';
import {
  buildResponseDiff,
  diagnoseExchange,
  explainExchange,
  findPreviousComparable,
  timelineSegments,
} from './capture-analysis';
import { REDACTED_VALUE, ShareReport, redactBody, redactHeaders, redactUrl, redactText } from './capture-share';

function row(overrides: Partial<ExchangeRow> & { id: string }): ExchangeRow {
  return {
    startedAtUnixMs: 1000,
    method: 'GET',
    url: 'https://api.test/users',
    status: 200,
    durationMs: 120,
    requestBodyBytes: 0,
    responseBodyBytes: 10,
    tls: true,
    requestHeaders: [],
    responseHeaders: [],
    requestBody: null,
    responseBody: null,
    httpVersion: 'h2',
    trailers: [],
    requestTrailers: [],
    parentExchangeId: '',
    ...overrides,
  };
}

describe('diagnosis', () => {
  it('flags server errors, redirect loops, CORS and cookie issues', () => {
    const findings = diagnoseExchange(
      row({
        id: '1',
        status: 500,
        requestHeaders: [{ name: 'Origin', value: 'https://app.test' }],
        responseHeaders: [
          { name: 'Location', value: 'https://api.test/users' },
          { name: 'Set-Cookie', value: 'sid=1; SameSite=None' },
        ],
      }),
      '{"error":"boom"}',
    );
    const titles = findings.map((f) => f.title);
    expect(titles).toContain('Server error (500)');
    expect(titles).toContain('CORS header missing');
    expect(titles).toContain('Cookie missing HttpOnly');
    expect(titles).toContain('SameSite=None without Secure');
    expect(findings.some((f) => f.severity === 'error')).toBe(true);
  });

  it('reports healthy exchanges with no findings', () => {
    const findings = diagnoseExchange(
      row({ id: '1', status: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }] }),
      '{"ok":true}',
    );
    expect(findings).toEqual([]);
  });
});

describe('explainer', () => {
  it('renders local-only evidence without leaking secrets', () => {
    const explanation = explainExchange(
      row({
        id: '1',
        status: 401,
        durationMs: 1500,
        requestHeaders: [
          { name: 'Authorization', value: 'Bearer secret-token' },
          { name: 'Cookie', value: 'sid=secret' },
        ],
        responseHeaders: [{ name: 'WWW-Authenticate', value: 'Bearer' }],
      }),
      '',
    );
    expect(explanation.headline).toBe('Authentication required');
    expect(explanation.likelyCause).toContain('Bearer');
    const text = explanation.toPlainText();
    expect(text).toContain('Generated locally by HTK');
    expect(text).not.toContain('secret-token');
    expect(explanation.toPromptText()).not.toContain('No data left this Mac');
    expect(explanation.evidence.find((e) => e.label === 'Authorization')?.value).toBe(
      'present (value not shown)',
    );
  });
});

describe('diff and timeline', () => {
  it('finds the previous comparable row and builds a diff', () => {
    const rows = [
      row({ id: 'a', startedAtUnixMs: 1000, status: 200, responseHeaders: [{ name: 'X', value: '1' }] }),
      row({ id: 'b', startedAtUnixMs: 2000, method: 'POST', status: 200 }),
      row({
        id: 'c',
        startedAtUnixMs: 3000,
        status: 500,
        responseHeaders: [
          { name: 'X', value: '2' },
          { name: 'Y', value: 'new' },
        ],
      }),
    ];
    expect(findPreviousComparable(rows, rows[2])?.id).toBe('a');
    const diff = buildResponseDiff({
      previous: rows[0],
      current: rows[2],
      previousBody: 'a\nb',
      currentBody: 'a\nc',
    });
    expect(diff).toContain('Status: 200 -> 500');
    expect(diff).toContain('- X: 1');
    expect(diff).toContain('+ X: 2');
    expect(diff).toContain('+ Y: new');
    expect(diff).toContain('-b');
    expect(diff).toContain('+c');
    expect(timelineSegments(rows[0])).toEqual([{ label: 'Total', ms: 120, phase: 'total' }]);
  });
});

describe('redaction and share report', () => {
  it('redacts URLs, headers, text and JSON bodies', () => {
    expect(redactUrl('https://user:pass@api.test/x?token=abc&ok=1').value).toBe(
      `https://${REDACTED_VALUE}@api.test/x?token=${REDACTED_VALUE}&ok=1`,
    );
    expect(redactText('Authorization: Bearer abc.def and password=hunter2')).toEqual({
      value: `Authorization: Bearer ${REDACTED_VALUE} and password=${REDACTED_VALUE}`,
      redactions: 2,
    });
    const headers = redactHeaders([
      { name: 'Authorization', value: 'Bearer x' },
      { name: 'X-Trace', value: 'eyJhbGci.eyJzdWI.sig' },
    ]);
    expect(headers.value.Authorization).toBe(REDACTED_VALUE);
    expect(headers.value['X-Trace']).toBe(REDACTED_VALUE);
    expect(headers.redactions).toBe(2);
    const json = redactBody(
      JSON.stringify({ user: 'a', password: 'secret', nested: { token: 't' } }),
      'application/json',
    );
    expect(JSON.parse(json.text)).toEqual({
      user: 'a',
      password: REDACTED_VALUE,
      nested: { token: REDACTED_VALUE },
    });
    expect(json.redactions).toBe(2);
    expect(redactBody('\uFFFDbinary', 'application/octet-stream').binary).toBe(true);
  });

  it('builds markdown and HTML previews with a redaction count', () => {
    const report = new ShareReport({
      exchange: row({
        id: '1',
        url: 'https://api.test/users?access_token=leak',
        requestHeaders: [
          { name: 'Authorization', value: 'Bearer supersecret' },
          { name: 'Content-Type', value: 'application/json' },
        ],
        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
        durationMs: 250,
      }),
      sessionLabel: 'desktop 12:00',
      appVersion: '0.1.0',
      platform: 'darwin',
      requestBody: '{"password":"pw"}',
      responseBody: '{"ok":true}',
      generatedAt: new Date(Date.UTC(2026, 0, 1, 12, 0, 0)),
    });
    expect(report.redactions).toBeGreaterThanOrEqual(3);
    expect(report.fileName('markdown')).toBe('htk-report-20260101T120000Z.md');
    expect(report.markdown).toContain('# HTK request report');
    expect(report.markdown).toContain(REDACTED_VALUE);
    expect(report.markdown).not.toContain('supersecret');
    expect(report.markdown).not.toContain('leak');
    expect(report.markdown).not.toContain('pw"');
    expect(report.html).toContain('<!doctype html>');
    expect(report.html).toContain('HTK request report');
    expect(report.textFor('html')).toBe(report.html);
  });
});
