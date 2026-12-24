import { useCallback, useEffect, useMemo, useState } from 'react';
import { Cookie, Download, Plus, Trash2 } from 'lucide-react';
import type { Header } from '@shared/contract';
import {
  CookieJarStore,
  activeJarCookies,
  bridgeStorage,
  cookieHeaderValue,
  describeError,
  jarCookieFromJson,
  jarCookieKey,
  jarCookiesFromRequestHeaders,
  jarCookiesFromResponseHeaders,
  jarCookieMatchesHost,
  type JarCookie,
} from '@/lib/stores';
import {
  CopyButton,
  DialogButton,
  DialogShell,
  StatusLine,
  dialogInputClass,
  dialogLabelClass,
} from './DialogShell';
import { Switch } from '@/components/motion/switch';

export interface CookieJarDialogProps {
  open?: boolean;
  host?: string;
  requestHeaders?: Header[] | Record<string, string>;
  responseHeaders?: Header[] | Record<string, string>;
  onClose: () => void;
  store?: CookieJarStore;
  /**
   * Called when the user applies the active cookies to a request. Receives the
   * `Cookie` header value and the active cookie objects.
   */
  onApplyToRequest?: (cookieHeader: string, cookies: JarCookie[]) => void;
}

const emptyEditor = {
  host: '',
  name: '',
  value: '',
  path: '/',
  domain: '',
  sameSite: '',
  expires: '',
  secure: false,
  httpOnly: false,
};

export function CookieJarDialog({
  open = true,
  host = '',
  requestHeaders = {},
  responseHeaders = {},
  onClose,
  store,
  onApplyToRequest,
}: CookieJarDialogProps) {
  const jarStore = useMemo(
    () => store ?? new CookieJarStore(bridgeStorage()),
    [store],
  );
  const [cookies, setCookies] = useState<JarCookie[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [allHosts, setAllHosts] = useState(host.trim() === '');
  const [formOpen, setFormOpen] = useState(false);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editor, setEditor] = useState({ ...emptyEditor, host: host.trim() });
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await jarStore.load();
      setCookies(next);
      setError(null);
    } catch (err) {
      setError(`Could not read the cookie jar: ${describeError(err)}`);
    } finally {
      setLoading(false);
    }
  }, [jarStore]);

  useEffect(() => {
    setAllHosts(host.trim() === '');
    void load();
  }, [host, load]);

  const visible = useMemo(() => {
    const target = host.trim();
    if (allHosts || !target) return cookies;
    return cookies.filter((cookie) => jarCookieMatchesHost(cookie, target));
  }, [cookies, host, allHosts]);

  const requestImport = useMemo(
    () => jarCookiesFromRequestHeaders(host.trim() || 'unknown', requestHeaders),
    [host, requestHeaders],
  );
  const responseImport = useMemo(
    () => jarCookiesFromResponseHeaders(host.trim() || 'unknown', responseHeaders),
    [host, responseHeaders],
  );

  const active = useMemo(() => {
    const target = host.trim();
    const list = target
      ? activeJarCookies(cookies, target)
      : cookies.filter((cookie) => !cookie.expires || cookie.expires.getTime() > Date.now());
    return list;
  }, [cookies, host]);

  const persist = async (next: JarCookie[], message: string): Promise<boolean> => {
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      await jarStore.save(next);
      setCookies(next);
      setStatus(message);
      return true;
    } catch (err) {
      setError(`Could not save the cookie jar: ${describeError(err)}`);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const startAdd = () => {
    setFormOpen(true);
    setEditingKey(null);
    setEditor({ ...emptyEditor, host: host.trim() });
    setError(null);
    setStatus(null);
  };

  const startEdit = (cookie: JarCookie) => {
    setFormOpen(true);
    setEditingKey(jarCookieKey(cookie));
    setEditor({
      host: cookie.host,
      name: cookie.name,
      value: cookie.value,
      path: cookie.path || '/',
      domain: cookie.domain,
      sameSite: cookie.sameSite,
      expires: cookie.expires ? cookie.expires.toISOString() : '',
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
    });
    setError(null);
    setStatus(null);
  };

  const commitForm = async () => {
    const name = editor.name.trim();
    const cookieHost = editor.host.trim();
    if (!cookieHost) {
      setError('Host is required.');
      return;
    }
    if (!name) {
      setError('Cookie name is required.');
      return;
    }
    let expires: Date | null = null;
    if (editor.expires.trim()) {
      expires = new Date(editor.expires.trim());
      if (Number.isNaN(expires.getTime())) {
        setError('Expires must be an ISO date or blank.');
        return;
      }
    }
    const nextCookie: JarCookie = {
      host: cookieHost,
      name,
      value: editor.value,
      path: editor.path.trim() || '/',
      domain: editor.domain.trim(),
      secure: editor.secure,
      httpOnly: editor.httpOnly,
      sameSite: editor.sameSite.trim(),
      expires,
    };
    const next = cookies.filter(
      (cookie) => jarCookieKey(cookie) !== (editingKey ?? jarCookieKey(nextCookie)),
    );
    next.push(nextCookie);
    next.sort((a, b) => a.host.localeCompare(b.host) || a.name.localeCompare(b.name));
    if (await persist(next, `${editingKey ? 'Updated' : 'Added'} ${name}.`)) {
      setFormOpen(false);
      setEditingKey(null);
    }
  };

  const deleteCookie = async (cookie: JarCookie) => {
    const next = cookies.filter((item) => jarCookieKey(item) !== jarCookieKey(cookie));
    await persist(next, `Deleted ${cookie.name}.`);
  };

  const importCookies = async (incoming: JarCookie[], label: string) => {
    if (incoming.length === 0) return;
    const byKey = new Map(cookies.map((cookie) => [jarCookieKey(cookie), cookie]));
    for (const cookie of incoming) byKey.set(jarCookieKey(cookie), jarCookieFromJson(cookie));
    const next = Array.from(byKey.values()).sort(
      (a, b) => a.host.localeCompare(b.host) || a.name.localeCompare(b.name),
    );
    await persist(next, `Imported ${incoming.length} ${label} cookie${incoming.length === 1 ? '' : 's'}.`);
  };

  const clear = async (hostOnly: boolean) => {
    const target = host.trim();
    const next =
      hostOnly && target
        ? cookies.filter((cookie) => !jarCookieMatchesHost(cookie, target))
        : [];
    await persist(next, hostOnly ? `Cleared cookies for ${target}.` : 'Cleared all cookies.');
  };

  const cookieHeader = cookieHeaderValue(active);

  return (
    <DialogShell
      open={open}
      title="Cookie jar"
      subtitle={host ? host : 'all hosts'}
      icon={<Cookie size={16} />}
      onClose={onClose}
      widthClass="w-full max-w-[900px]"
      footer={
        <>
          {onApplyToRequest ? (
            <DialogButton
              variant="signal"
              disabled={busy || !cookieHeader}
              onClick={() => onApplyToRequest(cookieHeader, active)}
            >
              Apply to request
            </DialogButton>
          ) : null}
          <CopyButton
            text={cookieHeader}
            label="Copy Cookie header"
            disabled={!cookieHeader}
          />
          <DialogButton variant="quiet" disabled={busy || !host} onClick={() => void clear(true)}>
            <Trash2 size={12} />
            Clear host
          </DialogButton>
          <DialogButton variant="danger" disabled={busy} onClick={() => void clear(false)}>
            Clear all
          </DialogButton>
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-[12px] leading-5 text-[var(--htk-text-secondary)]">
          Cookies persist in ~/.htk/cookies.json. Values are only shown here and
          are never written to diagnostics or logs.
        </p>
        {error ? <StatusLine tone="danger">{error}</StatusLine> : null}
        {status ? <StatusLine tone="success">{status}</StatusLine> : null}

        <div className="flex flex-wrap items-center gap-1.5">
          <DialogButton
            variant={allHosts ? 'quiet' : 'outline'}
            disabled={!host}
            onClick={() => setAllHosts(false)}
          >
            This host
          </DialogButton>
          <DialogButton
            variant={allHosts ? 'outline' : 'quiet'}
            onClick={() => setAllHosts(true)}
          >
            All hosts ({cookies.length})
          </DialogButton>
          <DialogButton onClick={startAdd} disabled={busy}>
            <Plus size={12} /> Add cookie
          </DialogButton>
          {requestImport.length > 0 ? (
            <DialogButton
              variant="quiet"
              disabled={busy}
              onClick={() => void importCookies(requestImport, 'request')}
            >
              <Download size={12} /> Import request ({requestImport.length})
            </DialogButton>
          ) : null}
          {responseImport.length > 0 ? (
            <DialogButton
              variant="quiet"
              disabled={busy}
              onClick={() => void importCookies(responseImport, 'response')}
            >
              <Download size={12} /> Import response ({responseImport.length})
            </DialogButton>
          ) : null}
        </div>

        {formOpen ? (
          <div className="rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-3">
            <div className="mb-2 text-[12px] font-medium text-[var(--htk-text-primary)]">
              {editingKey ? 'Edit cookie' : 'Add cookie'}
            </div>
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              <Field label="Host">
                <input
                  className={dialogInputClass}
                  value={editor.host}
                  placeholder="api.example.com"
                  onChange={(event) => setEditor({ ...editor, host: event.target.value })}
                />
              </Field>
              <Field label="Name">
                <input
                  className={dialogInputClass}
                  value={editor.name}
                  placeholder="session"
                  onChange={(event) => setEditor({ ...editor, name: event.target.value })}
                />
              </Field>
              <Field label="Value">
                <input
                  className={dialogInputClass}
                  value={editor.value}
                  onChange={(event) => setEditor({ ...editor, value: event.target.value })}
                />
              </Field>
              <Field label="Path">
                <input
                  className={dialogInputClass}
                  value={editor.path}
                  onChange={(event) => setEditor({ ...editor, path: event.target.value })}
                />
              </Field>
              <Field label="Domain (optional)">
                <input
                  className={dialogInputClass}
                  value={editor.domain}
                  onChange={(event) => setEditor({ ...editor, domain: event.target.value })}
                />
              </Field>
              <Field label="SameSite">
                <input
                  className={dialogInputClass}
                  value={editor.sameSite}
                  placeholder="Lax"
                  onChange={(event) => setEditor({ ...editor, sameSite: event.target.value })}
                />
              </Field>
              <Field label="Expires (ISO, optional)">
                <input
                  className={dialogInputClass}
                  value={editor.expires}
                  placeholder="2027-01-01T00:00:00Z"
                  onChange={(event) => setEditor({ ...editor, expires: event.target.value })}
                />
              </Field>
              <div className="flex items-center gap-5 pt-4 text-[12px] text-[var(--htk-text-secondary)]">
                <span className="inline-flex items-center gap-2">
                  <Switch
                    size="sm"
                    checked={editor.secure}
                    onCheckedChange={(value) => setEditor({ ...editor, secure: value })}
                    ariaLabel="Secure"
                  />
                  Secure
                </span>
                <span className="inline-flex items-center gap-2">
                  <Switch
                    size="sm"
                    checked={editor.httpOnly}
                    onCheckedChange={(value) => setEditor({ ...editor, httpOnly: value })}
                    ariaLabel="HttpOnly"
                  />
                  HttpOnly
                </span>
              </div>
            </div>
            <div className="mt-3 flex items-center gap-2">
              <DialogButton variant="signal" disabled={busy} onClick={() => void commitForm()}>
                {busy ? 'Saving…' : editingKey ? 'Update' : 'Add'}
              </DialogButton>
              <DialogButton
                variant="quiet"
                disabled={busy}
                onClick={() => {
                  setFormOpen(false);
                  setEditingKey(null);
                }}
              >
                Cancel
              </DialogButton>
            </div>
          </div>
        ) : null}

        <div className="overflow-hidden rounded-lg border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
          {loading ? (
            <div className="p-6 text-center text-[12px] text-[var(--htk-text-tertiary)]">
              Loading cookies…
            </div>
          ) : visible.length === 0 ? (
            <div className="p-6 text-center text-[12px] text-[var(--htk-text-tertiary)]">
              {!host || allHosts ? 'The jar is empty.' : `No jar cookies for ${host}.`}
            </div>
          ) : (
            <div className="max-h-[340px] divide-y divide-[var(--htk-hairline)] overflow-auto">
              {visible.map((cookie, index) => {
                const expired =
                  cookie.expires !== null && cookie.expires.getTime() <= Date.now();
                return (
                  <div key={`${jarCookieKey(cookie)}-${index}`} className="flex items-start gap-2 px-3 py-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-[12px] font-medium text-[var(--htk-text-primary)]">
                          {cookie.name}
                        </span>
                        <span className="text-[11px] text-[var(--htk-text-tertiary)]">=</span>
                        <span className="htk-data break-all text-[11px] text-[var(--htk-text-secondary)]">
                          {cookie.value}
                        </span>
                        {expired ? (
                          <span className="rounded bg-[color-mix(in_srgb,var(--htk-danger)_12%,transparent)] px-1 py-0.5 font-mono text-[9px] uppercase text-[var(--htk-danger)]">
                            expired
                          </span>
                        ) : null}
                      </div>
                      <div className="mt-0.5 flex flex-wrap gap-x-2 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                        <span>{cookie.host}</span>
                        {cookie.domain ? <span>domain={cookie.domain}</span> : null}
                        {cookie.path ? <span>path={cookie.path}</span> : null}
                        {cookie.secure ? <span>Secure</span> : null}
                        {cookie.httpOnly ? <span>HttpOnly</span> : null}
                        {cookie.sameSite ? <span>SameSite={cookie.sameSite}</span> : null}
                        {cookie.expires ? (
                          <span>expires={cookie.expires.toISOString()}</span>
                        ) : null}
                      </div>
                    </div>
                    <DialogButton variant="quiet" onClick={() => startEdit(cookie)} disabled={busy}>
                      Edit
                    </DialogButton>
                    <DialogButton
                      variant="danger"
                      onClick={() => void deleteCookie(cookie)}
                      disabled={busy}
                    >
                      Delete
                    </DialogButton>
                  </div>
                );
              })}
            </div>
          )}
        </div>
        <p className="text-[11px] leading-5 text-[var(--htk-text-tertiary)]">
          Copy Cookie header builds it from active, unexpired cookies for the
          selected host. Expired cookies stay listed so they can be deleted.
          {active.length > 0 ? ` ${active.length} active now.` : ''}
        </p>
      </div>
    </DialogShell>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className={dialogLabelClass}>{label}</span>
      {children}
    </label>
  );
}
