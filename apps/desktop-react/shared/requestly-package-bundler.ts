/**
 * Node-side resolver/bundler for Requestly npm packages.
 *
 * Runs in the Electron main process (or Node tests) using Node's normal module
 * resolution from explicitly configured node_modules roots. The output is a
 * self-contained virtual module map (no host paths) that the browser/Node API
 * script workers execute without any filesystem, process or network access.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import {
  createEmptyRequestlyModuleBundle,
  extractRequestlyRequireSpecifiers,
  isRequestlyBlockedBuiltin,
  isRequestlyBuiltin,
  isRequestlyRelativeSpecifier,
  isRequestlySafeBuiltin,
  isRequestlyShimModule,
  REQUESTLY_PACKAGE_LIMITS,
  type RequestlyBundledPackage,
  type RequestlyModuleBundle,
  type RequestlyPackageResolution,
  type RequestlyResolvedPackage,
} from './requestly-packages';

export class RequestlyBundleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RequestlyBundleError';
  }
}

interface NodeModulesRoot {
  index: number;
  realPath: string;
}

interface ModulePackageInfo {
  name: string;
  version: string;
  dir: string;
  type: string;
}

export interface BundleRequestlyPackagesOptions {
  /** Explicit node_modules directories. Files outside these roots are rejected. */
  nodeModulesRoots: string[];
  maxModules?: number;
  maxModuleSourceChars?: number;
  maxTotalSourceChars?: number;
  maxDepth?: number;
  maxSpecifiers?: number;
}

function normalizeRoots(input: string[]): NodeModulesRoot[] {
  const roots: NodeModulesRoot[] = [];
  const seen = new Set<string>();
  for (const raw of input ?? []) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    let real: string;
    try {
      const resolved = path.resolve(raw);
      if (!fs.statSync(resolved).isDirectory()) continue;
      real = fs.realpathSync(resolved);
    } catch {
      continue;
    }
    if (seen.has(real)) continue;
    seen.add(real);
    roots.push({ index: roots.length, realPath: real });
  }
  return roots;
}

function isWithinRoot(filePath: string, rootPath: string): boolean {
  if (filePath === rootPath) return true;
  const prefix = rootPath.endsWith(path.sep) ? rootPath : `${rootPath}${path.sep}`;
  return filePath.startsWith(prefix);
}

function findRootForFile(
  realFile: string,
  roots: NodeModulesRoot[],
): NodeModulesRoot | null {
  for (const root of roots) {
    if (isWithinRoot(realFile, root.realPath)) return root;
  }
  return null;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function packageNameFromSpecifier(specifier: string): string {
  const raw = String(specifier ?? '').trim();
  if (raw.startsWith('@')) {
    const parts = raw.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : raw;
  }
  return raw.split('/')[0] ?? raw;
}

function packageDirectoryFromFile(realFile: string, root: NodeModulesRoot): string {
  const relative = path.relative(root.realPath, realFile);
  const parts = relative.split(path.sep).filter(Boolean);
  let lastNodeModules = -1;
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === 'node_modules') lastNodeModules = i;
  }
  const start = lastNodeModules >= 0 ? lastNodeModules + 1 : 0;
  if (start >= parts.length) return root.realPath;
  const count = parts[start]?.startsWith('@') ? 2 : 1;
  return path.join(root.realPath, ...parts.slice(0, start + count));
}

function createPackageInfoReader(roots: NodeModulesRoot[]) {
  const cache = new Map<string, ModulePackageInfo>();
  const readJson = (filePath: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };
  const read = (realFile: string, root: NodeModulesRoot): ModulePackageInfo => {
    const dir = packageDirectoryFromFile(realFile, root);
    const cached = cache.get(dir);
    if (cached) return cached;
    const manifest = readJson(path.join(dir, 'package.json')) ?? {};
    const relative = path.relative(root.realPath, dir).split(path.sep).join('/');
    const name =
      typeof manifest['name'] === 'string' && manifest['name'].trim()
        ? manifest['name'].trim()
        : relative || path.basename(dir);
    const version =
      typeof manifest['version'] === 'string' && manifest['version'].trim()
        ? manifest['version'].trim()
        : '0.0.0';
    const type = typeof manifest['type'] === 'string' ? manifest['type'] : '';
    const info: ModulePackageInfo = { name, version, dir, type };
    cache.set(dir, info);
    return info;
  };
  const nearestType = (realFile: string, root: NodeModulesRoot): string => {
    let current = path.dirname(realFile);
    while (isWithinRoot(current, root.realPath)) {
      const manifestPath = path.join(current, 'package.json');
      if (fs.existsSync(manifestPath)) {
        const manifest = readJson(manifestPath);
        if (manifest && typeof manifest['type'] === 'string') return manifest['type'];
      }
      if (current === root.realPath) break;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    return '';
  };
  void roots;
  return { read, nearestType };
}

function isModuleNotFound(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND';
}

interface ResolvedFile {
  root: NodeModulesRoot;
  realFile: string;
}

function resolveFromFileConfined(
  importerFile: string,
  specifier: string,
  roots: NodeModulesRoot[],
): ResolvedFile {
  let resolved: string;
  try {
    resolved = createRequire(importerFile).resolve(specifier);
  } catch (error) {
    throw error;
  }
  if (!path.isAbsolute(resolved)) {
    throw new RequestlyBundleError(
      `Module "${specifier}" did not resolve to a package file.`,
    );
  }
  let realFile: string;
  try {
    realFile = fs.realpathSync(resolved);
  } catch {
    realFile = resolved;
  }
  const root = findRootForFile(realFile, roots);
  if (!root) {
    throw new RequestlyBundleError(
      `Module "${specifier}" resolved outside the configured Requestly node_modules directory.`,
    );
  }
  return { root, realFile };
}

function resolvePackageFromRoots(
  specifier: string,
  roots: NodeModulesRoot[],
): ResolvedFile | null {
  if (roots.length === 0) return null;
  for (const root of roots) {
    const anchor = path.join(root.realPath, '__htk_requestly_resolver__.js');
    try {
      return resolveFromFileConfined(anchor, specifier, roots);
    } catch (error) {
      if (isModuleNotFound(error)) continue;
      // Package exists (or resolution escaped the root) - surface this error
      // instead of pretending the package is simply missing.
      throw error;
    }
  }
  return null;
}

export function bundleRequestlyPackages(
  specifiersInput: string[],
  options: BundleRequestlyPackagesOptions,
): RequestlyPackageResolution {
  const maxModules = options.maxModules ?? REQUESTLY_PACKAGE_LIMITS.maxModules;
  const maxModuleSourceChars =
    options.maxModuleSourceChars ?? REQUESTLY_PACKAGE_LIMITS.maxModuleSourceChars;
  const maxTotalSourceChars =
    options.maxTotalSourceChars ?? REQUESTLY_PACKAGE_LIMITS.maxTotalSourceChars;
  const maxDepth = options.maxDepth ?? REQUESTLY_PACKAGE_LIMITS.maxDepth;
  const maxSpecifiers =
    options.maxSpecifiers ?? REQUESTLY_PACKAGE_LIMITS.maxSpecifiers;
  const roots = normalizeRoots(options.nodeModulesRoots);
  const bundle = createEmptyRequestlyModuleBundle();
  const resolved: RequestlyResolvedPackage[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const packageReader = createPackageInfoReader(roots);
  const modulePackages = new Map<string, { name: string; version: string }>();
  const moduleBlockedBuiltins = new Map<string, Set<string>>();
  const moduleMissingDeps = new Map<string, Map<string, string>>();
  const realFileToId = new Map<string, string>();
  const idToRealFile = new Map<string, string>();
  let totalSourceChars = 0;
  let depthLimitHit = false;

  const specifiers: string[] = [];
  const seenSpecifiers = new Set<string>();
  for (const raw of specifiersInput ?? []) {
    if (typeof raw !== 'string') continue;
    const specifier = raw.trim();
    if (!specifier || seenSpecifiers.has(specifier)) continue;
    seenSpecifiers.add(specifier);
    if (specifiers.length >= maxSpecifiers) {
      const message = `Requestly package resolution was limited to the first ${maxSpecifiers} specifiers.`;
      if (!warnings.includes(message)) warnings.push(message);
      break;
    }
    specifiers.push(specifier);
  }

  const rollbackTo = (moduleIds: string[], failureIds: string[]) => {
    for (const id of moduleIds) {
      const meta = bundle.modules[id];
      if (!meta) continue;
      totalSourceChars -= meta.source.length;
      delete bundle.modules[id];
      delete bundle.requires[id];
      delete bundle.failures[id];
      modulePackages.delete(id);
      moduleBlockedBuiltins.delete(id);
      moduleMissingDeps.delete(id);
      const realFile = idToRealFile.get(id);
      if (realFile) {
        idToRealFile.delete(id);
        realFileToId.delete(realFile);
      }
    }
    for (const id of failureIds) delete bundle.failures[id];
  };

  const addModule = (initialFile: string, depth: number): string => {
    if (depth > maxDepth) {
      throw new RequestlyBundleError(
        `Maximum Requestly package dependency depth (${maxDepth}) exceeded while bundling "${initialFile}".`,
      );
    }
    let realFile: string;
    try {
      realFile = fs.realpathSync(initialFile);
    } catch {
      realFile = initialFile;
    }
    const root = findRootForFile(realFile, roots);
    if (!root) {
      throw new RequestlyBundleError(
        `Module "${path.basename(realFile)}" resolved outside the configured Requestly node_modules directory.`,
      );
    }
    const existingId = realFileToId.get(realFile);
    if (existingId) return existingId;
    if (Object.keys(bundle.modules).length >= maxModules) {
      throw new RequestlyBundleError(
        `Requestly package bundle exceeded the ${maxModules}-module limit.`,
      );
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(realFile);
    } catch {
      throw new RequestlyBundleError(
        `Requestly package file "${path.basename(realFile)}" could not be read.`,
      );
    }
    if (!stat.isFile()) {
      throw new RequestlyBundleError(
        `Requestly package entry "${path.basename(realFile)}" is not a file.`,
      );
    }
    const extension = path.extname(realFile).toLowerCase();
    const info = packageReader.read(realFile, root);
    if (extension === '.node') {
      throw new RequestlyBundleError(
        `Package "${info.name}@${info.version}" uses native addon "${path.basename(realFile)}" (.node), which cannot run in the API script sandbox.`,
      );
    }
    if (extension === '.mjs') {
      throw new RequestlyBundleError(
        `Package "${info.name}@${info.version}" is an ES module (.mjs) and cannot be require()d by Requestly scripts.`,
      );
    }
    if (extension !== '.js' && extension !== '.cjs' && extension !== '.json') {
      throw new RequestlyBundleError(
        `Package "${info.name}@${info.version}" uses unsupported module extension "${extension || '(none)'}". Only CommonJS .js/.cjs and .json files can be bundled.`,
      );
    }
    if (extension === '.js' && packageReader.nearestType(realFile, root) === 'module') {
      throw new RequestlyBundleError(
        `Package "${info.name}@${info.version}" marks .js files as ES modules ("type": "module") and cannot be require()d by Requestly scripts.`,
      );
    }
    if (stat.size > maxModuleSourceChars) {
      throw new RequestlyBundleError(
        `Package "${info.name}@${info.version}" file "${path.basename(realFile)}" exceeds the ${formatBytes(maxModuleSourceChars)} per-file bundle limit.`,
      );
    }
    let source = fs.readFileSync(realFile, 'utf8');
    if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
    if (source.startsWith('#!')) {
      const newline = source.indexOf('\n');
      source = newline >= 0 ? `//${source.slice(2, newline)}${source.slice(newline)}` : '';
    }
    if (source.length > maxModuleSourceChars) {
      throw new RequestlyBundleError(
        `Package "${info.name}@${info.version}" file "${path.basename(realFile)}" exceeds the ${formatBytes(maxModuleSourceChars)} per-file bundle limit.`,
      );
    }
    if (totalSourceChars + source.length > maxTotalSourceChars) {
      throw new RequestlyBundleError(
        `Requestly package bundle exceeded the ${formatBytes(maxTotalSourceChars)} total source limit.`,
      );
    }
    const relative = path
      .relative(root.realPath, realFile)
      .split(path.sep)
      .join('/');
    const filename = `/node_modules/${relative}`;
    const dirname = path.posix.dirname(filename);
    const id = `r${root.index}/${relative}`;
    const format = extension === '.json' ? 'json' : 'commonjs';
    if (format === 'json') {
      try {
        JSON.parse(source);
      } catch (error) {
        throw new RequestlyBundleError(
          `Invalid JSON module in package "${info.name}@${info.version}" (${filename}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else {
      const wrapped = `(function (exports, require, module, __filename, __dirname) {${source}\n})`;
      try {
        new vm.Script(wrapped, { filename });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const looksLikeEsm =
          /\bexport\s+default\b|\bexport\s+(?:const|let|var|function|class)\b|\bimport\s+.*\s+from\s+/.test(
            source,
          ) &&
          /export|import/i.test(message);
        throw new RequestlyBundleError(
          looksLikeEsm
            ? `Package "${info.name}@${info.version}" contains ES module syntax and cannot be require()d by Requestly scripts (${filename}).`
            : `Syntax error in package "${info.name}@${info.version}" (${filename}): ${message}`,
        );
      }
    }

    realFileToId.set(realFile, id);
    idToRealFile.set(id, realFile);
    bundle.modules[id] = { id, filename, dirname, source, format };
    bundle.requires[id] = {};
    bundle.failures[id] = {};
    modulePackages.set(id, { name: info.name, version: info.version });
    totalSourceChars += source.length;

    if (format === 'commonjs') {
      const blockedBuiltins = new Set<string>();
      const missingDeps = new Map<string, string>();
      const localRequire = createRequire(realFile);
      for (const dependency of extractRequestlyRequireSpecifiers(source)) {
        if (isRequestlyBuiltin(dependency)) {
          if (isRequestlyBlockedBuiltin(dependency)) blockedBuiltins.add(dependency);
          continue;
        }
        if (isRequestlyRelativeSpecifier(dependency)) {
          let resolvedFile: string;
          try {
            resolvedFile = localRequire.resolve(dependency);
          } catch (error) {
            const reason = `Cannot find module "${dependency}" required by ${filename}.`;
            bundle.failures[id]![dependency] = reason;
            missingDeps.set(dependency, reason);
            void error;
            continue;
          }
          const targetId = addModule(resolvedFile, depth + 1);
          bundle.requires[id]![dependency] = targetId;
          continue;
        }
        let resolvedDependency: ResolvedFile;
        try {
          resolvedDependency = resolveFromFileConfined(realFile, dependency, roots);
        } catch (error) {
          if (isRequestlyShimModule(dependency) && isModuleNotFound(error)) continue;
          if (isModuleNotFound(error)) {
            if (isRequestlyShimModule(dependency)) continue;
            const reason = `Cannot find module "${dependency}" required by ${info.name}@${info.version} (${filename}). Install it in Settings → Requestly packages.`;
            bundle.failures[id]![dependency] = reason;
            missingDeps.set(dependency, reason);
            continue;
          }
          if (isRequestlyShimModule(dependency)) continue;
          throw error instanceof RequestlyBundleError
            ? error
            : new RequestlyBundleError(
                `Could not resolve "${dependency}" required by ${info.name}@${info.version} (${filename}): ${error instanceof Error ? error.message : String(error)}`,
              );
        }
        const targetId = addModule(resolvedDependency.realFile, depth + 1);
        bundle.requires[id]![dependency] = targetId;
      }
      if (blockedBuiltins.size > 0) moduleBlockedBuiltins.set(id, blockedBuiltins);
      if (missingDeps.size > 0) moduleMissingDeps.set(id, missingDeps);
    }
    return id;
  };

  for (const specifier of specifiers) {
    if (isRequestlySafeBuiltin(specifier)) {
      resolved.push({
        specifier,
        status: 'shim',
        reason: 'safe built-in shim',
      });
      continue;
    }
    if (isRequestlyBlockedBuiltin(specifier)) {
      resolved.push({
        specifier,
        status: 'blocked',
        reason: `${specifier} is blocked in the API script sandbox`,
      });
      continue;
    }
    if (isRequestlyRelativeSpecifier(specifier)) {
      const reason = `Relative require("${specifier}") paths are only available inside bundled packages.`;
      bundle.errors[specifier] = reason;
      errors.push(reason);
      warnings.push(`Requestly package "${specifier}" could not be resolved: ${reason}`);
      resolved.push({ specifier, status: 'missing', reason });
      continue;
    }

    const packageName = packageNameFromSpecifier(specifier);
    let entry: ResolvedFile | null = null;
    let resolutionError: string | null = null;
    try {
      entry = resolvePackageFromRoots(specifier, roots);
    } catch (error) {
      resolutionError =
        error instanceof Error ? error.message : String(error);
    }
    if (!entry) {
      if (isRequestlyShimModule(specifier) && !resolutionError) {
        resolved.push({
          specifier,
          status: 'shim',
          reason: 'compatibility shim',
        });
        continue;
      }
      let reason: string;
      if (resolutionError) {
        reason = resolutionError;
      } else {
        const installedButBroken = roots.some((root) =>
          fs.existsSync(path.join(root.realPath, ...packageName.split('/'))),
        );
        reason = installedButBroken
          ? `Package "${packageName}" is installed but its entry point could not be resolved for require("${specifier}").`
          : `Package "${specifier}" is not installed for Requestly scripts. Install it in Settings → Requestly packages.`;
      }
      const status: RequestlyResolvedPackage['status'] = resolutionError
        ? 'error'
        : 'missing';
      bundle.errors[specifier] = reason;
      errors.push(reason);
      warnings.push(`Requestly package "${specifier}" could not be resolved: ${reason}`);
      resolved.push({ specifier, status, reason });
      continue;
    }

    if (isRequestlyShimModule(specifier)) {
      // Installed packages take precedence over compatibility shims, but a
      // broken installed copy should report the bundling error clearly.
    }
    const moduleIdsBefore = Object.keys(bundle.modules);
    const failureIdsBefore = Object.keys(bundle.failures);
    try {
      const moduleId = addModule(entry.realFile, 0);
      bundle.entries[specifier] = moduleId;
      const pkgInfo = modulePackages.get(moduleId) ?? {
        name: packageName,
        version: '0.0.0',
      };
      resolved.push({
        specifier,
        status: 'bundled',
        packageName: pkgInfo.name,
        version: pkgInfo.version,
      });
    } catch (error) {
      const newModuleIds = Object.keys(bundle.modules).filter(
        (id) => !moduleIdsBefore.includes(id),
      );
      const newFailureIds = Object.keys(bundle.failures).filter(
        (id) => !failureIdsBefore.includes(id),
      );
      rollbackTo(newModuleIds, newFailureIds);
      const reason = error instanceof Error ? error.message : String(error);
      bundle.errors[specifier] = reason;
      errors.push(reason);
      warnings.push(`Requestly package "${specifier}" could not be bundled: ${reason}`);
      resolved.push({
        specifier,
        status: 'error',
        packageName,
        reason,
      });
      void depthLimitHit;
    }
  }

  // Aggregate package metadata from the modules that survived bundling.
  const packageMap = new Map<string, RequestlyBundledPackage>();
  for (const [moduleId, meta] of Object.entries(bundle.modules)) {
    const pkg = modulePackages.get(moduleId);
    if (!pkg) continue;
    const key = `${pkg.name}@${pkg.version}`;
    const current = packageMap.get(key) ?? {
      name: pkg.name,
      version: pkg.version,
      moduleCount: 0,
      sizeBytes: 0,
    };
    current.moduleCount += 1;
    current.sizeBytes += Buffer.byteLength(meta.source, 'utf8');
    packageMap.set(key, current);
  }
  bundle.packages = [...packageMap.values()].sort((a, b) =>
    `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`),
  );

  const reportedBundled = new Set<string>();
  for (const entry of resolved) {
    if (entry.status !== 'bundled' || !entry.packageName) continue;
    const key = `${entry.packageName}@${entry.version ?? '0.0.0'}`;
    if (reportedBundled.has(key)) continue;
    reportedBundled.add(key);
    const pkg = packageMap.get(key);
    warnings.push(
      `Requestly npm package "${key}" is installed and will be bundled for require()${pkg ? ` (${pkg.moduleCount} ${pkg.moduleCount === 1 ? 'module' : 'modules'}, ${formatBytes(pkg.sizeBytes)})` : ''}.`,
    );
  }

  const reportedBlocked = new Set<string>();
  for (const [moduleId, builtins] of moduleBlockedBuiltins) {
    const pkg = modulePackages.get(moduleId);
    const label = pkg ? `${pkg.name}@${pkg.version}` : moduleId;
    for (const builtin of builtins) {
      const message = `Requestly package "${label}" requires blocked built-in "${builtin}"; calls using it will fail in the API script sandbox.`;
      if (reportedBlocked.has(message)) continue;
      reportedBlocked.add(message);
      warnings.push(message);
    }
  }

  const reportedMissing = new Set<string>();
  for (const [moduleId, deps] of moduleMissingDeps) {
    const pkg = modulePackages.get(moduleId);
    const label = pkg ? `${pkg.name}@${pkg.version}` : moduleId;
    for (const [dependency, reason] of deps) {
      const message = `Requestly package "${label}" requires "${dependency}", which could not be bundled: ${reason}`;
      if (reportedMissing.has(message)) continue;
      reportedMissing.add(message);
      warnings.push(message);
    }
  }

  return { bundle, resolved, warnings, errors };
}
