import { useMemo, useState } from 'react';
import { X } from 'lucide-react';
import { StatusDot } from '@/components/htk/StatusDot';
import {
  matchRules,
  ruleMatchProblems,
  type CaptureRule,
} from '@/lib/rules-model';
import { cn } from '@/lib/utils';
import { HtkButton } from './ui';

const TESTER_INPUT_CLASS =
  'h-7 w-full min-w-0 rounded-[4px] border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 font-mono text-[11px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)]';

export function MatchTester({
  rules,
  onClose,
}: {
  rules: CaptureRule[];
  onClose: () => void;
}) {
  const [method, setMethod] = useState('');
  const [host, setHost] = useState('');
  const [path, setPath] = useState('');

  const matches = useMemo(
    () =>
      matchRules(rules, {
        method: method.trim(),
        host: host.trim(),
        path: path.trim(),
      }),
    [rules, method, host, path],
  );

  const patternProblems = useMemo(() => {
    const problems: string[] = [];
    for (const rule of rules) {
      if (!rule.enabled) continue;
      for (const problem of ruleMatchProblems(rule)) {
        problems.push(`${rule.name || 'Untitled rule'}: ${problem}`);
      }
    }
    return problems;
  }, [rules]);

  return (
    <div className="shrink-0 border-t border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-3">
      <div className="flex items-center gap-2">
        <span className="shrink-0 text-[11px] font-semibold uppercase tracking-[0.5px] text-[var(--htk-text-secondary)]">
          Match tester
        </span>
        <span
          className={cn(
            'min-w-0 flex-1 truncate font-mono text-[11px]',
            patternProblems.length > 0
              ? 'text-[var(--htk-danger)]'
              : 'text-[var(--htk-text-tertiary)]',
          )}
          title={patternProblems[0]}
        >
          {patternProblems.length > 0
            ? patternProblems[0]
            : `${matches.length} matching rule${matches.length === 1 ? '' : 's'}`}
        </span>
        <HtkButton variant="quiet" icon={<X size={12} />} onClick={onClose}>
          Close
        </HtkButton>
      </div>
      <div className="mt-1.5 grid grid-cols-[84px_210px_minmax(0,1fr)] gap-2">
        <input
          value={method}
          onChange={(event) => setMethod(event.target.value)}
          placeholder="Method"
          aria-label="Tester method"
          spellCheck={false}
          className={TESTER_INPUT_CLASS}
        />
        <input
          value={host}
          onChange={(event) => setHost(event.target.value)}
          placeholder="Host (e.g. api.example.com)"
          aria-label="Tester host"
          spellCheck={false}
          className={TESTER_INPUT_CLASS}
        />
        <input
          value={path}
          onChange={(event) => setPath(event.target.value)}
          placeholder="Path (e.g. /v1/items?q=1)"
          aria-label="Tester path"
          spellCheck={false}
          className={TESTER_INPUT_CLASS}
        />
      </div>
      <div className="mt-1.5">
        {matches.length === 0 ? (
          <div className="py-1 font-mono text-[11px] text-[var(--htk-text-tertiary)]">
            No rules match this request
          </div>
        ) : (
          <div className="max-h-[132px] overflow-auto">
            {matches.map((match) => (
              <div
                key={`${match.position}-${match.rule.id}-${match.rule.name}`}
                className="flex items-start gap-1.5 py-0.5"
              >
                <span className="w-[22px] shrink-0 font-mono text-[11px] text-[var(--htk-text-tertiary)]">
                  {match.position}
                </span>
                <span className="mt-[5px]">
                  <StatusDot
                    color={
                      match.applies
                        ? 'var(--htk-signal)'
                        : 'var(--htk-text-tertiary)'
                    }
                    size={6}
                  />
                </span>
                <div className="min-w-0 flex-1">
                  <div
                    className={cn(
                      'truncate text-[12px]',
                      match.applies
                        ? 'text-[var(--htk-text-primary)]'
                        : 'text-[var(--htk-text-tertiary)]',
                    )}
                  >
                    {match.rule.name || 'Untitled rule'}
                  </div>
                  <div
                    className={cn(
                      'break-words font-mono text-[10.5px] leading-4',
                      match.applies
                        ? 'text-[var(--htk-text-secondary)]'
                        : 'text-[var(--htk-text-tertiary)]',
                    )}
                  >
                    {match.status} · {match.actions}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
