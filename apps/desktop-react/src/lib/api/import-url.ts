/** Fetch API documents (OpenAPI, Postman, HAR, Scalar pages, etc.) from a URL. */
import { bytesToUtf8 } from './encoding';

export const IMPORT_URL_MAX_BYTES = 10 * 1024 * 1024;
const DISCOVERY_MAX_CANDIDATES = 6;

export class ImportUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImportUrlError';
  }
}

export interface ImportUrlResponse {
  status: number;
  headers?: Array<{ name: string; value: string }>;
  bytes: Uint8Array;
  error?: string;
}

export type ImportUrlFetcher = (url: string) => Promise<ImportUrlResponse>;

export interface LoadedImportUrlDocument {
  content: string;
  /** The actual URL that returned the importable document (may differ from the entered Scalar page URL). */
  sourceUrl: string;
  contentType: string;
  /** Page URL when an HTML API-docs page pointed at a separate spec URL. */
  discoveredFrom?: string;
}

export function normalizeImportUrl(value: string): string {
  const raw = value.trim();
  if (!raw) throw new ImportUrlError('Enter a URL to import.');
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new ImportUrlError(`Invalid URL: "${raw}".`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ImportUrlError('Import URL must use http:// or https://.');
  }
  if (!parsed.hostname) throw new ImportUrlError('Import URL is missing a hostname.');
  return parsed.href;
}

function headerValue(
  headers: Array<{ name: string; value: string }> | undefined,
  name: string,
): string {
  const lower = name.toLowerCase();
  const found = headers?.find((header) => header.name.toLowerCase() === lower);
  return found ? found.value : '';
}

export function looksLikeHtmlDocument(text: string, contentType = ''): boolean {
  if (contentType.toLowerCase().includes('text/html')) return true;
  const head = text.trimStart().slice(0, 512).toLowerCase();
  return (
    head.startsWith('<!doctype html') ||
    head.startsWith('<html') ||
    head.startsWith('<head') ||
    head.startsWith('<body')
  );
}

function extractJsonArrayAt(text: string, start: number): string | null {
  if (text[start] !== '[') return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '[') depth += 1;
    else if (char === ']') {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return null;
}

function scalarSourceUrlsFromHtml(html: string): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== 'string') return;
    const url = value.trim();
    if (!url || seen.has(url)) return;
    if (url.startsWith('data:') || url.startsWith('javascript:')) return;
    seen.add(url);
    urls.push(url);
  };
  const sourcesKey = /"sources"\s*:/g;
  let match: RegExpExecArray | null;
  while ((match = sourcesKey.exec(html)) !== null) {
    const bracket = html.indexOf('[', match.index + match[0].length);
    if (bracket < 0 || bracket - (match.index + match[0].length) > 32) continue;
    const json = extractJsonArrayAt(html, bracket);
    if (!json) continue;
    try {
      const parsed = JSON.parse(json) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            const record = item as Record<string, unknown>;
            add(record['url']);
            add(record['spec']);
          }
        }
      }
    } catch {
      // Some HTML embeds JS rather than strict JSON; fall back to URL matches.
    }
  }
  if (urls.length === 0) {
    const inline = /"url"\s*:\s*"([^"]+)"/g;
    while ((match = inline.exec(html)) !== null) add(match[1]);
  }
  return urls;
}

/**
 * Resolve candidate document URLs from a Scalar/API-docs HTML page.
 * Scalar configs often use paths relative to the origin even when the UI is
 * served under `/scalar/`, so both page-relative and origin-root forms are tried.
 */
export function discoverScalarSpecUrls(html: string, pageUrl: string): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    candidates.push(value);
  };
  let origin: string;
  try {
    origin = new URL(pageUrl).origin;
  } catch {
    origin = '';
  }
  for (const raw of scalarSourceUrlsFromHtml(html)) {
    try {
      add(new URL(raw, pageUrl).href);
    } catch {
      // Ignore malformed source URLs.
    }
    if (origin) {
      try {
        add(new URL(raw, `${origin}/`).href);
      } catch {
        // Ignore malformed source URLs.
      }
    }
    if (candidates.length >= DISCOVERY_MAX_CANDIDATES) break;
  }
  return candidates.slice(0, DISCOVERY_MAX_CANDIDATES);
}

async function fetchDocument(
  url: string,
  fetcher: ImportUrlFetcher,
  maxBytes: number,
): Promise<{ text: string; contentType: string; sourceUrl: string }> {
  let response: ImportUrlResponse;
  try {
    response = await fetcher(url);
  } catch (error) {
    throw new ImportUrlError(
      `Could not fetch ${url}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (response.error) {
    throw new ImportUrlError(
      `Could not fetch ${url}: ${response.error.replace(/^Could not import URL:\s*/i, '')}`,
    );
  }
  if (response.status < 200 || response.status >= 300) {
    throw new ImportUrlError(`Could not fetch ${url}: HTTP ${response.status}.`);
  }
  if (response.bytes.byteLength > maxBytes) {
    const mb = (maxBytes / (1024 * 1024)).toFixed(0);
    throw new ImportUrlError(
      `Document at ${url} exceeds the ${mb} MB URL import limit.`,
    );
  }
  const text = bytesToUtf8(response.bytes);
  if (!text.trim()) {
    throw new ImportUrlError(`The document at ${url} is empty.`);
  }
  return {
    text,
    contentType: headerValue(response.headers, 'content-type'),
    sourceUrl: url,
  };
}

/**
 * Fetch a document URL. If it returns a Scalar API-docs HTML page, discover
 * the configured OpenAPI source URL(s) and fetch the first valid document.
 */
export async function loadImportDocumentFromUrl(
  input: string,
  fetcher: ImportUrlFetcher,
  options: { maxBytes?: number } = {},
): Promise<LoadedImportUrlDocument> {
  const maxBytes = options.maxBytes ?? IMPORT_URL_MAX_BYTES;
  const pageUrl = normalizeImportUrl(input);
  const page = await fetchDocument(pageUrl, fetcher, maxBytes);
  if (!looksLikeHtmlDocument(page.text, page.contentType)) {
    return {
      content: page.text,
      sourceUrl: page.sourceUrl,
      contentType: page.contentType,
    };
  }

  const candidates = discoverScalarSpecUrls(page.text, pageUrl);
  if (candidates.length === 0) {
    const scalarHint = /\bscalar\b/i.test(page.text)
      ? ' This looks like a Scalar API docs page, but its OpenAPI source URL could not be found; paste the spec URL directly (usually /openapi/v1.json).'
      : ' Paste the OpenAPI/Postman/HAR/etc. document URL directly instead.';
    throw new ImportUrlError(
      `The URL returned an HTML page, not an importable document.${scalarHint}`,
    );
  }

  const failures: string[] = [];
  for (const candidate of candidates) {
    try {
      const document = await fetchDocument(candidate, fetcher, maxBytes);
      if (looksLikeHtmlDocument(document.text, document.contentType)) {
        failures.push(`${candidate} returned HTML`);
        continue;
      }
      return {
        content: document.text,
        sourceUrl: document.sourceUrl,
        contentType: document.contentType,
        discoveredFrom: pageUrl,
      };
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  throw new ImportUrlError(
    `The API docs page was found, but no importable document could be fetched from its sources (${failures.join('; ')}).`,
  );
}
