/**
 * Renderer-side helpers that ask the Electron main process to resolve
 * Requestly npm packages from the managed node_modules directory.
 */
import {
  collectRequestlyPackageSpecifiersFromDocument,
  createEmptyRequestlyModuleBundle,
  extractRequestlyRequireSpecifiers,
  isRequestlyBuiltin,
  isRequestlyRelativeSpecifier,
  REQUESTLY_PACKAGE_LIMITS,
  type RequestlyModuleBundle,
  type RequestlyPackageResolution,
} from '@shared/requestly-packages';

export interface RequestlyPackagesBridgeLike {
  resolve: (specifiers: string[]) => Promise<RequestlyPackageResolution>;
}

function bridge(): RequestlyPackagesBridgeLike | null {
  if (typeof window === 'undefined') return null;
  const api = window.htk?.requestlyPackages;
  if (!api || typeof api.resolve !== 'function') return null;
  return api;
}

export function collectRequestlyPackageSpecifiersFromSources(
  sources: string[],
  limit = REQUESTLY_PACKAGE_LIMITS.maxSpecifiers,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    for (const raw of extractRequestlyRequireSpecifiers(source)) {
      if (result.length >= limit) return result;
      const specifier = raw.trim();
      if (!specifier || seen.has(specifier)) continue;
      if (isRequestlyRelativeSpecifier(specifier) || isRequestlyBuiltin(specifier)) continue;
      seen.add(specifier);
      result.push(specifier);
    }
  }
  return result;
}

export async function resolveRequestlyDocumentPackages(
  documentText: string,
): Promise<RequestlyPackageResolution | null> {
  const specifiers = collectRequestlyPackageSpecifiersFromDocument(documentText);
  if (specifiers.length === 0) return null;
  const api = bridge();
  if (!api) return null;
  return api.resolve(specifiers);
}

export async function resolveRequestlyScriptModules(
  sources: string[],
): Promise<RequestlyModuleBundle | undefined> {
  const specifiers = collectRequestlyPackageSpecifiersFromSources(sources);
  if (specifiers.length === 0) return undefined;
  const api = bridge();
  if (!api) return undefined;
  try {
    const resolution = await api.resolve(specifiers);
    return resolution.bundle;
  } catch (error) {
    const bundle = createEmptyRequestlyModuleBundle();
    const message = `Requestly package resolution failed: ${error instanceof Error ? error.message : String(error)}`;
    for (const specifier of specifiers) bundle.errors[specifier] = message;
    return bundle;
  }
}
