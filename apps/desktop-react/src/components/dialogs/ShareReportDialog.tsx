import { useCallback, useEffect, useMemo, useState } from 'react';
import { Download, FileText, Upload } from 'lucide-react';
import {
  buildShareReport,
  type ExchangeLike,
  type ShareReportComment,
  type ShareReportDocument,
  type ShareReportFormat,
} from '@/lib/share';
import {
  TeamShareSettingsStore,
  bridgeSecrets,
  bridgeStorage,
  describeError,
  teamRelayUrlProblem,
  type TeamShareSettings,
} from '@/lib/stores';
import { base64ToUtf8, utf8ToBase64 } from '@/lib/team-bundle';
import {
  CopyButton,
  DialogButton,
  DialogShell,
  StatusLine,
} from './DialogShell';
import { cn } from '@/lib/utils';
import { APP_VERSION } from '@/lib/app-version';

export interface ShareReportDialogProps {
  open?: boolean;
  /** Prebuilt report; alternatively pass `exchange` to build it here. */
  report?: ShareReportDocument;
  exchange?: ExchangeLike;
  sessionLabel?: string;
  appVersion?: string;
  appBuild?: string;
  platform?: string;
  requestBody?: string | null;
  responseBody?: string | null;
  comments?: ShareReportComment[];
  initialFormat?: ShareReportFormat;
  onClose: () => void;
  /** Custom save handler; defaults to window.htk.dialogs.saveText. */
  onSave?: (
    format: ShareReportFormat,
    fileName: string,
    text: string,
  ) => Promise<string | null | void> | string | null | void;
  /** Show the relay upload action (default true). */
  allowRelayUpload?: boolean;
}

const FORMATS: { id: ShareReportFormat; label: string }[] = [
  { id: 'markdown', label: 'Markdown' },
  { id: 'json', label: 'JSON' },
  { id: 'html', label: 'HTML' },
];

export function ShareReportDialog({
  open = true,
  report,
  exchange,
  sessionLabel = '',
  appVersion = APP_VERSION,
  appBuild = 'desktop',
  platform = 'desktop',
  requestBody,
  responseBody,
  comments,
  initialFormat = 'markdown',
  onClose,
  onSave,
  allowRelayUpload = true,
}: ShareReportDialogProps) {
  const document = useMemo(() => {
    if (report) return report;
    if (!exchange) return null;
    return buildShareReport({
      exchange,
      sessionLabel,
      appVersion,
      appBuild,
      platform,
      requestBody,
      responseBody,
      comments,
    });
  }, [
    report,
    exchange,
    sessionLabel,
    appVersion,
    appBuild,
    platform,
    requestBody,
    responseBody,
    comments,
  ]);

  const [format, setFormat] = useState<ShareReportFormat>(initialFormat);
  const [saving, setSaving] = useState(false);
  const [savedPath, setSavedPath] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shareSettings, setShareSettings] = useState<TeamShareSettings | null>(null);
  const [shareToken, setShareToken] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [shareLink, setShareLink] = useState<string | null>(null);
  const [uploadStatus, setUploadStatus] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const loadRelaySettings = useCallback(async () => {
    const store = new TeamShareSettingsStore(bridgeStorage(), bridgeSecrets());
    try {
      const settings = await store.load();
      const token = await store.readToken();
      setShareSettings(settings);
      setShareToken(token);
    } catch {
      setShareSettings({ enabled: false, relayUrl: '', sharedNotesEnabled: false, workspaceKey: '' });
      setShareToken(null);
    }
  }, []);

  useEffect(() => {
    if (allowRelayUpload) void loadRelaySettings();
  }, [allowRelayUpload, loadRelaySettings]);

  if (!document) {
    return (
      <DialogShell
        open={open}
        title="Share report"
        icon={<FileText size={16} />}
        onClose={onClose}
        widthClass="w-full max-w-[600px]"
      >
        <StatusLine tone="danger">
          No report or exchange was provided to build a share report.
        </StatusLine>
      </DialogShell>
    );
  }

  const text = document.textFor(format);
  const fileName = document.fileName(format);
  const redactions = document.redactions;

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    setSavedPath(null);
    try {
      let path: string | null | void;
      if (onSave) {
        path = await onSave(format, fileName, text);
      } else {
        const dialogs = typeof window !== 'undefined' ? window.htk?.dialogs : undefined;
        if (!dialogs?.saveText) throw new Error('File saving is unavailable.');
        path = await dialogs.saveText(fileName, text);
      }
      if (path) setSavedPath(String(path));
    } catch (err) {
      setError(`Could not save report: ${describeError(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const upload = async () => {
    if (uploading) return;
    setUploadError(null);
    setUploadStatus(null);
    setShareLink(null);
    if (!shareSettings?.enabled || !shareSettings.relayUrl.trim()) {
      setUploadError(
        'Relay sharing is off. Configure a relay in Settings → Team sharing first.',
      );
      return;
    }
    const problem = teamRelayUrlProblem(shareSettings.relayUrl);
    if (problem) {
      setUploadError(problem);
      return;
    }
    const http = typeof window !== 'undefined' ? window.htk?.http : undefined;
    if (!http?.request) {
      setUploadError('HTTP requests are unavailable outside the desktop app.');
      return;
    }
    setUploading(true);
    try {
      const relay = shareSettings.relayUrl.replace(/\/+$/, '');
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-HTK-Report-Format': format,
      };
      if (shareToken?.trim()) headers.Authorization = `Bearer ${shareToken.trim()}`;
      const payload = JSON.stringify({
        format: 'htk.share-report',
        report_format: format,
        filename: fileName,
        content: text,
      });
      const response = await http.request({
        url: `${relay}/v1/reports`,
        method: 'POST',
        headers,
        bodyBase64: utf8ToBase64(payload),
        timeoutMs: 20000,
      });
      if (response.error) {
        throw new Error(`Could not reach the relay: ${response.error}`);
      }
      const body = base64ToUtf8(response.bodyBase64 ?? '');
      if (response.status < 200 || response.status >= 300) {
        if (response.status === 401 || response.status === 403) {
          throw new Error(
            `The relay rejected the share token (HTTP ${response.status}). Check Settings → Team sharing.`,
          );
        }
        throw new Error(`The relay returned HTTP ${response.status}${body.trim() ? `: ${body.trim().slice(0, 160)}` : ''}.`);
      }
      let link = `${relay}/s/report`;
      try {
        const decoded = JSON.parse(body) as Record<string, unknown>;
        if (typeof decoded.url === 'string' && decoded.url) link = decoded.url;
        else if (typeof decoded.share_link === 'string' && decoded.share_link) link = decoded.share_link;
        else if (typeof decoded.id === 'string' && decoded.id) link = `${relay}/s/${decoded.id}`;
      } catch {
        // Keep the generic relay fallback link.
      }
      setShareLink(link);
      setUploadStatus('Report uploaded to the relay.');
      try {
        await navigator.clipboard.writeText(link);
        setUploadStatus('Report uploaded and link copied to the clipboard.');
      } catch {
        // Clipboard access is optional.
      }
    } catch (err) {
      setUploadError(describeError(err));
    } finally {
      setUploading(false);
    }
  };

  return (
    <DialogShell
      open={open}
      title="Share report"
      subtitle={`${document.fileName(format)} · ${redactions} redaction${redactions === 1 ? '' : 's'}`}
      icon={<FileText size={16} />}
      onClose={onClose}
      widthClass="w-full max-w-[840px]"
      footer={
        <>
          <DialogButton variant="signal" onClick={() => void save()} disabled={saving}>
            <Download size={12} />
            {saving ? 'Saving…' : `Save ${format === 'markdown' ? 'Markdown' : format.toUpperCase()}`}
          </DialogButton>
          <CopyButton text={text} label="Copy report" />
          {allowRelayUpload ? (
            <DialogButton
              variant="outline"
              onClick={() => void upload()}
              disabled={uploading || !shareSettings?.enabled}
              title={
                shareSettings?.enabled
                  ? 'Upload the redacted report to the configured relay'
                  : 'Configure a relay in Settings → Team sharing first'
              }
            >
              <Upload size={12} />
              {uploading ? 'Uploading…' : 'Upload to relay'}
            </DialogButton>
          ) : null}
          <span className="ml-auto text-[11px] text-[var(--htk-text-tertiary)]">
            Preview is the source of truth for copy and save.
          </span>
        </>
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-0.5 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-0.5">
          {FORMATS.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setFormat(item.id)}
              className={cn(
                'rounded px-2 py-1 text-[11px] outline-none transition-colors',
                format === item.id
                  ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                  : 'text-[var(--htk-text-tertiary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]',
              )}
            >
              {item.label}
            </button>
          ))}
        </div>
        <span
          className={cn(
            'rounded-full border px-2 py-0.5 font-mono text-[10px]',
            redactions === 0
              ? 'border-[color-mix(in_srgb,var(--htk-signal)_40%,transparent)] bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
              : 'border-[color-mix(in_srgb,var(--htk-warn)_40%,transparent)] text-[var(--htk-warn)]',
          )}
        >
          {redactions} sensitive value{redactions === 1 ? '' : 's'} redacted
        </span>
        <span className="text-[11px] text-[var(--htk-text-tertiary)]">
          Review the preview before sharing.
        </span>
      </div>

      {savedPath ? (
        <div className="mt-2">
          <StatusLine tone="success">Saved {savedPath}</StatusLine>
        </div>
      ) : null}
      {error ? (
        <div className="mt-2">
          <StatusLine tone="danger">{error}</StatusLine>
        </div>
      ) : null}

      <div className="mt-3 max-h-[52vh] overflow-auto rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-3">
        <pre className="htk-data whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--htk-text-primary)]">
          {text}
        </pre>
      </div>

      {allowRelayUpload ? (
        <div className="mt-3 rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-3 text-[11px] leading-5 text-[var(--htk-text-tertiary)]">
          {shareSettings === null
            ? 'Loading relay configuration…'
            : !shareSettings.enabled
              ? 'Relay sharing is off. Configure a relay in Settings → Team sharing to upload.'
              : !shareSettings.relayUrl.trim()
                ? 'No relay URL is configured. Set one in Settings → Team sharing.'
                : `Uploads go to ${shareSettings.relayUrl}. The report is already redacted; tokens are never included in the report.`}
          {shareLink ? (
            <div className="mt-2">
              <div className="htk-data break-all rounded border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 py-1 text-[11px] text-[var(--htk-text-primary)]">
                {shareLink}
              </div>
              <div className="mt-1">
                <CopyButton text={shareLink} label="Copy link" variant="quiet" />
              </div>
            </div>
          ) : null}
          {uploadStatus ? (
            <div className="mt-1">
              <StatusLine tone="success">{uploadStatus}</StatusLine>
            </div>
          ) : null}
          {uploadError ? (
            <div className="mt-1">
              <StatusLine tone="danger">{uploadError}</StatusLine>
            </div>
          ) : null}
        </div>
      ) : null}
    </DialogShell>
  );
}
