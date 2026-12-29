import { useEffect, useState } from 'react';
import { Download, FolderOpen } from 'lucide-react';
import type { DaemonState } from '@shared/contract';
import { Hairline } from '@/components/htk/Hairline';
import type { ApiWorkspace } from '@/lib/use-api';
import { ApiDetailsDialog } from '@/components/api/ApiDetailsDialog';
import { ApiSidebar } from '@/components/api/ApiSidebar';
import { EnvironmentPanel } from '@/components/api/EnvironmentPanel';
import { GrpcRequestWorkspace } from '@/components/api/GrpcRequestWorkspace';
import { WebSocketWorkspace } from '@/components/api/WebSocketWorkspace';
import { SocketIoWorkspace } from '@/components/api/SocketIoWorkspace';
import { MqttWorkspace } from '@/components/api/MqttWorkspace';
import { ImportDialog } from '@/components/api/ImportDialog';
import { RequestBuilderPane } from '@/components/api/RequestBuilder';
import { ResponsePane } from '@/components/api/ResponsePane';
import { SnippetsDialog } from '@/components/api/SnippetsDialog';
import { TeamBundleDialog } from '@/components/api/TeamBundleDialog';
import { VariableProvider } from '@/components/api/VariableCard';
import { Button, Label, Modal, Notice } from '@/components/api/ui';

function ExportDialog({
  workspace,
  onClose,
}: {
  workspace: ApiWorkspace;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const collection = workspace.selectedCollection;
  const requestCount = (() => {
    if (!collection) return 0;
    const count = (items: typeof collection.items): number =>
      items.reduce(
        (total, item) =>
          total + (item.kind === 'request' ? 1 : count(item.items)),
        0,
      );
    return count(collection.items);
  })();

  const runExport = async (format: 'postman' | 'requestly' | 'grpcurl') => {
    if (!collection || busy) return;
    setBusy(true);
    setError(null);
    try {
      const path =
        format === 'postman'
          ? await workspace.exportPostman(collection)
          : format === 'requestly'
            ? await workspace.exportRequestly(collection)
            : await workspace.exportGrpcurl(collection);
      if (path) onClose();
      else setBusy(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Export collection"
      subtitle="Write a Postman Collection v2.1, Requestly v1.1 JSON document or gRPCurl shell script."
      icon={<Download size={16} />}
      onClose={() => !busy && onClose()}
      width={620}
    >
      <div className="space-y-3 p-4">
        <div>
          <Label>Collection</Label>
          <div className="mt-1 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2.5 py-2">
            <div className="text-[13px] font-medium text-[var(--htk-text-primary)]">
              {collection ? collection.name : 'No collection selected'}
            </div>
            <div className="mt-0.5 text-[11px] text-[var(--htk-text-tertiary)]">
              {collection
                ? `${requestCount} request${requestCount === 1 ? '' : 's'} · Postman v2.1, Requestly v1.1 or gRPCurl`
                : 'Select a collection in the sidebar first.'}
            </div>
          </div>
        </div>
        <div className="text-[12px] leading-[1.45] text-[var(--htk-text-secondary)]">
          Postman export keeps requests, folders, headers, params, bodies, auth, scripts, comments
          and collection variables. WebSocket requests keep their URL, headers, subprotocols,
          saved messages and initial body; Socket.IO and MQTT requests keep their URL, headers,
          protocol settings, saved messages/events and connection options. Declarative assertions
          are exported as pm.test/pm.expect checks, Extract rules as variable assignments, and
          disabled assertions as inert // htk:disabled-assertion markers that do not run in
          Postman and are restored on HTK import. Requestly export maps URL, headers, query params,
          basic bodies, WebSocket, Socket.IO and MQTT settings, simple auth and scripts. gRPCurl
          export writes a shell script with one grpcurl command per gRPC request, resolved where
          possible from variables, and reports skipped non-gRPC requests.
        </div>
        {error ? <Notice tone="danger">{error}</Notice> : null}
        <div className="flex items-center justify-end gap-2">
          <Button size="sm" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            size="sm"
            disabled={!collection || busy}
            onClick={() => void runExport('requestly')}
          >
            <Download size={12} />
            {busy ? 'Exporting…' : 'Export Requestly'}
          </Button>
          <Button
            size="sm"
            disabled={!collection || busy}
            onClick={() => void runExport('grpcurl')}
          >
            <Download size={12} />
            {busy ? 'Exporting…' : 'Export gRPCurl'}
          </Button>
          <Button
            size="sm"
            variant="signal"
            disabled={!collection || busy}
            onClick={() => void runExport('postman')}
          >
            <Download size={12} />
            {busy ? 'Exporting…' : 'Export Postman'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

export function ApiPage({
  workspace,
  daemon,
  onOpenExchange,
}: {
  workspace: ApiWorkspace;
  daemon: DaemonState | null;
  onOpenExchange?: (exchangeId: string) => void;
}) {
  const connected = daemon?.phase === 'connected';
  const { notice, setNotice } = workspace;
  const [envOpen, setEnvOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [teamOpen, setTeamOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [snippetsOpen, setSnippetsOpen] = useState(false);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 2800);
    return () => window.clearTimeout(timer);
  }, [notice, setNotice]);

  useEffect(() => {
    if (!detailsOpen && !snippetsOpen) return;
    if (!workspace.selectedRequest) {
      setDetailsOpen(false);
      setSnippetsOpen(false);
    }
  }, [detailsOpen, snippetsOpen, workspace.selectedRequest]);

  return (
    <div className="relative flex h-full min-h-0 min-w-0">
      <ApiSidebar
        workspace={workspace}
        connected={connected}
        onOpenEnvironment={() => setEnvOpen(true)}
        onOpenImport={() => setImportOpen(true)}
        onOpenTeamBundle={() => setTeamOpen(true)}
        onOpenExport={() => setExportOpen(true)}
      />
      <Hairline vertical />
      <VariableProvider workspace={workspace}>
      {workspace.selectedRequest?.body.mode === 'websocket' ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <WebSocketWorkspace
            key={workspace.selectedRequest.id}
            workspace={workspace}
            daemon={daemon}
            onOpenExchange={onOpenExchange}
          />
        </div>
      ) : workspace.selectedRequest?.body.mode === 'socketio' ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <SocketIoWorkspace
            key={workspace.selectedRequest.id}
            workspace={workspace}
            daemon={daemon}
            onOpenExchange={onOpenExchange}
          />
        </div>
      ) : workspace.selectedRequest?.body.mode === 'mqtt' ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <MqttWorkspace
            key={workspace.selectedRequest.id}
            workspace={workspace}
            daemon={daemon}
            onOpenExchange={onOpenExchange}
          />
        </div>
      ) : workspace.selectedRequest?.body.mode === 'grpc' ? (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <GrpcRequestWorkspace
            key={workspace.selectedRequest.id}
            workspace={workspace}
          />
        </div>
      ) : (
        <>
          <div className="flex min-h-0 min-w-0 flex-col" style={{ flex: '6 1 0%' }}>
            <RequestBuilderPane
              workspace={workspace}
              onOpenDetails={() => setDetailsOpen(true)}
              onOpenSnippets={() => setSnippetsOpen(true)}
            />
          </div>
          <Hairline vertical />
          <div className="flex min-h-0 min-w-0 flex-col" style={{ flex: '5 1 0%' }}>
            <ResponsePane workspace={workspace} />
          </div>
        </>
      )}
      </VariableProvider>

      {envOpen ? (
        <EnvironmentPanel workspace={workspace} onClose={() => setEnvOpen(false)} />
      ) : null}
      {importOpen ? (
        <ImportDialog workspace={workspace} onClose={() => setImportOpen(false)} />
      ) : null}
      {teamOpen ? (
        <TeamBundleDialog workspace={workspace} onClose={() => setTeamOpen(false)} />
      ) : null}
      {exportOpen ? (
        <ExportDialog workspace={workspace} onClose={() => setExportOpen(false)} />
      ) : null}
      {detailsOpen && workspace.selectedRequest ? (
        <ApiDetailsDialog
          request={workspace.selectedRequest}
          onClose={() => setDetailsOpen(false)}
        />
      ) : null}
      {snippetsOpen && workspace.selectedRequest ? (
        <SnippetsDialog
          workspace={workspace}
          onClose={() => setSnippetsOpen(false)}
        />
      ) : null}

      {workspace.error ? (
        <div className="absolute bottom-2 left-[280px] right-2 z-40 flex items-center gap-2 rounded-md border border-[color-mix(in_srgb,var(--htk-danger)_35%,transparent)] bg-[var(--htk-overlay)] px-3 py-2 text-[12px] text-[var(--htk-danger)] shadow-lg">
          <span className="min-w-0 flex-1 truncate">{workspace.error}</span>
          <button
            type="button"
            onClick={() => workspace.setError(null)}
            className="text-[11px] text-[var(--htk-text-secondary)] hover:text-[var(--htk-text-primary)]"
          >
            Dismiss
          </button>
        </div>
      ) : null}
      {notice ? (
        <div className="absolute bottom-2 left-[280px] right-2 z-40 flex items-center justify-between gap-2 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-overlay)] px-3 py-2 text-[12px] text-[var(--htk-text-primary)] shadow-lg">
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-[11px] text-[var(--htk-text-secondary)] hover:text-[var(--htk-text-primary)]"
          >
            Dismiss
          </button>
        </div>
      ) : null}
    </div>
  );
}
