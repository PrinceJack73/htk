import { useState } from 'react';
import { ChevronDown, Pencil, Plus, Trash2, TriangleAlert } from 'lucide-react';
import {
  KEY_VALUE_DATA_TYPES,
  inferKeyValueDataType,
  keyValueDataTypeValid,
  newId,
  parseKeyValuesBulk,
  serializeKeyValuesForBulk,
  type KeyValue,
  type KeyValueDataType,
} from '@/lib/api-model';
import { cn } from '@/lib/utils';
import { SelectMenu } from '@/components/htk/SelectMenu';
import { VariableInput } from '@/components/htk/VariableInput';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/motion/dropdown-menu';
import { Switch } from '@/components/motion/switch';
import { Tooltip } from '@/components/motion/tooltip';

const DATA_TYPE_HINTS: Record<KeyValueDataType, string> = {
  String: 'Text',
  Number: 'Decimal',
  Integer: 'Whole number',
  Boolean: 'true / false',
};

const DATA_TYPE_WARNINGS: Record<Exclude<KeyValueDataType, 'String'>, string> = {
  Number: 'Invalid Number value. Enter a valid number, for example 12.5.',
  Integer: 'Invalid Integer value. Enter a whole number, for example 42.',
  Boolean: 'Invalid Boolean value. Enter true or false.',
};

export interface ManagedKeyValueRow {
  id: string;
  key: string;
  value: string;
  enabled: boolean;
  hint?: string;
  onToggle: (enabled: boolean) => void;
}

export function KeyValueEditor({
  rows,
  onChange,
  keyPlaceholder = 'key',
  valuePlaceholder = 'value',
  addLabel = 'Add row',
  showTypes = false,
  bulkEdit = false,
  autoAppendRow = false,
  autoRows = [],
}: {
  rows: KeyValue[];
  onChange: (rows: KeyValue[]) => void;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
  addLabel?: string;
  showTypes?: boolean;
  bulkEdit?: boolean;
  autoAppendRow?: boolean;
  autoRows?: ManagedKeyValueRow[];
}) {
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkText, setBulkText] = useState('');
  const [bulkError, setBulkError] = useState<string | null>(null);

  const update = (index: number, patch: Partial<KeyValue>) => {
    onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };
  const remove = (index: number) => {
    onChange(rows.filter((_, i) => i !== index));
  };
  const updateValue = (index: number, value: string) => {
    const next = rows.map((row, i) => (i === index ? { ...row, value } : row));
    if (autoAppendRow && index === rows.length - 1 && value !== '') {
      next.push({
        id: newId('kv'),
        key: '',
        value: '',
        enabled: true,
        ...(showTypes ? { dataType: 'String' as const } : {}),
      });
    }
    onChange(next);
  };
  const addRow = (dataType?: KeyValueDataType) => {
    onChange([
      ...rows,
      {
        id: newId('kv'),
        key: '',
        value: '',
        enabled: true,
        ...(dataType ? { dataType } : {}),
      },
    ]);
  };
  const openBulk = () => {
    setBulkText(serializeKeyValuesForBulk(rows));
    setBulkError(null);
    setBulkOpen(true);
  };
  const applyBulk = () => {
    try {
      onChange(parseKeyValuesBulk(bulkText, rows));
      setBulkOpen(false);
      setBulkError(null);
    } catch (err) {
      setBulkError(err instanceof Error ? err.message : String(err));
    }
  };

  if (bulkOpen) {
    return (
      <div className="p-3">
        <div className="overflow-hidden rounded-md border border-[var(--htk-hairline)]">
          <textarea
            value={bulkText}
            onChange={(event) => {
              setBulkText(event.target.value);
              setBulkError(null);
            }}
            rows={Math.min(14, Math.max(6, bulkText.split('\n').length + 1))}
            spellCheck={false}
            aria-label="Bulk edit parameters"
            placeholder={'page:1\nlimit:50\n// filter:active'}
            className="htk-data block min-h-[132px] w-full resize-y bg-[var(--htk-canvas)] p-2 text-[12px] leading-5 text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)]"
          />
        </div>
        <div className="mt-1.5 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
          One parameter per line as key:value. Prefix a line with // to disable it.
        </div>
        {bulkError ? (
          <div className="mt-1 text-[11px] text-[var(--htk-danger)]">{bulkError}</div>
        ) : null}
        <div className="mt-2 flex items-center gap-2">
          <button
            type="button"
            onClick={applyBulk}
            className="inline-flex h-7 items-center gap-1.5 rounded-md bg-[var(--htk-signal)] px-2.5 text-[12px] font-medium text-[#0a0b0d] outline-none hover:brightness-95"
          >
            Apply changes
          </button>
          <button
            type="button"
            onClick={() => {
              setBulkOpen(false);
              setBulkError(null);
            }}
            className="inline-flex h-7 items-center rounded-md border border-[var(--htk-border-strong)] px-2.5 text-[12px] text-[var(--htk-text-primary)] outline-none hover:bg-[var(--htk-raised)]"
          >
            Cancel
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="p-3">
      <div className="overflow-hidden rounded-md border border-[var(--htk-hairline)]">
        {rows.length === 0 && autoRows.length === 0 ? (
          <div className="px-3 py-5 text-center text-[12px] text-[var(--htk-text-tertiary)]">
            No rows yet.
          </div>
        ) : (
          <>
          {rows.map((row, index) => {
            const dataType = row.dataType ?? inferKeyValueDataType(row.value);
            const invalidType = showTypes && !keyValueDataTypeValid(row.value, dataType);
            const warningText =
              invalidType && dataType !== 'String'
                ? DATA_TYPE_WARNINGS[dataType]
                : null;
            return (
              <div
                key={row.id ?? index}
                className={cn(
                  'grid items-center border-b border-[var(--htk-hairline)] last:border-b-0',
                  showTypes
                    ? 'grid-cols-[40px_minmax(110px,26%)_minmax(100px,1fr)_92px_28px]'
                    : 'grid-cols-[40px_minmax(120px,32%)_1fr_28px]',
                )}
              >
                <span className="flex h-8 items-center justify-center">
                  <Switch
                    size="sm"
                    checked={row.enabled}
                    onCheckedChange={(checked) => update(index, { enabled: checked })}
                    ariaLabel={`Enable ${row.key || 'row'}`}
                  />
                </span>
                <VariableInput
                  value={row.key}
                  onChange={(event) => update(index, { key: event.target.value })}
                  placeholder={keyPlaceholder}
                  spellCheck={false}
                  className={cn(
                    'h-8 min-w-0 border-l border-[var(--htk-hairline)] bg-transparent px-2 font-mono text-[12px] text-[var(--htk-info)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:bg-[var(--htk-raised)]',
                    !row.enabled && 'opacity-45',
                  )}
                />
                <div className="flex h-8 min-w-0 items-center border-l border-[var(--htk-hairline)] focus-within:bg-[var(--htk-raised)]">
                  <VariableInput
                    value={row.value}
                    onChange={(event) => updateValue(index, event.target.value)}
                    placeholder={valuePlaceholder}
                    spellCheck={false}
                    aria-invalid={invalidType || undefined}
                    className={cn(
                      'h-8 min-w-0 flex-1 bg-transparent px-2 font-mono text-[12px] outline-none placeholder:text-[var(--htk-text-tertiary)]',
                      invalidType
                        ? 'text-[var(--htk-danger)]'
                        : 'text-[var(--htk-text-primary)]',
                      !row.enabled && 'opacity-45',
                    )}
                  />
                  {warningText ? (
                    <Tooltip content={warningText} delay={120}>
                      <span
                        tabIndex={0}
                        role="img"
                        aria-label={warningText}
                        className="mr-1.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[var(--htk-danger)] outline-none focus-visible:ring-1 focus-visible:ring-[var(--htk-danger)]"
                      >
                        <TriangleAlert size={13} aria-hidden="true" />
                      </span>
                    </Tooltip>
                  ) : null}
                </div>
                {showTypes ? (
                  <div className="flex h-8 min-w-0 items-center border-l border-[var(--htk-hairline)]">
                    <SelectMenu
                      ariaLabel={`Type for ${row.key || 'parameter'}`}
                      value={dataType}
                      onChange={(value) =>
                        update(index, { dataType: value as KeyValueDataType })
                      }
                      options={KEY_VALUE_DATA_TYPES.map((type) => ({
                        value: type,
                        label: type,
                      }))}
                      className="h-8 w-full rounded-none border-0 bg-transparent px-2 font-mono text-[11px] text-[var(--htk-text-secondary)]"
                      itemClassName="font-mono text-[11px]"
                    />
                  </div>
                ) : null}
                <button
                  type="button"
                  aria-label="Remove row"
                  onClick={() => remove(index)}
                  className="flex h-8 items-center justify-center border-l border-[var(--htk-hairline)] text-[var(--htk-text-tertiary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-danger)]"
                >
                  <Trash2 size={12} />
                </button>
              </div>
            );
          })}
          {autoRows.map((row) => (
            <div
              key={row.id}
              title={row.hint}
              className={cn(
                'grid items-center border-b border-[var(--htk-hairline)] bg-[color-mix(in_srgb,var(--htk-canvas)_45%,transparent)] last:border-b-0',
                showTypes
                  ? 'grid-cols-[40px_minmax(110px,26%)_minmax(100px,1fr)_92px_28px]'
                  : 'grid-cols-[40px_minmax(120px,32%)_1fr_28px]',
              )}
            >
              <span className="flex h-8 items-center justify-center">
                <Switch
                  size="sm"
                  checked={row.enabled}
                  onCheckedChange={row.onToggle}
                  ariaLabel={`Enable auto header ${row.key}`}
                />
              </span>
              <span
                className={cn(
                  'flex h-8 min-w-0 items-center truncate border-l border-[var(--htk-hairline)] bg-transparent px-2 font-mono text-[12px] text-[var(--htk-info)]',
                  !row.enabled && 'opacity-45',
                )}
              >
                {row.key}
              </span>
              <span
                className={cn(
                  'flex h-8 min-w-0 items-center truncate border-l border-[var(--htk-hairline)] bg-transparent px-2 font-mono text-[12px] text-[var(--htk-text-secondary)]',
                  !row.enabled && 'opacity-45',
                )}
                title={row.value}
              >
                {row.value}
              </span>
              <span className="flex h-8 items-center justify-center border-l border-[var(--htk-hairline)]">
                <span
                  className="rounded-[2px] border border-[color-mix(in_srgb,var(--htk-text-tertiary)_35%,transparent)] px-1 font-mono text-[8px] font-medium uppercase leading-[13px] text-[var(--htk-text-tertiary)]"
                  title="Auto-generated header"
                >
                  AUTO
                </span>
              </span>
            </div>
          ))}
          </>
        )}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {showTypes ? (
          <DropdownMenu>
            <DropdownMenuTrigger>
              <button
                type="button"
                className="group inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2 text-[12px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
              >
                <Plus size={12} />
                {addLabel}
                <ChevronDown
                  size={11}
                  aria-hidden="true"
                  className="text-[var(--htk-text-tertiary)] transition-transform duration-200 group-data-[state=open]:rotate-180"
                />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-48">
              {KEY_VALUE_DATA_TYPES.map((type) => (
                <DropdownMenuItem
                  key={type}
                  textValue={type}
                  onSelect={() => addRow(type)}
                  className="font-mono text-[11px]"
                >
                  <span>{type}</span>
                  <span className="ml-auto text-[10px] text-[var(--htk-text-tertiary)]">
                    {DATA_TYPE_HINTS[type]}
                  </span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <button
            type="button"
            onClick={() => addRow()}
            className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2 text-[12px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
          >
            <Plus size={12} />
            {addLabel}
          </button>
        )}
        {bulkEdit ? (
          <button
            type="button"
            onClick={openBulk}
            className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2 text-[12px] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
          >
            <Pencil size={11} />
            Bulk edit
          </button>
        ) : null}
      </div>
    </div>
  );
}
