/** Lightweight OpenAPI 3 contract checks for captured requests. */
import { parse as parseYaml } from 'yaml';

export type ContractSeverity = 'info' | 'warning' | 'error';

export interface ContractFinding {
  title: string;
  detail: string;
  severity: ContractSeverity;
}

export interface ContractRequest {
  method: string;
  url: string;
  status: number;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  requestBody?: string | null;
  responseBody?: string | null;
}

export interface ContractValidation {
  specTitle: string;
  operation: string | null;
  findings: ContractFinding[];
  matched: boolean;
  clean: boolean;
}

const asMap = (value: unknown): Record<string, any> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {};
const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const asText = (value: unknown): string => (value == null ? '' : String(value));

export class OpenApiContract {
  private root: Record<string, any>;
  title: string;
  version: string;

  private constructor(root: Record<string, any>, title: string, version: string) {
    this.root = root;
    this.title = title;
    this.version = version;
  }

  static parse(document: string): OpenApiContract {
    const trimmed = document.trim();
    if (!trimmed) throw new Error('OpenAPI document is empty.');
    let decoded: unknown;
    if (trimmed.startsWith('{')) {
      try {
        decoded = JSON.parse(trimmed);
      } catch (error) {
        throw new Error(
          `OpenAPI document is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else {
      try {
        decoded = parseYaml(trimmed);
      } catch (error) {
        throw new Error(
          `OpenAPI document is not valid YAML: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const root = asMap(decoded);
    const version = asText(root['openapi']).trim();
    if (!version || !version.startsWith('3.')) {
      throw new Error(
        'Not an OpenAPI 3 document (missing or unsupported "openapi" field).',
      );
    }
    const info = asMap(root['info']);
    const title = asText(info['title']).trim();
    return new OpenApiContract(root, title || 'OpenAPI document', version);
  }

  private resolve(node: Record<string, any>): Record<string, any> {
    let current = node;
    for (let depth = 0; depth < 32; depth++) {
      const ref = asText(current['$ref']);
      if (!ref.startsWith('#/')) return current;
      let target: unknown = this.root;
      for (const rawPart of ref.slice(2).split('/')) {
        const part = rawPart.replace(/~1/g, '/').replace(/~0/g, '~');
        if (!target || typeof target !== 'object') return {};
        target = (target as Record<string, any>)[part];
      }
      current = asMap(target);
      if (Object.keys(current).length === 0) return current;
    }
    return current;
  }

  private pathMatches(template: string, path: string): boolean {
    if (template === path) return true;
    const pattern = template
      .split('/')
      .map((segment) =>
        segment.startsWith('{') && segment.endsWith('}')
          ? '[^/]+'
          : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      )
      .join('/');
    try {
      return new RegExp(`^${pattern}$`).test(path);
    } catch {
      return false;
    }
  }

  validate(request: ContractRequest): ContractValidation {
    const findings: ContractFinding[] = [];
    const fail = (title: string, detail: string, severity: ContractSeverity): ContractValidation => ({
      specTitle: this.title,
      operation: null,
      findings: [{ title, detail, severity }],
      matched: false,
      clean: false,
    });
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return fail('Invalid request URL', 'The captured URL could not be parsed.', 'error');
    }
    const paths = asMap(this.root['paths']);
    const candidates = [url.pathname];
    for (const server of asList(this.root['servers'])) {
      const serverUrl = asText(asMap(server)['url']);
      try {
        const serverPath = new URL(serverUrl).pathname;
        if (serverPath && serverPath !== '/' && url.pathname.startsWith(serverPath)) {
          const stripped = url.pathname.slice(serverPath.length);
          candidates.push(stripped || '/');
        }
      } catch {
        // Ignore relative server URLs.
      }
    }
    let matchedTemplate: string | null = null;
    let pathItem: Record<string, any> = {};
    for (const [template, rawItem] of Object.entries(paths)) {
      if (template.startsWith('x-')) continue;
      if (candidates.some((candidate) => this.pathMatches(template, candidate))) {
        matchedTemplate = template;
        pathItem = this.resolve(asMap(rawItem));
        break;
      }
    }
    if (!matchedTemplate) {
      return fail(
        'Path not documented',
        `No OpenAPI path matches ${url.pathname}. Check the base URL and API version.`,
        'error',
      );
    }
    const method = request.method.toLowerCase();
    const operation = this.resolve(asMap(pathItem[method]));
    if (Object.keys(operation).length === 0) {
      return fail(
        'Method not documented',
        `${request.method.toUpperCase()} ${matchedTemplate} is not in the OpenAPI document.`,
        'error',
      );
    }
    const label = `${request.method.toUpperCase()} ${matchedTemplate}`;
    const requestHeaders = request.requestHeaders ?? {};
    const responseHeaders = request.responseHeaders ?? {};
    const lowerHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(requestHeaders)) {
      lowerHeaders[key.toLowerCase()] = value;
    }
    const parameters = [
      ...asList(pathItem['parameters']).map((item) => this.resolve(asMap(item))),
      ...asList(operation['parameters']).map((item) => this.resolve(asMap(item))),
    ];
    for (const parameter of parameters) {
      if (parameter['required'] !== true) continue;
      const location = asText(parameter['in']);
      const name = asText(parameter['name']);
      if (!name) continue;
      let present = true;
      if (location === 'query') present = url.searchParams.has(name);
      else if (location === 'header') present = name.toLowerCase() in lowerHeaders;
      else if (location === 'cookie') present = false;
      if (!present) {
        findings.push({
          title: `Missing required ${location} parameter`,
          detail: `"${name}" is required by the OpenAPI operation.`,
          severity: 'error',
        });
      }
    }
    const header = (headers: Record<string, string>, name: string): string | null => {
      const lower = name.toLowerCase();
      for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === lower) return value;
      }
      return null;
    };
    const contentEntry = (
      content: Record<string, any>,
      contentType: string | null,
    ): { mediaType: string; schema: Record<string, any> } | null => {
      if (Object.keys(content).length === 0) return null;
      const type = (contentType ?? '').toLowerCase().split(';')[0].trim();
      if (type) {
        for (const [key, value] of Object.entries(content)) {
          const candidate = key.toLowerCase();
          if (
            candidate === type ||
            candidate === '*/*' ||
            (candidate.endsWith('/*') &&
              type.startsWith(candidate.slice(0, candidate.length - 1)))
          ) {
            return { mediaType: key, schema: asMap(asMap(value)['schema']) };
          }
        }
        return null;
      }
      const [firstKey] = Object.keys(content);
      return { mediaType: firstKey, schema: asMap(asMap(content[firstKey])['schema']) };
    };
    const parseBody = (body: string, mediaType: string): unknown => {
      const type = mediaType.toLowerCase();
      if (type.includes('json') || type.endsWith('+json')) {
        try {
          return JSON.parse(body);
        } catch {
          return Symbol.for('invalid');
        }
      }
      if (type.includes('x-www-form-urlencoded')) {
        try {
          return Object.fromEntries(new URLSearchParams(body).entries());
        } catch {
          return Symbol.for('invalid');
        }
      }
      return body;
    };
    const validateSchema = (
      schema: Record<string, any>,
      value: unknown,
      path: string,
      out: ContractFinding[],
      depth: number,
    ) => {
      if (depth > 32 || Object.keys(schema).length === 0) return;
      if (schema['nullable'] === true && value == null) return;
      for (const item of asList(schema['allOf'])) {
        validateSchema(this.resolve(asMap(item)), value, path, out, depth + 1);
      }
      const anyOf = asList(schema['anyOf']);
      if (anyOf.length && !anySchemaPasses(anyOf, value, out, depth)) {
        out.push({
          title: 'Value does not match any allowed schema',
          detail: `Path: ${path}.`,
          severity: 'error',
        });
      }
      const oneOf = asList(schema['oneOf']);
      if (oneOf.length && !anySchemaPasses(oneOf, value, out, depth)) {
        out.push({
          title: 'Value does not match any allowed schema',
          detail: `Path: ${path}.`,
          severity: 'error',
        });
      }
      const types = typeNames(schema['type']);
      if (!types.length && (schema['properties'] != null || schema['required'] != null)) {
        types.push('object');
      }
      if (!types.length && schema['items'] != null) types.push('array');
      if (types.length && !types.some((type) => matchesType(type, value))) {
        out.push({
          title: 'Unexpected type',
          detail: `Path: ${path}. Expected ${types.join(' or ')}, got ${typeOf(value)}.`,
          severity: 'error',
        });
        return;
      }
      const enumValues = asList(schema['enum']);
      if (enumValues.length && !enumValues.some((entry) => deepEqual(entry, value))) {
        out.push({
          title: 'Value not in enum',
          detail: `Path: ${path}. Got ${JSON.stringify(value)}.`,
          severity: 'error',
        });
      }
      if (types.includes('object') && value && typeof value === 'object' && !Array.isArray(value)) {
        const properties = asMap(schema['properties']);
        const required = asList(schema['required']).map(asText).filter(Boolean);
        for (const name of required) {
          if (!Object.prototype.hasOwnProperty.call(value, name)) {
            out.push({
              title: 'Missing required property',
              detail: `Path: ${path}.${name} is required by the schema.`,
              severity: 'error',
            });
          }
        }
        for (const [key, propSchema] of Object.entries(properties)) {
          if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
          validateSchema(
            this.resolve(asMap(propSchema)),
            (value as Record<string, unknown>)[key],
            `${path}.${key}`,
            out,
            depth + 1,
          );
        }
      }
      if (types.includes('array') && Array.isArray(value)) {
        const items = this.resolve(asMap(schema['items']));
        value.forEach((entry, index) => {
          validateSchema(items, entry, `${path}[${index}]`, out, depth + 1);
        });
      }
    };
    const anySchemaPasses = (
      schemas: unknown[],
      value: unknown,
      _out: ContractFinding[],
      depth: number,
    ): boolean => {
      for (const item of schemas) {
        const temp: ContractFinding[] = [];
        validateSchema(this.resolve(asMap(item)), value, 'value', temp, depth + 1);
        if (temp.length === 0) return true;
      }
      return false;
    };

    if (request.requestBody) {
      const requestBody = this.resolve(asMap(operation['requestBody']));
      if (Object.keys(requestBody).length === 0) {
        findings.push({
          title: 'Request body not documented',
          detail: 'The captured request has a body but the operation documents no requestBody.',
          severity: 'warning',
        });
      } else {
        const content = asMap(requestBody['content']);
        const contentType = header(requestHeaders, 'content-type');
        const entry = contentEntry(content, contentType);
        if (!entry) {
          findings.push({
            title: 'Request content type not documented',
            detail: contentType
              ? `"${contentType}" is not documented for this operation.`
              : 'The request has no Content-Type and the operation documents no matching media type.',
            severity: 'warning',
          });
        } else {
          const schema = this.resolve(entry.schema);
          if (Object.keys(schema).length) {
            const value = parseBody(request.requestBody, entry.mediaType);
            if (value === Symbol.for('invalid')) {
              findings.push({
                title: `Request body is not valid ${entry.mediaType}`,
                detail: 'Could not parse the captured request body.',
                severity: 'error',
              });
            } else {
              validateSchema(schema, value, 'request', findings, 0);
            }
          }
        }
      }
    }
    const responses = asMap(operation['responses']);
    const statusKey = String(request.status);
    const classKey = `${Math.floor(request.status / 100)}XX`;
    const responseEntry = responses[statusKey] ?? responses[classKey] ?? responses['default'];
    if (responseEntry == null) {
      findings.push({
        title: 'Status not documented',
        detail: `HTTP ${request.status} is not listed in the operation responses.`,
        severity: 'warning',
      });
    } else {
      const response = this.resolve(asMap(responseEntry));
      const content = asMap(response['content']);
      if (Object.keys(content).length) {
        const contentType = header(responseHeaders, 'content-type');
        const entry = contentEntry(content, contentType);
        if (!entry) {
          findings.push({
            title: 'Response content type not documented',
            detail: contentType
              ? `"${contentType}" is not documented for HTTP ${request.status}.`
              : 'The response has no Content-Type and the operation documents no matching media type.',
            severity: 'warning',
          });
        } else {
          const schema = this.resolve(entry.schema);
          if (Object.keys(schema).length && request.responseBody != null) {
            const value = parseBody(request.responseBody, entry.mediaType);
            if (value === Symbol.for('invalid')) {
              findings.push({
                title: `Response body is not valid ${entry.mediaType}`,
                detail: 'Could not parse the captured response body.',
                severity: 'error',
              });
            } else {
              validateSchema(schema, value, 'response', findings, 0);
            }
          }
        }
      }
    }
    return {
      specTitle: this.title,
      operation: label,
      findings,
      matched: true,
      clean: findings.length === 0,
    };
  }
}

function typeNames(value: unknown): string[] {
  if (typeof value === 'string' && value) return [value];
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  return [];
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case 'object':
      return !!value && typeof value === 'object' && !Array.isArray(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number';
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value == null;
    default:
      return true;
  }
}

function typeOf(value: unknown): string {
  if (value == null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') return 'object';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((entry, i) => deepEqual(entry, b[i]));
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ak = Object.keys(a as Record<string, unknown>);
    const bk = Object.keys(b as Record<string, unknown>);
    return (
      ak.length === bk.length &&
      ak.every(
        (key) =>
          Object.prototype.hasOwnProperty.call(b, key) &&
          deepEqual(
            (a as Record<string, unknown>)[key],
            (b as Record<string, unknown>)[key],
          ),
      )
    );
  }
  return false;
}
