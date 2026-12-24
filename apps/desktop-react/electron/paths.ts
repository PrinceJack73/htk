import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Root of the durable desktop/daemon state directory (`~/.htk`). */
export function dataDirectory(): string {
  return path.join(os.homedir(), '.htk');
}

export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/**
 * Resolve a user-supplied relative document name under `~/.htk`.
 *
 * Accepts nested relative paths (`api/state.json`) but rejects absolute paths,
 * drive letters, null bytes, `.`/`..` traversal and anything that would resolve
 * outside the data directory.
 */
export function safeDataPath(name: string): string {
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error('A file name is required');
  }
  if (name.includes('\0')) {
    throw new Error('File name contains an invalid character');
  }
  // Treat Windows separators as separators on every platform so a crafted
  // name cannot escape on Windows or surprise us on POSIX.
  const normalized = name.replace(/\\/g, '/');
  if (
    normalized.startsWith('/') ||
    /^[A-Za-z]:/.test(normalized) ||
    path.posix.isAbsolute(normalized)
  ) {
    throw new Error('File name must be relative to the HTK data directory');
  }
  const segments = normalized.split('/');
  if (segments.some((segment) => segment === '..')) {
    throw new Error('File name must not contain path traversal');
  }

  const root = dataDirectory();
  const resolved = path.resolve(root, normalized);
  if (resolved === root) {
    throw new Error('File name must identify a file inside the HTK data directory');
  }
  const rootWithSep = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  if (!resolved.startsWith(rootWithSep)) {
    throw new Error('File name escapes the HTK data directory');
  }
  return resolved;
}

/** Write a file atomically via a sibling temporary file + rename. */
export async function atomicWriteFile(
  filePath: string,
  data: string | Uint8Array,
  mode = 0o600,
): Promise<void> {
  const directory = path.dirname(filePath);
  await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  const base = path.basename(filePath);
  const tempPath = path.join(
    directory,
    `.${base}.${process.pid}.${Date.now().toString(36)}.${Math.random()
      .toString(36)
      .slice(2)}.tmp`,
  );
  try {
    await fs.promises.writeFile(tempPath, data, { mode });
    await fs.promises.rename(tempPath, filePath);
  } catch (error) {
    try {
      await fs.promises.unlink(tempPath);
    } catch {
      // Temp file may not have been created.
    }
    throw error;
  }
}

export async function writeJsonAtomic(
  filePath: string,
  value: unknown,
  mode = 0o600,
): Promise<void> {
  await atomicWriteFile(filePath, `${JSON.stringify(value, null, 2)}\n`, mode);
}

/** Synchronous JSON read for startup state; null when absent or malformed. */
export function readJsonFileSync(filePath: string): unknown {
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function asFiniteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}
