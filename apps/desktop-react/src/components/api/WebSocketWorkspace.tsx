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
  WebSocketConnectResult,
  WebSocketEventRow,
} from '@shared/contract';
import type { ApiWorkspace } from '@/lib/use-api';
import {
  type WebSocketMessageKind,
  type WebSocketMessageModel,
} from '@/lib/api-model';
import {
  buildWebSocketConnectParams,
  formatWebSocketEventForCopy,
  makeWebSocketMessage,
  webSocketEventKindLabel,
  webSocketMessageSummary,
  webSocketRouteLabel,
} from '@/lib/api/websocket';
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

type ConnectionStatus = 'disconnected' | 'connecting' | 'connected';
type WorkspaceTab = 'messages' | 'headers' | 'connection';
type TranscriptFilter = 'all' | 'sent' | 'received';

interface TranscriptEntry {
  id: string;
  kind: WebSocketEventRow['kind'] | 'system';
  timestampMs: number;
  direction?: 'in' | 'out';
  opcode?: number;
  text?: string;
  payloadBase64?: string;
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
  if (entry.text != null) return entry.text;
  if (entry.payloadBase64 != null) return entry.payloadBase64;
  if (entry.kind === 'error') return entry.error ?? '';
  if (entry.kind === 'close') {
    return [entry.code, entry.reason].filter(Boolean).join(' ');
  }
  return '';
}

function entryToEvent(entry: TranscriptEntry): WebSocketEventRow | null {
  if (entry.kind === 'system') return null;
  return {
    connectionId: '',
    kind: entry.kind,
    timestampMs: entry.timestampMs,
    direction: entry.direction,
    opcode: entry.opcode,
    text: entry.text,
    payloadBase64: entry.payloadBase64,
    size: entry.size,
    code: entry.code,
    reason: entry.reason,
    error: entry.error,
  };
}

function transcriptDirectionTone(entry: TranscriptEntry): string {
  if (entry.kind === 'error') return 'var(--htk-danger)';
  if (entry.kind === 'system' || entry.kind === 'close') return 'var(--htk-text-tertiary)';
  if (entry.direction === 'out') return 'var(--htk-signal)';
  return 'var(--htk-info)';
}

function directionTag(entry: TranscriptEntry): string {
  if (entry.kind === 'system') return 'SYSTEM';
  if (entry.kind === 'close') return 'CLOSE';
  if (entry.kind === 'error') return 'ERROR';
  if (entry.kind === 'control') {
    return entry.direction === 'out' ? 'SENT' : 'RECEIVED';
  }
  return entry.direction === 'out' ? 'SENT' : 'RECEIVED';
}

function TranscriptRow({
  entry,
  onCopy,
  copied,
}: {
  entry: TranscriptEntry;
  onCopy: (entry: TranscriptEntry) => void;
  copied: boolean;
}) {
  const tone = transcriptDirectionTone(entry);
  if (entry.kind === 'system') {
    return (
      <div className="flex items-center gap-2 border-b border-[var(--htk-hairline)] px-3 py-1 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
        <span className="h-1 w-1 shrink-0 rounded-full bg-[var(--htk-text-tertiary)]" />
        <span className="min-w-0 flex-1 break-words">{entry.text}</span>
        <span className="htk-numeric shrink-0">{formatTime(entry.timestampMs)}</span>
      </div>
    );
  }
  const payload =
    entry.kind === 'close'
      ? `Closed${entry.code ? ` (${entry.code})` : ''}${entry.reason ? `: ${entry.reason}` : ''}`
      : entry.kind === 'error'
        ? entry.error || 'WebSocket error'
        : entry.text != null
          ? entry.text
          : entry.payloadBase64 ?? '';
  const display =
    payload.length > MAX_DISPLAY_PAYLOAD
      ? `${payload.slice(0, MAX_DISPLAY_PAYLOAD)}\n… truncated for display (${payload.length} chars)`
      : payload;
  const kindLabel = webSocketEventKindLabel(entry);
  const isBinaryLike = entry.opcode === 2 || (entry.opcode ?? 0) >= 8;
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
          {entry.kind === 'close' || entry.kind === 'error' ? (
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
          {kindLabel}
        </span>
        {entry.size != null ? (
          <span className="htk-numeric font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            {formatBytes(entry.size)}
          </span>
        ) : null}
        <span className="htk-numeric ml-auto font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          {formatTime(entry.timestampMs)}
        </span>
        <IconButton
          label={copied ? 'Copied' : 'Copy message'}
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
            entry.kind === 'error' ? 'text-[var(--htk-danger)]' : 'text-[var(--htk-text-primary)]',
            isBinaryLike && 'font-mono text-[var(--htk-text-secondary)]',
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

function emptyComposerDraft(request: {
  body: { text: string; base64: string };
}): { kind: WebSocketMessageKind; text: string; base64: string } {
  const hasBinary = request.body.base64.trim() !== '' && request.body.text === '';
  return {
    kind: hasBinary ? 'binary' : 'text',
    text: request.body.text,
    base64: request.body.base64,
  };
}

export function WebSocketWorkspace({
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

  const initialDraft = useMemo(
    () =>
      request
        ? emptyComposerDraft(request)
        : { kind: 'text' as WebSocketMessageKind, text: '', base64: '' },
    // Initial draft is read once per request mount; the component is keyed by
    // request id in ApiPage so switching requests remounts it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const [tab, setTab] = useState<WorkspaceTab>('messages');
  const [composerKind, setComposerKind] = useState<WebSocketMessageKind>(initialDraft.kind);
  const [composerText, setComposerTextState] = useState(initialDraft.text);
  const [composerBase64, setComposerBase64State] = useState(initialDraft.base64);
  const [status, setStatus] = useState<ConnectionStatus>('disconnected');
  const [connectionId, setConnectionId] = useState<string | null>(null);
  const [subprotocol, setSubprotocol] = useState('');
  const [handshake, setHandshake] = useState<WebSocketConnectResult | null>(null);
  const [entries, setEntries] = useState<TranscriptEntry[]>([]);
  const [filter, setFilter] = useState<TranscriptFilter>('all');
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [copiedEntryId, setCopiedEntryId] = useState<string | null>(null);
  const [copiedAll, setCopiedAll] = useState(false);

  const connectionIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const pendingEventsRef = useRef<WebSocketEventRow[]>([]);
  const entryCounterRef = useRef(0);
  const copiedTimerRef = useRef<number | null>(null);
  const disconnectFallbackRef = useRef<number | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const autoScrollRef = useRef(true);

  const appendEntry = useCallback(
    (entry: Omit<TranscriptEntry, 'id'>) => {
      setEntries((current) => {
        const next = [
          ...current,
          { ...entry, id: `ws_entry_${++entryCounterRef.current}` },
        ];
        return next.length > MAX_TRANSCRIPT_ROWS
          ? next.slice(next.length - MAX_TRANSCRIPT_ROWS)
          : next;
      });
    },
    [],
  );

  const handleSocketEvent = useCallback(
    (event: WebSocketEventRow) => {
      appendEntry({
        kind: event.kind,
        timestampMs: event.timestampMs || Date.now(),
        direction: event.direction,
        opcode: event.opcode,
        text: event.text,
        payloadBase64: event.payloadBase64,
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
          setSubprotocol('');
        }
      }
    },
    [appendEntry],
  );

  useEffect(() => {
    if (typeof window.htk.websocket?.onEvent !== 'function') return;
    return window.htk.websocket.onEvent((event) => {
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
      if (id && typeof window.htk.websocket?.close === 'function') {
        void window.htk.websocket.close(id).catch(() => undefined);
      }
    },
    [],
  );

  useEffect(() => {
    if (!autoScrollRef.current) return;
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [entries.length]);

  const updateRequest = (updater: (current: NonNullable<typeof request>) => NonNullable<typeof request>) => {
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
  const composerPayload = composerKind === 'text' ? composerText : composerBase64;
  const savedMessages = request.body.websocketMessages;
  const daemonProxy =
    daemon?.phase === 'connected' && daemon.status?.proxyPort
      ? `${daemon.status.proxyHost || '127.0.0.1'}:${daemon.status.proxyPort}`
      : null;
  const lastExchangeId = handshake?.exchangeId ?? null;

  const setComposerText = (value: string) => {
    setComposerTextState(value);
    updateRequest((current) => ({
      ...current,
      body: { ...current.body, text: value },
    }));
  };
  const setComposerBase64 = (value: string) => {
    setComposerBase64State(value);
    updateRequest((current) => ({
      ...current,
      body: { ...current.body, base64: value },
    }));
  };
  const setSubprotocols = (value: string) => {
    updateRequest((current) => ({
      ...current,
      body: { ...current.body, websocketSubprotocols: value },
    }));
  };
  const updateSavedMessages = (messages: WebSocketMessageModel[]) => {
    updateRequest((current) => ({
      ...current,
      body: { ...current.body, websocketMessages: messages },
    }));
  };

  const handleConnect = async () => {
    if (status !== 'disconnected') return;
    setError(null);
    const built = buildWebSocketConnectParams(request, workspace.resolvePreviewText);
    if (!built.params) {
      setError(built.error ?? 'Could not build the WebSocket connection.');
      return;
    }
    if (typeof window.htk.websocket?.connect !== 'function') {
      setError('WebSocket transport is unavailable in this build.');
      return;
    }
    setStatus('connecting');
    appendEntry({
      kind: 'system',
      timestampMs: Date.now(),
      text: `Connecting to ${built.params.url}…`,
    });
    try {
      const result = await window.htk.websocket.connect(built.params);
      if (!mountedRef.current) {
        void window.htk.websocket.close(result.connectionId).catch(() => undefined);
        return;
      }
      connectionIdRef.current = result.connectionId;
      setConnectionId(result.connectionId);
      setSubprotocol(result.subprotocol);
      setHandshake(result);
      setStatus('connected');
      const routeText =
        result.route === 'proxy'
          ? ` · via ${webSocketRouteLabel(result)}`
          : ` · direct connection${result.fallbackReason ? ` (${result.fallbackReason})` : ''}`;
      appendEntry({
        kind: 'system',
        timestampMs: Date.now(),
        text: `Connected (HTTP ${result.status})${result.subprotocol ? ` · subprotocol ${result.subprotocol}` : ''}${routeText}`,
      });
      const pending = pendingEventsRef.current.filter(
        (event) => event.connectionId === result.connectionId,
      );
      pendingEventsRef.current = [];
      for (const event of pending) handleSocketEvent(event);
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
      await window.htk.websocket.close(id);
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
      setSubprotocol('');
      appendEntry({
        kind: 'close',
        timestampMs: Date.now(),
        code: 1000,
        reason: 'Client closed',
      });
    }, 400);
  };

  const sendPayload = async (kind: WebSocketMessageKind, rawPayload: string) => {
    const id = connectionIdRef.current;
    if (!id) {
      setError('Connect before sending messages.');
      return;
    }
    if (typeof window.htk.websocket?.send !== 'function') {
      setError('WebSocket transport is unavailable in this build.');
      return;
    }
    let payload = rawPayload;
    if (kind === 'binary') {
      const compact = payload.replace(/\s+/g, '');
      const decoded = decodeBase64Payload(compact);
      if (decoded.error || decoded.bytes === null) {
        setError(decoded.error ?? 'Binary payload is not valid base64.');
        return;
      }
      payload = compact;
    }
    setSending(true);
    setError(null);
    try {
      await window.htk.websocket.send({ connectionId: id, kind, payload });
    } catch (err) {
      const message = describeError(err);
      setError(message);
      appendEntry({ kind: 'error', timestampMs: Date.now(), error: message });
    } finally {
      setSending(false);
    }
  };

  const sendComposer = () => {
    void sendPayload(composerKind, composerKind === 'text' ? composerText : composerBase64);
  };

  const saveCurrentPreset = () => {
    if (composerKind === 'binary') {
      const compact = composerBase64.replace(/\s+/g, '');
      const decoded = decodeBase64Payload(compact);
      if (decoded.error || decoded.bytes === null) {
        setError(decoded.error ?? 'Binary payload is not valid base64.');
        return;
      }
      const message = makeWebSocketMessage(
        `Binary message ${savedMessages.length + 1}`,
        'binary',
        compact,
      );
      updateSavedMessages([...savedMessages, message]);
      return;
    }
    const firstLine = composerText.trim().split('\n')[0]?.trim() ?? '';
    const name =
      firstLine.length > 32
        ? `${firstLine.slice(0, 32)}…`
        : firstLine || `Message ${savedMessages.length + 1}`;
    const message = makeWebSocketMessage(name, 'text', composerText);
    updateSavedMessages([...savedMessages, message]);
  };

  const loadPreset = (message: WebSocketMessageModel) => {
    setComposerKind(message.kind);
    if (message.kind === 'binary') setComposerBase64(message.payload);
    else setComposerText(message.payload);
  };

  const deletePreset = (id: string) => {
    updateSavedMessages(savedMessages.filter((message) => message.id !== id));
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
        const event = entryToEvent(entry);
        return event ? formatWebSocketEventForCopy(event) : '';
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
      if (entry.kind === 'system' || entry.kind === 'close' || entry.kind === 'error') {
        return true;
      }
      if (filter === 'sent') return entry.direction === 'out';
      return entry.direction === 'in';
    });
  }, [entries, filter]);

  const tabOptions = [
    { value: 'messages', label: 'Messages', count: savedMessages.length || undefined },
    {
      value: 'headers',
      label: 'Headers',
      count: request.headers.length || undefined,
    },
    { value: 'connection', label: 'Connection' },
  ];

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-[var(--htk-canvas)]">
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-2">
        <span className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-[color-mix(in_srgb,var(--htk-info)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-info)_10%,transparent)] px-2 font-mono text-[11px] font-medium text-[var(--htk-info)]">
          WS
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
            placeholder="wss://api.example.com/socket"
            spellCheck={false}
            className="h-8 min-w-0 flex-1 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 font-mono text-[12px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)]"
            aria-label="WebSocket URL"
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
            title="Connect WebSocket"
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
          {status === 'connected'
            ? 'connected'
            : status === 'connecting'
              ? 'connecting'
              : 'disconnected'}
        </span>
        {connected && subprotocol ? (
          <span className="font-mono text-[10px] text-[var(--htk-info)]">
            subprotocol: {subprotocol}
          </span>
        ) : null}
        {handshake ? (
          <span className="htk-numeric font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            HTTP {handshake.status}
            {handshake.responseHeaders.length
              ? ` · ${handshake.responseHeaders.length} response headers`
              : ''}
          </span>
        ) : null}
        {connected && connectionId ? (
          <span className="htk-numeric font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            id {connectionId.slice(0, 8)}
          </span>
        ) : null}
        {handshake ? (
          <span
            className="font-mono text-[10px] text-[var(--htk-text-tertiary)]"
            title={
              handshake.route === 'proxy'
                ? `Routed through ${webSocketRouteLabel(handshake)}`
                : handshake.fallbackReason ?? 'Direct connection without daemon capture'
            }
          >
            {handshake.route === 'proxy'
              ? `proxy ${handshake.proxyHost}:${handshake.proxyPort}`
              : 'direct'}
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
                <Label>Compose message</Label>
                <Segmented
                  value={composerKind}
                  onChange={(value) => setComposerKind(value as WebSocketMessageKind)}
                  options={[
                    { value: 'text', label: 'Text' },
                    { value: 'binary', label: 'Binary (base64)' },
                  ]}
                  className="ml-auto"
                />
              </div>
              <textarea
                value={composerKind === 'text' ? composerText : composerBase64}
                onChange={(event) => {
                  if (composerKind === 'text') setComposerText(event.target.value);
                  else setComposerBase64(event.target.value);
                }}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                    event.preventDefault();
                    sendComposer();
                  }
                }}
                rows={7}
                spellCheck={false}
                placeholder={
                  composerKind === 'text'
                    ? 'Message payload (UTF-8 text)'
                    : 'Base64 payload (e.g. AQIDBA==)'
                }
                className="htk-data min-h-[128px] w-full resize-y rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2 text-[12px] leading-[1.5] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)]"
                aria-label="WebSocket message payload"
              />
              <div className="mt-2 flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant="signal"
                  disabled={!connected || sending}
                  onClick={sendComposer}
                  title={connected ? 'Send message' : 'Connect first to send'}
                >
                  <Send size={12} /> {sending ? 'Sending…' : 'Send'}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={saveCurrentPreset}
                  title="Save this draft as a reusable message"
                >
                  <Plus size={12} /> Save message
                </Button>
                <span className="ml-auto font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  {connected ? '⌘↵ send' : 'not connected'}
                </span>
              </div>
              {composerKind === 'binary' ? (
                <div className="mt-1.5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  {composerBase64.replace(/\s+/g, '').length
                    ? `${Math.floor((composerBase64.replace(/\s+/g, '').length * 3) / 4)} B approx.`
                    : 'Base64 encoded bytes'}
                </div>
              ) : null}
            </div>

            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-1.5">
                <Label>Saved messages</Label>
                <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  {savedMessages.length}
                </span>
              </div>
              <div className="min-h-0 flex-1 overflow-auto">
                {savedMessages.length === 0 ? (
                  <div className="px-3 py-4 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
                    No saved messages yet. Save the current draft to reuse it later; saved
                    messages persist with the request.
                  </div>
                ) : (
                  savedMessages.map((message) => (
                    <div
                      key={message.id}
                      className="group flex items-center gap-2 border-b border-[var(--htk-hairline)] px-3 py-1.5"
                    >
                      <span className="inline-flex h-4 w-[38px] shrink-0 items-center justify-center rounded-[3px] border border-[var(--htk-hairline)] font-mono text-[8px] font-medium uppercase text-[var(--htk-text-tertiary)]">
                        {message.kind === 'binary' ? 'BIN' : 'TXT'}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[11px] font-medium text-[var(--htk-text-primary)]">
                          {message.name}
                        </div>
                        <div className="truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                          {webSocketMessageSummary(message)}
                        </div>
                      </div>
                      <span className="flex shrink-0 items-center opacity-0 transition-opacity group-hover:opacity-100">
                        <IconButton
                          label="Load into composer"
                          onClick={() => loadPreset(message)}
                        >
                          <Play size={11} />
                        </IconButton>
                        <IconButton
                          label="Send saved message"
                          disabled={!connected || sending}
                          onClick={() => void sendPayload(message.kind, message.payload)}
                        >
                          <Send size={11} />
                        </IconButton>
                        <IconButton
                          label="Delete saved message"
                          danger
                          onClick={() => deletePreset(message.id)}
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
                    No WebSocket messages yet
                  </div>
                  <div className="max-w-[300px] text-[12px] leading-[1.45] text-[var(--htk-text-tertiary)]">
                    Enter a ws:// or wss:// URL and connect. Sent and received messages appear
                    here with their direction and timestamp.
                  </div>
                </div>
              ) : visibleEntries.length === 0 ? (
                <div className="p-6 text-center text-[12px] text-[var(--htk-text-tertiary)]">
                  No messages match this filter.
                </div>
              ) : (
                visibleEntries.map((entry) => (
                  <TranscriptRow
                    key={entry.id}
                    entry={entry}
                    copied={copiedEntryId === entry.id}
                    onCopy={(row) => void copyEntry(row)}
                  />
                ))
              )}
            </div>
          </div>
        </div>
      ) : tab === 'headers' ? (
        <div className="min-h-0 flex-1 overflow-auto">
          <div className="border-b border-[var(--htk-hairline)] px-3 py-2 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
            Headers are added to the WebSocket upgrade request. Handshake headers
            (Upgrade, Connection, Sec-WebSocket-Key/Version/Protocol) are managed by the
            client; manually supplied values for those are ignored.
          </div>
          <KeyValueEditor
            key={`ws-headers-${request.id}`}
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
                  ? `WebSocket upgrades connect through the daemon proxy at ${daemonProxy}, so they are captured in sessions and matched by proxy rules and WebSocket mocks. wss:// connections trust the daemon CA while TLS verification is enabled.`
                  : 'The daemon is not connected. Connections fall back to a direct socket and are not captured or matched by proxy rules and mocks.'}
              </div>
              {handshake ? (
                <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-[var(--htk-text-secondary)]">
                  <span>
                    Last route: {webSocketRouteLabel(handshake)}
                    {lastExchangeId ? ` · exchange ${lastExchangeId}` : ''}
                  </span>
                  {lastExchangeId && onOpenExchange ? (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => onOpenExchange(lastExchangeId)}
                      title="Open this WebSocket exchange in the Session view"
                    >
                      <ExternalLink size={11} /> View in session
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
            <div>
              <Label>Subprotocols</Label>
              <div className="mt-1.5">
                <TextArea
                  value={request.body.websocketSubprotocols}
                  onChange={setSubprotocols}
                  rows={2}
                  placeholder="chat, json"
                />
              </div>
              <div className="mt-1 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
                Comma or newline separated Sec-WebSocket-Protocol offers. The server's
                selected protocol is shown once connected.
              </div>
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <Label>Handshake timeout (ms)</Label>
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
                  Applies to the HTTP upgrade handshake.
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
                    label="Verify TLS certificates for wss:// connections"
                  />
                </div>
              </div>
            </div>

            <div className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-3">
              <Label>What is supported</Label>
              <ul className="mt-1.5 space-y-1 text-[11px] leading-4 text-[var(--htk-text-secondary)]">
                <li>• Connect and disconnect from this workspace (ws:// and wss://) through the daemon proxy when available, with a labelled direct fallback when it is not.</li>
                <li>• Captured handshake exchanges and WebSocket frames appear in the Session view and respect proxy rules and mocks.</li>
                <li>• Custom handshake headers and Sec-WebSocket-Protocol negotiation.</li>
                <li>• Send UTF-8 text or base64-encoded binary messages.</li>
                <li>• Receive text/binary messages plus ping, pong and close control frames.</li>
                <li>• Saved message presets and draft payloads persist in the collection model.</li>
              </ul>
            </div>

            {handshake ? (
              <div className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Label>Last handshake</Label>
                  <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                    HTTP {handshake.status}
                    {handshake.subprotocol ? ` · ${handshake.subprotocol}` : ''}
                    {` · ${webSocketRouteLabel(handshake)}`}
                  </span>
                  {lastExchangeId && onOpenExchange ? (
                    <Button
                      size="xs"
                      variant="outline"
                      className="ml-auto"
                      onClick={() => onOpenExchange(lastExchangeId)}
                      title="Open this WebSocket exchange in the Session view"
                    >
                      <ExternalLink size={11} /> View in session
                    </Button>
                  ) : null}
                </div>
                {lastExchangeId ? (
                  <div className="mt-1 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                    exchange {lastExchangeId}
                  </div>
                ) : null}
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
