import { useEffect, useState, type ReactNode } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Clock3,
  FilePlus2,
  Folder,
  FolderOpen,
  FolderPlus,
  Globe,
  History,
  Layers,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Send,
  Trash2,
  Upload,
  Download,
  Lock,
  X,
} from 'lucide-react';
import type { ApiHistoryEntry } from '@shared/contract';
import type { ApiWorkspace } from '@/lib/use-api';
import {
  flattenRequests,
  type ApiItemModel,
  type CollectionModel,
  type RequestModel,
} from '@/lib/api-model';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { MethodPill } from '@/components/htk/MethodPill';
import { StatusDot } from '@/components/htk/StatusDot';
import { formatClock, formatDuration, statusTone } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Button, IconButton, Label, Notice } from './ui';
import { RunnerView } from './RunnerView';

type SidebarTab = 'collections' | 'history' | 'runner';

function countRequests(items: ApiItemModel[]): number {
  let count = 0;
  for (const item of items) {
    if (item.kind === 'request') count++;
    else count += countRequests(item.items);
  }
  return count;
}

function matchesSearch(item: ApiItemModel, query: string): boolean {
  const q = query.toLowerCase();
  if (item.kind === 'request') {
    return (
      item.name.toLowerCase().includes(q) ||
      item.url.toLowerCase().includes(q) ||
      item.method.toLowerCase().includes(q)
    );
  }
  return (
    item.name.toLowerCase().includes(q) ||
    item.items.some((child) => matchesSearch(child, q))
  );
}

function filterItems(items: ApiItemModel[], query: string): ApiItemModel[] {
  if (!query.trim()) return items;
  const result: ApiItemModel[] = [];
  for (const item of items) {
    if (item.kind === 'request') {
      if (matchesSearch(item, query)) result.push(item);
    } else {
      const nameMatches = item.name.toLowerCase().includes(query.toLowerCase());
      const children = nameMatches ? item.items : filterItems(item.items, query);
      if (children.length || nameMatches) result.push({ ...item, items: children });
    }
  }
  return result;
}

function historyLabel(entry: ApiHistoryEntry): string {
  try {
    const url = new URL(entry.url);
    return url.pathname || entry.url;
  } catch {
    return entry.url;
  }
}

interface RenameTarget {
  kind: 'collection' | 'item';
  collectionKey?: string;
  itemId?: string;
  value: string;
}

interface DeleteTarget {
  label: string;
  action: () => void;
}

function DeleteConfirm({
  target,
  onClose,
}: {
  target: DeleteTarget;
  onClose: () => void;
}) {
  return (
    <div
      className="fixed inset-0 z-[95] flex items-center justify-center bg-black/60 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-[400px] rounded-lg border border-[var(--htk-border-strong)] bg-[var(--htk-overlay)] p-4 shadow-2xl">
        <div className="font-display text-[14px] font-semibold text-[var(--htk-text-primary)]">
          Delete {target.label}?
        </div>
        <div className="mt-2 text-[12px] text-[var(--htk-text-secondary)]">
          This cannot be undone.
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <Button size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button
            size="sm"
            variant="danger"
            onClick={() => {
              target.action();
              onClose();
            }}
          >
            Delete
          </Button>
        </div>
      </div>
    </div>
  );
}

export function ApiSidebar({
  workspace,
  connected,
  onOpenEnvironment,
  onOpenImport,
  onOpenTeamBundle,
  onOpenExport,
}: {
  workspace: ApiWorkspace;
  connected: boolean;
  onOpenEnvironment: () => void;
  onOpenImport: () => void;
  onOpenTeamBundle: () => void;
  onOpenExport: () => void;
}) {
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>('collections');
  const [newMenuOpen, setNewMenuOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [rename, setRename] = useState<RenameTarget | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);

  const loadHistory = workspace.loadHistory;
  useEffect(() => {
    if (sidebarTab === 'history' && connected) void loadHistory();
  }, [connected, sidebarTab, loadHistory]);

  const commitRename = () => {
    const target = rename;
    if (!target) return;
    setRename(null);
    const value = target.value.trim();
    if (!value) return;
    if (target.kind === 'collection' && target.collectionKey) {
      void workspace.renameCollection(target.collectionKey, value);
    } else if (target.kind === 'item' && target.itemId) {
      void workspace.renameItem(target.itemId, value);
    }
  };

  const renderRenameInput = () => (
    <input
      autoFocus
      value={rename?.value ?? ''}
      onChange={(event) =>
        setRename((current) => (current ? { ...current, value: event.target.value } : current))
      }
      onBlur={commitRename}
      onKeyDown={(event) => {
        if (event.key === 'Enter') commitRename();
        if (event.key === 'Escape') setRename(null);
      }}
      onClick={(event) => event.stopPropagation()}
      spellCheck={false}
      className="min-w-0 flex-1 rounded border border-[var(--htk-signal)] bg-[var(--htk-canvas)] px-1 py-0.5 text-[12px] text-[var(--htk-text-primary)] outline-none"
    />
  );

  const renderRequestRow = (collection: CollectionModel, request: RequestModel, depth: number): ReactNode => {
    const key = workspace.collectionKey(collection);
    const selected =
      workspace.selectedCollectionKey === key && workspace.selectedRequestId === request.id;
    const isDirty = workspace.dirtyRequests.has(request.id);
    const graphql = request.body.mode === 'graphql';
    const grpc = request.body.mode === 'grpc';
    const websocket = request.body.mode === 'websocket';
    const socketio = request.body.mode === 'socketio';
    const mqtt = request.body.mode === 'mqtt';
    const renaming = rename?.kind === 'item' && rename.itemId === request.id;
    return (
      <div
        key={`request-${request.id}`}
        className={cn(
          'group relative flex h-7 cursor-pointer items-center gap-1.5 pr-1 text-left outline-none transition-colors duration-75',
          selected
            ? 'bg-[var(--htk-signal-dim)]'
            : 'hover:bg-[var(--htk-raised)]',
        )}
        style={{ paddingLeft: 12 + depth * 12 }}
        onClick={() => workspace.selectRequest(key, request.id)}
      >
        {graphql ? (
          <span className="inline-flex h-[18px] w-[42px] shrink-0 items-center justify-center rounded-[3px] border border-[color-mix(in_srgb,var(--htk-signal)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-signal)_10%,transparent)] font-mono text-[9px] font-medium text-[var(--htk-signal)]">
            GQL
          </span>
        ) : grpc ? (
          <span className="inline-flex h-[18px] w-[42px] shrink-0 items-center justify-center rounded-[3px] border border-[color-mix(in_srgb,var(--htk-info)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-info)_10%,transparent)] font-mono text-[9px] font-medium text-[var(--htk-info)]">
            gRPC
          </span>
        ) : websocket ? (
          <span className="inline-flex h-[18px] w-[42px] shrink-0 items-center justify-center rounded-[3px] border border-[color-mix(in_srgb,var(--htk-warn)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-warn)_10%,transparent)] font-mono text-[9px] font-medium text-[var(--htk-warn)]">
            WS
          </span>
        ) : socketio ? (
          <span className="inline-flex h-[18px] w-[42px] shrink-0 items-center justify-center rounded-[3px] border border-[color-mix(in_srgb,var(--htk-info)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-info)_10%,transparent)] font-mono text-[9px] font-medium text-[var(--htk-info)]">
            SIO
          </span>
        ) : mqtt ? (
          <span className="inline-flex h-[18px] w-[42px] shrink-0 items-center justify-center rounded-[3px] border border-[color-mix(in_srgb,var(--htk-signal)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-signal)_10%,transparent)] font-mono text-[9px] font-medium text-[var(--htk-signal)]">
            MQTT
          </span>
        ) : (
          <span className="shrink-0">
            <MethodPill method={request.method} />
          </span>
        )}
        {renaming ? (
          renderRenameInput()
        ) : (
          <span
            className={cn(
              'min-w-0 flex-1 truncate text-[12px]',
              selected ? 'text-[var(--htk-text-primary)]' : 'text-[var(--htk-text-secondary)]',
            )}
            title={request.name}
          >
            {request.name || request.url || 'Untitled request'}
          </span>
        )}
        {isDirty && !renaming ? (
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--htk-warn)]"
            title="Unsaved request changes"
          />
        ) : null}
        {!renaming ? (
          <span className="flex shrink-0 items-center opacity-0 transition-opacity group-hover:opacity-100">
            <IconButton
              label="Rename request"
              onClick={(event) => {
                event.stopPropagation();
                setRename({ kind: 'item', itemId: request.id, value: request.name });
              }}
            >
              <Pencil size={11} />
            </IconButton>
            <IconButton
              label="Delete request"
              danger
              onClick={(event) => {
                event.stopPropagation();
                setDeleteTarget({
                  label: `request "${request.name}"`,
                  action: () => void workspace.deleteItem(request.id),
                });
              }}
            >
              <Trash2 size={11} />
            </IconButton>
          </span>
        ) : null}
      </div>
    );
  };

  const renderItems = (
    collection: CollectionModel,
    items: ApiItemModel[],
    depth: number,
    searching: boolean,
  ): ReactNode[] => {
    const result: ReactNode[] = [];
    for (const item of items) {
      if (item.kind === 'folder') {
        const open = searching || workspace.expanded.has(item.id);
        const renaming = rename?.kind === 'item' && rename.itemId === item.id;
        result.push(
          <div key={`folder-${item.id}`}>
            <div
              className="group flex h-7 cursor-pointer items-center gap-1 pr-1 hover:bg-[var(--htk-raised)]"
              style={{ paddingLeft: 8 + depth * 12 }}
              onClick={() => workspace.toggleExpanded(item.id)}
            >
              <span className="text-[var(--htk-text-tertiary)]">
                {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              </span>
              {open ? (
                <FolderOpen size={13} className="shrink-0 text-[var(--htk-text-secondary)]" />
              ) : (
                <Folder size={13} className="shrink-0 text-[var(--htk-text-secondary)]" />
              )}
              {renaming ? (
                renderRenameInput()
              ) : (
                <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--htk-text-primary)]">
                  {item.name}
                </span>
              )}
              {!renaming ? (
                <span className="flex shrink-0 items-center opacity-0 transition-opacity group-hover:opacity-100">
                  <IconButton
                    label="New request in folder"
                    onClick={(event) => {
                      event.stopPropagation();
                      workspace.newRequest(false, item.id);
                    }}
                  >
                    <Plus size={11} />
                  </IconButton>
                  <IconButton
                    label="New folder in folder"
                    onClick={(event) => {
                      event.stopPropagation();
                      const folder = workspace.newFolder('New folder', item.id);
                      setRename({ kind: 'item', itemId: folder.id, value: folder.name });
                    }}
                  >
                    <FolderPlus size={11} />
                  </IconButton>
                  <IconButton
                    label="Rename folder"
                    onClick={(event) => {
                      event.stopPropagation();
                      setRename({ kind: 'item', itemId: item.id, value: item.name });
                    }}
                  >
                    <Pencil size={11} />
                  </IconButton>
                  <IconButton
                    label="Delete folder"
                    danger
                    onClick={(event) => {
                      event.stopPropagation();
                      setDeleteTarget({
                        label: `folder "${item.name}"`,
                        action: () => void workspace.deleteItem(item.id),
                      });
                    }}
                  >
                    <Trash2 size={11} />
                  </IconButton>
                </span>
              ) : null}
              <span className="w-4 shrink-0 text-right font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                {item.items.length}
              </span>
            </div>
            {open
              ? renderItems(collection, item.items, depth + 1, searching)
              : null}
          </div>,
        );
      } else {
        result.push(renderRequestRow(collection, item, depth));
      }
    }
    return result;
  };

  const query = search.trim();
  const visibleCollections = workspace.collections
    .map((collection) => {
      if (!query) return { collection, items: collection.items };
      const nameMatches = collection.name.toLowerCase().includes(query.toLowerCase());
      const items = nameMatches ? collection.items : filterItems(collection.items, query);
      if (!nameMatches && items.length === 0) return null;
      return { collection, items };
    })
    .filter((entry): entry is { collection: CollectionModel; items: ApiItemModel[] } => entry !== null);

  return (
    <div className="flex h-full min-h-0 w-[268px] shrink-0 flex-col bg-[var(--htk-surface)]">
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
        <div className="flex-1" />
        <IconButton
          label="Reload collections"
          disabled={!connected}
          onClick={() => void workspace.reload()}
        >
          <RefreshCw size={12} />
        </IconButton>
      </div>

      <div className="px-2 pb-2">
        <button
          type="button"
          onClick={onOpenEnvironment}
          className="flex h-7 w-full items-center gap-2 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 text-left font-mono text-[11px] outline-none hover:border-[var(--htk-border-strong)]"
        >
          <Globe size={12} className="shrink-0 text-[var(--htk-text-tertiary)]" />
          <span
            className={cn(
              'min-w-0 flex-1 truncate',
              workspace.activeEnvironment || workspace.globals.variables.length > 0
                ? 'text-[var(--htk-text-primary)]'
                : 'text-[var(--htk-text-tertiary)]',
            )}
          >
            {workspace.activeEnvironment
              ? workspace.activeEnvironment.name
              : workspace.globals.variables.length > 0
                ? `Globals · ${workspace.globals.variables.length}`
                : 'No environment'}
          </span>
          {workspace.activeEnvironment ? (
            <span className="shrink-0 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
              {workspace.activeEnvironment.variables.length}
            </span>
          ) : null}
          <ChevronRight size={10} className="shrink-0 text-[var(--htk-text-tertiary)]" />
        </button>
      </div>

      <div className="shrink-0 px-2">
        <Tabs
          value={sidebarTab}
          onValueChange={(value) => setSidebarTab(value as SidebarTab)}
          variant="underline"
          className="w-full min-w-0"
        >
          <TabsList
            className="w-full border-b border-[var(--htk-hairline)] bg-transparent px-0"
            wrapperClassName="shrink-0"
          >
            <TabsTrigger
              value="collections"
              icon={<Layers size={11} />}
              className="h-8 min-h-0 px-1.5 pb-0 pt-0 text-[11px]"
            >
              Collections
            </TabsTrigger>
            <TabsTrigger
              value="history"
              icon={<History size={11} />}
              className="h-8 min-h-0 px-1.5 pb-0 pt-0 text-[11px]"
            >
              History
              {workspace.historyTotal ? (
                <span className="ml-1 font-mono text-[9px] text-[var(--htk-text-tertiary)]">
                  {workspace.historyTotal}
                </span>
              ) : null}
            </TabsTrigger>
            <TabsTrigger
              value="runner"
              icon={<Send size={11} />}
              className="h-8 min-h-0 px-1.5 pb-0 pt-0 text-[11px]"
            >
              Runner
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      {!connected ? (
        <div className="px-2 pt-2">
          <Notice tone="warn">
            Offline — connect to the daemon to load and save collections. Drafts stay local.
          </Notice>
        </div>
      ) : null}

      {sidebarTab === 'collections' ? (
        <>
          <div className="relative flex shrink-0 flex-wrap items-center gap-1 px-2 py-1.5">
            <Button
              size="xs"
              variant="outline"
              onClick={() => setNewMenuOpen((open) => !open)}
              
            >
              <Plus size={11} /> New
            </Button>
            <Button
              size="xs"
              variant="quiet"
              onClick={onOpenImport}
              title="Import a collection from Postman, OpenAPI, .http, Insomnia, cURL, gRPCurl, SoapUI/WSDL, HAR, Bruno or Requestly"
            >
              <Upload size={11} /> Import
            </Button>
            <Button
              size="xs"
              variant="quiet"
              disabled={!workspace.selectedCollection}
              onClick={onOpenExport}
              title="Export the selected collection as Postman, Requestly or gRPCurl"
            >
              <Download size={11} /> Export
            </Button>
            <Button
              size="xs"
              variant="quiet"
              onClick={onOpenTeamBundle}
              title="Encrypted team bundle export/import"
            >
              <Lock size={11} /> Team
            </Button>
            {newMenuOpen ? (
              <>
                <div
                  className="fixed inset-0 z-20"
                  onClick={() => setNewMenuOpen(false)}
                />
                <div className="absolute left-2 top-9 z-30 w-[200px] rounded-md border border-[var(--htk-border-strong)] bg-[var(--htk-overlay)] p-1 shadow-2xl">
                  {[
                    {
                      label: 'HTTP request',
                      icon: <Plus size={12} />,
                      action: () => workspace.newRequest(false),
                    },
                    {
                      label: 'GraphQL request',
                      icon: (
                        <span className="font-mono text-[9px] text-[var(--htk-signal)]">
                          GQL
                        </span>
                      ),
                      action: () => workspace.newRequest(true),
                    },
                    {
                      label: 'gRPC request',
                      icon: <Send size={12} />,
                      action: () => workspace.newGrpcRequest(),
                    },
                    {
                      label: 'WebSocket request',
                      icon: (
                        <span className="font-mono text-[9px] text-[var(--htk-warn)]">
                          WS
                        </span>
                      ),
                      action: () => workspace.newWebSocketRequest(),
                    },
                    {
                      label: 'Socket.IO request',
                      icon: (
                        <span className="font-mono text-[9px] text-[var(--htk-info)]">
                          SIO
                        </span>
                      ),
                      action: () => workspace.newSocketIoRequest(),
                    },
                    {
                      label: 'MQTT request',
                      icon: (
                        <span className="font-mono text-[9px] text-[var(--htk-signal)]">
                          MQTT
                        </span>
                      ),
                      action: () => workspace.newMqttRequest(),
                    },
                    {
                      label: 'Folder',
                      icon: <FolderPlus size={12} />,
                      action: () => {
                        const folder = workspace.newFolder('New folder');
                        setRename({ kind: 'item', itemId: folder.id, value: folder.name });
                      },
                    },
                    {
                      label: 'Collection',
                      icon: <FilePlus2 size={12} />,
                      action: () => {
                        const collection = workspace.newCollection();
                        setRename({
                          kind: 'collection',
                          collectionKey: workspace.collectionKey(collection),
                          value: collection.name,
                        });
                      },
                    },
                  ].map((item) => (
                    <button
                      key={item.label}
                      type="button"
                      onClick={() => {
                        setNewMenuOpen(false);
                        item.action();
                      }}
                      className="flex h-7 w-full items-center gap-2 rounded px-2 text-left text-[12px] text-[var(--htk-text-primary)] outline-none hover:bg-[var(--htk-raised)]"
                    >
                      <span className="flex w-4 justify-center text-[var(--htk-text-secondary)]">
                        {item.icon}
                      </span>
                      {item.label}
                    </button>
                  ))}
                </div>
              </>
            ) : null}
          </div>
          <div className="px-2 pb-1.5">
            <div className="flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2">
              <Search size={11} className="shrink-0 text-[var(--htk-text-tertiary)]" />
              <input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search collections…"
                spellCheck={false}
                className="min-w-0 flex-1 border-0 bg-transparent text-[12px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)]"
              />
              {search ? (
                <button type="button" onClick={() => setSearch('')} aria-label="Clear search">
                  <X size={11} className="text-[var(--htk-text-secondary)]" />
                </button>
              ) : null}
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-auto border-t border-[var(--htk-hairline)] py-1">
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
                    <div className="flex gap-1.5">
                      <Button size="sm" variant="signal" onClick={() => workspace.newRequest(false)}>
                        <Plus size={12} /> New request
                      </Button>
                      <Button size="sm" onClick={() => workspace.newCollection()}>
                        New collection
                      </Button>
                    </div>
                  </>
                )}
              </div>
            ) : visibleCollections.length === 0 ? (
              <div className="p-4 text-center text-[12px] text-[var(--htk-text-tertiary)]">
                No matching collections or requests.
              </div>
            ) : (
              visibleCollections.map(({ collection, items }) => {
                const key = workspace.collectionKey(collection);
                const open = query ? true : workspace.expanded.has(key);
                const selected =
                  workspace.selectedCollectionKey === key && workspace.selectedRequestId === null;
                const dirty = workspace.dirty.has(key);
                const renamingCollection = rename?.kind === 'collection' && rename.collectionKey === key;
                return (
                  <div key={key}>
                    <div
                      className={cn(
                        'group flex h-7 cursor-pointer items-center gap-1 px-2 pr-1 outline-none',
                        selected
                          ? 'bg-[var(--htk-signal-dim)]'
                          : 'hover:bg-[var(--htk-raised)]',
                      )}
                      onClick={() => {
                        workspace.selectCollection(key);
                        workspace.expandItem(key);
                      }}
                    >
                      <button
                        type="button"
                        aria-label={open ? 'Collapse collection' : 'Expand collection'}
                        onClick={(event) => {
                          event.stopPropagation();
                          workspace.toggleExpanded(key);
                        }}
                        className="flex h-5 w-4 shrink-0 items-center justify-center text-[var(--htk-text-tertiary)]"
                      >
                        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      </button>
                      {open ? (
                        <FolderOpen size={14} className="shrink-0 text-[var(--htk-text-secondary)]" />
                      ) : (
                        <Folder size={14} className="shrink-0 text-[var(--htk-text-secondary)]" />
                      )}
                      {renamingCollection ? (
                        renderRenameInput()
                      ) : (
                        <span
                          className="min-w-0 flex-1 truncate text-[12px] font-medium text-[var(--htk-text-primary)]"
                          title={collection.name}
                        >
                          {collection.name}
                        </span>
                      )}
                      {dirty && !renamingCollection ? (
                        <span
                          className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--htk-warn)]"
                          title="Unsaved changes"
                        />
                      ) : null}
                      {!renamingCollection ? (
                        <span className="flex shrink-0 items-center opacity-0 transition-opacity group-hover:opacity-100">
                          <IconButton
                            label="New folder in collection"
                            onClick={(event) => {
                              event.stopPropagation();
                              workspace.selectCollection(key);
                              const folder = workspace.newFolder('New folder');
                              setRename({ kind: 'item', itemId: folder.id, value: folder.name });
                            }}
                          >
                            <FolderPlus size={11} />
                          </IconButton>
                          <IconButton
                            label="Rename collection"
                            onClick={(event) => {
                              event.stopPropagation();
                              setRename({
                                kind: 'collection',
                                collectionKey: key,
                                value: collection.name,
                              });
                            }}
                          >
                            <Pencil size={11} />
                          </IconButton>
                          <IconButton
                            label="Delete collection"
                            danger
                            onClick={(event) => {
                              event.stopPropagation();
                              setDeleteTarget({
                                label: `collection "${collection.name}"`,
                                action: () => void workspace.deleteCollection(key),
                              });
                            }}
                          >
                            <Trash2 size={11} />
                          </IconButton>
                        </span>
                      ) : null}
                      <span className="w-5 shrink-0 text-right font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                        {countRequests(collection.items)}
                      </span>
                    </div>
                    {open ? renderItems(collection, items, 1, !!query) : null}
                  </div>
                );
              })
            )}
          </div>
        </>
      ) : null}

      {sidebarTab === 'history' ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex shrink-0 items-center gap-2 px-2 py-1.5">
            <Label className="flex-1">
              {workspace.historyTotal} send{workspace.historyTotal === 1 ? '' : 's'}
            </Label>
            <Button
              size="xs"
              variant="quiet"
              onClick={() => void workspace.loadHistory()}
              disabled={!connected || workspace.historyLoading}
            >
              <RefreshCw size={11} /> Refresh
            </Button>
            <Button
              size="xs"
              variant="quiet"
              disabled={!connected || workspace.history.length === 0}
              onClick={() =>
                setDeleteTarget({
                  label: 'all API history',
                  action: () => void workspace.clearHistory(),
                })
              }
            >
              Clear
            </Button>
          </div>
          {workspace.historyError ? (
            <div className="px-2 pb-1.5">
              <Notice tone="danger">{workspace.historyError}</Notice>
            </div>
          ) : null}
          <div className="min-h-0 flex-1 overflow-auto border-t border-[var(--htk-hairline)]">
            {workspace.history.length === 0 ? (
              <div className="p-4 text-center text-[12px] text-[var(--htk-text-tertiary)]">
                {workspace.historyLoading ? 'Loading history…' : 'No sends recorded yet.'}
              </div>
            ) : (
              workspace.history.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  onClick={() => {
                    if (workspace.reopenHistory(entry)) setSidebarTab('collections');
                  }}
                  className="block w-full border-b border-[var(--htk-hairline)] px-2 py-1.5 text-left outline-none hover:bg-[var(--htk-raised)]"
                  title="Reopen as a new draft"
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
                  <div className="mt-0.5 flex items-center gap-2 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                    <Clock3 size={9} />
                    {formatDuration(entry.durationMs)}
                    <span className="truncate">{historyLabel(entry)}</span>
                  </div>
                </button>
              ))
            )}
            {workspace.history.length < workspace.historyTotal ? (
              <div className="p-2">
                <Button
                  size="sm"
                  variant="outline"
                  className="w-full"
                  disabled={workspace.historyLoading}
                  onClick={() => void workspace.loadHistory({ append: true })}
                >
                  {workspace.historyLoading ? 'Loading…' : 'Load more'}
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {sidebarTab === 'runner' ? (
        <RunnerView workspace={workspace} connected={connected} />
      ) : null}

      {workspace.importWarnings.length > 0 ? (
        <div className="max-h-[130px] shrink-0 overflow-auto border-t border-[var(--htk-hairline)] p-2">
          <Notice tone="warn" onDismiss={() => workspace.setImportWarnings([])}>
            {workspace.importWarnings.join('\n')}
          </Notice>
        </div>
      ) : null}
      {workspace.exportStatus ? (
        <div className="shrink-0 border-t border-[var(--htk-hairline)] p-2">
          <Notice
            tone="signal"
            onDismiss={() => workspace.setExportStatus(null)}
          >
            {workspace.exportStatus}
            {workspace.lastExportWarnings.length > 0
              ? `\n${workspace.lastExportWarnings.join(' ')}`
              : ''}
          </Notice>
        </div>
      ) : null}

      <div className="shrink-0 border-t border-[var(--htk-hairline)] px-2 py-1.5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
        API client · {workspace.selectedCollection ? flattenRequests(workspace.selectedCollection).length : 0} requests
      </div>
      {deleteTarget ? (
        <DeleteConfirm target={deleteTarget} onClose={() => setDeleteTarget(null)} />
      ) : null}
    </div>
  );
}
