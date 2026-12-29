import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  failureReason,
  launchEmulator,
  listEmulators,
  releaseFromImage,
} from '../../electron/android-emulators';
import { AndroidCapture, parseDeviceList, subjectHash, type Run } from '../../electron/android';

// An HTK CA certificate; its subject is the same in every install.
const CA = `-----BEGIN CERTIFICATE-----
MIIBkTCCATegAwIBAgIGSFRLMkNBMAoGCCqGSM49BAMCMC0xHDAaBgNVBAMME0hU
SzIgTG9jYWwgRGVidWcgQ0ExDTALBgNVBAoMBEhUSzIwHhcNMjQwMTAxMDAwMDAw
WhcNMzQwMTAxMDAwMDAwWjAtMRwwGgYDVQQDDBNIVEsyIExvY2FsIERlYnVnIENB
MQ0wCwYDVQQKDARIVEsyMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEVHygFCc0
fhOKEKp1XFvlJOSUAnSXOWDv2oU5VWTy+A3eJte890TnWzkmwv0lfOT7iPysZQtA
5LDFSVznEaJTCKNDMEEwDwYDVR0PAQH/BAUDAweGADAdBgNVHQ4EFgQUXqEUuwg7
o5Pj3WuwJGgcZbWqAFowDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNIADBF
AiBk6BiFkYkIsfRCmKIjxCkRbpeSV7lxPD5TJLZTVF/9HAIhAPiVyQnV74580of5
5RzGE7kQmHTusg9WPQmVIl+g6O0R
-----END CERTIFICATE-----`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'htk-android-test-'));
const caPath = path.join(dir, 'ca.pem');
fs.writeFileSync(caPath, CA);
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A device that keeps its settings and tunnels, as adb would show them. */
function fakeDevice(props: Record<string, string> = {}, settings: Record<string, string> = {}) {
  const device = { settings, tunnel: '', scripts: 0, failScript: false, root: true, exit: () => {}, adbState: 'device' };
  const info = { sdk: '34', release: '14', model: 'sdk_gphone', avd: 'Test_Phone', qemu: '1', debuggable: '1', booted: '1', su: '', ...props };
  const ok = (stdout = '') => ({ code: 0, ok: true, stdout, stderr: '' });
  const run: Run = async (_exe, args) => {
    if (args[0] === 'devices') return ok(`List of devices attached\nemulator-5554\t${device.adbState}\n`);
    const [, , command, ...rest] = args;
    if (command === 'reverse') {
      if (rest[0] === '--list') return ok(device.tunnel);
      device.tunnel = rest[0] === '--remove' ? '' : `host-1 ${rest.join(' ')}`;
      return ok();
    }
    if (command !== 'shell') return ok();
    const line = rest[0];
    if (line.startsWith('echo sdk=')) {
      const all = { ...info, proxy: settings.http_proxy ?? 'null', marker: settings.htk_previous_proxy ?? 'null' };
      return ok(Object.entries(all).map(([key, value]) => `${key}=${value}`).join('\r\n'));
    }
    if (line.includes('id -u')) return ok(device.root ? '0\n' : '2000\n');
    if (line.includes('script.sh')) {
      device.scripts += 1;
      return device.failScript ? { ...ok(), code: 1, ok: false, stderr: 'read-only' } : ok('HTK_OK\n');
    }
    const put = /^settings put global (\S+) '?([^']*)'?$/.exec(line);
    if (put) settings[put[1]] = put[2];
    const gone = /^settings delete global (\S+)$/.exec(line);
    if (gone) delete settings[gone[1]];
    return ok();
  };
  const capture = () => new AndroidCapture(run, async () => 'adb', async () => true, {
    find: async () => 'emulator',
    list: async () => ['Test_Phone', 'Other'].map((id) => ({ id, name: id, release: '14', playStore: false, starting: false })),
    launch: async (_exe, _id, onExit) => {
      device.exit = onExit;
    },
  });
  return { device, capture };
}

const only = async (capture: AndroidCapture) => (await capture.list()).devices[0];

describe('Android capture', () => {
  it('names the certificate the way Android looks it up', () => {
    expect(subjectHash(CA)).toBe('ae71946e');
  });

  it('reads the adb device list', () => {
    expect(
      parseDeviceList('* daemon started\nList of devices attached\nemulator-5554\tdevice\nR58\tunauthorized\n\n'),
    ).toEqual([
      { serial: 'emulator-5554', state: 'device' },
      { serial: 'R58', state: 'unauthorized' },
    ]);
  });

  it('starts, then puts the earlier proxy back even after HTK restarts', async () => {
    const { device, capture } = fakeDevice({}, { http_proxy: '10.1.1.1:3128' });
    expect(await capture().start('emulator-5554', 8081, caPath)).toMatchObject({ ok: true });
    expect(device.settings.http_proxy).toBe('127.0.0.1:18581');
    expect(device.tunnel).toContain('tcp:18581 tcp:8081');

    const reopened = capture();
    expect(await only(reopened)).toMatchObject({ name: 'Test Phone', state: 'capturing' });
    // Starting twice must not record HTK's own proxy as the one to restore.
    await reopened.start('emulator-5554', 8081, caPath);
    expect(await reopened.stop('emulator-5554', caPath)).toMatchObject({ ok: true });
    expect(device.settings).toEqual({ http_proxy: '10.1.1.1:3128' });
    expect(device.tunnel).toBe('');
    expect(await only(reopened)).toMatchObject({ state: 'ready' });
  });

  it('restores the proxy when HTK quits, and when its service is offline', async () => {
    const { device, capture } = fakeDevice();
    const quitting = capture();
    await quitting.start('emulator-5554', 8081, caPath);
    await quitting.stopAll();
    expect(device.settings).toEqual({ http_proxy: ':0' });

    await capture().start('emulator-5554', 8081, caPath);
    expect((await capture().stop('emulator-5554', '')).message).toContain('when the device restarts');
    expect(device.settings).toEqual({ http_proxy: ':0' });
  });

  it('changes no proxy when the certificate cannot be added', async () => {
    const { device, capture } = fakeDevice();
    device.failScript = true;
    const failed = await capture().start('emulator-5554', 8081, caPath);
    expect(failed).toMatchObject({ ok: false });
    expect(failed.message).toContain('read-only');
    expect(device.settings).toEqual({});

    device.root = false;
    expect((await capture().start('emulator-5554', 8081, caPath)).message).toContain('root access');
    expect(device.settings).toEqual({});
  });

  it('explains devices it cannot use', async () => {
    expect((await only(fakeDevice({ debuggable: '0' }).capture())).detail).toContain('Play Store');
    expect((await only(fakeDevice({ booted: '' }).capture())).detail).toContain('starting up');
    expect(await only(fakeDevice({ sdk: '37' }).capture())).toMatchObject({
      state: 'ready',
      detail: expect.stringContaining('Android 14'),
    });
    const { device, capture } = fakeDevice();
    await capture().start('emulator-5554', 8081, caPath);
    device.tunnel = '';
    expect(await only(capture())).toMatchObject({ state: 'interrupted' });
  });

  it('starts an emulator that is not running, once', async () => {
    const { device, capture } = fakeDevice();
    const app = capture();
    expect((await app.list()).emulators.map((item) => item.id)).toEqual(['Other']);
    expect(await app.startEmulator('Other')).toMatchObject({ ok: true });
    expect((await app.list()).emulators[0].starting).toBe(true);
    expect(await app.startEmulator('Other')).toMatchObject({ ok: false });
    device.adbState = 'offline';
    expect((await app.list()).devices).toEqual([]);
    device.exit();
    expect(await only(app)).toMatchObject({ detail: 'Still starting up.' });
    expect((await app.list()).emulators[0].starting).toBe(false);
    expect(await app.startEmulator('Deleted')).toMatchObject({ ok: false });
  });

  it("reads this computer's emulators from Android's files", async () => {
    const avds = fs.mkdtempSync(path.join(dir, 'avd-'));
    const add = (id: string, config: string) => {
      fs.mkdirSync(path.join(avds, `${id}.avd`));
      fs.writeFileSync(path.join(avds, `${id}.avd`, 'config.ini'), config);
      fs.writeFileSync(path.join(avds, `${id}.ini`), `path=${path.join(avds, `${id}.avd`)}\n`);
    };
    add('Good_One', 'avd.ini.displayname=Good One\nimage.sysdir.1=system-images\\android-34\\google_apis\\x86_64\\\n');
    add('Play', 'PlayStore.enabled=true\nimage.sysdir.1=system-images/android-30/google_apis_playstore/x86/\n');
    fs.writeFileSync(path.join(avds, 'Broken.ini'), 'path=/nowhere\n');
    expect(await listEmulators(avds)).toEqual([
      { id: 'Good_One', name: 'Good One', release: '14', playStore: false, starting: false },
      { id: 'Play', name: 'Play', release: '11', playStore: true, starting: false },
    ]);
    expect(await listEmulators(path.join(avds, 'missing'))).toEqual([]);
    expect(releaseFromImage('system-images/android-32/')).toBe('12');
  });

  it('reports why an emulator exited straight away', async () => {
    let exited = false;
    await expect(
      launchEmulator(process.execPath, 'missing', () => {
        exited = true;
      }),
    ).rejects.toThrow('The emulator did not start');
    expect(exited).toBe(true);
    expect(failureReason('INFO | x\nFATAL | Not enough disk space\n')).toBe('Not enough disk space');
    expect(failureReason('PANIC: Cannot find AVD')).toBe('Cannot find AVD');
  });
});
