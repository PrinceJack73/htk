import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  Bookmark,
  ChevronDown,
  Copy,
  FilterX,
  Globe,
  Play,
  Plus,
  RefreshCw,
  Search,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import type { AppInfo, DaemonState, ExchangeRow } from '@shared/contract';
import { Hairline } from '@/components/htk/Hairline';
import { StatusDot } from '@/components/htk/StatusDot';
import { SelectMenu } from '@/components/htk/SelectMenu';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/motion/context-menu';
import { CaptureGroupRow } from '@/components/capture/CaptureGroupRow';
import { CaptureRow } from '@/components/capture/CaptureRow';
import { CaptureInspector, type CapturedApiDraft } from '@/components/capture/Inspector';
import { SessionsDialog } from '@/components/capture/SessionsDialog';
import {
  ActionButton,
  CaptureDialog,
  EmptyState,
  InlineError,
  InlineNote,
  SectionLabel,
  inputClass,
} from '@/components/capture/ui';
import { useBlobCache } from '@/components/capture/useBlobCache';
import {
  EMPTY_CAPTURE_FILTER,
  METHOD_FILTERS,
  STATUS_FILTERS,
  annotationKey,
  captureFilterSummary,
  filterExchanges,
  isAnnotationEmpty,
  isCaptureFilterActive,
  methodFilterLabel,
  normalizeTag,
  parseAnnotationsDocument,
  parseSavedViews,
  pruneInvalidTags,
  serializeAnnotationsDocument,
  serializeSavedViews,
  sessionTagKeys,
  statusFilterLabel,
  statusFilterSample,
  tagCountsForSession,
  tagsByExchangeId,
  type CaptureFilterState,
  type ExchangeAnnotation,
  type SavedView,
} from '@/lib/capture-filter';
import {
  buildCurlCommand,
  headersToRecord,
  parseJarCookies,
  steppedSelection,
  withJarCookieHeader,
} from '@/lib/capture-request';
import {
  buildCaptureList,
  captureDomainStats,
  captureGroupDomain,
  type CaptureDomainStats,
} from '@/lib/capture-groups';
import { parseProtoSchema, type ProtoSchema } from '@/lib/capture-proto';
import {
  captureAnnotationForTarget,
  exchangeFingerprint,
  sharedTagsByFingerprint,
} from '@/lib/shared-notes';
import { useSharedNotes } from '@/lib/use-shared-notes';
import type { CaptureWorkspace } from '@/lib/use-capture';
import { formatBytes, splitUrl, statusTone } from '@/lib/format';
import { cn } from '@/lib/utils';

export type { CapturedApiDraft };

export interface CapturePageProps {
  workspace: CaptureWorkspace;
  daemon: DaemonState | null;
  /** Optional bridge to the API client page for the "Send to API" action. */
  onSendToApi?: (draft: CapturedApiDraft) => void | Promise<void>;
  /** Increment to open the sessions overlay from the command palette. */
  openSessionsSignal?: number;
  /** Keeps the shell informed about the selected exchange. */
  onSelectionChange?: (row: ExchangeRow | null) => void;
  /** Selects an exchange opened from another view (e.g. the API WebSocket workspace). */
  focusExchangeId?: string | null;
  onFocusExchangeConsumed?: () => void;
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message.replace(/^Error invoking remote method '[^']+': /, '');
  }
  return String(error);
}

export function CapturePage({
  workspace,
  daemon,
  onSendToApi,
  openSessionsSignal,
  onSelectionChange,
  focusExchangeId,
  onFocusExchangeConsumed,
}: CapturePageProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<CaptureFilterState>({
    ...EMPTY_CAPTURE_FILTER,
    tags: [],
  });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [views, setViews] = useState<SavedView[]>([]);
  const [viewsOpen, setViewsOpen] = useState(false);
  const [viewsError, setViewsError] = useState<string | null>(null);
  const [viewName, setViewName] = useState('');
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [annotations, setAnnotations] = useState<Record<string, ExchangeAnnotation>>({});
  const [storageError, setStorageError] = useState<string | null>(null);
  const [protoSource, setProtoSource] = useState('');
  const [protoMessage, setProtoMessage] = useState('');
  const [protoSchema, setProtoSchema] = useState<ProtoSchema | null>(null);
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [rowMessage, setRowMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [jumpValue, setJumpValue] = useState('');
  const [jumpError, setJumpError] = useState<string | null>(null);
  const [pendingRevealId, setPendingRevealId] = useState<string | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const [groupSeenCounts, setGroupSeenCounts] = useState<Map<string, number>>(() => new Map());
  const [activityNow, setActivityNow] = useState(() => Date.now());

  const listRef = useRef<HTMLDivElement>(null);
  const rowMessageTimer = useRef<number | null>(null);
  const annotationsRef = useRef<Record<string, ExchangeAnnotation>>({});
  annotationsRef.current = annotations;
  const searchInputRef = useRef<HTMLInputElement>(null);
  const filterRef = useRef(filter);
  filterRef.current = filter;
  const focusRefreshRef = useRef<Set<string>>(new Set());
  const fullGroupStatsRef = useRef<Map<string, CaptureDomainStats>>(new Map());

  const blobCache = useBlobCache();
  const sharedNotes = useSharedNotes();
  const sharedNotesState = sharedNotes.snapshot.state;
  const sharedNotesEnabled = sharedNotes.snapshot.enabled;
  const sharedTags = useMemo(
    () => sharedTagsByFingerprint(sharedNotesState),
    [sharedNotesState],
  );
  const activeSessionId = workspace.activeSession?.id ?? null;
  const online = daemon?.phase === 'connected';

  // -------------------------------------------------------------------------
  // Persistence: annotations, views, proto schema, app info
  // -------------------------------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    void window.htk.storage
      .read('annotations.json')
      .then((raw) => {
        if (!cancelled) setAnnotations(parseAnnotationsDocument(raw));
      })
      .catch((err: unknown) => {
        if (!cancelled) setStorageError(`Could not load annotations.json: ${describeError(err)}`);
      });
    void window.htk.storage
      .read('views.json')
      .then((raw) => {
        if (!cancelled) setViews(parseSavedViews(raw));
      })
      .catch((err: unknown) => {
        if (!cancelled) setViewsError(`Could not load views.json: ${describeError(err)}`);
      });
    void window.htk.storage
      .read('proto-schema.json')
      .then((raw) => {
        if (cancelled || !raw) return;
        try {
          const parsed = JSON.parse(raw) as { source?: unknown; message?: unknown };
          const source = typeof parsed.source === 'string' ? parsed.source : '';
          const message = typeof parsed.message === 'string' ? parsed.message : '';
          setProtoSource(source);
          setProtoMessage(message);
          if (source.trim()) {
            try {
              setProtoSchema(parseProtoSchema(source));
            } catch {
              setProtoSchema(null);
            }
          }
        } catch {
          // Malformed schema file: the dialog can re-import it.
        }
      })
      .catch(() => undefined);
    void window.htk.app
      .info()
      .then((info) => {
        if (!cancelled) setAppInfo(info);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  // -------------------------------------------------------------------------
  // Search debounce + session switching
  // -------------------------------------------------------------------------
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      void workspace.clearSearch();
      return;
    }
    const timer = window.setTimeout(() => {
      void workspace.search(query, filterRef.current);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [query, filter.method, filter.status, filter.host, workspace.search, workspace.clearSearch]);

  useEffect(() => {
    const timer = window.setInterval(() => setActivityNow(Date.now()), 10_000);
    return () => window.clearInterval(timer);
  }, []);

  const previousSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (previousSessionRef.current === activeSessionId) return;
    const hadPrevious = previousSessionRef.current !== null;
    previousSessionRef.current = activeSessionId;
    if (hadPrevious || activeSessionId !== null) {
      setSelectedId(null);
      setQuery('');
      setJumpValue('');
      setJumpError(null);
      setExpandedGroups(new Set());
      setGroupSeenCounts(new Map());
      fullGroupStatsRef.current = new Map();
    }
  }, [activeSessionId]);

  useEffect(() => {
    setFilter((current) => {
      if (current.tags.length === 0) return current;
      const next = pruneInvalidTags(current.tags, annotations, activeSessionId);
      if (next.length === current.tags.length) return current;
      return { ...current, tags: next };
    });
  }, [annotations, activeSessionId]);

  useEffect(() => {
    if (!focusExchangeId) return;
    if (workspace.rows.some((row) => row.id === focusExchangeId)) {
      setQuery('');
      setFilter({ ...EMPTY_CAPTURE_FILTER, tags: [] });
      void workspace.clearSearch();
      setSelectedId(focusExchangeId);
      setPendingRevealId(focusExchangeId);
      onFocusExchangeConsumed?.();
      return;
    }
    if (!focusRefreshRef.current.has(focusExchangeId)) {
      focusRefreshRef.current.add(focusExchangeId);
      void workspace.refresh();
    }
  }, [
    focusExchangeId,
    workspace.rows,
    workspace.refresh,
    workspace.clearSearch,
    onFocusExchangeConsumed,
  ]);

  // -------------------------------------------------------------------------
  // Filtering
  // -------------------------------------------------------------------------
  const tagCounts = useMemo(
    () => tagCountsForSession(annotations, activeSessionId),
    [annotations, activeSessionId],
  );
  const tagsByExchange = useMemo(() => tagsByExchangeId(annotations), [annotations]);
  const tagsOfRow = useCallback(
    (row: ExchangeRow): string[] => {
      const shared = sharedTags.get(exchangeFingerprint(row));
      if (activeSessionId) {
        const exact = annotations[annotationKey(activeSessionId, row.id)];
        if (exact) return exact.tags;
        if (!workspace.searching) return shared ?? [];
      }
      return tagsByExchange.get(row.id) ?? shared ?? [];
    },
    [annotations, activeSessionId, workspace.searching, tagsByExchange, sharedTags],
  );
  const computedTagCounts = useMemo(() => {
    const map = new Map<string, { tag: string; count: number }>();
    for (const item of tagCounts) {
      map.set(item.key, { tag: item.tag, count: item.count });
    }
    const addList = (tags: Iterable<string>) => {
      const seen = new Set<string>();
      for (const raw of tags) {
        const tag = raw.trim();
        if (!tag) continue;
        const key = normalizeTag(tag);
        if (seen.has(key)) continue;
        seen.add(key);
        const existing = map.get(key);
        if (existing) existing.count += 1;
        else map.set(key, { tag, count: 1 });
      }
    };
    // Shared-only tags on loaded rows, plus fallback tags for cross-session
    // search results that are not covered by tagCountsForSession.
    for (const row of workspace.rows) {
      const exact = activeSessionId
        ? annotations[annotationKey(activeSessionId, row.id)]
        : undefined;
      if (exact) continue;
      const shared = sharedTags.get(exchangeFingerprint(row));
      if (shared && shared.length > 0) {
        addList(shared);
        continue;
      }
      const fallback = tagsByExchange.get(row.id);
      if (fallback && fallback.length > 0) addList(fallback);
    }
    return Array.from(map.entries())
      .map(([key, value]) => ({ key, tag: value.tag, count: value.count }))
      .sort((a, b) => a.key.localeCompare(b.key));
  }, [
    tagCounts,
    workspace.rows,
    annotations,
    activeSessionId,
    sharedTags,
    tagsByExchange,
  ]);

  const filtered = useMemo(
    () =>
      filterExchanges(workspace.rows, filter, {
        query,
        includeQuery: !workspace.searching,
        tagsOf: tagsOfRow,
      }),
    [workspace.rows, filter, query, workspace.searching, tagsOfRow],
  );

  const listItems = useMemo(() => {
    if (!workspace.searching) {
      const stats = captureDomainStats(workspace.rows);
      fullGroupStatsRef.current = stats;
      return buildCaptureList(workspace.rows, filtered, {
        expandedDomains: expandedGroups,
        domainStats: stats,
      });
    }
    // Server search replaces `rows` with only the matches. Keep the full-capture
    // groups we saw before the search so a 1-2 match domain stays grouped.
    const merged = new Map(fullGroupStatsRef.current);
    for (const [domain, stats] of captureDomainStats(workspace.rows)) {
      const existing = merged.get(domain);
      if (!existing) {
        merged.set(domain, stats);
      } else if (stats.totalCount > existing.totalCount) {
        merged.set(domain, {
          domain,
          totalCount: stats.totalCount,
          errorCount: Math.max(existing.errorCount, stats.errorCount),
          totalBytes: Math.max(existing.totalBytes, stats.totalBytes),
          lastSeenAt: Math.max(existing.lastSeenAt, stats.lastSeenAt),
        });
      }
    }
    return buildCaptureList(workspace.rows, filtered, {
      expandedDomains: expandedGroups,
      domainStats: merged,
    });
  }, [workspace.rows, workspace.searching, filtered, expandedGroups]);

  useEffect(() => {
    setGroupSeenCounts((previous) => {
      let next: Map<string, number> | null = null;
      for (const item of listItems) {
        if (item.kind !== 'group') continue;
        const domain = item.group.domain;
        const seen = previous.get(domain);
        if (seen === undefined || expandedGroups.has(domain)) {
          if (seen !== item.group.totalCount) {
            if (!next) next = new Map(previous);
            next.set(domain, item.group.totalCount);
          }
        }
      }
      return next ?? previous;
    });
  }, [listItems, expandedGroups]);

  const toggleGroup = useCallback((domain: string, totalCount: number) => {
    setExpandedGroups((previous) => {
      const next = new Set(previous);
      if (next.has(domain)) next.delete(domain);
      else next.add(domain);
      return next;
    });
    setGroupSeenCounts((previous) => {
      if (previous.get(domain) === totalCount) return previous;
      const next = new Map(previous);
      next.set(domain, totalCount);
      return next;
    });
  }, []);

  const selectedRow = useMemo(
    () => (selectedId ? workspace.rows.find((row) => row.id === selectedId) ?? null : null),
    [workspace.rows, selectedId],
  );
  useEffect(() => {
    if (openSessionsSignal && openSessionsSignal > 0) setSessionsOpen(true);
  }, [openSessionsSignal]);

  useEffect(() => {
    onSelectionChange?.(selectedRow ?? null);
  }, [onSelectionChange, selectedRow]);

  useEffect(() => {
    const focus = () => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    };
    const clear = () => {
      setQuery('');
      setFilter((current) => ({ ...current, method: 'any', status: 'any', host: '', tags: [] }));
      void workspace.clearSearch();
    };
    const openSessions = () => setSessionsOpen(true);
    window.addEventListener('htk-capture-focus-search', focus);
    window.addEventListener('htk-capture-clear-search', clear);
    window.addEventListener('htk-capture-open-sessions', openSessions);
    return () => {
      window.removeEventListener('htk-capture-focus-search', focus);
      window.removeEventListener('htk-capture-clear-search', clear);
      window.removeEventListener('htk-capture-open-sessions', openSessions);
    };
  }, [workspace]);

  const selectedLocalAnnotation = selectedRow
    ? annotations[annotationKey(activeSessionId ?? '', selectedRow.id)]
    : undefined;
  const selectedSharedAnnotation =
    selectedRow && sharedNotesEnabled
      ? captureAnnotationForTarget(
          sharedNotesState,
          exchangeFingerprint(selectedRow),
        )
      : null;
  const selectedAnnotation: ExchangeAnnotation = selectedLocalAnnotation ??
    selectedSharedAnnotation ?? {
      note: '',
      tags: [],
    };

  useEffect(() => {
    if (
      focusExchangeId &&
      workspace.rows.some((row) => row.id === focusExchangeId)
    ) {
      return;
    }
    if (selectedId && workspace.rows.some((row) => row.id === selectedId)) return;
    const next = filtered[0]?.id ?? workspace.rows[0]?.id ?? null;
    setSelectedId(next);
  }, [focusExchangeId, selectedId, workspace.rows, filtered]);

  // -------------------------------------------------------------------------
  // Virtualization + keyboard navigation + jump reveal
  // -------------------------------------------------------------------------
  const virtualizer = useVirtualizer({
    count: listItems.length,
    getScrollElement: () => listRef.current,
    estimateSize: (index) => (listItems[index]?.kind === 'group' ? 32 : 28),
    getItemKey: (index) => listItems[index]?.key ?? index,
    overscan: 16,
  });
  const selectableRows = useMemo(
    () => listItems.flatMap((item) => (item.kind === 'row' ? [item.row] : [])),
    [listItems],
  );

  useEffect(() => {
    if (!pendingRevealId) return;
    const targetRow = workspace.rows.find((row) => row.id === pendingRevealId);
    if (targetRow) {
      const domain = captureGroupDomain(targetRow);
      const groupItem = listItems.find(
        (item) => item.kind === 'group' && item.group.domain === domain,
      );
      if (groupItem && !expandedGroups.has(domain)) {
        setExpandedGroups((previous) => {
          if (previous.has(domain)) return previous;
          const next = new Set(previous);
          next.add(domain);
          return next;
        });
        return;
      }
    }
    const index = listItems.findIndex(
      (item) => item.kind === 'row' && item.row.id === pendingRevealId,
    );
    if (index >= 0) {
      virtualizer.scrollToIndex(index, { align: 'center' });
      setPendingRevealId(null);
    } else if (!targetRow) {
      setPendingRevealId(null);
    }
  }, [pendingRevealId, listItems, expandedGroups, workspace.rows, virtualizer]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const delta =
        event.key === 'ArrowDown' || event.key === 'j'
          ? 1
          : event.key === 'ArrowUp' || event.key === 'k'
            ? -1
            : 0;
      if (!delta) return;
      if (viewsOpen || sessionsOpen || selectableRows.length === 0) return;
      event.preventDefault();
      const currentIndex = selectableRows.findIndex((row) => row.id === selectedId);
      const nextIndex = steppedSelection({
        current: currentIndex,
        delta,
        count: selectableRows.length,
      });
      if (nextIndex < 0) return;
      const next = selectableRows[nextIndex];
      setSelectedId(next.id);
      const itemIndex = listItems.findIndex(
        (item) => item.kind === 'row' && item.row.id === next.id,
      );
      if (itemIndex >= 0) virtualizer.scrollToIndex(itemIndex, { align: 'auto' });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [listItems, selectableRows, selectedId, viewsOpen, sessionsOpen, virtualizer]);

  useEffect(
    () => () => {
      if (rowMessageTimer.current !== null) window.clearTimeout(rowMessageTimer.current);
    },
    [],
  );

  // -------------------------------------------------------------------------
  // Action helpers
  // -------------------------------------------------------------------------
  const showRowMessage = useCallback((text: string, error = false) => {
    setRowMessage({ text, error });
    if (rowMessageTimer.current !== null) window.clearTimeout(rowMessageTimer.current);
    rowMessageTimer.current = null;
    if (!error) {
      rowMessageTimer.current = window.setTimeout(() => setRowMessage(null), 2400);
    }
  }, []);

  const saveAnnotation = useCallback(
    async (rowId: string, note: string, tags: string[]) => {
      const key = annotationKey(activeSessionId ?? '', rowId);
      const annotation: ExchangeAnnotation = { note: note.trim(), tags };
      const next = { ...annotationsRef.current };
      if (isAnnotationEmpty(annotation)) delete next[key];
      else next[key] = annotation;
      await window.htk.storage.write('annotations.json', serializeAnnotationsDocument(next));
      annotationsRef.current = next;
      setAnnotations(next);
      if (sharedNotesEnabled) {
        const row = workspace.rows.find((item) => item.id === rowId) ?? selectedRow;
        if (row) {
          await sharedNotes.saveCaptureAnnotation(
            exchangeFingerprint(row),
            annotation.note,
            annotation.tags,
          );
        }
      }
    },
    [activeSessionId, sharedNotesEnabled, sharedNotes, workspace.rows, selectedRow],
  );

  const applyProtoSchema = useCallback(async (source: string, message: string) => {
    const schema = parseProtoSchema(source);
    await window.htk.storage.write(
      'proto-schema.json',
      JSON.stringify({ source, message }, null, 2),
    );
    setProtoSource(source);
    setProtoMessage(message);
    setProtoSchema(schema);
  }, []);

  const persistViews = async (next: SavedView[]): Promise<boolean> => {
    setViewsError(null);
    try {
      await window.htk.storage.write('views.json', serializeSavedViews(next));
      setViews(next);
      return true;
    } catch (err) {
      setViewsError(`Could not write views.json: ${describeError(err)}`);
      return false;
    }
  };

  const saveCurrentView = async () => {
    const name = viewName.trim();
    if (!name) {
      setViewsError('View name must not be empty.');
      return;
    }
    const next: SavedView[] = [
      ...views.filter((view) => view.name !== name),
      { name, filter: { ...filter, tags: [...filter.tags] } },
    ];
    if (await persistViews(next)) setViewName('');
  };

  const applyView = (view: SavedView) => {
    const valid = sessionTagKeys(annotations, activeSessionId);
    const tags = view.filter.tags.filter((tag) => valid.has(normalizeTag(tag)));
    setFilter({ ...view.filter, tags });
    setViewsOpen(false);
  };

  const clearAllFilters = () => {
    setQuery('');
    setFilter({ ...EMPTY_CAPTURE_FILTER, tags: [] });
    setJumpError(null);
    void workspace.clearSearch();
  };

  const clearSearch = () => {
    setQuery('');
    void workspace.clearSearch();
  };

  const submitJump = async () => {
    const value = Number.parseInt(jumpValue.trim(), 10);
    if (!Number.isFinite(value) || value < 1 || value > workspace.sessionTotal) {
      setJumpError(`Enter a request number between 1 and ${workspace.sessionTotal}.`);
      return;
    }
    setJumpError(null);
    setQuery('');
    setFilter({ ...EMPTY_CAPTURE_FILTER, tags: [] });
    const rowId = await workspace.jumpToSession(value);
    if (!rowId) {
      setJumpError('Could not load that request from the session store.');
      return;
    }
    setSelectedId(rowId);
    setPendingRevealId(rowId);
  };

  const copyRowUrl = async (row: ExchangeRow) => {
    try {
      await navigator.clipboard.writeText(row.url);
      showRowMessage('Copied URL');
    } catch (err) {
      showRowMessage(`Copy failed: ${describeError(err)}`, true);
    }
  };

  const copyRowCurl = async (row: ExchangeRow) => {
    try {
      await navigator.clipboard.writeText(
        buildCurlCommand({
          method: row.method,
          url: row.url,
          headers: headersToRecord(row.requestHeaders),
        }),
      );
      showRowMessage('Copied cURL');
    } catch (err) {
      showRowMessage(`Copy failed: ${describeError(err)}`, true);
    }
  };

  const replayRow = async (row: ExchangeRow) => {
    try {
      const result = await window.htk.capture.replay({ exchangeId: row.id });
      showRowMessage(
        result.status > 0
          ? `Replay → ${result.status} in ${Math.round(result.durationMs)} ms`
          : 'Replay sent',
      );
    } catch (err) {
      showRowMessage(`Replay failed: ${describeError(err)}`, true);
    }
  };

  const sendRowToApi = async (row: ExchangeRow) => {
    if (!onSendToApi) return;
    try {
      const bodyBase64 = row.requestBody?.blobId
        ? await blobCache.fetchBlobBase64(row.requestBody.blobId)
        : '';
      const host = splitUrl(row.url).host;
      let headers = row.requestHeaders;
      try {
        const raw = await window.htk.storage.read('cookies.json');
        headers = withJarCookieHeader(headers, host, parseJarCookies(raw));
      } catch {
        // A missing or unreadable jar must not block Send to API.
      }
      await onSendToApi({ method: row.method, url: row.url, headers, bodyBase64 });
      showRowMessage('Sent to API client');
    } catch (err) {
      showRowMessage(`Send to API failed: ${describeError(err)}`, true);
    }
  };

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------
  const filtersActive = isCaptureFilterActive(filter);
  const anyFilterActive = filtersActive || query.trim().length > 0;
  const showSearchBanner =
    workspace.searching ||
    workspace.searchError !== null ||
    workspace.searchFallback ||
    workspace.searchQuery !== null;
  const hasPagingBar = Boolean(
    !workspace.searching &&
      activeSessionId &&
      workspace.sessionTotal > 0 &&
      (workspace.sessionTotal > 500 ||
        workspace.sessionLoaded < workspace.sessionTotal ||
        workspace.sessionLoadingOlder ||
        workspace.sessionOlderError),
  );
  const sessionState = workspace.activeSession
    ? workspace.activeSession.endedAtUnixMs > 0
      ? 'closed'
      : workspace.activeSession.state || 'recording'
    : 'none';
  const sessionColor =
    sessionState === 'recording'
      ? 'var(--htk-signal)'
      : sessionState === 'paused'
        ? 'var(--htk-warn)'
        : sessionState === 'closed'
          ? 'var(--htk-text-tertiary)'
          : 'var(--htk-info)';
  const visibleGroupCount = listItems.reduce(
    (count, item) => count + (item.kind === 'group' ? 1 : 0),
    0,
  );

  return (
    <div className="flex h-full min-h-0 min-w-0">
      <div className="flex min-h-0 min-w-0 flex-col" style={{ flex: '61 1 0%' }}>
        {/* Row 1: search, views, sessions */}
        <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-2">
          <div className="relative flex h-7 min-w-0 flex-1 items-center">
            <Search
              size={13}
              className={cn(
                'pointer-events-none absolute left-2',
                workspace.searching ? 'text-[var(--htk-signal)]' : 'text-[var(--htk-text-tertiary)]',
              )}
            />
            <input
              id="capture-search"
              ref={searchInputRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  setQuery('');
                  void workspace.clearSearch();
                  event.currentTarget.blur();
                }
                if (event.key === 'Enter') {
                  event.preventDefault();
                  if (query.trim()) void workspace.search(query, filterRef.current);
                }
              }}
              placeholder="Search URL, headers, trailers…"
              spellCheck={false}
              className={cn(
                'h-7 w-full rounded-md border bg-[var(--htk-canvas)] pl-7 pr-16 font-mono text-[12px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)]',
                workspace.searching
                  ? 'border-[color-mix(in_srgb,var(--htk-signal)_55%,transparent)]'
                  : 'border-[var(--htk-hairline)] focus:border-[var(--htk-border-strong)]',
              )}
            />
            {query ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={clearSearch}
                className="absolute right-2 flex h-5 w-5 items-center justify-center rounded text-[var(--htk-text-tertiary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
              >
                <X size={11} />
              </button>
            ) : (
              <kbd className="pointer-events-none absolute right-2 rounded border border-[var(--htk-hairline)] px-1 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                ⌘F
              </kbd>
            )}
          </div>
          {anyFilterActive ? (
            <ActionButton kind="quiet" onClick={clearAllFilters} title="Clear filters">
              <FilterX size={12} /> Clear
            </ActionButton>
          ) : null}
          <ActionButton
            kind="quiet"
            onClick={() => {
              setViewsError(null);
              setViewsOpen(true);
            }}
            title="Saved views"
          >
            <Bookmark size={11} /> Views{views.length > 0 ? ` (${views.length})` : ''}
          </ActionButton>
          <button
            type="button"
            onClick={() => setSessionsOpen(true)}
            className="inline-flex h-6 max-w-[150px] shrink-0 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2 font-mono text-[11px] text-[var(--htk-text-secondary)] outline-none hover:border-[var(--htk-border-strong)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
            title="Sessions, import/export HAR"
          >
            <StatusDot color={sessionColor} size={5} />
            <span className="min-w-0 truncate">{workspace.sessionLabel || 'Sessions'}</span>
            <ChevronDown size={11} className="shrink-0 text-[var(--htk-text-tertiary)]" />
          </button>
        </div>

        {/* Row 2: method/status/host/tag filters */}
        <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-2">
          <SelectMenu
            ariaLabel="Method filter"
            value={filter.method}
            onChange={(value) =>
              setFilter((current) => ({
                ...current,
                method: value as CaptureFilterState['method'],
              }))
            }
            options={METHOD_FILTERS.map((method) => ({
              value: method,
              label: methodFilterLabel(method),
            }))}
            className="h-6 shrink-0 pl-2 pr-1.5 font-mono text-[10px] text-[var(--htk-text-secondary)]"
            itemClassName="font-mono text-[10px]"
          />
          <SelectMenu
            ariaLabel="Status filter"
            value={filter.status}
            onChange={(value) =>
              setFilter((current) => ({
                ...current,
                status: value as CaptureFilterState['status'],
              }))
            }
            options={STATUS_FILTERS.map((status) => ({
              value: status,
              label: status === 'any' ? 'All status' : statusFilterLabel(status),
            }))}
            className="h-6 shrink-0 pl-2 pr-1.5 font-mono text-[10px] text-[var(--htk-text-secondary)]"
            itemClassName="font-mono text-[10px]"
            trailing={
              <span
                aria-hidden="true"
                className="col-start-2 row-start-1 h-1.5 w-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: statusTone(statusFilterSample(filter.status)) }}
              />
            }
          />
          <input
            value={filter.host}
            onChange={(event) =>
              setFilter((current) => ({ ...current, host: event.target.value }))
            }
            placeholder="Host filter…"
            spellCheck={false}
            aria-label="Host filter"
            className="h-6 w-[112px] min-w-[70px] shrink-0 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 font-mono text-[10px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)]"
          />
          {filtersActive ? (
            <span className="hidden shrink-0 font-mono text-[10px] text-[var(--htk-text-tertiary)] xl:inline">
              {captureFilterSummary(filter)}
            </span>
          ) : null}
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto scrollbar-hide">
            {computedTagCounts.length > 0 ? (
              <>
                <span className="shrink-0 font-mono text-[10px] text-[var(--htk-text-tertiary)]">#</span>
                {computedTagCounts.map((tag) => {
                  const selected = filter.tags.some(
                    (current) => normalizeTag(current) === tag.key,
                  );
                  return (
                    <button
                      key={tag.key}
                      type="button"
                      onClick={() =>
                        setFilter((current) => {
                          const exists = current.tags.some(
                            (item) => normalizeTag(item) === tag.key,
                          );
                          const nextTags = exists
                            ? current.tags.filter((item) => normalizeTag(item) !== tag.key)
                            : [...current.tags, tag.tag];
                          return { ...current, tags: nextTags };
                        })
                      }
                      className={cn(
                        'inline-flex h-5 shrink-0 items-center gap-1 rounded-full border px-1.5 font-mono text-[10px] outline-none transition-colors',
                        selected
                          ? 'border-[color-mix(in_srgb,var(--htk-signal)_45%,transparent)] bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                          : 'border-[var(--htk-hairline)] text-[var(--htk-text-secondary)] hover:text-[var(--htk-text-primary)]',
                      )}
                    >
                      {tag.tag}
                      <span className="text-[var(--htk-text-tertiary)]">{tag.count}</span>
                    </button>
                  );
                })}
                {filter.tags.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => setFilter((current) => ({ ...current, tags: [] }))}
                    className="shrink-0 font-mono text-[10px] text-[var(--htk-text-tertiary)] hover:text-[var(--htk-text-primary)]"
                  >
                    Clear tags
                  </button>
                ) : null}
              </>
            ) : null}
          </div>
        </div>

        {/* Column header */}
        <div className="flex h-6 shrink-0 items-center border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] pl-3 pr-1 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
          <span className="w-[92px] shrink-0">Time</span>
          <span className="w-[54px] shrink-0">Method</span>
          <span className="w-[6px] shrink-0" />
          <span className="w-[48px] shrink-0">Status</span>
          <span className="min-w-0 flex-1">Host / Path</span>
          <span className="w-[46px] shrink-0">Hints</span>
          <span className="w-[58px] shrink-0 text-right">Size</span>
          <span className="w-[66px] shrink-0 text-right">Duration</span>
          <span className="ml-0.5 w-5 shrink-0" />
        </div>

        {/* Search banner */}
        {showSearchBanner ? (
          <div className="flex h-[30px] shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3">
            <Search size={12} className="shrink-0 text-[var(--htk-text-tertiary)]" />
            {workspace.searchError ? (
              <span
                className="min-w-0 flex-1 truncate font-mono text-[11px]"
                style={{ color: workspace.searchFallback ? 'var(--htk-danger)' : 'var(--htk-text-secondary)' }}
                title={workspace.searchError}
              >
                Search failed: {workspace.searchError}
                {workspace.searchFallback ? ' · showing local matches from loaded rows' : ''}
              </span>
            ) : (
              <>
                <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--htk-text-secondary)]">
                  Search “{workspace.searchQuery ?? query}”
                </span>
                {workspace.searching ? (
                  <span className="shrink-0 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                    {workspace.searchLoaded} of {workspace.searchTotal}{' '}
                    {workspace.searchTotal === 1 ? 'match' : 'matches'}
                  </span>
                ) : null}
              </>
            )}
            <ActionButton kind="quiet" onClick={clearSearch}>
              Clear
            </ActionButton>
          </div>
        ) : null}

        {/* Search paging or session paging bar */}
        {workspace.hasMoreSearch ? (
          <div className="flex h-7 shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-3">
            <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
              {workspace.searchLoaded} of {workspace.searchTotal} matches
            </span>
            <ActionButton
              kind="quiet"
              disabled={workspace.searchLoadingMore}
              onClick={() => void workspace.loadMoreSearch()}
            >
              {workspace.searchLoadingMore ? 'Loading…' : 'Load more'}
            </ActionButton>
          </div>
        ) : hasPagingBar ? (
          <div className="shrink-0 border-b border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-3 py-1">
            <div className="flex h-5 items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                {workspace.sessionLoaded} of {workspace.sessionTotal} stored requests
              </span>
              {workspace.hasOlderSession || workspace.sessionLoadingOlder ? (
                <ActionButton
                  kind="quiet"
                  disabled={workspace.sessionLoadingOlder}
                  onClick={() => void workspace.loadOlderSession()}
                >
                  {workspace.sessionLoadingOlder ? 'Loading…' : 'Load older'}
                </ActionButton>
              ) : null}
            </div>
            <div className="flex h-6 items-center justify-end gap-1.5">
              <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                Go to request #
              </span>
              <input
                value={jumpValue}
                onChange={(event) => setJumpValue(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void submitJump();
                }}
                inputMode="numeric"
                placeholder="1"
                aria-label="Go to request number"
                className="h-[22px] w-[58px] rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-1.5 text-right font-mono text-[10px] text-[var(--htk-text-primary)] outline-none focus:border-[var(--htk-border-strong)]"
              />
              <ActionButton
                kind="quiet"
                disabled={workspace.sessionLoadingOlder}
                onClick={() => void submitJump()}
              >
                Go
              </ActionButton>
              <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                of {workspace.sessionTotal}
              </span>
            </div>
            {jumpError || workspace.sessionOlderError ? (
              <div className="pb-0.5 font-mono text-[10px] text-[var(--htk-danger)]">
                {jumpError ?? workspace.sessionOlderError}
              </div>
            ) : null}
          </div>
        ) : null}
        {workspace.searching && workspace.searchError ? (
          <div className="shrink-0 border-b border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-3 py-1 font-mono text-[10px] text-[var(--htk-danger)]">
            {workspace.searchError}
          </div>
        ) : null}

        {/* List */}
        <div ref={listRef} className="min-h-0 flex-1 overflow-auto" role="listbox" aria-label="Captured requests">
          {!online && workspace.rows.length === 0 ? (
            <EmptyState
              title="Waiting for the daemon"
              detail={daemon?.message || 'The local daemon is not connected.'}
              action={
                <ActionButton
                  kind="outline"
                  onClick={() => void window.htk.daemon.ensureRunning().catch((err: unknown) => showRowMessage(describeError(err), true))}
                >
                  <RefreshCw size={11} /> Retry connection
                </ActionButton>
              }
            />
          ) : workspace.loading && workspace.rows.length === 0 ? (
            <EmptyState title="Loading captured traffic…" detail="" />
          ) : workspace.rows.length === 0 ? (
            workspace.searching || workspace.searchQuery !== null ? (
              <EmptyState
                title="No matches"
                detail="Nothing stored matches that query yet."
                action={
                  <ActionButton kind="outline" onClick={clearSearch}>
                    Clear search
                  </ActionButton>
                }
              />
            ) : workspace.sessionPaused || workspace.activeSession?.state === 'paused' ? (
              <EmptyState
                title="Capture paused"
                detail="Recording is paused. Resume to capture new traffic."
                action={
                  <ActionButton
                    kind="signal"
                    disabled={workspace.sessionBusy}
                    onClick={() => void workspace.togglePause()}
                  >
                    <Play size={11} /> Resume
                  </ActionButton>
                }
              />
            ) : (
              <EmptyState
                title="Waiting for traffic"
                detail="Point a client at the system proxy, or send a request through the proxy to see it here."
              />
            )
          ) : filtered.length === 0 ? (
            <EmptyState
              title="No requests match the filters"
              detail="Adjust the method, status, host or tag filter, or clear them to see all captured traffic."
              action={
                <ActionButton kind="outline" onClick={clearAllFilters}>
                  Clear filters
                </ActionButton>
              }
            />
          ) : (
            <div style={{ height: `${virtualizer.getTotalSize()}px`, position: 'relative' }}>
              {virtualizer.getVirtualItems().map((virtual) => {
                const item = listItems[virtual.index];
                if (!item) return null;
                const position = {
                  position: 'absolute' as const,
                  top: 0,
                  left: 0,
                  width: '100%',
                  transform: `translateY(${virtual.start}px)`,
                };
                if (item.kind === 'group') {
                  const seen = groupSeenCounts.get(item.group.domain) ?? item.group.totalCount;
                  const newCount = item.group.expanded
                    ? 0
                    : Math.max(0, item.group.totalCount - seen);
                  return (
                    <div key={virtual.key} style={position}>
                      <CaptureGroupRow
                        group={item.group}
                        filtering={anyFilterActive || workspace.searchQuery !== null}
                        newCount={newCount}
                        nowMs={activityNow}
                        onToggle={() => toggleGroup(item.group.domain, item.group.totalCount)}
                      />
                    </div>
                  );
                }
                const row = item.row;
                return (
                  <div key={virtual.key} style={position}>
                    <ContextMenu>
                      <ContextMenuTrigger>
                        <CaptureRow
                          row={row}
                          selected={row.id === selectedId}
                          onSelect={() => setSelectedId(row.id)}
                        />
                      </ContextMenuTrigger>
                      <ContextMenuContent className="w-[224px]">
                        <ContextMenuLabel className="max-w-[200px] truncate px-3 pb-1 pt-1.5 font-mono text-[10px] font-normal normal-case tracking-normal text-[var(--htk-text-tertiary)]">
                          {row.method} {row.url}
                        </ContextMenuLabel>
                        <ContextMenuSeparator />
                        <ContextMenuItem
                          className="text-[12px]"
                          onSelect={() => void copyRowUrl(row)}
                        >
                          <Copy size={12} /> Copy URL
                        </ContextMenuItem>
                        <ContextMenuItem
                          className="text-[12px]"
                          onSelect={() => void copyRowCurl(row)}
                        >
                          <Copy size={12} /> Copy as cURL
                        </ContextMenuItem>
                        <ContextMenuItem
                          className="text-[12px]"
                          onSelect={() => void replayRow(row)}
                        >
                          <Play size={12} /> Replay
                        </ContextMenuItem>
                        {onSendToApi ? (
                          <ContextMenuItem
                            className="text-[12px]"
                            onSelect={() => void sendRowToApi(row)}
                          >
                            <Send size={12} /> Send to API client
                          </ContextMenuItem>
                        ) : null}
                        <ContextMenuSeparator />
                        <ContextMenuItem
                          className="text-[12px]"
                          onSelect={() => setSelectedId(row.id)}
                        >
                          <Globe size={12} /> Inspect
                        </ContextMenuItem>
                      </ContextMenuContent>
                    </ContextMenu>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Footer status */}
        <div className="flex h-6 shrink-0 items-center gap-3 border-t border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          <span className="shrink-0">
            {filtered.length} / {workspace.rows.length} requests
          </span>
          {visibleGroupCount > 0 ? (
            <span className="shrink-0 text-[var(--htk-text-tertiary)]">
              {visibleGroupCount} {visibleGroupCount === 1 ? 'site' : 'sites'}
            </span>
          ) : null}
          {workspace.sessionTotal > 0 ? (
            <span className="shrink-0 text-[var(--htk-text-tertiary)]">
              {workspace.sessionTotal} stored
            </span>
          ) : null}
          {workspace.droppedEvents > 0 ? (
            <span className="shrink-0 text-[var(--htk-warn)]">
              dropped {workspace.droppedEvents}
            </span>
          ) : null}
          {rowMessage ? (
            <span
              className="min-w-0 truncate"
              style={{ color: rowMessage.error ? 'var(--htk-danger)' : 'var(--htk-signal)' }}
              title={rowMessage.text}
            >
              {rowMessage.text}
            </span>
          ) : null}
          {workspace.error ? (
            <span className="min-w-0 truncate text-[var(--htk-danger)]" title={workspace.error}>
              {workspace.error}
            </span>
          ) : null}
          {storageError ? (
            <span className="min-w-0 truncate text-[var(--htk-danger)]" title={storageError}>
              {storageError}
            </span>
          ) : null}
          {workspace.streamError ? (
            <span className="min-w-0 truncate text-[var(--htk-warn)]" title={workspace.streamError}>
              {workspace.streamError}
            </span>
          ) : null}
          {viewsError && !viewsOpen ? (
            <span className="min-w-0 truncate text-[var(--htk-danger)]" title={viewsError}>
              {viewsError}
            </span>
          ) : null}
        </div>
      </div>

      <Hairline vertical />

      <div className="flex min-h-0 min-w-0 flex-col" style={{ flex: '39 1 0%' }}>
        <CaptureInspector
          workspace={workspace}
          row={selectedRow}
          rows={workspace.rows}
          daemon={daemon}
          session={workspace.activeSession}
          annotation={selectedAnnotation}
          onSaveAnnotation={saveAnnotation}
          blobCache={blobCache}
          protoSource={protoSource}
          protoSchema={protoSchema}
          protoMessage={protoMessage}
          onProtoSchemaApply={applyProtoSchema}
          onSelectExchange={(id) => {
            setSelectedId(id);
            setPendingRevealId(id);
          }}
          onSendToApi={onSendToApi}
          appInfo={appInfo}
        />
      </div>

      {/* Saved views dialog */}
      {viewsOpen ? (
        <CaptureDialog
          title="Saved views"
          subtitle="Named filter sets persisted in ~/.htk/views.json."
          icon={<Bookmark size={15} />}
          onClose={() => setViewsOpen(false)}
          className="w-[560px]"
        >
          <div className="space-y-3 p-4">
            {viewsError ? <InlineError>{viewsError}</InlineError> : null}
            <div className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-3">
              <SectionLabel className="mb-1.5">Save current filter</SectionLabel>
              <div className="mb-1.5 font-mono text-[11px] text-[var(--htk-text-secondary)]">
                {captureFilterSummary(filter)}
                {query.trim() ? ` · search “${query.trim()}”` : ''}
              </div>
              <div className="flex items-center gap-2">
                <input
                  value={viewName}
                  onChange={(event) => setViewName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void saveCurrentView();
                  }}
                  placeholder="View name"
                  className={inputClass}
                />
                <ActionButton kind="signal" onClick={() => void saveCurrentView()}>
                  <Plus size={11} /> Save view
                </ActionButton>
              </div>
            </div>
            <div>
              <SectionLabel className="mb-1.5">Views ({views.length})</SectionLabel>
              {views.length === 0 ? (
                <div className="rounded-md border border-[var(--htk-hairline)] px-3 py-4 text-center font-mono text-[11px] text-[var(--htk-text-tertiary)]">
                  No saved views yet.
                </div>
              ) : (
                <div className="divide-y divide-[var(--htk-hairline)] rounded-md border border-[var(--htk-hairline)]">
                  {views.map((view) => (
                    <div key={view.name} className="flex items-center gap-2 px-3 py-2">
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-mono text-[11px] text-[var(--htk-text-primary)]">
                          {view.name}
                        </div>
                        <div className="truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                          {captureFilterSummary(view.filter)}
                        </div>
                      </div>
                      <ActionButton kind="outline" onClick={() => applyView(view)}>
                        Apply
                      </ActionButton>
                      <button
                        type="button"
                        aria-label={`Delete view ${view.name}`}
                        onClick={() => {
                          void persistViews(views.filter((item) => item.name !== view.name));
                        }}
                        className="flex h-6 w-6 items-center justify-center rounded text-[var(--htk-text-tertiary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-danger)]"
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
            {viewsError === null ? (
              <InlineNote>
                Views store the method, status, host and tag filter; the search query stays local to the
                capture bar.
              </InlineNote>
            ) : null}
          </div>
        </CaptureDialog>
      ) : null}

      {sessionsOpen ? (
        <SessionsDialog workspace={workspace} onClose={() => setSessionsOpen(false)} />
      ) : null}
    </div>
  );
}

