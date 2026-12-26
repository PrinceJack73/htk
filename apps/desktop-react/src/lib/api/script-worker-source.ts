/**
 * Builds the ES module source evaluated by the browser Web Worker sandbox.
 *
 * Kept in a small shared module so tests can verify the exact browser-style
 * module wrapper (parameters, strict mode, top-level await/return support)
 * without booting a real Web Worker.
 */
export function buildScriptModuleSource(source: string, paramNames: string[]): string {
  return (
    `export default async function(${paramNames.join(', ')}) {\n` +
    `"use strict";\n` +
    `${source}\n` +
    `//# sourceURL=htk-api-script.js\n` +
    `}\n`
  );
}
