import { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  FolderOpen,
  Lock,
  Upload,
} from 'lucide-react';
import type { ApiWorkspace } from '@/lib/use-api';
import { flattenRequests } from '@/lib/api-model';
import {
  loadTeamShareSettings,
  parseTeamShareLink,
  type TeamBundlePayload,
  type TeamShareUpload,
} from '@/lib/api/team-bundle';
import { base64ToBytes, bytesToUtf8 } from '@/lib/api/encoding';
import { Button, Input, Label, Modal, Notice, Segmented, TextArea } from './ui';

export function TeamBundleDialog({
  workspace,
  onClose,
}: {
  workspace: ApiWorkspace;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<'export' | 'import'>('export');
  const [exportAll, setExportAll] = useState(true);
  const [passphrase, setPassphrase] = useState('');
  const [confirmPassphrase, setConfirmPassphrase] = useState('');
  const [exportBusy, setExportBusy] = useState(false);
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  const [uploadBusy, setUploadBusy] = useState(false);
  const [uploadStatus, setUploadStatus] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [share, setShare] = useState<TeamShareUpload | null>(null);
  const [shareSettings, setShareSettings] = useState<{
    enabled: boolean;
    relayUrl: string;
    sharedNotesEnabled: boolean;
    workspaceKey: string;
  }>({ enabled: false, relayUrl: '', sharedNotesEnabled: false, workspaceKey: '' });
  const [shareLoading, setShareLoading] = useState(true);

  const [importSource, setImportSource] = useState('');
  const [importPassphrase, setImportPassphrase] = useState('');
  const [previewBusy, setPreviewBusy] = useState(false);
  const [preview, setPreview] = useState<TeamBundlePayload | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [summary, setSummary] = useState<{
    added: number;
    renamed: number;
    collectionNames: string[];
    warnings: string[];
  } | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  useEffect(() => {
    void loadTeamShareSettings()
      .then(({ settings }) => setShareSettings(settings))
      .catch(() => undefined)
      .finally(() => setShareLoading(false));
  }, []);

  const selected = workspace.selectedCollection;
  const totalRequests = workspace.collections.reduce(
    (total, collection) => total + flattenRequests(collection).length,
    0,
  );
  const selectedRequests = selected ? flattenRequests(selected).length : 0;
  const scopeCount = exportAll ? workspace.collections.length : selected ? 1 : 0;

  const checkExportInput = (): boolean => {
    if (!passphrase) {
      setExportError('Enter a passphrase.');
      return false;
    }
    if (passphrase !== confirmPassphrase) {
      setExportError('The passphrases do not match.');
      return false;
    }
    if (!exportAll && !selected) {
      setExportError('Select a collection to export.');
      return false;
    }
    return true;
  };

  const exportBundle = async () => {
    if (!checkExportInput()) return;
    setExportBusy(true);
    setExportError(null);
    setExportStatus(null);
    try {
      const path = await workspace.exportTeamBundle(
        passphrase,
        exportAll ? null : selected?.docId || workspace.selectedCollectionKey,
      );
      if (path) {
        setPassphrase('');
        setConfirmPassphrase('');
        setExportStatus(`Exported to ${path}`);
      } else {
        setExportStatus('Export cancelled.');
      }
    } catch (err) {
      setExportError(err instanceof Error ? err.message : String(err));
    } finally {
      setExportBusy(false);
    }
  };

  const uploadBundle = async () => {
    if (!checkExportInput() || uploadBusy) return;
    if (shareLoading) {
      setUploadError('Relay settings are still loading.');
      return;
    }
    if (!shareSettings.enabled || !shareSettings.relayUrl.trim()) {
      setUploadError(
        'Relay sharing is off. Configure a relay in ~/.htk/team_share.json to upload.',
      );
      setUploadStatus(null);
      return;
    }
    setUploadBusy(true);
    setUploadError(null);
    setUploadStatus(null);
    setShare(null);
    try {
      const result = await workspace.uploadTeamBundle(
        passphrase,
        exportAll ? null : selected?.docId || workspace.selectedCollectionKey,
      );
      setShare(result);
      setUploadStatus('Uploaded the bundle.');
      try {
        await navigator.clipboard.writeText(result.shareLink);
        setUploadStatus('Uploaded and copied the link to the clipboard.');
      } catch (err) {
        setUploadError(
          `Uploaded, but could not copy the link: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : String(err));
    } finally {
      setUploadBusy(false);
    }
  };

  const copyLink = async () => {
    if (!share) return;
    try {
      await navigator.clipboard.writeText(share.shareLink);
      setUploadStatus('Link copied to the clipboard.');
      setUploadError(null);
    } catch (err) {
      setUploadError(`Could not copy the link: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const previewImport = async () => {
    if (!importPassphrase) {
      setPreviewError('Enter the bundle passphrase.');
      setPreview(null);
      setSummary(null);
      return;
    }
    const source = importSource.trim();
    if (!source) {
      setPreviewError('Paste an encrypted bundle, choose a .htkb file, or enter a relay link.');
      return;
    }
    const link = parseTeamShareLink(source);
    if (!link && /^https?:\/\//i.test(source)) {
      setPreviewError(
        'That relay URL has no bundle id. Paste a share link ending in /s/<id>.',
      );
      return;
    }
    setPreviewBusy(true);
    setPreviewError(null);
    setPreview(null);
    setImportError(null);
    setSummary(null);
    try {
      const payload = await workspace.previewTeamBundle(source, importPassphrase);
      setPreview(payload);
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : String(err));
    } finally {
      setPreviewBusy(false);
    }
  };

  const importBundle = async () => {
    if (!preview) return;
    setImportBusy(true);
    setImportError(null);
    setSummary(null);
    try {
      const result = await workspace.importTeamBundle(preview);
      setImportPassphrase('');
      setPreview(null);
      setSummary(result);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportBusy(false);
    }
  };

  const chooseBundleFile = async () => {
    try {
      const picked = await window.htk.dialogs.openFile([
        { name: 'HTK team bundle', extensions: ['htkb', 'json'] },
      ]);
      if (!picked) return;
      setImportSource(bytesToUtf8(base64ToBytes(picked.base64)));
      setPreview(null);
      setPreviewError(null);
      setSummary(null);
    } catch (err) {
      setPreviewError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Modal
      title="Team bundle"
      subtitle="An encrypted file or self-hosted relay link, not cloud sync. Passphrases never leave this app and secret variable values are already absent from collection storage."
      icon={<Lock size={16} />}
      onClose={() => !exportBusy && !importBusy && onClose()}
      width={780}
      height={660}
    >
      <div className="space-y-4 p-4">
        <div className="flex items-center gap-3">
          <Segmented
            value={tab}
            onChange={(value) => setTab(value as 'export' | 'import')}
            options={[
              { value: 'export', label: 'Export' },
              { value: 'import', label: 'Import' },
            ]}
          />
          <span className="ml-auto font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            {tab === 'export'
              ? `${workspace.collections.length} collection${workspace.collections.length === 1 ? '' : 's'} available`
              : 'Paste an envelope, choose a file or use a relay link'}
          </span>
        </div>

        {tab === 'export' ? (
          <div className="space-y-3">
            <div>
              <Label>Collections</Label>
              <div className="mt-1.5 flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => setExportAll(true)}
                  className={`text-[12px] ${
                    exportAll
                      ? 'text-[var(--htk-signal)]'
                      : 'text-[var(--htk-text-secondary)] hover:text-[var(--htk-text-primary)]'
                  }`}
                >
                  All collections ({workspace.collections.length})
                </button>
                <button
                  type="button"
                  disabled={!selected}
                  onClick={() => setExportAll(false)}
                  className={`max-w-[280px] truncate text-[12px] disabled:opacity-40 ${
                    !exportAll
                      ? 'text-[var(--htk-signal)]'
                      : 'text-[var(--htk-text-secondary)] hover:text-[var(--htk-text-primary)]'
                  }`}
                >
                  {selected ? selected.name : 'Selected collection'}
                </button>
              </div>
              <div className="mt-1 text-[11px] text-[var(--htk-text-secondary)]">
                {scopeCount} collection{scopeCount === 1 ? '' : 's'} ·{' '}
                {exportAll ? totalRequests : selectedRequests} request
                {(exportAll ? totalRequests : selectedRequests) === 1 ? '' : 's'}
              </div>
            </div>
            <div>
              <Label>Passphrase</Label>
              <Input
                type="password"
                value={passphrase}
                onChange={(value) => {
                  setPassphrase(value);
                  setExportError(null);
                }}
                placeholder="Choose a passphrase for this file"
                className="mt-1"
              />
            </div>
            <div>
              <Label>Confirm passphrase</Label>
              <Input
                type="password"
                value={confirmPassphrase}
                onChange={(value) => {
                  setConfirmPassphrase(value);
                  setExportError(null);
                }}
                placeholder="Type it again"
                className="mt-1"
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="signal"
                disabled={exportBusy || uploadBusy}
                onClick={() => void exportBundle()}
              >
                <Download size={13} />
                {exportBusy ? 'Encrypting…' : 'Export to file'}
              </Button>
              <Button
                variant="outline"
                disabled={exportBusy || uploadBusy}
                onClick={() => void uploadBundle()}
              >
                <Copy size={13} />
                {uploadBusy ? 'Uploading…' : 'Upload & copy link'}
              </Button>
            </div>
            {exportError ? (
              <Notice tone="danger">{exportError}</Notice>
            ) : exportStatus ? (
              <Notice tone="signal">{exportStatus}</Notice>
            ) : (
              <div className="text-[11px] text-[var(--htk-text-tertiary)]">
                The encrypted envelope is saved through the file dialog.
              </div>
            )}

            <div className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-3">
              <div className="text-[11px] text-[var(--htk-text-tertiary)]">
                {shareLoading
                  ? 'Loading relay configuration…'
                  : !shareSettings.enabled
                    ? 'Relay sharing is off. Set "enabled": true and a relay URL in ~/.htk/team_share.json to upload.'
                    : !shareSettings.relayUrl.trim()
                      ? 'No relay URL is configured.'
                      : `Uploads go to ${shareSettings.relayUrl}. Passphrases are never sent to the relay.`}
              </div>
              {share ? (
                <div className="mt-2 space-y-1.5">
                  <div className="flex items-center gap-2">
                    <div className="min-w-0 flex-1 break-all font-mono text-[11px] text-[var(--htk-text-primary)]">
                      {share.shareLink}
                    </div>
                    <Button size="sm" variant="quiet" onClick={() => void copyLink()}>
                      <Copy size={12} /> Copy
                    </Button>
                  </div>
                  <div className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                    {share.expiresAt
                      ? `Expires ${share.expiresAt.toLocaleString()}.`
                      : 'The relay did not report an expiry.'}
                  </div>
                </div>
              ) : null}
              {uploadStatus ? (
                <div className="mt-1.5 text-[11px] text-[var(--htk-signal)]">
                  {uploadStatus}
                </div>
              ) : null}
              {uploadError ? (
                <div className="mt-1.5 text-[11px] text-[var(--htk-danger)]">
                  {uploadError}
                </div>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <Label>Encrypted bundle, or relay link</Label>
              <Button size="sm" onClick={() => void chooseBundleFile()}>
                <FolderOpen size={12} /> Choose .htkb file
              </Button>
            </div>
            <TextArea
              value={importSource}
              onChange={(value) => {
                setImportSource(value);
                setPreview(null);
                setPreviewError(null);
                setSummary(null);
              }}
              rows={6}
              placeholder={'Paste {"format":"htk.team-bundle.encrypted", …} or a relay link like https://relay.example/s/abc123'}
              className="text-[11px]"
            />
            <div>
              <Label>Passphrase</Label>
              <Input
                type="password"
                value={importPassphrase}
                onChange={(value) => {
                  setImportPassphrase(value);
                  setPreview(null);
                  setPreviewError(null);
                  setSummary(null);
                }}
                placeholder="Passphrase used when the bundle was exported"
                className="mt-1"
              />
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                disabled={previewBusy || importBusy}
                onClick={() => void previewImport()}
              >
                <Lock size={13} />
                {previewBusy
                  ? 'Working…'
                  : parseTeamShareLink(importSource.trim())
                    ? 'Download & preview'
                    : 'Decrypt & preview'}
              </Button>
              <Button
                variant="signal"
                disabled={!preview || previewBusy || importBusy}
                onClick={() => void importBundle()}
              >
                <Upload size={13} />
                {importBusy ? 'Importing…' : 'Import'}
              </Button>
            </div>
            {previewError ? <Notice tone="danger">{previewError}</Notice> : null}
            {preview ? (
              <div className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-3">
                <div className="text-[11px] text-[var(--htk-text-secondary)]">
                  {preview.collections.length} collection
                  {preview.collections.length === 1 ? '' : 's'} · created{' '}
                  {new Date(preview.createdAt).toLocaleString()} · HTK{' '}
                  {preview.appVersion}
                </div>
                <div className="mt-2 space-y-1">
                  {preview.collections.map((collection, index) => (
                    <div
                      key={index}
                      className="text-[12px] text-[var(--htk-text-primary)]"
                    >
                      •{' '}
                      {typeof collection.name === 'string' && collection.name.trim()
                        ? collection.name
                        : 'Untitled collection'}
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
            {importError ? <Notice tone="danger">{importError}</Notice> : null}
            {summary ? (
              <div className="space-y-1.5">
                <Notice tone="signal">
                  Added {summary.added} collection{summary.added === 1 ? '' : 's'}
                  {summary.renamed ? `; renamed ${summary.renamed} on id collision` : ''}.
                </Notice>
                {summary.warnings.map((warning, index) => (
                  <Notice key={index} tone="warn">
                    {warning}
                  </Notice>
                ))}
              </div>
            ) : null}
          </div>
        )}
      </div>
    </Modal>
  );
}
