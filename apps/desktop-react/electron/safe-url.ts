import { shell } from 'electron';

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

/** Validate an external URL before handing it to the OS browser handler. */
export function validateExternalUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('A URL is required');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`Unsupported URL scheme: ${parsed.protocol}`);
  }
  return parsed.toString();
}

export async function openExternalUrl(rawUrl: string): Promise<void> {
  const safeUrl = validateExternalUrl(rawUrl);
  await shell.openExternal(safeUrl);
}
