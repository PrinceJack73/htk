import { Plus, Trash2 } from 'lucide-react';
import { newHeaderRow, type EditableHeaderRow } from './paused-model';

export function PausedHeaderRows({
  rows,
  onChange,
  disabled = false,
}: {
  rows: EditableHeaderRow[];
  onChange: (rows: EditableHeaderRow[]) => void;
  disabled?: boolean;
}) {
  const update = (index: number, patch: Partial<Omit<EditableHeaderRow, 'id'>>) => {
    onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };
  return (
    <div className="min-w-0">
      {rows.length === 0 ? (
        <div className="rounded-[4px] border border-dashed border-[var(--htk-hairline)] px-2 py-1.5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          No headers. Continue leaves the original headers untouched.
        </div>
      ) : (
        <div className="overflow-hidden rounded-[4px] border border-[var(--htk-hairline)]">
          {rows.map((row, index) => (
            <div
              key={row.id}
              className="grid grid-cols-[22px_minmax(90px,32%)_1fr_26px] items-center border-b border-[var(--htk-hairline)] last:border-b-0"
            >
              <label className="flex h-7 items-center justify-center">
                <input
                  type="checkbox"
                  checked={row.enabled}
                  disabled={disabled}
                  onChange={(event) =>
                    update(index, { enabled: event.target.checked })
                  }
                  aria-label={`Enable header ${row.name || index + 1}`}
                  className="h-3 w-3 accent-[var(--htk-signal)]"
                />
              </label>
              <input
                value={row.name}
                onChange={(event) => update(index, { name: event.target.value })}
                placeholder="Header name"
                aria-label={`Header ${index + 1} name`}
                disabled={disabled}
                spellCheck={false}
                className="h-7 min-w-0 border-l border-[var(--htk-hairline)] bg-transparent px-2 font-mono text-[11px] text-[var(--htk-info)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:bg-[var(--htk-raised)] disabled:opacity-45"
              />
              <input
                value={row.value}
                onChange={(event) => update(index, { value: event.target.value })}
                placeholder="Value"
                aria-label={`Header ${index + 1} value`}
                disabled={disabled}
                spellCheck={false}
                className="h-7 min-w-0 border-l border-[var(--htk-hairline)] bg-transparent px-2 font-mono text-[11px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:bg-[var(--htk-raised)] disabled:opacity-45"
              />
              <button
                type="button"
                aria-label={`Remove header ${index + 1}`}
                disabled={disabled}
                onClick={() => onChange(rows.filter((_, i) => i !== index))}
                className="flex h-7 items-center justify-center border-l border-[var(--htk-hairline)] text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-danger)] disabled:opacity-40"
              >
                <Trash2 size={11} />
              </button>
            </div>
          ))}
        </div>
      )}
      <button
        type="button"
        disabled={disabled}
        onClick={() => onChange([...rows, newHeaderRow()])}
        className="mt-1 inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--htk-hairline)] px-1.5 text-[10.5px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
      >
        <Plus size={11} />
        Add header
      </button>
    </div>
  );
}
