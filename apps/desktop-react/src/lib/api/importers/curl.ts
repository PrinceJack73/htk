/** cURL command import. */
import type {
  CollectionModel,
  KeyValue,
  MultipartFieldModel,
  RequestBodyModel,
  RequestModel,
} from '../../api-model';
import {
  bodyJson,
  bodyMultipart,
  bodyNone,
  bodyRaw,
  emptyMultipartField,
  makeAuth,
  makeImportedCollection,
  makeImportedRequest,
} from './common';

export const DEFAULT_CURL_COLLECTION_NAME = 'Imported cURL requests';

export interface CurlImportResult {
  collection: CollectionModel;
  warnings: string[];
  requestCount: number;
}

type CurlTokenKind = 'word' | 'newline' | 'separator' | 'comment';
interface CurlToken {
  kind: CurlTokenKind;
  value: string;
}

function tokenizeCurl(source: string): CurlToken[] {
  const tokens: CurlToken[] = [];
  let buffer = '';
  let inWord = false;
  let atStatementStart = true;
  let index = 0;
  const flushWord = () => {
    if (!inWord) return;
    tokens.push({ kind: 'word', value: buffer });
    buffer = '';
    inWord = false;
  };
  while (index < source.length) {
    const char = source[index];
    if (char === '\n') {
      flushWord();
      tokens.push({ kind: 'newline', value: '' });
      atStatementStart = true;
      index++;
      continue;
    }
    if (char === ' ' || char === '\t' || char === '\r') {
      flushWord();
      index++;
      continue;
    }
    if (char === '\\' && index + 1 < source.length && source[index + 1] === '\n') {
      index += 2;
      continue;
    }
    if (
      !inWord &&
      atStatementStart &&
      char === '$' &&
      index + 1 < source.length &&
      [' ', '\t', '\n'].includes(source[index + 1])
    ) {
      index++;
      continue;
    }
    if (!inWord && char === '#') {
      let cursor = index + 1;
      let comment = '';
      while (cursor < source.length && source[cursor] !== '\n') {
        comment += source[cursor++];
      }
      const text = comment.trim().replace(/^#+\s*/, '').trim();
      tokens.push({ kind: 'comment', value: text });
      atStatementStart = false;
      index = cursor;
      continue;
    }
    if (char === ';') {
      flushWord();
      tokens.push({ kind: 'separator', value: '' });
      atStatementStart = true;
      index++;
      continue;
    }
    if (char === '|' || char === '&') {
      const isDouble =
        index + 1 < source.length &&
        source[index + 1] === char &&
        (char === '&' || char === '|');
      const nextIsWhitespace =
        index + 1 >= source.length ||
        [' ', '\t', '\n', '\r'].includes(source[index + 1]);
      if (char === '&' && !isDouble && inWord && !nextIsWhitespace) {
        buffer += char;
        index++;
        continue;
      }
      flushWord();
      index += isDouble ? 2 : 1;
      tokens.push({ kind: 'separator', value: '' });
      atStatementStart = true;
      continue;
    }
    if (!inWord) {
      inWord = true;
      atStatementStart = false;
    }
    if (char === "'") {
      index++;
      while (index < source.length && source[index] !== "'") {
        buffer += source[index++];
      }
      if (index < source.length) index++;
      continue;
    }
    if (char === '"') {
      index++;
      while (index < source.length && source[index] !== '"') {
        const current = source[index];
        if (current === '\\' && index + 1 < source.length) {
          const next = source[index + 1];
          if (next === '\n') {
            index += 2;
            continue;
          }
          if (next === '"' || next === '\\' || next === '$' || next === '`') {
            buffer += next;
            index += 2;
            continue;
          }
          buffer += '\\';
          index++;
          continue;
        }
        buffer += current;
        index++;
      }
      if (index < source.length) index++;
      continue;
    }
    if (char === '\\') {
      if (index + 1 < source.length) {
        const next = source[index + 1];
        if (next === '\n') {
          index += 2;
          continue;
        }
        buffer += next;
        index += 2;
        continue;
      }
      index++;
      continue;
    }
    buffer += char;
    index++;
  }
  flushWord();
  return tokens;
}

function baseName(word: string): string {
  const parts = word.split(/[/\\]/);
  return (parts.length ? parts[parts.length - 1] : word).toLowerCase();
}

export function looksLikeCurlDocument(source: string): boolean {
  if (!source.trim()) return false;
  const normalized = source
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  const tokens = tokenizeCurl(normalized);
  let atStatementStart = true;
  for (const token of tokens) {
    if (token.kind === 'newline' || token.kind === 'separator') {
      atStatementStart = true;
    } else if (token.kind === 'word') {
      if (atStatementStart) {
        const base = baseName(token.value);
        if (base === 'curl' || base === 'curl.exe') return true;
      }
      atStatementStart = false;
    }
  }
  return false;
}

interface CurlCommand {
  args: string[];
  suggestedName: string | null;
}

function splitCommands(source: string): CurlCommand[] {
  const tokens = tokenizeCurl(source);
  const commands: CurlCommand[] = [];
  let words: string[] = [];
  let pendingComment: string | null = null;
  let previousWasComment = false;
  const flush = () => {
    if (words.length === 0) return;
    const base = baseName(words[0]);
    if (base === 'curl' || base === 'curl.exe') {
      commands.push({ args: words.slice(1), suggestedName: pendingComment });
    }
    words = [];
    pendingComment = null;
    previousWasComment = false;
  };
  for (const token of tokens) {
    if (token.kind === 'word') {
      words.push(token.value);
      previousWasComment = false;
    } else if (token.kind === 'comment') {
      if (words.length === 0) {
        const text = token.value.trim();
        pendingComment = text || null;
        previousWasComment = true;
      } else {
        previousWasComment = false;
      }
    } else if (token.kind === 'newline') {
      if (words.length > 0) flush();
      else if (previousWasComment) previousWasComment = false;
      else pendingComment = null;
    } else {
      if (words.length > 0) flush();
      else {
        pendingComment = null;
        previousWasComment = false;
      }
    }
  }
  flush();
  return commands;
}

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

const SHORT_HANDLED_VALUE = new Set(['X', 'H', 'd', 'F', 'u', 'A', 'e', 'b', 'm']);
const SHORT_HANDLED_FLAG = new Set(['G', 'I', 'L', 'k']);
const SHORT_IGNORED_VALUE = new Set([
  'o', 'x', 'U', 'w', 'c', 'D', 'T', 'K', 'E', 'Y', 'y', 'z', 'r', 'C', 'P', 'Q', 't',
]);
const SHORT_IGNORED_FLAG = new Set([
  's', 'S', 'f', 'v', 'i', 'N', 'g', 'j', 'J', 'O', 'R', 'q', 'l', 'n', '4', '6',
  '#', 'a', 'B', 'p', '0', '1', '2', '3', 'Z', 'h', 'V',
]);
const LONG_IGNORED_VALUE = new Set([
  '--output', '--proxy', '--proxy-user', '--preproxy', '--noproxy', '--resolve',
  '--connect-to', '--cacert', '--capath', '--cert', '--key', '--cert-type',
  '--key-type', '--pass', '--ciphers', '--pinnedpubkey', '--crlfile',
  '--write-out', '--connect-timeout', '--retry', '--retry-delay',
  '--retry-max-time', '--cookie-jar', '--dump-header', '--upload-file',
  '--config', '--interface', '--limit-rate', '--local-port', '--dns-servers',
  '--dns-interface', '--max-filesize', '--speed-limit', '--speed-time',
  '--time-cond', '--trace', '--trace-ascii', '--stderr', '--libcurl',
  '--netrc-file', '--unix-socket', '--abstract-unix-socket', '--aws-sigv4',
  '--variable', '--request-target', '--range', '--continue-at', '--ftp-port',
  '--quote', '--telnet-option', '--proto', '--proto-redir', '--socks5',
  '--socks5-hostname', '--socks4', '--socks4a', '--socks5-gssapi-service',
  '--tls-max', '--keepalive-time', '--expect100-timeout',
  '--happy-eyeballs-timeout-ms', '--login-options', '--mail-from', '--mail-rcpt',
  '--mail-auth', '--service-name', '--hostpubmd5', '--hostpubsha256', '--krb',
  '--engine', '--egd-file', '--random-file', '--proxy-cacert', '--proxy-capath',
  '--proxy-cert', '--proxy-key', '--proxy-cert-type', '--proxy-key-type',
  '--proxy-pass', '--proxy-ciphers', '--proxy-crlfile', '--proxy-pinnedpubkey',
  '--proxy-service-name', '--proxy-header', '--proxy-tls-max', '--ftp-method',
  '--ftp-account', '--ftp-alternative-to-user', '--ftp-ssl-ccc-mode', '--ech',
]);
const LONG_IGNORED_FLAG = new Set([
  '--silent', '--show-error', '--fail', '--fail-with-body', '--verbose',
  '--include', '--no-buffer', '--globoff', '--junk-session-cookies',
  '--remote-header-name', '--remote-name', '--remote-name-all', '--remote-time',
  '--raw', '--path-as-is', '--fail-early', '--no-keepalive', '--disable',
  '--retry-connrefused', '--retry-all-errors', '--tcp-nodelay', '--tcp-fastopen',
  '--tr-encoding', '--ssl', '--ssl-reqd', '--ssl-no-revoke',
  '--ssl-revoke-best-effort', '--tlsv1', '--tlsv1.0', '--tlsv1.1', '--tlsv1.2',
  '--tlsv1.3', '--sslv2', '--sslv3', '--http0.9', '--proxy-insecure',
  '--proxy-anyauth', '--proxy-basic', '--proxy-digest', '--proxy-negotiate',
  '--proxy-ntlm', '--proxy-ssl-allow-beast', '--anyauth', '--basic', '--digest',
  '--ntlm', '--negotiate', '--ntlm-wb', '--netrc', '--netrc-optional',
  '--compressed-ssh', '--create-dirs', '--remove-on-error', '--false-start',
  '--metalink', '--parallel', '--parallel-immediate', '--post301', '--post302',
  '--post303', '--socks5-basic', '--socks5-gssapi', '--socks5-gssapi-nec',
  '--suppress-connect-headers', '--list-only', '--disable-epsv',
  '--disable-eprt', '--ftp-skip-pasv-ip', '--ftp-pasv', '--ftp-create-dirs',
  '--ftp-append', '--ftp-pret', '--ftp-ssl-ccc', '--ftp-ssl-control',
  '--ignore-content-length', '--no-alpn', '--alpn', '--no-npn', '--ca-native',
  '--proxy-ca-native', '--proxy-http2',
]);

interface ParsedCurlCommand {
  method: string;
  urls: string[];
  headers: KeyValue[];
  body: RequestBodyModel;
  auth: ReturnType<typeof makeAuth>;
  settings: Partial<RequestModel['settings']>;
  getFlag: boolean;
  queryData: string;
}

function parseCommand(command: CurlCommand, warnings: string[]): ParsedCurlCommand {
  const args = command.args;
  const urls: string[] = [];
  const headers: KeyValue[] = [];
  const dataParts: string[] = [];
  const formFields: MultipartFieldModel[] = [];
  const cookieParts: string[] = [];
  let hasDataOption = false;
  let hasFormOption = false;
  let jsonFlag = false;
  let getFlag = false;
  let headFlag = false;
  let insecure = false;
  let compressed = false;
  let followRedirects = false;
  let maxRedirects: number | null = null;
  let maxTimeMs: number | null = null;
  let httpVersion: string | null = null;
  let explicitMethod: string | null = null;
  let userAgent: string | null = null;
  let referer: string | null = null;
  let auth = makeAuth({ type: 'none' });
  let authScheme: 'basic' | 'digest' | 'ntlm' = 'basic';
  let endOfOptions = false;

  const addUnknown = (display: string) =>
    warnings.push(`Skipped unknown cURL option "${display}".`);
  const addHeader = (raw: string) => {
    const colon = raw.indexOf(':');
    if (colon <= 0) {
      warnings.push(`Skipped malformed cURL header "${raw}".`);
      return;
    }
    const name = raw.slice(0, colon).trim();
    if (!name) {
      warnings.push(`Skipped malformed cURL header "${raw}".`);
      return;
    }
    if (SKIPPED_HEADERS.has(name.toLowerCase())) return;
    headers.push({ key: name, value: raw.slice(colon + 1).trim(), enabled: true });
  };
  const addData = (value: string | null) => {
    if (value != null) dataParts.push(value);
  };
  const resolveDataValue = (value: string): string | null => {
    if (value.startsWith('@')) {
      const path = value.slice(1).trim();
      warnings.push(
        `Skipped cURL data file "${path}": local file reads are not available in the renderer.`,
      );
      return null;
    }
    return value;
  };
  const encodeDataUrlencode = (value: string): string | null => {
    if (value.startsWith('@')) {
      warnings.push(
        `Skipped cURL --data-urlencode file "${value.slice(1)}": local file reads are not available in the renderer.`,
      );
      return null;
    }
    if (value.startsWith('=')) return encodeURIComponent(value.slice(1));
    const equals = value.indexOf('=');
    const at = value.indexOf('@');
    if (at > 0 && (equals < 0 || at < equals)) {
      warnings.push(
        `Skipped cURL --data-urlencode file "${value.slice(at + 1)}": local file reads are not available in the renderer.`,
      );
      return null;
    }
    if (equals > 0) {
      return `${value.slice(0, equals)}=${encodeURIComponent(value.slice(equals + 1))}`;
    }
    return encodeURIComponent(value);
  };
  const stripQuotes = (value: string) => {
    if (value.length >= 2) {
      const first = value[0];
      const last = value[value.length - 1];
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        return value.slice(1, -1);
      }
    }
    return value;
  };
  const addFormField = (raw: string, allowFileSyntax: boolean) => {
    const equals = raw.indexOf('=');
    if (equals <= 0) {
      warnings.push(`Skipped malformed cURL form field "${raw}".`);
      return;
    }
    const name = raw.slice(0, equals).trim();
    if (!name) {
      warnings.push(`Skipped malformed cURL form field "${raw}".`);
      return;
    }
    const rest = raw.slice(equals + 1);
    if (!allowFileSyntax) {
      formFields.push(emptyMultipartField({ name, value: rest }));
      return;
    }
    if (rest.startsWith('@') || rest.startsWith('<')) {
      const segments = rest.slice(1).split(';');
      const rawPath = segments[0].trim();
      let filename = '';
      let contentType = '';
      for (const segment of segments.slice(1)) {
        const trimmed = segment.trim();
        const separator = trimmed.indexOf('=');
        if (separator <= 0) continue;
        const key = trimmed.slice(0, separator).trim().toLowerCase();
        const value = stripQuotes(trimmed.slice(separator + 1).trim());
        if (key === 'type') contentType = value;
        else if (key === 'filename') filename = value;
      }
      if (!rawPath) {
        warnings.push(`Skipped cURL form field "${name}" with an empty file path.`);
        return;
      }
      if (rawPath === '-') {
        warnings.push(
          `Skipped cURL form field "${name}" from stdin ("@"): stdin is not supported.`,
        );
        return;
      }
      formFields.push(
        emptyMultipartField({
          name,
          isFile: true,
          path: rawPath,
          filename,
          contentType,
        }),
      );
      return;
    }
    formFields.push(emptyMultipartField({ name, value: rest }));
  };
  const handleUser = (value: string) => {
    const colon = value.indexOf(':');
    const username = colon < 0 ? value : value.slice(0, colon);
    const password = colon < 0 ? '' : value.slice(colon + 1);
    if (colon < 0) {
      warnings.push(`cURL -u "${value}" has no password; using an empty password.`);
    }
    auth = makeAuth({
      type: authScheme,
      username,
      password,
    });
  };
  const switchAuthScheme = (scheme: 'basic' | 'digest' | 'ntlm') => {
    authScheme = scheme;
    if (
      auth.type === 'basic' ||
      auth.type === 'digest' ||
      auth.type === 'ntlm' ||
      auth.type === 'none'
    ) {
      auth = makeAuth({
        ...auth,
        type: scheme,
      });
    }
  };
  const handleCookie = (value: string) => {
    const trimmed = value.trim();
    if (!trimmed) return;
    if (!trimmed.includes('=')) {
      warnings.push(
        `Skipped cURL cookie file "${trimmed}"; pass cookies as "name=value".`,
      );
      return;
    }
    cookieParts.push(trimmed);
  };
  const handleMaxRedirs = (value: string) => {
    const parsed = Number.parseInt(value.trim(), 10);
    if (!Number.isFinite(parsed)) {
      warnings.push(`Ignored invalid cURL --max-redirs value "${value}".`);
      return;
    }
    maxRedirects = parsed < 0 ? 50 : Math.max(0, Math.min(50, parsed));
  };
  const handleMaxTime = (value: string) => {
    const parsed = Number.parseFloat(value.trim());
    if (!Number.isFinite(parsed) || parsed <= 0) {
      warnings.push(`Ignored invalid cURL --max-time value "${value}".`);
      return;
    }
    maxTimeMs = Math.max(1, Math.min(600000, Math.round(parsed * 1000)));
  };
  const handleShortValue = (option: string, value: string) => {
    switch (option) {
      case 'X': {
        const method = value.trim().toUpperCase();
        if (method) explicitMethod = method;
        break;
      }
      case 'H':
        addHeader(value);
        break;
      case 'd':
        hasDataOption = true;
        addData(resolveDataValue(value));
        break;
      case 'F':
        hasFormOption = true;
        addFormField(value, true);
        break;
      case 'u':
        handleUser(value);
        break;
      case 'A':
        userAgent = value;
        break;
      case 'e':
        referer = value;
        break;
      case 'b':
        handleCookie(value);
        break;
      case 'm':
        handleMaxTime(value);
        break;
      default:
        break;
    }
  };
  const handleShortFlag = (option: string) => {
    if (option === 'G') getFlag = true;
    else if (option === 'I') headFlag = true;
    else if (option === 'L') followRedirects = true;
    else if (option === 'k') insecure = true;
  };

  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (!endOfOptions && arg === '--') {
      endOfOptions = true;
      index++;
      continue;
    }
    if (!endOfOptions && arg.startsWith('--') && arg.length > 2) {
      const equals = arg.indexOf('=');
      const name = equals >= 0 ? arg.slice(0, equals) : arg;
      const inlineValue = equals >= 0 ? arg.slice(equals + 1) : null;
      const takeValue = (display: string): string | null => {
        if (inlineValue != null) return inlineValue;
        if (index + 1 < args.length) return args[++index];
        warnings.push(`cURL option "${display}" is missing a value; skipped.`);
        return null;
      };
      switch (name) {
        case '--request': {
          const value = takeValue(name);
          if (value != null) {
            const method = value.trim().toUpperCase();
            if (method) explicitMethod = method;
          }
          break;
        }
        case '--header': {
          const value = takeValue(name);
          if (value != null) addHeader(value);
          break;
        }
        case '--data':
        case '--data-ascii':
        case '--data-binary': {
          hasDataOption = true;
          const value = takeValue(name);
          if (value != null) addData(resolveDataValue(value));
          break;
        }
        case '--data-raw': {
          hasDataOption = true;
          const value = takeValue(name);
          if (value != null) addData(value);
          break;
        }
        case '--data-urlencode': {
          hasDataOption = true;
          const value = takeValue(name);
          if (value != null) addData(encodeDataUrlencode(value));
          break;
        }
        case '--json': {
          hasDataOption = true;
          jsonFlag = true;
          const value = takeValue(name);
          if (value != null) addData(resolveDataValue(value));
          break;
        }
        case '--form': {
          hasFormOption = true;
          const value = takeValue(name);
          if (value != null) addFormField(value, true);
          break;
        }
        case '--form-string': {
          hasFormOption = true;
          const value = takeValue(name);
          if (value != null) addFormField(value, false);
          break;
        }
        case '--user': {
          const value = takeValue(name);
          if (value != null) handleUser(value);
          break;
        }
        case '--oauth2-bearer':
        case '--bearer': {
          const value = takeValue(name);
          if (value != null) auth = makeAuth({ type: 'bearer', token: value.trim() });
          break;
        }
        case '--basic':
          switchAuthScheme('basic');
          break;
        case '--digest':
          switchAuthScheme('digest');
          break;
        case '--ntlm':
        case '--ntlm-wb':
          switchAuthScheme('ntlm');
          break;
        case '--url': {
          const value = takeValue(name);
          if (value != null) urls.push(value);
          break;
        }
        case '--user-agent': {
          const value = takeValue(name);
          if (value != null) userAgent = value;
          break;
        }
        case '--referer': {
          const value = takeValue(name);
          if (value != null) referer = value;
          break;
        }
        case '--cookie': {
          const value = takeValue(name);
          if (value != null) handleCookie(value);
          break;
        }
        case '--max-redirs': {
          const value = takeValue(name);
          if (value != null) handleMaxRedirs(value);
          break;
        }
        case '--max-time': {
          const value = takeValue(name);
          if (value != null) handleMaxTime(value);
          break;
        }
        case '--get':
          getFlag = true;
          break;
        case '--head':
          headFlag = true;
          break;
        case '--location':
        case '--location-trusted':
          followRedirects = true;
          break;
        case '--insecure':
          insecure = true;
          break;
        case '--compressed':
          compressed = true;
          break;
        case '--http1.0':
        case '--http1.1':
          httpVersion = 'h1';
          break;
        case '--http2':
        case '--http2-prior-knowledge':
          httpVersion = 'h2';
          break;
        case '--http3':
        case '--http3-only':
          httpVersion = 'h3';
          break;
        default:
          if (LONG_IGNORED_VALUE.has(name)) takeValue(name);
          else if (!LONG_IGNORED_FLAG.has(name)) addUnknown(name);
      }
      index++;
      continue;
    }
    if (!endOfOptions && arg.startsWith('-') && arg.length > 1 && arg !== '-') {
      let cursor = 1;
      while (cursor < arg.length) {
        const option = arg[cursor];
        const takesValue =
          SHORT_HANDLED_VALUE.has(option) || SHORT_IGNORED_VALUE.has(option);
        if (takesValue) {
          let value: string | null = null;
          const rest = arg.slice(cursor + 1);
          if (rest) value = rest;
          else if (index + 1 < args.length) value = args[++index];
          else warnings.push(`cURL option "-${option}" is missing a value; skipped.`);
          if (value != null && SHORT_HANDLED_VALUE.has(option)) {
            handleShortValue(option, value);
          }
          break;
        }
        if (SHORT_HANDLED_FLAG.has(option)) handleShortFlag(option);
        else if (!SHORT_IGNORED_FLAG.has(option)) addUnknown(`-${option}`);
        cursor++;
      }
      index++;
      continue;
    }
    urls.push(arg);
    index++;
  }

  const ensureHeader = (name: string, value: string) => {
    if (!headers.some((h) => h.key.toLowerCase() === name.toLowerCase())) {
      headers.push({ key: name, value, enabled: true });
    }
  };
  const headerValue = (name: string) =>
    headers.find((h) => h.key.toLowerCase() === name.toLowerCase())?.value;

  if (userAgent != null) ensureHeader('User-Agent', userAgent);
  if (referer != null) ensureHeader('Referer', referer);
  if (cookieParts.length) ensureHeader('Cookie', cookieParts.join('; '));
  if (compressed) ensureHeader('Accept-Encoding', 'gzip, deflate, br');
  if (jsonFlag) {
    ensureHeader('Content-Type', 'application/json');
    ensureHeader('Accept', 'application/json');
  }
  const settings: Partial<RequestModel['settings']> = {};
  if (insecure) settings.verifyTls = false;
  if (followRedirects) settings.followRedirects = true;
  if (maxRedirects != null) settings.maxRedirects = maxRedirects;
  if (maxTimeMs != null) settings.timeoutMs = maxTimeMs;
  if (httpVersion) settings.httpVersion = httpVersion;
  const queryData = getFlag ? dataParts.join('&') : '';
  let body: RequestBodyModel;
  if (formFields.length && !getFlag) {
    body = bodyMultipart(formFields);
  } else if (dataParts.length && !getFlag) {
    const text = dataParts.join('&');
    const contentType = headerValue('content-type')?.toLowerCase();
    let validJsonContainer = false;
    const trimmed = text.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        JSON.parse(trimmed);
        validJsonContainer = true;
      } catch {
        validJsonContainer = false;
      }
    }
    const isJson =
      jsonFlag ||
      (contentType != null && contentType.includes('json')) ||
      validJsonContainer;
    body = isJson ? bodyJson(text) : bodyRaw(text);
  } else {
    body = bodyNone();
  }
  let method: string;
  if (explicitMethod) method = explicitMethod;
  else if (headFlag) method = 'HEAD';
  else if (getFlag) method = 'GET';
  else if (hasDataOption || hasFormOption) method = 'POST';
  else method = 'GET';
  if (urls.length === 0) warnings.push('Skipped a cURL command with no URL.');
  return {
    method,
    urls,
    headers,
    body,
    auth,
    settings,
    getFlag,
    queryData,
  };
}

function isSupportedCurlUrl(url: string): boolean {
  if (!url) return false;
  if (/^https?:\/\//i.test(url)) {
    return url.replace(/^https?:\/\//i, '') !== '';
  }
  return /\{\{[^{}]+\}\}/.test(url);
}

function appendRawQuery(url: string, query: string): string {
  if (!query) return url;
  const hash = url.indexOf('#');
  const base = hash >= 0 ? url.slice(0, hash) : url;
  const fragment = hash >= 0 ? url.slice(hash) : '';
  const separator = base.includes('?')
    ? base.endsWith('?') || base.endsWith('&')
      ? ''
      : '&'
    : '?';
  return `${base}${separator}${query}${fragment}`;
}

function deriveRequestName(url: string, index: number): string {
  let withoutQuery = url;
  const hash = withoutQuery.indexOf('#');
  if (hash >= 0) withoutQuery = withoutQuery.slice(0, hash);
  const question = withoutQuery.indexOf('?');
  if (question >= 0) withoutQuery = withoutQuery.slice(0, question);
  let remaining = withoutQuery.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, '');
  const leading = /^\{\{[^{}]+\}\}/.exec(remaining);
  if (leading) remaining = remaining.slice(leading[0].length);
  let host = '';
  let path = remaining;
  if (!leading) {
    const slash = remaining.indexOf('/');
    if (slash >= 0) {
      host = remaining.slice(0, slash);
      path = remaining.slice(slash);
    } else {
      host = remaining;
      path = '';
    }
  }
  const segments = path
    .split('/')
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (segments.length) return segments[segments.length - 1];
  if (host && !host.includes('{{')) return host;
  return `Request ${index}`;
}

export function importCurlCommands(
  document: string,
  options?: { fallbackName?: string },
): CurlImportResult {
  const normalized = document
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  if (!normalized.trim()) {
    throw new Error(
      'The cURL input is empty. Paste one or more "curl ..." commands.',
    );
  }
  const warnings: string[] = [];
  const commands = splitCommands(normalized);
  const requests: RequestModel[] = [];
  for (const command of commands) {
    const parsed = parseCommand(command, warnings);
    for (const rawUrl of parsed.urls) {
      const url = rawUrl.trim();
      if (!isSupportedCurlUrl(url)) {
        warnings.push(
          `Skipped unsupported URL "${url}" (only http:// and https:// URLs are supported).`,
        );
        continue;
      }
      const effectiveUrl =
        parsed.getFlag && parsed.queryData
          ? appendRawQuery(url, parsed.queryData)
          : url;
      const suggested = command.suggestedName?.trim() ?? '';
      const name =
        suggested && parsed.urls.length === 1
          ? suggested
          : deriveRequestName(url, requests.length + 1);
      requests.push(
        makeImportedRequest({
          name,
          method: parsed.method,
          url: effectiveUrl,
          headers: parsed.headers.map((header) => ({ ...header })),
          body: parsed.body,
          settings: parsed.settings,
          auth: { ...parsed.auth },
        }),
      );
    }
  }
  if (requests.length === 0) {
    const detail = warnings.length ? ` ${warnings[0]}` : '';
    throw new Error(
      `No importable cURL requests were found. Paste one or more "curl ..." commands with an http:// or https:// URL.${detail}`,
    );
  }
  const name =
    (options?.fallbackName ?? '').trim() || DEFAULT_CURL_COLLECTION_NAME;
  return {
    collection: makeImportedCollection(name, requests),
    warnings,
    requestCount: requests.length,
  };
}
