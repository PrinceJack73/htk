import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  Download,
  FileJson,
  ListFilter,
  Plus,
  RefreshCw,
  Save,
  Undo2,
  Upload,
} from 'lucide-react';
import type { DaemonState } from '@shared/contract';
import { Hairline } from '@/components/htk/Hairline';
import { StatusDot } from '@/components/htk/StatusDot';
import { MatchTester } from '@/components/rules/MatchTester';
import { MocksPanel } from '@/components/rules/MocksPanel';
import { RuleEditor } from '@/components/rules/RuleEditor';
import { HtkButton, Segmented } from '@/components/rules/ui';
import {
  clonePauseConditions,
  isPauseConditionsEmpty,
  loadPauseConditionStore,
  pauseConditionKey,
  savePauseConditionStore,
  type PauseConditions,
} from '@/lib/pause-conditions';
import {
  cloneRule,
  createEmptyRule,
  decodeStandardBase64,
  encodeRules,
  parseRulesDocument,
  parseRulesForLoad,
  ruleListSummary,
  validateRule,
  type CaptureRule,
} from '@/lib/rules-model';
import { cn } from '@/lib/utils';

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatJsonText(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}

function decodeFileText(base64: string): string {
  const bytes = decodeStandardBase64(base64);
  if (bytes === null) throw new Error('Selected file is not valid base64');
  return new TextDecoder('utf-8').decode(bytes);
}

type RulesPanel = 'rules' | 'mocks';
type RulesMode = 'editor' | 'json';

export function RulesPage({ daemon }: { daemon: DaemonState | null }) {
  const connected = daemon?.phase === 'connected';
  const [panel, setPanel] = useState<RulesPanel>('rules');
  const [mode, setMode] = useState<RulesMode>('editor');
  const [rules, setRules] = useState<CaptureRule[]>([]);
  const [selectedIndex, setSelectedIndex] = useState(-1);
  const [savedDocument, setSavedDocument] = useState(() => encodeRules([]));
  const [rawText, setRawText] = useState(() => encodeRules([]));
  const [editorRevision, setEditorRevision] = useState(0);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [showTester, setShowTester] = useState(false);

  const load = useCallback(async () => {
    if (!connected) return;
    setLoading(true);
    setError(null);
    setStatus(null);
    try {
      const json = await window.htk.rules.get();
      const loaded = parseRulesForLoad(json);
      if (loaded.error !== null) throw new Error(loaded.error);
      const stored = await loadPauseConditionStore();
      const merged = loaded.rules.map((rule) => {
        const conditions = stored[pauseConditionKey(rule.name)];
        if (conditions && !isPauseConditionsEmpty(conditions)) {
          return { ...rule, pauseConditions: clonePauseConditions(conditions) };
        }
        return rule;
      });
      setRules(merged);
      setSelectedIndex(merged.length > 0 ? 0 : -1);
      setWarnings(loaded.warnings);
      const canonical = encodeRules(merged);
      setSavedDocument(canonical);
      setRawText(canonical);
      setEditorRevision((value) => value + 1);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setLoading(false);
    }
  }, [connected]);

  useEffect(() => {
    if (connected) void load();
  }, [connected, load]);

  const currentJson = useMemo(() => encodeRules(rules), [rules]);
  const rawParsed = useMemo(() => parseRulesDocument(rawText), [rawText]);
  const rawDirty = mode === 'json' && rawText !== currentJson;
  const effectiveRules = useMemo(() => {
    if (mode === 'json' && rawDirty && rawParsed.ok) return rawParsed.rules;
    return rules;
  }, [mode, rawDirty, rawParsed, rules]);

  const dirty = useMemo(() => {
    if (mode !== 'json') return currentJson !== savedDocument;
    if (rawText === currentJson) return currentJson !== savedDocument;
    if (rawParsed.ok) return encodeRules(rawParsed.rules) !== savedDocument;
    return rawText !== savedDocument;
  }, [mode, rawText, currentJson, rawParsed, savedDocument]);

  const activeWarnings = useMemo(() => {
    const unique = new Set(warnings);
    if (mode === 'json' && rawDirty) {
      for (const warning of rawParsed.warnings) unique.add(warning);
    }
    return Array.from(unique);
  }, [warnings, mode, rawDirty, rawParsed]);

  const liveRawProblems =
    mode === 'json' && rawDirty ? rawParsed.problems : [];
  const displayError =
    error ?? (liveRawProblems.length > 0 ? liveRawProblems.join('\n') : null);
  const rawInvalid = rawDirty && !rawParsed.ok;

  useEffect(() => {
    if (!dirty) return;
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty]);

  const resolveCurrentRules = useCallback(():
    | { ok: true; rules: CaptureRule[]; warnings?: string[] }
    | { ok: false; error: string } => {
    if (mode === 'json' && rawDirty) {
      if (!rawParsed.ok) {
        return {
          ok: false,
          error: rawParsed.problems.join('\n') || 'Invalid JSON',
        };
      }
      return { ok: true, rules: rawParsed.rules, warnings: rawParsed.warnings };
    }
    return { ok: true, rules };
  }, [mode, rawDirty, rawParsed, rules]);

  const reload = async () => {
    if (!connected || loading || saving) return;
    if (
      dirty &&
      !window.confirm('Discard unsaved rule changes and reload from the daemon?')
    ) {
      return;
    }
    await load();
  };

  const revert = () => {
    const parsed = parseRulesDocument(savedDocument);
    if (!parsed.ok) {
      setError(parsed.problems.join('\n'));
      return;
    }
    setRules(parsed.rules);
    setSelectedIndex((current) =>
      parsed.rules.length === 0
        ? -1
        : Math.min(Math.max(current, 0), parsed.rules.length - 1),
    );
    setRawText(savedDocument);
    setWarnings([]);
    setError(null);
    setStatus('Reverted unsaved changes');
    setEditorRevision((value) => value + 1);
  };

  const updateRule = (index: number, next: CaptureRule) => {
    setRules((current) => current.map((rule, i) => (i === index ? next : rule)));
    setError(null);
    setStatus(null);
  };

  const addRule = () => {
    const resolved = resolveCurrentRules();
    if (!resolved.ok) {
      setError(resolved.error);
      return;
    }
    const next = [...resolved.rules, createEmptyRule()];
    setRules(next);
    setSelectedIndex(next.length - 1);
    setMode('editor');
    setRawText(encodeRules(next));
    if (resolved.warnings) setWarnings(resolved.warnings);
    setError(null);
    setStatus(null);
    setEditorRevision((value) => value + 1);
  };

  const duplicateRule = (index: number) => {
    const source = rules[index];
    if (!source) return;
    const copy = cloneRule(source);
    copy.name = `${copy.name || 'Untitled rule'} copy`;
    if (copy.id !== '') {
      const ids = new Set(rules.map((rule) => rule.id));
      let candidate = `${copy.id}-copy`;
      let suffix = 2;
      while (ids.has(candidate)) {
        candidate = `${copy.id}-copy-${suffix}`;
        suffix += 1;
      }
      copy.id = candidate;
    }
    const next = [...rules];
    next.splice(index + 1, 0, copy);
    setRules(next);
    setSelectedIndex(index + 1);
    setError(null);
    setStatus(null);
    setRawText(encodeRules(next));
  };

  const deleteRule = (index: number) => {
    const next = rules.filter((_, i) => i !== index);
    setRules(next);
    setSelectedIndex((current) => {
      if (next.length === 0) return -1;
      if (current > index) return current - 1;
      return Math.min(index, next.length - 1);
    });
    setRawText(encodeRules(next));
    setError(null);
    setStatus(null);
    setEditorRevision((value) => value + 1);
  };

  const moveRule = (index: number, offset: number) => {
    const target = index + offset;
    if (target < 0 || target >= rules.length) return;
    const next = [...rules];
    const [rule] = next.splice(index, 1);
    next.splice(target, 0, rule);
    setRules(next);
    setSelectedIndex((current) => {
      if (current === index) return target;
      if (current === target) return index;
      return current;
    });
    setRawText(encodeRules(next));
    setError(null);
    setStatus(null);
  };

  const toggleEnabled = (index: number) => {
    setRules((current) =>
      current.map((rule, i) =>
        i === index ? { ...rule, enabled: !rule.enabled } : rule,
      ),
    );
    setError(null);
    setStatus(null);
  };

  const save = async () => {
    if (!connected || saving) return;
    const resolved = resolveCurrentRules();
    if (!resolved.ok) {
      setError(resolved.error);
      setStatus(null);
      return;
    }
    const nextRules = resolved.rules;
    const problems: string[] = [];
    for (let index = 0; index < nextRules.length; index += 1) {
      const rule = nextRules[index];
      for (const problem of validateRule(rule)) {
        problems.push(
          `Rule ${index + 1}${rule.name === '' ? '' : ` (${rule.name})`}: ${problem}`,
        );
      }
    }
    if (problems.length > 0) {
      setError(problems.join('\n'));
      setStatus(null);
      return;
    }
    const conditionsByName: Record<string, PauseConditions> = {};
    for (const rule of nextRules) {
      if (rule.pauseConditions && !isPauseConditionsEmpty(rule.pauseConditions)) {
        conditionsByName[pauseConditionKey(rule.name)] = clonePauseConditions(
          rule.pauseConditions,
        );
      }
    }
    setSaving(true);
    setError(null);
    setStatus(null);
    try {
      const document = encodeRules(nextRules);
      const saved = await window.htk.rules.set(document);
      const parsedSaved = parseRulesDocument(saved || document);
      let resultRules = parsedSaved.ok
        ? parsedSaved.rules
        : parseRulesDocument(document).rules;
      // The daemon drops `pause_conditions`; put the desktop copy back.
      resultRules = resultRules.map((rule) => {
        const conditions = conditionsByName[pauseConditionKey(rule.name)];
        if (conditions && !isPauseConditionsEmpty(conditions)) {
          return { ...rule, pauseConditions: clonePauseConditions(conditions) };
        }
        return rule;
      });
      let storeError: string | null = null;
      try {
        await savePauseConditionStore(conditionsByName);
      } catch (err) {
        storeError = `Rules saved, but pause conditions were not stored: ${describeError(err)}`;
      }
      const canonical = encodeRules(resultRules);
      setRules(resultRules);
      setSavedDocument(canonical);
      setRawText(canonical);
      setWarnings(parsedSaved.warnings);
      setSelectedIndex((current) =>
        resultRules.length === 0
          ? -1
          : Math.min(Math.max(current, 0), resultRules.length - 1),
      );
      setEditorRevision((value) => value + 1);
      setError(storeError);
      setStatus(
        `Saved · ${resultRules.length} rule${resultRules.length === 1 ? '' : 's'}`,
      );
    } catch (err) {
      setError(describeError(err));
    } finally {
      setSaving(false);
    }
  };

  const exportJson = async () => {
    const resolved = resolveCurrentRules();
    if (!resolved.ok) {
      setError(resolved.error);
      return;
    }
    setError(null);
    try {
      const path = await window.htk.dialogs.saveText(
        'rules.json',
        encodeRules(resolved.rules),
      );
      if (path) {
        setStatus(
          `Exported ${resolved.rules.length} rule${resolved.rules.length === 1 ? '' : 's'} to ${path}`,
        );
      } else {
        setStatus('Export cancelled');
      }
    } catch (err) {
      setError(describeError(err));
    }
  };

  const importJson = async () => {
    if (
      dirty &&
      !window.confirm(
        'Replace the current rules? Unsaved changes will be discarded.',
      )
    ) {
      return;
    }
    setError(null);
    try {
      const file = await window.htk.dialogs.openFile([
        { name: 'Rules JSON', extensions: ['json'] },
      ]);
      if (!file) return;
      const text = decodeFileText(file.base64);
      const parsed = parseRulesDocument(text);
      setWarnings(parsed.warnings);
      if (!parsed.ok) {
        setError(parsed.problems.join('\n'));
        return;
      }
      setRules(parsed.rules);
      setSelectedIndex(parsed.rules.length > 0 ? 0 : -1);
      setRawText(encodeRules(parsed.rules));
      setMode('editor');
      setShowTester(false);
      setStatus(
        `Imported ${parsed.rules.length} rule${parsed.rules.length === 1 ? '' : 's'} · Save to apply`,
      );
      setEditorRevision((value) => value + 1);
    } catch (err) {
      setError(describeError(err));
    }
  };

  const changePanel = (next: RulesPanel) => {
    if (next === 'mocks' && mode === 'json' && rawDirty) {
      if (!rawParsed.ok) {
        setError(rawParsed.problems.join('\n'));
        return;
      }
      setRules(rawParsed.rules);
      setSelectedIndex((current) =>
        rawParsed.rules.length === 0
          ? -1
          : Math.min(Math.max(current, 0), rawParsed.rules.length - 1),
      );
      setWarnings(rawParsed.warnings);
      setRawText(encodeRules(rawParsed.rules));
      setMode('editor');
      setEditorRevision((value) => value + 1);
    }
    setPanel(next);
    setError(null);
  };

  const handleMocksApplied = (applied: CaptureRule[]) => {
    const canonical = encodeRules(applied);
    setRules(applied);
    setSelectedIndex((current) =>
      applied.length === 0
        ? -1
        : Math.min(Math.max(current, 0), applied.length - 1),
    );
    setSavedDocument(canonical);
    setRawText(canonical);
    setWarnings([]);
    setError(null);
    setMode('editor');
    setStatus('Mocks applied to proxy');
    setEditorRevision((value) => value + 1);
  };

  const switchMode = (next: RulesMode) => {
    if (next === mode) return;
    setError(null);
    if (next === 'json') {
      setRawText(currentJson);
      setWarnings([]);
      setMode('json');
      return;
    }
    if (rawDirty) {
      if (!rawParsed.ok) {
        setError(rawParsed.problems.join('\n'));
        return;
      }
      setRules(rawParsed.rules);
      setSelectedIndex((current) =>
        rawParsed.rules.length === 0
          ? -1
          : Math.min(Math.max(current, 0), rawParsed.rules.length - 1),
      );
      setWarnings(rawParsed.warnings);
      setRawText(encodeRules(rawParsed.rules));
      setEditorRevision((value) => value + 1);
    } else {
      setRawText(currentJson);
    }
    setMode('editor');
  };

  const applyRaw = () => {
    if (rawText === currentJson) {
      setMode('editor');
      return;
    }
    if (!rawParsed.ok) {
      setError(rawParsed.problems.join('\n') || 'Invalid JSON');
      return;
    }
    setRules(rawParsed.rules);
    setSelectedIndex((current) =>
      rawParsed.rules.length === 0
        ? -1
        : Math.min(Math.max(current, 0), rawParsed.rules.length - 1),
    );
    setWarnings(rawParsed.warnings);
    setRawText(encodeRules(rawParsed.rules));
    setEditorRevision((value) => value + 1);
    setMode('editor');
    setError(null);
    setStatus(
      `Applied JSON to editor · ${rawParsed.rules.length} rule${rawParsed.rules.length === 1 ? '' : 's'} · Save to apply`,
    );
  };

  const selectedRule =
    selectedIndex >= 0 && selectedIndex < rules.length ? rules[selectedIndex] : null;

  const renderRuleRow = (rule: CaptureRule, index: number) => {
    const selected = index === selectedIndex;
    return (
      <div
        key={`${index}-${rule.id}`}
        role="button"
        tabIndex={0}
        onClick={() => setSelectedIndex(index)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            setSelectedIndex(index);
          }
        }}
        className={cn(
          'group relative flex min-h-[34px] cursor-default items-center gap-1.5 border-b border-[var(--htk-hairline)] px-2 py-0.5 text-left outline-none',
          selected
            ? 'bg-[color-mix(in_srgb,var(--htk-signal)_8%,transparent)]'
            : 'hover:bg-[var(--htk-raised)] focus-visible:bg-[var(--htk-raised)]',
        )}
      >
        {selected ? (
          <span className="absolute inset-y-0 left-0 w-[2px] bg-[var(--htk-signal)]" />
        ) : null}
        <span className="htk-numeric w-4 shrink-0 text-[10px] text-[var(--htk-text-tertiary)]">
          {index + 1}
        </span>
        <button
          type="button"
          aria-label={`${rule.enabled ? 'Disable' : 'Enable'} ${rule.name || 'rule'}`}
          aria-pressed={rule.enabled}
          onClick={(event) => {
            event.stopPropagation();
            toggleEnabled(index);
          }}
          className="flex h-5 w-4 shrink-0 items-center justify-center outline-none"
        >
          <StatusDot
            color={
              rule.enabled
                ? 'var(--htk-signal)'
                : 'var(--htk-text-tertiary)'
            }
          />
        </button>
        <span className="min-w-0 flex-1">
          <span
            className={cn(
              'block truncate text-[12px] leading-[15px]',
              selected
                ? 'text-[var(--htk-text-primary)]'
                : 'text-[var(--htk-text-secondary)]',
            )}
          >
            {rule.name || 'Untitled rule'}
          </span>
          <span className="block truncate font-mono text-[9.5px] leading-[12px] text-[var(--htk-text-tertiary)]">
            {ruleListSummary(rule)}
          </span>
        </span>
        <button
          type="button"
          aria-label={`Move ${rule.name || 'rule'} up`}
          disabled={index === 0}
          onClick={(event) => {
            event.stopPropagation();
            moveRule(index, -1);
          }}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[3px] text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-25"
        >
          <ChevronUp size={11} />
        </button>
        <button
          type="button"
          aria-label={`Move ${rule.name || 'rule'} down`}
          disabled={index === rules.length - 1}
          onClick={(event) => {
            event.stopPropagation();
            moveRule(index, 1);
          }}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[3px] text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-25"
        >
          <ChevronDown size={11} />
        </button>
      </div>
    );
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-[var(--htk-canvas)]">
      <div className="flex h-11 shrink-0 items-center gap-3 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3">
        <ListFilter size={15} className="shrink-0 text-[var(--htk-signal)]" />
        <div className="min-w-0">
          <div className="truncate text-[13px] font-semibold text-[var(--htk-text-primary)]">
            Interception rules
          </div>
          <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-[var(--htk-text-tertiary)]">
            <StatusDot
              color={connected ? 'var(--htk-signal)' : 'var(--htk-text-tertiary)'}
            />
            <span className="truncate">
              {connected
                ? 'Live interception rules · All matches apply in order; first mock wins'
                : 'Daemon offline'}
            </span>
          </div>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {dirty ? (
            <span className="hidden h-[22px] items-center gap-1 rounded border border-[color-mix(in_srgb,var(--htk-warn)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-warn)_10%,transparent)] px-1.5 font-mono text-[9.5px] uppercase text-[var(--htk-warn)] sm:inline-flex">
              <CircleAlert size={10} />
              Unsaved
            </span>
          ) : null}
          <HtkButton
            icon={<RefreshCw size={12} className={cn(loading && 'animate-spin')} />}
            disabled={!connected || loading || saving}
            onClick={() => void reload()}
          >
            Reload
          </HtkButton>
          <HtkButton
            icon={<Undo2 size={12} />}
            disabled={!dirty || saving}
            onClick={revert}
          >
            Revert
          </HtkButton>
          <HtkButton
            icon={<Upload size={12} />}
            disabled={saving || loading}
            onClick={() => void importJson()}
          >
            Import
          </HtkButton>
          <HtkButton
            icon={<Download size={12} />}
            disabled={saving || loading || rawInvalid}
            onClick={() => void exportJson()}
          >
            Export
          </HtkButton>
          <HtkButton
            variant="signal"
            icon={<Save size={12} />}
            disabled={
              !connected || saving || loading || !dirty || rawInvalid
            }
            onClick={() => void save()}
          >
            {saving ? 'Saving…' : 'Save'}
          </HtkButton>
        </div>
      </div>
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3">
        <Segmented
          value={panel}
          onChange={changePanel}
          options={[
            {
              value: 'rules',
              label: 'Rules',
              icon: <ListFilter size={11} />,
            },
            { value: 'mocks', label: 'Mocks' },
          ]}
        />
        {panel === 'rules' ? (
          <Segmented
            value={mode}
            onChange={switchMode}
            options={[
              { value: 'editor', label: 'Editor' },
              { value: 'json', label: 'JSON' },
            ]}
          />
        ) : null}
        <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-[var(--htk-text-tertiary)]">
          {panel === 'mocks'
            ? '~/.htk/mocks.json'
            : mode === 'json'
              ? '~/.htk/rules.json · raw JSON'
              : '~/.htk/rules.json'}
        </span>
        {panel === 'rules' ? (
          <span
            className={cn(
              'shrink-0 rounded px-1.5 py-0.5 font-mono text-[9.5px]',
              dirty
                ? 'bg-[color-mix(in_srgb,var(--htk-warn)_12%,transparent)] text-[var(--htk-warn)]'
                : 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]',
            )}
          >
            {dirty ? 'Unsaved changes' : 'Saved'}
          </span>
        ) : null}
      </div>
      {displayError ? (
        <div className="max-h-28 shrink-0 overflow-auto whitespace-pre-wrap border-b border-[color-mix(in_srgb,var(--htk-danger)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-danger)_8%,transparent)] px-3 py-2 font-mono text-[11px] text-[var(--htk-danger)]">
          {displayError}
        </div>
      ) : null}
      {status ? (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-[color-mix(in_srgb,var(--htk-signal)_30%,transparent)] bg-[var(--htk-signal-dim)] px-3 py-1.5 font-mono text-[11px] text-[var(--htk-signal)]">
          <Check size={12} className="shrink-0" />
          <span className="min-w-0 truncate" title={status}>
            {status}
          </span>
        </div>
      ) : null}
      {activeWarnings.length > 0 ? (
        <div className="max-h-24 shrink-0 overflow-auto whitespace-pre-wrap border-b border-[color-mix(in_srgb,var(--htk-warn)_30%,transparent)] bg-[color-mix(in_srgb,var(--htk-warn)_8%,transparent)] px-3 py-1.5 font-mono text-[10.5px] text-[var(--htk-warn)]">
          {activeWarnings.join('\n')}
        </div>
      ) : null}

      {panel === 'mocks' ? (
        <MocksPanel
          daemon={daemon}
          rules={effectiveRules}
          onRulesApplied={handleMocksApplied}
        />
      ) : loading && rules.length === 0 ? (
        <div className="flex flex-1 items-center justify-center text-[12px] text-[var(--htk-text-tertiary)]">
          Loading rules…
        </div>
      ) : !connected && rules.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-1 p-6 text-center">
          <div className="text-[12px] text-[var(--htk-text-primary)]">
            Daemon offline
          </div>
          <div className="font-mono text-[11px] text-[var(--htk-text-tertiary)]">
            Connect to the daemon to edit interception rules.
          </div>
        </div>
      ) : error && rules.length === 0 && !loading && !rawDirty && mode !== 'json' ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-1 p-6 text-center">
          <div className="text-[12px] text-[var(--htk-text-primary)]">
            Could not load rules
          </div>
          <div className="font-mono text-[11px] text-[var(--htk-text-tertiary)]">
            Use Reload to try again.
          </div>
        </div>
      ) : mode === 'json' ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex h-8 shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3">
            <span className="text-[11px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
              Rules JSON document
            </span>
            <span className="font-mono text-[10.5px] text-[var(--htk-text-tertiary)]">
              ~/.htk/rules.json
            </span>
            <span
              className={cn(
                'ml-auto shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px]',
                rawInvalid
                  ? 'bg-[color-mix(in_srgb,var(--htk-danger)_15%,transparent)] text-[var(--htk-danger)]'
                  : 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]',
              )}
            >
              {rawInvalid
                ? 'Invalid JSON'
                : rawDirty && rawParsed.warnings.length > 0
                  ? 'Valid JSON · warnings'
                  : rawDirty
                    ? 'Valid JSON · unsaved'
                    : 'JSON valid'}
            </span>
            <HtkButton
              icon={<FileJson size={12} />}
              onClick={() => {
                setRawText(formatJsonText(rawText));
                setError(null);
              }}
            >
              Format
            </HtkButton>
            <HtkButton
              disabled={rawText === currentJson}
              onClick={() => {
                setRawText(currentJson);
                setError(null);
              }}
            >
              Revert JSON
            </HtkButton>
            <HtkButton
              variant="signal"
              disabled={!rawDirty || rawInvalid}
              onClick={applyRaw}
            >
              Apply JSON
            </HtkButton>
          </div>
          <div className="border-b border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-3 py-1 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            Edit the document directly; Format prettifies, Apply JSON moves valid
            changes into the structured editor, Save writes to the daemon. Unknown
            fields are reported and dropped on save.
          </div>
          <textarea
            value={rawText}
            onChange={(event) => {
              setRawText(event.target.value);
              setError(null);
              setStatus(null);
            }}
            spellCheck={false}
            disabled={saving}
            aria-label="Rules JSON document"
            className="htk-data min-h-0 flex-1 resize-none bg-[var(--htk-canvas)] p-3 text-[var(--htk-text-primary)] outline-none disabled:opacity-60"
          />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex min-h-0 flex-1">
            <div className="flex w-[260px] shrink-0 flex-col bg-[var(--htk-surface)]">
              <div className="min-h-0 flex-1 overflow-auto">
                {rules.length === 0 ? (
                  <div className="p-4 text-center">
                    <div className="text-[12px] text-[var(--htk-text-tertiary)]">
                      No rules yet
                    </div>
                    <div className="mt-0.5 font-mono text-[10.5px] text-[var(--htk-text-tertiary)]">
                      Add one to rewrite or mock traffic.
                    </div>
                  </div>
                ) : (
                  rules.map((rule, index) => renderRuleRow(rule, index))
                )}
              </div>
              <Hairline />
              <div className="flex shrink-0 items-center justify-between gap-1 p-2">
                <HtkButton
                  icon={<Plus size={12} />}
                  disabled={!connected || saving}
                  onClick={addRule}
                >
                  Add rule
                </HtkButton>
                <HtkButton
                  variant={showTester ? 'signal' : 'quiet'}
                  onClick={() => setShowTester((value) => !value)}
                >
                  Test
                </HtkButton>
              </div>
            </div>
            <Hairline vertical />
            {selectedRule ? (
              <RuleEditor
                key={`${selectedIndex}-${editorRevision}`}
                rule={selectedRule}
                index={selectedIndex}
                count={rules.length}
                onChange={(next) => updateRule(selectedIndex, next)}
                onDuplicate={() => duplicateRule(selectedIndex)}
                onDelete={() => deleteRule(selectedIndex)}
              />
            ) : (
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-0.5 p-6 text-center">
                <div className="text-[12px] text-[var(--htk-text-tertiary)]">
                  Select a rule
                </div>
                <div className="font-mono text-[10.5px] text-[var(--htk-text-tertiary)]">
                  Or add a new one on the left.
                </div>
              </div>
            )}
          </div>
          {showTester ? (
            <MatchTester
              rules={effectiveRules}
              onClose={() => setShowTester(false)}
            />
          ) : null}
        </div>
      )}
    </div>
  );
}

// Exported for potential App-level integration without coupling.
export type { CaptureRule };
