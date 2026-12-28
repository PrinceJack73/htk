/**
 * Keeps auth values out of the collection files on disk.
 *
 * A saved document holds `{{htk_auth_<ref>_<owner>_<field>}}` in place of each
 * password, token or key; the values live in the secret store under
 * `api.auth.<ref>`. The reference is part of every placeholder, so it survives
 * apps that rewrite the file without unknown fields, and `htk api run` can
 * supply a value through `HTK_SECRET_HTK_AUTH_…`.
 */
type JsonMap = Record<string, unknown>;

const REF_KEY = 'auth_secrets_id';
const PLACEHOLDER = /^\{\{(htk_auth_([a-z0-9]+)_[a-z0-9_]+)\}\}$/;
const VARIABLE_ONLY = /^\s*\{\{[^{}]+\}\}\s*$/;

/** Auth field names, compared without case, `_` and `-`. */
const SECRET_FIELDS = new Set([
  'password',
  'token',
  'accesstoken',
  'refreshtoken',
  'apikey',
  'apikeyvalue',
  'value',
  'clientsecret',
  'oauthclientsecret',
  'oauthrefreshtoken',
  'consumersecret',
  'oauth1consumersecret',
  'tokensecret',
  'oauth1token',
  'oauth1tokensecret',
  'privatekey',
  'oauth1privatekey',
  'authkey',
  'hawkauthkey',
  'secretkey',
  'secretaccesskey',
  'awssecretkey',
  'sessiontoken',
  'awssessiontoken',
  'clienttoken',
  'edgegridclienttoken',
  'edgegridaccesstoken',
  'edgegridclientsecret',
  'asapprivatekey',
  'secret',
  'signingkey',
  'jwtsecret',
  'headervalue',
  'customheadervalue',
]);
/** Rows the user names freely, so any value can be a credential. */
const SECRET_ROWS = new Set(['oauthcustomtokenparams', 'oauthcustomtokenheaders']);

const normalize = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');

function isMap(value: unknown): value is JsonMap {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type Replace = (value: string, field: string) => string;

function mapAuth(auth: JsonMap, replace: Replace): JsonMap {
  const next: JsonMap = {};
  for (const [key, value] of Object.entries(auth)) {
    const field = normalize(key);
    if (typeof value === 'string') {
      next[key] = SECRET_FIELDS.has(field) ? replace(value, field) : value;
    } else if (Array.isArray(value)) {
      // Rows of {key, value}: custom token fields and Postman's auth lists.
      next[key] = value.map((row, index) =>
        isMap(row) &&
        typeof row.value === 'string' &&
        (SECRET_ROWS.has(field) || SECRET_FIELDS.has(normalize(String(row.key ?? ''))))
          ? { ...row, value: replace(row.value, `${field}_${index}`) }
          : row,
      );
    } else {
      next[key] = isMap(value) ? mapAuth(value, replace) : value;
    }
  }
  return next;
}

function mapDocument(
  node: JsonMap,
  owner: string,
  replace: (value: string, name: string) => string,
): JsonMap {
  const next = { ...node };
  if (isMap(node.auth)) {
    next.auth = mapAuth(node.auth, (value, field) => replace(value, `${owner}_${field}`));
  }
  if (Array.isArray(node.items)) {
    next.items = node.items.map((item) =>
      isMap(item) ? mapDocument(item, normalize(String(item.id ?? '')) || 'item', replace) : item,
    );
  }
  return next;
}

export function apiAuthSecretAccount(ref: string): string {
  return `api.auth.${ref}`;
}

export function authSecretsRef(raw: JsonMap): string {
  const ref = raw[REF_KEY];
  return typeof ref === 'string' && /^[a-z0-9]+$/.test(ref) ? ref : '';
}

/** `raw` without its reference, for copies that must not share stored values. */
export function withoutAuthSecretsRef(raw: JsonMap): JsonMap {
  const next = { ...raw };
  delete next[REF_KEY];
  return next;
}

export function withAuthSecretsRef(raw: JsonMap, ref: string): JsonMap {
  return ref ? { ...raw, [REF_KEY]: ref } : raw;
}

function newRef(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return Array.from(bytes, (byte) => (byte % 36).toString(36)).join('');
}

/** Stored values for `ref`; throws when they exist but cannot be read. */
async function readValues(ref: string): Promise<Record<string, string>> {
  const text = await window.htk.secrets.get(apiAuthSecretAccount(ref));
  if (!text) return {};
  const decoded = JSON.parse(text) as unknown;
  if (!isMap(decoded)) throw new Error('Stored auth values are damaged');
  return Object.fromEntries(
    Object.entries(decoded).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

/** Put stored auth values back into a document read from disk. */
export async function restoreAuthSecrets(
  document: string,
  label: string,
  warnings: string[],
): Promise<string> {
  if (!document.includes('{{htk_auth_')) return document;
  let raw: unknown;
  try {
    raw = JSON.parse(document);
  } catch {
    return document;
  }
  if (!isMap(raw)) return document;
  const refs = new Set<string>();
  mapDocument(raw, 'collection', (value) => {
    const ref = PLACEHOLDER.exec(value)?.[2];
    if (ref) refs.add(ref);
    return value;
  });
  const values = new Map<string, string>();
  for (const ref of refs) {
    try {
      for (const [name, value] of Object.entries(await readValues(ref))) {
        values.set(name, value);
      }
    } catch {
      // Reported below; the placeholders stay, so nothing is overwritten.
    }
  }
  let missing = 0;
  const restored = mapDocument(raw, 'collection', (value) => {
    const name = PLACEHOLDER.exec(value)?.[1];
    if (!name) return value;
    const stored = values.get(name);
    if (stored === undefined) missing += 1;
    return stored ?? value;
  });
  if (missing > 0) {
    warnings.push(
      `${label}: ${missing} saved auth value(s) could not be read on this computer. Enter them again in the Auth tab.`,
    );
  }
  const ref = authSecretsRef(raw) || [...refs][0] || '';
  return JSON.stringify(withAuthSecretsRef(restored, ref));
}

export interface ProtectedDocument {
  document: string;
  ref: string;
  /** Drop values the saved document no longer uses. Call after the save. */
  finish(): Promise<void>;
}

/**
 * Move auth values into the secret store and return the document to write.
 * Values are stored first, so a failure here leaves the saved file untouched.
 */
export async function protectAuthSecrets(document: string): Promise<ProtectedDocument> {
  const raw = JSON.parse(document) as JsonMap;
  let ref = authSecretsRef(raw);
  let previous: Record<string, string> = {};
  if (ref) {
    try {
      previous = await readValues(ref);
    } catch {
      // Unreadable now, maybe readable later: leave it alone and start afresh.
      ref = '';
    }
  }
  const hadRef = ref !== '';
  if (!ref) ref = newRef();

  const values: Record<string, string> = {};
  mapDocument(raw, 'collection', (value) => {
    const name = PLACEHOLDER.exec(value)?.[1];
    if (name && previous[name] !== undefined) values[name] = previous[name];
    return value;
  });
  const next = mapDocument(raw, 'collection', (value, path) => {
    if (!value || VARIABLE_ONLY.test(value)) return value;
    const base = `htk_auth_${ref}_${path}`;
    let name = base;
    for (let copy = 2; values[name] !== undefined && values[name] !== value; copy += 1) {
      name = `${base}_${copy}`;
    }
    values[name] = value;
    return `{{${name}}}`;
  });

  const account = apiAuthSecretAccount(ref);
  const used = Object.keys(values).length > 0;
  if (used) {
    // Keep old values until the new document is on disk.
    await window.htk.secrets.set(account, JSON.stringify({ ...previous, ...values }));
  }
  const savedRef = used || hadRef ? ref : '';
  return {
    document: JSON.stringify(withAuthSecretsRef(withoutAuthSecretsRef(next), savedRef)),
    ref: savedRef,
    finish: async () => {
      try {
        if (used) await window.htk.secrets.set(account, JSON.stringify(values));
        else if (hadRef) await window.htk.secrets.delete(account);
      } catch {
        // Leftover values stay encrypted and are pruned by the next save.
      }
    },
  };
}

export async function deleteAuthSecrets(raw: JsonMap): Promise<void> {
  const ref = authSecretsRef(raw);
  if (ref) await window.htk.secrets.delete(apiAuthSecretAccount(ref));
}
