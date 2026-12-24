import { useCallback, useEffect, useState } from 'react';
import { ListFilter, Pencil, Play, Plus, Trash2, X } from 'lucide-react';
import type { DaemonState } from '@shared/contract';
import { Hairline } from '@/components/htk/Hairline';
import { MethodPill } from '@/components/htk/MethodPill';
import {
  createMockEntry,
  loadMocksStore,
  makeMockId,
  MOCKS_FILE,
  saveMocksStore,
  validateMock,
  applyMocksToRules,
  type MockEntry,
} from '@/lib/mocks-model';
import { encodeRules, parseRulesForLoad, type CaptureRule } from '@/lib/rules-model';
import { statusTone } from '@/lib/format';
import { cn } from '@/lib/utils';
import { HeaderRowsEditor } from './HeaderRowsEditor';
import {
  FIELD_LABEL_CLASS,
  Field,
  HtkButton,
  Note,
  NumberField,
  TextArea,
  Toggle,
} from './ui';

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface MocksPanelProps {
  daemon: DaemonState | null;
  /**
   * When supplied (e.g. from RulesPage), applying merges mocks into these
   * in-memory rules instead of re-fetching rules.json. Standalone overlay
   * callers can omit it to fetch the document from the daemon.
   */
  rules?: CaptureRule[];
  onRulesApplied?: (rules: CaptureRule[]) => void;
  onClose?: () => void;
}

export function MocksPanel({
  daemon,
  rules,
  onRulesApplied,
  onClose,
}: MocksPanelProps) {
  const connected = daemon?.phase === 'connected';
  const [mocks, setMocks] = useState<MockEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [editing, setEditing] = useState<MockEntry | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void loadMocksStore()
      .then((loaded) => {
        if (cancelled) return;
        setMocks(loaded);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(describeError(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const applyToProxy = useCallback(
    async (next: MockEntry[]) => {
      if (!connected) throw new Error('Connect to the daemon first.');
      let existing: CaptureRule[];
      if (rules !== undefined) {
        existing = rules;
      } else {
        const json = await window.htk.rules.get();
        const loaded = parseRulesForLoad(json);
        if (loaded.error !== null) throw new Error(loaded.error);
        existing = loaded.rules;
      }
      const merged = applyMocksToRules(existing, next);
      await window.htk.rules.set(encodeRules(merged));
      onRulesApplied?.(merged);
      return merged;
    },
    [connected, onRulesApplied, rules],
  );

  const commit = async (next: MockEntry[], successMessage?: string) => {
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      await saveMocksStore(next);
      setMocks(next);
      if (connected) {
        await applyToProxy(next);
        const enabled = next.filter((mock) => mock.enabled).length;
        setStatus(
          successMessage ??
            `Applied ${enabled} mock${enabled === 1 ? '' : 's'}.`,
        );
      } else {
        setStatus(
          successMessage ?? 'Mocks saved locally · connect to daemon to apply.',
        );
      }
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleApply = async () => {
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      await saveMocksStore(mocks);
      if (!connected) throw new Error('Connect to the daemon first.');
      await applyToProxy(mocks);
      const enabled = mocks.filter((mock) => mock.enabled).length;
      setStatus(`Applied ${enabled} mock${enabled === 1 ? '' : 's'}.`);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleMock = (mock: MockEntry) => {
    const next = mocks.map((entry) =>
      entry.id === mock.id ? { ...entry, enabled: !entry.enabled } : entry,
    );
    void commit(next);
  };

  const deleteMock = (mock: MockEntry) => {
    const next = mocks.filter((entry) => entry.id !== mock.id);
    if (editing?.id === mock.id) {
      setEditing(null);
      setIsNew(false);
      setFormError(null);
    }
    void commit(next);
  };

  const startAdd = () => {
    setEditing(
      createMockEntry({
        id: makeMockId(),
        name: '',
        method: 'GET',
        host: '',
        path: '/',
        status: 200,
        headers: [],
        body: '',
        delayMs: 0,
        enabled: true,
      }),
    );
    setIsNew(true);
    setFormError(null);
    setError(null);
  };

  const startEdit = (mock: MockEntry) => {
    setEditing({
      ...mock,
      headers: mock.headers.map((header) => ({ ...header })),
    });
    setIsNew(false);
    setFormError(null);
  };

  const saveDraft = () => {
    if (!editing) return;
    const method = editing.method.trim().toUpperCase() || 'GET';
    const host = editing.host.trim();
    const path = editing.path.trim() || '/';
    const name =
      editing.name.trim() === ''
        ? `Mock ${method} ${host}${path}`
        : editing.name.trim();
    const normalized: MockEntry = {
      ...editing,
      name,
      method,
      host,
      path,
      delayMs: Math.max(0, editing.delayMs),
    };
    const problems = validateMock(normalized);
    if (problems.length > 0) {
      setFormError(problems.join('\n'));
      return;
    }
    const next = isNew
      ? [...mocks, normalized]
      : mocks.map((mock) => (mock.id === normalized.id ? normalized : mock));
    setEditing(null);
    setIsNew(false);
    setFormError(null);
    void commit(
      next,
      isNew ? 'Mock added and applied.' : 'Mock saved and applied.',
    );
  };

  const enabledCount = mocks.filter((mock) => mock.enabled).length;

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-[var(--htk-canvas)]">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3">
        <ListFilter size={14} className="shrink-0 text-[var(--htk-signal)]" />
        <span className="shrink-0 text-[12px] font-semibold text-[var(--htk-text-primary)]">
          Mocks
        </span>
        <span className="shrink-0 font-mono text-[11px] text-[var(--htk-text-tertiary)]">
          {enabledCount} of {mocks.length} enabled
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          {`~/.htk/${MOCKS_FILE} · replaces matching responses; hand-written rules are preserved; only "mock:" rules are regenerated`}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <HtkButton icon={<Plus size={12} />} disabled={busy} onClick={startAdd}>
            Add mock
          </HtkButton>
          <HtkButton
            variant="signal"
            icon={<Play size={12} />}
            disabled={busy}
            onClick={() => void handleApply()}
            title="Apply enabled mocks to the proxy rules document"
          >
            {busy ? 'Working…' : 'Apply to proxy'}
          </HtkButton>
          {onClose ? (
            <button
              type="button"
              aria-label="Close mocks"
              onClick={onClose}
              className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
            >
              <X size={14} />
            </button>
          ) : null}
        </div>
      </div>
      {error ? (
        <div className="whitespace-pre-wrap border-b border-[color-mix(in_srgb,var(--htk-danger)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-danger)_8%,transparent)] px-3 py-2 font-mono text-[11px] text-[var(--htk-danger)]">
          {error}
        </div>
      ) : null}
      {status ? (
        <div className="border-b border-[color-mix(in_srgb,var(--htk-signal)_30%,transparent)] bg-[var(--htk-signal-dim)] px-3 py-1.5 font-mono text-[11px] text-[var(--htk-signal)]">
          {status}
        </div>
      ) : null}
      {!connected ? (
        <div className="border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-1.5 font-mono text-[10.5px] text-[var(--htk-text-tertiary)]">
          Daemon offline — mocks can be edited and saved locally, but not applied
          until the daemon connects.
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1">
        <div className="min-w-0 flex-1 overflow-auto">
          {loading ? (
            <div className="flex h-full items-center justify-center text-[12px] text-[var(--htk-text-tertiary)]">
              Loading mocks…
            </div>
          ) : mocks.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
              <div className="text-[12px] text-[var(--htk-text-tertiary)]">
                No mocks yet. Add one to stub a response locally.
              </div>
              <HtkButton icon={<Plus size={12} />} onClick={startAdd}>
                Add mock
              </HtkButton>
            </div>
          ) : (
            mocks.map((mock) => {
              const selected = editing?.id === mock.id;
              return (
                <div
                  key={mock.id}
                  className={cn(
                    'flex items-center gap-2 border-b border-[var(--htk-hairline)] px-3 py-1.5',
                    selected
                      ? 'bg-[var(--htk-raised)]'
                      : 'hover:bg-[color-mix(in_srgb,var(--htk-raised)_60%,transparent)]',
                  )}
                >
                  <input
                    type="checkbox"
                    checked={mock.enabled}
                    disabled={busy}
                    onChange={() => toggleMock(mock)}
                    aria-label={`Enable ${mock.name}`}
                    className="h-3.5 w-3.5 accent-[var(--htk-signal)]"
                  />
                  <MethodPill method={mock.method} />
                  <button
                    type="button"
                    onClick={() => startEdit(mock)}
                    className="min-w-0 flex-1 text-left outline-none"
                  >
                    <div
                      className={cn(
                        'truncate text-[12px]',
                        mock.enabled
                          ? 'text-[var(--htk-text-primary)]'
                          : 'text-[var(--htk-text-tertiary)]',
                      )}
                    >
                      {mock.name || `Mock ${mock.method} ${mock.host}${mock.path}`}
                    </div>
                    <div className="truncate font-mono text-[10.5px] text-[var(--htk-text-tertiary)]">
                      {mock.host}
                      {mock.path}
                    </div>
                  </button>
                  {mock.delayMs > 0 ? (
                    <span className="shrink-0 font-mono text-[10.5px] text-[var(--htk-text-tertiary)]">
                      {mock.delayMs} ms
                    </span>
                  ) : null}
                  <span
                    className="htk-numeric w-[34px] shrink-0 text-right"
                    style={{ color: statusTone(mock.status) }}
                  >
                    {mock.status}
                  </span>
                  <button
                    type="button"
                    aria-label={`Edit ${mock.name}`}
                    disabled={busy}
                    onClick={() => startEdit(mock)}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[4px] text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
                  >
                    <Pencil size={11} />
                  </button>
                  <button
                    type="button"
                    aria-label={`Delete ${mock.name}`}
                    disabled={busy}
                    onClick={() => deleteMock(mock)}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[4px] text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-danger)] disabled:opacity-40"
                  >
                    <Trash2 size={11} />
                  </button>
                </div>
              );
            })
          )}
        </div>
        {editing ? (
          <>
            <Hairline vertical />
            <div className="flex w-[340px] shrink-0 flex-col bg-[var(--htk-surface)]">
              <div className="flex h-9 shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] px-3">
                <span className="text-[11px] font-semibold uppercase tracking-[0.5px] text-[var(--htk-text-secondary)]">
                  {isNew ? 'New mock' : 'Edit mock'}
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  {editing.id}
                </span>
                <button
                  type="button"
                  aria-label="Cancel edit"
                  onClick={() => {
                    setEditing(null);
                    setIsNew(false);
                    setFormError(null);
                  }}
                  className="flex h-6 w-6 items-center justify-center rounded-[4px] text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
                >
                  <X size={12} />
                </button>
              </div>
              <div className="min-h-0 flex-1 space-y-2 overflow-auto p-3">
                <Field
                  label="Name"
                  value={editing.name}
                  onChange={(value) => setEditing({ ...editing, name: value })}
                  placeholder="Mock GET /items"
                  mono={false}
                  disabled={busy}
                />
                <div className="grid grid-cols-[90px_minmax(0,1fr)] gap-2">
                  <Field
                    label="Method"
                    value={editing.method}
                    onChange={(value) =>
                      setEditing({ ...editing, method: value.toUpperCase() })
                    }
                    placeholder="GET"
                    disabled={busy}
                  />
                  <Field
                    label="Target host"
                    value={editing.host}
                    onChange={(value) => setEditing({ ...editing, host: value })}
                    placeholder="api.example.com"
                    disabled={busy}
                  />
                </div>
                <Field
                  label="Target path"
                  value={editing.path}
                  onChange={(value) => setEditing({ ...editing, path: value })}
                  placeholder="/v1/items"
                  disabled={busy}
                />
                <div className="grid grid-cols-[110px_110px_1fr] items-end gap-2">
                  <NumberField
                    label="Status"
                    value={editing.status}
                    fallback={200}
                    onChange={(value) =>
                      setEditing({ ...editing, status: value ?? 200 })
                    }
                    disabled={busy}
                  />
                  <NumberField
                    label="Delay ms"
                    value={editing.delayMs}
                    onChange={(value) =>
                      setEditing({ ...editing, delayMs: value ?? 0 })
                    }
                    disabled={busy}
                  />
                  <div className="pb-1.5">
                    <Toggle
                      label="Enabled"
                      checked={editing.enabled}
                      onChange={(value) =>
                        setEditing({ ...editing, enabled: value })
                      }
                      disabled={busy}
                    />
                  </div>
                </div>
                <div>
                  <span className={FIELD_LABEL_CLASS}>Response headers</span>
                  <HeaderRowsEditor
                    headers={editing.headers}
                    onChange={(headers) => setEditing({ ...editing, headers })}
                    disabled={busy}
                  />
                </div>
                <TextArea
                  label="Response body"
                  value={editing.body}
                  onChange={(value) => setEditing({ ...editing, body: value })}
                  placeholder="Response body"
                  rows={6}
                  disabled={busy}
                />
                {formError ? <Note tone="danger">{formError}</Note> : null}
                <div className="flex items-center gap-1.5 pt-1">
                  <HtkButton
                    variant="signal"
                    disabled={busy}
                    onClick={saveDraft}
                  >
                    Save mock
                  </HtkButton>
                  <HtkButton
                    disabled={busy}
                    onClick={() => {
                      setEditing(null);
                      setIsNew(false);
                      setFormError(null);
                    }}
                  >
                    Cancel
                  </HtkButton>
                  <span className="ml-auto truncate font-mono text-[9.5px] text-[var(--htk-text-tertiary)]">
                    rule id mock:{editing.id}
                  </span>
                </div>
              </div>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}

export function MocksOverlay({
  daemon,
  onClose,
  rules,
  onRulesApplied,
}: {
  daemon: DaemonState | null;
  onClose: () => void;
  rules?: CaptureRule[];
  onRulesApplied?: (rules: CaptureRule[]) => void;
}) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="flex h-[640px] max-h-full w-[900px] max-w-full flex-col overflow-hidden rounded-lg border border-[var(--htk-border-strong)] bg-[var(--htk-overlay)] shadow-2xl">
        <MocksPanel
          daemon={daemon}
          rules={rules}
          onRulesApplied={onRulesApplied}
          onClose={onClose}
        />
      </div>
    </div>
  );
}
