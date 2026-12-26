/**
 * GraphQL support for the API client.
 *
 * Pure TypeScript ports of the Flutter GraphQL modules: a token-based
 * operations scanner, a small selection-set parser, offline query validation
 * against an introspection/SDL schema, SDL parsing, envelope + deep response
 * validation and introspection helpers.
 */

export type GraphqlOperationType = 'query' | 'mutation' | 'subscription';

export function graphqlOperationTypeName(type: GraphqlOperationType): string {
  return type;
}

export type GraphqlSubscriptionTransport = 'auto' | 'websocket' | 'sse';
export type GraphqlSseMethod = 'auto' | 'post' | 'get';

export function normalizeGraphqlSubscriptionTransport(
  raw: unknown,
): GraphqlSubscriptionTransport {
  const value = String(raw ?? '').trim().toLowerCase();
  if (value === 'websocket' || value === 'ws') return 'websocket';
  if (value === 'sse' || value === 'eventsource' || value === 'http-sse') return 'sse';
  return 'auto';
}

export function normalizeGraphqlSseMethod(raw: unknown): GraphqlSseMethod {
  const value = String(raw ?? '').trim().toLowerCase();
  if (value === 'get') return 'get';
  if (value === 'post') return 'post';
  return 'auto';
}

export interface GraphqlOperationInfo {
  type: GraphqlOperationType;
  name: string | null;
  index: number;
  label: string;
}

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

type TokenKind = 'name' | 'punctuator' | 'spread' | 'string' | 'number' | 'eof';

interface Token {
  kind: TokenKind;
  value: string;
}

class ParseError extends Error {}

const MAX_TOKENS = 200000;

function tokenize(source: string, maxTokens = MAX_TOKENS): Token[] {
  const tokens: Token[] = [];
  let offset = 0;
  const isNameStart = (c: number) =>
    (c >= 0x41 && c <= 0x5a) ||
    (c >= 0x61 && c <= 0x7a) ||
    c === 0x5f;
  const isNameContinue = (c: number) =>
    isNameStart(c) || (c >= 0x30 && c <= 0x39);

  const skipIgnored = () => {
    while (offset < source.length) {
      const c = source.charCodeAt(offset);
      if (
        c === 0x20 ||
        c === 0x09 ||
        c === 0x0a ||
        c === 0x0d ||
        c === 0x2c ||
        c === 0xfeff
      ) {
        offset++;
        continue;
      }
      if (c === 0x23) {
        while (
          offset < source.length &&
          source.charCodeAt(offset) !== 0x0a &&
          source.charCodeAt(offset) !== 0x0d
        ) {
          offset++;
        }
        continue;
      }
      return;
    }
  };

  const readString = (): Token => {
    const block = source.startsWith('"""', offset);
    offset += block ? 3 : 1;
    while (offset < source.length) {
      if (block) {
        if (source.startsWith('"""', offset)) {
          offset += 3;
          return { kind: 'string', value: '' };
        }
        offset++;
        continue;
      }
      const ch = source[offset];
      if (ch === '\\') {
        offset += offset + 1 < source.length ? 2 : 1;
        continue;
      }
      if (ch === '"') {
        offset++;
        return { kind: 'string', value: '' };
      }
      if (ch === '\n' || ch === '\r') break;
      offset++;
    }
    throw new ParseError('The query contains an unterminated string.');
  };

  while (true) {
    skipIgnored();
    if (offset >= source.length) {
      tokens.push({ kind: 'eof', value: '' });
      return tokens;
    }
    if (tokens.length >= maxTokens) {
      throw new ParseError('The query is too large to scan.');
    }
    const ch = source[offset];
    if (ch === '.') {
      if (source.startsWith('...', offset)) {
        offset += 3;
        tokens.push({ kind: 'spread', value: '...' });
      } else {
        offset++;
        tokens.push({ kind: 'punctuator', value: '.' });
      }
      continue;
    }
    if (ch === '"') {
      tokens.push(readString());
      continue;
    }
    if (isNameStart(source.charCodeAt(offset))) {
      const start = offset++;
      while (
        offset < source.length &&
        isNameContinue(source.charCodeAt(offset))
      ) {
        offset++;
      }
      tokens.push({ kind: 'name', value: source.slice(start, offset) });
      continue;
    }
    if ('0123456789-'.includes(ch) || (ch === '.' && offset + 1 < source.length)) {
      const start = offset++;
      while (offset < source.length && '0123456789.eE+-'.includes(source[offset])) {
        offset++;
      }
      tokens.push({ kind: 'number', value: source.slice(start, offset) });
      continue;
    }
    if ('!{}()[]:=@$&|'.includes(ch)) {
      offset++;
      tokens.push({ kind: 'punctuator', value: ch });
      continue;
    }
    // Unknown punctuation is consumed so selection parsing can report a clear
    // syntax error instead of looping.
    offset++;
    tokens.push({ kind: 'punctuator', value: ch });
  }
}

const isPunct = (t: Token, value: string) =>
  t.kind === 'punctuator' && t.value === value;
const isName = (t: Token, value: string) =>
  t.kind === 'name' && t.value === value;

// ---------------------------------------------------------------------------
// Operations scanner
// ---------------------------------------------------------------------------

export function parseGraphqlOperations(source: string): GraphqlOperationInfo[] {
  if (!source.trim()) return [];
  let tokens: Token[];
  try {
    tokens = tokenize(source);
  } catch {
    return [];
  }
  let index = 0;
  const peek = () => tokens[index];
  const operations: GraphqlOperationInfo[] = [];
  const skipBalanced = (open: string, close: string) => {
    if (!isPunct(peek(), open)) throw new ParseError(`Expected '${open}'.`);
    let depth = 0;
    while (depth >= 0) {
      const token = peek();
      if (token.kind === 'eof') {
        throw new ParseError(`The document ends before '${open}' is closed.`);
      }
      if (isPunct(token, open)) depth++;
      if (isPunct(token, close)) depth--;
      index++;
      if (depth === 0) return;
    }
  };
  const skipDirectives = () => {
    while (isPunct(peek(), '@')) {
      index++;
      if (peek().kind !== 'name') throw new ParseError('Expected a name.');
      index++;
      if (isPunct(peek(), '(')) skipBalanced('(', ')');
    }
  };
  const expectName = () => {
    if (peek().kind !== 'name') throw new ParseError('Expected a name.');
    index++;
  };

  try {
    while (peek().kind !== 'eof') {
      const token = peek();
      if (isName(token, 'fragment')) {
        index++;
        expectName();
        if (!isName(peek(), 'on')) throw new ParseError("A fragment is missing 'on'.");
        index++;
        expectName();
        skipDirectives();
        skipBalanced('{', '}');
        continue;
      }
      if (isPunct(token, '{')) {
        skipBalanced('{', '}');
        const indexOfOp = operations.length;
        operations.push({
          type: 'query',
          name: null,
          index: indexOfOp,
          label: 'query (anonymous)',
        });
        continue;
      }
      if (
        token.kind === 'name' &&
        ['query', 'mutation', 'subscription'].includes(token.value)
      ) {
        const type = token.value as GraphqlOperationType;
        index++;
        let name: string | null = null;
        if (peek().kind === 'name') {
          name = peek().value;
          index++;
        }
        if (isPunct(peek(), '(')) skipBalanced('(', ')');
        skipDirectives();
        if (!isPunct(peek(), '{')) {
          throw new ParseError('An operation is missing its selection set.');
        }
        skipBalanced('{', '}');
        const indexOfOp = operations.length;
        operations.push({
          type,
          name,
          index: indexOfOp,
          label: `${type} ${name ?? '(anonymous)'}`,
        });
        continue;
      }
      throw new ParseError('Unsupported GraphQL document syntax.');
    }
  } catch {
    return [];
  }
  return operations;
}

// ---------------------------------------------------------------------------
// Selection document
// ---------------------------------------------------------------------------

export interface GraphqlOperation {
  type: GraphqlOperationType;
  name: string | null;
  selections: GraphqlSelectionNode[];
}

export interface GraphqlFragment {
  name: string;
  typeCondition: string;
  selections: GraphqlSelectionNode[];
}

export type GraphqlSelectionNode =
  | {
      kind: 'field';
      name: string;
      alias: string | null;
      selections: GraphqlSelectionNode[];
      argumentNames: string[];
    }
  | { kind: 'spread'; name: string }
  | {
      kind: 'inline';
      typeCondition: string | null;
      selections: GraphqlSelectionNode[];
    };

export interface GraphqlSelectionDocument {
  operation: GraphqlOperation | null;
  fragments: Record<string, GraphqlFragment>;
  error: string | null;
  canValidate: boolean;
}

export function parseGraphqlSelection(
  source: string,
  { operationName }: { operationName?: string | null } = {},
): GraphqlSelectionDocument {
  try {
    const tokens = tokenize(source, 100000);
    let index = 0;
    let selectionNodes = 0;
    const peek = () => tokens[index];
    const expectPunct = (value: string) => {
      if (!isPunct(peek(), value)) {
        throw new ParseError(
          `Expected '${value}' in the query near '${tokenLabel(peek())}'.`,
        );
      }
      index++;
    };
    const expectName = (expected?: string) => {
      const token = peek();
      if (token.kind !== 'name' || (expected && token.value !== expected)) {
        throw new ParseError(
          `Expected ${expected ?? 'a name'} in the query near '${tokenLabel(token)}'.`,
        );
      }
      index++;
      return token.value;
    };
    const skipBalanced = (open: string, close: string) => {
      expectPunct(open);
      let depth = 1;
      while (depth > 0) {
        const token = peek();
        if (token.kind === 'eof') {
          throw new ParseError(`The query ends before '${open}' is closed.`);
        }
        if (isPunct(token, open)) depth++;
        if (isPunct(token, close)) depth--;
        index++;
      }
    };
    const skipDirectives = () => {
      while (isPunct(peek(), '@')) {
        index++;
        expectName();
        if (isPunct(peek(), '(')) skipBalanced('(', ')');
      }
    };
    const skipValue = () => {
      const token = peek();
      if (token.kind === 'eof') {
        throw new ParseError('The query ends before its argument value.');
      }
      if (isPunct(token, '$')) {
        index++;
        expectName();
        return;
      }
      if (isPunct(token, '[')) {
        skipBalanced('[', ']');
        return;
      }
      if (isPunct(token, '{')) {
        skipBalanced('{', '}');
        return;
      }
      if (
        token.kind === 'name' ||
        token.kind === 'number' ||
        token.kind === 'string'
      ) {
        index++;
        return;
      }
      throw new ParseError(
        `Expected an argument value in the query near '${tokenLabel(token)}'.`,
      );
    };
    const parseArgumentNames = () => {
      expectPunct('(');
      const names: string[] = [];
      while (!isPunct(peek(), ')')) {
        if (peek().kind === 'eof') {
          throw new ParseError("The query ends before '(' is closed.");
        }
        names.push(expectName());
        expectPunct(':');
        skipValue();
      }
      expectPunct(')');
      return names;
    };
    const parseSelectionSet = (depth: number): GraphqlSelectionNode[] => {
      if (depth > 64) {
        throw new ParseError('The query nests selections too deeply to validate.');
      }
      expectPunct('{');
      const nodes: GraphqlSelectionNode[] = [];
      while (!isPunct(peek(), '}')) {
        if (peek().kind === 'eof') {
          throw new ParseError('The query ends before its selection set is closed.');
        }
        nodes.push(parseSelection(depth));
        selectionNodes++;
        if (selectionNodes > 10000) {
          throw new ParseError('The query selects too many fields to validate deeply.');
        }
      }
      expectPunct('}');
      return nodes;
    };
    const parseSelection = (depth: number): GraphqlSelectionNode => {
      if (peek().kind === 'spread') {
        index++;
        if (isName(peek(), 'on')) {
          index++;
          const condition = expectName();
          skipDirectives();
          return {
            kind: 'inline',
            typeCondition: condition,
            selections: parseSelectionSet(depth + 1),
          };
        }
        if (peek().kind === 'name') {
          const name = expectName();
          skipDirectives();
          return { kind: 'spread', name };
        }
        skipDirectives();
        return {
          kind: 'inline',
          typeCondition: null,
          selections: parseSelectionSet(depth + 1),
        };
      }
      const first = expectName();
      let alias: string | null = null;
      let name = first;
      if (isPunct(peek(), ':')) {
        index++;
        alias = first;
        name = expectName();
      }
      let argumentNames: string[] = [];
      if (isPunct(peek(), '(')) {
        argumentNames = parseArgumentNames();
      }
      skipDirectives();
      const selections = isPunct(peek(), '{')
        ? parseSelectionSet(depth + 1)
        : [];
      return { kind: 'field', name, alias, selections, argumentNames };
    };
    const parseOperation = (): GraphqlOperation => {
      const keyword = expectName();
      const type = (keyword === 'mutation' || keyword === 'subscription'
        ? keyword
        : 'query') as GraphqlOperationType;
      let name: string | null = null;
      if (peek().kind === 'name') name = expectName();
      if (isPunct(peek(), '(')) skipBalanced('(', ')');
      skipDirectives();
      return { type, name, selections: parseSelectionSet(0) };
    };
    const parseFragment = (): GraphqlFragment => {
      expectName('fragment');
      const name = expectName();
      expectName('on');
      const typeCondition = expectName();
      skipDirectives();
      return { name, typeCondition, selections: parseSelectionSet(0) };
    };

    const operations: GraphqlOperation[] = [];
    const fragments: Record<string, GraphqlFragment> = {};
    while (peek().kind !== 'eof') {
      const token = peek();
      if (isName(token, 'fragment')) {
        const fragment = parseFragment();
        if (fragments[fragment.name]) {
          throw new ParseError(
            `The query declares fragment '${fragment.name}' more than once.`,
          );
        }
        fragments[fragment.name] = fragment;
      } else if (isPunct(token, '{')) {
        operations.push({
          type: 'query',
          name: null,
          selections: parseSelectionSet(0),
        });
      } else if (
        token.kind === 'name' &&
        ['query', 'mutation', 'subscription'].includes(token.value)
      ) {
        operations.push(parseOperation());
      } else {
        throw new ParseError(
          `Unsupported GraphQL document syntax near '${tokenLabel(token)}'. Only operations and fragments can be validated.`,
        );
      }
    }

    if (operations.length === 0) {
      return {
        operation: null,
        fragments,
        error: 'The query does not contain an operation.',
        canValidate: false,
      };
    }

    const requested = operationName?.trim() ?? '';
    let selected: GraphqlOperation;
    if (requested) {
      const match = operations.find((op) => op.name === requested);
      if (!match) {
        const names = operations
          .map((op) => op.name ?? '(anonymous)')
          .join(', ');
        return {
          operation: null,
          fragments,
          error: `The document has no operation named '${requested}' (available operations: ${names}); check the operationName.`,
          canValidate: false,
        };
      }
      selected = match;
    } else {
      if (operations.length > 1) {
        const names = operations
          .map((op) => op.name ?? '(anonymous)')
          .join(', ');
        return {
          operation: null,
          fragments,
          error: `The document declares ${operations.length} operations (${names}); an operationName is required to choose one.`,
          canValidate: false,
        };
      }
      selected = operations[0];
    }

    // Validate fragment references.
    const visited = new Set<string>();
    const visit = (nodes: GraphqlSelectionNode[]) => {
      for (const node of nodes) {
        if (node.kind === 'field' || node.kind === 'inline') {
          visit(node.selections);
        } else {
          const fragment = fragments[node.name];
          if (!fragment) {
            throw new ParseError(
              `The query references unknown fragment '${node.name}'.`,
            );
          }
          if (!visited.has(node.name)) {
            visited.add(node.name);
            visit(fragment.selections);
          }
        }
      }
    };
    visit(selected.selections);
    for (const fragment of Object.values(fragments)) {
      if (!visited.has(fragment.name)) {
        visited.add(fragment.name);
        visit(fragment.selections);
      }
    }

    return { operation: selected, fragments, error: null, canValidate: true };
  } catch (error) {
    return {
      operation: null,
      fragments: {},
      error: error instanceof Error ? error.message : String(error),
      canValidate: false,
    };
  }
}

function tokenLabel(token: Token): string {
  switch (token.kind) {
    case 'eof':
      return 'end of query';
    case 'string':
      return 'a string';
    case 'spread':
      return '...';
    default:
      return token.value;
  }
}

// ---------------------------------------------------------------------------
// Schema model
// ---------------------------------------------------------------------------

export class GraphqlSchemaException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GraphqlSchemaException';
  }
}

export interface GraphqlInputValue {
  name: string;
  type: string;
  defaultValue: string;
  description: string;
}

export interface GraphqlField {
  name: string;
  type: string;
  parent: string;
  args: string[];
  argValues: GraphqlInputValue[];
  description: string;
  isDeprecated: boolean;
  deprecationReason: string;
  effectiveArgNames: string[];
}

function makeField(
  partial: Omit<GraphqlField, 'effectiveArgNames'>,
): GraphqlField {
  return {
    ...partial,
    effectiveArgNames:
      partial.argValues.length > 0
        ? partial.argValues.map((arg) => arg.name)
        : partial.args,
  };
}

export interface GraphqlType {
  name: string;
  kind: string;
  fields: GraphqlField[];
  inputFields: string[];
  inputFieldValues: GraphqlInputValue[];
  enumValues: string[];
  description: string;
  interfaces: string[];
  possibleTypes: string[];
  effectiveInputFields: GraphqlInputValue[];
}

export interface GraphqlSchema {
  queryType: string;
  mutationType: string;
  subscriptionType: string;
  types: Record<string, GraphqlType>;
}

const asMap = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const typeNameOf = (raw: unknown): string => {
  const type = asMap(raw);
  if (Object.keys(type).length === 0) return 'Unknown';
  const name = text(type['name']);
  if (name) return name;
  const nested = typeNameOf(type['ofType']);
  const kind = text(type['kind']);
  if (!nested) return kind || 'Unknown';
  if (kind === 'NON_NULL') return `${nested}!`;
  if (kind === 'LIST') return `[${nested}]`;
  return nested;
};
const inputValueFrom = (raw: unknown): GraphqlInputValue => {
  const map = asMap(raw);
  return {
    name: text(map['name']),
    type: typeNameOf(map['type']),
    defaultValue: text(map['defaultValue']),
    description: text(map['description']),
  };
};
const namedRefs = (raw: unknown): string[] => {
  const out: string[] = [];
  for (const item of asList(raw)) {
    if (!item) continue;
    const name = typeof item === 'string' ? item : text(asMap(item)['name']);
    if (name) out.push(name);
  }
  return out;
};

export function makeGraphqlType(partial: {
  name: string;
  kind: string;
  fields?: GraphqlField[];
  inputFieldValues?: GraphqlInputValue[];
  enumValues?: string[];
  description?: string;
  interfaces?: string[];
  possibleTypes?: string[];
}): GraphqlType {
  const inputFieldValues = partial.inputFieldValues ?? [];
  return {
    name: partial.name,
    kind: partial.kind,
    fields: partial.fields ?? [],
    inputFields: inputFieldValues.map((field) => field.name),
    inputFieldValues,
    enumValues: partial.enumValues ?? [],
    description: partial.description ?? '',
    interfaces: partial.interfaces ?? [],
    possibleTypes: partial.possibleTypes ?? [],
    effectiveInputFields: inputFieldValues,
  };
}

export function schemaFromIntrospection(response: unknown): GraphqlSchema {
  const root = asMap(response);
  const data = asMap(root['data']);
  const schema = asMap((Object.keys(data).length > 0 ? data : root)['__schema']);
  if (Object.keys(schema).length === 0) {
    throw new GraphqlSchemaException(
      'The response does not contain GraphQL introspection data.',
    );
  }
  const types: Record<string, GraphqlType> = {};
  for (const rawType of asList(schema['types'])) {
    const type = asMap(rawType);
    const name = text(type['name']);
    const kind = text(type['kind']);
    if (!name || name.startsWith('__')) continue;
    const fields: GraphqlField[] = [];
    for (const rawField of asList(type['fields'])) {
      const fieldMap = asMap(rawField);
      if (Object.keys(fieldMap).length === 0) continue;
      const argValues = asList(fieldMap['args'])
        .map(inputValueFrom)
        .filter((arg) => arg.name);
      fields.push(
        makeField({
          name: text(fieldMap['name']),
          type: typeNameOf(fieldMap['type']),
          parent: name,
          args: argValues.map((arg) => arg.name),
          argValues,
          description: text(fieldMap['description']),
          isDeprecated: fieldMap['isDeprecated'] === true,
          deprecationReason: text(fieldMap['deprecationReason']),
        }),
      );
    }
    const inputFieldValues = asList(type['inputFields'])
      .map(inputValueFrom)
      .filter((field) => field.name);
    types[name] = makeGraphqlType({
      name,
      kind,
      fields,
      inputFieldValues,
      enumValues: asList(type['enumValues'])
        .map((value) => text(asMap(value)['name']))
        .filter(Boolean),
      description: text(type['description']),
      interfaces: namedRefs(type['interfaces']),
      possibleTypes: namedRefs(type['possibleTypes']),
    });
  }
  return {
    queryType: text(asMap(schema['queryType'])['name']),
    mutationType: text(asMap(schema['mutationType'])['name']),
    subscriptionType: text(asMap(schema['subscriptionType'])['name']),
    types,
  };
}

export function schemaRootTypeName(
  schema: GraphqlSchema,
  type: GraphqlOperationType,
): string {
  if (type === 'mutation') return schema.mutationType;
  if (type === 'subscription') return schema.subscriptionType;
  return schema.queryType;
}

export function schemaRootType(
  schema: GraphqlSchema,
  type: GraphqlOperationType,
): GraphqlType | null {
  const name = schemaRootTypeName(schema, type);
  return name ? schema.types[name] ?? null : null;
}

export function schemaRootFields(
  schema: GraphqlSchema,
  type: GraphqlOperationType,
): GraphqlField[] {
  return schemaRootType(schema, type)?.fields ?? [];
}

export function schemaTypeCount(schema: GraphqlSchema): number {
  return Object.keys(schema.types).length;
}

export function schemaToMonacoPayload(schema: GraphqlSchema) {
  const fields: Record<string, GraphqlField> = {};
  const addType = (name: string) => {
    const type = schema.types[name];
    if (!type) return;
    for (const field of type.fields) fields[field.name] ??= field;
  };
  addType(schema.queryType);
  addType(schema.mutationType);
  addType(schema.subscriptionType);
  for (const type of Object.values(schema.types)) {
    for (const field of type.fields) fields[field.name] ??= field;
  }
  return {
    roots: {
      query: schema.queryType,
      mutation: schema.mutationType,
      subscription: schema.subscriptionType,
    },
    types: Object.values(schema.types).map((type) => ({
      name: type.name,
      kind: type.kind,
      description: type.description,
      fields: type.fields.map((field) => ({
        name: field.name,
        type: field.type,
        description: field.description,
        args: field.argValues.map((arg) => ({
          name: arg.name,
          type: arg.type,
          defaultValue: arg.defaultValue,
          description: arg.description,
        })),
        isDeprecated: field.isDeprecated,
        ...(field.deprecationReason
          ? { deprecationReason: field.deprecationReason }
          : {}),
      })),
      inputFields: type.effectiveInputFields.map((field) => ({
        name: field.name,
        type: field.type,
        defaultValue: field.defaultValue,
        description: field.description,
      })),
      enumValues: type.enumValues,
      interfaces: type.interfaces,
      possibleTypes: type.possibleTypes,
    })),
    fields: Object.values(fields).map((field) => ({
      name: field.name,
      detail: field.type,
      ...(field.parent ? { parent: field.parent } : {}),
      ...(field.args.length ? { args: field.args } : {}),
      ...(field.description ? { description: field.description } : {}),
      ...(field.isDeprecated ? { isDeprecated: true } : {}),
    })),
    enums: Object.values(schema.types)
      .filter((type) => type.enumValues.length > 0)
      .map((type) => ({ name: type.name, values: type.enumValues })),
  };
}

export const graphqlIntrospectionQuery = `query HtkSchemaIntrospection {
  __schema {
    queryType { name }
    mutationType { name }
    subscriptionType { name }
    types {
      kind
      name
      description
      fields(includeDeprecated: true) {
        name
        description
        isDeprecated
        deprecationReason
        args {
          name
          description
          type { ...TypeRef }
          defaultValue
        }
        type { ...TypeRef }
      }
      inputFields {
        name
        description
        type { ...TypeRef }
        defaultValue
      }
      interfaces { kind name }
      possibleTypes { kind name }
      enumValues(includeDeprecated: true) {
        name
        description
        isDeprecated
        deprecationReason
      }
    }
  }
}
fragment TypeRef on __Type {
  kind
  name
  ofType {
    kind
    name
    ofType {
      kind
      name
      ofType {
        kind
        name
        ofType {
          kind
          name
          ofType { kind name ofType { kind name ofType { kind name } } }
        }
      }
    }
  }
}
`;

// ---------------------------------------------------------------------------
// SDL parser
// ---------------------------------------------------------------------------

type SdlTokenKind = 'name' | 'punctuator' | 'string' | 'number' | 'eof';
interface SdlToken {
  kind: SdlTokenKind;
  value: string;
  start: number;
  end: number;
}

function tokenizeSdl(source: string): SdlToken[] {
  const tokens: SdlToken[] = [];
  let offset = 0;
  const isNameStart = (c: number) =>
    (c >= 0x41 && c <= 0x5a) ||
    (c >= 0x61 && c <= 0x7a) ||
    c === 0x5f;
  const isNameContinue = (c: number) =>
    isNameStart(c) || (c >= 0x30 && c <= 0x39);
  const blockStringValue = (raw: string) => {
    const lines = raw.split(/\r\n|[\n\r]/g);
    let commonIndent: number | null = null;
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      const indent = line.search(/\S/);
      if (indent === -1) continue;
      if (commonIndent === null || indent < commonIndent) commonIndent = indent;
    }
    if (commonIndent) {
      for (let i = 1; i < lines.length; i++) {
        lines[i] = lines[i].slice(commonIndent);
      }
    }
    while (lines.length > 0 && lines[0].trim() === '') lines.shift();
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
    return lines.join('\n');
  };
  while (true) {
    while (offset < source.length) {
      const c = source.charCodeAt(offset);
      if (
        c === 0x20 ||
        c === 0x09 ||
        c === 0x0a ||
        c === 0x0d ||
        c === 0x2c ||
        c === 0xfeff
      ) {
        offset++;
        continue;
      }
      if (c === 0x23) {
        while (
          offset < source.length &&
          source.charCodeAt(offset) !== 0x0a &&
          source.charCodeAt(offset) !== 0x0d
        ) {
          offset++;
        }
        continue;
      }
      break;
    }
    if (offset >= source.length) {
      tokens.push({ kind: 'eof', value: '', start: offset, end: offset });
      return tokens;
    }
    if (tokens.length >= 200000) {
      throw new GraphqlSchemaException('The schema document is too large to parse.');
    }
    const start = offset;
    const ch = source[offset];
    if (ch === '"') {
      if (source.startsWith('"""', offset)) {
        offset += 3;
        let raw = '';
        let closed = false;
        while (offset < source.length) {
          if (source.startsWith('\\"""', offset)) {
            raw += '"""';
            offset += 4;
            continue;
          }
          if (source.startsWith('"""', offset)) {
            offset += 3;
            closed = true;
            break;
          }
          raw += source[offset++];
        }
        if (!closed) throw new GraphqlSchemaException('Unterminated block string in the schema.');
        tokens.push({
          kind: 'string',
          value: blockStringValue(raw),
          start,
          end: offset,
        });
        continue;
      }
      offset++;
      let value = '';
      let closed = false;
      while (offset < source.length) {
        const c = source[offset++];
        if (c === '"') {
          closed = true;
          break;
        }
        if (c === '\\') {
          if (offset >= source.length) break;
          const esc = source[offset++];
          value +=
            esc === 'n'
              ? '\n'
              : esc === 'r'
                ? '\r'
                : esc === 't'
                  ? '\t'
                  : esc === 'b'
                    ? '\b'
                    : esc === 'f'
                      ? '\f'
                      : esc === 'u'
                        ? String.fromCharCode(
                            parseInt(source.slice(offset, offset + 4), 16) || 0,
                          )
                        : esc;
          if (esc === 'u') offset += 4;
          continue;
        }
        value += c;
      }
      if (!closed) throw new GraphqlSchemaException('Unterminated string in the schema.');
      tokens.push({ kind: 'string', value, start, end: offset });
      continue;
    }
    if (isNameStart(source.charCodeAt(offset))) {
      offset++;
      while (offset < source.length && isNameContinue(source.charCodeAt(offset))) {
        offset++;
      }
      tokens.push({
        kind: 'name',
        value: source.slice(start, offset),
        start,
        end: offset,
      });
      continue;
    }
    if (/[0-9-]/.test(ch)) {
      const match = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(
        source.slice(offset),
      );
      if (!match) throw new GraphqlSchemaException('Invalid number in the schema.');
      offset += match[0].length;
      tokens.push({
        kind: 'number',
        value: match[0],
        start,
        end: offset,
      });
      continue;
    }
    if ('!$&():=@[]{|}'.includes(ch)) {
      offset++;
      tokens.push({
        kind: 'punctuator',
        value: ch,
        start,
        end: offset,
      });
      continue;
    }
    throw new GraphqlSchemaException(`Unexpected character '${ch}' in the schema.`);
  }
}

export function parseGraphqlSdl(source: string): GraphqlSchema {
  let tokens: SdlToken[];
  try {
    tokens = tokenizeSdl(source);
  } catch (error) {
    if (error instanceof GraphqlSchemaException) throw error;
    throw new GraphqlSchemaException(
      error instanceof Error ? error.message : String(error),
    );
  }
  let index = 0;
  let queryType = '';
  let mutationType = '';
  let subscriptionType = '';
  const types: Record<string, GraphqlType> = {};
  const peek = () => tokens[index];
  const acceptName = (name: string) => {
    if (peek().kind === 'name' && peek().value === name) {
      index++;
      return true;
    }
    return false;
  };
  const acceptPunct = (value: string) => {
    if (peek().kind === 'punctuator' && peek().value === value) {
      index++;
      return true;
    }
    return false;
  };
  const fail = (message: string): never => {
    throw new GraphqlSchemaException(message);
  };
  const expectName = (expected?: string) => {
    const token = peek();
    if (token.kind !== 'name' || (expected && token.value !== expected)) {
      fail(`Expected ${expected ?? 'a name'} in the schema.`);
    }
    index++;
    return token.value;
  };
  const expectPunct = (value: string) => {
    if (!acceptPunct(value)) fail(`Expected '${value}' in the schema.`);
  };
  const skipDirectives = () => {
    while (acceptPunct('@')) {
      expectName();
      if (peek().kind === 'punctuator' && peek().value === '(') {
        skipBalanced('(', ')');
      }
    }
  };
  const skipBalanced = (open: string, close: string) => {
    expectPunct(open);
    let depth = 1;
    while (depth > 0) {
      if (peek().kind === 'eof') fail(`Unterminated '${open}' in the schema.`);
      if (acceptPunct(open)) depth++;
      else if (acceptPunct(close)) depth--;
      else index++;
    }
  };
  const parseTypeRef = (): string => {
    let result: string;
    if (acceptPunct('[')) {
      result = `[${parseTypeRef()}]`;
      expectPunct(']');
    } else {
      result = expectName();
    }
    if (acceptPunct('!')) result += '!';
    return result;
  };
  const skipValue = () => {
    const token = peek();
    if (token.kind === 'string' || token.kind === 'number' || token.kind === 'name') {
      index++;
      return;
    }
    if (acceptPunct('$')) {
      expectName();
      return;
    }
    if (acceptPunct('[')) {
      while (!acceptPunct(']')) {
        if (peek().kind === 'eof') fail('Unterminated list value in the schema.');
        skipValue();
      }
      return;
    }
    if (acceptPunct('{')) {
      while (!acceptPunct('}')) {
        if (peek().kind === 'eof') fail('Unterminated object value in the schema.');
        if (peek().kind === 'name' || peek().kind === 'string') index++;
        expectPunct(':');
        skipValue();
      }
      return;
    }
    fail('Expected a value in the schema.');
  };
  const parseDefault = (): string => {
    if (!acceptPunct('=')) return '';
    const start = peek().start;
    skipValue();
    const end = tokens[index - 1]?.end ?? start;
    return source.slice(start, end).trim();
  };
  const parseDescription = (): string => {
    if (peek().kind === 'string') return tokens[index++].value;
    return '';
  };
  const parseArguments = (): GraphqlInputValue[] => {
    if (!acceptPunct('(')) return [];
    const args: GraphqlInputValue[] = [];
    while (!acceptPunct(')')) {
      if (peek().kind === 'eof') fail("Unterminated argument list in the schema.");
      const description = parseDescription();
      const name = expectName();
      expectPunct(':');
      const type = parseTypeRef();
      const defaultValue = parseDefault();
      skipDirectives();
      args.push({ name, type, defaultValue, description });
    }
    return args;
  };
  const parseDirectiveUsage = () => {
    const directives: Record<string, Record<string, string>> = {};
    while (acceptPunct('@')) {
      const name = expectName();
      const args: Record<string, string> = {};
      if (acceptPunct('(')) {
        while (!acceptPunct(')')) {
          const key = expectName();
          expectPunct(':');
          const start = peek().start;
          skipValue();
          args[key] = source.slice(start, tokens[index - 1]?.end ?? start).trim();
        }
      }
      directives[name] = args;
    }
    return directives;
  };

  try {
    while (peek().kind !== 'eof') {
      const description = parseDescription();
      const extend = acceptName('extend');
      const keyword = peek().kind === 'name' ? peek().value : '';
      if (keyword === 'schema') {
        index++;
        skipDirectives();
        expectPunct('{');
        while (!acceptPunct('}')) {
          const op = expectName();
          expectPunct(':');
          const typeName = expectName();
          if (op === 'query') queryType = typeName;
          else if (op === 'mutation') mutationType = typeName;
          else if (op === 'subscription') subscriptionType = typeName;
        }
        continue;
      }
      if (keyword === 'scalar') {
        index++;
        const name = expectName();
        skipDirectives();
        const existing = types[name];
        types[name] = makeGraphqlType({
          name,
          kind: 'SCALAR',
          description: description || existing?.description || '',
        });
        continue;
      }
      if (keyword === 'type' || keyword === 'interface') {
        index++;
        const kind = keyword === 'type' ? 'OBJECT' : 'INTERFACE';
        const name = expectName();
        const interfaces: string[] = [];
        if (acceptName('implements')) {
          acceptPunct('&');
          do {
            if (peek().kind === 'name') interfaces.push(expectName());
            else break;
          } while (acceptPunct('&'));
        }
        skipDirectives();
        const existing = types[name];
        const fields: GraphqlField[] = existing ? [...existing.fields] : [];
        if (acceptPunct('{')) {
          while (!acceptPunct('}')) {
            if (peek().kind === 'eof') fail('Unterminated object type in the schema.');
            const fieldDescription = parseDescription();
            const fieldName = expectName();
            const argValues = parseArguments();
            expectPunct(':');
            const type = parseTypeRef();
            const directives = parseDirectiveUsage();
            const deprecated = directives['deprecated'];
            const field = makeField({
              name: fieldName,
              type,
              parent: name,
              args: argValues.map((arg) => arg.name),
              argValues,
              description: fieldDescription,
              isDeprecated: deprecated !== undefined,
              deprecationReason: deprecated?.['reason']
                ? deprecated['reason'].replace(/^"|"$/g, '')
                : '',
            });
            const pos = fields.findIndex((item) => item.name === fieldName);
            if (pos >= 0) fields[pos] = field;
            else fields.push(field);
          }
        }
        types[name] = makeGraphqlType({
          name,
          kind,
          fields,
          description: description || existing?.description || '',
          interfaces: [...new Set([...(existing?.interfaces ?? []), ...interfaces])],
          possibleTypes: existing?.possibleTypes ?? [],
        });
        continue;
      }
      if (keyword === 'input') {
        index++;
        const name = expectName();
        skipDirectives();
        const existing = types[name];
        const inputFields = existing ? [...existing.inputFieldValues] : [];
        if (acceptPunct('{')) {
          while (!acceptPunct('}')) {
            if (peek().kind === 'eof') fail('Unterminated input type in the schema.');
            const fieldDescription = parseDescription();
            const fieldName = expectName();
            expectPunct(':');
            const type = parseTypeRef();
            const defaultValue = parseDefault();
            skipDirectives();
            const value = {
              name: fieldName,
              type,
              defaultValue,
              description: fieldDescription,
            };
            const pos = inputFields.findIndex((item) => item.name === fieldName);
            if (pos >= 0) inputFields[pos] = value;
            else inputFields.push(value);
          }
        }
        types[name] = makeGraphqlType({
          name,
          kind: 'INPUT_OBJECT',
          inputFieldValues: inputFields,
          description: description || existing?.description || '',
        });
        continue;
      }
      if (keyword === 'enum') {
        index++;
        const name = expectName();
        skipDirectives();
        const existing = types[name];
        const values = existing ? [...existing.enumValues] : [];
        if (acceptPunct('{')) {
          while (!acceptPunct('}')) {
            if (peek().kind === 'eof') fail('Unterminated enum type in the schema.');
            parseDescription();
            const value = expectName();
            skipDirectives();
            if (!values.includes(value)) values.push(value);
          }
        }
        types[name] = makeGraphqlType({
          name,
          kind: 'ENUM',
          enumValues: values,
          description: description || existing?.description || '',
        });
        continue;
      }
      if (keyword === 'union') {
        index++;
        const name = expectName();
        skipDirectives();
        const existing = types[name];
        const possible = existing ? [...existing.possibleTypes] : [];
        if (acceptPunct('=')) {
          acceptPunct('|');
          do {
            if (peek().kind === 'name') possible.push(expectName());
            else break;
            acceptPunct('|');
          } while (peek().kind === 'name');
        }
        types[name] = makeGraphqlType({
          name,
          kind: 'UNION',
          possibleTypes: possible,
          description: description || existing?.description || '',
        });
        continue;
      }
      if (keyword === 'directive') {
        index++;
        expectPunct('@');
        expectName();
        parseArguments();
        acceptName('repeatable');
        expectName('on');
        acceptPunct('|');
        while (peek().kind === 'name') {
          index++;
          if (!acceptPunct('|')) break;
        }
        continue;
      }
      if (extend && (keyword === 'type' || keyword === 'interface' || keyword === 'input' || keyword === 'enum' || keyword === 'union' || keyword === 'scalar')) {
        // Handled above because `extend` was consumed and keyword is still next.
        continue;
      }
      if (!keyword) {
        fail(`Unexpected token '${peek().value}' in the schema.`);
      }
      fail(`Unsupported SDL definition '${keyword}' in the schema.`);
    }
  } catch (error) {
    if (error instanceof GraphqlSchemaException) throw error;
    throw new GraphqlSchemaException(
      error instanceof Error ? error.message : String(error),
    );
  }

  if (!queryType) {
    if (types['Query'] && types['Query'].kind === 'OBJECT') queryType = 'Query';
  }
  if (!mutationType && types['Mutation']?.kind === 'OBJECT') {
    mutationType = 'Mutation';
  }
  if (!subscriptionType && types['Subscription']?.kind === 'OBJECT') {
    subscriptionType = 'Subscription';
  }
  return { queryType, mutationType, subscriptionType, types };
}

export async function loadGraphqlSchemaDocument(
  text: string,
): Promise<GraphqlSchema> {
  let trimmed = text;
  for (;;) {
    const next = trimmed.replace(/^\uFEFF/, '').trim();
    if (next === trimmed) break;
    trimmed = next;
  }
  if (!trimmed) {
    throw new GraphqlSchemaException('The schema document is empty.');
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let decoded: unknown;
    let isJson = false;
    try {
      decoded = JSON.parse(trimmed);
      isJson = true;
    } catch (jsonError) {
      try {
        return parseGraphqlSdl(trimmed);
      } catch (sdlError) {
        throw new GraphqlSchemaException(
          `The schema document is not valid JSON (${jsonError instanceof Error ? jsonError.message : String(jsonError)}) or valid GraphQL SDL (${sdlError instanceof Error ? sdlError.message : String(sdlError)})`,
        );
      }
    }
    if (isJson) {
      try {
        return schemaFromIntrospection(decoded);
      } catch (introspectionError) {
        try {
          return parseGraphqlSdl(trimmed);
        } catch (sdlError) {
          throw new GraphqlSchemaException(
            `The JSON document is not a GraphQL introspection response (${introspectionError instanceof Error ? introspectionError.message : String(introspectionError)}) and is not valid GraphQL SDL (${sdlError instanceof Error ? sdlError.message : String(sdlError)})`,
          );
        }
      }
    }
  }
  try {
    return parseGraphqlSdl(trimmed);
  } catch (error) {
    if (error instanceof GraphqlSchemaException) throw error;
    throw new GraphqlSchemaException(
      `Could not parse the GraphQL schema document: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function schemaToSdl(schema: GraphqlSchema): string {
  const out: string[] = [];
  if (schema.queryType) out.push(`schema {\n  query: ${schema.queryType}`);
  if (schema.mutationType) out.push(`  mutation: ${schema.mutationType}`);
  if (schema.subscriptionType) out.push(`  subscription: ${schema.subscriptionType}`);
  if (schema.queryType) out.push('}');
  for (const type of Object.values(schema.types)) {
    if (type.description) out.push(`"""\n${type.description}\n"""`);
    if (type.kind === 'SCALAR') {
      out.push(`scalar ${type.name}`);
    } else if (type.kind === 'ENUM') {
      out.push(`enum ${type.name} {\n${type.enumValues.map((v) => `  ${v}`).join('\n')}\n}`);
    } else if (type.kind === 'UNION') {
      out.push(`union ${type.name} = ${type.possibleTypes.join(' | ')}`);
    } else if (type.kind === 'INPUT_OBJECT') {
      out.push(
        `input ${type.name} {\n${type.effectiveInputFields
          .map(
            (field) =>
              `  ${field.name}: ${field.type}${field.defaultValue ? ` = ${field.defaultValue}` : ''}`,
          )
          .join('\n')}\n}`,
      );
    } else {
      const keyword = type.kind === 'INTERFACE' ? 'interface' : 'type';
      const implementsText =
        type.interfaces.length > 0 ? ` implements ${type.interfaces.join(' & ')}` : '';
      const fields = type.fields.map((field) => {
        const args =
          field.argValues.length > 0
            ? `(${field.argValues
                .map(
                  (arg) =>
                    `${arg.name}: ${arg.type}${arg.defaultValue ? ` = ${arg.defaultValue}` : ''}`,
                )
                .join(', ')})`
            : '';
        return `  ${field.name}${args}: ${field.type}${field.isDeprecated ? ' @deprecated' : ''}`;
      });
      out.push(`${keyword} ${type.name}${implementsText} {\n${fields.join('\n')}\n}`);
    }
  }
  return out.join('\n\n') + '\n';
}

// ---------------------------------------------------------------------------
// Query validation
// ---------------------------------------------------------------------------

export interface GraphqlQueryFinding {
  code: string;
  message: string;
  isError: boolean;
}

export interface GraphqlQueryValidation {
  findings: GraphqlQueryFinding[];
  hasErrors: boolean;
  isValid: boolean;
  firstError: GraphqlQueryFinding | null;
}

export function validateGraphqlQuery({
  query,
  operationName,
  schema,
}: {
  query: string;
  operationName?: string | null;
  schema?: GraphqlSchema | null;
}): GraphqlQueryValidation {
  const findings: GraphqlQueryFinding[] = [];
  if (!query.trim()) {
    findings.push({
      code: 'empty_query',
      message: 'The GraphQL query is empty.',
      isError: true,
    });
    return finalizeValidation(findings);
  }
  const requested = operationName?.trim() ?? '';
  const document = parseGraphqlSelection(query, {
    operationName: requested || null,
  });
  if (document.error) {
    const operations = parseGraphqlOperations(query);
    const message = document.error;
    let code = 'syntax_error';
    if (operations.length > 1 && !requested) code = 'multiple_operations';
    else if (
      requested &&
      operations.length > 0 &&
      !operations.some((op) => op.name === requested)
    ) {
      code = 'unknown_operation';
    } else if (message.includes('does not contain an operation')) {
      code = 'missing_operation';
    }
    findings.push({ code, message, isError: true });
    return finalizeValidation(findings);
  }
  if (schema && document.operation) {
    // Inline port of the schema traversal validator.
    const maxDepth = 32;
    const maxFieldVisits = 2000;
    const maxFindings = 100;
    const builtInScalars = new Set(['String', 'Int', 'Float', 'Boolean', 'ID']);
    const fieldMaps: Record<string, Record<string, GraphqlField>> = {};
    const activeFragments = new Set<string>();
    let fieldVisits = 0;
    let truncated = false;
    const addFinding = (code: string, message: string, isError = true) => {
      if (truncated) return;
      if (findings.length >= maxFindings) {
        truncate(`the finding limit (${maxFindings})`);
        return;
      }
      findings.push({ code, message, isError });
    };
    const truncate = (reason: string) => {
      if (truncated) return;
      truncated = true;
      findings.push({
        code: 'validation_truncated',
        message: `Query validation stopped at ${reason}.`,
        isError: false,
      });
    };
    const fieldMap = (type: GraphqlType) =>
      (fieldMaps[type.name] ??= Object.fromEntries(
        type.fields.map((field) => [field.name, field]),
      ));
    const possibleTypesOf = (type: GraphqlType) => {
      const possible = new Set<string>();
      if (type.kind === 'OBJECT') possible.add(type.name);
      for (const name of type.possibleTypes) possible.add(name);
      for (const candidate of Object.values(schema.types)) {
        if (candidate.kind !== 'OBJECT') continue;
        if (candidate.interfaces.includes(type.name)) possible.add(candidate.name);
      }
      return possible;
    };
    const conditionCanApply = (parent: GraphqlType, condition: GraphqlType) => {
      if (parent.name === condition.name) return true;
      if (parent.kind === 'OBJECT' && condition.kind === 'OBJECT') return false;
      if (parent.kind === 'OBJECT') {
        if (parent.interfaces.includes(condition.name)) return true;
        const possible = possibleTypesOf(condition);
        return possible.size === 0 || possible.has(parent.name);
      }
      const parentPossible = possibleTypesOf(parent);
      if (condition.kind === 'OBJECT') {
        return parentPossible.size === 0 || parentPossible.has(condition.name);
      }
      const conditionPossible = possibleTypesOf(condition);
      if (parentPossible.size === 0 || conditionPossible.size === 0) return true;
      return [...parentPossible].some((name) => conditionPossible.has(name));
    };
    const namedTypeOf = (ref: string) =>
      ref.replace(/[\[\]!\s]/g, '');
    const walkSelections = (
      parent: GraphqlType,
      selections: GraphqlSelectionNode[],
      depth: number,
    ) => {
      if (truncated) return;
      if (depth > maxDepth) {
        truncate(`the depth limit (${maxDepth})`);
        return;
      }
      for (const node of selections) {
        if (truncated) return;
        if (node.kind === 'field') {
          fieldVisits++;
          if (fieldVisits > maxFieldVisits) {
            truncate(`the field limit (${maxFieldVisits})`);
            return;
          }
          if (node.name === '__typename' || node.name.startsWith('__')) continue;
          const field = fieldMap(parent)[node.name];
          if (!field) {
            addFinding(
              'unknown_field',
              `Unknown field '${node.name}' on type '${parent.name}'.`,
            );
            continue;
          }
          const knownArgs = new Set(field.effectiveArgNames);
          const seenArgs = new Set<string>();
          for (const argName of node.argumentNames) {
            if (seenArgs.has(argName)) continue;
            seenArgs.add(argName);
            if (!knownArgs.has(argName)) {
              addFinding(
                'unknown_argument',
                `Unknown argument '${argName}' on field '${parent.name}.${node.name}'.`,
              );
            }
          }
          const named = namedTypeOf(field.type);
          const namedType = schema.types[named];
          if (!namedType) {
            if (builtInScalars.has(named) && node.selections.length > 0) {
              addFinding(
                'unexpected_selection',
                `Field '${node.name}' of type '${named}' must not have a selection since '${named}' has no subfields.`,
              );
            }
            continue;
          }
          if (
            namedType.kind === 'OBJECT' ||
            namedType.kind === 'INTERFACE' ||
            namedType.kind === 'UNION'
          ) {
            if (node.selections.length === 0) {
              addFinding(
                'missing_selection',
                `Field '${node.name}' of type '${named}' must have a selection of subfields.`,
              );
              continue;
            }
            walkSelections(namedType, node.selections, depth + 1);
          } else if (
            namedType.kind === 'SCALAR' ||
            namedType.kind === 'ENUM' ||
            namedType.kind === 'INPUT_OBJECT'
          ) {
            if (node.selections.length > 0) {
              addFinding(
                'unexpected_selection',
                `Field '${node.name}' of type '${named}' must not have a selection since '${named}' has no subfields.`,
              );
            }
          }
        } else if (node.kind === 'inline') {
          if (!node.typeCondition) {
            walkSelections(parent, node.selections, depth + 1);
            continue;
          }
          const conditionType = schema.types[node.typeCondition];
          if (!conditionType) {
            addFinding(
              'unknown_type',
              `Unknown type '${node.typeCondition}' in fragment type condition.`,
            );
            continue;
          }
          if (!conditionCanApply(parent, conditionType)) {
            addFinding(
              'fragment_type_mismatch',
              `Fragment on type '${node.typeCondition}' cannot be spread within type '${parent.name}'.`,
            );
          }
          walkSelections(conditionType, node.selections, depth + 1);
        } else {
          const fragment = document.fragments[node.name];
          if (!fragment) {
            addFinding(
              'unknown_fragment',
              `The query references unknown fragment '${node.name}'.`,
            );
            continue;
          }
          if (activeFragments.has(node.name)) continue;
          activeFragments.add(node.name);
          try {
            const conditionType = schema.types[fragment.typeCondition];
            if (!conditionType) {
              addFinding(
                'unknown_type',
                `Fragment '${node.name}' has unknown type condition '${fragment.typeCondition}'.`,
              );
              continue;
            }
            if (!conditionCanApply(parent, conditionType)) {
              addFinding(
                'fragment_type_mismatch',
                `Fragment '${node.name}' on type '${fragment.typeCondition}' cannot be spread within type '${parent.name}'.`,
              );
            }
            walkSelections(conditionType, fragment.selections, depth + 1);
          } finally {
            activeFragments.delete(node.name);
          }
        }
      }
    };

    const op = document.operation;
    const rootName = schemaRootTypeName(schema, op.type);
    if (!rootName) {
      addFinding(
        'missing_root_type',
        `The schema does not define a ${op.type} root type.`,
      );
    } else {
      const root = schema.types[rootName];
      if (!root) {
        addFinding(
          'missing_root_type',
          `The schema does not describe root type '${rootName}'.`,
        );
      } else if (root.kind !== 'OBJECT') {
        addFinding('invalid_root_type', `Root type '${rootName}' is not an object type.`);
      } else {
        walkSelections(root, op.selections, 0);
      }
    }
  }
  return finalizeValidation(findings);
}

function finalizeValidation(
  findings: GraphqlQueryFinding[],
): GraphqlQueryValidation {
  const hasErrors = findings.some((finding) => finding.isError);
  return {
    findings,
    hasErrors,
    isValid: !hasErrors,
    firstError: findings.find((finding) => finding.isError) ?? null,
  };
}

// ---------------------------------------------------------------------------
// Response validation
// ---------------------------------------------------------------------------

export type GraphqlResponseSeverity = 'pass' | 'warning' | 'error';

export interface GraphqlResponseFinding {
  code: string;
  severity: GraphqlResponseSeverity;
  message: string;
  details: string[];
  path: string;
}

export interface GraphqlResponseValidation {
  findings: GraphqlResponseFinding[];
  hasFindings: boolean;
  severity: GraphqlResponseSeverity;
  label: string;
  summary: string;
}

function summarizeResponseFindings(
  findings: GraphqlResponseFinding[],
): GraphqlResponseValidation {
  const severity = findings.some((f) => f.severity === 'error')
    ? 'error'
    : findings.some((f) => f.severity === 'warning')
      ? 'warning'
      : 'pass';
  const errors = findings.filter((f) => f.severity === 'error').length;
  const warnings = findings.filter((f) => f.severity === 'warning').length;
  return {
    findings,
    hasFindings: findings.length > 0,
    severity,
    label: severity === 'pass' ? 'Pass' : severity === 'warning' ? 'Warning' : 'Fail',
    summary:
      errors > 0
        ? errors === 1
          ? '1 issue found.'
          : `${errors} issues found.`
        : warnings > 0
          ? warnings === 1
            ? '1 warning.'
            : `${warnings} warnings.`
          : 'Response envelope is valid.',
  };
}

const countLabel = (count: number, noun: string) =>
  `${count} ${noun}${count === 1 ? '' : 's'}`;

export interface GraphqlResponseErrorInfo {
  message: string;
  code: string;
  path: Array<string | number>;
  locations: Array<{ line: number; column: number }>;
  extensions: Record<string, unknown> | null;
}

export interface GraphqlResponseEnvelope {
  hasData: boolean;
  hasErrors: boolean;
  data: unknown;
  rawErrors: unknown[] | null;
  errors: GraphqlResponseErrorInfo[];
  extensions: Record<string, unknown> | null;
}

function graphqlErrorInfo(raw: unknown): GraphqlResponseErrorInfo {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      message: String(raw),
      code: '',
      path: [],
      locations: [],
      extensions: null,
    };
  }
  const record = raw as Record<string, unknown>;
  const message =
    typeof record['message'] === 'string' && record['message']
      ? record['message']
      : 'Unknown GraphQL error';
  const path = Array.isArray(record['path'])
    ? record['path'].filter(
        (part): part is string | number =>
          typeof part === 'string' || typeof part === 'number',
      )
    : [];
  const locations = Array.isArray(record['locations'])
    ? record['locations']
        .map((location) => {
          const map = asMap(location);
          const line = map['line'];
          const column = map['column'];
          return typeof line === 'number' && typeof column === 'number'
            ? { line, column }
            : null;
        })
        .filter((location): location is { line: number; column: number } => !!location)
    : [];
  const extensions = asMap(record['extensions']);
  const extensionMap = Object.keys(extensions).length > 0 ? extensions : null;
  const code =
    extensionMap && typeof extensionMap['code'] === 'string'
      ? extensionMap['code']
      : '';
  return { message, code, path, locations, extensions: extensionMap };
}

function describeGraphqlError(raw: unknown): string {
  const info = graphqlErrorInfo(raw);
  const details: string[] = [];
  if (info.code) details.push(info.code);
  if (info.path.length > 0) {
    details.push(`path: ${info.path.map((part) => `${part}`).join('.')}`);
  }
  if (info.locations.length > 0) {
    details.push(
      `location: ${info.locations
        .map((location) => `${location.line}:${location.column}`)
        .join(', ')}`,
    );
  }
  if (info.extensions) {
    const extra = Object.fromEntries(
      Object.entries(info.extensions).filter(([key]) => key !== 'code'),
    );
    if (Object.keys(extra).length > 0) {
      details.push(`extensions: ${JSON.stringify(extra)}`);
    }
  }
  return details.length > 0
    ? `${info.message} (${details.join('; ')})`
    : info.message;
}

function decodeGraphqlResponseText(body: string | Uint8Array): string {
  if (typeof body === 'string') return body;
  try {
    return new TextDecoder('utf-8', { fatal: false }).decode(body);
  } catch {
    return '';
  }
}

export function parseGraphqlResponseEnvelope(body: string | Uint8Array): {
  envelope: GraphqlResponseEnvelope | null;
  error: 'invalid_json' | 'not_object' | null;
} {
  let decoded: unknown;
  try {
    decoded = JSON.parse(decodeGraphqlResponseText(body));
  } catch {
    return { envelope: null, error: 'invalid_json' };
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    return { envelope: null, error: 'not_object' };
  }
  const map = decoded as Record<string, unknown>;
  const hasData = Object.prototype.hasOwnProperty.call(map, 'data');
  const hasErrors = Object.prototype.hasOwnProperty.call(map, 'errors');
  const rawErrors = Array.isArray(map['errors']) ? (map['errors'] as unknown[]) : null;
  const extensionsMap = asMap(map['extensions']);
  const extensions =
    Object.keys(extensionsMap).length > 0 ? extensionsMap : null;
  return {
    error: null,
    envelope: {
      hasData,
      hasErrors,
      data: map['data'],
      rawErrors,
      errors: (rawErrors ?? []).map(graphqlErrorInfo),
      extensions,
    },
  };
}

export function validateGraphqlResponse({
  status,
  body,
  schema,
  query,
  operationName,
}: {
  status: number;
  /** UTF-8 body text or base64. */
  body: string | Uint8Array;
  schema?: GraphqlSchema | null;
  query?: string | null;
  operationName?: string | null;
}): GraphqlResponseValidation {
  const findings: GraphqlResponseFinding[] = [];
  const add = (
    code: string,
    severity: GraphqlResponseSeverity,
    message: string,
    details: string[] = [],
    path = '',
  ) => findings.push({ code, severity, message, details, path });

  if (status < 200 || status >= 300) {
    add('http_status', 'error', `HTTP ${status} is not a successful status.`);
  }
  const parsed = parseGraphqlResponseEnvelope(body);
  if (parsed.error === 'invalid_json') {
    add('invalid_json', 'error', 'The response body is not valid JSON.');
    return summarizeResponseFindings(findings);
  }
  if (parsed.error === 'not_object' || !parsed.envelope) {
    add('not_object', 'error', 'A GraphQL response must be a JSON object.');
    return summarizeResponseFindings(findings);
  }
  const envelope = parsed.envelope;
  const { hasData, hasErrors, data } = envelope;
  if (!hasData && !hasErrors) {
    add(
      'missing_data_and_errors',
      'error',
      'The response contains neither data nor errors.',
    );
  }
  if (hasErrors && envelope.rawErrors === null) {
    add('invalid_errors', 'error', 'The errors field is not an array.');
  }
  const errors = envelope.rawErrors ?? [];
  if (errors.length > 0) {
    const details = errors.map(describeGraphqlError);
    if (data != null) {
      add(
        'partial_success',
        'warning',
        `GraphQL returned data with ${countLabel(errors.length, 'error')}.`,
        details,
      );
    } else if (hasData) {
      add(
        'null_data_with_errors',
        'error',
        `GraphQL returned null data with ${countLabel(errors.length, 'error')}.`,
        details,
      );
    } else {
      add(
        'graphql_errors',
        'error',
        `GraphQL returned ${countLabel(errors.length, 'error')}.`,
        details,
      );
    }
  } else if (!hasData) {
    add('missing_data', 'error', 'The response contains no data field.');
  } else if (data == null) {
    add('null_data', 'error', 'GraphQL returned null data without errors.');
  }

  if (hasData && data != null && schema) {
    const document = parseGraphqlSelection(query ?? '', {
      operationName: operationName ?? null,
    });
    if (document.canValidate && document.operation) {
      const deep = validateGraphqlResponseData({
        schema,
        operation: document.operation,
        fragments: document.fragments,
        data,
      });
      findings.push(...deep);
    } else {
      add(
        'deep_validation_skipped',
        'warning',
        `Deep validation skipped: ${document.error ?? 'the query could not be parsed.'}`,
      );
    }
  }
  return summarizeResponseFindings(findings);
}

export function validateGraphqlResponseData({
  schema,
  operation,
  fragments,
  data,
}: {
  schema: GraphqlSchema;
  operation: GraphqlOperation;
  fragments: Record<string, GraphqlFragment>;
  data: unknown;
}): GraphqlResponseFinding[] {
  const findings: GraphqlResponseFinding[] = [];
  const maxDepth = 32;
  let visits = 0;
  const builtInScalars = new Set(['String', 'Int', 'Float', 'Boolean', 'ID']);
  const namedTypeOf = (ref: string) => ref.replace(/[\[\]!\s]/g, '');
  const isComposite = (type: GraphqlType | undefined) =>
    !!type &&
    (type.kind === 'OBJECT' || type.kind === 'INTERFACE' || type.kind === 'UNION');

  type FieldNode = Extract<GraphqlSelectionNode, { kind: 'field' }>;
  const expandSelections = (
    selections: GraphqlSelectionNode[],
    parent: GraphqlType,
    seenFragments: Set<string>,
  ): FieldNode[] => {
    const out: FieldNode[] = [];
    for (const node of selections) {
      if (node.kind === 'field') out.push(node);
      else if (node.kind === 'inline') {
        if (!node.typeCondition || node.typeCondition === parent.name) {
          out.push(...expandSelections(node.selections, parent, seenFragments));
        }
      } else {
        const fragment = fragments[node.name];
        if (!fragment || seenFragments.has(node.name)) continue;
        seenFragments.add(node.name);
        if (
          fragment.typeCondition === parent.name ||
          parent.kind !== 'OBJECT'
        ) {
          out.push(...expandSelections(fragment.selections, parent, seenFragments));
        }
        seenFragments.delete(node.name);
      }
    }
    return out;
  };

  const walk = (
    type: GraphqlType,
    selections: GraphqlSelectionNode[],
    value: unknown,
    path: string,
    depth: number,
  ) => {
    if (depth > maxDepth || value == null) return;
    if (Array.isArray(value)) {
      value.forEach((item, index) =>
        walk(type, selections, item, `${path}[${index}]`, depth + 1),
      );
      return;
    }
    if (!value || typeof value !== 'object') {
      findings.push({
        code: 'unexpected_shape',
        severity: 'error',
        message: `Expected an object for type '${type.name}'.`,
        details: [],
        path,
      });
      return;
    }
    const object = value as Record<string, unknown>;
    const map = Object.fromEntries(type.fields.map((f) => [f.name, f]));
    const nodes = expandSelections(selections, type, new Set());
    for (const node of nodes) {
      visits++;
      if (visits > 2000) {
        findings.push({
          code: 'validation_truncated',
          severity: 'warning',
          message: 'Response validation stopped at the field limit (2000).',
          details: [],
          path: '',
        });
        return;
      }
      if (node.name.startsWith('__')) continue;
      const key = node.alias ?? node.name;
      const field = map[node.name];
      if (!field) continue;
      if (!Object.prototype.hasOwnProperty.call(object, key)) {
        findings.push({
          code: 'missing_field',
          severity: 'warning',
          message: `Response is missing field '${key}'.`,
          details: [],
          path: path ? `${path}.${key}` : key,
        });
        continue;
      }
      const fieldValue = object[key];
      const named = namedTypeOf(field.type);
      const namedType = schema.types[named];
      const fieldPath = path ? `${path}.${key}` : key;
      if (fieldValue == null) continue;
      if (isComposite(namedType)) {
        if (node.selections.length > 0) {
          walk(namedType!, node.selections, fieldValue, fieldPath, depth + 1);
        } else if (Array.isArray(fieldValue)) {
          for (const item of fieldValue) {
            if (item && typeof item === 'object') {
              // No selection — nothing to compare.
            }
          }
        }
      } else if (namedType?.kind === 'ENUM') {
        if (
          typeof fieldValue === 'string' &&
          namedType.enumValues.length > 0 &&
          !namedType.enumValues.includes(fieldValue)
        ) {
          findings.push({
            code: 'unknown_enum_value',
            severity: 'warning',
            message: `Value "${fieldValue}" is not a known ${namedType.name} enum value.`,
            details: [],
            path: fieldPath,
          });
        }
      } else if (builtInScalars.has(named)) {
        const wrong =
          (named === 'String' && typeof fieldValue !== 'string') ||
          (named === 'Boolean' && typeof fieldValue !== 'boolean') ||
          ((named === 'Int' || named === 'Float') &&
            typeof fieldValue !== 'number') ||
          (named === 'ID' &&
            typeof fieldValue !== 'string' &&
            typeof fieldValue !== 'number');
        if (wrong) {
          findings.push({
            code: 'unexpected_scalar',
            severity: 'warning',
            message: `Expected ${named} at '${fieldPath}'.`,
            details: [],
            path: fieldPath,
          });
        }
      }
    }
  };

  const rootName = schemaRootTypeName(schema, operation.type);
  const root = rootName ? schema.types[rootName] : undefined;
  if (root && isComposite(root)) {
    walk(root, operation.selections, data, '', 0);
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Operations helpers
// ---------------------------------------------------------------------------

/** Operation name used for send, validation and UI selection. */
export function effectiveGraphqlOperationName(
  query: string,
  explicit: string,
): string {
  const trimmedExplicit = explicit.trim();
  if (trimmedExplicit) return trimmedExplicit;
  const trimmed = query.trim();
  if (trimmed.startsWith('{')) {
    try {
      const decoded = JSON.parse(trimmed);
      if (
        decoded &&
        typeof decoded === 'object' &&
        !Array.isArray(decoded) &&
        typeof (decoded as Record<string, unknown>)['operationName'] === 'string'
      ) {
        const name = ((decoded as Record<string, unknown>)['operationName'] as string).trim();
        if (name) return name;
      }
    } catch {
      // Fall through.
    }
  }
  const operations = parseGraphqlOperations(query);
  // GraphQL requires an explicit operationName whenever a document declares
  // more than one operation; do not silently pick one on send.
  if (operations.length === 1) {
    return operations[0].name?.trim() ?? '';
  }
  return '';
}

export interface GraphqlOperationSelection {
  operations: GraphqlOperationInfo[];
  operation: GraphqlOperationInfo | null;
  /** operationName to send/validate; empty for none, anonymous or ambiguous. */
  operationName: string;
  /** True when multiple operations exist and none was explicitly selected. */
  ambiguous: boolean;
  /** True when an explicit operationName does not match any operation. */
  missing: boolean;
}

export function resolveGraphqlOperationSelection(
  query: string,
  explicitOperationName?: string | null,
): GraphqlOperationSelection {
  const operations = parseGraphqlOperations(query);
  const explicit = explicitOperationName?.trim() ?? '';
  if (explicit) {
    const operation = operations.find((item) => item.name === explicit) ?? null;
    return {
      operations,
      operation,
      operationName: explicit,
      ambiguous: false,
      missing: operation === null,
    };
  }
  if (operations.length === 1) {
    const operation = operations[0];
    return {
      operations,
      operation,
      operationName: operation.name?.trim() ?? '',
      ambiguous: false,
      missing: false,
    };
  }
  if (operations.length === 0) {
    return {
      operations,
      operation: null,
      operationName: '',
      ambiguous: false,
      missing: false,
    };
  }
  return {
    operations,
    operation: null,
    operationName: '',
    ambiguous: true,
    missing: false,
  };
}

/** Validate GraphQL variables JSON and require a top-level object. */
export function graphqlVariablesError(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return 'GraphQL variables must be a JSON object.';
  }
  return null;
}

export function formatGraphqlVariables(text: string): {
  formatted: string;
  error: string | null;
} {
  const trimmed = text.trim();
  if (!trimmed) return { formatted: '{}', error: null };
  const error = graphqlVariablesError(trimmed);
  if (error) return { formatted: text, error };
  return {
    formatted: JSON.stringify(JSON.parse(trimmed), null, 2),
    error: null,
  };
}

export interface GraphqlWireBodyInput {
  text: string;
  graphqlVariables: string;
  operationName: string;
  persistedQueryId: string;
}

/** Build the HTTP JSON payload sent for a GraphQL request body. */
export function buildGraphqlWirePayload(
  body: GraphqlWireBodyInput,
  resolve: (value: string) => string = (value) => value,
): Record<string, unknown> {
  const query = resolve(body.text);
  const variablesText = resolve(body.graphqlVariables);
  let variables: unknown = {};
  const trimmed = variablesText.trim();
  if (trimmed) {
    try {
      variables = JSON.parse(trimmed);
    } catch {
      variables = {};
    }
  }
  const persistedId = resolve(body.persistedQueryId).trim();
  const persistedError = persistedQueryIdError(persistedId);
  const usesPersisted = persistedError == null && persistedId !== '';
  const operationName = effectiveGraphqlOperationName(
    query,
    resolve(body.operationName),
  );
  const payload: Record<string, unknown> = usesPersisted
    ? {
        extensions: {
          persistedQuery: { version: 1, sha256Hash: persistedId },
        },
        variables,
      }
    : { query, variables };
  if (operationName) payload.operationName = operationName;
  return payload;
}

export function persistedQueryIdError(raw: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return 'Persisted query ID is empty.';
  if (trimmed.length > 512) return 'Persisted query ID is too long.';
  if (/\s/.test(trimmed)) return 'Persisted query ID cannot contain spaces.';
  if (!/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    return 'Use letters, digits, "_" or "-" for the persisted query ID.';
  }
  return null;
}

// Re-export helper types used by GraphQL UI.
export type { GraphqlSelectionDocument as GraphqlSelectionDoc };
