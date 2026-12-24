import { useState } from 'react';
import { ChevronDown, ChevronUp, Copy, Plus, Trash2 } from 'lucide-react';
import {
  emptyPauseConditions,
  isPauseConditionsEmpty,
  pauseConditionsSummary,
  pauseStatusRangeProblem,
  type PauseConditions,
} from '@/lib/pause-conditions';
import {
  base64Problem,
  bodyPairProblem,
  decodeStandardBase64,
  decodeUtf8,
  regexProblem,
  textToBase64,
  type CaptureRule,
  type RuleMock,
  type RuleWebSocketFrame,
  type RuleWebSocketMock,
} from '@/lib/rules-model';
import { HeaderRowsEditor, NameListEditor } from './HeaderRowsEditor';
import {
  FIELD_LABEL_CLASS,
  Field,
  HtkButton,
  Note,
  NumberField,
  SectionTitle,
  TextArea,
  Toggle,
} from './ui';

function validHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== '';
  } catch {
    return false;
  }
}

export function RuleEditor({
  rule,
  index,
  count,
  onChange,
  onDuplicate,
  onDelete,
}: {
  rule: CaptureRule;
  index: number;
  count: number;
  onChange: (rule: CaptureRule) => void;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  const [requestBodyBase64Mode, setRequestBodyBase64Mode] = useState(
    rule.requestBodyBase64 !== '',
  );
  const [responseBodyBase64Mode, setResponseBodyBase64Mode] = useState(
    rule.responseBodyBase64 !== '',
  );
  const [localError, setLocalError] = useState<string | null>(null);
  const [frameError, setFrameError] = useState<string | null>(null);

  const patch = (update: Partial<CaptureRule>) => {
    setLocalError(null);
    onChange({ ...rule, ...update });
  };

  const conditions = rule.pauseConditions ?? emptyPauseConditions();
  const patchConditions = (update: Partial<PauseConditions>) => {
    const next: PauseConditions = { ...conditions, ...update };
    patch({ pauseConditions: isPauseConditionsEmpty(next) ? null : next });
  };
  const clearConditions = (update: Partial<PauseConditions>) => {
    const next: PauseConditions = { ...conditions, ...update };
    patch({ pauseConditions: isPauseConditionsEmpty(next) ? null : next });
  };

  const hostRegexProblem = regexProblem(rule.hostRegex.trim());
  const pathRegexProblem = regexProblem(rule.pathRegex.trim());
  const regexNote = hostRegexProblem ?? pathRegexProblem;
  const requestBodyProblem = requestBodyBase64Mode
    ? bodyPairProblem('', rule.requestBodyBase64)
    : bodyPairProblem(rule.requestBody, '');
  const responseBodyProblem = responseBodyBase64Mode
    ? bodyPairProblem('', rule.responseBodyBase64)
    : bodyPairProblem(rule.responseBody, '');
  const redirectProblem =
    rule.redirect !== '' && !validHttpUrl(rule.redirect.trim())
      ? 'Redirect must be an absolute http(s) URL'
      : null;
  const delayProblem = rule.delayMs < 0 ? 'Delay must not be negative' : null;
  const pauseStatusProblem = pauseStatusRangeProblem(conditions);

  const toggleRequestBodyBase64 = () => {
    setLocalError(null);
    if (!requestBodyBase64Mode) {
      setRequestBodyBase64Mode(true);
      patch({ requestBody: '', requestBodyBase64: textToBase64(rule.requestBody) });
      return;
    }
    if (rule.requestBodyBase64.trim() !== '') {
      const bytes = decodeStandardBase64(rule.requestBodyBase64);
      if (bytes === null) {
        setLocalError('Request body is not valid base64');
        return;
      }
      patch({
        requestBody: decodeUtf8(bytes, false),
        requestBodyBase64: '',
      });
    } else {
      patch({ requestBody: '', requestBodyBase64: '' });
    }
    setRequestBodyBase64Mode(false);
  };

  const toggleResponseBodyBase64 = () => {
    setLocalError(null);
    if (!responseBodyBase64Mode) {
      setResponseBodyBase64Mode(true);
      patch({ responseBody: '', responseBodyBase64: textToBase64(rule.responseBody) });
      return;
    }
    if (rule.responseBodyBase64.trim() !== '') {
      const bytes = decodeStandardBase64(rule.responseBodyBase64);
      if (bytes === null) {
        setLocalError('Response body is not valid base64');
        return;
      }
      patch({
        responseBody: decodeUtf8(bytes, false),
        responseBodyBase64: '',
      });
    } else {
      patch({ responseBody: '', responseBodyBase64: '' });
    }
    setResponseBodyBase64Mode(false);
  };

  const updateMock = (update: Partial<RuleMock>) => {
    if (!rule.mock) return;
    patch({ mock: { ...rule.mock, ...update } });
  };

  const addSequenceResponse = () => {
    patch({
      mockSequence: [...rule.mockSequence, { status: 200, headers: [], body: '' }],
    });
  };
  const updateSequenceResponse = (position: number, update: Partial<RuleMock>) => {
    patch({
      mockSequence: rule.mockSequence.map((response, i) =>
        i === position ? { ...response, ...update } : response,
      ),
    });
  };
  const removeSequenceResponse = (position: number) => {
    patch({ mockSequence: rule.mockSequence.filter((_, i) => i !== position) });
  };
  const moveSequenceResponse = (position: number, offset: number) => {
    const target = position + offset;
    if (target < 0 || target >= rule.mockSequence.length) return;
    const next = [...rule.mockSequence];
    const [item] = next.splice(position, 1);
    next.splice(target, 0, item);
    patch({ mockSequence: next });
  };

  const updateWebSocket = (update: Partial<RuleWebSocketMock>) => {
    if (!rule.webSocketMock) return;
    patch({ webSocketMock: { ...rule.webSocketMock, ...update } });
  };
  const addFrame = () => {
    setFrameError(null);
    updateWebSocket({
      frames: [...(rule.webSocketMock?.frames ?? []), { text: '', binaryBase64: '' }],
    });
  };
  const removeFrame = (position: number) => {
    setFrameError(null);
    updateWebSocket({
      frames: (rule.webSocketMock?.frames ?? []).filter((_, i) => i !== position),
    });
  };
  const updateFrame = (position: number, update: Partial<RuleWebSocketFrame>) => {
    setFrameError(null);
    updateWebSocket({
      frames: (rule.webSocketMock?.frames ?? []).map((frame, i) =>
        i === position ? { ...frame, ...update } : frame,
      ),
    });
  };
  const toggleFrameType = (position: number) => {
    const frame = rule.webSocketMock?.frames[position];
    if (!frame) return;
    if (frame.binaryBase64 !== '') {
      const bytes = decodeStandardBase64(frame.binaryBase64);
      if (frame.binaryBase64.trim() !== '' && bytes === null) {
        setFrameError(`Frame ${position + 1} is not valid base64`);
        return;
      }
      setFrameError(null);
      updateFrame(position, {
        text: bytes ? decodeUtf8(bytes, false) : '',
        binaryBase64: '',
      });
    } else {
      setFrameError(null);
      updateFrame(position, {
        text: '',
        binaryBase64: textToBase64(frame.text),
      });
    }
  };

  let wsFrameProblem: string | null = frameError;
  if (!wsFrameProblem && rule.webSocketMock) {
    for (let i = 0; i < rule.webSocketMock.frames.length; i += 1) {
      const frame = rule.webSocketMock.frames[i];
      if (frame.binaryBase64 === '') continue;
      const problem = base64Problem(frame.binaryBase64);
      if (problem !== null) {
        wsFrameProblem = `Frame ${i + 1} is ${problem}`;
        break;
      }
    }
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <div className="space-y-5 p-3">
        <div className="flex flex-wrap items-end gap-2">
          <Field
            className="min-w-[180px] flex-1"
            label="Name"
            value={rule.name}
            onChange={(value) => patch({ name: value })}
            placeholder="Rule name"
            mono={false}
          />
          <Toggle
            label="Enabled"
            checked={rule.enabled}
            onChange={(value) => patch({ enabled: value })}
          />
          <HtkButton icon={<Copy size={12} />} onClick={onDuplicate}>
            Duplicate
          </HtkButton>
          <HtkButton
            variant="danger"
            icon={<Trash2 size={12} />}
            onClick={onDelete}
          >
            Delete
          </HtkButton>
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          <span>
            Rule {index + 1} of {count}
          </span>
          <span>·</span>
          <span>id {rule.id || 'auto'}</span>
          <span>·</span>
          <span>
            {rule.enabled ? 'enabled' : 'disabled'} — matches apply in order; first
            mock wins
          </span>
        </div>
        {localError ? <Note tone="danger">{localError}</Note> : null}

        <section>
          <SectionTitle
            title="Match"
            description="Every constraint must match; blank matches everything."
          />
          <div className="grid grid-cols-[minmax(0,1fr)_90px_100px] gap-2">
            <Field
              label="Host (exact, *.suffix, *)"
              value={rule.host}
              onChange={(value) => patch({ host: value })}
              placeholder="api.example.com"
            />
            <Field
              label="Method"
              value={rule.method}
              onChange={(value) => patch({ method: value })}
              placeholder="GET"
            />
            <NumberField
              label="Delay ms"
              value={rule.delayMs}
              onChange={(value) => patch({ delayMs: value ?? 0 })}
              placeholder="0"
            />
          </div>
          {delayProblem ? <Note tone="danger">{delayProblem}</Note> : null}
          <div className="mt-2 grid grid-cols-2 gap-2">
            <Field
              label="Host regex"
              value={rule.hostRegex}
              onChange={(value) => patch({ hostRegex: value })}
              placeholder="^api\\.example\\.com$"
            />
            <Field
              label="Path regex"
              value={rule.pathRegex}
              onChange={(value) => patch({ pathRegex: value })}
              placeholder="^/v1/items/\\d+$"
            />
          </div>
          <Note tone={regexNote ? 'danger' : 'tertiary'}>
            {regexNote ??
              'Regexes must compile and also match any exact filters above.'}
          </Note>
          <Field
            className="mt-2"
            label="Path contains"
            value={rule.pathContains}
            onChange={(value) => patch({ pathContains: value })}
            placeholder="/v1/items"
          />
        </section>

        <section>
          <SectionTitle
            title="Request actions"
            description="Applied before the request leaves the proxy."
          />
          <div className="space-y-2">
            <div>
              <span className={FIELD_LABEL_CLASS}>Set request headers</span>
              <HeaderRowsEditor
                headers={rule.setRequestHeaders}
                onChange={(headers) => patch({ setRequestHeaders: headers })}
                namePlaceholder="Name"
                valuePlaceholder="Value"
              />
            </div>
            <div>
              <span className={FIELD_LABEL_CLASS}>Remove request headers</span>
              <NameListEditor
                names={rule.removeRequestHeaders}
                onChange={(names) => patch({ removeRequestHeaders: names })}
                placeholder="Header name"
              />
            </div>
            <Field
              label="Redirect to URL"
              value={rule.redirect}
              onChange={(value) => patch({ redirect: value })}
              placeholder="https://other.example.com/path"
            />
            {redirectProblem ? <Note tone="danger">{redirectProblem}</Note> : null}
            <div>
              <div className="mb-1 flex flex-wrap items-center gap-2">
                <span className={FIELD_LABEL_CLASS}>Request body</span>
                <HtkButton
                  variant={requestBodyBase64Mode ? 'signal' : 'outline'}
                  onClick={toggleRequestBodyBase64}
                >
                  {requestBodyBase64Mode ? 'Base64 on' : 'Base64 off'}
                </HtkButton>
                <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  {requestBodyBase64Mode
                    ? 'Binary body (base64) · overrides the captured request body'
                    : 'UTF-8 text · overrides the captured request body'}
                </span>
              </div>
              <TextArea
                value={
                  requestBodyBase64Mode ? rule.requestBodyBase64 : rule.requestBody
                }
                onChange={(value) =>
                  requestBodyBase64Mode
                    ? patch({ requestBodyBase64: value })
                    : patch({ requestBody: value })
                }
                placeholder={
                  requestBodyBase64Mode
                    ? 'Request body (base64)'
                    : 'Request body (UTF-8 text)'
                }
                rows={3}
              />
              {requestBodyProblem ? (
                <Note tone="danger">{requestBodyProblem}</Note>
              ) : null}
            </div>
          </div>
        </section>

        <section>
          <SectionTitle
            title="Response actions"
            description="Applied to upstream responses and generated mocks."
          />
          <div className="space-y-2">
            <div>
              <span className={FIELD_LABEL_CLASS}>Set response headers</span>
              <HeaderRowsEditor
                headers={rule.setResponseHeaders}
                onChange={(headers) => patch({ setResponseHeaders: headers })}
                namePlaceholder="Name"
                valuePlaceholder="Value (also applied to mocks)"
              />
            </div>
            <div>
              <span className={FIELD_LABEL_CLASS}>Remove response headers</span>
              <NameListEditor
                names={rule.removeResponseHeaders}
                onChange={(names) => patch({ removeResponseHeaders: names })}
                placeholder="Header name"
              />
            </div>
            <div className="grid grid-cols-[110px_1fr] items-end gap-2">
              <NumberField
                label="Response status"
                value={rule.responseStatus}
                onChange={(value) => patch({ responseStatus: value })}
                allowEmpty
                placeholder="unchanged"
              />
              <span className="pb-1.5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                100..599 · blank keeps the upstream status
              </span>
            </div>
            <div>
              <div className="mb-1 flex flex-wrap items-center gap-2">
                <span className={FIELD_LABEL_CLASS}>Response body</span>
                <HtkButton
                  variant={responseBodyBase64Mode ? 'signal' : 'outline'}
                  onClick={toggleResponseBodyBase64}
                >
                  {responseBodyBase64Mode ? 'Base64 on' : 'Base64 off'}
                </HtkButton>
                <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  {responseBodyBase64Mode
                    ? 'Binary replacement (base64) · overrides the upstream body'
                    : 'UTF-8 replacement · overrides the upstream body'}
                </span>
              </div>
              <TextArea
                value={
                  responseBodyBase64Mode ? rule.responseBodyBase64 : rule.responseBody
                }
                onChange={(value) =>
                  responseBodyBase64Mode
                    ? patch({ responseBodyBase64: value })
                    : patch({ responseBody: value })
                }
                placeholder={
                  responseBodyBase64Mode
                    ? 'Replacement body (base64)'
                    : 'Replacement body (UTF-8 text)'
                }
                rows={3}
              />
              {responseBodyProblem ? (
                <Note tone="danger">{responseBodyProblem}</Note>
              ) : null}
            </div>

            <div className="border-t border-[var(--htk-hairline)] pt-2">
              <div className="flex flex-wrap items-end gap-2">
                <span className="pb-1.5 text-[11px] font-semibold uppercase tracking-[0.5px] text-[var(--htk-text-secondary)]">
                  Mock response (fallback)
                </span>
                <Toggle
                  label="Mock"
                  checked={rule.mock !== null}
                  onChange={(checked) =>
                    patch({
                      mock: checked
                        ? { status: 200, headers: [], body: '' }
                        : null,
                    })
                  }
                />
                {rule.mock ? (
                  <NumberField
                    className="ml-auto w-[110px]"
                    label="Status"
                    value={rule.mock.status}
                    fallback={200}
                    onChange={(value) => updateMock({ status: value ?? 200 })}
                    placeholder="200"
                  />
                ) : null}
              </div>
              {rule.mock ? (
                <div className="mt-2 space-y-2">
                  <div>
                    <span className={FIELD_LABEL_CLASS}>Mock headers</span>
                    <HeaderRowsEditor
                      headers={rule.mock.headers}
                      onChange={(headers) => updateMock({ headers })}
                    />
                  </div>
                  <TextArea
                    label="Body"
                    value={rule.mock.body}
                    onChange={(value) => updateMock({ body: value })}
                    placeholder="Mock response body"
                    rows={3}
                  />
                </div>
              ) : null}
              {rule.mock && rule.mockSequence.length > 0 ? (
                <Note>
                  The single mock is the fallback; the sequence below answers matches
                  while it has responses.
                </Note>
              ) : null}
            </div>

            <div className="border-t border-[var(--htk-hairline)] pt-2">
              <SectionTitle
                title="Response sequence"
                description="Cycles in order on each match; overrides the single mock."
                right={
                  <HtkButton icon={<Plus size={12} />} onClick={addSequenceResponse}>
                    Add response
                  </HtkButton>
                }
              />
              {rule.mockSequence.length === 0 ? (
                <Note>
                  No sequence responses: matches use the single mock above.
                </Note>
              ) : (
                <div className="space-y-2">
                  {rule.mockSequence.map((response, position) => (
                    <div
                      key={position}
                      className="rounded-[5px] border border-[var(--htk-hairline)] p-2"
                    >
                      <div className="mb-2 flex items-center gap-2">
                        <span className="text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                          Response {position + 1} of {rule.mockSequence.length}
                        </span>
                        <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                          Position {position + 1} in the cycle.
                        </span>
                        <button
                          type="button"
                          aria-label="Move response up"
                          disabled={position === 0}
                          onClick={() => moveSequenceResponse(position, -1)}
                          className="flex h-6 w-6 items-center justify-center rounded-[4px] text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-30"
                        >
                          <ChevronUp size={12} />
                        </button>
                        <button
                          type="button"
                          aria-label="Move response down"
                          disabled={position === rule.mockSequence.length - 1}
                          onClick={() => moveSequenceResponse(position, 1)}
                          className="flex h-6 w-6 items-center justify-center rounded-[4px] text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-30"
                        >
                          <ChevronDown size={12} />
                        </button>
                        <button
                          type="button"
                          aria-label={`Remove response ${position + 1}`}
                          onClick={() => removeSequenceResponse(position)}
                          className="flex h-6 w-6 items-center justify-center rounded-[4px] text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-danger)]"
                        >
                          <Trash2 size={11} />
                        </button>
                      </div>
                      <div className="space-y-2">
                        <NumberField
                          className="w-[110px]"
                          label="Status"
                          value={response.status}
                          fallback={200}
                          onChange={(value) =>
                            updateSequenceResponse(position, {
                              status: value ?? 200,
                            })
                          }
                        />
                        <HeaderRowsEditor
                          headers={response.headers}
                          onChange={(headers) =>
                            updateSequenceResponse(position, { headers })
                          }
                        />
                        <TextArea
                          value={response.body}
                          onChange={(value) =>
                            updateSequenceResponse(position, { body: value })
                          }
                          placeholder="Body (UTF-8 text)"
                          rows={3}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="border-t border-[var(--htk-hairline)] pt-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-[0.5px] text-[var(--htk-text-secondary)]">
                  WebSocket mock
                </span>
                <Toggle
                  label="Mock WebSocket"
                  checked={rule.webSocketMock !== null}
                  onChange={(checked) =>
                    patch({
                      webSocketMock: checked
                        ? { subprotocol: '', frames: [], closeAfter: false }
                        : null,
                    })
                  }
                />
              </div>
              {rule.webSocketMock ? (
                <div className="mt-2 space-y-2">
                  <div className="grid grid-cols-[1fr_auto] items-end gap-2">
                    <Field
                      label="Subprotocol (optional, e.g. graphql-ws)"
                      value={rule.webSocketMock.subprotocol}
                      onChange={(value) => updateWebSocket({ subprotocol: value })}
                    />
                    <Toggle
                      label="Close after frames"
                      checked={rule.webSocketMock.closeAfter}
                      onChange={(value) => updateWebSocket({ closeAfter: value })}
                    />
                  </div>
                  <div>
                    <div className="mb-1 flex flex-wrap items-center gap-2">
                      <span className={FIELD_LABEL_CLASS}>Frames</span>
                      <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                        Sent after the upgrade; text or base64 per frame.
                      </span>
                      <HtkButton icon={<Plus size={12} />} onClick={addFrame}>
                        Add frame
                      </HtkButton>
                    </div>
                    {rule.webSocketMock.frames.length === 0 ? (
                      <Note>No frames scripted.</Note>
                    ) : (
                      <div className="space-y-1">
                        {rule.webSocketMock.frames.map((frame, position) => (
                          <div
                            key={position}
                            className="grid grid-cols-[1fr_auto_24px] items-center gap-1"
                          >
                            <input
                              value={
                                frame.binaryBase64 !== ''
                                  ? frame.binaryBase64
                                  : frame.text
                              }
                              onChange={(event) =>
                                frame.binaryBase64 !== ''
                                  ? updateFrame(position, {
                                      binaryBase64: event.target.value,
                                    })
                                  : updateFrame(position, {
                                      text: event.target.value,
                                    })
                              }
                              placeholder={
                                frame.binaryBase64 !== ''
                                  ? 'Binary frame (base64)'
                                  : 'Text frame'
                              }
                              aria-label={`WebSocket frame ${position + 1}`}
                              spellCheck={false}
                              className="h-7 min-w-0 rounded-[4px] border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 font-mono text-[11px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)]"
                            />
                            <HtkButton
                              variant="outline"
                              className="h-7 px-1.5 text-[10.5px]"
                              title="Toggle frame payload type"
                              onClick={() => toggleFrameType(position)}
                            >
                              {frame.binaryBase64 !== '' ? 'Base64' : 'Text'}
                            </HtkButton>
                            <button
                              type="button"
                              aria-label={`Remove WebSocket frame ${position + 1}`}
                              onClick={() => removeFrame(position)}
                              className="flex h-7 items-center justify-center rounded-[4px] text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-danger)]"
                            >
                              <Trash2 size={11} />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                    {wsFrameProblem ? (
                      <Note tone="danger">{wsFrameProblem}</Note>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        </section>

        <section>
          <SectionTitle
            title="Pause conditions"
            description="Desktop-side filters · stored in ~/.htk/pause_conditions.json"
          />
          <div className="flex flex-wrap items-center gap-2">
            <Toggle
              label="Pause request (breakpoint)"
              checked={rule.pauseRequest}
              onChange={(value) => patch({ pauseRequest: value })}
            />
            <Toggle
              label="Pause response (breakpoint)"
              checked={rule.pauseResponse}
              onChange={(value) => patch({ pauseResponse: value })}
            />
          </div>
          <Note>
            Request pauses hold the request until the Paused panel continues or
            aborts it. Response pauses hold the buffered response after rules apply.
          </Note>

          {rule.pauseRequest ? (
            <div className="mt-3 space-y-2 border-l border-[var(--htk-hairline)] pl-2">
              <div className="flex items-center gap-2">
                <span className="text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-secondary)]">
                  Request conditions
                </span>
                <HtkButton
                  className="ml-auto h-6 text-[10.5px]"
                  variant="quiet"
                  onClick={() =>
                    clearConditions({
                      requestHeaders: [],
                      requestBodyContains: '',
                    })
                  }
                >
                  Clear request conditions
                </HtkButton>
              </div>
              <div>
                <span className={FIELD_LABEL_CLASS}>
                  Request headers to match
                </span>
                <HeaderRowsEditor
                  headers={conditions.requestHeaders}
                  onChange={(requestHeaders) => patchConditions({ requestHeaders })}
                  namePlaceholder="Header name"
                  valuePlaceholder="Value contains (empty = present)"
                />
              </div>
              <Field
                label="Request body contains (UTF-8 text)"
                value={conditions.requestBodyContains}
                onChange={(value) =>
                  patchConditions({ requestBodyContains: value })
                }
                placeholder="needle"
              />
              <Note>Request conditions apply only to request pauses.</Note>
            </div>
          ) : null}

          {rule.pauseResponse ? (
            <div className="mt-3 space-y-2 border-l border-[var(--htk-hairline)] pl-2">
              <div className="flex items-center gap-2">
                <span className="text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-secondary)]">
                  Response conditions
                </span>
                <HtkButton
                  className="ml-auto h-6 text-[10.5px]"
                  variant="quiet"
                  onClick={() =>
                    clearConditions({
                      responseHeaders: [],
                      responseBodyContains: '',
                      statusMin: null,
                      statusMax: null,
                    })
                  }
                >
                  Clear response conditions
                </HtkButton>
              </div>
              <div>
                <span className={FIELD_LABEL_CLASS}>
                  Response headers to match
                </span>
                <HeaderRowsEditor
                  headers={conditions.responseHeaders}
                  onChange={(responseHeaders) =>
                    patchConditions({ responseHeaders })
                  }
                  namePlaceholder="Header name"
                  valuePlaceholder="Value contains (empty = present)"
                />
              </div>
              <Field
                label="Response body contains (UTF-8 text)"
                value={conditions.responseBodyContains}
                onChange={(value) =>
                  patchConditions({ responseBodyContains: value })
                }
                placeholder="error"
              />
              <div className="grid grid-cols-[110px_110px_1fr] items-end gap-2">
                <NumberField
                  label="Status min"
                  value={conditions.statusMin}
                  allowEmpty
                  onChange={(value) => patchConditions({ statusMin: value })}
                  placeholder="100"
                />
                <NumberField
                  label="Status max"
                  value={conditions.statusMax}
                  allowEmpty
                  onChange={(value) => patchConditions({ statusMax: value })}
                  placeholder="599"
                />
                <span className="pb-1.5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  Inclusive 100..599; blank means unbounded. Applies only to
                  response pauses.
                </span>
              </div>
              <Note tone={pauseStatusProblem ? 'danger' : 'tertiary'}>
                {pauseStatusProblem ?? 'Status bounds are inclusive.'}
              </Note>
            </div>
          ) : null}

          {rule.pauseRequest || rule.pauseResponse ? (
            <div className="mt-3 space-y-1.5">
              <div className="flex items-end gap-2">
                <Field
                  className="flex-1"
                  label="URL contains (request and response pauses)"
                  value={conditions.urlContains}
                  onChange={(value) => patchConditions({ urlContains: value })}
                  placeholder="/admin"
                />
                <HtkButton
                  variant="quiet"
                  onClick={() =>
                    patch({
                      pauseConditions: null,
                    })
                  }
                >
                  Clear all
                </HtkButton>
              </div>
              <Note>
                The daemon pauses first; the desktop keeps the pause only when every
                condition matches. Header names are exact (case-insensitive),
                values/bodies/URLs are case-insensitive contains, and empty
                conditions always pause.
              </Note>
              <div className="whitespace-pre-wrap break-words font-mono text-[10.5px] leading-4 text-[var(--htk-text-tertiary)]">
                {pauseConditionsSummary(conditions)}
              </div>
            </div>
          ) : null}
        </section>

        <Note className="pb-2">
          Values are sent literally; macro/template placeholders are not expanded by
          the daemon. Pause conditions are desktop-only and kept beside rules.json so
          the daemon cannot drop them when it rewrites the document.
        </Note>
      </div>
    </div>
  );
}
