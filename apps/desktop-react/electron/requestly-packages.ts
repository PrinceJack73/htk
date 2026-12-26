/**
 * Electron-main manager for Requestly npm packages.
 *
 * Packages live in a managed directory under ~/.htk/requestly-modules. npm is
 * only ever spawned on an explicit user action (with consent enforced) using
 * an argv array and `shell: false`; installs ignore lifecycle scripts. The
 * renderer never runs npm or touches the filesystem directly.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  REQUESTLY_PACKAGE_LIMITS,
  validateRequestlyPackageName,
  validateRequestlyPackageSpecifier,
  type InstalledRequestlyPackage,
  type RequestlyPackageInstallResult,
  type RequestlyPackageResolution,
  type RequestlyPackagesState,
} from '../shared/requestly-packages';
import { bundleRequestlyPackages } from '../shared/requestly-package-bundler';
import { asRecord, dataDirectory, readJsonFileSync, writeJsonAtomic } from './paths';

export interface RequestlyPackageChildProcess {
  stdout?: { on?: (event: string, listener: (chunk: unknown) => void) => unknown } | null;
  stderr?: { on?: (event: string, listener: (chunk: unknown) => void) => unknown } | null;
  on?: (event: string, listener: (...args: any[]) => void) => unknown;
  kill?: (signal?: string) => boolean;
}

export type RequestlyPackageSpawn = (
  command: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    shell?: boolean;
    windowsHide?: boolean;
  },
) => RequestlyPackageChildProcess;

export interface RequestlyPackageManagerOptions {
  baseDir?: string;
  npmCommand?: string;
  spawn?: RequestlyPackageSpawn;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
}

interface RequestlyPackagesConfig {
  version: 1;
  extraDirectories: string[];
}

interface CommandResult {
  ok: boolean;
  output: string;
  error?: string;
}

const MAX_OUTPUT_CHARS = 20_000;
const DEFAULT_INSTALL_TIMEOUT_MS = 120_000;

function nowConfig(value: unknown): RequestlyPackagesConfig {
  const record = asRecord(value);
  const rawDirectories = Array.isArray(record['extraDirectories'])
    ? record['extraDirectories']
    : [];
  const extraDirectories: string[] = [];
  const seen = new Set<string>();
  for (const entry of rawDirectories) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    extraDirectories.push(trimmed);
    if (extraDirectories.length >= REQUESTLY_PACKAGE_LIMITS.maxExtraDirectories) break;
  }
  return { version: 1, extraDirectories };
}

function expandHome(input: string): string {
  const trimmed = input.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function isDirectory(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

function normalizeNodeModulesDirectory(input: unknown): string {
  if (typeof input !== 'string' || !input.trim()) {
    throw new Error('A node_modules directory path is required.');
  }
  const resolvedInput = path.resolve(expandHome(input));
  if (!isDirectory(resolvedInput)) {
    throw new Error(`Directory does not exist: ${resolvedInput}`);
  }
  const real = fs.realpathSync(resolvedInput);
  if (path.basename(real) === 'node_modules') return real;
  const nested = path.join(real, 'node_modules');
  if (isDirectory(nested)) return fs.realpathSync(nested);
  throw new Error(
    `Choose a node_modules directory (or a project folder that contains one): ${resolvedInput}`,
  );
}

function parseJsonFile(filePath: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export class RequestlyPackageManager {
  readonly baseDir: string;
  readonly nodeModulesDir: string;
  private readonly configPath: string;
  private readonly manifestPath: string;
  private readonly npmCommand: string;
  private readonly spawnFn: RequestlyPackageSpawn;
  private readonly timeoutMs: number;
  private activeChild: RequestlyPackageChildProcess | null = null;

  constructor(options: RequestlyPackageManagerOptions = {}) {
    this.baseDir = path.resolve(
      options.baseDir ?? path.join(dataDirectory(), 'requestly-modules'),
    );
    this.nodeModulesDir = path.join(this.baseDir, 'node_modules');
    this.configPath = path.join(this.baseDir, 'config.json');
    this.manifestPath = path.join(this.baseDir, 'package.json');
    const platform = options.platform ?? process.platform;
    this.npmCommand =
      options.npmCommand ?? (platform === 'win32' ? 'npm.cmd' : 'npm');
    this.spawnFn =
      options.spawn ??
      ((command, args, spawnOptions) =>
        spawn(command, [...args], {
          cwd: spawnOptions.cwd,
          env: spawnOptions.env,
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        }) as unknown as RequestlyPackageChildProcess);
    this.timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS);
  }

  dispose(): void {
    const child = this.activeChild;
    this.activeChild = null;
    if (!child) return;
    try {
      child.kill?.('SIGTERM');
    } catch {
      // Ignore shutdown kill failures.
    }
  }

  async state(): Promise<RequestlyPackagesState> {
    const config = this.readConfig();
    const installed = await this.listInstalled();
    return {
      directory: this.nodeModulesDir,
      extraDirectories: config.extraDirectories,
      installed,
      npmAvailable: this.isNpmAvailable(),
    };
  }

  async resolve(specifiersInput: unknown): Promise<RequestlyPackageResolution> {
    const specifiers: string[] = [];
    if (Array.isArray(specifiersInput)) {
      for (const entry of specifiersInput) {
        if (typeof entry !== 'string') continue;
        const specifier = entry.trim();
        if (!specifier) continue;
        if (
          specifier.length > 200 ||
          /[\u0000-\u001f\u007f]/.test(specifier) ||
          specifiers.includes(specifier)
        ) {
          continue;
        }
        specifiers.push(specifier);
        if (specifiers.length >= REQUESTLY_PACKAGE_LIMITS.maxSpecifiers) break;
      }
    }
    const roots = await this.resolveRoots();
    return bundleRequestlyPackages(specifiers, { nodeModulesRoots: roots });
  }

  async install(
    specifiersInput: unknown,
    consent: unknown,
  ): Promise<RequestlyPackageInstallResult> {
    if (consent !== true) {
      return {
        ok: false,
        state: await this.state(),
        output: '',
        error:
          'Explicit user consent is required before npm may download and install Requestly packages.',
      };
    }
    if (!Array.isArray(specifiersInput) || specifiersInput.length === 0) {
      return {
        ok: false,
        state: await this.state(),
        output: '',
        error: 'Enter at least one npm package name (for example cheerio@1.0.0).',
      };
    }
    if (specifiersInput.length > REQUESTLY_PACKAGE_LIMITS.maxInstallSpecifiers) {
      return {
        ok: false,
        state: await this.state(),
        output: '',
        error: `At most ${REQUESTLY_PACKAGE_LIMITS.maxInstallSpecifiers} packages can be installed at once.`,
      };
    }
    const specifiers: string[] = [];
    for (const raw of specifiersInput) {
      if (typeof raw !== 'string') {
        return {
          ok: false,
          state: await this.state(),
          output: '',
          error: 'Package specifiers must be strings.',
        };
      }
      const specifier = raw.trim();
      const problem = validateRequestlyPackageSpecifier(specifier);
      if (problem) {
        return {
          ok: false,
          state: await this.state(),
          output: '',
          error: `Invalid package specifier "${specifier || String(raw)}": ${problem}`,
        };
      }
      specifiers.push(specifier);
    }
    try {
      await this.ensureManifest();
    } catch (error) {
      return {
        ok: false,
        state: await this.state(),
        output: '',
        error: `Could not prepare the Requestly package directory: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const result = await this.runNpm([
      'install',
      '--prefix',
      this.baseDir,
      '--no-audit',
      '--no-fund',
      '--ignore-scripts',
      ...specifiers,
    ]);
    const state = await this.state();
    return {
      ok: result.ok,
      state,
      output: result.output,
      ...(result.error ? { error: result.error } : {}),
    };
  }

  async remove(nameInput: unknown): Promise<RequestlyPackageInstallResult> {
    if (typeof nameInput !== 'string') {
      return {
        ok: false,
        state: await this.state(),
        output: '',
        error: 'Package name is required.',
      };
    }
    const name = nameInput.trim();
    const problem = validateRequestlyPackageName(name);
    if (problem) {
      return {
        ok: false,
        state: await this.state(),
        output: '',
        error: `Invalid package name "${name}": ${problem}`,
      };
    }
    const installed = await this.listInstalled();
    if (!installed.some((entry) => entry.name === name)) {
      return {
        ok: false,
        state: await this.state(),
        output: '',
        error: `Package "${name}" is not installed in the managed Requestly package directory.`,
      };
    }
    try {
      await this.ensureManifest();
    } catch (error) {
      return {
        ok: false,
        state: await this.state(),
        output: '',
        error: `Could not prepare the Requestly package directory: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const result = await this.runNpm([
      'uninstall',
      '--prefix',
      this.baseDir,
      '--no-audit',
      '--no-fund',
      '--ignore-scripts',
      name,
    ]);
    const state = await this.state();
    return {
      ok: result.ok,
      state,
      output: result.output,
      ...(result.error ? { error: result.error } : {}),
    };
  }

  async addDirectory(directoryInput: unknown): Promise<RequestlyPackagesState> {
    const normalized = normalizeNodeModulesDirectory(directoryInput);
    const config = this.readConfig();
    if (!config.extraDirectories.includes(normalized)) {
      if (config.extraDirectories.length >= REQUESTLY_PACKAGE_LIMITS.maxExtraDirectories) {
        throw new Error(
          `At most ${REQUESTLY_PACKAGE_LIMITS.maxExtraDirectories} extra node_modules directories can be configured.`,
        );
      }
      config.extraDirectories.push(normalized);
      await writeJsonAtomic(this.configPath, config, 0o600);
    }
    return this.state();
  }

  async removeDirectory(directoryInput: unknown): Promise<RequestlyPackagesState> {
    if (typeof directoryInput !== 'string' || !directoryInput.trim()) {
      throw new Error('A node_modules directory path is required.');
    }
    const raw = directoryInput.trim();
    let candidate = raw;
    try {
      candidate = normalizeNodeModulesDirectory(raw);
    } catch {
      // Still allow removing a stale configured path by its stored string.
    }
    const config = this.readConfig();
    const next = config.extraDirectories.filter(
      (entry) => entry !== raw && entry !== candidate,
    );
    if (next.length !== config.extraDirectories.length) {
      await writeJsonAtomic(
        this.configPath,
        { version: 1, extraDirectories: next } satisfies RequestlyPackagesConfig,
        0o600,
      );
    }
    return this.state();
  }

  private readConfig(): RequestlyPackagesConfig {
    return nowConfig(readJsonFileSync(this.configPath));
  }

  private async ensureManifest(): Promise<void> {
    await fs.promises.mkdir(this.baseDir, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(this.manifestPath)) {
      await writeJsonAtomic(
        this.manifestPath,
        {
          name: 'htk-requestly-modules',
          version: '1.0.0',
          private: true,
          description: 'HTK Requestly API script npm packages',
          dependencies: {},
        },
        0o600,
      );
    }
  }

  private async listInstalled(): Promise<InstalledRequestlyPackage[]> {
    const root = this.nodeModulesDir;
    if (!isDirectory(root)) return [];
    const installed: InstalledRequestlyPackage[] = [];
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(root, { withFileTypes: true });
    } catch {
      return [];
    }
    const readPackage = async (name: string, packageDir: string) => {
      const manifest = parseJsonFile(path.join(packageDir, 'package.json'));
      if (!manifest) return;
      const version =
        typeof manifest['version'] === 'string' && manifest['version'].trim()
          ? manifest['version'].trim()
          : 'unknown';
      const description =
        typeof manifest['description'] === 'string' && manifest['description'].trim()
          ? manifest['description'].trim().slice(0, 160)
          : undefined;
      installed.push({
        name,
        version,
        ...(description ? { description } : {}),
      });
    };
    for (const entry of entries) {
      if (installed.length >= 500) break;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (entry.name.startsWith('.')) continue;
      if (entry.name.startsWith('@')) {
        const scopeDir = path.join(root, entry.name);
        let scoped: fs.Dirent[];
        try {
          scoped = await fs.promises.readdir(scopeDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const scopedEntry of scoped) {
          if (installed.length >= 500) break;
          if (!scopedEntry.isDirectory() && !scopedEntry.isSymbolicLink()) continue;
          if (scopedEntry.name.startsWith('.')) continue;
          await readPackage(
            `${entry.name}/${scopedEntry.name}`,
            path.join(scopeDir, scopedEntry.name),
          );
        }
      } else {
        await readPackage(entry.name, path.join(root, entry.name));
      }
    }
    return installed.sort((a, b) => a.name.localeCompare(b.name));
  }

  private resolveNpmExecutable(): string | null {
    const command = this.npmCommand;
    const isExecutable = (candidate: string): boolean => {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return fs.statSync(candidate).isFile();
      } catch {
        return false;
      }
    };
    if (command.includes('/') || command.includes('\\')) {
      return isExecutable(command) ? command : null;
    }
    const pathValue = process.env.PATH ?? '';
    for (const dir of pathValue.split(path.delimiter)) {
      if (!dir) continue;
      const candidate = path.join(dir, command);
      if (isExecutable(candidate)) return candidate;
    }
    // GUI apps on macOS/Windows often launch with a minimal PATH that omits
    // Node version managers and Homebrew. Check the common install locations.
    const home = os.homedir();
    const candidates: string[] = [];
    if (process.platform === 'win32') {
      if (process.env.APPDATA) {
        candidates.push(path.join(process.env.APPDATA, 'npm', command));
      }
      candidates.push(path.join(home, 'AppData', 'Roaming', 'npm', command));
    } else {
      candidates.push(
        '/usr/local/bin/npm',
        '/opt/homebrew/bin/npm',
        '/usr/bin/npm',
        path.join(home, '.volta', 'bin', 'npm'),
      );
      const nvmVersions = path.join(home, '.nvm', 'versions', 'node');
      try {
        const versions = fs
          .readdirSync(nvmVersions)
          .filter((entry) => /^v\d/.test(entry))
          .sort()
          .reverse();
        for (const version of versions.slice(0, 3)) {
          candidates.push(path.join(nvmVersions, version, 'bin', 'npm'));
        }
      } catch {
        // nvm is optional.
      }
    }
    for (const candidate of candidates) {
      if (isExecutable(candidate)) return candidate;
    }
    return null;
  }

  private isNpmAvailable(): boolean {
    return this.resolveNpmExecutable() !== null;
  }

  private async resolveRoots(): Promise<string[]> {
    const roots: string[] = [];
    if (isDirectory(this.nodeModulesDir)) {
      try {
        roots.push(fs.realpathSync(this.nodeModulesDir));
      } catch {
        // Ignore disappearing directories.
      }
    }
    const config = this.readConfig();
    for (const configured of config.extraDirectories) {
      try {
        const normalized = normalizeNodeModulesDirectory(configured);
        if (!roots.includes(normalized)) roots.push(normalized);
      } catch {
        // Skip stale configured directories; state still shows them so the
        // user can remove them.
      }
    }
    return roots;
  }

  private runNpm(args: string[]): Promise<CommandResult> {
    const executable = this.resolveNpmExecutable();
    if (!executable) {
      return Promise.resolve({
        ok: false,
        output: '',
        error: `npm was not found (${this.npmCommand}). Install Node.js/npm or make it available on PATH.`,
      });
    }
    return new Promise<CommandResult>((resolve) => {
      let output = '';
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      const finish = (result: CommandResult) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (this.activeChild === child) this.activeChild = null;
        resolve(result);
      };
      const append = (chunk: unknown) => {
        const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? '');
        if (output.length >= MAX_OUTPUT_CHARS) return;
        output += text.slice(0, MAX_OUTPUT_CHARS - output.length);
      };
      let child: RequestlyPackageChildProcess;
      try {
        child = this.spawnFn(executable, args, {
          cwd: this.baseDir,
          env: {
            ...process.env,
            npm_config_audit: 'false',
            npm_config_fund: 'false',
            npm_config_update_notifier: 'false',
            npm_config_progress: 'false',
          },
          shell: false,
          windowsHide: true,
        });
      } catch (error) {
        resolve({
          ok: false,
          output,
          error: `Could not start npm: ${error instanceof Error ? error.message : String(error)}`,
        });
        return;
      }
      this.activeChild = child;
      child.stdout?.on?.('data', append);
      child.stderr?.on?.('data', append);
      child.on?.('error', (error: unknown) => {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        finish({
          ok: false,
          output,
          error:
            code === 'ENOENT'
              ? `npm was not found (${executable}). Install Node.js/npm or make it available on PATH.`
              : `npm failed to start: ${error instanceof Error ? error.message : String(error)}`,
        });
      });
      child.on?.('close', (code: number | null, signal?: string | null) => {
        finish({
          ok: code === 0,
          output,
          ...(code === 0
            ? {}
            : {
                error:
                  code == null
                    ? `npm was terminated${signal ? ` (${signal})` : ''}.`
                    : `npm exited with code ${code}.`,
              }),
        });
      });
      timer = setTimeout(() => {
        try {
          child.kill?.('SIGTERM');
        } catch {
          // Ignore kill errors.
        }
        finish({
          ok: false,
          output,
          error: `npm timed out after ${this.timeoutMs} ms.`,
        });
      }, this.timeoutMs);
    });
  }
}
