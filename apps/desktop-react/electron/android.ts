import { createHash, X509Certificate } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { AndroidActionResult, AndroidDevice, AndroidDeviceList } from '../shared/contract';
import { findSdkTool, launchEmulator, listEmulators } from './android-emulators';
import { describeError } from './paths';
import { runCommand, type CommandResult } from './system';

// Captures an Android emulator or rooted device over adb: HTK's certificate is
// added to the system certificates (until the device restarts) and the device's
// proxy is pointed at HTK. Everything needed to undo it is kept on the device,
// so a crash or restart of this app never strands one.

export type Run = (executable: string, args: string[], timeoutMs?: number) => Promise<CommandResult>;

/** The device's end of the tunnel; unusual, so it can't replace Metro's 8081. */
const DEVICE_PORT = 18581;
const DEVICE_PROXY = `127.0.0.1:${DEVICE_PORT}`;
/** The proxy to put back. Its presence means HTK is capturing the device. */
const MARKER = 'htk_previous_proxy';
const NO_PROXY = ':0';
const REMOTE_DIR = '/data/local/tmp/htk';
const SYSTEM_CERTS = '/system/etc/security/cacerts';
/** Where Android 14 and later read system certificates from. */
const APEX_CERTS = '/apex/com.android.conscrypt/cacerts';
const ANDROID_17 = 37;
const QUIT_TIMEOUT_MS = 10_000;

const INFO_SCRIPT = [
  'echo sdk=$(getprop ro.build.version.sdk)',
  'echo release=$(getprop ro.build.version.release)',
  'echo model=$(getprop ro.product.model)',
  'echo avd=$(getprop ro.boot.qemu.avd_name)',
  'echo avd_old=$(getprop ro.kernel.qemu.avd_name)',
  'echo qemu=$(getprop ro.kernel.qemu)$(getprop ro.boot.qemu)',
  'echo debuggable=$(getprop ro.debuggable)',
  'echo booted=$(getprop sys.boot_completed)',
  'echo su=$(command -v su)',
  'echo proxy=$(settings get global http_proxy)',
  `echo marker=$(settings get global ${MARKER})`,
].join('; ');

/** Runs `mount`/`umount` where every app sees it, not only in adb's own view. */
const IN_EVERY_APP = `
in_every_app() {
  for zygote in $(pidof zygote64) $(pidof zygote); do
    for pid in $zygote $(ps -A -o PID,PPID | while read child parent; do [ "$parent" = "$zygote" ] && echo $child; done); do
      nsenter --mount=/proc/$pid/ns/mnt -- "$@" 2>/dev/null &
    done
  done
  wait
}`;

export function installScript(hash: string): string {
  return `set -e
SYSTEM=${SYSTEM_CERTS}
APEX=${APEX_CERTS}
STAGING=${REMOTE_DIR}/merged
${IN_EVERY_APP}
if [ ! -f $SYSTEM/${hash}.0 ] || ! cmp -s ${REMOTE_DIR}/ca.pem $SYSTEM/${hash}.0; then
  rm -rf $STAGING
  mkdir -p -m 700 $STAGING
  if [ -d $APEX ]; then cp $APEX/* $STAGING/; else cp $SYSTEM/* $STAGING/; fi
  mount -t tmpfs tmpfs $SYSTEM
  cp $STAGING/* $SYSTEM/
  cp ${REMOTE_DIR}/ca.pem $SYSTEM/${hash}.0
  rm -rf $STAGING
  chown root:root $SYSTEM/*
  chmod 755 $SYSTEM
  chmod 644 $SYSTEM/*
  chcon u:object_r:system_file:s0 $SYSTEM $SYSTEM/*
  if [ -d $APEX ]; then in_every_app /system/bin/mount --bind $SYSTEM $APEX; fi
fi
if [ -d $APEX ]; then
  nsenter --mount=/proc/$(pidof zygote64 || pidof zygote)/ns/mnt -- /system/bin/ls $APEX/${hash}.0 >/dev/null
else
  ls $SYSTEM/${hash}.0 >/dev/null
fi
echo HTK_OK
`;
}

export function removeScript(hash: string): string {
  return `SYSTEM=${SYSTEM_CERTS}
APEX=${APEX_CERTS}
${IN_EVERY_APP}
tries=0
while [ -f $SYSTEM/${hash}.0 ] && [ $tries -lt 5 ]; do
  if [ -d $APEX ]; then in_every_app /system/bin/umount $APEX; fi
  umount $SYSTEM || umount -l $SYSTEM
  tries=$((tries + 1))
done
rm -rf ${REMOTE_DIR}
[ -f $SYSTEM/${hash}.0 ] || echo HTK_OK
`;
}

/** Android's file name for a certificate: OpenSSL's old (MD5) subject hash. */
export function subjectHash(pem: string): string {
  const der = new X509Certificate(pem).raw;
  const at = (offset: number) => {
    let length = der[offset + 1];
    let start = offset + 2;
    if (length & 0x80) {
      const bytes = length & 0x7f;
      length = der.readUIntBE(start, bytes);
      start += bytes;
    }
    return { start, end: start + length };
  };
  // Certificate > TBSCertificate > [version], serial, algorithm, issuer, validity, subject
  let offset = at(at(0).start).start;
  if (der[offset] === 0xa0) offset = at(offset).end;
  for (let skipped = 0; skipped < 4; skipped += 1) offset = at(offset).end;
  const digest = createHash('md5').update(der.subarray(offset, at(offset).end)).digest();
  return digest.readUInt32LE(0).toString(16).padStart(8, '0');
}

function parseInfo(output: string): Record<string, string> {
  const info: Record<string, string> = {};
  for (const line of output.split(/\r?\n/)) {
    const index = line.indexOf('=');
    if (index > 0) info[line.slice(0, index)] = line.slice(index + 1).trim();
  }
  return info;
}

const setting = (value: string | undefined) => (!value || value === 'null' ? '' : value);

export function parseDeviceList(output: string): { serial: string; state: string }[] {
  return output
    .split(/\r?\n/)
    .map((line) => /^(\S+)\s+(device|offline|unauthorized|authorizing|recovery|no permissions)\b/.exec(line))
    .filter((match) => match !== null)
    .map((match) => ({ serial: match[1], state: match[2] }));
}

async function findAdb(run: Run): Promise<string | null> {
  const found = await findSdkTool('platform-tools', 'adb');
  if (found) return found;
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb';
  return (await run(exe, ['version'])).ok ? exe : null;
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port, timeout: 2000 });
    const finish = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

export class AndroidCapture {
  private adbPath: string | null = null;
  /** Devices started by this run of the app, with the certificate to remove. */
  private readonly started = new Map<string, string>();
  private readonly busy = new Set<string>();
  /** Emulators started here that adb doesn't show yet. */
  private readonly starting = new Set<string>();

  constructor(
    private readonly run: Run = runCommand,
    private readonly locateAdb: (run: Run) => Promise<string | null> = findAdb,
    private readonly proxyReachable: (port: number) => Promise<boolean> = canConnect,
    private readonly emulators = {
      find: () => findSdkTool('emulator', 'emulator'),
      list: () => listEmulators(),
      launch: launchEmulator,
    },
  ) {}

  async list(): Promise<AndroidDeviceList> {
    this.adbPath ??= await this.locateAdb(this.run);
    const emulatorFound = (await this.emulators.find()) !== null;
    const nothing = { emulatorFound, devices: [], emulators: [], error: '' };
    if (!this.adbPath) return { ...nothing, adbFound: false };
    const listed = await this.run(this.adbPath, ['devices']);
    if (!listed.ok) {
      return { ...nothing, adbFound: true, error: listed.error ?? 'adb failed.' };
    }
    const devices = await Promise.all(
      parseDeviceList(listed.stdout).map(({ serial, state }) => this.describe(serial, state)),
    );
    const running = new Set(devices.map((device) => device.avd));
    for (const id of this.starting) if (running.has(id)) this.starting.delete(id);
    const emulators = emulatorFound ? await this.emulators.list() : [];
    return {
      adbFound: true,
      emulatorFound,
      // One that is still booting can't say which it is; its own row says "Starting".
      devices: devices.filter(
        (device) => !(this.starting.size > 0 && device.emulator && !device.avd),
      ),
      emulators: emulators
        .filter((emulator) => !running.has(emulator.id))
        .map((emulator) => ({ ...emulator, starting: this.starting.has(emulator.id) })),
      error: '',
    };
  }

  /** Starts one of this computer's emulators; it outlives HTK. */
  async startEmulator(id: string): Promise<AndroidActionResult> {
    if (this.starting.has(id)) return { ok: false, message: 'It is already starting.' };
    this.starting.add(id);
    try {
      const executable = await this.emulators.find();
      const emulator = (await this.emulators.list()).find((item) => item.id === id);
      if (!executable || !emulator) throw new Error('That emulator is no longer available.');
      await this.emulators.launch(executable, id, () => this.starting.delete(id));
      return {
        ok: true,
        message: `Starting ${emulator.name}. This can take a minute; then click Capture.`,
      };
    } catch (error) {
      this.starting.delete(id);
      return { ok: false, message: describeError(error) };
    }
  }

  async start(serial: string, proxyPort: number, caPath: string): Promise<AndroidActionResult> {
    return this.exclusive(serial, async () => {
      if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) {
        throw new Error('HTK did not report its proxy port.');
      }
      if (!(await this.proxyReachable(proxyPort))) {
        throw new Error(`HTK is not listening on 127.0.0.1:${proxyPort}.`);
      }
      const hash = subjectHash(await fs.readFile(caPath, 'utf8'));
      const device = await this.describe(serial, 'device');
      if (device.state === 'unavailable') throw new Error(device.detail);

      try {
        await this.installCertificate(serial, caPath, hash);
        await this.adb(serial, ['reverse', `tcp:${DEVICE_PORT}`, `tcp:${proxyPort}`]);
        const info = await this.info(serial);
        if (!setting(info.marker)) {
          const previous = setting(info.proxy) || NO_PROXY;
          await this.shell(serial, `settings put global ${MARKER} ${quote(previous)}`);
        }
        await this.shell(serial, `settings put global http_proxy ${DEVICE_PROXY}`);
      } catch (error) {
        await this.undo(serial, hash).catch(() => undefined);
        throw error;
      }
      this.started.set(serial, hash);
      return `Capturing ${device.name}. Close and reopen apps that were already running.`;
    });
  }

  async stop(serial: string, caPath: string): Promise<AndroidActionResult> {
    return this.exclusive(serial, async () => {
      // Without a certificate path (HTK's service is offline) the proxy still goes.
      const hash =
        this.started.get(serial) ??
        (await fs.readFile(caPath, 'utf8').then(subjectHash, () => null));
      const removed = await this.undo(serial, hash);
      this.started.delete(serial);
      return removed
        ? 'Stopped. The proxy and certificate were removed.'
        : 'Stopped. The proxy was removed; the certificate goes when the device restarts.';
    });
  }

  /** Undo every device started by this run; bounded so quitting never hangs. */
  async stopAll(): Promise<void> {
    if (this.started.size === 0) return;
    const undone = [...this.started].map(([serial, hash]) =>
      this.undo(serial, hash).catch(() => undefined),
    );
    this.started.clear();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(undone),
      new Promise((resolve) => {
        timer = setTimeout(resolve, QUIT_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  private async exclusive(
    serial: string,
    action: () => Promise<string>,
  ): Promise<AndroidActionResult> {
    if (this.busy.has(serial)) return { ok: false, message: 'This device is already busy.' };
    this.busy.add(serial);
    try {
      this.adbPath ??= await this.locateAdb(this.run);
      return { ok: true, message: await action() };
    } catch (error) {
      return { ok: false, message: describeError(error) };
    } finally {
      this.busy.delete(serial);
    }
  }

  private async describe(serial: string, adbState: string): Promise<AndroidDevice> {
    const device: AndroidDevice = {
      serial,
      name: serial,
      avd: '',
      release: '',
      emulator: serial.startsWith('emulator-'),
      state: 'unavailable',
      detail: '',
    };
    if (adbState === 'unauthorized' || adbState === 'authorizing') {
      return { ...device, detail: 'Allow USB debugging on the device, then refresh.' };
    }
    if (adbState === 'offline' && device.emulator) {
      return { ...device, detail: 'Still starting up.' };
    }
    if (adbState !== 'device') {
      return { ...device, detail: 'The device is not ready. Reconnect it, then refresh.' };
    }
    let info: Record<string, string>;
    try {
      info = await this.info(serial);
    } catch (error) {
      return { ...device, detail: describeError(error) };
    }
    device.emulator ||= info.qemu.includes('1');
    device.avd = info.avd || info.avd_old || '';
    device.name = (device.avd || info.model || serial).replace(/_/g, ' ');
    device.release = info.release;

    if (setting(info.marker)) {
      const tunnels = await this.run(this.adbPath!, ['-s', serial, 'reverse', '--list']);
      // Android drops the tunnel and the certificate together when it restarts.
      return tunnels.stdout.includes(`tcp:${DEVICE_PORT}`) && info.proxy === DEVICE_PROXY
        ? { ...device, state: 'capturing' }
        : {
            ...device,
            state: 'interrupted',
            detail:
              'Capture was interrupted, so this device may have no internet. Start again, or stop to restore it.',
          };
    }
    if (info.booted !== '1') return { ...device, detail: 'Still starting up.' };
    if (info.debuggable !== '1' && !info.su) {
      return {
        ...device,
        detail: device.emulator
          ? 'This emulator includes the Play Store, which blocks this. Create one with a "Google APIs" image instead.'
          : 'This phone is not rooted. Use the HTK companion app instead.',
      };
    }
    return {
      ...device,
      state: 'ready',
      detail:
        Number(info.sdk) >= ANDROID_17
          ? 'Some apps refuse on Android 17. Android 14 reads more of them.'
          : '',
    };
  }

  private async info(serial: string): Promise<Record<string, string>> {
    const info = parseInfo(await this.shell(serial, INFO_SCRIPT));
    if (info.sdk === undefined || info.qemu === undefined) {
      throw new Error('The device did not answer.');
    }
    return info;
  }

  private async adb(serial: string, args: string[]): Promise<string> {
    if (!this.adbPath) throw new Error('adb was not found.');
    const result = await this.run(this.adbPath, ['-s', serial, ...args]);
    if (!result.ok) throw new Error(result.error || 'adb failed.');
    return result.stdout;
  }

  private shell(serial: string, command: string): Promise<string> {
    return this.adb(serial, ['shell', command]);
  }

  /** Command prefix that runs a script as root, or null when it isn't possible. */
  private async rootShell(serial: string): Promise<((script: string) => string) | null> {
    const isRoot = async (wrap: (script: string) => string) => {
      const result = await this.run(this.adbPath!, ['-s', serial, 'shell', wrap('id -u')]);
      return result.stdout.trim() === '0';
    };
    const direct = (script: string) => script;
    const magisk = (script: string) => `su -c ${quote(script)}`;
    const userdebug = (script: string) => `su 0 sh -c ${quote(script)}`;
    if (await isRoot(direct)) return direct;
    if ((await this.info(serial)).debuggable === '1') {
      await this.run(this.adbPath!, ['-s', serial, 'root']);
      // adb restarts on the device, which briefly disconnects it.
      await this.run(this.adbPath!, ['-s', serial, 'wait-for-device'], 15_000);
      if (await isRoot(direct)) return direct;
    }
    for (const wrap of [magisk, userdebug]) {
      if (await isRoot(wrap)) return wrap;
    }
    return null;
  }

  private async runAsRoot(serial: string, script: string): Promise<CommandResult> {
    const wrap = await this.rootShell(serial);
    if (!wrap) {
      throw new Error('HTK could not get root access. Allow it on the device, then try again.');
    }
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'htk-android-'));
    try {
      const local = path.join(directory, 'script.sh');
      await fs.writeFile(local, script);
      await this.shell(serial, `mkdir -p ${REMOTE_DIR}`);
      await this.adb(serial, ['push', local, `${REMOTE_DIR}/script.sh`]);
      // init's mounts reach the whole device; a root shell can have its own.
      return await this.run(this.adbPath!, [
        '-s',
        serial,
        'shell',
        wrap(
          `if nsenter --mount=/proc/1/ns/mnt -- /system/bin/true 2>/dev/null; then nsenter --mount=/proc/1/ns/mnt -- /system/bin/sh ${REMOTE_DIR}/script.sh; else sh ${REMOTE_DIR}/script.sh; fi`,
        ),
      ]);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }

  private async installCertificate(serial: string, caPath: string, hash: string): Promise<void> {
    await this.shell(serial, `mkdir -p ${REMOTE_DIR}`);
    await this.adb(serial, ['push', caPath, `${REMOTE_DIR}/ca.pem`]);
    const result = await this.runAsRoot(serial, installScript(hash));
    if (!result.stdout.includes('HTK_OK')) {
      const reason = result.stderr.trim() || result.stdout.trim() || 'no reason given';
      throw new Error(`The certificate could not be added: ${reason}`);
    }
  }

  /** Restores the proxy, then removes the certificate; false if that part failed. */
  private async undo(serial: string, hash: string | null): Promise<boolean> {
    // The proxy goes first and needs no root: it is what cuts off the internet.
    const info = await this.info(serial);
    const previous = setting(info.marker);
    if (previous) {
      if (info.proxy === DEVICE_PROXY) {
        await this.shell(serial, `settings put global http_proxy ${quote(previous)}`);
      }
      await this.shell(serial, `settings delete global ${MARKER}`);
    }
    await this.run(this.adbPath!, ['-s', serial, 'reverse', '--remove', `tcp:${DEVICE_PORT}`]);
    if (!hash) return false;
    try {
      return (await this.runAsRoot(serial, removeScript(hash))).stdout.includes('HTK_OK');
    } catch {
      return false;
    }
  }
}

function quote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
