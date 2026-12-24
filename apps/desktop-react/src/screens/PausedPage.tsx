import { useCallback, useEffect, useState } from 'react';
import { Ban, Play, RefreshCw } from 'lucide-react';
import type { DaemonState, PausedRequest } from '@shared/contract';
import { BodyViewer } from '@/components/htk/BodyViewer';
import { MethodPill } from '@/components/htk/MethodPill';
import { formatClock } from '@/lib/format';

export function PausedPage({
  daemon,
  onCountChange,
}: {
  daemon: DaemonState | null;
  onCountChange?: (count: number) => void;
}) {
  const connected = daemon?.phase === 'connected';
  const [items, setItems] = useState<PausedRequest[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!connected) {
      setItems([]);
      onCountChange?.(0);
      return;
    }
    try {
      const next = await window.htk.paused.list();
      setItems(next);
      onCountChange?.(next.length);
      setSelectedId((current) => {
        if (current && next.some((item) => item.id === current)) return current;
        return next[0]?.id ?? null;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [connected, onCountChange]);

  useEffect(() => {
    setLoading(true);
    void refresh().finally(() => setLoading(false));
    const timer = window.setInterval(() => void refresh(), 1000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const selected = items.find((item) => item.id === selectedId) ?? null;

  const resolve = async (item: PausedRequest, continueRequest: boolean) => {
    setError(null);
    try {
      await window.htk.paused.resolve({ id: item.id, continueRequest });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--htk-canvas)]">
      <div className="flex h-11 shrink-0 items-center gap-3 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3">
        <div>
          <div className="text-[13px] font-semibold text-[var(--htk-text-primary)]">
            Paused requests
          </div>
          <div className="text-[11px] text-[var(--htk-text-tertiary)]">
            {items.length} waiting for a decision
          </div>
        </div>
        <button
          type="button"
          onClick={() => void refresh()}
          disabled={!connected}
          className="ml-auto inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2 text-[12px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
        >
          <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
          Refresh
        </button>
      </div>
      {error ? (
        <div className="border-b border-[color-mix(in_srgb,var(--htk-danger)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-danger)_8%,transparent)] px-3 py-2 font-mono text-[11px] text-[var(--htk-danger)]">
          {error}
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1">
        <div className="w-[330px] shrink-0 overflow-auto border-r border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
          {items.length === 0 ? (
            <div className="p-4 text-center text-[12px] text-[var(--htk-text-tertiary)]">
              {connected
                ? 'No requests are paused. Breakpoint rules pause matching traffic here.'
                : 'Waiting for the daemon.'}
            </div>
          ) : (
            items.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setSelectedId(item.id)}
                className={`block w-full border-b border-[var(--htk-hairline)] px-3 py-2 text-left outline-none ${
                  selectedId === item.id
                    ? 'bg-[var(--htk-raised)]'
                    : 'hover:bg-[var(--htk-raised)]/60'
                }`}
              >
                <div className="flex items-center gap-1.5">
                  <MethodPill method={item.method} />
                  <span
                    className={`rounded px-1 font-mono text-[9px] uppercase ${
                      item.direction === 'response'
                        ? 'bg-[color-mix(in_srgb,var(--htk-info)_15%,transparent)] text-[var(--htk-info)]'
                        : 'bg-[color-mix(in_srgb,var(--htk-warn)_15%,transparent)] text-[var(--htk-warn)]'
                    }`}
                  >
                    {item.direction}
                  </span>
                  <span className="ml-auto font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                    {formatClock(item.pausedAtUnixMs)}
                  </span>
                </div>
                <div className="htk-data mt-1 truncate text-[11px] text-[var(--htk-text-primary)]">
                  {item.url}
                </div>
                {item.ruleName ? (
                  <div className="mt-0.5 text-[10px] text-[var(--htk-text-tertiary)]">
                    {item.ruleName}
                  </div>
                ) : null}
              </button>
            ))
          )}
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          {selected ? (
            <>
              <div className="flex shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-2">
                <MethodPill method={selected.method} />
                <span
                  className="htk-data min-w-0 flex-1 truncate text-[12px] text-[var(--htk-text-primary)]"
                  title={selected.url}
                >
                  {selected.url}
                </span>
                {selected.bodyBytes ? (
                  <span className="font-mono text-[11px] text-[var(--htk-text-tertiary)]">
                    {selected.bodyBytes} B
                  </span>
                ) : null}
                <button
                  type="button"
                  onClick={() => void resolve(selected, false)}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[color-mix(in_srgb,var(--htk-danger)_45%,transparent)] px-2 text-[12px] text-[var(--htk-danger)] outline-none hover:bg-[color-mix(in_srgb,var(--htk-danger)_10%,transparent)]"
                >
                  <Ban size={12} /> Abort
                </button>
                <button
                  type="button"
                  onClick={() => void resolve(selected, true)}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md bg-[var(--htk-signal)] px-2.5 text-[12px] font-medium text-[#0a0b0d] outline-none hover:brightness-95"
                >
                  <Play size={12} /> Continue
                </button>
              </div>
              <div className="grid min-h-0 flex-1 grid-cols-2 divide-x divide-[var(--htk-hairline)]">
                <div className="min-h-0 overflow-auto">
                  <div className="sticky top-0 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-1.5 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                    Headers · {selected.headers.length}
                  </div>
                  {selected.headers.map((header, index) => (
                    <div
                      key={`${header.name}-${index}`}
                      className="grid grid-cols-[130px_1fr] gap-2 border-b border-[var(--htk-hairline)] px-3 py-1"
                    >
                      <span className="htk-data break-all text-[var(--htk-info)]">
                        {header.name}
                      </span>
                      <span className="htk-data break-all text-[var(--htk-text-primary)]">
                        {header.value}
                      </span>
                    </div>
                  ))}
                  <div className="p-3 text-[11px] leading-5 text-[var(--htk-text-tertiary)]">
                    Editing headers/status before continuing is part of the
                    upcoming Paused migration slice.
                  </div>
                </div>
                <div className="min-h-0">
                  <BodyViewer
                    base64={selected.bodyBase64}
                    emptyLabel="No buffered body"
                    contentType={selected.bodyTruncated ? 'truncated' : ''}
                  />
                </div>
              </div>
            </>
          ) : (
            <div className="flex flex-1 items-center justify-center text-[12px] text-[var(--htk-text-tertiary)]">
              Select a paused request to inspect it.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
