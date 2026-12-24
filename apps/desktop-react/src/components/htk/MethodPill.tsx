import { methodTone } from '@/lib/format';

export function MethodPill({
  method,
  graphql = false,
  className = '',
}: {
  method: string;
  graphql?: boolean;
  className?: string;
}) {
  if (graphql) {
    return (
      <span
        className={`inline-flex h-[18px] shrink-0 items-center rounded-[3px] border border-[color-mix(in_srgb,var(--htk-signal)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-signal)_12%,transparent)] px-[5px] font-mono text-[10px] font-medium leading-none text-[var(--htk-signal)] ${className}`}
        title="GraphQL request"
      >
        GQL
      </span>
    );
  }
  const tone = methodTone(method);
  return (
    <span
      className={`inline-flex h-[18px] shrink-0 items-center whitespace-nowrap rounded-[3px] px-1.5 font-mono text-[10px] font-medium leading-none tracking-[0.2px] ${className}`}
      style={{
        color: tone,
        backgroundColor: `color-mix(in srgb, ${tone} 12%, transparent)`,
        border: `1px solid color-mix(in srgb, ${tone} 28%, transparent)`,
      }}
    >
      {method.toUpperCase()}
    </span>
  );
}
