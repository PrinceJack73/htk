import { useState } from 'react';
import { Ban, Play } from 'lucide-react';
import type { PausedRequest } from '@shared/contract';
import { MethodPill } from '@/components/htk/MethodPill';
import { HtkButton, Field, Note, TextArea } from '@/components/rules/ui';
import { formatClock } from '@/lib/format';
import {
  describePauseConditionsFor,
  isPauseConditionsEmpty,
  type PauseConditions,
} from '@/lib/pause-conditions';
import { cn } from '@/lib/utils';
import { PausedHeaderRows } from './HeaderRows';
import {
  convertPausedBodyMode,
  describePausedBodyNote,
  initialPausedDraft,
  isResponsePause,
  pausedPreviewBytes,
  setDraftBodyText,
  type PausedDraft,
} from './paused-model';

function formatSpan(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0
    ? `${minutes}m ${String(seconds).padStart(2, '0')}s`
    : `${seconds}s`;
}

function DirectionBadge({ direction }: { direction: string }) {
  const response = direction.toLowerCase().includes('response');
  return (
    <span
      className={cn(
        'inline-flex h-[18px] shrink-0 items-center rounded-[3px] px-1.5 font-mono text-[9px] font-medium uppercase leading-none',
        response
          ? 'bg-[color-mix(in_srgb,var(--htk-info)_15%,transparent)] text-[var(--htk-info)]'
          : 'bg-[color-mix(in_srgb,var(--htk-warn)_15%,transparent)] text-[var(--htk-warn)]',
      )}
    >
      {response ? 'response' : 'request'}
    </span>
  );
}

export function PausedEditor({
  request,
  busy,
  timeoutSecs,
  now,
  conditions,
  onResolve,
}: {
  request: PausedRequest;
  busy: boolean;
  timeoutSecs: number | null;
  now: number;
  conditions: PauseConditions | null;
  onResolve: (draft: PausedDraft, continueRequest: boolean) => void;
}) {
  const [draft, setDraft] = useState<PausedDraft>(() => initialPausedDraft(request));
  const [localError, setLocalError] = useState<string | null>(null);
  const response = isResponsePause(request);
  const conditionSummary =
    conditions && !isPauseConditionsEmpty(conditions)
      ? describePauseConditionsFor(conditions, response)
      : '';
  const previewBytes = pausedPreviewBytes(request);
  const pausedAt = request.pausedAtUnixMs;
  const hasTiming = pausedAt > 0;
  const elapsed = hasTiming ? Math.max(0, now - pausedAt) : null;
  const remaining =
    hasTiming && timeoutSecs !== null && timeoutSecs > 0
      ? pausedAt + timeoutSecs * 1000 - now
      : null;

  const toggleBase64 = () => {
    if (busy) return;
    const result = convertPausedBodyMode(draft, !draft.bodyBase64Mode);
    if (result.error) {
      setLocalError(result.error);
      return;
    }
    setLocalError(null);
    setDraft(result.draft);
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-2">
        <MethodPill method={request.method} />
        <DirectionBadge direction={request.direction} />
        {response && request.status > 0 ? (
          <span className="htk-numeric shrink-0 text-[11px] text-[var(--htk-text-secondary)]">
            {request.status}
          </span>
        ) : null}
        <span
          className="htk-data min-w-0 flex-1 truncate text-[12px] text-[var(--htk-text-primary)]"
          title={request.url}
        >
          {request.url}
        </span>
        <HtkButton
          variant="danger"
          icon={<Ban size={12} />}
          disabled={busy}
          onClick={() => onResolve(draft, false)}
        >
          Abort
        </HtkButton>
        <HtkButton
          variant="signal"
          icon={<Play size={12} />}
          disabled={busy}
          onClick={() => onResolve(draft, true)}
        >
          {busy ? 'Working…' : 'Continue'}
        </HtkButton>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-3">
        <div className="break-all font-mono text-[12px] text-[var(--htk-text-primary)]">
          {request.method} {request.url}
        </div>
        <div className="mt-1 font-mono text-[10.5px] leading-4 text-[var(--htk-text-tertiary)]">
          {describePausedBodyNote(request)}
        </div>
        {conditionSummary !== '' ? (
          <div className="mt-1 break-words font-mono text-[10.5px] leading-4 text-[var(--htk-warn)]">
            Conditions (desktop): {conditionSummary}
          </div>
        ) : null}
        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          {hasTiming ? (
            <span>Paused {formatClock(pausedAt)}</span>
          ) : null}
          {elapsed !== null ? <span>Elapsed {formatSpan(elapsed)}</span> : null}
          <span>Rule {request.ruleName || '—'}</span>
          <span>
            {request.bodyBytes} B body
            {request.bodyTruncated ? ` · preview ${previewBytes} B` : ''}
            {request.bodyLimitBytes > 0
              ? ` · limit ${request.bodyLimitBytes} B`
              : ''}
          </span>
          {timeoutSecs !== null ? (
            <span
              className={cn(
                remaining !== null && remaining <= 0 && 'text-[var(--htk-warn)]',
              )}
            >
              Timeout {timeoutSecs}s
              {remaining !== null
                ? remaining > 0
                  ? ` · auto-continues in ${formatSpan(remaining)}`
                  : ' · auto-continue due'
                : ''}
            </span>
          ) : null}
        </div>
        <div className="mt-2 font-mono text-[10.5px] text-[var(--htk-text-tertiary)]">
          {response
            ? 'Continue sends the response · Abort answers 502'
            : 'Continue edits and releases the request · Abort answers 403'}
        </div>

        {response ? (
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <Field
              className="w-[130px]"
              label="Response status"
              value={draft.statusText}
              onChange={(value) => {
                setLocalError(null);
                setDraft((current) => ({ ...current, statusText: value }));
              }}
              placeholder="unchanged"
            />
            <span className="pb-1.5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
              100..599 · blank keeps the upstream status
            </span>
          </div>
        ) : null}

        <div className="mt-3">
          <div className="mb-1 flex flex-wrap items-center gap-2">
            <span className="text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
              {response ? 'Response headers' : 'Request headers'}
            </span>
            <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
              Enabled rows replace all headers when non-empty; empty leaves the
              originals.
            </span>
          </div>
          <PausedHeaderRows
            rows={draft.headers}
            disabled={busy}
            onChange={(headers) => {
              setLocalError(null);
              setDraft((current) => ({ ...current, headers }));
            }}
          />
        </div>

        <div className="mt-3">
          <div className="mb-1 flex flex-wrap items-center gap-2">
            <span className="text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
              {response
                ? draft.bodyBase64Mode
                  ? 'Response body (base64)'
                  : 'Response body'
                : draft.bodyBase64Mode
                  ? 'Request body (base64)'
                  : 'Request body (UTF-8 text)'}
            </span>
            <HtkButton
              variant={draft.bodyBase64Mode ? 'signal' : 'outline'}
              className="h-6 text-[10.5px]"
              disabled={busy}
              onClick={toggleBase64}
            >
              {draft.bodyBase64Mode ? 'Base64 on' : 'Base64 off'}
            </HtkButton>
            <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
              {draft.bodyBase64Mode
                ? 'Binary body (base64)'
                : 'UTF-8 text'}
              {draft.bodyEdited
                ? ' · edited body will be sent on Continue'
                : ' · unchanged body is kept by the daemon'}
            </span>
          </div>
          <TextArea
            value={draft.bodyText}
            disabled={busy}
            onChange={(value) => {
              setLocalError(null);
              setDraft((current) => setDraftBodyText(current, value));
            }}
            rows={7}
            placeholder={
              draft.bodyBase64Mode
                ? 'Body (base64)'
                : 'Body (UTF-8 text)'
            }
          />
          {localError ? <Note tone="danger">{localError}</Note> : null}
          {request.bodyTruncated ? (
            <Note tone="warn">
              Body preview is truncated ({previewBytes} of {request.bodyBytes} B).
              Editing and continuing sends only the edited body bytes.
            </Note>
          ) : null}
        </div>
      </div>
    </div>
  );
}
