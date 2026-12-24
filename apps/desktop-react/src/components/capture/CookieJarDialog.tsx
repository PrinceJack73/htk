import { useEffect, useState } from 'react';
import { Download, Plus, Trash2, Upload } from 'lucide-react';
import type { Header } from '@shared/contract';
import {
  activeJarCookies,
  cookieHeaderValue,
  jarCookieAttributes,
  jarCookieKey,
  jarCookieMatchesHost,
  jarCookiesFromRequest,
  jarCookiesFromResponse,
  parseCookieExpiry,
  parseJarCookies,
  serializeJarCookies,
  upsertJarCookies,
  type JarCookie,
} from '@/lib/capture-request';
import {
  ActionButton,
  CaptureDialog,
  InlineError,
  InlineNote,
  SectionLabel,
  inputClass,
} from './ui';
import { cn } from '@/lib/utils';

const COOKIES_DOC = 'cookies.json';

interface CookieForm {
  host: string;
  name: string;
  value: string;
  path: string;
  domain: string;
  sameSite: string;
  expires: string;
  secure: boolean;
  httpOnly: boolean;
}

function emptyForm(host: string): CookieForm {
  return {
    host,
    name: '',
    value: '',
    path: '/',
    domain: '',
    sameSite: '',
    expires: '',
    secure: false,
    httpOnly: false,
  };
}

export function CookieJarDialog({
  host,
  requestHeaders,
  responseHeaders,
  onClose,
}: {
  host: string;
  requestHeaders: Header[];
  responseHeaders: Header[];
  onClose: () => void;
}) {
  const [cookies, setCookies] = useState<JarCookie[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [allHosts, setAllHosts] = useState(host.trim().length === 0);
  const [formOpen, setFormOpen] = useState(false);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [form, setForm] = useState<CookieForm>(() => emptyForm(host));
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void window.htk.storage
      .read(COOKIES_DOC)
      .then((raw) => {
        if (cancelled) return;
        setCookies(parseJarCookies(raw));
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(`Could not read the cookie jar: ${err instanceof Error ? err.message : String(err)}`);
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const visible = allHosts || !host.trim()
    ? cookies
    : cookies.filter((cookie) => jarCookieMatchesHost(cookie, host));
  const requestCount = jarCookiesFromRequest(host, requestHeaders).length;
  const responseCount = jarCookiesFromResponse(host, responseHeaders).length;

  const persist = async (next: JarCookie[], message: string): Promise<boolean> => {
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      await window.htk.storage.write(COOKIES_DOC, serializeJarCookies(next));
      setCookies(next);
      setStatus(message);
      return true;
    } catch (err) {
      setError(`Could not save the cookie jar: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const startAdd = () => {
    setForm(emptyForm(host.trim()));
    setEditingKey(null);
    setFormOpen(true);
    setError(null);
    setStatus(null);
  };

  const startEdit = (cookie: JarCookie) => {
    setForm({
      host: cookie.host,
      name: cookie.name,
      value: cookie.value,
      path: cookie.path || '/',
      domain: cookie.domain,
      sameSite: cookie.sameSite,
      expires: cookie.expires ?? '',
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
    });
    setEditingKey(jarCookieKey(cookie));
    setFormOpen(true);
    setError(null);
    setStatus(null);
  };

  const commitForm = async () => {
    const hostValue = form.host.trim();
    const name = form.name.trim();
    if (!hostValue || !name) {
      setError('Host and name are required.');
      return;
    }
    const expiryText = form.expires.trim();
    const expires = expiryText ? parseCookieExpiry(expiryText) : null;
    if (expiryText && !expires) {
      setError('Expiry must be an ISO-8601 date or epoch milliseconds.');
      return;
    }
    const cookie: JarCookie = {
      host: hostValue,
      name,
      value: form.value,
      path: form.path.trim() || '/',
      domain: form.domain.trim(),
      secure: form.secure,
      httpOnly: form.httpOnly,
      sameSite: form.sameSite.trim(),
      expires,
    };
    const next = upsertJarCookies(
      cookies.filter((existing) => editingKey === null || jarCookieKey(existing) !== editingKey),
      [cookie],
    );
    if (await persist(next, `Saved ${cookie.name}.`)) {
      setFormOpen(false);
      setEditingKey(null);
    }
  };

  const remove = (cookie: JarCookie) => {
    void persist(
      cookies.filter((existing) => jarCookieKey(existing) !== jarCookieKey(cookie)),
      `Deleted ${cookie.name}.`,
    );
  };

  const clear = (hostOnly: boolean) => {
    const next = hostOnly && host.trim()
      ? cookies.filter((cookie) => !jarCookieMatchesHost(cookie, host))
      : [];
    void persist(next, hostOnly ? `Cleared cookies for ${host}.` : 'Cleared the whole jar.');
  };

  const importRequest = () => {
    if (!host.trim()) {
      setError('Select an exchange first to import cookies.');
      return;
    }
    const additions = jarCookiesFromRequest(host, requestHeaders);
    if (additions.length === 0) {
      setStatus('No Cookie header on the selected request.');
      return;
    }
    void persist(upsertJarCookies(cookies, additions), `Imported ${additions.length} request cookie(s).`);
  };

  const importResponse = () => {
    if (!host.trim()) {
      setError('Select an exchange first to import cookies.');
      return;
    }
    const additions = jarCookiesFromResponse(host, responseHeaders);
    if (additions.length === 0) {
      setStatus('No Set-Cookie header on the selected response.');
      return;
    }
    void persist(upsertJarCookies(cookies, additions), `Imported ${additions.length} response cookie(s).`);
  };

  const copyHeader = async () => {
    if (!host.trim()) {
      setError('Select a host before copying its Cookie header.');
      return;
    }
    const active = activeJarCookies(cookies, host);
    if (active.length === 0) {
      setStatus(`No active cookies for ${host}.`);
      return;
    }
    try {
      await navigator.clipboard.writeText(cookieHeaderValue(active));
      setStatus(`Copied ${active.length} cookie(s) for ${host}.`);
      setError(null);
    } catch (err) {
      setError(`Could not copy Cookie header: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <CaptureDialog
      title="Cookie jar"
      subtitle={
        <span>
          <span className="font-mono text-[var(--htk-text-secondary)]">
            {host.trim() || 'all hosts'}
          </span>
          {' · '}Cookies persist in ~/.htk/cookies.json. Values are only shown here and are never written
          to diagnostics or logs.
        </span>
      }
      onClose={onClose}
      className="w-[880px]"
    >
      <div className="flex min-h-0 flex-col p-4">
        {error ? (
          <div className="mb-2">
            <InlineError>{error}</InlineError>
          </div>
        ) : status ? (
          <div className="mb-2">
            <InlineNote tone="signal">{status}</InlineNote>
          </div>
        ) : null}
        <div className="mb-3 flex flex-wrap items-center gap-1.5">
          <ActionButton
            kind={allHosts ? 'quiet' : 'outline'}
            disabled={!host.trim() || busy}
            onClick={() => setAllHosts(false)}
          >
            This host
          </ActionButton>
          <ActionButton kind={allHosts ? 'outline' : 'quiet'} disabled={busy} onClick={() => setAllHosts(true)}>
            All hosts
          </ActionButton>
          <ActionButton kind="outline" disabled={busy} onClick={startAdd}>
            <Plus size={11} /> Add cookie
          </ActionButton>
          {requestCount > 0 ? (
            <ActionButton disabled={busy} onClick={importRequest}>
              <Upload size={11} /> Import request ({requestCount})
            </ActionButton>
          ) : null}
          {responseCount > 0 ? (
            <ActionButton disabled={busy} onClick={importResponse}>
              <Upload size={11} /> Import response ({responseCount})
            </ActionButton>
          ) : null}
          <ActionButton disabled={busy || !host.trim()} onClick={() => void copyHeader()}>
            Copy Cookie header
          </ActionButton>
          <ActionButton disabled={busy || !host.trim()} onClick={() => clear(true)}>
            Clear host
          </ActionButton>
          <ActionButton kind="danger" disabled={busy} onClick={() => clear(false)}>
            Clear all
          </ActionButton>
        </div>

        {formOpen ? (
          <div className="mb-3 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-3">
            <div className="mb-2 flex items-center gap-2">
              <SectionLabel>{editingKey ? 'Edit cookie' : 'Add cookie'}</SectionLabel>
              <span className="ml-auto font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                Cookie values stay in this jar only
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <label className="flex flex-col gap-1">
                <span className="text-[10px] text-[var(--htk-text-tertiary)]">Host</span>
                <input
                  value={form.host}
                  onChange={(event) => setForm({ ...form, host: event.target.value })}
                  className={inputClass}
                  placeholder="example.com"
                  spellCheck={false}
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-[10px] text-[var(--htk-text-tertiary)]">Name</span>
                <input
                  value={form.name}
                  onChange={(event) => setForm({ ...form, name: event.target.value })}
                  className={inputClass}
                  placeholder="session"
                  spellCheck={false}
                />
              </label>
              <label className="col-span-2 flex flex-col gap-1">
                <span className="text-[10px] text-[var(--htk-text-tertiary)]">Value</span>
                <input
                  value={form.value}
                  onChange={(event) => setForm({ ...form, value: event.target.value })}
                  className={inputClass}
                  spellCheck={false}
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-[10px] text-[var(--htk-text-tertiary)]">Path</span>
                <input
                  value={form.path}
                  onChange={(event) => setForm({ ...form, path: event.target.value })}
                  className={inputClass}
                  spellCheck={false}
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-[10px] text-[var(--htk-text-tertiary)]">Domain</span>
                <input
                  value={form.domain}
                  onChange={(event) => setForm({ ...form, domain: event.target.value })}
                  className={inputClass}
                  placeholder="host-only when empty"
                  spellCheck={false}
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-[10px] text-[var(--htk-text-tertiary)]">SameSite</span>
                <input
                  value={form.sameSite}
                  onChange={(event) => setForm({ ...form, sameSite: event.target.value })}
                  className={inputClass}
                  placeholder="Lax"
                  spellCheck={false}
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-[10px] text-[var(--htk-text-tertiary)]">Expires (ISO-8601 or epoch ms)</span>
                <input
                  value={form.expires}
                  onChange={(event) => setForm({ ...form, expires: event.target.value })}
                  className={inputClass}
                  placeholder="empty = session cookie"
                  spellCheck={false}
                />
              </label>
            </div>
            <div className="mt-3 flex items-center gap-4">
              <label className="flex items-center gap-1.5 text-[11px] text-[var(--htk-text-secondary)]">
                <input
                  type="checkbox"
                  checked={form.secure}
                  onChange={(event) => setForm({ ...form, secure: event.target.checked })}
                  className="h-3 w-3 accent-[var(--htk-signal)]"
                />
                Secure
              </label>
              <label className="flex items-center gap-1.5 text-[11px] text-[var(--htk-text-secondary)]">
                <input
                  type="checkbox"
                  checked={form.httpOnly}
                  onChange={(event) => setForm({ ...form, httpOnly: event.target.checked })}
                  className="h-3 w-3 accent-[var(--htk-signal)]"
                />
                HttpOnly
              </label>
              <div className="ml-auto flex items-center gap-2">
                <ActionButton onClick={() => setFormOpen(false)} disabled={busy}>
                  Cancel
                </ActionButton>
                <ActionButton kind="signal" onClick={() => void commitForm()} disabled={busy}>
                  {busy ? 'Saving…' : editingKey ? 'Update' : 'Add'}
                </ActionButton>
              </div>
            </div>
          </div>
        ) : null}

        <div className="min-h-0 flex-1 overflow-auto rounded-md border border-[var(--htk-hairline)]">
          {loading ? (
            <div className="p-6 text-center font-mono text-[11px] text-[var(--htk-text-tertiary)]">
              Loading cookies…
            </div>
          ) : visible.length === 0 ? (
            <div className="p-6 text-center font-mono text-[11px] text-[var(--htk-text-tertiary)]">
              {!host.trim() || allHosts ? 'The jar is empty.' : `No jar cookies for ${host}.`}
            </div>
          ) : (
            <div className="divide-y divide-[var(--htk-hairline)]">
              {visible.map((cookie, index) => (
                <div key={jarCookieKey(cookie)} className="flex items-start gap-2 px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-[11px] font-medium text-[var(--htk-text-primary)]">
                        {cookie.name}
                      </span>
                      <span className="min-w-0 break-all font-mono text-[11px] text-[var(--htk-text-secondary)]">
                        {cookie.value || '(empty)'}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                      {jarCookieAttributes(cookie).map((attribute) => (
                        <span key={attribute}>{attribute}</span>
                      ))}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <ActionButton onClick={() => startEdit(cookie)} disabled={busy}>
                      Edit
                    </ActionButton>
                    <button
                      type="button"
                      aria-label={`Delete cookie ${cookie.name}`}
                      onClick={() => remove(cookie)}
                      disabled={busy}
                      className={cn(
                        'flex h-6 w-6 items-center justify-center rounded text-[var(--htk-text-tertiary)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-danger)] disabled:opacity-40',
                      )}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="mt-2 font-mono text-[10px] leading-4 text-[var(--htk-text-tertiary)]">
          Copy Cookie header builds it from active, unexpired cookies for the selected host. Expired cookies
          stay listed so they can be deleted.
        </div>
      </div>
    </CaptureDialog>
  );
}
