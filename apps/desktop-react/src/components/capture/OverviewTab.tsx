import { useEffect, useState } from 'react';
import { Cookie, KeyRound, Link2 } from 'lucide-react';
import type { ExchangeRow, SessionRow } from '@shared/contract';
import {
  annotationKey,
  EMPTY_ANNOTATION,
  isAnnotationEmpty,
  parseAnnotationTags,
  type ExchangeAnnotation,
} from '@/lib/capture-filter';
import {
  captureAnnotationId,
  captureRecordForTarget,
  conflictsForTarget,
  exchangeFingerprint,
  isRecordPending,
  type SharedConflict,
  type SharedNoteRecord,
} from '@/lib/shared-notes';
import {
  sharedSyncStatusLabel,
  useSharedNotes,
  type SharedNotesController,
} from '@/lib/use-shared-notes';
import {
  cookieFlags,
  isCookieExpired,
  jwtFromHeaders,
  requestCookies,
  responseCookies,
  type JwtToken,
  type SessionCookie,
} from '@/lib/capture-request';
import {
  diagnoseExchange,
  timelineSegments,
  type TimelinePhase,
} from '@/lib/capture-analysis';
import { formatBytes, formatDuration, formatTime, statusTone } from '@/lib/format';
import { ActionButton, SectionLabel } from './ui';
import { cn } from '@/lib/utils';

function phaseColor(phase: TimelinePhase): string {
  switch (phase) {
    case 'dns':
      return 'var(--htk-info)';
    case 'connect':
      return 'var(--htk-warn)';
    case 'tls':
      return 'var(--htk-signal)';
    case 'ttfb':
      return 'color-mix(in srgb, var(--htk-signal) 65%, transparent)';
    case 'download':
      return 'var(--htk-text-tertiary)';
    case 'total':
      return 'var(--htk-info)';
  }
}

function severityColor(severity: string): string {
  if (severity === 'error') return 'var(--htk-danger)';
  if (severity === 'warning') return 'var(--htk-warn)';
  return 'var(--htk-info)';
}

function Card({
  title,
  trailing,
  children,
}: {
  title: string;
  trailing?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-3">
      <div className="mb-2 flex items-center gap-2">
        <SectionLabel className="text-[var(--htk-text-secondary)]">{title}</SectionLabel>
        <div className="ml-auto flex items-center gap-2">{trailing}</div>
      </div>
      {children}
    </div>
  );
}

function CookieLine({ cookie, dim = false }: { cookie: SessionCookie; dim?: boolean }) {
  const expired = isCookieExpired(cookie);
  const value = cookie.value.length > 36 ? `${cookie.value.slice(0, 36)}…` : cookie.value;
  const flags = cookieFlags(cookie).filter((flag) => !flag.startsWith('Expires='));
  return (
    <div className="flex items-start gap-2 py-0.5">
      <span
        className="w-[110px] shrink-0 truncate font-mono text-[11px]"
        style={{ color: expired ? 'var(--htk-danger)' : dim ? 'var(--htk-text-secondary)' : 'var(--htk-text-primary)' }}
        title={cookie.name}
      >
        {cookie.name}
      </span>
      <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--htk-text-secondary)]" title={cookie.value}>
        {value || '(empty)'}
      </span>
      {flags.length > 0 ? (
        <span className="max-w-[45%] shrink-0 truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]" title={flags.join(' · ')}>
          {flags.join(' · ')}
        </span>
      ) : null}
    </div>
  );
}

function NotesSection({
  target,
  annotation,
  onSave,
  shared,
  sharedRecord,
  conflicts,
  pending,
}: {
  target: string;
  annotation: ExchangeAnnotation;
  onSave: (note: string, tags: string[]) => Promise<void>;
  shared: SharedNotesController;
  sharedRecord: SharedNoteRecord | null;
  conflicts: SharedConflict[];
  pending: boolean;
}) {
  const snapshot = shared.snapshot;
  const [note, setNote] = useState(annotation.note);
  const [tagsText, setTagsText] = useState(annotation.tags.join(', '));
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [isError, setIsError] = useState(false);

  useEffect(() => {
    setNote(annotation.note);
    setTagsText(annotation.tags.join(', '));
  }, [annotation.note, annotation.tags]);

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setStatus(null);
    setIsError(false);
    try {
      await onSave(note, parseAnnotationTags(tagsText));
      setStatus(snapshot.enabled ? 'Saved (local + shared)' : 'Saved');
    } catch (err) {
      setStatus(`Could not save: ${err instanceof Error ? err.message : String(err)}`);
      setIsError(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card
      title="Notes & tags"
      trailing={
        <div className="flex items-center gap-2">
          {snapshot.enabled ? (
            <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
              {sharedSyncStatusLabel(snapshot)}
            </span>
          ) : null}
          {status ? (
            <span
              className="font-mono text-[10px]"
              style={{ color: isError ? 'var(--htk-danger)' : 'var(--htk-signal)' }}
            >
              {status}
            </span>
          ) : null}
        </div>
      }
    >
      <textarea
        value={note}
        onChange={(event) => setNote(event.target.value)}
        placeholder="Why is this request interesting?"
        className="h-[58px] w-full resize-y rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2 text-[12px] leading-4 text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)]"
      />
      <input
        value={tagsText}
        onChange={(event) => setTagsText(event.target.value)}
        placeholder="Tags: bug, auth, flaky"
        spellCheck={false}
        className="mt-2 h-7 w-full rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 text-[12px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)]"
      />
      {annotation.tags.length > 0 ? (
        <div className="mt-2 flex flex-wrap gap-1">
          {annotation.tags.map((tag) => (
            <span
              key={tag}
              className="rounded-sm border border-[color-mix(in_srgb,var(--htk-signal)_30%,transparent)] bg-[var(--htk-signal-dim)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--htk-signal)]"
            >
              #{tag}
            </span>
          ))}
        </div>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <ActionButton kind="outline" disabled={saving} onClick={() => void save()}>
          {saving ? 'Saving…' : 'Save notes'}
        </ActionButton>
        {snapshot.enabled ? (
          <ActionButton
            kind="quiet"
            disabled={snapshot.syncing}
            onClick={() => void shared.syncNow()}
          >
            {snapshot.syncing ? 'Syncing…' : 'Sync now'}
          </ActionButton>
        ) : null}
        {snapshot.enabled && pending ? (
          <span className="font-mono text-[10px] text-[var(--htk-warn)]">
            Pending sync
          </span>
        ) : null}
      </div>
      {snapshot.enabled && snapshot.lastSyncError ? (
        <div className="mt-1.5 flex items-start gap-2 font-mono text-[10px] text-[var(--htk-danger)]">
          <span className="min-w-0 flex-1 break-words">{snapshot.lastSyncError}</span>
          <button
            type="button"
            className="shrink-0 underline outline-none"
            onClick={() => void shared.dismissSyncError()}
          >
            Dismiss
          </button>
        </div>
      ) : null}
      {snapshot.enabled && sharedRecord ? (
        <div className="mt-2 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2">
          <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            <span className="font-medium uppercase tracking-[0.4px] text-[var(--htk-info)]">
              Team note
            </span>
            <span className="text-[var(--htk-text-secondary)]">
              {sharedRecord.authorName}
            </span>
            <span>· {new Date(sharedRecord.updatedAtUnixMs).toLocaleString()}</span>
            {sharedRecord.authorId === snapshot.identity.id ? <span>· you</span> : null}
          </div>
          <div className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-4 text-[var(--htk-text-secondary)]">
            {sharedRecord.note || '(no note text)'}
          </div>
          {sharedRecord.tags.length > 0 ? (
            <div className="mt-1 flex flex-wrap gap-1">
              {sharedRecord.tags.map((tag) => (
                <span
                  key={tag}
                  className="rounded-sm border border-[color-mix(in_srgb,var(--htk-signal)_30%,transparent)] bg-[var(--htk-signal-dim)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--htk-signal)]"
                >
                  #{tag}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      {snapshot.enabled
        ? conflicts.map((conflict) => (
            <div
              key={conflict.id}
              className="mt-2 flex items-start gap-2 rounded-md border border-[color-mix(in_srgb,var(--htk-warn)_40%,transparent)] bg-[color-mix(in_srgb,var(--htk-warn)_10%,transparent)] px-2 py-1.5 text-[11px] leading-4 text-[var(--htk-warn)]"
            >
              <span className="min-w-0 flex-1">
                {conflict.message}
                {conflict.local && conflict.resolution === 'server-wins' ? (
                  <span className="mt-0.5 block text-[10px] text-[var(--htk-text-tertiary)]">
                    Your version: {conflict.local.note || '(empty)'}
                  </span>
                ) : null}
              </span>
              <button
                type="button"
                className="shrink-0 underline outline-none"
                onClick={() => void shared.dismissConflict(conflict.id)}
              >
                Dismiss
              </button>
            </div>
          ))
        : null}
      {snapshot.enabled ? (
        <div className="mt-2 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          Shared key: {target}
        </div>
      ) : null}
    </Card>
  );
}

export function OverviewTab({
  row,
  rows,
  session,
  annotation,
  onSaveAnnotation,
  onOpenJwt,
  onOpenCookieJar,
  onSelectExchange,
  responseBodyText,
}: {
  row: ExchangeRow;
  rows: ExchangeRow[];
  session: SessionRow | null;
  annotation?: ExchangeAnnotation;
  onSaveAnnotation: (note: string, tags: string[]) => Promise<void>;
  onOpenJwt: (token: JwtToken) => void;
  onOpenCookieJar: () => void;
  onSelectExchange: (id: string) => void;
  responseBodyText: string;
}) {
  const shared = useSharedNotes();
  const snapshot = shared.snapshot;
  const sharedTarget = exchangeFingerprint(row);
  const sharedRecord = snapshot.enabled
    ? captureRecordForTarget(snapshot.state, sharedTarget)
    : null;
  const sharedConflicts = snapshot.enabled
    ? conflictsForTarget(snapshot.state, sharedTarget)
    : [];
  const sharedPending = snapshot.enabled
    ? isRecordPending(snapshot.state, captureAnnotationId(sharedTarget))
    : false;
  const localAnnotation = annotation ?? EMPTY_ANNOTATION;
  const editorAnnotation: ExchangeAnnotation =
    isAnnotationEmpty(localAnnotation) && sharedRecord
      ? { note: sharedRecord.note, tags: sharedRecord.tags }
      : localAnnotation;
  const segments = timelineSegments(row);
  const findings = diagnoseExchange(row, responseBodyText);
  const token = jwtFromHeaders(row.requestHeaders);
  const reqCookies = requestCookies(row.requestHeaders);
  const resCookies = responseCookies(row.responseHeaders);
  const parent = row.parentExchangeId ? rows.find((item) => item.id === row.parentExchangeId) ?? null : null;
  const children = rows.filter((item) => item.parentExchangeId === row.id);
  const statusColor = statusTone(row.status);

  const entries: [string, React.ReactNode][] = [
    ['Method', row.method],
    ['URL', row.url],
    ['Status', <span style={{ color: statusColor }}>{row.status || 'pending'}</span>],
    ['Protocol', row.httpVersion || '—'],
    ['TLS', row.tls ? 'yes' : 'no'],
    ['Started', formatTime(row.startedAtUnixMs)],
    ['Duration', formatDuration(row.durationMs)],
    ['Request body', row.requestBody ? formatBytes(row.requestBodyBytes) : 'none captured'],
    ['Response body', formatBytes(row.responseBodyBytes)],
    ['Session', session ? `${session.name || session.id} · ${session.state || (session.endedAtUnixMs ? 'closed' : 'recording')}` : '—'],
    ['Exchange ID', row.id],
  ];

  return (
    <div className="space-y-3 p-3">
      <Card title="Exchange">
        <div className="space-y-1">
          {entries.map(([label, value]) => (
            <div key={label} className="flex items-start gap-2 py-0.5">
              <span className="w-[96px] shrink-0 text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                {label}
              </span>
              <span className="htk-data min-w-0 flex-1 break-all text-[var(--htk-text-primary)]">{value}</span>
            </div>
          ))}
        </div>
      </Card>

      {parent || children.length > 0 ? (
        <Card title="Relationships">
          {parent ? (
            <button
              type="button"
              onClick={() => onSelectExchange(parent.id)}
              className="flex w-full items-center gap-2 rounded px-1 py-1 text-left outline-none hover:bg-[var(--htk-raised)]"
            >
              <Link2 size={12} className="shrink-0 text-[var(--htk-info)]" />
              <span className="font-mono text-[10px] uppercase text-[var(--htk-info)]">Parent</span>
              <span className="htk-data min-w-0 flex-1 truncate text-[var(--htk-text-primary)]">
                {parent.method} {parent.url}
              </span>
              <span className="htk-numeric" style={{ color: statusTone(parent.status) }}>
                {parent.status || '—'}
              </span>
            </button>
          ) : row.parentExchangeId ? (
            <div className="flex items-center gap-2 py-1 font-mono text-[11px] text-[var(--htk-text-secondary)]">
              <Link2 size={12} className="text-[var(--htk-info)]" />
              Pushed by {row.parentExchangeId} (not in loaded rows)
            </div>
          ) : null}
          {children.map((child) => (
            <button
              key={child.id}
              type="button"
              onClick={() => onSelectExchange(child.id)}
              className="flex w-full items-center gap-2 rounded px-1 py-1 text-left outline-none hover:bg-[var(--htk-raised)]"
            >
              <Link2 size={12} className="shrink-0 text-[var(--htk-text-tertiary)]" />
              <span className="font-mono text-[10px] uppercase text-[var(--htk-text-tertiary)]">Child</span>
              <span className="htk-data min-w-0 flex-1 truncate text-[var(--htk-text-primary)]">
                {child.method} {child.url}
              </span>
              <span className="htk-numeric" style={{ color: statusTone(child.status) }}>
                {child.status || '—'}
              </span>
            </button>
          ))}
        </Card>
      ) : null}

      <Card
        title="Timeline"
        trailing={
          <span className="htk-numeric text-[var(--htk-text-tertiary)]">
            {row.durationMs} ms total
          </span>
        }
      >
        {segments.length === 0 ? (
          <div className="text-[12px] text-[var(--htk-text-tertiary)]">
            No timing captured for this exchange.
          </div>
        ) : (
          <>
            <div className="flex h-3 overflow-hidden rounded-sm">
              {segments.map((segment) => (
                <div
                  key={segment.phase}
                  className="flex min-w-[4px] items-center justify-center"
                  style={{
                    flex: Math.min(1 << 20, Math.max(1, segment.ms)),
                    backgroundColor: phaseColor(segment.phase),
                  }}
                  title={`${segment.label} ${segment.ms} ms`}
                >
                  {segments.length > 1 && row.durationMs > 0 && segment.ms / row.durationMs > 0.12 ? (
                    <span className="font-mono text-[8px] font-medium text-[var(--htk-canvas)]">
                      {segment.ms}
                    </span>
                  ) : null}
                </div>
              ))}
            </div>
            <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
              {segments.map((segment) => (
                <span key={segment.phase} className="inline-flex items-center gap-1.5 font-mono text-[10px] text-[var(--htk-text-secondary)]">
                  <span
                    className="h-[7px] w-[7px] rounded-full"
                    style={{ backgroundColor: phaseColor(segment.phase) }}
                  />
                  {segment.label} {segment.ms} ms
                </span>
              ))}
            </div>
            {segments.length === 1 && segments[0].phase === 'total' ? (
              <div className="mt-2 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                Stored exchanges expose total duration; phase timings are only reported live.
              </div>
            ) : null}
          </>
        )}
      </Card>

      <Card
        title="Diagnosis"
        trailing={
          findings.length > 0 ? (
            <span
              className="htk-numeric"
              style={{
                color: findings.some((finding) => finding.severity === 'error')
                  ? 'var(--htk-danger)'
                  : 'var(--htk-warn)',
              }}
            >
              {findings.length}
            </span>
          ) : null
        }
      >
        {findings.length === 0 ? (
          <div className="text-[12px] text-[var(--htk-text-tertiary)]">
            No obvious issues detected from the captured status, headers and body.
          </div>
        ) : (
          <div className="space-y-2">
            {findings.map((finding, index) => (
              <div key={`${finding.title}-${index}`} className="flex items-start gap-2">
                <span
                  className="mt-1.5 h-[7px] w-[7px] shrink-0 rounded-full"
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
        )}
      </Card>

      <Card
        title="Session"
        trailing={
          <ActionButton kind="quiet" onClick={onOpenCookieJar}>
            <Cookie size={11} /> Cookie jar
          </ActionButton>
        }
      >
        {token ? (
          <div className="mb-3 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2">
            <div className="flex items-center gap-2">
              <KeyRound size={12} className="shrink-0 text-[var(--htk-signal)]" />
              <span className="text-[12px] font-medium text-[var(--htk-text-primary)]">JWT</span>
              <span className="font-mono text-[11px] text-[var(--htk-text-secondary)]">
                {token.algorithm ?? 'unknown alg'}
              </span>
              <span
                className="font-mono text-[10px]"
                style={{
                  color:
                    token.validityAt() === 'expired'
                      ? 'var(--htk-danger)'
                      : token.validityAt() === 'notYetValid'
                        ? 'var(--htk-warn)'
                        : 'var(--htk-signal)',
                }}
              >
                {token.expiryLabel()}
              </span>
              <div className="ml-auto">
                <ActionButton kind="quiet" onClick={() => onOpenJwt(token)}>
                  View
                </ActionButton>
              </div>
            </div>
            {token.issuer || token.subject ? (
              <div className="mt-1 truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                {[token.issuer ? `iss ${token.issuer}` : null, token.subject ? `sub ${token.subject}` : null]
                  .filter(Boolean)
                  .join(' · ')}
              </div>
            ) : null}
            {token.scopes.length > 0 ? (
              <div className="mt-1 truncate font-mono text-[10px] text-[var(--htk-text-secondary)]">
                {token.scopes.join(' ')}
              </div>
            ) : null}
          </div>
        ) : null}
        {reqCookies.length === 0 && resCookies.length === 0 && !token ? (
          <div className="text-[12px] text-[var(--htk-text-tertiary)]">
            No JWT, request cookies or response cookies on this exchange.
          </div>
        ) : null}
        {reqCookies.length > 0 ? (
          <div className="mb-2">
            <SectionLabel className="mb-1">Request cookies</SectionLabel>
            {reqCookies.map((cookie, index) => (
              <CookieLine key={`${cookie.name}-${index}`} cookie={cookie} />
            ))}
          </div>
        ) : null}
        {resCookies.length > 0 ? (
          <div>
            <SectionLabel className="mb-1">Response cookies</SectionLabel>
            {resCookies.map((cookie, index) => (
              <CookieLine key={`${cookie.name}-${index}`} cookie={cookie} />
            ))}
          </div>
        ) : null}
      </Card>

      <NotesSection
        key={`notes-${row.id}`}
        target={sharedTarget}
        annotation={editorAnnotation ?? EMPTY_ANNOTATION}
        onSave={onSaveAnnotation}
        shared={shared}
        sharedRecord={sharedRecord}
        conflicts={sharedConflicts}
        pending={sharedPending}
      />
      <div className="px-1 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
        {session ? <>Local annotation key: {annotationKey(session.id, row.id)} · </> : null}
        Shared fingerprint: {sharedTarget}
      </div>
    </div>
  );
}
