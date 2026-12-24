import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { ExchangeRow } from '@shared/contract';
import { explainExchange } from '@/lib/capture-analysis';
import { ActionButton, CaptureDialog } from './ui';

function severityColor(severity: string): string {
  if (severity === 'error') return 'var(--htk-danger)';
  if (severity === 'warning') return 'var(--htk-warn)';
  return 'var(--htk-info)';
}

export function ExplainDialog({
  row,
  responseBody,
  onClose,
}: {
  row: ExchangeRow;
  responseBody: string;
  onClose: () => void;
}) {
  const explanation = explainExchange(row, responseBody);
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(explanation.toPlainText());
      setCopied(true);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard failure
    }
  };

  return (
    <CaptureDialog
      title="Explain exchange"
      subtitle="Deterministic, local-only explanation. No request or response data leaves this machine."
      onClose={onClose}
      className="w-[760px]"
      footer={
        <div className="flex w-full items-center gap-2">
          <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            Generated locally; secrets are never copied into the explanation.
          </span>
          <div className="ml-auto">
            <ActionButton kind="outline" onClick={() => void copy()}>
              {copied ? <Check size={11} /> : <Copy size={11} />}
              {copied ? 'Copied' : 'Copy explanation'}
            </ActionButton>
          </div>
        </div>
      }
    >
      <div className="space-y-4 p-4">
        <div>
          <div className="font-display text-[15px] font-semibold text-[var(--htk-text-primary)]">
            {explanation.headline}
          </div>
          <div className="mt-1 text-[12px] leading-5 text-[var(--htk-text-secondary)]">
            {explanation.summary}
          </div>
        </div>
        <div className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-3">
          <div className="mb-1 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
            Likely cause
          </div>
          <div className="text-[12px] leading-5 text-[var(--htk-text-primary)]">{explanation.likelyCause}</div>
        </div>
        {explanation.findings.length > 0 ? (
          <div>
            <div className="mb-1.5 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
              Findings
            </div>
            <div className="space-y-2">
              {explanation.findings.map((finding, index) => (
                <div key={`${finding.title}-${index}`} className="flex items-start gap-2">
                  <span
                    className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{ backgroundColor: severityColor(finding.severity) }}
                  />
                  <div className="min-w-0">
                    <div className="text-[12px] font-medium text-[var(--htk-text-primary)]">
                      {finding.title}
                    </div>
                    <div className="text-[11px] leading-4 text-[var(--htk-text-secondary)]">
                      {finding.detail}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}
        <div>
          <div className="mb-1.5 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
            Evidence
          </div>
          <div className="space-y-1">
            {explanation.evidence.map((item) => (
              <div key={item.label} className="grid grid-cols-[130px_1fr] gap-2">
                <span className="text-[11px] text-[var(--htk-text-tertiary)]">{item.label}</span>
                <span className="htk-data break-all text-[11px] text-[var(--htk-text-primary)]">
                  {item.value}
                </span>
              </div>
            ))}
          </div>
        </div>
        <div>
          <div className="mb-1.5 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
            Next checks
          </div>
          <ol className="list-decimal space-y-1 pl-5 text-[12px] leading-5 text-[var(--htk-text-secondary)]">
            {explanation.nextSteps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        </div>
        <div className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          Generated locally by HTK from the captured request/response. No data left this Mac.
        </div>
      </div>
    </CaptureDialog>
  );
}
