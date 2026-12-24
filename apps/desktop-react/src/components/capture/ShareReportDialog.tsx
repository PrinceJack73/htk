import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, Download } from 'lucide-react';
import type { ExchangeRow } from '@shared/contract';
import { ShareReport, type ShareReportFormat } from '@/lib/capture-share';
import { ActionButton, CaptureDialog } from './ui';
import { cn } from '@/lib/utils';

export function ShareReportDialog({
  row,
  sessionLabel,
  requestBody,
  responseBody,
  appVersion,
  platform,
  onClose,
}: {
  row: ExchangeRow;
  sessionLabel: string;
  requestBody: string | null;
  responseBody: string | null;
  appVersion: string;
  platform: string;
  onClose: () => void;
}) {
  const [format, setFormat] = useState<ShareReportFormat>('markdown');
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedPath, setSavedPath] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<number | null>(null);

  const report = useMemo(
    () =>
      new ShareReport({
        exchange: row,
        sessionLabel,
        appVersion,
        platform,
        requestBody,
        responseBody,
      }),
    [row, sessionLabel, appVersion, platform, requestBody, responseBody],
  );
  const preview = report.textFor(format);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(preview);
      setCopied(true);
      setError(null);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1500);
    } catch (err) {
      setError(`Could not copy report: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setSavedPath(null);
    setError(null);
    try {
      const path = await window.htk.dialogs.saveText(report.fileName(format), preview);
      if (path) setSavedPath(path);
    } catch (err) {
      setError(`Could not save report: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const redactions = report.redactions;
  const badgeColor = redactions === 0 ? 'var(--htk-signal)' : 'var(--htk-warn)';

  return (
    <CaptureDialog
      title="Share request"
      subtitle={
        <span>
          Review the preview before sharing. Credential-shaped headers, query values and body fields are
          replaced with &quot;[redacted]&quot;.
        </span>
      }
      onClose={onClose}
      className="w-[840px]"
    >
      <div className="flex h-[min(600px,64vh)] min-h-0 flex-col p-4">
        <div className="mb-2 flex flex-wrap items-center gap-3">
          <span
            className="inline-flex h-[20px] items-center rounded-sm px-2 font-mono text-[10px] font-medium"
            style={{
              color: badgeColor,
              backgroundColor: `color-mix(in srgb, ${badgeColor} 12%, transparent)`,
              border: `1px solid color-mix(in srgb, ${badgeColor} 35%, transparent)`,
            }}
          >
            {redactions === 0
              ? 'no secrets detected'
              : `${redactions} value${redactions === 1 ? '' : 's'} redacted`}
          </span>
          <div className="flex items-center gap-3">
            {(['markdown', 'html'] as ShareReportFormat[]).map((item) => (
              <button
                key={item}
                type="button"
                onClick={() => setFormat(item)}
                className={cn(
                  'relative pb-1.5 font-mono text-[11px] font-medium outline-none transition-colors',
                  format === item
                    ? 'text-[var(--htk-text-primary)]'
                    : 'text-[var(--htk-text-tertiary)] hover:text-[var(--htk-text-primary)]',
                )}
              >
                {item === 'markdown' ? 'Markdown' : 'HTML'}
                {format === item ? (
                  <span className="absolute inset-x-0 bottom-0 h-px bg-[var(--htk-signal)]" />
                ) : null}
              </button>
            ))}
          </div>
          <span className="ml-auto font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            {report.fileName(format)}
          </span>
        </div>
        {error ? (
          <div className="mb-2 rounded-md border border-[color-mix(in_srgb,var(--htk-danger)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-danger)_8%,transparent)] px-3 py-2 font-mono text-[11px] text-[var(--htk-danger)]">
            {error}
          </div>
        ) : null}
        {savedPath ? (
          <div className="mb-2 truncate font-mono text-[10px] text-[var(--htk-signal)]">
            Saved to {savedPath}
          </div>
        ) : null}
        <div className="min-h-0 flex-1 overflow-auto rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-3">
          <pre className="htk-data m-0 whitespace-pre-wrap break-words text-[var(--htk-text-primary)]">
            {preview}
          </pre>
        </div>
        <div className="mt-2 flex items-center gap-2">
          <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            The preview is the source of truth: the same text is copied or written to disk.
          </span>
          <div className="ml-auto flex items-center gap-1.5">
            <ActionButton kind="outline" onClick={() => void copy()}>
              {copied ? <Check size={11} /> : <Copy size={11} />}
              {copied ? 'Copied' : 'Copy preview'}
            </ActionButton>
            <ActionButton kind="signal" disabled={saving} onClick={() => void save()}>
              <Download size={11} /> {saving ? 'Saving…' : 'Save file'}
            </ActionButton>
          </div>
        </div>
      </div>
    </CaptureDialog>
  );
}
