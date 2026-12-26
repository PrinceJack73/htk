import { useMemo, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import {
  effectiveGraphqlOperationName,
  parseGraphqlResponseEnvelope,
  validateGraphqlResponse,
  type GraphqlResponseSeverity,
} from '@/lib/api/graphql';
import { base64ToBytes, bytesToUtf8 } from '@/lib/api/encoding';
import { cn } from '@/lib/utils';

export function GraphqlResponseSummary({
  status,
  bodyBase64,
  schema,
  query,
  operationName,
}: {
  status: number;
  bodyBase64: string;
  schema: import('@/lib/api/graphql').GraphqlSchema | null;
  query: string;
  operationName: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const bodyBytes = useMemo(() => base64ToBytes(bodyBase64), [bodyBase64]);
  const validation = useMemo(() => {
    const effectiveOp =
      operationName.trim() || effectiveGraphqlOperationName(query, operationName);
    return validateGraphqlResponse({
      status,
      body: bodyBytes,
      schema,
      query,
      operationName: effectiveOp || null,
    });
  }, [status, bodyBytes, schema, query, operationName]);
  const envelope = useMemo(
    () => parseGraphqlResponseEnvelope(bodyBytes).envelope,
    [bodyBytes],
  );
  const extensionsText = useMemo(() => {
    if (!envelope?.extensions) return '';
    try {
      return JSON.stringify(envelope.extensions, null, 2);
    } catch {
      return '';
    }
  }, [envelope]);
  const color =
    validation.severity === 'pass'
      ? 'var(--htk-signal)'
      : validation.severity === 'warning'
        ? 'var(--htk-warn)'
        : 'var(--htk-danger)';
  const canExpand = validation.hasFindings || !!extensionsText;
  return (
    <div className="shrink-0 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
      <button
        type="button"
        disabled={!canExpand}
        onClick={() => canExpand && setExpanded((open) => !open)}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left outline-none disabled:cursor-default"
      >
        <span className="text-[12px] font-medium text-[var(--htk-text-primary)]">
          GraphQL response
        </span>
        <span
          className="rounded border px-1.5 py-0.5 font-mono text-[9px] font-medium uppercase"
          style={{
            color,
            borderColor: `color-mix(in srgb, ${color} 32%, transparent)`,
            backgroundColor: `color-mix(in srgb, ${color} 12%, transparent)`,
          }}
        >
          {validation.label}
        </span>
        <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--htk-text-secondary)]">
          {validation.summary}
          {extensionsText ? ' Extensions included.' : ''}
        </span>
        {canExpand ? (
          <ChevronRight
            size={12}
            className={cn(
              'shrink-0 text-[var(--htk-text-tertiary)] transition-transform',
              expanded && 'rotate-90',
            )}
          />
        ) : null}
      </button>
      {canExpand && expanded ? (
        <div className="max-h-[240px] overflow-auto border-t border-[var(--htk-hairline)] px-3 py-2">
          <div className="space-y-2">
            {validation.findings.map((finding, index) => {
              const findingColor =
                finding.severity === 'pass'
                  ? 'var(--htk-signal)'
                  : finding.severity === 'warning'
                    ? 'var(--htk-warn)'
                    : 'var(--htk-danger)';
              return (
                <div key={`${finding.code}-${index}`} className="flex items-start gap-2">
                  <span
                    className="mt-[5px] h-[5px] w-[5px] shrink-0 rounded-full"
                    style={{ backgroundColor: findingColor }}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="text-[12px] text-[var(--htk-text-primary)]">
                      {finding.message}
                    </div>
                    {finding.path ? (
                      <div className="mt-0.5 break-all font-mono text-[11px] text-[var(--htk-text-tertiary)]">
                        {finding.path}
                      </div>
                    ) : null}
                    {finding.details.map((detail, detailIndex) => (
                      <div
                        key={detailIndex}
                        className="mt-0.5 break-all font-mono text-[11px] text-[var(--htk-text-secondary)]"
                      >
                        {detail}
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
          {extensionsText ? (
            <div className="mt-2 border-t border-[var(--htk-hairline)] pt-2">
              <div className="text-[11px] font-medium text-[var(--htk-text-secondary)]">
                Response extensions
              </div>
              <pre className="m-0 mt-1 whitespace-pre-wrap break-words font-mono text-[10px] leading-[1.45] text-[var(--htk-text-secondary)]">
                {extensionsText}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Small helper used by response pane for the raw GraphQL JSON body. */
export function responseBodyText(bodyBase64: string): string {
  return bytesToUtf8(base64ToBytes(bodyBase64));
}

export type { GraphqlResponseSeverity };
