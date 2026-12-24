import { useEffect, useRef, useState } from 'react';
import { Plus, RotateCcw, X } from 'lucide-react';
import type { ExchangeRow, Header } from '@shared/contract';
import { ActionButton, SectionLabel } from './ui';
import { ReplayBar } from './ReplayBar';
import { cn } from '@/lib/utils';

interface DraftRow {
  id: string;
  capturedName?: string;
  capturedValue?: string;
  name: string;
  value: string;
  enabled: boolean;
}

function seedDraft(headers: Header[]): DraftRow[] {
  return headers.map((header, index) => ({
    id: `captured-${index}-${header.name}`,
    capturedName: header.name,
    capturedValue: header.value,
    name: header.name,
    value: header.value,
    enabled: true,
  }));
}

function capturedKeyOf(headers: Header[]): string {
  return headers.map((header) => `${header.name}\u0000${header.value}`).join('\u0001');
}

export interface HeaderReplayOverrides {
  headers?: Header[];
  removeHeaders?: string[];
}

function buildOverrides(row: ExchangeRow, rows: DraftRow[]): { headers?: Header[]; removeHeaders?: string[] } {
  const capturedNames = new Set(row.requestHeaders.map((header) => header.name));
  const keptCaptured = new Set(
    rows.filter((draft) => draft.capturedName !== undefined).map((draft) => draft.capturedName!),
  );
  const removals: string[] = [];
  for (const name of capturedNames) {
    const draft = rows.find((item) => item.capturedName === name);
    if (!draft || !draft.enabled) removals.push(name);
  }
  for (const draft of rows) {
    if (draft.capturedName !== undefined && !keptCaptured.has(draft.capturedName) && !removals.includes(draft.capturedName)) {
      removals.push(draft.capturedName);
    }
  }
  const overrides: Header[] = [];
  let changed = false;
  for (const draft of rows) {
    if (!draft.enabled) continue;
    const name = draft.capturedName ?? draft.name.trim();
    if (!name) continue;
    if (draft.capturedName === undefined) changed = true;
    else if (draft.value !== draft.capturedValue) changed = true;
    overrides.push({ name, value: draft.value });
  }
  if (removals.length > 0) changed = true;
  if (!changed) return {};
  return { headers: overrides, removeHeaders: removals };
}

function countChanges(row: ExchangeRow, rows: DraftRow[]): number {
  let count = 0;
  for (const captured of row.requestHeaders) {
    const draft = rows.find((item) => item.capturedName === captured.name);
    if (!draft || !draft.enabled) count += 1;
    else if (draft.value !== captured.value) count += 1;
  }
  for (const draft of rows) {
    if (draft.capturedName === undefined && draft.enabled && (draft.name.trim() || draft.value)) count += 1;
  }
  return count;
}

function HeaderTable({ headers }: { headers: Header[] }) {
  if (headers.length === 0) {
    return (
      <div className="px-3 py-3 font-mono text-[11px] text-[var(--htk-text-tertiary)]">
        No headers captured.
      </div>
    );
  }
  return (
    <div className="divide-y divide-[var(--htk-hairline)] rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
      {headers.map((header, index) => (
        <div
          key={`${header.name}-${index}`}
          className="grid grid-cols-[minmax(130px,30%)_1fr] gap-3 px-3 py-1.5"
        >
          <span className="htk-data break-all text-[var(--htk-info)]">
            {header.name}
            {header.sensitive ? (
              <span className="ml-1.5 rounded bg-[color-mix(in_srgb,var(--htk-warn)_15%,transparent)] px-1 font-sans text-[9px] uppercase text-[var(--htk-warn)]">
                redacted
              </span>
            ) : null}
          </span>
          <span className="htk-data break-all text-[var(--htk-text-primary)]">{header.value}</span>
        </div>
      ))}
    </div>
  );
}

export function HeadersTab({
  row,
  replayBusy,
  replayStatus,
  onReplay,
}: {
  row: ExchangeRow;
  replayBusy: boolean;
  replayStatus: string | null;
  onReplay: (overrides: HeaderReplayOverrides) => Promise<void>;
}) {
  const [rows, setRows] = useState<DraftRow[]>(() => seedDraft(row.requestHeaders));
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const dirtyRef = useRef(false);
  const nextIdRef = useRef(0);
  const [focusNameId, setFocusNameId] = useState<string | null>(null);
  const capturedKey = capturedKeyOf(row.requestHeaders);

  useEffect(() => {
    setRows(seedDraft(row.requestHeaders));
    dirtyRef.current = false;
    setFocusNameId(null);
    // Reseed when switching exchanges.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [row.id]);

  useEffect(() => {
    // Live headers may arrive after the row is shown; re-seed only while clean.
    if (!dirtyRef.current) {
      setRows(seedDraft(row.requestHeaders));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [capturedKey]);

  const changes = countChanges(row, rows);
  const markDirty = () => {
    dirtyRef.current = true;
  };
  const update = (id: string, patch: Partial<DraftRow>) => {
    markDirty();
    setRows((current) => current.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  };
  const remove = (id: string) => {
    markDirty();
    setRows((current) => current.filter((item) => item.id !== id));
  };
  const resetRow = (draft: DraftRow) => {
    markDirty();
    if (draft.capturedName !== undefined) {
      update(draft.id, { value: draft.capturedValue ?? '', enabled: true });
    } else {
      update(draft.id, { name: '', value: '', enabled: true });
    }
  };
  const addRow = () => {
    markDirty();
    const id = `new-${nextIdRef.current++}`;
    setRows((current) => [
      ...current,
      { id, name: '', value: '', enabled: true },
    ]);
    setFocusNameId(id);
  };
  const replay = async () => {
    await onReplay(buildOverrides(row, rows));
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ReplayBar
        busy={replayBusy}
        status={replayStatus}
        onReplay={() => void replay()}
        hint={changes > 0 ? `${changes} edited` : null}
      />
      <div className="min-h-0 flex-1 overflow-auto p-3">
        <div className="mb-1.5 flex items-center gap-2">
          <SectionLabel>Request</SectionLabel>
          {changes > 0 ? (
            <span className="rounded bg-[color-mix(in_srgb,var(--htk-warn)_15%,transparent)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--htk-warn)]">
              {changes} edited
            </span>
          ) : null}
          <div className="ml-auto flex items-center gap-1.5">
            <ActionButton
              kind="quiet"
              disabled={changes === 0}
              onClick={() => {
                setRows(seedDraft(row.requestHeaders));
                dirtyRef.current = false;
                setFocusNameId(null);
              }}
            >
              <RotateCcw size={11} /> Reset all
            </ActionButton>
            <ActionButton kind="outline" onClick={addRow}>
              <Plus size={11} /> Add header
            </ActionButton>
          </div>
        </div>
        <div className="overflow-hidden rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
          {rows.length === 0 ? (
            <div className="px-3 py-3 font-mono text-[11px] text-[var(--htk-text-tertiary)]">
              No request headers
            </div>
          ) : (
            rows.map((draft) => {
              const isNew = draft.capturedName === undefined;
              const edited = !isNew && draft.value !== (draft.capturedValue ?? '');
              return (
                <div
                  key={draft.id}
                  className={cn(
                    'grid h-7 grid-cols-[22px_minmax(130px,30%)_1fr_54px_48px] items-center border-b border-[var(--htk-hairline)] last:border-b-0',
                    !draft.enabled && 'opacity-55',
                  )}
                >
                  <label className="flex h-7 items-center justify-center" title={draft.enabled ? 'Disable header for replay' : 'Enable header'}>
                    <input
                      type="checkbox"
                      checked={draft.enabled}
                      onChange={(event) => update(draft.id, { enabled: event.target.checked })}
                      aria-label={`Enable ${draft.capturedName ?? (draft.name || 'header')}`}
                      className="h-3 w-3 accent-[var(--htk-signal)]"
                    />
                  </label>
                  {isNew ? (
                    <input
                      autoFocus={focusNameId === draft.id}
                      value={draft.name}
                      onChange={(event) => update(draft.id, { name: event.target.value })}
                      placeholder="header name"
                      spellCheck={false}
                      className="h-7 border-l border-[var(--htk-hairline)] bg-transparent px-2 font-mono text-[11px] text-[var(--htk-info)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:bg-[var(--htk-raised)]"
                    />
                  ) : (
                    <span
                      className="truncate border-l border-[var(--htk-hairline)] px-2 font-mono text-[11px] text-[var(--htk-text-secondary)]"
                      title={draft.capturedName}
                    >
                      {draft.capturedName}
                    </span>
                  )}
                  <input
                    value={draft.value}
                    onChange={(event) => update(draft.id, { value: event.target.value })}
                    placeholder={isNew ? 'value' : undefined}
                    spellCheck={false}
                    className="h-7 border-l border-[var(--htk-hairline)] bg-transparent px-2 font-mono text-[11px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:bg-[var(--htk-raised)]"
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
                      onClick={() => resetRow(draft)}
                      className="flex h-5 w-5 items-center justify-center rounded text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
                    >
                      <RotateCcw size={11} />
                    </button>
                    <button
                      type="button"
                      title={`Remove ${draft.capturedName ?? 'header'}`}
                      onClick={() => remove(draft.id)}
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

        <div className="mt-5 mb-1.5">
          <SectionLabel>Response</SectionLabel>
        </div>
        <HeaderTable headers={row.responseHeaders} />
      </div>
    </div>
  );
}
