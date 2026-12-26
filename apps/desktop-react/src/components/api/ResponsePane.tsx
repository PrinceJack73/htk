import { useEffect, useMemo, useRef, useState } from 'react';
import { Download, GitCompare, Pencil, RefreshCw } from 'lucide-react';
import type { ApiWorkspace } from '@/lib/use-api';
import { bodyImpliedContentType } from '@/lib/api-model';
import { base64ToBytes, bytesToBase64, bytesToUtf8 } from '@/lib/api/encoding';
import { BodyViewer } from '@/components/htk/BodyViewer';
import { CopyButton } from '@/components/motion/copy-button';
import { SizeHover, TimingHover } from '@/components/htk/ResponseMeta';
import { ResponseDiffDialog } from '@/components/dialogs/ResponseDiffDialog';
import { CodeEditor } from '@/components/htk/CodeEditor';
import {
  decodeBase64,
  formatBytes,
  formatDuration,
  headerValue,
  looksBinary,
  statusTone,
} from '@/lib/format';
import { cn } from '@/lib/utils';
import { Button, IconButton, Notice, UnderlineTabs } from './ui';
import { SessionPanel } from './SessionPanel';
import { GraphqlResponseSummary } from './GraphqlResponseSummary';
import { apiResponseSizes, totalTimingMs } from '@/lib/response-insights';

type ResponseTab = 'body' | 'headers' | 'trailers';

function extensionFor(contentType: string): string {
  const type = contentType.toLowerCase();
  if (type.includes('json')) return 'json';
  if (type.includes('html')) return 'html';
  if (type.includes('xml')) return 'xml';
  if (type.includes('csv')) return 'csv';
  if (type.includes('javascript')) return 'js';
  if (type.startsWith('text/')) return 'txt';
  return 'bin';
}

export function ResponsePane({ workspace }: { workspace: ApiWorkspace }) {
  const [tab, setTab] = useState<ResponseTab>('body');
  const [saveStatus, setSaveStatus] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [editedText, setEditedText] = useState('');
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffPrevious, setDiffPrevious] = useState<import('@shared/contract').ApiSendResponse | null>(null);
  const lastResponsesRef = useRef<Map<string, import('@shared/contract').ApiSendResponse>>(new Map());
  const response = workspace.response;
  const request = workspace.selectedRequest;
  const responseSizes = useMemo(
    () => (response && request ? apiResponseSizes(request, response) : null),
    [request, response],
  );
  const incremental = workspace.graphqlIncremental;
  const contentType = response ? headerValue(response.headers, 'content-type') : '';
  const isBinary = useMemo(
    () => (response ? looksBinary(decodeBase64(response.bodyBase64)) : false),
    [response],
  );
  const bodyText = useMemo(
    () => (response && !isBinary ? bytesToUtf8(base64ToBytes(response.bodyBase64)) : ''),
    [response, isBinary],
  );

  useEffect(() => {
    setEditing(false);
    setSaveStatus(null);
    const requestId = workspace.selectedRequestId;
    if (!response || !requestId) {
      setDiffPrevious(null);
      return;
    }
    const previous = lastResponsesRef.current.get(requestId);
    if (previous && previous !== response) setDiffPrevious(previous);
    else setDiffPrevious(null);
    lastResponsesRef.current.set(requestId, response);
  }, [response, workspace.selectedRequestId]);

  useEffect(() => {
    if (!response) return;
    if (response.trailers.length > 0) {
      // Keep current tab; nothing to force.
    }
  }, [response]);

  const saveBody = async () => {
    if (!response) return;
    try {
      const ext = extensionFor(contentType);
      const path = await window.htk.dialogs.saveFile(
        `response-${response.status || 'body'}.${ext}`,
        response.bodyBase64,
      );
      if (path) setSaveStatus(`Saved to ${path}`);
    } catch (err) {
      setSaveStatus(`Could not save body: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const applyEditedToRequest = () => {
    if (!request) return;
    const json = contentType.toLowerCase().includes('json');
    workspace.updateSelectedRequest((current) => ({
      ...current,
      body: {
        ...current.body,
        mode: json ? 'json' : editableMode(current.body.mode),
        text: editedText,
      },
    }));
    setEditing(false);
    workspace.setNotice('Response body copied to the request body');
  };

  const editableMode = (current: 'none' | 'raw' | 'json' | 'base64' | 'multipart' | 'graphql' | 'grpc' | 'websocket' | 'socketio' | 'mqtt') =>
    current === 'json' ? 'json' : 'raw';

  const pluginSelection =
    request &&
    (request.requestPluginIds.length > 0 || request.responsePluginIds.length > 0)
      ? `Plugin selections on this request: ${request.requestPluginIds.length} request / ${request.responsePluginIds.length} response.`
      : null;

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-[var(--htk-canvas)]">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3">
        <span className="text-[11px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
          Response
        </span>
        {response ? (
          <>
            <span
              className="font-mono text-[11px] font-medium"
              style={{ color: statusTone(response.status) }}
            >
              {response.status || 'error'}
            </span>
            <TimingHover
              totalMs={response.durationMs}
              timing={response.timings}
              certificate={response.certificate}
              className="font-mono text-[11px] text-[var(--htk-text-secondary)]"
            >
              {formatDuration(response.durationMs)}
            </TimingHover>
            {responseSizes ? (
              <SizeHover
                sizes={responseSizes}
                className="font-mono text-[11px] text-[var(--htk-text-secondary)]"
              >
                {formatBytes(responseSizes.responseTotal)}
              </SizeHover>
            ) : null}
            {response.protocol ? (
              <span className="rounded border border-[var(--htk-hairline)] px-1 font-mono text-[10px] uppercase text-[var(--htk-info)]">
                {response.protocol}
              </span>
            ) : null}
            {response.redirectCount > 0 ? (
              <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                {response.redirectCount} redirect{response.redirectCount === 1 ? '' : 's'}
              </span>
            ) : null}
            <div className="ml-auto flex items-center gap-0.5">
              <CopyButton
                key={`url-${response.finalUrl}-${response.durationMs}`}
                value={response.finalUrl || ''}
                label="Copy final URL"
                showLabel={false}
              />
              <CopyButton
                key={`body-${response.finalUrl}-${response.durationMs}`}
                value={() => (isBinary ? response.bodyBase64 : bodyText)}
                label="Copy body"
                showLabel={false}
                disabled={!response.bodyBase64}
              />
              <IconButton
                label="Save response body"
                disabled={!response.bodyBase64}
                onClick={() => void saveBody()}
              >
                <Download size={13} />
              </IconButton>
              {diffPrevious && request ? (
                <IconButton label="Diff with previous response" onClick={() => setDiffOpen(true)}>
                  <GitCompare size={13} />
                </IconButton>
              ) : null}
              <IconButton
                label="Send request again"
                disabled={!workspace.selectedRequest}
                onClick={() => void workspace.send()}
              >
                <RefreshCw size={13} />
              </IconButton>
            </div>
          </>
        ) : null}
      </div>

      <SessionPanel workspace={workspace} />

      {pluginSelection ? (
        <div className="shrink-0 px-3 py-1.5">
          <Notice tone="info">{pluginSelection}</Notice>
        </div>
      ) : null}
      {workspace.scriptError && response ? (
        <div className="shrink-0 px-3 py-1.5">
          <Notice tone="danger">{workspace.scriptError}</Notice>
        </div>
      ) : null}
      {saveStatus ? (
        <div className="shrink-0 px-3 py-1.5">
          <Notice tone="signal" onDismiss={() => setSaveStatus(null)}>
            {saveStatus}
          </Notice>
        </div>
      ) : null}

      {workspace.sending && !(response && incremental) ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 text-[12px] text-[var(--htk-text-secondary)]">
          <div>{workspace.cancelling ? 'Cancelling…' : 'Sending…'}</div>
          <Button
            size="sm"
            variant="outline"
            disabled={workspace.cancelling}
            onClick={workspace.cancelSend}
            title="Cancel the active request and any script sub-requests"
          >
            Cancel request
          </Button>
        </div>
      ) : workspace.sendCancelled && !(response && incremental) ? (
        <div className="flex-1 overflow-auto p-3">
          <Notice tone="warn">
            Request cancelled. Any active script and nested requests were stopped.
          </Notice>
        </div>
      ) : workspace.sendError ? (
        <div className="flex-1 overflow-auto p-3">
          <Notice tone="danger">{workspace.sendError}</Notice>
        </div>
      ) : !response ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-1 p-8 text-center">
          <div className="text-[13px] font-medium text-[var(--htk-text-secondary)]">
            No response yet
          </div>
          <div className="text-[12px] text-[var(--htk-text-tertiary)]">
            Send the request to inspect status, headers and body.
          </div>
        </div>
      ) : (
        <>
          {response.error ? (
            <div className="shrink-0 border-b border-[color-mix(in_srgb,var(--htk-danger)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-danger)_8%,transparent)] px-3 py-1.5 font-mono text-[11px] text-[var(--htk-danger)]">
              {response.error}
            </div>
          ) : null}
          {request?.body.mode === 'graphql' && incremental ? (
            <div className="flex shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-1.5">
              {incremental.active ? (
                <span className="h-3 w-3 shrink-0 animate-spin rounded-full border border-[var(--htk-hairline)] border-t-[var(--htk-signal)]" />
              ) : (
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full"
                  style={{
                    backgroundColor: incremental.cancelled
                      ? 'var(--htk-warn)'
                      : 'var(--htk-signal)',
                  }}
                />
              )}
              <span className="shrink-0 text-[11px] font-medium text-[var(--htk-text-primary)]">
                {incremental.active
                  ? incremental.hasNext
                    ? 'Streaming incremental GraphQL response'
                    : 'Finishing incremental GraphQL response'
                  : incremental.cancelled
                    ? 'Incremental stream cancelled'
                    : response.error
                      ? 'Incremental GraphQL response failed'
                      : 'Incremental GraphQL response complete'}
              </span>
              <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-[var(--htk-text-secondary)]">
                {incremental.transport === 'multipart'
                  ? 'multipart/mixed'
                  : incremental.transport === 'sse'
                    ? 'text/event-stream'
                    : 'JSON'}{' '}
                · {incremental.patchCount} patch
                {incremental.patchCount === 1 ? '' : 'es'}
                {incremental.hasNext ? ' · hasNext' : ''}
                {incremental.labels.length > 0
                  ? ` · labels: ${incremental.labels.join(', ')}`
                  : ''}
                {incremental.errorCount > 0
                  ? ` · ${incremental.errorCount} error${incremental.errorCount === 1 ? '' : 's'}`
                  : ''}
                {incremental.malformedCount > 0
                  ? ` · ${incremental.malformedCount} malformed frame${incremental.malformedCount === 1 ? '' : 's'}`
                  : ''}
                {incremental.route
                  ? ` · ${incremental.route === 'proxy' ? 'daemon proxy' : 'direct'}`
                  : ''}
              </span>
              {incremental.lastWarning ? (
                <span
                  className="max-w-[220px] shrink-0 truncate font-mono text-[10px] text-[var(--htk-warn)]"
                  title={incremental.lastWarning}
                >
                  {incremental.lastWarning}
                </span>
              ) : null}
              {incremental.active ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={workspace.cancelling}
                  onClick={workspace.cancelSend}
                  title="Cancel the incremental response stream"
                >
                  {workspace.cancelling ? 'Cancelling…' : 'Cancel'}
                </Button>
              ) : null}
            </div>
          ) : null}
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
            <UnderlineTabs
              value={tab}
              onChange={(value) => setTab(value as ResponseTab)}
              options={[
                { value: 'body', label: 'Body' },
                { value: 'headers', label: 'Headers', count: response.headers.length },
                {
                  value: 'trailers',
                  label: 'Trailers',
                  count: response.trailers.length || undefined,
                },
              ]}
              className="border-b-0"
            />
            {tab === 'body' && !isBinary ? (
              <div className="flex items-center gap-1 pr-2">
                {editing ? (
                  <>
                    <Button size="xs" variant="signal" onClick={applyEditedToRequest}>
                      Set as request body
                    </Button>
                    <Button
                      size="xs"
                      variant="quiet"
                      onClick={() => {
                        setEditedText(bodyText);
                        setEditing(false);
                      }}
                    >
                      Cancel
                    </Button>
                  </>
                ) : (
                  <Button
                    size="xs"
                    variant="quiet"
                    onClick={() => {
                      setEditedText(bodyText);
                      setEditing(true);
                    }}
                  >
                    <Pencil size={11} /> Edit
                  </Button>
                )}
              </div>
            ) : null}
          </div>
          <div className="min-h-0 flex-1 overflow-auto">
            {tab === 'body' ? (
              editing ? (
                <div className="h-full min-h-[200px] overflow-hidden">
                  <CodeEditor
                    value={editedText}
                    language={contentType.toLowerCase().includes('json') ? 'json' : 'plaintext'}
                    onChange={setEditedText}
                    ariaLabel="Edited response body"
                  />
                </div>
              ) : (
                <div className="flex h-full min-h-0 flex-col">
                  {request?.body.mode === 'graphql' ? (
                    <GraphqlResponseSummary
                      status={response.status}
                      bodyBase64={response.bodyBase64}
                      schema={workspace.graphqlSchema}
                      query={request.body.text}
                      operationName={request.body.operationName}
                    />
                  ) : null}
                  <div className="min-h-0 flex-1">
                    <BodyViewer
                      base64={response.bodyBase64}
                      contentType={contentType}
                      emptyLabel="Response body is empty"
                      jsonTree
                    />
                  </div>
                </div>
              )
            ) : tab === 'headers' ? (
              <div className="divide-y divide-[var(--htk-hairline)]">
                {response.headers.length === 0 ? (
                  <div className="p-4 text-[12px] text-[var(--htk-text-tertiary)]">
                    No response headers.
                  </div>
                ) : (
                  response.headers.map((header, index) => (
                    <div
                      key={`${header.name}-${index}`}
                      className="grid grid-cols-[minmax(120px,32%)_1fr] gap-3 px-3 py-1.5"
                    >
                      <span className="htk-data break-all text-[var(--htk-info)]">
                        {header.name}
                      </span>
                      <span className="htk-data break-all text-[var(--htk-text-primary)]">
                        {header.value}
                      </span>
                    </div>
                  ))
                )}
              </div>
            ) : response.trailers.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-1 p-8 text-center">
                <div className="text-[13px] text-[var(--htk-text-secondary)]">
                  No trailers
                </div>
                <div className="text-[12px] text-[var(--htk-text-tertiary)]">
                  The response ended without HTTP trailers.
                </div>
              </div>
            ) : (
              <div className="divide-y divide-[var(--htk-hairline)]">
                {response.trailers.map((header, index) => (
                  <div
                    key={`${header.name}-${index}`}
                    className="grid grid-cols-[minmax(120px,32%)_1fr] gap-3 px-3 py-1.5"
                  >
                    <span className="htk-data break-all text-[var(--htk-info)]">
                      {header.name}
                    </span>
                    <span className="htk-data break-all text-[var(--htk-text-primary)]">
                      {header.value}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
      {diffOpen && diffPrevious && response && request ? (
        <ResponseDiffDialog
          previous={{
            method: request.method,
            url: request.url,
            status: diffPrevious.status,
            durationMs: diffPrevious.durationMs,
            responseHeaders: diffPrevious.headers,
          }}
          current={{
            method: request.method,
            url: request.url,
            status: response.status,
            durationMs: response.durationMs,
            responseHeaders: response.headers,
          }}
          previousBody={bytesToUtf8(base64ToBytes(diffPrevious.bodyBase64))}
          currentBody={bytesToUtf8(base64ToBytes(response.bodyBase64))}
          onClose={() => setDiffOpen(false)}
        />
      ) : null}
    </div>
  );
}

// Keep helpers referenced for future response-edit extensions.
void bodyImpliedContentType;
void bytesToBase64;
void cn;
