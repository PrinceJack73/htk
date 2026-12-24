import { useCallback, useEffect, useRef, useState } from 'react';
import { CirclePause, RefreshCw } from 'lucide-react';
import type { DaemonState, PausedRequest } from '@shared/contract';
import { MethodPill } from '@/components/htk/MethodPill';
import { StatusDot } from '@/components/htk/StatusDot';
import { PausedEditor } from '@/components/paused/PausedEditor';
import {
  buildPausedResolvePayload,
  isResponsePause,
  type PausedDraft,
} from '@/components/paused/paused-model';
import { HtkButton } from '@/components/rules/ui';
import { formatClock } from '@/lib/format';
import {
  autoResumeNonMatchingPauses,
  clonePauseConditions,
  isPauseConditionsEmpty,
  loadPauseConditionStore,
  pauseConditionKey,
  type PauseConditions,
} from '@/lib/pause-conditions';
import {
  createEmptyRule,
  parseRulesForLoad,
  type CaptureRule,
} from '@/lib/rules-model';
import { cn } from '@/lib/utils';

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function DirectionBadge({ direction }: { direction: string }) {
  const response = direction.toLowerCase().includes('response');
  return (
    <span
      className={cn(
        'inline-flex h-[18px] shrink-0 items-center rounded-[3px] px-1.5 font-mono text-[9px] font-medium uppercase leading-none',
        response
          ? 'bg-[color-mix(in_srgb,var(--htk-info)_15%,transparent)] text-[var(--htk-info)]'
          : 'bg-[color-mix(in_srgb,var(--htk-warn)_15%,transparent)] text-[var(--htk-warn)]',
      )}
    >
      {response ? 'response' : 'request'}
    </span>
  );
}

export function PausedPage({
  daemon,
  onCountChange,
}: {
  daemon: DaemonState | null;
  onCountChange?: (count: number) => void;
}) {
  const connected = daemon?.phase === 'connected';
  const [items, setItems] = useState<PausedRequest[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [pollError, setPollError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [conditionsByRule, setConditionsByRule] = useState<
    Record<string, PauseConditions>
  >({});
  const [timeoutSecs, setTimeoutSecs] = useState<number | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const onCountChangeRef = useRef(onCountChange);
  onCountChangeRef.current = onCountChange;
  const pollBusyRef = useRef(false);
  const resolvedIdsRef = useRef<Set<string>>(new Set());
  const rulesByNameRef = useRef<Record<string, CaptureRule>>({});
  const rulesLoadedAtRef = useRef(0);
  const rulesBusyRef = useRef(false);
  const previousCountRef = useRef(0);

  const loadPauseRules = useCallback(async (): Promise<Record<string, CaptureRule>> => {
    let rules: CaptureRule[] = [];
    try {
      const json = await window.htk.rules.get();
      const loaded = parseRulesForLoad(json);
      rules = loaded.error === null ? loaded.rules : [];
    } catch {
      // Fall back to the local condition store below.
      rules = [];
    }
    const stored = await loadPauseConditionStore();
    const byName: Record<string, CaptureRule> = {};
    const conditionsByName: Record<string, PauseConditions> = {};
    for (const rule of rules) {
      const storedConditions = stored[pauseConditionKey(rule.name)];
      const effective =
        storedConditions && !isPauseConditionsEmpty(storedConditions)
          ? clonePauseConditions(storedConditions)
          : rule.pauseConditions && !isPauseConditionsEmpty(rule.pauseConditions)
            ? clonePauseConditions(rule.pauseConditions)
            : null;
      byName[rule.name] = { ...rule, pauseConditions: effective };
      if (effective) conditionsByName[rule.name] = clonePauseConditions(effective);
    }
    if (rules.length === 0) {
      for (const [name, conditions] of Object.entries(stored)) {
        if (isPauseConditionsEmpty(conditions)) continue;
        const cloned = clonePauseConditions(conditions);
        byName[name] = { ...createEmptyRule(name), pauseConditions: cloned };
        conditionsByName[name] = cloned;
      }
    }
    setConditionsByRule(conditionsByName);
    return byName;
  }, []);

  const refreshRules = useCallback(
    async (force: boolean): Promise<Record<string, CaptureRule>> => {
      if (rulesBusyRef.current) return rulesByNameRef.current;
      if (
        !force &&
        rulesLoadedAtRef.current > 0 &&
        Date.now() - rulesLoadedAtRef.current < 2000
      ) {
        return rulesByNameRef.current;
      }
      rulesBusyRef.current = true;
      try {
        const map = await loadPauseRules();
        rulesByNameRef.current = map;
        rulesLoadedAtRef.current = Date.now();
        return map;
      } finally {
        rulesBusyRef.current = false;
      }
    },
    [loadPauseRules],
  );

  const refresh = useCallback(async () => {
    if (!connected) {
      setItems([]);
      setSelectedId(null);
      setPollError(null);
      onCountChangeRef.current?.(0);
      return;
    }
    if (pollBusyRef.current) return;
    pollBusyRef.current = true;
    try {
      const next = await window.htk.paused.list();
      setPollError(null);
      let remaining = next;
      if (next.length > 0) {
        const force = next.length !== previousCountRef.current;
        previousCountRef.current = next.length;
        const rulesMap = await refreshRules(force);
        const outcome = await autoResumeNonMatchingPauses(
          next,
          rulesMap,
          resolvedIdsRef.current,
          (id) => window.htk.paused.resolve({ id, continueRequest: true }),
        );
        remaining = outcome.remaining;
        if (outcome.resolvedIds.length > 0) {
          setStatus(
            `Auto-resumed ${outcome.resolvedIds.length} pause${
              outcome.resolvedIds.length === 1 ? '' : 's'
            } · conditions not met`,
          );
        }
        if (outcome.failure) setActionError(outcome.failure);
      } else {
        previousCountRef.current = 0;
      }
      setItems(remaining);
      onCountChangeRef.current?.(remaining.length);
      setSelectedId((current) => {
        if (current && remaining.some((item) => item.id === current)) return current;
        return remaining[0]?.id ?? null;
      });
    } catch (err) {
      setPollError(describeError(err));
    } finally {
      pollBusyRef.current = false;
    }
  }, [connected, refreshRules]);

  useEffect(() => {
    if (!connected) {
      setItems([]);
      setSelectedId(null);
      setPollError(null);
      setActionError(null);
      setStatus(null);
      setLoading(false);
      pollBusyRef.current = false;
      resolvedIdsRef.current = new Set();
      rulesByNameRef.current = {};
      rulesLoadedAtRef.current = 0;
      rulesBusyRef.current = false;
      previousCountRef.current = 0;
      onCountChangeRef.current?.(0);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void refresh().finally(() => {
      if (!cancelled) setLoading(false);
    });
    const timer = window.setInterval(() => {
      if (!cancelled) void refresh();
    }, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [connected, refresh]);

  // Desktop-side breakpoint conditions, keyed by rule name.
  useEffect(() => {
    if (!connected) {
      setConditionsByRule({});
      return;
    }
    let cancelled = false;
    void loadPauseConditionStore()
      .then((loaded) => {
        if (!cancelled) setConditionsByRule(loaded);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [connected]);

  // Best-effort pause timeout from the daemon settings document.
  useEffect(() => {
    if (!connected) {
      setTimeoutSecs(null);
      return;
    }
    const settings = window.htk?.settings;
    if (!settings || typeof settings.get !== 'function') return;
    let cancelled = false;
    void settings
      .get()
      .then((document) => {
        if (cancelled) return;
        try {
          const parsed: unknown = JSON.parse(document);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
          const raw = (parsed as Record<string, unknown>).pause_timeout_secs;
          const value =
            typeof raw === 'number'
              ? raw
              : typeof raw === 'string'
                ? Number(raw)
                : Number.NaN;
          if (Number.isFinite(value) && value > 0) {
            setTimeoutSecs(Math.trunc(value));
          }
        } catch {
          // Malformed/older settings documents simply omit the countdown.
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [connected]);

  useEffect(() => {
    if (!connected || items.length === 0) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [connected, items.length]);

  const selected = items.find((item) => item.id === selectedId) ?? null;
  const bannerError = actionError ?? pollError;

  const resolve = async (
    request: PausedRequest,
    draft: PausedDraft,
    continueRequest: boolean,
  ) => {
    if (busyId !== null) return;
    setActionError(null);
    setStatus(null);
    setBusyId(request.id);
    try {
      const payload = buildPausedResolvePayload(request, draft, continueRequest);
      await window.htk.paused.resolve(payload);
      await refresh();
    } catch (err) {
      setActionError(describeError(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-[var(--htk-canvas)]">
      <div className="flex h-11 shrink-0 items-center gap-3 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3">
        <CirclePause size={15} className="shrink-0 text-[var(--htk-warn)]" />
        <div className="min-w-0">
          <div className="truncate text-[13px] font-semibold text-[var(--htk-text-primary)]">
            Paused exchanges
          </div>
          <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-[var(--htk-text-tertiary)]">
            <StatusDot
              color={connected ? 'var(--htk-warn)' : 'var(--htk-text-tertiary)'}
            />
            <span className="truncate">
              {connected
                ? `${items.length} waiting for a decision`
                : 'Daemon offline'}
            </span>
          </div>
        </div>
        <HtkButton
          className="ml-auto"
          icon={
            <RefreshCw
              size={12}
              className={cn(loading && 'animate-spin')}
            />
          }
          disabled={!connected}
          onClick={() => void refresh()}
        >
          Refresh
        </HtkButton>
      </div>
      {bannerError ? (
        <div className="max-h-28 shrink-0 overflow-auto whitespace-pre-wrap border-b border-[color-mix(in_srgb,var(--htk-danger)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-danger)_8%,transparent)] px-3 py-2 font-mono text-[11px] text-[var(--htk-danger)]">
          {bannerError}
        </div>
      ) : null}
      {status ? (
        <div className="shrink-0 border-b border-[color-mix(in_srgb,var(--htk-signal)_30%,transparent)] bg-[var(--htk-signal-dim)] px-3 py-1.5 font-mono text-[11px] text-[var(--htk-signal)]">
          {status}
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1">
        <div className="w-[300px] shrink-0 overflow-auto border-r border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
          {items.length === 0 ? (
            <div className="p-4 text-center">
              <div className="text-[12px] text-[var(--htk-text-tertiary)]">
                {!connected
                  ? 'Waiting for the daemon.'
                  : loading
                    ? 'Loading paused exchanges…'
                    : 'Nothing paused'}
              </div>
              {connected && !loading ? (
                <div className="mt-1 font-mono text-[10.5px] leading-4 text-[var(--htk-text-tertiary)]">
                  Add a rule with pause_request or pause_response to hold an
                  exchange here.
                </div>
              ) : null}
            </div>
          ) : (
            items.map((item) => {
              const response = isResponsePause(item);
              const active = item.id === selectedId;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setSelectedId(item.id);
                    setActionError(null);
                  }}
                  className={cn(
                    'relative block w-full border-b border-[var(--htk-hairline)] px-2 py-1.5 text-left outline-none transition-colors duration-75',
                    active
                      ? 'bg-[color-mix(in_srgb,var(--htk-warn)_10%,transparent)]'
                      : 'hover:bg-[var(--htk-raised)]/70 focus-visible:bg-[var(--htk-raised)]',
                  )}
                >
                  {active ? (
                    <span className="absolute inset-y-0 left-0 w-[2px] bg-[var(--htk-warn)]" />
                  ) : null}
                  <div className="flex items-center gap-1.5">
                    <MethodPill method={item.method} />
                    <DirectionBadge direction={item.direction} />
                    {response && item.status > 0 ? (
                      <span className="htk-numeric text-[10px] text-[var(--htk-text-secondary)]">
                        {item.status}
                      </span>
                    ) : null}
                    <span className="ml-auto shrink-0 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                      {formatClock(item.pausedAtUnixMs)}
                    </span>
                  </div>
                  <div className="htk-data mt-1 truncate text-[11px] text-[var(--htk-text-primary)]">
                    {item.url}
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                    {item.ruleName || '—'} · {item.bodyBytes} B
                  </div>
                </button>
              );
            })
          )}
        </div>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {selected ? (
            <PausedEditor
              key={selected.id}
              request={selected}
              busy={busyId === selected.id}
              timeoutSecs={timeoutSecs}
              now={now}
              conditions={conditionsByRule[selected.ruleName] ?? null}
              onResolve={(draft, continueRequest) =>
                void resolve(selected, draft, continueRequest)
              }
            />
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-0.5 p-6 text-center">
              <div className="text-[12px] text-[var(--htk-text-tertiary)]">
                Select a paused exchange
              </div>
              <div className="font-mono text-[10.5px] text-[var(--htk-text-tertiary)]">
                Refresh to pick up new breakpoints.
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
