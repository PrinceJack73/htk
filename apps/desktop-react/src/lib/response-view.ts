import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { prettyJsonText, tryDecodeJson, type BodyKind } from './body-content';

export type ResponseTextFormat =
  | 'json'
  | 'html'
  | 'css'
  | 'javascript'
  | 'xml'
  | 'markdown'
  | 'yaml'
  | 'text';

export const RESPONSE_TEXT_FORMATS: ResponseTextFormat[] = [
  'json',
  'html',
  'css',
  'javascript',
  'xml',
  'markdown',
  'yaml',
  'text',
];

export const RESPONSE_TEXT_FORMAT_LABELS: Record<ResponseTextFormat, string> = {
  json: 'JSON',
  html: 'HTML',
  css: 'CSS',
  javascript: 'JavaScript',
  xml: 'XML',
  markdown: 'Markdown',
  yaml: 'YAML',
  text: 'Text',
};

export function detectResponseTextFormat(
  contentType: string | null | undefined,
  kind: BodyKind,
  text: string,
): ResponseTextFormat {
  const type = (contentType ?? '').split(';')[0].trim().toLowerCase();
  if (kind === 'json' || type.includes('json')) return 'json';
  if (kind === 'html' || type === 'text/html' || type === 'application/xhtml+xml') {
    return 'html';
  }
  if (kind === 'xml' || type.includes('xml')) return 'xml';
  if (type.includes('css')) return 'css';
  if (type.includes('javascript') || type.includes('ecmascript')) return 'javascript';
  if (type.includes('markdown')) return 'markdown';
  if (type.includes('yaml') || type.includes('yml')) return 'yaml';
  if (kind === 'text' || type.startsWith('text/')) {
    // Inspect only a prefix instead of trimStart()-copying a huge body.
    let start = 0;
    while (start < text.length && /\s/.test(text[start])) start += 1;
    const first = text[start];
    if (first === '{' || first === '[') {
      if (tryDecodeJson(text).valid) return 'json';
    }
    const prefix = text.slice(start, start + 512);
    if (/^(?:<!doctype html|<html\b)/i.test(prefix)) return 'html';
    if (/^<\?xml\b/i.test(prefix)) return 'xml';
  }
  return 'text';
}


const MARKUP_VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

export function formatMarkup(text: string): string {
  const tokenPattern =
    /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<!DOCTYPE[^>]*>|<\?[\s\S]*?\?>|<\/?[^>]+>|[^<]+/gi;
  const tokens = text.match(tokenPattern);
  if (!tokens) return text.trim();
  const lines: string[] = [];
  let depth = 0;
  const push = (line: string) => {
    lines.push(`${'  '.repeat(Math.max(0, depth))}${line}`);
  };
  for (const raw of tokens) {
    const token = raw.trim();
    if (!token) continue;
    if (
      token.startsWith('<!--') ||
      token.startsWith('<![CDATA[') ||
      token.startsWith('<!') ||
      token.startsWith('<?')
    ) {
      push(token.replace(/\s+/g, ' '));
      continue;
    }
    if (token.startsWith('</')) {
      depth = Math.max(0, depth - 1);
      push(token);
      continue;
    }
    if (token.startsWith('<')) {
      const name = /^<([A-Za-z0-9:_-]+)/.exec(token)?.[1]?.toLowerCase() ?? '';
      const selfClosing = token.endsWith('/>') || MARKUP_VOID_TAGS.has(name);
      push(token);
      if (!selfClosing) depth += 1;
      continue;
    }
    const value = token.replace(/\s+/g, ' ').trim();
    if (value) push(value);
  }
  return lines.join('\n');
}

export function formatCss(text: string): string {
  let out = '';
  let depth = 0;
  let quote: string | null = null;
  let comment = false;
  let index = 0;
  const indent = () => '  '.repeat(Math.max(0, depth));
  const skipWhitespace = () => {
    while (index < text.length && /\s/.test(text[index])) index += 1;
  };
  while (index < text.length) {
    const char = text[index];
    if (comment) {
      out += char;
      if (char === '*' && text[index + 1] === '/') {
        out += '/';
        index += 2;
        comment = false;
      } else {
        index += 1;
      }
      continue;
    }
    if (quote) {
      out += char;
      index += 1;
      if (char === '\\' && index < text.length) {
        out += text[index];
        index += 1;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '/' && text[index + 1] === '*') {
      out += '/*';
      index += 2;
      comment = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      out += char;
      index += 1;
      continue;
    }
    if (char === '{') {
      out = `${out.replace(/[ \t]+$/, '')} {\n`;
      depth += 1;
      out += indent();
      index += 1;
      skipWhitespace();
      continue;
    }
    if (char === '}') {
      out = out.replace(/[ \t\n]+$/, '');
      if (out && !out.endsWith('\n')) out += '\n';
      depth = Math.max(0, depth - 1);
      out += `${indent()}}`;
      index += 1;
      skipWhitespace();
      if (index < text.length && text[index] !== '}' && text[index] !== ';' && text[index] !== ',') {
        out += `\n${indent()}`;
      }
      continue;
    }
    if (char === ';') {
      out = `${out.replace(/[ \t]+$/, '')};\n${indent()}`;
      index += 1;
      skipWhitespace();
      continue;
    }
    if (/\s/.test(char)) {
      if (out && !/[ \n]$/.test(out)) out += ' ';
      index += 1;
      continue;
    }
    out += char;
    index += 1;
  }
  return out.trim();
}

export function formatJavascript(text: string): string {
  let out = '';
  let depth = 0;
  let quote: string | null = null;
  let lineComment = false;
  let blockComment = false;
  let index = 0;
  const indent = () => '  '.repeat(Math.max(0, depth));
  const skipWhitespace = () => {
    while (index < text.length && /\s/.test(text[index])) index += 1;
  };
  const prevNonSpace = () => out.trimEnd().slice(-1);
  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1];
    if (lineComment) {
      out += char;
      index += 1;
      if (char === '\n') {
        lineComment = false;
        out += indent();
      }
      continue;
    }
    if (blockComment) {
      out += char;
      if (char === '*' && next === '/') {
        out += '/';
        index += 2;
        blockComment = false;
      } else {
        index += 1;
      }
      continue;
    }
    if (quote) {
      out += char;
      index += 1;
      if (char === '\\' && index < text.length) {
        out += text[index];
        index += 1;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '/' && next === '/') {
      out += '//';
      index += 2;
      lineComment = true;
      continue;
    }
    if (char === '/' && next === '*') {
      out += '/*';
      index += 2;
      blockComment = true;
      continue;
    }
    if (
      char === '/' &&
      (prevNonSpace() === '' ||
        '=(:,![&|?{};+-*%<>'.includes(prevNonSpace()))
    ) {
      out += '/';
      index += 1;
      let inClass = false;
      while (index < text.length) {
        const regexChar = text[index];
        out += regexChar;
        index += 1;
        if (regexChar === '\\' && index < text.length) {
          out += text[index];
          index += 1;
        } else if (regexChar === '[') {
          inClass = true;
        } else if (regexChar === ']') {
          inClass = false;
        } else if (regexChar === '/' && !inClass) {
          break;
        } else if (regexChar === '\n') {
          break;
        }
      }
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      out += char;
      index += 1;
      continue;
    }
    if (char === '{') {
      out = `${out.replace(/[ \t]+$/, '')} {\n${'  '.repeat(depth + 1)}`;
      depth += 1;
      index += 1;
      skipWhitespace();
      continue;
    }
    if (char === '}') {
      out = out.replace(/[ \t\n]+$/, '');
      depth = Math.max(0, depth - 1);
      out += `\n${indent()}}`;
      index += 1;
      skipWhitespace();
      if (index < text.length && ![';', ',', ')', ']', '.', '}'].includes(text[index])) {
        out += `\n${indent()}`;
      }
      continue;
    }
    if (char === ';') {
      out = `${out.replace(/[ \t]+$/, '')};\n${indent()}`;
      index += 1;
      skipWhitespace();
      continue;
    }
    if (/\s/.test(char)) {
      if (out && !/[ \n(\[]$/.test(out)) out += ' ';
      index += 1;
      continue;
    }
    out += char;
    index += 1;
  }
  return out.trim();
}

export function formatResponseText(
  text: string,
  format: ResponseTextFormat,
): { text: string; warning: string | null } {
  if (format === 'json') {
    const pretty = prettyJsonText(text);
    if (pretty !== null) return { text: pretty, warning: null };
    return { text, warning: 'Not valid JSON. Showing the raw text instead.' };
  }
  if (format === 'yaml') {
    try {
      const parsed = parseYaml(text);
      if (typeof parsed === 'undefined') return { text, warning: null };
      return { text: stringifyYaml(parsed).trimEnd(), warning: null };
    } catch {
      return { text, warning: 'Not valid YAML. Showing the raw text instead.' };
    }
  }
  if (format === 'html' || format === 'xml') {
    try {
      return { text: formatMarkup(text), warning: null };
    } catch {
      return { text, warning: null };
    }
  }
  if (format === 'css') {
    try {
      return { text: formatCss(text), warning: null };
    } catch {
      return { text, warning: null };
    }
  }
  if (format === 'javascript') {
    try {
      return { text: formatJavascript(text), warning: null };
    } catch {
      return { text, warning: null };
    }
  }
  return { text, warning: null };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function countSearchMatches(text: string, query: string): number {
  const needle = query.trim();
  if (!needle) return 0;
  // For modest strings keep exact toLowerCase semantics. For huge responses,
  // avoid allocating a second full-size lowercase copy: a case-insensitive
  // regex scans the original string in place.
  if (text.length > 2 * 1024 * 1024) {
    const pattern = new RegExp(escapeRegExp(needle), 'gi');
    let count = 0;
    while (pattern.exec(text) !== null) count += 1;
    return count;
  }
  const haystack = text.toLowerCase();
  const lower = needle.toLowerCase();
  let count = 0;
  let index = 0;
  while (index <= haystack.length) {
    const found = haystack.indexOf(lower, index);
    if (found < 0) break;
    count += 1;
    index = found + Math.max(1, lower.length);
  }
  return count;
}

export function filterTextLines(text: string, query: string): string {
  const needle = query.trim().toLowerCase();
  if (!needle) return text;
  return text
    .split('\n')
    .filter((line) => line.toLowerCase().includes(needle))
    .join('\n');
}

// ---------------------------------------------------------------------------
// Lightweight syntax highlighting for response text views
// ---------------------------------------------------------------------------

export type SyntaxTokenKind =
  | 'plain'
  | 'punctuation'
  | 'operator'
  | 'comment'
  | 'meta'
  | 'key'
  | 'attr'
  | 'property'
  | 'selector'
  | 'tag'
  | 'string'
  | 'number'
  | 'boolean'
  | 'null'
  | 'keyword'
  | 'heading'
  | 'emphasis'
  | 'link'
  | 'code';

export interface SyntaxToken {
  kind: SyntaxTokenKind;
  text: string;
}

export interface HighlightedSyntaxToken extends SyntaxToken {
  matched: boolean;
}

export interface HighlightedTextLine {
  tokens: HighlightedSyntaxToken[];
}

export const SYNTAX_TOKEN_COLORS: Record<SyntaxTokenKind, string> = {
  plain: 'var(--htk-text-primary)',
  punctuation: 'var(--htk-text-tertiary)',
  operator: 'var(--htk-text-tertiary)',
  comment: 'var(--htk-text-tertiary)',
  meta: 'var(--htk-text-tertiary)',
  key: 'var(--htk-info)',
  attr: 'var(--htk-warn)',
  property: 'var(--htk-info)',
  selector: 'var(--htk-warn)',
  tag: 'var(--htk-info)',
  string: 'var(--htk-signal)',
  number: 'var(--htk-warn)',
  boolean: 'var(--htk-method-patch)',
  null: 'var(--htk-text-tertiary)',
  keyword: 'var(--htk-method-patch)',
  heading: 'var(--htk-info)',
  emphasis: 'var(--htk-text-primary)',
  link: 'var(--htk-info)',
  code: 'var(--htk-signal)',
};

/**
 * Last-resort memory-exhaustion guard for the lazy line source. 128 MB bodies
 * are well below this and stay interactive with line numbers, highlighting,
 * chunked long lines and search; only truly extreme multi-hundred-MB strings
 * hit this with a clear message instead of exhausting the renderer heap.
 */
export const RESPONSE_TEXT_SAFETY_MAX_CHARS = 1024 * 1024 * 1024;
/** @deprecated Highlighting no longer has a low character cap. */
export const RESPONSE_TEXT_HIGHLIGHT_MAX_CHARS = RESPONSE_TEXT_SAFETY_MAX_CHARS;
/** @deprecated Tokenization is lazy per visible line and has no token cap. */
export const RESPONSE_TEXT_HIGHLIGHT_MAX_TOKENS = Number.POSITIVE_INFINITY;
/** @deprecated Numbered lines are virtualized and have no line-count cap. */
export const RESPONSE_TEXT_MAX_NUMBERED_LINES = Number.POSITIVE_INFINITY;
/**
 * Whole-body pretty-printers duplicate the entire response. Large bodies keep
 * raw bytes syntax-highlighted lazily instead of allocating another huge copy.
 */
export const RESPONSE_TEXT_FORMAT_MAX_CHARS = 8 * 1024 * 1024;
/**
 * Very long logical lines (minified JSON, base64 inside text, etc.) are split
 * into virtual display rows so a single 128 MB line cannot freeze layout.
 */
export const RESPONSE_TEXT_LONG_LINE_CHARS = 2048;

function pushToken(tokens: SyntaxToken[], kind: SyntaxTokenKind, text: string): void {
  if (!text) return;
  const last = tokens[tokens.length - 1];
  if (last && last.kind === kind) last.text += text;
  else tokens.push({ kind, text });
}

function scanQuoted(text: string, start: number, quote: string, allowNewlines = true): number {
  let index = start + 1;
  while (index < text.length) {
    const char = text[index];
    if (char === '\\') {
      index += 2;
      continue;
    }
    if (char === quote) return index + 1;
    if (char === '\n' && !allowNewlines) return index;
    index += 1;
  }
  return text.length;
}

function scanLineComment(text: string, start: number): number {
  const newline = text.indexOf('\n', start);
  return newline < 0 ? text.length : newline;
}

function stickyMatch(pattern: RegExp, text: string, index: number): string | null {
  pattern.lastIndex = index;
  const match = pattern.exec(text);
  return match ? match[0] : null;
}

function tokenizePlain(text: string): SyntaxToken[] {
  return text ? [{ kind: 'plain', text }] : [];
}

function tokenizeJson(text: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const numberPattern = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (/\s/.test(char)) {
      let end = index + 1;
      while (end < text.length && /\s/.test(text[end])) end += 1;
      pushToken(tokens, 'plain', text.slice(index, end));
      index = end;
      continue;
    }
    if (char === '"' || char === "'") {
      const end = scanQuoted(text, index, char, true);
      let lookahead = end;
      while (lookahead < text.length && /\s/.test(text[lookahead])) lookahead += 1;
      pushToken(
        tokens,
        text[lookahead] === ':' ? 'key' : 'string',
        text.slice(index, end),
      );
      index = end;
      continue;
    }
    if (char === '-' || (char >= '0' && char <= '9')) {
      const number = stickyMatch(numberPattern, text, index);
      if (number) {
        pushToken(tokens, 'number', number);
        index += number.length;
        continue;
      }
    }
    const rest = text.slice(index, index + 5);
    if (/^(?:true|false)(?![A-Za-z0-9_$])/.test(rest)) {
      const value = rest.startsWith('true') ? 'true' : 'false';
      pushToken(tokens, 'boolean', value);
      index += value.length;
      continue;
    }
    if (/^null(?![A-Za-z0-9_$])/.test(rest)) {
      pushToken(tokens, 'null', 'null');
      index += 4;
      continue;
    }
    if ('{}[],:'.includes(char)) {
      pushToken(tokens, 'punctuation', char);
      index += 1;
      continue;
    }
    pushToken(tokens, 'plain', char);
    index += 1;
  }
  return tokens;
}

function tokenizeMarkup(text: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  let index = 0;
  while (index < text.length) {
    if (text.startsWith('<!--', index)) {
      const close = text.indexOf('-->', index + 4);
      const end = close < 0 ? text.length : close + 3;
      pushToken(tokens, 'comment', text.slice(index, end));
      index = end;
      continue;
    }
    if (text.startsWith('<![CDATA[', index)) {
      const close = text.indexOf(']]>', index + 9);
      const end = close < 0 ? text.length : close + 3;
      pushToken(tokens, 'meta', text.slice(index, end));
      index = end;
      continue;
    }
    if (text.startsWith('<!', index)) {
      const close = text.indexOf('>', index + 2);
      const end = close < 0 ? text.length : close + 1;
      pushToken(tokens, 'meta', text.slice(index, end));
      index = end;
      continue;
    }
    if (text.startsWith('<?', index)) {
      const close = text.indexOf('?>', index + 2);
      const end = close < 0 ? text.length : close + 2;
      pushToken(tokens, 'meta', text.slice(index, end));
      index = end;
      continue;
    }
    const next = text[index + 1] ?? '';
    if (
      text[index] === '<' &&
      (next === '/' || /[A-Za-z]/.test(next))
    ) {
      if (next === '/') {
        pushToken(tokens, 'punctuation', '</');
        index += 2;
      } else {
        pushToken(tokens, 'punctuation', '<');
        index += 1;
      }
      const nameStart = index;
      while (index < text.length && /[A-Za-z0-9:_-]/.test(text[index])) index += 1;
      pushToken(tokens, 'tag', text.slice(nameStart, index));
      while (index < text.length) {
        const char = text[index];
        if (char === '>') {
          pushToken(tokens, 'punctuation', '>');
          index += 1;
          break;
        }
        if (char === '/' && text[index + 1] === '>') {
          pushToken(tokens, 'punctuation', '/>');
          index += 2;
          break;
        }
        if (/\s/.test(char)) {
          let end = index + 1;
          while (end < text.length && /\s/.test(text[end])) end += 1;
          pushToken(tokens, 'plain', text.slice(index, end));
          index = end;
          continue;
        }
        if (char === '=') {
          pushToken(tokens, 'punctuation', '=');
          index += 1;
          continue;
        }
        if (char === '"' || char === "'") {
          const end = scanQuoted(text, index, char, true);
          pushToken(tokens, 'string', text.slice(index, end));
          index = end;
          continue;
        }
        if (char === '<') break;
        const attrStart = index;
        while (index < text.length && !/[\s=/>]/.test(text[index])) index += 1;
        if (index === attrStart) index += 1;
        pushToken(tokens, 'attr', text.slice(attrStart, index));
      }
      continue;
    }
    let end = text.indexOf('<', index);
    if (end < 0) end = text.length;
    if (end === index) end += 1;
    pushToken(tokens, 'plain', text.slice(index, end));
    index = end;
  }
  return tokens;
}

const CSS_RULE_LIST_AT_RULES = new Set([
  'media',
  'supports',
  'container',
  'layer',
  'keyframes',
  'document',
  'scope',
]);

function tokenizeCss(text: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const numberPattern = /#[0-9a-fA-F]{3,8}\b|(?:\d+\.?\d*|\.\d+)(?:[a-z%]+)?/iy;
  const blocks: boolean[] = [];
  let inValue = false;
  let preludeAtRule: string | null = null;
  let index = 0;
  const inDeclarations = () => blocks.length > 0 && blocks[blocks.length - 1];
  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1] ?? '';
    if (/\s/.test(char)) {
      let end = index + 1;
      while (end < text.length && /\s/.test(text[end])) end += 1;
      pushToken(tokens, 'plain', text.slice(index, end));
      index = end;
      continue;
    }
    if (char === '/' && next === '*') {
      const close = text.indexOf('*/', index + 2);
      const end = close < 0 ? text.length : close + 2;
      pushToken(tokens, 'comment', text.slice(index, end));
      index = end;
      continue;
    }
    if (char === '"' || char === "'") {
      const end = scanQuoted(text, index, char, false);
      pushToken(tokens, 'string', text.slice(index, end));
      index = end;
      continue;
    }
    if (char === '{') {
      const blockIsDeclarations = !(
        preludeAtRule !== null && CSS_RULE_LIST_AT_RULES.has(preludeAtRule)
      );
      blocks.push(blockIsDeclarations);
      preludeAtRule = null;
      inValue = false;
      pushToken(tokens, 'punctuation', char);
      index += 1;
      continue;
    }
    if (char === '}') {
      blocks.pop();
      preludeAtRule = null;
      inValue = false;
      pushToken(tokens, 'punctuation', char);
      index += 1;
      continue;
    }
    if (!inDeclarations()) {
      if (char === '@') {
        let end = index + 1;
        while (end < text.length && /[A-Za-z0-9_-]/.test(text[end])) end += 1;
        const name = text.slice(index + 1, end).toLowerCase();
        if (name) preludeAtRule = name;
        pushToken(tokens, 'keyword', text.slice(index, end));
        index = end;
        continue;
      }
      if (char === '#' || char === '.' || char === ':') {
        pushToken(tokens, 'punctuation', char);
        index += 1;
        continue;
      }
      if (/[A-Za-z_-]/.test(char)) {
        let end = index + 1;
        while (end < text.length && /[A-Za-z0-9_-]/.test(text[end])) end += 1;
        pushToken(tokens, 'selector', text.slice(index, end));
        index = end;
        continue;
      }
      if (/[0-9]/.test(char)) {
        const number = stickyMatch(numberPattern, text, index);
        if (number) {
          pushToken(tokens, 'number', number);
          index += number.length;
          continue;
        }
      }
      pushToken(tokens, 'punctuation', char);
      index += 1;
      continue;
    }
    if (char === ';') {
      inValue = false;
      pushToken(tokens, 'punctuation', char);
      index += 1;
      continue;
    }
    if (!inValue) {
      if (char === ':') {
        inValue = true;
        pushToken(tokens, 'punctuation', char);
        index += 1;
        continue;
      }
      if (/[A-Za-z_-]/.test(char)) {
        let end = index + 1;
        while (end < text.length && /[A-Za-z0-9_-]/.test(text[end])) end += 1;
        pushToken(tokens, 'property', text.slice(index, end));
        index = end;
        continue;
      }
      pushToken(tokens, 'punctuation', char);
      index += 1;
      continue;
    }
    if (char === '!' && /^important\b/i.test(text.slice(index + 1))) {
      const match = /^!important\b/i.exec(text.slice(index))![0];
      pushToken(tokens, 'keyword', match);
      index += match.length;
      continue;
    }
    if (/[0-9#.]/.test(char)) {
      const number = stickyMatch(numberPattern, text, index);
      if (number) {
        pushToken(tokens, 'number', number);
        index += number.length;
        continue;
      }
    }
    if (/[A-Za-z_-]/.test(char)) {
      let end = index + 1;
      while (end < text.length && /[A-Za-z0-9_-]/.test(text[end])) end += 1;
      pushToken(tokens, 'keyword', text.slice(index, end));
      index = end;
      continue;
    }
    pushToken(tokens, 'punctuation', char);
    index += 1;
  }
  return tokens;
}

const JS_KEYWORDS = new Set([
  'async',
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'export',
  'extends',
  'finally',
  'for',
  'from',
  'function',
  'get',
  'if',
  'import',
  'in',
  'instanceof',
  'let',
  'new',
  'of',
  'return',
  'set',
  'static',
  'super',
  'switch',
  'this',
  'throw',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'yield',
]);

function tokenizeJavascript(text: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const numberPattern =
    /0[xX][0-9a-fA-F_]+n?|0[bB][01_]+n?|0[oO][0-7_]+n?|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?[\d_]+)?n?/y;
  let lastSignificant = '';
  let index = 0;
  const append = (kind: SyntaxTokenKind, value: string) => {
    pushToken(tokens, kind, value);
    const trimmed = value.trimEnd();
    if (trimmed) lastSignificant = trimmed[trimmed.length - 1];
  };
  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1] ?? '';
    if (/\s/.test(char)) {
      let end = index + 1;
      while (end < text.length && /\s/.test(text[end])) end += 1;
      pushToken(tokens, 'plain', text.slice(index, end));
      index = end;
      continue;
    }
    if (char === '/' && next === '/') {
      const end = scanLineComment(text, index);
      append('comment', text.slice(index, end));
      index = end;
      continue;
    }
    if (char === '/' && next === '*') {
      const close = text.indexOf('*/', index + 2);
      const end = close < 0 ? text.length : close + 2;
      append('comment', text.slice(index, end));
      index = end;
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      const end = scanQuoted(text, index, char, char === '`');
      append('string', text.slice(index, end));
      index = end;
      continue;
    }
    if (
      char === '/' &&
      (lastSignificant === '' || '=(:,![&|?{};+-*%<>'.includes(lastSignificant))
    ) {
      let end = index + 1;
      let inClass = false;
      while (end < text.length) {
        const regexChar = text[end];
        end += 1;
        if (regexChar === '\\' && end < text.length) end += 1;
        else if (regexChar === '[') inClass = true;
        else if (regexChar === ']') inClass = false;
        else if (regexChar === '/' && !inClass) break;
        else if (regexChar === '\n') break;
      }
      append('keyword', text.slice(index, end));
      index = end;
      continue;
    }
    if (/[0-9]/.test(char) || (char === '.' && /[0-9]/.test(next))) {
      const number = stickyMatch(numberPattern, text, index);
      if (number) {
        append('number', number);
        index += number.length;
        continue;
      }
    }
    if (/[A-Za-z_$]/.test(char)) {
      let end = index + 1;
      while (end < text.length && /[A-Za-z0-9_$]/.test(text[end])) end += 1;
      const word = text.slice(index, end);
      let lookahead = end;
      while (lookahead < text.length && /\s/.test(text[lookahead])) lookahead += 1;
      let kind: SyntaxTokenKind = 'plain';
      if (word === 'true' || word === 'false') kind = 'boolean';
      else if (word === 'null' || word === 'undefined') kind = 'null';
      else if (JS_KEYWORDS.has(word)) kind = 'keyword';
      else if (
        text[lookahead] === ':' &&
        (lastSignificant === '{' || lastSignificant === ',')
      ) {
        kind = 'key';
      }
      append(kind, word);
      index = end;
      continue;
    }
    append('punctuation', char);
    index += 1;
  }
  return tokens;
}

function findYamlColon(line: string, start: number): number {
  let quote: string | null = null;
  for (let index = start; index < line.length; index += 1) {
    const char = line[index];
    if (quote) {
      if (quote === '"' && char === '\\') {
        index += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (
      char === '#' &&
      (index === start || /\s/.test(line[index - 1]))
    ) {
      return -1;
    }
    if (char === ':' && (index + 1 === line.length || /\s/.test(line[index + 1]))) {
      return index;
    }
  }
  return -1;
}

function tokenizeYamlValue(line: string, start: number, tokens: SyntaxToken[]): void {
  let index = start;
  while (index < line.length && /\s/.test(line[index])) index += 1;
  pushToken(tokens, 'plain', line.slice(start, index));
  if (index >= line.length) return;
  if (line[index] === '#') {
    pushToken(tokens, 'comment', line.slice(index));
    return;
  }
  const char = line[index];
  if (char === '"' || char === "'") {
    const end = scanQuoted(line, index, char, false);
    pushToken(tokens, 'string', line.slice(index, end));
    const rest = line.slice(end);
    if (rest) {
      const commentAt = rest.search(/(?:^|\s)#/);
      if (commentAt >= 0) {
        const split = rest[commentAt] === '#' ? commentAt : commentAt + 1;
        pushToken(tokens, 'plain', rest.slice(0, split));
        pushToken(tokens, 'comment', rest.slice(split));
      } else {
        pushToken(tokens, 'plain', rest);
      }
    }
    return;
  }
  let commentAt = -1;
  for (let cursor = index; cursor < line.length; cursor += 1) {
    if (
      line[cursor] === '#' &&
      cursor > index &&
      /\s/.test(line[cursor - 1])
    ) {
      commentAt = cursor;
      break;
    }
  }
  const valueEnd = commentAt < 0 ? line.length : commentAt;
  const value = line.slice(index, valueEnd);
  const trimmedEnd = value.trimEnd();
  const trailing = value.slice(trimmedEnd.length);
  if (trimmedEnd) {
    let kind: SyntaxTokenKind = 'string';
    if (/^(?:true|false|yes|no|on|off)$/i.test(trimmedEnd)) kind = 'boolean';
    else if (/^(?:null|~)$/i.test(trimmedEnd)) kind = 'null';
    else if (
      /^[-+]?(?:0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?|\.\d+)$/.test(
        trimmedEnd,
      )
    ) {
      kind = 'number';
    } else if (/^[|>][+-]?\d*$/.test(trimmedEnd)) kind = 'keyword';
    pushToken(tokens, kind, trimmedEnd);
  }
  pushToken(tokens, 'plain', trailing);
  if (commentAt >= 0) pushToken(tokens, 'comment', line.slice(commentAt));
}

function tokenizeYamlLine(line: string, tokens: SyntaxToken[]): void {
  let index = 0;
  while (index < line.length && /\s/.test(line[index])) index += 1;
  pushToken(tokens, 'plain', line.slice(0, index));
  if (index >= line.length) return;
  if (line[index] === '#') {
    pushToken(tokens, 'comment', line.slice(index));
    return;
  }
  const marker = /^(?:---|\.\.\.)(?=\s|$)/.exec(line.slice(index));
  if (marker) {
    pushToken(tokens, 'meta', marker[0]);
    index += marker[0].length;
    tokenizeYamlValue(line, index, tokens);
    return;
  }
  while (line[index] === '-' && (index + 1 === line.length || /\s/.test(line[index + 1]))) {
    pushToken(tokens, 'punctuation', '-');
    index += 1;
    const spacesStart = index;
    while (index < line.length && /\s/.test(line[index])) index += 1;
    pushToken(tokens, 'plain', line.slice(spacesStart, index));
  }
  if (index >= line.length) return;
  if (line[index] === '#') {
    pushToken(tokens, 'comment', line.slice(index));
    return;
  }
  const colon = findYamlColon(line, index);
  if (colon > index && !'[{'.includes(line[index])) {
    const keyPart = line.slice(index, colon);
    const trimmedKey = keyPart.trimEnd();
    pushToken(tokens, 'key', trimmedKey);
    pushToken(tokens, 'plain', keyPart.slice(trimmedKey.length));
    pushToken(tokens, 'punctuation', ':');
    tokenizeYamlValue(line, colon + 1, tokens);
    return;
  }
  tokenizeYamlValue(line, index, tokens);
}

function tokenizeYaml(text: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    if (index > 0) pushToken(tokens, 'plain', '\n');
    tokenizeYamlLine(line, tokens);
  });
  return tokens;
}

function tokenizeInlineMarkdown(text: string, tokens: SyntaxToken[]): void {
  let index = 0;
  let plainStart = 0;
  const flushPlain = (end: number) => {
    if (end > plainStart) pushToken(tokens, 'plain', text.slice(plainStart, end));
  };
  while (index < text.length) {
    const char = text[index];
    if (text.startsWith('<!--', index)) {
      const close = text.indexOf('-->', index + 4);
      const end = close < 0 ? text.length : close + 3;
      flushPlain(index);
      pushToken(tokens, 'comment', text.slice(index, end));
      index = end;
      plainStart = index;
      continue;
    }
    if (char === '`') {
      let ticks = 0;
      while (text[index + ticks] === '`') ticks += 1;
      const close = text.indexOf('`'.repeat(ticks), index + ticks);
      if (close >= 0) {
        flushPlain(index);
        const end = close + ticks;
        pushToken(tokens, 'code', text.slice(index, end));
        index = end;
        plainStart = index;
        continue;
      }
    }
    if ((char === '[' || (char === '!' && text[index + 1] === '['))) {
      const link = /^!?\[([^\]]*)\]\(([^)]*)\)/.exec(text.slice(index));
      if (link) {
        flushPlain(index);
        pushToken(tokens, 'link', link[0]);
        index += link[0].length;
        plainStart = index;
        continue;
      }
    }
    if (
      (char === '*' && text[index + 1] === '*') ||
      (char === '_' && text[index + 1] === '_')
    ) {
      const marker = char.repeat(2);
      const close = text.indexOf(marker, index + 2);
      if (close > index + 2) {
        flushPlain(index);
        const end = close + 2;
        pushToken(tokens, 'emphasis', text.slice(index, end));
        index = end;
        plainStart = index;
        continue;
      }
    }
    if (char === '*' || char === '_') {
      const close = text.indexOf(char, index + 1);
      if (close > index + 1) {
        flushPlain(index);
        const end = close + 1;
        pushToken(tokens, 'emphasis', text.slice(index, end));
        index = end;
        plainStart = index;
        continue;
      }
    }
    index += 1;
  }
  flushPlain(text.length);
}

const MARKDOWN_FENCE = /^\s*(```+|~~~+)/;

function tokenizeMarkdownLine(
  line: string,
  tokens: SyntaxToken[],
  fence: { marker: string } | null,
): { marker: string } | null {
  if (fence) {
    if (line.trimStart().startsWith(fence.marker)) {
      pushToken(tokens, 'meta', line);
      return null;
    }
    pushToken(tokens, 'code', line);
    return fence;
  }
  const fenceMatch = MARKDOWN_FENCE.exec(line);
  if (fenceMatch) {
    pushToken(tokens, 'meta', line);
    return { marker: fenceMatch[1] };
  }
  if (/^\s{0,3}#{1,6}(?:\s|$)/.test(line)) {
    pushToken(tokens, 'heading', line);
    return null;
  }
  if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
    pushToken(tokens, 'meta', line);
    return null;
  }
  const quote = /^(\s*>\s?)/.exec(line);
  if (quote) {
    pushToken(tokens, 'punctuation', quote[1]);
    tokenizeInlineMarkdown(line.slice(quote[1].length), tokens);
    return null;
  }
  const list = /^(\s*)([-*+]|\d+\.)(\s+)/.exec(line);
  if (list) {
    pushToken(tokens, 'plain', list[1]);
    pushToken(tokens, 'punctuation', list[2]);
    pushToken(tokens, 'plain', list[3]);
    tokenizeInlineMarkdown(line.slice(list[0].length), tokens);
    return null;
  }
  tokenizeInlineMarkdown(line, tokens);
  return null;
}

function tokenizeMarkdown(text: string): SyntaxToken[] {
  const tokens: SyntaxToken[] = [];
  let fence: { marker: string } | null = null;
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    if (index > 0) pushToken(tokens, 'plain', '\n');
    fence = tokenizeMarkdownLine(lines[index], tokens, fence);
  }
  return tokens;
}

export function tokenizeResponseText(
  text: string,
  format: ResponseTextFormat,
): SyntaxToken[] {
  switch (format) {
    case 'json':
      return tokenizeJson(text);
    case 'html':
    case 'xml':
      return tokenizeMarkup(text);
    case 'css':
      return tokenizeCss(text);
    case 'javascript':
      return tokenizeJavascript(text);
    case 'yaml':
      return tokenizeYaml(text);
    case 'markdown':
      return tokenizeMarkdown(text);
    case 'text':
    default:
      return tokenizePlain(text);
  }
}

// ---------------------------------------------------------------------------
// Lazy per-line tokenizers for virtualized large responses
// ---------------------------------------------------------------------------

export type ResponseLineSyntaxState =
  | { format: 'text' }
  | { format: 'json'; quote: string | null }
  | {
      format: 'markup';
      mode: 'text' | 'comment' | 'cdata' | 'decl' | 'pi' | 'tag';
      quote: string | null;
    }
  | {
      format: 'css';
      blocks: boolean[];
      inValue: boolean;
      preludeAtRule: string | null;
      inComment: boolean;
    }
  | {
      format: 'javascript';
      lastSignificant: string;
      blockComment: boolean;
      templateQuote: string | null;
    }
  | { format: 'yaml' }
  | { format: 'markdown'; fenceMarker: string | null };

export function initialResponseLineSyntaxState(
  format: ResponseTextFormat,
): ResponseLineSyntaxState {
  switch (format) {
    case 'json':
      return { format: 'json', quote: null };
    case 'html':
    case 'xml':
      return { format: 'markup', mode: 'text', quote: null };
    case 'css':
      return {
        format: 'css',
        blocks: [],
        inValue: false,
        preludeAtRule: null,
        inComment: false,
      };
    case 'javascript':
      return {
        format: 'javascript',
        lastSignificant: '',
        blockComment: false,
        templateQuote: null,
      };
    case 'yaml':
      return { format: 'yaml' };
    case 'markdown':
      return { format: 'markdown', fenceMarker: null };
    case 'text':
    default:
      return { format: 'text' };
  }
}

/** Scan a single line from just after an opening quote (or a continuation). */
function scanToClosingQuote(
  line: string,
  start: number,
  quote: string,
): { end: number; closed: boolean } {
  let index = start;
  while (index < line.length) {
    const char = line[index];
    if (char === '\\') {
      index += 2;
      continue;
    }
    if (char === quote) return { end: index + 1, closed: true };
    index += 1;
  }
  return { end: line.length, closed: false };
}

function nextLineStartsWithColon(nextLine: string | null | undefined): boolean {
  if (!nextLine) return false;
  let index = 0;
  while (index < nextLine.length && /\s/.test(nextLine[index])) index += 1;
  return nextLine[index] === ':';
}

function tokenizeJsonLine(
  line: string,
  state: Extract<ResponseLineSyntaxState, { format: 'json' }>,
  nextLine?: string | null,
): { tokens: SyntaxToken[]; state: ResponseLineSyntaxState } {
  const tokens: SyntaxToken[] = [];
  const numberPattern = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  let quote = state.quote;
  let index = 0;
  const classifyString = (end: number): SyntaxTokenKind => {
    let lookahead = end;
    while (lookahead < line.length && /\s/.test(line[lookahead])) lookahead += 1;
    if (lookahead < line.length) return line[lookahead] === ':' ? 'key' : 'string';
    return nextLineStartsWithColon(nextLine) ? 'key' : 'string';
  };
  if (quote) {
    const scanned = scanToClosingQuote(line, 0, quote);
    pushToken(tokens, 'string', line.slice(0, scanned.end));
    index = scanned.end;
    if (!scanned.closed) return { tokens, state: { format: 'json', quote } };
    quote = null;
  }
  while (index < line.length) {
    const char = line[index];
    if (/\s/.test(char)) {
      let end = index + 1;
      while (end < line.length && /\s/.test(line[end])) end += 1;
      pushToken(tokens, 'plain', line.slice(index, end));
      index = end;
      continue;
    }
    if (char === '"' || char === "'") {
      const scanned = scanToClosingQuote(line, index + 1, char);
      pushToken(
        tokens,
        scanned.closed ? classifyString(scanned.end) : 'string',
        line.slice(index, scanned.end),
      );
      index = scanned.end;
      if (!scanned.closed) {
        quote = char;
        break;
      }
      continue;
    }
    if (char === '-' || (char >= '0' && char <= '9')) {
      const number = stickyMatch(numberPattern, line, index);
      if (number) {
        pushToken(tokens, 'number', number);
        index += number.length;
        continue;
      }
    }
    const rest = line.slice(index, index + 5);
    if (/^(?:true|false)(?![A-Za-z0-9_$])/.test(rest)) {
      const value = rest.startsWith('true') ? 'true' : 'false';
      pushToken(tokens, 'boolean', value);
      index += value.length;
      continue;
    }
    if (/^null(?![A-Za-z0-9_$])/.test(rest)) {
      pushToken(tokens, 'null', 'null');
      index += 4;
      continue;
    }
    if ('{}[],:'.includes(char)) {
      pushToken(tokens, 'punctuation', char);
      index += 1;
      continue;
    }
    pushToken(tokens, 'plain', char);
    index += 1;
  }
  return { tokens, state: { format: 'json', quote } };
}

function tokenizeMarkupLine(
  line: string,
  state: Extract<ResponseLineSyntaxState, { format: 'markup' }>,
): { tokens: SyntaxToken[]; state: ResponseLineSyntaxState } {
  const tokens: SyntaxToken[] = [];
  let mode = state.mode;
  let quote = state.quote;
  let index = 0;
  const push = (kind: SyntaxTokenKind, text: string) => pushToken(tokens, kind, text);
  const scanToTerminator = (terminator: string, kind: SyntaxTokenKind) => {
    const close = line.indexOf(terminator, index);
    if (close < 0) {
      push(kind, line.slice(index));
      index = line.length;
      return false;
    }
    const end = close + terminator.length;
    push(kind, line.slice(index, end));
    index = end;
    return true;
  };
  const scanTag = () => {
    while (index < line.length) {
      const char = line[index];
      if (char === '>') {
        push('punctuation', '>');
        index += 1;
        mode = 'text';
        quote = null;
        return;
      }
      if (char === '/' && line[index + 1] === '>') {
        push('punctuation', '/>');
        index += 2;
        mode = 'text';
        quote = null;
        return;
      }
      if (/\s/.test(char)) {
        let end = index + 1;
        while (end < line.length && /\s/.test(line[end])) end += 1;
        push('plain', line.slice(index, end));
        index = end;
        continue;
      }
      if (char === '=') {
        push('punctuation', '=');
        index += 1;
        continue;
      }
      if (char === '"' || char === "'") {
        const scanned = scanToClosingQuote(line, index + 1, char);
        push('string', line.slice(index, scanned.end));
        index = scanned.end;
        if (!scanned.closed) {
          mode = 'tag';
          quote = char;
          return;
        }
        continue;
      }
      if (char === '<') {
        mode = 'text';
        quote = null;
        return;
      }
      const attrStart = index;
      while (index < line.length && !/[\s=/>]/.test(line[index])) index += 1;
      if (index === attrStart) index += 1;
      push('attr', line.slice(attrStart, index));
    }
    mode = 'tag';
    quote = null;
  };
  while (index < line.length) {
    if (mode === 'comment') {
      if (scanToTerminator('-->', 'comment')) mode = 'text';
      continue;
    }
    if (mode === 'cdata') {
      if (scanToTerminator(']]>', 'meta')) mode = 'text';
      continue;
    }
    if (mode === 'decl') {
      if (scanToTerminator('>', 'meta')) mode = 'text';
      continue;
    }
    if (mode === 'pi') {
      if (scanToTerminator('?>', 'meta')) mode = 'text';
      continue;
    }
    if (mode === 'tag') {
      if (quote) {
        const scanned = scanToClosingQuote(line, index, quote);
        push('string', line.slice(index, scanned.end));
        index = scanned.end;
        if (!scanned.closed) {
          return { tokens, state: { format: 'markup', mode, quote } };
        }
        quote = null;
        continue;
      }
      scanTag();
      continue;
    }
    if (line.startsWith('<!--', index)) {
      const close = line.indexOf('-->', index + 4);
      if (close < 0) {
        push('comment', line.slice(index));
        index = line.length;
        mode = 'comment';
      } else {
        const end = close + 3;
        push('comment', line.slice(index, end));
        index = end;
      }
      continue;
    }
    if (line.startsWith('<![CDATA[', index)) {
      const close = line.indexOf(']]>', index + 9);
      if (close < 0) {
        push('meta', line.slice(index));
        index = line.length;
        mode = 'cdata';
      } else {
        const end = close + 3;
        push('meta', line.slice(index, end));
        index = end;
      }
      continue;
    }
    if (line.startsWith('<!', index)) {
      const close = line.indexOf('>', index + 2);
      if (close < 0) {
        push('meta', line.slice(index));
        index = line.length;
        mode = 'decl';
      } else {
        const end = close + 1;
        push('meta', line.slice(index, end));
        index = end;
      }
      continue;
    }
    if (line.startsWith('<?', index)) {
      const close = line.indexOf('?>', index + 2);
      if (close < 0) {
        push('meta', line.slice(index));
        index = line.length;
        mode = 'pi';
      } else {
        const end = close + 2;
        push('meta', line.slice(index, end));
        index = end;
      }
      continue;
    }
    const next = line[index + 1] ?? '';
    if (line[index] === '<' && (next === '/' || /[A-Za-z]/.test(next))) {
      if (next === '/') {
        push('punctuation', '</');
        index += 2;
      } else {
        push('punctuation', '<');
        index += 1;
      }
      const nameStart = index;
      while (index < line.length && /[A-Za-z0-9:_-]/.test(line[index])) index += 1;
      if (index > nameStart) push('tag', line.slice(nameStart, index));
      mode = 'tag';
      quote = null;
      continue;
    }
    let end = line.indexOf('<', index);
    if (end < 0) end = line.length;
    if (end === index) end += 1;
    push('plain', line.slice(index, end));
    index = end;
  }
  return { tokens, state: { format: 'markup', mode, quote } };
}

function tokenizeCssLine(
  line: string,
  state: Extract<ResponseLineSyntaxState, { format: 'css' }>,
): { tokens: SyntaxToken[]; state: ResponseLineSyntaxState } {
  const tokens: SyntaxToken[] = [];
  const blocks = state.blocks.slice();
  let inValue = state.inValue;
  let preludeAtRule = state.preludeAtRule;
  let inComment = state.inComment;
  const numberPattern = /#[0-9a-fA-F]{3,8}\b|(?:\d+\.?\d*|\.\d+)(?:[a-z%]+)?/iy;
  const inDeclarations = () => blocks.length > 0 && blocks[blocks.length - 1];
  let index = 0;
  while (index < line.length) {
    const char = line[index];
    const next = line[index + 1] ?? '';
    if (inComment) {
      const close = line.indexOf('*/', index);
      if (close < 0) {
        pushToken(tokens, 'comment', line.slice(index));
        index = line.length;
      } else {
        const end = close + 2;
        pushToken(tokens, 'comment', line.slice(index, end));
        index = end;
        inComment = false;
      }
      continue;
    }
    if (/\s/.test(char)) {
      let end = index + 1;
      while (end < line.length && /\s/.test(line[end])) end += 1;
      pushToken(tokens, 'plain', line.slice(index, end));
      index = end;
      continue;
    }
    if (char === '/' && next === '*') {
      const close = line.indexOf('*/', index + 2);
      if (close < 0) {
        pushToken(tokens, 'comment', line.slice(index));
        index = line.length;
        inComment = true;
      } else {
        const end = close + 2;
        pushToken(tokens, 'comment', line.slice(index, end));
        index = end;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      const scanned = scanToClosingQuote(line, index + 1, char);
      pushToken(tokens, 'string', line.slice(index, scanned.end));
      index = scanned.end;
      continue;
    }
    if (char === '{') {
      const blockIsDeclarations = !(
        preludeAtRule !== null && CSS_RULE_LIST_AT_RULES.has(preludeAtRule)
      );
      blocks.push(blockIsDeclarations);
      preludeAtRule = null;
      inValue = false;
      pushToken(tokens, 'punctuation', char);
      index += 1;
      continue;
    }
    if (char === '}') {
      blocks.pop();
      preludeAtRule = null;
      inValue = false;
      pushToken(tokens, 'punctuation', char);
      index += 1;
      continue;
    }
    if (!inDeclarations()) {
      if (char === '@') {
        let end = index + 1;
        while (end < line.length && /[A-Za-z0-9_-]/.test(line[end])) end += 1;
        const name = line.slice(index + 1, end).toLowerCase();
        if (name) preludeAtRule = name;
        pushToken(tokens, 'keyword', line.slice(index, end));
        index = end;
        continue;
      }
      if (char === '#' || char === '.' || char === ':') {
        pushToken(tokens, 'punctuation', char);
        index += 1;
        continue;
      }
      if (/[A-Za-z_-]/.test(char)) {
        let end = index + 1;
        while (end < line.length && /[A-Za-z0-9_-]/.test(line[end])) end += 1;
        pushToken(tokens, 'selector', line.slice(index, end));
        index = end;
        continue;
      }
      if (/[0-9]/.test(char)) {
        const number = stickyMatch(numberPattern, line, index);
        if (number) {
          pushToken(tokens, 'number', number);
          index += number.length;
          continue;
        }
      }
      pushToken(tokens, 'punctuation', char);
      index += 1;
      continue;
    }
    if (char === ';') {
      inValue = false;
      pushToken(tokens, 'punctuation', char);
      index += 1;
      continue;
    }
    if (!inValue) {
      if (char === ':') {
        inValue = true;
        pushToken(tokens, 'punctuation', char);
        index += 1;
        continue;
      }
      if (/[A-Za-z_-]/.test(char)) {
        let end = index + 1;
        while (end < line.length && /[A-Za-z0-9_-]/.test(line[end])) end += 1;
        pushToken(tokens, 'property', line.slice(index, end));
        index = end;
        continue;
      }
      pushToken(tokens, 'punctuation', char);
      index += 1;
      continue;
    }
    if (char === '!' && /^important\b/i.test(line.slice(index + 1))) {
      const match = /^!important\b/i.exec(line.slice(index))![0];
      pushToken(tokens, 'keyword', match);
      index += match.length;
      continue;
    }
    if (/[0-9#.]/.test(char)) {
      const number = stickyMatch(numberPattern, line, index);
      if (number) {
        pushToken(tokens, 'number', number);
        index += number.length;
        continue;
      }
    }
    if (/[A-Za-z_-]/.test(char)) {
      let end = index + 1;
      while (end < line.length && /[A-Za-z0-9_-]/.test(line[end])) end += 1;
      pushToken(tokens, 'keyword', line.slice(index, end));
      index = end;
      continue;
    }
    pushToken(tokens, 'punctuation', char);
    index += 1;
  }
  return {
    tokens,
    state: { format: 'css', blocks, inValue, preludeAtRule, inComment },
  };
}

function tokenizeJavascriptLine(
  line: string,
  state: Extract<ResponseLineSyntaxState, { format: 'javascript' }>,
  nextLine?: string | null,
): { tokens: SyntaxToken[]; state: ResponseLineSyntaxState } {
  const tokens: SyntaxToken[] = [];
  let lastSignificant = state.lastSignificant;
  let blockComment = state.blockComment;
  let templateQuote = state.templateQuote;
  const numberPattern =
    /0[xX][0-9a-fA-F_]+n?|0[bB][01_]+n?|0[oO][0-7_]+n?|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?[\d_]+)?n?/y;
  const append = (kind: SyntaxTokenKind, value: string) => {
    pushToken(tokens, kind, value);
    const trimmed = value.trimEnd();
    if (trimmed) lastSignificant = trimmed[trimmed.length - 1];
  };
  let index = 0;
  while (index < line.length) {
    const char = line[index];
    const next = line[index + 1] ?? '';
    if (blockComment) {
      const close = line.indexOf('*/', index);
      if (close < 0) {
        append('comment', line.slice(index));
        index = line.length;
      } else {
        const end = close + 2;
        append('comment', line.slice(index, end));
        index = end;
        blockComment = false;
      }
      continue;
    }
    if (templateQuote === '`') {
      const scanned = scanToClosingQuote(line, index, '`');
      append('string', line.slice(index, scanned.end));
      index = scanned.end;
      if (scanned.closed) templateQuote = null;
      continue;
    }
    if (/\s/.test(char)) {
      let end = index + 1;
      while (end < line.length && /\s/.test(line[end])) end += 1;
      pushToken(tokens, 'plain', line.slice(index, end));
      index = end;
      continue;
    }
    if (char === '/' && next === '/') {
      append('comment', line.slice(index));
      index = line.length;
      continue;
    }
    if (char === '/' && next === '*') {
      const close = line.indexOf('*/', index + 2);
      if (close < 0) {
        append('comment', line.slice(index));
        index = line.length;
        blockComment = true;
      } else {
        const end = close + 2;
        append('comment', line.slice(index, end));
        index = end;
      }
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      const scanned = scanToClosingQuote(line, index + 1, char);
      append('string', line.slice(index, scanned.end));
      index = scanned.end;
      if (char === '`' && !scanned.closed) templateQuote = '`';
      continue;
    }
    if (
      char === '/' &&
      (lastSignificant === '' || '=(:,![&|?{};+-*%<>'.includes(lastSignificant))
    ) {
      let end = index + 1;
      let inClass = false;
      while (end < line.length) {
        const regexChar = line[end];
        end += 1;
        if (regexChar === '\\' && end < line.length) end += 1;
        else if (regexChar === '[') inClass = true;
        else if (regexChar === ']') inClass = false;
        else if (regexChar === '/' && !inClass) break;
      }
      append('keyword', line.slice(index, end));
      index = end;
      continue;
    }
    if (/[0-9]/.test(char) || (char === '.' && /[0-9]/.test(next))) {
      const number = stickyMatch(numberPattern, line, index);
      if (number) {
        append('number', number);
        index += number.length;
        continue;
      }
    }
    if (/[A-Za-z_$]/.test(char)) {
      let end = index + 1;
      while (end < line.length && /[A-Za-z0-9_$]/.test(line[end])) end += 1;
      const word = line.slice(index, end);
      let lookahead = end;
      while (lookahead < line.length && /\s/.test(line[lookahead])) lookahead += 1;
      let kind: SyntaxTokenKind = 'plain';
      if (word === 'true' || word === 'false') kind = 'boolean';
      else if (word === 'null' || word === 'undefined') kind = 'null';
      else if (JS_KEYWORDS.has(word)) kind = 'keyword';
      else if (
        (line[lookahead] === ':' ||
          (lookahead >= line.length && nextLineStartsWithColon(nextLine))) &&
        (lastSignificant === '{' || lastSignificant === ',')
      ) {
        kind = 'key';
      }
      append(kind, word);
      index = end;
      continue;
    }
    append('punctuation', char);
    index += 1;
  }
  return {
    tokens,
    state: {
      format: 'javascript',
      lastSignificant,
      blockComment,
      templateQuote,
    },
  };
}

export function tokenizeResponseTextLine(
  line: string,
  state: ResponseLineSyntaxState,
  nextLine?: string | null,
): { tokens: SyntaxToken[]; state: ResponseLineSyntaxState } {
  switch (state.format) {
    case 'json':
      return tokenizeJsonLine(line, state, nextLine);
    case 'markup':
      return tokenizeMarkupLine(line, state);
    case 'css':
      return tokenizeCssLine(line, state);
    case 'javascript':
      return tokenizeJavascriptLine(line, state, nextLine);
    case 'yaml': {
      const tokens: SyntaxToken[] = [];
      tokenizeYamlLine(line, tokens);
      return { tokens, state };
    }
    case 'markdown': {
      const tokens: SyntaxToken[] = [];
      const fence = tokenizeMarkdownLine(
        line,
        tokens,
        state.fenceMarker ? { marker: state.fenceMarker } : null,
      );
      return {
        tokens,
        state: { format: 'markdown', fenceMarker: fence?.marker ?? null },
      };
    }
    case 'text':
    default: {
      const tokens: SyntaxToken[] = [];
      pushToken(tokens, 'plain', line);
      return { tokens, state };
    }
  }
}

export interface ResponseTextLineSource {
  /** Number of virtual display rows (long logical lines wrap into rows). */
  readonly lineCount: number;
  /** Number of original newline-delimited logical lines. */
  readonly logicalLineCount: number;
  lineText(index: number): string;
  lineTokens(index: number): HighlightedSyntaxToken[];
  /** 1-based source line number for a display row. */
  lineNumber(index: number): number;
}

export interface ResponseTextLineSourceOptions {
  maxChars?: number;
  /** Override the long-line chunk width (primarily for tests). */
  longLineChars?: number;
}

function lineMatchesNeedle(
  text: string,
  start: number,
  end: number,
  needle: string,
): boolean {
  if (end <= start) return false;
  const line = text.slice(start, end);
  return line.toLowerCase().includes(needle);
}

export function createResponseTextLineSource(
  text: string,
  format: ResponseTextFormat,
  query = '',
  filter = false,
  options: ResponseTextLineSourceOptions = {},
): ResponseTextLineSource | null {
  const maxChars = options.maxChars ?? RESPONSE_TEXT_SAFETY_MAX_CHARS;
  if (text.length > maxChars) return null;
  const needle = query.trim();
  const chunkChars = Math.max(
    1,
    Math.floor(options.longLineChars ?? RESPONSE_TEXT_LONG_LINE_CHARS),
  );
  if (text.length === 0) {
    return {
      lineCount: 0,
      logicalLineCount: 0,
      lineText: () => '',
      lineTokens: () => [],
      lineNumber: () => 1,
    };
  }

  // Index logical line starts once; filtering maps to selected line indexes
  // instead of allocating a filtered copy of the whole body.
  const starts: number[] = [0];
  let cursor = 0;
  while (cursor < text.length) {
    const newline = text.indexOf('\n', cursor);
    if (newline < 0) break;
    starts.push(newline + 1);
    cursor = newline + 1;
  }
  const logicalLineCount = starts.length;
  const contentEndFor = (logicalIndex: number): number => {
    let end =
      logicalIndex + 1 < logicalLineCount
        ? starts[logicalIndex + 1] - 1
        : text.length;
    const start = starts[logicalIndex];
    if (end > start && text.charCodeAt(end - 1) === 13) end -= 1;
    return end;
  };
  let selectedLines: number[] | null = null;
  if (filter && needle) {
    const lowerNeedle = needle.toLowerCase();
    selectedLines = [];
    for (let logical = 0; logical < logicalLineCount; logical += 1) {
      if (
        lineMatchesNeedle(
          text,
          starts[logical],
          contentEndFor(logical),
          lowerNeedle,
        )
      ) {
        selectedLines.push(logical);
      }
    }
  }
  const selectedCount = selectedLines ? selectedLines.length : logicalLineCount;
  if (selectedCount === 0) {
    return {
      lineCount: 0,
      logicalLineCount,
      lineText: () => '',
      lineTokens: () => [],
      lineNumber: () => 1,
    };
  }

  // Only build a row -> (logical line, chunk offset) map when at least one
  // selected line exceeds the chunk width. Ordinary line sets stay 1:1.
  let hasLongLine = false;
  for (let position = 0; position < selectedCount; position += 1) {
    const logical = selectedLines ? selectedLines[position] : position;
    const length = contentEndFor(logical) - starts[logical];
    if (length > chunkChars) {
      hasLongLine = true;
      break;
    }
  }
  let rowLine: number[] | null = null;
  let rowOffset: number[] | null = null;
  let lineCount = selectedCount;
  if (hasLongLine) {
    rowLine = [];
    rowOffset = [];
    for (let position = 0; position < selectedCount; position += 1) {
      const logical = selectedLines ? selectedLines[position] : position;
      const start = starts[logical];
      const length = contentEndFor(logical) - start;
      const chunks = Math.max(1, Math.ceil(length / chunkChars));
      for (let chunk = 0; chunk < chunks; chunk += 1) {
        rowLine.push(position);
        rowOffset!.push(chunk * chunkChars);
      }
    }
    lineCount = rowLine.length;
  }
  const rowLogicalLine = (rowIndex: number): number => {
    const position = rowLine ? rowLine[rowIndex] : rowIndex;
    return selectedLines ? selectedLines[position] : position;
  };
  const lineNumber = (rowIndex: number): number => {
    if (rowIndex < 0 || rowIndex >= lineCount) return 1;
    return rowLogicalLine(rowIndex) + 1;
  };
  const lineText = (index: number): string => {
    if (index < 0 || index >= lineCount) return '';
    const logical = rowLogicalLine(index);
    const start = starts[logical];
    const end = contentEndFor(logical);
    if (!rowLine || !rowOffset) return text.slice(start, end);
    const offset = rowOffset[index];
    return text.slice(start + offset, Math.min(end, start + offset + chunkChars));
  };

  const cache: Array<HighlightedSyntaxToken[] | undefined> = new Array(lineCount);
  const stateless = format === 'text' || format === 'yaml';
  const checkpointInterval = 256;
  const checkpoints = new Map<number, ResponseLineSyntaxState>();
  const initialState = initialResponseLineSyntaxState(format);
  let processedThrough = 0;
  let stateAfterProcessed = initialState;

  const lineTokens = (index: number): HighlightedSyntaxToken[] => {
    if (index < 0 || index >= lineCount) return [];
    const cached = cache[index];
    if (cached !== undefined) return cached;
    if (stateless) {
      const result = tokenizeResponseTextLine(lineText(index), initialState, null);
      const highlighted = highlightLineTokens(result.tokens, needle);
      cache[index] = highlighted;
      return highlighted;
    }
    if (index >= processedThrough) {
      // Sequential / forward scrolling advances a single rolling state, so
      // each row is tokenized at most once and only requested rows cache tokens.
      let state = stateAfterProcessed;
      for (let row = processedThrough; row <= index; row += 1) {
        if (row % checkpointInterval === 0) checkpoints.set(row, state);
        const nextLine = row + 1 < lineCount ? lineText(row + 1) : null;
        const result = tokenizeResponseTextLine(lineText(row), state, nextLine);
        state = result.state;
        if (row === index) {
          const highlighted = highlightLineTokens(result.tokens, needle);
          cache[index] = highlighted;
          processedThrough = index + 1;
          stateAfterProcessed = state;
          return highlighted;
        }
      }
    }
    // Backward/random access resumes from the nearest checkpoint at most one
    // checkpoint interval before the requested row.
    let base = Math.floor(index / checkpointInterval) * checkpointInterval;
    while (base > 0 && !checkpoints.has(base)) base -= checkpointInterval;
    let state = checkpoints.get(base) ?? initialState;
    for (let row = base; row <= index; row += 1) {
      const nextLine = row + 1 < lineCount ? lineText(row + 1) : null;
      const result = tokenizeResponseTextLine(lineText(row), state, nextLine);
      state = result.state;
      if (row === index) {
        const highlighted = highlightLineTokens(result.tokens, needle);
        cache[index] = highlighted;
        return highlighted;
      }
    }
    return [];
  };
  return { lineCount, logicalLineCount, lineText, lineTokens, lineNumber };
}

export interface VirtualLineWindow {
  /** First rendered line index. */
  startIndex: number;
  /** Exclusive end line index. */
  endIndex: number;
}

/**
 * Pure windowing math for a uniform-height virtualized line list. Used to
 * warm the visible window and easy to test independently of DOM measurement.
 */
export function computeVirtualLineWindow(params: {
  lineCount: number;
  scrollTop: number;
  viewportHeight: number;
  estimatedLineHeight: number;
  overscan?: number;
}): VirtualLineWindow {
  const { lineCount, scrollTop, viewportHeight, estimatedLineHeight } = params;
  if (!Number.isFinite(lineCount) || lineCount <= 0) {
    return { startIndex: 0, endIndex: 0 };
  }
  const count = Math.floor(lineCount);
  const rowHeight = Math.max(1, estimatedLineHeight);
  const viewport = Math.max(0, viewportHeight);
  const top = Math.max(0, scrollTop);
  const overscan = Math.max(0, Math.floor(params.overscan ?? 4));
  const firstVisible = Math.min(count - 1, Math.max(0, Math.floor(top / rowHeight)));
  const visibleCount = Math.max(1, Math.ceil(viewport / rowHeight));
  const startIndex = Math.max(0, firstVisible - overscan);
  const endIndex = Math.min(count, firstVisible + visibleCount + overscan);
  return { startIndex, endIndex: Math.max(startIndex, endIndex) };
}

export function splitSyntaxLines(tokens: SyntaxToken[]): SyntaxToken[][] {
  const lines: SyntaxToken[][] = [[]];
  for (const token of tokens) {
    if (!token.text.includes('\n')) {
      if (token.text) lines[lines.length - 1].push({ ...token });
      continue;
    }
    let start = 0;
    while (start < token.text.length) {
      const newline = token.text.indexOf('\n', start);
      if (newline < 0) {
        const rest = token.text.slice(start);
        if (rest) lines[lines.length - 1].push({ kind: token.kind, text: rest });
        break;
      }
      const part = token.text.slice(start, newline).replace(/\r$/, '');
      if (part) lines[lines.length - 1].push({ kind: token.kind, text: part });
      lines.push([]);
      start = newline + 1;
    }
  }
  return lines;
}

function mergeHighlighted(tokens: HighlightedSyntaxToken[]): HighlightedSyntaxToken[] {
  const merged: HighlightedSyntaxToken[] = [];
  for (const token of tokens) {
    if (!token.text) continue;
    const last = merged[merged.length - 1];
    if (last && last.kind === token.kind && last.matched === token.matched) {
      last.text += token.text;
    } else {
      merged.push({ ...token });
    }
  }
  return merged;
}

export function highlightLineTokens(
  tokens: SyntaxToken[],
  query: string,
): HighlightedSyntaxToken[] {
  if (tokens.length === 0) return [];
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return mergeHighlighted(tokens.map((token) => ({ ...token, matched: false })));
  }
  const lineText = tokens.map((token) => token.text).join('');
  const lower = lineText.toLowerCase();
  const ranges: Array<[number, number]> = [];
  let searchFrom = 0;
  const step = Math.max(1, needle.length);
  while (searchFrom <= lower.length) {
    const found = lower.indexOf(needle, searchFrom);
    if (found < 0) break;
    ranges.push([found, found + needle.length]);
    searchFrom = found + step;
  }
  if (ranges.length === 0) {
    return mergeHighlighted(tokens.map((token) => ({ ...token, matched: false })));
  }
  const output: HighlightedSyntaxToken[] = [];
  let tokenStart = 0;
  let rangeIndex = 0;
  for (const token of tokens) {
    const tokenEnd = tokenStart + token.text.length;
    while (rangeIndex < ranges.length && ranges[rangeIndex][1] <= tokenStart) {
      rangeIndex += 1;
    }
    let cursor = tokenStart;
    let cursorRange = rangeIndex;
    while (
      cursor < tokenEnd &&
      cursorRange < ranges.length &&
      ranges[cursorRange][0] < tokenEnd
    ) {
      const [matchStart, matchEnd] = ranges[cursorRange];
      const start = Math.max(matchStart, cursor);
      const end = Math.min(matchEnd, tokenEnd);
      if (start > cursor) {
        output.push({
          kind: token.kind,
          text: lineText.slice(cursor, start),
          matched: false,
        });
      }
      if (end > start) {
        output.push({
          kind: token.kind,
          text: lineText.slice(start, end),
          matched: true,
        });
      }
      cursor = end;
      if (matchEnd <= tokenEnd) cursorRange += 1;
      else break;
    }
    if (cursor < tokenEnd) {
      output.push({
        kind: token.kind,
        text: lineText.slice(cursor, tokenEnd),
        matched: false,
      });
    }
    rangeIndex = cursorRange;
    tokenStart = tokenEnd;
  }
  return mergeHighlighted(output);
}

/**
 * Build line-numbered, syntax-highlighted lines for a text response.
 * Kept for callers that need a materialized array; the BodyViewer uses the
 * lazy line source directly so large responses only tokenize visible lines.
 * Returns null only when the pathological safety ceiling is exceeded.
 */
export function buildResponseTextLines(
  text: string,
  format: ResponseTextFormat,
  query = '',
  filter = false,
  options: ResponseTextLineSourceOptions = {},
): HighlightedTextLine[] | null {
  const source = createResponseTextLineSource(
    text,
    format,
    query,
    filter,
    options,
  );
  if (!source) return null;
  const lines: HighlightedTextLine[] = new Array(source.lineCount);
  for (let index = 0; index < source.lineCount; index += 1) {
    lines[index] = { tokens: source.lineTokens(index) };
  }
  return lines;
}
