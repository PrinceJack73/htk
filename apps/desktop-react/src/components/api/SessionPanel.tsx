import { useEffect, useMemo, useState } from 'react';
import { KeyRound, Trash2 } from 'lucide-react';
import type { ApiWorkspace } from '@/lib/use-api';
import { detectTokensFromSendResponse, apiOriginOfUrl } from '@/lib/api/session';
import { sessionFromCandidate, type ApiSessionModel } from '@/lib/api/session';
import { Button, Label, Notice, Tag } from './ui';

const TOKEN_MASK = '••••••••';

function formatExpiry(iso: string | null, source: string | null): string {
  if (!iso) return 'Expiry: none';
  const time = new Date(iso);
  const expired = time.getTime() <= Date.now();
  const sourceText = source ? ` · from ${source}` : '';
  const formatted = `${time.getFullYear()}-${String(time.getMonth() + 1).padStart(2, '0')}-${String(
    time.getDate(),
  ).padStart(2, '0')} ${String(time.getHours()).padStart(2, '0')}:${String(
    time.getMinutes(),
  ).padStart(2, '0')}`;
  return `${expired ? 'Expired' : 'Expires'}: ${formatted}${sourceText}`;
}

function kindLabel(kind: string): string {
  return kind === 'body' ? 'body' : 'cookie';
}

export function SessionPanel({ workspace }: { workspace: ApiWorkspace }) {
  const [busy, setBusy] = useState(false);
  const [applying, setApplying] = useState<number | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const collection = workspace.selectedCollection;
  const response = workspace.response;
  const session = workspace.collectionSession;

  const candidates = useMemo(() => {
    if (!response || response.error || response.status < 200 || response.status >= 300) {
      return [];
    }
    try {
      return detectTokensFromSendResponse(response);
    } catch {
      return [];
    }
  }, [response]);

  const candidateOrigin = useMemo(() => {
    if (!collection || !response) return null;
    const fromResponse = apiOriginOfUrl(response.finalUrl);
    if (fromResponse) return fromResponse;
    const rawUrl = workspace.selectedRequest?.url.trim() ?? '';
    if (!rawUrl) return null;
    const resolved = workspace.resolvePreviewText(rawUrl);
    return apiOriginOfUrl(resolved) ?? apiOriginOfUrl(rawUrl);
  }, [collection, response, workspace]);

  useEffect(() => {
    setStatus(null);
    setWarnings([]);
    setApplying(null);
  }, [collection?.docId, workspace.selectedRequestId]);

  const visibleWarnings = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    const sensitive = [
      session?.token,
      ...candidates.map((candidate) => candidate.token),
    ].filter((value): value is string => !!value && value.length >= 4);
    for (const warning of [...warnings, ...workspace.sessionWarnings]) {
      let text = workspace.redactSecret(warning.trim());
      for (const token of sensitive) {
        text = text.split(token).join(TOKEN_MASK);
      }
      if (text && !seen.has(text)) {
        seen.add(text);
        out.push(text);
      }
    }
    return out;
  }, [warnings, workspace, session, candidates]);

  const clear = async () => {
    if (busy || applying != null) return;
    setBusy(true);
    setWarnings([]);
    setStatus(null);
    try {
      const ok = await workspace.clearCollectionSession();
      setStatus(ok ? 'Session cleared.' : 'Session cleared with warnings.');
      await workspace.refreshCollectionSession();
    } catch (err) {
      setWarnings([`Could not clear the collection session: ${err instanceof Error ? err.message : String(err)}`]);
    } finally {
      setBusy(false);
    }
  };

  const apply = async (index: number) => {
    if (!collection || busy || applying != null) return;
    const candidate = candidates[index];
    if (!candidate) return;
    if (!candidateOrigin) {
      setWarnings([
        'Cannot adopt this token because the response URL has no allowed HTTP(S) origin.',
      ]);
      setStatus(null);
      return;
    }
    const id = workspace.collectionContextId(collection);
    if (!id) {
      setWarnings(['The collection needs an id before a session can be saved. Save the collection first.']);
      return;
    }
    setApplying(index);
    setWarnings([]);
    setStatus(null);
    try {
      const nextSession: ApiSessionModel = sessionFromCandidate({
        collectionId: id,
        candidate,
        originUrl: candidateOrigin,
      });
      const saved = await workspace.saveCollectionSession(nextSession);
      if (saved) {
        setStatus(
          `Session adopted from ${kindLabel(candidate.kind)} ${candidate.path}.`,
        );
      } else {
        setStatus('Could not adopt the detected token.');
      }
    } catch (err) {
      setWarnings([`Could not save the collection session: ${err instanceof Error ? err.message : String(err)}`]);
    } finally {
      setApplying(null);
    }
  };

  const expired = session
    ? !!session.expiresAt && new Date(session.expiresAt).getTime() <= Date.now()
    : false;

  return (
    <div className="max-h-[280px] shrink-0 overflow-auto border-b border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-3 py-2">
      <div className="flex items-center gap-2">
        <Label className="flex items-center gap-1.5">
          <KeyRound size={11} /> Collection session
        </Label>
        <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          Secure storage: persistent
        </span>
      </div>
      {!collection ? (
        <div className="mt-1 text-[11.5px] text-[var(--htk-text-tertiary)]">
          Select a collection to view its active session.
        </div>
      ) : !session ? (
        <div className="mt-1 text-[11.5px] text-[var(--htk-text-secondary)]">
          No active session for {collection.name}.
        </div>
      ) : (
        <div
          className="mt-1.5 rounded-md border bg-[var(--htk-surface)] p-2"
          style={{
            borderColor: expired
              ? 'color-mix(in srgb, var(--htk-danger) 45%, transparent)'
              : 'var(--htk-hairline)',
          }}
        >
          <div className="flex items-center gap-2">
            <Tag color={expired ? 'var(--htk-danger)' : 'var(--htk-signal)'}>
              {expired ? 'Expired' : 'Active'}
            </Tag>
            <span className="text-[12px] text-[var(--htk-text-primary)]">
              {expired ? 'Active session (expired)' : 'Active session'}
            </span>
            <div className="flex-1" />
            <Button
              size="xs"
              variant="danger"
              disabled={busy || applying != null}
              onClick={() => void clear()}
            >
              <Trash2 size={10} />
              {busy ? 'Clearing…' : 'Clear session'}
            </Button>
          </div>
          <div className="mt-1.5 space-y-0.5 font-mono text-[10.5px] leading-[1.45] text-[var(--htk-text-secondary)]">
            <div>Token: {TOKEN_MASK}</div>
            <div>Kind: {kindLabel(session.kind)}</div>
            <div>Source: {session.path}</div>
            <div style={{ color: expired ? 'var(--htk-danger)' : undefined }}>
              {formatExpiry(session.expiresAt, session.expirySource)}
            </div>
            <div>Allowed origins: {session.allowedOrigins.join(', ')}</div>
          </div>
        </div>
      )}
      {status ? (
        <div className="mt-1.5 text-[11px] text-[var(--htk-info)]">{status}</div>
      ) : null}
      {visibleWarnings.length > 0 ? (
        <div className="mt-1.5 space-y-1">
          {visibleWarnings.map((warning, index) => (
            <Notice key={index} tone="warn">
              {warning}
            </Notice>
          ))}
        </div>
      ) : null}
      {candidates.length > 0 && collection ? (
        <div className="mt-2 border-t border-[var(--htk-hairline)] pt-2">
          <Label>Detected tokens</Label>
          <div className="mt-0.5 text-[10.5px] text-[var(--htk-text-tertiary)]">
            Detected in the last response. Nothing is saved until you apply a candidate.
          </div>
          <div className="mt-1 space-y-1.5">
            {candidates.map((candidate, index) => (
              <div
                key={`${candidate.kind}-${candidate.path}-${index}`}
                className="flex items-start gap-2 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="font-mono text-[11px] text-[var(--htk-text-primary)]">
                    #{index + 1} {kindLabel(candidate.kind)} · {candidate.path}
                  </div>
                  <div className="mt-0.5 text-[10.5px] text-[var(--htk-text-secondary)]">
                    {formatExpiry(candidate.expiresAt, candidate.expirySource)}
                  </div>
                  {candidateOrigin ? (
                    <div className="text-[10.5px] text-[var(--htk-text-tertiary)]">
                      Origin: {candidateOrigin}
                    </div>
                  ) : null}
                </div>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || applying != null}
                  onClick={() => void apply(index)}
                >
                  {applying === index ? 'Applying…' : 'Apply'}
                </Button>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}
