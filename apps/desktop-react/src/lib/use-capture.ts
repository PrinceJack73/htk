import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CaptureEvent,
  DaemonState,
  ExchangeRow,
  SearchExchangesParams,
  SessionRow,
  SseEventRow,
  StreamEventsParams,
} from '@shared/contract';
import { decodeBase64, rowFromEventPatch, splitUrl } from './format';
import {
  EMPTY_CAPTURE_FILTER,
  captureFilterFromJson,
  methodFilterParam,
  statusFilterClass,
  type CaptureFilterState,
} from './capture-filter';
import { safeHarName } from './capture-request';

function describe(error: unknown): string {
  if (error instanceof Error) {
    return error.message.replace(/^Error invoking remote method '[^']+': /, '');
  }
  return String(error);
}

export function defaultSessionName(now = new Date()): string {
  const two = (value: number) => String(value).padStart(2, '0');
  return `desktop ${two(now.getHours())}:${two(now.getMinutes())}`;
}

export function sortRows(rows: ExchangeRow[]): ExchangeRow[] {
  return rows.sort((a, b) => b.startedAtUnixMs - a.startedAtUnixMs);
}

export type CaptureStreamFilter = NonNullable<StreamEventsParams['filter']>;

export interface CaptureWorkspace {
  // Core fields used by App.tsx (kept backward compatible):
  sessions: SessionRow[];
  activeSession: SessionRow | null;
  rows: ExchangeRow[];
  loading: boolean;
  error: string | null;
  streamError: string | null;
  droppedEvents: number;
  sessionBusy: boolean;
  newSession(name?: string): Promise<void>;
  stopSession(): Promise<void>;
  togglePause(): Promise<void>;
  selectSession(session: SessionRow): Promise<void>;
  refresh(): Promise<void>;

  // Session state/helpers:
  recordingSessionId: string | null;
  sessionLive: boolean;
  sessionPaused: boolean;
  sessionLabel: string;
  pauseSession(): Promise<void>;
  resumeSession(): Promise<void>;
  renameSession(sessionId: string, name: string): Promise<void>;
  deleteSession(sessionId: string): Promise<void>;
  exportSession(sessionId?: string): Promise<string | null>;
  importHar(): Promise<SessionRow | null>;

  // Session history paging:
  sessionTotal: number;
  sessionLoaded: number;
  hasOlderSession: boolean;
  sessionLoadingOlder: boolean;
  sessionOlderError: string | null;
  loadOlderSession(): Promise<void>;
  /** Loads older pages as needed and returns the selected exchange id. */
  jumpToSession(oneBased: number): Promise<string | null>;

  // Daemon search + paging:
  searching: boolean;
  searchQuery: string | null;
  searchError: string | null;
  searchFallback: boolean;
  searchTotal: number;
  searchLoaded: number;
  hasMoreSearch: boolean;
  searchLoadingMore: boolean;
  search(query: string, filter?: CaptureFilterState): Promise<void>;
  loadMoreSearch(): Promise<void>;
  clearSearch(): Promise<void>;

  // Live stream filter + live SSE buffer:
  setStreamFilter(filter?: CaptureStreamFilter): void;
  sseRevision: number;
  liveSseEventsFor(exchangeId: string): SseEventRow[];
  /** Active session state, derived from the viewed session row. */
  sessionState: 'none' | 'recording' | 'paused' | 'closed';
}

const MAX_LIVE_SSE_EVENTS = 10000;
const SESSION_PAGE_SIZE = 500;
const SEARCH_PAGE_SIZE = 100;

export function useCaptureWorkspace(daemon: DaemonState | null): CaptureWorkspace {
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [activeSession, setActiveSession] = useState<SessionRow | null>(null);
  const [rows, setRows] = useState<ExchangeRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [droppedEvents, setDroppedEvents] = useState(0);
  const [sessionBusy, setSessionBusy] = useState(false);
  const [recordingSessionId, setRecordingSessionId] = useState<string | null>(null);

  // Paging
  const [sessionTotal, setSessionTotal] = useState(0);
  const [sessionLoaded, setSessionLoaded] = useState(0);
  const [sessionLoadingOlder, setSessionLoadingOlder] = useState(false);
  const [sessionOlderError, setSessionOlderError] = useState<string | null>(null);

  // Search
  const [searching, setSearching] = useState(false);
  const [searchQuery, setSearchQuery] = useState<string | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchFallback, setSearchFallback] = useState(false);
  const [searchTotal, setSearchTotal] = useState(0);
  const [searchLoaded, setSearchLoaded] = useState(0);
  const [searchLoadingMore, setSearchLoadingMore] = useState(false);

  // Live SSE
  const [sseRevision, setSseRevision] = useState(0);

  const liveRowsRef = useRef(new Map<string, ExchangeRow>());
  const storedOrderRef = useRef<string[]>([]);
  const activeSessionRef = useRef<SessionRow | null>(null);
  const sessionsRef = useRef<SessionRow[]>([]);
  const recordingSessionIdRef = useRef<string | null>(null);
  const flushTimerRef = useRef<number | null>(null);
  const connectTokenRef = useRef(0);
  const searchRequestRef = useRef(0);
  const searchingRef = useRef(false);
  const searchQueryRef = useRef<string | null>(null);
  const searchFilterRef = useRef<CaptureFilterState>({ ...EMPTY_CAPTURE_FILTER });
  const searchOffsetRef = useRef(0);
  const searchRowsRef = useRef(new Map<string, ExchangeRow>());
  const sessionOffsetRef = useRef(0);
  const liveSseRef = useRef(new Map<string, SseEventRow[]>());
  const sseFlushTimerRef = useRef<number | null>(null);
  const streamFilterRef = useRef<CaptureStreamFilter | undefined>(undefined);
  const liveSubscribedRef = useRef(false);
  const daemonConnectedRef = useRef(false);
  const reloadingRef = useRef(false);

  daemonConnectedRef.current = daemon?.phase === 'connected';
  sessionsRef.current = sessions;

  const publishLiveRows = useCallback(() => {
    if (searchingRef.current) return;
    setRows(sortRows(Array.from(liveRowsRef.current.values())));
  }, []);

  const scheduleFlush = useCallback(() => {
    if (flushTimerRef.current !== null) return;
    flushTimerRef.current = window.setTimeout(() => {
      flushTimerRef.current = null;
      publishLiveRows();
    }, 40);
  }, [publishLiveRows]);

  const scheduleSseFlush = useCallback(() => {
    if (sseFlushTimerRef.current !== null) return;
    sseFlushTimerRef.current = window.setTimeout(() => {
      sseFlushTimerRef.current = null;
      setSseRevision((value) => value + 1);
    }, 40);
  }, []);

  const handleEvent = useCallback(
    (event: CaptureEvent) => {
      const active = activeSessionRef.current;
      if (!active) return;
      if (event.sessionId && event.sessionId !== active.id) return;

      // Live SSE events are collected regardless of the search snapshot so the
      // Events tab keeps receiving updates for the viewed exchange.
      const sse = (event as CaptureEvent & { sse?: SseEventRow }).sse;
      if (sse && sse.exchangeId) {
        const list = liveSseRef.current.get(sse.exchangeId) ?? [];
        list.push(sse);
        if (list.length > MAX_LIVE_SSE_EVENTS) list.shift();
        liveSseRef.current.set(sse.exchangeId, list);
        scheduleSseFlush();
      }

      if (event.stats) {
        // CaptureStats is a per-batch backpressure signal (see daemon.rs).
        setDroppedEvents((value) => value + (event.stats?.droppedEvents ?? 0));
      }
      if (reloadingRef.current) return;

      if (event.started) {
        const started = event.started;
        const existing = liveRowsRef.current.get(started.exchangeId);
        if (existing) {
          liveRowsRef.current.set(
            started.exchangeId,
            rowFromEventPatch(existing, {
              id: started.exchangeId,
              method: started.method || existing.method,
              url: started.url || existing.url,
              httpVersion: started.httpVersion || existing.httpVersion,
              parentExchangeId: started.parentExchangeId || existing.parentExchangeId,
            }),
          );
        } else {
          const parsed = splitUrl(started.url);
          liveRowsRef.current.set(
            started.exchangeId,
            rowFromEventPatch(undefined, {
              id: started.exchangeId,
              startedAtUnixMs: started.startedAtUnixMs || Date.now(),
              method: started.method,
              url: started.url,
              httpVersion: started.httpVersion,
              tls: started.tls || parsed.scheme === 'https',
              parentExchangeId: started.parentExchangeId,
            }),
          );
        }
        scheduleFlush();
      }
      if (event.headers) {
        const headers = event.headers;
        const existing = liveRowsRef.current.get(headers.exchangeId);
        if (existing) {
          liveRowsRef.current.set(
            headers.exchangeId,
            rowFromEventPatch(existing, {
              id: headers.exchangeId,
              status: headers.statusCode || existing.status,
              requestHeaders: headers.requestHeaders,
              responseHeaders: headers.responseHeaders,
            }),
          );
          scheduleFlush();
        }
      }
      if (event.completed) {
        const completed = event.completed;
        const existing = liveRowsRef.current.get(completed.exchangeId);
        if (existing) {
          liveRowsRef.current.set(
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
              ...(completed.timing &&
              ((completed.timing.dnsMs ?? 0) > 0 ||
                (completed.timing.connectMs ?? 0) > 0 ||
                (completed.timing.tlsMs ?? 0) > 0 ||
                (completed.timing.downloadMs ?? 0) > 0)
                ? {
                    ...(completed.timing.dnsMs ? { dnsMs: completed.timing.dnsMs } : {}),
                    ...(completed.timing.connectMs
                      ? { connectMs: completed.timing.connectMs }
                      : {}),
                    ...(completed.timing.tlsMs ? { tlsMs: completed.timing.tlsMs } : {}),
                    ...(completed.timing.ttfbMs ? { ttfbMs: completed.timing.ttfbMs } : {}),
                    ...(completed.timing.downloadMs
                      ? { downloadMs: completed.timing.downloadMs }
                      : {}),
                  }
                : {}),
            }),
          );
          scheduleFlush();
        }
      }
    },
    [scheduleFlush, scheduleSseFlush],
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

  const updateSessionState = useCallback((session: SessionRow) => {
    activeSessionRef.current = session;
    setActiveSession(session);
  }, []);

  const resetSearchState = useCallback(() => {
    searchRequestRef.current += 1;
    searchingRef.current = false;
    searchQueryRef.current = null;
    searchFilterRef.current = { ...EMPTY_CAPTURE_FILTER };
    searchOffsetRef.current = 0;
    searchRowsRef.current = new Map();
    setSearching(false);
    setSearchQuery(null);
    setSearchError(null);
    setSearchFallback(false);
    setSearchTotal(0);
    setSearchLoaded(0);
    setSearchLoadingMore(false);
  }, []);

  const applyStoredPage = useCallback((exchanges: ExchangeRow[], replace: boolean) => {
    let added = 0;
    if (replace) {
      liveRowsRef.current = new Map();
      storedOrderRef.current = [];
    }
    for (const row of exchanges) {
      storedOrderRef.current.push(row.id);
      if (!liveRowsRef.current.has(row.id)) {
        liveRowsRef.current.set(row.id, row);
        added += 1;
      }
    }
    return added;
  }, []);

  const refreshSessionsList = useCallback(async (): Promise<SessionRow[]> => {
    const list = await window.htk.sessions.list(30);
    sessionsRef.current = list;
    setSessions(list);
    const activeRecording = list.find((session) => session.endedAtUnixMs === 0) ?? null;
    recordingSessionIdRef.current = activeRecording?.id ?? null;
    setRecordingSessionId(activeRecording?.id ?? null);
    return list;
  }, []);

  const loadSession = useCallback(
    async (session: SessionRow, subscribe: boolean) => {
      resetSearchState();
      updateSessionState(session);
      setStreamError(null);
      setLoading(true);
      setSessionTotal(0);
      setSessionLoaded(0);
      setSessionLoadingOlder(false);
      setSessionOlderError(null);
      sessionOffsetRef.current = 0;
      liveRowsRef.current = new Map();
      storedOrderRef.current = [];
      setRows([]);

      const token = ++searchRequestRef.current;
      const shouldSubscribe = subscribe && session.endedAtUnixMs === 0;
      let subscribed = false;
      try {
        // Subscribe before fetching the page so nothing captured between the
        // page query and the subscription is missed.
        if (shouldSubscribe) {
          const result = await window.htk.capture.subscribe({
            sessionId: session.id,
            filter: streamFilterRef.current,
          });
          liveSubscribedRef.current = result.ok;
          subscribed = result.ok;
          if (!result.ok) {
            setStreamError(result.error ?? 'Could not subscribe to live capture.');
          }
        } else {
          liveSubscribedRef.current = false;
          await window.htk.capture.unsubscribe();
        }
        reloadingRef.current = true;
        const page = await window.htk.capture.sessionExchanges({
          sessionId: session.id,
          limit: SESSION_PAGE_SIZE,
          offset: 0,
        });
        if (token !== searchRequestRef.current) return;
        applyStoredPage(page.exchanges, false);
        sessionOffsetRef.current = page.exchanges.length;
        setSessionTotal(page.total);
        setSessionLoaded(page.exchanges.length);
        setRows(sortRows(Array.from(liveRowsRef.current.values())));
      } catch (err) {
        if (token !== searchRequestRef.current) return;
        if (subscribed) {
          void window.htk.capture.unsubscribe().catch(() => undefined);
          liveSubscribedRef.current = false;
        }
        setError(describe(err));
      } finally {
        reloadingRef.current = false;
        if (token === searchRequestRef.current) setLoading(false);
      }
    },
    [applyStoredPage, resetSearchState, updateSessionState],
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
        // Always start the desktop capture session on connect (mirrors Flutter).
        active = await window.htk.sessions.start(defaultSessionName());
        list = await window.htk.sessions.list(30);
      } catch (err) {
        // An external daemon may already be recording; adopt that session.
        list = await window.htk.sessions.list(30);
        active = list.find((session) => session.endedAtUnixMs === 0) ?? null;
        if (!active) throw err;
      }
      if (token !== connectTokenRef.current) return;
      if (!list.some((session) => session.id === active.id)) {
        list = [active, ...list];
      }
      sessionsRef.current = list;
      setSessions(list);
      recordingSessionIdRef.current = active.id;
      setRecordingSessionId(active.id);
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
      liveSubscribedRef.current = false;
      void window.htk.capture.unsubscribe().catch(() => undefined);
      return;
    }
    void connect();
    return () => {
      connectTokenRef.current += 1;
      liveSubscribedRef.current = false;
      void window.htk.capture.unsubscribe().catch(() => undefined);
    };
  }, [daemon?.phase, daemon?.host, daemon?.port, connect]);

  useEffect(
    () => () => {
      if (flushTimerRef.current !== null) window.clearTimeout(flushTimerRef.current);
      if (sseFlushTimerRef.current !== null) window.clearTimeout(sseFlushTimerRef.current);
    },
    [],
  );

  const refresh = useCallback(async () => {
    if (!daemon || daemon.phase !== 'connected') return;
    setError(null);
    try {
      const list = await refreshSessionsList();
      const current = activeSessionRef.current;
      if (searchingRef.current && searchQueryRef.current) {
        const query = searchQueryRef.current;
        const filter = searchFilterRef.current;
        // Retrigger the daemon search after refreshing.
        const request = ++searchRequestRef.current;
        const page = await window.htk.capture.search(buildSearchParams(query, filter, 0));
        if (request !== searchRequestRef.current) return;
        searchRowsRef.current = new Map(page.exchanges.map((row) => [row.id, row]));
        searchOffsetRef.current = SEARCH_PAGE_SIZE;
        setSearchTotal(page.total);
        setSearchLoaded(page.exchanges.length);
        setRows(sortRows(Array.from(searchRowsRef.current.values())));
        return;
      }
      if (current) {
        const updated = list.find((session) => session.id === current.id) ?? current;
        await loadSession(updated, updated.endedAtUnixMs === 0 && updated.id === recordingSessionIdRef.current);
      } else {
        const recording = list.find((session) => session.id === recordingSessionIdRef.current);
        if (recording) await loadSession(recording, true);
      }
    } catch (err) {
      setError(describe(err));
    }
  }, [daemon, loadSession, refreshSessionsList]);

  const selectSession = useCallback(
    async (session: SessionRow) => {
      setError(null);
      setSessionBusy(true);
      try {
        const latest = sessionsRef.current.find((item) => item.id === session.id) ?? session;
        await loadSession(latest, latest.endedAtUnixMs === 0);
      } finally {
        setSessionBusy(false);
      }
    },
    [loadSession],
  );

  const newSession = useCallback(
    async (name?: string) => {
      if (!daemon || daemon.phase !== 'connected' || sessionBusy) return;
      setSessionBusy(true);
      setError(null);
      try {
        const previousId = recordingSessionIdRef.current;
        if (previousId) {
          await window.htk.sessions.stop(previousId);
          liveSubscribedRef.current = false;
          await window.htk.capture.unsubscribe();
          recordingSessionIdRef.current = null;
          setRecordingSessionId(null);
        }
        const started = await window.htk.sessions.start(
          name && name.trim() ? name.trim() : defaultSessionName(),
        );
        const list = await refreshSessionsList();
        if (!list.some((session) => session.id === started.id)) {
          sessionsRef.current = [started, ...list];
          setSessions(sessionsRef.current);
        }
        recordingSessionIdRef.current = started.id;
        setRecordingSessionId(started.id);
        await loadSession(started, true);
      } catch (err) {
        setError(describe(err));
      } finally {
        setSessionBusy(false);
      }
    },
    [daemon, loadSession, refreshSessionsList, sessionBusy],
  );

  const stopSession = useCallback(async () => {
    if (sessionBusy) return;
    const active = activeSessionRef.current;
    const recordingId = recordingSessionIdRef.current;
    const targetId =
      recordingId ?? (active && active.endedAtUnixMs === 0 ? active.id : null);
    if (!targetId) return;
    setSessionBusy(true);
    setError(null);
    try {
      const stopped = await window.htk.sessions.stop(targetId);
      const viewingStopped = activeSessionRef.current?.id === targetId;
      if (viewingStopped) {
        liveSubscribedRef.current = false;
        await window.htk.capture.unsubscribe().catch(() => undefined);
      }
      const closed: SessionRow = {
        ...(viewingStopped ? active! : sessionsRef.current.find((s) => s.id === targetId) ?? stopped),
        ...stopped,
        state: 'closed',
        endedAtUnixMs: stopped.endedAtUnixMs || Date.now(),
      };
      recordingSessionIdRef.current = null;
      setRecordingSessionId(null);
      if (viewingStopped) updateSessionState(closed);
      try {
        const list = await refreshSessionsList();
        if (viewingStopped) {
          const updated = list.find((session) => session.id === targetId);
          if (updated) updateSessionState({ ...updated, state: 'closed', endedAtUnixMs: updated.endedAtUnixMs || closed.endedAtUnixMs });
        }
      } catch (err) {
        setError(describe(err));
      }
    } catch (err) {
      setError(describe(err));
    } finally {
      setSessionBusy(false);
    }
  }, [refreshSessionsList, sessionBusy, updateSessionState]);

  const pauseSession = useCallback(async () => {
    const id = recordingSessionIdRef.current;
    if (!id || sessionBusy) return;
    setSessionBusy(true);
    setError(null);
    try {
      const updated = await window.htk.sessions.pause();
      const merged: SessionRow = {
        ...(sessionsRef.current.find((s) => s.id === updated.id) ?? updated),
        ...updated,
        state: updated.state || 'paused',
      };
      sessionBusyGuard(merged, setSessions, sessionsRef, updateSessionState, activeSessionRef);
      recordingSessionIdRef.current = merged.id;
      setRecordingSessionId(merged.id);
      await refreshSessionsList().catch((err) => setError(describe(err)));
    } catch (err) {
      setError(describe(err));
    } finally {
      setSessionBusy(false);
    }
  }, [refreshSessionsList, sessionBusy, updateSessionState]);

  const resumeSession = useCallback(async () => {
    const id = recordingSessionIdRef.current;
    if (!id || sessionBusy) return;
    setSessionBusy(true);
    setError(null);
    try {
      const updated = await window.htk.sessions.resume();
      const merged: SessionRow = {
        ...(sessionsRef.current.find((s) => s.id === updated.id) ?? updated),
        ...updated,
        state: updated.state || 'recording',
      };
      sessionBusyGuard(merged, setSessions, sessionsRef, updateSessionState, activeSessionRef);
      recordingSessionIdRef.current = merged.id;
      setRecordingSessionId(merged.id);
      await refreshSessionsList().catch((err) => setError(describe(err)));
    } catch (err) {
      setError(describe(err));
    } finally {
      setSessionBusy(false);
    }
  }, [refreshSessionsList, sessionBusy, updateSessionState]);

  const togglePause = useCallback(async () => {
    const id = recordingSessionIdRef.current;
    if (!id || sessionBusy) return;
    const current =
      sessionsRef.current.find((session) => session.id === id) ??
      (activeSessionRef.current?.id === id ? activeSessionRef.current : null);
    if (current && current.endedAtUnixMs !== 0) return;
    if (current?.state === 'paused') await resumeSession();
    else await pauseSession();
  }, [pauseSession, resumeSession, sessionBusy]);

  const renameSession = useCallback(
    async (sessionId: string, name: string) => {
      const trimmed = name.trim();
      if (!trimmed) throw new Error('Session name must not be empty');
      setError(null);
      try {
        const updated = await window.htk.sessions.rename(sessionId, trimmed);
        const list = await refreshSessionsList();
        const merged =
          list.find((session) => session.id === updated.id) ??
          ({ ...(sessionsRef.current.find((s) => s.id === sessionId) ?? updated), ...updated } as SessionRow);
        if (activeSessionRef.current?.id === sessionId) {
          updateSessionState(merged);
        }
      } catch (err) {
        setError(describe(err));
        throw err;
      }
    },
    [refreshSessionsList, updateSessionState],
  );

  const deleteSession = useCallback(
    async (sessionId: string) => {
      const target = sessionsRef.current.find((session) => session.id === sessionId);
      if (sessionId === recordingSessionIdRef.current || (target && target.endedAtUnixMs === 0)) {
        throw new Error('The active session cannot be deleted');
      }
      setError(null);
      try {
        await window.htk.sessions.delete(sessionId);
        const list = await refreshSessionsList();
        if (activeSessionRef.current?.id === sessionId) {
          const fallbackId = recordingSessionIdRef.current;
          const fallback = list.find((session) => session.id === fallbackId) ?? null;
          if (fallback) {
            await loadSession(fallback, true);
          } else {
            activeSessionRef.current = null;
            setActiveSession(null);
            liveRowsRef.current = new Map();
            storedOrderRef.current = [];
            setRows([]);
            setSessionTotal(0);
            setSessionLoaded(0);
            liveSubscribedRef.current = false;
            await window.htk.capture.unsubscribe().catch(() => undefined);
          }
        }
      } catch (err) {
        setError(describe(err));
        throw err;
      }
    },
    [loadSession, refreshSessionsList],
  );

  const exportSession = useCallback(
    async (sessionId?: string): Promise<string | null> => {
      const id = sessionId ?? activeSessionRef.current?.id;
      if (!id) throw new Error('No session selected to export');
      setError(null);
      try {
        const blob = await window.htk.capture.exportSession(id);
        if (!blob.blobId) throw new Error('The daemon returned an empty HAR export');
        const data = await window.htk.capture.blob(blob.blobId);
        const session =
          sessionsRef.current.find((item) => item.id === id) ??
          (activeSessionRef.current?.id === id ? activeSessionRef.current : null);
        const name = `htk-${safeHarName(session?.name || id)}.har`;
        const path = await window.htk.dialogs.saveFile(name, data.base64);
        return path;
      } catch (err) {
        setError(describe(err));
        throw err;
      }
    },
    [],
  );

  const importHar = useCallback(async (): Promise<SessionRow | null> => {
    setError(null);
    try {
      const picked = await window.htk.dialogs.openFile([{ name: 'HAR', extensions: ['har', 'json'] }]);
      if (!picked) return null;
      const text = new TextDecoder('utf-8').decode(decodeBase64(picked.base64));
      const imported = await window.htk.capture.importHar(text, picked.name);
      let list = await refreshSessionsList();
      if (!list.some((session) => session.id === imported.id)) {
        list = [imported, ...list];
        sessionsRef.current = list;
        setSessions(list);
      }
      const latest = list.find((session) => session.id === imported.id) ?? imported;
      await loadSession(latest, false);
      return latest;
    } catch (err) {
      setError(describe(err));
      throw err;
    }
  }, [loadSession, refreshSessionsList]);

  const mergeLivePage = useCallback((exchanges: ExchangeRow[]) => {
    let added = 0;
    for (const row of exchanges) {
      if (!liveRowsRef.current.has(row.id)) {
        liveRowsRef.current.set(row.id, row);
        added += 1;
      }
    }
    return added;
  }, []);

  const loadOlderSession = useCallback(async () => {
    const session = activeSessionRef.current;
    if (!session || searchingRef.current || sessionLoadingOlder) return;
    if (sessionOffsetRef.current >= sessionTotal) return;
    const offset = sessionOffsetRef.current;
    setSessionLoadingOlder(true);
    setSessionOlderError(null);
    const request = ++searchRequestRef.current;
    try {
      const page = await window.htk.capture.sessionExchanges({
        sessionId: session.id,
        limit: SESSION_PAGE_SIZE,
        offset,
      });
      if (request !== searchRequestRef.current || activeSessionRef.current?.id !== session.id) return;
      if (searchingRef.current) return;
      mergeLivePage(page.exchanges);
      for (const row of page.exchanges) storedOrderRef.current.push(row.id);
      sessionOffsetRef.current = offset + page.exchanges.length;
      setSessionTotal(page.total);
      setSessionLoaded(Math.min(sessionOffsetRef.current, page.total || sessionOffsetRef.current));
      publishLiveRows();
    } catch (err) {
      if (request === searchRequestRef.current) setSessionOlderError(describe(err));
    } finally {
      if (request === searchRequestRef.current) setSessionLoadingOlder(false);
    }
  }, [mergeLivePage, publishLiveRows, sessionLoadingOlder, sessionTotal]);

  const jumpToSession = useCallback(
    async (oneBased: number): Promise<string | null> => {
      const session = activeSessionRef.current;
      if (!session || searchingRef.current || oneBased < 1 || sessionTotal === 0) return null;
      if (oneBased > sessionTotal) return null;
      const target = oneBased - 1; // 0 = oldest
      const request = ++searchRequestRef.current;
      setSessionLoadingOlder(true);
      setSessionOlderError(null);
      try {
        let total = sessionTotal;
        let loaded = sessionOffsetRef.current;
        while (loaded < total && target < total - loaded) {
          const offset = loaded;
          const page = await window.htk.capture.sessionExchanges({
            sessionId: session.id,
            limit: SESSION_PAGE_SIZE,
            offset,
          });
          if (request !== searchRequestRef.current || activeSessionRef.current?.id !== session.id) return null;
          if (searchingRef.current) return null;
          const added = mergeLivePage(page.exchanges);
          for (const row of page.exchanges) storedOrderRef.current.push(row.id);
          total = page.total;
          loaded = offset + page.exchanges.length;
          sessionOffsetRef.current = loaded;
          setSessionTotal(total);
          setSessionLoaded(Math.min(loaded, total || loaded));
          if (added === 0 && page.exchanges.length === 0) break;
        }
        if (request !== searchRequestRef.current) return null;
        const firstLoaded = total - Math.min(loaded, total);
        if (target < firstLoaded) return null;
        // storedOrder is newest-first and oneBased counts from the oldest, so
        // the requested row sits at index (total - oneBased) in the newest
        // loaded window.
        const index = total - oneBased;
        const rowId = storedOrderRef.current[index];
        if (rowId) {
          publishLiveRows();
          return rowId;
        }
        return null;
      } catch (err) {
        if (request === searchRequestRef.current) setSessionOlderError(describe(err));
        return null;
      } finally {
        if (request === searchRequestRef.current) setSessionLoadingOlder(false);
      }
    },
    [mergeLivePage, publishLiveRows, sessionTotal],
  );

  const searchFallbackRef = useRef(false);
  searchFallbackRef.current = searchFallback;

  const clearSearchInternal = useCallback(async () => {
    const wasSearching =
      searchingRef.current ||
      searchQueryRef.current !== null ||
      searchFallbackRef.current ||
      searchRowsRef.current.size > 0;
    if (!wasSearching) return;
    searchRequestRef.current += 1;
    searchingRef.current = false;
    searchQueryRef.current = null;
    searchFilterRef.current = { ...EMPTY_CAPTURE_FILTER };
    searchOffsetRef.current = 0;
    searchRowsRef.current = new Map();
    setSearching(false);
    setSearchQuery(null);
    setSearchError(null);
    setSearchFallback(false);
    setSearchTotal(0);
    setSearchLoaded(0);
    setSearchLoadingMore(false);
    setRows(sortRows(Array.from(liveRowsRef.current.values())));
  }, []);

  const search = useCallback(
    async (rawQuery: string, filter?: CaptureFilterState) => {
      const query = rawQuery.trim();
      const activeFilter = filter ?? { ...EMPTY_CAPTURE_FILTER };
      if (!query) {
        await clearSearchInternal();
        return;
      }
      const request = ++searchRequestRef.current;
      searchFilterRef.current = activeFilter;
      searchQueryRef.current = query;
      if (!daemonConnectedRef.current) {
        // Offline fallback: keep the live rows and let the page filter locally.
        searchingRef.current = false;
        setSearching(false);
        setSearchQuery(query);
        setSearchTotal(0);
        setSearchLoaded(0);
        setSearchFallback(true);
        setSearchError('Daemon is not connected; filtering loaded rows locally.');
        publishLiveRows();
        return;
      }
      try {
        const page = await window.htk.capture.search(buildSearchParams(query, activeFilter, 0));
        if (request !== searchRequestRef.current) return;
        searchRowsRef.current = new Map(page.exchanges.map((row) => [row.id, row]));
        searchOffsetRef.current = SEARCH_PAGE_SIZE;
        searchingRef.current = true;
        setSearching(true);
        setSearchQuery(query);
        setSearchError(null);
        setSearchFallback(false);
        setSearchTotal(page.total);
        setSearchLoaded(page.exchanges.length);
        setSearchLoadingMore(false);
        setRows(sortRows(Array.from(searchRowsRef.current.values())));
      } catch (err) {
        if (request !== searchRequestRef.current) return;
        searchingRef.current = false;
        setSearching(false);
        setSearchQuery(query);
        setSearchError(describe(err));
        setSearchFallback(true);
        setSearchTotal(0);
        setSearchLoaded(0);
        publishLiveRows();
      }
    },
    [clearSearchInternal, publishLiveRows],
  );

  const clearSearch = useCallback(async () => {
    await clearSearchInternal();
  }, [clearSearchInternal]);

  const loadMoreSearch = useCallback(async () => {
    const query = searchQueryRef.current;
    if (!query || !searchingRef.current || searchLoadingMore) return;
    if (searchOffsetRef.current >= searchTotal) return;
    const request = searchRequestRef.current;
    const offset = searchOffsetRef.current;
    setSearchLoadingMore(true);
    setSearchError(null);
    try {
      const page = await window.htk.capture.search(
        buildSearchParams(query, searchFilterRef.current, offset),
      );
      if (request !== searchRequestRef.current || searchQueryRef.current !== query) return;
      let added = 0;
      for (const row of page.exchanges) {
        if (!searchRowsRef.current.has(row.id)) {
          searchRowsRef.current.set(row.id, row);
          added += 1;
        }
      }
      searchOffsetRef.current = offset + SEARCH_PAGE_SIZE;
      setSearchTotal(page.total);
      setSearchLoaded((value) => value + added);
      setRows(sortRows(Array.from(searchRowsRef.current.values())));
    } catch (err) {
      if (request === searchRequestRef.current) setSearchError(describe(err));
    } finally {
      if (request === searchRequestRef.current) setSearchLoadingMore(false);
    }
  }, [searchLoadingMore, searchTotal]);

  const setStreamFilter = useCallback((filter?: CaptureStreamFilter) => {
    streamFilterRef.current = filter;
    const session = activeSessionRef.current;
    if (!session || session.endedAtUnixMs !== 0 || !liveSubscribedRef.current) return;
    void window.htk.capture
      .subscribe({ sessionId: session.id, filter })
      .then((result) => {
        if (!result.ok) setStreamError(result.error ?? 'Could not update the live capture filter.');
        else setStreamError(null);
      })
      .catch((err: unknown) => setStreamError(describe(err)));
  }, []);

  const liveSseEventsFor = useCallback((exchangeId: string): SseEventRow[] => {
    return liveSseRef.current.get(exchangeId) ?? [];
  }, []);

  // Derived from state so renders stay consistent.
  const recordingSession = recordingSessionId
    ? sessions.find((session) => session.id === recordingSessionId) ?? null
    : null;
  const connected = daemon?.phase === 'connected';
  const sessionLive = Boolean(
    connected &&
      activeSession &&
      activeSession.endedAtUnixMs === 0 &&
      activeSession.id === recordingSessionId,
  );
  const sessionPaused =
    activeSession?.state === 'paused' ||
    (sessionLive && recordingSession?.state === 'paused');
  const sessionLabel =
    activeSession?.name || (activeSession ? activeSession.id.slice(0, 12) : '');
  const hasOlderSession =
    !searching && activeSession !== null && sessionLoaded < sessionTotal;
  const hasMoreSearch = searching && searchLoaded < searchTotal;
  const sessionState: 'none' | 'recording' | 'paused' | 'closed' = !activeSession
    ? 'none'
    : activeSession.endedAtUnixMs > 0
      ? 'closed'
      : sessionPaused
        ? 'paused'
        : 'recording';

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
    recordingSessionId,
    sessionLive,
    sessionPaused,
    sessionLabel,
    pauseSession,
    resumeSession,
    renameSession,
    deleteSession,
    exportSession,
    importHar,
    sessionTotal,
    sessionLoaded,
    hasOlderSession,
    sessionLoadingOlder,
    sessionOlderError,
    loadOlderSession,
    jumpToSession,
    searching,
    searchQuery,
    searchError,
    searchFallback,
    searchTotal,
    searchLoaded,
    hasMoreSearch,
    searchLoadingMore,
    search,
    loadMoreSearch,
    clearSearch,
    setStreamFilter,
    sseRevision,
    liveSseEventsFor,
    sessionState,
  };
}

function buildSearchParams(
  query: string,
  filter: CaptureFilterState,
  offset: number,
): SearchExchangesParams {
  const method = methodFilterParam(filter.method);
  const statusClass = statusFilterClass(filter.status);
  const hostContains = filter.host.trim();
  return {
    query,
    ...(method ? { method } : {}),
    ...(statusClass ? { statusClass } : {}),
    ...(hostContains ? { hostContains } : {}),
    limit: SEARCH_PAGE_SIZE,
    offset,
  };
}

function sessionBusyGuard(
  updated: SessionRow,
  setSessions: (value: SessionRow[] | ((previous: SessionRow[]) => SessionRow[])) => void,
  sessionsRef: { current: SessionRow[] },
  updateSessionState: (session: SessionRow) => void,
  activeSessionRef: { current: SessionRow | null },
): void {
  const list = sessionsRef.current.map((session) =>
    session.id === updated.id ? { ...session, ...updated } : session,
  );
  if (!list.some((session) => session.id === updated.id)) list.unshift(updated);
  sessionsRef.current = list;
  setSessions(list);
  if (activeSessionRef.current?.id === updated.id) updateSessionState(updated);
}

// Re-export for callers that want to restore a persisted filter from JSON.
export { captureFilterFromJson };
