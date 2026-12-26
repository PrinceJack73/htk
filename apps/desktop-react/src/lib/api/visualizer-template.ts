/**
 * Small Handlebars-like renderer for `rq.visualizer` / `pm.visualizer` templates.
 *
 * Supports escaped `{{expr}}`, unescaped `{{{expr}}}` (and `{{& expr}}`),
 * nested paths (`user.profile.name`, `items[0].name`), `this`, `../`, `@root`,
 * `{{#if}}` / `{{else}}` / `{{/if}}`, `{{#unless}}`, `{{#each}}` with
 * `@index`/`@key`/`@first`/`@last`, `{{#with}}`, comments and whitespace
 * control (`{{~ ... ~}}`). Anything else (partials, subexpressions, unknown
 * block helpers, helper calls) is reported as an explicit unsupported-syntax
 * error instead of being silently rendered.
 */

export interface VisualizerRenderResult {
  html: string;
  error: string | null;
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
    };

interface Frame {
  value: unknown;
  parent: Frame | null;
  meta: Record<string, unknown>;
}

type TemplateNode =
  | { type: 'text'; value: string }
  | { type: 'escaped'; expr: ParsedExpression; original: string }
  | { type: 'raw'; expr: ParsedExpression; original: string }
  | {
      type: 'block';
      helper: 'if' | 'unless' | 'each' | 'with';
      expr: ParsedExpression;
      original: string;
      children: TemplateNode[];
      elseChildren: TemplateNode[];
    };

type Token =
  | { type: 'text'; value: string }
  | { type: 'escaped'; expr: ParsedExpression; original: string }
  | { type: 'raw'; expr: ParsedExpression; original: string }
  | { type: 'open'; helper: 'if' | 'unless' | 'each' | 'with'; expr: ParsedExpression; original: string }
  | { type: 'else'; original: string }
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

function isQuotedLiteral(expr: string): boolean {
  if (expr.length < 2) return false;
  const quote = expr[0];
  if (quote !== '"' && quote !== "'") return false;
  if (expr[expr.length - 1] !== quote) return false;
  // Reject trailing content after a closing quote, e.g. "a" "b".
  for (let index = 1; index < expr.length - 1; index++) {
    const char = expr[index];
    if (char === '\\') {
      index++;
      continue;
    }
    if (char === quote) return false;
  }
  return true;
}

function unquote(expr: string): string {
  const body = expr.slice(1, -1);
  return body.replace(/\\(['"\\nrt])/g, (_match, escaped: string) => {
    switch (escaped) {
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      default:
        return escaped;
    }
  });
}

function parseExpression(raw: string, originalToken: string): ParsedExpression {
  const original = raw.trim();
  if (!original) unsupported(`${originalToken} has no expression`);
  if (isQuotedLiteral(original)) {
    return { kind: 'literal', value: unquote(original), original };
  }
  if (/^-?\d+(?:\.\d+)?$/.test(original)) {
    return { kind: 'literal', value: Number(original), original };
  }
  if (original === 'true' || original === 'false') {
    return { kind: 'literal', value: original === 'true', original };
  }
  if (original === 'null') return { kind: 'literal', value: null, original };
  if (original === 'undefined') return { kind: 'literal', value: undefined, original };

  if (/[\s(){}]/.test(original) || original.includes('=')) {
    unsupported(`helper or subexpression "${originalToken}"`);
  }

  let rest = original;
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
      if (close < 0) unsupported(`path "${originalToken}" has an unclosed "["`);
      const inner = rest.slice(1, close).trim();
      if (!inner) unsupported(`path "${originalToken}" has an empty "[]"`);
      if (
        (inner.startsWith('"') && inner.endsWith('"')) ||
        (inner.startsWith("'") && inner.endsWith("'"))
      ) {
        segments.push(unquote(inner));
      } else {
        segments.push(inner);
      }
      rest = rest.slice(close + 1);
      if (rest.startsWith('.') || rest.startsWith('/')) rest = rest.slice(1);
      continue;
    }
    const match = PATH_IDENTIFIER.exec(rest);
    if (!match) unsupported(`path "${originalToken}"`);
    segments.push(match[0]);
    rest = rest.slice(match[0].length);
    if (rest.startsWith('.') || rest.startsWith('/')) {
      rest = rest.slice(1);
      if (!rest) syntaxError(`path "${originalToken}" ends with a separator`);
    } else if (rest.startsWith('[')) {
      // Continue with bracketed segment.
    } else if (rest) {
      unsupported(`path "${originalToken}"`);
    }
  }

  return { kind: 'path', up, root, dataKey, segments, original };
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
      const close = template.indexOf('}}}', open + 3);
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
      tokens.push({
        type: 'raw',
        expr: parseExpression(content, rawToken),
        original: rawToken,
      });
      index = close + 3;
      continue;
    }

    const close = template.indexOf('}}', open + 2);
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
    if (!trimmed) unsupported(`empty expression "${rawToken}"`);
    if (trimmed.startsWith('!')) {
      index = close + 2;
      continue;
    }
    if (trimmed.startsWith('>')) {
      unsupported(`partial "${rawToken}"`);
    }
    if (trimmed.startsWith('#')) {
      const body = trimmed.slice(1).trim();
      const helperMatch = /^([A-Za-z_$][A-Za-z0-9_$-]*)(?:\s+([\s\S]*))?$/.exec(body);
      if (!helperMatch) unsupported(`block "${rawToken}"`);
      const helper = helperMatch[1];
      if (helper !== 'if' && helper !== 'unless' && helper !== 'each' && helper !== 'with') {
        unsupported(`block helper "${rawToken}"`);
      }
      const exprText = (helperMatch[2] ?? '').trim();
      if (!exprText) unsupported(`block "${rawToken}" has no expression`);
      tokens.push({
        type: 'open',
        helper,
        expr: parseExpression(exprText, rawToken),
        original: rawToken,
      });
      index = close + 2;
      continue;
    }
    if (trimmed.startsWith('/')) {
      const name = trimmed.slice(1).trim();
      if (!/^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(name)) {
        unsupported(`closing block "${rawToken}"`);
      }
      tokens.push({ type: 'close', name, original: rawToken });
      index = close + 2;
      continue;
    }
    if (trimmed === 'else') {
      tokens.push({ type: 'else', original: rawToken });
      index = close + 2;
      continue;
    }
    if (/^else(?:\s|$)/.test(trimmed)) {
      unsupported(`"${rawToken}" (use nested {{#if}} blocks instead of else-if)`);
    }
    if (trimmed.startsWith('&')) {
      tokens.push({
        type: 'raw',
        expr: parseExpression(trimmed.slice(1), rawToken),
        original: rawToken,
      });
      index = close + 2;
      continue;
    }
    if (trimmed.startsWith('*')) {
      unsupported(`decorator "${rawToken}"`);
    }
    tokens.push({
      type: 'escaped',
      expr: parseExpression(trimmed, rawToken),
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
    helper: BlockNodeHelper;
    node: Extract<TemplateNode, { type: 'block' }>;
    inElse: boolean;
    parentChildren: TemplateNode[];
  }[] = [];

  for (const token of tokens) {
    if (token.type === 'text') {
      current.push({ type: 'text', value: token.value });
      continue;
    }
    if (token.type === 'escaped' || token.type === 'raw') {
      current.push({ type: token.type, expr: token.expr, original: token.original });
      continue;
    }
    if (token.type === 'open') {
      const node: Extract<TemplateNode, { type: 'block' }> = {
        type: 'block',
        helper: token.helper,
        expr: token.expr,
        original: token.original,
        children: [],
        elseChildren: [],
      };
      current.push(node);
      stack.push({ helper: token.helper, node, inElse: false, parentChildren: current });
      current = node.children;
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
    if (top.node.helper !== token.name) {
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

type BlockNodeHelper = 'if' | 'unless' | 'each' | 'with';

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
  if (!Object.prototype.hasOwnProperty.call(target, key)) return undefined;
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
    if (!current.parent) return { value: undefined, parent: null, meta: {} };
    current = current.parent;
  }
  return current;
}

function evaluateExpression(expr: ParsedExpression, frame: Frame, root: Frame): unknown {
  if (expr.kind === 'literal') return expr.value;
  const targetFrame = resolveFrame(frame, expr);
  if (expr.dataKey) {
    if (expr.dataKey === 'root') {
      let value: unknown = root.value;
      for (const segment of expr.segments) value = readProperty(value, segment);
      return value;
    }
    let value = targetFrame.meta[expr.dataKey];
    for (const segment of expr.segments) value = readProperty(value, segment);
    return value;
  }
  let value: unknown = expr.root ? root.value : targetFrame.value;
  if (expr.segments.length === 0) {
    // `{{this}}`, `{{.}}`, `{{../}}`, `{{@root}}` all return the frame value.
    return value;
  }
  for (const segment of expr.segments) value = readProperty(value, segment);
  return value;
}

function stringify(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return String(value);
}

function isFalsyForCondition(value: unknown): boolean {
  if (value === false || value == null || value === '' || value === 0) return true;
  if (Array.isArray(value) && value.length === 0) return true;
  return false;
}

function renderNodes(nodes: TemplateNode[], frame: Frame, root: Frame): string {
  let out = '';
  for (const node of nodes) {
    if (node.type === 'text') {
      out += node.value;
      continue;
    }
    if (node.type === 'escaped') {
      out += escapeHtml(stringify(evaluateExpression(node.expr, frame, root)));
      continue;
    }
    if (node.type === 'raw') {
      out += stringify(evaluateExpression(node.expr, frame, root));
      continue;
    }
    const value = evaluateExpression(node.expr, frame, root);
    if (node.helper === 'if') {
      out += renderNodes(
        isFalsyForCondition(value) ? node.elseChildren : node.children,
        frame,
        root,
      );
      continue;
    }
    if (node.helper === 'unless') {
      out += renderNodes(
        isFalsyForCondition(value) ? node.children : node.elseChildren,
        frame,
        root,
      );
      continue;
    }
    if (node.helper === 'with') {
      if (isFalsyForCondition(value)) {
        out += renderNodes(node.elseChildren, frame, root);
      } else {
        const child: Frame = { value, parent: frame, meta: { ...frame.meta } };
        out += renderNodes(node.children, child, root);
      }
      continue;
    }
    // each
    if (Array.isArray(value)) {
      if (value.length === 0) {
        out += renderNodes(node.elseChildren, frame, root);
        continue;
      }
      value.forEach((entry, index) => {
        const child: Frame = {
          value: entry,
          parent: frame,
          meta: {
            index,
            key: index,
            first: index === 0,
            last: index === value.length - 1,
          },
        };
        out += renderNodes(node.children, child, root);
      });
      continue;
    }
    if (value && typeof value === 'object') {
      const keys = Object.keys(value as Record<string, unknown>);
      if (keys.length === 0) {
        out += renderNodes(node.elseChildren, frame, root);
        continue;
      }
      keys.forEach((key, index) => {
        const child: Frame = {
          value: (value as Record<string, unknown>)[key],
          parent: frame,
          meta: {
            index,
            key,
            first: index === 0,
            last: index === keys.length - 1,
          },
        };
        out += renderNodes(node.children, child, root);
      });
      continue;
    }
    if (typeof value === 'string' && value.length > 0) {
      const characters = Array.from(value);
      characters.forEach((character, index) => {
        const child: Frame = {
          value: character,
          parent: frame,
          meta: {
            index,
            key: index,
            first: index === 0,
            last: index === characters.length - 1,
          },
        };
        out += renderNodes(node.children, child, root);
      });
      continue;
    }
    out += renderNodes(node.elseChildren, frame, root);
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
): VisualizerRenderResult {
  try {
    const source = typeof template === 'string' ? template : String(template ?? '');
    if (!source.trim()) return { html: '', error: null };
    const nodes = parseTemplate(source);
    const root: Frame = { value: data ?? {}, parent: null, meta: {} };
    return { html: renderNodes(nodes, root, root), error: null };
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
