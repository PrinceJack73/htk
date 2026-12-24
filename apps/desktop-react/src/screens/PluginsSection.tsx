import { useCallback, useEffect, useMemo, useState } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { CodeEditor } from '@/components/htk/CodeEditor';
import {
  PluginStore,
  bridgeStorage,
  describeError,
  exchangeHookId,
  knownHookIds,
  newPluginId,
  pluginSandboxDetail,
  pluginSandboxLabel,
  validatePlugin,
  type Plugin,
} from '@/lib/plugins';
import { Toggle } from '@/components/dialogs/DialogShell';
import { cn } from '@/lib/utils';

export interface PluginsSectionProps {
  store?: PluginStore;
  sandboxLabel?: string;
  sandboxDetail?: string;
  onPluginsChanged?: (plugins: Plugin[]) => void;
}

interface PluginFormState {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  hooks: string[];
  source: string;
}

const DEFAULT_SOURCE =
  'async function hook(input) {\n  return input.exchange.response.status;\n}';

export function PluginsSection({
  store,
  sandboxLabel = pluginSandboxLabel,
  sandboxDetail = pluginSandboxDetail,
  onPluginsChanged,
}: PluginsSectionProps) {
  const pluginStore = useMemo(
    () => store ?? new PluginStore(bridgeStorage()),
    [store],
  );
  const [plugins, setPlugins] = useState<Plugin[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<PluginFormState>({
    id: '',
    name: '',
    description: '',
    enabled: true,
    hooks: [exchangeHookId],
    source: DEFAULT_SOURCE,
  });
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const loaded = await pluginStore.load();
      setPlugins(loaded);
      onPluginsChanged?.(loaded);
    } catch (err) {
      setError(`Could not read ${pluginStore.path}: ${describeError(err)}`);
    } finally {
      setLoading(false);
    }
  }, [pluginStore, onPluginsChanged]);

  useEffect(() => {
    void load();
  }, [load]);

  const persist = async (next: Plugin[], message: string): Promise<boolean> => {
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      await pluginStore.save(next);
      setPlugins(next);
      onPluginsChanged?.(next);
      setStatus(message);
      return true;
    } catch (err) {
      setError(`Could not save ${pluginStore.path}: ${describeError(err)}`);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const startAdd = () => {
    setFormOpen(true);
    setForm({
      id: '',
      name: '',
      description: '',
      enabled: true,
      hooks: [exchangeHookId],
      source: DEFAULT_SOURCE,
    });
    setError(null);
    setStatus(null);
  };

  const startEdit = (plugin: Plugin) => {
    setFormOpen(true);
    setForm({
      id: plugin.id,
      name: plugin.name,
      description: plugin.description,
      enabled: plugin.enabled,
      hooks: [...plugin.hooks],
      source: plugin.source,
    });
    setError(null);
    setStatus(null);
  };

  const toggleHook = (hook: string) => {
    setForm((current) => {
      const exists = current.hooks.includes(hook);
      const hooks = exists
        ? current.hooks.filter((item) => item !== hook)
        : [...current.hooks, hook];
      return { ...current, hooks };
    });
  };

  const commitForm = async () => {
    const plugin: Plugin = {
      id: form.id || newPluginId(form.name),
      name: form.name.trim(),
      description: form.description.trim(),
      enabled: form.enabled,
      source: form.source,
      hooks: form.hooks,
    };
    const problem = validatePlugin(plugin);
    if (problem) {
      setError(problem);
      setStatus(null);
      return;
    }
    const next = [
      ...plugins.filter((existing) => existing.id !== plugin.id),
      plugin,
    ].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    if (await persist(next, `Saved ${plugin.name}.`)) {
      setFormOpen(false);
      setForm((current) => ({ ...current, id: '' }));
    }
  };

  const togglePlugin = async (plugin: Plugin, enabled: boolean) => {
    const next = plugins.map((existing) =>
      existing.id === plugin.id ? { ...existing, enabled } : existing,
    );
    await persist(next, `${plugin.name} ${enabled ? 'enabled' : 'disabled'}.`);
  };

  const deletePlugin = async (plugin: Plugin) => {
    const next = plugins.filter((existing) => existing.id !== plugin.id);
    await persist(next, `Deleted ${plugin.name}.`);
  };

  return (
    <section className="rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
      <div className="flex items-center gap-2 border-b border-[var(--htk-hairline)] px-3 py-2">
        <span className="text-[12px] font-medium text-[var(--htk-text-primary)]">
          Plugins
        </span>
        <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          {pluginStore.path}
        </span>
        <span className="ml-auto font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          {loading ? 'Loading…' : `${plugins.length} plugin${plugins.length === 1 ? '' : 's'}`}
        </span>
        <button
          type="button"
          onClick={startAdd}
          disabled={busy}
          className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-border-strong)] px-2.5 text-[12px] text-[var(--htk-text-primary)] outline-none hover:bg-[var(--htk-raised)] disabled:opacity-40"
        >
          <Plus size={12} /> Add plugin
        </button>
      </div>
      <div className="p-3">
        <p className="text-[12px] leading-5 text-[var(--htk-text-tertiary)]">
          Local JavaScript hooks. The exchange, view and export hooks run
          manually from the selected exchange or command palette; request and
          response hooks must be enabled explicitly in each API request's
          Settings tab. Settings live in {pluginStore.path}.
        </p>
        <p className="mt-1 font-mono text-[10px] leading-4 text-[var(--htk-text-tertiary)]">
          Hook sandbox: {sandboxLabel} — {sandboxDetail}
        </p>
        {error ? (
          <div className="mt-2 font-mono text-[11px] text-[var(--htk-danger)]">{error}</div>
        ) : null}
        {status ? (
          <div className="mt-2 font-mono text-[11px] text-[var(--htk-signal)]">{status}</div>
        ) : null}

        {formOpen ? (
          <div className="mt-3 rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-3">
            <div className="mb-2 flex items-center gap-2">
              <span className="text-[12px] font-medium text-[var(--htk-text-primary)]">
                {form.id ? 'Edit plugin' : 'New plugin'}
              </span>
              {form.id ? (
                <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  {form.id}
                </span>
              ) : null}
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              <label className="block">
                <span className="mb-1 block text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                  Name
                </span>
                <input
                  value={form.name}
                  onChange={(event) => setForm({ ...form, name: event.target.value })}
                  placeholder="Used in this list and the run picker"
                  className="h-7 w-full rounded-md border border-[var(--htk-border-strong)] bg-[var(--htk-surface)] px-2 text-[12px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-signal)]"
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                  Description
                </span>
                <input
                  value={form.description}
                  onChange={(event) =>
                    setForm({ ...form, description: event.target.value })
                  }
                  placeholder="Optional notes about what the hook does"
                  className="h-7 w-full rounded-md border border-[var(--htk-border-strong)] bg-[var(--htk-surface)] px-2 text-[12px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-signal)]"
                />
              </label>
            </div>
            <div className="mt-3">
              <div className="mb-1.5 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                Hooks
              </div>
              <div className="flex flex-wrap gap-2">
                {knownHookIds.map((hook) => {
                  const active = form.hooks.includes(hook);
                  return (
                    <button
                      key={hook}
                      type="button"
                      onClick={() => toggleHook(hook)}
                      className={cn(
                        'inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 font-mono text-[11px] outline-none transition-colors',
                        active
                          ? 'border-[var(--htk-signal)] bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                          : 'border-[var(--htk-hairline)] text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]',
                      )}
                    >
                      <span
                        className={cn(
                          'h-1.5 w-1.5 rounded-full',
                          active ? 'bg-[var(--htk-signal)]' : 'bg-[var(--htk-text-tertiary)]',
                        )}
                      />
                      {hook}
                    </button>
                  );
                })}
              </div>
              {form.hooks.some(
                (hook) => !(knownHookIds as readonly string[]).includes(hook),
              ) ? (
                <div className="mt-1 font-mono text-[10px] text-[var(--htk-warn)]">
                  Unknown hooks preserved:{' '}
                  {form.hooks
                    .filter(
                      (hook) => !(knownHookIds as readonly string[]).includes(hook),
                    )
                    .join(', ')}
                </div>
              ) : null}
              <div className="mt-2 flex items-center gap-2 text-[11px] text-[var(--htk-text-secondary)]">
                <Toggle
                  checked={form.enabled}
                  onChange={(enabled) => setForm({ ...form, enabled })}
                  label="Enabled"
                />
                <span>
                  Enabled{' '}
                  <span className="text-[var(--htk-text-tertiary)]">
                    — disabled plugins stay in the list but cannot run
                  </span>
                </span>
              </div>
            </div>
            <div className="mt-3">
              <div className="mb-1 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                Source
              </div>
              <p className="mb-1.5 text-[11px] leading-5 text-[var(--htk-text-tertiary)]">
                Define <span className="font-mono">async function hook(input) {'{ ... }'}</span>{' '}
                or assign <span className="font-mono">window.hook = async (input) =&gt; ...</span>.
                Exchange hooks return a string or JSON value; view hooks return a
                string shown as a local-only preview; export hooks return text
                (Markdown, JSON, CSV, …) that is previewed and saved only on
                explicit Save. Request/response hooks must return a JSON object.
                Exchange/view/export input is redacted; API transforms receive
                real request/response data.
              </p>
              <div className="h-[230px] overflow-hidden rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)]">
                <CodeEditor
                  value={form.source}
                  onChange={(source) => setForm((current) => ({ ...current, source }))}
                  language="javascript"
                  ariaLabel="Plugin source"
                />
              </div>
            </div>
            <div className="mt-3 flex items-center gap-2">
              <button
                type="button"
                onClick={() => void commitForm()}
                disabled={busy}
                className="inline-flex h-7 items-center gap-1.5 rounded-md bg-[var(--htk-signal)] px-2.5 text-[12px] font-medium text-[#0a0b0d] outline-none hover:brightness-95 disabled:opacity-40"
              >
                {busy ? 'Saving…' : 'Save plugin'}
              </button>
              <button
                type="button"
                onClick={() => {
                  setFormOpen(false);
                  setError(null);
                }}
                disabled={busy}
                className="inline-flex h-7 items-center rounded-md px-2.5 text-[12px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        <div className="mt-3 divide-y divide-[var(--htk-hairline)] border-t border-[var(--htk-hairline)]">
          {!loading && plugins.length === 0 ? (
            <div className="py-3 text-[12px] leading-5 text-[var(--htk-text-tertiary)]">
              No plugins yet. Add one to try a manual exchange, view or export
              hook, or opt in to request/response transforms per API request.
            </div>
          ) : null}
          {plugins.map((plugin) => (
            <div key={plugin.id} className="flex items-start gap-2 py-2.5">
              <div className="pt-0.5">
                <Toggle
                  checked={plugin.enabled}
                  onChange={(enabled) => void togglePlugin(plugin, enabled)}
                  label={`${plugin.name} enabled`}
                />
              </div>
              <div className="min-w-0 flex-1">
                <div
                  className={cn(
                    'text-[12px] font-medium',
                    plugin.enabled
                      ? 'text-[var(--htk-text-primary)]'
                      : 'text-[var(--htk-text-tertiary)]',
                  )}
                >
                  {plugin.name}
                </div>
                {plugin.description ? (
                  <div className="mt-0.5 text-[11px] text-[var(--htk-text-tertiary)]">
                    {plugin.description}
                  </div>
                ) : null}
                <div
                  className={cn(
                    'mt-1 font-mono text-[10px]',
                    plugin.enabled
                      ? 'text-[var(--htk-signal)]'
                      : 'text-[var(--htk-text-tertiary)]',
                  )}
                >
                  hooks: {plugin.hooks.join(', ')}
                </div>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => startEdit(plugin)}
                className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2 text-[11px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
              >
                <Pencil size={11} /> Edit
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void deletePlugin(plugin)}
                className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[color-mix(in_srgb,var(--htk-danger)_35%,transparent)] px-2 text-[11px] text-[var(--htk-danger)] outline-none hover:bg-[color-mix(in_srgb,var(--htk-danger)_10%,transparent)] disabled:opacity-40"
              >
                <Trash2 size={11} /> Delete
              </button>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
