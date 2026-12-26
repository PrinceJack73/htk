import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, FileJson, ShieldAlert, ShieldCheck } from 'lucide-react';
import { OpenApiContract, type ContractRequest, type ContractValidation } from '@/lib/capture-openapi';
import { decodeBase64 } from '@/lib/format';
import {
  ActionButton,
  CaptureDialog,
  InlineError,
  InlineNote,
  SectionLabel,
  inputClass,
} from './ui';

function severityColor(severity: string): string {
  if (severity === 'error') return 'var(--htk-danger)';
  if (severity === 'warning') return 'var(--htk-warn)';
  return 'var(--htk-info)';
}

export function OpenApiDialog({
  request,
  initialSource = '',
  onSourceChange,
  onClose,
}: {
  request: ContractRequest;
  initialSource?: string;
  onSourceChange?: (source: string) => void;
  onClose: () => void;
}) {
  const [source, setSource] = useState(initialSource);
  const [validation, setValidation] = useState<ContractValidation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const validate = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) {
        setError('Paste an OpenAPI 3 JSON/YAML document or open a file.');
        setValidation(null);
        return;
      }
      setBusy(true);
      setError(null);
      try {
        const contract = OpenApiContract.parse(trimmed);
        setValidation(contract.validate(request));
      } catch (err) {
        setValidation(null);
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [request],
  );

  useEffect(() => {
    if (initialSource.trim()) validate(initialSource);
    // Validate the initial document once when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loadFile = async () => {
    setError(null);
    try {
      const picked = await window.htk.dialogs.openFile([
        { name: 'OpenAPI document', extensions: ['json', 'yaml', 'yml', 'txt'] },
      ]);
      if (!picked) return;
      const text = new TextDecoder('utf-8').decode(decodeBase64(picked.base64));
      setSource(text);
      onSourceChange?.(text);
      validate(text);
    } catch (err) {
      setError(`Could not open file: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const findings = validation?.findings ?? [];
  const errors = findings.filter((finding) => finding.severity === 'error').length;

  return (
    <CaptureDialog
      title="OpenAPI contract"
      subtitle="Lightweight OpenAPI 3 checks for the selected exchange (paths, required parameters and a practical JSON-Schema subset). JSON and full YAML 1.2 (anchors, merge keys, block scalars) are supported. This is a technical validator, not a security audit."
      icon={<FileJson size={16} />}
      onClose={onClose}
      className="w-[900px]"
    >
      <div className="flex min-h-0 flex-col gap-3 p-4">
        <div className="flex items-center gap-2">
          <SectionLabel>Document (JSON or YAML)</SectionLabel>
          <div className="ml-auto flex items-center gap-1.5">
            <ActionButton onClick={() => void loadFile()}>Open file…</ActionButton>
            <ActionButton
              kind="signal"
              disabled={busy}
              onClick={() => {
                onSourceChange?.(source);
                validate(source);
              }}
            >
              {busy ? 'Validating…' : 'Validate exchange'}
            </ActionButton>
          </div>
        </div>
        <textarea
          value={source}
          onChange={(event) => {
            setSource(event.target.value);
            onSourceChange?.(event.target.value);
          }}
          placeholder={'openapi: 3.0.0\ninfo:\n  title: My API\npaths:\n  /users:\n    get:\n      ...'}
          spellCheck={false}
          className="h-[190px] w-full resize-y rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2 font-mono text-[11px] leading-4 text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)]"
        />
        {error ? <InlineError>{error}</InlineError> : null}
        {validation ? (
          <div className="min-h-0 flex-1 overflow-auto rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
            <div className="flex flex-wrap items-center gap-2 border-b border-[var(--htk-hairline)] px-3 py-2">
              {validation.matched && validation.clean ? (
                <ShieldCheck size={14} className="text-[var(--htk-signal)]" />
              ) : errors > 0 ? (
                <ShieldAlert size={14} className="text-[var(--htk-danger)]" />
              ) : (
                <CheckCircle2 size={14} className="text-[var(--htk-warn)]" />
              )}
              <span className="text-[12px] font-medium text-[var(--htk-text-primary)]">
                {validation.specTitle}
              </span>
              <span className="font-mono text-[11px] text-[var(--htk-text-secondary)]">
                {validation.operation ?? 'no matching operation'}
              </span>
              <span className="ml-auto font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                {findings.length === 0
                  ? 'no findings'
                  : `${findings.length} finding${findings.length === 1 ? '' : 's'}`}
              </span>
            </div>
            {findings.length === 0 ? (
              <div className="p-4">
                <InlineNote tone="signal">
                  No contract issues detected for this exchange.
                </InlineNote>
              </div>
            ) : (
              <div className="divide-y divide-[var(--htk-hairline)]">
                {findings.map((finding, index) => {
                  const color = severityColor(finding.severity);
                  return (
                    <div key={`${finding.title}-${index}`} className="flex items-start gap-2 px-3 py-2">
                      <span
                        className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ backgroundColor: color }}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="text-[12px] font-medium text-[var(--htk-text-primary)]">
                            {finding.title}
                          </span>
                          <span
                            className="rounded px-1 font-mono text-[9px] uppercase"
                            style={{
                              color,
                              backgroundColor: `color-mix(in srgb, ${color} 12%, transparent)`,
                            }}
                          >
                            {finding.severity}
                          </span>
                        </div>
                        <div className="mt-0.5 font-mono text-[11px] leading-4 text-[var(--htk-text-secondary)]">
                          {finding.detail}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <div className="font-mono text-[11px] text-[var(--htk-text-tertiary)]">
            Supported schema keywords: type, required, properties, items, enum, allOf, anyOf, oneOf,
            nullable and local $refs.
          </div>
        )}
      </div>
    </CaptureDialog>
  );
}
