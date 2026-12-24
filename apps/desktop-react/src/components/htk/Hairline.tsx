export function Hairline({ vertical = false, className = '' }: { vertical?: boolean; className?: string }) {
  return vertical ? (
    <div className={`w-px shrink-0 self-stretch bg-[var(--htk-hairline)] ${className}`} />
  ) : (
    <div className={`h-px shrink-0 self-stretch bg-[var(--htk-hairline)] ${className}`} />
  );
}
