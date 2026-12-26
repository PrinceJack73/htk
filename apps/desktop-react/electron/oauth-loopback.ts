import crypto from 'node:crypto';
import http from 'node:http';
import type { OAuthLoopbackResult } from '../shared/contract';

export type OAuthLoopbackErrorCode =
  | 'invalid_request'
  | 'cancelled'
  | 'timeout'
  | 'state_mismatch'
  | 'provider_error'
  | 'callback_error';

export class OAuthLoopbackError extends Error {
  code: OAuthLoopbackErrorCode;

  constructor(message: string, code: OAuthLoopbackErrorCode) {
    super(message);
    this.name = 'OAuthLoopbackError';
    this.code = code;
  }
}

export interface OAuthLoopbackOptions {
  authorizationUrl: string;
  expectedState: string;
  responseType?: 'code' | 'token';
  timeoutMs?: number;
  callbackPath?: string;
  /** Override for tests: defaults to 5 minutes. */
  defaultTimeoutMs?: number;
  maxTimeoutMs?: number;
}

export interface OAuthLoopbackSession {
  redirectUri: string;
  authorizationUrl: string;
  callbackPath: string;
  result: Promise<OAuthLoopbackResult>;
  /** Cancel a pending authorization and close the callback server. */
  cancel(reason?: string): void;
  /** Close the server; equivalent to cancel when still pending. */
  close(): void;
}

const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const MAX_TIMEOUT_MS = 10 * 60_000;
const MAX_BODY_BYTES = 16 * 1024;

function htmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function page(title: string, message: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${htmlEscape(title)}</title>
<style>
  body { margin: 0; padding: 48px 24px; font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0b0c0f; color: #e6e7e9; text-align: center; }
  main { max-width: 460px; margin: 0 auto; padding: 28px; border: 1px solid #26282d; border-radius: 10px; background: #13151a; }
  h1 { margin: 0 0 10px; font-size: 18px; font-weight: 600; }
  p { margin: 0; color: #a6a9b1; }
</style>
</head>
<body>
<main>
  <h1>${htmlEscape(title)}</h1>
  <p>${htmlEscape(message)}</p>
</main>
</body>
</html>`;
}

function safeStateEqual(expected: string, actual: string): boolean {
  const left = Buffer.from(expected, 'utf8');
  const right = Buffer.from(actual, 'utf8');
  if (left.length !== right.length) return false;
  try {
    return crypto.timingSafeEqual(left, right);
  } catch {
    return false;
  }
}

function normalizeCallbackPath(rawPath: string | undefined): string {
  const candidate = (rawPath ?? '/callback').trim() || '/callback';
  if (!candidate.startsWith('/') || candidate.startsWith('//')) {
    throw new OAuthLoopbackError(
      'OAuth callback path must be a single absolute path beginning with /.',
      'invalid_request',
    );
  }
  if (candidate.includes('?') || candidate.includes('#')) {
    throw new OAuthLoopbackError(
      'OAuth callback path must not contain a query string or fragment.',
      'invalid_request',
    );
  }
  return candidate;
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  return (
    address === '127.0.0.1' ||
    address === '::1' ||
    address === '::ffff:127.0.0.1'
  );
}

function parseExpiresIn(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function buildAuthorizationUrl(
  rawUrl: string,
  redirectUri: string,
  expectedState: string,
  responseType: 'code' | 'token',
): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new OAuthLoopbackError('OAuth authorization URL is not valid.', 'invalid_request');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new OAuthLoopbackError(
      'OAuth authorization URL must use HTTP or HTTPS.',
      'invalid_request',
    );
  }
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('state', expectedState);
  url.searchParams.set('response_type', responseType);
  return url.toString();
}

function fragmentBridgePage(callbackPath: string): string {
  const collectPath = `${callbackPath.replace(/\/$/, '')}/collect`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Completing authorization</title>
<style>
  body { margin: 0; padding: 48px 24px; font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0b0c0f; color: #e6e7e9; text-align: center; }
  main { max-width: 460px; margin: 0 auto; padding: 28px; border: 1px solid #26282d; border-radius: 10px; background: #13151a; }
  h1 { margin: 0 0 10px; font-size: 18px; font-weight: 600; }
  p { margin: 0; color: #a6a9b1; }
  a { color: #6ee7b7; }
</style>
</head>
<body>
<main>
  <h1>Completing authorization…</h1>
  <p id="status">Returning the authorization response to HTK.</p>
</main>
<script>
(function () {
  var status = document.getElementById('status');
  var fragment = window.location.hash ? window.location.hash.slice(1) : '';
  var query = window.location.search ? window.location.search.slice(1) : '';
  var body = fragment || query;
  fetch(${JSON.stringify(collectPath)}, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    body: body
  }).then(function (response) {
    return response.text();
  }).then(function (text) {
    document.open();
    document.write(text);
    document.close();
  }).catch(function (error) {
    status.textContent = 'Could not complete authorization: ' + (error && error.message ? error.message : String(error));
  });
})();
</script>
</body>
</html>`;
}

function writeResponse(
  res: http.ServerResponse,
  status: number,
  contentType: string,
  body: string,
  onDone?: () => void,
): void {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Pragma': 'no-cache',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Connection': 'close',
  });
  res.end(body, () => {
    if (onDone) onDone();
  });
}

function escapeHtmlContentType(): string {
  return 'text/html; charset=utf-8';
}

/**
 * Start a temporary loopback-only HTTP callback server on a free localhost
 * port. The returned result resolves once a valid authorization code or
 * implicit token arrives with the expected `state`, and the server is always
 * closed on resolve/reject/cancel/timeout.
 */
export async function beginOAuthLoopback(
  options: OAuthLoopbackOptions,
): Promise<OAuthLoopbackSession> {
  if (
    !options ||
    typeof options.authorizationUrl !== 'string' ||
    typeof options.expectedState !== 'string' ||
    !options.expectedState.trim()
  ) {
    throw new OAuthLoopbackError(
      'OAuth loopback authorization requires an authorization URL and state.',
      'invalid_request',
    );
  }
  const expectedState = options.expectedState;
  const responseType: 'code' | 'token' =
    options.responseType === 'token' ? 'token' : 'code';
  const callbackPath = normalizeCallbackPath(options.callbackPath);
  const collectPath = `${callbackPath.replace(/\/$/, '')}/collect`;
  const requestedTimeout = Number(options.timeoutMs);
  const maxTimeout = options.maxTimeoutMs ?? MAX_TIMEOUT_MS;
  const timeoutMs =
    Number.isFinite(requestedTimeout) && requestedTimeout > 0
      ? Math.min(Math.round(requestedTimeout), maxTimeout)
      : options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;

  let settled = false;
  let resolveResult!: (value: OAuthLoopbackResult) => void;
  let rejectResult!: (reason: Error) => void;
  const result = new Promise<OAuthLoopbackResult>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });

  let timer: NodeJS.Timeout | null = null;
  let port = 0;
  let redirectUri = '';
  let server: http.Server;

  const cleanup = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    try {
      server.close();
      const withConnections = server as http.Server & {
        closeAllConnections?: () => void;
      };
      withConnections.closeAllConnections?.();
    } catch {
      // Server may already be closed.
    }
  };

  const finishResolve = (value: OAuthLoopbackResult) => {
    if (settled) return;
    settled = true;
    cleanup();
    resolveResult(value);
  };

  const finishReject = (error: OAuthLoopbackError) => {
    if (settled) return;
    settled = true;
    cleanup();
    rejectResult(error);
  };

  const rejectAfterResponse = (
    res: http.ServerResponse,
    status: number,
    title: string,
    message: string,
    error: OAuthLoopbackError,
  ) => {
    if (settled) {
      writeResponse(res, status, escapeHtmlContentType(), page(title, message));
      return;
    }
    let called = false;
    const done = () => {
      if (called) return;
      called = true;
      finishReject(error);
    };
    writeResponse(
      res,
      status,
      escapeHtmlContentType(),
      page(title, message),
      done,
    );
    // Ensure the flow still rejects if the browser closes before flush.
    setTimeout(done, 200).unref?.();
  };

  const parseAndRespond = (
    res: http.ServerResponse,
    params: URLSearchParams,
    source: 'query' | 'fragment',
  ) => {
    const state = params.get('state') ?? '';
    if (!state || !safeStateEqual(expectedState, state)) {
      rejectAfterResponse(
        res,
        400,
        'Authorization rejected',
        'The OAuth state parameter is missing or did not match this request.',
        new OAuthLoopbackError(
          'OAuth callback state mismatch. The callback does not match this authorization request.',
          'state_mismatch',
        ),
      );
      return;
    }
    const providerError = params.get('error');
    if (providerError) {
      const description = params.get('error_description');
      const message = `Authorization failed: ${providerError}${
        description ? ` (${description})` : ''
      }`;
      rejectAfterResponse(
        res,
        400,
        'Authorization failed',
        message,
        new OAuthLoopbackError(message, 'provider_error'),
      );
      return;
    }
    const code = params.get('code');
    const accessToken = params.get('access_token');
    if (responseType === 'code' || (!accessToken && code)) {
      if (!code) {
        rejectAfterResponse(
          res,
          400,
          'Authorization failed',
          'The callback did not include an authorization code.',
          new OAuthLoopbackError(
            'OAuth callback did not include an authorization code.',
            'callback_error',
          ),
        );
        return;
      }
      let done = false;
      const complete = () => {
        if (done) return;
        done = true;
        finishResolve({ code, state, redirectUri });
      };
      writeResponse(
        res,
        200,
        escapeHtmlContentType(),
        page(
          'Authorization complete',
          'HTK received the authorization code. You can close this window and return to the app.',
        ),
        complete,
      );
      setTimeout(complete, 200).unref?.();
      return;
    }
    if (!accessToken) {
      rejectAfterResponse(
        res,
        400,
        'Authorization failed',
        `The ${source} callback did not include an access token.`,
        new OAuthLoopbackError(
          'OAuth callback did not include an access token.',
          'callback_error',
        ),
      );
      return;
    }
    let done = false;
    const complete = () => {
      if (done) return;
      done = true;
      finishResolve({
        accessToken,
        tokenType: params.get('token_type') ?? undefined,
        expiresIn: parseExpiresIn(params.get('expires_in')),
        scope: params.get('scope') ?? undefined,
        state,
        redirectUri,
      });
    };
    writeResponse(
      res,
      200,
      escapeHtmlContentType(),
      page(
        'Authorization complete',
        'HTK received the access token. You can close this window and return to the app.',
      ),
      complete,
    );
    setTimeout(complete, 200).unref?.();
  };

  const requestListener = (req: http.IncomingMessage, res: http.ServerResponse) => {
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      writeResponse(res, 403, 'text/plain; charset=utf-8', 'Forbidden');
      return;
    }
    const host = String(req.headers.host || '').toLowerCase();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      writeResponse(res, 403, 'text/plain; charset=utf-8', 'Forbidden');
      return;
    }
    const rawUrl = req.url || '/';
    let url: URL;
    try {
      url = new URL(rawUrl, `http://127.0.0.1:${port}`);
    } catch {
      writeResponse(res, 400, 'text/plain; charset=utf-8', 'Bad request');
      return;
    }
    if (url.pathname === callbackPath && (req.method === 'GET' || req.method === 'HEAD')) {
      const params = url.searchParams;
      const hasResponse =
        params.has('code') || params.has('access_token') || params.has('error');
      if (responseType === 'token' && !hasResponse) {
        writeResponse(
          res,
          200,
          escapeHtmlContentType(),
          fragmentBridgePage(callbackPath),
        );
        return;
      }
      parseAndRespond(res, params, 'query');
      return;
    }
    if (url.pathname === collectPath && req.method === 'POST') {
      const chunks: Buffer[] = [];
      let total = 0;
      let overflow = false;
      req.on('data', (chunk: Buffer) => {
        if (overflow) return;
        total += chunk.length;
        if (total > MAX_BODY_BYTES) {
          overflow = true;
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            finishReject(
              new OAuthLoopbackError(
                'OAuth callback body is too large.',
                'invalid_request',
              ),
            );
          };
          writeResponse(
            res,
            413,
            escapeHtmlContentType(),
            page(
              'Authorization failed',
              'The authorization response was too large.',
            ),
            finish,
          );
          setTimeout(finish, 200).unref?.();
          req.resume();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (overflow || settled) return;
        const rawBody = Buffer.concat(chunks).toString('utf8').replace(/^#/, '');
        parseAndRespond(res, new URLSearchParams(rawBody), 'fragment');
      });
      req.on('error', () => {
        if (settled) return;
        rejectAfterResponse(
          res,
          400,
          'Authorization failed',
          'The authorization response could not be read.',
          new OAuthLoopbackError(
            'OAuth callback request failed.',
            'callback_error',
          ),
        );
      });
      return;
    }
    writeResponse(res, 404, 'text/plain; charset=utf-8', 'Not found');
  };

  server = http.createServer(requestListener);

  try {
    await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      reject(
        new OAuthLoopbackError(
          `Could not start local OAuth callback server: ${error.message}`,
          'invalid_request',
        ),
      );
    };
    const onListening = () => {
      server.off('error', onError);
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(
          new OAuthLoopbackError(
            'Could not determine local OAuth callback port.',
            'invalid_request',
          ),
        );
        return;
      }
      port = address.port;
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
    });
  } catch (error) {
    cleanup();
    throw error;
  }

  try {
    redirectUri = `http://127.0.0.1:${port}${callbackPath}`;
    const authorizationUrl = buildAuthorizationUrl(
      options.authorizationUrl,
      redirectUri,
      expectedState,
      responseType,
    );
    timer = setTimeout(() => {
      const duration =
        timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)}s` : `${timeoutMs}ms`;
      finishReject(
        new OAuthLoopbackError(
          `OAuth authorization timed out after ${duration}. Try again.`,
          'timeout',
        ),
      );
    }, timeoutMs);

    return {
      redirectUri,
      authorizationUrl,
      callbackPath,
      result,
      cancel(reason?: string) {
        finishReject(
          new OAuthLoopbackError(reason || 'Authorization cancelled.', 'cancelled'),
        );
      },
      close() {
        finishReject(
          new OAuthLoopbackError('Authorization cancelled.', 'cancelled'),
        );
      },
    };
  } catch (error) {
    cleanup();
    if (error instanceof OAuthLoopbackError) throw error;
    throw new OAuthLoopbackError(
      error instanceof Error ? error.message : String(error),
      'invalid_request',
    );
  }
}


export interface OAuthLoopbackRunOptions extends OAuthLoopbackOptions {
  openExternal: (url: string) => Promise<void>;
  onSession?: (session: OAuthLoopbackSession) => void;
  onSessionClosed?: () => void;
}

/**
 * Complete main-process orchestration: start the loopback server, register
 * the session, open the provider authorization URL in the system browser,
 * await the callback and always clean up.
 */
export async function runOAuthLoopbackFlow(
  options: OAuthLoopbackRunOptions,
): Promise<OAuthLoopbackResult> {
  const { openExternal, onSession, onSessionClosed, ...loopbackOptions } = options;
  const session = await beginOAuthLoopback(loopbackOptions);
  onSession?.(session);
  try {
    try {
      await openExternal(session.authorizationUrl);
    } catch (error) {
      session.close();
      await session.result.catch(() => undefined);
      throw new OAuthLoopbackError(
        `Could not open the system browser for OAuth authorization: ${
          error instanceof Error ? error.message : String(error)
        }`,
        'invalid_request',
      );
    }
    return await session.result;
  } finally {
    onSessionClosed?.();
    session.close();
  }
}
