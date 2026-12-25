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
    const trimmed = text.trimStart();
    if (
      (trimmed.startsWith('{') || trimmed.startsWith('[')) &&
      tryDecodeJson(text).valid
    ) {
      return 'json';
    }
    if (/^(?:<!doctype html|<html\b)/i.test(trimmed)) return 'html';
    if (/^<\?xml\b/i.test(trimmed)) return 'xml';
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

export function countSearchMatches(text: string, query: string): number {
  const needle = query.trim();
  if (!needle) return 0;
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
