import { useMemo, useState } from 'react';
import { FileText, FolderOpen, Play } from 'lucide-react';
import {
  OpenApiContract,
  type ContractFinding,
  type ContractRequest,
  type ContractValidation,
  type OpenApiOperationSummary,
} from '@/lib/share';
import { base64ToUtf8 } from '@/lib/team-bundle';
import {
  DialogButton,
  DialogShell,
  StatusLine,
  dialogTextareaClass,
} from './DialogShell';
import { cn } from '@/lib/utils';

export interface OpenApiContractDialogProps {
  open?: boolean;
  request?: ContractRequest | null;
  initialSource?: string;
  initialContract?: OpenApiContract | null;
  onLoaded?: (contract: OpenApiContract, source: string) => void;
  onClose: () => void;
}

function looksLikeDocument(source: string): boolean {
  const trimmed = source.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('---')) return true;
  if (/^openapi\s*:/m.test(trimmed)) return true;
  return trimmed.includes('\n');
}

export function OpenApiContractDialog({
  open = true,
  request = null,
  initialSource = '',
  initialContract = null,
  onLoaded,
  onClose,
}: OpenApiContractDialogProps) {
  const [source, setSource] = useState(initialSource);
  const [contract, setContract] = useState<OpenApiContract | null>(initialContract);
  const [validation, setValidation] = useState<ContractValidation | null>(() =>
    initialContract && request ? initialContract.validate(request) : null,
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [fileName, setFileName] = useState<string | null>(null);

  const operations: OpenApiOperationSummary[] = useMemo(
    () => (contract ? contract.operations() : []),
    [contract],
  );

  const pickFile = async () => {
    const dialogs = typeof window !== 'undefined' ? window.htk?.dialogs : undefined;
    if (!dialogs?.openFile) {
      setError('File picking is unavailable in this environment. Paste the document instead.');
      return;
    }
    try {
      const file = await dialogs.openFile([
        { name: 'OpenAPI', extensions: ['json', 'yaml', 'yml', 'txt'] },
      ]);
      if (!file) return;
      const text = base64ToUtf8(file.base64);
      setSource(text);
      setFileName(file.name);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const loadAndValidate = () => {
    const text = source.trim();
    if (!text) {
      setError('Paste an OpenAPI 3 JSON/YAML document or choose a file.');
      setValidation(null);
      return;
    }
    if (!looksLikeDocument(text)) {
      setError(
        'Paste the OpenAPI document itself, or use Choose file to load a .json/.yaml/.yml file.',
      );
      setValidation(null);
      return;
    }
    setBusy(true);
    setError(null);
    setValidation(null);
    try {
      const parsed = OpenApiContract.parse(text);
      const result = request ? parsed.validate(request) : null;
      setContract(parsed);
      setValidation(result);
      onLoaded?.(parsed, text);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const findings: ContractFinding[] = validation?.findings ?? [];
  const errors = findings.filter((finding) => finding.severity === 'error').length;

  return (
    <DialogShell
      open={open}
      title="OpenAPI contract"
      subtitle={contract ? `${contract.title} · ${contract.version}` : undefined}
      icon={<FileText size={16} />}
      onClose={onClose}
      widthClass="w-full max-w-[900px]"
      footer={
        <>
          <DialogButton variant="signal" onClick={loadAndValidate} disabled={busy}>
            <Play size={12} />
            {busy ? 'Validating…' : request ? 'Load & validate' : 'Load contract'}
          </DialogButton>
          <DialogButton variant="quiet" onClick={() => void pickFile()}>
            <FolderOpen size={12} />
            Choose file
          </DialogButton>
          {fileName ? (
            <span className="ml-auto font-mono text-[11px] text-[var(--htk-text-tertiary)]">
              {fileName}
            </span>
          ) : null}
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-[12px] leading-5 text-[var(--htk-text-secondary)]">
          Validates the selected exchange against a documented operation. This is
          a technical contract check, not a security or compliance audit.
          Supported: OpenAPI 3.0/3.1 JSON or YAML.
        </p>
        <textarea
          value={source}
          onChange={(event) => {
            setSource(event.target.value);
            setFileName(null);
          }}
          rows={7}
          spellCheck={false}
          placeholder={'Paste {"openapi":"3.0.3", …} or openapi: 3.0.3 …'}
          className={dialogTextareaClass}
        />
        {error ? (
          <StatusLine tone="danger">{error}</StatusLine>
        ) : validation ? (
          <StatusLine tone={validation.clean ? 'success' : validation.matched ? 'warn' : 'danger'}>
            {validation.operation === null
              ? 'No matching operation.'
              : `Matched ${validation.operation}. ${
                  validation.clean
                    ? 'No violations detected.'
                    : `${findings.length} finding${findings.length === 1 ? '' : 's'}.`
                }`}
          </StatusLine>
        ) : contract ? (
          <StatusLine tone="success">
            Loaded {contract.title} · {contract.version} · {operations.length}{' '}
            operation{operations.length === 1 ? '' : 's'}.
          </StatusLine>
        ) : (
          <StatusLine>
            {request
              ? 'Load a spec to check the selected request.'
              : 'Load a spec to inspect its operations.'}
          </StatusLine>
        )}

        {validation ? (
          <div className="rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
            <div className="flex items-center justify-between border-b border-[var(--htk-hairline)] px-3 py-2">
              <span className="text-[11px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                Findings
              </span>
              <span className="text-[11px] text-[var(--htk-text-tertiary)]">
                {errors === 0
                  ? 'No blocking contract errors; warnings are still worth reviewing.'
                  : `${errors} contract error${errors === 1 ? '' : 's'} need attention.`}
              </span>
            </div>
            <div className="p-3">
              {findings.length === 0 ? (
                <StatusLine tone="success">No contract violations detected.</StatusLine>
              ) : (
                <div className="space-y-2.5">
                  {findings.map((finding, index) => (
                    <div key={`${finding.title}-${index}`} className="flex gap-2">
                      <span
                        className={cn(
                          'mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full',
                          finding.severity === 'error'
                            ? 'bg-[var(--htk-danger)]'
                            : finding.severity === 'warning'
                              ? 'bg-[var(--htk-warn)]'
                              : 'bg-[var(--htk-info)]',
                        )}
                      />
                      <div>
                        <div className="text-[12px] font-medium text-[var(--htk-text-primary)]">
                          {finding.title}
                        </div>
                        <div className="text-[11px] leading-5 text-[var(--htk-text-secondary)]">
                          {finding.detail}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : null}

        {!validation && operations.length > 0 ? (
          <div className="rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
            <div className="border-b border-[var(--htk-hairline)] px-3 py-2 text-[11px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
              Operations ({operations.length})
            </div>
            <div className="max-h-[280px] divide-y divide-[var(--htk-hairline)] overflow-auto">
              {operations.map((operation) => (
                <div
                  key={`${operation.method}-${operation.path}`}
                  className="flex items-center gap-2 px-3 py-1.5"
                >
                  <span className="w-14 shrink-0 font-mono text-[10px] font-medium text-[var(--htk-signal)]">
                    {operation.method}
                  </span>
                  <span className="htk-data min-w-0 flex-1 truncate text-[11px] text-[var(--htk-text-primary)]">
                    {operation.path}
                  </span>
                  <span className="max-w-[240px] truncate text-[11px] text-[var(--htk-text-tertiary)]">
                    {operation.summary || operation.operationId}
                  </span>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </DialogShell>
  );
}
