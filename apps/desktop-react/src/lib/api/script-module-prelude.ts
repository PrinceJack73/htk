/**
 * Builds the in-sandbox module prelude for bundled Requestly npm packages.
 *
 * Package sources are embedded as CommonJS factory functions inside the same
 * Blob module / AsyncFunction wrapper as the user script. No eval or host
 * filesystem access is needed; the runtime loader in script-require.ts owns
 * the virtual module cache and resolves only the pre-bound dependency map.
 */
import type { RequestlyModuleBundle } from '@shared/requestly-packages';

export function buildBundledModulePrelude(bundle: RequestlyModuleBundle): string {
  const modules = Object.values(bundle.modules).filter(
    (entry) => entry.format === 'commonjs',
  );
  if (modules.length === 0) return '';
  const definitions = modules
    .map(
      (entry) =>
        `    ${JSON.stringify(entry.id)}: function (module, exports, require, __filename, __dirname) {\n${entry.source}\n    }`,
    )
    .join(',\n');
  return [
    '/* htk:requestly-npm-modules */',
    ';(function () {',
    '  if (typeof require !== "function" || typeof require.__htkRegisterBundledFactories !== "function") return;',
    '  require.__htkRegisterBundledFactories({',
    definitions,
    '  });',
    '})();',
  ].join('\n');
}
