/** HAR 1.2 request import. */
import {
  splitUrlQuery,
  type KeyValue,
  type MultipartFieldModel,
  type RequestBodyModel,
  type RequestModel,
} from '../../api-model';
import {
  asList,
  asMap,
  asString,
  bodyGraphql,
  bodyJson,
  bodyMultipart,
  bodyNone,
  bodyRaw,
  emptyMultipartField,
  ensureHeader,
  findHeader,
  makeImportedCollection,
  makeImportedRequest,
} from './common';

export const DEFAULT_HAR_COLLECTION_NAME = 'Imported HAR requests';
export const MAX_HAR_IMPORT_ENTRIES = 1000;
export const MAX_HAR_IMPORT_BODY_BYTES = 2 * 1024 * 1024;

const SKIPPED_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'proxy-connection',
]);

export function looksLikeHarDocument(source: string): boolean {
  try {
    const decoded = JSON.parse(source);
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      return false;
    }
    const log = asMap((decoded as Record<string, unknown>)['log']);
    return Array.isArray(log['entries']);
  } catch {
    return false;
  }
}

function capBodyText(text: string, warnings: string[]): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= MAX_HAR_IMPORT_BODY_BYTES) return text;
  let end = MAX_HAR_IMPORT_BODY_BYTES;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  warnings.push(
    `Truncated a HAR request body to ${MAX_HAR_IMPORT_BODY_BYTES} bytes (2 MiB limit).`,
  );
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes.slice(0, end));
}

function looksBinaryMime(mime: string): boolean {
  if (!mime) return false;
  if (mime.startsWith('text/')) return false;
  if (
    mime.includes('json') ||
    mime.includes('xml') ||
    mime.includes('javascript') ||
    mime.includes('ecmascript') ||
    mime.includes('yaml') ||
    mime.includes('x-www-form-urlencoded') ||
    mime.includes('multipart/form-data') ||
    mime.includes('graphql') ||
    mime.includes('csv') ||
    mime.includes('html')
  ) {
    return false;
  }
  return true;
}

function parseHarBody(
  raw: unknown,
  headers: KeyValue[],
  warnings: string[],
): RequestBodyModel {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bodyNone();
  const postData = asMap(raw);
  if (Object.keys(postData).length === 0) return bodyNone();
  let text = asString(postData['text']);
  const rawParams = asList(postData['params'])
    .map(asMap)
    .filter((param) => Object.keys(param).length > 0);
  const mime = asString(postData['mimeType']).trim();
  const headerMime = findHeader(headers, 'content-type').trim();
  const effectiveMime = (mime || headerMime).toLowerCase();
  if (!text.trim() && rawParams.length === 0) {
    if (looksBinaryMime(effectiveMime)) {
      warnings.push(
        `A HAR request body of type "${mime || headerMime}" has no text content; binary request bodies cannot be represented in HAR text.`,
      );
    }
    return bodyNone();
  }
  if (text) text = capBodyText(text, warnings);

  if (effectiveMime.includes('x-www-form-urlencoded')) {
    let encoded = text.trim();
    if (!encoded) {
      encoded = rawParams
        .filter((param) => asString(param['name']).trim())
        .map(
          (param) =>
            `${encodeURIComponent(asString(param['name']).trim())}=${encodeURIComponent(asString(param['value']))}`,
        )
        .join('&');
    }
    const bodyText = capBodyText(encoded, warnings);
    if (!bodyText.trim()) return bodyNone();
    ensureHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded');
    return bodyRaw(bodyText);
  }

  if (effectiveMime.includes('multipart/form-data')) {
    const fields: MultipartFieldModel[] = [];
    const missing: string[] = [];
    for (const param of rawParams) {
      const name = asString(param['name']).trim();
      if (!name) continue;
      const fileName = asString(param['fileName'] ?? param['filename']).trim();
      const contentType = asString(
        param['contentType'] ?? param['content_type'],
      ).trim();
      const path = asString(param['path']).trim();
      const isFile = !!path;
      if (fileName && !path) missing.push(name);
      fields.push(
        emptyMultipartField({
          name,
          value: asString(param['value']),
          path,
          filename: fileName,
          contentType,
          isFile,
        }),
      );
    }
    if (fields.length) {
      if (missing.length) {
        warnings.push(
          `Multipart file field(s) ${missing.join(', ')} were imported without file contents; HAR does not store attachments. Choose the file again before sending.`,
        );
      }
      return bodyMultipart(fields);
    }
    if (text.trim()) {
      warnings.push(
        'A multipart/form-data body had no structured fields; its text was imported as a raw body instead.',
      );
      return bodyRaw(text);
    }
    warnings.push(
      'A multipart/form-data body had no usable fields or text; it was skipped.',
    );
    return bodyNone();
  }

  let decodedJson: { valid: boolean; value: unknown } = { valid: false, value: null };
  const trimmed = text.trim();
  if (trimmed) {
    try {
      decodedJson = { valid: true, value: JSON.parse(trimmed) };
    } catch {
      decodedJson = { valid: false, value: null };
    }
  }
  if (effectiveMime.includes('json')) {
    if (!text.trim()) {
      if (rawParams.length) {
        warnings.push(
          `Skipped ${rawParams.length} postData param(s) for a JSON body with no text.`,
        );
      }
      return bodyNone();
    }
    if (decodedJson.valid && decodedJson.value && typeof decodedJson.value === 'object' && !Array.isArray(decodedJson.value)) {
      const map = decodedJson.value as Record<string, unknown>;
      const query = map['query'];
      if (typeof query === 'string') {
        let persistedQueryId = '';
        const extensions = asMap(map['extensions']);
        const persisted = asMap(extensions['persistedQuery']);
        const hash = persisted['sha256Hash'] ?? persisted['id'];
        if (typeof hash === 'string') persistedQueryId = hash.trim();
        ensureHeader(headers, 'Content-Type', 'application/json');
        const rawVars = map['variables'];
        return bodyGraphql(query, typeof rawVars === 'string' ? rawVars : rawVars == null ? '' : JSON.stringify(rawVars, null, 2), {
          operationName: asString(map['operationName']).trim(),
          persistedQueryId,
        });
      }
    }
    ensureHeader(headers, 'Content-Type', 'application/json');
    return bodyJson(text);
  }
  if (decodedJson.valid && decodedJson.value && typeof decodedJson.value === 'object') {
    ensureHeader(headers, 'Content-Type', 'application/json');
    return bodyJson(text);
  }
  if (text.trim()) {
    if (mime) ensureHeader(headers, 'Content-Type', mime);
    return bodyRaw(text);
  }
  if (rawParams.length) {
    warnings.push(
      `Skipped ${rawParams.length} postData param(s) for an unsupported body type "${effectiveMime || 'unknown'}".`,
    );
  } else if (looksBinaryMime(effectiveMime)) {
    warnings.push(
      `A HAR request body of type "${mime || headerMime}" has no text content; binary request bodies cannot be represented in HAR text.`,
    );
  }
  return bodyNone();
}

function parseHarEntry(
  request: Record<string, any>,
  entry: Record<string, any>,
  position: number,
  warnings: string[],
): RequestModel | null {
  const method = asString(request['method']).trim().toUpperCase();
  const rawUrl = asString(request['url']).trim();
  if (!method || !rawUrl) {
    warnings.push(`Skipped HAR entry ${position}: missing request method or URL.`);
    return null;
  }
  try {
    new URL(rawUrl.replace(/\{\{[^}]+\}\}/g, 'placeholder'));
  } catch {
    warnings.push(`Skipped HAR entry ${position}: invalid request URL.`);
    return null;
  }
  const [baseUrl, inlineQuery] = splitUrlQuery(rawUrl);
  if (!baseUrl.trim()) {
    warnings.push(`Skipped HAR entry ${position}: request URL has no base.`);
    return null;
  }
  const structured = asList(request['queryString'])
    .map(asMap)
    .filter((param) => Object.keys(param).length > 0)
    .map((param) => ({
      key: asString(param['name']).trim(),
      value: asString(param['value']),
      enabled: true,
    }))
    .filter((param) => param.key);
  const params = structured.length
    ? structured
    : inlineQuery
        .filter((param) => param.key.trim())
        .map((param) => ({
          key: param.key.trim(),
          value: param.value,
          enabled: true,
        }));

  const headers: KeyValue[] = [];
  for (const rawHeader of asList(request['headers'])) {
    const header = asMap(rawHeader);
    if (Object.keys(header).length === 0) continue;
    const name = asString(header['name']).trim();
    if (!name || name.startsWith(':')) continue;
    if (SKIPPED_HEADERS.has(name.toLowerCase())) continue;
    headers.push({ key: name, value: asString(header['value']), enabled: true });
  }
  if (!headers.some((header) => header.key.toLowerCase() === 'cookie')) {
    const cookies: string[] = [];
    for (const rawCookie of asList(request['cookies'])) {
      const cookie = asMap(rawCookie);
      const name = asString(cookie['name']).trim();
      if (!name) continue;
      cookies.push(`${name}=${asString(cookie['value'])}`);
    }
    if (cookies.length) {
      headers.push({ key: 'Cookie', value: cookies.join('; '), enabled: true });
    }
  }
  const body = parseHarBody(request['postData'], headers, warnings);
  let name = asString(entry['comment']).trim() || asString(request['comment']).trim();
  if (!name) {
    try {
      const url = new URL(rawUrl.replace(/\{\{[^}]+\}\}/g, 'placeholder'));
      const segments = url.pathname.split('/').filter(Boolean);
      if (segments.length) name = segments[segments.length - 1].trim();
      else {
        const hostPath = `${url.hostname}${url.pathname}`.trim();
        if (hostPath) name = `${method} ${hostPath}`;
      }
    } catch {
      // Fall through.
    }
  }
  if (!name) name = `Request ${position}`;
  return makeImportedRequest({
    name,
    method,
    url: baseUrl,
    headers,
    params,
    body,
  });
}

export function importHarCollection(
  document: string,
  options?: { fallbackName?: string },
): { collection: ReturnType<typeof makeImportedCollection>; warnings: string[]; requestCount: number } {
  const warnings: string[] = [];
  let decoded: unknown;
  try {
    decoded = JSON.parse(document);
  } catch (error) {
    throw new Error(
      `HAR document is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new Error('HAR document must be a JSON object.');
  }
  const root = asMap(decoded);
  const rawLog = root['log'];
  if (!rawLog || typeof rawLog !== 'object' || Array.isArray(rawLog)) {
    throw new Error('Document is not a HAR document (missing log object).');
  }
  const log = asMap(rawLog);
  const rawEntries = log['entries'];
  if (!Array.isArray(rawEntries)) {
    throw new Error('Document is not a HAR document (missing log.entries list).');
  }
  if (rawEntries.length === 0) {
    throw new Error('The HAR document contains no request entries.');
  }
  let entries = rawEntries;
  if (entries.length > MAX_HAR_IMPORT_ENTRIES) {
    warnings.push(
      `The HAR document contains ${entries.length} entries; only the first ${MAX_HAR_IMPORT_ENTRIES} were imported.`,
    );
    entries = entries.slice(0, MAX_HAR_IMPORT_ENTRIES);
  }
  const requests: RequestModel[] = [];
  entries.forEach((rawEntry, index) => {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      warnings.push(`Skipped HAR entry ${index + 1}: it is not an object.`);
      return;
    }
    const entry = asMap(rawEntry);
    const rawRequest = entry['request'];
    if (!rawRequest || typeof rawRequest !== 'object' || Array.isArray(rawRequest)) {
      warnings.push(`Skipped HAR entry ${index + 1}: missing request object.`);
      return;
    }
    try {
      const parsed = parseHarEntry(asMap(rawRequest), entry, index + 1, warnings);
      if (parsed) requests.push(parsed);
    } catch (error) {
      warnings.push(
        `Skipped HAR entry ${index + 1}: it could not be read (${error instanceof Error ? error.message : String(error)}).`,
      );
    }
  });
  if (requests.length === 0) {
    throw new Error('The HAR document contains no valid HTTP requests.');
  }
  const name =
    (options?.fallbackName ?? '').trim() || DEFAULT_HAR_COLLECTION_NAME;
  return {
    collection: makeImportedCollection(name, requests),
    warnings,
    requestCount: requests.length,
  };
}
