import path from 'node:path';

export interface OAuthProtocolClient {
  setAsDefaultProtocolClient(
    scheme: string,
    executablePath?: string,
    args?: string[],
  ): boolean;
  removeAsDefaultProtocolClient(scheme: string): boolean;
}

export interface OAuthProtocolRegistrationContext {
  /** True for packaged app bundles/installers (app.isPackaged). */
  isPackaged: boolean;
  /** Electron process.defaultApp: true when run through the default Electron app in development. */
  defaultApp: boolean;
  /** Electron executable path (process.execPath). */
  execPath: string;
  /** Process argv used to resolve the development app entry script. */
  argv: readonly string[];
}

export interface OAuthProtocolRegistrationPlan {
  executablePath?: string;
  args?: string[];
}

/**
 * Resolve how app.setAsDefaultProtocolClient should be called.
 *
 * Packaged builds register only the scheme so the OS maps it to the installed
 * application bundle/binary. Development Electron builds must instead point
 * the OS at the Electron executable plus the app entry script
 * (process.argv[1]); registering bare Electron would launch the default app.
 */
export function resolveOAuthProtocolRegistration(
  scheme: string,
  context: OAuthProtocolRegistrationContext,
): OAuthProtocolRegistrationPlan {
  const normalized = (scheme ?? '').trim().toLowerCase();
  if (!/^[a-z][a-z0-9+.-]*$/.test(normalized)) {
    throw new Error(`Invalid custom OAuth callback scheme "${scheme ?? ''}".`);
  }
  if (context.isPackaged || !context.defaultApp) {
    return {};
  }
  const entry = context.argv[1] ? path.resolve(context.argv[1]) : '';
  if (!entry) {
    throw new Error(
      `Cannot register ${normalized}:// in development because the app entry script is unknown.`,
    );
  }
  return { executablePath: context.execPath, args: [entry] };
}

export function registerOAuthProtocol(
  client: OAuthProtocolClient,
  scheme: string,
  context: OAuthProtocolRegistrationContext,
): boolean {
  const plan = resolveOAuthProtocolRegistration(scheme, context);
  return plan.executablePath
    ? client.setAsDefaultProtocolClient(scheme, plan.executablePath, plan.args)
    : client.setAsDefaultProtocolClient(scheme);
}

export function unregisterOAuthProtocol(
  client: OAuthProtocolClient,
  scheme: string,
): boolean {
  try {
    return client.removeAsDefaultProtocolClient(scheme);
  } catch {
    // Protocol registration cleanup is best effort.
    return false;
  }
}

export interface DeepLinkDispatcherLike {
  handleUrl(url: string): boolean;
}

/**
 * Route deep-link arguments from a Windows/Linux second-instance command line
 * to the dispatcher. Flags and non-matching/malformed arguments are ignored.
 */
export function dispatchDeepLinkArgs(
  commandLine: readonly string[] | undefined | null,
  dispatcher: DeepLinkDispatcherLike,
): string | null {
  for (const arg of commandLine ?? []) {
    if (typeof arg !== 'string') continue;
    const candidate = arg.trim();
    if (!candidate || candidate.startsWith('-')) continue;
    if (/^[a-z]:[\\/]/i.test(candidate)) continue;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(candidate)) continue;
    if (dispatcher.handleUrl(candidate)) return candidate;
  }
  return null;
}
