/**
 * Variable resolution for the API client.
 *
 * Precedence is request → environment → collection → globals (later scopes
 * are applied first and earlier scopes overwrite them). A missing variable is
 * left as literal `{{name}}` and reported as unresolved. `\{{name}}` is an
 * escaped literal.
 */
import type {
  CollectionModel,
  KeyValue,
  RequestModel,
} from '../api-model';

export const API_SECRET_MASK = '••••';

export const API_VARIABLE_PATTERN = /(\\)?\{\{\s*([^{}]+?)\s*\}\}/g;

export const API_VARIABLE_MAX_DEPTH = 5;

export type ApiVariableSource =
  | 'request'
  | 'environment'
  | 'collection'
  | 'globals';

export interface ApiVariablePreview {
  name: string;
  value: string | null;
  source: ApiVariableSource | null;
  secret: boolean;
  environmentName: string | null;
  defined: boolean;
  displayValue: string;
  scopeLabel: string;
}

interface PreviewDefinition {
  value: string;
  source: ApiVariableSource;
  secret: boolean;
}

export interface VariableScopeInputs {
  request: RequestModel;
  collection?: CollectionModel | null;
  environment?: { id?: string; name: string; variables: KeyValue[] } | null;
  globals?: { variables: KeyValue[] } | null;
}

function previewResolve(
  input: string,
  definitions: Record<string, PreviewDefinition>,
  depth: number,
  visiting: Set<string>,
): string {
  if (!input.includes('{{')) return input;
  if (depth > API_VARIABLE_MAX_DEPTH) return input;
  return input.replace(
    API_VARIABLE_PATTERN,
    (match, escaped: string | undefined, rawName: string) => {
      const name = rawName.trim();
      if (escaped != null) return `{{${name}}}`;
      const definition = definitions[name];
      if (!definition) return `{{${name}}}`;
      if (definition.secret) return API_SECRET_MASK;
      if (visiting.has(name)) return `{{${name}}}`;
      const nextVisiting = new Set(visiting);
      nextVisiting.add(name);
      return previewResolve(definition.value, definitions, depth + 1, nextVisiting);
    },
  );
}

/** Preview every variable visible to one request without revealing secrets. */
export function apiPreviewVariables(
  inputs: VariableScopeInputs,
): Record<string, ApiVariablePreview> {
  const definitions: Record<string, PreviewDefinition> = {};
  const addVariables = (
    variables: KeyValue[] | undefined,
    source: ApiVariableSource,
    allowSecret = true,
  ) => {
    for (const variable of variables ?? []) {
      if (!variable.enabled || !variable.key.trim()) continue;
      definitions[variable.key.trim()] = {
        value: variable.value,
        source,
        secret: allowSecret && !!variable.secret,
      };
    }
  };
  if (inputs.globals) {
    addVariables(inputs.globals.variables, 'globals');
  }
  if (inputs.collection) {
    addVariables(inputs.collection.variables, 'collection', false);
  }
  if (inputs.environment) {
    addVariables(inputs.environment.variables, 'environment');
  }
  addVariables(inputs.request.variables, 'request');

  const previews: Record<string, ApiVariablePreview> = {};
  for (const [name, definition] of Object.entries(definitions)) {
    const value = definition.secret
      ? API_SECRET_MASK
      : previewResolve(definition.value, definitions, 1, new Set([name]));
    const environmentName =
      definition.source === 'environment'
        ? inputs.environment?.name ?? null
        : null;
    const scopeLabel =
      definition.source === 'request'
        ? 'Request'
        : definition.source === 'environment'
          ? environmentName && environmentName.trim()
            ? `Environment “${environmentName.trim()}”`
            : 'Environment'
          : definition.source === 'collection'
            ? 'Collection'
            : 'Globals';
    previews[name] = {
      name,
      value,
      source: definition.source,
      secret: definition.secret,
      environmentName,
      defined: true,
      displayValue: definition.secret ? API_SECRET_MASK : value,
      scopeLabel,
    };
  }
  return previews;
}

export class ApiVariableScope {
  values: Record<string, string>;
  unresolved: Set<string>;
  secretNames: Set<string>;

  constructor(init?: {
    values?: Record<string, string>;
    unresolved?: Set<string>;
    secretNames?: Set<string>;
  }) {
    this.values = init?.values ?? {};
    this.unresolved = init?.unresolved ?? new Set();
    this.secretNames = init?.secretNames ?? new Set();
  }

  get hasUnresolved(): boolean {
    return this.unresolved.size > 0;
  }

  get warnings(): string[] {
    return [...this.unresolved]
      .sort()
      .map((name) => `Variable {{${name}}} is not defined; it was sent literally.`);
  }

  resolve(input: string): string {
    return this.resolveInternal(input, 0, new Set());
  }

  private resolveInternal(
    input: string,
    depth: number,
    visiting: Set<string>,
  ): string {
    if (!input.includes('{{')) return input;
    if (depth > API_VARIABLE_MAX_DEPTH) return input;
    return input.replace(
      API_VARIABLE_PATTERN,
      (match, escaped: string | undefined, rawName: string) => {
        const name = rawName.trim();
        if (escaped != null) return `{{${name}}}`;
        const value = this.values[name];
        if (value == null) {
          this.unresolved.add(name);
          return `{{${name}}}`;
        }
        if (!value.includes('{{')) return value;
        if (visiting.has(name)) {
          this.unresolved.add(name);
          return `{{${name}}}`;
        }
        const nextVisiting = new Set(visiting);
        nextVisiting.add(name);
        return this.resolveInternal(value, depth + 1, nextVisiting);
      },
    );
  }

  static collect(
    variables: KeyValue[],
    options?: {
      resolve?: (value: string) => string;
      onSecret?: (name: string, value: string) => void;
    },
  ): Record<string, string> {
    const values: Record<string, string> = {};
    for (const variable of variables) {
      if (!variable.enabled || !variable.key.trim()) continue;
      const key = variable.key.trim();
      const value = options?.resolve
        ? options.resolve(variable.value)
        : variable.value;
      values[key] = value;
      if (variable.secret) options?.onSecret?.(key, value);
    }
    return values;
  }
}

export interface VariableScopeBuildInputs extends VariableScopeInputs {
  runVariables?: Record<string, string>;
  runtimeVariables?: Record<string, string>;
  resolvedSecrets?: Record<string, string>;
  secretNames?: Set<string>;
}

/** Build the variable scope for one request from all four levels. */
export function apiBuildVariableScope(
  inputs: VariableScopeBuildInputs,
): ApiVariableScope {
  const scope = new ApiVariableScope({
    secretNames: new Set(inputs.secretNames ?? []),
  });
  const addVariables = (variables: KeyValue[] | undefined) => {
    for (const variable of variables ?? []) {
      if (!variable.enabled || !variable.key.trim()) continue;
      const key = variable.key.trim();
      if (variable.secret) {
        const secret = inputs.resolvedSecrets?.[key];
        if (secret == null || !secret) continue;
        scope.values[key] = secret;
        scope.secretNames.add(key);
      } else {
        scope.values[key] = variable.value;
      }
    }
  };
  const addKeyValues = (variables: KeyValue[] | undefined) => {
    for (const variable of variables ?? []) {
      if (!variable.enabled || !variable.key.trim()) continue;
      scope.values[variable.key.trim()] = variable.value;
    }
  };
  if (inputs.globals) addVariables(inputs.globals.variables);
  if (inputs.collection) addKeyValues(inputs.collection.variables);
  if (inputs.environment) addVariables(inputs.environment.variables);
  for (const [rawKey, value] of Object.entries(inputs.runVariables ?? {})) {
    const key = rawKey.trim();
    if (!key) continue;
    scope.values[key] = value;
  }
  addVariables(inputs.request.variables);
  for (const [rawKey, value] of Object.entries(inputs.runtimeVariables ?? {})) {
    const key = rawKey.trim();
    if (!key) continue;
    scope.values[key] = value;
  }
  return scope;
}

export interface SecretVariableRef {
  accountKey: string;
  variable: KeyValue;
}

export function apiSecretVariables(
  inputs: VariableScopeInputs,
): SecretVariableRef[] {
  const result: SecretVariableRef[] = [];
  const add = (variables: KeyValue[] | undefined) => {
    for (const variable of variables ?? []) {
      if (variable.secret && variable.enabled && variable.key.trim()) {
        result.push({ accountKey: variable.key.trim(), variable });
      }
    }
  };
  if (inputs.globals) add(inputs.globals.variables);
  if (inputs.environment) add(inputs.environment.variables);
  add(inputs.request.variables);
  return result;
}

export function apiEnvironmentSecretAccount(
  environmentId: string,
  key: string,
): string {
  return `api.environment.${environmentId}.${key}`;
}

export function apiGlobalsSecretAccount(key: string): string {
  return `api.globals.${key}`;
}

export function apiRequestSecretAccount(requestId: string, key: string): string {
  return `api.request.${requestId}.${key}`;
}

export function apiSessionSecretAccount(collectionId: string): string {
  return `api.session.${collectionId}`;
}

/** Resolve only the non-secret preview variables in a display string. */
export function resolvePreviewText(
  input: string,
  variables: Record<string, ApiVariablePreview>,
): string {
  if (!input.includes('{{')) return input;
  return input.replace(
    API_VARIABLE_PATTERN,
    (match, escaped: string | undefined, rawName: string) => {
      const name = rawName.trim();
      if (escaped != null) return `{{${name}}}`;
      const preview = variables[name];
      if (!preview || preview.secret) return match;
      return preview.displayValue;
    },
  );
}

export interface VariableToken {
  name: string;
  start: number;
  end: number;
}

/** Every `{{name}}` in `text`, leaving out escaped `\{{name}}`. */
export function variableTokens(text: string): VariableToken[] {
  if (!text.includes('{{')) return [];
  return [...text.matchAll(API_VARIABLE_PATTERN)]
    .filter((match) => match[1] == null && match[2].trim())
    .map((match) => ({
      name: match[2].trim(),
      start: match.index,
      end: match.index + match[0].length,
    }));
}

/** The row a name resolves to: the last enabled one, as when sending. */
function variableRowIndex(variables: KeyValue[], name: string): number {
  return variables.map((row) => row.enabled && row.key.trim() === name).lastIndexOf(true);
}

/** The value as stored, before any `{{name}}` inside it is resolved. */
export function storedVariableValue(variables: KeyValue[], name: string): string {
  return variables[variableRowIndex(variables, name)]?.value ?? '';
}

/** `variables` with `name` set to `value`, adding a row if there is none. */
export function withVariableValue<T extends KeyValue>(
  variables: T[],
  name: string,
  value: string,
  create: (name: string, value: string) => T,
): T[] {
  const index = variableRowIndex(variables, name);
  if (index < 0) return [...variables, create(name, value)];
  return variables.map((row, position) => (position === index ? { ...row, value } : row));
}
