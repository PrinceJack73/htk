import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Download, Eye, Play, Save, Terminal } from 'lucide-react';
import {
  PluginStore,
  bridgeStorage,
  describeError,
  exportHookId,
  exchangeHookId,
  pluginSandboxDetail,
  pluginSandboxLabel,
  pluginHookDefaultTimeoutMs,
  runPluginHook,
  safePluginExportFilename,
  suggestedPluginExportFilename,
  viewHookId,
  type HookRunResult,
  type Plugin,
} from '@/lib/plugins';
import {
  CopyButton,
  DialogButton,
  DialogShell,
  StatusLine,
  dialogInputClass,
  dialogLabelClass,
} from './DialogShell';
import { cn } from '@/lib/utils';

interface PluginDialogCommonProps {
  open?: boolean;
  onClose: () => void;
  store?: PluginStore;
  input: Record<string, unknown>;
  exchangeLabel: string;
  timeoutMs?: number;
  forceInProcess?: boolean;
}

function usePluginsForHook(
  hook: string,
  store: PluginStore | undefined,
): {
  plugins: Plugin[];
  selected: Plugin | null;
  setSelectedId: (id: string | null) => void;
  loading: boolean;
  error: string | null;
  path: string;
  reload: () => Promise<void>;
} {
  const pluginStore = useMemo(
    () => store ?? new PluginStore(bridgeStorage()),
    [store],
  );
  const [plugins, setPlugins] = useState<Plugin[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const all = await pluginStore.load();
      const runnable = all
        .filter((plugin) => plugin.enabled && plugin.hooks.includes(hook))
        .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
      setPlugins(runnable);
      setSelectedId((current) =>
        current && runnable.some((plugin) => plugin.id === current)
          ? current
          : (runnable[0]?.id ?? null),
      );
    } catch (err) {
      setError(`Could not read ${pluginStore.path}: ${describeError(err)}`);
    } finally {
      setLoading(false);
    }
  }, [pluginStore, hook]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const selected = plugins.find((plugin) => plugin.id === selectedId) ?? null;
  return {
    plugins,
    selected,
    setSelectedId,
    loading,
    error,
    path: pluginStore.path,
    reload,
  };
}

function PluginPicker({
  plugins,
  selected,
  onSelect,
  loading,
  emptyText,
}: {
  plugins: Plugin[];
  selected: Plugin | null;
  onSelect: (id: string) => void;
  loading: boolean;
  emptyText: string;
}) {
  return (
    <div className="w-[210px] shrink-0 rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2">
      <div className="px-1 pb-1 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
        Plugins
      </div>
      {loading ? (
        <div className="px-1 py-2 text-[11px] text-[var(--htk-text-tertiary)]">
          Loading…
        </div>
      ) : plugins.length === 0 ? (
        <div className="px-1 py-2 text-[11px] leading-5 text-[var(--htk-text-tertiary)]">
          {emptyText}
        </div>
      ) : (
        <div className="space-y-0.5">
          {plugins.map((plugin) => (
            <button
              key={plugin.id}
              type="button"
              onClick={() => onSelect(plugin.id)}
              className={cn(
                'block w-full rounded-md px-2 py-1.5 text-left outline-none transition-colors',
                selected?.id === plugin.id
                  ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                  : 'text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]',
              )}
            >
              <div className="truncate text-[12px] font-medium">{plugin.name}</div>
              {plugin.description ? (
                <div className="mt-0.5 line-clamp-2 text-[10px] text-[var(--htk-text-tertiary)]">
                  {plugin.description}
                </div>
              ) : null}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function OutputSurface({
  label,
  output,
  error,
  placeholder,
}: {
  label: string;
  output: string | null;
  error: string | null;
  placeholder: string;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-canvas)]">
      <div className="shrink-0 border-b border-[var(--htk-hairline)] px-3 py-1.5 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
        {label}
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-3">
        {error ? (
          <div className="text-[12px] leading-5 text-[var(--htk-danger)]">{error}</div>
        ) : output === null ? (
          <div className="text-[12px] leading-5 text-[var(--htk-text-tertiary)]">
            {placeholder}
          </div>
        ) : (
          <pre className="htk-data whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--htk-text-primary)]">
            {output}
          </pre>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Run plugin dialog (manual exchange hook)
// ---------------------------------------------------------------------------

export type RunPluginDialogProps = PluginDialogCommonProps;

export function RunPluginDialog({
  open = true,
  onClose,
  store,
  input,
  exchangeLabel,
  timeoutMs = pluginHookDefaultTimeoutMs,
  forceInProcess,
}: RunPluginDialogProps) {
  const hookState = usePluginsForHook(exchangeHookId, store);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<HookRunResult | null>(null);
  const [elapsed, setElapsed] = useState('');
  const [runError, setRunError] = useState<string | null>(null);
  const inputJson = useMemo(() => JSON.stringify(input, null, 2), [input]);

  const run = async () => {
    const plugin = hookState.selected;
    if (!plugin || running) return;
    setRunning(true);
    setResult(null);
    setRunError(null);
    setElapsed('');
    const started = performance.now();
    const next = await runPluginHook({
      plugin,
      hook: exchangeHookId,
      input,
      timeoutMs,
      forceInProcess,
    });
    setElapsed(`${Math.max(0, Math.round(performance.now() - started))} ms`);
    setResult(next);
    setRunning(false);
  };

  return (
    <DialogShell
      open={open}
      title="Run plugin"
      subtitle={`Manual run · ${exchangeLabel}`}
      icon={<Terminal size={16} />}
      onClose={onClose}
      widthClass="w-full max-w-[940px]"
      footer={
        <>
          <DialogButton variant="signal" onClick={() => void run()} disabled={running || !hookState.selected}>
            <Play size={12} />
            {running ? 'Running…' : 'Run hook'}
          </DialogButton>
          {result?.ok ? (
            <StatusLine tone="success">
              {hookState.selected?.name} finished in {elapsed}.
            </StatusLine>
          ) : null}
          {hookState.selected ? (
            <span className="ml-auto font-mono text-[10px] text-[var(--htk-text-tertiary)]">
              hooks: {hookState.selected.hooks.join(', ')}
            </span>
          ) : null}
        </>
      }
    >
      <p className="text-[12px] leading-5 text-[var(--htk-text-secondary)]">
        Input headers and bodies are redacted and size-capped. The hook runs in a
        local sandbox and cannot modify the captured exchange.
      </p>
      <p className="mt-0.5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
        Sandbox: {pluginSandboxLabel} — {pluginSandboxDetail}
      </p>
      {hookState.error ? (
        <div className="mt-2">
          <StatusLine tone="danger">{hookState.error}</StatusLine>
        </div>
      ) : null}
      {runError ? (
        <div className="mt-2">
          <StatusLine tone="danger">{runError}</StatusLine>
        </div>
      ) : null}
      <div className="mt-3 grid min-h-[420px] grid-cols-[210px_1fr] gap-3">
        <PluginPicker
          plugins={hookState.plugins}
          selected={hookState.selected}
          onSelect={(id) => {
            hookState.setSelectedId(id);
            setResult(null);
            setElapsed('');
          }}
          loading={hookState.loading}
          emptyText={`No enabled plugins declare the exchange hook. Add one in Settings → Plugins; plugins live in ${hookState.path}.`}
        />
        <div className="flex min-h-0 flex-col gap-3">
          <div className="min-h-0 flex-1 overflow-hidden rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
            <div className="border-b border-[var(--htk-hairline)] px-3 py-1.5 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
              Redacted input
            </div>
            <pre className="htk-data max-h-[180px] overflow-auto whitespace-pre-wrap p-3 text-[11px] leading-5 text-[var(--htk-text-secondary)]">
              {inputJson}
            </pre>
          </div>
          <OutputSurface
            label="Output"
            output={result?.ok ? result.output : null}
            error={result && !result.ok ? result.error ?? 'Plugin failed.' : null}
            placeholder={
              hookState.selected
                ? 'Press Run hook to evaluate the plugin against the selected exchange.'
                : 'Select an enabled plugin with the exchange hook.'
            }
          />
        </div>
      </div>
    </DialogShell>
  );
}

// ---------------------------------------------------------------------------
// View plugin dialog (manual custom-view hook)
// ---------------------------------------------------------------------------

export type ViewPluginDialogProps = PluginDialogCommonProps;

export function ViewPluginDialog({
  open = true,
  onClose,
  store,
  input,
  exchangeLabel,
  timeoutMs = pluginHookDefaultTimeoutMs,
  forceInProcess,
}: ViewPluginDialogProps) {
  const hookState = usePluginsForHook(viewHookId, store);
  const [running, setRunning] = useState(false);
  const [output, setOutput] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    const plugin = hookState.selected;
    if (!plugin || running) return;
    setRunning(true);
    setOutput(null);
    setError(null);
    const result = await runPluginHook({
      plugin,
      hook: viewHookId,
      input,
      timeoutMs,
      forceInProcess,
    });
    if (result.ok) setOutput(result.output);
    else setError(result.error ?? 'Plugin failed.');
    setRunning(false);
  };

  return (
    <DialogShell
      open={open}
      title="Custom view"
      subtitle={`Local preview · ${exchangeLabel}`}
      icon={<Eye size={16} />}
      onClose={onClose}
      widthClass="w-full max-w-[900px]"
      footer={
        <>
          <DialogButton variant="signal" onClick={() => void run()} disabled={running || !hookState.selected}>
            <Play size={12} />
            {running ? 'Rendering…' : 'Run view'}
          </DialogButton>
          <CopyButton text={output ?? ''} label="Copy" disabled={!output} />
          <span className="ml-auto text-[11px] text-[var(--htk-text-tertiary)]">
            Local-only preview; nothing is written to disk.
          </span>
        </>
      }
    >
      <p className="text-[12px] leading-5 text-[var(--htk-text-secondary)]">
        A view hook receives the same redacted, bounded input as the exchange
        hook and returns a string shown only in this preview.
      </p>
      {hookState.error ? (
        <div className="mt-2">
          <StatusLine tone="danger">{hookState.error}</StatusLine>
        </div>
      ) : null}
      <div className="mt-3 grid min-h-[400px] grid-cols-[210px_1fr] gap-3">
        <PluginPicker
          plugins={hookState.plugins}
          selected={hookState.selected}
          onSelect={(id) => {
            hookState.setSelectedId(id);
            setOutput(null);
            setError(null);
          }}
          loading={hookState.loading}
          emptyText={`No enabled plugins declare the view hook. Add one in Settings → Plugins (${hookState.path}).`}
        />
        <OutputSurface
          label={hookState.selected ? `Output · ${hookState.selected.name}` : 'Output'}
          output={output}
          error={error}
          placeholder="Press Run view to render the local preview."
        />
      </div>
    </DialogShell>
  );
}

// ---------------------------------------------------------------------------
// Export plugin dialog (manual export hook, explicit Save)
// ---------------------------------------------------------------------------

export interface ExportPluginDialogProps extends PluginDialogCommonProps {
  onSave?: (
    filename: string,
    text: string,
  ) => Promise<string | null | void> | string | null | void;
}

export function ExportPluginDialog({
  open = true,
  onClose,
  store,
  input,
  exchangeLabel,
  timeoutMs = pluginHookDefaultTimeoutMs,
  forceInProcess,
  onSave,
}: ExportPluginDialogProps) {
  const hookState = usePluginsForHook(exportHookId, store);
  const [running, setRunning] = useState(false);
  const [saving, setSaving] = useState(false);
  const [output, setOutput] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filename, setFilename] = useState('');
  const filenameEditedRef = useRef(false);
  const [saveStatus, setSaveStatus] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  const generate = async () => {
    const plugin = hookState.selected;
    if (!plugin || running) return;
    setRunning(true);
    setOutput(null);
    setError(null);
    setSaveStatus(null);
    setSaveError(null);
    const result = await runPluginHook({
      plugin,
      hook: exportHookId,
      input,
      timeoutMs,
      forceInProcess,
    });
    if (result.ok) {
      setOutput(result.output);
      if (!filenameEditedRef.current) {
        setFilename(
          suggestedPluginExportFilename({
            pluginName: plugin.name,
            exchangeLabel,
            output: result.output,
          }),
        );
      }
    } else {
      setError(result.error ?? 'Plugin failed.');
    }
    setRunning(false);
  };

  const save = async () => {
    if (!output || saving) return;
    setSaving(true);
    setSaveStatus(null);
    setSaveError(null);
    const safeName = safePluginExportFilename(filename || 'plugin-export.md');
    try {
      let path: string | null | void;
      if (onSave) {
        path = await onSave(safeName, output);
      } else {
        const dialogs = typeof window !== 'undefined' ? window.htk?.dialogs : undefined;
        if (!dialogs?.saveText) throw new Error('File saving is unavailable.');
        path = await dialogs.saveText(safeName, output);
      }
      if (path) setSaveStatus(`Saved ${path}`);
    } catch (err) {
      setSaveError(`Could not save export: ${describeError(err)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <DialogShell
      open={open}
      title="Export via plugin"
      subtitle={`Preview then save · ${exchangeLabel}`}
      icon={<Download size={16} />}
      onClose={onClose}
      widthClass="w-full max-w-[900px]"
      footer={
        <>
          <DialogButton variant="signal" onClick={() => void generate()} disabled={running || saving || !hookState.selected}>
            <Play size={12} />
            {running ? 'Generating…' : 'Generate'}
          </DialogButton>
          <CopyButton text={output ?? ''} label="Copy" disabled={!output || running} />
          <span className="ml-auto text-[11px] text-[var(--htk-text-tertiary)]">
            Text is previewed first and saved only on explicit Save.
          </span>
        </>
      }
    >
      <p className="text-[12px] leading-5 text-[var(--htk-text-secondary)]">
        An export hook returns text (Markdown, JSON, CSV, …) generated from the
        redacted exchange. Review the preview before saving.
      </p>
      {hookState.error ? (
        <div className="mt-2">
          <StatusLine tone="danger">{hookState.error}</StatusLine>
        </div>
      ) : null}
      <div className="mt-3 grid min-h-[400px] grid-cols-[210px_1fr] gap-3">
        <PluginPicker
          plugins={hookState.plugins}
          selected={hookState.selected}
          onSelect={(id) => {
            hookState.setSelectedId(id);
            setOutput(null);
            setError(null);
            setSaveStatus(null);
            setSaveError(null);
          }}
          loading={hookState.loading}
          emptyText={`No enabled plugins declare the export hook. Add one in Settings → Plugins (${hookState.path}).`}
        />
        <div className="flex min-h-0 flex-col gap-2">
          <OutputSurface
            label={hookState.selected ? `Output · ${hookState.selected.name}` : 'Output'}
            output={output}
            error={error}
            placeholder="Press Generate to preview the file contents."
          />
          <div className="flex flex-wrap items-end gap-2">
            <label className="min-w-[220px] flex-1">
              <span className={dialogLabelClass}>Filename</span>
              <input
                value={filename}
                onChange={(event) => {
                  filenameEditedRef.current = true;
                  setFilename(event.target.value);
                }}
                placeholder="plugin-export.md"
                className={dialogInputClass}
              />
            </label>
            <DialogButton
              variant="outline"
              onClick={() => void save()}
              disabled={!output || saving || running}
            >
              <Save size={12} />
              {saving ? 'Saving…' : 'Save'}
            </DialogButton>
          </div>
          {saveStatus ? <StatusLine tone="success">{saveStatus}</StatusLine> : null}
          {saveError ? <StatusLine tone="danger">{saveError}</StatusLine> : null}
        </div>
      </div>
    </DialogShell>
  );
}
