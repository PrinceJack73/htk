import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { makeNewRequest, type RequestModel } from '../api-model';
import { utf8ToBase64 } from './encoding';
import { importRequestly } from './importers/requestly';
import { runApiScripts } from './scripts';
import { runApiScriptsIsolated } from './script-runner';
import { buildScriptModuleSource } from './script-worker-source';
import {
  bundleRequestlyPackages,
  type BundleRequestlyPackagesOptions,
} from '@shared/requestly-package-bundler';
import {
  collectRequestlyPackageSpecifiersFromDocument,
  type RequestlyModuleBundle,
} from '@shared/requestly-packages';
import {
  RequestlyPackageManager,
  type RequestlyPackageChildProcess,
  type RequestlyPackageSpawn,
} from '../../../electron/requestly-packages';

const tempRoots: string[] = [];

function makeTempRoot(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failures in temp fixtures.
    }
  }
});

function writeFixtureFile(root: string, relative: string, content: string): void {
  const filePath = path.join(root, ...relative.split('/'));
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function createFixtureNodeModules(): string {
  const root = makeTempRoot('htk-requestly-modules-');
  const modules = path.join(root, 'node_modules');

  writeFixtureFile(
    modules,
    'dep-pkg/package.json',
    JSON.stringify({ name: 'dep-pkg', version: '1.0.0', main: 'index.js' }),
  );
  writeFixtureFile(
    modules,
    'dep-pkg/index.js',
    `const data = require('./data.json');
exports.name = 'dep-pkg';
exports.value = data.value;
exports.filename = __filename;
exports.dirname = __dirname;
`,
  );
  writeFixtureFile(modules, 'dep-pkg/data.json', JSON.stringify({ value: 42 }));

  writeFixtureFile(
    modules,
    'main-pkg/package.json',
    JSON.stringify({ name: 'main-pkg', version: '2.3.4', main: 'lib/index.js' }),
  );
  writeFixtureFile(
    modules,
    'main-pkg/lib/index.js',
    `const dep = require('dep-pkg');
const nested = require('nested-dep');
const crypto = require('crypto');
const { Buffer } = require('buffer');
const a = require('./a.js');
const b = require('./b');
const cycleA = require('./cycle-a');
const cycleB = require('./cycle-b');
const shebang = require('./shebang.cjs');
const first = require('./cached');
const second = require('./cached');
module.exports = {
  dep,
  nested,
  a,
  b,
  cycleA,
  cycleB,
  shebang,
  sameCached: first === second,
  sha: crypto.createHash('sha256').update('hello').digest('hex'),
  b64: Buffer.from('hi').toString('base64'),
  filename: __filename,
  dirname: __dirname,
  moduleId: module.id,
  thisIsExports: this === module.exports,
};
`,
  );
  writeFixtureFile(
    modules,
    'main-pkg/lib/a.js',
    `exports.name = 'a';
const b = require('./b');
exports.bName = b.name;
`,
  );
  writeFixtureFile(
    modules,
    'main-pkg/lib/b.js',
    `exports.name = 'b';
const a = require('./a');
exports.aName = a.name;
`,
  );
  writeFixtureFile(
    modules,
    'main-pkg/lib/cycle-a.js',
    `exports.name = 'cycle-a';
exports.partial = true;
const b = require('./cycle-b');
exports.bName = b.name;
`,
  );
  writeFixtureFile(
    modules,
    'main-pkg/lib/cycle-b.js',
    `const a = require('./cycle-a');
exports.name = 'cycle-b';
exports.aName = a.name;
exports.aPartial = a.partial;
`,
  );
  writeFixtureFile(
    modules,
    'main-pkg/lib/cached.js',
    `module.exports = { token: {} };
`,
  );
  writeFixtureFile(
    modules,
    'main-pkg/lib/shebang.cjs',
    `#!/usr/bin/env node
module.exports = 'shebang-ok';
`,
  );

  writeFixtureFile(
    modules,
    'nested-dep/package.json',
    JSON.stringify({ name: 'nested-dep', version: '1.0.0', main: 'index.js' }),
  );
  writeFixtureFile(
    modules,
    'nested-dep/index.js',
    `module.exports = { version: 'root-1.0.0' };
`,
  );

  writeFixtureFile(
    modules,
    '@scope/tool/package.json',
    JSON.stringify({ name: '@scope/tool', version: '0.9.1', main: 'lib/index.js' }),
  );
  writeFixtureFile(
    modules,
    '@scope/tool/lib/index.js',
    `const nested = require('nested-dep');
const meta = require('./meta.json');
module.exports = {
  scoped: true,
  nested,
  meta,
  name: require('../package.json').name,
  filename: __filename,
  dirname: __dirname,
};
`,
  );
  writeFixtureFile(
    modules,
    '@scope/tool/lib/meta.json',
    JSON.stringify({ scope: 'ok' }),
  );
  writeFixtureFile(
    modules,
    '@scope/tool/node_modules/nested-dep/package.json',
    JSON.stringify({ name: 'nested-dep', version: '4.5.6', main: 'index.js' }),
  );
  writeFixtureFile(
    modules,
    '@scope/tool/node_modules/nested-dep/index.js',
    `module.exports = { version: 'scoped-4.5.6' };
`,
  );

  writeFixtureFile(
    modules,
    'bad-syntax/package.json',
    JSON.stringify({ name: 'bad-syntax', version: '1.0.0', main: 'index.js' }),
  );
  writeFixtureFile(modules, 'bad-syntax/index.js', 'module.exports = ;\n');

  writeFixtureFile(
    modules,
    'native-addon/package.json',
    JSON.stringify({ name: 'native-addon', version: '1.0.0', main: 'build/Release/addon.node' }),
  );
  fs.mkdirSync(path.join(modules, 'native-addon', 'build', 'Release'), { recursive: true });
  fs.writeFileSync(path.join(modules, 'native-addon', 'build', 'Release', 'addon.node'), 'binary');

  writeFixtureFile(
    modules,
    'esm-only/package.json',
    JSON.stringify({ name: 'esm-only', version: '1.0.0', type: 'module', main: 'index.js' }),
  );
  writeFixtureFile(modules, 'esm-only/index.js', 'export default 1;\n');

  writeFixtureFile(
    modules,
    'needs-fs/package.json',
    JSON.stringify({ name: 'needs-fs', version: '1.0.0', main: 'index.js' }),
  );
  writeFixtureFile(
    modules,
    'needs-fs/index.js',
    `const fs = require('fs');
const net = require('net');
module.exports = { fs, net };
`,
  );

  writeFixtureFile(
    modules,
    'stream-user/package.json',
    JSON.stringify({ name: 'stream-user', version: '1.0.0', main: 'index.js' }),
  );
  writeFixtureFile(
    modules,
    'stream-user/index.js',
    `const { Transform, PassThrough, pipeline } = require('stream');
const { StringDecoder } = require('string_decoder');
const decoder = new StringDecoder('utf8');
const upper = new Transform({
  transform(chunk, encoding, callback) {
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    callback(null, text.toUpperCase());
  },
});
const output = [];
const pass = new PassThrough();
pass.on('data', (chunk) => output.push(String(chunk)));
pipeline(upper, pass, (error) => {
  if (error) throw error;
});
upper.write(Buffer.from('hello '));
upper.write(Buffer.from('wörld'));
upper.end();
module.exports = {
  text: output.join(''),
  decoded: decoder.write(Buffer.from([0x68, 0xc3])) + decoder.end(Buffer.from([0xb6])),
};
`,
  );

  return modules;
}

function scriptInput(
  source: string,
  extra: Partial<Parameters<typeof runApiScripts>[0]> = {},
) {
  const request: RequestModel = {
    ...makeNewRequest('Run', { method: 'GET', url: 'https://api.test/x' }),
    id: 'req_script_pkg',
    ...(extra.request ?? {}),
  };
  return {
    phase: 'pre-request' as const,
    scripts: [{ scope: 'request' as const, name: 'Run', source }],
    request,
    variables: {
      environment: null,
      collection: {},
      globals: {},
      request: {},
      runtime: {},
      iteration: {},
    },
    info: {
      requestId: request.id,
      requestName: request.name,
      iteration: 1,
      iterationCount: 1,
      location: ['Packages', request.name],
    },
    sendRequest: vi.fn(async () => ({
      status: 200,
      statusText: 'OK',
      headers: [{ name: 'content-type', value: 'application/json' }],
      bodyBase64: utf8ToBase64('{"ok":true}'),
      durationMs: 2,
    })),
    ...extra,
  };
}

async function evaluateBrowserStyle(
  source: string,
  paramNames: string[],
  args: unknown[],
): Promise<void> {
  const wrapped = buildScriptModuleSource(source, paramNames);
  const dataUrl = `data:text/javascript;base64,${btoa(
    unescape(encodeURIComponent(wrapped)),
  )}`;
  const module = (await import(/* @vite-ignore */ dataUrl)) as {
    default?: (...values: unknown[]) => unknown;
  };
  if (typeof module.default !== 'function') {
    throw new Error('Missing browser-style script function');
  }
  await module.default(...args);
}

describe('Requestly npm package bundler', () => {
  it('bundles CJS dependencies, scoped packages, JSON, nested deps and cycles with safe virtual paths', () => {
    const modulesRoot = createFixtureNodeModules();
    const resolution = bundleRequestlyPackages(
      [
        'main-pkg',
        '@scope/tool',
        'stream-user',
        'needs-fs',
        'bad-syntax',
        'native-addon',
        'esm-only',
        'safe-missing-pkg',
      ],
      { nodeModulesRoots: [modulesRoot] },
    );

    const statusBySpecifier = Object.fromEntries(
      resolution.resolved.map((entry) => [entry.specifier, entry]),
    );
    expect(statusBySpecifier['main-pkg']).toMatchObject({
      status: 'bundled',
      packageName: 'main-pkg',
      version: '2.3.4',
    });
    expect(statusBySpecifier['@scope/tool']).toMatchObject({
      status: 'bundled',
      packageName: '@scope/tool',
      version: '0.9.1',
    });
    expect(statusBySpecifier['stream-user']).toMatchObject({ status: 'bundled' });
    expect(statusBySpecifier['needs-fs']).toMatchObject({ status: 'bundled' });
    expect(statusBySpecifier['bad-syntax']?.status).toBe('error');
    expect(statusBySpecifier['bad-syntax']?.reason).toMatch(/Syntax error/i);
    expect(statusBySpecifier['native-addon']?.status).toBe('error');
    expect(statusBySpecifier['native-addon']?.reason).toMatch(/native addon/i);
    expect(statusBySpecifier['esm-only']?.status).toBe('error');
    expect(statusBySpecifier['esm-only']?.reason).toMatch(/ES module|ESM|require\(\)d/i);
    expect(statusBySpecifier['safe-missing-pkg']).toMatchObject({ status: 'missing' });
    expect(statusBySpecifier['safe-missing-pkg']?.reason).toContain(
      'Settings → Requestly packages',
    );

    const bundle = resolution.bundle;
    expect(bundle.version).toBe(1);
    expect(bundle.entries['main-pkg']).toBeTruthy();
    expect(bundle.entries['@scope/tool']).toBeTruthy();
    expect(bundle.errors['bad-syntax']).toMatch(/Syntax error/i);
    expect(bundle.errors['safe-missing-pkg']).toContain('not installed');

    const moduleValues = Object.values(bundle.modules);
    expect(moduleValues.length).toBeGreaterThan(0);
    for (const meta of moduleValues) {
      expect(meta.filename.startsWith('/node_modules/')).toBe(true);
      expect(meta.dirname.startsWith('/node_modules/')).toBe(true);
      expect(meta.filename).not.toContain(modulesRoot);
      expect(meta.id).not.toContain(modulesRoot);
    }
    expect(JSON.stringify(bundle)).not.toContain(modulesRoot);
    const jsonModules = moduleValues.filter((meta) => meta.format === 'json');
    expect(jsonModules.some((meta) => meta.filename.endsWith('/dep-pkg/data.json'))).toBe(true);
    expect(jsonModules.some((meta) => meta.filename.endsWith('/@scope/tool/lib/meta.json'))).toBe(
      true,
    );
    expect(moduleValues.some((meta) => meta.filename.includes('/@scope/tool/node_modules/nested-dep/index.js'))).toBe(true);

    const mainEntry = bundle.entries['main-pkg']!;
    expect(bundle.requires[mainEntry]?.['dep-pkg']).toBeTruthy();
    expect(bundle.requires[mainEntry]?.['./cycle-a']).toBeTruthy();
    expect(bundle.requires[mainEntry]?.['./cycle-b']).toBeTruthy();
    expect(bundle.failures[mainEntry]).toEqual({});

    const warnings = resolution.warnings.join('\n');
    expect(warnings).toContain('Requestly npm package "main-pkg@2.3.4" is installed and will be bundled');
    expect(warnings).toContain('requires blocked built-in "fs"');
    expect(warnings).toContain('requires blocked built-in "net"');
    expect(warnings).toContain('bad-syntax');
    expect(warnings).toContain('native addon');
    expect(warnings).toContain('Requestly package "needs-fs@1.0.0" requires blocked built-in "fs"');
    expect(resolution.errors.length).toBeGreaterThan(0);
    expect(resolution.bundle.packages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'main-pkg', version: '2.3.4' }),
        expect.objectContaining({ name: '@scope/tool', version: '0.9.1' }),
        expect.objectContaining({ name: 'nested-dep', version: '4.5.6' }),
      ]),
    );
  });

  it('enforces bundle module/depth/source limits with clear errors', () => {
    const modulesRoot = createFixtureNodeModules();
    const limited: BundleRequestlyPackagesOptions = {
      nodeModulesRoots: [modulesRoot],
      maxModules: 1,
    };
    const result = bundleRequestlyPackages(['main-pkg'], limited);
    expect(result.resolved[0]).toMatchObject({ status: 'error' });
    expect(result.resolved[0]?.reason).toMatch(/module limit/i);
    expect(result.bundle.entries['main-pkg']).toBeUndefined();
  });

  it('executes bundled packages identically in-process, browser-style worker wrapper and Node worker', async () => {
    const modulesRoot = createFixtureNodeModules();
    const resolution = bundleRequestlyPackages(
      ['main-pkg', '@scope/tool', 'stream-user', 'needs-fs', 'bad-syntax', 'native-addon'],
      { nodeModulesRoots: [modulesRoot] },
    );
    const bundle: RequestlyModuleBundle = resolution.bundle;
    const source = `
      const main = require('main-pkg');
      const mainAgain = require('main-pkg');
      const tool = require('@scope/tool');
      const streamUser = require('stream-user');
      const out = {
        same: main === mainAgain,
        dep: main.dep.value,
        depName: main.dep.name,
        nestedRoot: main.nested.version,
        nestedScoped: tool.nested.version,
        scopedName: tool.name,
        scopedMeta: tool.meta.scope,
        scopedFile: tool.filename,
        scopedDir: tool.dirname,
        sha: main.sha,
        b64: main.b64,
        cycleA: main.cycleA.name + ':' + main.cycleA.bName,
        cycleB: main.cycleB.name + ':' + main.cycleB.aName + ':' + main.cycleB.aPartial,
        cycleAB: main.a.bName + ':' + main.b.aName,
        cached: main.sameCached,
        shebang: main.shebang,
        filename: main.filename,
        dirname: main.dirname,
        thisIsExports: main.thisIsExports,
        streamText: streamUser.text,
        streamDecoded: streamUser.decoded,
      };
      for (const [key, name] of [['fsPkg', 'needs-fs'], ['badSyntax', 'bad-syntax'], ['native', 'native-addon']]) {
        try {
          require(name);
          out[key] = 'LOADED';
        } catch (error) {
          out[key] = error.message;
        }
      }
      rq.variables.set('out', out);
      console.log('out', JSON.stringify(out));
    `;
    const expectedSha = createHash('sha256').update('hello').digest('hex');

    const inProcess = await runApiScripts(scriptInput(source, { bundledModules: bundle }));
    expect(inProcess.error).toBeNull();
    const inProcessOut = inProcess.variables.runtime.find((op) => op.key === 'out')?.value as Record<string, unknown>;
    expect(inProcessOut).toMatchObject({
      same: true,
      dep: 42,
      depName: 'dep-pkg',
      nestedRoot: 'root-1.0.0',
      nestedScoped: 'scoped-4.5.6',
      scopedName: '@scope/tool',
      scopedMeta: 'ok',
      scopedFile: '/node_modules/@scope/tool/lib/index.js',
      scopedDir: '/node_modules/@scope/tool/lib',
      sha: expectedSha,
      b64: 'aGk=',
      cycleA: 'cycle-a:cycle-b',
      cycleB: 'cycle-b:cycle-a:true',
      cycleAB: 'b:a',
      cached: true,
      shebang: 'shebang-ok',
      filename: '/node_modules/main-pkg/lib/index.js',
      dirname: '/node_modules/main-pkg/lib',
      thisIsExports: true,
      streamText: 'HELLO WÖRLD',
      streamDecoded: 'hö',
    });
    expect(String(inProcessOut['fsPkg'])).toContain('fs');
    expect(String(inProcessOut['fsPkg'])).toContain('blocked in the API script sandbox');
    expect(String(inProcessOut['badSyntax'])).toContain('Syntax error');
    expect(String(inProcessOut['native'])).toContain('native addon');
    expect(JSON.stringify(inProcessOut)).not.toContain(modulesRoot);

    const browserStyle = await runApiScripts(
      scriptInput(source, { bundledModules: bundle, evaluate: evaluateBrowserStyle }),
    );
    expect(browserStyle.error).toBeNull();
    const browserOut = browserStyle.variables.runtime.find((op) => op.key === 'out')?.value;
    expect(browserOut).toEqual(inProcessOut);

    const nodeWorker = await runApiScriptsIsolated(
      scriptInput(source, { bundledModules: bundle }),
      { timeoutMs: 3_000, hardTimeoutMs: 6_000 },
    );
    expect(nodeWorker.error).toBeNull();
    const workerOut = nodeWorker.variables.runtime.find((op) => op.key === 'out')?.value;
    expect(workerOut).toEqual(inProcessOut);
  });

  it('blocks constructor-chain host process access and dynamic imports in the Node worker', async () => {
    const modulesRoot = createFixtureNodeModules();
    const resolution = bundleRequestlyPackages(['main-pkg'], {
      nodeModulesRoots: [modulesRoot],
    });
    const result = await runApiScriptsIsolated(
      scriptInput(
        `
          const pkg = require('main-pkg');
          let processType = 'missing';
          try {
            const escaped = Function('return process')();
            processType = typeof escaped;
          } catch (error) {
            processType = 'blocked:' + error.message;
          }
          let importResult = 'unknown';
          try {
            const fsModule = await import('node:fs');
            importResult = typeof fsModule.readFileSync;
          } catch (error) {
            importResult = 'blocked:' + error.message;
          }
          rq.variables.set('processType', processType);
          rq.variables.set('importResult', importResult);
          rq.variables.set('pkgValue', pkg.dep.value);
        `,
        { bundledModules: resolution.bundle },
      ),
      { timeoutMs: 3_000, hardTimeoutMs: 6_000 },
    );
    expect(result.error).toBeNull();
    const values = Object.fromEntries(
      result.variables.runtime
        .filter((op) => op.kind === 'set')
        .map((op) => [op.key, op.value]),
    );
    expect(values['pkgValue']).toBe(42);
    expect(values['processType']).toBe('undefined');
    expect(String(values['importResult'])).toContain('Dynamic imports are disabled');
  });

  it('imports Requestly scripts with resolved npm packages and reports accurate warnings', async () => {
    const modulesRoot = createFixtureNodeModules();
    const document = JSON.stringify({
      meta: { version: '1.1.0' },
      records: [
        { id: 'col_npm', type: 'collection', name: 'Npm packages' },
        {
          id: 'req_npm',
          type: 'api',
          parentId: 'col_npm',
          name: 'Use npm',
          data: {
            type: 'http',
            request: { method: 'GET', url: 'https://api.test/npm' },
            scripts: {
              preRequest: `
                const helper = require('custom-user');
                const main = require('main-pkg');
                const tool = require('@scope/tool');
                try { require('needs-fs'); } catch (error) { console.log('fs error', error.message); }
                try { require('bad-syntax'); } catch (error) { console.log('syntax error', error.message); }
                rq.variables.set('value', helper.value);
                rq.variables.set('main', main.dep.value);
                rq.variables.set('tool', tool.nested.version);
              `,
            },
          },
        },
      ],
      packages: [
        {
          name: 'custom-user',
          content: `
            const tool = require('@scope/tool');
            module.exports = { value: tool.name + ':' + tool.meta.scope };
          `,
        },
      ],
    });
    const specifiers = collectRequestlyPackageSpecifiersFromDocument(document);
    expect(specifiers.sort()).toEqual(
      ['@scope/tool', 'bad-syntax', 'main-pkg', 'needs-fs'].sort(),
    );
    const resolution = bundleRequestlyPackages(specifiers, {
      nodeModulesRoots: [modulesRoot],
    });
    const result = importRequestly(document, {
      trustScripts: true,
      packageResolution: resolution,
    });
    const warnings = result.warnings.join('\n');
    expect(warnings).toContain('Requestly npm package "main-pkg@2.3.4" is installed and will be bundled');
    expect(warnings).toContain('requires blocked built-in "fs"');
    expect(warnings).toContain('bad-syntax');
    expect(warnings).not.toMatch(/requires "main-pkg".*not available/);
    expect(warnings).not.toContain('custom package "custom-user" was not required');
    expect(result.packageResolution).toBe(resolution);

    const collection = result.collections[0];
    const request = collection.items[0];
    if (request.kind !== 'request') throw new Error('expected request');
    expect(request.scripts.preRequest).toContain("require('main-pkg')");
    expect(request.scripts.preRequest).toContain('__htkRequestlyRequire("custom-user")');

    const runSource = request.scripts.preRequest;
    const inProcess = await runApiScripts(
      scriptInput(runSource, { bundledModules: resolution.bundle }),
    );
    expect(inProcess.error).toBeNull();
    const values = Object.fromEntries(
      inProcess.variables.runtime
        .filter((op) => op.kind === 'set')
        .map((op) => [op.key, op.value]),
    );
    expect(values['value']).toBe('@scope/tool:ok');
    expect(values['main']).toBe(42);
    expect(values['tool']).toBe('scoped-4.5.6');
    expect(inProcess.logs.map((log) => log.message).join('\n')).toContain('blocked in the API script sandbox');
    expect(inProcess.logs.map((log) => log.message).join('\n')).toContain('Syntax error');

    const browserStyle = await runApiScripts(
      scriptInput(runSource, {
        bundledModules: resolution.bundle,
        evaluate: evaluateBrowserStyle,
      }),
    );
    expect(browserStyle.error).toBeNull();
    expect(
      browserStyle.variables.runtime.find((op) => op.key === 'value')?.value,
    ).toBe('@scope/tool:ok');

    const nodeWorker = await runApiScriptsIsolated(
      scriptInput(runSource, { bundledModules: resolution.bundle }),
      { timeoutMs: 3_000, hardTimeoutMs: 6_000 },
    );
    expect(nodeWorker.error).toBeNull();
    expect(nodeWorker.variables.runtime.find((op) => op.key === 'tool')?.value).toBe(
      'scoped-4.5.6',
    );
  });
});

describe('Requestly package manager (Electron main)', () => {
  interface SpawnCall {
    command: string;
    args: readonly string[];
    options: { shell?: boolean; cwd?: string; env?: NodeJS.ProcessEnv };
  }

  function createFakeSpawn(options?: { exitCode?: number; stderr?: string; hang?: boolean }) {
    const calls: SpawnCall[] = [];
    const children: Array<RequestlyPackageChildProcess & { killed: boolean }> = [];
    const spawnFake: RequestlyPackageSpawn = (command, args, spawnOptions) => {
      calls.push({ command, args: [...args], options: spawnOptions });
      const emitter = new EventEmitter();
      const child = emitter as unknown as RequestlyPackageChildProcess & {
        killed: boolean;
        emit: EventEmitter['emit'];
      };
      child.killed = false;
      const stdout = new EventEmitter();
      const stderr = new EventEmitter();
      child.stdout = stdout;
      child.stderr = stderr;
      child.kill = (signal?: string) => {
        child.killed = true;
        queueMicrotask(() => child.emit('close', null, signal ?? 'SIGTERM'));
        return true;
      };
      children.push(child);
      const finish = () => {
        const prefixIndex = args.indexOf('--prefix');
        const prefix = prefixIndex >= 0 ? args[prefixIndex + 1] : undefined;
        if (options?.hang) return;
        if (prefix) {
          if (args[0] === 'install') {
            const specs = args.slice(args.indexOf('--ignore-scripts') + 1);
            for (const spec of specs) {
              const versionIndex = spec.startsWith('@')
                ? spec.indexOf('@', 1)
                : spec.indexOf('@');
              const name = versionIndex >= 0 ? spec.slice(0, versionIndex) : spec;
              const version = versionIndex >= 0 ? spec.slice(versionIndex + 1) : '1.0.0';
              const packageDir = path.join(prefix, 'node_modules', ...name.split('/'));
              fs.mkdirSync(packageDir, { recursive: true });
              fs.writeFileSync(
                path.join(packageDir, 'package.json'),
                JSON.stringify({ name, version, main: 'index.js' }),
              );
              fs.writeFileSync(
                path.join(packageDir, 'index.js'),
                `module.exports = { name: ${JSON.stringify(name)}, version: ${JSON.stringify(version)} };\n`,
              );
            }
          } else if (args[0] === 'uninstall') {
            const name = args[args.length - 1]!;
            fs.rmSync(path.join(prefix, 'node_modules', ...name.split('/')), {
              recursive: true,
              force: true,
            });
          }
        }
        stdout.emit('data', Buffer.from(`fake npm ${args[0]} ok\n`));
        if (options?.stderr) stderr.emit('data', Buffer.from(options.stderr));
        child.emit('close', options?.exitCode ?? 0, null);
      };
      queueMicrotask(finish);
      return child;
    };
    return { spawnFake, calls, children };
  }

  it('lists installed versions, installs with consent via argv/no shell, validates names and removes packages', async () => {
    const managedBase = makeTempRoot('htk-requestly-managed-');
    const fake = createFakeSpawn();
    const manager = new RequestlyPackageManager({
      baseDir: managedBase,
      npmCommand: process.execPath,
      spawn: fake.spawnFake,
    });

    const emptyState = await manager.state();
    expect(emptyState.installed).toEqual([]);
    expect(emptyState.npmAvailable).toBe(true);
    expect(emptyState.directory).toBe(path.join(managedBase, 'node_modules'));

    const denied = await manager.install(['cheerio@1.0.0'], false);
    expect(denied.ok).toBe(false);
    expect(denied.error).toContain('consent');
    expect(fake.calls).toHaveLength(0);

    const injected = await manager.install(['cheerio; rm -rf /'], true);
    expect(injected.ok).toBe(false);
    expect(injected.error).toContain('Invalid package specifier');
    expect(fake.calls).toHaveLength(0);

    const installed = await manager.install(
      ['gamma@1.2.3', '@scope/delta@2.0.0'],
      true,
    );
    expect(installed.ok).toBe(true);
    expect(installed.error).toBeUndefined();
    expect(fake.calls).toHaveLength(1);
    const call = fake.calls[0]!;
    expect(call.command).toBe(process.execPath);
    expect(call.options.shell).toBe(false);
    expect(call.args).toEqual([
      'install',
      '--prefix',
      managedBase,
      '--no-audit',
      '--no-fund',
      '--ignore-scripts',
      'gamma@1.2.3',
      '@scope/delta@2.0.0',
    ]);
    expect(installed.state.installed).toEqual([
      { name: '@scope/delta', version: '2.0.0' },
      { name: 'gamma', version: '1.2.3' },
    ]);
    expect(fs.existsSync(path.join(managedBase, 'package.json'))).toBe(true);

    const resolution = await manager.resolve(['gamma', '@scope/delta']);
    expect(resolution.resolved).toEqual([
      expect.objectContaining({ specifier: 'gamma', status: 'bundled', version: '1.2.3' }),
      expect.objectContaining({
        specifier: '@scope/delta',
        status: 'bundled',
        version: '2.0.0',
      }),
    ]);

    const removed = await manager.remove('gamma');
    expect(removed.ok).toBe(true);
    expect(fake.calls[1]!.args).toEqual([
      'uninstall',
      '--prefix',
      managedBase,
      '--no-audit',
      '--no-fund',
      '--ignore-scripts',
      'gamma',
    ]);
    expect(removed.state.installed).toEqual([{ name: '@scope/delta', version: '2.0.0' }]);

    const notInstalled = await manager.remove('missing-pkg');
    expect(notInstalled.ok).toBe(false);
    expect(notInstalled.error).toContain('not installed');
    const badRemoval = await manager.remove('../outside');
    expect(badRemoval.ok).toBe(false);
    expect(fake.calls).toHaveLength(2);
  });

  it('bundles packages from an existing persisted node_modules directory and removes it', async () => {
    const managedBase = makeTempRoot('htk-requestly-managed-');
    const fixtureModules = createFixtureNodeModules();
    const fake = createFakeSpawn();
    const manager = new RequestlyPackageManager({
      baseDir: managedBase,
      npmCommand: process.execPath,
      spawn: fake.spawnFake,
    });

    const added = await manager.addDirectory(fixtureModules);
    expect(added.extraDirectories).toEqual([fs.realpathSync(fixtureModules)]);
    const configPath = path.join(managedBase, 'config.json');
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8'))).toMatchObject({
      version: 1,
      extraDirectories: [fs.realpathSync(fixtureModules)],
    });

    const reloaded = new RequestlyPackageManager({
      baseDir: managedBase,
      npmCommand: process.execPath,
      spawn: fake.spawnFake,
    });
    expect((await reloaded.state()).extraDirectories).toEqual([
      fs.realpathSync(fixtureModules),
    ]);
    const resolution = await reloaded.resolve(['main-pkg']);
    expect(resolution.resolved[0]).toMatchObject({
      specifier: 'main-pkg',
      status: 'bundled',
      packageName: 'main-pkg',
      version: '2.3.4',
    });
    const projectDir = path.dirname(fixtureModules);
    await expect(reloaded.addDirectory(projectDir)).resolves.toMatchObject({
      extraDirectories: [fs.realpathSync(fixtureModules)],
    });
    await expect(reloaded.addDirectory(path.join(managedBase, 'missing'))).rejects.toThrow(
      /does not exist/i,
    );

    const cleared = await reloaded.removeDirectory(fixtureModules);
    expect(cleared.extraDirectories).toEqual([]);
  });

  it('reports npm failures and kills an active child on dispose/shutdown', async () => {
    const managedBase = makeTempRoot('htk-requestly-managed-');
    const failing = createFakeSpawn({ exitCode: 1, stderr: 'registry unavailable' });
    const failingManager = new RequestlyPackageManager({
      baseDir: managedBase,
      npmCommand: process.execPath,
      spawn: failing.spawnFake,
    });
    const failed = await failingManager.install(['lodash@4.17.21'], true);
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain('npm exited with code 1');
    expect(failed.output).toContain('registry unavailable');

    const hanging = createFakeSpawn({ hang: true });
    const hangingManager = new RequestlyPackageManager({
      baseDir: makeTempRoot('htk-requestly-managed-'),
      npmCommand: process.execPath,
      spawn: hanging.spawnFake,
      timeoutMs: 5_000,
    });
    const pending = hangingManager.install(['lodash@4.17.21'], true);
    await vi.waitFor(() => expect(hanging.calls).toHaveLength(1));
    hangingManager.dispose();
    const disposed = await pending;
    expect(disposed.ok).toBe(false);
    expect(disposed.error).toContain('terminated');
    expect(hanging.children[0]?.killed).toBe(true);
  });
});
