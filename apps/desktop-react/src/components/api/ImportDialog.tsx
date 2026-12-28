import { useEffect, useState } from 'react';
import { ChevronDown, FolderOpen, Link, ShieldCheck, Upload } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/motion/dropdown-menu';
import type { ApiWorkspace } from '@/lib/use-api';
import {
  API_IMPORT_FORMAT_LABELS,
  detectApiImportFormat,
  type ApiImportFormat,
} from '@/lib/api/importers/detect';
import { base64ToBytes, bytesToUtf8 } from '@/lib/api/encoding';
import {
  loadImportDocumentFromUrl,
  type ImportUrlResponse,
} from '@/lib/api/import-url';
import {
  loadApiImportPreferences,
  saveApiImportPreferences,
} from '@/lib/api/import-preferences';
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
    extensions: ['json', 'yaml', 'yml', 'http', 'rest', 'har', 'bru', 'sh', 'curl', 'grpcurl', 'xml', 'wsdl'],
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
    value: 'grpcurl',
    label: 'gRPCurl command',
    description: 'One or more grpcurl commands or a shell file path',
    extensions: ['sh', 'grpcurl', 'txt'],
  },
  {
    value: 'soap',
    label: 'SoapUI project / WSDL',
    description:
      'SoapUI project XML or WSDL 1.1/2.0 document with SOAP requests',
    extensions: ['xml', 'wsdl', 'txt'],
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
    description:
      'Requestly API Client .requestly.json export (collections, environments, custom packages, safe require() shims and Requestly npm packages installed in Settings)',
    extensions: ['json'],
  },
];

async function fetchImportUrl(url: string): Promise<ImportUrlResponse> {
  if (typeof window === 'undefined' || !window.htk?.http?.request) {
    throw new Error('Import from URL requires the desktop app.');
  }
  const response = await window.htk.http.request({
    url,
    method: 'GET',
    headers: {
      Accept:
        'application/json, application/yaml, application/x-yaml, text/yaml, text/plain, text/html;q=0.9, */*;q=0.8',
    },
    timeoutMs: 30_000,
  });
  return {
    status: response.status,
    headers: response.headers,
    bytes: base64ToBytes(response.bodyBase64),
    ...(response.error ? { error: response.error } : {}),
  };
}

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
  if (/^grpcurl(?:\.exe)?\s+/i.test(trimmed)) return true;
  if (trimmed.startsWith('<')) return true;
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
  const [source, setSource] = useState('');
  const [urlInput, setUrlInput] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [fetchingUrl, setFetchingUrl] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [trustScripts, setTrustScripts] = useState(false);
  const [trustPreferenceLoaded, setTrustPreferenceLoaded] = useState(false);

  const selectedChoice = CHOICES.find((item) => item.value === choice) ?? CHOICES[0];
  const working = busy || fetchingUrl;

  useEffect(() => {
    let active = true;
    void loadApiImportPreferences()
      .then((preferences) => {
        if (!active) return;
        if (preferences.trustImportedScripts) setTrustScripts(true);
        setTrustPreferenceLoaded(true);
      })
      .catch(() => {
        if (active) setTrustPreferenceLoaded(true);
      });
    return () => {
      active = false;
    };
  }, []);

  const runImport = async (sourceValue = source) => {
    if (busy) return;
    const raw = sourceValue.trim();
    if (!raw) {
      setError('Paste a document, enter a file path, or choose/drop a file.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      let trust = trustScripts;
      if (!trustPreferenceLoaded) {
        try {
          const preferences = await loadApiImportPreferences();
          if (preferences.trustImportedScripts) {
            trust = true;
            setTrustScripts(true);
          }
          setTrustPreferenceLoaded(true);
        } catch {
          // Use the current checkbox value if preferences are unavailable.
        }
      }
      const detected = detectApiImportFormat(raw);
      let target: ApiImportFormat;
      if (choice === 'auto') {
        if (!detected) {
          throw new Error(
            'Could not detect the import format. Choose Postman, OpenAPI 3, .http, Insomnia, cURL, gRPCurl, SoapUI/WSDL, HAR, Bruno or Requestly in the Format list.',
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
      try {
        await saveApiImportPreferences({ trustImportedScripts: trust });
      } catch {
        // Preference persistence is best-effort; the collection itself still
        // records the chosen trust state.
      }
      await workspace.importByFormat(target, raw, override, { trustScripts: trust });
      onClose();
    } catch (err) {
      setBusy(false);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const importFromUrl = async () => {
    if (busy || fetchingUrl) return;
    const raw = urlInput.trim();
    if (!raw) {
      setError('Enter a document URL to import.');
      return;
    }
    setFetchingUrl(true);
    setError(null);
    try {
      const loaded = await loadImportDocumentFromUrl(raw, fetchImportUrl);
      setSource(loaded.content);
      setUrlInput(loaded.sourceUrl);
      setFetchingUrl(false);
      await runImport(loaded.content);
    } catch (err) {
      setFetchingUrl(false);
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const chooseFile = async () => {
    if (working || choosing) return;
    setChoosing(true);
    setError(null);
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
      subtitle="Import a Postman collection, OpenAPI 3 spec, .http file, Insomnia export, cURL command, gRPCurl command, SoapUI project / WSDL, HAR export, Bruno request or Requestly export (including custom packages and safe require() shims)."
      icon={<FolderOpen size={18} />}
      onClose={() => !working && onClose()}
      width={720}
    >
      <div
        className="space-y-3 p-4"
        onDragOver={(event) => {
          event.preventDefault();
          if (!working) setDragActive(true);
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragActive(false);
          if (working) return;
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
          <div className="mt-1">
            <DropdownMenu>
              <DropdownMenuTrigger disabled={working}>
                <button
                  type="button"
                  disabled={working}
                  className="group flex h-8 w-full items-center gap-2 rounded-md border border-[var(--htk-border-strong)] bg-[var(--htk-canvas)] px-2 text-left text-[12px] text-[var(--htk-text-primary)] outline-none transition-colors hover:bg-[var(--htk-raised)] disabled:opacity-50"
                >
                  <span className="min-w-0 flex-1 truncate">{selectedChoice.label}</span>
                  <ChevronDown
                    size={12}
                    aria-hidden="true"
                    className="shrink-0 text-[var(--htk-text-tertiary)] transition-transform duration-200 group-data-[state=open]:rotate-180"
                  />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                side="bottom"
                sideOffset={6}
                className="max-h-[300px] w-[380px] max-w-[calc(100vw-48px)] overflow-auto"
              >
                <DropdownMenuRadioGroup
                  value={choice}
                  onValueChange={(value) => {
                    setChoice(value as Choice);
                    setError(null);
                  }}
                >
                  {CHOICES.map((option) => (
                    <DropdownMenuRadioItem
                      key={option.value}
                      value={option.value}
                      closeOnSelect
                      textValue={option.label}
                      className="items-start py-1.5"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block text-[12px] font-medium text-[var(--htk-text-primary)]">
                          {option.label}
                        </span>
                        <span className="mt-0.5 block text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
                          {option.description}
                        </span>
                      </span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        <div className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2.5">
          <Label>Import from URL</Label>
          <div className="mt-1.5 flex items-center gap-2">
            <Input
              value={urlInput}
              onChange={(value) => {
                setUrlInput(value);
                if (error) setError(null);
              }}
              placeholder="https://apiv2.grabandgo.pk/scalar or https://example.com/openapi/v1.json"
              disabled={working}
              className="flex-1"
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void importFromUrl();
                }
              }}
            />
            <Button
              size="sm"
              variant="outline"
              onClick={() => void importFromUrl()}
              disabled={working || !urlInput.trim()}
            >
              <Link size={12} />
              {fetchingUrl ? 'Fetching…' : 'Import from URL'}
            </Button>
          </div>
          <div className="mt-1 text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
            Fetches through the desktop network stack. Direct spec URLs and Scalar API docs pages are supported.
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Label className="flex-1">Document, path, or file</Label>
          <Button size="sm" onClick={() => void chooseFile()} disabled={working || choosing}>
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
            placeholder="Paste a Postman, OpenAPI, .http, Insomnia, cURL, gRPCurl, SoapUI/WSDL, HAR, Bruno or Requestly document, or drop a file here"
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

        <label className="flex cursor-pointer items-start gap-2 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2.5">
          <input
            type="checkbox"
            checked={trustScripts}
            onChange={(event) => setTrustScripts(event.target.checked)}
            disabled={working}
            aria-label="Enable scripts from imported collections"
            className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--htk-signal)]"
          />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--htk-text-primary)]">
              <ShieldCheck size={12} className="text-[var(--htk-text-secondary)]" />
              Enable scripts from imported collections
            </span>
            <span className="mt-0.5 block text-[11px] leading-4 text-[var(--htk-text-tertiary)]">
              {trustScripts
                ? 'Pre-request and post-response scripts in Postman, Requestly, Bruno and OpenCollection imports run immediately. This consent is remembered for future imports.'
                : 'Imported scripts stay disabled until you review them and choose Enable scripts in the Scripts tab. Leave this off unless you trust the source.'}
            </span>
          </span>
        </label>

        <div className="flex items-center gap-2 pt-1">
          <Button variant="signal" onClick={() => void runImport()} disabled={working}>
            <Upload size={13} />
            {busy ? 'Importing…' : 'Import'}
          </Button>
        </div>

        {error ? <Notice tone="danger">{error}</Notice> : null}
        {workspace.importWarnings.length > 0 && !working ? (
          <Notice tone="warn">
            {workspace.importWarnings.join('\n')}
          </Notice>
        ) : null}
      </div>
    </Modal>
  );
}
