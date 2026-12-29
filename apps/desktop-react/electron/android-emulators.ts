import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AndroidEmulator } from '../shared/contract';

// The virtual devices set up on this computer, read from Android's own files,
// and starting one with the Android SDK's emulator.

/** How long to watch a new emulator for an immediate failure. */
const EARLY_EXIT_MS = 4000;

export function sdkDirectories(): string[] {
  const home = os.homedir();
  return [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk'),
    path.join(home, 'Library', 'Android', 'sdk'),
    path.join(home, 'Android', 'Sdk'),
  ].filter((directory): directory is string => Boolean(directory));
}

/** A program inside the first Android SDK that has it. */
export async function findSdkTool(folder: string, name: string): Promise<string | null> {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  for (const sdk of sdkDirectories()) {
    const candidate = path.join(sdk, folder, exe);
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // Not in this SDK location.
    }
  }
  return null;
}

function avdDirectory(): string {
  if (process.env.ANDROID_AVD_HOME) return process.env.ANDROID_AVD_HOME;
  const user =
    process.env.ANDROID_USER_HOME ||
    (process.env.ANDROID_EMULATOR_HOME ?? path.join(os.homedir(), '.android'));
  return path.join(user, 'avd');
}

function parseIni(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const index = line.indexOf('=');
    if (index > 0) values[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return values;
}

/** "14" from an image path such as `system-images/android-34/google_apis/x86_64/`. */
export function releaseFromImage(image: string): string {
  const api = Number(/android-(\d+)/.exec(image)?.[1] ?? 0);
  if (api >= 33) return String(api - 20);
  if (api >= 31) return '12';
  return api >= 28 ? String(api - 19) : '';
}

export async function listEmulators(directory = avdDirectory()): Promise<AndroidEmulator[]> {
  const files = await fs.readdir(directory).catch(() => [] as string[]);
  const found = await Promise.all(
    files
      .filter((file) => file.endsWith('.ini'))
      .map(async (file): Promise<AndroidEmulator | null> => {
        const name = file.slice(0, -'.ini'.length);
        try {
          const pointer = parseIni(await fs.readFile(path.join(directory, file), 'utf8'));
          const data = pointer.path || path.join(directory, `${name}.avd`);
          const config = parseIni(await fs.readFile(path.join(data, 'config.ini'), 'utf8'));
          const image = config['image.sysdir.1'] ?? '';
          return {
            id: name,
            name: config['avd.ini.displayname'] || name.replace(/_/g, ' '),
            release: releaseFromImage(image),
            playStore: config['PlayStore.enabled'] === 'true' || image.includes('playstore'),
            starting: false,
          };
        } catch {
          return null; // Deleted or half-created.
        }
      }),
  );
  return found
    .filter((emulator) => emulator !== null)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Starts an emulator that keeps running after HTK quits. Resolves once it has
 * stayed up for a moment, and rejects with its own error if it exits instead.
 */
export async function launchEmulator(
  executable: string,
  name: string,
  onExit: () => void,
): Promise<void> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'htk-emulator-'));
  const logPath = path.join(directory, 'emulator.log');
  const log = await fs.open(logPath, 'w');
  try {
    const child = spawn(executable, ['-avd', name], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', log.fd, log.fd],
    });
    child.unref();
    const exited = new Promise<string>((resolve) => {
      child.once('error', (error) => resolve(error.message));
      child.once('exit', () => resolve(''));
    });
    void exited.then(() => {
      onExit();
      void fs.rm(directory, { recursive: true, force: true }).catch(() => undefined);
    });
    let timer: NodeJS.Timeout | undefined;
    const early = await Promise.race([
      exited.then(async (message) => {
        const output = await fs.readFile(logPath, 'utf8').catch(() => '');
        return message || failureReason(output);
      }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), EARLY_EXIT_MS);
      }),
    ]);
    clearTimeout(timer);
    if (early !== null) throw new Error(`The emulator did not start: ${early}`);
  } finally {
    await log.close();
  }
}

/** The emulator's own explanation, from its last error line. */
export function failureReason(output: string): string {
  const errors = output
    .split(/\r?\n/)
    .filter((line) => /\b(ERROR|FATAL|PANIC)\b/.test(line))
    .map((line) => line.replace(/^.*?\b(ERROR|FATAL|PANIC)\b[\s:|]*/, '').trim())
    .filter(Boolean);
  return errors.at(-1) ?? 'open it from Android Studio to see why.';
}
