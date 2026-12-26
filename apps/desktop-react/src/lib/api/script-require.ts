/**
 * Safe `require()` runtime for API scripts.
 *
 * Local Requestly custom packages are inlined/rewritten by the importer and
 * receive this require as their fallback for built-in shims and compatibility
 * packages. Imported or hand-written scripts can require the same safe modules
 * in both the browser Web Worker and the Node worker_threads fallback.
 *
 * Arbitrary npm packages are resolved/bundled in the Electron main process
 * from an explicitly managed node_modules directory into a virtual module map.
 * These modules execute inside the worker sandbox with no host fs/process/
 * network access; safe Node built-ins resolve to the pure-JS shims below and
 * dangerous built-ins are blocked with clear errors.
 */
import {
  REQUESTLY_BLOCKED_BUILTIN_MODULES,
  REQUESTLY_SAFE_BUILTIN_MODULES,
  isRequestlyBlockedBuiltin,
  isRequestlyRelativeSpecifier,
  type RequestlyModuleBundle,
} from '@shared/requestly-packages';
import { BUILTIN_SHIM_FACTORIES } from './script-builtins';
import { PACKAGE_SHIM_FACTORIES } from './script-package-shims';
import type {
  ScriptBundledModuleFactory,
  ScriptCommonJsModule,
  ScriptRequireContext,
  ScriptRequireFunction,
  ScriptShimFactory,
} from './script-shim-types';

export const SAFE_BUILTIN_MODULES = REQUESTLY_SAFE_BUILTIN_MODULES;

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

export const BLOCKED_BUILTIN_MODULES = new Set<string>(REQUESTLY_BLOCKED_BUILTIN_MODULES);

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
  if (isRequestlyBlockedBuiltin(raw)) {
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
      : `Install npm packages in Settings → Requestly packages to bundle them for require("${raw}"). Supported built-ins: ${SAFE_BUILTIN_MODULES.join(', ')}. Compatibility packages: ${SAFE_PACKAGE_MODULES.join(', ')}.`,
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
  return `built-ins (${SAFE_BUILTIN_MODULES.join(', ')}), compatibility shims (${SAFE_PACKAGE_MODULES.join(', ')}) and installed Requestly npm packages`;
}

function factories(): Record<string, ScriptShimFactory> {
  return { ...BUILTIN_SHIM_FACTORIES, ...PACKAGE_SHIM_FACTORIES };
}

const FACTORIES = factories();

const DANGEROUS_MODULE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

export interface CreateScriptRequireOptions {
  /** Bundled npm/Requestly module map resolved by the Electron main process. */
  moduleBundle?: RequestlyModuleBundle;
}

interface BundledRuntime {
  bundle: RequestlyModuleBundle | null;
  factories: Map<string, ScriptBundledModuleFactory>;
  registered: boolean;
  filenameToId: Map<string, string>;
}

function normalizeVirtualPath(path: string): string {
  const parts: string[] = [];
  for (const segment of path.replace(/\\/g, '/').split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return `/${parts.join('/')}`;
}

function virtualResolve(
  runtime: BundledRuntime,
  parentFilename: string,
  rawId: string,
): string | null {
  const bundle = runtime.bundle;
  if (!bundle) return null;
  const baseDir = parentFilename.slice(0, parentFilename.lastIndexOf('/')) || '/';
  const target = normalizeVirtualPath(
    rawId.startsWith('/') ? rawId : `${baseDir}/${rawId}`,
  );
  if (runtime.filenameToId.size === 0) {
    for (const [id, meta] of Object.entries(bundle.modules)) {
      runtime.filenameToId.set(meta.filename, id);
    }
  }
  const candidates = [
    target,
    `${target}.js`,
    `${target}.cjs`,
    `${target}.json`,
    `${target}/index.js`,
    `${target}/index.cjs`,
    `${target}/index.json`,
  ];
  for (const candidate of candidates) {
    const id = runtime.filenameToId.get(candidate);
    if (id) return id;
  }
  return null;
}

export function createScriptRequire(
  context: ScriptRequireContext,
  options: CreateScriptRequireOptions = {},
): ScriptRequireFunction {
  const cache = new Map<string, ScriptCommonJsModule>();
  const publicCache = Object.create(null) as Record<string, ScriptCommonJsModule>;
  const bundle = options.moduleBundle ?? null;
  const runtime: BundledRuntime = {
    bundle,
    factories: new Map(),
    registered: false,
    filenameToId: new Map(),
  };

  const moduleLabel = (moduleId: string): string => {
    const meta = bundle?.modules[moduleId];
    return meta?.filename ?? moduleId;
  };

  const loadBundledModule = (moduleId: string): unknown => {
    const meta = bundle?.modules[moduleId];
    if (!meta) {
      throw new Error(`Cannot load bundled module "${moduleId}": it is not part of the Requestly package bundle.`);
    }
    const cached = cache.get(moduleId);
    if (cached) return cached.exports;
    const module: ScriptCommonJsModule = { id: meta.filename, exports: {} };
    cache.set(moduleId, module);
    publicCache[meta.filename] = module;
    try {
      if (meta.format === 'json') {
        module.exports = JSON.parse(meta.source);
      } else {
        const factory = runtime.factories.get(moduleId);
        if (!factory) {
          throw new Error(
            `Bundled Requestly package module "${meta.filename}" was not initialized in the sandbox.`,
          );
        }
        const localRequire = createRequireForParent(moduleId);
        factory.call(
          module.exports,
          module,
          module.exports as Record<string, unknown>,
          localRequire,
          meta.filename,
          meta.dirname,
        );
      }
    } catch (error) {
      cache.delete(moduleId);
      delete publicCache[meta.filename];
      throw error;
    }
    module.loaded = true;
    return module.exports;
  };

  const load = (rawId: string, parentModuleId?: string): unknown => {
    const raw = String(rawId ?? '');
    if (!raw.trim()) throw new Error('Cannot require an empty module name.');
    if (DANGEROUS_MODULE_KEYS.has(raw.trim())) {
      throw new Error(`Cannot require "${raw}": invalid module name.`);
    }

    if (parentModuleId) {
      const parentMeta = bundle?.modules[parentModuleId];
      const mapped = bundle?.requires?.[parentModuleId]?.[raw];
      if (mapped && hasOwn(bundle!.modules, mapped)) {
        return loadBundledModule(mapped);
      }
      const failure = bundle?.failures?.[parentModuleId]?.[raw];
      if (failure) {
        throw new Error(
          `Cannot require "${raw}" from bundled module "${parentMeta?.filename ?? parentModuleId}": ${failure}`,
        );
      }
      if (bundle && isRequestlyRelativeSpecifier(raw)) {
        const resolvedId = virtualResolve(runtime, parentMeta?.filename ?? '/', raw);
        if (resolvedId) return loadBundledModule(resolvedId);
        throw new Error(
          `Cannot find module "${raw}" from bundled module "${parentMeta?.filename ?? parentModuleId}": only statically required files are bundled for Requestly scripts.`,
        );
      }
      // Bare specifiers inside packages fall through to the top-level bundle
      // (hoisted dependencies), built-in shims and blocked-builtin errors.
    }

    if (bundle && hasOwn(bundle.entries, raw)) {
      const entryId = bundle.entries[raw];
      if (entryId && hasOwn(bundle.modules, entryId)) {
        return loadBundledModule(entryId);
      }
    }
    if (bundle && hasOwn(bundle.errors, raw)) {
      throw new Error(`Cannot require "${raw}": ${bundle.errors[raw]}`);
    }

    const info = classifyRequiredModule(raw);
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

  const createRequireForParent = (parentModuleId: string): ScriptRequireFunction => {
    const parentRequire = ((rawId: string) => load(rawId, parentModuleId)) as ScriptRequireFunction;
    parentRequire.resolve = (rawId: string) => {
      const raw = String(rawId ?? '');
      const mapped = bundle?.requires?.[parentModuleId]?.[raw];
      if (mapped && bundle && hasOwn(bundle.modules, mapped)) {
        const meta = bundle.modules[mapped];
        if (meta) return meta.filename;
      }
      const failure = bundle?.failures?.[parentModuleId]?.[raw];
      if (failure) throw new Error(`Cannot resolve "${raw}": ${failure}`);
      if (bundle && isRequestlyRelativeSpecifier(raw)) {
        const resolvedId = virtualResolve(
          runtime,
          bundle.modules[parentModuleId]?.filename ?? '/',
          raw,
        );
        const meta = resolvedId && bundle.modules[resolvedId];
        if (meta) return meta.filename;
        throw new Error(
          `Cannot resolve module "${raw}" from bundled module "${moduleLabel(parentModuleId)}".`,
        );
      }
      if (bundle && hasOwn(bundle.entries, raw)) {
        const entryMeta = bundle.modules[bundle.entries[raw]!];
        if (entryMeta) return entryMeta.filename;
      }
      if (bundle && hasOwn(bundle.errors, raw)) {
        throw new Error(`Cannot resolve "${raw}": ${bundle.errors[raw]}`);
      }
      const info = classifyRequiredModule(raw);
      if (info.kind === 'blocked') throw new Error(blockedModuleMessage(info));
      if (info.kind === 'unavailable' || !info.key) throw new Error(unavailableModuleMessage(info));
      return info.key;
    };
    parentRequire.cache = publicCache;
    parentRequire.__htkRegisterBundledFactories = registerBundledFactories;
    return parentRequire;
  };

  const registerBundledFactories = (
    factoriesInput: Record<string, ScriptBundledModuleFactory>,
  ): void => {
    if (runtime.registered) {
      throw new Error('Bundled Requestly package factories were already registered.');
    }
    runtime.registered = true;
    if (!factoriesInput || typeof factoriesInput !== 'object') return;
    for (const [id, factory] of Object.entries(factoriesInput)) {
      if (typeof factory !== 'function') continue;
      if (bundle && !hasOwn(bundle.modules, id)) continue;
      runtime.factories.set(id, factory);
    }
  };

  const requireFunction = ((rawId: string) => load(rawId)) as ScriptRequireFunction;
  requireFunction.resolve = (rawId: string) => {
    const raw = String(rawId ?? '');
    if (bundle && hasOwn(bundle.entries, raw)) {
      const meta = bundle.modules[bundle.entries[raw]!];
      if (meta) return meta.filename;
    }
    if (bundle && hasOwn(bundle.errors, raw)) {
      throw new Error(`Cannot resolve "${raw}": ${bundle.errors[raw]}`);
    }
    const info = classifyRequiredModule(raw);
    if (info.kind === 'blocked') throw new Error(blockedModuleMessage(info));
    if (info.kind === 'unavailable' || !info.key) throw new Error(unavailableModuleMessage(info));
    return info.key;
  };
  requireFunction.cache = publicCache;
  requireFunction.__htkRegisterBundledFactories = registerBundledFactories;
  return requireFunction;
}
