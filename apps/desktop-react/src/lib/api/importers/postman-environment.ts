import {
  newApiVariable,
  type ApiEnvironmentModel,
  type ApiGlobalsModel,
} from '../environments';

export function importPostmanEnvironment(
  document: string,
  fallbackName = 'Imported environment',
): { environment: ApiEnvironmentModel; warnings: string[] } {
  const warnings: string[] = [];
  let decoded: unknown;
  try {
    decoded = JSON.parse(document);
  } catch (error) {
    throw new Error(
      `Postman environment is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const map = (value: unknown): Record<string, any> =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, any>)
      : {};
  let root: Record<string, any> = {};
  let rawValues: unknown[];
  if (Array.isArray(decoded)) {
    rawValues = decoded;
  } else if (decoded && typeof decoded === 'object') {
    root = map(decoded);
    const values = root['values'] ?? root['variable'];
    if (!Array.isArray(values)) {
      throw new Error('Postman environment must contain a "values" array.');
    }
    rawValues = values;
  } else {
    throw new Error('Postman environment must be a JSON object.');
  }
  const rawName = root['name'] ?? root['_postman_name'];
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  const variables = [];
  for (const raw of rawValues) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      warnings.push('Skipped a non-object environment value.');
      continue;
    }
    const row = map(raw);
    const key = String(row['key'] ?? row['name'] ?? '').trim();
    if (!key) {
      warnings.push('Skipped an environment value without a key.');
      continue;
    }
    const type = String(row['type'] ?? '').toLowerCase();
    const secret = type === 'secret' || row['secret'] === true;
    variables.push(
      newApiVariable({
        key,
        value: String(row['value'] ?? ''),
        secret,
        enabled: typeof row['enabled'] === 'boolean' ? row['enabled'] : true,
      }),
    );
  }
  return {
    environment: {
      id:
        typeof root['id'] === 'string' && root['id']
          ? root['id']
          : newApiVariable().id.replace(/^var_/, 'env_'),
      name: name || fallbackName,
      variables,
    },
    warnings,
  };
}

export function exportPostmanEnvironment(environment: ApiEnvironmentModel) {
  return {
    id: environment.id,
    name: environment.name,
    values: environment.variables.map((variable) => ({
      key: variable.key,
      value: variable.secret ? '' : variable.value,
      type: variable.secret ? 'secret' : 'default',
      enabled: variable.enabled,
    })),
    _postman_variable_scope: 'environment',
    _postman_exported_using: 'HTK',
  };
}

export function encodePostmanEnvironment(environment: ApiEnvironmentModel): string {
  return JSON.stringify(exportPostmanEnvironment(environment), null, 2);
}

export function exportPostmanGlobals(globals: ApiGlobalsModel) {
  return {
    name: 'Globals',
    values: globals.variables.map((variable) => ({
      key: variable.key,
      value: variable.secret ? '' : variable.value,
      type: variable.secret ? 'secret' : 'default',
      enabled: variable.enabled,
    })),
    _postman_variable_scope: 'globals',
    _postman_exported_using: 'HTK',
  };
}
