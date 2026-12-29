import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  ExternalLink,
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
  DaemonState,
  Header,
  SocketIoConnectResult,
  SocketIoEventRow,
  SocketIoTransportMode,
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
  socketIoRouteLabel,
  socketIoTransportLabel,
} from '@/lib/api/socketio';
import { decodeBase64Payload } from '@/lib/capture-streams';
import { formatBytes, formatTime } from '@/lib/format';
import { InputContextMenu } from '@/components/htk/InputContextMenu';
import { VariableInput } from '@/components/htk/VariableInput';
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

type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';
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
  binary?: boolean;
  attachments?: number;
  transport?: SocketIoEventRow['transport'];
  exchangeId?: string;
}

interface ReconnectInfo {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  nextRetryAtMs: number;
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
    binary: entry.binary,
    attachments: entry.attachments,
    transport: entry.transport,
    exchangeId: entry.exchangeId,
  };
}

function entryTone(entry: TranscriptEntry): string {
  if (entry.kind === 'error') return 'var(--htk-danger)';
  if (entry.kind === 'close' || entry.kind === 'system') {
    return 'var(--htk-text-tertiary)';
  }
  if (entry.kind === 'connect') return 'var(--htk-signal)';
  if (entry.kind === 'disconnect' || entry.kind === 'reconnecting') {
    return 'var(--htk-warn)';
  }
  if (entry.kind === 'transport') return 'var(--htk-info)';
  if (entry.direction === 'out') return 'var(--htk-signal)';
  return 'var(--htk-info)';
}

function directionTag(entry: TranscriptEntry): string {
  if (entry.kind === 'system') return 'SYSTEM';
  if (entry.kind === 'connect') return 'CONNECTED';
  if (entry.kind === 'disconnect') return 'DISCONNECTED';
  if (entry.kind === 'transport') return 'TRANSPORT';
  if (entry.kind === 'reconnecting') return 'RECONNECT';
  if (entry.kind === 'close') return 'CLOSE';
  if (entry.kind === 'error') return 'ERROR';
  return entry.direction === 'out' ? 'SENT' : 'RECEIVED';
}

function validateBinaryDraft(
  raw: string,
  enabled: boolean,
): { compact: string; error: string | null } {
  if (!enabled) return { compact: '', error: null };
  const compact = raw.replace(/\s+/g, '');
  if (!compact) {
    return { compact: '', error: 'Enter base64 bytes or choose a binary file.' };
  }
  const decoded = decodeBase64Payload(compact);
  if (decoded.error || decoded.bytes === null) {
    return {
      compact: '',
      error: decoded.error ?? 'Binary payload is not valid base64.',
    };
  }
  return { compact, error: null };
}

function TranscriptRow({
  entry,
  onCopy,
  copied,
  connected,
  onAck,
  onAckDraft,
}: {
  entry: TranscriptEntry;
  onCopy: (entry: TranscriptEntry) => void;
  copied: boolean;
  connected: boolean;
  onAck: (entry: TranscriptEntry) => void;
  onAckDraft: (entry: TranscriptEntry) => void;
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
        {entry.binary ? (
          <span className="rounded-[3px] border border-[color-mix(in_srgb,var(--htk-info)_35%,transparent)] px-1 font-mono text-[9px] uppercase text-[var(--htk-info)]">
            BIN{entry.attachments ? ` ×${entry.attachments}` : ''}
          </span>
        ) : null}
        {entry.size != null ? (
          <span className="htk-numeric font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            {formatBytes(entry.size)}
          </span>
        ) : null}
        {canAck ? (
          <>
            <Button
              size="xs"
              variant="quiet"
              disabled={!connected}
              onClick={() => onAck(entry)}
              title="Send an empty ACK for this event"
            >
              Ack
            </Button>
            <Button
              size="xs"
              variant="quiet"
              disabled={!connected}
              onClick={() => onAckDraft(entry)}
              title="Send the composer arguments (including any binary payload) as this ACK"
            >
              Ack draft
            </Button>
          </>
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

export function SocketIoWorkspace({
  workspace,
  daemon,
  onOpenExchange,
}: {
  workspace: ApiWorkspace;
  daemon?: DaemonState | null;
  onOpenExchange?: (exchangeId: string) => void;
}) {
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
  const [reconnectInfo, setReconnectInfo] = useState<ReconnectInfo | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [latestExchangeId, setLatestExchangeId] = useState<string | null>(null);
  const [binaryEnabled, setBinaryEnabled] = useState(false);
  const [binaryBase64, setBinaryBase64] = useState('');
  const [binaryName, setBinaryName] = useState('');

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
        binary: event.binary,
        attachments: event.attachments,
        transport: event.transport,
        exchangeId: event.exchangeId,
      });
      if (event.exchangeId) setLatestExchangeId(event.exchangeId);
      if (event.handshake) setHandshake(event.handshake);
      if (event.kind === 'reconnecting') {
        setStatus('reconnecting');
        setReconnectInfo({
          attempt: event.attempt ?? 1,
          maxAttempts: event.maxAttempts ?? 5,
          delayMs: event.delayMs ?? 0,
          nextRetryAtMs: event.nextRetryAtMs ?? Date.now() + (event.delayMs ?? 0),
        });
        return;
      }
      if (
        event.kind === 'connect' &&
        event.direction === 'in' &&
        event.namespace != null
      ) {
        setStatus('connected');
        setReconnectInfo(null);
      }
      if (
        event.kind === 'transport' &&
        event.text?.startsWith('Reconnected')
      ) {
        setStatus('connected');
        setReconnectInfo(null);
      }
      if (event.kind === 'close') {
        if (connectionIdRef.current === event.connectionId) {
          connectionIdRef.current = null;
          setConnectionId(null);
          setStatus('disconnected');
          setReconnectInfo(null);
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
    if (status !== 'reconnecting') return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [status]);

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
  const daemonProxy =
    daemon?.phase === 'connected' && daemon.status?.proxyPort
      ? `${daemon.status.proxyHost || '127.0.0.1'}:${daemon.status.proxyPort}`
      : null;
  const lastExchangeId = latestExchangeId ?? handshake?.exchangeId ?? null;
  const binaryDraft = validateBinaryDraft(binaryBase64, binaryEnabled);
  const countdownSeconds = reconnectInfo
    ? Math.max(0, Math.ceil((reconnectInfo.nextRetryAtMs - nowMs) / 1000))
    : 0;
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
      setLatestExchangeId(result.exchangeId ?? null);
      setReconnectInfo(null);
      setStatus('connected');
      const pending = pendingEventsRef.current.filter(
        (event) => event.connectionId === result.connectionId,
      );
      pendingEventsRef.current = [];
      for (const event of pending) handleSocketEvent(event);
      const routeText =
        result.route === 'proxy'
          ? `via ${socketIoRouteLabel(result)}`
          : `direct connection${result.fallbackReason ? ` (${result.fallbackReason})` : ''}`;
      appendEntry({
        kind: 'system',
        timestampMs: Date.now(),
        text: `Connected · Engine.IO ${result.engineVersion} · ${result.transport} · sid ${result.sid} · ping ${result.pingInterval}/${result.pingTimeout} ms · ${routeText}${result.exchangeId ? ` · exchange ${result.exchangeId}` : ''}`,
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
    setReconnectInfo(null);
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
    binaryBase64?: string;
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
    let binaryAttachments: string[] | undefined;
    if (input.binaryBase64 !== undefined) {
      const checked = validateBinaryDraft(input.binaryBase64, true);
      if (checked.error) {
        setError(checked.error);
        return;
      }
      binaryAttachments = [checked.compact];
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
        ...(binaryAttachments ? { binaryAttachments } : {}),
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
    if (binaryEnabled && binaryDraft.error) {
      setError(binaryDraft.error);
      return;
    }
    void emit({
      event: request.body.socketioEventName,
      args: request.body.socketioEventArgs,
      namespace: request.body.socketioEventNamespace || '/',
      ack: requestAck,
      ...(binaryEnabled ? { binaryBase64: binaryBase64 } : {}),
    });
  };

  const saveComposerEvent = () => {
    if (binaryEnabled) {
      setError(
        'Binary payload drafts are not saved with reusable events; clear the binary payload to save this event.',
      );
      return;
    }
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
    setBinaryEnabled(false);
    setBinaryBase64('');
    setBinaryName('');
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

  const ackIncoming = async (entry: TranscriptEntry, useDraft = false) => {
    const id = connectionIdRef.current;
    if (!id || entry.ackId == null) return;
    let argsJson = '[]';
    let binaryAttachments: string[] | undefined;
    if (useDraft) {
      const parsed = parseSocketIoEventArgs(
        workspace.resolvePreviewText(request.body.socketioEventArgs),
      );
      if (parsed.error || parsed.args === null) {
        setError(parsed.error ?? 'ACK arguments must be a JSON array.');
        return;
      }
      argsJson = parsed.argsJson;
      if (binaryEnabled) {
        if (binaryDraft.error) {
          setError(binaryDraft.error);
          return;
        }
        binaryAttachments = [binaryDraft.compact];
      }
    }
    try {
      await window.htk.socketio.ack({
        connectionId: id,
        namespace: entry.namespace || '/',
        ackId: entry.ackId,
        argsJson,
        ...(binaryAttachments ? { binaryAttachments } : {}),
      });
    } catch (err) {
      const message = describeError(err);
      setError(message);
      appendEntry({ kind: 'error', timestampMs: Date.now(), error: message });
    }
  };

  const chooseBinaryFile = async () => {
    try {
      if (typeof window.htk.dialogs?.openFile !== 'function') {
        setError('File picker is unavailable in this build.');
        return;
      }
      const picked = await window.htk.dialogs.openFile();
      if (!picked) return;
      setBinaryEnabled(true);
      setBinaryBase64(picked.base64);
      setBinaryName(picked.name);
    } catch (err) {
      setError(describeError(err));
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
        entry.kind === 'disconnect' ||
        entry.kind === 'transport' ||
        entry.kind === 'reconnecting'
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
          <VariableInput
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
        {connected || status === 'reconnecting' ? (
          <Button
            variant="danger"
            size="md"
            onClick={() => void handleDisconnect()}
            title={status === 'reconnecting' ? 'Cancel reconnect and disconnect' : 'Disconnect'}
          >
            <WifiOff size={13} /> {status === 'reconnecting' ? 'Cancel' : 'Disconnect'}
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
                : status === 'connecting' || status === 'reconnecting'
                  ? 'var(--htk-warn)'
                  : 'var(--htk-text-tertiary)',
          }}
        >
          {status === 'reconnecting' && reconnectInfo
            ? `reconnecting · attempt ${reconnectInfo.attempt}/${reconnectInfo.maxAttempts} · retry in ${countdownSeconds}s`
            : status}
        </span>
        {handshake && (connected || status === 'reconnecting') ? (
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
            <span className="font-mono text-[10px] text-[var(--htk-info)]">
              {handshake.transport === 'websocket' ? 'WebSocket' : 'HTTP polling'}
              {handshake.upgraded ? ' · upgraded' : ''} · {socketIoTransportLabel(handshake.requestedTransport)}
            </span>
            <span
              className="font-mono text-[10px] text-[var(--htk-text-tertiary)]"
              title={
                handshake.route === 'proxy'
                  ? `Routed through ${socketIoRouteLabel(handshake)}`
                  : handshake.fallbackReason ?? 'Direct connection without daemon capture'
              }
            >
              {handshake.route === 'proxy'
                ? `proxy ${handshake.proxyHost}:${handshake.proxyPort}`
                : 'direct'}
            </span>
            {lastExchangeId ? (
              <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                exchange {lastExchangeId}
              </span>
            ) : null}
            {lastExchangeId && onOpenExchange ? (
              <Button
                size="xs"
                variant="quiet"
                onClick={() => onOpenExchange(lastExchangeId)}
                title="Open this Socket.IO exchange in the Session view"
              >
                <ExternalLink size={11} /> View in session
              </Button>
            ) : null}
            {handshake.reconnect ? (
              <span className="htk-numeric font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                reconnect max {handshake.reconnectMaxAttempts}
              </span>
            ) : null}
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
      {handshake?.route === 'direct' && handshake.fallbackReason ? (
        <div className="shrink-0 px-3 pt-2">
          <Notice tone="warn">{handshake.fallbackReason}</Notice>
        </div>
      ) : null}
      {handshake?.upgradeError ? (
        <div className="shrink-0 px-3 pt-2">
          <Notice tone="warn">
            WebSocket upgrade failed ({handshake.upgradeError}); still using HTTP polling.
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
              <div className="mt-2">
                <Toggle
                  checked={binaryEnabled}
                  onChange={setBinaryEnabled}
                  label="Append binary payload (base64 / file)"
                />
              </div>
              {binaryEnabled ? (
                <div className="mt-1.5 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2">
                  <textarea
                    value={binaryBase64}
                    onChange={(event) => setBinaryBase64(event.target.value)}
                    rows={3}
                    spellCheck={false}
                    placeholder="Base64 bytes (e.g. AQIDBA==)"
                    className="htk-data min-h-[64px] w-full resize-y rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-1.5 text-[11px] leading-[1.45] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)]"
                    aria-label="Socket.IO binary payload (base64)"
                  />
                  <div className="mt-1.5 flex items-center gap-2">
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => void chooseBinaryFile()}
                      title="Choose a binary file to send as base64"
                    >
                      Choose file…
                    </Button>
                    {binaryName ? (
                      <span className="min-w-0 truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                        {binaryName}
                      </span>
                    ) : null}
                    <span className="ml-auto font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                      {binaryDraft.error
                        ? ''
                        : `${decodeBase64Payload(binaryDraft.compact).bytes?.length ?? 0} B`}
                    </span>
                  </div>
                  {binaryDraft.error ? (
                    <div className="mt-1 text-[10px] text-[var(--htk-warn)]">
                      {binaryDraft.error}
                    </div>
                  ) : (
                    <div className="mt-1 text-[10px] leading-4 text-[var(--htk-text-tertiary)]">
                      Binary bytes are appended as the last event argument (or ACK argument
                      with Ack draft).
                    </div>
                  )}
                </div>
              ) : null}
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
                    onAckDraft={(row) => void ackIncoming(row, true)}
                  />
                ))
              )}
            </div>
          </div>
        </div>
      ) : tab === 'headers' ? (
        <div className="min-h-0 flex-1 overflow-auto">
          <div className="border-b border-[var(--htk-hairline)] px-3 py-2 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
            Headers are added to the Engine.IO WebSocket upgrade request and every HTTP
            polling GET/POST request. Handshake and framing headers (Upgrade, Connection,
            Content-Type/Length, Sec-WebSocket-*) are managed by the client; manually
            supplied values for those are ignored.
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
            <div className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-3">
              <div className="flex items-center gap-2">
                <Label>Routing</Label>
                {daemonProxy ? (
                  <span className="font-mono text-[10px] text-[var(--htk-signal)]">
                    daemon proxy {daemonProxy}
                  </span>
                ) : (
                  <span className="font-mono text-[10px] text-[var(--htk-warn)]">
                    direct fallback
                  </span>
                )}
              </div>
              <div className="mt-1.5 text-[11px] leading-4 text-[var(--htk-text-secondary)]">
                {daemonProxy
                  ? `Socket.IO WebSocket upgrades and HTTP polling requests connect through the daemon proxy at ${daemonProxy}, so they are captured in sessions and matched by proxy rules and mocks. TLS connections trust the daemon CA while TLS verification is enabled.`
                  : 'The daemon is not connected. Connections fall back to a direct socket and are not captured or matched by proxy rules and mocks.'}
              </div>
              {handshake ? (
                <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-[var(--htk-text-secondary)]">
                  <span>
                    Last route: {socketIoRouteLabel(handshake)} · {handshake.transport === 'websocket' ? 'WebSocket' : 'HTTP polling'}
                    {lastExchangeId ? ` · exchange ${lastExchangeId}` : ''}
                  </span>
                  {lastExchangeId && onOpenExchange ? (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => onOpenExchange(lastExchangeId)}
                      title="Open this Socket.IO exchange in the Session view"
                    >
                      <ExternalLink size={11} /> View in session
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>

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

            <div className="grid grid-cols-2 gap-4">
              <div>
                <Label>Transport mode</Label>
                <div className="mt-2">
                  <Segmented
                    value={request.body.socketioTransport}
                    onChange={(value) =>
                      updateBody({
                        socketioTransport: value as SocketIoTransportMode,
                      })
                    }
                    options={[
                      { value: 'auto', label: 'Auto' },
                      { value: 'websocket', label: 'WebSocket' },
                      { value: 'polling', label: 'Polling' },
                    ]}
                  />
                </div>
                <div className="mt-1.5 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
                  Auto tries WebSocket first, falls back to Engine.IO HTTP long-polling and
                  upgrades the polling session to WebSocket when the server advertises it.
                  Polling only never upgrades.
                </div>
              </div>
              <div>
                <Label>Auto-reconnect</Label>
                <div className="mt-2.5">
                  <Toggle
                    checked={request.body.socketioReconnect}
                    onChange={(value) => updateBody({ socketioReconnect: value })}
                    label="Reconnect after unexpected disconnects"
                  />
                </div>
                {request.body.socketioReconnect ? (
                  <div className="mt-2">
                    <Label>Max reconnect attempts</Label>
                    <div className="mt-1">
                      <Input
                        mono
                        type="number"
                        value={String(request.body.socketioReconnectMaxAttempts)}
                        onChange={(value) => {
                          const parsed = Number.parseInt(value.trim(), 10);
                          if (!Number.isFinite(parsed)) return;
                          updateBody({
                            socketioReconnectMaxAttempts: Math.min(100, Math.max(1, parsed)),
                          });
                        }}
                        className="h-8 w-[110px]"
                      />
                    </div>
                    <div className="mt-1 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
                      Exponential backoff starts at 250 ms and doubles per attempt (capped
                      at 15 s). Manual Disconnect cancels retries.
                    </div>
                  </div>
                ) : null}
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
                  Applies to the WebSocket upgrade, polling handshake and namespace connection.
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
                &amp;transport=
                {request.body.socketioTransport === 'polling'
                  ? 'polling'
                  : request.body.socketioTransport === 'websocket'
                    ? 'websocket'
                    : 'websocket (fallback: polling)'}
              </div>
            )}

            <div className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-3">
              <Label>What is supported</Label>
              <ul className="mt-1.5 space-y-1 text-[11px] leading-4 text-[var(--htk-text-secondary)]">
                <li>• Engine.IO v4 handshake (Socket.IO v3/v4) and v2/EIO 3 compatibility.</li>
                <li>• WebSocket and HTTP long-polling transports, automatic fallback and polling-to-WebSocket upgrade.</li>
                <li>• Daemon proxy routing for both transports when the daemon is connected, with captured exchange ids and View in session.</li>
                <li>• Multiple namespaces, auth payloads and custom request headers.</li>
                <li>• JSON and binary event/ACK payloads (base64 or file), including binary transcript rendering.</li>
                <li>• Optional auto-reconnect with exponential backoff and attempt/countdown status.</li>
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
                  {lastExchangeId && onOpenExchange ? (
                    <Button
                      size="xs"
                      variant="outline"
                      className="ml-auto"
                      onClick={() => onOpenExchange(lastExchangeId)}
                      title="Open this Socket.IO exchange in the Session view"
                    >
                      <ExternalLink size={11} /> View in session
                    </Button>
                  ) : null}
                </div>
                <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 font-mono text-[11px] text-[var(--htk-text-secondary)]">
                  <div>pingInterval: {handshake.pingInterval} ms</div>
                  <div>pingTimeout: {handshake.pingTimeout} ms</div>
                  <div>maxPayload: {handshake.maxPayload ?? 'unlimited'}</div>
                  <div>
                    upgrades: {handshake.upgrades.length ? handshake.upgrades.join(', ') : 'none'}
                  </div>
                  <div>
                    transport: {handshake.transport}
                    {handshake.upgraded ? ' (upgraded from polling)' : ` · requested ${handshake.requestedTransport}`}
                  </div>
                  <div>route: {socketIoRouteLabel(handshake)}</div>
                  <div>
                    reconnect: {handshake.reconnect ? `enabled · max ${handshake.reconnectMaxAttempts}` : 'disabled'}
                  </div>
                  <div>
                    exchange: {lastExchangeId ?? 'none'}
                  </div>
                  {handshake.upgradeError ? (
                    <div className="col-span-2 text-[var(--htk-warn)]">
                      upgrade error: {handshake.upgradeError}
                    </div>
                  ) : null}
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
