import { useState } from 'react';
import {
  ChevronDown,
  Download,
  FileJson,
  FileSpreadsheet,
  Folder,
  Play,
  Square,
  X,
} from 'lucide-react';
import type { ApiWorkspace } from '@/lib/use-api';
import { MethodPill } from '@/components/htk/MethodPill';
import { formatDuration, statusTone } from '@/lib/format';
import { cn } from '@/lib/utils';
import { Button, IconButton, Label, Notice, Toggle } from './ui';

const TARGET_NONE = '';

export function RunnerView({
  workspace,
  connected,
}: {
  workspace: ApiWorkspace;
  connected: boolean;
}) {
  const [targetOpen, setTargetOpen] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const collection = workspace.selectedCollection;
  const run = workspace.run;
  const folders = collection ? workspace.flattenFolders(collection) : [];
  const targetFolder = workspace.runTargetFolderId
    ? workspace.findItem(collection, workspace.runTargetFolderId)
    : null;
  const targetLabel = !collection
    ? 'No collection selected'
    : targetFolder && targetFolder.kind === 'folder'
      ? `${collection.name} / ${targetFolder.name}`
      : collection.name;
  const canRun =
    connected && !!collection && !workspace.running && workspace.runDataError == null;
  const total = run ? (run.expectedRows === 0 ? 1 : run.expectedRows) : 1;
  const progress = run ? Math.min(1, run.completed / total) : 0;

  const exportReport = async (format: 'json' | 'junit' | 'sarif') => {
    setExportError(null);
    try {
      await workspace.exportRunReport(format);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 px-2 pt-2 pb-1">
        <Label className="flex-1">Collection runner</Label>
        {workspace.running ? (
          <span className="font-mono text-[10px] text-[var(--htk-warn)]">running</span>
        ) : null}
      </div>
      <div className="relative px-2">
        <button
          type="button"
          disabled={!collection}
          onClick={() => setTargetOpen((open) => !open)}
          className="flex h-7 w-full items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 text-left outline-none hover:border-[var(--htk-border-strong)] disabled:opacity-50"
        >
          <Folder size={11} className="shrink-0 text-[var(--htk-text-tertiary)]" />
          <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--htk-text-primary)]">
            {targetLabel}
          </span>
          <ChevronDown size={10} className="text-[var(--htk-text-tertiary)]" />
        </button>
        {targetOpen && collection ? (
          <div className="absolute left-2 right-2 top-8 z-20 max-h-[180px] overflow-auto rounded-md border border-[var(--htk-border-strong)] bg-[var(--htk-overlay)] p-1 shadow-xl">
            <button
              type="button"
              onClick={() => {
                workspace.selectRunTarget(null);
                setTargetOpen(false);
              }}
              className={cn(
                'flex h-6 w-full items-center rounded px-1.5 text-left text-[12px] outline-none',
                workspace.runTargetFolderId == null
                  ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                  : 'text-[var(--htk-text-primary)] hover:bg-[var(--htk-raised)]',
              )}
            >
              <span className="truncate">{collection.name}</span>
            </button>
            {folders.map(({ folder, path }) => (
              <button
                key={folder.id}
                type="button"
                onClick={() => {
                  workspace.selectRunTarget(folder.id);
                  setTargetOpen(false);
                }}
                className={cn(
                  'flex h-6 w-full items-center rounded px-1.5 text-left text-[12px] outline-none',
                  workspace.runTargetFolderId === folder.id
                    ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                    : 'text-[var(--htk-text-primary)] hover:bg-[var(--htk-raised)]',
                )}
              >
                <span className="truncate">{path || folder.name}</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>

      <div className="flex items-center gap-2 px-2 pt-2">
        <input
          value={String(workspace.runIterations)}
          inputMode="numeric"
          onChange={(event) => {
            const parsed = Number.parseInt(event.target.value, 10);
            if (Number.isFinite(parsed)) workspace.setRunIterations(parsed);
          }}
          className="h-6 w-[58px] rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-1.5 font-mono text-[11px] text-[var(--htk-text-primary)] outline-none focus:border-[var(--htk-border-strong)]"
          aria-label="Iterations"
        />
        <span className="min-w-0 flex-1 truncate text-[11px] text-[var(--htk-text-tertiary)]">
          {workspace.runDataPreview ? 'from data file' : 'iterations'}
        </span>
        <Toggle
          checked={workspace.runStopOnFailure}
          onChange={workspace.setRunStopOnFailure}
          label="stop on failure"
        />
      </div>

      <div className="px-2 pt-2">
        <div className="flex items-center gap-1">
          <Button
            size="sm"
            className="min-w-0 flex-1 justify-start"
            variant="outline"
            onClick={() => void workspace.chooseRunDataFile()}
            title="Choose a CSV or JSON data file"
          >
            <FileSpreadsheet size={12} />
            <span className="truncate">
              {workspace.runDataPath || 'data file: .csv or .json'}
            </span>
          </Button>
          {workspace.runDataPath ? (
            <IconButton label="Clear data file" onClick={workspace.clearRunData}>
              <X size={11} />
            </IconButton>
          ) : null}
        </div>
        {workspace.runDataError ? (
          <div className="mt-1">
            <Notice tone="danger">{workspace.runDataError}</Notice>
          </div>
        ) : workspace.runDataPreview ? (
          <div className="mt-1">
            <Notice tone="signal">
              {workspace.runDataPreview.format.toUpperCase()} ·{' '}
              {workspace.runDataPreview.summary}
            </Notice>
          </div>
        ) : null}
        {workspace.runError ? (
          <div className="mt-1">
            <Notice tone="danger">{workspace.runError}</Notice>
          </div>
        ) : null}
      </div>

      <div className="flex items-center gap-1.5 px-2 py-2">
        <Button
          size="sm"
          variant="signal"
          className="min-w-0 flex-1"
          disabled={!canRun}
          onClick={() => void workspace.startRun()}
        >
          <Play size={12} /> {workspace.running ? 'Running…' : 'Run'}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!workspace.running}
          onClick={workspace.stopRun}
        >
          <Square size={11} /> Stop
        </Button>
      </div>

      {run ? (
        <div className="space-y-1.5 border-t border-[var(--htk-hairline)] px-2 py-2">
          <div className="flex items-center gap-2">
            <span
              className="flex-1 font-mono text-[11px]"
              style={{
                color: run.failed > 0 ? 'var(--htk-danger)' : 'var(--htk-signal)',
              }}
            >
              {run.summary}
            </span>
            <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
              {run.completed}/{total}
            </span>
          </div>
          <div className="h-[3px] overflow-hidden rounded-full bg-[var(--htk-hairline)]">
            <div
              className="h-full rounded-full transition-[width]"
              style={{
                width: `${progress * 100}%`,
                backgroundColor: run.failed > 0 ? 'var(--htk-danger)' : 'var(--htk-signal)',
              }}
            />
          </div>
          {run.stopped ? (
            <div className="text-[11px] text-[var(--htk-warn)]">
              Stopped after the in-flight request.
            </div>
          ) : null}
          <div className="truncate text-[10px] text-[var(--htk-text-tertiary)]">
            {run.reportPath ?? run.reportError ?? 'Report pending'}
          </div>
          {exportError ? <Notice tone="danger">{exportError}</Notice> : null}
          <div className="flex items-center justify-end gap-1">
            <Button
              size="xs"
              variant="quiet"
              title="Export JSON report"
              disabled={workspace.running || run.rows.length === 0}
              onClick={() => void exportReport('json')}
            >
              <FileJson size={11} /> JSON
            </Button>
            <Button
              size="xs"
              variant="quiet"
              title="Export JUnit XML"
              disabled={workspace.running || run.rows.length === 0}
              onClick={() => void exportReport('junit')}
            >
              <Download size={11} /> JUnit
            </Button>
            <Button
              size="xs"
              variant="quiet"
              title="Export SARIF"
              disabled={workspace.running || run.rows.length === 0}
              onClick={() => void exportReport('sarif')}
            >
              <Download size={11} /> SARIF
            </Button>
          </div>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-auto border-t border-[var(--htk-hairline)]">
        {!run || run.rows.length === 0 ? (
          <div className="p-4 text-center">
            <div className="text-[12px] font-medium text-[var(--htk-text-primary)]">
              {connected ? 'No run yet' : 'Runner is offline'}
            </div>
            <div className="mt-1 text-[12px] leading-[1.45] text-[var(--htk-text-secondary)]">
              {connected
                ? 'Choose a target, iterations and an optional data file, then Run. Requests execute in saved order.'
                : 'Connect to the daemon to run collections.'}
            </div>
          </div>
        ) : (
          run.rows.map((row, index) => {
            const color = !row.done
              ? 'var(--htk-text-tertiary)'
              : row.skipped
                ? 'var(--htk-warn)'
                : row.failed
                  ? 'var(--htk-danger)'
                  : 'var(--htk-signal)';
            return (
              <div
                key={`${row.iteration}-${row.requestId}-${index}`}
                className="border-b border-[var(--htk-hairline)] px-2 py-1.5"
              >
                <div className="flex items-center gap-1.5">
                  <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                    #{row.iteration}
                  </span>
                  <MethodPill method={row.method} />
                  <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--htk-text-primary)]">
                    {row.name}
                  </span>
                  <span
                    className="font-mono text-[10px]"
                    style={{
                      color:
                        row.done && row.status === 0
                          ? 'var(--htk-danger)'
                          : statusTone(row.status),
                    }}
                  >
                    {!row.done ? '…' : row.status === 0 ? 'ERR' : row.status}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                  <span>{row.done ? formatDuration(row.durationMs) : 'running'}</span>
                  {row.totalAssertions > 0 ? (
                    <span
                      style={{
                        color:
                          row.failedAssertions > 0
                            ? 'var(--htk-danger)'
                            : 'var(--htk-text-secondary)',
                      }}
                    >
                      {row.assertionSummary}
                    </span>
                  ) : null}
                  {row.totalExtractions > 0 ? (
                    <span
                      style={{
                        color:
                          row.missingVariables.length > 0
                            ? 'var(--htk-danger)'
                            : 'var(--htk-text-secondary)',
                      }}
                    >
                      {Object.keys(row.extracted).length}/{row.totalExtractions} extracted
                    </span>
                  ) : null}
                  {row.done ? (
                    <span
                      className="ml-auto rounded border px-1 py-0.5 text-[9px] font-medium uppercase"
                      style={{
                        color,
                        borderColor: `color-mix(in srgb, ${color} 30%, transparent)`,
                        backgroundColor: `color-mix(in srgb, ${color} 10%, transparent)`,
                      }}
                    >
                      {row.skipped ? 'SKIP' : row.failed ? 'FAIL' : 'PASS'}
                    </span>
                  ) : null}
                </div>
                {row.error ? (
                  <div className="mt-1 line-clamp-2 text-[10px] text-[var(--htk-danger)]">
                    {row.error}
                  </div>
                ) : null}
                {row.missingVariables.length > 0 ? (
                  <div className="mt-1 line-clamp-2 text-[10px] text-[var(--htk-danger)]">
                    missing: {row.missingVariables.join(', ')}
                  </div>
                ) : Object.keys(row.extracted).length > 0 ? (
                  <div className="mt-1 truncate font-mono text-[10px] text-[var(--htk-text-secondary)]">
                    {Object.entries(row.extracted)
                      .map(([key, value]) => `{{${key}}} = ${value}`)
                      .join('  ')}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
