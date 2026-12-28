import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Resolve the HTK app icon for the current platform.
 *
 * Packaged builds get the icon from `extraResources`; development runs use the
 * icons in `apps/desktop-react/build/`. Returns undefined when no icon exists
 * so callers can keep Electron's fallback.
 */
export function appIconPath(): string | undefined {
  const candidates: string[] = [];
  const resources =
    typeof process.resourcesPath === 'string' ? process.resourcesPath : '';
  if (resources) {
    if (process.platform === 'win32') {
      candidates.push(path.join(resources, 'icon.ico'));
    } else {
      candidates.push(path.join(resources, 'icons', '512x512.png'));
    }
  }
  const appPath = app.getAppPath();
  if (process.platform === 'win32') {
    candidates.push(path.join(appPath, 'build', 'icon.ico'));
  } else {
    candidates.push(path.join(appPath, 'build', 'icons', '512x512.png'));
  }
  // Fallbacks keep development working even if the platform asset is absent.
  candidates.push(path.join(appPath, 'build', 'icon.ico'));
  candidates.push(path.join(appPath, 'build', 'icons', '512x512.png'));

  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Try the next candidate.
    }
  }
  return undefined;
}
