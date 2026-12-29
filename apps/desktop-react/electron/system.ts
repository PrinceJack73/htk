import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  SystemActionResult,
  SystemStatus,
} from '../shared/contract';
import { dataDirectory, describeError } from './paths';

// --------------------------------------------------------------------------
// Command runner: execFile only (never a shell string with user input), bounded
// timeout and output, and a result object instead of throwing.
// --------------------------------------------------------------------------

export interface CommandResult {
  code: number | null;
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: string;
}

const COMMAND_TIMEOUT_MS = 30_000;
const PROMPT_TIMEOUT_MS = 180_000;

export function runCommand(
  executable: string,
  args: string[],
  timeoutMs = COMMAND_TIMEOUT_MS,
): Promise<CommandResult> {
  return new Promise((resolve) => {
    try {
      execFile(
        executable,
        args,
        {
          timeout: timeoutMs,
          windowsHide: true,
          encoding: 'utf8',
          maxBuffer: 4 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          const out = String(stdout ?? '');
          const err = String(stderr ?? '');
          if (error) {
            const rawCode = (error as NodeJS.ErrnoException & { code?: unknown })
              .code;
            const code = typeof rawCode === 'number' ? rawCode : null;
            const message = err.trim() || out.trim() || error.message;
            resolve({ code, ok: false, stdout: out, stderr: err, error: message });
            return;
          }
          resolve({ code: 0, ok: true, stdout: out, stderr: err });
        },
      );
    } catch (error) {
      resolve({
        code: null,
        ok: false,
        stdout: '',
        stderr: '',
        error: describeError(error),
      });
    }
  });
}

function detailOf(result: CommandResult, fallback: string): string {
  return (
    result.stderr.trim() ||
    result.stdout.trim() ||
    result.error?.trim() ||
    fallback
  );
}

// --------------------------------------------------------------------------
// macOS
// --------------------------------------------------------------------------

const MAC_ROUTE = '/sbin/route';
const MAC_NETWORKSETUP = '/usr/sbin/networksetup';
const MAC_SECURITY = '/usr/bin/security';
const MAC_OSASCRIPT = '/usr/bin/osascript';

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function escapeForAppleScript(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

interface ProxyStatus {
  enabled: boolean;
  host: string;
  port: number;
}

function parseProxyOutput(output: string): ProxyStatus {
  let enabled = false;
  let host = '';
  let port = 0;
  for (const line of output.split(/\r?\n/)) {
    const index = line.indexOf(':');
    if (index < 0) continue;
    const key = line.slice(0, index).trim().toLowerCase();
    const value = line.slice(index + 1).trim();
    if (key === 'enabled') enabled = value.toLowerCase() === 'yes';
    else if (key === 'server') host = value;
    else if (key === 'port') port = Number.parseInt(value, 10) || 0;
  }
  return { enabled, host, port };
}

function combineProxyOutputs(web: string, secure: string): ProxyStatus {
  const webStatus = parseProxyOutput(web);
  const secureStatus = parseProxyOutput(secure);
  if (webStatus.enabled) return webStatus;
  if (secureStatus.enabled) return secureStatus;
  return { enabled: false, host: '', port: 0 };
}

function serviceForInterface(orderOutput: string, device: string): string | null {
  let candidate: string | null = null;
  for (const rawLine of orderOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    const service = /^\(\d+\)\s+(.+)$/.exec(line);
    if (service) {
      candidate = service[1].trim();
      continue;
    }
    const hardware = /Device:\s*(\S+?)\)/.exec(line);
    if (hardware && hardware[1] === device && candidate) {
      return candidate;
    }
  }
  return null;
}

async function primaryMacService(): Promise<{ service: string | null; error?: string }> {
  const route = await runCommand(MAC_ROUTE, ['-n', 'get', 'default']);
  if (!route.ok) {
    return { service: null, error: detailOf(route, 'Could not read the default route') };
  }
  const device = /interface:\s*(\S+)/.exec(route.stdout)?.[1];
  if (!device) {
    return { service: null, error: 'Could not determine the primary network interface' };
  }
  const order = await runCommand(MAC_NETWORKSETUP, ['-listnetworkserviceorder']);
  if (!order.ok) {
    return {
      service: null,
      error: detailOf(order, 'Could not list macOS network services'),
    };
  }
  const service = serviceForInterface(order.stdout, device);
  if (!service) {
    return {
      service: null,
      error: `No network service found for interface ${device}`,
    };
  }
  return { service };
}

function loginKeychainPath(): string {
  const home = os.homedir();
  const modern = path.join(home, 'Library', 'Keychains', 'login.keychain-db');
  if (fs.existsSync(modern)) return modern;
  return path.join(home, 'Library', 'Keychains', 'login.keychain');
}

async function macProxyStatus(
  service: string,
): Promise<{ status: ProxyStatus; errors: string[] }> {
  const errors: string[] = [];
  const web = await runCommand(MAC_NETWORKSETUP, ['-getwebproxy', service]);
  const secure = await runCommand(MAC_NETWORKSETUP, ['-getsecurewebproxy', service]);
  if (!web.ok) errors.push(detailOf(web, 'networksetup -getwebproxy failed'));
  if (!secure.ok) {
    errors.push(detailOf(secure, 'networksetup -getsecurewebproxy failed'));
  }
  return { status: combineProxyOutputs(web.stdout, secure.stdout), errors };
}

async function isMacCaTrusted(caPath: string): Promise<boolean> {
  if (!caPath || !fs.existsSync(caPath)) return false;
  const result = await runCommand(MAC_SECURITY, [
    'verify-cert',
    '-c',
    caPath,
    '-p',
    'basic',
  ]);
  return result.ok;
}

async function macStatus(caPath: string): Promise<SystemStatus> {
  const { service, error } = await primaryMacService();
  const caTrusted = await isMacCaTrusted(caPath);
  if (!service) {
    return {
      platform: process.platform,
      proxyEnabled: false,
      proxyHost: '',
      proxyPort: 0,
      proxyService: '',
      caPath,
      caTrusted,
      detail: `${error ?? 'Could not determine the primary network service.'}${
        caPath ? ` CA ${caTrusted ? 'trusted' : 'not trusted'}.` : ''
      }`,
    };
  }
  const { status, errors } = await macProxyStatus(service);
  const parts = [
    `${service}: proxy ${
      status.enabled ? `enabled (${status.host}:${status.port})` : 'disabled'
    }`,
    `CA ${caTrusted ? 'trusted' : 'not trusted'}`,
  ];
  if (errors.length > 0) parts.push(errors.join('; '));
  return {
    platform: process.platform,
    proxyEnabled: status.enabled,
    proxyHost: status.host,
    proxyPort: status.port,
    proxyService: service,
    caPath,
    caTrusted,
    detail: parts.join('; '),
  };
}

async function runMacAdmin(command: string): Promise<CommandResult> {
  const script = `do shell script "${escapeForAppleScript(command)}" with administrator privileges`;
  return runCommand(MAC_OSASCRIPT, ['-e', script], PROMPT_TIMEOUT_MS);
}

function validHost(host: string): boolean {
  return (
    typeof host === 'string' &&
    host.length > 0 &&
    host.length <= 255 &&
    /^[A-Za-z0-9._:[\]-]+$/.test(host)
  );
}

function validPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

async function macSetProxy(
  enabled: boolean,
  host: string,
  port: number,
): Promise<SystemActionResult> {
  if (enabled && (!validHost(host) || !validPort(port))) {
    return {
      ok: false,
      message: `Invalid proxy address: ${host}:${port}`,
      status: await getSystemStatus(),
    };
  }
  const { service, error } = await primaryMacService();
  if (!service) {
    return {
      ok: false,
      message: error ?? 'Could not determine the primary network service.',
      status: await getSystemStatus(),
    };
  }
  const quoted = shellQuote(service);
  const commands = enabled
    ? [
        `${MAC_NETWORKSETUP} -setwebproxy ${quoted} ${shellQuote(host)} ${port}`,
        `${MAC_NETWORKSETUP} -setsecurewebproxy ${quoted} ${shellQuote(host)} ${port}`,
      ]
    : [
        `${MAC_NETWORKSETUP} -setwebproxystate ${quoted} off`,
        `${MAC_NETWORKSETUP} -setsecurewebproxystate ${quoted} off`,
      ];
  const result = await runMacAdmin(commands.join(' && '));
  if (!result.ok) {
    return {
      ok: false,
      message: detailOf(
        result,
        `Could not ${enabled ? 'enable' : 'disable'} the macOS system proxy`,
      ),
      status: await getSystemStatus(),
    };
  }
  return {
    ok: true,
    message: enabled
      ? `Enabled system proxy on ${service} (${host}:${port}).`
      : `Disabled system proxy on ${service}.`,
    status: await getSystemStatus(),
  };
}

async function macSetCaTrust(
  trusted: boolean,
  caPath: string,
): Promise<SystemActionResult> {
  if (!caPath || !fs.existsSync(caPath)) {
    return {
      ok: false,
      message: `CA certificate not found at ${caPath || '(empty path)'}`,
      status: await getSystemStatus(caPath),
    };
  }
  // User-domain trust in the login keychain is what browsers honour and does
  // not require an admin prompt (the admin domain needs root/interaction).
  const result = trusted
    ? await runCommand(
        MAC_SECURITY,
        [
          'add-trusted-cert',
          '-r',
          'trustRoot',
          '-k',
          loginKeychainPath(),
          caPath,
        ],
        PROMPT_TIMEOUT_MS,
      )
    : await runCommand(
        MAC_SECURITY,
        ['remove-trusted-cert', caPath],
        PROMPT_TIMEOUT_MS,
      );
  if (!result.ok) {
    return {
      ok: false,
      message: detailOf(
        result,
        `security exited ${result.code ?? 'with an error'} while updating trust`,
      ),
      status: await getSystemStatus(caPath),
    };
  }
  return {
    ok: true,
    message: trusted
      ? `Trusted the HTK CA certificate for the current user.`
      : `Removed HTK CA certificate trust for the current user.`,
    status: await getSystemStatus(caPath),
  };
}

// --------------------------------------------------------------------------
// Windows (current-user WinINet proxy + CurrentUser Root store)
// --------------------------------------------------------------------------

const WINDOWS_INTERNET_SETTINGS_KEY =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const WINDOWS_PROXY_SERVICE_LABEL = 'Windows (current user)';

function windowsExecutable(name: string): string {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return path.win32.join(root, 'System32', name);
}

function windowsProxyServerValue(host: string, port: number): string {
  const formattedHost =
    host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const endpoint = `${formattedHost}:${port}`;
  return `http=${endpoint};https=${endpoint}`;
}

function parseWindowsProxyRegistry(
  enableOutput: string,
  serverOutput: string,
): ProxyStatus {
  const enableMatch = /^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)\s*$/m.exec(
    enableOutput,
  );
  if (!enableMatch) return { enabled: false, host: '', port: 0 };
  const rawEnable = enableMatch[1];
  const enabled = rawEnable.toLowerCase().startsWith('0x')
    ? (Number.parseInt(rawEnable.slice(2), 16) || 0) !== 0
    : (Number.parseInt(rawEnable, 10) || 0) !== 0;
  if (!enabled) return { enabled: false, host: '', port: 0 };

  const serverMatch = /^\s*ProxyServer\s+REG_SZ(?:[ \t]+(.*))?$/m.exec(serverOutput);
  const rawServer = serverMatch?.[1]?.trim() ?? '';
  if (!rawServer) return { enabled: false, host: '', port: 0 };

  let chosen: string | undefined;
  for (const segment of rawServer.split(';')) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const equals = trimmed.indexOf('=');
    if (equals < 0) {
      chosen ??= trimmed;
      continue;
    }
    const protocol = trimmed.slice(0, equals).trim().toLowerCase();
    const endpoint = trimmed.slice(equals + 1).trim();
    if (protocol === 'http') {
      chosen = endpoint;
      break;
    }
    if (protocol === 'https') chosen ??= endpoint;
  }
  if (!chosen) return { enabled: false, host: '', port: 0 };

  let endpoint = chosen.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '');
  const slash = endpoint.indexOf('/');
  if (slash >= 0) endpoint = endpoint.slice(0, slash);
  const bracketed = /^\[([^\]]+)\]:(\d+)$/.exec(endpoint);
  let host: string;
  let port: number;
  if (bracketed) {
    host = bracketed[1];
    port = Number.parseInt(bracketed[2], 10) || 0;
  } else {
    const colon = endpoint.lastIndexOf(':');
    if (colon <= 0) return { enabled: false, host: '', port: 0 };
    host = endpoint.slice(0, colon);
    port = Number.parseInt(endpoint.slice(colon + 1), 10) || 0;
  }
  return { enabled: true, host, port };
}

function psQuote(value: string): string {
  return value.replace(/'/g, "''");
}

async function runPowerShell(script: string): Promise<CommandResult> {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return runCommand(
    windowsExecutable('WindowsPowerShell\\v1.0\\powershell.exe'),
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      encoded,
    ],
    PROMPT_TIMEOUT_MS,
  );
}

async function windowsProxyStatus(): Promise<{
  status: ProxyStatus;
  errors: string[];
}> {
  const reg = windowsExecutable('reg.exe');
  const errors: string[] = [];
  const enable = await runCommand(reg, [
    'query',
    WINDOWS_INTERNET_SETTINGS_KEY,
    '/v',
    'ProxyEnable',
  ]);
  const server = await runCommand(reg, [
    'query',
    WINDOWS_INTERNET_SETTINGS_KEY,
    '/v',
    'ProxyServer',
  ]);
  const status = parseWindowsProxyRegistry(enable.stdout, server.stdout);
  // Missing per-user proxy values are normal on a fresh profile; only surface
  // real command failures.
  const queryDetail = (result: CommandResult, fallback: string) => {
    const detail = detailOf(result, fallback);
    return /unable to find/i.test(detail) ? '' : detail;
  };
  if (!enable.ok) {
    const detail = queryDetail(enable, 'reg query ProxyEnable failed');
    if (detail) errors.push(detail);
  }
  if (!server.ok && status.enabled) {
    const detail = queryDetail(server, 'reg query ProxyServer failed');
    if (detail) errors.push(detail);
  }
  return { status, errors };
}

async function isWindowsCaTrusted(caPath: string): Promise<boolean> {
  if (!caPath || !fs.existsSync(caPath)) return false;
  const script = `
$ProgressPreference = 'SilentlyContinue'
try {
  $cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2('${psQuote(caPath)}')
  if (Test-Path -LiteralPath ('Cert:\\CurrentUser\\Root\\' + $cert.Thumbprint)) { exit 0 }
  exit 1
} catch { exit 2 }
`;
  const result = await runPowerShell(script);
  return result.ok;
}

async function windowsStatus(caPath: string): Promise<SystemStatus> {
  const { status, errors } = await windowsProxyStatus();
  const caTrusted = await isWindowsCaTrusted(caPath);
  const parts = [
    `${WINDOWS_PROXY_SERVICE_LABEL}: proxy ${
      status.enabled ? `enabled (${status.host}:${status.port})` : 'disabled'
    }`,
    `CA ${caTrusted ? 'trusted' : 'not trusted'}`,
  ];
  if (errors.length > 0) parts.push(errors.join('; '));
  return {
    platform: process.platform,
    proxyEnabled: status.enabled,
    proxyHost: status.host,
    proxyPort: status.port,
    proxyService: WINDOWS_PROXY_SERVICE_LABEL,
    caPath,
    caTrusted,
    detail: parts.join('; '),
  };
}

async function windowsRegAdd(
  name: string,
  type: string,
  value: string,
): Promise<CommandResult> {
  return runCommand(windowsExecutable('reg.exe'), [
    'add',
    WINDOWS_INTERNET_SETTINGS_KEY,
    '/v',
    name,
    '/t',
    type,
    '/d',
    value,
    '/f',
  ]);
}

async function refreshWinInet(): Promise<void> {
  // Best effort: the registry write is authoritative; this makes apps that
  // cache WinINet settings pick it up immediately.
  const script = `
$ProgressPreference = 'SilentlyContinue'
$sig = '[DllImport("wininet.dll", SetLastError=true)] public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);'
$t = Add-Type -MemberDefinition $sig -Name HtkWinInet -Namespace Htk -PassThru
[void]$t::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0)
[void]$t::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0)
`;
  try {
    await runPowerShell(script);
  } catch {
    // Registry values still apply on the next WinINet refresh.
  }
}

async function windowsSetProxy(
  enabled: boolean,
  host: string,
  port: number,
): Promise<SystemActionResult> {
  if (enabled && (!validHost(host) || !validPort(port))) {
    return {
      ok: false,
      message: `Invalid proxy address: ${host}:${port}`,
      status: await getSystemStatus(),
    };
  }
  const enableResult = await windowsRegAdd(
    'ProxyEnable',
    'REG_DWORD',
    enabled ? '1' : '0',
  );
  if (!enableResult.ok) {
    return {
      ok: false,
      message: detailOf(
        enableResult,
        `reg add ProxyEnable failed (exit ${enableResult.code ?? 'unknown'})`,
      ),
      status: await getSystemStatus(),
    };
  }
  if (enabled) {
    const serverResult = await windowsRegAdd(
      'ProxyServer',
      'REG_SZ',
      windowsProxyServerValue(host, port),
    );
    if (!serverResult.ok) {
      return {
        ok: false,
        message: detailOf(
          serverResult,
          `reg add ProxyServer failed (exit ${serverResult.code ?? 'unknown'})`,
        ),
        status: await getSystemStatus(),
      };
    }
  }
  await refreshWinInet();
  return {
    ok: true,
    message: enabled
      ? `Enabled the current-user Windows proxy (${host}:${port}).`
      : 'Disabled the current-user Windows proxy.',
    status: await getSystemStatus(),
  };
}

async function windowsCertificateThumbprint(
  caPath: string,
): Promise<string | null> {
  const script = `
$ProgressPreference = 'SilentlyContinue'
try {
  $cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2('${psQuote(caPath)}')
  Write-Output $cert.Thumbprint
} catch { exit 2 }
`;
  const result = await runPowerShell(script);
  if (!result.ok) return null;
  for (const line of result.stdout.split(/\r?\n/)) {
    const value = line.trim();
    if (/^[0-9A-Fa-f]{40,64}$/.test(value)) return value;
  }
  return null;
}

async function windowsSetCaTrust(
  trusted: boolean,
  caPath: string,
): Promise<SystemActionResult> {
  if (!caPath || !fs.existsSync(caPath)) {
    return {
      ok: false,
      message: `CA certificate not found at ${caPath || '(empty path)'}`,
      status: await getSystemStatus(caPath),
    };
  }
  const certutil = windowsExecutable('certutil.exe');
  if (trusted) {
    // Adding to CurrentUser\Root shows the normal Windows Security Warning;
    // confirming it is the explicit trust decision.
    const result = await runCommand(
      certutil,
      ['-user', '-addstore', 'Root', caPath],
      PROMPT_TIMEOUT_MS,
    );
    if (!result.ok) {
      return {
        ok: false,
        message: detailOf(
          result,
          `certutil exited ${result.code ?? 'unknown'} while trusting the CA`,
        ),
        status: await getSystemStatus(caPath),
      };
    }
  } else {
    const thumbprint = await windowsCertificateThumbprint(caPath);
    if (!thumbprint) {
      return {
        ok: false,
        message: `Could not read the certificate thumbprint from ${caPath}`,
        status: await getSystemStatus(caPath),
      };
    }
    const result = await runCommand(certutil, [
      '-user',
      '-delstore',
      'Root',
      thumbprint,
    ]);
    if (!result.ok) {
      return {
        ok: false,
        message: detailOf(
          result,
          `certutil exited ${result.code ?? 'unknown'} while removing CA trust`,
        ),
        status: await getSystemStatus(caPath),
      };
    }
  }
  return {
    ok: true,
    message: trusted
      ? 'Trusted the HTK CA certificate for the current user.'
      : 'Removed HTK CA certificate trust for the current user.',
    status: await getSystemStatus(caPath),
  };
}

// --------------------------------------------------------------------------
// Public API
// --------------------------------------------------------------------------

function defaultCaPath(): string {
  return path.join(dataDirectory(), 'ca', 'ca.pem');
}

function unsupportedStatus(caPath: string): SystemStatus {
  return {
    platform: process.platform,
    proxyEnabled: false,
    proxyHost: '',
    proxyPort: 0,
    proxyService: '',
    caPath,
    caTrusted: false,
    detail: `System proxy and CA trust integration is not supported on ${process.platform}.`,
  };
}

export async function getSystemStatus(caPath?: string): Promise<SystemStatus> {
  const resolvedCaPath =
    typeof caPath === 'string' && caPath.trim()
      ? caPath.trim()
      : defaultCaPath();
  try {
    if (process.platform === 'darwin') return await macStatus(resolvedCaPath);
    if (process.platform === 'win32') return await windowsStatus(resolvedCaPath);
    return unsupportedStatus(resolvedCaPath);
  } catch (error) {
    return {
      platform: process.platform,
      proxyEnabled: false,
      proxyHost: '',
      proxyPort: 0,
      proxyService: '',
      caPath: resolvedCaPath,
      caTrusted: false,
      detail: `Could not read system status: ${describeError(error)}`,
    };
  }
}

export async function setSystemProxy(
  enabled: boolean,
  host: string,
  port: number,
): Promise<SystemActionResult> {
  try {
    if (process.platform === 'darwin') {
      return await macSetProxy(enabled, String(host ?? '').trim(), Number(port));
    }
    if (process.platform === 'win32') {
      return await windowsSetProxy(
        enabled,
        String(host ?? '').trim(),
        Number(port),
      );
    }
    return {
      ok: false,
      message: `System proxy changes are not supported on ${process.platform}.`,
      status: await getSystemStatus(),
    };
  } catch (error) {
    return {
      ok: false,
      message: `Could not update the system proxy: ${describeError(error)}`,
      status: await getSystemStatus(),
    };
  }
}

export async function setSystemCaTrust(
  trusted: boolean,
  caPath: string,
): Promise<SystemActionResult> {
  const resolvedPath = String(caPath ?? '').trim();
  try {
    if (process.platform === 'darwin') {
      return await macSetCaTrust(Boolean(trusted), resolvedPath);
    }
    if (process.platform === 'win32') {
      return await windowsSetCaTrust(Boolean(trusted), resolvedPath);
    }
    return {
      ok: false,
      message: `CA trust changes are not supported on ${process.platform}.`,
      status: await getSystemStatus(resolvedPath),
    };
  } catch (error) {
    return {
      ok: false,
      message: `Could not update CA trust: ${describeError(error)}`,
      status: await getSystemStatus(resolvedPath),
    };
  }
}
