import { useEffect, useRef, useState } from 'react';
import {
  Check,
  Download,
  FolderOpen,
  Globe,
  Plus,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { ApiWorkspace } from '@/lib/use-api';
import {
  mergeVariableDraft,
  newApiVariable,
  type ApiEnvironmentModel,
  type ApiGlobalsModel,
  type ApiVariableModel,
} from '@/lib/api/environments';
import { API_SECRET_MASK } from '@/lib/api/variables';
import { base64ToBytes, bytesToUtf8 } from '@/lib/api/encoding';
import { cn } from '@/lib/utils';
import { Button, IconButton, Input, Label, Modal, Notice, Toggle } from './ui';
import { Switch } from '@/components/motion/switch';

type Selection = { kind: 'env'; id: string } | { kind: 'globals' };

export function EnvironmentPanel({
  workspace,
  onClose,
}: {
  workspace: ApiWorkspace;
  onClose: () => void;
}) {
  const initialSelection: Selection = workspace.activeEnvironment
    ? { kind: 'env', id: workspace.activeEnvironment.id }
    : workspace.environments[0]
      ? { kind: 'env', id: workspace.environments[0].id }
      : { kind: 'globals' };
  const [selection, setSelection] = useState<Selection>(initialSelection);
  const [name, setName] = useState('');
  const [draftVariables, setDraftVariables] = useState<ApiVariableModel[]>([]);
  const [draftGlobals, setDraftGlobals] = useState<ApiGlobalsModel>({
    variables: [],
  });
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [importSource, setImportSource] = useState('');
  const [importBusy, setImportBusy] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<{
    label: string;
    action: () => void;
  } | null>(null);
  const selectedEnvRef = useRef<ApiEnvironmentModel | null>(null);
  const shownGlobalsRef = useRef<ApiGlobalsModel | null>(null);

  const loadSelection = (next: Selection) => {
    setSelection(next);
    setError(null);
    setStatus(null);
    if (next.kind === 'globals') {
      selectedEnvRef.current = null;
      setDraftGlobals({
        variables: workspace.globals.variables.map((variable) => ({ ...variable })),
      });
      setDraftVariables(
        workspace.globals.variables.map((variable) => ({ ...variable })),
      );
      return;
    }
    const env = workspace.environments.find((item) => item.id === next.id) ?? null;
    selectedEnvRef.current = env;
    setName(env?.name ?? '');
    setDraftVariables((env?.variables ?? []).map((variable) => ({ ...variable })));
    setDraftGlobals({
      variables: workspace.globals.variables.map((variable) => ({ ...variable })),
    });
  };

  useEffect(() => {
    // Refresh when the selected environment document changes after save/sync.
    if (selection.kind === 'globals') {
      // Another environment changing must not reset unsaved globals.
      if (workspace.globals === shownGlobalsRef.current) return;
      shownGlobalsRef.current = workspace.globals;
      setDraftGlobals({
        variables: workspace.globals.variables.map((variable) => ({ ...variable })),
      });
      setDraftVariables(
        workspace.globals.variables.map((variable) => ({ ...variable })),
      );
    } else {
      const env = workspace.environments.find((item) => item.id === selection.id);
      if (env && env !== selectedEnvRef.current) {
        const base = selectedEnvRef.current;
        selectedEnvRef.current = env;
        if (base?.id === env.id) {
          // Saved, or changed by a script or an AI tool while being edited.
          if (env.name !== base.name) setName(env.name);
          setDraftVariables((draft) =>
            mergeVariableDraft(base.variables, draft, env.variables),
          );
        } else {
          setName(env.name);
          setDraftVariables(env.variables.map((variable) => ({ ...variable })));
        }
      }
    }
  }, [workspace.environments, workspace.globals, selection]);

  const isGlobals = selection.kind === 'globals';
  const selectedEnv =
    selection.kind === 'env'
      ? workspace.environments.find((item) => item.id === selection.id) ?? null
      : null;
  const rows = isGlobals ? draftGlobals.variables : draftVariables;

  const updateRow = (index: number, patch: Partial<ApiVariableModel>) => {
    const next = rows.map((row, i) => (i === index ? { ...row, ...patch } : row));
    if (isGlobals) setDraftGlobals({ variables: next });
    else setDraftVariables(next);
  };

  const addRow = () => {
    const row = newApiVariable();
    if (isGlobals) setDraftGlobals({ variables: [...rows, row] });
    else setDraftVariables([...rows, row]);
  };

  const removeRow = (index: number) => {
    const next = rows.filter((_, i) => i !== index);
    if (isGlobals) setDraftGlobals({ variables: next });
    else setDraftVariables(next);
  };

  const save = async () => {
    setError(null);
    setStatus(null);
    if (isGlobals) {
      const ok = await workspace.saveGlobals(draftGlobals);
      setStatus(ok ? 'Globals saved' : 'Could not save globals');
      if (ok) {
        setDraftGlobals({
          variables: workspace.globals.variables.map((variable) => ({ ...variable })),
        });
      }
      return;
    }
    if (!selectedEnv) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError('Environment name must not be empty.');
      return;
    }
    const updated: ApiEnvironmentModel = {
      ...selectedEnv,
      name: trimmed,
      variables: draftVariables,
    };
    const ok = await workspace.saveEnvironment(updated);
    setStatus(ok ? 'Environment saved' : 'Could not save environment');
    if (ok) {
      const fresh = workspace.environments.find((item) => item.id === updated.id);
      if (fresh) {
        selectedEnvRef.current = fresh;
        setDraftVariables(fresh.variables.map((variable) => ({ ...variable })));
      } else {
        setDraftVariables(
          draftVariables.map((variable) => ({
            ...variable,
            value: variable.secret ? '' : variable.value,
          })),
        );
      }
    }
  };

  const confirmDelete = async () => {
    const pending = pendingDelete;
    setPendingDelete(null);
    if (!pending) return;
    pending.action();
  };

  const importEnvironment = async () => {
    setImportBusy(true);
    setError(null);
    setStatus(null);
    try {
      const env = await workspace.importPostmanEnvironment(importSource);
      setImportSource('');
      setStatus(`Imported "${env.name}"`);
      loadSelection({ kind: 'env', id: env.id });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportBusy(false);
    }
  };

  const chooseEnvironmentFile = async () => {
    try {
      const picked = await window.htk.dialogs.openFile([
        { name: 'Postman environment', extensions: ['json'] },
      ]);
      if (!picked) return;
      const text = bytesToUtf8(base64ToBytes(picked.base64));
      setImportSource(text);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const createNew = async () => {
    const env = await workspace.createEnvironment(
      `Environment ${workspace.environments.length + 1}`,
    );
    loadSelection({ kind: 'env', id: env.id });
  };

  return (
    <Modal
      title="Environments & globals"
      icon={<Globe size={16} />}
      onClose={onClose}
      width={820}
      height={640}
    >
      <div className="flex h-full min-h-0">
        <div className="flex w-[232px] shrink-0 flex-col border-r border-[var(--htk-hairline)]">
          <div className="flex items-center gap-2 border-b border-[var(--htk-hairline)] p-2">
            <Button size="sm" onClick={() => void createNew()} className="flex-1">
              <Plus size={12} /> New
            </Button>
          </div>
          <div className="min-h-0 flex-1 overflow-auto py-1">
            {workspace.environments.map((environment) => {
              const selected =
                selection.kind === 'env' && selection.id === environment.id;
              const active = workspace.activeEnvironmentId === environment.id;
              return (
                <div
                  key={environment.id}
                  className={cn(
                    'flex h-8 cursor-pointer items-center gap-1 px-2 outline-none',
                    selected
                      ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-text-primary)]'
                      : 'text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)]',
                  )}
                  onClick={() => loadSelection({ kind: 'env', id: environment.id })}
                >
                  <span className="min-w-0 flex-1 truncate text-[12px]">
                    {environment.name}
                  </span>
                  {active ? (
                    <span className="font-mono text-[9px] uppercase text-[var(--htk-signal)]">
                      active
                    </span>
                  ) : null}
                  <IconButton
                    label="Delete environment"
                    danger
                    onClick={() =>
                      setPendingDelete({
                        label: `the "${environment.name}" environment`,
                        action: () => {
                          void workspace.deleteEnvironment(environment).then(() => {
                            const list = workspace.environments.filter(
                              (item) => item.id !== environment.id,
                            );
                            if (list.length) {
                              loadSelection({ kind: 'env', id: list[0].id });
                            } else {
                              loadSelection({ kind: 'globals' });
                            }
                          });
                        },
                      })
                    }
                  >
                    <Trash2 size={12} />
                  </IconButton>
                </div>
              );
            })}
            <div
              className={cn(
                'flex h-8 cursor-pointer items-center gap-1 px-2 outline-none',
                isGlobals
                  ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-text-primary)]'
                  : 'text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)]',
              )}
              onClick={() => loadSelection({ kind: 'globals' })}
            >
              <span className="min-w-0 flex-1 truncate text-[12px]">Globals</span>
              <IconButton
                label="Clear globals"
                danger
                disabled={workspace.globals.variables.length === 0}
                onClick={() =>
                  setPendingDelete({
                    label: 'all workspace globals',
                    action: () => {
                      void workspace.saveGlobals({ variables: [] }).then(() => {
                        setDraftGlobals({ variables: [] });
                        setDraftVariables([]);
                        setStatus('Globals cleared');
                      });
                    },
                  })
                }
              >
                <Trash2 size={12} />
              </IconButton>
            </div>
          </div>
        </div>

        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center gap-2 px-3 py-2">
            {isGlobals ? (
              <div className="flex h-7 flex-1 items-center text-[13px] font-medium text-[var(--htk-text-primary)]">
                Workspace globals
              </div>
            ) : (
              <Input
                value={name}
                onChange={setName}
                placeholder="Environment name"
                className="h-8 flex-1 text-[13px]"
              />
            )}
            {!isGlobals && selectedEnv ? (
              <Button
                size="sm"
                variant={
                  workspace.activeEnvironmentId === selectedEnv.id
                    ? 'outline'
                    : 'quiet'
                }
                onClick={() => workspace.selectEnvironment(selectedEnv.id)}
              >
                {workspace.activeEnvironmentId === selectedEnv.id ? 'Active' : 'Use'}
              </Button>
            ) : null}
          </div>
          <div className="px-3 pb-2 text-[11px] leading-[1.4] text-[var(--htk-text-tertiary)]">
            {isGlobals
              ? 'Globals are the lowest-precedence scope: request → environment → collection → globals.'
              : `Secrets are stored in the secure credential store and shown as ${API_SECRET_MASK} in the environment file.`}
          </div>
          <div className="min-h-0 flex-1 overflow-auto border-y border-[var(--htk-hairline)] px-2 py-1">
            {rows.length === 0 ? (
              <div className="py-6 text-center text-[12px] text-[var(--htk-text-tertiary)]">
                No variables yet.
              </div>
            ) : (
              rows.map((variable, index) => (
                <div
                  key={variable.id}
                  className="flex items-center gap-1.5 border-b border-[var(--htk-hairline)] py-1.5 last:border-b-0"
                >
                  <Switch
                    size="sm"
                    checked={variable.enabled}
                    onCheckedChange={(enabled) => updateRow(index, { enabled })}
                    ariaLabel="Enable variable"
                  />
                  <Input
                    value={variable.key}
                    onChange={(value) => updateRow(index, { key: value })}
                    placeholder="key"
                    className="w-[150px] shrink-0"
                  />
                  <Input
                    value={variable.value}
                    onChange={(value) => updateRow(index, { value })}
                    placeholder={variable.secret ? API_SECRET_MASK : 'value'}
                    className={cn('min-w-0 flex-1', variable.secret && 'text-[var(--htk-text-secondary)]')}
                  />
                  <button
                    type="button"
                    onClick={() => updateRow(index, { secret: !variable.secret })}
                    className={cn(
                      'h-6 shrink-0 rounded border px-1.5 font-mono text-[9px] uppercase outline-none',
                      variable.secret
                        ? 'border-[var(--htk-warn)] bg-[color-mix(in_srgb,var(--htk-warn)_14%,transparent)] text-[var(--htk-warn)]'
                        : 'border-[var(--htk-hairline)] text-[var(--htk-text-tertiary)]',
                    )}
                  >
                    {variable.secret ? 'secret' : 'plain'}
                  </button>
                  <IconButton
                    label="Remove variable"
                    onClick={() => removeRow(index)}
                  >
                    <X size={12} />
                  </IconButton>
                </div>
              ))
            )}
          </div>
          <div className="shrink-0 space-y-2 p-3">
            {error ? <Notice tone="danger">{error}</Notice> : null}
            {status ? <Notice tone="signal">{status}</Notice> : null}
            {workspace.environmentsError ? (
              <Notice tone="danger">{workspace.environmentsError}</Notice>
            ) : null}
            {workspace.environmentWarnings.length > 0 ? (
              <Notice tone="warn">
                {workspace.environmentWarnings.join('\n')}
              </Notice>
            ) : null}
            <div className="flex flex-wrap items-center gap-1.5">
              <Button size="sm" onClick={addRow}>
                <Plus size={12} /> Add variable
              </Button>
              <Button size="sm" variant="signal" onClick={() => void save()}>
                <Check size={12} /> Save
              </Button>
              {!isGlobals ? (
                <Button
                  size="sm"
                  onClick={() =>
                    selectedEnv &&
                    setPendingDelete({
                      label: `the "${selectedEnv.name}" environment`,
                      action: () => {
                        void workspace.deleteEnvironment(selectedEnv).then(() => {
                          const list = workspace.environments.filter(
                            (item) => item.id !== selectedEnv.id,
                          );
                          if (list.length) {
                            loadSelection({ kind: 'env', id: list[0].id });
                          } else {
                            loadSelection({ kind: 'globals' });
                          }
                        });
                      },
                    })
                  }
                  disabled={!selectedEnv}
                >
                  <Trash2 size={12} /> Delete
                </Button>
              ) : null}
              <div className="flex-1" />
              {!isGlobals ? (
                <Button
                  size="sm"
                  variant="quiet"
                  disabled={!selectedEnv}
                  onClick={() => {
                    if (!selectedEnv) return;
                    void workspace
                      .exportPostmanEnvironment(selectedEnv)
                      .then((path) => {
                        if (path) setStatus(`Exported to ${path}`);
                      })
                      .catch((err) =>
                        setError(err instanceof Error ? err.message : String(err)),
                      );
                  }}
                >
                  <Download size={12} /> Export
                </Button>
              ) : null}
            </div>
            <div className="border-t border-[var(--htk-hairline)] pt-2">
              <Label>Postman environment (paste JSON or choose a file)</Label>
              <div className="mt-1 flex items-start gap-1.5">
                <textarea
                  value={importSource}
                  onChange={(event) => setImportSource(event.target.value)}
                  placeholder={'{"name": "Local", "values": [ … ] }'}
                  spellCheck={false}
                  rows={2}
                  className="htk-data min-h-[48px] min-w-0 flex-1 resize-y rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-1.5 text-[11px] text-[var(--htk-text-primary)] outline-none focus:border-[var(--htk-border-strong)]"
                />
                <div className="flex shrink-0 flex-col gap-1">
                  <Button
                    size="xs"
                    onClick={() => void chooseEnvironmentFile()}
                    title="Choose a Postman environment JSON file"
                  >
                    <FolderOpen size={11} /> File
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={importBusy || !importSource.trim()}
                    onClick={() => void importEnvironment()}
                  >
                    <Upload size={11} />
                    {importBusy ? 'Importing…' : 'Import'}
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      {pendingDelete ? (
        <div className="fixed inset-0 z-[95] flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-[420px] rounded-lg border border-[var(--htk-border-strong)] bg-[var(--htk-overlay)] p-4 shadow-2xl">
            <div className="font-display text-[14px] font-semibold text-[var(--htk-text-primary)]">
              {pendingDelete.label.startsWith('all ') ? 'Clear globals?' : 'Delete environment?'}
            </div>
            <div className="mt-2 text-[12px] text-[var(--htk-text-secondary)]">
              Remove {pendingDelete.label}. This cannot be undone.
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <Button size="sm" onClick={() => setPendingDelete(null)}>
                Cancel
              </Button>
              <Button size="sm" variant="danger" onClick={() => void confirmDelete()}>
                {pendingDelete.label.startsWith('all ') ? 'Clear' : 'Delete'}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
