/**
 * Lightweight OpenAPI 3 contract checks for a captured exchange.
 * Ported from Flutter openapi_contract.dart, with a compact YAML subset parser
 * so OpenAPI YAML documents work without adding a runtime dependency.
 */
import type { Header } from '@shared/contract';

export type ContractSeverity = 'info' | 'warning' | 'error';

export interface ContractFinding {
  title: string;
  detail: string;
  severity: ContractSeverity;
  path?: string;
}

export interface ContractRequest {
  method: string;
  url: string;
  status: number;
  requestHeaders?: Header[];
  responseHeaders?: Header[];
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

type JsonMap = Record<string, unknown>;

function asMap(value: unknown): JsonMap {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as JsonMap;
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string {
  if (value === null || value === undefined) return '';
  return typeof value === 'string' ? value : String(value);
}

// ---------------------------------------------------------------------------
// Minimal YAML parser (maps, sequences, scalars, flow collections)
// ---------------------------------------------------------------------------

interface YamlLine {
  indent: number;
  content: string;
}

function stripYamlComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (quote) {
      if (char === '\\' && quote === '"') {
        i += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function splitKey(content: string): { key: string; rest: string } | null {
  let quote: string | null = null;
  for (let i = 0; i < content.length; i += 1) {
    const char = content[i];
    if (quote) {
      if (char === '\\' && quote === '"') {
        i += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ':' && (i + 1 === content.length || /\s/.test(content[i + 1]))) {
      let key = content.slice(0, i).trim();
      if (
        (key.startsWith('"') && key.endsWith('"')) ||
        (key.startsWith("'") && key.endsWith("'"))
      ) {
        key = key.slice(1, -1);
      }
      return { key, rest: content.slice(i + 1).trim() };
    }
  }
  return null;
}

function parseYamlScalar(raw: string): unknown {
  const value = raw.trim();
  if (value === '') return null;
  if (value === 'null' || value === '~') return null;
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    const inner = value.slice(1, -1);
    if (value.startsWith('"')) {
      try {
        return JSON.parse(value);
      } catch {
        return inner;
      }
    }
    return inner.replace(/''/g, "'");
  }
  if (value.startsWith('{') || value.startsWith('[')) {
    try {
      return JSON.parse(value);
    } catch {
      // fall through to a simple flow parser
    }
    if (value.startsWith('[') && value.endsWith(']')) {
      return splitFlow(value.slice(1, -1)).map(parseYamlScalar);
    }
    if (value.startsWith('{') && value.endsWith('}')) {
      const result: JsonMap = {};
      for (const part of splitFlow(value.slice(1, -1))) {
        const pair = splitKey(part);
        if (!pair) continue;
        result[pair.key] = parseYamlScalar(pair.rest);
      }
      return result;
    }
  }
  if (/^[-+]?\d+$/.test(value)) return Number.parseInt(value, 10);
  if (/^[-+]?\d*\.\d+$/.test(value)) return Number.parseFloat(value);
  return value;
}

function splitFlow(value: string): string[] {
  const parts: string[] = [];
  let quote: string | null = null;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < value.length; i += 1) {
    const char = value[i];
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === '[' || char === '{') depth += 1;
    else if (char === ']' || char === '}') depth -= 1;
    else if (char === ',' && depth === 0) {
      parts.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  const last = value.slice(start).trim();
  if (last) parts.push(last);
  return parts;
}

export function parseYamlSubset(source: string): unknown {
  const lines: YamlLine[] = [];
  for (const raw of source.replace(/\r\n?/g, '\n').split('\n')) {
    const withoutComment = stripYamlComment(raw);
    if (!withoutComment.trim()) continue;
    const trimmed = withoutComment.trim();
    if (trimmed === '---' || trimmed === '...') continue;
    const indent = withoutComment.length - withoutComment.trimStart().length;
    lines.push({ indent, content: trimmed });
  }
  if (lines.length === 0) return null;
  let index = 0;

  const parseBlock = (indent: number): unknown => {
    if (index >= lines.length) return null;
    if (lines[index].content === '-' || lines[index].content.startsWith('- ')) {
      return parseSequence(indent);
    }
    return parseMapping(indent);
  };

  const parseNestedValue = (parentIndent: number): unknown => {
    if (index < lines.length && lines[index].indent > parentIndent) {
      return parseBlock(lines[index].indent);
    }
    return null;
  };

  const parseMapping = (indent: number): JsonMap => {
    const result: JsonMap = {};
    while (index < lines.length) {
      const line = lines[index];
      if (line.indent !== indent) break;
      if (line.content === '-' || line.content.startsWith('- ')) break;
      const pair = splitKey(line.content);
      if (!pair) throw new Error(`Invalid YAML line: ${line.content}`);
      index += 1;
      if (pair.rest === '|' || pair.rest === '>') {
        const parts: string[] = [];
        while (index < lines.length && lines[index].indent > indent) {
          parts.push(lines[index].content);
          index += 1;
        }
        result[pair.key] = pair.rest === '>' ? parts.join(' ') : parts.join('\n');
      } else if (pair.rest === '') {
        result[pair.key] = parseNestedValue(indent);
      } else {
        result[pair.key] = parseYamlScalar(pair.rest);
      }
    }
    return result;
  };

  const parseSequence = (indent: number): unknown[] => {
    const result: unknown[] = [];
    while (index < lines.length) {
      const line = lines[index];
      if (line.indent !== indent) break;
      if (!(line.content === '-' || line.content.startsWith('- '))) break;
      const rest = line.content === '-' ? '' : line.content.slice(1).trimStart();
      index += 1;
      if (!rest) {
        result.push(parseNestedValue(indent));
        continue;
      }
      const pair = splitKey(rest);
      if (!pair) {
        result.push(parseYamlScalar(rest));
        continue;
      }
      // A sequence item that starts a mapping, e.g. `- name: limit`.
      const item: JsonMap = {};
      const keyIndent = line.indent + 2;
      if (pair.rest === '') {
        if (index < lines.length && lines[index].indent > keyIndent) {
          item[pair.key] = parseBlock(lines[index].indent);
        } else {
          item[pair.key] = null;
        }
      } else {
        item[pair.key] = parseYamlScalar(pair.rest);
      }
      // Remaining keys of the same item are indented at least keyIndent.
      while (index < lines.length && lines[index].indent >= keyIndent) {
        if (
          lines[index].indent === keyIndent &&
          !(lines[index].content === '-' || lines[index].content.startsWith('- '))
        ) {
          const extra = parseMapping(keyIndent);
          Object.assign(item, extra);
          break;
        }
        break;
      }
      result.push(item);
    }
    return result;
  };

  const root = parseBlock(lines[0].indent);
  return root;
}

// ---------------------------------------------------------------------------
// Contract model
// ---------------------------------------------------------------------------

function typeNames(value: unknown): string[] {
  if (typeof value === 'string' && value) return [value];
  if (Array.isArray(value)) return value.map((item) => text(item)).filter(Boolean);
  return [];
}

function matchesType(type: string, value: unknown): boolean {
  switch (type) {
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return true;
  }
}

function typeOfValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') return 'object';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function headerValue(headers: Header[] | undefined, name: string): string | null {
  const lower = name.toLowerCase();
  for (const header of headers ?? []) {
    if (header.name.toLowerCase() === lower) return header.value;
  }
  return null;
}

function httpHeadersMap(headers: Header[] | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const header of headers ?? []) {
    const key = header.name.toLowerCase();
    if (!map.has(key)) map.set(key, header.value);
  }
  return map;
}

interface ContentMatch {
  mediaType: string;
  schema: JsonMap;
}

export class OpenApiContract {
  private constructor(
    private readonly root: JsonMap,
    readonly title: string,
    readonly version: string,
  ) {}

  static parse(document: string): OpenApiContract {
    const trimmed = document.trim();
    if (!trimmed) throw new Error('OpenAPI document is empty.');
    let decoded: unknown;
    if (trimmed.startsWith('{')) {
      try {
        decoded = JSON.parse(trimmed);
      } catch (error) {
        throw new Error(`OpenAPI document is not valid JSON: ${describe(error)}`);
      }
    } else {
      try {
        decoded = parseYamlSubset(trimmed);
      } catch (error) {
        throw new Error(`OpenAPI document is not valid YAML: ${describe(error)}`);
      }
    }
    const root = asMap(decoded);
    const version = text(root.openapi).trim();
    if (!version || !version.startsWith('3.')) {
      throw new Error('Not an OpenAPI 3 document (missing or unsupported "openapi" field).');
    }
    const info = asMap(root.info);
    const title = text(info.title).trim();
    return new OpenApiContract(root, title || 'OpenAPI document', version);
  }

  validate(request: ContractRequest): ContractValidation {
    const findings: ContractFinding[] = [];
    let uri: URL;
    try {
      uri = new URL(request.url);
    } catch {
      return {
        specTitle: this.title,
        operation: null,
        findings: [
          {
            title: 'Invalid request URL',
            detail: 'The captured URL could not be parsed.',
            severity: 'error',
          },
        ],
        matched: false,
        clean: false,
      };
    }
    const paths = asMap(this.root.paths);
    const candidates = this.pathCandidates(uri.pathname);
    let matchedTemplate: string | null = null;
    let pathItem: JsonMap = {};
    for (const [template, rawItem] of Object.entries(paths)) {
      if (template.startsWith('x-')) continue;
      for (const candidate of candidates) {
        if (this.pathMatches(template, candidate)) {
          matchedTemplate = template;
          pathItem = this.resolve(asMap(rawItem));
          break;
        }
      }
      if (matchedTemplate) break;
    }
    if (!matchedTemplate) {
      return {
        specTitle: this.title,
        operation: null,
        findings: [
          {
            title: 'Path not documented',
            detail: `No OpenAPI path matches ${uri.pathname}. Check the base URL and API version.`,
            severity: 'error',
          },
        ],
        matched: false,
        clean: false,
      };
    }
    const method = request.method.toLowerCase();
    const operation = this.resolve(asMap(pathItem[method]));
    if (Object.keys(operation).length === 0) {
      return {
        specTitle: this.title,
        operation: null,
        findings: [
          {
            title: 'Method not documented',
            detail: `${request.method.toUpperCase()} ${matchedTemplate} is not in the OpenAPI document.`,
            severity: 'error',
          },
        ],
        matched: false,
        clean: false,
      };
    }
    const label = `${request.method.toUpperCase()} ${matchedTemplate}`;
    this.checkRequiredParameters(pathItem, operation, uri, request.requestHeaders, findings);
    this.checkRequestBody(operation, request, findings);
    this.checkResponse(operation, request, findings);
    return {
      specTitle: this.title,
      operation: label,
      findings,
      matched: true,
      clean: findings.length === 0,
    };
  }

  private pathCandidates(path: string): string[] {
    const result = [path];
    for (const server of asList(this.root.servers)) {
      const url = text(asMap(server).url);
      let serverPath = '';
      try {
        serverPath = new URL(url).pathname;
      } catch {
        serverPath = '';
      }
      if (!serverPath || serverPath === '/') continue;
      if (path.startsWith(serverPath)) {
        const stripped = path.slice(serverPath.length);
        result.push(stripped || '/');
      }
    }
    return result;
  }

  private pathMatches(template: string, path: string): boolean {
    if (template === path) return true;
    const pattern = template
      .split('/')
      .map((segment) =>
        segment.startsWith('{') && segment.endsWith('}') ? '[^/]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      )
      .join('/');
    return new RegExp(`^${pattern}$`).test(path);
  }

  private checkRequiredParameters(
    pathItem: JsonMap,
    operation: JsonMap,
    uri: URL,
    headers: Header[] | undefined,
    findings: ContractFinding[],
  ): void {
    const parameters: JsonMap[] = [];
    for (const item of asList(pathItem.parameters)) parameters.push(this.resolve(asMap(item)));
    for (const item of asList(operation.parameters)) parameters.push(this.resolve(asMap(item)));
    const lowerHeaders = httpHeadersMap(headers);
    for (const parameter of parameters) {
      if (parameter.required !== true) continue;
      const location = text(parameter.in);
      const name = text(parameter.name);
      if (!name) continue;
      let present = true;
      if (location === 'query') present = uri.searchParams.has(name);
      else if (location === 'header') present = lowerHeaders.has(name.toLowerCase());
      else if (location === 'path') present = true;
      else if (location === 'cookie') present = false;
      if (!present) {
        findings.push({
          title: `Missing required ${location} parameter`,
          detail: `"${name}" is required by the OpenAPI operation.`,
          severity: 'error',
        });
      }
    }
  }

  private checkRequestBody(
    operation: JsonMap,
    request: ContractRequest,
    findings: ContractFinding[],
  ): void {
    if (!request.requestBody) return;
    const requestBody = this.resolve(asMap(operation.requestBody));
    if (Object.keys(requestBody).length === 0) {
      findings.push({
        title: 'Request body not documented',
        detail: 'The captured request has a body but the operation documents no requestBody.',
        severity: 'warning',
      });
      return;
    }
    const content = asMap(requestBody.content);
    const contentType = headerValue(request.requestHeaders, 'content-type');
    const entry = this.contentEntry(content, contentType);
    if (!entry) {
      findings.push({
        title: 'Request content type not documented',
        detail: contentType
          ? `"${contentType}" is not documented for this operation.`
          : 'The request has no Content-Type and the operation documents no matching media type.',
        severity: 'warning',
      });
      return;
    }
    const schema = this.resolve(entry.schema);
    if (Object.keys(schema).length === 0) return;
    const value = this.parseBody(request.requestBody, entry.mediaType);
    if (value === undefined) {
      findings.push({
        title: `Request body is not valid ${entry.mediaType}`,
        detail: 'Could not parse the captured request body.',
        severity: 'error',
      });
      return;
    }
    this.validateSchema(schema, value, 'request', findings, 0);
  }

  private checkResponse(
    operation: JsonMap,
    request: ContractRequest,
    findings: ContractFinding[],
  ): void {
    const responses = asMap(operation.responses);
    const statusKey = String(request.status);
    const classKey = `${Math.floor(request.status / 100)}XX`;
    const responseEntry = responses[statusKey] ?? responses[classKey] ?? responses.default;
    if (responseEntry === undefined) {
      findings.push({
        title: 'Status not documented',
        detail: `HTTP ${request.status} is not listed in the operation responses.`,
        severity: 'warning',
      });
      return;
    }
    const response = this.resolve(asMap(responseEntry));
    const content = asMap(response.content);
    if (Object.keys(content).length === 0) return;
    const contentType = headerValue(request.responseHeaders, 'content-type');
    const entry = this.contentEntry(content, contentType);
    if (!entry) {
      findings.push({
        title: 'Response content type not documented',
        detail: contentType
          ? `"${contentType}" is not documented for HTTP ${request.status}.`
          : 'The response has no Content-Type and the operation documents no matching media type.',
        severity: 'warning',
      });
      return;
    }
    const schema = this.resolve(entry.schema);
    if (Object.keys(schema).length === 0 || request.responseBody == null) return;
    const value = this.parseBody(request.responseBody, entry.mediaType);
    if (value === undefined) {
      findings.push({
        title: `Response body is not valid ${entry.mediaType}`,
        detail: 'Could not parse the captured response body.',
        severity: 'error',
      });
      return;
    }
    this.validateSchema(schema, value, 'response', findings, 0);
  }

  private contentEntry(content: JsonMap, contentType: string | null): ContentMatch | null {
    const entries = Object.entries(content);
    if (entries.length === 0) return null;
    const type = (contentType ?? '').toLowerCase().split(';')[0].trim();
    if (type) {
      for (const [candidateRaw, value] of entries) {
        const candidate = candidateRaw.toLowerCase();
        if (
          candidate === type ||
          candidate === '*/*' ||
          (candidate.endsWith('/*') && type.startsWith(candidate.slice(0, -1)))
        ) {
          return { mediaType: candidateRaw, schema: asMap(asMap(value).schema) };
        }
      }
      return null;
    }
    const [mediaType, value] = entries[0];
    return { mediaType, schema: asMap(asMap(value).schema) };
  }

  private parseBody(body: string, mediaType: string): unknown {
    const type = mediaType.toLowerCase();
    if (type.includes('json') || type.endsWith('+json')) {
      try {
        return JSON.parse(body);
      } catch {
        return undefined;
      }
    }
    if (type.includes('x-www-form-urlencoded')) {
      try {
        const result: Record<string, string> = {};
        for (const [key, value] of new URLSearchParams(body)) result[key] = value;
        return result;
      } catch {
        return undefined;
      }
    }
    return body;
  }

  private validateSchema(
    schema: JsonMap,
    value: unknown,
    path: string,
    findings: ContractFinding[],
    depth: number,
  ): void {
    if (depth > 32) return;
    if (Object.keys(schema).length === 0) return;
    if (schema.nullable === true && value === null) return;

    for (const item of asList(schema.allOf)) {
      this.validateSchema(this.resolve(asMap(item)), value, path, findings, depth + 1);
    }
    for (const key of ['anyOf', 'oneOf'] as const) {
      const list = asList(schema[key]);
      if (list.length > 0 && !this.anySchemaPasses(list, value, depth)) {
        findings.push({
          title: 'Value does not match any allowed schema',
          detail: `Path: ${path}.`,
          severity: 'error',
        });
      }
    }

    const types = typeNames(schema.type);
    if (
      types.length === 0 &&
      (schema.properties !== undefined || schema.required !== undefined)
    ) {
      types.push('object');
    }
    if (types.length === 0 && schema.items !== undefined) types.push('array');
    if (types.length > 0 && !types.some((type) => matchesType(type, value))) {
      findings.push({
        title: 'Unexpected type',
        detail: `Path: ${path}. Expected ${types.join(' or ')}, got ${typeOfValue(value)}.`,
        severity: 'error',
      });
      return;
    }

    const enumValues = asList(schema.enum);
    if (enumValues.length > 0 && !enumValues.some((item) => deepEqual(item, value))) {
      findings.push({
        title: 'Value not in enum',
        detail: `Path: ${path}. Got ${JSON.stringify(value)}.`,
        severity: 'error',
      });
    }

    if (types.includes('object') && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      const properties = asMap(schema.properties);
      for (const name of asList(schema.required).map((item) => text(item)).filter(Boolean)) {
        if (!(name in record)) {
          findings.push({
            title: 'Missing required property',
            detail: `Path: ${path}.${name} is required by the schema.`,
            severity: 'error',
          });
        }
      }
      for (const [key, childSchema] of Object.entries(properties)) {
        if (!(key in record)) continue;
        this.validateSchema(
          this.resolve(asMap(childSchema)),
          record[key],
          `${path}.${key}`,
          findings,
          depth + 1,
        );
      }
    }

    if (types.includes('array') && Array.isArray(value)) {
      const items = this.resolve(asMap(schema.items));
      value.forEach((item, index) => {
        this.validateSchema(items, item, `${path}[${index}]`, findings, depth + 1);
      });
    }
  }

  private anySchemaPasses(schemas: unknown[], value: unknown, depth: number): boolean {
    for (const item of schemas) {
      const findings: ContractFinding[] = [];
      this.validateSchema(this.resolve(asMap(item)), value, 'value', findings, depth + 1);
      if (findings.length === 0) return true;
    }
    return false;
  }

  private resolve(node: JsonMap): JsonMap {
    let current = node;
    for (let depth = 0; depth < 32; depth += 1) {
      const ref = text(current.$ref);
      if (!ref.startsWith('#/')) return current;
      let target: unknown = this.root;
      for (const part of ref.slice(2).split('/')) {
        const decoded = part.replace(/~1/g, '/').replace(/~0/g, '~');
        if (!target || typeof target !== 'object' || Array.isArray(target)) return {};
        target = (target as JsonMap)[decoded];
      }
      current = asMap(target);
      if (Object.keys(current).length === 0) return current;
    }
    return current;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
