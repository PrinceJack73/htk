/**
 * Safe `require()` runtime for API scripts.
 *
 * Local Requestly custom packages are inlined/rewritten by the importer and
 * receive this require as their fallback for built-in shims and compatibility
 * packages. Imported or hand-written scripts can require the same safe modules
 * in both the browser Web Worker and the Node worker_threads fallback.
 *
 * Arbitrary Node modules, filesystem/process/network APIs and arbitrary npm
 * packages are never loaded.
 */
import { BUILTIN_SHIM_FACTORIES } from './script-builtins';
import { PACKAGE_SHIM_FACTORIES } from './script-package-shims';
import type {
  ScriptCommonJsModule,
  ScriptRequireContext,
  ScriptRequireFunction,
  ScriptShimFactory,
} from './script-shim-types';

export const SAFE_BUILTIN_MODULES = [
  'assert',
  'atob',
  'buffer',
  'btoa',
  'crypto',
  'events',
  'path',
  'querystring',
  'url',
  'util',
] as const;

export const SAFE_PACKAGE_MODULES = [
  'lodash',
  'lodash.get',
  'lodash.set',
  'lodash.has',
  'lodash.unset',
  'lodash.merge',
  'lodash.clonedeep',
  'lodash.isequal',
  'crypto-js',
  'uuid',
  'moment',
  'dayjs',
  'axios',
  'qs',
  'query-string',
] as const;

export const BLOCKED_BUILTIN_MODULES = new Set([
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
  'stream',
  'stream/consumers',
  'stream/promises',
  'stream/web',
  'string_decoder',
  'test',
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
]);

export type RequiredModuleKind = 'builtin' | 'package' | 'blocked' | 'unavailable';

export interface RequiredModuleInfo {
  rawId: string;
  normalized: string;
  kind: RequiredModuleKind;
  /** Exact key in the builtin/package shim registry when supported. */
  key: string | null;
  nodePrefixed: boolean;
  reason: string;
  hint?: string;
}

function normalizeSpecifier(rawId: string): { normalized: string; nodePrefixed: boolean } {
  let text = rawId.trim();
  const nodePrefixed = text.startsWith('node:');
  if (nodePrefixed) text = text.slice('node:'.length);
  while (text.startsWith('./')) text = text.slice(2);
  text = text.replace(/\\/g, '/');
  return { normalized: text, nodePrefixed };
}

function candidateKeys(normalized: string): string[] {
  const keys = [normalized];
  if (normalized.endsWith('.js')) keys.push(normalized.slice(0, -3));
  if (normalized.endsWith('/index.js')) keys.push(normalized.slice(0, -'/index.js'.length));
  return keys;
}

const BLOCKED_HINTS: Record<string, string> = {
  fs: 'Use script variables or the request/response facades instead of filesystem access.',
  'fs/promises': 'Use script variables or the request/response facades instead of filesystem access.',
  child_process: 'Scripts run in a browser-like sandbox and cannot spawn host processes.',
  process: 'Scripts run in a browser-like sandbox without host process access.',
  os: 'Scripts run in a browser-like sandbox without host operating-system access.',
  http: 'Use fetch() or rq.sendRequest(), or require("axios"), instead of raw sockets/servers.',
  https: 'Use fetch() or rq.sendRequest(), or require("axios"), instead of raw sockets/servers.',
  http2: 'Use fetch() or rq.sendRequest() instead of raw network sockets.',
  net: 'Use fetch() or rq.sendRequest() instead of raw network sockets.',
  tls: 'Use fetch() or rq.sendRequest() instead of raw network sockets.',
  dgram: 'Scripts cannot open network sockets.',
  worker_threads: 'Scripts cannot create host worker threads.',
  vm: 'Scripts cannot create nested host VMs.',
  module: 'Scripts cannot load host Node modules.',
};

export function classifyRequiredModule(rawId: string): RequiredModuleInfo {
  const raw = String(rawId ?? '');
  const { normalized, nodePrefixed } = normalizeSpecifier(raw);
  for (const candidate of candidateKeys(normalized)) {
    if ((SAFE_BUILTIN_MODULES as readonly string[]).includes(candidate)) {
      return {
        rawId: raw,
        normalized: candidate,
        kind: 'builtin',
        key: candidate,
        nodePrefixed,
        reason: 'safe built-in shim',
      };
    }
    if (Object.prototype.hasOwnProperty.call(PACKAGE_SHIM_FACTORIES, candidate)) {
      return {
        rawId: raw,
        normalized: candidate,
        kind: 'package',
        key: candidate,
        nodePrefixed,
        reason: 'compatibility shim',
      };
    }
  }
  if (nodePrefixed || BLOCKED_BUILTIN_MODULES.has(normalized) || BLOCKED_BUILTIN_MODULES.has(normalized.split('/')[0])) {
    const base = BLOCKED_BUILTIN_MODULES.has(normalized) ? normalized : normalized.split('/')[0];
    return {
      rawId: raw,
      normalized,
      kind: 'blocked',
      key: null,
      nodePrefixed,
      reason: `${normalized} is blocked in the API script sandbox`,
      ...(BLOCKED_HINTS[base] ? { hint: BLOCKED_HINTS[base] } : {}),
    };
  }
  const knownPackageFamily = (SAFE_PACKAGE_MODULES as readonly string[]).find(
    (name) => normalized === name || normalized.startsWith(`${name}/`),
  );
  return {
    rawId: raw,
    normalized,
    kind: 'unavailable',
    key: null,
    nodePrefixed,
    reason: knownPackageFamily
      ? `the ${knownPackageFamily} compatibility shim does not cover "${normalized}"`
      : 'arbitrary Node/npm modules are not loaded into API scripts',
    hint: knownPackageFamily
      ? `Supported entries for ${knownPackageFamily} are listed in the API script sandbox documentation.`
      : `Supported built-ins: ${SAFE_BUILTIN_MODULES.join(', ')}. Compatibility packages: ${SAFE_PACKAGE_MODULES.join(', ')}.`,
  };
}

export function blockedModuleMessage(info: RequiredModuleInfo): string {
  const hint = info.hint ? ` ${info.hint}` : '';
  return `Cannot require "${info.rawId}": ${info.reason}.${hint}`;
}

export function unavailableModuleMessage(info: RequiredModuleInfo): string {
  const hint = info.hint ? ` ${info.hint}` : '';
  return `Cannot find module "${info.rawId}": ${info.reason}.${hint}`;
}

export function supportedRequireSummary(): string {
  return `built-ins (${SAFE_BUILTIN_MODULES.join(', ')}) and compatibility shims (${SAFE_PACKAGE_MODULES.join(', ')})`;
}

function factories(): Record<string, ScriptShimFactory> {
  return { ...BUILTIN_SHIM_FACTORIES, ...PACKAGE_SHIM_FACTORIES };
}

const FACTORIES = factories();

export function createScriptRequire(context: ScriptRequireContext): ScriptRequireFunction {
  const cache = new Map<string, ScriptCommonJsModule>();
  const publicCache: Record<string, ScriptCommonJsModule> = {};

  const load = (rawId: string): unknown => {
    const info = classifyRequiredModule(rawId);
    if (info.kind === 'blocked') throw new Error(blockedModuleMessage(info));
    if (info.kind === 'unavailable' || !info.key) throw new Error(unavailableModuleMessage(info));
    const key = info.key;
    const cached = cache.get(key);
    if (cached) return cached.exports;
    const factory = FACTORIES[key];
    if (!factory) throw new Error(unavailableModuleMessage(info));
    const module: ScriptCommonJsModule = { id: key, exports: {} };
    cache.set(key, module);
    publicCache[key] = module;
    try {
      const exportsObject =
        module.exports && typeof module.exports === 'object'
          ? (module.exports as Record<string, unknown>)
          : {};
      factory(module, exportsObject, requireFunction, context);
    } catch (error) {
      cache.delete(key);
      delete publicCache[key];
      throw error;
    }
    module.loaded = true;
    return module.exports;
  };

  const requireFunction = ((rawId: string) => load(rawId)) as ScriptRequireFunction;
  requireFunction.resolve = (rawId: string) => {
    const info = classifyRequiredModule(rawId);
    if (info.kind === 'blocked') throw new Error(blockedModuleMessage(info));
    if (info.kind === 'unavailable' || !info.key) throw new Error(unavailableModuleMessage(info));
    return info.key;
  };
  requireFunction.cache = publicCache;
  return requireFunction;
}
