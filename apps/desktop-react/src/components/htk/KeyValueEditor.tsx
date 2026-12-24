import { Plus, Trash2 } from 'lucide-react';
import type { KeyValue } from '@/lib/api-model';
import { newId } from '@/lib/api-model';
import { cn } from '@/lib/utils';

export function KeyValueEditor({
  rows,
  onChange,
  keyPlaceholder = 'key',
  valuePlaceholder = 'value',
  addLabel = 'Add row',
}: {
  rows: KeyValue[];
  onChange: (rows: KeyValue[]) => void;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
  addLabel?: string;
}) {
  const update = (index: number, patch: Partial<KeyValue>) => {
    onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };
  const remove = (index: number) => {
    onChange(rows.filter((_, i) => i !== index));
  };
  return (
    <div className="p-3">
      <div className="overflow-hidden rounded-md border border-[var(--htk-hairline)]">
        {rows.length === 0 ? (
          <div className="px-3 py-5 text-center text-[12px] text-[var(--htk-text-tertiary)]">
            No rows yet.
          </div>
        ) : (
          rows.map((row, index) => (
            <div
              key={row.id ?? index}
              className="grid grid-cols-[24px_minmax(120px,32%)_1fr_28px] items-center border-b border-[var(--htk-hairline)] last:border-b-0"
            >
              <label className="flex h-8 items-center justify-center">
                <input
                  type="checkbox"
                  checked={row.enabled}
                  onChange={(event) => update(index, { enabled: event.target.checked })}
                  className="h-3 w-3 accent-[var(--htk-signal)]"
                  aria-label={`Enable ${row.key || 'row'}`}
                />
              </label>
              <input
                value={row.key}
                onChange={(event) => update(index, { key: event.target.value })}
                placeholder={keyPlaceholder}
                spellCheck={false}
                className={cn(
                  'h-8 border-l border-[var(--htk-hairline)] bg-transparent px-2 font-mono text-[12px] text-[var(--htk-info)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:bg-[var(--htk-raised)]',
                  !row.enabled && 'opacity-45',
                )}
              />
              <input
                value={row.value}
                onChange={(event) => update(index, { value: event.target.value })}
                placeholder={valuePlaceholder}
                spellCheck={false}
                className={cn(
                  'h-8 border-l border-[var(--htk-hairline)] bg-transparent px-2 font-mono text-[12px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:bg-[var(--htk-raised)]',
                  !row.enabled && 'opacity-45',
                )}
              />
              <button
                type="button"
                aria-label="Remove row"
                onClick={() => remove(index)}
                className="flex h-8 items-center justify-center border-l border-[var(--htk-hairline)] text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-danger)]"
              >
                <Trash2 size={12} />
              </button>
            </div>
          ))
        )}
      </div>
      <button
        type="button"
        onClick={() =>
          onChange([
            ...rows,
            { id: newId('kv'), key: '', value: '', enabled: true },
          ])
        }
        className="mt-2 inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2 text-[12px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
      >
        <Plus size={12} />
        {addLabel}
      </button>
    </div>
  );
}
