import { useCallback, useEffect, useState } from 'react';
import {
  FolderOpen,
  Package,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import type {
  RequestlyPackageInstallResult,
  RequestlyPackagesState,
} from '@shared/requestly-packages';
import { validateRequestlyPackageSpecifier } from '@shared/requestly-packages';
import { Button, Input, Label, Notice } from './ui';

const inputClass =
  'h-7 w-full rounded-md border border-[var(--htk-border-strong)] bg-[var(--htk-canvas)] px-2 text-[12px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-signal)] disabled:opacity-50';

function splitSpecifiers(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function RequestlyPackagesSection() {
  const available =
    typeof window !== 'undefined' &&
    Boolean(window.htk?.requestlyPackages?.state);
  const [state, setState] = useState<RequestlyPackagesState | null>(null);
  const [specifierText, setSpecifierText] = useState('');
  const [directoryText, setDirectoryText] = useState('');
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [output, setOutput] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!available) return;
    setBusy('refresh');
    setError(null);
    try {
      setState(await window.htk.requestlyPackages.state());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }, [available]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const applyResult = (result: RequestlyPackageInstallResult, successMessage: string) => {
    setState(result.state);
    setOutput(result.output.trim() || null);
    if (result.ok) {
      setStatus(successMessage);
      setError(null);
    } else {
      setStatus(null);
      setError(result.error ?? 'The package operation failed.');
    }
  };

  const install = async () => {
    if (busy) return;
    const specifiers = splitSpecifiers(specifierText);
    if (specifiers.length === 0) {
      setError('Enter at least one package name (for example cheerio@1.0.0).');
      return;
    }
    for (const specifier of specifiers) {
      const problem = validateRequestlyPackageSpecifier(specifier);
      if (problem) {
        setError(`Invalid package specifier "${specifier}": ${problem}`);
        return;
      }
    }
    if (!consent) {
      setError('Confirm that npm may download and install these packages before installing.');
      return;
    }
    setBusy('install');
    setError(null);
    setStatus(null);
    setOutput(null);
    try {
      const result = await window.htk.requestlyPackages.install(specifiers, true);
      applyResult(
        result,
        `Installed ${specifiers.join(', ')}. Scripts can require() them immediately; no automatic network access happens at script run time.`,
      );
      if (result.ok) {
        setSpecifierText('');
        setConsent(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const removePackage = async (name: string) => {
    if (busy) return;
    setBusy(`remove:${name}`);
    setError(null);
    setStatus(null);
    setOutput(null);
    try {
      const result = await window.htk.requestlyPackages.remove(name);
      applyResult(result, `Removed ${name}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const addDirectory = async () => {
    if (busy) return;
    const directory = directoryText.trim();
    if (!directory) {
      setError('Enter an existing node_modules directory (or a project folder containing one).');
      return;
    }
    setBusy('add-directory');
    setError(null);
    setStatus(null);
    setOutput(null);
    try {
      const next = await window.htk.requestlyPackages.addDirectory(directory);
      setState(next);
      setDirectoryText('');
      setStatus('Existing node_modules directory added for Requestly package resolution.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const removeDirectory = async (directory: string) => {
    if (busy) return;
    setBusy(`remove-directory:${directory}`);
    setError(null);
    setStatus(null);
    try {
      const next = await window.htk.requestlyPackages.removeDirectory(directory);
      setState(next);
      setStatus('Removed node_modules directory.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="overflow-hidden rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
      <div className="flex items-start gap-3 border-b border-[var(--htk-hairline)] px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
            <Package size={12} />
            Requestly npm packages
          </div>
          <div className="mt-0.5 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
            Requestly scripts use CommonJS require(). Install npm packages here with explicit
            consent, or point HTK at an existing node_modules folder. Package sources are bundled
            into the sandboxed script worker; scripts never receive host fs, process or network
            access and nothing is installed automatically.
          </div>
        </div>
        <Button
          size="sm"
          variant="quiet"
          onClick={() => void refresh()}
          disabled={!available || busy !== null}
          title="Refresh installed Requestly packages"
        >
          <RefreshCw size={12} />
          {busy === 'refresh' ? 'Refreshing…' : 'Refresh'}
        </Button>
      </div>

      {!available ? (
        <div className="p-3">
          <Notice tone="warn">
            Requestly npm package management is available in the Electron desktop app.
          </Notice>
        </div>
      ) : (
        <div className="space-y-4 p-3">
          <div className="grid gap-1 text-[11px] leading-5 text-[var(--htk-text-tertiary)]">
            <div>
              <span className="uppercase tracking-[0.4px]">Managed directory</span>{' '}
              <span className="htk-data break-all text-[var(--htk-text-primary)]">
                {state?.directory ?? '~/.htk/requestly-modules/node_modules'}
              </span>
            </div>
            <div>
              npm:{' '}
              <span className="text-[var(--htk-text-secondary)]">
                {state ? (state.npmAvailable ? 'available' : 'not found on PATH') : 'checking…'}
              </span>
              {state?.installed.length
                ? ` · ${state.installed.length} installed ${state.installed.length === 1 ? 'package' : 'packages'}`
                : state
                  ? ' · no packages installed'
                  : ''}
            </div>
          </div>

          <div>
            <div className="mb-1.5 text-[11px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
              Installed packages
            </div>
            {state && state.installed.length > 0 ? (
              <div className="overflow-hidden rounded-md border border-[var(--htk-hairline)]">
                {state.installed.map((entry) => (
                  <div
                    key={entry.name}
                    className="flex items-start gap-2 border-b border-[var(--htk-hairline)] px-2.5 py-2 last:border-b-0"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="htk-data text-[12px] text-[var(--htk-text-primary)]">
                          {entry.name}
                        </span>
                        <span className="rounded border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-1 py-0.5 font-mono text-[10px] text-[var(--htk-text-secondary)]">
                          {entry.version}
                        </span>
                      </div>
                      {entry.description ? (
                        <div className="mt-0.5 truncate text-[10px] text-[var(--htk-text-tertiary)]">
                          {entry.description}
                        </div>
                      ) : null}
                    </div>
                    <Button
                      size="xs"
                      variant="quiet"
                      onClick={() => void removePackage(entry.name)}
                      disabled={busy !== null}
                      title={`Remove ${entry.name}`}
                    >
                      <Trash2 size={11} />
                      Remove
                    </Button>
                  </div>
                ))}
              </div>
            ) : (
              <div className="rounded-md border border-dashed border-[var(--htk-hairline)] px-2.5 py-2 text-[11px] text-[var(--htk-text-tertiary)]">
                No npm packages are installed in the managed Requestly directory.
              </div>
            )}
          </div>

          <div className="rounded-md border border-[var(--htk-hairline)] p-2.5">
            <Label>Install packages with npm</Label>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <Input
                value={specifierText}
                onChange={(value) => {
                  setSpecifierText(value);
                  setError(null);
                }}
                disabled={busy !== null}
                placeholder="cheerio@1.0.0, xml2js@0.6.2 @scope/pkg"
                mono
                className="min-w-[220px] flex-1"
              />
              <Button
                variant="signal"
                size="sm"
                onClick={() => void install()}
                disabled={busy !== null || !consent || !specifierText.trim()}
              >
                {busy === 'install' ? 'Installing…' : 'Install Requestly packages'}
              </Button>
            </div>
            <label className="mt-2 flex cursor-pointer items-start gap-2 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
              <input
                type="checkbox"
                checked={consent}
                onChange={(event) => setConsent(event.target.checked)}
                disabled={busy !== null}
                className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--htk-signal)]"
              />
              <span>
                <ShieldAlert size={11} className="mr-1 inline text-[var(--htk-warn)]" />
                I consent to npm downloading and installing these packages from the configured
                registry, and to Requestly scripts I have enabled requiring them inside the
                sandbox. HTK runs npm with <code className="font-mono">--ignore-scripts</code> and
                installs only into the managed directory above; install scripts are not executed.
              </span>
            </label>
          </div>

          <div className="rounded-md border border-[var(--htk-hairline)] p-2.5">
            <Label>Use an existing node_modules directory</Label>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <input
                value={directoryText}
                onChange={(event) => {
                  setDirectoryText(event.target.value);
                  setError(null);
                }}
                disabled={busy !== null}
                placeholder="/path/to/project/node_modules"
                spellCheck={false}
                className={`${inputClass} htk-data min-w-[220px] flex-1`}
              />
              <Button
                size="sm"
                onClick={() => void addDirectory()}
                disabled={busy !== null || !directoryText.trim()}
              >
                <FolderOpen size={12} />
                {busy === 'add-directory' ? 'Adding…' : 'Add directory'}
              </Button>
            </div>
            {state && state.extraDirectories.length > 0 ? (
              <div className="mt-2 space-y-1">
                {state.extraDirectories.map((directory) => (
                  <div
                    key={directory}
                    className="flex items-center gap-2 rounded border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 py-1"
                  >
                    <span className="htk-data min-w-0 flex-1 break-all text-[10px] text-[var(--htk-text-secondary)]">
                      {directory}
                    </span>
                    <Button
                      size="xs"
                      variant="quiet"
                      onClick={() => void removeDirectory(directory)}
                      disabled={busy !== null}
                    >
                      Remove
                    </Button>
                  </div>
                ))}
              </div>
            ) : null}
            <div className="mt-1.5 text-[10px] leading-4 text-[var(--htk-text-tertiary)]">
              Existing directories are read-only bundle sources. Packages resolved from them are
              sandboxed exactly like packages installed into the managed directory.
            </div>
          </div>

          {status ? (
            <div className="font-mono text-[11px] leading-4 text-[var(--htk-signal)]">{status}</div>
          ) : null}
          {error ? (
            <div className="font-mono text-[11px] leading-4 text-[var(--htk-danger)]">{error}</div>
          ) : null}
          {output ? (
            <pre className="max-h-32 overflow-auto whitespace-pre-wrap rounded border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2 font-mono text-[10px] leading-4 text-[var(--htk-text-tertiary)]">
              {output}
            </pre>
          ) : null}
        </div>
      )}
    </section>
  );
}
