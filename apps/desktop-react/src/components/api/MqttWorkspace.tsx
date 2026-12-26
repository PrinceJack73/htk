import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  Plus,
  RefreshCw,
  Save,
  Send,
  Trash2,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type { MqttConnectResult, MqttEventRow } from '@shared/contract';
import {
  validateMqttBrokerUrl,
  type MqttQos,
} from '@shared/mqtt-protocol';
import type { ApiWorkspace } from '@/lib/use-api';
import type { MqttSubscriptionModel } from '@/lib/api-model';
import {
  buildMqttConnectParams,
  buildMqttPublishParams,
  buildMqttSubscribeParams,
  formatMqttEventForCopy,
  makeMqttSubscription,
  mqttEventKindLabel,
  summarizeMqttSubacks,
} from '@/lib/api/mqtt';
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
  Select,
  TextArea,
  Toggle,
  UnderlineTabs,
} from './ui';

type ConnectionStatus = 'disconnected' | 'connecting' | 'connected';
type WorkspaceTab = 'messages' | 'headers' | 'settings';
type TranscriptFilter = 'all' | 'sent' | 'received';

interface TranscriptEntry {
  id: string;
  kind: MqttEventRow['kind'] | 'system';
  timestampMs: number;
  direction?: 'in' | 'out';
  topic?: string;
  payload?: string;
  qos?: number;
  retain?: boolean;
  packetId?: number;
  text?: string;
  size?: number;
  code?: number;
  reason?: string;
  error?: string;
  sessionPresent?: boolean;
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
  if (entry.kind === 'message' || entry.kind === 'sent') return entry.payload ?? '';
  if (entry.kind === 'error') return entry.error ?? '';
  if (entry.kind === 'close') {
    return [entry.code, entry.reason].filter(Boolean).join(' ');
  }
  return entry.text ?? entry.reason ?? '';
}

function entryToRow(entry: TranscriptEntry): MqttEventRow | null {
  if (entry.kind === 'system') return null;
  return {
    connectionId: '',
    kind: entry.kind,
    timestampMs: entry.timestampMs,
    direction: entry.direction,
    topic: entry.topic,
    payload: entry.payload,
    qos: entry.qos,
    retain: entry.retain,
    packetId: entry.packetId,
    text: entry.text,
    size: entry.size,
    code: entry.code,
    reason: entry.reason,
    error: entry.error,
    sessionPresent: entry.sessionPresent,
  };
}

function entryTone(entry: TranscriptEntry): string {
  if (entry.kind === 'error') return 'var(--htk-danger)';
  if (entry.kind === 'close' || entry.kind === 'system') {
    return 'var(--htk-text-tertiary)';
  }
  if (entry.kind === 'connect') return 'var(--htk-signal)';
  if (entry.direction === 'out') return 'var(--htk-signal)';
  return 'var(--htk-info)';
}

function directionTag(entry: TranscriptEntry): string {
  if (entry.kind === 'system') return 'SYSTEM';
  if (entry.kind === 'connect') return 'CONNECTED';
  if (entry.kind === 'close') return 'CLOSE';
  if (entry.kind === 'error') return 'ERROR';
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
  const isMessage = entry.kind === 'message' || entry.kind === 'sent';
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
          {mqttEventKindLabel(entry as unknown as MqttEventRow)}
        </span>
        {entry.topic ? (
          <span className="min-w-0 truncate rounded-[3px] border border-[color-mix(in_srgb,var(--htk-signal)_30%,transparent)] px-1 font-mono text-[9px] text-[var(--htk-signal)]">
            {entry.topic}
          </span>
        ) : null}
        {isMessage && entry.qos != null ? (
          <span className="font-mono text-[9px] text-[var(--htk-text-tertiary)]">
            QoS {entry.qos}
          </span>
        ) : null}
        {entry.retain ? (
          <span className="rounded-[3px] border border-[var(--htk-hairline)] px-1 font-mono text-[9px] text-[var(--htk-text-tertiary)]">
            retain
          </span>
        ) : null}
        {entry.packetId != null && !isMessage ? (
          <span className="font-mono text-[9px] text-[var(--htk-text-tertiary)]">
            id {entry.packetId}
          </span>
        ) : null}
        {entry.size != null ? (
          <span className="htk-numeric font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            {formatBytes(entry.size)}
          </span>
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

export function MqttWorkspace({ workspace }: { workspace: ApiWorkspace }) {
  const request = workspace.selectedRequest;
  const collection = workspace.selectedCollection;

  const [tab, setTab] = useState<WorkspaceTab>('messages');
  const [status, setStatus] = useState<ConnectionStatus>('disconnected');
  const [connectionId, setConnectionId] = useState<string | null>(null);
  const [handshake, setHandshake] = useState<MqttConnectResult | null>(null);
  const [entries, setEntries] = useState<TranscriptEntry[]>([]);
  const [filter, setFilter] = useState<TranscriptFilter>('all');
  const [error, setError] = useState<string | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [subscribing, setSubscribing] = useState(false);
  const [pinging, setPinging] = useState(false);
  const [copiedEntryId, setCopiedEntryId] = useState<string | null>(null);
  const [copiedAll, setCopiedAll] = useState(false);

  const connectionIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const pendingEventsRef = useRef<MqttEventRow[]>([]);
  const entryCounterRef = useRef(0);
  const copiedTimerRef = useRef<number | null>(null);
  const disconnectFallbackRef = useRef<number | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const autoScrollRef = useRef(true);

  const appendEntry = useCallback((entry: Omit<TranscriptEntry, 'id'>) => {
    setEntries((current) => {
      const next = [
        ...current,
        { ...entry, id: `mqtt_entry_${++entryCounterRef.current}` },
      ];
      return next.length > MAX_TRANSCRIPT_ROWS
        ? next.slice(next.length - MAX_TRANSCRIPT_ROWS)
        : next;
    });
  }, []);

  const handleMqttEvent = useCallback(
    (event: MqttEventRow) => {
      appendEntry({
        kind: event.kind,
        timestampMs: event.timestampMs || Date.now(),
        direction: event.direction,
        topic: event.topic,
        payload: event.payload,
        qos: event.qos,
        retain: event.retain,
        packetId: event.packetId,
        text: event.text,
        size: event.size,
        code: event.code,
        reason: event.reason,
        error: event.error,
        sessionPresent: event.sessionPresent,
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
    if (typeof window.htk.mqtt?.onEvent !== 'function') return;
    return window.htk.mqtt.onEvent((event) => {
      const current = connectionIdRef.current;
      if (!current) {
        pendingEventsRef.current.push(event);
        if (pendingEventsRef.current.length > 100) pendingEventsRef.current.shift();
        return;
      }
      if (event.connectionId !== current) return;
      handleMqttEvent(event);
    });
  }, [handleMqttEvent]);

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
      if (id && typeof window.htk.mqtt?.close === 'function') {
        void window.htk.mqtt.close(id).catch(() => undefined);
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
  const subscriptions = request.body.mqttSubscriptions;
  const enabledSubscriptions = subscriptions.filter(
    (subscription) => subscription.enabled && subscription.topic.trim() !== '',
  );
  const urlError = validateMqttBrokerUrl(
    resolvedUrl.trim() || request.url.trim(),
  );

  const updateBody = (patch: Partial<NonNullable<typeof request>['body']>) => {
    updateRequest((current) => ({
      ...current,
      body: { ...current.body, ...patch },
    }));
  };

  const runSubscribe = async (id: string, quietFailure = false) => {
    const built = buildMqttSubscribeParams(
      request,
      id,
      workspace.resolvePreviewText,
    );
    if (!built.params) {
      if (!quietFailure) setError(built.error ?? 'Could not build subscriptions.');
      return null;
    }
    if (typeof window.htk.mqtt?.subscribe !== 'function') {
      setError('MQTT transport is unavailable in this build.');
      return null;
    }
    setSubscribing(true);
    try {
      const rows = await window.htk.mqtt.subscribe(built.params);
      if (!mountedRef.current) return rows;
      const summary = summarizeMqttSubacks(rows);
      if (summary) {
        appendEntry({
          kind: 'system',
          timestampMs: Date.now(),
          text: summary,
        });
      }
      const failed = rows.filter((row) => !row.granted);
      if (failed.length > 0) {
        setError(`Broker rejected subscription: ${failed.map((row) => row.topic).join(', ')}`);
      }
      return rows;
    } catch (err) {
      const message = describeError(err);
      setError(message);
      if (!quietFailure && mountedRef.current) {
        appendEntry({ kind: 'error', timestampMs: Date.now(), error: message });
      }
      return null;
    } finally {
      if (mountedRef.current) setSubscribing(false);
    }
  };

  const handleConnect = async () => {
    if (status !== 'disconnected') return;
    setError(null);
    const built = buildMqttConnectParams(request, workspace.resolvePreviewText);
    if (!built.params) {
      setError(built.error ?? 'Could not build the MQTT connection.');
      return;
    }
    if (typeof window.htk.mqtt?.connect !== 'function') {
      setError('MQTT transport is unavailable in this build.');
      return;
    }
    setStatus('connecting');
    appendEntry({
      kind: 'system',
      timestampMs: Date.now(),
      text: `Connecting to ${built.params.url}…`,
    });
    try {
      const result = await window.htk.mqtt.connect(built.params);
      if (!mountedRef.current) {
        void window.htk.mqtt.close(result.connectionId).catch(() => undefined);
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
      for (const event of pending) handleMqttEvent(event);
      appendEntry({
        kind: 'system',
        timestampMs: Date.now(),
        text: `Connected as ${result.clientId}${result.sessionPresent ? ' · existing session' : ''}`,
      });
      if (enabledSubscriptions.length > 0) {
        await runSubscribe(result.connectionId, true);
      }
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
      await window.htk.mqtt.close(id);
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

  const publish = async () => {
    const id = connectionIdRef.current;
    if (!id) {
      setError('Connect before publishing messages.');
      return;
    }
    if (typeof window.htk.mqtt?.publish !== 'function') {
      setError('MQTT transport is unavailable in this build.');
      return;
    }
    const built = buildMqttPublishParams(request, id, workspace.resolvePreviewText);
    if (!built.params) {
      setError(built.error ?? 'Could not build the MQTT publish.');
      return;
    }
    setPublishing(true);
    setError(null);
    try {
      await window.htk.mqtt.publish(built.params);
    } catch (err) {
      const message = describeError(err);
      setError(message);
      appendEntry({ kind: 'error', timestampMs: Date.now(), error: message });
    } finally {
      setPublishing(false);
    }
  };

  const ping = async () => {
    const id = connectionIdRef.current;
    if (!id || typeof window.htk.mqtt?.ping !== 'function') return;
    setPinging(true);
    setError(null);
    try {
      await window.htk.mqtt.ping(id);
    } catch (err) {
      const message = describeError(err);
      setError(message);
      appendEntry({ kind: 'error', timestampMs: Date.now(), error: message });
    } finally {
      setPinging(false);
    }
  };

  const updateSubscription = (
    id: string,
    patch: Partial<MqttSubscriptionModel>,
  ) => {
    updateBody({
      mqttSubscriptions: subscriptions.map((subscription) =>
        subscription.id === id ? { ...subscription, ...patch } : subscription,
      ),
    });
  };

  const addSubscription = () => {
    updateBody({
      mqttSubscriptions: [...subscriptions, makeMqttSubscription()],
    });
  };

  const deleteSubscription = (id: string) => {
    updateBody({
      mqttSubscriptions: subscriptions.filter((subscription) => subscription.id !== id),
    });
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
        return row ? formatMqttEventForCopy(row) : '';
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
        entry.kind === 'connect'
      ) {
        return true;
      }
      if (filter === 'sent') return entry.direction === 'out';
      return entry.direction === 'in';
    });
  }, [entries, filter]);

  const tabOptions = [
    {
      value: 'messages',
      label: 'Messages',
      count: entries.length || undefined,
    },
    { value: 'headers', label: 'Headers', count: request.headers.length || undefined },
    { value: 'settings', label: 'Settings' },
  ];

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-[var(--htk-canvas)]">
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-2">
        <span className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-[color-mix(in_srgb,var(--htk-signal)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-signal)_10%,transparent)] px-2 font-mono text-[11px] font-medium text-[var(--htk-signal)]">
          MQTT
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
            placeholder="mqtt://broker.example.com:1883"
            spellCheck={false}
            className="h-8 min-w-0 flex-1 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 font-mono text-[12px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)]"
            aria-label="MQTT broker URL"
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
            title="Connect MQTT broker"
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
              {handshake.scheme} · MQTT 3.1.1
            </span>
            <span className="htk-numeric font-mono text-[10px] text-[var(--htk-text-tertiary)]">
              client {handshake.clientId}
            </span>
            <span className="htk-numeric font-mono text-[10px] text-[var(--htk-text-tertiary)]">
              keepalive {handshake.keepalive}s
            </span>
            {handshake.sessionPresent ? (
              <span className="font-mono text-[10px] text-[var(--htk-info)]">
                session present
              </span>
            ) : null}
            <Button
              size="xs"
              variant="quiet"
              disabled={pinging}
              onClick={() => void ping()}
              title="Send MQTT PINGREQ and wait for PINGRESP"
            >
              {pinging ? 'Pinging…' : 'Ping'}
            </Button>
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
                <Label>Publish</Label>
                <span className="ml-auto font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  {connected ? 'ready' : 'not connected'}
                </span>
              </div>
              <Input
                value={request.body.mqttPublishTopic}
                onChange={(value) => updateBody({ mqttPublishTopic: value })}
                placeholder="topic (e.g. sensors/kitchen/temperature)"
                className="h-7"
              />
              <textarea
                value={request.body.mqttPublishPayload}
                onChange={(event) =>
                  updateBody({ mqttPublishPayload: event.target.value })
                }
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                    event.preventDefault();
                    void publish();
                  }
                }}
                rows={6}
                spellCheck={false}
                placeholder="Message payload (UTF-8 text)"
                className="htk-data mt-1.5 min-h-[112px] w-full resize-y rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2 text-[12px] leading-[1.5] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)]"
                aria-label="MQTT publish payload"
              />
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Label>QoS</Label>
                <Segmented
                  value={String(request.body.mqttPublishQos)}
                  onChange={(value) =>
                    updateBody({
                      mqttPublishQos: Number(value) as MqttQos,
                    })
                  }
                  options={[
                    { value: '0', label: '0' },
                    { value: '1', label: '1' },
                    { value: '2', label: '2' },
                  ]}
                />
                <Toggle
                  checked={request.body.mqttPublishRetain}
                  onChange={(value) => updateBody({ mqttPublishRetain: value })}
                  label="Retain"
                />
              </div>
              <div className="mt-2 flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant="signal"
                  disabled={!connected || publishing}
                  onClick={() => void publish()}
                  title={connected ? 'Publish message' : 'Connect first to publish'}
                >
                  <Send size={12} /> {publishing ? 'Publishing…' : 'Publish'}
                </Button>
                <span className="ml-auto font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  {connected ? '⌘↵ publish' : 'not connected'}
                </span>
              </div>
            </div>

            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-1.5">
                <Label>Subscriptions</Label>
                <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  {enabledSubscriptions.length}/{subscriptions.length}
                </span>
                <div className="ml-auto flex items-center gap-1">
                  <Button
                    size="xs"
                    variant="signal"
                    disabled={!connected || subscribing || enabledSubscriptions.length === 0}
                    onClick={() => {
                      const id = connectionIdRef.current;
                      if (id) void runSubscribe(id);
                    }}
                    title="Subscribe to all enabled topics"
                  >
                    <RefreshCw size={10} /> {subscribing ? 'Subscribing…' : 'Subscribe'}
                  </Button>
                  <IconButton label="Add subscription topic" onClick={addSubscription}>
                    <Plus size={12} />
                  </IconButton>
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-auto">
                {subscriptions.length === 0 ? (
                  <div className="px-3 py-4 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
                    No subscriptions yet. Add a topic filter (wildcards + and # are
                    supported) and connect; enabled subscriptions are sent automatically.
                  </div>
                ) : (
                  subscriptions.map((subscription) => (
                    <div
                      key={subscription.id}
                      className="flex items-center gap-1.5 border-b border-[var(--htk-hairline)] px-3 py-1.5"
                    >
                      <Toggle
                        checked={subscription.enabled}
                        onChange={(value) =>
                          updateSubscription(subscription.id, { enabled: value })
                        }
                      />
                      <Input
                        value={subscription.topic}
                        onChange={(value) =>
                          updateSubscription(subscription.id, { topic: value })
                        }
                        placeholder="topic/filter/#"
                        className="h-7 min-w-0 flex-1"
                      />
                      <Select
                        value={String(subscription.qos)}
                        onChange={(value) =>
                          updateSubscription(subscription.id, {
                            qos: Number(value) as MqttQos,
                          })
                        }
                        options={[
                          { value: '0', label: 'QoS 0' },
                          { value: '1', label: 'QoS 1' },
                          { value: '2', label: 'QoS 2' },
                        ]}
                        className="h-7 w-[84px] shrink-0"
                      />
                      <IconButton
                        label="Delete subscription"
                        danger
                        onClick={() => deleteSubscription(subscription.id)}
                      >
                        <Trash2 size={11} />
                      </IconButton>
                    </div>
                  ))
                )}
              </div>
              <div className="shrink-0 border-t border-[var(--htk-hairline)] px-3 py-2 text-[10px] leading-4 text-[var(--htk-text-tertiary)]">
                Enabled subscriptions are applied automatically after connect; use
                Subscribe to re-apply edits on the existing connection.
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
                    No MQTT activity yet
                  </div>
                  <div className="max-w-[320px] text-[12px] leading-[1.45] text-[var(--htk-text-tertiary)]">
                    Connect to a broker, subscribe to topics and publish messages.
                    Control packets, acknowledgements and received messages appear here.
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
            Headers are only sent to ws:// and wss:// brokers during the HTTP upgrade
            request (with the mqtt WebSocket subprotocol). mqtt:// and mqtts:// connect
            directly over TCP/TLS.
          </div>
          <KeyValueEditor
            key={`mqtt-headers-${request.id}`}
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
                <Label>Client ID</Label>
                <div className="mt-1.5">
                  <Input
                    value={request.body.mqttClientId}
                    onChange={(value) => updateBody({ mqttClientId: value })}
                    placeholder="auto-generated when blank"
                    className="h-8"
                  />
                </div>
                <div className="mt-1 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
                  Required when clean session is disabled. Variables like {'{{clientId}}'}
                  {" "}are resolved.
                </div>
              </div>
              <div>
                <Label>Keepalive (seconds)</Label>
                <div className="mt-1.5">
                  <Input
                    mono
                    type="number"
                    value={String(request.body.mqttKeepalive)}
                    onChange={(value) => {
                      const parsed = Number.parseInt(value.trim(), 10);
                      if (!Number.isFinite(parsed)) return;
                      updateBody({
                        mqttKeepalive: Math.min(65535, Math.max(0, parsed)),
                      });
                    }}
                    className="h-8"
                  />
                </div>
                <div className="mt-1 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
                  0 disables automatic PINGREQ packets.
                </div>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div>
                <Label>Username</Label>
                <div className="mt-1.5">
                  <Input
                    value={request.body.mqttUsername}
                    onChange={(value) => updateBody({ mqttUsername: value })}
                    placeholder="optional"
                    className="h-8"
                  />
                </div>
              </div>
              <div>
                <Label>Password</Label>
                <div className="mt-1.5">
                  <Input
                    type="password"
                    value={request.body.mqttPassword}
                    onChange={(value) => updateBody({ mqttPassword: value })}
                    placeholder="optional"
                    className="h-8"
                  />
                </div>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div>
                <Label>Session</Label>
                <div className="mt-2.5">
                  <Toggle
                    checked={request.body.mqttCleanSession}
                    onChange={(value) => updateBody({ mqttCleanSession: value })}
                    label="Clean session"
                  />
                </div>
                <div className="mt-1 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
                  When disabled, provide a stable client ID to reuse broker state.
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
                    label="Verify TLS certificates for mqtts:// and wss://"
                  />
                </div>
              </div>
            </div>

            <div>
              <Label>Connect / acknowledgement timeout (ms)</Label>
              <div className="mt-1.5 max-w-[240px]">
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
                Applies to the transport connect, CONNACK, SUBACK, PUBACK/PUBREC/PUBCOMP
                and manual PINGRESP waits.
              </div>
            </div>

            {urlError ? (
              <Notice tone="warn">{urlError}</Notice>
            ) : (
              <div className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-2 font-mono text-[11px] text-[var(--htk-text-tertiary)]">
                Broker: {resolvedUrl ? resolvedUrl.trim() : request.url || '(empty)'} · MQTT
                3.1.1 · packets up to 8 MiB
              </div>
            )}

            <div className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-3">
              <Label>What is supported</Label>
              <ul className="mt-1.5 space-y-1 text-[11px] leading-4 text-[var(--htk-text-secondary)]">
                <li>• mqtt:// and mqtts:// over TCP/TLS, plus ws:// and wss:// with the mqtt subprotocol.</li>
                <li>• MQTT 3.1.1 CONNECT/CONNACK with clean session, credentials and keepalive.</li>
                <li>• SUBSCRIBE/SUBACK for multiple topic filters and QoS 0/1/2.</li>
                <li>• PUBLISH with QoS 0/1/2 flows (PUBACK, PUBREC/PUBREL/PUBCOMP) and retain.</li>
                <li>• PINGREQ/PINGRESP, DISCONNECT and automatic keepalive pings.</li>
                <li>• Packet size limits (8 MiB) are enforced for outbound and inbound packets.</li>
              </ul>
            </div>

            {handshake ? (
              <div className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Label>Last connection</Label>
                  <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                    {handshake.scheme} · client {handshake.clientId}
                  </span>
                </div>
                <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 font-mono text-[11px] text-[var(--htk-text-secondary)]">
                  <div>keepalive: {handshake.keepalive}s</div>
                  <div>sessionPresent: {String(handshake.sessionPresent)}</div>
                  <div className="col-span-2 break-all">url: {handshake.url}</div>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
