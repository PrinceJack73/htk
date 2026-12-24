import { useState } from 'react';
import { ChevronDown, FolderOpen, Upload } from 'lucide-react';
import type { ApiWorkspace } from '@/lib/use-api';
import {
  API_IMPORT_FORMAT_LABELS,
  detectApiImportFormat,
  type ApiImportFormat,
} from '@/lib/api/importers/detect';
import { base64ToBytes, bytesToUtf8 } from '@/lib/api/encoding';
import { Button, Input, Label, Modal, Notice } from './ui';

type Choice = 'auto' | ApiImportFormat;

const CHOICES: {
  value: Choice;
  label: string;
  description: string;
  extensions: string[];
}[] = [
  {
    value: 'auto',
    label: 'Auto-detect',
    description: 'Detect the format from the pasted document or selected file',
    extensions: ['json', 'yaml', 'yml', 'http', 'rest', 'har', 'bru', 'sh', 'curl'],
  },
  {
    value: 'postman',
    label: 'Postman collection',
    description: 'Postman Collection v2.1 JSON',
    extensions: ['json'],
  },
  {
    value: 'openapi',
    label: 'OpenAPI 3 (JSON/YAML)',
    description: 'OpenAPI 3.0 or 3.1 JSON/YAML document',
    extensions: ['json', 'yaml', 'yml'],
  },
  {
    value: 'httpFile',
    label: '.http file',
    description: 'JetBrains / VS Code .http request file',
    extensions: ['http', 'rest'],
  },
  {
    value: 'insomnia',
    label: 'Insomnia export',
    description: 'Insomnia v4 JSON export',
    extensions: ['json'],
  },
  {
    value: 'curl',
    label: 'cURL command',
    description: 'One or more curl commands or a shell file path',
    extensions: ['sh', 'curl', 'txt'],
  },
  {
    value: 'har',
    label: 'HAR 1.2 export',
    description: 'Browser DevTools HAR export imported as API requests',
    extensions: ['har', 'json'],
  },
  {
    value: 'bruno',
    label: 'Bruno request',
    description: 'Bruno .bru file or OpenCollection YAML request',
    extensions: ['bru', 'yml', 'yaml'],
  },
  {
    value: 'requestly',
    label: 'Requestly export',
    description: 'Requestly API Client .requestly.json export',
    extensions: ['json'],
  },
];

function looksLikeDocument(source: string): boolean {
  const trimmed = source.trimStart();
  if (!trimmed) return false;
  if (trimmed.includes('\n')) return true;
  if (
    ['{', '[', '---', '#', '@', '//'].some((prefix) => trimmed.startsWith(prefix))
  ) {
    return true;
  }
  if (/^(openapi|swagger)\s*:/i.test(trimmed)) return true;
  if (/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\S+/i.test(trimmed)) return true;
  if (/^curl(?:\.exe)?\s+/i.test(trimmed)) return true;
  return false;
}

export function ImportDialog({
  workspace,
  onClose,
}: {
  workspace: ApiWorkspace;
  onClose: () => void;
}) {
  const [choice, setChoice] = useState<Choice>('auto');
  const [menuOpen, setMenuOpen] = useState(false);
  const [source, setSource] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);

  const selectedChoice = CHOICES.find((item) => item.value === choice) ?? CHOICES[0];

  const runImport = async (sourceValue = source) => {
    if (busy) return;
    const raw = sourceValue.trim();
    if (!raw) {
      setError('Paste a document, enter a file path, or choose/drop a file.');
      setMenuOpen(false);
      return;
    }
    setBusy(true);
    setError(null);
    setMenuOpen(false);
    try {
      const detected = detectApiImportFormat(raw);
      let target: ApiImportFormat;
      if (choice === 'auto') {
        if (!detected) {
          throw new Error(
            'Could not detect the import format. Choose Postman, OpenAPI 3, .http, Insomnia, cURL, HAR, Bruno or Requestly in the Format list.',
          );
        }
        target = detected;
      } else {
        if (detected && detected !== choice) {
          throw new Error(
            `Format mismatch: ${API_IMPORT_FORMAT_LABELS[choice]} was selected, but the content looks like ${API_IMPORT_FORMAT_LABELS[detected]}. Change Format to Auto-detect or ${API_IMPORT_FORMAT_LABELS[detected]}, or choose a ${API_IMPORT_FORMAT_LABELS[choice]} file.`,
          );
        }
        target = choice;
      }
      const override = name.trim() || undefined;
      await workspace.importByFormat(target, raw, override);
      onClose();
    } catch (err) {
      setBusy(false);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const chooseFile = async () => {
    if (busy || choosing) return;
    setChoosing(true);
    setError(null);
    setMenuOpen(false);
    try {
      const picked = await window.htk.dialogs.openFile([
        { name: selectedChoice.label, extensions: selectedChoice.extensions },
      ]);
      if (!picked) return;
      const content = bytesToUtf8(base64ToBytes(picked.base64));
      setSource(content);
      setChoosing(false);
      await runImport(content);
    } catch (err) {
      setChoosing(false);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Modal
      title="Import API collection"
      subtitle="Import a Postman collection, OpenAPI 3 spec, .http file, Insomnia export, cURL command, HAR export, Bruno request or Requestly export."
      icon={<FolderOpen size={18} />}
      onClose={() => !busy && onClose()}
      width={720}
    >
      <div
        className="space-y-3 p-4"
        onDragOver={(event) => {
          event.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragActive(false);
          const file = event.dataTransfer.files?.[0];
          if (!file) return;
          void file.text().then((text) => {
            setSource(text);
            void runImport(text);
          });
        }}
      >
        <div>
          <Label>Format</Label>
          <div className="relative mt-1">
            <button
              type="button"
              disabled={busy}
              onClick={() => setMenuOpen((open) => !open)}
              className="flex h-8 w-full items-center gap-2 rounded-md border border-[var(--htk-border-strong)] bg-[var(--htk-canvas)] px-2 text-left text-[12px] text-[var(--htk-text-primary)] outline-none disabled:opacity-50"
            >
              <span className="min-w-0 flex-1 truncate">{selectedChoice.label}</span>
              <ChevronDown size={12} className="text-[var(--htk-text-tertiary)]" />
            </button>
            {menuOpen ? (
              <div className="absolute inset-x-0 top-[34px] z-20 max-h-[260px] overflow-auto rounded-md border border-[var(--htk-border-strong)] bg-[var(--htk-overlay)] p-1 shadow-xl">
                {CHOICES.map((option) => {
                  const selected = option.value === choice;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      onClick={() => {
                        setChoice(option.value);
                        setMenuOpen(false);
                        setError(null);
                      }}
                      className={`flex w-full items-start gap-2 rounded px-2 py-1.5 text-left outline-none ${
                        selected
                          ? 'bg-[var(--htk-signal-dim)]'
                          : 'hover:bg-[var(--htk-raised)]'
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div
                          className={`text-[12px] ${
                            selected
                              ? 'text-[var(--htk-signal)]'
                              : 'text-[var(--htk-text-primary)]'
                          }`}
                        >
                          {option.label}
                        </div>
                        <div className="text-[10.5px] text-[var(--htk-text-tertiary)]">
                          {option.description}
                        </div>
                      </div>
                      {selected ? (
                        <span className="mt-0.5 font-mono text-[9px] uppercase text-[var(--htk-signal)]">
                          selected
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Label className="flex-1">Document, path, or file</Label>
          <Button size="sm" onClick={() => void chooseFile()} disabled={busy || choosing}>
            <FolderOpen size={12} />
            {choosing ? 'Choosing…' : 'Choose file'}
          </Button>
        </div>
        <div
          className={`rounded-md border bg-[var(--htk-canvas)] p-1.5 ${
            dragActive
              ? 'border-[var(--htk-signal)] bg-[color-mix(in_srgb,var(--htk-signal)_8%,var(--htk-canvas))]'
              : 'border-[var(--htk-hairline)]'
          }`}
        >
          <textarea
            value={source}
            onChange={(event) => setSource(event.target.value)}
            placeholder="Paste a Postman, OpenAPI, .http, Insomnia, cURL, HAR, Bruno or Requestly document, or drop a file here"
            spellCheck={false}
            rows={9}
            className="htk-data w-full resize-y border-0 bg-transparent p-1 text-[12px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)]"
          />
        </div>
        <div className="flex items-center gap-1.5 text-[11px] text-[var(--htk-text-tertiary)]">
          <Upload size={12} />
          {dragActive
            ? `Drop the file to import it as ${selectedChoice.label}.`
            : 'Drag and drop a file anywhere in this window.'}
        </div>

        <div>
          <Label>Collection name (optional)</Label>
          <Input
            value={name}
            onChange={setName}
            placeholder="Imported collection"
            mono={false}
            className="mt-1"
          />
        </div>

        <div className="flex items-center gap-2 pt-1">
          <Button variant="signal" onClick={() => void runImport()} disabled={busy}>
            <Upload size={13} />
            {busy ? 'Importing…' : 'Import'}
          </Button>
        </div>

        {error ? <Notice tone="danger">{error}</Notice> : null}
        {workspace.importWarnings.length > 0 && !busy ? (
          <Notice tone="warn">
            {workspace.importWarnings.join('\n')}
          </Notice>
        ) : null}
      </div>
    </Modal>
  );
}
