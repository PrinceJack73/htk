import { useEffect, useState } from 'react';
import type { ApiWorkspace } from '@/lib/use-api';
import { API_HTTP_VERSIONS, type RequestSettingsModel } from '@/lib/api-model';
import { cn } from '@/lib/utils';
import { Label, Notice, Toggle } from './ui';
import { Switch } from '@/components/motion/switch';

interface PluginRow {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  hooks: string[];
}

function parsePlugins(raw: string | null): PluginRow[] {
  if (!raw) return [];
  try {
    const decoded = JSON.parse(raw);
    const rows = Array.isArray(decoded)
      ? decoded
      : decoded && typeof decoded === 'object' && Array.isArray(decoded.plugins)
        ? decoded.plugins
        : [];
    const plugins: PluginRow[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const map = row as Record<string, unknown>;
      const id = typeof map.id === 'string' ? map.id.trim() : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const hooks = Array.isArray(map.hooks)
        ? map.hooks
            .map((hook) => (typeof hook === 'string' ? hook.trim().toLowerCase() : ''))
            .filter(Boolean)
        : ['exchange'];
      plugins.push({
        id,
        name:
          typeof map.name === 'string' && map.name.trim() ? map.name.trim() : id,
        description: typeof map.description === 'string' ? map.description : '',
        enabled: typeof map.enabled === 'boolean' ? map.enabled : true,
        hooks: hooks.length ? hooks : ['exchange'],
      });
    }
    return plugins;
  } catch {
    return [];
  }
}

function NumericSetting({
  value,
  onCommit,
  min,
  max,
  disabled,
}: {
  value: number;
  onCommit: (value: number) => void;
  min: number;
  max: number;
  disabled?: boolean;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => {
    setText(String(value));
  }, [value]);
  const commit = () => {
    const parsed = Number.parseInt(text.trim(), 10);
    if (!Number.isFinite(parsed)) {
      setText(String(value));
      return;
    }
    const clamped = Math.min(max, Math.max(min, parsed));
    setText(String(clamped));
    onCommit(clamped);
  };
  return (
    <input
      value={text}
      disabled={disabled}
      inputMode="numeric"
      onChange={(event) => setText(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.currentTarget.blur();
        }
      }}
      className="h-7 w-[110px] rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 font-mono text-[12px] text-[var(--htk-text-primary)] outline-none focus:border-[var(--htk-border-strong)] disabled:opacity-50"
    />
  );
}

export function SettingsTab({ workspace }: { workspace: ApiWorkspace }) {
  const request = workspace.selectedRequest;
  const collection = workspace.selectedCollection;
  const [plugins, setPlugins] = useState<PluginRow[]>([]);
  const [pluginsLoading, setPluginsLoading] = useState(true);
  const [pluginsError, setPluginsError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setPluginsLoading(true);
      try {
        const raw = await window.htk.storage.read('plugins.json');
        if (cancelled) return;
        setPlugins(parsePlugins(raw));
        setPluginsError(null);
      } catch (err) {
        if (!cancelled) {
          setPluginsError(
            `Could not read plugins: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } finally {
        if (!cancelled) setPluginsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (!request || !collection) return null;
  const settings = request.settings;
  const update = (patch: Partial<RequestSettingsModel>) =>
    workspace.updateSelectedRequest((current) => ({
      ...current,
      settings: { ...current.settings, ...patch },
    }));

  const togglePlugin = (hook: 'request' | 'response', id: string) => {
    workspace.updateSelectedRequest((current) => {
      if (hook === 'request') {
        const has = current.requestPluginIds.includes(id);
        return {
          ...current,
          requestPluginIds: has
            ? current.requestPluginIds.filter((item) => item !== id)
            : [...current.requestPluginIds, id],
        };
      }
      const has = current.responsePluginIds.includes(id);
      return {
        ...current,
        responsePluginIds: has
          ? current.responsePluginIds.filter((item) => item !== id)
          : [...current.responsePluginIds, id],
      };
    });
  };

  const renderPlugins = (hook: 'request' | 'response') => {
    const available = plugins.filter(
      (plugin) => plugin.enabled && plugin.hooks.includes(hook),
    );
    const selectedIds =
      hook === 'request' ? request.requestPluginIds : request.responsePluginIds;
    const availableIds = new Set(available.map((plugin) => plugin.id));
    const missing = selectedIds.filter((id) => !availableIds.has(id));
    return (
      <div className="space-y-1.5">
        <Label>{hook === 'request' ? 'Request transform plugins' : 'Response transform plugins'}</Label>
        {pluginsLoading ? (
          <div className="text-[11px] text-[var(--htk-text-tertiary)]">Loading plugins…</div>
        ) : pluginsError ? (
          <Notice tone="danger">{pluginsError}</Notice>
        ) : available.length === 0 ? (
          <div className="text-[11px] text-[var(--htk-text-tertiary)]">
            No enabled plugins declare the "{hook}" hook in ~/.htk/plugins.json.
          </div>
        ) : (
          <div className="space-y-1">
            {available.map((plugin) => (
              <div
                key={plugin.id}
                className="flex cursor-pointer items-start gap-2 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-2 py-1.5"
              >
                <span className="pt-0.5">
                  <Switch
                    size="sm"
                    checked={selectedIds.includes(plugin.id)}
                    onCheckedChange={() => togglePlugin(hook, plugin.id)}
                    ariaLabel={`${hook} plugin ${plugin.name}`}
                  />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-[12px] text-[var(--htk-text-primary)]">
                    {plugin.name}
                  </div>
                  {plugin.description ? (
                    <div className="text-[11px] text-[var(--htk-text-tertiary)]">
                      {plugin.description}
                    </div>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        )}
        {missing.length > 0 ? (
          <Notice tone="warn">
            Selected plugin ids are missing or disabled: {missing.join(', ')}.
          </Notice>
        ) : null}
      </div>
    );
  };

  const httpVersionIndex = API_HTTP_VERSIONS.indexOf(settings.httpVersion);

  return (
    <div className="max-w-[760px] space-y-4 p-3">
      <div className="grid grid-cols-2 gap-3">
        <label className="block">
          <Label className="mb-1 block">Timeout (ms)</Label>
          <NumericSetting
            value={settings.timeoutMs}
            min={1}
            max={600000}
            onCommit={(timeoutMs) => update({ timeoutMs })}
          />
        </label>
        <label className="block">
          <Label className="mb-1 block">Max redirects</Label>
          <NumericSetting
            value={settings.maxRedirects}
            min={0}
            max={50}
            disabled={!settings.followRedirects}
            onCommit={(maxRedirects) => update({ maxRedirects })}
          />
        </label>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <Toggle
          checked={settings.followRedirects}
          onChange={(followRedirects) => update({ followRedirects })}
          label="Follow redirects"
        />
        <Toggle
          checked={settings.verifyTls}
          onChange={(verifyTls) => update({ verifyTls })}
          label="Verify TLS certificates"
        />
        <Toggle
          checked={settings.cookies}
          onChange={(cookies) => update({ cookies })}
          label="Per-request cookie jar"
        />
        <Toggle
          checked={settings.attachLocalCookieJar}
          onChange={(attachLocalCookieJar) => update({ attachLocalCookieJar })}
          label="Attach local cookie jar"
        />
      </div>
      {settings.attachLocalCookieJar ? (
        <div className="text-[11px] text-[var(--htk-text-tertiary)]">
          Opt-in: adds active cookies from ~/.htk/cookies.json when the request has no Cookie header.
        </div>
      ) : null}
      <div>
        <Label className="mb-1 block">HTTP version</Label>
        <div className="inline-flex items-center gap-1 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-0.5">
          {API_HTTP_VERSIONS.map((version) => (
            <button
              key={version}
              type="button"
              onClick={() => update({ httpVersion: version })}
              className={cn(
                'h-6 rounded px-2 font-mono text-[11px] uppercase outline-none',
                settings.httpVersion === version
                  ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                  : 'text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)]',
              )}
            >
              {version}
            </button>
          ))}
        </div>
        {httpVersionIndex < 0 ? null : null}
      </div>
      <div>
        <Label className="mb-1 block">Collection context/cookie jar id</Label>
        <div className="font-mono text-[11px] text-[var(--htk-text-secondary)]">
          {workspace.collectionContextId(collection) || '(saved collection id)'}
        </div>
      </div>
      <div className="space-y-3 border-t border-[var(--htk-hairline)] pt-3">
        <div className="text-[11px] text-[var(--htk-text-secondary)]">
          Plugin selections are saved on the request. Plugin hooks declared in ~/.htk/plugins.json
          can be opted in here; this build records the selection with the request.
        </div>
        {renderPlugins('request')}
        {renderPlugins('response')}
      </div>
      <div className="text-[11px] text-[var(--htk-text-tertiary)]">
        Settings travel in the RequestSpec. Timeout 1–600000 ms, redirects 0–50. The local cookie
        jar option is UI-only and never sent to the daemon.
      </div>
    </div>
  );
}
