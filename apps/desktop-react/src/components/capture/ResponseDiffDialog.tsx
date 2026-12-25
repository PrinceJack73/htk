import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { ExchangeRow } from '@shared/contract';
import { buildResponseDiff, findPreviousComparable } from '@/lib/capture-analysis';
import { formatClock, splitUrl } from '@/lib/format';
import { ActionButton, CaptureDialog, InlineError, inputClass } from './ui';
import { SelectMenu } from '@/components/htk/SelectMenu';

function rowLabel(row: ExchangeRow): string {
  const parts = splitUrl(row.url);
  return `${row.method} ${row.status || '—'} ${parts.path || row.url} · ${formatClock(row.startedAtUnixMs)}`;
}

export function ResponseDiffDialog({
  rows,
  current,
  loadBodyText,
  onClose,
}: {
  rows: ExchangeRow[];
  current: ExchangeRow;
  loadBodyText: (row: ExchangeRow) => Promise<string>;
  onClose: () => void;
}) {
  const candidates = useMemo(() => {
    const sorted = [...rows].sort((a, b) => b.startedAtUnixMs - a.startedAtUnixMs);
    return sorted.filter((row) => row.id !== current.id);
  }, [rows, current.id]);
  const initialTarget = useMemo(
    () => findPreviousComparable(rows, current)?.id ?? candidates[0]?.id ?? null,
    // The default baseline is chosen when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const [targetId, setTargetId] = useState<string | null>(initialTarget);
  const [diff, setDiff] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);

  const target = candidates.find((row) => row.id === targetId) ?? null;

  useEffect(() => {
    if (!target) {
      setDiff('');
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const [previousBody, currentBody] = await Promise.all([
          loadBodyText(target),
          loadBodyText(current),
        ]);
        if (cancelled) return;
        setDiff(
          buildResponseDiff({
            previous: target,
            current,
            previousBody,
            currentBody,
          }),
        );
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [target, current, loadBodyText]);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const copy = async () => {
    if (!diff) return;
    try {
      await navigator.clipboard.writeText(diff);
      setCopied(true);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard failure
    }
  };

  return (
    <CaptureDialog
      title="Compare responses"
      subtitle="- previous   + current. Bodies are fetched lazily from the daemon."
      onClose={onClose}
      className="w-[880px]"
    >
      <div className="flex h-[min(600px,64vh)] min-h-0 flex-col gap-2 p-4">
        <div className="flex items-center gap-2">
          <span className="shrink-0 font-mono text-[10px] text-[var(--htk-text-tertiary)]">Baseline</span>
          <SelectMenu
            ariaLabel="Baseline response"
            value={targetId ?? ''}
            onChange={(value) => setTargetId(value || null)}
            disabled={candidates.length === 0}
            options={
              candidates.length === 0
                ? [{ value: '', label: 'No other exchanges loaded' }]
                : candidates.map((row) => ({ value: row.id, label: rowLabel(row) }))
            }
            className={inputClass}
            itemClassName="font-mono text-[11px]"
          />
          <ActionButton kind="outline" onClick={() => void copy()} disabled={!diff}>
            {copied ? <Check size={11} /> : <Copy size={11} />}
            {copied ? 'Copied' : 'Copy diff'}
          </ActionButton>
        </div>
        <div className="min-h-0 flex-1 overflow-auto rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-3">
          {candidates.length === 0 ? (
            <div className="p-4 text-center font-mono text-[11px] text-[var(--htk-text-tertiary)]">
              No other exchange is loaded to compare against.
            </div>
          ) : loading ? (
            <div className="p-4 text-center font-mono text-[11px] text-[var(--htk-text-tertiary)]">
              Loading response bodies…
            </div>
          ) : error ? (
            <InlineError>{error}</InlineError>
          ) : (
            <pre className="htk-data m-0 whitespace-pre-wrap break-words text-[12px] leading-[1.5]">
              {diff.split('\n').map((line, index) => (
                <span
                  key={index}
                  className="block"
                  style={{
                    color: line.startsWith('+') && !line.startsWith('+++')
                      ? 'var(--htk-signal)'
                      : line.startsWith('-') && !line.startsWith('---')
                        ? 'var(--htk-danger)'
                        : line.startsWith('@@')
                          ? 'var(--htk-info)'
                          : 'var(--htk-text-primary)',
                  }}
                >
                  {line || ' '}
                </span>
              ))}
            </pre>
          )}
        </div>
      </div>
    </CaptureDialog>
  );
}
