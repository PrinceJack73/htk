import { useCallback, useEffect, useRef, useState } from 'react';
import { Play, Square, Trash2 } from 'lucide-react';
import type { WebSocketEventRow } from '@shared/contract';
import type { ApiWorkspace } from '@/lib/use-api';
import {
  buildGraphqlSubscriptionParams,
  formatGraphqlWsPayload,
  graphqlWsCompleteMessage,
  graphqlWsConnectionInitMessage,
  graphqlWsPongMessage,
  graphqlWsSubscribeMessage,
  interpretGraphqlWsMessage,
  resolveGraphqlWsProtocol,
  type GraphqlWsProtocol,
} from '@/lib/api/graphql-subscription';
import { cn } from '@/lib/utils';
import { Button, Label } from './ui';

type SubscriptionStatus = 'idle' | 'connecting' | 'subscribed';

interface SubscriptionEvent {
  id: number;
  kind: 'system' | 'data' | 'error';
  text: string;
  timestampMs: number;
}

const SUBSCRIPTION_ID = 'htk-subscription-1';

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.replace(/^Error invoking remote method '[^']+': /, '');
  }
  return String(error);
}

function formatTime(timestampMs: number): string {
  const date = new Date(timestampMs);
  return date.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function GraphqlSubscriptionPanel({
  workspace,
}: {
  workspace: ApiWorkspace;
}) {
  const request = workspace.selectedRequest;
  const [status, setStatus] = useState<SubscriptionStatus>('idle');
  const [events, setEvents] = useState<SubscriptionEvent[]>([]);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const connectionIdRef = useRef<string | null>(null);
  const protocolRef = useRef<GraphqlWsProtocol>('graphql-transport-ws');
  const payloadRef = useRef<Record<string, unknown> | null>(null);
  const subscribedRef = useRef(false);
  const pendingEventsRef = useRef<WebSocketEventRow[]>([]);
  const eventCounterRef = useRef(0);

  const appendEvent = useCallback(
    (kind: SubscriptionEvent['kind'], text: string) => {
      setEvents((current) => [
        ...current.slice(-199),
        {
          id: ++eventCounterRef.current,
          kind,
          text,
          timestampMs: Date.now(),
        },
      ]);
    },
    [],
  );

  const sendFrame = useCallback(
    async (payload: string) => {
      const connectionId = connectionIdRef.current;
      if (!connectionId) return;
      if (typeof window.htk.websocket?.send !== 'function') return;
      try {
        await window.htk.websocket.send({
          connectionId,
          kind: 'text',
          payload,
        });
      } catch (err) {
        appendEvent('error', describeError(err));
      }
    },
    [appendEvent],
  );

  const closeConnection = useCallback(
    async (sendStop: boolean) => {
      const connectionId = connectionIdRef.current;
      const protocol = protocolRef.current;
      connectionIdRef.current = null;
      const wasSubscribed = subscribedRef.current;
      subscribedRef.current = false;
      payloadRef.current = null;
      if (!connectionId) return;
      if (sendStop && wasSubscribed && typeof window.htk.websocket?.send === 'function') {
        try {
          await window.htk.websocket.send({
            connectionId,
            kind: 'text',
            payload: graphqlWsCompleteMessage(protocol, SUBSCRIPTION_ID),
          });
        } catch {
          // The socket may already be closing.
        }
      }
      if (typeof window.htk.websocket?.close === 'function') {
        try {
          await window.htk.websocket.close(connectionId);
        } catch {
          // Ignore close errors; the connection is already gone.
        }
      }
    },
    [],
  );

  const handleSocketEvent = useCallback(
    (event: WebSocketEventRow) => {
      if (!mountedRef.current) return;
      if (event.direction === 'out') return;
      if (event.kind === 'close') {
        connectionIdRef.current = null;
        subscribedRef.current = false;
        payloadRef.current = null;
        setStatus('idle');
        appendEvent(
          'system',
          `Connection closed${event.code ? ` (${event.code})` : ''}${event.reason ? `: ${event.reason}` : ''}`,
        );
        return;
      }
      if (event.kind === 'error') {
        appendEvent('error', event.error || 'WebSocket error');
        return;
      }
      if (event.text == null) return;
      const action = interpretGraphqlWsMessage(event.text);
      if (action.kind === 'ack') {
        const payload = payloadRef.current;
        if (!payload || subscribedRef.current) return;
        subscribedRef.current = true;
        setStatus('subscribed');
        appendEvent(
          'system',
          `Subscribed (${protocolRef.current})`,
        );
        void sendFrame(
          graphqlWsSubscribeMessage(
            protocolRef.current,
            SUBSCRIPTION_ID,
            payload,
          ),
        );
        return;
      }
      if (action.kind === 'ping') {
        void sendFrame(graphqlWsPongMessage());
        return;
      }
      if (action.kind === 'next' && action.id === SUBSCRIPTION_ID) {
        appendEvent('data', formatGraphqlWsPayload(action.payload));
        return;
      }
      if (action.kind === 'error' && action.id === SUBSCRIPTION_ID) {
        appendEvent('error', formatGraphqlWsPayload(action.payload));
        setStatus('idle');
        void closeConnection(false);
        return;
      }
      if (action.kind === 'complete' && action.id === SUBSCRIPTION_ID) {
        appendEvent('system', 'Subscription completed');
        setStatus('idle');
        void closeConnection(false);
        return;
      }
      if (action.kind === 'connection_error') {
        appendEvent(
          'error',
          formatGraphqlWsPayload(action.payload),
        );
        setStatus('idle');
        void closeConnection(false);
      }
    },
    [appendEvent, closeConnection, sendFrame],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      subscribedRef.current = false;
      payloadRef.current = null;
    };
  }, []);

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

  useEffect(
    () => () => {
      const connectionId = connectionIdRef.current;
      connectionIdRef.current = null;
      if (connectionId && typeof window.htk.websocket?.close === 'function') {
        void window.htk.websocket.close(connectionId).catch(() => undefined);
      }
    },
    [],
  );

  if (!request) return null;

  const start = async () => {
    if (status !== 'idle') return;
    setError(null);
    const built = buildGraphqlSubscriptionParams(
      request,
      workspace.resolvePreviewText,
      workspace.selectedCollection?.auth ?? null,
    );
    if (!built.params || !built.payload) {
      setError(built.error ?? 'Could not build the GraphQL subscription.');
      return;
    }
    if (typeof window.htk.websocket?.connect !== 'function') {
      setError('WebSocket transport is unavailable in this build.');
      return;
    }
    setStatus('connecting');
    payloadRef.current = built.payload;
    subscribedRef.current = false;
    appendEvent(
      'system',
      `Connecting to ${built.params.url}${built.operationName ? ` · ${built.operationName}` : ''}…`,
    );
    try {
      const result = await window.htk.websocket.connect(built.params);
      if (!mountedRef.current) {
        void window.htk.websocket.close(result.connectionId).catch(() => undefined);
        return;
      }
      const protocol = resolveGraphqlWsProtocol(result.subprotocol);
      if (!protocol) {
        void window.htk.websocket.close(result.connectionId).catch(() => undefined);
        setStatus('idle');
        const message = `Server selected unsupported subprotocol "${result.subprotocol}". Expected graphql-transport-ws or graphql-ws.`;
        setError(message);
        appendEvent('error', message);
        return;
      }
      protocolRef.current = protocol;
      connectionIdRef.current = result.connectionId;
      void sendFrame(graphqlWsConnectionInitMessage(built.params.headers));
      const pending = pendingEventsRef.current.filter(
        (event) => event.connectionId === result.connectionId,
      );
      pendingEventsRef.current = [];
      for (const event of pending) handleSocketEvent(event);
    } catch (err) {
      const message = describeError(err);
      connectionIdRef.current = null;
      payloadRef.current = null;
      setStatus('idle');
      setError(message);
      appendEvent('error', message);
    }
  };

  const stop = async () => {
    await closeConnection(true);
    setStatus('idle');
    appendEvent('system', 'Unsubscribed');
  };

  const running = status === 'connecting' || status === 'subscribed';

  return (
    <div className="mt-2 flex min-h-0 shrink-0 flex-col overflow-hidden rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] px-2 py-1">
        <Label>Subscription</Label>
        <span
          className={cn(
            'rounded px-1.5 py-0.5 font-mono text-[9px] uppercase',
            status === 'subscribed'
              ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
              : status === 'connecting'
                ? 'bg-[var(--htk-warn)]/15 text-[var(--htk-warn)]'
                : 'text-[var(--htk-text-tertiary)]',
          )}
        >
          {status}
        </span>
        <div className="flex-1" />
        {events.length > 0 ? (
          <Button
            size="xs"
            variant="quiet"
            onClick={() => setEvents([])}
            title="Clear subscription events"
          >
            <Trash2 size={11} />
          </Button>
        ) : null}
        {running ? (
          <Button size="xs" variant="outline" onClick={() => void stop()}>
            <Square size={11} /> Stop
          </Button>
        ) : (
          <Button size="xs" variant="signal" onClick={() => void start()}>
            <Play size={11} /> Subscribe
          </Button>
        )}
      </div>
      {error ? (
        <div className="shrink-0 border-b border-[var(--htk-hairline)] px-2 py-1 text-[11px] text-[var(--htk-danger)]">
          {error}
        </div>
      ) : null}
      <div className="max-h-[120px] min-h-[34px] overflow-auto">
        {events.length === 0 ? (
          <div className="px-2 py-1.5 text-[11px] leading-[1.4] text-[var(--htk-text-tertiary)]">
            Subscribes over WebSocket using graphql-transport-ws (falling back to legacy
            graphql-ws). Headers from the Headers tab are sent on the upgrade request.
          </div>
        ) : (
          <div className="divide-y divide-[var(--htk-hairline)]">
            {events.map((event) => (
              <div
                key={event.id}
                className="px-2 py-1 font-mono text-[10px] leading-[1.45]"
                style={{
                  borderLeft: `2px solid ${
                    event.kind === 'error'
                      ? 'var(--htk-danger)'
                      : event.kind === 'data'
                        ? 'var(--htk-signal)'
                        : 'var(--htk-text-tertiary)'
                  }`,
                }}
              >
                <div className="flex items-center gap-1.5">
                  <span className="uppercase text-[var(--htk-text-tertiary)]">
                    {event.kind}
                  </span>
                  <span className="ml-auto htk-numeric text-[var(--htk-text-tertiary)]">
                    {formatTime(event.timestampMs)}
                  </span>
                </div>
                <pre
                  className={cn(
                    'm-0 mt-0.5 whitespace-pre-wrap break-words font-mono',
                    event.kind === 'error'
                      ? 'text-[var(--htk-danger)]'
                      : 'text-[var(--htk-text-primary)]',
                  )}
                >
                  {event.text}
                </pre>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
