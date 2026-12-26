/** gRPCurl command import. */
import { parseGrpcReflectionTarget } from '@shared/grpc-reflection';
import type { CollectionModel, RequestModel } from '../../api-model';
import {
  ImportWarningLog,
  bodyNone,
  makeImportedCollection,
  makeImportedRequest,
} from './common';

export const DEFAULT_GRPCURL_COLLECTION_NAME = 'Imported gRPCurl requests';

export interface GrpcUrlImportResult {
  collection: CollectionModel;
  warnings: string[];
  requestCount: number;
}

type GrpcUrlTokenKind = 'word' | 'newline' | 'separator' | 'comment';

interface GrpcUrlToken {
  kind: GrpcUrlTokenKind;
  value: string;
}

function baseName(value: string): string {
  const parts = value.split(/[/\\]/);
  return (parts.length ? parts[parts.length - 1] : value).toLowerCase();
}

function tokenizeGrpcurl(source: string): GrpcUrlToken[] {
  const tokens: GrpcUrlToken[] = [];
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
      if (!comment.startsWith('!')) {
        tokens.push({ kind: 'comment', value: comment.trim() });
      }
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
        index + 1 < source.length && source[index + 1] === char;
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

export function looksLikeGrpcurlDocument(source: string): boolean {
  const normalized = String(source ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  if (!normalized.trim()) return false;
  const tokens = tokenizeGrpcurl(normalized);
  let atStatementStart = true;
  for (const token of tokens) {
    if (token.kind === 'newline' || token.kind === 'separator') {
      atStatementStart = true;
    } else if (token.kind === 'word') {
      if (atStatementStart) {
        const base = baseName(token.value);
        if (base === 'grpcurl' || base === 'grpcurl.exe') return true;
      }
      atStatementStart = false;
    }
  }
  return false;
}

interface GrpcUrlCommand {
  args: string[];
  suggestedName: string | null;
}

function splitCommands(source: string): GrpcUrlCommand[] {
  const tokens = tokenizeGrpcurl(source);
  const commands: GrpcUrlCommand[] = [];
  let words: string[] = [];
  let pendingComment: string | null = null;
  let previousWasComment = false;
  const flush = () => {
    if (words.length === 0) {
      pendingComment = null;
      return;
    }
    const base = baseName(words[0]);
    if (base === 'grpcurl' || base === 'grpcurl.exe') {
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
        pendingComment = token.value.trim() || null;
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

function parseGoDurationMs(raw: string): number | null {
  const text = raw.trim();
  if (!text) return null;
  const pattern = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|s|m|h)/g;
  const multipliers: Record<string, number> = {
    ns: 1 / 1_000_000,
    us: 1 / 1000,
    'µs': 1 / 1000,
    'μs': 1 / 1000,
    ms: 1,
    s: 1000,
    m: 60_000,
    h: 3_600_000,
  };
  let total = 0;
  let matched = '';
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index !== matched.length) return null;
    matched += match[0];
    const value = Number.parseFloat(match[1]);
    if (!Number.isFinite(value) || value < 0) return null;
    total += value * multipliers[match[2]];
  }
  if (!matched || matched !== text || !Number.isFinite(total) || total <= 0) {
    return null;
  }
  return Math.max(1, Math.round(total));
}

function parseMethodPath(raw: string): { service: string; method: string } | null {
  let text = raw.trim();
  if (!text) return null;
  text = text.replace(/^\/+/, '');
  let service = '';
  let method = '';
  const slash = text.indexOf('/');
  if (slash >= 0) {
    service = text.slice(0, slash);
    method = text.slice(slash + 1);
    if (!service || !method || method.includes('/')) return null;
  } else {
    const dot = text.lastIndexOf('.');
    if (dot <= 0) return null;
    service = text.slice(0, dot);
    method = text.slice(dot + 1);
  }
  if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(service)) return null;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(method)) return null;
  return { service, method };
}

interface ParsedMetadata {
  key: string;
  value: string;
}

function parseMetadataValue(
  raw: string,
  warnings: ImportWarningLog,
): ParsedMetadata | null {
  const text = raw.trim();
  const colon = text.indexOf(':');
  if (colon <= 0) {
    warnings.add(`Skipped malformed gRPCurl metadata "${raw}"; use "key: value".`);
    return null;
  }
  const key = text.slice(0, colon).trim();
  if (!key) {
    warnings.add(`Skipped malformed gRPCurl metadata "${raw}"; use "key: value".`);
    return null;
  }
  return { key, value: text.slice(colon + 1).trim() };
}

function parseTarget(
  rawTarget: string,
  plaintext: boolean,
  warnings: ImportWarningLog,
): { url: string; secure: boolean; authority: string } | null {
  let text = rawTarget.trim();
  if (!text) {
    warnings.add('Skipped gRPCurl command with no target address.');
    return null;
  }
  let explicitSecure: boolean | null = null;
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(text);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme === 'https' || scheme === 'grpcs') explicitSecure = true;
    else if (scheme === 'http' || scheme === 'grpc') explicitSecure = false;
    else {
      warnings.add(
        `Skipped gRPCurl command with unsupported target scheme "${scheme}://".`,
      );
      return null;
    }
    text = text.slice(schemeMatch[0].length);
  }
  if (text.startsWith('dns:///')) text = text.slice('dns:///'.length);
  if (/^(unix|fd|vsock):/i.test(text)) {
    warnings.add(
      `Skipped gRPCurl target "${rawTarget}": only host:port gRPC targets are imported.`,
    );
    return null;
  }
  if (/^(ipv4|ipv6):/i.test(text)) {
    text = text.slice(text.indexOf(':') + 1);
  }
  const slash = text.indexOf('/');
  if (slash >= 0) text = text.slice(0, slash);
  text = text.replace(/\/+$/, '');
  if (!text) {
    warnings.add(`Skipped gRPCurl command with invalid target "${rawTarget}".`);
    return null;
  }
  if (plaintext && explicitSecure === true) {
    warnings.add(
      `gRPCurl target "${rawTarget}" includes an explicit TLS scheme; using the target scheme instead of -plaintext.`,
    );
  }
  const secure = explicitSecure ?? !plaintext;
  let parsed;
  try {
    parsed = parseGrpcReflectionTarget(
      `${secure ? 'https' : 'http'}://${text}`,
      secure,
    );
  } catch (error) {
    warnings.add(
      `Skipped gRPCurl target "${rawTarget}": ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return null;
  }
  return {
    url: `${secure ? 'https' : 'http'}://${parsed.address}`,
    secure,
    authority: parsed.address,
  };
}

function buildRequestName(
  suggested: string | null | undefined,
  service: string,
  method: string,
  used: Set<string>,
): string {
  const comment = (suggested ?? '').trim();
  const base = comment || method;
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  const qualified = `${service}/${method}`;
  if (!used.has(qualified)) {
    used.add(qualified);
    return qualified;
  }
  let index = 2;
  while (used.has(`${qualified} ${index}`)) index++;
  const next = `${qualified} ${index}`;
  used.add(next);
  return next;
}

interface ParsedDataEntry {
  kind: 'text' | 'file';
  value: string;
}

function parseCommand(
  command: GrpcUrlCommand,
  warnings: ImportWarningLog,
  usedNames: Set<string>,
  requests: RequestModel[],
) {
  const args = command.args;
  const protoPaths: string[] = [];
  const protosetPaths: string[] = [];
  const importPaths: string[] = [];
  const metadata: ParsedMetadata[] = [];
  const dataEntries: ParsedDataEntry[] = [];
  const positionals: string[] = [];
  let plaintext = false;
  let insecure = false;
  let verbose = false;
  let formatValue = '';
  let invocationMode = '';
  let rpcTimeoutMs: number | null = null;
  let maxTimeMs: number | null = null;
  let authority = '';
  let endOfOptions = false;

  const takeValue = (display: string, inline: string | null): string | null => {
    if (inline !== null) return inline;
    if (index + 1 < args.length) return args[++index];
    warnings.add(`gRPCurl option "${display}" is missing a value; skipped.`);
    return null;
  };
  const boolValue = (inline: string | null, display: string): boolean => {
    if (inline === null) return true;
    const lower = inline.trim().toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0') return false;
    warnings.add(`gRPCurl option "${display}" has invalid boolean value "${inline}"; ignored.`);
    return false;
  };
  const handleMetadata = (raw: string) => {
    const parsed = parseMetadataValue(raw, warnings);
    if (parsed) metadata.push(parsed);
  };
  const handleData = (raw: string) => {
    if (dataEntries.length > 0) {
      warnings.add('gRPCurl command has multiple -d values; kept the last one.');
    }
    if (raw.startsWith('@')) {
      const path = raw.slice(1).trim();
      if (!path || path === '-') {
        warnings.add(
          'Skipped gRPCurl -d stdin reference "@-": stdin is not available in the renderer; request body kept as "{}".',
        );
      } else {
        warnings.add(
          `Skipped gRPCurl -d file "@${path}": local file reads are not available in the renderer; request body kept as "{}".`,
        );
      }
      dataEntries.push({ kind: 'file', value: raw });
      return;
    }
    dataEntries.push({ kind: 'text', value: raw });
  };
  const handleRpcTimeout = (raw: string) => {
    const parsed = parseGoDurationMs(raw);
    if (parsed == null) {
      warnings.add(`Ignored invalid gRPCurl -rpc-timeout value "${raw}".`);
      return;
    }
    if (parsed > 600000) {
      warnings.add(`Clamped gRPCurl -rpc-timeout "${raw}" to 600000 ms.`);
    }
    rpcTimeoutMs = Math.min(600000, Math.max(1, parsed));
  };
  const handleMaxTime = (raw: string) => {
    const parsed = parseGoDurationMs(raw);
    if (parsed == null) {
      warnings.add(`Ignored invalid gRPCurl -max-time value "${raw}".`);
      return;
    }
    if (parsed > 600000) {
      warnings.add(`Clamped gRPCurl -max-time "${raw}" to 600000 ms.`);
    }
    maxTimeMs = Math.min(600000, Math.max(1, parsed));
  };

  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (!endOfOptions && arg === '--') {
      endOfOptions = true;
      index++;
      continue;
    }
    if (
      !endOfOptions &&
      !arg.startsWith('--') &&
      arg.length > 2 &&
      (arg.startsWith('-H') || arg.startsWith('-d')) &&
      arg[2] !== '='
    ) {
      if (arg.startsWith('-H')) handleMetadata(arg.slice(2));
      else handleData(arg.slice(2));
      index++;
      continue;
    }
    if (!endOfOptions && arg.startsWith('-') && arg.length > 1 && arg !== '-') {
      const withoutDashes = arg.replace(/^--?/, '');
      const equals = withoutDashes.indexOf('=');
      const name = equals >= 0 ? withoutDashes.slice(0, equals) : withoutDashes;
      const inline = equals >= 0 ? withoutDashes.slice(equals + 1) : null;
      switch (name) {
        case 'plaintext':
          plaintext = boolValue(inline, `-${name}`);
          break;
        case 'insecure':
          insecure = boolValue(inline, `-${name}`);
          break;
        case 'proto': {
          const value = takeValue(`-${name}`, inline);
          if (value != null && value.trim()) protoPaths.push(value.trim());
          break;
        }
        case 'protoset': {
          const value = takeValue(`-${name}`, inline);
          if (value != null && value.trim()) protosetPaths.push(value.trim());
          break;
        }
        case 'import-path': {
          const value = takeValue(`-${name}`, inline);
          if (value != null && value.trim()) importPaths.push(value.trim());
          break;
        }
        case 'H':
        case 'rpc-header': {
          const value = takeValue(`-${name}`, inline);
          if (value != null) handleMetadata(value);
          break;
        }
        case 'd': {
          const value = takeValue(`-${name}`, inline);
          if (value != null) handleData(value);
          break;
        }
        case 'rpc-timeout': {
          const value = takeValue(`-${name}`, inline);
          if (value != null) handleRpcTimeout(value);
          break;
        }
        case 'max-time': {
          const value = takeValue(`-${name}`, inline);
          if (value != null) handleMaxTime(value);
          break;
        }
        case 'v':
        case 'vv':
          verbose = boolValue(inline, `-${name}`) || verbose;
          break;
        case 'format': {
          const value = takeValue(`-${name}`, inline);
          if (value != null) {
            formatValue = value.trim();
            const lower = formatValue.toLowerCase();
            if (lower !== 'text' && lower !== 'json') {
              warnings.add(`Ignored unsupported gRPCurl -format value "${value}".`);
            }
          }
          break;
        }
        case 'emit-defaults':
        case 'allow-unknown-fields':
        case 'msg-template':
        case 'help':
        case 'h':
        case 'version':
          if (name === 'msg-template' || name === 'help' || name === 'h' || name === 'version') {
            invocationMode = name;
          }
          boolValue(inline, `-${name}`);
          break;
        case 'unix':
          boolValue(inline, `-${name}`);
          invocationMode = 'unix';
          break;
        case 'authority': {
          const value = takeValue(`-${name}`, inline);
          if (value != null) {
            authority = value.trim();
            warnings.add(
              `gRPCurl -authority "${authority}" is not mapped to request settings; use :authority metadata or the target URL if needed.`,
            );
          }
          break;
        }
        case 'connect-timeout':
        case 'keepalive-time':
        case 'max-msg-sz':
        case 'cacert':
        case 'cert':
        case 'key':
        case 'servername': {
          const value = takeValue(`-${name}`, inline);
          if (value == null) break;
          if (name === 'cacert' || name === 'cert' || name === 'key' || name === 'servername') {
            warnings.add(
              `gRPCurl -${name} "${value}" was not imported: local TLS files and SNI overrides are not available from pasted commands.`,
            );
          }
          break;
        }
        default:
          warnings.add(`Skipped unknown gRPCurl flag "${arg}".`);
          break;
      }
      index++;
      continue;
    }
    positionals.push(arg);
    index++;
  }

  if (invocationMode === 'unix') {
    warnings.add('Skipped gRPCurl -unix command: unix domain socket targets are not imported.');
    return;
  }
  if (invocationMode === 'msg-template' || invocationMode === 'help' || invocationMode === 'h' || invocationMode === 'version') {
    warnings.add(`Skipped gRPCurl -${invocationMode} invocation; it does not send an RPC.`);
    return;
  }
  if (positionals.length === 0) {
    warnings.add('Skipped gRPCurl command with no target address or service/method.');
    return;
  }
  let targetRaw = positionals[0];
  let methodRaw = positionals[1] ?? '';
  if (
    positionals.length >= 2 &&
    positionals[0].includes('/') &&
    !positionals[1].includes('/') &&
    !/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(positionals[0]) &&
    /[:.]/.test(positionals[1]) &&
    !/^(list|describe)$/i.test(positionals[0])
  ) {
    targetRaw = positionals[1];
    methodRaw = positionals[0];
  }
  if (!methodRaw) {
    if (/^(list|describe)$/i.test(positionals[0])) {
      warnings.add(
        `Skipped gRPCurl ${positionals[0].toLowerCase()} command; only RPC calls with a service/method can be imported.`,
      );
    } else {
      warnings.add(`Skipped gRPCurl command "${positionals[0]}": missing service/method.`);
    }
    return;
  }
  if (/^(list|describe)$/i.test(methodRaw)) {
    warnings.add(
      `Skipped gRPCurl ${methodRaw.toLowerCase()} command; only RPC calls with a service/method can be imported.`,
    );
    return;
  }
  if (positionals.length > 2) {
    warnings.add(
      `Ignored extra gRPCurl arguments: ${positionals.slice(2).join(' ')}.`,
    );
  }
  const method = parseMethodPath(methodRaw);
  if (!method) {
    warnings.add(
      `Skipped gRPCurl command: "${methodRaw}" is not a fully-qualified service/method path.`,
    );
    return;
  }
  const target = parseTarget(targetRaw, plaintext, warnings);
  if (!target) return;

  for (const protoPath of protoPaths) {
    warnings.add(
      `gRPCurl schema file -proto "${protoPath}" was not loaded: pasted commands do not include local file contents. Load a .proto schema in the gRPC workspace to encode and decode messages.`,
    );
  }
  for (const protosetPath of protosetPaths) {
    warnings.add(
      `gRPCurl protoset file -protoset "${protosetPath}" was not loaded: pasted commands do not include local file contents. Load a .proto schema in the gRPC workspace to encode and decode messages.`,
    );
  }
  for (const importPath of importPaths) {
    warnings.add(
      `gRPCurl -import-path "${importPath}" was not loaded: local schema paths are not available from pasted commands.`,
    );
  }

  const lastData = dataEntries[dataEntries.length - 1] ?? null;
  let messageText = '{}';
  if (lastData?.kind === 'text') {
    messageText = lastData.value.trim() ? lastData.value : '{}';
    const trimmed = messageText.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        JSON.parse(trimmed);
      } catch {
        warnings.add('gRPCurl -d body is not valid JSON; kept as-is.');
      }
    } else {
      warnings.add('gRPCurl -d body is not JSON object text; kept as-is.');
    }
  }

  const reflection = protoPaths.length === 0 && protosetPaths.length === 0;
  const schemaName = reflection
    ? 'reflection'
    : [...protoPaths, ...protosetPaths].join(', ');

  const metadataText = metadata
    .map((entry) => `${entry.key}: ${entry.value}`)
    .join('\n');
  const settings: Partial<RequestModel['settings']> = {};
  const timeoutMs = rpcTimeoutMs ?? maxTimeMs;
  if (timeoutMs != null) settings.timeoutMs = timeoutMs;
  if (insecure && target.secure) settings.verifyTls = false;

  const url = `${target.url}/${method.service}/${method.method}`;
  const name = buildRequestName(
    command.suggestedName,
    method.service,
    method.method,
    usedNames,
  );
  const body = {
    ...bodyNone(),
    mode: 'grpc' as const,
    text: messageText,
    grpcMode: 'unary' as const,
    grpcSchemaName: schemaName,
    grpcSchemaText: '',
    grpcMessageName: '',
    grpcMetadata: metadataText,
    grpcCompression: 'identity',
    grpcTransport: 'auto',
    grpcTls: target.secure,
  };
  const request = makeImportedRequest({
    name,
    method: 'POST',
    url,
    body,
    settings,
  });
  request.raw = {
    ...request.raw,
    grpc_import: {
      source: 'grpcurl',
      target: target.authority,
      secure: target.secure,
      plaintext,
      insecure,
      reflection,
      protoPaths: [...protoPaths],
      protosetPaths: [...protosetPaths],
      importPaths: [...importPaths],
      rpcTimeoutMs,
      maxTimeMs,
      ...(formatValue ? { format: formatValue } : {}),
      ...(verbose ? { verbose: true } : {}),
    },
  };
  if (!target.secure) {
    warnings.add(
      `gRPCurl -plaintext target "${target.authority}" imported with TLS disabled (http:// URL, grpcTls=false); the gRPC stream composer currently only sends over HTTPS/h2.`,
    );
  }
  requests.push(request);
}

export function importGrpcurlCommands(
  document: string,
  options?: { fallbackName?: string },
): GrpcUrlImportResult {
  const normalized = String(document ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  if (!normalized.trim()) {
    throw new Error(
      'The gRPCurl input is empty. Paste one or more "grpcurl ..." commands.',
    );
  }
  const warnings = new ImportWarningLog(200);
  const commands = splitCommands(normalized);
  if (commands.length === 0) {
    throw new Error(
      'No importable gRPCurl commands were found. Paste one or more "grpcurl ..." commands.',
    );
  }
  const requests: RequestModel[] = [];
  const usedNames = new Set<string>();
  for (const command of commands) {
    try {
      parseCommand(command, warnings, usedNames, requests);
    } catch (error) {
      warnings.add(
        `Skipped an unreadable gRPCurl command: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  if (requests.length === 0) {
    const warningList = warnings.finish();
    const detail = warningList.length ? ` ${warningList[0]}` : '';
    throw new Error(
      `No importable gRPCurl requests were found. Paste one or more "grpcurl ..." commands with a host:port target and service/method.${detail}`,
    );
  }
  const warningList = warnings.finish();
  const name =
    (options?.fallbackName ?? '').trim() || DEFAULT_GRPCURL_COLLECTION_NAME;
  return {
    collection: makeImportedCollection(name, requests),
    warnings: warningList,
    requestCount: requests.length,
  };
}
