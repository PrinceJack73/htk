import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronRight, FileJson, FolderOpen, X } from 'lucide-react';
import type { SessionRow } from '@shared/contract';
import { parseHarDocument, type HarPreview } from '@/lib/share';
import { base64ToUtf8 } from '@/lib/team-bundle';
import { describeError } from '@/lib/stores';
import {
  DialogButton,
  StatusLine,
  dialogInputClass,
  dialogLabelClass,
  dialogTextareaClass,
} from './DialogShell';

export interface HarImportPageProps {
  /** Render nothing when false; defaults to true (standalone page). */
  open?: boolean;
  /** When provided, shows a close/back control in the header. */
  onClose?: () => void;
  initialSource?: string;
  autoImport?: boolean;
  sessionName?: string;
  /** Called after a successful import. */
  onImported?: (session: SessionRow) => void | Promise<void>;
  /** Optional callback to switch the capture UI to the imported session. */
  onSwitchSession?: (session: SessionRow) => void | Promise<void>;
}

export function HarImportPage({
  open = true,
  onClose,
  initialSource = '',
  autoImport = false,
  sessionName: initialSessionName = '',
  onImported,
  onSwitchSession,
}: HarImportPageProps) {
  const [source, setSource] = useState(initialSource);
  const [name, setName] = useState(initialSessionName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [imported, setImported] = useState<SessionRow | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);

  const preview: HarPreview | null = useMemo(() => {
    const trimmed = source.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
    try {
      return parseHarDocument(trimmed);
    } catch {
      return null;
    }
  }, [source]);

  const previewError = useMemo(() => {
    const trimmed = source.trim();
    if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) return null;
    try {
      parseHarDocument(trimmed);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }, [source]);

  const runImport = useCallback(async () => {
    if (busy) return;
    const trimmed = source.trim();
    if (!trimmed) {
      setError('Paste a HAR document or choose a .har file.');
      setStatus(null);
      return;
    }
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
      setError(
        'That looks like a file path. Use Choose HAR file to pick it, or paste the HAR JSON directly.',
      );
      setStatus(null);
      return;
    }
    setBusy(true);
    setError(null);
    setStatus(null);
    setImported(null);
    try {
      const session = await window.htk.capture.importHar(trimmed, name.trim());
      setImported(session);
      setStatus(
        `Imported ${session.requestCount} request${session.requestCount === 1 ? '' : 's'} into "${session.name}".`,
      );
      await onImported?.(session);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  }, [busy, source, name, onImported]);

  useEffect(() => {
    if (!initialSource.trim()) return;
    setSource(initialSource);
    if (autoImport) {
      const timer = window.setTimeout(() => void runImport(), 0);
      return () => window.clearTimeout(timer);
    }
    return undefined;
    // Only run for the initial prop values; later edits are explicit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!open) return null;

  const pickFile = async () => {
    const dialogs = typeof window !== 'undefined' ? window.htk?.dialogs : undefined;
    if (!dialogs?.openFile) {
      setError('File picking is unavailable. Paste the HAR document instead.');
      return;
    }
    try {
      const file = await dialogs.openFile([
        { name: 'HAR', extensions: ['har', 'json'] },
      ]);
      if (!file) return;
      setSource(base64ToUtf8(file.base64));
      setFileName(file.name);
      setError(null);
      setStatus(null);
      setImported(null);
    } catch (err) {
      setError(`Could not open HAR file: ${describeError(err)}`);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col overflow-auto bg-[var(--htk-canvas)]">
      <div className="mx-auto flex w-full max-w-[820px] flex-1 flex-col p-4">
        <div className="flex items-center gap-2">
          <FileJson size={18} className="text-[var(--htk-signal)]" />
          <h1 className="font-display text-[18px] font-semibold tracking-[-0.2px] text-[var(--htk-text-primary)]">
            Import HAR
          </h1>
          <span className="text-[11px] text-[var(--htk-text-tertiary)]">
            HAR 1.2 · one closed session
          </span>
          {onClose ? (
            <button
              type="button"
              aria-label="Close HAR import"
              onClick={onClose}
              className="ml-auto flex h-7 w-7 items-center justify-center rounded-md text-[var(--htk-text-tertiary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
            >
              <X size={14} />
            </button>
          ) : null}
        </div>
        <p className="mt-1 text-[12px] leading-5 text-[var(--htk-text-secondary)]">
          A HAR 1.2 document becomes one closed session. Paste the JSON or
          choose a .har file; bodies are decoded (base64 included) and stored up
          to 1 MiB each.
        </p>

        <div className="mt-4 rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-4">
          <div className="mb-2 flex items-center gap-2">
            <span className={dialogLabelClass}>HAR document</span>
            <span className="ml-auto">
              <DialogButton variant="quiet" onClick={() => void pickFile()}>
                <FolderOpen size={12} /> Choose HAR file
              </DialogButton>
            </span>
          </div>
          {fileName ? (
            <div className="mb-1.5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
              Loaded from {fileName}
            </div>
          ) : null}
          <textarea
            value={source}
            onChange={(event) => {
              setSource(event.target.value);
              setFileName(null);
              setError(null);
              setStatus(null);
              setImported(null);
            }}
            rows={9}
            spellCheck={false}
            placeholder={'Paste {"log": …} here, or use Choose HAR file'}
            className={dialogTextareaClass}
          />
          <label className="mt-3 block max-w-[360px]">
            <span className={dialogLabelClass}>Session name (optional)</span>
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="HAR import"
              className={dialogInputClass}
            />
          </label>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <DialogButton variant="signal" onClick={() => void runImport()} disabled={busy}>
              <ChevronRight size={12} />
              {busy ? 'Importing…' : 'Import'}
            </DialogButton>
            <DialogButton
              variant="quiet"
              disabled={busy}
              onClick={() => {
                setSource('');
                setName('');
                setFileName(null);
                setError(null);
                setStatus(null);
                setImported(null);
              }}
            >
              Clear
            </DialogButton>
            {imported && onSwitchSession ? (
              <DialogButton
                variant="outline"
                onClick={() => void onSwitchSession(imported)}
              >
                Open session "{imported.name}"
              </DialogButton>
            ) : null}
          </div>

          {previewError ? (
            <div className="mt-3">
              <StatusLine tone="danger">{previewError}</StatusLine>
            </div>
          ) : null}
          {error ? (
            <div className="mt-3">
              <StatusLine tone="danger">{error}</StatusLine>
            </div>
          ) : null}
          {status ? (
            <div className="mt-3">
              <StatusLine tone="success">{status}</StatusLine>
            </div>
          ) : null}

          {preview ? (
            <div className="mt-4 overflow-hidden rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-canvas)]">
              <div className="flex items-center gap-2 border-b border-[var(--htk-hairline)] px-3 py-2 text-[11px] text-[var(--htk-text-tertiary)]">
                <span className="font-medium uppercase tracking-[0.4px]">
                  Preview
                </span>
                <span>
                  {preview.entries.length} entr{preview.entries.length === 1 ? 'y' : 'ies'}
                </span>
                {preview.version ? <span>HAR {preview.version}</span> : null}
                {preview.creator ? <span>· {preview.creator}</span> : null}
                <span className="ml-auto">No bytes leave this machine until Import</span>
              </div>
              {preview.entries.length === 0 ? (
                <div className="p-4 text-[12px] text-[var(--htk-text-tertiary)]">
                  The HAR log contains no entries.
                </div>
              ) : (
                <div className="max-h-[300px] divide-y divide-[var(--htk-hairline)] overflow-auto">
                  {preview.entries.map((entry) => (
                    <div key={`${entry.index}-${entry.url}`} className="px-3 py-1.5">
                      <div className="flex items-center gap-2">
                        <span className="w-12 shrink-0 font-mono text-[10px] font-medium text-[var(--htk-signal)]">
                          {entry.method}
                        </span>
                        <span
                          className={
                            entry.status >= 500
                              ? 'w-9 shrink-0 font-mono text-[10px] text-[var(--htk-danger)]'
                              : entry.status >= 400
                                ? 'w-9 shrink-0 font-mono text-[10px] text-[var(--htk-warn)]'
                                : 'w-9 shrink-0 font-mono text-[10px] text-[var(--htk-text-secondary)]'
                          }
                        >
                          {entry.status || '—'}
                        </span>
                        <span
                          className="htk-data min-w-0 flex-1 truncate text-[11px] text-[var(--htk-text-primary)]"
                          title={entry.url}
                        >
                          {entry.url}
                        </span>
                        <span className="shrink-0 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                          {Math.round(entry.durationMs)} ms
                        </span>
                      </div>
                      <div className="mt-0.5 pl-14 font-mono text-[9px] text-[var(--htk-text-tertiary)]">
                        {entry.requestHeaders.length} req headers ·{' '}
                        {entry.responseHeaders.length} resp headers · req{' '}
                        {entry.requestBodySize} B · resp {entry.responseBodySize} B
                        {entry.mimeType ? ` · ${entry.mimeType}` : ''}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
