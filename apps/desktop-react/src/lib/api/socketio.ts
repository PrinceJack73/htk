import type {
  SocketIoConnectParams,
  SocketIoEventRow,
  SocketIoVersion,
} from '@shared/contract';
import {
  SOCKETIO_MAX_NAMESPACES,
  parseSocketIoAuth,
  parseSocketIoNamespaces,
  validateSocketIoNamespace,
  validateSocketIoUrl,
} from '@shared/socketio-protocol';
import {
  newId,
  type RequestModel,
  type SocketIoEventModel,
} from '../api-model';

export interface SocketIoConnectBuild {
  params: SocketIoConnectParams | null;
  error: string | null;
}

export { validateSocketIoUrl };

export function buildSocketIoConnectParams(
  request: RequestModel,
  resolve: (value: string) => string,
): SocketIoConnectBuild {
  const url = resolve(request.url).trim();
  const urlError = validateSocketIoUrl(url);
  if (urlError) return { params: null, error: urlError };
  const version = request.body.socketioVersion as SocketIoVersion;
  const namespaces = parseSocketIoNamespaces(
    resolve(request.body.socketioNamespaces),
  );
  if (namespaces.length > SOCKETIO_MAX_NAMESPACES) {
    return {
      params: null,
      error: `At most ${SOCKETIO_MAX_NAMESPACES} Socket.IO namespaces can be connected.`,
    };
  }
  for (const namespace of namespaces) {
    const nsError = validateSocketIoNamespace(namespace);
    if (nsError) return { params: null, error: nsError };
  }
  const authText = resolve(request.body.socketioAuth).trim();
  const auth = parseSocketIoAuth(authText);
  if (auth.error) return { params: null, error: auth.error };
  const headers = request.headers
    .filter((header) => header.enabled && header.key.trim() !== '')
    .map((header) => ({
      name: resolve(header.key).trim(),
      value: resolve(header.value),
    }))
    .filter((header) => header.name !== '');
  return {
    error: null,
    params: {
      url,
      headers,
      namespaces,
      ...(authText ? { auth: authText } : {}),
      version,
      timeoutMs: request.settings.timeoutMs,
      verifyTls: request.settings.verifyTls,
    },
  };
}

export function parseSocketIoEventArgs(argsText: string): {
  args: unknown[] | null;
  argsJson: string;
  error: string | null;
} {
  const trimmed = String(argsText ?? '').trim();
  if (!trimmed) return { args: [], argsJson: '[]', error: null };
  let decoded: unknown;
  try {
    decoded = JSON.parse(trimmed);
  } catch {
    return {
      args: null,
      argsJson: '',
      error: 'Event arguments are not valid JSON.',
    };
  }
  if (!Array.isArray(decoded)) {
    return {
      args: null,
      argsJson: '',
      error: 'Event arguments must be a JSON array, for example ["hello", {"n": 1}].',
    };
  }
  return { args: decoded, argsJson: JSON.stringify(decoded), error: null };
}

export function makeSocketIoEvent(
  name: string,
  event: string,
  args: string,
  namespace: string,
  ack: boolean,
): SocketIoEventModel {
  const cleanEvent = event.trim();
  return {
    id: newId('sioe'),
    name: name.trim() || cleanEvent || 'New event',
    event: cleanEvent,
    args: args.trim() || '[]',
    namespace: namespace.trim() || '/',
    ack,
  };
}

export function socketIoEventSummary(event: SocketIoEventModel): string {
  const args = event.args.replace(/\s+/g, ' ').trim();
  return `${event.namespace} · ${event.event || '(no event)'}(${args || '[]'})${event.ack ? ' · ack' : ''}`;
}

export function socketIoEventRowTitle(row: SocketIoEventRow): string {
  if (row.kind === 'event') return row.event || 'event';
  if (row.kind === 'ack') return `ack #${row.ackId ?? '?'}`;
  if (row.kind === 'connect') return 'connect';
  if (row.kind === 'disconnect') return 'disconnect';
  if (row.kind === 'ping' || row.kind === 'pong') return row.kind;
  if (row.kind === 'close') return 'close';
  return 'error';
}

export function socketIoEventPreview(row: SocketIoEventRow): string {
  if (row.kind === 'event') {
    return `${row.event ?? ''}${row.argsJson ?? '[]'}`;
  }
  if (row.kind === 'ack') {
    return `#${row.ackId ?? '?'} ${row.argsJson ?? '[]'}`;
  }
  if (row.kind === 'error') return row.error || 'Socket.IO error';
  if (row.kind === 'close') {
    return `Closed${row.code ? ` (${row.code})` : ''}${row.reason ? `: ${row.reason}` : ''}`;
  }
  return row.text || row.reason || '';
}

export function formatSocketIoEventForCopy(row: SocketIoEventRow): string {
  const time = new Date(row.timestampMs).toISOString();
  const arrow =
    row.kind === 'error' || row.kind === 'close'
      ? '•'
      : row.direction === 'out'
        ? '→'
        : '←';
  const ns = row.namespace && row.namespace !== '/' ? `${row.namespace} ` : '';
  const ack = row.ackId != null ? ` #${row.ackId}` : '';
  const payload =
    row.kind === 'event'
      ? `${row.event ?? ''}${row.argsJson ?? '[]'}`
      : row.kind === 'ack'
        ? `${row.argsJson ?? '[]'}`
        : row.kind === 'error'
          ? row.error ?? ''
          : row.kind === 'close'
            ? `${row.code ?? ''} ${row.reason ?? ''}`.trim()
            : row.text ?? row.reason ?? '';
  return `[${time}] ${arrow} ${row.kind}${ack} ${ns}${payload}`.trim();
}
