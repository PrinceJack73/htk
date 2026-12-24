import { useMemo, useState } from 'react';
import {
  Download,
  Pause,
  Pencil,
  Play,
  Plus,
  Square,
  Trash2,
  Upload,
} from 'lucide-react';
import type { SessionRow } from '@shared/contract';
import type { CaptureWorkspace } from '@/lib/use-capture';
import { formatBytes, formatTime } from '@/lib/format';
import { relativeTimeLabel } from '@/lib/capture-request';
import {
  ActionButton,
  CaptureDialog,
  InlineError,
  InlineNote,
  SectionLabel,
  inputClass,
} from './ui';
import { cn } from '@/lib/utils';

function sessionState(session: SessionRow): 'recording' | 'paused' | 'closed' | 'historical' {
  if (session.endedAtUnixMs > 0) return 'closed';
  if (session.state === 'paused') return 'paused';
  return 'recording';
}

function stateColor(state: string): string {
  switch (state) {
    case 'recording':
      return 'var(--htk-signal)';
    case 'paused':
      return 'var(--htk-warn)';
    case 'closed':
      return 'var(--htk-text-tertiary)';
    default:
      return 'var(--htk-info)';
  }
}

export function SessionsDialog({
  workspace,
  onClose,
}: {
  workspace: CaptureWorkspace;
  onClose: () => void;
}) {
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [pendingDelete, setPendingDelete] = useState<SessionRow[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [messages, setMessages] = useState<Record<string, { text: string; error: boolean }>>({});
  const [globalMessage, setGlobalMessage] = useState<{ text: string; error: boolean } | null>(null);

  const { sessions, recordingSessionId, activeSession } = workspace;
  const recording = sessions.find((session) => session.id === recordingSessionId) ?? null;
  const live = Boolean(recording && recording.endedAtUnixMs === 0);
  const paused = live && (recording?.state === 'paused' || workspace.sessionPaused);

  const deletable = useMemo(
    () => sessions.filter((session) => session.id !== recordingSessionId && session.endedAtUnixMs > 0),
    [sessions, recordingSessionId],
  );
  const allSelected = deletable.length > 0 && deletable.every((session) => selected.has(session.id));

  const setMessage = (id: string, text: string, error = false) => {
    setMessages((current) => ({ ...current, [id]: { text, error } }));
  };

  const run = async (key: string, action: () => Promise<void>, errorPrefix: string) => {
    if (busy) return;
    setBusy(key);
    setGlobalMessage(null);
    try {
      await action();
    } catch (err) {
      setGlobalMessage({
        text: `${errorPrefix}: ${err instanceof Error ? err.message : String(err)}`,
        error: true,
      });
    } finally {
      setBusy(null);
    }
  };

  const select = (session: SessionRow) => {
    if (busy) return;
    setBusy(`select-${session.id}`);
    void workspace
      .selectSession(session)
      .then(() => onClose())
      .catch((err: unknown) => {
        setMessage(session.id, `Load failed: ${err instanceof Error ? err.message : String(err)}`, true);
      })
      .finally(() => setBusy(null));
  };

  const submitRename = (session: SessionRow) => {
    const name = renameText.trim();
    if (!name) {
      setMessage(session.id, 'Name must not be empty', true);
      return;
    }
    void run(
      `rename-${session.id}`,
      async () => {
        await workspace.renameSession(session.id, name);
        setRenamingId(null);
        setMessage(session.id, 'Renamed');
      },
      'Rename failed',
    );
  };

  const confirmDelete = () => {
    if (!pendingDelete) return;
    const targets = pendingDelete;
    void run(
      'delete',
      async () => {
        const failures: string[] = [];
        for (const session of targets) {
          try {
            await workspace.deleteSession(session.id);
            setSelected((current) => {
              const next = new Set(current);
              next.delete(session.id);
              return next;
            });
          } catch (err) {
            failures.push(`${session.name || session.id}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        setPendingDelete(null);
        if (failures.length > 0) {
          setGlobalMessage({ text: `Delete failed: ${failures.join('; ')}`, error: true });
        }
      },
      'Delete failed',
    );
  };

  const exportSession = (session: SessionRow) => {
    void run(
      `export-${session.id}`,
      async () => {
        const path = await workspace.exportSession(session.id);
        if (path) setMessage(session.id, `Saved ${path}`);
      },
      'Export failed',
    );
  };

  const importHar = () => {
    void run(
      'import',
      async () => {
        const imported = await workspace.importHar();
        if (imported) onClose();
      },
      'Import failed',
    );
  };

  return (
    <CaptureDialog
      title="Sessions"
      subtitle="Switching loads stored exchanges; live updates continue only for the active session."
      onClose={onClose}
      className="w-[620px]"
      footer={
        <div className="flex w-full flex-wrap items-center gap-2">
          <ActionButton
            kind="signal"
            disabled={Boolean(busy) || workspace.sessionBusy}
            onClick={() =>
              void run(
                'new',
                async () => {
                  await workspace.newSession();
                  onClose();
                },
                'New session failed',
              )
            }
          >
            <Plus size={12} /> New session
          </ActionButton>
          {live ? (
            <ActionButton
              disabled={Boolean(busy) || workspace.sessionBusy}
              onClick={() =>
                void run(
                  'pause',
                  async () => {
                    if (paused) await workspace.resumeSession();
                    else await workspace.pauseSession();
                  },
                  paused ? 'Resume failed' : 'Pause failed',
                )
              }
            >
              {paused ? <Play size={12} /> : <Pause size={12} />}
              {paused ? 'Resume' : 'Pause'}
            </ActionButton>
          ) : null}
          {live ? (
            <ActionButton
              kind="danger"
              disabled={Boolean(busy) || workspace.sessionBusy}
              onClick={() =>
                void run(
                  'stop',
                  async () => {
                    await workspace.stopSession();
                  },
                  'Stop failed',
                )
              }
            >
              <Square size={11} /> Stop session
            </ActionButton>
          ) : null}
          <ActionButton disabled={Boolean(busy)} onClick={importHar}>
            <Upload size={12} /> Import HAR
          </ActionButton>
          <ActionButton
            disabled={Boolean(busy) || !activeSession}
            onClick={() =>
              void run(
                'export-active',
                async () => {
                  const path = await workspace.exportSession(activeSession?.id);
                  if (path) setGlobalMessage({ text: `Saved ${path}`, error: false });
                },
                'Export failed',
              )
            }
          >
            <Download size={12} /> Export HAR
          </ActionButton>
          <div className="ml-auto flex items-center gap-2">
            {deletable.length > 0 ? (
              <ActionButton
                kind="danger"
                disabled={selected.size === 0 || Boolean(busy)}
                onClick={() =>
                  setPendingDelete(sessions.filter((session) => selected.has(session.id)))
                }
              >
                <Trash2 size={12} /> Delete{selected.size > 0 ? ` (${selected.size})` : ''}
              </ActionButton>
            ) : null}
          </div>
        </div>
      }
    >
      {pendingDelete ? (
        <div className="p-5">
          <div className="font-display text-[14px] font-semibold text-[var(--htk-text-primary)]">
            {pendingDelete.length === 1 ? 'Delete session?' : `Delete ${pendingDelete.length} sessions?`}
          </div>
          <div className="mt-2 text-[12px] leading-5 text-[var(--htk-text-secondary)]">
            Their exchanges and unreferenced bodies are removed. This cannot be undone.
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <ActionButton onClick={() => setPendingDelete(null)} disabled={busy === 'delete'}>
              Cancel
            </ActionButton>
            <ActionButton kind="danger" onClick={confirmDelete} disabled={busy === 'delete'}>
              {busy === 'delete' ? 'Deleting…' : 'Delete'}
            </ActionButton>
          </div>
        </div>
      ) : (
        <div className="p-3">
          {globalMessage ? (
            <div className="mb-2">
              {globalMessage.error ? (
                <InlineError>{globalMessage.text}</InlineError>
              ) : (
                <InlineNote tone="signal">{globalMessage.text}</InlineNote>
              )}
            </div>
          ) : null}
          {sessions.length === 0 ? (
            <div className="p-6 text-center font-mono text-[11px] text-[var(--htk-text-tertiary)]">
              No sessions recorded yet.
            </div>
          ) : (
            <>
              <div className="mb-1 flex items-center gap-2 px-2">
                <input
                  type="checkbox"
                  aria-label="Select all deletable sessions"
                  checked={allSelected}
                  disabled={deletable.length === 0}
                  onChange={(event) => {
                    const next = new Set<string>();
                    if (event.target.checked) {
                      for (const session of deletable) next.add(session.id);
                    }
                    setSelected(next);
                  }}
                  className="h-3 w-3 accent-[var(--htk-signal)]"
                />
                <SectionLabel>Sessions</SectionLabel>
              </div>
              <div className="divide-y divide-[var(--htk-hairline)]">
                {sessions.map((session) => {
                  const viewing = activeSession?.id === session.id;
                  const isRecording = session.id === recordingSessionId;
                  const state = sessionState(session);
                  const stateLabel = session.endedAtUnixMs > 0 ? 'closed' : state;
                  const rowBusy = busy === `select-${session.id}` || busy === `rename-${session.id}` || busy === `export-${session.id}`;
                  const message = messages[session.id];
                  const canDelete = !isRecording && session.endedAtUnixMs > 0;
                  const name = session.name || session.id;
                  return (
                    <div
                      key={session.id}
                      className={cn(
                        'rounded-md px-2 py-2',
                        viewing ? 'bg-[var(--htk-raised)]' : 'hover:bg-[color-mix(in_srgb,var(--htk-raised)_55%,transparent)]',
                      )}
                    >
                      <div className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          aria-label={`Select ${name}`}
                          checked={selected.has(session.id)}
                          disabled={!canDelete}
                          onChange={(event) => {
                            setSelected((current) => {
                              const next = new Set(current);
                              if (event.target.checked) next.add(session.id);
                              else next.delete(session.id);
                              return next;
                            });
                          }}
                          className="h-3 w-3 shrink-0 accent-[var(--htk-signal)]"
                        />
                        <span
                          className="h-1.5 w-1.5 shrink-0 rounded-full"
                          style={{ backgroundColor: stateColor(stateLabel) }}
                        />
                        {renamingId === session.id ? (
                          <input
                            autoFocus
                            value={renameText}
                            onChange={(event) => setRenameText(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') submitRename(session);
                              if (event.key === 'Escape') setRenamingId(null);
                            }}
                            className={cn(inputClass, 'h-6 max-w-[260px] flex-1')}
                          />
                        ) : (
                          <button
                            type="button"
                            onClick={() => select(session)}
                            disabled={Boolean(busy)}
                            className="min-w-0 flex-1 truncate text-left font-mono text-[12px] text-[var(--htk-text-primary)] outline-none hover:text-[var(--htk-signal)] disabled:opacity-50"
                            title={session.id}
                          >
                            {name}
                          </button>
                        )}
                        <span
                          className="shrink-0 rounded px-1 py-0.5 font-mono text-[9px] uppercase"
                          style={{
                            color: stateColor(stateLabel),
                            backgroundColor: `color-mix(in srgb, ${stateColor(stateLabel)} 12%, transparent)`,
                          }}
                        >
                          {stateLabel}
                        </span>
                        <span className="shrink-0 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                          {session.requestCount} req · {formatBytes(session.bytesCaptured)}
                        </span>
                        <span className="w-[74px] shrink-0 text-right font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                          {session.startedAtUnixMs ? relativeTimeLabel(session.startedAtUnixMs) : '—'}
                        </span>
                        <div className="flex shrink-0 items-center gap-0.5">
                          {renamingId === session.id ? (
                            <>
                              <ActionButton
                                kind="signal"
                                disabled={rowBusy}
                                onClick={() => submitRename(session)}
                              >
                                Save
                              </ActionButton>
                              <ActionButton onClick={() => setRenamingId(null)}>Cancel</ActionButton>
                            </>
                          ) : (
                            <>
                              <button
                                type="button"
                                title="Rename session"
                                disabled={Boolean(busy)}
                                onClick={() => {
                                  setRenamingId(session.id);
                                  setRenameText(session.name || '');
                                  setMessage(session.id, '');
                                }}
                                className="flex h-6 w-6 items-center justify-center rounded text-[var(--htk-text-tertiary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
                              >
                                <Pencil size={12} />
                              </button>
                              <button
                                type="button"
                                title="Export HAR"
                                disabled={Boolean(busy)}
                                onClick={() => exportSession(session)}
                                className="flex h-6 w-6 items-center justify-center rounded text-[var(--htk-text-tertiary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
                              >
                                <Download size={12} />
                              </button>
                              <button
                                type="button"
                                title={canDelete ? 'Delete session' : 'The active session cannot be deleted'}
                                disabled={!canDelete || Boolean(busy)}
                                onClick={() => setPendingDelete([session])}
                                className="flex h-6 w-6 items-center justify-center rounded text-[var(--htk-text-tertiary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-danger)] disabled:opacity-25"
                              >
                                <Trash2 size={12} />
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                      <div className="mt-0.5 flex items-center gap-2 pl-5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                        <span>{session.id}</span>
                        {session.startedAtUnixMs ? <span>started {formatTime(session.startedAtUnixMs)}</span> : null}
                        {rowBusy ? <span className="text-[var(--htk-info)]">Working…</span> : null}
                      </div>
                      {message && message.text ? (
                        <div
                          className="mt-1 pl-5 font-mono text-[10px] break-all"
                          style={{ color: message.error ? 'var(--htk-danger)' : 'var(--htk-signal)' }}
                        >
                          {message.text}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}
    </CaptureDialog>
  );
}
