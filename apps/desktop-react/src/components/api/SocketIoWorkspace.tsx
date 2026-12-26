import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  Play,
  Plus,
  RefreshCw,
  Save,
  Send,
  Trash2,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type {
  Header,
  SocketIoConnectResult,
  SocketIoEventRow,
  SocketIoVersion,
} from '@shared/contract';
import {
  parseSocketIoAuth,
  validateSocketIoUrl,
} from '@shared/socketio-protocol';
import type { ApiWorkspace } from '@/lib/use-api';
import type { SocketIoEventModel } from '@/lib/api-model';
import {
  buildSocketIoConnectParams,
  formatSocketIoEventForCopy,
  makeSocketIoEvent,
  parseSocketIoEventArgs,
  socketIoEventRowTitle,
  socketIoEventSummary,
} from '@/lib/api/socketio';
import { formatBytes, formatTime } from '@/lib/format';
import { InputContextMenu } from '@/components/htk/InputContextMenu';
import { KeyValueEditor } from '@/components/htk/KeyValueEditor';
import { cn } from '@/lib/utils';
import {
  Button,
  IconButton,
  Input,
  Label,
  Notice,
  Segmented,
  TextArea,
  Toggle,
  UnderlineTabs,
} from './ui';

type ConnectionStatus = 'disconnected' | 'connecting' | 'connected';
type WorkspaceTab = 'messages' | 'headers' | 'settings';
type TranscriptFilter = 'all' | 'sent' | 'received';

interface TranscriptEntry {
  id: string;
  kind: SocketIoEventRow['kind'] | 'system';
  timestampMs: number;
  direction?: 'in' | 'out';
  namespace?: string;
  event?: string;
  argsJson?: string;
  ackId?: number;
  text?: string;
  size?: number;
  code?: number;
  reason?: string;
  error?: string;
}

const MAX_DISPLAY_PAYLOAD = 64 * 1024;
const MAX_TRANSCRIPT_ROWS = 2000;

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.replace(/^Error invoking remote method '[^']+': /, '');
  }
  return String(error);
}

function entryCopyText(entry: TranscriptEntry): string {
  if (entry.kind === 'system') return entry.text ?? '';
  if (entry.kind === 'event') {
    return `${entry.namespace && entry.namespace !== '/' ? `${entry.namespace} ` : ''}${entry.event ?? ''}${entry.argsJson ?? '[]'}`;
  }
  if (entry.kind === 'ack') return `ack #${entry.ackId ?? '?'} ${entry.argsJson ?? '[]'}`;
  if (entry.kind === 'error') return entry.error ?? '';
  if (entry.kind === 'close') {
    return [entry.code, entry.reason].filter(Boolean).join(' ');
  }
  return entry.text ?? entry.reason ?? '';
}

function entryToRow(entry: TranscriptEntry): SocketIoEventRow | null {
  if (entry.kind === 'system') return null;
  return {
    connectionId: '',
    kind: entry.kind,
    timestampMs: entry.timestampMs,
    direction: entry.direction,
    namespace: entry.namespace,
    event: entry.event,
    argsJson: entry.argsJson,
    ackId: entry.ackId,
    text: entry.text,
    size: entry.size,
    code: entry.code,
    reason: entry.reason,
    error: entry.error,
  };
}

function entryTone(entry: TranscriptEntry): string {
  if (entry.kind === 'error') return 'var(--htk-danger)';
  if (entry.kind === 'close' || entry.kind === 'system') {
    return 'var(--htk-text-tertiary)';
  }
  if (entry.kind === 'connect') return 'var(--htk-signal)';
  if (entry.kind === 'disconnect') return 'var(--htk-warn)';
  if (entry.direction === 'out') return 'var(--htk-signal)';
  return 'var(--htk-info)';
}

function directionTag(entry: TranscriptEntry): string {
  if (entry.kind === 'system') return 'SYSTEM';
  if (entry.kind === 'connect') return 'CONNECTED';
  if (entry.kind === 'disconnect') return 'DISCONNECTED';
  if (entry.kind === 'close') return 'CLOSE';
  if (entry.kind === 'error') return 'ERROR';
  return entry.direction === 'out' ? 'SENT' : 'RECEIVED';
}

function TranscriptRow({
  entry,
  onCopy,
  copied,
  connected,
  onAck,
}: {
  entry: TranscriptEntry;
  onCopy: (entry: TranscriptEntry) => void;
  copied: boolean;
  connected: boolean;
  onAck: (entry: TranscriptEntry) => void;
}) {
  const tone = entryTone(entry);
  if (entry.kind === 'system') {
    return (
      <div className="flex items-center gap-2 border-b border-[var(--htk-hairline)] px-3 py-1 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
        <span className="h-1 w-1 shrink-0 rounded-full bg-[var(--htk-text-tertiary)]" />
        <span className="min-w-0 flex-1 break-words">{entry.text}</span>
        <span className="htk-numeric shrink-0">{formatTime(entry.timestampMs)}</span>
      </div>
    );
  }
  const payload = entryCopyText(entry);
  const display =
    payload.length > MAX_DISPLAY_PAYLOAD
      ? `${payload.slice(0, MAX_DISPLAY_PAYLOAD)}\n… truncated for display (${payload.length} chars)`
      : payload;
  const canAck =
    entry.kind === 'event' && entry.direction === 'in' && entry.ackId != null;
  return (
    <div
      className="group border-b border-[var(--htk-hairline)] px-3 py-1.5"
      style={{
        borderLeft: `2px solid ${tone}`,
        backgroundColor:
          entry.kind === 'error'
            ? 'color-mix(in srgb, var(--htk-danger) 5%, transparent)'
            : undefined,
      }}
    >
      <div className="flex items-center gap-1.5">
        <span
          className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px]"
          style={{
            color: tone,
            backgroundColor: `color-mix(in srgb, ${tone} 12%, transparent)`,
          }}
        >
          {entry.kind === 'close' || entry.kind === 'error' || entry.kind === 'connect' ? (
            <span className="font-mono text-[9px]">•</span>
          ) : entry.direction === 'out' ? (
            <ArrowUp size={10} />
          ) : (
            <ArrowDown size={10} />
          )}
        </span>
        <span
          className="font-mono text-[10px] font-medium uppercase tracking-[0.3px]"
          style={{ color: tone }}
        >
          {directionTag(entry)}
        </span>
        <span className="rounded-[3px] border border-[var(--htk-hairline)] px-1 font-mono text-[9px] uppercase text-[var(--htk-text-tertiary)]">
          {socketIoEventRowTitle(entry as unknown as SocketIoEventRow)}
        </span>
        {entry.namespace && entry.namespace !== '/' ? (
          <span className="rounded-[3px] border border-[color-mix(in_srgb,var(--htk-info)_30%,transparent)] px-1 font-mono text-[9px] text-[var(--htk-info)]">
            {entry.namespace}
          </span>
        ) : null}
        {entry.ackId != null ? (
          <span className="font-mono text-[9px] text-[var(--htk-text-tertiary)]">
            ack #{entry.ackId}
          </span>
        ) : null}
        {entry.size != null ? (
          <span className="htk-numeric font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            {formatBytes(entry.size)}
          </span>
        ) : null}
        {canAck ? (
          <Button
            size="xs"
            variant="quiet"
            disabled={!connected}
            onClick={() => onAck(entry)}
            title="Send an empty ACK for this event"
          >
            Ack
          </Button>
        ) : null}
        <span className="htk-numeric ml-auto font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          {formatTime(entry.timestampMs)}
        </span>
        <IconButton
          label={copied ? 'Copied' : 'Copy entry'}
          onClick={() => onCopy(entry)}
          className="opacity-0 transition-opacity group-hover:opacity-100"
        >
          {copied ? <Check size={11} /> : <Copy size={11} />}
        </IconButton>
      </div>
      {payload ? (
        <pre
          className={cn(
            'htk-data m-0 mt-1 whitespace-pre-wrap break-words pl-5 text-[11px] leading-[1.45]',
            entry.kind === 'error'
              ? 'text-[var(--htk-danger)]'
              : 'text-[var(--htk-text-primary)]',
          )}
        >
          {display}
        </pre>
      ) : (
        <div className="mt-1 pl-5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          (empty payload)
        </div>
      )}
    </div>
  );
}

export function SocketIoWorkspace({ workspace }: { workspace: ApiWorkspace }) {
  const request = workspace.selectedRequest;
  const collection = workspace.selectedCollection;

  const [tab, setTab] = useState<WorkspaceTab>('messages');
  const [status, setStatus] = useState<ConnectionStatus>('disconnected');
  const [connectionId, setConnectionId] = useState<string | null>(null);
  const [handshake, setHandshake] = useState<SocketIoConnectResult | null>(null);
  const [entries, setEntries] = useState<TranscriptEntry[]>([]);
  const [filter, setFilter] = useState<TranscriptFilter>('all');
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [requestAck, setRequestAck] = useState(false);
  const [copiedEntryId, setCopiedEntryId] = useState<string | null>(null);
  const [copiedAll, setCopiedAll] = useState(false);

  const connectionIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const pendingEventsRef = useRef<SocketIoEventRow[]>([]);
  const entryCounterRef = useRef(0);
  const copiedTimerRef = useRef<number | null>(null);
  const disconnectFallbackRef = useRef<number | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const autoScrollRef = useRef(true);

  const appendEntry = useCallback((entry: Omit<TranscriptEntry, 'id'>) => {
    setEntries((current) => {
      const next = [
        ...current,
        { ...entry, id: `sio_entry_${++entryCounterRef.current}` },
      ];
      return next.length > MAX_TRANSCRIPT_ROWS
        ? next.slice(next.length - MAX_TRANSCRIPT_ROWS)
        : next;
    });
  }, []);

  const handleSocketEvent = useCallback(
    (event: SocketIoEventRow) => {
      appendEntry({
        kind: event.kind,
        timestampMs: event.timestampMs || Date.now(),
        direction: event.direction,
        namespace: event.namespace,
        event: event.event,
        argsJson: event.argsJson,
        ackId: event.ackId,
        text: event.text,
        size: event.size,
        code: event.code,
        reason: event.reason,
        error: event.error,
      });
      if (event.kind === 'close') {
        if (connectionIdRef.current === event.connectionId) {
          connectionIdRef.current = null;
          setConnectionId(null);
          setStatus('disconnected');
        }
      }
    },
    [appendEntry],
  );

  useEffect(() => {
    if (typeof window.htk.socketio?.onEvent !== 'function') return;
    return window.htk.socketio.onEvent((event) => {
      const current = connectionIdRef.current;
      if (!current) {
        pendingEventsRef.current.push(event);
        if (pendingEventsRef.current.length > 100) pendingEventsRef.current.shift();
        return;
      }
      if (event.connectionId !== current) return;
      handleSocketEvent(event);
    });
  }, [handleSocketEvent]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (disconnectFallbackRef.current !== null) {
        window.clearTimeout(disconnectFallbackRef.current);
        disconnectFallbackRef.current = null;
      }
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  useEffect(
    () => () => {
      const id = connectionIdRef.current;
      connectionIdRef.current = null;
      if (id && typeof window.htk.socketio?.close === 'function') {
        void window.htk.socketio.close(id).catch(() => undefined);
      }
    },
    [],
  );

  useEffect(() => {
    if (!autoScrollRef.current) return;
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [entries.length]);

  const updateRequest = (
    updater: (current: NonNullable<typeof request>) => NonNullable<typeof request>,
  ) => {
    workspace.updateSelectedRequest(updater);
  };

  if (!request || !collection) return null;

  const dirty = workspace.dirty.has(workspace.collectionKey(collection));
  const requestDirty = workspace.dirtyRequests.has(request.id);
  const resolvedUrl = workspace.resolvePreviewText(request.url);
  const warnings = workspace.unresolvedVariableNames.map(
    (name) => `Variable {{${name}}} is not defined; it will be sent literally.`,
  );
  const connected = status === 'connected';
  const savedEvents = request.body.socketioEvents;
  const namespaces = request.body.socketioNamespaces
    .split(/[,\n]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const authCheck = parseSocketIoAuth(request.body.socketioAuth);
  const argsCheck = parseSocketIoEventArgs(request.body.socketioEventArgs);
  const urlError = validateSocketIoUrl(
    resolvedUrl.trim() || request.url.trim(),
  );

  const updateBody = (patch: Partial<NonNullable<typeof request>['body']>) => {
    updateRequest((current) => ({
      ...current,
      body: { ...current.body, ...patch },
    }));
  };

  const handleConnect = async () => {
    if (status !== 'disconnected') return;
    setError(null);
    const built = buildSocketIoConnectParams(request, workspace.resolvePreviewText);
    if (!built.params) {
      setError(built.error ?? 'Could not build the Socket.IO connection.');
      return;
    }
    if (typeof window.htk.socketio?.connect !== 'function') {
      setError('Socket.IO transport is unavailable in this build.');
      return;
    }
    setStatus('connecting');
    appendEntry({
      kind: 'system',
      timestampMs: Date.now(),
      text: `Connecting to ${built.params.url}…`,
    });
    try {
      const result = await window.htk.socketio.connect(built.params);
      if (!mountedRef.current) {
        void window.htk.socketio.close(result.connectionId).catch(() => undefined);
        return;
      }
      connectionIdRef.current = result.connectionId;
      setConnectionId(result.connectionId);
      setHandshake(result);
      setStatus('connected');
      const pending = pendingEventsRef.current.filter(
        (event) => event.connectionId === result.connectionId,
      );
      pendingEventsRef.current = [];
      for (const event of pending) handleSocketEvent(event);
      appendEntry({
        kind: 'system',
        timestampMs: Date.now(),
        text: `Connected · Engine.IO ${result.engineVersion} · sid ${result.sid} · ping ${result.pingInterval}/${result.pingTimeout} ms`,
      });
    } catch (err) {
      const message = describeError(err);
      setStatus('disconnected');
      setError(message);
      if (mountedRef.current) {
        appendEntry({ kind: 'error', timestampMs: Date.now(), error: message });
      }
    }
  };

  const handleDisconnect = async () => {
    const id = connectionIdRef.current;
    if (!id) return;
    setError(null);
    try {
      await window.htk.socketio.close(id);
    } catch (err) {
      setError(describeError(err));
    }
    if (disconnectFallbackRef.current !== null) {
      window.clearTimeout(disconnectFallbackRef.current);
    }
    disconnectFallbackRef.current = window.setTimeout(() => {
      disconnectFallbackRef.current = null;
      if (connectionIdRef.current !== id) return;
      connectionIdRef.current = null;
      setConnectionId(null);
      setStatus('disconnected');
      appendEntry({
        kind: 'close',
        timestampMs: Date.now(),
        code: 1000,
        reason: 'Client closed',
      });
    }, 400);
  };

  const emit = async (input: {
    event: string;
    args: string;
    namespace: string;
    ack: boolean;
  }) => {
    const id = connectionIdRef.current;
    if (!id) {
      setError('Connect before emitting events.');
      return;
    }
    if (typeof window.htk.socketio?.emit !== 'function') {
      setError('Socket.IO transport is unavailable in this build.');
      return;
    }
    const event = workspace.resolvePreviewText(input.event).trim();
    if (!event) {
      setError('Enter an event name to emit.');
      return;
    }
    const argsText = workspace.resolvePreviewText(input.args);
    const parsedArgs = parseSocketIoEventArgs(argsText);
    if (parsedArgs.error || parsedArgs.args === null) {
      setError(parsedArgs.error ?? 'Event arguments must be a JSON array.');
      return;
    }
    const namespace = input.namespace.trim() || '/';
    setSending(true);
    setError(null);
    try {
      await window.htk.socketio.emit({
        connectionId: id,
        namespace,
        event,
        argsJson: parsedArgs.argsJson,
        ack: input.ack,
      });
    } catch (err) {
      const message = describeError(err);
      setError(message);
      appendEntry({ kind: 'error', timestampMs: Date.now(), error: message });
    } finally {
      setSending(false);
    }
  };

  const emitComposer = () => {
    void emit({
      event: request.body.socketioEventName,
      args: request.body.socketioEventArgs,
      namespace: request.body.socketioEventNamespace || '/',
      ack: requestAck,
    });
  };

  const saveComposerEvent = () => {
    const event = request.body.socketioEventName.trim();
    if (!event) {
      setError('Enter an event name before saving it.');
      return;
    }
    const parsed = parseSocketIoEventArgs(request.body.socketioEventArgs);
    if (parsed.error) {
      setError(parsed.error);
      return;
    }
    const saved = makeSocketIoEvent(
      event,
      event,
      parsed.argsJson,
      request.body.socketioEventNamespace || '/',
      requestAck,
    );
    updateBody({ socketioEvents: [...savedEvents, saved] });
  };

  const loadSavedEvent = (event: SocketIoEventModel) => {
    setRequestAck(event.ack);
    updateBody({
      socketioEventName: event.event,
      socketioEventArgs: event.args,
      socketioEventNamespace: event.namespace,
    });
  };

  const deleteSavedEvent = (id: string) => {
    updateBody({
      socketioEvents: savedEvents.filter((event) => event.id !== id),
    });
  };

  const emitSavedEvent = (event: SocketIoEventModel) => {
    void emit({
      event: event.event,
      args: event.args,
      namespace: event.namespace,
      ack: event.ack,
    });
  };

  const ackIncoming = async (entry: TranscriptEntry) => {
    const id = connectionIdRef.current;
    if (!id || entry.ackId == null) return;
    try {
      await window.htk.socketio.ack({
        connectionId: id,
        namespace: entry.namespace || '/',
        ackId: entry.ackId,
        argsJson: '[]',
      });
    } catch (err) {
      const message = describeError(err);
      setError(message);
      appendEntry({ kind: 'error', timestampMs: Date.now(), error: message });
    }
  };

  const copyEntry = async (entry: TranscriptEntry) => {
    try {
      await navigator.clipboard.writeText(entryCopyText(entry));
      setCopiedEntryId(entry.id);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => setCopiedEntryId(null), 1500);
    } catch {
      // Clipboard failure is non-fatal.
    }
  };

  const copyAll = async () => {
    if (entries.length === 0) return;
    const text = entries
      .map((entry) => {
        if (entry.kind === 'system') {
          return `[${new Date(entry.timestampMs).toISOString()}] • ${entry.text ?? ''}`;
        }
        const row = entryToRow(entry);
        return row ? formatSocketIoEventForCopy(row) : '';
      })
      .join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopiedAll(true);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => setCopiedAll(false), 1500);
    } catch {
      // Clipboard failure is non-fatal.
    }
  };

  const visibleEntries = useMemo(() => {
    if (filter === 'all') return entries;
    return entries.filter((entry) => {
      if (
        entry.kind === 'system' ||
        entry.kind === 'close' ||
        entry.kind === 'error' ||
        entry.kind === 'connect' ||
        entry.kind === 'disconnect'
      ) {
        return true;
      }
      if (filter === 'sent') return entry.direction === 'out';
      return entry.direction === 'in';
    });
  }, [entries, filter]);

  const tabOptions = [
    { value: 'messages', label: 'Messages', count: savedEvents.length || undefined },
    { value: 'headers', label: 'Headers', count: request.headers.length || undefined },
    { value: 'settings', label: 'Settings' },
  ];

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-[var(--htk-canvas)]">
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-2">
        <span className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-[color-mix(in_srgb,var(--htk-info)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-info)_10%,transparent)] px-2 font-mono text-[11px] font-medium text-[var(--htk-info)]">
          SIO
        </span>
        <InputContextMenu>
          <input
            value={request.url}
            onChange={(event) =>
              updateRequest((current) => ({ ...current, url: event.target.value }))
            }
            onKeyDown={(event) => {
              if (event.key === 'Enter' && status === 'disconnected') {
                event.preventDefault();
                void handleConnect();
              }
            }}
            placeholder="http://localhost:3000"
            spellCheck={false}
            className="h-8 min-w-0 flex-1 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 font-mono text-[12px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)]"
            aria-label="Socket.IO server URL"
          />
        </InputContextMenu>
        <button
          type="button"
          aria-label="Save collection"
          title="Save collection"
          onClick={() => void workspace.saveSelectedCollection()}
          disabled={!dirty}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2.5 text-[12px] text-[var(--htk-text-primary)] outline-none hover:bg-[var(--htk-raised)] disabled:opacity-40"
        >
          <Save size={13} />
          Save
        </button>
        {connected ? (
          <Button
            variant="danger"
            size="md"
            onClick={() => void handleDisconnect()}
            title="Disconnect"
          >
            <WifiOff size={13} /> Disconnect
          </Button>
        ) : (
          <Button
            variant="signal"
            size="md"
            disabled={status === 'connecting'}
            onClick={() => void handleConnect()}
            title="Connect Socket.IO"
          >
            {status === 'connecting' ? (
              <RefreshCw size={13} className="animate-spin" />
            ) : (
              <Wifi size={13} />
            )}
            {status === 'connecting' ? 'Connecting…' : 'Connect'}
          </Button>
        )}
        {dirty || requestDirty ? (
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--htk-warn)]"
            title="Unsaved changes"
          />
        ) : null}
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-3 py-1.5">
        <span
          className="font-mono text-[10px] font-medium"
          style={{
            color:
              status === 'connected'
                ? 'var(--htk-signal)'
                : status === 'connecting'
                  ? 'var(--htk-warn)'
                  : 'var(--htk-text-tertiary)',
          }}
        >
          {status}
        </span>
        {connected && handshake ? (
          <>
            <span className="font-mono text-[10px] text-[var(--htk-info)]">
              {handshake.version} · EIO {handshake.engineVersion}
            </span>
            <span className="htk-numeric font-mono text-[10px] text-[var(--htk-text-tertiary)]">
              sid {handshake.sid}
            </span>
            <span className="htk-numeric font-mono text-[10px] text-[var(--htk-text-tertiary)]">
              namespaces {namespaces.length ? namespaces.join(', ') : '/'}
            </span>
            <span className="htk-numeric font-mono text-[10px] text-[var(--htk-text-tertiary)]">
              ping {handshake.pingInterval}/{handshake.pingTimeout} ms
            </span>
          </>
        ) : null}
        {connected && connectionId ? (
          <span className="htk-numeric font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            id {connectionId.slice(0, 8)}
          </span>
        ) : null}
        {resolvedUrl && resolvedUrl !== request.url ? (
          <span className="min-w-0 truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            → {resolvedUrl}
          </span>
        ) : null}
      </div>

      {error ? (
        <div className="shrink-0 px-3 pt-2">
          <Notice tone="danger" onDismiss={() => setError(null)}>
            {error}
          </Notice>
        </div>
      ) : null}
      {warnings.length > 0 ? (
        <div className="shrink-0 px-3 pt-2">
          <Notice tone="warn">
            {warnings.map((warning, index) => (
              <div key={index}>{warning}</div>
            ))}
          </Notice>
        </div>
      ) : null}

      <div className="flex shrink-0 items-center border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
        <div className="min-w-0 flex-1 overflow-hidden">
          <UnderlineTabs
            value={tab}
            onChange={(value) => setTab(value as WorkspaceTab)}
            options={tabOptions}
            className="border-b-0"
          />
        </div>
      </div>

      {tab === 'messages' ? (
        <div className="flex min-h-0 flex-1">
          <div className="flex min-h-0 w-[380px] max-w-[46%] shrink-0 flex-col border-r border-[var(--htk-hairline)]">
            <div className="shrink-0 border-b border-[var(--htk-hairline)] p-3">
              <div className="mb-2 flex items-center gap-2">
                <Label>Emit event</Label>
                <span className="ml-auto font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  {connected ? 'ready' : 'not connected'}
                </span>
              </div>
              <div className="flex gap-1.5">
                <Input
                  value={request.body.socketioEventName}
                  onChange={(value) => updateBody({ socketioEventName: value })}
                  placeholder="event name"
                  className="h-7 flex-1"
                />
                <Input
                  value={request.body.socketioEventNamespace}
                  onChange={(value) => updateBody({ socketioEventNamespace: value })}
                  placeholder="/"
                  className="h-7 w-[92px]"
                />
              </div>
              <textarea
                value={request.body.socketioEventArgs}
                onChange={(event) => updateBody({ socketioEventArgs: event.target.value })}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                    event.preventDefault();
                    emitComposer();
                  }
                }}
                rows={6}
                spellCheck={false}
                placeholder='["hello", {"n": 1}]'
                className="htk-data mt-1.5 min-h-[112px] w-full resize-y rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2 text-[12px] leading-[1.5] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)]"
                aria-label="Socket.IO event arguments (JSON array)"
              />
              {argsCheck.error ? (
                <div className="mt-1 text-[10px] text-[var(--htk-warn)]">{argsCheck.error}</div>
              ) : null}
              <div className="mt-2">
                <Toggle
                  checked={requestAck}
                  onChange={setRequestAck}
                  label="Request ack (send an ack id and wait for ACK)"
                />
              </div>
              <div className="mt-2 flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant="signal"
                  disabled={!connected || sending}
                  onClick={emitComposer}
                  title={connected ? 'Emit event' : 'Connect first to emit'}
                >
                  <Send size={12} /> {sending ? 'Sending…' : 'Emit'}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={saveComposerEvent}
                  title="Save this event as a reusable preset"
                >
                  <Plus size={12} /> Save event
                </Button>
                <span className="ml-auto font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  {connected ? '⌘↵ emit' : 'not connected'}
                </span>
              </div>
            </div>

            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-1.5">
                <Label>Saved events</Label>
                <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  {savedEvents.length}
                </span>
              </div>
              <div className="min-h-0 flex-1 overflow-auto">
                {savedEvents.length === 0 ? (
                  <div className="px-3 py-4 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
                    No saved events yet. Save the composer draft to reuse it later;
                    saved events persist with the request.
                  </div>
                ) : (
                  savedEvents.map((event) => (
                    <div
                      key={event.id}
                      className="group flex items-center gap-2 border-b border-[var(--htk-hairline)] px-3 py-1.5"
                    >
                      <span className="inline-flex h-4 w-[46px] shrink-0 items-center justify-center rounded-[3px] border border-[var(--htk-hairline)] font-mono text-[8px] font-medium uppercase text-[var(--htk-text-tertiary)]">
                        {event.ack ? 'ACK' : 'EVT'}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[11px] font-medium text-[var(--htk-text-primary)]">
                          {event.name}
                        </div>
                        <div className="truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                          {socketIoEventSummary(event)}
                        </div>
                      </div>
                      <span className="flex shrink-0 items-center opacity-0 transition-opacity group-hover:opacity-100">
                        <IconButton
                          label="Load into composer"
                          onClick={() => loadSavedEvent(event)}
                        >
                          <Play size={11} />
                        </IconButton>
                        <IconButton
                          label="Emit saved event"
                          disabled={!connected || sending}
                          onClick={() => emitSavedEvent(event)}
                        >
                          <Send size={11} />
                        </IconButton>
                        <IconButton
                          label="Delete saved event"
                          danger
                          onClick={() => deleteSavedEvent(event.id)}
                        >
                          <Trash2 size={11} />
                        </IconButton>
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>

          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="flex h-8 shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3">
              <Label>Transcript</Label>
              <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                {visibleEntries.length === entries.length
                  ? entries.length
                  : `${visibleEntries.length} of ${entries.length}`}
              </span>
              <Segmented
                value={filter}
                onChange={(value) => setFilter(value as TranscriptFilter)}
                options={[
                  { value: 'all', label: 'All' },
                  { value: 'sent', label: 'Sent' },
                  { value: 'received', label: 'Received' },
                ]}
                className="ml-2"
              />
              <div className="ml-auto flex items-center gap-1">
                <Button
                  size="xs"
                  variant="quiet"
                  disabled={entries.length === 0}
                  onClick={() => void copyAll()}
                  title="Copy all transcript entries"
                >
                  {copiedAll ? <Check size={11} /> : <Copy size={11} />}
                  {copiedAll ? 'Copied' : 'Copy all'}
                </Button>
                <Button
                  size="xs"
                  variant="quiet"
                  disabled={entries.length === 0}
                  onClick={() => setEntries([])}
                  title="Clear transcript"
                >
                  <Trash2 size={11} /> Clear
                </Button>
              </div>
            </div>
            <div
              ref={listRef}
              onScroll={(event) => {
                const el = event.currentTarget;
                autoScrollRef.current =
                  el.scrollHeight - el.scrollTop - el.clientHeight < 48;
              }}
              className="min-h-0 flex-1 overflow-auto"
            >
              {entries.length === 0 ? (
                <div className="flex h-full flex-col items-center justify-center gap-1.5 p-8 text-center">
                  <div className="text-[13px] text-[var(--htk-text-secondary)]">
                    No Socket.IO activity yet
                  </div>
                  <div className="max-w-[320px] text-[12px] leading-[1.45] text-[var(--htk-text-tertiary)]">
                    Connect to an Engine.IO server, then emit events from the composer.
                    Namespace connects, events, acks, pings and pongs appear here.
                  </div>
                </div>
              ) : visibleEntries.length === 0 ? (
                <div className="p-6 text-center text-[12px] text-[var(--htk-text-tertiary)]">
                  No entries match this filter.
                </div>
              ) : (
                visibleEntries.map((entry) => (
                  <TranscriptRow
                    key={entry.id}
                    entry={entry}
                    copied={copiedEntryId === entry.id}
                    connected={connected}
                    onCopy={(row) => void copyEntry(row)}
                    onAck={(row) => void ackIncoming(row)}
                  />
                ))
              )}
            </div>
          </div>
        </div>
      ) : tab === 'headers' ? (
        <div className="min-h-0 flex-1 overflow-auto">
          <div className="border-b border-[var(--htk-hairline)] px-3 py-2 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
            Headers are added to the Engine.IO WebSocket upgrade request. Handshake
            headers (Upgrade, Connection, Sec-WebSocket-Key/Version) are managed by the
            client; manually supplied values for those are ignored.
          </div>
          <KeyValueEditor
            key={`sio-headers-${request.id}`}
            rows={request.headers}
            onChange={(headers) =>
              updateRequest((current) => ({ ...current, headers }))
            }
            keyPlaceholder="Header-Name"
            valuePlaceholder="value"
            addLabel="Add header"
            bulkEdit
            autoAppendRow
          />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto">
          <div className="mx-auto max-w-[720px] space-y-5 p-4">
            <div className="grid grid-cols-2 gap-4">
              <div>
                <Label>Socket.IO / Engine.IO version</Label>
                <div className="mt-2">
                  <Segmented
                    value={request.body.socketioVersion}
                    onChange={(value) =>
                      updateBody({ socketioVersion: value as SocketIoVersion })
                    }
                    options={[
                      { value: 'v4', label: 'v4 (EIO 4)' },
                      { value: 'v3', label: 'v3 (EIO 4)' },
                      { value: 'v2', label: 'v2 (EIO 3)' },
                    ]}
                  />
                </div>
                <div className="mt-1.5 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
                  Selects the Engine.IO protocol version (EIO=4 for Socket.IO v3/v4,
                  EIO=3 for v2) and client-side ping behaviour.
                </div>
              </div>
              <div>
                <Label>Namespaces</Label>
                <div className="mt-1.5">
                  <TextArea
                    value={request.body.socketioNamespaces}
                    onChange={(value) => updateBody({ socketioNamespaces: value })}
                    rows={2}
                    placeholder="/"
                  />
                </div>
                <div className="mt-1.5 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
                  Comma or newline separated namespaces. Each namespace is connected
                  after the Engine.IO handshake.
                </div>
              </div>
            </div>

            <div>
              <Label>Auth payload (JSON object)</Label>
              <div className="mt-1.5">
                <TextArea
                  value={request.body.socketioAuth}
                  onChange={(value) => updateBody({ socketioAuth: value })}
                  rows={4}
                  placeholder='{"token":"{{token}}"}'
                />
              </div>
              {authCheck.error ? (
                <div className="mt-1 text-[11px] text-[var(--htk-warn)]">
                  {authCheck.error}
                </div>
              ) : (
                <div className="mt-1 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
                  Sent in the Socket.IO CONNECT packet for each namespace. Leave empty
                  for no auth payload.
                </div>
              )}
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div>
                <Label>Connect timeout (ms)</Label>
                <div className="mt-1.5">
                  <Input
                    mono
                    type="number"
                    value={String(request.settings.timeoutMs)}
                    onChange={(value) => {
                      const parsed = Number.parseInt(value.trim(), 10);
                      if (!Number.isFinite(parsed)) return;
                      updateRequest((current) => ({
                        ...current,
                        settings: {
                          ...current.settings,
                          timeoutMs: Math.min(600000, Math.max(1, parsed)),
                        },
                      }));
                    }}
                    className="h-8"
                  />
                </div>
                <div className="mt-1 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
                  Applies to the WebSocket upgrade and namespace connection.
                </div>
              </div>
              <div>
                <Label>Transport security</Label>
                <div className="mt-2.5">
                  <Toggle
                    checked={request.settings.verifyTls}
                    onChange={(value) =>
                      updateRequest((current) => ({
                        ...current,
                        settings: { ...current.settings, verifyTls: value },
                      }))
                    }
                    label="Verify TLS certificates for https:// and wss://"
                  />
                </div>
              </div>
            </div>

            {urlError ? (
              <Notice tone="warn">{urlError}</Notice>
            ) : (
              <div className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-2 font-mono text-[11px] text-[var(--htk-text-tertiary)]">
                Endpoint: {resolvedUrl ? resolvedUrl.trim() : request.url || '(empty)'} →
                /socket.io/?EIO={request.body.socketioVersion === 'v2' ? '3' : '4'}
                &amp;transport=websocket
              </div>
            )}

            <div className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-3">
              <Label>What is supported</Label>
              <ul className="mt-1.5 space-y-1 text-[11px] leading-4 text-[var(--htk-text-secondary)]">
                <li>• Engine.IO v4 handshake (Socket.IO v3/v4) and v2/EIO 3 compatibility.</li>
                <li>• Multiple namespaces, auth payloads and custom upgrade headers.</li>
                <li>• JSON event emit and receive with optional ack ids and manual ACK replies.</li>
                <li>• Engine.IO ping/pong handling, including client pings for v2.</li>
                <li>• Saved event presets and the composer draft persist in the collection.</li>
              </ul>
            </div>

            {handshake ? (
              <div className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Label>Last handshake</Label>
                  <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                    {handshake.version} · EIO {handshake.engineVersion} · sid {handshake.sid}
                  </span>
                </div>
                <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 font-mono text-[11px] text-[var(--htk-text-secondary)]">
                  <div>pingInterval: {handshake.pingInterval} ms</div>
                  <div>pingTimeout: {handshake.pingTimeout} ms</div>
                  <div>maxPayload: {handshake.maxPayload ?? 'unlimited'}</div>
                  <div>
                    upgrades: {handshake.upgrades.length ? handshake.upgrades.join(', ') : 'none'}
                  </div>
                  <div className="col-span-2">
                    namespaces: {handshake.namespaces.join(', ')}
                  </div>
                  <div className="col-span-2">
                    endpoint: {handshake.url}
                  </div>
                </div>
                <div className="mt-2 overflow-hidden rounded border border-[var(--htk-hairline)]">
                  {handshake.responseHeaders.length === 0 ? (
                    <div className="px-2 py-1.5 text-[11px] text-[var(--htk-text-tertiary)]">
                      No response headers.
                    </div>
                  ) : (
                    handshake.responseHeaders.map((header: Header, index) => (
                      <div
                        key={`${header.name}-${index}`}
                        className="flex gap-2 border-b border-[var(--htk-hairline)] px-2 py-1 font-mono text-[11px] last:border-b-0"
                      >
                        <span className="shrink-0 text-[var(--htk-info)]">{header.name}</span>
                        <span className="min-w-0 break-all text-[var(--htk-text-secondary)]">
                          {header.value}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
