/** Insomnia v4 export import. */
import {
  splitUrlQuery,
  type ApiItemModel,
  type CollectionModel,
  type KeyValue,
  type MultipartFieldModel,
  type RequestBodyModel,
  type RequestModel,
} from '../../api-model';
import {
  asList,
  asMap,
  asBool,
  asString,
  bodyGraphql,
  bodyJson,
  bodyMultipart,
  bodyNone,
  bodyRaw,
  emptyMultipartField,
  ensureHeader,
  fallbackRequestName,
  makeAuth,
  makeImportedCollection,
  makeImportedRequest,
} from './common';

export const DEFAULT_INSOMNIA_COLLECTION_NAME = 'Imported Insomnia collection';

export interface InsomniaImportResult {
  collection: CollectionModel;
  warnings: string[];
}

export function looksLikeInsomniaExport(source: string): boolean {
  const trimmed = source.trimStart();
  if (trimmed.startsWith('{')) return true;
  return trimmed.includes('"resources"') && trimmed.includes('"_type"');
}

const INSOMNIA_VARIABLE = /\{\{\s*_\s*\.\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}/g;
const PLAIN_VARIABLE = /\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}/g;
const LITERAL_TAG = /\{\{\s*'([^']*)'\s*\}\}/g;
const INSOMNIA_TAG = /\{%.*?%\}/gs;
const SECRET_NAME =
  /(pass(word)?|secret|token|api[_-]?key|private[_-]?key|auth|credential|session|cookie|bearer|access[_-]?key)/i;

export function looksLikeSecretName(name: string): boolean {
  return SECRET_NAME.test(name);
}

function translateTemplate(value: string, warnings: string[]): string {
  if (!value) return value;
  let text = value;
  if (INSOMNIA_TAG.test(text)) {
    warnings.push('Dropped an Insomnia template tag from a request field.');
    text = text.replace(INSOMNIA_TAG, '');
  }
  INSOMNIA_TAG.lastIndex = 0;
  text = text.replace(LITERAL_TAG, (_match, value: string) => value ?? '');
  text = text.replace(INSOMNIA_VARIABLE, (_match, name: string) => `{{${name}}}`);
  text = text.replace(PLAIN_VARIABLE, (_match, name: string) => `{{${name}}}`);
  return text;
}

function parseInsomniaBody(
  raw: unknown,
  headers: KeyValue[],
  warnings: string[],
): RequestBodyModel {
  const map = asMap(raw);
  if (Object.keys(map).length === 0) return bodyNone();
  const mime = asString(map['mimeType'] ?? map['mime']).trim().toLowerCase();
  const text = translateTemplate(asString(map['text']), warnings);
  const params = asList(map['params'])
    .map(asMap)
    .filter((param) => Object.keys(param).length > 0);
  if (!mime && !text.trim() && params.length === 0) return bodyNone();
  if (mime.includes('graphql')) {
    const variables = map['graphqlVariables'] ?? map['variables'];
    const variablesText =
      typeof variables === 'string'
        ? variables
        : variables == null
          ? ''
          : JSON.stringify(variables, null, 2);
    ensureHeader(headers, 'Content-Type', 'application/json');
    return bodyGraphql(text, variablesText);
  }
  if (mime.includes('x-www-form-urlencoded')) {
    const fields: string[] = [];
    for (const field of params) {
      if (asBool(field['disabled'], false)) continue;
      const key = asString(field['name'] ?? field['key']);
      if (!key) continue;
      fields.push(
        `${encodeURIComponent(key)}=${encodeURIComponent(asString(field['value']))}`,
      );
    }
    ensureHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded');
    return bodyRaw(fields.length ? fields.join('&') : text);
  }
  if (mime.includes('multipart/form-data')) {
    const fields: MultipartFieldModel[] = [];
    for (const field of params) {
      const key = asString(field['name'] ?? field['key']).trim();
      if (!key) continue;
      const type = asString(field['type'], 'text').trim().toLowerCase();
      const isFile = type === 'file';
      fields.push(
        emptyMultipartField({
          name: key,
          value: isFile ? '' : asString(field['value']),
          path: isFile
            ? asString(field['fileName'] ?? field['filename'] ?? field['value'])
            : '',
          filename: isFile ? asString(field['filename']) : '',
          contentType: asString(field['contentType']),
          isFile,
          enabled: !asBool(field['disabled'], false),
        }),
      );
    }
    return bodyMultipart(fields);
  }
  if (mime.includes('json')) {
    ensureHeader(headers, 'Content-Type', 'application/json');
    return bodyJson(text);
  }
  if (mime.includes('octet-stream') || mime.includes('pdf')) {
    warnings.push(
      'Skipped a binary file body: Insomnia stores only a local path and the file is not read during import.',
    );
    return bodyNone();
  }
  if (
    mime.startsWith('text/') ||
    mime.includes('xml') ||
    mime.includes('javascript') ||
    mime.includes('yaml')
  ) {
    ensureHeader(headers, 'Content-Type', mime);
    return bodyRaw(text);
  }
  if (!mime && text) return bodyRaw(text);
  if (!text && params.length === 0) return bodyNone();
  warnings.push(
    `Unsupported Insomnia body type "${mime || 'unknown'}"; kept as raw text.`,
  );
  if (mime) ensureHeader(headers, 'Content-Type', mime);
  return bodyRaw(text);
}

function parseInsomniaAuth(
  raw: unknown,
  warnings: string[],
): ReturnType<typeof makeAuth> {
  const map = asMap(raw);
  const text = (value: unknown) => translateTemplate(asString(value), warnings);
  if (Object.keys(map).length === 0) return makeAuth({ type: 'none' });
  if (asBool(map['disabled'], false)) return makeAuth({ type: 'none' });
  const type = asString(map['type']).trim().toLowerCase();
  switch (type) {
    case '':
    case 'none':
    case 'noauth':
      return makeAuth({ type: 'none' });
    case 'bearer': {
      const prefix = asString(map['prefix'], 'Bearer').trim();
      if (prefix && prefix.toLowerCase() !== 'bearer') {
        warnings.push(
          `Insomnia bearer auth prefix "${prefix}" is not supported; the token is stored as Bearer auth.`,
        );
      }
      return makeAuth({
        type: 'bearer',
        token: text(map['token'] ?? map['accessToken']),
      });
    }
    case 'basic':
      return makeAuth({
        type: 'basic',
        username: text(map['username']),
        password: text(map['password']),
      });
    case 'apikey': {
      const location = asString(map['in'] ?? map['addTo']).trim().toLowerCase();
      return makeAuth({
        type: 'apikey',
        apiKeyName: text(map['key'] ?? map['name']).trim(),
        apiKeyValue: text(map['value']),
        apiKeyInHeader: location !== 'query' && location !== 'querystring',
      });
    }
    case 'digest':
      return makeAuth({
        type: 'digest',
        username: text(map['username']),
        password: text(map['password']),
      });
    case 'oauth2':
    case 'oauth': {
      const rawGrant = asString(map['grantType'] ?? map['grant_type'])
        .trim()
        .toLowerCase()
        .replace(/_/g, '');
      if (rawGrant.includes('authorizationcode')) {
        warnings.push(
          'Insomnia OAuth 2 authorization-code flow is not supported; client details were imported as a client-credentials grant.',
        );
      }
      const tokenUrl = text(
        map['accessTokenUrl'] ?? map['tokenUrl'] ?? map['authorizationUrl'],
      );
      if (!tokenUrl) {
        warnings.push(
          'Insomnia OAuth 2 auth has no token URL; the request auth is unconfigured.',
        );
      }
      return makeAuth({
        type: 'oauth2',
        oauthTokenUrl: tokenUrl,
        oauthClientId: text(map['clientId']),
        oauthClientSecret: text(map['clientSecret']),
        oauthScope: text(map['scope']),
        oauthGrant:
          rawGrant === 'password'
            ? 'password'
            : rawGrant === 'refreshtoken'
              ? 'refreshToken'
              : 'clientCredentials',
        oauthRefreshToken: text(map['refreshToken']),
      });
    }
    default:
      warnings.push(
        `Unsupported Insomnia auth type "${type}"; the request was imported without auth.`,
      );
      return makeAuth({ type: 'none' });
  }
}

function parseInsomniaSettings(
  raw: unknown,
  warnings: string[],
): Partial<RequestModel['settings']> {
  const map = asMap(raw);
  const settings: Partial<RequestModel['settings']> = {};
  if (Object.keys(map).length === 0) return settings;
  if (typeof map['followRedirects'] === 'boolean') {
    settings.followRedirects = map['followRedirects'];
  }
  if (typeof map['maxRedirects'] === 'number') {
    settings.maxRedirects = Math.max(0, Math.min(50, Math.trunc(map['maxRedirects'])));
  }
  if (typeof map['timeout'] === 'number' && map['timeout'] > 0) {
    settings.timeoutMs = Math.max(1, Math.min(600000, Math.trunc(map['timeout'])));
  }
  if (typeof map['validateCertificate'] === 'boolean') {
    settings.verifyTls = map['validateCertificate'];
  }
  if (typeof map['disableCookies'] === 'boolean') {
    settings.cookies = !map['disableCookies'];
  }
  const version = asString(map['httpVersion'] ?? map['http_version'])
    .trim()
    .toLowerCase();
  if (version) {
    const mapped =
      ['http/1.1', 'http/1', 'h1', '1.1'].includes(version)
        ? 'h1'
        : ['http/2', 'http/2.0', 'h2', '2', '2.0'].includes(version)
          ? 'h2'
          : ['http/3', 'h3', '3'].includes(version)
            ? 'h3'
            : 'auto';
    settings.httpVersion = mapped;
    if (mapped === 'auto') {
      warnings.push(`Unsupported Insomnia HTTP version "${version}"; using auto.`);
    }
  }
  return settings;
}

function parseInsomniaRequest(
  resource: Record<string, any>,
  warnings: string[],
): RequestModel {
  const name = asString(resource['name']).trim();
  const method = asString(resource['method'], 'GET').trim().toUpperCase();
  const [base, inlineQuery] = splitUrlQuery(
    translateTemplate(asString(resource['url']), warnings),
  );
  if (!base.trim()) warnings.push('An Insomnia request has no URL.');
  const params: KeyValue[] = [...inlineQuery];
  for (const raw of asList(resource['parameters'])) {
    const row = asMap(raw);
    if (Object.keys(row).length === 0) continue;
    const key = asString(row['name'] ?? row['key']).trim();
    if (!key) continue;
    const param: KeyValue = {
      key,
      value: translateTemplate(asString(row['value']), warnings),
      enabled: !asBool(row['disabled'], false),
    };
    if (!params.some((existing) => existing.key === param.key && existing.value === param.value)) {
      params.push(param);
    }
  }
  const headers: KeyValue[] = [];
  for (const raw of asList(resource['headers'])) {
    const row = asMap(raw);
    if (Object.keys(row).length === 0) continue;
    const key = asString(row['name'] ?? row['key']).trim();
    if (!key) continue;
    headers.push({
      key,
      value: translateTemplate(asString(row['value']), warnings),
      enabled: !asBool(row['disabled'], false),
    });
  }
  const body = parseInsomniaBody(resource['body'], headers, warnings);
  const auth = parseInsomniaAuth(resource['authentication'], warnings);
  const settings = parseInsomniaSettings(resource['setting'], warnings);
  return makeImportedRequest({
    id: asString(resource['_id']).trim() || undefined,
    name: name || fallbackRequestName(base),
    method: method || 'GET',
    url: base,
    headers,
    params,
    body,
    auth,
    settings,
  });
}

interface ResourceNode {
  resource: Record<string, any>;
  index: number;
}

function childrenByParent(
  resources: Record<string, any>[],
  byId: Record<string, Record<string, any>>,
  workspaceId: string,
  warnings: string[],
): Record<string, ResourceNode[]> {
  const children: Record<string, ResourceNode[]> = {};
  resources.forEach((resource, index) => {
    const type = asString(resource['_type']).trim().toLowerCase();
    if (type !== 'request' && type !== 'request_group') return;
    const id = asString(resource['_id']).trim();
    if (id && id === workspaceId) return;
    let parentId = asString(resource['parentId']).trim();
    const parent = byId[parentId];
    const parentType = parent ? asString(parent['_type']).trim().toLowerCase() : '';
    if (!parent || (parentType !== 'workspace' && parentType !== 'request_group')) {
      if (parentId) {
        warnings.push(
          `Moved an Insomnia ${type === 'request' ? 'request' : 'request group'} with an unknown parent "${parentId}" to the collection root.`,
        );
      }
      parentId = workspaceId;
    } else if (parentType === 'workspace' && parentId !== workspaceId) {
      parentId = workspaceId;
    }
    (children[parentId] ??= []).push({ resource, index });
  });
  for (const list of Object.values(children)) {
    list.sort((a, b) => {
      const aSort = typeof a.resource['metaSortKey'] === 'number' ? a.resource['metaSortKey'] : Number(a.resource['metaSortKey']);
      const bSort = typeof b.resource['metaSortKey'] === 'number' ? b.resource['metaSortKey'] : Number(b.resource['metaSortKey']);
      const aValid = Number.isFinite(aSort);
      const bValid = Number.isFinite(bSort);
      if (aValid && bValid && aSort !== bSort) return aSort - bSort;
      if (aValid && !bValid) return -1;
      if (!aValid && bValid) return 1;
      return a.index - b.index;
    });
  }
  return children;
}

function buildTree(
  parentId: string,
  children: Record<string, ResourceNode[]>,
  warnings: string[],
  visiting: Set<string> = new Set(),
): ApiItemModel[] {
  const items: ApiItemModel[] = [];
  for (const node of children[parentId] ?? []) {
    const resource = node.resource;
    const type = asString(resource['_type']).trim().toLowerCase();
    const id = asString(resource['_id']).trim();
    const name = asString(resource['name']).trim();
    if (type === 'request_group') {
      if (id && visiting.has(id)) {
        warnings.push(`Skipped a cyclic Insomnia request group "${id}".`);
        continue;
      }
      if (id) visiting.add(id);
      items.push({
        kind: 'folder',
        scripts: { preRequest: '', postResponse: '' },
        id: id || `fld_${node.index}`,
        name: name || 'Untitled folder',
        items: buildTree(id, children, warnings, visiting),
        raw: { type: 'folder' },
      });
      if (id) visiting.delete(id);
      continue;
    }
    try {
      items.push(parseInsomniaRequest(resource, warnings));
    } catch (error) {
      warnings.push(
        `Skipped an unreadable Insomnia request${name ? ` "${name}"` : ''}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return items;
}

function parseEnvironmentVariables(
  environment: Record<string, any> | null,
  warnings: string[],
): KeyValue[] {
  if (!environment) return [];
  const data = asMap(environment['data']);
  const variables: KeyValue[] = [];
  for (const [rawKey, value] of Object.entries(data)) {
    const key = rawKey.trim();
    if (!key) continue;
    if (value && typeof value === 'object') {
      warnings.push(
        `Skipped Insomnia environment variable "${key}": nested values are not supported.`,
      );
      continue;
    }
    let text = value == null ? '' : String(value);
    if (looksLikeSecretName(key) && text) {
      warnings.push(
        `Omitted the value of secret-like environment variable "${key}"; enter it in the collection variables before sending.`,
      );
      text = '';
    }
    variables.push({
      key,
      value: translateTemplate(text, warnings),
      enabled: true,
    });
  }
  return variables;
}

export function importInsomniaExport(
  document: string,
  options?: { fallbackName?: string },
): InsomniaImportResult {
  const warnings: string[] = [];
  let decoded: unknown;
  try {
    decoded = JSON.parse(document);
  } catch (error) {
    throw new Error(
      `Insomnia export is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new Error('Insomnia export must be a JSON object.');
  }
  const root = asMap(decoded);
  const rawType = asString(root['_type']).trim().toLowerCase();
  if (rawType && rawType !== 'export') {
    throw new Error(
      `Document is not an Insomnia export (expected "_type": "export", found "${rawType}").`,
    );
  }
  const rawResources = root['resources'];
  if (!Array.isArray(rawResources)) {
    throw new Error('Document is not an Insomnia v4 export (missing resources list).');
  }
  const exportFormat = root['__export_format'];
  if (typeof exportFormat === 'number' && Math.trunc(exportFormat) !== 4) {
    warnings.push(
      `Insomnia export format ${Math.trunc(exportFormat)} was imported best-effort; format 4 is supported.`,
    );
  }
  const resources = rawResources
    .map(asMap)
    .filter((resource) => Object.keys(resource).length > 0);
  if (resources.length === 0) {
    throw new Error('The Insomnia export contains no resources to import.');
  }
  const handledTypes = new Set(['workspace', 'environment', 'request', 'request_group']);
  for (const resource of resources) {
    const type = asString(resource['_type']).trim().toLowerCase();
    if (!type || handledTypes.has(type)) continue;
    warnings.push(`Skipped unsupported Insomnia resource type "${type}".`);
  }
  const byId: Record<string, Record<string, any>> = {};
  for (const resource of resources) {
    const id = asString(resource['_id']).trim();
    if (id) byId[id] = resource;
  }
  const workspaces = resources.filter(
    (resource) => asString(resource['_type']).trim().toLowerCase() === 'workspace',
  );
  if (workspaces.length > 1) {
    warnings.push(
      `The export contains ${workspaces.length} workspaces; all requests were merged into one collection.`,
    );
  }
  const workspace = workspaces[0] ?? null;
  const workspaceId = asString(workspace?.['_id']).trim();
  const workspaceName = asString(workspace?.['name']).trim();
  const fallbackName =
    (options?.fallbackName ?? '').trim() || DEFAULT_INSOMNIA_COLLECTION_NAME;
  const environments = resources.filter(
    (resource) => asString(resource['_type']).trim().toLowerCase() === 'environment',
  );
  const baseEnvironments = environments.filter(
    (environment) => asString(environment['parentId']) === workspaceId,
  );
  const environment = baseEnvironments[0] ?? environments[0] ?? null;
  if (baseEnvironments.length > 1) {
    warnings.push(
      `The export contains ${baseEnvironments.length} base environments; only "${asString(baseEnvironments[0]['name']).trim()}" was imported.`,
    );
  } else if (baseEnvironments.length === 0 && environments.length > 0) {
    warnings.push(
      `No base environment was found; variables from "${asString(environments[0]['name']).trim()}" were imported instead.`,
    );
  }
  const variables = parseEnvironmentVariables(environment, warnings);
  const children = childrenByParent(resources, byId, workspaceId, warnings);
  const items = buildTree(workspaceId, children, warnings);
  const collection = makeImportedCollection(
    workspaceName || fallbackName,
    items,
    { variables, auth: makeAuth({ type: 'inherit' }) },
  );
  const count = (function countRequests(nodes: ApiItemModel[]): number {
    return nodes.reduce(
      (total, item) =>
        total + (item.kind === 'request' ? 1 : countRequests(item.items)),
      0,
    );
  })(items);
  if (count === 0) warnings.push('The Insomnia export contains no HTTP requests.');
  return { collection, warnings };
}
