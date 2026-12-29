import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownToLine,
  Braces,
  Cookie,
  Copy,
  FileJson,
  KeyRound,
  MoreHorizontal,
  Pencil,
  Play,
  Search,
  Send,
  ShieldCheck,
} from 'lucide-react';
import type {
  AppInfo,
  DaemonState,
  ExchangeRow,
  Header,
  ReplayParams,
  SessionRow,
} from '@shared/contract';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { CopyButton } from '@/components/motion/copy-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/motion/dropdown-menu';
import { MethodPill } from '@/components/htk/MethodPill';
import { StatusDot } from '@/components/htk/StatusDot';
import {
  EMPTY_ANNOTATION,
  type ExchangeAnnotation,
} from '@/lib/capture-filter';
import {
  buildCurlCommand,
  headerValueOf,
  headersToRecord,
  jwtFromHeaders,
  withJarCookieHeader,
  parseJarCookies,
  type JwtToken,
  type SnippetRequest,
} from '@/lib/capture-request';
import type { ContractRequest } from '@/lib/capture-openapi';
import type { ProtoSchema } from '@/lib/capture-proto';
import { APP_VERSION } from '@/lib/app-version';
import { bytesToText } from '@/lib/body-content';
import { decodeBase64, formatBytes, formatDuration, formatTime, splitUrl, statusTone } from '@/lib/format';
import type { CaptureWorkspace } from '@/lib/use-capture';
import { BodyTab } from './BodyTab';
import { SizeHover, TimingHover } from '@/components/htk/ResponseMeta';
import { exchangeSizes, exchangeTiming } from '@/lib/response-insights';
import { CodeSnippetDialog } from './CodeSnippetDialog';
import { CookieJarDialog } from './CookieJarDialog';
import { ExplainDialog } from './ExplainDialog';
import { FramesTab } from './FramesTab';
import { HeadersTab } from './HeadersTab';
import { JwtDialog } from './JwtDialog';
import { OpenApiDialog } from './OpenApiDialog';
import { OverviewTab } from './OverviewTab';
import { ProtoSchemaDialog } from './ProtoSchemaDialog';
import { ReplayDialog, type ReplayEditorFocus } from './ReplayDialog';
import { ResponseDiffDialog } from './ResponseDiffDialog';
import { ShareReportDialog } from './ShareReportDialog';
import { SseTab } from './SseTab';
import { TrailersTab } from './TrailersTab';
import type { ReplayOverrides } from './ReplayBar';
import { ActionButton, EmptyState, IconAction, InlineError, InlineNote, actionClass } from './ui';
import type { BlobCache } from './useBlobCache';
import { cn } from '@/lib/utils';

export interface CapturedApiDraft {
  method: string;
  url: string;
  headers: Header[];
  bodyBase64: string;
}

type InspectorTab = 'overview' | 'headers' | 'body' | 'frames' | 'events' | 'trailers';

type ActiveDialog =
  | { kind: 'cookies' }
  | { kind: 'jwt'; token: JwtToken }
  | { kind: 'code'; request: SnippetRequest }
  | {
      kind: 'share';
      requestBody: string | null;
      responseBody: string | null;
    }
  | { kind: 'diff' }
  | { kind: 'openapi'; request: ContractRequest }
  | { kind: 'explain'; responseBody: string }
  | { kind: 'proto' }
  | { kind: 'replay'; focus: ReplayEditorFocus };

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.replace(/^Error invoking remote method '[^']+': /, '');
  }
  return String(error);
}

function isMqtt(row: ExchangeRow): boolean {
  const protocol = row.httpVersion.toLowerCase();
  return protocol === 'mqtt' || protocol === 'mqtts';
}

function isMqttTls(row: ExchangeRow): boolean {
  return row.httpVersion.toLowerCase() === 'mqtts';
}

function isWebSocket(row: ExchangeRow): boolean {
  if (isMqtt(row)) return false;
  return (
    row.status === 101 ||
    headerValueOf(row.responseHeaders, 'upgrade')?.toLowerCase() === 'websocket'
  );
}

function isEventStream(row: ExchangeRow): boolean {
  const contentType = headerValueOf(row.responseHeaders, 'content-type');
  if (!contentType) return false;
  return contentType.split(';')[0].trim().toLowerCase() === 'text/event-stream';
}

function hasTrailers(row: ExchangeRow): boolean {
  return row.trailers.length > 0 || row.requestTrailers.length > 0;
}

function isHttp2(row: ExchangeRow): boolean {
  const protocol = row.httpVersion.toLowerCase();
  return protocol === 'h2' || protocol.startsWith('http/2');
}

function isHttp3(row: ExchangeRow): boolean {
  const protocol = row.httpVersion.toLowerCase();
  return protocol === 'h3' || protocol.startsWith('http/3');
}

function ProtoBadge({ label, color }: { label: string; color: string }) {
  return (
    <span
      className="inline-flex h-[18px] shrink-0 items-center rounded-[3px] px-1.5 font-mono text-[10px] font-medium leading-none"
      style={{
        color,
        backgroundColor: `color-mix(in srgb, ${color} 10%, transparent)`,
        border: `1px solid color-mix(in srgb, ${color} 25%, transparent)`,
      }}
    >
      {label}
    </span>
  );
}

export function CaptureInspector({
  workspace,
  row,
  rows,
  daemon,
  session,
  annotation,
  onSaveAnnotation,
  blobCache,
  protoSource,
  protoSchema,
  protoMessage,
  onProtoSchemaApply,
  onSelectExchange,
  onSendToApi,
  appInfo,
}: {
  workspace: CaptureWorkspace;
  row: ExchangeRow | null;
  rows: ExchangeRow[];
  daemon: DaemonState | null;
  session: SessionRow | null;
  annotation: ExchangeAnnotation;
  onSaveAnnotation: (rowId: string, note: string, tags: string[]) => Promise<void>;
  blobCache: BlobCache;
  protoSource: string;
  protoSchema: ProtoSchema | null;
  protoMessage: string;
  onProtoSchemaApply: (source: string, message: string) => Promise<void>;
  onSelectExchange: (id: string) => void;
  onSendToApi?: (draft: CapturedApiDraft) => void | Promise<void>;
  appInfo: AppInfo | null;
}) {
  const [tab, setTab] = useState<InspectorTab>('body');
  const [replayBusy, setReplayBusy] = useState(false);
  const [replayStatus, setReplayStatus] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dialog, setDialog] = useState<ActiveDialog | null>(null);
  const [contractSource, setContractSource] = useState('');
  const noticeTimer = useRef<number | null>(null);

  const jwt = useMemo(() => (row ? jwtFromHeaders(row.requestHeaders) : null), [row]);

  const availableTabs = useMemo<InspectorTab[]>(() => {
    if (!row) return [];
    const list: InspectorTab[] = ['overview', 'headers', 'body'];
    if (isWebSocket(row)) list.push('frames');
    if (isEventStream(row)) list.push('events');
    if (hasTrailers(row)) list.push('trailers');
    return list;
  }, [row]);

  useEffect(() => {
    setReplayStatus(null);
    setReplayBusy(false);
    setActionError(null);
    setNotice(null);
    setActionBusy(null);
    setDialog(null);
  }, [row?.id]);

  useEffect(() => {
    if (row && !availableTabs.includes(tab)) {
      setTab('body');
    }
  }, [row, availableTabs, tab]);

  useEffect(
    () => () => {
      if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    },
    [],
  );

  const flash = useCallback((message: string) => {
    setNotice(message);
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 1600);
  }, []);

  const handleReplay = useCallback(
    async (overrides: ReplayOverrides) => {
      if (!row || replayBusy) return;
      setReplayBusy(true);
      setReplayStatus(null);
      try {
        const params: ReplayParams = { exchangeId: row.id };
        if (overrides.method !== undefined) params.method = overrides.method;
        if (overrides.url !== undefined) params.url = overrides.url;
        if (overrides.headers !== undefined) params.headers = overrides.headers;
        if (overrides.removeHeaders !== undefined) params.removeHeaders = overrides.removeHeaders;
        if (overrides.bodyBase64 !== undefined) params.bodyBase64 = overrides.bodyBase64;
        const result = await window.htk.capture.replay(params);
        if (result.status > 0) {
          setReplayStatus(
            `Replay → ${result.status} in ${Math.round(result.durationMs)} ms`,
          );
        } else {
          setReplayStatus('Replay sent');
        }
      } catch (err) {
        setReplayStatus(`Replay failed: ${describeError(err)}`);
      } finally {
        setReplayBusy(false);
      }
    },
    [row, replayBusy],
  );

  const reportCopyError = useCallback((err: unknown) => {
    setActionError(`Could not copy: ${describeError(err)}`);
  }, []);

  const copyCurl = useCallback(async () => {
    if (!row) return;
    try {
      await navigator.clipboard.writeText(
        buildCurlCommand({
          method: row.method,
          url: row.url,
          headers: headersToRecord(row.requestHeaders),
        }),
      );
      flash('Copied as cURL');
    } catch (err) {
      setActionError(`Could not copy: ${describeError(err)}`);
    }
  }, [row, flash]);

  const responseBodyText = useMemo(() => {
    if (!row?.responseBody?.blobId || dialog?.kind !== 'explain') return '';
    const entry = blobCache.entryFor(row.responseBody.blobId);
    if (!entry?.base64) return '';
    return bytesToText(decodeBase64(entry.base64));
  }, [row, dialog, blobCache]);

  const openProto = () => {
    if (row?.responseBody?.blobId) blobCache.loadBlob(row.responseBody.blobId);
    setDialog({ kind: 'proto' });
  };

  const openCode = async () => {
    if (!row || actionBusy) return;
    setActionBusy('code');
    setActionError(null);
    try {
      const body = row.requestBody?.blobId
        ? await blobCache.fetchBlobText(row.requestBody.blobId)
        : null;
      setDialog({
        kind: 'code',
        request: {
          method: row.method,
          url: row.url,
          headers: headersToRecord(row.requestHeaders),
          body,
          status: row.status,
        },
      });
    } catch (err) {
      setActionError(`Could not load request body: ${describeError(err)}`);
    } finally {
      setActionBusy(null);
    }
  };

  const openShare = async () => {
    if (!row || actionBusy) return;
    setActionBusy('share');
    setActionError(null);
    try {
      const [requestBody, responseBody] = await Promise.all([
        row.requestBody?.blobId
          ? blobCache.fetchBlobText(row.requestBody.blobId)
          : Promise.resolve(null),
        row.responseBody?.blobId
          ? blobCache.fetchBlobText(row.responseBody.blobId)
          : Promise.resolve(null),
      ]);
      setDialog({ kind: 'share', requestBody, responseBody });
    } catch (err) {
      setActionError(`Could not load bodies for the report: ${describeError(err)}`);
    } finally {
      setActionBusy(null);
    }
  };

  const openContract = async () => {
    if (!row || actionBusy) return;
    setActionBusy('contract');
    setActionError(null);
    try {
      const [requestBody, responseBody] = await Promise.all([
        row.requestBody?.blobId
          ? blobCache.fetchBlobText(row.requestBody.blobId)
          : Promise.resolve(null),
        row.responseBody?.blobId
          ? blobCache.fetchBlobText(row.responseBody.blobId)
          : Promise.resolve(null),
      ]);
      setDialog({
        kind: 'openapi',
        request: {
          method: row.method,
          url: row.url,
          status: row.status,
          requestHeaders: row.requestHeaders,
          responseHeaders: row.responseHeaders,
          requestBody,
          responseBody,
        },
      });
    } catch (err) {
      setActionError(`Could not load bodies for contract validation: ${describeError(err)}`);
    } finally {
      setActionBusy(null);
    }
  };

  const openExplain = async () => {
    if (!row || actionBusy) return;
    setActionBusy('explain');
    setActionError(null);
    let responseBody = '';
    try {
      if (row.responseBody?.blobId) {
        responseBody = await blobCache.fetchBlobText(row.responseBody.blobId);
      }
    } catch {
      // Diagnosis still works from status and headers when the blob is gone.
      responseBody = '';
    }
    setDialog({ kind: 'explain', responseBody });
    setActionBusy(null);
  };

  const sendToApi = async () => {
    if (!row || !onSendToApi || actionBusy) return;
    setActionBusy('api');
    setActionError(null);
    try {
      const bodyBase64 = row.requestBody?.blobId
        ? await blobCache.fetchBlobBase64(row.requestBody.blobId)
        : '';
      const host = splitUrl(row.url).host;
      let headers = row.requestHeaders;
      try {
        const raw = await window.htk.storage.read('cookies.json');
        const jar = parseJarCookies(raw);
        headers = withJarCookieHeader(headers, host, jar);
      } catch {
        // A missing or unreadable jar must not block Send to API.
      }
      await onSendToApi({
        method: row.method,
        url: row.url,
        headers,
        bodyBase64,
      });
      flash('Sent to API client');
    } catch (err) {
      setActionError(`Send to API failed: ${describeError(err)}`);
    } finally {
      setActionBusy(null);
    }
  };

  if (!row) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-[var(--htk-surface)]">
        <EmptyState
          title="Select a request to inspect"
          detail="Headers, bodies and timing details appear here for the selected exchange."
        />
      </div>
    );
  }

  const parts = splitUrl(row.url);
  const statusColor = statusTone(row.status);
  const ws = isWebSocket(row);
  const mqtt = isMqtt(row);
  const mqttTls = isMqttTls(row);
  const sse = isEventStream(row);
  const responseBodyTextForOverview =
    row.responseBody?.blobId && blobCache.entryFor(row.responseBody.blobId)?.base64
      ? bytesToText(decodeBase64(blobCache.entryFor(row.responseBody.blobId)!.base64!))
      : '';
  const currentTab: InspectorTab = availableTabs.includes(tab) ? tab : 'body';

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--htk-surface)]">
      <div className="shrink-0 border-b border-[var(--htk-hairline)] px-3 pb-2 pt-2.5">
        <div className="flex items-center gap-2">
          <MethodPill method={row.method} />
          {isHttp2(row) ? <ProtoBadge label="H2" color="var(--htk-signal)" /> : null}
          {isHttp3(row) ? <ProtoBadge label="H3" color="var(--htk-info)" /> : null}
          {ws ? <ProtoBadge label="WS" color="var(--htk-info)" /> : null}
          {mqtt ? (
            <ProtoBadge
              label={mqttTls ? 'MQTT·TLS' : 'MQTT'}
              color="var(--htk-info)"
            />
          ) : null}
          {sse ? <ProtoBadge label="SSE" color="var(--htk-info)" /> : null}
          <h2
            className="htk-data min-w-0 flex-1 truncate text-[var(--htk-text-primary)]"
            title={row.url || '(pending URL)'}
          >
            {row.url || '(pending URL)'}
          </h2>
          <CopyButton
            key={`url-${row.id}`}
            value={row.url}
            label="Copy URL"
            showLabel={false}
            onError={reportCopyError}
          />
          <span
            className="shrink-0 font-mono text-[12px] font-semibold"
            style={{ color: statusColor }}
            title={row.status ? `HTTP ${row.status}` : 'pending'}
          >
            {row.status || 'pending'}
          </span>
        </div>
        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-[var(--htk-text-secondary)]">
          <TimingHover totalMs={row.durationMs} timing={exchangeTiming(row)}>
            {formatDuration(row.durationMs)}
          </TimingHover>
          <SizeHover sizes={exchangeSizes(row)}>
            {formatBytes(exchangeSizes(row).responseTotal)}
          </SizeHover>
          {row.httpVersion ? (
            <span className="rounded border border-[var(--htk-hairline)] px-1 text-[10px] uppercase text-[var(--htk-text-secondary)]">
              {row.httpVersion}
            </span>
          ) : null}
          {row.tls ? (
            <span className="flex items-center gap-1 text-[var(--htk-signal)]">
              <StatusDot color="var(--htk-signal)" size={5} /> TLS
            </span>
          ) : (
            <span className="text-[var(--htk-text-tertiary)]">plain</span>
          )}
          <span className="text-[var(--htk-text-tertiary)]">{formatTime(row.startedAtUnixMs)}</span>
          {parts.host ? (
            <span className="min-w-0 truncate text-[var(--htk-text-tertiary)]">{parts.host}</span>
          ) : null}
        </div>
      </div>

      {mqttTls ? (
        <div className="flex shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-3 py-1.5 font-mono text-[10px] leading-4 text-[var(--htk-text-secondary)]">
          Opaque MQTT over TLS tunnel: end-to-end TLS stays between the MQTT client
          and broker, so packets are not decrypted. Host, timing and directional byte
          counts are captured; payload bytes are not stored.
        </div>
      ) : null}
      <div className="flex min-h-9 shrink-0 flex-wrap items-center gap-1 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-2 py-1">
        <ActionButton kind="outline" disabled={replayBusy} onClick={() => void handleReplay({})}>
          <Play size={11} /> {replayBusy ? 'Replaying…' : 'Replay'}
        </ActionButton>
        <ActionButton
          kind="quiet"
          disabled={replayBusy}
          onClick={() => setDialog({ kind: 'replay', focus: 'request' })}
        >
          <Pencil size={11} /> Edit
        </ActionButton>
        <DropdownMenu>
          <DropdownMenuTrigger>
            <button type="button" className={actionClass('quiet')}>
              <MoreHorizontal size={12} /> More
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-[236px]">
            <DropdownMenuItem className="text-[12px]" onSelect={() => void copyCurl()}>
              <Copy size={12} /> Copy as cURL
            </DropdownMenuItem>
            <DropdownMenuItem
              className="text-[12px]"
              disabled={actionBusy === 'code'}
              onSelect={() => void openCode()}
            >
              <Copy size={12} /> Copy as…
            </DropdownMenuItem>
            <DropdownMenuItem
              className="text-[12px]"
              disabled={actionBusy === 'share'}
              onSelect={() => void openShare()}
            >
              <ArrowDownToLine size={12} /> Share report
            </DropdownMenuItem>
            <DropdownMenuItem className="text-[12px]" onSelect={() => setDialog({ kind: 'diff' })}>
              <ShieldCheck size={12} /> Diff
            </DropdownMenuItem>
            <DropdownMenuItem
              className="text-[12px]"
              disabled={actionBusy === 'contract'}
              onSelect={() => void openContract()}
            >
              <FileJson size={12} /> Contract
            </DropdownMenuItem>
            <DropdownMenuItem
              className="text-[12px]"
              disabled={actionBusy === 'explain'}
              onSelect={() => void openExplain()}
            >
              <Search size={12} /> Explain
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="text-[12px]"
              onSelect={() => setDialog({ kind: 'cookies' })}
            >
              <Cookie size={12} /> Cookie jar
            </DropdownMenuItem>
            {jwt ? (
              <DropdownMenuItem
                className="text-[12px]"
                onSelect={() => setDialog({ kind: 'jwt', token: jwt })}
              >
                <KeyRound size={12} /> JWT
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem className="text-[12px]" onSelect={openProto}>
              <Braces size={12} /> Proto schema
            </DropdownMenuItem>
            {onSendToApi ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  className="text-[12px]"
                  disabled={actionBusy === 'api'}
                  onSelect={() => void sendToApi()}
                >
                  <Send size={12} /> Send to API
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {actionError || notice || replayStatus ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-3 py-1">
          {actionError ? <InlineError>{actionError}</InlineError> : null}
          {notice ? <InlineNote tone="signal">{notice}</InlineNote> : null}
          {replayStatus ? (
            <span
              className="font-mono text-[10px]"
              style={{
                color: replayStatus.startsWith('Replay failed')
                  ? 'var(--htk-danger)'
                  : 'var(--htk-text-secondary)',
              }}
            >
              {replayStatus}
            </span>
          ) : null}
        </div>
      ) : null}

      <Tabs
        value={currentTab}
        onValueChange={(value) => setTab(value as InspectorTab)}
        variant="underline"
        className="flex min-h-0 flex-1 flex-col"
      >
        <TabsList
          className="shrink-0 gap-0 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3"
          wrapperClassName="shrink-0"
        >
          <TabsTrigger value="overview" className="min-h-9 px-2.5 text-[12px]">
            Overview
          </TabsTrigger>
          <TabsTrigger value="headers" className="min-h-9 px-2.5 text-[12px]">
            Headers{' '}
            <span className="ml-1 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
              {row.requestHeaders.length + row.responseHeaders.length}
            </span>
          </TabsTrigger>
          <TabsTrigger value="body" className="min-h-9 px-2.5 text-[12px]">
            Body
          </TabsTrigger>
          {ws || (mqtt && !mqttTls) ? (
            <TabsTrigger value="frames" className="min-h-9 px-2.5 text-[12px]">
              {mqtt ? 'Packets' : 'Frames'}
            </TabsTrigger>
          ) : null}
          {sse ? (
            <TabsTrigger value="events" className="min-h-9 px-2.5 text-[12px]">
              Events
            </TabsTrigger>
          ) : null}
          {hasTrailers(row) ? (
            <TabsTrigger value="trailers" className="min-h-9 px-2.5 text-[12px]">
              Trailers{' '}
              <span className="ml-1 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                {row.trailers.length + row.requestTrailers.length}
              </span>
            </TabsTrigger>
          ) : null}
        </TabsList>
        <div className="min-h-0 flex-1 overflow-hidden">
          {currentTab === 'overview' ? (
            <div className="h-full overflow-auto">
              <OverviewTab
                row={row}
                rows={rows}
                session={session}
                annotation={annotation ?? EMPTY_ANNOTATION}
                onSaveAnnotation={(note, tags) => onSaveAnnotation(row.id, note, tags)}
                onOpenJwt={(token) => setDialog({ kind: 'jwt', token })}
                onOpenCookieJar={() => setDialog({ kind: 'cookies' })}
                onSelectExchange={onSelectExchange}
                responseBodyText={responseBodyTextForOverview}
              />
            </div>
          ) : null}
          {/* Headers and Body stay mounted while hidden so draft edits survive
              tab switches until the selected exchange changes. */}
          <div className={cn('h-full min-h-0', currentTab === 'headers' ? 'block' : 'hidden')}>
            <HeadersTab
              row={row}
              replayBusy={replayBusy}
              replayStatus={replayStatus}
              onReplay={handleReplay}
            />
          </div>
          <div className={cn('h-full min-h-0', currentTab === 'body' ? 'block' : 'hidden')}>
            <BodyTab
              row={row}
              blobCache={blobCache}
              replayBusy={replayBusy}
              replayStatus={replayStatus}
              onReplay={handleReplay}
              protoSchema={protoSchema}
              protoMessage={protoMessage}
            />
          </div>
          {currentTab === 'frames' ? (
            <FramesTab
              exchangeId={row.id}
              blobCache={blobCache}
              protocol={row.httpVersion}
            />
          ) : null}
          {currentTab === 'events' ? (
            <SseTab
              exchangeId={row.id}
              blobCache={blobCache}
              sseRevision={workspace.sseRevision}
              liveSseEventsFor={workspace.liveSseEventsFor}
            />
          ) : null}
          {currentTab === 'trailers' ? (
            <div className="h-full overflow-auto">
              <TrailersTab row={row} />
            </div>
          ) : null}
        </div>
      </Tabs>

      {dialog?.kind === 'cookies' ? (
        <CookieJarDialog
          host={parts.host}
          requestHeaders={row.requestHeaders}
          responseHeaders={row.responseHeaders}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === 'jwt' ? (
        <JwtDialog token={dialog.token} onClose={() => setDialog(null)} />
      ) : null}
      {dialog?.kind === 'code' ? (
        <CodeSnippetDialog request={dialog.request} onClose={() => setDialog(null)} />
      ) : null}
      {dialog?.kind === 'share' ? (
        <ShareReportDialog
          row={row}
          sessionLabel={workspace.sessionLabel}
          requestBody={dialog.requestBody}
          responseBody={dialog.responseBody ?? (responseBodyTextForOverview || null)}
          appVersion={appInfo?.version ?? APP_VERSION}
          platform={appInfo?.platform ?? 'unknown'}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === 'diff' ? (
        <ResponseDiffDialog
          rows={rows}
          current={row}
          loadBodyText={(target) =>
            target.responseBody?.blobId
              ? blobCache.fetchBlobText(target.responseBody.blobId)
              : Promise.resolve('')
          }
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === 'openapi' ? (
        <OpenApiDialog
          request={dialog.request}
          initialSource={contractSource}
          onSourceChange={setContractSource}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === 'explain' ? (
        <ExplainDialog
          row={row}
          responseBody={dialog.responseBody || responseBodyText}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === 'proto' ? (
        <ProtoSchemaDialog
          initialSource={protoSource}
          initialMessage={protoMessage}
          responseBase64={
            row.responseBody?.blobId
              ? blobCache.entryFor(row.responseBody.blobId)?.base64 ?? null
              : null
          }
          responseContentType={headerValueOf(row.responseHeaders, 'content-type') ?? ''}
          onApply={onProtoSchemaApply}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {dialog?.kind === 'replay' ? (
        <ReplayDialog
          key={row.id}
          row={row}
          blobCache={blobCache}
          initialFocus={dialog.focus}
          busy={replayBusy}
          status={replayStatus}
          onReplay={handleReplay}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </div>
  );
}
