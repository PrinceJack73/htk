import type { ExchangeRow, Header } from '@shared/contract';
import { SectionLabel } from './ui';

function Table({ headers }: { headers: Header[] }) {
  if (headers.length === 0) {
    return (
      <div className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-3 font-mono text-[11px] text-[var(--htk-text-tertiary)]">
        None captured.
      </div>
    );
  }
  return (
    <div className="divide-y divide-[var(--htk-hairline)] rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
      {headers.map((header, index) => (
        <div
          key={`${header.name}-${index}`}
          className="grid grid-cols-[minmax(130px,30%)_1fr] gap-3 px-3 py-1.5"
        >
          <span className="htk-data break-all text-[var(--htk-info)]">
            {header.name}
            {header.sensitive ? (
              <span className="ml-1.5 rounded bg-[color-mix(in_srgb,var(--htk-warn)_15%,transparent)] px-1 font-sans text-[9px] uppercase text-[var(--htk-warn)]">
                redacted
              </span>
            ) : null}
          </span>
          <span className="htk-data break-all text-[var(--htk-text-primary)]">{header.value}</span>
        </div>
      ))}
    </div>
  );
}

export function TrailersTab({ row }: { row: ExchangeRow }) {
  return (
    <div className="space-y-4 overflow-auto p-3">
      <div>
        <SectionLabel className="mb-1.5">
          Request trailers · {row.requestTrailers.length}
        </SectionLabel>
        <Table headers={row.requestTrailers} />
      </div>
      <div>
        <SectionLabel className="mb-1.5">
          Response trailers · {row.trailers.length}
        </SectionLabel>
        <Table headers={row.trailers} />
      </div>
    </div>
  );
}
