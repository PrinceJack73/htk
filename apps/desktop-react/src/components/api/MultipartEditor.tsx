import {
  ArrowDown,
  ArrowUp,
  FileUp,
  FolderOpen,
  Plus,
  Trash2,
} from 'lucide-react';
import { newId, type MultipartFieldModel } from '@/lib/api-model';
import { cn } from '@/lib/utils';
import { Button, IconButton, Input, Select } from './ui';

function newField(isFile: boolean): MultipartFieldModel {
  return {
    id: newId('mp'),
    name: '',
    value: '',
    path: '',
    filename: '',
    contentType: '',
    isFile,
    enabled: true,
  };
}

export function MultipartEditor({
  fields,
  onChange,
}: {
  fields: MultipartFieldModel[];
  onChange: (fields: MultipartFieldModel[]) => void;
}) {
  const update = (index: number, patch: Partial<MultipartFieldModel>) => {
    onChange(fields.map((field, i) => (i === index ? { ...field, ...patch } : field)));
  };
  const move = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= fields.length) return;
    const next = [...fields];
    const [field] = next.splice(index, 1);
    next.splice(target, 0, field);
    onChange(next);
  };
  const chooseFile = async (index: number) => {
    try {
      const picked = await window.htk.dialogs.openFile();
      if (!picked) return;
      update(index, { path: picked.path });
    } catch {
      // Ignore cancelled picker.
    }
  };

  return (
    <div className="space-y-2 p-3">
      <div className="flex items-center gap-2">
        <span className="font-mono text-[10px] uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
          multipart/form-data
        </span>
        <div className="flex-1" />
        <Button size="sm" onClick={() => onChange([...fields, newField(false)])}>
          <Plus size={12} /> Add text field
        </Button>
        <Button size="sm" onClick={() => onChange([...fields, newField(true)])}>
          <FileUp size={12} /> Add file
        </Button>
      </div>
      {fields.length === 0 ? (
        <div className="rounded-md border border-dashed border-[var(--htk-hairline)] px-3 py-7 text-center text-[12px] text-[var(--htk-text-tertiary)]">
          No multipart fields yet. Add text or file parts for multipart/form-data.
        </div>
      ) : (
        <div className="space-y-2">
          {fields.map((field, index) => (
            <div
              key={field.id}
              className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2"
            >
              <div className="flex items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={field.enabled}
                  onChange={(event) => update(index, { enabled: event.target.checked })}
                  className="h-3 w-3 accent-[var(--htk-signal)]"
                  aria-label="Enable field"
                />
                <Select
                  value={field.isFile ? 'file' : 'text'}
                  onChange={(value) => update(index, { isFile: value === 'file' })}
                  options={[
                    { value: 'text', label: 'Text' },
                    { value: 'file', label: 'File' },
                  ]}
                  className="w-[70px] shrink-0"
                />
                <Input
                  value={field.name}
                  onChange={(name) => update(index, { name })}
                  placeholder="field name"
                  className="min-w-[100px] flex-1"
                />
                {field.isFile ? (
                  <Input
                    value={field.path}
                    onChange={(path) => update(index, { path })}
                    placeholder="/path/to/file"
                    className={cn(
                      'min-w-[140px] flex-[2]',
                      !field.path.trim() && 'border-[var(--htk-danger)]',
                    )}
                  />
                ) : (
                  <Input
                    value={field.value}
                    onChange={(value) => update(index, { value })}
                    placeholder="value"
                    className="min-w-[140px] flex-[2]"
                  />
                )}
                {field.isFile ? (
                  <IconButton
                    label="Choose file"
                    onClick={() => void chooseFile(index)}
                  >
                    <FolderOpen size={12} />
                  </IconButton>
                ) : null}
                <IconButton
                  label="Move up"
                  disabled={index === 0}
                  onClick={() => move(index, -1)}
                >
                  <ArrowUp size={12} />
                </IconButton>
                <IconButton
                  label="Move down"
                  disabled={index === fields.length - 1}
                  onClick={() => move(index, 1)}
                >
                  <ArrowDown size={12} />
                </IconButton>
                <IconButton
                  label="Remove field"
                  danger
                  onClick={() => onChange(fields.filter((_, i) => i !== index))}
                >
                  <Trash2 size={12} />
                </IconButton>
              </div>
              <div className="mt-1.5 grid grid-cols-2 gap-2 pl-[54px]">
                {field.isFile ? (
                  <>
                    <Input
                      value={field.filename}
                      onChange={(filename) => update(index, { filename })}
                      placeholder="filename override (optional)"
                      className="h-6 text-[11px]"
                    />
                    <Input
                      value={field.contentType}
                      onChange={(contentType) => update(index, { contentType })}
                      placeholder="content type override (optional)"
                      className="h-6 text-[11px]"
                    />
                    {!field.path.trim() ? (
                      <div className="col-span-2 text-[10.5px] text-[var(--htk-danger)]">
                        This file field needs a path before sending.
                      </div>
                    ) : null}
                  </>
                ) : (
                  <Input
                    value={field.contentType}
                    onChange={(contentType) => update(index, { contentType })}
                    placeholder="content type override (optional)"
                    className="col-span-2 h-6 text-[11px]"
                  />
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
