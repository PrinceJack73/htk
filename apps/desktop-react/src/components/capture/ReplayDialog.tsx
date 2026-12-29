import { useEffect, useRef, useState } from 'react';
import { Play, Plus, RotateCcw, X } from 'lucide-react';
import type { ExchangeRow, Header } from '@shared/contract';
import { Switch } from '@/components/motion/switch';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { CodeEditor } from '@/components/htk/CodeEditor';
import {
  bodyLanguage,
  bytesToBase64,
  bytesToText,
  isProbablyText,
  utf8ToBytes,
} from '@/lib/body-content';
import { decodeBase64, formatBytes } from '@/lib/format';
import {
  buildHeaderDraftOverrides,
  countHeaderDraftChanges,
  seedHeaderDraft,
  type HeaderDraftRow,
} from '@/lib/replay-draft';
import { cn } from '@/lib/utils';
import type { ReplayOverrides } from './ReplayBar';
import type { BlobCache } from './useBlobCache';
import { ActionButton, CaptureDialog, InlineError, SectionLabel } from './ui';

export type ReplayEditorFocus = 'request' | 'headers' | 'body';
type ReplayEditorTab = 'headers' | 'body';

const methodPattern = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function replayProblem(method: string, url: string): string | null {
  const trimmedMethod = method.trim();
  if (!trimmedMethod) return 'Request method is required.';
  if (!methodPattern.test(trimmedMethod)) return 'Request method contains invalid characters.';
  const trimmedUrl = url.trim();
  if (!trimmedUrl) return 'Request URL is required.';
  try {
    const parsed = new URL(trimmedUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'Request URL must start with http:// or https://.';
    }
  } catch {
    return 'Enter a valid absolute request URL.';
  }
  return null;
}

function inputClass(extra?: string): string {
  return cn(
    'h-8 rounded-md border border-[var(--htk-border-strong)] bg-[var(--htk-canvas)] px-2 font-mono text-[12px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-signal)] disabled:opacity-50',
    extra,
  );
}

export function ReplayDialog({
  row,
  blobCache,
  initialFocus,
  busy,
  status,
  onReplay,
  onClose,
}: {
  row: ExchangeRow;
  blobCache: BlobCache;
  initialFocus: ReplayEditorFocus;
  busy: boolean;
  status: string | null;
  onReplay: (overrides: ReplayOverrides) => Promise<void>;
  onClose: () => void;
}) {
  const [method, setMethod] = useState(row.method);
  const [url, setUrl] = useState(row.url);
  const [tab, setTab] = useState<ReplayEditorTab>(
    initialFocus === 'body' ? 'body' : 'headers',
  );

  const [headers, setHeaders] = useState<HeaderDraftRow[]>(() =>
    seedHeaderDraft(row.requestHeaders),
  );
  const nextHeaderId = useRef(0);
  const [headerFocusId, setHeaderFocusId] = useState<string | null>(null);
  const headerChanges = countHeaderDraftChanges(row, headers);
  const updateHeader = (id: string, patch: Partial<HeaderDraftRow>) => {
    setHeaders((current) =>
      current.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    );
  };
  const removeHeader = (id: string) => {
    setHeaders((current) => current.filter((item) => item.id !== id));
  };
  const resetHeader = (draft: HeaderDraftRow) => {
    if (draft.capturedIndex !== undefined) {
      updateHeader(draft.id, {
        name: draft.capturedName ?? '',
        value: draft.capturedValue ?? '',
        enabled: true,
      });
    } else {
      updateHeader(draft.id, { name: '', value: '', enabled: true });
    }
  };
  const addHeader = () => {
    const id = `new-${nextHeaderId.current++}`;
    setHeaders((current) => [...current, { id, name: '', value: '', enabled: true }]);
    setTab('headers');
    setHeaderFocusId(id);
  };

  const requestBlobId = row.requestBody?.blobId ?? null;
  useEffect(() => {
    if (requestBlobId) blobCache.loadBlob(requestBlobId);
  }, [requestBlobId, blobCache]);
  const blobEntry = blobCache.entryFor(requestBlobId);
  const bodyBase64 = blobEntry?.base64 ?? null;
  const bodyLoading = Boolean(requestBlobId && (!blobEntry || blobEntry.loading));
  const bodyError = blobEntry?.error ?? null;

  const [bodyPrimed, setBodyPrimed] = useState(!requestBlobId);
  const [bodyBaseline, setBodyBaseline] = useState('');
  const [bodyText, setBodyText] = useState('');
  const [bodyBinary, setBodyBinary] = useState(false);
  const [replaceBinary, setReplaceBinary] = useState(false);

  useEffect(() => {
    if (bodyPrimed) return;
    if (!requestBlobId) {
      setBodyPrimed(true);
      return;
    }
    if (!bodyBase64) return;
    const bytes = decodeBase64(bodyBase64);
    if (!isProbablyText(bytes)) {
      setBodyBinary(true);
      setBodyText('');
      setBodyBaseline('');
    } else {
      const text = bytesToText(bytes);
      setBodyBinary(false);
      setBodyText(text);
      setBodyBaseline(text);
    }
    setBodyPrimed(true);
  }, [bodyPrimed, bodyBase64, requestBlobId]);

  const bodyChanged =
    bodyPrimed && (bodyBinary ? replaceBinary : bodyText !== bodyBaseline);
  const contentType =
    headers.find((header) => header.enabled && header.name.trim().toLowerCase() === 'content-type')
      ?.value ?? '';

  const trimmedMethod = method.trim().toUpperCase();
  const trimmedUrl = url.trim();
  const problem = replayProblem(method, url);
  const methodChanged = trimmedMethod !== row.method.trim().toUpperCase();
  const urlChanged = trimmedUrl !== row.url;
  const changeCount =
    (methodChanged ? 1 : 0) +
    (urlChanged ? 1 : 0) +
    headerChanges +
    (bodyChanged ? 1 : 0);

  const resetAll = () => {
    setMethod(row.method);
    setUrl(row.url);
    setHeaders(seedHeaderDraft(row.requestHeaders));
    setHeaderFocusId(null);
    setReplaceBinary(false);
    if (bodyBinary) setBodyText('');
    else setBodyText(bodyBaseline);
  };

  const replay = async () => {
    if (busy || problem) return;
    const overrides: ReplayOverrides = {};
    if (methodChanged) overrides.method = trimmedMethod;
    if (urlChanged) overrides.url = trimmedUrl;
    const headerOverrides = buildHeaderDraftOverrides(row, headers);
    if (headerOverrides.headers !== undefined) overrides.headers = headerOverrides.headers;
    if (headerOverrides.removeHeaders !== undefined) {
      overrides.removeHeaders = headerOverrides.removeHeaders;
    }
    if (bodyChanged) {
      overrides.bodyBase64 = bytesToBase64(utf8ToBytes(bodyText));
    }
    await onReplay(overrides);
  };

  const failed = status?.startsWith('Replay failed');
  const capturedHeaders: Header[] = row.requestHeaders;

  return (
    <CaptureDialog
      title="Replay request"
      subtitle="Edit the method, URL, headers or request body, then send a fresh request to the origin."
      icon={<Play size={15} />}
      onClose={onClose}
      className="w-[900px]"
      footer={
        <>
          <div className="flex min-w-0 flex-1 items-center gap-2 font-mono text-[11px]">
            {busy ? (
              <span className="text-[var(--htk-text-secondary)]">Replaying…</span>
            ) : status ? (
              <span
                className="min-w-0 truncate"
                style={{
                  color: failed ? 'var(--htk-danger)' : 'var(--htk-text-secondary)',
                }}
                title={status}
              >
                {status}
              </span>
            ) : problem ? (
              <span className="min-w-0 truncate text-[var(--htk-warn)]" title={problem}>
                {problem}
              </span>
            ) : (
              <span className="min-w-0 truncate text-[var(--htk-text-tertiary)]">
                {changeCount === 0
                  ? 'No changes — sends the captured request unchanged'
                  : `${changeCount} ${changeCount === 1 ? 'change' : 'changes'}`}
              </span>
            )}
          </div>
          <ActionButton kind="quiet" onClick={resetAll} disabled={changeCount === 0 || busy}>
            <RotateCcw size={11} /> Reset all
          </ActionButton>
          <ActionButton kind="outline" onClick={onClose}>
            Close
          </ActionButton>
          <ActionButton kind="signal" onClick={() => void replay()} disabled={busy || Boolean(problem)}>
            <Play size={11} /> {busy ? 'Replaying…' : changeCount > 0 ? 'Replay with changes' : 'Replay'}
          </ActionButton>
        </>
      }
    >
      <div className="flex h-[min(650px,calc(100vh-190px))] min-h-0 flex-col">
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-4 py-2.5">
          <input
            aria-label="Request method"
            value={method}
            onChange={(event) => setMethod(event.target.value.toUpperCase())}
            spellCheck={false}
            className={inputClass('w-[88px] font-semibold uppercase text-[var(--htk-info)]')}
          />
          <input
            aria-label="Request URL"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            spellCheck={false}
            autoFocus={initialFocus !== 'request'}
            className={inputClass('min-w-[240px] flex-1')}
          />
        </div>

        <Tabs
          value={tab}
          onValueChange={(value) => setTab(value as ReplayEditorTab)}
          variant="underline"
          className="flex min-h-0 flex-1 flex-col"
        >
          <TabsList
            className="shrink-0 gap-0 border-b-0 px-4"
            wrapperClassName="shrink-0 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)]"
          >
            <TabsTrigger value="headers" className="min-h-9 px-2.5 text-[12px]">
              Headers{' '}
              <span className="ml-1 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                {headerChanges > 0 ? `${headerChanges} edited` : capturedHeaders.length}
              </span>
            </TabsTrigger>
            <TabsTrigger value="body" className="min-h-9 px-2.5 text-[12px]">
              Body{' '}
              <span className="ml-1 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                {bodyChanged
                  ? 'edited'
                  : row.requestBody
                    ? formatBytes(row.requestBodyBytes)
                    : 'none'}
              </span>
            </TabsTrigger>
          </TabsList>

          <div className="min-h-0 flex-1 overflow-hidden">
            <div
              className={cn(
                'h-full min-h-0 overflow-auto p-4',
                tab === 'headers' ? 'block' : 'hidden',
              )}
            >
              <div className="mb-2 flex items-center gap-2">
                <SectionLabel>Request headers</SectionLabel>
                {headerChanges > 0 ? (
                  <span className="rounded bg-[color-mix(in_srgb,var(--htk-warn)_15%,transparent)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--htk-warn)]">
                    {headerChanges} edited
                  </span>
                ) : null}
                <div className="ml-auto">
                  <ActionButton kind="outline" onClick={addHeader}>
                    <Plus size={11} /> Add header
                  </ActionButton>
                </div>
              </div>
              <div className="overflow-hidden rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
                {headers.length === 0 ? (
                  <div className="px-3 py-4 font-mono text-[11px] text-[var(--htk-text-tertiary)]">
                    No request headers. Add one to send it with the replay.
                  </div>
                ) : (
                  headers.map((draft) => {
                    const isNew = draft.capturedIndex === undefined;
                    const edited =
                      !isNew &&
                      (draft.name.trim() !== (draft.capturedName ?? '') ||
                        draft.value !== (draft.capturedValue ?? ''));
                    return (
                      <div
                        key={draft.id}
                        className={cn(
                          'grid h-8 grid-cols-[40px_minmax(150px,30%)_1fr_56px_52px] items-center border-b border-[var(--htk-hairline)] last:border-b-0',
                          !draft.enabled && 'opacity-55',
                        )}
                      >
                        <span
                          className="flex h-8 items-center justify-center"
                          title={draft.enabled ? 'Disable header for replay' : 'Enable header'}
                        >
                          <Switch
                            size="sm"
                            checked={draft.enabled}
                            onCheckedChange={(checked) => updateHeader(draft.id, { enabled: checked })}
                            ariaLabel={`Enable ${draft.capturedName ?? (draft.name || 'header')}`}
                          />
                        </span>
                        <input
                          autoFocus={headerFocusId === draft.id}
                          value={draft.name}
                          onChange={(event) => updateHeader(draft.id, { name: event.target.value })}
                          placeholder="header name"
                          spellCheck={false}
                          className="h-8 border-l border-[var(--htk-hairline)] bg-transparent px-2 font-mono text-[11px] text-[var(--htk-info)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:bg-[var(--htk-raised)]"
                        />
                        <input
                          value={draft.value}
                          onChange={(event) => updateHeader(draft.id, { value: event.target.value })}
                          placeholder={isNew ? 'value' : undefined}
                          spellCheck={false}
                          className="h-8 border-l border-[var(--htk-hairline)] bg-transparent px-2 font-mono text-[11px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:bg-[var(--htk-raised)]"
                        />
                        <span className="px-1 text-right font-mono text-[9px] uppercase">
                          {!draft.enabled ? (
                            <span className="text-[var(--htk-danger)]">removed</span>
                          ) : isNew && (draft.name.trim() || draft.value) ? (
                            <span className="text-[var(--htk-info)]">new</span>
                          ) : edited ? (
                            <span className="text-[var(--htk-warn)]">edited</span>
                          ) : null}
                        </span>
                        <span className="flex items-center justify-end pr-1">
                          <button
                            type="button"
                            title="Reset header"
                            onClick={() => resetHeader(draft)}
                            className="flex h-5 w-5 items-center justify-center rounded text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
                          >
                            <RotateCcw size={11} />
                          </button>
                          <button
                            type="button"
                            title={`Remove ${draft.capturedName ?? 'header'}`}
                            onClick={() => removeHeader(draft.id)}
                            className="flex h-5 w-5 items-center justify-center rounded text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-danger)]"
                          >
                            <X size={11} />
                          </button>
                        </span>
                      </div>
                    );
                  })
                )}
              </div>
              <div className="mt-2 text-[10px] leading-4 text-[var(--htk-text-tertiary)]">
                Hop-by-hop headers such as Host and Content-Length are rebuilt automatically when
                replaying. Disabled or removed headers are dropped from the sent request.
              </div>
            </div>

            <div
              className={cn(
                'h-full min-h-0 flex-col p-4',
                tab === 'body' ? 'flex' : 'hidden',
              )}
            >
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <SectionLabel>Request body</SectionLabel>
                {bodyChanged ? (
                  <span className="rounded bg-[color-mix(in_srgb,var(--htk-warn)_15%,transparent)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--htk-warn)]">
                    edited
                  </span>
                ) : null}
                {contentType ? (
                  <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                    {contentType}
                  </span>
                ) : null}
                {bodyBinary && !replaceBinary ? (
                  <ActionButton
                    kind="outline"
                    className="ml-auto"
                    onClick={() => {
                      setReplaceBinary(true);
                      setBodyText('');
                    }}
                  >
                    Replace with text
                  </ActionButton>
                ) : bodyChanged ? (
                  <ActionButton
                    kind="quiet"
                    className="ml-auto"
                    onClick={() => {
                      if (bodyBinary) {
                        setReplaceBinary(false);
                        setBodyText('');
                      } else {
                        setBodyText(bodyBaseline);
                      }
                    }}
                  >
                    <RotateCcw size={11} /> Restore body
                  </ActionButton>
                ) : null}
              </div>

              {bodyError ? (
                <div className="space-y-2">
                  <InlineError>Could not load request body: {bodyError}</InlineError>
                  <ActionButton
                    kind="outline"
                    onClick={() => requestBlobId && blobCache.loadBlob(requestBlobId, true)}
                  >
                    Retry
                  </ActionButton>
                </div>
              ) : bodyLoading && !bodyBase64 ? (
                <div className="flex flex-1 items-center justify-center font-mono text-[12px] text-[var(--htk-text-tertiary)]">
                  Loading request body…
                </div>
              ) : bodyBinary && !replaceBinary ? (
                <div className="flex flex-1 flex-col items-center justify-center rounded-md border border-dashed border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-6 text-center">
                  <div className="text-[12px] text-[var(--htk-text-secondary)]">
                    This request body is binary ({formatBytes(row.requestBodyBytes)}).
                  </div>
                  <div className="mt-1 max-w-[460px] text-[11px] leading-5 text-[var(--htk-text-tertiary)]">
                    Text editing is disabled so binary bytes are not corrupted. Replay resends the
                    captured body unchanged, or replace it with a new text body.
                  </div>
                </div>
              ) : (
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border border-[var(--htk-hairline)]">
                  {!row.requestBody && bodyText.length === 0 ? (
                    <div className="shrink-0 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-1.5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                      No captured request body. Type below to send a new body with this replay.
                    </div>
                  ) : null}
                  <div className="min-h-0 flex-1">
                    <CodeEditor
                      key={`${row.id}-replay-body-${replaceBinary ? 'replacement' : 'original'}`}
                      value={bodyText}
                      language={bodyLanguage(contentType, bodyText)}
                      onChange={setBodyText}
                      ariaLabel="Replay request body editor"
                      className="h-full"
                    />
                  </div>
                </div>
              )}
            </div>
          </div>
        </Tabs>
      </div>
    </CaptureDialog>
  );
}
