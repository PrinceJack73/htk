import { useCallback, useEffect, useState } from 'react';
import { Check, FileJson, RefreshCw, Save } from 'lucide-react';
import type { DaemonState } from '@shared/contract';
import { Hairline } from '@/components/htk/Hairline';
import { StatusDot } from '@/components/htk/StatusDot';
import { cn } from '@/lib/utils';

export function RulesPage({ daemon }: { daemon: DaemonState | null }) {
  const connected = daemon?.phase === 'connected';
  const [text, setText] = useState('{\n  "rules": []\n}');
  const [savedText, setSavedText] = useState('{\n  "rules": []\n}');
  const [dirty, setDirty] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!connected) return;
    setLoading(true);
    setError(null);
    try {
      const json = await window.htk.rules.get();
      const pretty = formatJson(json);
      setText(pretty);
      setSavedText(pretty);
      setDirty(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [connected]);

  useEffect(() => {
    void load();
  }, [load]);

  const jsonValid = (() => {
    try {
      JSON.parse(text);
      return true;
    } catch {
      return false;
    }
  })();

  const save = async () => {
    if (!connected || !jsonValid) return;
    setSaving(true);
    setError(null);
    try {
      const result = await window.htk.rules.set(text);
      const pretty = formatJson(result || text);
      setText(pretty);
      setSavedText(pretty);
      setDirty(false);
      setStatus('Rules saved — changes apply to the next request.');
      window.setTimeout(() => setStatus(null), 2400);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--htk-canvas)]">
      <div className="flex h-11 shrink-0 items-center gap-3 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3">
        <div>
          <div className="text-[13px] font-semibold text-[var(--htk-text-primary)]">
            Rules
          </div>
          <div className="flex items-center gap-1.5 text-[11px] text-[var(--htk-text-tertiary)]">
            <StatusDot
              color={connected ? 'var(--htk-signal)' : 'var(--htk-text-tertiary)'}
            />
            {connected ? 'Live interception rules' : 'Daemon offline'}
          </div>
        </div>
        <div className="ml-auto flex items-center gap-1.5">
          {status ? (
            <span className="mr-1 flex items-center gap-1 text-[11px] text-[var(--htk-signal)]">
              <Check size={12} /> {status}
            </span>
          ) : null}
          <button
            type="button"
            onClick={() => void load()}
            disabled={!connected || loading}
            className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2 text-[12px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
          >
            <RefreshCw size={12} className={cn(loading && 'animate-spin')} />
            Reload
          </button>
          <button
            type="button"
            onClick={() =>
              setText((current) => {
                const pretty = formatJson(current);
                return pretty;
              })
            }
            className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2 text-[12px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
          >
            <FileJson size={12} />
            Format
          </button>
          <button
            type="button"
            onClick={() => void save()}
            disabled={!connected || saving || !dirty || !jsonValid}
            className="inline-flex h-7 items-center gap-1.5 rounded-md bg-[var(--htk-signal)] px-2.5 text-[12px] font-medium text-[#0a0b0d] outline-none hover:brightness-95 disabled:opacity-40"
          >
            <Save size={12} />
            {saving ? 'Saving…' : 'Apply'}
          </button>
        </div>
      </div>
      <Hairline />
      {error ? (
        <div className="border-b border-[color-mix(in_srgb,var(--htk-danger)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-danger)_8%,transparent)] px-3 py-2 font-mono text-[11px] text-[var(--htk-danger)]">
          {error}
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-8 shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3">
            <span className="text-[11px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
              Rules document
            </span>
            <span className="font-mono text-[11px] text-[var(--htk-text-tertiary)]">
              ~/.htk/rules.json
            </span>
            <span
              className={cn(
                'ml-auto rounded px-1.5 py-0.5 font-mono text-[10px]',
                jsonValid
                  ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                  : 'bg-[color-mix(in_srgb,var(--htk-danger)_15%,transparent)] text-[var(--htk-danger)]',
              )}
            >
              {jsonValid ? 'JSON valid' : 'Invalid JSON'}
            </span>
          </div>
          <textarea
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              setDirty(event.target.value !== savedText);
            }}
            spellCheck={false}
            disabled={!connected}
            className="htk-data min-h-0 flex-1 resize-none bg-[var(--htk-canvas)] p-3 text-[var(--htk-text-primary)] outline-none disabled:opacity-60"
          />
        </div>
        <Hairline vertical />
        <aside className="w-[280px] shrink-0 overflow-auto bg-[var(--htk-surface)] p-3">
          <div className="mb-2 text-[11px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
            Rule model
          </div>
          <p className="text-[12px] leading-5 text-[var(--htk-text-secondary)]">
            Rules intercept matching requests or responses and can delay, rewrite
            headers/bodies, redirect, or mock responses. The structured rule
            editor is queued for the next React slice.
          </p>
          <pre className="htk-data mt-3 whitespace-pre-wrap rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2 text-[11px] text-[var(--htk-text-tertiary)]">
{`[
  {
    "name": "Rewrite API host",
    "match": { "host": "api.example.com" },
    "request": { "setHeaders": { "X-Debug": "1" } }
  }
]`}
          </pre>
          <div className="mt-3 rounded-md border border-[var(--htk-hairline)] p-2 text-[11px] text-[var(--htk-text-tertiary)]">
            Full structured editor, rule matching test panel and import/export
            land with the Rules migration slice.
          </div>
        </aside>
      </div>
    </div>
  );
}

function formatJson(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value), null, 2);
  } catch {
    return value;
  }
}
