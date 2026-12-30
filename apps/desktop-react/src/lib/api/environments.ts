/**
 * Local environment and globals storage under ~/.htk through window.htk.storage.
 *
 * Secret variable values are written to window.htk.secrets and blanked in the
 * environment document, matching the Flutter desktop store.
 */
import {
  apiEnvironmentSecretAccount,
  apiGlobalsSecretAccount,
} from './variables';
import type { KeyValue } from '../api-model';

export const ENVIRONMENTS_FILE = 'api-environments.json';
export const GLOBALS_FILE = 'api-globals.json';
export const ACTIVE_ENVIRONMENT_FILE = 'api-active-environment.json';

export interface ApiVariableModel {
  id: string;
  key: string;
  value: string;
  secret: boolean;
  enabled: boolean;
}

export interface ApiEnvironmentModel {
  id: string;
  name: string;
  variables: ApiVariableModel[];
}

export interface ApiGlobalsModel {
  variables: ApiVariableModel[];
}

let envIdCounter = 0;
function envId(prefix: string): string {
  envIdCounter++;
  const random =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
  return `${prefix}_${Date.now().toString(36)}_${random}_${envIdCounter}`;
}

const mapOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const str = (value: unknown, fallback = ''): string =>
  typeof value === 'string'
    ? value
    : value == null
      ? fallback
      : typeof value === 'number' || typeof value === 'boolean'
        ? String(value)
        : fallback;
const bool = (value: unknown, fallback: boolean): boolean =>
  typeof value === 'boolean' ? value : fallback;

export function parseApiVariable(raw: unknown): ApiVariableModel | null {
  const map = mapOf(raw);
  if (Object.keys(map).length === 0) return null;
  return {
    id: str(map['id']) || envId('var'),
    key: str(map['key'] ?? map['name']),
    value: str(map['value']),
    secret:
      bool(map['secret'], false) ||
      str(map['type']).toLowerCase() === 'secret',
    enabled:
      !bool(map['disabled'], false) && bool(map['enabled'], true),
  };
}

export function variableToJson(variable: ApiVariableModel) {
  return {
    id: variable.id,
    key: variable.key,
    value: variable.secret ? '' : variable.value,
    secret: variable.secret,
    enabled: variable.enabled,
  };
}

export function newApiVariable(init?: Partial<ApiVariableModel>): ApiVariableModel {
  return {
    id: init?.id ?? envId('var'),
    key: init?.key ?? '',
    value: init?.value ?? '',
    secret: init?.secret ?? false,
    enabled: init?.enabled ?? true,
  };
}

export function parseEnvironment(raw: unknown): ApiEnvironmentModel | null {
  const map = mapOf(raw);
  if (Object.keys(map).length === 0) return null;
  const name = str(map['name']).trim();
  const variables = listOf(map['variables'] ?? map['values'])
    .map(parseApiVariable)
    .filter((variable): variable is ApiVariableModel => variable !== null);
  return {
    id: str(map['id']) || envId('env'),
    name: name || 'Untitled environment',
    variables,
  };
}

export function environmentToJson(environment: ApiEnvironmentModel) {
  return {
    version: 1,
    id: environment.id,
    name: environment.name,
    variables: environment.variables.map(variableToJson),
  };
}

export function parseGlobals(raw: unknown): ApiGlobalsModel {
  const map = mapOf(raw);
  return {
    variables: listOf(map['variables'] ?? map['values'])
      .map(parseApiVariable)
      .filter((variable): variable is ApiVariableModel => variable !== null),
  };
}

export function globalsToJson(globals: ApiGlobalsModel) {
  return {
    version: 1,
    variables: globals.variables.map(variableToJson),
  };
}

function variableArrayToKeyValues(variables: ApiVariableModel[]): KeyValue[] {
  return variables.map((variable) => ({
    id: variable.id,
    key: variable.key,
    value: variable.value,
    secret: variable.secret,
    enabled: variable.enabled,
  }));
}

export function environmentKeyValues(
  environment: ApiEnvironmentModel | null | undefined,
): { id: string; name: string; variables: KeyValue[] } | null {
  if (!environment) return null;
  return {
    id: environment.id,
    name: environment.name,
    variables: variableArrayToKeyValues(environment.variables),
  };
}

export function globalsKeyValues(
  globals: ApiGlobalsModel | null | undefined,
): { variables: KeyValue[] } | null {
  if (!globals) return null;
  return { variables: variableArrayToKeyValues(globals.variables) };
}

interface StoredFile {
  raw: string;
  decoded: unknown;
  /** The file has content, but some or all of it could not be understood. */
  damaged: boolean;
}

/** Throws when the file exists but cannot be read: never save over that. */
async function readStored(
  name: string,
  isValid: (decoded: unknown) => boolean,
): Promise<StoredFile> {
  const raw = (await window.htk.storage.read(name)) ?? '';
  if (!raw.trim()) return { raw, decoded: null, damaged: false };
  const decoded = safeJsonParse<unknown>(raw);
  return { raw, decoded, damaged: !isValid(decoded) };
}

function environmentEntries(decoded: unknown): unknown[] | null {
  if (Array.isArray(decoded)) return decoded;
  const entries = mapOf(decoded)['environments'];
  return Array.isArray(entries) ? entries : null;
}

const readStoredEnvironments = () =>
  readStored(ENVIRONMENTS_FILE, (decoded) => {
    const entries = environmentEntries(decoded);
    return entries !== null && entries.every((entry) => parseEnvironment(entry) !== null);
  });

const readStoredGlobals = () =>
  readStored(GLOBALS_FILE, (decoded) => {
    const map = mapOf(decoded);
    return Array.isArray(map['variables'] ?? map['values']);
  });

/** Copy a damaged file aside before a save replaces it. Throws if it cannot. */
async function backUpDamaged(name: string, stored: StoredFile, warnings: string[]) {
  if (!stored.damaged) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = name.replace(/\.json$/, `.damaged-${stamp}.json`);
  await window.htk.storage.write(backup, stored.raw);
  warnings.push(`${name} was damaged. A copy was kept as ${backup} in the .htk folder.`);
}

function safeJsonParse<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export interface LoadedEnvironmentData {
  environments: ApiEnvironmentModel[];
  globals: ApiGlobalsModel;
  activeEnvironmentId: string | null;
  hasActiveRecord: boolean;
  warnings: string[];
}

export async function loadEnvironmentData(): Promise<LoadedEnvironmentData> {
  const warnings: string[] = [];
  const environments: ApiEnvironmentModel[] = [];
  try {
    const stored = await readStoredEnvironments();
    for (const entry of environmentEntries(stored.decoded) ?? []) {
      const env = parseEnvironment(entry);
      if (env) environments.push(env);
    }
    if (stored.damaged) {
      warnings.push(
        `${ENVIRONMENTS_FILE} is damaged, so some environments could not be loaded. The file is kept, and is copied before the next save.`,
      );
    }
  } catch (error) {
    warnings.push(
      `Could not read environments: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  environments.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));

  let globals: ApiGlobalsModel = { variables: [] };
  try {
    const stored = await readStoredGlobals();
    if (stored.decoded) globals = parseGlobals(stored.decoded);
    if (stored.damaged) {
      warnings.push(
        `${GLOBALS_FILE} is damaged, so globals could not be loaded. The file is kept, and is copied before the next save.`,
      );
    }
  } catch (error) {
    warnings.push(
      `Could not read globals: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let activeEnvironmentId: string | null = null;
  let hasActiveRecord = false;
  try {
    const raw = await window.htk.storage.read(ACTIVE_ENVIRONMENT_FILE);
    if (raw) {
      hasActiveRecord = true;
      const decoded = mapOf(safeJsonParse<unknown>(raw));
      const id = decoded['environment_id'] ?? decoded['environmentId'] ?? decoded['id'];
      if (typeof id === 'string' && id.trim()) activeEnvironmentId = id.trim();
    }
  } catch (error) {
    warnings.push(
      `Could not read the active environment: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { environments, globals, activeEnvironmentId, hasActiveRecord, warnings };
}

const savedText = (environment: ApiEnvironmentModel) =>
  JSON.stringify(environmentToJson(environment));

/** What each environment looked like on disk, to notice a change from outside. */
export function environmentTexts(environments: ApiEnvironmentModel[]): Map<string, string> {
  return new Map(environments.map((item) => [item.id, savedText(item)]));
}

/**
 * Take over environments that another program (`htk mcp`) added or changed
 * since `seen`. Returns `current` itself when there is nothing new.
 */
export function adoptOutsideChanges(
  current: ApiEnvironmentModel[],
  stored: ApiEnvironmentModel[],
  seen: Map<string, string>,
): ApiEnvironmentModel[] {
  let next = current;
  for (const item of stored) {
    const text = savedText(item);
    if (seen.get(item.id) === text) continue;
    const index = next.findIndex((known) => known.id === item.id);
    // Known before but gone here: deleted in this window.
    if (index < 0 && seen.has(item.id)) continue;
    if (index >= 0 && savedText(next[index]) === text) continue;
    next = index < 0 ? [...next, item] : next.map((known, i) => (i === index ? item : known));
  }
  return next;
}

/**
 * Bring a changed environment into an editor without losing what was typed.
 * `base` is what the editor started from; a row edited here wins.
 */
export function mergeVariableDraft(
  base: ApiVariableModel[],
  draft: ApiVariableModel[],
  latest: ApiVariableModel[],
): ApiVariableModel[] {
  const stored = (rows: ApiVariableModel[]) => JSON.stringify(rows.map(variableToJson));
  // The draft itself was just saved.
  if (stored(draft) === stored(latest)) return latest.map((row) => ({ ...row }));
  const same = (a?: ApiVariableModel, b?: ApiVariableModel) =>
    JSON.stringify(a) === JSON.stringify(b);
  const byId = (rows: ApiVariableModel[], id: string) => rows.find((row) => row.id === id);
  const merged = draft.flatMap((row) => {
    if (!same(row, byId(base, row.id))) return [row];
    const newest = byId(latest, row.id);
    return newest ? [{ ...newest }] : [];
  });
  const added = latest.filter((row) => !byId(base, row.id) && !byId(draft, row.id));
  return [...merged, ...added.map((row) => ({ ...row }))];
}

async function loadEnvironmentsForUpdate(
  warnings: string[],
): Promise<ApiEnvironmentModel[]> {
  const stored = await readStoredEnvironments();
  await backUpDamaged(ENVIRONMENTS_FILE, stored, warnings);
  return (environmentEntries(stored.decoded) ?? [])
    .map(parseEnvironment)
    .filter((env): env is ApiEnvironmentModel => env !== null);
}

async function writeEnvironments(environments: ApiEnvironmentModel[]) {
  await window.htk.storage.write(
    ENVIRONMENTS_FILE,
    JSON.stringify(
      {
        version: 1,
        environments: [...environments]
          .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
          .map(environmentToJson),
      },
      null,
      2,
    ),
  );
}

/** A failed write must not cost the user the old copy of a renamed secret. */
function keepRenamedSource(
  previous: ApiVariableModel[] | undefined,
  variable: ApiVariableModel,
  unmoved: Set<string>,
) {
  const oldKey = previous?.find((item) => item.id === variable.id)?.key.trim();
  if (oldKey) unmoved.add(oldKey);
}

/**
 * Stored values of secrets whose variable was renamed. The editor never holds
 * a stored secret, so the value has to follow the variable id to its new key.
 * `unmoved` lists old keys that could not be read and must not be deleted.
 */
async function renamedSecretValues(
  previous: ApiVariableModel[],
  next: ApiVariableModel[],
  account: (key: string) => string,
  warnings: string[],
): Promise<{ values: Map<string, string>; unmoved: Set<string> }> {
  const values = new Map<string, string>();
  const unmoved = new Set<string>();
  for (const variable of next) {
    const key = variable.key.trim();
    if (!variable.secret || variable.value || !key) continue;
    const old = previous.find((item) => item.id === variable.id && item.secret);
    const oldKey = old?.key.trim();
    if (!oldKey || oldKey === key) continue;
    try {
      const value = await window.htk.secrets.get(account(oldKey));
      if (value) values.set(variable.id, value);
    } catch (error) {
      unmoved.add(oldKey);
      warnings.push(
        `Secret "${oldKey}" could not be moved to "${key}"; enter its value again (${error instanceof Error ? error.message : String(error)}).`,
      );
    }
  }
  return { values, unmoved };
}

export async function saveEnvironment(
  environment: ApiEnvironmentModel,
): Promise<{ ok: boolean; warnings: string[] }> {
  const warnings: string[] = [];
  let environments: ApiEnvironmentModel[];
  try {
    environments = await loadEnvironmentsForUpdate(warnings);
  } catch (error) {
    return {
      ok: false,
      warnings: [
        `Environment "${environment.name}" was not saved, because the existing file could not be read or backed up: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
  const previous = environments.find((item) => item.id === environment.id);
  const previousSecrets = new Set(
    (previous?.variables ?? [])
      .filter((variable) => variable.secret && variable.key.trim())
      .map((variable) => variable.key.trim()),
  );
  const stillSecret = new Set<string>();
  const savedVariables: ApiVariableModel[] = [];
  const { values: renamed, unmoved } = await renamedSecretValues(
    previous?.variables ?? [],
    environment.variables,
    (key) => apiEnvironmentSecretAccount(environment.id, key),
    warnings,
  );
  for (const variable of environment.variables) {
    const secretValue = variable.value || renamed.get(variable.id);
    const key = variable.key.trim();
    if (variable.secret && key) {
      stillSecret.add(key);
      if (secretValue) {
        try {
          await window.htk.secrets.set(
            apiEnvironmentSecretAccount(environment.id, key),
            secretValue,
          );
        } catch (error) {
          keepRenamedSource(previous?.variables, variable, unmoved);
          warnings.push(
            `Secret "${key}" could not be stored; it will not be available after this session (${error instanceof Error ? error.message : String(error)}).`,
          );
        }
      }
    }
    savedVariables.push({
      ...variable,
      value: variable.secret ? '' : variable.value,
    });
  }
  for (const key of previousSecrets) {
    if (!stillSecret.has(key) && !unmoved.has(key)) {
      try {
        await window.htk.secrets.delete(
          apiEnvironmentSecretAccount(environment.id, key),
        );
      } catch {
        // Best effort cleanup.
      }
    }
  }
  const nextEnvironment: ApiEnvironmentModel = {
    ...environment,
    variables: savedVariables,
  };
  const index = environments.findIndex((item) => item.id === environment.id);
  if (index >= 0) environments[index] = nextEnvironment;
  else environments.push(nextEnvironment);
  try {
    await writeEnvironments(environments);
    return { ok: true, warnings };
  } catch (error) {
    return {
      ok: false,
      warnings: [
        ...warnings,
        `Could not save environment "${environment.name}": ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
}

export async function deleteEnvironment(
  environment: ApiEnvironmentModel,
): Promise<{ ok: boolean; warnings: string[] }> {
  const warnings: string[] = [];
  try {
    const environments = await loadEnvironmentsForUpdate(warnings);
    await writeEnvironments(environments.filter((item) => item.id !== environment.id));
  } catch (error) {
    return {
      ok: false,
      warnings: [
        ...warnings,
        `Could not delete environment: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
  // Only once the environment is gone: a failed delete must keep its secrets.
  for (const variable of environment.variables) {
    if (!variable.secret || !variable.key.trim()) continue;
    try {
      await window.htk.secrets.delete(
        apiEnvironmentSecretAccount(environment.id, variable.key.trim()),
      );
    } catch {
      // Best effort.
    }
  }
  return { ok: true, warnings };
}

export async function saveGlobals(
  globals: ApiGlobalsModel,
): Promise<{ ok: boolean; warnings: string[]; saved: ApiGlobalsModel }> {
  const warnings: string[] = [];
  let previous: ApiGlobalsModel = { variables: [] };
  try {
    const stored = await readStoredGlobals();
    await backUpDamaged(GLOBALS_FILE, stored, warnings);
    if (stored.decoded) previous = parseGlobals(stored.decoded);
  } catch (error) {
    return {
      ok: false,
      warnings: [
        `Globals were not saved, because the existing file could not be read or backed up: ${error instanceof Error ? error.message : String(error)}`,
      ],
      saved: globals,
    };
  }
  const previousSecrets = new Set(
    previous.variables
      .filter((variable) => variable.secret && variable.key.trim())
      .map((variable) => variable.key.trim()),
  );
  const stillSecret = new Set<string>();
  const savedVariables: ApiVariableModel[] = [];
  const { values: renamed, unmoved } = await renamedSecretValues(
    previous.variables,
    globals.variables,
    apiGlobalsSecretAccount,
    warnings,
  );
  for (const variable of globals.variables) {
    const secretValue = variable.value || renamed.get(variable.id);
    const key = variable.key.trim();
    if (variable.secret && key) {
      stillSecret.add(key);
      if (secretValue) {
        try {
          await window.htk.secrets.set(apiGlobalsSecretAccount(key), secretValue);
        } catch (error) {
          keepRenamedSource(previous.variables, variable, unmoved);
          warnings.push(
            `Secret "${key}" could not be stored (${error instanceof Error ? error.message : String(error)}).`,
          );
        }
      }
    }
    savedVariables.push({ ...variable, value: variable.secret ? '' : variable.value });
  }
  for (const key of previousSecrets) {
    if (!stillSecret.has(key) && !unmoved.has(key)) {
      try {
        await window.htk.secrets.delete(apiGlobalsSecretAccount(key));
      } catch {
        // Best effort.
      }
    }
  }
  const next: ApiGlobalsModel = { variables: savedVariables };
  try {
    await window.htk.storage.write(
      GLOBALS_FILE,
      JSON.stringify(globalsToJson(next), null, 2),
    );
    return { ok: true, warnings, saved: next };
  } catch (error) {
    return {
      ok: false,
      warnings: [
        ...warnings,
        `Could not save globals: ${error instanceof Error ? error.message : String(error)}`,
      ],
      saved: globals,
    };
  }
}

export async function saveActiveEnvironmentId(id: string | null) {
  try {
    await window.htk.storage.write(
      ACTIVE_ENVIRONMENT_FILE,
      JSON.stringify({ version: 1, environment_id: id }, null, 2),
    );
  } catch {
    // Best effort persistence.
  }
}

export function newEnvironment(name: string): ApiEnvironmentModel {
  return {
    id: envId('env'),
    name: name.trim() || 'New environment',
    variables: [],
  };
}

export async function readSecretsForScope(input: {
  requestId: string;
  globals?: ApiGlobalsModel | null;
  environment?: ApiEnvironmentModel | null;
  requestVariables?: KeyValue[];
  environmentId?: string;
}): Promise<{ values: Record<string, string>; names: Set<string> }> {
  const values: Record<string, string> = {};
  const names = new Set<string>();
  const read = async (account: string, key: string) => {
    try {
      const stored = await window.htk.secrets.get(account);
      if (stored) {
        values[key] = stored;
        names.add(key);
      }
    } catch {
      // Treat unavailable secrets as absent.
    }
  };
  for (const variable of input.globals?.variables ?? []) {
    if (!variable.secret || !variable.enabled || !variable.key.trim()) continue;
    const key = variable.key.trim();
    await read(apiGlobalsSecretAccount(key), key);
  }
  if (input.environment) {
    for (const variable of input.environment.variables) {
      if (!variable.secret || !variable.enabled || !variable.key.trim()) continue;
      const key = variable.key.trim();
      await read(
        apiEnvironmentSecretAccount(input.environment.id, key),
        key,
      );
    }
  }
  for (const variable of input.requestVariables ?? []) {
    if (!variable.secret || !variable.enabled || !variable.key.trim()) continue;
    const key = variable.key.trim();
    await read(
      `api.request.${input.requestId}.${key}`,
      key,
    );
  }
  return { values, names };
}
