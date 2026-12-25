import type { ReactNode } from 'react';
import { Tooltip } from '@/components/motion/tooltip';
import { cn } from '@/lib/utils';
import { formatBytes } from '@/lib/format';
import {
  hasReportedTiming,
  responseTimingPhases,
  totalTimingMs,
  type RequestResponseSizes,
  type ResponseTimingInput,
} from '@/lib/response-insights';

function SizeRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-[var(--htk-text-secondary)]">{label}</span>
      <span className="font-mono text-[var(--htk-text-primary)]">{value}</span>
    </div>
  );
}

function SizeSection({
  title,
  rows,
  total,
}: {
  title: string;
  rows: [string, number][];
  total: number;
}) {
  return (
    <div className="space-y-1">
      <div className="text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
        {title}
      </div>
      {rows.map(([label, value]) => (
        <SizeRow key={label} label={label} value={formatBytes(value)} />
      ))}
      <div className="mt-1 flex items-center justify-between gap-3 border-t border-[var(--htk-hairline)] pt-1 font-medium">
        <span className="text-[var(--htk-text-secondary)]">Total</span>
        <span className="font-mono text-[var(--htk-text-primary)]">
          {formatBytes(total)}
        </span>
      </div>
    </div>
  );
}

export function SizeHover({
  sizes,
  className,
  children,
}: {
  sizes: RequestResponseSizes;
  className?: string;
  children?: ReactNode;
}) {
  const content = (
    <div className="w-[228px] space-y-2.5 whitespace-normal p-0.5 text-left text-[11px] font-normal">
      <div className="flex items-center justify-between gap-3 border-b border-[var(--htk-hairline)] pb-1.5">
        <span className="text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
          Response size
        </span>
        <span className="font-mono text-[12px] font-medium text-[var(--htk-text-primary)]">
          {formatBytes(sizes.responseTotal)}
        </span>
      </div>
      <SizeSection
        title="Response"
        total={sizes.responseTotal}
        rows={[
          ['Body', sizes.responseBody],
          ['Headers', sizes.responseHeaders],
          ['Cookies', sizes.responseCookies],
        ]}
      />
      <SizeSection
        title="Request"
        total={sizes.requestTotal}
        rows={[
          ['Headers', sizes.requestHeaders],
          ['Cookies', sizes.requestCookies],
          ['Body', sizes.requestBody],
        ]}
      />
      <div className="border-t border-[var(--htk-hairline)] pt-1.5 text-[10px] leading-4 text-[var(--htk-text-tertiary)]">
        Header sizes are counted before HPACK compression.
      </div>
    </div>
  );
  return (
    <Tooltip
      content={content}
      delay={120}
      sideOffset={8}
      className="whitespace-normal border-[var(--htk-border-strong)] bg-[var(--htk-overlay)] p-3 font-normal shadow-2xl"
    >
      <span
        tabIndex={0}
        className={cn('inline-flex cursor-default outline-none', className)}
      >
        {children ?? formatBytes(sizes.responseTotal)}
      </span>
    </Tooltip>
  );
}

function timingValue(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0.00 ms';
  if (ms < 0.01) return `${ms.toFixed(3)} ms`;
  return `${ms.toFixed(2)} ms`;
}

function CertificateRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <span className="shrink-0 text-[var(--htk-text-secondary)]">{label}</span>
      <span className="min-w-0 break-words text-right font-mono text-[var(--htk-text-primary)]">
        {value || '—'}
      </span>
    </div>
  );
}

export function TimingHover({
  totalMs,
  timing,
  certificate,
  className,
  children,
}: {
  totalMs: number;
  timing?: ResponseTimingInput;
  certificate?: { cn?: string; issuerCn?: string; validUntil?: string };
  className?: string;
  children?: ReactNode;
}) {
  const reported = hasReportedTiming(timing);
  const phases = responseTimingPhases(totalMs, timing);
  const shownTotal = reported ? totalTimingMs(timing, totalMs) : Math.max(0, totalMs);
  const reusedConnection =
    reported &&
    phases.every(
      (phase) =>
        phase.id === 'ttfb' ||
        phase.id === 'prepare' ||
        phase.id === 'process' ||
        phase.id === 'socket' ||
        phase.ms === 0,
    ) &&
    phases.find((phase) => phase.id === 'ttfb')?.ms !== undefined;
  const hasCertificate =
    Boolean(certificate?.cn) ||
    Boolean(certificate?.issuerCn) ||
    Boolean(certificate?.validUntil);
  const content = (
    <div className="w-[272px] space-y-2.5 whitespace-normal p-0.5 text-left text-[11px] font-normal">
      {hasCertificate ? (
        <div className="space-y-1 border-b border-[var(--htk-hairline)] pb-2">
          <CertificateRow label="Certificate CN" value={certificate?.cn ?? ''} />
          <CertificateRow label="Issuer CN" value={certificate?.issuerCn ?? ''} />
          <CertificateRow label="Valid Until" value={certificate?.validUntil ?? ''} />
        </div>
      ) : null}
      <div className="flex items-center justify-between gap-3 border-b border-[var(--htk-hairline)] pb-1.5">
        <span className="text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
          Response Time
        </span>
        <span className="font-mono text-[12px] font-medium text-[var(--htk-text-primary)]">
          {timingValue(shownTotal)}
        </span>
      </div>
      {reported ? (
        <>
          <div className="flex h-2.5 overflow-hidden rounded-sm bg-[var(--htk-raised)]">
            {phases
              .filter((phase) => phase.ms > 0)
              .map((phase) => (
                <div
                  key={phase.id}
                  title={`${phase.label} ${timingValue(phase.ms)}`}
                  style={{
                    flexGrow: phase.ms,
                    flexBasis: 0,
                    backgroundColor: phase.color,
                    minWidth: 2,
                  }}
                />
              ))}
          </div>
          <div className="space-y-1">
            {phases.map((phase) => (
              <div key={phase.id} className="flex items-center gap-2">
                <span
                  aria-hidden="true"
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: phase.color }}
                />
                <span className="min-w-0 flex-1 truncate text-[var(--htk-text-secondary)]">
                  {phase.label}
                </span>
                <span className="shrink-0 font-mono text-[var(--htk-text-primary)]">
                  {timingValue(phase.ms)}
                </span>
              </div>
            ))}
          </div>
          {reusedConnection ? (
            <div className="border-t border-[var(--htk-hairline)] pt-1.5 text-[10px] leading-4 text-[var(--htk-text-tertiary)]">
              DNS, TCP and TLS were skipped by a reused connection.
            </div>
          ) : null}
        </>
      ) : (
        <div className="text-[11px] leading-4 text-[var(--htk-text-secondary)]">
          Detailed phase timing was not reported for this exchange.
        </div>
      )}
    </div>
  );
  return (
    <Tooltip
      content={content}
      delay={120}
      sideOffset={8}
      className="whitespace-normal border-[var(--htk-border-strong)] bg-[var(--htk-overlay)] p-3 font-normal shadow-2xl"
    >
      <span
        tabIndex={0}
        className={cn('inline-flex cursor-default outline-none', className)}
      >
        {children}
      </span>
    </Tooltip>
  );
}
