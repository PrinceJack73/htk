import { describe, expect, it } from 'vitest';
import type { PausedRequest } from '@shared/contract';
import { bytesToBase64, textToBase64 } from '@/lib/rules-model';
import {
  buildPausedResolvePayload,
  convertPausedBodyMode,
  describePausedBodyNote,
  headersFromRows,
  initialPausedDraft,
  isResponsePause,
  newHeaderRow,
  setDraftBodyText,
} from './paused-model';

function request(overrides: Partial<PausedRequest> = {}): PausedRequest {
  return {
    id: 'p1',
    method: 'POST',
    url: 'https://api.test/items',
    headers: [
      { name: 'content-type', value: 'application/json' },
      { name: 'x-debug', value: '1' },
    ],
    bodyBase64: textToBase64('{"a":1}'),
    bodyBytes: 7,
    bodyTruncated: false,
    ruleName: 'rule',
    pausedAtUnixMs: 1000,
    direction: 'request',
    status: 0,
    bodyLimitBytes: 0,
    ...overrides,
  };
}

describe('paused model', () => {
  it('builds an abort payload without overrides', () => {
    const item = request();
    const draft = initialPausedDraft(item);
    expect(buildPausedResolvePayload(item, draft, false)).toEqual({
      id: 'p1',
      continueRequest: false,
    });
  });

  it('continues with enabled header rows and the response status', () => {
    const item = request({ direction: 'response', status: 500 });
    let draft = initialPausedDraft(item);
    expect(draft.statusText).toBe('500');
    expect(isResponsePause(item)).toBe(true);
    draft = {
      ...draft,
      headers: [
        ...draft.headers.map((row, index) =>
          index === 0 ? { ...row, name: ' content-type ', value: ' text/plain ' } : row,
        ),
        newHeaderRow({ enabled: false, name: 'x-disabled', value: 'no' }),
        newHeaderRow({ enabled: true, name: ' ', value: 'ignored' }),
        newHeaderRow({ enabled: true, name: 'x-added', value: 'yes' }),
      ],
    };
    const payload = buildPausedResolvePayload(item, draft, true);
    expect(payload).toEqual({
      id: 'p1',
      continueRequest: true,
      headers: [
        { name: 'content-type', value: 'text/plain' },
        { name: 'x-debug', value: '1' },
        { name: 'x-added', value: 'yes' },
      ],
      status: 500,
    });
    expect('bodyBase64' in payload).toBe(false);
  });

  it('validates response status and ignores it for request pauses', () => {
    const response = request({ direction: 'response', status: 200 });
    const baseDraft = initialPausedDraft(response);
    expect(() =>
      buildPausedResolvePayload(response, { ...baseDraft, statusText: '99' }, true),
    ).toThrow('Status must be 100..599');
    expect(() =>
      buildPausedResolvePayload(
        response,
        { ...baseDraft, statusText: 'abc' },
        true,
      ),
    ).toThrow('Status must be 100..599');
    expect(() =>
      buildPausedResolvePayload(response, { ...baseDraft, statusText: '600' }, true),
    ).toThrow('Status must be 100..599');
    const blank = buildPausedResolvePayload(
      response,
      { ...baseDraft, statusText: '  ' },
      true,
    );
    expect(blank.status).toBeUndefined();

    const req = request({ status: 500 });
    const reqDraft = initialPausedDraft(req);
    expect(reqDraft.statusText).toBe('');
    const reqPayload = buildPausedResolvePayload(
      req,
      { ...reqDraft, statusText: '418' },
      true,
    );
    expect(reqPayload.status).toBeUndefined();
  });

  it('sends edited text bodies, but never re-sends unchanged or reverted bodies', () => {
    const item = request();
    const initial = initialPausedDraft(item);
    // Toggling base64 mode without editing content does not count as an edit.
    const toggled = convertPausedBodyMode(initial, true);
    expect(toggled.error).toBeNull();
    expect(buildPausedResolvePayload(item, toggled.draft, true).bodyBase64).toBeUndefined();

    const edited = setDraftBodyText(initial, '{"a":2}');
    expect(buildPausedResolvePayload(item, edited, true).bodyBase64).toBe(
      textToBase64('{"a":2}'),
    );

    const reverted = setDraftBodyText(edited, '{"a":1}');
    expect(buildPausedResolvePayload(item, reverted, true).bodyBase64).toBeUndefined();

    const cleared = setDraftBodyText(initial, '');
    expect(buildPausedResolvePayload(item, cleared, true).bodyBase64).toBe('');
  });

  it('handles base64 bodies and conversion errors', () => {
    const binary = new Uint8Array([0, 1, 2, 255]);
    const item = request({
      direction: 'response',
      status: 200,
      bodyBase64: bytesToBase64(binary),
      bodyBytes: 4,
    });
    const draft = initialPausedDraft(item);
    expect(draft.bodyBase64Mode).toBe(true);
    expect(draft.bodyText).toBe('AAEC/w==');
    expect(buildPausedResolvePayload(item, draft, true).bodyBase64).toBeUndefined();

    const edited = { ...draft, bodyText: 'AAEC', bodyEdited: true };
    expect(buildPausedResolvePayload(item, edited, true).bodyBase64).toBe(
      'AAEC',
    );

    const invalid = { ...draft, bodyText: 'not base64!', bodyEdited: true };
    expect(() => buildPausedResolvePayload(item, invalid, true)).toThrow(
      'Body is not valid base64',
    );

    const badConvert = convertPausedBodyMode(
      { ...draft, bodyText: '!' },
      false,
    );
    expect(badConvert.error).toBe('Body is not valid base64');

    const asText = convertPausedBodyMode(draft, false);
    expect(asText.error).toBeNull();
    expect(asText.draft.bodyBase64Mode).toBe(false);
    // Lossy text decoding maps the invalid byte to U+FFFD, like Flutter's
    // allowMalformed decode.
    expect(asText.draft.bodyText).toBe('\u0000\u0001\u0002\uFFFD');
  });

  it('truncated previews stay untouched unless the body is edited', () => {
    const item = request({
      direction: 'response',
      status: 500,
      bodyTruncated: true,
      bodyBytes: 10_000,
      bodyBase64: textToBase64('preview'),
      bodyLimitBytes: 2048,
    });
    const draft = initialPausedDraft(item);
    expect(
      buildPausedResolvePayload(item, draft, true).bodyBase64,
    ).toBeUndefined();
    const note = describePausedBodyNote(item);
    expect(note).toContain('body truncated to 7 of 10000 B');
    expect(note).toContain('pause_body_limit_bytes 2048');
    expect(
      buildPausedResolvePayload(
        item,
        setDraftBodyText(draft, 'replace'),
        true,
      ).bodyBase64,
    ).toBe(textToBase64('replace'));
  });

  it('filters header rows during payload building', () => {
    expect(
      headersFromRows([
        newHeaderRow({ enabled: true, name: ' a ', value: ' b ' }),
        newHeaderRow({ enabled: false, name: 'c', value: 'd' }),
        newHeaderRow({ enabled: true, name: '', value: 'ignored' }),
      ]),
    ).toEqual([{ name: 'a', value: 'b' }]);
  });
});
