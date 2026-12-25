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
