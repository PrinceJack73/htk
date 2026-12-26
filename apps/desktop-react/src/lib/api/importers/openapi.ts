/** OpenAPI 3.0/3.1 JSON or YAML import. */
import { parse as parseYaml } from 'yaml';
import type {
  ApiAuthModel,
  ApiItemModel,
  CollectionModel,
  KeyValue,
  MultipartFieldModel,
  RequestModel,
} from '../../api-model';
import { newApiVariable, type ApiVariableModel } from '../environments';
import {
  HTTP_METHODS,
  ImportWarningLog,
  asList,
  asMap,
  asString,
  bodyBase64,
  bodyJson,
  bodyMultipart,
  bodyNone,
  bodyRaw,
  emptyMultipartField,
  ensureHeader,
  makeAuth,
  makeImportedCollection,
  makeImportedRequest,
} from './common';

export const OPENAPI_MAX_INPUT_BYTES = 2 * 1024 * 1024;
export const OPENAPI_MAX_OPERATIONS = 2000;
export const OPENAPI_MAX_WARNINGS = 200;

const MAX_REF_DEPTH = 32;
const MAX_SCHEMA_DEPTH = 64;
const MAX_BODY_PROPERTIES = 100;

export function looksLikeOpenApiDocument(source: string): boolean {
  const trimmed = source.trimStart();
  if (!trimmed) return false;
  if (trimmed.startsWith('{') || trimmed.startsWith('---')) return true;
  if (/^openapi\s*:/m.test(trimmed)) return true;
  return trimmed.includes('\n');
}

export function looksLikeOpenApiJson(source: string): boolean {
  return source.trimStart().startsWith('{');
}

export interface OpenApiImportResult {
  collection: CollectionModel;
  warnings: string[];
  variables: ApiVariableModel[];
  requestCount: number;
  folderCount: number;
}

function convertYamlValue(
  value: unknown,
  state: { budget: number; seen: Set<object> },
  depth = 0,
): unknown {
  if (--state.budget < 0) {
    throw new Error(
      'OpenAPI YAML expands to too many values (alias expansion limit).',
    );
  }
  if (depth > 64) {
    throw new Error(
      'OpenAPI YAML is nested too deeply or contains a recursive alias.',
    );
  }
  if (Array.isArray(value)) {
    if (state.seen.has(value)) {
      throw new Error('OpenAPI YAML contains a recursive alias.');
    }
    state.seen.add(value);
    const out = value.map((item) => convertYamlValue(item, state, depth + 1));
    state.seen.delete(value);
    return out;
  }
  if (value && typeof value === 'object') {
    if (state.seen.has(value)) {
      throw new Error('OpenAPI YAML contains a recursive alias.');
    }
    state.seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[String(key)] = convertYamlValue(entry, state, depth + 1);
    }
    state.seen.delete(value);
    return out;
  }
  if (
    value == null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  throw new Error(
    `OpenAPI YAML contains an unsupported value (${typeof value}).`,
  );
}

function decodeYamlDocument(document: string): Record<string, any> {
  let parsed: unknown;
  try {
    parsed = parseYaml(document);
  } catch (error) {
    throw new Error(
      `OpenAPI YAML is not valid: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (parsed == null) throw new Error('OpenAPI YAML document is empty.');
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('OpenAPI YAML must be a mapping at the top level.');
  }
  const converted = convertYamlValue(parsed, {
    budget: 500000,
    seen: new Set(),
  });
  return asMap(converted);
}

class RefResolver {
  private root: Record<string, any>;
  private warnings: ImportWarningLog;
  private docNodeBudget = 250000;

  constructor(root: Record<string, any>, warnings: ImportWarningLog) {
    this.root = root;
    this.warnings = warnings;
  }

  resolve(node: unknown, context: string): Record<string, any> | null {
    return this.resolveInternal(node, new Set(), 0, context);
  }

  private resolveInternal(
    node: unknown,
    seen: Set<string>,
    depth: number,
    context: string,
  ): Record<string, any> | null {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
    const map = { ...asMap(node) };
    const reference = map['$ref'];
    if (reference == null) return map;
    const siblings = { ...map };
    delete siblings['$ref'];
    if (typeof reference !== 'string' || !reference) {
      this.warnings.add(`${context}: invalid $ref; ignored.`);
      return Object.keys(siblings).length ? siblings : null;
    }
    if (!reference.startsWith('#/')) {
      this.warnings.add(
        `${context}: external $ref "${reference}" cannot be resolved offline; skipped.`,
      );
      return Object.keys(siblings).length ? siblings : null;
    }
    if (depth >= MAX_REF_DEPTH) {
      this.warnings.add(`${context}: $ref chain is too deep; stopped.`);
      return Object.keys(siblings).length ? siblings : null;
    }
    if (seen.has(reference)) {
      this.warnings.add(`${context}: cyclic $ref "${reference}"; stopped.`);
      return Object.keys(siblings).length ? siblings : null;
    }
    seen.add(reference);
    const target = this.lookup(reference);
    if (target == null) {
      this.warnings.add(`${context}: unresolved $ref "${reference}".`);
      return Object.keys(siblings).length ? siblings : null;
    }
    const resolved = this.resolveInternal(target, seen, depth + 1, context);
    if (!resolved) return Object.keys(siblings).length ? siblings : null;
    return { ...resolved, ...siblings };
  }

  resolveDeeply(
    node: unknown,
    depth = 0,
    visiting: Set<string> = new Set(),
  ): unknown {
    if (--this.docNodeBudget < 0) throw new Error('doc-limit');
    if (depth > 24) return node;
    if (Array.isArray(node)) {
      return node.map((item) => this.resolveDeeply(item, depth + 1, visiting));
    }
    if (node && typeof node === 'object') {
      const map = { ...(node as Record<string, unknown>) };
      const reference = map['$ref'];
      if (typeof reference === 'string' && reference.startsWith('#/')) {
        if (depth >= 20) return map;
        if (visiting.has(reference)) return map;
        visiting.add(reference);
        try {
          const target = this.lookup(reference);
          if (target == null) return map;
          const resolved = this.resolveDeeply(target, depth + 1, visiting);
          const siblings = { ...map };
          delete siblings['$ref'];
          const resolvedSiblings = this.resolveDeeply(siblings, depth + 1, visiting);
          if (resolved && typeof resolved === 'object' && !Array.isArray(resolved)) {
            return {
              ...(resolved as Record<string, unknown>),
              ...(resolvedSiblings && typeof resolvedSiblings === 'object'
                ? (resolvedSiblings as Record<string, unknown>)
                : {}),
            };
          }
          return resolved;
        } finally {
          visiting.delete(reference);
        }
      }
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(map)) {
        out[key] = this.resolveDeeply(value, depth + 1, visiting);
      }
      return out;
    }
    return node;
  }

  private lookup(reference: string): unknown {
    if (reference === '#') return this.root;
    if (!reference.startsWith('#/')) return null;
    let current: unknown = this.root;
    for (const rawPart of reference.slice(2).split('/')) {
      const part = rawPart.replace(/~1/g, '/').replace(/~0/g, '~');
      if (Array.isArray(current)) {
        const index = Number.parseInt(part, 10);
        if (!Number.isFinite(index) || index < 0 || index >= current.length) {
          return null;
        }
        current = current[index];
      } else if (current && typeof current === 'object') {
        if (!Object.prototype.hasOwnProperty.call(current, part)) return null;
        current = (current as Record<string, unknown>)[part];
      } else {
        return null;
      }
    }
    return current;
  }
}

interface ImportedParameter {
  name: string;
  location: 'path' | 'query' | 'header';
  required: boolean;
  value: string;
}

function booleanValue(value: unknown, fallback = false): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const lower = value.toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0') return false;
  }
  return fallback;
}

function stringValue(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function schemaValue(
  schema: Record<string, any>,
  resolver: RefResolver,
  context: string,
): string | null {
  const resolved = resolver.resolve(schema, `${context} schema`) ?? schema;
  const example = stringValue(resolved['example']);
  if (example != null) return example;
  for (const entry of asList(resolved['examples'])) {
    const value = stringValue(entry);
    if (value != null) return value;
  }
  for (const key of ['default', 'const']) {
    const value = stringValue(resolved[key]);
    if (value != null) return value;
  }
  for (const entry of asList(resolved['enum'])) {
    const value = stringValue(entry);
    if (value != null) return value;
  }
  return null;
}

function placeholderFor(
  schema: Record<string, any>,
  name: string,
  angleStrings: boolean,
): string {
  const rawType = schema['type'];
  let type = '';
  if (Array.isArray(rawType)) {
    type =
      rawType.find((entry): entry is string => typeof entry === 'string' && entry !== 'null') ??
      '';
  } else if (typeof rawType === 'string') {
    type = rawType;
  }
  switch (type) {
    case 'integer':
    case 'number':
      return '0';
    case 'boolean':
      return 'false';
    case 'array':
      return '[]';
    case 'object':
      return '{}';
    default:
      return angleStrings ? `<${name}>` : '';
  }
}

function exampleFromContainer(
  container: Record<string, any>,
  resolver: RefResolver,
  context: string,
): string | null {
  const example = stringValue(container['example']);
  if (example != null) return example;
  for (const entry of Object.values(asMap(container['examples']))) {
    const resolved = resolver.resolve(entry, `${context} example`) ?? entry;
    const value = stringValue(asMap(resolved)['value']);
    if (value != null) return value;
  }
  return null;
}

function parameterSchema(
  parameter: Record<string, any>,
  resolver: RefResolver,
  context: string,
): Record<string, any> {
  const direct = parameter['schema'];
  if (direct != null) return resolver.resolve(direct, `${context} schema`) ?? {};
  const content = asMap(parameter['content']);
  const first = Object.values(content)[0];
  if (!content || !first) return {};
  const media = resolver.resolve(first, `${context} content`) ?? {};
  return resolver.resolve(media['schema'], `${context} schema`) ?? {};
}

function parameterValue(
  parameter: Record<string, any>,
  schema: Record<string, any>,
  resolver: RefResolver,
  context: string,
): string | null {
  const direct = exampleFromContainer(parameter, resolver, context);
  if (direct != null) return direct;
  const content = asMap(parameter['content']);
  const first = Object.values(content)[0];
  if (first) {
    const media = resolver.resolve(first, `${context} content`) ?? {};
    const mediaExample = exampleFromContainer(media, resolver, context);
    if (mediaExample != null) return mediaExample;
  }
  return schemaValue(schema, resolver, context);
}

function parseParameters(
  raw: unknown,
  resolver: RefResolver,
  warnings: ImportWarningLog,
  context: string,
): ImportedParameter[] {
  const result: ImportedParameter[] = [];
  if (raw == null) return result;
  if (!Array.isArray(raw)) {
    warnings.add(`${context}: "parameters" was not a list; ignored.`);
    return result;
  }
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      warnings.add(`${context}: skipped a parameter that is not an object.`);
      continue;
    }
    const parameter = resolver.resolve(entry, `${context} parameter`);
    if (!parameter) continue;
    const name = asString(parameter['name']).trim();
    const location = asString(parameter['in']).toLowerCase();
    if (!name || !location) {
      warnings.add(`${context}: skipped a parameter without "name"/"in".`);
      continue;
    }
    if (location === 'cookie') {
      warnings.add(`${context}: cookie parameter "${name}" is not supported.`);
      continue;
    }
    if (location !== 'path' && location !== 'query' && location !== 'header') {
      warnings.add(
        `${context}: parameter "${name}" has unsupported location "${location}".`,
      );
      continue;
    }
    const required = location === 'path' || booleanValue(parameter['required']);
    const schema = parameterSchema(parameter, resolver, `${context} parameter "${name}"`);
    const value =
      parameterValue(parameter, schema, resolver, `${context} parameter "${name}"`) ??
      placeholderFor(schema, name, location === 'path');
    result.push({
      name,
      location: location as ImportedParameter['location'],
      required,
      value,
    });
  }
  return result;
}

function mediaType(raw: string): string {
  return raw.split(';')[0].trim().toLowerCase();
}

function isJsonMedia(type: string): boolean {
  return type === 'application/json' || type.endsWith('+json') || type.includes('/json');
}

function isTextualMedia(type: string): boolean {
  return (
    type.startsWith('text/') ||
    type.includes('xml') ||
    type.includes('javascript') ||
    type.includes('yaml') ||
    type.includes('html') ||
    type.includes('csv')
  );
}

function pickMediaKey(content: Record<string, any>): string | null {
  const keys = Object.keys(content);
  if (!keys.length) return null;
  for (const key of keys) if (mediaType(key) === 'application/json') return key;
  for (const key of keys) if (mediaType(key).endsWith('+json')) return key;
  for (const key of keys) if (mediaType(key).includes('json')) return key;
  for (const key of keys) {
    if (mediaType(key) === 'application/x-www-form-urlencoded') return key;
  }
  for (const key of keys) if (mediaType(key).startsWith('multipart/form-data')) return key;
  return keys[0];
}

function firstExampleValue(
  raw: unknown,
  resolver: RefResolver,
  context: string,
): unknown {
  if (Array.isArray(raw)) {
    return raw.find((entry) => entry != null) ?? null;
  }
  for (const entry of Object.values(asMap(raw))) {
    const resolved = resolver.resolve(entry, context) ?? entry;
    const map = asMap(resolved);
    if (Object.prototype.hasOwnProperty.call(map, 'value')) return map['value'];
  }
  return null;
}

function jsonExample(
  media: Record<string, any>,
  schema: Record<string, any>,
  resolver: RefResolver,
  context: string,
): unknown {
  const direct = media['example'];
  if (direct != null) {
    if (typeof direct === 'string') {
      const trimmed = direct.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          return JSON.parse(trimmed);
        } catch {
          return direct;
        }
      }
    }
    return direct;
  }
  const mediaExample = firstExampleValue(media['examples'], resolver, `${context} example`);
  if (mediaExample != null) return mediaExample;
  if (schema['example'] != null) return schema['example'];
  const schemaExamples = asList(schema['examples']);
  if (schemaExamples.length) return schemaExamples[0];
  if (schema['default'] != null) return schema['default'];
  return null;
}

function mediaExample(
  media: Record<string, any>,
  schema: Record<string, any>,
  resolver: RefResolver,
  context: string,
): unknown {
  if (media['example'] != null) return media['example'];
  const example = firstExampleValue(media['examples'], resolver, `${context} example`);
  if (example != null) return example;
  if (schema['example'] != null) return schema['example'];
  const examples = asList(schema['examples']);
  if (examples.length) return examples[0];
  if (schema['default'] != null) return schema['default'];
  return null;
}

function schemaProperties(
  schema: Record<string, any>,
  resolver: RefResolver,
  warnings: ImportWarningLog,
  context: string,
): Record<string, Record<string, any>> {
  const properties: Record<string, Record<string, any>> = {};
  const queue: Record<string, any>[] = [schema];
  const seenRefs = new Set<string>();
  let steps = 0;
  while (queue.length) {
    if (++steps > MAX_SCHEMA_DEPTH) {
      warnings.add(`${context}: schema nesting is too deep; fields were skipped.`);
      break;
    }
    const current = queue.shift()!;
    const ref = current['$ref'];
    if (typeof ref === 'string' && !seenRefs.has(ref)) seenRefs.add(ref);
    else if (typeof ref === 'string') {
      warnings.add(`${context}: cyclic schema $ref "${ref}"; stopped.`);
      continue;
    }
    const resolved = resolver.resolve(current, context);
    if (!resolved) continue;
    for (const [key, value] of Object.entries(asMap(resolved['properties']))) {
      if (Object.keys(properties).length >= MAX_BODY_PROPERTIES) {
        warnings.add(
          `${context}: only the first ${MAX_BODY_PROPERTIES} properties were imported.`,
        );
        return properties;
      }
      if (key in properties) continue;
      properties[key] =
        resolver.resolve(value, `${context}.${key}`) ?? asMap(value);
    }
    for (const part of asList(resolved['allOf'])) {
      const map = asMap(part);
      if (Object.keys(map).length) queue.push(map);
    }
    for (const key of ['oneOf', 'anyOf']) {
      const variants = asList(resolved[key]);
      const first = asMap(variants[0]);
      if (Object.keys(first).length) queue.push(first);
    }
  }
  return properties;
}

function encodeFormComponent(value: string): string {
  if (!value.includes('{{')) return encodeURIComponent(value);
  return encodeURIComponent(value)
    .replace(/%7B%7B/g, '{{')
    .replace(/%7D%7D/g, '}}');
}

function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function looksLikeBase64(value: string): boolean {
  if (!value || value.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  try {
    atob(value);
    return true;
  } catch {
    return false;
  }
}

function requestBodyFor(
  raw: unknown,
  resolver: RefResolver,
  warnings: ImportWarningLog,
  label: string,
  headers: KeyValue[],
): RequestModel['body'] {
  if (raw == null) return bodyNone();
  const requestBody = resolver.resolve(raw, `${label} request body`);
  if (!requestBody) {
    warnings.add(`${label}: request body could not be resolved; skipped.`);
    return bodyNone();
  }
  const content = asMap(requestBody['content']);
  const mediaKey = pickMediaKey(content);
  if (mediaKey == null) {
    warnings.add(`${label}: request body has no content; skipped.`);
    return bodyNone();
  }
  const media = resolver.resolve(content[mediaKey], `${label} ${mediaKey}`) ?? {};
  const type = mediaType(mediaKey);
  const schema = resolver.resolve(media['schema'], `${label} ${type} schema`) ?? {};
  ensureHeader(headers, 'Content-Type', type);

  if (isJsonMedia(type)) {
    const example = jsonExample(media, schema, resolver, `${label} ${type}`);
    return bodyJson(example == null ? '{}' : prettyJson(example));
  }
  if (type === 'application/x-www-form-urlencoded') {
    const fields = schemaProperties(schema, resolver, warnings, `${label} ${type}`);
    if (Object.keys(fields).length === 0) {
      warnings.add(`${label}: form body has no schema properties.`);
    }
    const text = Object.entries(fields)
      .map(
        ([key, fieldSchema]) =>
          `${encodeFormComponent(key)}=${encodeFormComponent(
            schemaValue(fieldSchema, resolver, key) ??
              placeholderFor(fieldSchema, key, false),
          )}`,
      )
      .join('&');
    return bodyRaw(text);
  }
  if (type.startsWith('multipart/form-data')) {
    const fields = schemaProperties(schema, resolver, warnings, `${label} ${type}`);
    if (Object.keys(fields).length === 0) {
      warnings.add(`${label}: multipart body has no schema properties.`);
    }
    const multipart: MultipartFieldModel[] = Object.entries(fields).map(
      ([key, fieldSchema]) =>
        emptyMultipartField({
          name: key,
          value:
            schemaValue(fieldSchema, resolver, key) ??
            placeholderFor(fieldSchema, key, true),
        }),
    );
    return bodyMultipart(multipart);
  }
  const example = mediaExample(media, schema, resolver, `${label} ${type}`);
  if (isTextualMedia(type)) {
    const text =
      example == null ? '' : stringValue(example) ?? prettyJson(example);
    warnings.add(
      `${label}: media type "${type}" was imported as a raw text body.`,
    );
    return bodyRaw(text);
  }
  const encoded = typeof example === 'string' ? example.trim() : '';
  const base64Text = looksLikeBase64(encoded) ? encoded : '';
  warnings.add(
    `${label}: binary media type "${type}" was imported as a base64 body; add the payload before sending.`,
  );
  return bodyBase64(base64Text);
}

function authForScheme(
  scheme: Record<string, any>,
  name: string,
  warnings: ImportWarningLog,
  context: string,
): ApiAuthModel | null {
  const type = asString(scheme['type']).toLowerCase();
  switch (type) {
    case 'http': {
      const httpScheme = asString(scheme['scheme']).toLowerCase();
      if (httpScheme === 'basic') return makeAuth({ type: 'basic' });
      if (httpScheme === 'bearer') return makeAuth({ type: 'bearer' });
      warnings.add(
        `${context}: HTTP auth scheme "${httpScheme}" is not supported; skipped.`,
      );
      return null;
    }
    case 'apikey': {
      const keyName = asString(scheme['name']).trim();
      const location = asString(scheme['in']).toLowerCase();
      if (!keyName) {
        warnings.add(`${context}: API-key scheme "${name}" has no name; skipped.`);
        return null;
      }
      if (location === 'header') {
        return makeAuth({ type: 'apikey', apiKeyName: keyName, apiKeyInHeader: true });
      }
      if (location === 'query') {
        return makeAuth({ type: 'apikey', apiKeyName: keyName, apiKeyInHeader: false });
      }
      warnings.add(
        `${context}: API-key scheme "${name}" uses unsupported location "${location}"; skipped.`,
      );
      return null;
    }
    case 'oauth2':
      warnings.add(
        `${context}: OAuth 2.0 scheme "${name}" was imported as a Bearer auth placeholder; set a token or configure OAuth 2.0.`,
      );
      return makeAuth({ type: 'bearer' });
    case 'openidconnect':
      warnings.add(
        `${context}: OpenID Connect scheme "${name}" is not supported; skipped.`,
      );
      return null;
    case 'mutualtls':
      warnings.add(`${context}: mutual TLS is not supported; skipped.`);
      return null;
    default:
      warnings.add(
        `${context}: security scheme "${name}" has unsupported type "${type}".`,
      );
      return null;
  }
}

function securityAuth(
  raw: unknown,
  schemes: Record<string, any>,
  resolver: RefResolver,
  warnings: ImportWarningLog,
  context: string,
): ApiAuthModel | null {
  if (raw == null) return null;
  if (!Array.isArray(raw)) {
    warnings.add(`${context}: "security" was not a list; ignored.`);
    return null;
  }
  if (raw.length === 0) return makeAuth({ type: 'none' });
  let sawRequirement = false;
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      warnings.add(`${context}: ignored a malformed security requirement.`);
      continue;
    }
    const requirement = asMap(entry);
    if (Object.keys(requirement).length === 0) return makeAuth({ type: 'none' });
    sawRequirement = true;
    const names = Object.keys(requirement);
    for (const schemeName of names) {
      const schemeRaw = schemes[schemeName];
      if (schemeRaw == null) {
        warnings.add(`${context}: unknown security scheme "${schemeName}".`);
        continue;
      }
      const scheme = resolver.resolve(
        schemeRaw,
        `${context} security scheme "${schemeName}"`,
      );
      if (!scheme) continue;
      const auth = authForScheme(scheme, schemeName, warnings, context);
      if (!auth) continue;
      if (names.length > 1) {
        warnings.add(
          `${context}: multiple security schemes; only "${schemeName}" was applied.`,
        );
      }
      return auth;
    }
  }
  if (sawRequirement) {
    warnings.add(`${context}: no supported security scheme; auth left unchanged.`);
  }
  return null;
}

interface ImportedServer {
  baseUrl: string;
  variables: ApiVariableModel[];
}

function importServer(raw: unknown, warnings: ImportWarningLog): ImportedServer {
  const fallback = (): ImportedServer => ({
    baseUrl: 'http://localhost',
    variables: [newApiVariable({ key: 'baseUrl', value: 'http://localhost' })],
  });
  if (raw == null) return fallback();
  if (!Array.isArray(raw)) {
    warnings.add('"servers" was not a list; using http://localhost.');
    return fallback();
  }
  if (raw.length === 0) return fallback();
  const server = asMap(raw[0]);
  let url = asString(server['url']).trim();
  if (!url) {
    warnings.add('The first server has no URL; using http://localhost.');
    return fallback();
  }
  const declared = asMap(server['variables']);
  const variables: Record<string, ApiVariableModel> = {};
  const addVariable = (name: string, value: string) => {
    const key = name.trim();
    if (!key || variables[key]) return;
    variables[key] = newApiVariable({ key, value });
  };
  url = url.replace(/\{([^{}]+)\}/g, (match, variable: string) => {
    const spec = asMap(declared[variable]);
    const defaultValue = asString(spec['default']);
    if (!defaultValue) {
      warnings.add(
        `Server variable "${variable}" has no default; left as {${variable}}.`,
      );
      return match;
    }
    addVariable(variable, defaultValue);
    return defaultValue;
  });
  for (const [rawKey, rawSpec] of Object.entries(declared)) {
    const variable = rawKey.trim();
    if (!variable) continue;
    const defaultValue = asString(asMap(rawSpec)['default']);
    if (defaultValue) addVariable(variable, defaultValue);
  }
  if (!url.includes('://')) {
    url = url.startsWith('/') ? `http://localhost${url}` : `http://localhost/${url}`;
    warnings.add('Server URL is relative; used http://localhost.');
  }
  url = url.replace(/\/+$/, '');
  const ordered: ApiVariableModel[] = [
    newApiVariable({ key: 'baseUrl', value: url }),
    ...Object.values(variables).filter((variable) => variable.key !== 'baseUrl'),
  ];
  return { baseUrl: url, variables: ordered };
}

function operationDocumentation(
  operation: Record<string, any>,
  pathItem: Record<string, any>,
  root: Record<string, any>,
  resolver: RefResolver,
): Record<string, any> {
  const shallow = () => ({ ...operation });
  try {
    const raw = resolver.resolveDeeply(operation);
    const docs = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? { ...(raw as Record<string, any>) }
      : {};
    const merged: Record<string, any>[] = [];
    const parameterKey = (parameter: Record<string, any>) => {
      const location = asString(parameter['in']).toLowerCase();
      const name = asString(parameter['name']);
      return `${location}:${location === 'header' ? name.toLowerCase() : name}`;
    };
    const addParameters = (rawList: unknown) => {
      for (const item of asList(rawList)) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const resolved =
          typeof (item as Record<string, any>)['$ref'] === 'string'
            ? resolver.resolveDeeply(item)
            : item;
        if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) continue;
        const parameter = { ...(resolved as Record<string, any>) };
        const key = parameterKey(parameter);
        if (key === ':') {
          merged.push(parameter);
          continue;
        }
        const index = merged.findIndex((existing) => parameterKey(existing) === key);
        if (index >= 0) merged[index] = parameter;
        else merged.push(parameter);
      }
    };
    addParameters(pathItem['parameters']);
    addParameters(docs['parameters']);
    if (merged.length) docs['parameters'] = merged;
    else delete docs['parameters'];
    if (!Object.prototype.hasOwnProperty.call(docs, 'security') && root['security'] != null) {
      const security = resolver.resolveDeeply(root['security']);
      if (security != null) docs['security'] = security;
    }
    if (!Object.prototype.hasOwnProperty.call(docs, 'servers')) {
      const servers = pathItem['servers'] ?? root['servers'];
      if (servers != null) {
        const resolved = resolver.resolveDeeply(servers);
        if (resolved != null) docs['servers'] = resolved;
      }
    }
    return docs;
  } catch {
    return shallow();
  }
}

function requestFor(input: {
  path: string;
  method: string;
  operation: Record<string, any>;
  pathParameters: ImportedParameter[];
  schemes: Record<string, any>;
  resolver: RefResolver;
  warnings: ImportWarningLog;
  label: string;
}): RequestModel {
  const { path, method, operation, pathParameters, schemes, resolver, warnings, label } =
    input;
  const parameters: Record<string, ImportedParameter> = {};
  const mergeKey = (parameter: ImportedParameter) =>
    `${parameter.location}:${parameter.location === 'header' ? parameter.name.toLowerCase() : parameter.name}`;
  for (const parameter of [
    ...pathParameters,
    ...parseParameters(operation['parameters'], resolver, warnings, label),
  ]) {
    parameters[mergeKey(parameter)] = parameter;
  }
  const declaredPath = new Set(
    Object.values(parameters)
      .filter((parameter) => parameter.location === 'path')
      .map((parameter) => parameter.name),
  );
  for (const match of path.matchAll(/\{([^{}]+)\}/g)) {
    const name = match[1].trim();
    if (!name || declaredPath.has(name)) continue;
    parameters[`path:${name}`] = {
      name,
      location: 'path',
      required: true,
      value: `<${name}>`,
    };
    warnings.add(
      `${label}: path template variable "${name}" has no parameter definition; added a placeholder.`,
    );
  }
  let importedPath = path;
  for (const parameter of Object.values(parameters)) {
    if (parameter.location !== 'path') continue;
    importedPath = importedPath.split(`{${parameter.name}}`).join(`{{${parameter.name}}}`);
  }
  const headers: KeyValue[] = Object.values(parameters)
    .filter((parameter) => parameter.location === 'header')
    .map((parameter) => ({
      key: parameter.name,
      value: parameter.value,
      enabled: parameter.required,
    }));
  const body = requestBodyFor(
    operation['requestBody'],
    resolver,
    warnings,
    label,
    headers,
  );
  const auth = securityAuth(
    operation['security'],
    schemes,
    resolver,
    warnings,
    label,
  );
  const summary = asString(operation['summary']).trim();
  const operationId = asString(operation['operationId']).trim();
  const name = summary || operationId || `${method.toUpperCase()} ${path}`;
  if (operation['servers'] != null) {
    warnings.add(`${label}: operation-level servers are ignored; baseUrl is used.`);
  }
  return makeImportedRequest({
    name,
    method: method.toUpperCase(),
    url: `{{baseUrl}}${importedPath.startsWith('/') ? '' : '/'}${importedPath}`,
    headers,
    params: Object.values(parameters)
      .filter((parameter) => parameter.location === 'query')
      .map((parameter) => ({
        key: parameter.name,
        value: parameter.value,
        enabled: parameter.required,
      })),
    variables: Object.values(parameters)
      .filter((parameter) => parameter.location === 'path')
      .map((parameter) => ({ key: parameter.name, value: parameter.value, enabled: true })),
    body,
    auth: auth ?? makeAuth({ type: 'inherit' }),
  });
}

export function importOpenApi(
  document: string,
  options?: {
    name?: string;
    maxOperations?: number;
    maxInputBytes?: number;
  },
): OpenApiImportResult {
  const maxInputBytes = options?.maxInputBytes ?? OPENAPI_MAX_INPUT_BYTES;
  const maxOperations = options?.maxOperations ?? OPENAPI_MAX_OPERATIONS;
  const byteLength = new TextEncoder().encode(document).length;
  if (byteLength > maxInputBytes) {
    throw new Error(
      `OpenAPI document is ${byteLength} bytes; the import limit is ${maxInputBytes} bytes.`,
    );
  }
  const trimmed = document.trim();
  if (!trimmed) {
    throw new Error(
      'OpenAPI document is empty. Paste an OpenAPI 3 JSON or YAML document or enter a path to one.',
    );
  }
  let root: Record<string, any>;
  if (trimmed.startsWith('{')) {
    let decoded: unknown;
    try {
      decoded = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(
        `OpenAPI document is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      throw new Error('OpenAPI document must be a JSON object.');
    }
    root = asMap(decoded);
  } else if (
    trimmed.startsWith('---') ||
    /^openapi\s*:/m.test(trimmed) ||
    trimmed.includes('\n')
  ) {
    root = decodeYamlDocument(trimmed);
  } else {
    throw new Error('OpenAPI document must be a JSON object.');
  }
  const version = asString(root['openapi']).trim();
  if (!version) {
    if (root['swagger'] != null) {
      throw new Error(
        'Swagger 2.0 documents are not supported; use OpenAPI 3.0 or 3.1.',
      );
    }
    throw new Error('Not an OpenAPI 3 document: the "openapi" field is missing.');
  }
  if (!version.startsWith('3.')) {
    throw new Error(
      `Unsupported OpenAPI version "${version}"; OpenAPI 3.0 or 3.1 is required.`,
    );
  }
  const warnings = new ImportWarningLog(OPENAPI_MAX_WARNINGS);
  const resolver = new RefResolver(root, warnings);
  const info = asMap(root['info']);
  const title = asString(info['title']).trim();
  const documentName = title || 'Imported OpenAPI collection';
  const requestedName = (options?.name ?? '').trim();
  const server = importServer(root['servers'], warnings);
  const components = asMap(root['components']);
  const schemes = asMap(components['securitySchemes']);
  const collectionAuth =
    securityAuth(root['security'], schemes, resolver, warnings, 'Collection security') ??
    makeAuth({ type: 'session' });
  const collection = makeImportedCollection(
    requestedName || documentName,
    [],
    {
      variables: [{ key: 'baseUrl', value: server.baseUrl, enabled: true }],
      auth: collectionAuth,
    },
  );

  const tagOrder: string[] = [];
  for (const entry of asList(root['tags'])) {
    const tag = typeof entry === 'string' ? entry.trim() : asString(asMap(entry)['name']);
    if (tag && !tagOrder.includes(tag)) tagOrder.push(tag);
  }
  const folders: Record<string, { id: string; name: string; items: ApiItemModel[] }> = {};
  const folderFor = (tag: string) => {
    if (!folders[tag]) {
      if (!tagOrder.includes(tag)) tagOrder.push(tag);
      folders[tag] = {
        id: `fld_${tagOrder.indexOf(tag)}`,
        name: tag,
        items: [],
      };
    }
    return folders[tag];
  };

  const rootItems: ApiItemModel[] = [];
  const paths = asMap(root['paths']);
  let operationCount = 0;
  let skippedForCap = 0;
  for (const [path, rawPathItem] of Object.entries(paths)) {
    if (path.startsWith('x-')) continue;
    if (!rawPathItem || typeof rawPathItem !== 'object' || Array.isArray(rawPathItem)) {
      warnings.add(`Skipped path "${path}": the path item is not an object.`);
      continue;
    }
    const pathItem = resolver.resolve(rawPathItem, `Path "${path}"`);
    if (!pathItem) continue;
    const pathParameters = parseParameters(
      pathItem['parameters'],
      resolver,
      warnings,
      `Path "${path}"`,
    );
    for (const [rawMethod, rawOperation] of Object.entries(pathItem)) {
      const method = rawMethod.toLowerCase();
      if (!HTTP_METHODS.has(method)) continue;
      operationCount++;
      const label = `${method.toUpperCase()} ${path}`;
      if (operationCount > maxOperations) {
        skippedForCap++;
        continue;
      }
      try {
        const operation = resolver.resolve(rawOperation, label);
        if (!operation) {
          warnings.add(`Skipped ${label}: the operation is not an object.`);
          continue;
        }
        const request = requestFor({
          path,
          method,
          operation,
          pathParameters,
          schemes,
          resolver,
          warnings,
          label,
        });
        request.documentation = operationDocumentation(
          operation,
          pathItem,
          root,
          resolver,
        );
        const tags = asList(operation['tags'])
          .map((tag) => (typeof tag === 'string' ? tag.trim() : ''))
          .filter(Boolean);
        if (tags.length === 0) {
          rootItems.push(request);
        } else {
          folderFor(tags[0]).items.push(request);
        }
      } catch (error) {
        warnings.add(
          `Skipped ${label}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  if (skippedForCap > 0) {
    warnings.add(
      `Imported only the first ${maxOperations} operations; ${skippedForCap} more were skipped.`,
    );
  }
  if (Object.keys(paths).length === 0) {
    warnings.add('The document has no paths; the collection is empty.');
  }
  if (root['webhooks'] != null) {
    warnings.add('OpenAPI webhooks are not imported.');
  }
  for (const tag of tagOrder) {
    const folder = folders[tag];
    if (folder && folder.items.length) {
      collection.items.push({
        kind: 'folder',
        scripts: { preRequest: '', postResponse: '' },
        id: folder.id,
        name: folder.name,
        items: folder.items,
        raw: { type: 'folder' },
      });
    }
  }
  collection.items.push(...rootItems);

  let requestCount = 0;
  let folderCount = 0;
  const walk = (items: ApiItemModel[]) => {
    for (const item of items) {
      if (item.kind === 'folder') {
        folderCount++;
        walk(item.items);
      } else requestCount++;
    }
  };
  walk(collection.items);

  return {
    collection,
    warnings: warnings.finish(),
    variables: server.variables,
    requestCount,
    folderCount,
  };
}
