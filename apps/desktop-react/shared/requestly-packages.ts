/**
 * Shared contract/helpers for Requestly npm package support.
 *
 * This module is intentionally free of Node/Electron/browser imports so it can
 * be used from the Electron main process, the renderer importer and the API
 * script workers.
 */

export const REQUESTLY_SAFE_BUILTIN_MODULES = [
  'assert',
  'atob',
  'buffer',
  'btoa',
  'crypto',
  'events',
  'path',
  'querystring',
  'stream',
  'string_decoder',
  'url',
  'util',
] as const;

export const REQUESTLY_BLOCKED_BUILTIN_MODULES = [
  'async_hooks',
  'child_process',
  'cluster',
  'constants',
  'diagnostics_channel',
  'dgram',
  'dns',
  'dns/promises',
  'fs',
  'fs/promises',
  'http',
  'http2',
  'https',
  'inspector',
  'module',
  'net',
  'os',
  'perf_hooks',
  'process',
  'readline',
  'readline/promises',
  'repl',
  'sqlite',
  'timers',
  'timers/promises',
  'tls',
  'trace_events',
  'tty',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib',
] as const;

export const REQUESTLY_SHIM_PACKAGE_MODULES = [
  'lodash',
  'lodash.get',
  'lodash.set',
  'lodash.has',
  'lodash.unset',
  'lodash.merge',
  'lodash.clonedeep',
  'lodash.isequal',
  'lodash.mergewith',
  'crypto-js',
  'crypto-js/sha256',
  'crypto-js/sha512',
  'crypto-js/sha1',
  'crypto-js/md5',
  'crypto-js/hmac-sha256',
  'crypto-js/hmac-sha512',
  'crypto-js/hmac-sha1',
  'crypto-js/hmac-md5',
  'crypto-js/enc-hex',
  'crypto-js/enc-base64',
  'crypto-js/enc-base64url',
  'crypto-js/enc-utf8',
  'crypto-js/enc-latin1',
  'uuid',
  'uuid/v1',
  'uuid/v3',
  'uuid/v4',
  'uuid/v5',
  'dayjs',
  'dayjs/plugin/utc',
  'moment',
  'axios',
  'qs',
  'query-string',
] as const;

const SAFE_BUILTINS = new Set<string>(REQUESTLY_SAFE_BUILTIN_MODULES);
const BLOCKED_BUILTINS = new Set<string>(REQUESTLY_BLOCKED_BUILTIN_MODULES);
const SHIM_PACKAGES = new Set<string>(REQUESTLY_SHIM_PACKAGE_MODULES);

export function stripNodePrefix(specifier: string): { normalized: string; nodePrefixed: boolean } {
  const raw = String(specifier ?? '').trim();
  if (raw.startsWith('node:')) return { normalized: raw.slice('node:'.length), nodePrefixed: true };
  return { normalized: raw, nodePrefixed: false };
}

export function isRequestlySafeBuiltin(specifier: string): boolean {
  return SAFE_BUILTINS.has(stripNodePrefix(specifier).normalized);
}

export function isRequestlyBlockedBuiltin(specifier: string): boolean {
  const { normalized } = stripNodePrefix(specifier);
  if (normalized.startsWith('node:')) return true;
  if (BLOCKED_BUILTINS.has(normalized)) return true;
  const base = normalized.split('/')[0] ?? '';
  return BLOCKED_BUILTINS.has(base) && normalized.includes('/');
}

export function isRequestlyBuiltin(specifier: string): boolean {
  return isRequestlySafeBuiltin(specifier) || isRequestlyBlockedBuiltin(specifier);
}

export function requestlyBuiltinBase(specifier: string): string {
  const { normalized } = stripNodePrefix(specifier);
  if (BLOCKED_BUILTINS.has(normalized)) return normalized;
  const base = normalized.split('/')[0] ?? normalized;
  return BLOCKED_BUILTINS.has(base) ? base : normalized;
}

export function isRequestlyShimModule(specifier: string): boolean {
  const raw = String(specifier ?? '').trim();
  if (SHIM_PACKAGES.has(raw)) return true;
  const keys = [raw];
  if (raw.endsWith('.js')) keys.push(raw.slice(0, -3));
  if (raw.endsWith('/index.js')) keys.push(raw.slice(0, -'/index.js'.length));
  return keys.some((key) => SHIM_PACKAGES.has(key));
}

export function isRequestlyRelativeSpecifier(specifier: string): boolean {
  const raw = String(specifier ?? '').trim();
  return (
    raw === '.' ||
    raw === '..' ||
    raw.startsWith('./') ||
    raw.startsWith('../') ||
    raw.startsWith('/')
  );
}

const REQUESTLY_REQUIRE_CALL =
  /(^|[^A-Za-z0-9_$.])require\s*\(\s*(?:(['"])([^'"\\\r\n]+)\2|`([^`$\\\r\n]*)`)\s*\)/g;

/** Extract literal require("...") specifiers from CommonJS source. */
export function extractRequestlyRequireSpecifiers(source: string): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  REQUESTLY_REQUIRE_CALL.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = REQUESTLY_REQUIRE_CALL.exec(String(source ?? ''))) !== null) {
    const specifier = (match[3] ?? match[4] ?? '').trim();
    if (!specifier || seen.has(specifier)) continue;
    seen.add(specifier);
    result.push(specifier);
  }
  return result;
}

/** Recursively collect literal require() specifiers from all strings in a parsed JSON value. */
export function collectStringRequireSpecifiers(value: unknown, limit = 200): string[] {
  const seen = new Set<string>();
  let visitedStrings = 0;
  const walk = (entry: unknown) => {
    if (seen.size >= limit || visitedStrings > 20_000) return;
    if (typeof entry === 'string') {
      visitedStrings++;
      if (!entry.includes('require')) return;
      for (const specifier of extractRequestlyRequireSpecifiers(entry)) {
        if (seen.size >= limit) break;
        seen.add(specifier);
      }
      return;
    }
    if (Array.isArray(entry)) {
      for (const item of entry) walk(item);
      return;
    }
    if (entry && typeof entry === 'object') {
      for (const item of Object.values(entry as Record<string, unknown>)) walk(item);
    }
  };
  walk(value);
  return [...seen];
}

export function normalizeRequestlyCustomPackageId(raw: string): string {
  const segments: string[] = [];
  for (const segment of String(raw ?? '').trim().replace(/\\/g, '/').split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join('/').replace(/\.(?:c|m)?js$/i, '');
}

/** Extract npm package specifiers needed by scripts/custom packages in a Requestly document. */
export function collectRequestlyPackageSpecifiersFromDocument(
  documentText: string,
  limit = REQUESTLY_PACKAGE_LIMITS.maxSpecifiers,
): string[] {
  let decoded: unknown;
  try {
    decoded = JSON.parse(documentText.replace(/^\uFEFF/, ''));
  } catch {
    return [];
  }
  if (!decoded || typeof decoded !== 'object') return [];
  const root = decoded as Record<string, unknown>;
  const localPackages = new Set<string>();
  const rawPackages = root['packages'];
  if (Array.isArray(rawPackages)) {
    for (const entry of rawPackages) {
      if (!entry || typeof entry !== 'object') continue;
      const map = entry as Record<string, unknown>;
      const metadata =
        map['metadata'] && typeof map['metadata'] === 'object'
          ? (map['metadata'] as Record<string, unknown>)
          : {};
      const name = String(map['name'] ?? map['packageName'] ?? metadata['name'] ?? '').trim();
      if (name) localPackages.add(normalizeRequestlyCustomPackageId(name));
    }
  } else if (rawPackages && typeof rawPackages === 'object') {
    for (const [key, entry] of Object.entries(rawPackages as Record<string, unknown>)) {
      let name = key;
      if (entry && typeof entry === 'object') {
        const map = entry as Record<string, unknown>;
        const metadata =
          map['metadata'] && typeof map['metadata'] === 'object'
            ? (map['metadata'] as Record<string, unknown>)
            : {};
        name = String(map['name'] ?? map['packageName'] ?? metadata['name'] ?? key).trim();
      }
      if (name) localPackages.add(normalizeRequestlyCustomPackageId(name));
    }
  }
  const result: string[] = [];
  for (const specifier of collectStringRequireSpecifiers(root, Math.max(limit * 4, 200))) {
    if (result.length >= limit) break;
    if (!specifier || isRequestlyRelativeSpecifier(specifier)) continue;
    if (isRequestlyBuiltin(specifier)) continue;
    if (localPackages.has(normalizeRequestlyCustomPackageId(specifier))) continue;
    result.push(specifier);
  }
  return result;
}

const PACKAGE_NAME_PART = /^[A-Za-z0-9][A-Za-z0-9._~-]*$/;
const PACKAGE_VERSION_PART = /^[A-Za-z0-9][A-Za-z0-9._~^<>=|*+-]*$/;

export function validateRequestlyPackageName(name: string): string | null {
  const raw = String(name ?? '').trim();
  if (!raw) return 'Package name is required.';
  if (raw.length > 214) return 'Package name is too long.';
  if (raw.includes('..') || raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw)) {
    return 'Package name contains invalid characters.';
  }
  const withoutScope = raw.startsWith('@') ? raw.slice(1) : raw;
  if (withoutScope.includes('@')) return 'Package name must not contain a version.';
  const slashCount = (raw.match(/\//g) ?? []).length;
  if (raw.startsWith('@')) {
    if (slashCount !== 1) return 'Scoped package names must use the form @scope/name.';
    const [scope, packageName] = raw.slice(1).split('/');
    if (!PACKAGE_NAME_PART.test(scope ?? '') || !PACKAGE_NAME_PART.test(packageName ?? '')) {
      return 'Scoped package names must use the form @scope/name.';
    }
    return null;
  }
  if (slashCount !== 0 || !PACKAGE_NAME_PART.test(raw)) {
    return 'Package names may only contain letters, digits, ".", "_", "~" and "-" (plus an optional @scope/ prefix).';
  }
  return null;
}

export function validateRequestlyPackageSpecifier(specifier: string): string | null {
  const raw = String(specifier ?? '').trim();
  if (!raw) return 'Package specifier is required.';
  if (raw.length > 214) return 'Package specifier is too long.';
  if (raw.startsWith('-') || /[\s\u0000-\u001f\u007f]/.test(raw)) {
    return 'Package specifier contains invalid characters or whitespace.';
  }
  const versionIndex = raw.startsWith('@') ? raw.indexOf('@', 1) : raw.indexOf('@');
  const name = versionIndex >= 0 ? raw.slice(0, versionIndex) : raw;
  const version = versionIndex >= 0 ? raw.slice(versionIndex + 1) : '';
  const nameProblem = validateRequestlyPackageName(name);
  if (nameProblem) return nameProblem;
  if (versionIndex >= 0) {
    if (!version || !PACKAGE_VERSION_PART.test(version) || version.includes('..')) {
      return 'Package versions/ranges may only use letters, digits, ".", "_", "~", "^", "<", ">", "=", "|", "*", "+" and "-".';
    }
  }
  return null;
}

export type RequestlyModuleFormat = 'commonjs' | 'json';

export interface RequestlyBundledModule {
  /** Stable virtual module id (contains no host paths). */
  id: string;
  /** Virtual filename visible to the sandbox as __filename. */
  filename: string;
  /** Virtual dirname visible to the sandbox as __dirname. */
  dirname: string;
  source: string;
  format: RequestlyModuleFormat;
}

export interface RequestlyBundledPackage {
  name: string;
  version: string;
  moduleCount: number;
  sizeBytes: number;
}

export interface RequestlyModuleBundle {
  version: 1;
  modules: Record<string, RequestlyBundledModule>;
  /** Top-level require() specifier -> bundled module id. */
  entries: Record<string, string>;
  /** Per-module resolved dependency specifiers -> bundled module id. */
  requires: Record<string, Record<string, string>>;
  /** Per-module dependency failures, surfaced at runtime with context. */
  failures: Record<string, Record<string, string>>;
  /** Top-level specifier -> resolution/bundling error. */
  errors: Record<string, string>;
  packages: RequestlyBundledPackage[];
}

export type RequestlyPackageStatus = 'bundled' | 'shim' | 'blocked' | 'missing' | 'error';

export interface RequestlyResolvedPackage {
  specifier: string;
  status: RequestlyPackageStatus;
  packageName?: string;
  version?: string;
  reason?: string;
}

export interface RequestlyPackageResolution {
  bundle: RequestlyModuleBundle;
  resolved: RequestlyResolvedPackage[];
  warnings: string[];
  errors: string[];
}

export interface InstalledRequestlyPackage {
  name: string;
  version: string;
  description?: string;
}

export interface RequestlyPackagesState {
  directory: string;
  extraDirectories: string[];
  installed: InstalledRequestlyPackage[];
  npmAvailable: boolean;
  error?: string;
}

export interface RequestlyPackageInstallResult {
  ok: boolean;
  state: RequestlyPackagesState;
  output: string;
  error?: string;
}

export const REQUESTLY_PACKAGE_LIMITS = {
  maxModules: 800,
  maxModuleSourceChars: 512 * 1024,
  maxTotalSourceChars: 8 * 1024 * 1024,
  maxDepth: 64,
  maxSpecifiers: 100,
  maxInstallSpecifiers: 20,
  maxExtraDirectories: 10,
} as const;

export function createEmptyRequestlyModuleBundle(): RequestlyModuleBundle {
  return {
    version: 1,
    modules: {},
    entries: {},
    requires: {},
    failures: {},
    errors: {},
    packages: [],
  };
}
