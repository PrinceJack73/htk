import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { RefreshCw, X } from 'lucide-react';
import type { SseEventRow } from '@shared/contract';
import { BodyViewer } from '@/components/htk/BodyViewer';
import { formatTime } from '@/lib/format';
import { SelectMenu } from '@/components/htk/SelectMenu';
import {
  filterSseEvents,
  mergeSseEvents,
  sseEventName,
  sseIsLive,
  ssePreview,
  sseSizeBytes,
  sseSizeLabel,
} from '@/lib/capture-streams';
import {
  ActionButton,
  EmptyState,
  IconAction,
  InlineError,
  InlineNote,
  inputClass,
} from './ui';
import type { BlobCache } from './useBlobCache';
import { cn } from '@/lib/utils';

const SSE_PAGE_SIZE = 500;

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.replace(/^Error invoking remote method '[^']+': /, '');
  }
  return String(error);
}

function LiveBadge() {
  return (
    <span className="inline-flex h-[15px] shrink-0 items-center rounded-[3px] border border-[color-mix(in_srgb,var(--htk-signal)_30%,transparent)] bg-[color-mix(in_srgb,var(--htk-signal)_10%,transparent)] px-1 font-mono text-[9px] font-medium leading-none text-[var(--htk-signal)]">
      LIVE
    </span>
  );
}

function EventDetail({
  event,
  blobCache,
}: {
  event: SseEventRow;
  blobCache: BlobCache;
}) {
  const inline = event.dataBase64.length > 0;
  const hasBlob = !inline && event.dataBlobId.length > 0;
  const entry = hasBlob ? blobCache.entryFor(event.dataBlobId) : undefined;

  useEffect(() => {
    if (hasBlob) blobCache.loadBlob(event.dataBlobId);
  }, [hasBlob, event.dataBlobId, blobCache]);

  const base64 = inline
    ? event.dataBase64
    : hasBlob
      ? entry?.base64 ?? null
      : event.dataPreviewBase64 || null;
  const loading = hasBlob && (!entry || entry.loading);
  const error = entry?.error ?? null;
  const sizeText = `${sseSizeBytes(event).toLocaleString()} B`;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3">
        <span className="htk-data shrink-0 text-[var(--htk-text-primary)]">{sseEventName(event)}</span>
        <span className="htk-numeric shrink-0 text-[var(--htk-text-tertiary)]">#{event.sequence}</span>
        {event.id ? (
          <span className="min-w-0 truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]" title={event.id}>
            id {event.id}
          </span>
        ) : null}
        {event.retry !== undefined ? (
          <span className="htk-numeric shrink-0 text-[var(--htk-text-tertiary)]">retry {event.retry} ms</span>
        ) : null}
        <span className="htk-numeric shrink-0 text-[var(--htk-text-tertiary)]">
          {formatTime(event.timestampMs)}
        </span>
        {sseIsLive(event) ? <LiveBadge /> : null}
        {event.truncated ? (
          <span className="shrink-0 font-mono text-[10px] text-[var(--htk-warn)]">truncated</span>
        ) : null}
        <span className="ml-auto htk-numeric shrink-0 text-[var(--htk-text-tertiary)]">{sizeText}</span>
      </div>
      {error ? (
        <div className="space-y-2 p-3">
          <InlineError>Could not load event data: {error}</InlineError>
          <ActionButton kind="outline" onClick={() => blobCache.loadBlob(event.dataBlobId, true)}>
            Retry
          </ActionButton>
        </div>
      ) : !inline && !hasBlob ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="px-3 pt-2">
            <InlineNote>Showing the stored preview; no full blob was kept for this event.</InlineNote>
          </div>
          <div className="min-h-0 flex-1">
            <BodyViewer
              base64={base64}
              loading={loading}
              error={null}
              emptyLabel="No event data"
              contentType="text/plain; charset=utf-8"
              onSave={async (value, name) => {
                await window.htk.dialogs.saveFile(`sse-${event.sequence}-${name}`, value);
              }}
            />
          </div>
        </div>
      ) : (
        <div className="min-h-0 flex-1">
          <BodyViewer
            key={`${event.sequence}-${event.dataBlobId}-${inline ? 'live' : 'stored'}`}
            base64={base64}
            loading={loading}
            error={null}
            emptyLabel="No event data"
            contentType="text/plain; charset=utf-8"
            onSave={async (value, name) => {
              await window.htk.dialogs.saveFile(`sse-${event.sequence}-${name}`, value);
            }}
          />
        </div>
      )}
    </div>
  );
}

export function SseTab({
  exchangeId,
  blobCache,
  sseRevision,
  liveSseEventsFor,
}: {
  exchangeId: string;
  blobCache: BlobCache;
  sseRevision: number;
  liveSseEventsFor: (exchangeId: string) => SseEventRow[];
}) {
  const [storedEvents, setStoredEvents] = useState<SseEventRow[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [eventName, setEventName] = useState('');
  const [selectedSequence, setSelectedSequence] = useState<number | null>(null);
  const [selectedSnapshot, setSelectedSnapshot] = useState<SseEventRow | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const generationRef = useRef(0);

  const loadStored = useCallback(
    async (silent = false) => {
      const generation = ++generationRef.current;
      if (!silent) setLoading(true);
      setError(null);
      try {
        const page = await window.htk.capture.getSseEvents(exchangeId, 0, SSE_PAGE_SIZE);
        if (generation !== generationRef.current) return;
        setStoredEvents(page.events);
        setTotal(page.total);
        setLoading(false);
      } catch (err) {
        if (generation !== generationRef.current) return;
        setError(describeError(err));
        setLoading(false);
      }
    },
    [exchangeId],
  );

  useEffect(() => {
    generationRef.current += 1;
    setStoredEvents([]);
    setTotal(0);
    setLoading(true);
    setError(null);
    setLoadingMore(false);
    setMoreError(null);
    setQuery('');
    setEventName('');
    setSelectedSequence(null);
    setSelectedSnapshot(null);
    void loadStored(false);
    return () => {
      generationRef.current += 1;
    };
  }, [exchangeId, loadStored]);

  const merged = useMemo(() => {
    void sseRevision; // recompute when live SSE events arrive
    return mergeSseEvents(storedEvents, liveSseEventsFor(exchangeId));
  }, [storedEvents, sseRevision, exchangeId, liveSseEventsFor]);

  const eventNames = useMemo(() => {
    const names = new Set<string>();
    for (const event of merged) names.add(sseEventName(event));
    return Array.from(names).sort();
  }, [merged]);

  const filtered = useMemo(
    () => filterSseEvents(merged, { query, eventName }),
    [merged, query, eventName],
  );

  const liveCount = merged.filter(sseIsLive).length;

  const selected = useMemo(() => {
    if (selectedSequence === null) return null;
    const found = merged.find((event) => event.sequence === selectedSequence);
    if (found) return found;
    return selectedSnapshot?.sequence === selectedSequence ? selectedSnapshot : null;
  }, [selectedSequence, merged, selectedSnapshot]);

  const virtualizer = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => 28,
    overscan: 20,
  });

  const loadMore = async () => {
    if (loadingMore || storedEvents.length >= total) return;
    const generation = generationRef.current;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const page = await window.htk.capture.getSseEvents(
        exchangeId,
        storedEvents.length,
        SSE_PAGE_SIZE,
      );
      if (generation !== generationRef.current) return;
      setStoredEvents((current) => {
        const bySequence = new Map<number, SseEventRow>();
        for (const event of current) bySequence.set(event.sequence, event);
        for (const event of page.events) {
          if (!bySequence.has(event.sequence)) bySequence.set(event.sequence, event);
        }
        return Array.from(bySequence.values()).sort((a, b) => a.sequence - b.sequence);
      });
      setTotal(page.total);
    } catch (err) {
      if (generation === generationRef.current) setMoreError(describeError(err));
    } finally {
      if (generation === generationRef.current) setLoadingMore(false);
    }
  };

  const filtersActive = query.trim().length > 0 || eventName.length > 0;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3">
        <span className="font-mono text-[11px] text-[var(--htk-text-secondary)]">
          {total > merged.length ? `${merged.length} of ${total} events` : `${merged.length} events`}
        </span>
        {liveCount > 0 ? (
          <span className="font-mono text-[10px] text-[var(--htk-signal)]">{liveCount} live</span>
        ) : null}
        {filtersActive ? (
          <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            {filtered.length} shown
          </span>
        ) : null}
        <div className="ml-auto flex items-center gap-1.5">
          <IconAction label="Refresh events" onClick={() => void loadStored(true)}>
            <RefreshCw size={12} />
          </IconAction>
        </div>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-1.5">
        <div className="relative flex min-w-[160px] flex-1 items-center">
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Filter events…"
            spellCheck={false}
            className={cn(inputClass, 'h-6 pr-6')}
          />
          {query ? (
            <button
              type="button"
              aria-label="Clear event search"
              onClick={() => setQuery('')}
              className="absolute right-1 flex h-5 w-5 items-center justify-center rounded text-[var(--htk-text-tertiary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
            >
              <X size={11} />
            </button>
          ) : null}
        </div>
        <SelectMenu
          ariaLabel="Event type filter"
          value={eventName}
          onChange={setEventName}
          options={[
            { value: '', label: 'All event types' },
            ...eventNames.map((name) => ({ value: name, label: name })),
          ]}
          className={cn(inputClass, 'h-6 w-[150px]')}
          itemClassName="font-mono text-[11px]"
        />
        {filtersActive ? (
          <ActionButton
            kind="quiet"
            onClick={() => {
              setQuery('');
              setEventName('');
            }}
          >
            Clear filters
          </ActionButton>
        ) : null}
      </div>

      {moreError ? (
        <div className="shrink-0 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-1 font-mono text-[10px] text-[var(--htk-danger)]">
          Could not load more events: {moreError}
        </div>
      ) : null}
      {error && merged.length > 0 ? (
        <div className="shrink-0 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-1 font-mono text-[10px] text-[var(--htk-danger)]">
          Refresh failed: {error}
        </div>
      ) : null}

      <div className="grid h-6 shrink-0 grid-cols-[48px_140px_96px_76px_1fr] items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
        <span>#</span>
        <span>Event</span>
        <span>ID</span>
        <span>Size</span>
        <span>Data</span>
      </div>

      <div ref={listRef} className="min-h-0 flex-1 overflow-auto">
        {loading && merged.length === 0 ? (
          <EmptyState title="Loading events" detail="" />
        ) : error && merged.length === 0 ? (
          <EmptyState
            title="Could not load events"
            detail={error}
            action={
              <ActionButton kind="outline" onClick={() => void loadStored(false)}>
                Retry
              </ActionButton>
            }
          />
        ) : merged.length === 0 ? (
          <EmptyState title="No events captured yet" detail="Events appear here as the stream emits them." />
        ) : filtered.length === 0 ? (
          <EmptyState
            title="No events match these filters"
            detail="Adjust the search text or event type filter."
            action={
              <ActionButton
                kind="outline"
                onClick={() => {
                  setQuery('');
                  setEventName('');
                }}
              >
                Clear filters
              </ActionButton>
            }
          />
        ) : (
          <div style={{ height: `${virtualizer.getTotalSize()}px`, position: 'relative' }}>
            {virtualizer.getVirtualItems().map((virtual) => {
              const sse = filtered[virtual.index];
              const selectedRow = sse.sequence === selectedSequence;
              return (
                <div
                  key={sse.sequence}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    transform: `translateY(${virtual.start}px)`,
                  }}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedSequence(sse.sequence);
                      setSelectedSnapshot(sse);
                    }}
                    className={cn(
                      'grid h-7 w-full grid-cols-[48px_140px_96px_76px_1fr] items-center gap-2 border-b border-[var(--htk-hairline)] px-3 text-left outline-none transition-colors',
                      selectedRow
                        ? 'bg-[var(--htk-signal-dim)]'
                        : 'bg-transparent hover:bg-[color-mix(in_srgb,var(--htk-raised)_60%,transparent)]',
                    )}
                  >
                    <span className="htk-numeric text-[var(--htk-text-tertiary)]">{sse.sequence}</span>
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span
                        className={cn(
                          'htk-data min-w-0 truncate',
                          selectedRow ? 'text-[var(--htk-text-primary)]' : 'text-[var(--htk-text-secondary)]',
                        )}
                      >
                        {sseEventName(sse)}
                      </span>
                      {sseIsLive(sse) ? <LiveBadge /> : null}
                    </span>
                    <span className="htk-numeric min-w-0 truncate text-[var(--htk-text-tertiary)]" title={sse.id}>
                      {sse.id}
                    </span>
                    <span className="htk-numeric truncate text-[var(--htk-text-tertiary)]">
                      {sseSizeLabel(sse)}
                    </span>
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span
                        className={cn(
                          'htk-data min-w-0 flex-1 truncate',
                          selectedRow ? 'text-[var(--htk-text-primary)]' : 'text-[var(--htk-text-secondary)]',
                        )}
                      >
                        {ssePreview(sse)}
                      </span>
                      {sse.truncated ? (
                        <span className="shrink-0 font-mono text-[9px] text-[var(--htk-warn)]">truncated</span>
                      ) : null}
                    </span>
                  </button>
                </div>
              );
            })}
          </div>
        )}
        {storedEvents.length < total && filtered.length > 0 ? (
          <div className="flex items-center justify-center gap-2 border-t border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2">
            <ActionButton kind="outline" disabled={loadingMore} onClick={() => void loadMore()}>
              {loadingMore
                ? 'Loading…'
                : `Load more (${storedEvents.length} of ${total} stored events)`}
            </ActionButton>
          </div>
        ) : null}
      </div>

      <div className="flex h-[280px] max-h-[48%] min-h-[180px] shrink-0 flex-col border-t border-[var(--htk-hairline)] bg-[var(--htk-canvas)]">
        {selected ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex h-6 shrink-0 items-center justify-end border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3">
              <button
                type="button"
                onClick={() => {
                  setSelectedSequence(null);
                  setSelectedSnapshot(null);
                }}
                className="inline-flex items-center gap-1 rounded px-1.5 font-mono text-[10px] text-[var(--htk-text-tertiary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
              >
                <X size={10} /> Clear selection
              </button>
            </div>
            <EventDetail
              key={`${selected.sequence}-${selected.dataBlobId}-${selected.dataBase64 ? 'live' : 'stored'}`}
              event={selected}
              blobCache={blobCache}
            />
          </div>
        ) : (
          <div className="flex flex-1 items-center justify-center font-mono text-[11px] text-[var(--htk-text-tertiary)]">
            Select an event to inspect its data
          </div>
        )}
      </div>
    </div>
  );
}
