import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CaptureEvent,
  DaemonState,
  ExchangeRow,
  SessionRow,
} from '@shared/contract';
import { rowFromEventPatch, splitUrl } from './format';

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function defaultSessionName(now = new Date()): string {
  const two = (value: number) => String(value).padStart(2, '0');
  return `desktop ${two(now.getHours())}:${two(now.getMinutes())}`;
}

function sortRows(rows: ExchangeRow[]): ExchangeRow[] {
  return rows.sort((a, b) => b.startedAtUnixMs - a.startedAtUnixMs);
}

export interface CaptureWorkspace {
  sessions: SessionRow[];
  activeSession: SessionRow | null;
  rows: ExchangeRow[];
  loading: boolean;
  error: string | null;
  streamError: string | null;
  droppedEvents: number;
  sessionBusy: boolean;
  newSession(): Promise<void>;
  stopSession(): Promise<void>;
  togglePause(): Promise<void>;
  selectSession(session: SessionRow): Promise<void>;
  refresh(): Promise<void>;
}

export function useCaptureWorkspace(daemon: DaemonState | null): CaptureWorkspace {
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [activeSession, setActiveSession] = useState<SessionRow | null>(null);
  const [rows, setRows] = useState<ExchangeRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [droppedEvents, setDroppedEvents] = useState(0);
  const [sessionBusy, setSessionBusy] = useState(false);

  const rowsRef = useRef(new Map<string, ExchangeRow>());
  const activeSessionRef = useRef<SessionRow | null>(null);
  const flushTimerRef = useRef<number | null>(null);
  const connectTokenRef = useRef(0);

  const flushRows = useCallback(() => {
    flushTimerRef.current = null;
    setRows(sortRows(Array.from(rowsRef.current.values())));
  }, []);

  const scheduleFlush = useCallback(() => {
    if (flushTimerRef.current !== null) return;
    flushTimerRef.current = window.setTimeout(flushRows, 48);
  }, [flushRows]);

  const handleEvent = useCallback(
    (event: CaptureEvent) => {
      const active = activeSessionRef.current;
      if (!active) return;
      if (event.sessionId && event.sessionId !== active.id) return;
      if (event.started) {
        const started = event.started;
        const parsed = splitUrl(started.url);
        const existing = rowsRef.current.get(started.exchangeId);
        rowsRef.current.set(
          started.exchangeId,
          rowFromEventPatch(existing, {
            id: started.exchangeId,
            startedAtUnixMs: started.startedAtUnixMs || Date.now(),
            method: started.method,
            url: started.url,
            httpVersion: started.httpVersion,
            tls: started.tls || parsed.scheme === 'https',
            parentExchangeId: started.parentExchangeId,
          }),
        );
        scheduleFlush();
      }
      if (event.headers) {
        const headers = event.headers;
        const existing = rowsRef.current.get(headers.exchangeId);
        if (existing) {
          rowsRef.current.set(
            headers.exchangeId,
            rowFromEventPatch(existing, {
              id: headers.exchangeId,
              status: headers.statusCode,
              requestHeaders: headers.requestHeaders,
              responseHeaders: headers.responseHeaders,
            }),
          );
          scheduleFlush();
        }
      }
      if (event.completed) {
        const completed = event.completed;
        const existing = rowsRef.current.get(completed.exchangeId);
        if (existing) {
          rowsRef.current.set(
            completed.exchangeId,
            rowFromEventPatch(existing, {
              id: completed.exchangeId,
              status: completed.statusCode || existing.status,
              durationMs: Math.max(0, completed.endedAtUnixMs - existing.startedAtUnixMs),
              responseBodyBytes: completed.responseBodyBytes,
              requestBody: completed.requestBody ?? existing.requestBody,
              responseBody: completed.responseBody ?? existing.responseBody,
              trailers: completed.trailers ?? existing.trailers,
              requestTrailers: completed.requestTrailers ?? existing.requestTrailers,
            }),
          );
          scheduleFlush();
        }
      }
      if (event.stats) {
        setDroppedEvents(event.stats.droppedEvents);
      }
    },
    [scheduleFlush],
  );

  useEffect(() => {
    const offEvent = window.htk.capture.onEvent(handleEvent);
    const offStreamError = window.htk.capture.onStreamError((message) => {
      setStreamError(message);
    });
    return () => {
      offEvent();
      offStreamError();
    };
  }, [handleEvent]);

  const loadSession = useCallback(
    async (session: SessionRow, subscribe: boolean) => {
      activeSessionRef.current = session;
      setActiveSession(session);
      setStreamError(null);
      setLoading(true);
      try {
        const page = await window.htk.capture.sessionExchanges({
          sessionId: session.id,
          limit: 500,
          offset: 0,
        });
        const nextMap = new Map<string, ExchangeRow>();
        for (const row of page.exchanges) nextMap.set(row.id, row);
        rowsRef.current = nextMap;
        setRows(sortRows(Array.from(nextMap.values())));
        if (subscribe) {
          const subscription = await window.htk.capture.subscribe({
            sessionId: session.id,
          });
          if (!subscription.ok) {
            setStreamError(subscription.error ?? 'Could not subscribe to live capture.');
          }
        } else {
          await window.htk.capture.unsubscribe();
        }
      } catch (err) {
        setError(describe(err));
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  const connect = useCallback(async () => {
    const token = ++connectTokenRef.current;
    setError(null);
    setStreamError(null);
    setLoading(true);
    try {
      let list = await window.htk.sessions.list(30);
      if (token !== connectTokenRef.current) return;
      let active: SessionRow | null = null;
      try {
        // Mirrors the Flutter client: always start the desktop capture session
        // on connect. Old interrupted sessions can linger with ended_at == 0,
        // so reusing the first open-looking row can attach to a dead session.
        active = await window.htk.sessions.start(defaultSessionName());
        list = await window.htk.sessions.list(30);
      } catch (err) {
        // An external daemon may already be recording; adopt that session.
        list = await window.htk.sessions.list(30);
        active = list.find((session) => session.endedAtUnixMs === 0) ?? null;
        if (!active) throw err;
      }
      if (token !== connectTokenRef.current) return;
      setSessions(list);
      await loadSession(active, true);
    } catch (err) {
      if (token === connectTokenRef.current) setError(describe(err));
    } finally {
      if (token === connectTokenRef.current) setLoading(false);
    }
  }, [loadSession]);

  useEffect(() => {
    if (!daemon || daemon.phase !== 'connected') {
      connectTokenRef.current += 1;
      activeSessionRef.current = null;
      void window.htk.capture.unsubscribe().catch(() => undefined);
      return;
    }
    void connect();
    return () => {
      connectTokenRef.current += 1;
      void window.htk.capture.unsubscribe().catch(() => undefined);
    };
  }, [daemon?.phase, daemon?.host, daemon?.port, connect]);

  useEffect(
    () => () => {
      if (flushTimerRef.current !== null) window.clearTimeout(flushTimerRef.current);
    },
    [],
  );

  const selectSession = useCallback(
    async (session: SessionRow) => {
      setError(null);
      setSessionBusy(true);
      try {
        await loadSession(session, session.endedAtUnixMs === 0);
      } finally {
        setSessionBusy(false);
      }
    },
    [loadSession],
  );

  const refresh = useCallback(async () => {
    if (!daemon || daemon.phase !== 'connected') return;
    setError(null);
    try {
      const list = await window.htk.sessions.list(30);
      setSessions(list);
      const current = activeSessionRef.current;
      if (current) {
        const updated = list.find((session) => session.id === current.id);
        if (updated && updated.id === activeSessionRef.current?.id) {
          setActiveSession(updated);
          const page = await window.htk.capture.sessionExchanges({
            sessionId: updated.id,
            limit: 500,
            offset: 0,
          });
          const nextMap = new Map<string, ExchangeRow>();
          for (const row of page.exchanges) nextMap.set(row.id, row);
          rowsRef.current = nextMap;
          setRows(sortRows(Array.from(nextMap.values())));
        }
      }
    } catch (err) {
      setError(describe(err));
    }
  }, [daemon]);

  const newSession = useCallback(async () => {
    if (!daemon || daemon.phase !== 'connected' || sessionBusy) return;
    setSessionBusy(true);
    setError(null);
    try {
      const previous = activeSessionRef.current;
      if (previous && previous.endedAtUnixMs === 0) {
        await window.htk.sessions.stop(previous.id);
      }
      await window.htk.capture.unsubscribe();
      const started = await window.htk.sessions.start(defaultSessionName());
      const list = await window.htk.sessions.list(30);
      setSessions(list.some((session) => session.id === started.id) ? list : [started, ...list]);
      rowsRef.current = new Map();
      setRows([]);
      await loadSession(started, true);
    } catch (err) {
      setError(describe(err));
    } finally {
      setSessionBusy(false);
    }
  }, [daemon, loadSession, sessionBusy]);

  const stopSession = useCallback(async () => {
    const active = activeSessionRef.current;
    if (!active || active.endedAtUnixMs !== 0 || sessionBusy) return;
    setSessionBusy(true);
    setError(null);
    try {
      const stopped = await window.htk.sessions.stop(active.id);
      await window.htk.capture.unsubscribe();
      activeSessionRef.current = null;
      const closed: SessionRow = {
        ...active,
        ...stopped,
        state: 'closed',
        endedAtUnixMs: stopped.endedAtUnixMs || Date.now(),
      };
      setActiveSession(closed);
      const list = await window.htk.sessions.list(30);
      setSessions(list);
    } catch (err) {
      setError(describe(err));
    } finally {
      setSessionBusy(false);
    }
  }, [sessionBusy]);

  const togglePause = useCallback(async () => {
    const active = activeSessionRef.current;
    if (!active || active.endedAtUnixMs !== 0 || sessionBusy) return;
    setSessionBusy(true);
    setError(null);
    try {
      const updated =
        active.state === 'paused'
          ? await window.htk.sessions.resume()
          : await window.htk.sessions.pause();
      activeSessionRef.current = updated;
      setActiveSession(updated);
      const list = await window.htk.sessions.list(30);
      setSessions(list);
    } catch (err) {
      setError(describe(err));
    } finally {
      setSessionBusy(false);
    }
  }, [sessionBusy]);

  return {
    sessions,
    activeSession,
    rows,
    loading,
    error,
    streamError,
    droppedEvents,
    sessionBusy,
    newSession,
    stopSession,
    togglePause,
    selectSession,
    refresh,
  };
}
