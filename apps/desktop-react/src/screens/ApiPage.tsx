import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Clock3,
  Copy,
  FilePlus2,
  Folder,
  FolderOpen,
  History,
  Layers,
  Plus,
  Save,
  Send,
} from 'lucide-react';
import type { DaemonState } from '@shared/contract';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { Tooltip } from '@/components/motion/tooltip';
import { BodyViewer } from '@/components/htk/BodyViewer';
import { Hairline } from '@/components/htk/Hairline';
import { KeyValueEditor } from '@/components/htk/KeyValueEditor';
import { MethodPill } from '@/components/htk/MethodPill';
import { StatusDot } from '@/components/htk/StatusDot';
import type { CollectionModel, RequestModel } from '@/lib/api-model';
import { collectionKey, type ApiWorkspace } from '@/lib/use-api';
import {
  decodeBase64,
  formatBytes,
  formatClock,
  formatDuration,
  headerValue,
  prettyJson,
  statusTone,
} from '@/lib/format';
import { cn } from '@/lib/utils';

type SidebarTab = 'collections' | 'history';
type ResponseTab = 'body' | 'headers';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

function countRequests(items: CollectionModel['items']): number {
  let count = 0;
  for (const item of items) {
    if (item.kind === 'request') count += 1;
    else count += countRequests(item.items);
  }
  return count;
}

function ApiSidebar({
  workspace,
  connected,
}: {
  workspace: ApiWorkspace;
  connected: boolean;
}) {
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>('collections');

  const { loadHistory } = workspace;
  useEffect(() => {
    if (sidebarTab === 'history' && connected) void loadHistory();
  }, [connected, sidebarTab, loadHistory]);

  const renderItems = (collection: CollectionModel, items: CollectionModel['items'], depth: number): ReactNode[] => {
    return items.flatMap<ReactNode>((item) => {
      if (item.kind === 'folder') {
        const open = workspace.expanded.has(item.id);
        return [
          <button
            key={`folder-${item.id}`}
            type="button"
            onClick={() => workspace.toggleExpanded(item.id)}
            className="flex h-7 w-full items-center gap-1 pr-2 text-left outline-none hover:bg-[var(--htk-raised)] focus-visible:bg-[var(--htk-raised)]"
            style={{ paddingLeft: 8 + depth * 12 }}
          >
            <span className="text-[var(--htk-text-tertiary)]">
              {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </span>
            {open ? (
              <FolderOpen size={13} className="text-[var(--htk-text-secondary)]" />
            ) : (
              <Folder size={13} className="text-[var(--htk-text-secondary)]" />
            )}
            <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--htk-text-primary)]">
              {item.name}
            </span>
            <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
              {item.items.length}
            </span>
          </button>,
          ...(open ? renderItems(collection, item.items, depth + 1) : []),
        ];
      }
      const selected =
        workspace.selectedCollectionKey === collectionKey(collection) &&
        workspace.selectedRequestId === item.id;
      const isDirty = workspace.dirty.has(collectionKey(collection));
      const graphql = item.body.mode === 'graphql';
      return [
        <button
          key={`request-${item.id}`}
          type="button"
          onClick={() => workspace.selectRequest(collectionKey(collection), item.id)}
          className={cn(
            'relative flex h-7 w-full items-center gap-1.5 pr-2 text-left outline-none transition-colors duration-75',
            selected
              ? 'bg-[var(--htk-signal-dim)]'
              : 'hover:bg-[var(--htk-raised)] focus-visible:bg-[var(--htk-raised)]',
          )}
          style={{ paddingLeft: 12 + depth * 12 }}
        >
          {graphql ? (
            <span className="inline-flex h-[18px] w-[42px] shrink-0 items-center justify-center rounded-[3px] border border-[color-mix(in_srgb,var(--htk-signal)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-signal)_10%,transparent)] font-mono text-[9px] font-medium text-[var(--htk-signal)]">
              GQL
            </span>
          ) : (
            <span className="w-[42px] shrink-0">
              <MethodPill method={item.method} />
            </span>
          )}
          <span
            className={cn(
              'min-w-0 flex-1 truncate text-[12px]',
              selected ? 'text-[var(--htk-text-primary)]' : 'text-[var(--htk-text-secondary)]',
            )}
          >
            {item.name || item.url || 'Untitled request'}
          </span>
          {isDirty ? (
            <span
              className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--htk-warn)]"
              title="Unsaved changes"
            />
          ) : null}
        </button>,
      ];
    });
  };

  return (
    <div className="flex h-full min-h-0 w-[248px] shrink-0 flex-col bg-[var(--htk-surface)]">
      <div className="flex h-9 shrink-0 items-center gap-2 px-3">
        <span className="text-[11px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
          API
        </span>
        <StatusDot
          color={connected ? 'var(--htk-signal)' : 'var(--htk-text-tertiary)'}
          pulse={connected}
        />
        <span className="font-mono text-[11px] text-[var(--htk-text-tertiary)]">
          {connected ? 'connected' : 'offline'}
        </span>
      </div>
      <div className="px-2 pb-2">
        <div className="flex h-7 items-center gap-2 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 font-mono text-[11px] text-[var(--htk-text-tertiary)]">
          <LayerGlyph />
          <span className="truncate">No environment</span>
        </div>
      </div>
      <div className="px-2 pb-2">
        <Tabs
          value={sidebarTab}
          onValueChange={(value) => setSidebarTab(value as SidebarTab)}
          variant="segment"
          className="w-full"
        >
          <TabsList className="flex w-full bg-[var(--htk-canvas)] p-0.5">
            <TabsTrigger
              value="collections"
              icon={<Layers size={12} />}
              className="h-6 flex-1 px-2 text-[11px]"
            >
              Collections
            </TabsTrigger>
            <TabsTrigger
              value="history"
              icon={<History size={12} />}
              className="h-6 flex-1 px-2 text-[11px]"
            >
              History
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </div>
      {sidebarTab === 'collections' ? (
        <>
          <div className="flex h-8 shrink-0 items-center gap-1 border-y border-[var(--htk-hairline)] px-2">
            <button
              type="button"
              onClick={() => workspace.newRequest()}
              className="inline-flex h-6 items-center gap-1 rounded-md bg-[var(--htk-signal)] px-2 text-[11px] font-medium text-[#0a0b0d] outline-none hover:brightness-95 disabled:opacity-40"
              disabled={!connected}
            >
              <Plus size={12} />
              New request
            </button>
            <Tooltip content="New GraphQL request" delay={350}>
              <button
                type="button"
                aria-label="New GraphQL request"
                onClick={() => workspace.newRequest(true)}
                disabled={!connected}
                className="flex h-6 w-6 items-center justify-center rounded-md border border-[color-mix(in_srgb,var(--htk-signal)_30%,transparent)] font-mono text-[9px] font-medium text-[var(--htk-signal)] outline-none hover:bg-[var(--htk-signal-dim)] disabled:opacity-40"
              >
                GQL
              </button>
            </Tooltip>
            <Tooltip content="New collection" delay={350}>
              <button
                type="button"
                aria-label="New collection"
                onClick={workspace.newCollection}
                disabled={!connected}
                className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
              >
                <FilePlus2 size={13} />
              </button>
            </Tooltip>
            <Tooltip content="Reload collections" delay={350}>
              <button
                type="button"
                aria-label="Reload collections"
                onClick={() => void workspace.reload()}
                disabled={!connected}
                className="ml-auto flex h-6 w-6 items-center justify-center rounded-md text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
              >
                <Clock3 size={13} />
              </button>
            </Tooltip>
          </div>
          <div className="min-h-0 flex-1 overflow-auto py-1">
            {workspace.collections.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center">
                {workspace.loading ? (
                  <span className="text-[12px] text-[var(--htk-text-tertiary)]">
                    Loading collections…
                  </span>
                ) : (
                  <>
                    <span className="text-[12px] text-[var(--htk-text-secondary)]">
                      No collections yet.
                    </span>
                    <button
                      type="button"
                      onClick={workspace.newCollection}
                      disabled={!connected}
                      className="rounded-md border border-[var(--htk-border-strong)] px-2.5 py-1 text-[11px] text-[var(--htk-text-primary)] hover:bg-[var(--htk-raised)] disabled:opacity-40"
                    >
                      New collection
                    </button>
                  </>
                )}
              </div>
            ) : (
              workspace.collections.map((collection) => {
                const key = collectionKey(collection);
                const open = workspace.expanded.has(key);
                const selected =
                  workspace.selectedCollectionKey === key &&
                  workspace.selectedRequestId === null;
                const dirty = workspace.dirty.has(key);
                return (
                  <div key={key}>
                    <button
                      type="button"
                      onClick={() => {
                        workspace.selectCollection(key);
                        workspace.toggleExpanded(key);
                      }}
                      className={cn(
                        'flex h-7 w-full items-center gap-1 px-2 text-left outline-none',
                        selected
                          ? 'bg-[var(--htk-signal-dim)]'
                          : 'hover:bg-[var(--htk-raised)] focus-visible:bg-[var(--htk-raised)]',
                      )}
                    >
                      <span className="text-[var(--htk-text-tertiary)]">
                        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      </span>
                      {open ? (
                        <FolderOpen size={14} className="text-[var(--htk-text-secondary)]" />
                      ) : (
                        <Folder size={14} className="text-[var(--htk-text-secondary)]" />
                      )}
                      <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-[var(--htk-text-primary)]">
                        {collection.name}
                      </span>
                      {dirty ? (
                        <span className="h-1.5 w-1.5 rounded-full bg-[var(--htk-warn)]" />
                      ) : null}
                      <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                        {countRequests(collection.items)}
                      </span>
                    </button>
                    {open ? renderItems(collection, collection.items, 1) : null}
                  </div>
                );
              })
            )}
          </div>
        </>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto">
          {workspace.history.length === 0 ? (
            <div className="p-4 text-center text-[12px] text-[var(--htk-text-tertiary)]">
              No sends recorded yet.
            </div>
          ) : (
            workspace.history.map((entry) => (
              <div
                key={entry.id}
                className="border-b border-[var(--htk-hairline)] px-2 py-1.5"
              >
                <div className="flex items-center gap-1.5">
                  <MethodPill method={entry.method} />
                  <span
                    className="font-mono text-[10px] font-medium"
                    style={{ color: statusTone(entry.status) }}
                  >
                    {entry.status || '—'}
                  </span>
                  <span className="ml-auto font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                    {formatClock(entry.startedAtUnixMs)}
                  </span>
                </div>
                <div
                  className="htk-data mt-1 truncate text-[11px] text-[var(--htk-text-secondary)]"
                  title={entry.url}
                >
                  {entry.url}
                </div>
                <div className="mt-0.5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  {formatDuration(entry.durationMs)}
                </div>
              </div>
            ))
          )}
        </div>
      )}
      <div className="border-t border-[var(--htk-hairline)] px-2 py-1.5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
        React migration · API slice
      </div>
    </div>
  );
}

function LayerGlyph() {
  return <Layers size={12} />;
}

function AuthTab({ workspace }: { workspace: ApiWorkspace }) {
  const request = workspace.selectedRequest;
  if (!request) return null;
  const auth = request.auth;
  const update = (patch: Partial<RequestModel['auth']>) =>
    workspace.updateSelectedRequest((current) => ({
      ...current,
      auth: { ...current.auth, ...patch },
    }));
  const field = (label: string, value: string, onChange: (value: string) => void) => (
    <label className="block">
      <span className="mb-1 block text-[11px] uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
        {label}
      </span>
      <input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        spellCheck={false}
        className="h-8 w-full rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 font-mono text-[12px] text-[var(--htk-text-primary)] outline-none focus:border-[var(--htk-border-strong)]"
      />
    </label>
  );
  return (
    <div className="max-w-[560px] space-y-3 p-3">
      <label className="block">
        <span className="mb-1 block text-[11px] uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
          Auth type
        </span>
        <select
          value={auth.type}
          onChange={(event) => update({ type: event.target.value })}
          className="h-8 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 text-[12px] text-[var(--htk-text-primary)] outline-none"
        >
          <option value="inherit">Inherit from collection</option>
          <option value="none">None</option>
          <option value="basic">Basic</option>
          <option value="bearer">Bearer</option>
          <option value="apikey">API key</option>
        </select>
      </label>
      {auth.type === 'basic' ? (
        <div className="grid grid-cols-2 gap-3">
          {field('Username', auth.username, (username) => update({ username }))}
          {field('Password', auth.password, (password) => update({ password }))}
        </div>
      ) : null}
      {auth.type === 'bearer' ? (
        field('Token', auth.token, (token) => update({ token }))
      ) : null}
      {auth.type === 'apikey' ? (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            {field('Key', auth.apiKeyName, (apiKeyName) => update({ apiKeyName }))}
            {field('Value', auth.apiKeyValue, (apiKeyValue) => update({ apiKeyValue }))}
          </div>
          <label className="flex items-center gap-2 text-[12px] text-[var(--htk-text-secondary)]">
            <input
              type="checkbox"
              checked={auth.apiKeyInHeader}
              onChange={(event) => update({ apiKeyInHeader: event.target.checked })}
              className="h-3 w-3 accent-[var(--htk-signal)]"
            />
            Send in header (otherwise query string)
          </label>
        </div>
      ) : null}
      <p className="text-[11px] text-[var(--htk-text-tertiary)]">
        Secrets stay local; basic, bearer and API key values are applied when sending.
      </p>
    </div>
  );
}

function RequestBuilder({ workspace }: { workspace: ApiWorkspace }) {
  const request = workspace.selectedRequest;
  const collection = workspace.selectedCollection;
  const key = collection ? collectionKey(collection) : null;
  const dirty = key ? workspace.dirty.has(key) : false;

  if (!collection || !request) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-[var(--htk-canvas)] p-8 text-center">
        <div className="text-[13px] font-medium text-[var(--htk-text-secondary)]">
          No request open
        </div>
        <div className="max-w-[300px] text-[12px] text-[var(--htk-text-tertiary)]">
          Pick a request in the collection tree, or create one.
        </div>
        <button
          type="button"
          onClick={() => workspace.newRequest()}
          className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-border-strong)] px-2.5 text-[12px] text-[var(--htk-text-primary)] outline-none hover:bg-[var(--htk-raised)]"
        >
          <Plus size={13} /> New request
        </button>
      </div>
    );
  }

  const update = (updater: (request: RequestModel) => RequestModel) =>
    workspace.updateSelectedRequest(updater);
  const graphql = request.body.mode === 'graphql';
  const tab = graphql && workspace.builderTab === 'params' ? 'body' : workspace.builderTab;

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-[var(--htk-canvas)]">
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-2">
        {graphql ? (
          <span className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[color-mix(in_srgb,var(--htk-signal)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-signal)_10%,transparent)] px-2 font-mono text-[11px] font-medium text-[var(--htk-signal)]">
            GQL GraphQL
          </span>
        ) : (
          <select
            value={request.method}
            onChange={(event) =>
              update((current) => ({ ...current, method: event.target.value }))
            }
            className="h-8 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 font-mono text-[11px] font-medium text-[var(--htk-text-primary)] outline-none focus:border-[var(--htk-border-strong)]"
          >
            {METHODS.map((method) => (
              <option key={method} value={method}>
                {method}
              </option>
            ))}
          </select>
        )}
        <input
          value={request.url}
          onChange={(event) =>
            update((current) => ({ ...current, url: event.target.value }))
          }
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey) {
              event.preventDefault();
              void workspace.send();
            }
          }}
          placeholder="https://api.example.com/v1/…"
          spellCheck={false}
          className="h-8 min-w-0 flex-1 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 font-mono text-[12px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)]"
        />
        <button
          type="button"
          onClick={() => void workspace.saveSelectedCollection()}
          disabled={!dirty}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2.5 text-[12px] text-[var(--htk-text-primary)] outline-none hover:bg-[var(--htk-raised)] disabled:opacity-40"
        >
          <Save size={13} />
          Save
        </button>
        <button
          type="button"
          onClick={() => void workspace.send()}
          disabled={workspace.sending}
          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--htk-signal)] px-3 text-[12px] font-medium text-[#0a0b0d] outline-none hover:brightness-95 disabled:opacity-50"
        >
          <Send size={13} />
          {workspace.sending ? 'Sending…' : 'Send'}
        </button>
        {dirty ? (
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--htk-warn)]"
            title="Unsaved changes"
          />
        ) : null}
      </div>
      <Tabs
        value={tab}
        onValueChange={(value) => workspace.setBuilderTab(value as ApiWorkspace['builderTab'])}
        variant="underline"
        className="flex min-h-0 flex-1 flex-col"
      >
        <TabsList
          className="h-9 shrink-0 gap-0 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3"
          wrapperClassName="shrink-0"
        >
          {!graphql ? (
            <TabsTrigger value="params" className="min-h-9 px-2.5 text-[12px]">
              Params
              {request.params.length > 0 ? (
                <span className="ml-1 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  {request.params.length}
                </span>
              ) : null}
            </TabsTrigger>
          ) : null}
          <TabsTrigger value="headers" className="min-h-9 px-2.5 text-[12px]">
            Headers
            {request.headers.length > 0 ? (
              <span className="ml-1 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                {request.headers.length}
              </span>
            ) : null}
          </TabsTrigger>
          <TabsTrigger value="body" className="min-h-9 px-2.5 text-[12px]">
            {graphql ? 'Query' : 'Body'}
          </TabsTrigger>
          <TabsTrigger value="auth" className="min-h-9 px-2.5 text-[12px]">
            {graphql ? 'Authorization' : 'Auth'}
          </TabsTrigger>
        </TabsList>
        <div className="min-h-0 flex-1 overflow-auto">
          {tab === 'params' ? (
            <KeyValueEditor
              rows={request.params}
              onChange={(params) =>
                update((current) => ({ ...current, params }))
              }
              keyPlaceholder="query key"
              valuePlaceholder="value"
              addLabel="Add parameter"
            />
          ) : tab === 'headers' ? (
            <KeyValueEditor
              rows={request.headers}
              onChange={(headers) =>
                update((current) => ({ ...current, headers }))
              }
              keyPlaceholder="Header-Name"
              valuePlaceholder="value"
              addLabel="Add header"
            />
          ) : tab === 'auth' ? (
            <AuthTab workspace={workspace} />
          ) : graphql ? (
            <div className="flex h-full min-h-0 flex-col gap-2 p-3">
              <span className="text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                Query
              </span>
              <textarea
                value={request.body.text}
                onChange={(event) =>
                  update((current) => ({
                    ...current,
                    body: { ...current.body, text: event.target.value },
                  }))
                }
                spellCheck={false}
                className="htk-data min-h-[160px] flex-[3] resize-none rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2 text-[var(--htk-text-primary)] outline-none focus:border-[var(--htk-border-strong)]"
              />
              <span className="text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                Variables
              </span>
              <textarea
                value={request.body.graphqlVariables}
                onChange={(event) =>
                  update((current) => ({
                    ...current,
                    body: { ...current.body, graphqlVariables: event.target.value },
                  }))
                }
                spellCheck={false}
                className="htk-data min-h-[100px] flex-[2] resize-none rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2 text-[var(--htk-text-primary)] outline-none focus:border-[var(--htk-border-strong)]"
              />
              <input
                value={request.body.operationName}
                onChange={(event) =>
                  update((current) => ({
                    ...current,
                    body: { ...current.body, operationName: event.target.value },
                  }))
                }
                placeholder="operationName (optional)"
                spellCheck={false}
                className="h-7 shrink-0 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-2 font-mono text-[11px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)]"
              />
            </div>
          ) : (
            <div className="flex h-full min-h-0 flex-col">
              <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-1">
                {(['none', 'raw', 'json', 'base64', 'multipart'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() =>
                      update((current) => ({
                        ...current,
                        body: { ...current.body, mode },
                      }))
                    }
                    className={cn(
                      'h-6 rounded px-2 text-[11px] capitalize outline-none transition-colors',
                      request.body.mode === mode
                        ? 'border border-[var(--htk-border-strong)] bg-[var(--htk-raised)] text-[var(--htk-text-primary)]'
                        : 'border border-transparent text-[var(--htk-text-tertiary)] hover:text-[var(--htk-text-primary)]',
                    )}
                  >
                    {mode}
                  </button>
                ))}
              </div>
              {request.body.mode === 'none' ? (
                <div className="flex flex-1 items-center justify-center text-[12px] text-[var(--htk-text-tertiary)]">
                  No request body
                </div>
              ) : request.body.mode === 'multipart' ? (
                <div className="p-4 text-[12px] text-[var(--htk-text-tertiary)]">
                  Multipart fields are preserved on send; the multipart editor is
                  queued for the next migration slice.
                </div>
              ) : (
                <textarea
                  value={
                    request.body.mode === 'base64'
                      ? request.body.base64
                      : request.body.text
                  }
                  onChange={(event) =>
                    update((current) => ({
                      ...current,
                      body:
                        current.body.mode === 'base64'
                          ? { ...current.body, base64: event.target.value }
                          : { ...current.body, text: event.target.value },
                    }))
                  }
                  placeholder={
                    request.body.mode === 'json'
                      ? '{\n  "key": "value"\n}'
                      : request.body.mode === 'base64'
                        ? 'Base64 encoded bytes'
                        : 'Request body'
                  }
                  spellCheck={false}
                  className="htk-data min-h-0 flex-1 resize-none border-0 bg-[var(--htk-canvas)] p-3 text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)]"
                />
              )}
            </div>
          )}
        </div>
      </Tabs>
    </div>
  );
}

function ResponsePane({ workspace }: { workspace: ApiWorkspace }) {
  const [tab, setTab] = useState<ResponseTab>('body');
  const response = workspace.response;
  const size = useMemo(
    () => (response ? decodeBase64(response.bodyBase64).length : 0),
    [response],
  );
  const contentType = response ? headerValue(response.headers, 'content-type') : '';

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-[var(--htk-canvas)]">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3">
        <span className="text-[11px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
          Response
        </span>
        {response ? (
          <>
            <span
              className="font-mono text-[11px] font-medium"
              style={{ color: statusTone(response.status) }}
            >
              {response.status || 'error'}
            </span>
            <span className="font-mono text-[11px] text-[var(--htk-text-secondary)]">
              {formatDuration(response.durationMs)}
            </span>
            <span className="font-mono text-[11px] text-[var(--htk-text-secondary)]">
              {formatBytes(size)}
            </span>
            {response.protocol ? (
              <span className="rounded border border-[var(--htk-hairline)] px-1 font-mono text-[10px] uppercase text-[var(--htk-text-secondary)]">
                {response.protocol}
              </span>
            ) : null}
            {response.redirectCount > 0 ? (
              <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                {response.redirectCount} redirects
              </span>
            ) : null}
            <Tooltip content="Copy final URL" delay={350}>
              <button
                type="button"
                aria-label="Copy final URL"
                onClick={() =>
                  void navigator.clipboard.writeText(response.finalUrl || '')
                }
                className="ml-auto flex h-7 w-7 items-center justify-center rounded-md text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
              >
                <Copy size={13} />
              </button>
            </Tooltip>
          </>
        ) : null}
      </div>
      {workspace.sending ? (
        <div className="flex flex-1 items-center justify-center text-[12px] text-[var(--htk-text-secondary)]">
          Sending…
        </div>
      ) : workspace.sendError ? (
        <div className="m-3 rounded-md border border-[color-mix(in_srgb,var(--htk-danger)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-danger)_8%,transparent)] p-3 font-mono text-[11px] text-[var(--htk-danger)]">
          {workspace.sendError}
        </div>
      ) : !response ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-1 p-8 text-center">
          <div className="text-[13px] font-medium text-[var(--htk-text-secondary)]">
            No response yet
          </div>
          <div className="text-[12px] text-[var(--htk-text-tertiary)]">
            Send the request to inspect status, headers and body.
          </div>
        </div>
      ) : (
        <>
          {response.error ? (
            <div className="border-b border-[color-mix(in_srgb,var(--htk-danger)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-danger)_8%,transparent)] px-3 py-1.5 font-mono text-[11px] text-[var(--htk-danger)]">
              {response.error}
            </div>
          ) : null}
          <Tabs
            value={tab}
            onValueChange={(value) => setTab(value as ResponseTab)}
            variant="underline"
            className="flex min-h-0 flex-1 flex-col"
          >
            <TabsList
              className="h-9 shrink-0 gap-0 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3"
              wrapperClassName="shrink-0"
            >
              <TabsTrigger value="body" className="min-h-9 px-2.5 text-[12px]">
                Body
              </TabsTrigger>
              <TabsTrigger value="headers" className="min-h-9 px-2.5 text-[12px]">
                Headers{' '}
                <span className="ml-1 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  {response.headers.length}
                </span>
              </TabsTrigger>
            </TabsList>
            <div className="min-h-0 flex-1 overflow-auto">
              {tab === 'body' ? (
                <BodyViewer
                  base64={response.bodyBase64}
                  contentType={contentType}
                  emptyLabel="Response body is empty"
                />
              ) : (
                <div className="divide-y divide-[var(--htk-hairline)]">
                  {response.headers.length === 0 ? (
                    <div className="p-4 text-[12px] text-[var(--htk-text-tertiary)]">
                      No response headers.
                    </div>
                  ) : (
                    response.headers.map((header, index) => (
                      <div
                        key={`${header.name}-${index}`}
                        className="grid grid-cols-[minmax(120px,32%)_1fr] gap-3 px-3 py-1.5"
                      >
                        <span className="htk-data break-all text-[var(--htk-info)]">
                          {header.name}
                        </span>
                        <span className="htk-data break-all text-[var(--htk-text-primary)]">
                          {header.value}
                        </span>
                      </div>
                    ))
                  )}
                  {response.trailers.length > 0 ? (
                    <div className="px-3 py-2">
                      <div className="mb-1 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                        Trailers
                      </div>
                      {response.trailers.map((header, index) => (
                        <div
                          key={`${header.name}-${index}`}
                          className="htk-data py-0.5 text-[var(--htk-text-secondary)]"
                        >
                          {header.name}: {header.value}
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              )}
            </div>
          </Tabs>
        </>
      )}
    </div>
  );
}

export function ApiPage({
  workspace,
  daemon,
}: {
  workspace: ApiWorkspace;
  daemon: DaemonState | null;
}) {
  const connected = daemon?.phase === 'connected';
  const { notice, setNotice } = workspace;
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 2400);
    return () => window.clearTimeout(timer);
  }, [notice, setNotice]);

  return (
    <div className="relative flex h-full min-h-0 min-w-0">
      <ApiSidebar workspace={workspace} connected={connected} />
      <Hairline vertical />
      <div className="flex min-h-0 min-w-0 flex-col" style={{ flex: '6 1 0%' }}>
        <RequestBuilder workspace={workspace} />
      </div>
      <Hairline vertical />
      <div className="flex min-h-0 min-w-0 flex-col" style={{ flex: '5 1 0%' }}>
        <ResponsePane workspace={workspace} />
      </div>
      {workspace.error ? (
        <div className="absolute bottom-2 left-[264px] right-2 z-20 flex items-center gap-2 rounded-md border border-[color-mix(in_srgb,var(--htk-danger)_35%,transparent)] bg-[var(--htk-overlay)] px-3 py-2 text-[12px] text-[var(--htk-danger)] shadow-lg">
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
        <div className="absolute bottom-2 left-[264px] right-2 z-20 flex items-center justify-between gap-2 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-overlay)] px-3 py-2 text-[12px] text-[var(--htk-text-primary)] shadow-lg">
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => workspace.setNotice(null)}
            className="text-[11px] text-[var(--htk-text-secondary)] hover:text-[var(--htk-text-primary)]"
          >
            Dismiss
          </button>
        </div>
      ) : null}
    </div>
  );
}
