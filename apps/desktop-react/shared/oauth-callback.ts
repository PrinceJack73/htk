/**
 * Callback URL classification shared by the renderer and Electron main process.
 *
 * Keep this file free of Node/Electron imports so both tsconfigs compile it.
 */

export type OAuthCallbackKind =
  | 'default-loopback'
  | 'loopback'
  | 'custom-scheme'
  | 'manual'
  | 'invalid';

export interface OAuthCallbackAnalysis {
  kind: OAuthCallbackKind;
  /** The configured callback URL, trimmed but otherwise preserved exactly. */
  redirectUri: string;
  scheme?: string;
  hostname?: string;
  port?: number;
  path?: string;
  reason?: string;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

// Schemes that must never be registered as an OAuth callback deep link or
// treated as an application callback URI.
const BLOCKED_CUSTOM_SCHEMES = new Set([
  'http',
  'https',
  'file',
  'javascript',
  'data',
  'vbscript',
  'about',
  'blob',
  'chrome',
  'chrome-extension',
  'view-source',
  'devtools',
  'mailto',
  'tel',
  'ftp',
  'ftps',
  'ws',
  'wss',
]);

function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

export function analyzeOAuthCallbackUrl(
  raw: string | null | undefined,
): OAuthCallbackAnalysis {
  const redirectUri = (raw ?? '').trim();
  if (!redirectUri) {
    return { kind: 'default-loopback', redirectUri: '' };
  }

  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return {
      kind: 'invalid',
      redirectUri,
      reason:
        'Callback URL is not a valid URL. Use an http:// loopback URL, a custom URI scheme such as myapp://callback, or an https:// URL for manual completion.',
    };
  }

  const scheme = url.protocol.replace(/:$/, '').toLowerCase();
  const hostname = url.hostname.toLowerCase();

  if (scheme === 'http' || scheme === 'https') {
    if (url.username || url.password) {
      return {
        kind: 'invalid',
        redirectUri,
        reason: 'Callback URL must not include a username or password.',
      };
    }
    if (isLoopbackHostname(hostname)) {
      if (scheme !== 'http') {
        return {
          kind: 'manual',
          redirectUri,
          scheme,
          hostname,
          reason:
            'HTTPS loopback callback URLs cannot be served by the local HTTP callback server. Use http://localhost, http://127.0.0.1 or a manual callback flow.',
        };
      }
      if (url.search || url.hash) {
        return {
          kind: 'invalid',
          redirectUri,
          reason: 'Loopback callback URL must not include a query string or fragment.',
        };
      }
      let port = 80;
      if (url.port) {
        port = Number(url.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          return {
            kind: 'invalid',
            redirectUri,
            reason: 'Loopback callback URL has an invalid port.',
          };
        }
      }
      return {
        kind: 'loopback',
        redirectUri,
        scheme,
        hostname: hostname === '::1' ? '[::1]' : hostname,
        port,
        path: url.pathname || '/',
      };
    }
    return {
      kind: 'manual',
      redirectUri,
      scheme,
      hostname,
      path: url.pathname || '/',
      reason:
        'Non-loopback callback URLs cannot be received by a local callback server; complete authorization by pasting the redirected URL.',
    };
  }

  if (
    !/^[a-z][a-z0-9+.-]*$/.test(scheme) ||
    BLOCKED_CUSTOM_SCHEMES.has(scheme)
  ) {
    return {
      kind: 'invalid',
      redirectUri,
      reason: `Callback URL scheme "${scheme || '(none)'}" is not supported.`,
    };
  }
  if (url.username || url.password) {
    return {
      kind: 'invalid',
      redirectUri,
      reason: 'Callback URL must not include a username or password.',
    };
  }
  if (url.search || url.hash) {
    return {
      kind: 'invalid',
      redirectUri,
      reason: 'Custom-scheme callback URL must not include a query string or fragment.',
    };
  }
  return {
    kind: 'custom-scheme',
    redirectUri,
    scheme,
    hostname: url.hostname.toLowerCase(),
    port: url.port ? Number(url.port) : undefined,
    path: url.pathname || '',
  };
}

function normalizeCallbackPathname(pathname: string): string {
  return pathname.replace(/\/+$/, '');
}

/**
 * Check whether an incoming deep link has the same scheme, host and path as a
 * configured custom-scheme callback URL. Query strings and fragments are
 * allowed on the incoming URL.
 */
export function oauthCallbackMatches(
  analysis: OAuthCallbackAnalysis,
  incomingUrl: string,
): boolean {
  if (analysis.kind !== 'custom-scheme' || !analysis.scheme) return false;
  let url: URL;
  try {
    url = new URL(incomingUrl);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  const scheme = url.protocol.replace(/:$/, '').toLowerCase();
  if (scheme !== analysis.scheme) return false;
  if (url.hostname.toLowerCase() !== (analysis.hostname ?? '')) return false;
  const incomingPort = url.port ? Number(url.port) : undefined;
  if (incomingPort !== analysis.port) return false;
  return (
    normalizeCallbackPathname(url.pathname || '') ===
    normalizeCallbackPathname(analysis.path ?? '')
  );
}
