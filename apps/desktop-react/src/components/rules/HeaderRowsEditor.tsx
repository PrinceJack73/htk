import { Plus, Trash2 } from 'lucide-react';
import type { RuleHeader } from '@/lib/rules-model';

export function HeaderRowsEditor({
  headers,
  onChange,
  namePlaceholder = 'Header name',
  valuePlaceholder = 'Value',
  addLabel = 'Add header',
  disabled = false,
}: {
  headers: RuleHeader[];
  onChange: (headers: RuleHeader[]) => void;
  namePlaceholder?: string;
  valuePlaceholder?: string;
  addLabel?: string;
  disabled?: boolean;
}) {
  const update = (index: number, patch: Partial<RuleHeader>) => {
    onChange(headers.map((header, i) => (i === index ? { ...header, ...patch } : header)));
  };
  return (
    <div className="min-w-0">
      {headers.length === 0 ? (
        <div className="rounded-[4px] border border-dashed border-[var(--htk-hairline)] px-2 py-1.5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          No headers set.
        </div>
      ) : (
        <div className="overflow-hidden rounded-[4px] border border-[var(--htk-hairline)]">
          {headers.map((header, index) => (
            <div
              key={index}
              className="grid grid-cols-[minmax(90px,34%)_1fr_24px] border-b border-[var(--htk-hairline)] last:border-b-0"
            >
              <input
                value={header.name}
                onChange={(event) => update(index, { name: event.target.value })}
                placeholder={namePlaceholder}
                aria-label={`Header ${index + 1} name`}
                disabled={disabled}
                spellCheck={false}
                className="h-7 min-w-0 border-r border-[var(--htk-hairline)] bg-transparent px-2 font-mono text-[11px] text-[var(--htk-info)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:bg-[var(--htk-raised)] disabled:opacity-45"
              />
              <input
                value={header.value}
                onChange={(event) => update(index, { value: event.target.value })}
                placeholder={valuePlaceholder}
                aria-label={`Header ${index + 1} value`}
                disabled={disabled}
                spellCheck={false}
                className="h-7 min-w-0 border-r border-[var(--htk-hairline)] bg-transparent px-2 font-mono text-[11px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:bg-[var(--htk-raised)] disabled:opacity-45"
              />
              <button
                type="button"
                aria-label={`Remove header ${index + 1}`}
                disabled={disabled}
                onClick={() => onChange(headers.filter((_, i) => i !== index))}
                className="flex h-7 items-center justify-center text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-danger)] disabled:opacity-40"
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
        onClick={() => onChange([...headers, { name: '', value: '' }])}
        className="mt-1 inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--htk-hairline)] px-1.5 text-[10.5px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
      >
        <Plus size={11} />
        {addLabel}
      </button>
    </div>
  );
}

export function NameListEditor({
  names,
  onChange,
  placeholder = 'Header name',
  addLabel = 'Add header name',
  disabled = false,
}: {
  names: string[];
  onChange: (names: string[]) => void;
  placeholder?: string;
  addLabel?: string;
  disabled?: boolean;
}) {
  return (
    <div className="min-w-0">
      {names.length === 0 ? (
        <div className="rounded-[4px] border border-dashed border-[var(--htk-hairline)] px-2 py-1.5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          No headers removed.
        </div>
      ) : (
        <div className="overflow-hidden rounded-[4px] border border-[var(--htk-hairline)]">
          {names.map((name, index) => (
            <div
              key={index}
              className="grid grid-cols-[1fr_24px] border-b border-[var(--htk-hairline)] last:border-b-0"
            >
              <input
                value={name}
                onChange={(event) =>
                  onChange(names.map((item, i) => (i === index ? event.target.value : item)))
                }
                placeholder={placeholder}
                aria-label={`Removed header ${index + 1}`}
                disabled={disabled}
                spellCheck={false}
                className="h-7 min-w-0 border-r border-[var(--htk-hairline)] bg-transparent px-2 font-mono text-[11px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:bg-[var(--htk-raised)] disabled:opacity-45"
              />
              <button
                type="button"
                aria-label={`Remove header name ${index + 1}`}
                disabled={disabled}
                onClick={() => onChange(names.filter((_, i) => i !== index))}
                className="flex h-7 items-center justify-center text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-danger)] disabled:opacity-40"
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
        onClick={() => onChange([...names, ''])}
        className="mt-1 inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--htk-hairline)] px-1.5 text-[10.5px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)] disabled:opacity-40"
      >
        <Plus size={11} />
        {addLabel}
      </button>
    </div>
  );
}
