import { useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  ArrowDownToLine,
  ChevronDown,
  Copy,
  FilterX,
  Globe,
  Search,
} from 'lucide-react';
import type {
  DaemonState,
  ExchangeRow,
  Header,
} from '@shared/contract';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { Tooltip } from '@/components/motion/tooltip';
import { BodyViewer } from '@/components/htk/BodyViewer';
import { Hairline } from '@/components/htk/Hairline';
import { MethodPill } from '@/components/htk/MethodPill';
import { StatusDot } from '@/components/htk/StatusDot';
import type { CaptureWorkspace } from '@/lib/use-capture';
import {
  formatBytes,
  formatClock,
  formatDuration,
  formatTime,
  headerValue,
  splitUrl,
  statusTone,
} from '@/lib/format';
import { cn } from '@/lib/utils';

type InspectorTab = 'body' | 'headers' | 'overview';

function HeaderTable({ headers }: { headers: Header[] }) {
  if (headers.length === 0) {
    return (
      <div className="p-4 text-[12px] text-[var(--htk-text-tertiary)]">
        No headers captured.
      </div>
    );
  }
  return (
    <div className="divide-y divide-[var(--htk-hairline)]">
      {headers.map((header, index) => (
        <div
          key={`${header.name}-${index}`}
          className="grid grid-cols-[minmax(120px,32%)_1fr] gap-3 px-3 py-1.5"
        >
          <span className="htk-data break-all text-[var(--htk-info)]">
            {header.name}
            {header.sensitive ? (
              <span className="ml-1.5 rounded bg-[var(--htk-warn)]/15 px-1 font-sans text-[9px] uppercase text-[var(--htk-warn)]">
                redacted
              </span>
            ) : null}
          </span>
          <span className="htk-data break-all text-[var(--htk-text-primary)]">
            {header.value}
          </span>
        </div>
      ))}
    </div>
  );
}

function CaptureRow({
  row,
  selected,
  onSelect,
}: {
  row: ExchangeRow;
  selected: boolean;
  onSelect: () => void;
}) {
  const parts = splitUrl(row.url);
  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        'group relative flex h-7 w-full items-center gap-2 border-b border-[var(--htk-hairline)] px-2 text-left outline-none transition-colors duration-75',
        selected
          ? 'bg-[var(--htk-raised)]'
          : 'bg-transparent hover:bg-[color-mix(in_srgb,var(--htk-raised)_60%,transparent)] focus-visible:bg-[var(--htk-raised)]',
      )}
    >
      {selected ? (
        <span className="absolute inset-y-0 left-0 w-[2px] bg-[var(--htk-signal)]" />
      ) : null}
      <span className="htk-numeric w-[86px] shrink-0 text-[var(--htk-text-tertiary)]">
        {formatClock(row.startedAtUnixMs)}
      </span>
      <span className="w-[48px] shrink-0">
        <MethodPill method={row.method} />
      </span>
      <span
        className="htk-numeric w-[42px] shrink-0"
        style={{ color: statusTone(row.status) }}
      >
        {row.status || '—'}
      </span>
      <span className="htk-data flex min-w-0 flex-1 items-baseline gap-0 truncate">
        <span className="shrink-0 text-[var(--htk-text-primary)]">
          {parts.host || '(pending)'}
        </span>
        <span className="truncate text-[var(--htk-text-tertiary)]">
          {parts.path}
        </span>
      </span>
      <span className="htk-numeric w-[54px] shrink-0 text-right text-[var(--htk-text-secondary)]">
        {row.responseBodyBytes ? formatBytes(row.responseBodyBytes) : '—'}
      </span>
      <span className="htk-numeric w-[62px] shrink-0 text-right text-[var(--htk-text-secondary)]">
        {row.durationMs ? formatDuration(row.durationMs) : '—'}
      </span>
    </button>
  );
}

export function CapturePage({
  workspace,
  daemon,
}: {
  workspace: CaptureWorkspace;
  daemon: DaemonState | null;
}) {
  const [query, setQuery] = useState('');
  const [method, setMethod] = useState('');
  const [statusClass, setStatusClass] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tab, setTab] = useState<InspectorTab>('body');
  const [bodySide, setBodySide] = useState<'response' | 'request'>('response');
  const [blobCache, setBlobCache] = useState<
    Record<string, { base64?: string; error?: string; loading?: boolean }>
  >({});
  const listRef = useRef<HTMLDivElement>(null);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return workspace.rows.filter((row) => {
      if (method && row.method.toUpperCase() !== method) return false;
      if (statusClass && Math.floor(row.status / 100) !== Number(statusClass)) {
        return false;
      }
      if (!needle) return true;
      return (
        row.url.toLowerCase().includes(needle) ||
        row.method.toLowerCase().includes(needle) ||
        String(row.status).includes(needle) ||
        row.requestHeaders.some(
          (header) =>
            header.name.toLowerCase().includes(needle) ||
            header.value.toLowerCase().includes(needle),
        ) ||
        row.responseHeaders.some(
          (header) =>
            header.name.toLowerCase().includes(needle) ||
            header.value.toLowerCase().includes(needle),
        )
      );
    });
  }, [method, query, statusClass, workspace.rows]);

  const selected =
    workspace.rows.find((row) => row.id === selectedId) ?? null;

  useEffect(() => {
    if (!selectedId && filtered.length > 0) {
      setSelectedId(filtered[0].id);
    } else if (selectedId && workspace.rows.length > 0 && !selected) {
      setSelectedId(filtered[0]?.id ?? workspace.rows[0].id);
    }
  }, [filtered, selected, selectedId, workspace.rows]);

  const blobRef = selected
    ? bodySide === 'response'
      ? selected.responseBody
      : selected.requestBody
    : null;

  useEffect(() => {
    if (!blobRef) return;
    const blobId = blobRef.blobId;
    if (blobCache[blobId]) return;
    setBlobCache((cache) => ({
      ...cache,
      [blobId]: { loading: true },
    }));
    void window.htk.capture
      .blob(blobId)
      .then(({ base64 }) => {
        setBlobCache((cache) => ({
          ...cache,
          [blobId]: { base64 },
        }));
      })
      .catch((error: unknown) => {
        setBlobCache((cache) => ({
          ...cache,
          [blobId]: {
            error: error instanceof Error ? error.message : String(error),
          },
        }));
      });
  }, [blobCache, blobRef]);

  const virtualizer = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => 28,
    overscan: 16,
  });

  const online = daemon?.phase === 'connected';
  const parts = selected ? splitUrl(selected.url) : null;
  const responseBlob = selected?.responseBody ?? null;
  const requestBlob = selected?.requestBody ?? null;
  const activeBlobState = blobRef ? blobCache[blobRef.blobId] : undefined;
  const responseContentType =
    selected
      ? headerValue(selected.responseHeaders, 'content-type') ||
        headerValue(selected.responseHeaders, 'Content-Type')
      : '';
  const requestContentType = selected
    ? headerValue(selected.requestHeaders, 'content-type')
    : '';

  return (
    <div className="flex h-full min-h-0 min-w-0">
      <div className="flex min-h-0 min-w-0 flex-col" style={{ flex: '61 1 0%' }}>
        <div className="flex h-9 shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-2">
          <div className="relative flex h-7 min-w-0 flex-1 items-center">
            <Search
              size={13}
              className="pointer-events-none absolute left-2 text-[var(--htk-text-tertiary)]"
            />
            <input
              id="capture-search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search URL, headers…"
              className="h-7 w-full rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] pl-7 pr-16 font-mono text-[12px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)]"
            />
            <kbd className="pointer-events-none absolute right-2 rounded border border-[var(--htk-hairline)] px-1 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
              ⌘F
            </kbd>
          </div>
          <div className="relative flex h-7 items-center rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)]">
            <select
              value={method}
              onChange={(event) => setMethod(event.target.value)}
              className="h-7 appearance-none bg-transparent pl-2 pr-6 font-mono text-[11px] text-[var(--htk-text-secondary)] outline-none"
            >
              <option value="">Any</option>
              {['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].map(
                (value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ),
              )}
            </select>
            <ChevronDown
              size={11}
              className="pointer-events-none absolute right-2 text-[var(--htk-text-tertiary)]"
            />
          </div>
          <div className="relative flex h-7 items-center rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)]">
            <select
              value={statusClass}
              onChange={(event) => setStatusClass(event.target.value)}
              className="h-7 appearance-none bg-transparent pl-2 pr-6 font-mono text-[11px] text-[var(--htk-text-secondary)] outline-none"
            >
              <option value="">All status</option>
              <option value="2">2xx</option>
              <option value="3">3xx</option>
              <option value="4">4xx</option>
              <option value="5">5xx</option>
            </select>
            <ChevronDown
              size={11}
              className="pointer-events-none absolute right-2 text-[var(--htk-text-tertiary)]"
            />
          </div>
          {query || method || statusClass ? (
            <Tooltip content="Clear filters" delay={350}>
              <button
                type="button"
                aria-label="Clear filters"
                onClick={() => {
                  setQuery('');
                  setMethod('');
                  setStatusClass('');
                }}
                className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
              >
                <FilterX size={14} />
              </button>
            </Tooltip>
          ) : null}
        </div>
        <div className="flex h-6 shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
          <span className="w-[86px] shrink-0">Time</span>
          <span className="w-[48px] shrink-0">Method</span>
          <span className="w-[42px] shrink-0">Status</span>
          <span className="min-w-0 flex-1">Host / Path</span>
          <span className="w-[54px] shrink-0 text-right">Size</span>
          <span className="w-[62px] shrink-0 text-right">Duration</span>
        </div>
        <div ref={listRef} className="min-h-0 flex-1 overflow-auto">
          {filtered.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center">
              <Globe
                size={22}
                className="text-[var(--htk-text-tertiary)]"
              />
              <div className="text-[13px] font-medium text-[var(--htk-text-secondary)]">
                {!online
                  ? 'Waiting for the daemon'
                  : workspace.loading
                    ? 'Loading captured traffic…'
                    : workspace.rows.length === 0
                      ? 'Waiting for traffic'
                      : 'No requests match these filters'}
              </div>
              <div className="max-w-[380px] text-[12px] text-[var(--htk-text-tertiary)]">
                {!online
                  ? daemon?.message || 'The local daemon is not connected.'
                  : workspace.rows.length === 0
                    ? 'Point a client at the system proxy, or configure it from System setup.'
                    : 'Adjust the search or filters to see captured requests.'}
              </div>
              {!online ? (
                <button
                  type="button"
                  onClick={() => void window.htk.daemon.ensureRunning()}
                  className="mt-2 rounded-md border border-[var(--htk-border-strong)] px-3 py-1.5 text-[12px] text-[var(--htk-text-primary)] hover:bg-[var(--htk-raised)]"
                >
                  Retry connection
                </button>
              ) : null}
            </div>
          ) : (
            <div
              style={{ height: `${virtualizer.getTotalSize()}px`, position: 'relative' }}
            >
              {virtualizer.getVirtualItems().map((virtual) => {
                const row = filtered[virtual.index];
                return (
                  <div
                    key={virtual.key}
                    style={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      transform: `translateY(${virtual.start}px)`,
                    }}
                  >
                    <CaptureRow
                      row={row}
                      selected={selectedId === row.id}
                      onSelect={() => {
                        setSelectedId(row.id);
                        setBodySide('response');
                      }}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </div>
        <div className="flex h-6 shrink-0 items-center gap-3 border-t border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          <span>
            {filtered.length} of {workspace.rows.length} requests
          </span>
          {workspace.droppedEvents > 0 ? (
            <span className="text-[var(--htk-warn)]">
              {workspace.droppedEvents} dropped events
            </span>
          ) : null}
          {workspace.error ? (
            <span className="truncate text-[var(--htk-danger)]" title={workspace.error}>
              {workspace.error}
            </span>
          ) : null}
          {workspace.streamError ? (
            <span
              className="truncate text-[var(--htk-warn)]"
              title={workspace.streamError}
            >
              {workspace.streamError}
            </span>
          ) : null}
        </div>
      </div>
      <Hairline vertical />
      <div className="flex min-h-0 min-w-0 flex-col" style={{ flex: '39 1 0%' }}>
        {selected && parts ? (
          <>
            <div className="shrink-0 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 pb-2 pt-2.5">
              <div className="flex items-center gap-2">
                <MethodPill method={selected.method} />
                <h2
                  className="htk-data min-w-0 flex-1 truncate text-[var(--htk-text-primary)]"
                  title={selected.url}
                >
                  {selected.url || '(pending URL)'}
                </h2>
                <Tooltip content="Copy URL" delay={350}>
                  <button
                    type="button"
                    aria-label="Copy URL"
                    onClick={() => void navigator.clipboard.writeText(selected.url)}
                    className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
                  >
                    <Copy size={13} />
                  </button>
                </Tooltip>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-[var(--htk-text-secondary)]">
                <span
                  className="font-semibold"
                  style={{ color: statusTone(selected.status) }}
                >
                  {selected.status || 'pending'}
                </span>
                <span>{formatDuration(selected.durationMs)}</span>
                <span>{formatBytes(selected.responseBodyBytes)}</span>
                {selected.httpVersion ? (
                  <span className="rounded border border-[var(--htk-hairline)] px-1 text-[10px] uppercase text-[var(--htk-text-secondary)]">
                    {selected.httpVersion}
                  </span>
                ) : null}
                {selected.tls ? (
                  <span className="flex items-center gap-1 text-[var(--htk-signal)]">
                    <StatusDot color="var(--htk-signal)" size={5} /> TLS
                  </span>
                ) : null}
                <span className="ml-auto text-[var(--htk-text-tertiary)]">
                  {formatTime(selected.startedAtUnixMs)}
                </span>
              </div>
            </div>
            <Tabs
              value={tab}
              onValueChange={(value) => setTab(value as InspectorTab)}
              variant="underline"
              className="flex min-h-0 flex-1 flex-col"
            >
              <TabsList
                className="h-9 shrink-0 gap-0 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3"
                wrapperClassName="shrink-0"
              >
                <TabsTrigger value="body" className="min-h-9 px-2.5 text-[12px]">
                  Body
                </TabsTrigger>
                <TabsTrigger value="headers" className="min-h-9 px-2.5 text-[12px]">
                  Headers{' '}
                  <span className="ml-1 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                    {selected.requestHeaders.length + selected.responseHeaders.length}
                  </span>
                </TabsTrigger>
                <TabsTrigger value="overview" className="min-h-9 px-2.5 text-[12px]">
                  Overview
                </TabsTrigger>
              </TabsList>
              <div className="min-h-0 flex-1 overflow-auto">
                {tab === 'body' ? (
                  <div className="flex h-full min-h-0 flex-col">
                    <div className="flex h-8 shrink-0 items-center gap-1 border-b border-[var(--htk-hairline)] px-3">
                      {(['request', 'response'] as const).map((side) => {
                        const count =
                          side === 'response'
                            ? responseBlob
                              ? 1
                              : 0
                            : requestBlob
                              ? 1
                              : 0;
                        return (
                          <button
                            key={side}
                            type="button"
                            onClick={() => setBodySide(side)}
                            className={cn(
                              'h-6 rounded px-2 text-[11px] capitalize outline-none transition-colors',
                              bodySide === side
                                ? 'bg-[var(--htk-raised)] text-[var(--htk-text-primary)]'
                                : 'text-[var(--htk-text-tertiary)] hover:text-[var(--htk-text-primary)]',
                            )}
                          >
                            {side}
                            {count ? (
                              <span className="ml-1.5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                                {formatBytes(
                                  side === 'response'
                                    ? selected.responseBodyBytes
                                    : selected.requestBodyBytes,
                                )}
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                    <div className="min-h-0 flex-1">
                      <BodyViewer
                        base64={activeBlobState?.base64 ?? null}
                        loading={activeBlobState?.loading ?? false}
                        error={activeBlobState?.error ?? null}
                        emptyLabel={
                          bodySide === 'response'
                            ? 'No response body captured'
                            : 'No request body captured'
                        }
                        contentType={
                          bodySide === 'response'
                            ? responseContentType
                            : requestContentType
                        }
                      />
                    </div>
                  </div>
                ) : tab === 'headers' ? (
                  <div className="divide-y divide-[var(--htk-hairline)]">
                    <div>
                      <div className="sticky top-0 z-10 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-1.5 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                        Response headers · {selected.responseHeaders.length}
                      </div>
                      <HeaderTable headers={selected.responseHeaders} />
                    </div>
                    <div>
                      <div className="border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-1.5 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                        Request headers · {selected.requestHeaders.length}
                      </div>
                      <HeaderTable headers={selected.requestHeaders} />
                    </div>
                  </div>
                ) : (
                  <div className="p-3">
                    <div className="mb-3 flex items-center gap-2 text-[12px] text-[var(--htk-text-secondary)]">
                      <ArrowDownToLine size={13} className="text-[var(--htk-text-tertiary)]" />
                      Captured exchange
                    </div>
                    <dl className="grid grid-cols-[120px_1fr] gap-x-3 gap-y-2 text-[12px]">
                      {[
                        ['Exchange ID', selected.id],
                        ['Method', selected.method],
                        ['URL', selected.url],
                        ['Scheme', parts.scheme || '—'],
                        ['Host', parts.host || '—'],
                        ['Path', parts.path || '—'],
                        ['Status', String(selected.status || 'pending')],
                        ['Protocol', selected.httpVersion || '—'],
                        ['Duration', formatDuration(selected.durationMs)],
                        ['Request body', formatBytes(selected.requestBodyBytes)],
                        ['Response body', formatBytes(selected.responseBodyBytes)],
                        ['Started', formatTime(selected.startedAtUnixMs)],
                        ['Parent exchange', selected.parentExchangeId || '—'],
                        ['Trailers', String(selected.trailers.length)],
                      ].map(([label, value]) => (
                        <div key={label} className="contents">
                          <dt className="text-[11px] uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                            {label}
                          </dt>
                          <dd className="htk-data break-all text-[var(--htk-text-primary)]">
                            {value}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                )}
              </div>
            </Tabs>
          </>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center">
            <Globe size={22} className="text-[var(--htk-text-tertiary)]" />
            <div className="text-[13px] font-medium text-[var(--htk-text-secondary)]">
              Select a request to inspect
            </div>
            <div className="max-w-[280px] text-[12px] text-[var(--htk-text-tertiary)]">
              Headers, bodies and timing details appear here for the selected
              exchange.
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
