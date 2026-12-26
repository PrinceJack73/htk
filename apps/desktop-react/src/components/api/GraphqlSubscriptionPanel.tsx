import { useCallback, useEffect, useRef, useState } from 'react';
import { Play, Square, Trash2 } from 'lucide-react';
import type { StreamHttpEventRow, WebSocketEventRow } from '@shared/contract';
import type { ApiWorkspace } from '@/lib/use-api';
import {
  normalizeGraphqlSseMethod,
  normalizeGraphqlSubscriptionTransport,
  type GraphqlSseMethod,
  type GraphqlSubscriptionTransport,
} from '@/lib/api/graphql';
import {
  buildGraphqlSseSubscriptionRequest,
  buildGraphqlSubscriptionParams,
  formatGraphqlSsePayload,
  formatGraphqlWsPayload,
  graphqlSseShouldFallbackToGet,
  graphqlWsCompleteMessage,
  graphqlWsConnectionInitMessage,
  graphqlWsPongMessage,
  graphqlWsSubscribeMessage,
  interpretGraphqlSseEvent,
  interpretGraphqlWsMessage,
  resolveGraphqlWsProtocol,
  type GraphqlWsProtocol,
  type ResolvedGraphqlSubscriptionDocument,
} from '@/lib/api/graphql-subscription';
import { SseParser, type SseEvent } from '@/lib/api/sse';
import { base64ToBytes, utf8ToBase64 } from '@/lib/api/encoding';
import { cn } from '@/lib/utils';
import { Button, Label } from './ui';

type SubscriptionStatus = 'idle' | 'connecting' | 'subscribed';
type ActiveTransport = 'websocket' | 'sse' | null;

interface SubscriptionEvent {
  id: number;
  kind: 'system' | 'data' | 'error';
  text: string;
  timestampMs: number;
}

interface WsAttempt {
  attemptId: number;
  allowFallback: boolean;
  fallbackStarted: boolean;
  receivedData: boolean;
  explicitStop: boolean;
}

interface InvalidSseResponse {
  status: number;
  contentType: string;
  body: string;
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

function headerLookup(
  headers: import('@shared/contract').Header[] | undefined,
  name: string,
): string {
  const lower = name.toLowerCase();
  const found = (headers ?? []).find(
    (header) => header.name.trim().toLowerCase() === lower,
  );
  return found ? found.value : '';
}

const TRANSPORT_OPTIONS: { value: GraphqlSubscriptionTransport; label: string; title: string }[] = [
  {
    value: 'auto',
    label: 'Auto',
    title: 'Try WebSocket first, then fall back to GraphQL-over-SSE on transport errors',
  },
  { value: 'websocket', label: 'WS', title: 'WebSocket (graphql-transport-ws / graphql-ws)' },
  { value: 'sse', label: 'SSE', title: 'GraphQL over Server-Sent Events' },
];

export function GraphqlSubscriptionPanel({
  workspace,
}: {
  workspace: ApiWorkspace;
}) {
  const request = workspace.selectedRequest;
  const [status, setStatus] = useState<SubscriptionStatus>('idle');
  const [activeTransport, setActiveTransport] = useState<ActiveTransport>(null);
  const [events, setEvents] = useState<SubscriptionEvent[]>([]);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const attemptIdRef = useRef(0);
  const connectionIdRef = useRef<string | null>(null);
  const protocolRef = useRef<GraphqlWsProtocol>('graphql-transport-ws');
  const payloadRef = useRef<Record<string, unknown> | null>(null);
  const subscribedRef = useRef(false);
  const pendingEventsRef = useRef<WebSocketEventRow[]>([]);
  const wsAttemptRef = useRef<WsAttempt | null>(null);
  const eventCounterRef = useRef(0);
  const resolvedDocumentRef = useRef<ResolvedGraphqlSubscriptionDocument | null>(
    null,
  );

  const sseConnectingRef = useRef(false);
  const sseStreamIdRef = useRef<string | null>(null);
  const sseParserRef = useRef<SseParser | null>(null);
  const sseDecoderRef = useRef<TextDecoder | null>(null);
  const sseEventStreamRef = useRef(false);
  const sseInvalidRef = useRef<InvalidSseResponse | null>(null);
  const sseMethodRef = useRef<'POST' | 'GET'>('POST');
  const sseFallbackTriedRef = useRef(false);
  const pendingSseEventsRef = useRef<StreamHttpEventRow[]>([]);
  const startSseRef = useRef<(attemptId: number, fallbackTried: boolean) => Promise<void>>(
    async () => undefined,
  );
  const handleSseEventRef = useRef<(event: StreamHttpEventRow) => void>(
    () => undefined,
  );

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

  const cancelSseStream = useCallback((streamId: string | null) => {
    if (!streamId) return;
    const bridge =
      typeof window !== 'undefined' ? window.htk?.httpStream : undefined;
    if (!bridge || typeof bridge.cancel !== 'function') return;
    void bridge.cancel(streamId).catch(() => undefined);
  }, []);

  const clearSseState = useCallback(() => {
    sseConnectingRef.current = false;
    sseStreamIdRef.current = null;
    sseParserRef.current = null;
    sseDecoderRef.current = null;
    sseEventStreamRef.current = false;
    sseInvalidRef.current = null;
    sseFallbackTriedRef.current = false;
    pendingSseEventsRef.current = [];
  }, []);

  const processSseEvents = useCallback(
    (sseEvents: SseEvent[]) => {
      for (const sseEvent of sseEvents) {
        if (!mountedRef.current) return;
        const action = interpretGraphqlSseEvent(sseEvent);
        if (action.kind === 'ignored') continue;
        if (action.kind === 'next') {
          appendEvent('data', formatGraphqlSsePayload(action.payload));
          continue;
        }
        if (action.kind === 'malformed') {
          appendEvent(
            'error',
            `${action.error}${action.raw ? `\n${action.raw.slice(0, 500)}` : ''}`,
          );
          continue;
        }
        if (action.kind === 'error') {
          const message = action.error || 'GraphQL SSE error event';
          appendEvent('error', message);
          setError(message);
          setStatus('idle');
          setActiveTransport(null);
          const streamId = sseStreamIdRef.current;
          sseStreamIdRef.current = null;
          sseConnectingRef.current = false;
          cancelSseStream(streamId);
          return;
        }
        if (action.kind === 'complete') {
          appendEvent('system', 'Subscription completed');
          setStatus('idle');
          setActiveTransport(null);
          const streamId = sseStreamIdRef.current;
          sseStreamIdRef.current = null;
          sseConnectingRef.current = false;
          cancelSseStream(streamId);
          return;
        }
      }
    },
    [appendEvent, cancelSseStream],
  );

  const startSse = useCallback(
    async (attemptId: number, fallbackTried: boolean) => {
      if (!request || attemptIdRef.current !== attemptId) return;
      const bridge =
        typeof window !== 'undefined' ? window.htk?.httpStream : undefined;
      if (!bridge || typeof bridge.start !== 'function') {
        const message = 'SSE streaming transport is unavailable in this build.';
        setError(message);
        setStatus('idle');
        setActiveTransport(null);
        appendEvent('error', message);
        return;
      }
      const preference = normalizeGraphqlSseMethod(request.body.graphqlSseMethod);
      const method: 'POST' | 'GET' =
        fallbackTried || preference === 'get' ? 'GET' : 'POST';
      const built = buildGraphqlSseSubscriptionRequest(
        request,
        workspace.resolvePreviewText,
        workspace.selectedCollection?.auth ?? null,
        {
          method: method === 'GET' ? 'get' : 'post',
          resolved: resolvedDocumentRef.current,
        },
      );
      if (!built.params || !built.payload) {
        const message = built.error ?? 'Could not build the GraphQL SSE subscription.';
        setError(message);
        setStatus('idle');
        setActiveTransport(null);
        appendEvent('error', message);
        return;
      }
      const params = built.params;
      sseMethodRef.current = method;
      sseFallbackTriedRef.current = fallbackTried;
      sseConnectingRef.current = true;
      sseStreamIdRef.current = null;
      sseParserRef.current = new SseParser();
      sseDecoderRef.current = new TextDecoder('utf-8', { fatal: false });
      sseEventStreamRef.current = false;
      sseInvalidRef.current = null;
      pendingSseEventsRef.current = [];
      setActiveTransport('sse');
      setStatus('connecting');
      appendEvent(
        'system',
        `Connecting to ${params.url}${built.operationName ? ` · ${built.operationName}` : ''} (SSE ${method})…`,
      );
      try {
        const started = await bridge.start({
          url: params.url,
          method: params.method,
          headers: params.headers,
          bodyBase64: params.body ? utf8ToBase64(params.body) : '',
          timeoutMs: params.timeoutMs,
          verifyTls: params.verifyTls,
          label: 'GraphQL SSE subscription',
        });
        if (!mountedRef.current || attemptIdRef.current !== attemptId) {
          if (started?.streamId) cancelSseStream(started.streamId);
          return;
        }
        if (!started || started.error || !started.streamId) {
          const message = started?.error || 'Could not start the SSE subscription.';
          clearSseState();
          setStatus('idle');
          setActiveTransport(null);
          setError(message);
          appendEvent('error', message);
          return;
        }
        sseConnectingRef.current = false;
        sseStreamIdRef.current = started.streamId;
        const queued = pendingSseEventsRef.current.splice(0);
        for (const event of queued) {
          if (event.streamId === started.streamId) {
            // Deliver queued events through the same handler as live events.
            handleSseEventRef.current(event);
          }
        }
      } catch (err) {
        if (!mountedRef.current || attemptIdRef.current !== attemptId) return;
        const message = describeError(err);
        clearSseState();
        setStatus('idle');
        setActiveTransport(null);
        setError(message);
        appendEvent('error', message);
      }
    },
    [
      appendEvent,
      cancelSseStream,
      clearSseState,
      request,
      workspace.resolvePreviewText,
      workspace.selectedCollection?.auth,
    ],
  );
  startSseRef.current = startSse;

  const handleSseEvent = useCallback(
    (event: StreamHttpEventRow) => {
      if (!mountedRef.current) return;
      const attemptId = attemptIdRef.current;
      if (event.kind === 'headers') {
        const statusCode = event.status ?? 0;
        const headers = event.headers ?? [];
        const contentType = headerLookup(headers, 'content-type');
        const method = sseMethodRef.current;
        const preference = normalizeGraphqlSseMethod(
          request?.body.graphqlSseMethod ?? 'auto',
        );
        if (
          method === 'POST' &&
          preference === 'auto' &&
          !sseFallbackTriedRef.current &&
          graphqlSseShouldFallbackToGet(statusCode)
        ) {
          const oldStreamId = sseStreamIdRef.current;
          sseStreamIdRef.current = null;
          cancelSseStream(oldStreamId);
          appendEvent(
            'system',
            `SSE POST returned HTTP ${statusCode}; retrying with GET…`,
          );
          void startSseRef.current(attemptId, true);
          return;
        }
        if (
          statusCode >= 200 &&
          statusCode < 300 &&
          contentType.toLowerCase().includes('text/event-stream')
        ) {
          sseEventStreamRef.current = true;
          sseInvalidRef.current = null;
          setStatus('subscribed');
          setActiveTransport('sse');
          const route =
            event.route === 'proxy'
              ? 'daemon proxy'
              : event.route === 'direct'
                ? 'direct'
                : '';
          appendEvent(
            'system',
            `Subscribed over SSE (${method}, HTTP ${statusCode}${route ? `, ${route}` : ''})`,
          );
          if (event.route === 'direct' && event.fallbackReason) {
            appendEvent('system', event.fallbackReason);
          }
          return;
        }
        sseEventStreamRef.current = false;
        sseInvalidRef.current = {
          status: statusCode,
          contentType,
          body: '',
        };
        const message =
          statusCode >= 200 && statusCode < 300
            ? `SSE response Content-Type was "${contentType || '(missing)'}" (expected text/event-stream).`
            : `SSE request failed: HTTP ${statusCode}.`;
        setError(message);
        appendEvent('error', message);
        return;
      }
      if (event.kind === 'data') {
        const bytes = base64ToBytes(event.dataBase64 ?? '');
        if (!bytes.length) return;
        if (sseInvalidRef.current) {
          try {
            const decoder = sseDecoderRef.current ?? new TextDecoder('utf-8');
            sseDecoderRef.current = decoder;
            sseInvalidRef.current.body += decoder.decode(bytes, { stream: true });
            if (sseInvalidRef.current.body.length > 4000) {
              sseInvalidRef.current.body = sseInvalidRef.current.body.slice(0, 4000);
            }
          } catch {
            // Ignore malformed error body bytes.
          }
          return;
        }
        if (!sseEventStreamRef.current) return;
        const parser = sseParserRef.current;
        if (!parser) return;
        const decoder = sseDecoderRef.current ?? new TextDecoder('utf-8', { fatal: false });
        sseDecoderRef.current = decoder;
        const chunk = decoder.decode(bytes, { stream: true });
        processSseEvents(parser.push(chunk));
        return;
      }
      if (event.kind === 'end') {
        if (sseStreamIdRef.current) {
          sseStreamIdRef.current = null;
        }
        sseConnectingRef.current = false;
        if (sseInvalidRef.current) {
          const invalid = sseInvalidRef.current;
          const body = invalid.body.trim();
          if (body) {
            appendEvent('error', body.slice(0, 500));
          }
          sseInvalidRef.current = null;
          setStatus('idle');
          setActiveTransport(null);
          return;
        }
        if (sseEventStreamRef.current) {
          const parser = sseParserRef.current;
          const decoder = sseDecoderRef.current;
          if (decoder) {
            const tail = decoder.decode();
            if (tail && parser) processSseEvents(parser.push(tail));
          }
          if (parser) processSseEvents(parser.finish());
          if (status !== 'idle') {
            appendEvent('system', 'SSE stream closed');
          }
          setStatus('idle');
          setActiveTransport(null);
          subscribedRef.current = false;
        }
        return;
      }
      if (event.kind === 'error') {
        const message = event.error || 'SSE request failed.';
        clearSseState();
        setStatus('idle');
        setActiveTransport(null);
        setError(message);
        appendEvent('error', message);
        return;
      }
      if (event.kind === 'cancelled') {
        clearSseState();
        setStatus('idle');
        setActiveTransport(null);
        appendEvent('system', 'SSE subscription cancelled');
      }
    },
    [appendEvent, cancelSseStream, clearSseState, processSseEvents, request, status],
  );
  handleSseEventRef.current = handleSseEvent;

  const fallbackFromWsToSse = useCallback(
    async (attemptId: number, reason: string) => {
      const attempt = wsAttemptRef.current;
      if (
        !attempt ||
        attempt.attemptId !== attemptId ||
        attempt.explicitStop ||
        attempt.fallbackStarted ||
        attempt.receivedData
      ) {
        return;
      }
      attempt.fallbackStarted = true;
      wsAttemptRef.current = null;
      payloadRef.current = null;
      subscribedRef.current = false;
      const connectionId = connectionIdRef.current;
      connectionIdRef.current = null;
      if (connectionId && typeof window.htk.websocket?.close === 'function') {
        try {
          await window.htk.websocket.close(connectionId);
        } catch {
          // The socket may already be closed.
        }
      }
      if (!mountedRef.current || attemptIdRef.current !== attemptId) return;
      appendEvent(
        'system',
        `WebSocket failed (${reason}); falling back to SSE…`,
      );
      setError(null);
      setActiveTransport(null);
      setStatus('connecting');
      void startSseRef.current(attemptId, false);
    },
    [appendEvent],
  );

  const handleSocketEvent = useCallback(
    (event: WebSocketEventRow) => {
      if (!mountedRef.current) return;
      if (event.direction === 'out') return;
      const attempt = wsAttemptRef.current;
      const attemptId = attempt?.attemptId ?? attemptIdRef.current;
      if (event.kind === 'close') {
        connectionIdRef.current = null;
        subscribedRef.current = false;
        payloadRef.current = null;
        if (
          attempt &&
          attempt.allowFallback &&
          !attempt.explicitStop &&
          !attempt.fallbackStarted &&
          !attempt.receivedData
        ) {
          void fallbackFromWsToSse(
            attemptId,
            event.reason || (event.code ? `closed (${event.code})` : 'connection closed'),
          );
          return;
        }
        wsAttemptRef.current = null;
        setStatus('idle');
        setActiveTransport(null);
        appendEvent(
          'system',
          `Connection closed${event.code ? ` (${event.code})` : ''}${event.reason ? `: ${event.reason}` : ''}`,
        );
        return;
      }
      if (event.kind === 'error') {
        if (
          attempt &&
          attempt.allowFallback &&
          !attempt.explicitStop &&
          !attempt.fallbackStarted &&
          !attempt.receivedData
        ) {
          void fallbackFromWsToSse(attemptId, event.error || 'WebSocket error');
          return;
        }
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
        setActiveTransport('websocket');
        appendEvent('system', `Subscribed (WebSocket ${protocolRef.current})`);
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
        if (wsAttemptRef.current) wsAttemptRef.current.receivedData = true;
        appendEvent('data', formatGraphqlWsPayload(action.payload));
        return;
      }
      if (action.kind === 'error' && action.id === SUBSCRIPTION_ID) {
        appendEvent('error', formatGraphqlWsPayload(action.payload));
        setStatus('idle');
        setActiveTransport(null);
        wsAttemptRef.current = null;
        void closeConnection(false);
        return;
      }
      if (action.kind === 'complete' && action.id === SUBSCRIPTION_ID) {
        appendEvent('system', 'Subscription completed');
        setStatus('idle');
        setActiveTransport(null);
        wsAttemptRef.current = null;
        void closeConnection(false);
        return;
      }
      if (action.kind === 'connection_error') {
        if (
          attempt &&
          attempt.allowFallback &&
          !attempt.explicitStop &&
          !attempt.fallbackStarted &&
          !attempt.receivedData
        ) {
          void fallbackFromWsToSse(
            attemptId,
            formatGraphqlWsPayload(action.payload),
          );
          return;
        }
        appendEvent('error', formatGraphqlWsPayload(action.payload));
        setStatus('idle');
        setActiveTransport(null);
        wsAttemptRef.current = null;
        void closeConnection(false);
      }
    },
    [appendEvent, closeConnection, fallbackFromWsToSse, sendFrame],
  );

  const startWebSocket = useCallback(
    async (attemptId: number, allowFallback: boolean) => {
      if (!request) return;
      const built = buildGraphqlSubscriptionParams(
        request,
        workspace.resolvePreviewText,
        workspace.selectedCollection?.auth ?? null,
        resolvedDocumentRef.current,
      );
      if (!built.params || !built.payload) {
        const message = built.error ?? 'Could not build the GraphQL subscription.';
        setError(message);
        setStatus('idle');
        setActiveTransport(null);
        appendEvent('error', message);
        return;
      }
      if (typeof window.htk.websocket?.connect !== 'function') {
        if (allowFallback) {
          appendEvent(
            'system',
            'WebSocket transport is unavailable; falling back to SSE…',
          );
          void startSseRef.current(attemptId, false);
          return;
        }
        const message = 'WebSocket transport is unavailable in this build.';
        setError(message);
        setStatus('idle');
        setActiveTransport(null);
        appendEvent('error', message);
        return;
      }
      wsAttemptRef.current = {
        attemptId,
        allowFallback,
        fallbackStarted: false,
        receivedData: false,
        explicitStop: false,
      };
      setActiveTransport('websocket');
      setStatus('connecting');
      payloadRef.current = built.payload;
      subscribedRef.current = false;
      appendEvent(
        'system',
        `Connecting to ${built.params.url}${built.operationName ? ` · ${built.operationName}` : ''} (WebSocket)…`,
      );
      try {
        const result = await window.htk.websocket.connect(built.params);
        if (!mountedRef.current || attemptIdRef.current !== attemptId) {
          void window.htk.websocket.close(result.connectionId).catch(() => undefined);
          return;
        }
        const protocol = resolveGraphqlWsProtocol(result.subprotocol);
        if (!protocol) {
          void window.htk.websocket.close(result.connectionId).catch(() => undefined);
          const message = `Server selected unsupported subprotocol "${result.subprotocol}". Expected graphql-transport-ws or graphql-ws.`;
          if (allowFallback) {
            appendEvent(
              'system',
              `WebSocket ${message} Falling back to SSE…`,
            );
            wsAttemptRef.current = null;
            void startSseRef.current(attemptId, false);
            return;
          }
          wsAttemptRef.current = null;
          setStatus('idle');
          setActiveTransport(null);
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
        if (!mountedRef.current || attemptIdRef.current !== attemptId) return;
        const message = describeError(err);
        connectionIdRef.current = null;
        payloadRef.current = null;
        if (allowFallback) {
          appendEvent(
            'system',
            `WebSocket connection failed (${message}); falling back to SSE…`,
          );
          wsAttemptRef.current = null;
          void startSseRef.current(attemptId, false);
          return;
        }
        wsAttemptRef.current = null;
        setStatus('idle');
        setActiveTransport(null);
        setError(message);
        appendEvent('error', message);
      }
    },
    [
      appendEvent,
      handleSocketEvent,
      request,
      sendFrame,
      workspace.resolvePreviewText,
      workspace.selectedCollection?.auth,
    ],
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

  useEffect(() => {
    if (typeof window.htk.httpStream?.onEvent !== 'function') return;
    return window.htk.httpStream.onEvent((event) => {
      if (event.streamId === sseStreamIdRef.current) {
        handleSseEventRef.current(event);
        return;
      }
      if (sseConnectingRef.current && sseStreamIdRef.current === null) {
        pendingSseEventsRef.current.push(event);
        if (pendingSseEventsRef.current.length > 200) {
          pendingSseEventsRef.current.shift();
        }
      }
    });
  }, []);

  useEffect(
    () => () => {
      attemptIdRef.current += 1;
      if (wsAttemptRef.current) {
        wsAttemptRef.current.explicitStop = true;
      }
      wsAttemptRef.current = null;
      const connectionId = connectionIdRef.current;
      connectionIdRef.current = null;
      if (connectionId && typeof window.htk.websocket?.close === 'function') {
        void window.htk.websocket.close(connectionId).catch(() => undefined);
      }
      const streamId = sseStreamIdRef.current;
      sseStreamIdRef.current = null;
      sseConnectingRef.current = false;
      cancelSseStream(streamId);
    },
    [cancelSseStream],
  );

  if (!request) return null;

  const transport = normalizeGraphqlSubscriptionTransport(
    request.body.graphqlSubscriptionTransport,
  );
  const sseMethod = normalizeGraphqlSseMethod(request.body.graphqlSseMethod);
  const running = status === 'connecting' || status === 'subscribed';

  const updateTransport = (next: GraphqlSubscriptionTransport) => {
    if (running) return;
    workspace.updateSelectedRequest((current) => ({
      ...current,
      body: { ...current.body, graphqlSubscriptionTransport: next },
    }));
  };

  const updateSseMethod = (next: GraphqlSseMethod) => {
    if (running) return;
    workspace.updateSelectedRequest((current) => ({
      ...current,
      body: { ...current.body, graphqlSseMethod: next },
    }));
  };

  const start = async () => {
    if (status !== 'idle') return;
    setError(null);
    const attemptId = attemptIdRef.current + 1;
    attemptIdRef.current = attemptId;
    setActiveTransport(null);
    const resolved = await workspace.buildGraphqlSubscriptionDocument(request);
    if (!mountedRef.current || attemptIdRef.current !== attemptId) return;
    if (resolved.error) {
      setError(resolved.error);
      appendEvent('error', resolved.error);
      return;
    }
    resolvedDocumentRef.current = resolved.document;
    const mode = normalizeGraphqlSubscriptionTransport(
      request.body.graphqlSubscriptionTransport,
    );
    if (mode === 'sse') {
      await startSse(attemptId, false);
      return;
    }
    await startWebSocket(attemptId, mode === 'auto');
  };

  const stop = async () => {
    attemptIdRef.current += 1;
    if (wsAttemptRef.current) {
      wsAttemptRef.current.explicitStop = true;
    }
    wsAttemptRef.current = null;
    await closeConnection(true);
    const streamId = sseStreamIdRef.current;
    const wasSse = sseConnectingRef.current || streamId !== null;
    clearSseState();
    cancelSseStream(streamId);
    setStatus('idle');
    setActiveTransport(null);
    appendEvent('system', wasSse ? 'Disconnected (SSE)' : 'Unsubscribed');
  };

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
        {running && activeTransport ? (
          <span className="rounded border border-[var(--htk-hairline)] px-1 font-mono text-[9px] uppercase text-[var(--htk-text-secondary)]">
            {activeTransport === 'websocket' ? 'WS' : 'SSE'}
          </span>
        ) : null}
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
            <Square size={11} /> Disconnect
          </Button>
        ) : (
          <Button size="xs" variant="signal" onClick={() => void start()}>
            <Play size={11} /> Subscribe
          </Button>
        )}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-[var(--htk-hairline)] px-2 py-1">
        <span className="text-[10px] text-[var(--htk-text-tertiary)]">Transport</span>
        {TRANSPORT_OPTIONS.map((option) => (
          <button
            key={option.value}
            type="button"
            title={option.title}
            disabled={running}
            onClick={() => updateTransport(option.value)}
            className={cn(
              'rounded px-1.5 py-0.5 font-mono text-[10px] outline-none transition-colors disabled:opacity-50',
              transport === option.value
                ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                : 'text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)]',
            )}
          >
            {option.label}
          </button>
        ))}
        {transport !== 'websocket' ? (
          <>
            <span className="ml-1 text-[10px] text-[var(--htk-text-tertiary)]">SSE</span>
            {(['auto', 'post', 'get'] as const).map((method) => (
              <button
                key={method}
                type="button"
                disabled={running}
                title={
                  method === 'auto'
                    ? 'SSE POST, falling back to GET on HTTP 405/501'
                    : `SSE ${method.toUpperCase()}`
                }
                onClick={() => updateSseMethod(method)}
                className={cn(
                  'rounded px-1.5 py-0.5 font-mono text-[10px] outline-none transition-colors disabled:opacity-50',
                  sseMethod === method
                    ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                    : 'text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)]',
                )}
              >
                {method === 'auto' ? 'Auto' : method.toUpperCase()}
              </button>
            ))}
          </>
        ) : null}
      </div>
      {error ? (
        <div className="shrink-0 border-b border-[var(--htk-hairline)] px-2 py-1 text-[11px] text-[var(--htk-danger)]">
          {error}
        </div>
      ) : null}
      <div className="max-h-[120px] min-h-[34px] overflow-auto">
        {events.length === 0 ? (
          <div className="px-2 py-1.5 text-[11px] leading-[1.4] text-[var(--htk-text-tertiary)]">
            {transport === 'websocket'
              ? 'Subscribes over WebSocket using graphql-transport-ws (falling back to legacy graphql-ws). Headers and auth from the request are resolved on connect.'
              : transport === 'sse'
                ? 'Subscribes over GraphQL-over-SSE with Accept: text/event-stream, reading event: next/complete/error or default data events. POST falls back to GET on HTTP 405/501 in Auto.'
                : 'Auto tries WebSocket first and falls back to GraphQL-over-SSE when the WebSocket transport cannot be established or closes before delivering data. Headers, auth and OAuth tokens are resolved as for normal sends.'}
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
