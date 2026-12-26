import { net } from 'electron';
import type {
  Header,
  HttpRequestParams,
  HttpResponseData,
} from '../shared/contract';
import { describeError } from './paths';

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 5 * 60_000;

const pendingHttpRequests = new Map<
  string,
  { controller: AbortController; markCancelled: () => void }
>();

function errorResponse(message: string): HttpResponseData {
  return { status: 0, headers: [], bodyBase64: '', error: message };
}

/** Abort an in-flight `httpRequest` started with a matching `requestId`. */
export function cancelHttpRequest(requestId: string): void {
  const key = String(requestId ?? '');
  const entry = pendingHttpRequests.get(key);
  if (!entry) return;
  pendingHttpRequests.delete(key);
  try {
    entry.markCancelled();
    entry.controller.abort();
  } catch {
    // Ignore abort failures.
  }
}

/** Perform one HTTP request from the main process via Electron's network stack. */
export async function httpRequest(
  params: HttpRequestParams,
): Promise<HttpResponseData> {
  const rawUrl = typeof params?.url === 'string' ? params.url.trim() : '';
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return errorResponse(`Invalid URL: ${rawUrl || '(empty)'}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return errorResponse(`Unsupported URL scheme: ${url.protocol}`);
  }

  const requestedTimeout = Number(params?.timeoutMs);
  const timeoutMs =
    Number.isFinite(requestedTimeout) && requestedTimeout > 0
      ? Math.min(Math.max(Math.round(requestedTimeout), 1), MAX_TIMEOUT_MS)
      : DEFAULT_TIMEOUT_MS;
  const method = (params?.method?.trim() || 'GET').toUpperCase();
  const headers: Record<string, string> = {};
  if (params?.headers && typeof params.headers === 'object') {
    for (const [name, value] of Object.entries(params.headers)) {
      if (name && value !== undefined && value !== null) {
        headers[name] = String(value);
      }
    }
  }

  const controller = new AbortController();
  const requestId = typeof params?.requestId === 'string' ? params.requestId : '';
  let cancelled = false;
  const markCancelled = () => {
    cancelled = true;
  };
  if (requestId) pendingHttpRequests.set(requestId, { controller, markCancelled });
  let timer: NodeJS.Timeout | null = null;
  try {
    const init: Record<string, unknown> = {
      method,
      headers,
      signal: controller.signal,
    };
    if (
      typeof params?.bodyBase64 === 'string' &&
      params.bodyBase64.length > 0 &&
      method !== 'GET' &&
      method !== 'HEAD'
    ) {
      init.body = Buffer.from(params.bodyBase64, 'base64');
    }

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`Request timed out after ${timeoutMs} ms`));
      }, timeoutMs);
    });
    const requestPromise = net
      .fetch(url.toString(), init as RequestInit)
      .then(async (response) => {
        const body = Buffer.from(await response.arrayBuffer());
        const resultHeaders: Header[] = [];
        const headerBag = response.headers as unknown as {
          getSetCookie?: () => string[];
          forEach: (cb: (value: string, key: string) => void) => void;
        };
        const setCookies =
          typeof headerBag.getSetCookie === 'function'
            ? headerBag.getSetCookie()
            : [];
        headerBag.forEach((value, name) => {
          if (name.toLowerCase() === 'set-cookie' && setCookies.length > 0) {
            return;
          }
          resultHeaders.push({ name, value });
        });
        for (const cookie of setCookies) {
          resultHeaders.push({ name: 'set-cookie', value: cookie });
        }
        return {
          status: response.status,
          headers: resultHeaders,
          bodyBase64: body.toString('base64'),
          error: '',
        };
      });
    return await Promise.race([requestPromise, timeoutPromise]);
  } catch (error) {
    if (cancelled) {
      return errorResponse('Request cancelled.');
    }
    if (
      controller.signal.aborted ||
      (error instanceof Error && error.name === 'AbortError') ||
      (error instanceof Error && /timed out/i.test(error.message)) ||
      (error instanceof Error && /abort/i.test(error.message))
    ) {
      return errorResponse(`Request timed out after ${timeoutMs} ms`);
    }
    return errorResponse(describeError(error));
  } finally {
    if (timer) clearTimeout(timer);
    if (requestId && pendingHttpRequests.get(requestId)?.controller === controller) {
      pendingHttpRequests.delete(requestId);
    }
  }
}
