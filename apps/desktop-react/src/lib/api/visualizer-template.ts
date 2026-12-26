/**
 * Handlebars-compatible renderer for `rq.visualizer` / `pm.visualizer`
 * templates.
 *
 * Supported syntax:
 * - escaped `{{expr}}`, unescaped `{{{expr}}}` and `{{& expr}}`
 * - nested paths (`user.profile.name`, `items[0].name`, `items.1.name`),
 *   `this`, `.`, `../`, `@root`, `@index`, `@key`, `@first`, `@last`
 * - subexpressions `(helper arg...)`, hash arguments `key=value`, string /
 *   number / boolean / null / undefined literals
 * - blocks `{{#if}}`, `{{#unless}}`, `{{#each}}`, `{{#with}}`, `{{else}}`,
 *   `{{else if ...}}`, `{{^}}`, and `as |value key|` block params
 * - built-in helpers: `lookup`, `log`, `eq`, `ne`/`neq`, `gt`, `gte`, `lt`,
 *   `lte`, `and`, `or`, `not` (inline, subexpression and block forms)
 * - custom helpers via render options / `rq.visualizer.registerHelper()` and
 *   custom helpers exposed on the visualizer runtime
 * - partials via render options / `rq.visualizer.registerPartial()`,
 *   `{{> partial context key=value}}` and `{{#*inline "name"}}` inline
 *   partials
 * - comments and whitespace control (`{{~ ... ~}}`)
 *
 * Lookups are prototype-safe (own properties only, no `__proto__` /
 * `constructor` / `prototype` traversal). Truly unsupported constructs (for
 * example partial blocks or decorators other than inline partials) produce a
 * clear template error instead of being rendered literally.
 */

export interface VisualizerRenderResult {
  html: string;
  error: string | null;
}

export interface VisualizerHelperOptions {
  name: string;
  hash: Record<string, unknown>;
  data: Record<string, unknown>;
  root: unknown;
  this: unknown;
  fn?: (
    context?: unknown,
    options?: { data?: Record<string, unknown>; blockParams?: unknown[] },
  ) => string;
  inverse?: (
    context?: unknown,
    options?: { data?: Record<string, unknown>; blockParams?: unknown[] },
  ) => string;
}

export type VisualizerHelper = (...args: unknown[]) => unknown;

export interface VisualizerRenderOptions {
  helpers?: Record<string, VisualizerHelper>;
  partials?: Record<string, string>;
  log?: (...args: unknown[]) => void;
}

type ParsedExpression =
  | { kind: 'literal'; value: unknown; original: string }
  | {
      kind: 'path';
      up: number;
      root: boolean;
      dataKey: string | null;
      segments: string[];
      original: string;
    }
  | { kind: 'subexpression'; call: ParsedCall; original: string };

interface ParsedCall {
  helperName: string | null;
  head: ParsedExpression;
  args: ParsedExpression[];
  hash: Record<string, ParsedExpression>;
  blockParams: string[];
  original: string;
}

interface Frame {
  value: unknown;
  parent: Frame | null;
  meta: Record<string, unknown>;
  blockParams: Record<string, unknown>;
}

interface BlockBranch {
  call: ParsedCall;
  children: TemplateNode[];
  original: string;
}

type PartialTemplate = string | TemplateNode[];

interface RenderScope {
  helpers: Record<string, VisualizerHelper>;
  partials: Record<string, PartialTemplate>;
}

interface RenderContext extends RenderScope {
  frame: Frame;
  root: Frame;
  state: RenderState;
  log?: (...args: unknown[]) => void;
}

interface RenderState {
  partialCache: Map<string, TemplateNode[]>;
  depth: number;
  maxDepth: number;
}

type TemplateNode =
  | { type: 'text'; value: string }
  | { type: 'tag'; escaped: boolean; call: ParsedCall; original: string }
  | {
      type: 'partial';
      name: string | null;
      nameExpr: ParsedExpression | null;
      context: ParsedExpression | null;
      hash: Record<string, ParsedExpression>;
      original: string;
    }
  | {
      type: 'block';
      call: ParsedCall;
      children: TemplateNode[];
      branches: BlockBranch[];
      elseChildren: TemplateNode[];
      original: string;
      inlineName?: string;
    };

type ExprToken =
  | { kind: 'word'; text: string }
  | { kind: 'string'; value: string; raw: string }
  | { kind: 'subexpr'; call: ParsedCall; raw: string }
  | { kind: 'eq' }
  | { kind: 'pipe' };

type Token =
  | { type: 'text'; value: string }
  | { type: 'tag'; escaped: boolean; call: ParsedCall; original: string }
  | {
      type: 'partial';
      name: string | null;
      nameExpr: ParsedExpression | null;
      context: ParsedExpression | null;
      hash: Record<string, ParsedExpression>;
      original: string;
    }
  | { type: 'open'; call: ParsedCall; original: string; inlineName?: string }
  | { type: 'else'; original: string }
  | { type: 'elseIf'; call: ParsedCall; original: string }
  | { type: 'close'; name: string; original: string };

export class VisualizerTemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VisualizerTemplateError';
  }
}

function unsupported(detail: string): never {
  throw new VisualizerTemplateError(`Unsupported template syntax: ${detail}.`);
}

function syntaxError(detail: string): never {
  throw new VisualizerTemplateError(`Invalid template: ${detail}.`);
}

const PATH_IDENTIFIER = /^[A-Za-z0-9_$][A-Za-z0-9_$-]*/;
const SIMPLE_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$-]*$/;
const MAX_TEMPLATE_DEPTH = 64;

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

function unescapeStringBody(body: string): string {
  let out = '';
  for (let index = 0; index < body.length; index++) {
    const char = body[index];
    if (char !== '\\') {
      out += char;
      continue;
    }
    index++;
    const escaped = body[index];
    if (escaped === undefined) break;
    switch (escaped) {
      case 'n':
        out += '\n';
        break;
      case 'r':
        out += '\r';
        break;
      case 't':
        out += '\t';
        break;
      case 'b':
        out += '\b';
        break;
      case 'f':
        out += '\f';
        break;
      case 'v':
        out += '\v';
        break;
      case '0':
        out += '\0';
        break;
      case 'u': {
        const hex = body.slice(index + 1, index + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          index += 4;
        } else {
          out += 'u';
        }
        break;
      }
      default:
        out += escaped;
        break;
    }
  }
  return out;
}

function parsePath(raw: string, originalToken: string): Extract<ParsedExpression, { kind: 'path' }> {
  let rest = raw;
  let up = 0;
  while (rest.startsWith('../')) {
    up++;
    rest = rest.slice(3);
  }
  if (rest === '..') {
    up++;
    rest = '';
  }

  let root = false;
  let dataKey: string | null = null;
  if (rest === '@root' || rest.startsWith('@root.') || rest.startsWith('@root/')) {
    root = true;
    rest = rest.slice(5);
    if (rest.startsWith('.') || rest.startsWith('/')) rest = rest.slice(1);
  } else if (rest.startsWith('@')) {
    const match = /^@([A-Za-z_$][A-Za-z0-9_$-]*)/.exec(rest);
    if (!match) unsupported(`data reference "${originalToken}"`);
    dataKey = match[1];
    rest = rest.slice(match[0].length);
    if (rest.startsWith('.') || rest.startsWith('/')) rest = rest.slice(1);
    else if (rest) unsupported(`data reference "${originalToken}"`);
  }

  if (rest.startsWith('./')) rest = rest.slice(2);
  if (rest === '.' || rest === 'this') rest = '';
  else if (rest.startsWith('this.') || rest.startsWith('this/')) rest = rest.slice(5);

  const segments: string[] = [];
  while (rest.length > 0) {
    if (rest[0] === '[') {
      const close = rest.indexOf(']');
      if (close < 0) syntaxError(`path "${originalToken}" has an unclosed "["`);
      const inner = rest.slice(1, close).trim();
      if (!inner) syntaxError(`path "${originalToken}" has an empty "[]"`);
      if (
        (inner.startsWith('"') && inner.endsWith('"')) ||
        (inner.startsWith("'") && inner.endsWith("'"))
      ) {
        segments.push(unescapeStringBody(inner.slice(1, -1)));
      } else {
        segments.push(inner);
      }
      rest = rest.slice(close + 1);
      if (rest.startsWith('.') || rest.startsWith('/')) rest = rest.slice(1);
      continue;
    }
    const match = PATH_IDENTIFIER.exec(rest);
    if (!match) syntaxError(`path "${originalToken}"`);
    segments.push(match[0]);
    rest = rest.slice(match[0].length);
    if (rest.startsWith('.') || rest.startsWith('/')) {
      rest = rest.slice(1);
      if (!rest) syntaxError(`path "${originalToken}" ends with a separator`);
    } else if (rest.startsWith('[')) {
      // Continue with bracketed segment.
    } else if (rest) {
      syntaxError(`path "${originalToken}"`);
    }
  }

  return { kind: 'path', up, root, dataKey, segments, original: raw };
}

function parseWordExpression(raw: string, originalToken: string): ParsedExpression {
  if (!raw) unsupported(`${originalToken} has no expression`);
  if (raw === 'true') return { kind: 'literal', value: true, original: raw };
  if (raw === 'false') return { kind: 'literal', value: false, original: raw };
  if (raw === 'null') return { kind: 'literal', value: null, original: raw };
  if (raw === 'undefined') return { kind: 'literal', value: undefined, original: raw };
  if (/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw)) {
    return { kind: 'literal', value: Number(raw), original: raw };
  }
  return parsePath(raw, originalToken);
}

function tokenizeExpression(content: string, originalToken: string): ExprToken[] {
  const { tokens, index } = scanExpression(content, 0, false, originalToken);
  if (index < content.length) syntaxError(`unexpected "${content.slice(index)}" in ${originalToken}`);
  return tokens;
}

function scanExpression(
  content: string,
  start: number,
  stopAtParen: boolean,
  originalToken: string,
): { tokens: ExprToken[]; index: number } {
  const tokens: ExprToken[] = [];
  let index = start;
  while (index < content.length) {
    const char = content[index];
    if (/\s/.test(char)) {
      index++;
      continue;
    }
    if (char === ')') {
      if (!stopAtParen) syntaxError(`unmatched ")" in ${originalToken}`);
      return { tokens, index: index + 1 };
    }
    if (char === '(') {
      const open = index;
      const inner = scanExpression(content, index + 1, true, originalToken);
      index = inner.index;
      const raw = content.slice(open, index);
      const call = parseCallTokens(inner.tokens, raw);
      tokens.push({
        kind: 'subexpr',
        call,
        raw,
      });
      continue;
    }
    if (char === '=') {
      tokens.push({ kind: 'eq' });
      index++;
      continue;
    }
    if (char === '|') {
      tokens.push({ kind: 'pipe' });
      index++;
      continue;
    }
    if (char === '"' || char === "'") {
      const quote = char;
      const open = index;
      index++;
      let body = '';
      let closed = false;
      while (index < content.length) {
        const current = content[index];
        if (current === '\\') {
          body += current;
          index++;
          if (index < content.length) {
            body += content[index];
            index++;
          }
          continue;
        }
        if (current === quote) {
          closed = true;
          index++;
          break;
        }
        body += current;
        index++;
      }
      if (!closed) syntaxError(`unterminated string in ${originalToken}`);
      tokens.push({
        kind: 'string',
        value: unescapeStringBody(body),
        raw: content.slice(open, index),
      });
      continue;
    }
    // Word / path token. Bracketed path segments may contain whitespace.
    const wordStart = index;
    let bracketDepth = 0;
    let quote: string | null = null;
    while (index < content.length) {
      const current = content[index];
      if (quote) {
        if (current === '\\') {
          index += 2;
          continue;
        }
        if (current === quote) quote = null;
        index++;
        continue;
      }
      if (current === '"' || current === "'") {
        if (bracketDepth > 0) {
          quote = current;
          index++;
          continue;
        }
        break;
      }
      if (current === '[') {
        bracketDepth++;
        index++;
        continue;
      }
      if (current === ']') {
        if (bracketDepth > 0) bracketDepth--;
        index++;
        continue;
      }
      if (bracketDepth > 0) {
        index++;
        continue;
      }
      if (
        /\s/.test(current) ||
        current === '(' ||
        current === ')' ||
        current === '=' ||
        current === '|'
      ) {
        break;
      }
      index++;
    }
    if (index === wordStart) {
      syntaxError(`unexpected character "${content[index]}" in ${originalToken}`);
    }
    tokens.push({ kind: 'word', text: content.slice(wordStart, index) });
  }
  if (stopAtParen) syntaxError(`unclosed "(" in ${originalToken}`);
  return { tokens, index };
}

function tokenToExpression(token: ExprToken, originalToken: string): ParsedExpression {
  if (token.kind === 'string') {
    return { kind: 'literal', value: token.value, original: token.raw };
  }
  if (token.kind === 'subexpr') {
    return { kind: 'subexpression', call: token.call, original: token.raw };
  }
  if (token.kind === 'word') {
    return parseWordExpression(token.text, originalToken);
  }
  syntaxError(`unexpected "${token.kind}" in ${originalToken}`);
}

function parseHashAndArgs(
  tokens: ExprToken[],
  startIndex: number,
  originalToken: string,
): {
  args: ParsedExpression[];
  hash: Record<string, ParsedExpression>;
  blockParams: string[];
  nextIndex: number;
} {
  const args: ParsedExpression[] = [];
  const hash: Record<string, ParsedExpression> = {};
  let blockParams: string[] = [];
  let index = startIndex;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token.kind === 'word' && token.text === 'as' && tokens[index + 1]?.kind === 'pipe') {
      if (blockParams.length > 0) syntaxError(`duplicate block parameters in ${originalToken}`);
      index += 2;
      const names: string[] = [];
      let closed = false;
      while (index < tokens.length) {
        const param = tokens[index];
        if (param.kind === 'pipe') {
          closed = true;
          index++;
          break;
        }
        if (param.kind !== 'word' || !SIMPLE_IDENTIFIER.test(param.text)) {
          syntaxError(`invalid block parameter in ${originalToken}`);
        }
        names.push(param.text);
        index++;
      }
      if (!closed) syntaxError(`unclosed block parameter list in ${originalToken}`);
      if (names.length === 0) syntaxError(`empty block parameter list in ${originalToken}`);
      blockParams = names;
      continue;
    }
    if (
      (token.kind === 'word' || token.kind === 'string') &&
      tokens[index + 1]?.kind === 'eq'
    ) {
      const key = token.kind === 'word' ? token.text : token.value;
      if (!SIMPLE_IDENTIFIER.test(key)) syntaxError(`invalid hash key "${key}" in ${originalToken}`);
      const valueToken = tokens[index + 2];
      if (!valueToken || valueToken.kind === 'eq' || valueToken.kind === 'pipe') {
        syntaxError(`hash argument "${key}" has no value in ${originalToken}`);
      }
      if (hasOwn(hash, key)) syntaxError(`duplicate hash argument "${key}" in ${originalToken}`);
      hash[key] = tokenToExpression(valueToken, originalToken);
      index += 3;
      continue;
    }
    if (token.kind === 'eq' || token.kind === 'pipe') {
      syntaxError(`unexpected "${token.kind}" in ${originalToken}`);
    }
    args.push(tokenToExpression(token, originalToken));
    index++;
  }
  return { args, hash, blockParams, nextIndex: index };
}

function parseCallTokens(tokens: ExprToken[], rawOriginal: string): ParsedCall {
  if (tokens.length === 0) syntaxError(`${rawOriginal} has no expression`);
  const headToken = tokens[0];
  let helperName: string | null = null;
  let head: ParsedExpression;
  if (headToken.kind === 'word') {
    if (/^\*[A-Za-z_$][A-Za-z0-9_$-]*$/.test(headToken.text)) {
      helperName = headToken.text;
      head = { kind: 'literal', value: undefined, original: headToken.text };
    } else {
      head = parseWordExpression(headToken.text, rawOriginal);
      if (SIMPLE_IDENTIFIER.test(headToken.text)) helperName = headToken.text;
    }
  } else if (headToken.kind === 'string') {
    head = { kind: 'literal', value: headToken.value, original: headToken.raw };
  } else if (headToken.kind === 'subexpr') {
    head = { kind: 'subexpression', call: headToken.call, original: headToken.raw };
  } else {
    syntaxError(`unexpected "${headToken.kind}" in ${rawOriginal}`);
  }
  const parsed = parseHashAndArgs(tokens, 1, rawOriginal);
  return {
    helperName,
    head,
    args: parsed.args,
    hash: parsed.hash,
    blockParams: parsed.blockParams,
    original: rawOriginal,
  };
}

function parsePartialTokens(tokens: ExprToken[], rawOriginal: string): {
  name: string | null;
  nameExpr: ParsedExpression | null;
  context: ParsedExpression | null;
  hash: Record<string, ParsedExpression>;
} {
  if (tokens.length === 0) syntaxError(`partial ${rawOriginal} has no name`);
  const first = tokens[0];
  let name: string | null = null;
  let nameExpr: ParsedExpression | null = null;
  let index = 1;
  if (first.kind === 'word') {
    name = first.text;
  } else if (first.kind === 'string') {
    name = first.value;
  } else if (first.kind === 'subexpr') {
    nameExpr = { kind: 'subexpression', call: first.call, original: first.raw };
  } else {
    syntaxError(`partial ${rawOriginal} has an invalid name`);
  }
  if (name !== null) {
    if (!name.trim()) syntaxError(`partial ${rawOriginal} has an empty name`);
  }
  const parsed = parseHashAndArgs(tokens, index, rawOriginal);
  let context: ParsedExpression | null = null;
  if (parsed.args.length > 1) {
    syntaxError(`partial ${rawOriginal} accepts at most one context argument`);
  }
  if (parsed.args.length === 1) context = parsed.args[0];
  if (parsed.blockParams.length > 0) {
    syntaxError(`partial ${rawOriginal} cannot declare block parameters`);
  }
  return { name, nameExpr, context, hash: parsed.hash };
}

function findTagClose(
  template: string,
  start: number,
  closeSequence: '}}' | '}}}',
): number {
  let quote: string | null = null;
  let bracketDepth = 0;
  for (let index = start; index < template.length; index++) {
    const char = template[index];
    if (quote) {
      if (char === '\\') {
        index++;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '[') {
      bracketDepth++;
      continue;
    }
    if (char === ']') {
      if (bracketDepth > 0) bracketDepth--;
      continue;
    }
    if (bracketDepth > 0) continue;
    if (template.startsWith(closeSequence, index)) return index;
  }
  return -1;
}

function tokenize(template: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  let pendingTrimNext = false;
  const pushText = (value: string) => {
    let text = pendingTrimNext ? value.replace(/^\s+/, '') : value;
    pendingTrimNext = false;
    if (!text) return;
    const last = tokens[tokens.length - 1];
    if (last && last.type === 'text') last.value += text;
    else tokens.push({ type: 'text', value: text });
  };
  const trimPreviousText = () => {
    const last = tokens[tokens.length - 1];
    if (last && last.type === 'text') last.value = last.value.replace(/\s+$/, '');
  };
  const parseTagCall = (content: string, rawToken: string): ParsedCall => {
    const expressionTokens = tokenizeExpression(content, rawToken);
    const call = parseCallTokens(expressionTokens, rawToken);
    if (call.blockParams.length > 0) {
      syntaxError(`unexpected block parameters in ${rawToken}`);
    }
    return call;
  };

  while (index < template.length) {
    const open = template.indexOf('{{', index);
    if (open < 0) {
      pushText(template.slice(index));
      break;
    }
    if (open > index) pushText(template.slice(index, open));

    if (template.startsWith('{{!--', open)) {
      const close = template.indexOf('--}}', open + 5);
      if (close < 0) syntaxError('unclosed "{{!--" comment');
      index = close + 4;
      continue;
    }

    if (template.startsWith('{{{', open)) {
      const close = findTagClose(template, open + 3, '}}}');
      if (close < 0) syntaxError('unclosed "{{{"');
      let content = template.slice(open + 3, close);
      const rawToken = template.slice(open, close + 3);
      if (content.startsWith('~')) {
        trimPreviousText();
        content = content.slice(1);
      }
      if (content.endsWith('~')) {
        content = content.slice(0, -1);
        pendingTrimNext = true;
      }
      tokens.push({ type: 'tag', escaped: false, call: parseTagCall(content, rawToken), original: rawToken });
      index = close + 3;
      continue;
    }

    const close = findTagClose(template, open + 2, '}}');
    if (close < 0) syntaxError('unclosed "{{"');
    const rawToken = template.slice(open, close + 2);
    let content = template.slice(open + 2, close);
    if (content.startsWith('~')) {
      trimPreviousText();
      content = content.slice(1);
    }
    if (content.endsWith('~')) {
      content = content.slice(0, -1);
      pendingTrimNext = true;
    }
    const trimmed = content.trim();
    if (!trimmed) syntaxError(`empty expression "${rawToken}"`);
    if (trimmed.startsWith('!')) {
      index = close + 2;
      continue;
    }
    if (trimmed.startsWith('>')) {
      const partialTokens = tokenizeExpression(trimmed.slice(1), rawToken);
      const partial = parsePartialTokens(partialTokens, rawToken);
      tokens.push({
        type: 'partial',
        name: partial.name,
        nameExpr: partial.nameExpr,
        context: partial.context,
        hash: partial.hash,
        original: rawToken,
      });
      index = close + 2;
      continue;
    }
    if (trimmed.startsWith('#>')) {
      unsupported(`partial block "${rawToken}" (use {{> partial}} or inline partials instead)`);
    }
    if (trimmed.startsWith('#')) {
      const body = trimmed.slice(1).trim();
      const inlineMatch = /^\*inline(?:\s+([\s\S]+))?$/.exec(body);
      if (inlineMatch) {
        const nameText = (inlineMatch[1] ?? '').trim();
        if (!nameText) unsupported(`inline partial "${rawToken}" has no name`);
        const nameTokens = tokenizeExpression(nameText, rawToken);
        if (nameTokens.length !== 1 || nameTokens[0].kind !== 'string') {
          syntaxError(`inline partial "${rawToken}" requires a string name`);
        }
        const name = (nameTokens[0] as { kind: 'string'; value: string }).value;
        if (!name.trim()) syntaxError(`inline partial "${rawToken}" has an empty name`);
        const call: ParsedCall = {
          helperName: '*inline',
          head: { kind: 'literal', value: undefined, original: '*inline' },
          args: [{ kind: 'literal', value: name, original: JSON.stringify(name) }],
          hash: {},
          blockParams: [],
          original: rawToken,
        };
        tokens.push({ type: 'open', call, original: rawToken, inlineName: name });
        index = close + 2;
        continue;
      }
      if (body.startsWith('*')) {
        unsupported(`decorator "${rawToken}"`);
      }
      const blockTokens = tokenizeExpression(body, rawToken);
      const call = parseCallTokens(blockTokens, rawToken);
      if (!call.helperName) {
        syntaxError(`block "${rawToken}" has no helper name`);
      }
      tokens.push({ type: 'open', call, original: rawToken });
      index = close + 2;
      continue;
    }
    if (trimmed.startsWith('/')) {
      const name = trimmed.slice(1).trim();
      if (!/^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(name)) {
        syntaxError(`invalid closing block "${rawToken}"`);
      }
      tokens.push({ type: 'close', name, original: rawToken });
      index = close + 2;
      continue;
    }
    if (trimmed === 'else' || trimmed === '^') {
      tokens.push({ type: 'else', original: rawToken });
      index = close + 2;
      continue;
    }
    if (/^else(?:\s|$)/.test(trimmed)) {
      const rest = trimmed.slice(4).trim();
      if (!rest) {
        tokens.push({ type: 'else', original: rawToken });
      } else {
        const branchTokens = tokenizeExpression(rest, rawToken);
        const call = parseCallTokens(branchTokens, rawToken);
        if (!call.helperName) {
          syntaxError(`else branch "${rawToken}" has no helper name`);
        }
        tokens.push({ type: 'elseIf', call, original: rawToken });
      }
      index = close + 2;
      continue;
    }
    if (trimmed.startsWith('&')) {
      tokens.push({
        type: 'tag',
        escaped: false,
        call: parseTagCall(trimmed.slice(1), rawToken),
        original: rawToken,
      });
      index = close + 2;
      continue;
    }
    if (trimmed.startsWith('*')) {
      unsupported(`decorator "${rawToken}"`);
    }
    tokens.push({
      type: 'tag',
      escaped: true,
      call: parseTagCall(trimmed, rawToken),
      original: rawToken,
    });
    index = close + 2;
  }
  return tokens;
}

function parseTemplate(template: string): TemplateNode[] {
  const tokens = tokenize(template);
  const root: TemplateNode[] = [];
  let current = root;
  const stack: {
    node: Extract<TemplateNode, { type: 'block' }>;
    inElse: boolean;
    parentChildren: TemplateNode[];
  }[] = [];

  for (const token of tokens) {
    if (token.type === 'text') {
      current.push({ type: 'text', value: token.value });
      continue;
    }
    if (token.type === 'tag') {
      current.push({
        type: 'tag',
        escaped: token.escaped,
        call: token.call,
        original: token.original,
      });
      continue;
    }
    if (token.type === 'partial') {
      current.push({
        type: 'partial',
        name: token.name,
        nameExpr: token.nameExpr,
        context: token.context,
        hash: token.hash,
        original: token.original,
      });
      continue;
    }
    if (token.type === 'open') {
      const node: Extract<TemplateNode, { type: 'block' }> = {
        type: 'block',
        call: token.call,
        children: [],
        branches: [],
        elseChildren: [],
        original: token.original,
        ...(token.inlineName !== undefined ? { inlineName: token.inlineName } : {}),
      };
      current.push(node);
      stack.push({ node, inElse: false, parentChildren: current });
      current = node.children;
      continue;
    }
    if (token.type === 'elseIf') {
      const top = stack[stack.length - 1];
      if (!top) syntaxError(`unexpected "${token.original}" outside a block`);
      if (top.inElse) syntaxError(`"${token.original}" cannot follow {{else}} in "${top.node.original}"`);
      const branch: BlockBranch = {
        call: token.call,
        children: [],
        original: token.original,
      };
      top.node.branches.push(branch);
      current = branch.children;
      continue;
    }
    if (token.type === 'else') {
      const top = stack[stack.length - 1];
      if (!top) syntaxError(`unexpected "${token.original}" outside a block`);
      if (top.inElse) syntaxError(`duplicate "${token.original}" in "${top.node.original}"`);
      top.inElse = true;
      current = top.node.elseChildren;
      continue;
    }
    const top = stack.pop();
    if (!top) syntaxError(`unexpected closing block "${token.original}"`);
    const helperName = top.node.call.helperName;
    const expected = helperName === '*inline' ? 'inline' : helperName;
    if (expected !== token.name) {
      syntaxError(
        `closing block "${token.original}" does not match "${top.node.original}"`,
      );
    }
    current = top.parentChildren;
  }
  if (stack.length > 0) {
    const unclosed = stack[stack.length - 1];
    syntaxError(`unclosed block "${unclosed.node.original}"`);
  }
  return root;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"'`=]/g, (character) => {
    switch (character) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      case "'":
        return '&#x27;';
      case '`':
        return '&#x60;';
      default:
        return '&#x3D;';
    }
  });
}

function readProperty(target: unknown, key: string): unknown {
  if (target == null) return undefined;
  if (key === '__proto__' || key === 'prototype' || key === 'constructor') return undefined;
  if (typeof target !== 'object' && typeof target !== 'function') {
    if (typeof target === 'string' && (key === 'length' || /^\d+$/.test(key))) {
      return (target as unknown as Record<string, unknown>)[key];
    }
    return undefined;
  }
  if (!hasOwn(target, key)) return undefined;
  return (target as Record<string, unknown>)[key];
}

function resolveFrame(frame: Frame, expr: Extract<ParsedExpression, { kind: 'path' }>): Frame {
  if (expr.root) {
    let root = frame;
    while (root.parent) root = root.parent;
    return root;
  }
  let current = frame;
  for (let step = 0; step < expr.up; step++) {
    if (!current.parent) return { value: undefined, parent: null, meta: {}, blockParams: {} };
    current = current.parent;
  }
  return current;
}

function resolveBlockParam(
  frame: Frame,
  name: string,
): { found: boolean; value: unknown } {
  let current: Frame | null = frame;
  while (current) {
    if (hasOwn(current.blockParams, name)) {
      return { found: true, value: current.blockParams[name] };
    }
    current = current.parent;
  }
  return { found: false, value: undefined };
}

function evaluatePath(
  expr: Extract<ParsedExpression, { kind: 'path' }>,
  ctx: RenderContext,
): unknown {
  const targetFrame = resolveFrame(ctx.frame, expr);
  if (expr.dataKey) {
    if (expr.dataKey === 'root') {
      let value: unknown = ctx.root.value;
      for (const segment of expr.segments) value = readProperty(value, segment);
      return value;
    }
    let value: unknown = targetFrame.meta[expr.dataKey];
    for (const segment of expr.segments) value = readProperty(value, segment);
    return value;
  }
  if (expr.up === 0 && !expr.root && expr.segments.length > 0) {
    const blockParam = resolveBlockParam(ctx.frame, expr.segments[0]);
    if (blockParam.found) {
      let value = blockParam.value;
      for (const segment of expr.segments.slice(1)) value = readProperty(value, segment);
      return value;
    }
  }
  let value: unknown = expr.root ? ctx.root.value : targetFrame.value;
  if (expr.segments.length === 0) return value;
  for (const segment of expr.segments) value = readProperty(value, segment);
  return value;
}

function evaluateExpression(expr: ParsedExpression, ctx: RenderContext): unknown {
  if (expr.kind === 'literal') return expr.value;
  if (expr.kind === 'path') return evaluatePath(expr, ctx);
  return evaluateSubexpression(expr.call, ctx);
}

function stringify(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return String(value);
}

function isFalsyForCondition(value: unknown, includeZero = false): boolean {
  if (value === false || value == null || value === '') return true;
  if (value === 0 && !includeZero) return true;
  if (Array.isArray(value) && value.length === 0) return true;
  return false;
}

function isTruthy(value: unknown): boolean {
  return !isFalsyForCondition(value);
}

const BUILTIN_HELPERS = new Set([
  'if',
  'unless',
  'each',
  'with',
  'lookup',
  'log',
  'eq',
  'ne',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'and',
  'or',
  'not',
]);

function getCustomHelper(name: string, ctx: RenderContext): VisualizerHelper | null {
  if (hasOwn(ctx.helpers, name) && typeof ctx.helpers[name] === 'function') {
    return ctx.helpers[name];
  }
  return null;
}

function evaluateHash(
  hash: Record<string, ParsedExpression>,
  ctx: RenderContext,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, expr] of Object.entries(hash)) {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue;
    out[key] = evaluateExpression(expr, ctx);
  }
  return out;
}

function makeChildFrame(
  parent: Frame,
  value: unknown,
  metaOverrides: Record<string, unknown> | undefined,
  declaredParams: string[],
  paramValues: unknown[] | undefined,
  preserveMeta = false,
): Frame {
  const child: Frame = {
    value,
    parent,
    meta: preserveMeta
      ? { ...parent.meta, ...(metaOverrides ?? {}) }
      : metaOverrides ?? {},
    blockParams: {},
  };
  if (declaredParams.length > 0 && paramValues) {
    declaredParams.forEach((name, index) => {
      child.blockParams[name] = paramValues[index];
    });
  }
  return child;
}

function makeCustomBlockBody(
  call: ParsedCall,
  children: TemplateNode[],
  ctx: RenderContext,
): (context?: unknown, options?: { data?: Record<string, unknown>; blockParams?: unknown[] }) => string {
  return (context?: unknown, options?: { data?: Record<string, unknown>; blockParams?: unknown[] }) => {
    let frame: Frame;
    if (context === undefined || Object.is(context, ctx.frame.value)) {
      frame = {
        ...ctx.frame,
        meta: options?.data ? { ...ctx.frame.meta, ...options.data } : ctx.frame.meta,
        blockParams: { ...ctx.frame.blockParams },
      };
    } else {
      frame = makeChildFrame(
        ctx.frame,
        context,
        options?.data ?? { ...ctx.frame.meta },
        call.blockParams,
        options?.blockParams,
        true,
      );
    }
    if (call.blockParams.length > 0 && options?.blockParams) {
      call.blockParams.forEach((name, index) => {
        frame.blockParams[name] = options.blockParams![index];
      });
    }
    return renderNodes(children, { ...ctx, frame });
  };
}

function invokeCustomHelper(
  helper: VisualizerHelper,
  call: ParsedCall,
  ctx: RenderContext,
  block?: { children: TemplateNode[]; elseChildren: TemplateNode[] },
): unknown {
  const args = call.args.map((arg) => evaluateExpression(arg, ctx));
  const hash = evaluateHash(call.hash, ctx);
  const options: VisualizerHelperOptions = {
    name: call.helperName ?? '',
    hash,
    data: ctx.frame.meta,
    root: ctx.root.value,
    this: ctx.frame.value,
  };
  if (block) {
    options.fn = makeCustomBlockBody(call, block.children, ctx);
    options.inverse = makeCustomBlockBody(call, block.elseChildren, ctx);
  }
  const result = helper.apply(ctx.frame.value, [...args, options]);
  if (result && typeof (result as Promise<unknown>).then === 'function') {
    throw new VisualizerTemplateError(
      `Helper "${call.helperName}" returned a Promise; async helpers are not supported.`,
    );
  }
  return result;
}

function evaluateBuiltinValue(
  name: string,
  args: unknown[],
  hash: Record<string, unknown>,
  ctx: RenderContext,
): unknown {
  switch (name) {
    case 'lookup': {
      if (args.length === 0) return undefined;
      let value = args[0];
      for (let index = 1; index < args.length; index++) {
        value = readProperty(value, stringify(args[index]));
      }
      return value;
    }
    case 'log': {
      try {
        if (ctx.log) ctx.log(...args);
      } catch {
        // Logging must not break rendering.
      }
      return undefined;
    }
    case 'eq':
      return args.length >= 2 ? args[0] === args[1] : false;
    case 'ne':
    case 'neq':
      return args.length >= 2 ? args[0] !== args[1] : false;
    case 'gt':
      return args.length >= 2 ? (args[0] as never) > (args[1] as never) : false;
    case 'gte':
      return args.length >= 2 ? (args[0] as never) >= (args[1] as never) : false;
    case 'lt':
      return args.length >= 2 ? (args[0] as never) < (args[1] as never) : false;
    case 'lte':
      return args.length >= 2 ? (args[0] as never) <= (args[1] as never) : false;
    case 'and':
      return args.every((value) => isTruthy(value));
    case 'or':
      return args.some((value) => isTruthy(value));
    case 'not':
      return !isTruthy(args[0]);
    case 'if': {
      const includeZero = hasOwn(hash, 'includeZero') && Boolean(hash['includeZero']);
      return isFalsyForCondition(args[0], includeZero) ? (args[2] ?? '') : (args[1] ?? '');
    }
    case 'unless': {
      const includeZero = hasOwn(hash, 'includeZero') && Boolean(hash['includeZero']);
      return isFalsyForCondition(args[0], includeZero) ? (args[1] ?? '') : (args[2] ?? '');
    }
    default:
      return undefined;
  }
}

function evaluateSubexpression(call: ParsedCall, ctx: RenderContext): unknown {
  const name = call.helperName;
  if (!name) {
    throw new VisualizerTemplateError(
      `Invalid subexpression "${call.original}": the helper name must be an identifier.`,
    );
  }
  if (call.args.length === 0 && Object.keys(call.hash).length === 0) {
    // A bare subexpression still resolves helpers when available, otherwise
    // fall back to the head value (`{{(lookup map key)}}` is the common form).
    const custom = getCustomHelper(name, ctx);
    if (custom) return invokeCustomHelper(custom, call, ctx);
    if (!BUILTIN_HELPERS.has(name)) {
      throw new VisualizerTemplateError(
        `Unknown helper "${name}" in subexpression "${call.original}".`,
      );
    }
  }
  const custom = getCustomHelper(name, ctx);
  if (custom) return invokeCustomHelper(custom, call, ctx);
  if (!BUILTIN_HELPERS.has(name)) {
    throw new VisualizerTemplateError(
      `Unknown helper "${name}" in subexpression "${call.original}".`,
    );
  }
  const args = call.args.map((arg) => evaluateExpression(arg, ctx));
  const hash = evaluateHash(call.hash, ctx);
  if (name === 'if') {
    const includeZero = hasOwn(hash, 'includeZero') && Boolean(hash['includeZero']);
    return isFalsyForCondition(args[0], includeZero) ? args[2] : args[1];
  }
  if (name === 'unless') {
    const includeZero = hasOwn(hash, 'includeZero') && Boolean(hash['includeZero']);
    return isFalsyForCondition(args[0], includeZero) ? args[1] : args[2];
  }
  return evaluateBuiltinValue(name, args, hash, ctx);
}

function evaluateTagValue(call: ParsedCall, ctx: RenderContext): unknown {
  const name = call.helperName;
  const hasArgs = call.args.length > 0 || Object.keys(call.hash).length > 0;
  if (name && getCustomHelper(name, ctx)) {
    return invokeCustomHelper(getCustomHelper(name, ctx)!, call, ctx);
  }
  if (name && BUILTIN_HELPERS.has(name)) {
    const args = call.args.map((arg) => evaluateExpression(arg, ctx));
    const hash = evaluateHash(call.hash, ctx);
    return evaluateBuiltinValue(name, args, hash, ctx);
  }
  if (hasArgs) {
    throw new VisualizerTemplateError(
      name
        ? `Unknown helper "${name}" in "${call.original}".`
        : `Invalid expression "${call.original}".`,
    );
  }
  if (call.blockParams.length > 0) {
    throw new VisualizerTemplateError(`Unexpected block parameters in "${call.original}".`);
  }
  return evaluateExpression(call.head, ctx);
}

function renderBranch(
  branch: BlockBranch,
  ctx: RenderContext,
): string | null {
  const name = branch.call.helperName;
  if (!name) {
    throw new VisualizerTemplateError(`Invalid else branch "${branch.original}".`);
  }
  if (name === 'if' || name === 'unless') {
    const args = branch.call.args.map((arg) => evaluateExpression(arg, ctx));
    const hash = evaluateHash(branch.call.hash, ctx);
    const includeZero = hasOwn(hash, 'includeZero') && Boolean(hash['includeZero']);
    const truthy = !isFalsyForCondition(args[0], name === 'if' ? includeZero : false);
    const pass = name === 'if' ? truthy : !truthy;
    return pass ? renderNodes(branch.children, ctx) : null;
  }
  if (getCustomHelper(name, ctx) || BUILTIN_HELPERS.has(name)) {
    const result = evaluateTagValue(branch.call, ctx);
    return isTruthy(result) ? renderNodes(branch.children, ctx) : null;
  }
  throw new VisualizerTemplateError(`Unknown helper "${name}" in "${branch.original}".`);
}

function renderConditionalChain(
  branches: BlockBranch[],
  elseChildren: TemplateNode[],
  ctx: RenderContext,
): string {
  for (const branch of branches) {
    const rendered = renderBranch(branch, ctx);
    if (rendered !== null) return rendered;
  }
  return renderNodes(elseChildren, ctx);
}

function renderBlock(node: Extract<TemplateNode, { type: 'block' }>, ctx: RenderContext): string {
  const name = node.call.helperName;
  if (!name) {
    throw new VisualizerTemplateError(`Invalid block "${node.original}".`);
  }
  if (name === '*inline') return '';
  const custom = getCustomHelper(name, ctx);
  if (custom) {
    const result = invokeCustomHelper(custom, node.call, ctx, {
      children: node.children,
      elseChildren: node.elseChildren,
    });
    return stringify(result);
  }
  if (!BUILTIN_HELPERS.has(name)) {
    throw new VisualizerTemplateError(
      `Unknown block helper "${name}" in "${node.original}".`,
    );
  }

  if (name === 'if' || name === 'unless') {
    const args = node.call.args.map((arg) => evaluateExpression(arg, ctx));
    const hash = evaluateHash(node.call.hash, ctx);
    const includeZero = hasOwn(hash, 'includeZero') && Boolean(hash['includeZero']);
    const truthy = !isFalsyForCondition(args[0], name === 'if' ? includeZero : false);
    const pass = name === 'if' ? truthy : !truthy;
    if (pass) return renderNodes(node.children, ctx);
    return renderConditionalChain(node.branches, node.elseChildren, ctx);
  }

  if (name === 'each') {
    const value = evaluateExpression(node.call.args[0] ?? { kind: 'literal', value: undefined, original: '' }, ctx);
    if (Array.isArray(value)) {
      if (value.length === 0) {
        return renderConditionalChain(node.branches, node.elseChildren, ctx);
      }
      let out = '';
      value.forEach((entry, index) => {
        const child = makeChildFrame(
          ctx.frame,
          entry,
          {
            index,
            key: index,
            first: index === 0,
            last: index === value.length - 1,
          },
          node.call.blockParams,
          [entry, index],
        );
        out += renderNodes(node.children, { ...ctx, frame: child });
      });
      return out;
    }
    if (value && typeof value === 'object') {
      const keys = Object.keys(value as Record<string, unknown>);
      if (keys.length === 0) {
        return renderConditionalChain(node.branches, node.elseChildren, ctx);
      }
      let out = '';
      keys.forEach((key, index) => {
        const entry = (value as Record<string, unknown>)[key];
        const child = makeChildFrame(
          ctx.frame,
          entry,
          {
            index,
            key,
            first: index === 0,
            last: index === keys.length - 1,
          },
          node.call.blockParams,
          [entry, key],
        );
        out += renderNodes(node.children, { ...ctx, frame: child });
      });
      return out;
    }
    if (typeof value === 'string' && value.length > 0) {
      const characters = Array.from(value);
      let out = '';
      characters.forEach((character, index) => {
        const child = makeChildFrame(
          ctx.frame,
          character,
          {
            index,
            key: index,
            first: index === 0,
            last: index === characters.length - 1,
          },
          node.call.blockParams,
          [character, index],
        );
        out += renderNodes(node.children, { ...ctx, frame: child });
      });
      return out;
    }
    return renderConditionalChain(node.branches, node.elseChildren, ctx);
  }

  if (name === 'with') {
    const value = evaluateExpression(node.call.args[0] ?? { kind: 'literal', value: undefined, original: '' }, ctx);
    if (isFalsyForCondition(value)) {
      return renderConditionalChain(node.branches, node.elseChildren, ctx);
    }
    const child = makeChildFrame(
      ctx.frame,
      value,
      undefined,
      node.call.blockParams,
      [value],
      true,
    );
    return renderNodes(node.children, { ...ctx, frame: child });
  }

  // Value-returning helper used as a block (`{{#eq a b}}...{{/eq}}`, etc.).
  const result = evaluateTagValue(node.call, ctx);
  if (isTruthy(result)) return renderNodes(node.children, ctx);
  return renderConditionalChain(node.branches, node.elseChildren, ctx);
}

function compareFrameContext(
  ctx: RenderContext,
  value: unknown,
): Frame {
  return {
    value,
    parent: ctx.frame.parent,
    meta: ctx.frame.meta,
    blockParams: ctx.frame.blockParams,
  };
}

function renderPartial(
  node: Extract<TemplateNode, { type: 'partial' }>,
  ctx: RenderContext,
): string {
  let name: string;
  if (node.nameExpr) {
    const evaluated = evaluateExpression(node.nameExpr, ctx);
    if (evaluated == null || typeof evaluated !== 'string') {
      throw new VisualizerTemplateError(
        `Partial name in "${node.original}" must evaluate to a string.`,
      );
    }
    name = evaluated;
  } else {
    name = node.name ?? '';
  }
  if (!name.trim()) {
    throw new VisualizerTemplateError(`Invalid template: partial "${node.original}" has no name.`);
  }
  let template: PartialTemplate | undefined;
  if (hasOwn(ctx.partials, name)) {
    template = ctx.partials[name];
  } else if (name === '@partial-block') {
    template = undefined;
  }
  if (template === undefined) {
    throw new VisualizerTemplateError(`Partial "${name}" was not found.`);
  }
  if (ctx.state.depth >= ctx.state.maxDepth) {
    throw new VisualizerTemplateError(
      `Partial expansion exceeded the maximum depth of ${ctx.state.maxDepth} (possible recursive partial "${name}").`,
    );
  }
  let nodes: TemplateNode[];
  if (Array.isArray(template)) {
    nodes = template;
  } else {
    const cached = ctx.state.partialCache.get(template);
    if (cached) {
      nodes = cached;
    } else {
      nodes = parseTemplate(template);
      ctx.state.partialCache.set(template, nodes);
    }
  }
  let contextValue = node.context
    ? evaluateExpression(node.context, ctx)
    : ctx.frame.value;
  const hash = evaluateHash(node.hash, ctx);
  const hashKeys = Object.keys(hash);
  let frame: Frame;
  if (node.context === null && hashKeys.length === 0) {
    frame = ctx.frame;
  } else if (hashKeys.length > 0) {
    let merged: Record<string, unknown>;
    if (contextValue && typeof contextValue === 'object' && !Array.isArray(contextValue)) {
      merged = { ...(contextValue as Record<string, unknown>) };
    } else if (Array.isArray(contextValue)) {
      merged = { ...(contextValue as unknown as Record<string, unknown>) };
    } else {
      merged = {};
    }
    for (const key of hashKeys) {
      if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue;
      merged[key] = hash[key];
    }
    contextValue = merged;
    frame = {
      value: contextValue,
      parent: ctx.frame.parent,
      meta: ctx.frame.meta,
      blockParams: ctx.frame.blockParams,
    };
  } else {
    frame = compareFrameContext(ctx, contextValue);
  }
  ctx.state.depth++;
  try {
    return renderNodes(nodes, { ...ctx, frame });
  } finally {
    ctx.state.depth--;
  }
}

function collectInlinePartials(
  nodes: TemplateNode[],
  ctx: RenderContext,
): RenderContext {
  let partials = ctx.partials;
  for (const node of nodes) {
    if (node.type === 'block' && node.call.helperName === '*inline') {
      if (!node.inlineName) {
        throw new VisualizerTemplateError(
          `Invalid template: inline partial "${node.original}" has no name.`,
        );
      }
      if (partials === ctx.partials) partials = { ...ctx.partials };
      partials[node.inlineName] = node.children;
    }
  }
  return partials === ctx.partials ? ctx : { ...ctx, partials };
}

function renderNodes(nodes: TemplateNode[], inputCtx: RenderContext): string {
  const ctx = collectInlinePartials(nodes, inputCtx);
  let out = '';
  for (const node of nodes) {
    if (node.type === 'text') {
      out += node.value;
      continue;
    }
    if (node.type === 'tag') {
      const value = evaluateTagValue(node.call, ctx);
      out += node.escaped ? escapeHtml(stringify(value)) : stringify(value);
      continue;
    }
    if (node.type === 'partial') {
      out += renderPartial(node, ctx);
      continue;
    }
    out += renderBlock(node, ctx);
  }
  return out;
}

function copySchemaSafeRecord<T>(value: unknown): Record<string, T> {
  const out: Record<string, T> = {};
  if (!value || typeof value !== 'object') return out;
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue;
    out[key] = (value as Record<string, T>)[key];
  }
  return out;
}

/**
 * Render a visualizer template against its data context. Template errors are
 * returned rather than thrown so callers can show an error state while still
 * keeping the raw template/data available.
 */
export function renderVisualizerTemplate(
  template: string,
  data: unknown,
  options: VisualizerRenderOptions = {},
): VisualizerRenderResult {
  try {
    const source = typeof template === 'string' ? template : String(template ?? '');
    if (!source.trim()) return { html: '', error: null };
    const nodes = parseTemplate(source);
    const helpers = copySchemaSafeRecord<VisualizerHelper>(options.helpers);
    const partials: Record<string, PartialTemplate> = copySchemaSafeRecord<string>(options.partials);
    const root: Frame = {
      value: data ?? {},
      parent: null,
      meta: {},
      blockParams: {},
    };
    const ctx: RenderContext = {
      frame: root,
      root,
      helpers,
      partials,
      log: options.log,
      state: {
        partialCache: new Map(),
        depth: 0,
        maxDepth: MAX_TEMPLATE_DEPTH,
      },
    };
    return { html: renderNodes(nodes, ctx), error: null };
  } catch (error) {
    return {
      html: '',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export const VISUALIZER_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; media-src 'none'; connect-src 'none'; script-src 'none'; form-action 'none'; base-uri 'none'";

/**
 * Wrap rendered HTML in a self-contained document for a sandboxed iframe.
 * The CSP meta tag is defense in depth on top of the iframe `sandbox=""` (no
 * scripts, same-origin, forms, popups or top navigation).
 */
export function buildVisualizerDocument(html: string): string {
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="${VISUALIZER_CSP}">` +
    '<meta name="referrer" content="no-referrer">' +
    '<style>html{color-scheme:light}body{margin:12px;font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#111;background:#fff}img{max-width:100%;height:auto}</style>' +
    '</head><body>' +
    html +
    '</body></html>'
  );
}
