import { useCallback, useEffect, useMemo, useState } from 'react';
import { Download, FolderOpen, Lock, Upload } from 'lucide-react';
import type { ApiCollectionDocument } from '@shared/contract';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import {
  TeamBundleException,
  TeamShareException,
  TeamBundlePayload,
  base64ToUtf8,
  createTeamBundleEnvelope,
  decryptTeamBundleEnvelope,
  downloadTeamBundleEnvelope,
  parseTeamShareLink,
  teamBundleFileName,
  uploadTeamBundleEnvelope,
  type BundleCollectionDocument,
  type TeamShareUpload,
} from '@/lib/team-bundle';
import {
  TeamShareSettingsStore,
  bridgeSecrets,
  bridgeStorage,
  describeError,
  teamRelayUrlProblem,
  type TeamShareSettings,
} from '@/lib/stores';
import {
  CopyButton,
  DialogButton,
  DialogShell,
  StatusLine,
  dialogInputClass,
  dialogLabelClass,
  dialogTextareaClass,
} from './DialogShell';
import { cn } from '@/lib/utils';

export interface TeamBundleDialogProps {
  open?: boolean;
  onClose: () => void;
  /** Collections to export. Accepts storage documents or ApiCollectionDocument rows. */
  collections: Array<BundleCollectionDocument | ApiCollectionDocument>;
  selectedCollectionId?: string | null;
  appVersion?: string;
  /** Called after a bundle is decrypted and the user confirms Import. */
  onImported?: (payload: TeamBundlePayload) => void | Promise<void>;
  onCollectionsImported?: (collections: BundleCollectionDocument[]) => void | Promise<void>;
  onExport?: (
    fileName: string,
    envelope: string,
  ) => Promise<string | null | void> | string | null | void;
  shareStore?: TeamShareSettingsStore;
}

type BundleTab = 'export' | 'import';

function normalizeCollections(
  input: Array<BundleCollectionDocument | ApiCollectionDocument>,
): BundleCollectionDocument[] {
  return input.map((item) => {
    const raw = item as Record<string, unknown>;
    if (typeof raw.document === 'string') {
      try {
        const parsed = JSON.parse(raw.document) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const map = { ...(parsed as BundleCollectionDocument) };
          if (!map.name && typeof raw.name === 'string') map.name = raw.name;
          if (!map.id && typeof raw.id === 'string') map.id = raw.id;
          return map;
        }
      } catch {
        // Fall back to the wrapper document below.
      }
    }
    return { ...raw };
  });
}

function collectionKey(item: BundleCollectionDocument): string {
  if (typeof item.id === 'string' && item.id) return item.id;
  if (typeof item.name === 'string') return item.name;
  return '';
}

function collectionLabel(item: BundleCollectionDocument, index: number): string {
  if (typeof item.name === 'string' && item.name.trim()) return item.name.trim();
  if (typeof item.id === 'string' && item.id.trim()) return item.id.trim();
  return `Collection ${index + 1}`;
}

function collectionRequestCount(item: BundleCollectionDocument): number {
  const countItems = (raw: unknown): number => {
    if (!Array.isArray(raw)) return 0;
    let count = 0;
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const map = entry as Record<string, unknown>;
      if (Array.isArray(map.items)) count += countItems(map.items);
      else count += 1;
    }
    return count;
  };
  if (Array.isArray(item.items)) return countItems(item.items);
  if (Array.isArray(item.requests)) return item.requests.length;
  return 0;
}

function looksLikeHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && Boolean(url.hostname);
  } catch {
    return false;
  }
}

export function TeamBundleDialog({
  open = true,
  onClose,
  collections,
  selectedCollectionId = null,
  appVersion = '0.10.x',
  onImported,
  onCollectionsImported,
  onExport,
  shareStore,
}: TeamBundleDialogProps) {
  const normalized = useMemo(() => normalizeCollections(collections), [collections]);
  const selectedIndex = useMemo(() => {
    if (!selectedCollectionId) return -1;
    return normalized.findIndex(
      (item) =>
        collectionKey(item) === selectedCollectionId ||
        (typeof item.name === 'string' && item.name === selectedCollectionId),
    );
  }, [normalized, selectedCollectionId]);

  const [tab, setTab] = useState<BundleTab>('export');
  const [exportAll, setExportAll] = useState(true);
  const [passphrase, setPassphrase] = useState('');
  const [confirm, setConfirm] = useState('');
  const [exportBusy, setExportBusy] = useState(false);
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [uploadStatus, setUploadStatus] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadResult, setUploadResult] = useState<TeamShareUpload | null>(null);

  const [shareSettings, setShareSettings] = useState<TeamShareSettings | null>(null);
  const [shareToken, setShareToken] = useState<string | null>(null);
  const [shareConfigError, setShareConfigError] = useState<string | null>(null);

  const [importSource, setImportSource] = useState('');
  const [importPassphrase, setImportPassphrase] = useState('');
  const [previewBusy, setPreviewBusy] = useState(false);
  const [preview, setPreview] = useState<TeamBundlePayload | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [importDownloadStatus, setImportDownloadStatus] = useState<string | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [importStatus, setImportStatus] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  const store = useMemo(
    () => shareStore ?? new TeamShareSettingsStore(bridgeStorage(), bridgeSecrets()),
    [shareStore],
  );

  const loadShare = useCallback(async () => {
    try {
      const settings = await store.load();
      const token = await store.readToken();
      setShareSettings(settings);
      setShareToken(token);
      setShareConfigError(null);
    } catch (err) {
      setShareSettings({ enabled: false, relayUrl: '' });
      setShareToken(null);
      setShareConfigError(`Could not load relay settings: ${describeError(err)}`);
    }
  }, [store]);

  useEffect(() => {
    void loadShare();
  }, [loadShare]);

  const scopeCollections = useMemo(() => {
    if (exportAll) return normalized;
    if (selectedIndex >= 0) return [normalized[selectedIndex]];
    return [];
  }, [exportAll, normalized, selectedIndex]);

  const scopeRequests = useMemo(
    () => scopeCollections.reduce((sum, item) => sum + collectionRequestCount(item), 0),
    [scopeCollections],
  );

  const checkExportInput = (): boolean => {
    if (!exportAll && selectedIndex < 0) {
      setExportError('Select a collection to export.');
      return false;
    }
    if (scopeCollections.length === 0) {
      setExportError('There are no collections to export.');
      return false;
    }
    if (!passphrase) {
      setExportError('Enter a passphrase to export the bundle.');
      return false;
    }
    if (passphrase !== confirm) {
      setExportError('The passphrases do not match.');
      return false;
    }
    return true;
  };

  const saveEnvelope = async (envelope: string): Promise<string | null> => {
    const fileName = teamBundleFileName();
    if (onExport) {
      const result = await onExport(fileName, envelope);
      return result ? String(result) : null;
    }
    const dialogs = typeof window !== 'undefined' ? window.htk?.dialogs : undefined;
    if (!dialogs?.saveText) {
      throw new Error('File saving is unavailable in this environment.');
    }
    return dialogs.saveText(fileName, envelope);
  };

  const exportBundle = async () => {
    if (exportBusy) return;
    setExportError(null);
    setExportStatus(null);
    setUploadError(null);
    setUploadResult(null);
    if (!checkExportInput()) return;
    setExportBusy(true);
    try {
      const envelope = await createTeamBundleEnvelope({
        collections: scopeCollections,
        appVersion,
        passphrase,
      });
      const path = await saveEnvelope(envelope);
      setPassphrase('');
      setConfirm('');
      setExportStatus(path ? `Exported to ${path}` : 'Bundle encrypted.');
    } catch (err) {
      setExportError(
        err instanceof TeamBundleException ? err.message : describeError(err),
      );
    } finally {
      setExportBusy(false);
    }
  };

  const uploadAndCopy = async () => {
    if (uploadBusy) return;
    setUploadError(null);
    setUploadStatus(null);
    setUploadResult(null);
    if (!checkExportInput()) return;
    if (!shareSettings) {
      setUploadError('Relay settings are still loading.');
      return;
    }
    if (!shareSettings.enabled || !shareSettings.relayUrl.trim()) {
      setUploadError(
        'Relay sharing is off. Configure a relay in Settings → Team sharing first.',
      );
      return;
    }
    const relayProblem = teamRelayUrlProblem(shareSettings.relayUrl);
    if (relayProblem) {
      setUploadError(relayProblem);
      return;
    }
    setUploadBusy(true);
    try {
      const envelope = await createTeamBundleEnvelope({
        collections: scopeCollections,
        appVersion,
        passphrase,
      });
      const result = await uploadTeamBundleEnvelope(envelope, {
        relayUrl: shareSettings.relayUrl,
        token: shareToken,
      });
      setUploadResult(result);
      setUploadStatus('Uploaded the bundle.');
      try {
        await navigator.clipboard.writeText(result.shareLink);
        setUploadStatus('Uploaded and copied the link to the clipboard.');
      } catch {
        setUploadError('Uploaded, but could not copy the link to the clipboard.');
      }
    } catch (err) {
      setUploadError(
        err instanceof TeamBundleException ? err.message : describeError(err),
      );
    } finally {
      setUploadBusy(false);
    }
  };

  const pickImportFile = async () => {
    const dialogs = typeof window !== 'undefined' ? window.htk?.dialogs : undefined;
    if (!dialogs?.openFile) {
      setPreviewError('File picking is unavailable. Paste the envelope instead.');
      return;
    }
    try {
      const file = await dialogs.openFile([
        { name: 'HTK team bundle', extensions: ['htkb', 'json'] },
      ]);
      if (!file) return;
      setImportSource(base64ToUtf8(file.base64));
      setPreview(null);
      setPreviewError(null);
      setImportStatus(null);
    } catch (err) {
      setPreviewError(`Could not open the bundle: ${describeError(err)}`);
    }
  };

  const previewImport = async () => {
    if (previewBusy) return;
    setPreviewError(null);
    setPreview(null);
    setPreview(null);
    setImportStatus(null);
    setImportError(null);
    setImportDownloadStatus(null);
    if (!importPassphrase) {
      setPreviewError('Enter the bundle passphrase.');
      return;
    }
    const source = importSource.trim();
    if (!source) {
      setPreviewError('Paste a team bundle, choose a file, or paste a relay link.');
      return;
    }
    const link = parseTeamShareLink(source);
    if (!link && looksLikeHttpUrl(source)) {
      setPreviewError(
        'That relay URL has no bundle id. Paste a share link ending in /s/<id>.',
      );
      return;
    }
    if (!link && !source.startsWith('{')) {
      setPreviewError(
        'Paste the encrypted bundle JSON, use Choose file, or paste a relay share link.',
      );
      return;
    }
    setPreviewBusy(true);
    try {
      let envelope = source;
      if (link) {
        if (!shareSettings) {
          throw new TeamShareException('Relay settings are still loading.');
        }
        const relayBase = shareSettings.relayUrl || link.relayUrl;
        envelope = await downloadTeamBundleEnvelope(source, {
          relayUrl: relayBase,
          token: shareToken,
        });
        setImportDownloadStatus(`Downloaded bundle ${link.id} from the relay.`);
      }
      const payload = await decryptTeamBundleEnvelope(envelope, importPassphrase);
      setPreview(payload);
    } catch (err) {
      if (err instanceof Error && err.name === 'TeamShareException') {
        setPreviewError(err.message);
      } else if (err instanceof TeamBundleException) {
        setPreviewError(err.message);
      } else {
        setPreviewError(describeError(err));
      }
    } finally {
      setPreviewBusy(false);
    }
  };

  const importBundle = async () => {
    if (!preview || importBusy) return;
    setImportBusy(true);
    setImportError(null);
    try {
      await onImported?.(preview);
      await onCollectionsImported?.(preview.collections);
      setImportStatus(
        `Imported ${preview.collectionCount} collection${preview.collectionCount === 1 ? '' : 's'}: ${preview.collectionNames.join(', ')}.`,
      );
      setImportPassphrase('');
    } catch (err) {
      setImportError(describeError(err));
    } finally {
      setImportBusy(false);
    }
  };

  const relayConfigured =
    Boolean(shareSettings?.enabled && shareSettings.relayUrl.trim()) &&
    !shareConfigError;

  return (
    <DialogShell
      open={open}
      title="Team bundle"
      subtitle="Encrypted API collections · AES-256-GCM"
      icon={<Lock size={16} />}
      onClose={onClose}
      widthClass="w-full max-w-[760px]"
      footer={
        <div className="flex min-w-0 flex-1 items-center gap-4 border-b-0">
          <Tabs
            value={tab}
            onValueChange={(value) => setTab(value as BundleTab)}
            variant="underline"
            icons="selected"
            className="inline-flex min-w-0"
          >
            <TabsList
              className="border-b-0 bg-transparent px-0"
              wrapperClassName="shrink-0"
            >
              <TabsTrigger
                value="export"
                icon={<Upload size={11} />}
                className="h-8 min-h-0 px-2 pb-0 pt-0 text-[12px]"
              >
                Export bundle
              </TabsTrigger>
              <TabsTrigger
                value="import"
                icon={<Download size={11} />}
                className="h-8 min-h-0 px-2 pb-0 pt-0 text-[12px]"
              >
                Import bundle
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <span className="ml-auto min-w-0 truncate text-[11px] text-[var(--htk-text-tertiary)]">
            Passphrases never leave this machine and are never part of a share link.
          </span>
        </div>
      }
    >
      {tab === 'export' ? (
        <div className="space-y-3">
          <div>
            <span className={dialogLabelClass}>Collections</span>
            <div className="flex items-center gap-2">
              <DialogButton
                variant={exportAll ? 'signal' : 'outline'}
                onClick={() => setExportAll(true)}
              >
                All collections ({normalized.length})
              </DialogButton>
              <DialogButton
                variant={!exportAll ? 'signal' : 'outline'}
                disabled={selectedIndex < 0}
                onClick={() => setExportAll(false)}
              >
                {selectedIndex >= 0
                  ? collectionLabel(normalized[selectedIndex], selectedIndex)
                  : 'Selected collection'}
              </DialogButton>
            </div>
            <div className="mt-1 text-[11px] text-[var(--htk-text-secondary)]">
              {scopeCollections.length} collection{scopeCollections.length === 1 ? '' : 's'} ·{' '}
              {scopeRequests} request{scopeRequests === 1 ? '' : 's'}
            </div>
          </div>
          <label className="block">
            <span className={dialogLabelClass}>Passphrase</span>
            <input
              type="password"
              value={passphrase}
              onChange={(event) => {
                setPassphrase(event.target.value);
                setExportError(null);
              }}
              placeholder="Choose a passphrase for this file"
              className={dialogInputClass}
            />
          </label>
          <label className="block">
            <span className={dialogLabelClass}>Confirm passphrase</span>
            <input
              type="password"
              value={confirm}
              onChange={(event) => {
                setConfirm(event.target.value);
                setExportError(null);
              }}
              placeholder="Type it again"
              className={dialogInputClass}
            />
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <DialogButton
              variant="signal"
              onClick={() => void exportBundle()}
              disabled={exportBusy || uploadBusy}
            >
              {exportBusy ? 'Encrypting…' : 'Export to Downloads'}
            </DialogButton>
            <DialogButton
              onClick={() => void uploadAndCopy()}
              disabled={exportBusy || uploadBusy}
            >
              <Upload size={12} />
              {uploadBusy ? 'Uploading…' : 'Upload & copy link'}
            </DialogButton>
          </div>
          {exportError ? <StatusLine tone="danger">{exportError}</StatusLine> : null}
          {exportStatus ? <StatusLine tone="success">{exportStatus}</StatusLine> : null}

          <div className="rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-3">
            <StatusLine
              tone={
                shareConfigError || (shareSettings && !relayConfigured) ? 'warn' : 'neutral'
              }
            >
              {shareConfigError ??
                (shareSettings === null
                  ? 'Loading relay configuration…'
                  : !shareSettings.enabled
                    ? 'Relay sharing is off. Configure a relay in Settings → Team sharing to upload.'
                    : !shareSettings.relayUrl.trim()
                      ? 'No relay URL is configured. Set one in Settings → Team sharing.'
                      : `Uploads go to ${shareSettings.relayUrl}. Passphrases are never sent to the relay.`)}
            </StatusLine>
            {uploadResult ? (
              <div className="mt-2">
                <div className="htk-data break-all rounded border border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-2 py-1.5 text-[11px] text-[var(--htk-text-primary)]">
                  {uploadResult.shareLink}
                </div>
                <div className="mt-1.5 flex items-center gap-2">
                  <CopyButton text={uploadResult.shareLink} label="Copy link" variant="quiet" />
                  <span className="text-[11px] text-[var(--htk-text-tertiary)]">
                    {uploadResult.expiresAt
                      ? `Expires ${uploadResult.expiresAt.toLocaleString()}.`
                      : 'The relay did not report an expiry.'}
                  </span>
                </div>
              </div>
            ) : null}
            {uploadStatus ? (
              <div className="mt-1.5">
                <StatusLine tone="success">{uploadStatus}</StatusLine>
              </div>
            ) : null}
            {uploadError ? (
              <div className="mt-1.5">
                <StatusLine tone="danger">{uploadError}</StatusLine>
              </div>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <div>
            <span className={dialogLabelClass}>
              Encrypted bundle, file or relay link
            </span>
            <textarea
              value={importSource}
              onChange={(event) => {
                setImportSource(event.target.value);
                setPreview(null);
                setPreviewError(null);
                setImportDownloadStatus(null);
                setImportStatus(null);
                setImportError(null);
              }}
              rows={6}
              spellCheck={false}
              placeholder={
                'Paste {"format":"htk.team-bundle.encrypted", …}, choose a .htkb file, or paste https://relay.example/s/abc123'
              }
              className={dialogTextareaClass}
            />
            <div className="mt-1.5">
              <DialogButton variant="quiet" onClick={() => void pickImportFile()}>
                <FolderOpen size={12} /> Choose bundle file
              </DialogButton>
            </div>
          </div>
          <label className="block">
            <span className={dialogLabelClass}>Passphrase</span>
            <input
              type="password"
              value={importPassphrase}
              onChange={(event) => {
                setImportPassphrase(event.target.value);
                setPreview(null);
                setPreviewError(null);
              }}
              placeholder="Passphrase used when the bundle was exported"
              className={dialogInputClass}
            />
          </label>
          <div className="flex items-center gap-2">
            <DialogButton
              variant="signal"
              onClick={() => void previewImport()}
              disabled={previewBusy}
            >
              {previewBusy ? 'Decrypting…' : 'Preview bundle'}
            </DialogButton>
            {preview ? (
              <DialogButton
                variant="outline"
                onClick={() => void importBundle()}
                disabled={importBusy}
              >
                {importBusy ? 'Importing…' : `Import ${preview.collectionCount} collection${preview.collectionCount === 1 ? '' : 's'}`}
              </DialogButton>
            ) : null}
          </div>
          {importDownloadStatus ? (
            <StatusLine tone="info">{importDownloadStatus}</StatusLine>
          ) : null}
          {previewError ? <StatusLine tone="danger">{previewError}</StatusLine> : null}
          {importError ? <StatusLine tone="danger">{importError}</StatusLine> : null}
          {importStatus ? <StatusLine tone="success">{importStatus}</StatusLine> : null}
          {preview ? (
            <div className="rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
              <div className="flex items-center justify-between border-b border-[var(--htk-hairline)] px-3 py-2 text-[11px]">
                <span className="font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                  Bundle preview
                </span>
                <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  v{preview.version} · created {preview.createdAt.toLocaleString()} · app {preview.appVersion}
                </span>
              </div>
              <div className="divide-y divide-[var(--htk-hairline)]">
                {preview.collections.map((doc, index) => (
                  <div key={`${collectionKey(doc)}-${index}`} className="px-3 py-2">
                    <div className="text-[12px] font-medium text-[var(--htk-text-primary)]">
                      {collectionLabel(doc, index)}
                    </div>
                    <div className="mt-0.5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                      {collectionRequestCount(doc)} request
                      {collectionRequestCount(doc) === 1 ? '' : 's'}
                      {collectionKey(doc) ? ` · ${collectionKey(doc)}` : ''}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      )}
    </DialogShell>
  );
}

// Re-export local error for callers that catch it from this module.
export { TeamShareException } from '@/lib/team-bundle';
