import { app } from 'electron';
import { type ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { DaemonState } from '../shared/contract';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8090;
const READINESS_TIMEOUT_MS = 10_000;
const READINESS_POLL_MS = 150;
const STOP_TIMEOUT_MS = 4_000;

function executableName(): string {
  return process.platform === 'win32' ? 'htk.exe' : 'htk';
}

function htkDataDirectory(): string {
  return path.join(os.homedir(), '.htk');
}

export function daemonTokenPath(): string {
  return (
    process.env.HTK_TOKEN_FILE?.trim() ||
    path.join(htkDataDirectory(), 'daemon-token')
  );
}

export function readDaemonToken(): string {
  const tokenPath = daemonTokenPath();
  let token: string;
  try {
    token = fs.readFileSync(tokenPath, 'utf8').trim();
  } catch {
    throw new Error(
      `No daemon token at ${tokenPath}. Start the daemon with ` +
        '`htk daemon --grpc 127.0.0.1:8090`.',
    );
  }
  if (!token) throw new Error(`Daemon token at ${tokenPath} is empty`);
  return token;
}

function daemonBinaryCandidates(): string[] {
  const exe = executableName();
  const appPath = app.getAppPath();
  const candidates: string[] = [];
  const override = process.env.HTK_BIN?.trim();
  if (override) candidates.push(override);

  if (app.isPackaged) {
    candidates.push(path.join(process.resourcesPath, 'bin', exe));
    candidates.push(path.join(path.dirname(process.execPath), exe));
  }

  // Development checkouts: repo/core/target/{debug,release}/htk plus the
  // per-triple directories produced by universal builds.
  candidates.push(path.resolve(appPath, '../../core/target/release', exe));
  candidates.push(path.resolve(appPath, '../../core/target/debug', exe));
  candidates.push(path.resolve(appPath, '../../../core/target/release', exe));
  for (const triple of ['aarch64-apple-darwin', 'x86_64-apple-darwin']) {
    candidates.push(path.resolve(appPath, `../../core/target/${triple}/release/htk`));
    candidates.push(path.resolve(appPath, `../../core/target/${triple}/debug/htk`));
  }

  const home = os.homedir();
  if (home) {
    candidates.push(path.join(home, '.cargo', 'bin', exe));
  }
  if (process.platform === 'darwin') {
    candidates.push('/opt/homebrew/bin/htk');
    candidates.push('/usr/local/bin/htk');
    candidates.push('/usr/bin/htk');
  }
  return candidates;
}

function resolveDaemonBinary(): string | null {
  for (const candidate of daemonBinaryCandidates()) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // keep looking
    }
  }
  return null;
}

function probePort(host: string, port: number, timeoutMs = 600): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Owns the daemon process lifecycle, following the Flutter supervisor rules:
 * adopt a daemon already listening on the port (never kill it), otherwise spawn
 * `htk daemon --grpc host:port` and stop only that owned process on quit.
 */
export class DaemonSupervisor extends EventEmitter {
  readonly host: string;
  readonly port: number;
  readonly logPath: string;

  private child: ChildProcess | null = null;
  private logStream: fs.WriteStream | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private restartCount = 0;
  private stopping = false;
  private ensureInFlight: Promise<DaemonState> | null = null;
  private state: DaemonState;

  constructor() {
    super();
    this.host = process.env.HTK_DAEMON_HOST?.trim() || DEFAULT_HOST;
    this.port = Number.parseInt(process.env.HTK_DAEMON_PORT ?? '', 10) || DEFAULT_PORT;
    this.logPath =
      process.env.HTK_DAEMON_LOG?.trim() ||
      path.join(htkDataDirectory(), 'daemon.managed.log');
    this.state = {
      phase: 'idle',
      owned: false,
      host: this.host,
      port: this.port,
      message: 'Daemon not started yet.',
      logPath: this.logPath,
    };
  }

  getState(): DaemonState {
    return { ...this.state };
  }

  private setState(patch: Partial<DaemonState>) {
    this.state = { ...this.state, ...patch };
    this.emit('state', this.getState());
  }

  ensureRunning(): Promise<DaemonState> {
    if (this.ensureInFlight) return this.ensureInFlight;
    const promise = this.ensure().finally(() => {
      this.ensureInFlight = null;
    });
    this.ensureInFlight = promise;
    return promise;
  }

  private async ensure(): Promise<DaemonState> {
    if (this.stopping) {
      return this.getState();
    }

    if (this.child && !this.child.killed) {
      if (await this.waitUntilReady(this.child)) {
        this.setState({
          phase: 'connected',
          owned: true,
          pid: this.child.pid,
          message: `Managed daemon is listening on ${this.host}:${this.port}.`,
          error: undefined,
        });
        return this.getState();
      }
      await this.terminateChild(this.child);
      if (this.child) {
        this.child = null;
      }
    }

    if (await probePort(this.host, this.port)) {
      this.restartCount = 0;
      this.setState({
        phase: 'connected',
        owned: false,
        pid: undefined,
        binaryPath: undefined,
        message: `A daemon is already listening on ${this.host}:${this.port}.`,
        error: undefined,
      });
      return this.getState();
    }

    const binary = resolveDaemonBinary();
    if (!binary) {
      const message =
        'Could not find the htk binary. Set HTK_BIN, install htk, or run ' +
        `\`htk daemon --grpc ${this.host}:${this.port}\` yourself.`;
      this.setState({
        phase: 'failed',
        owned: false,
        message,
        error: message,
      });
      return this.getState();
    }

    this.setState({
      phase: 'starting',
      owned: false,
      binaryPath: binary,
      message: `Starting ${binary}…`,
      error: undefined,
    });

    let child: ChildProcess;
    try {
      fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
      this.logStream = fs.createWriteStream(this.logPath, { flags: 'a' });
      child = spawn(binary, ['daemon', '--grpc', `${this.host}:${this.port}`], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      const message = `Could not start ${binary}: ${String(error)}`;
      this.setState({ phase: 'failed', message, error: message });
      return this.getState();
    }

    this.child = child;
    this.logStream?.write(
      `\n--- ${new Date().toISOString()} starting ${binary} daemon --grpc ${this.host}:${this.port} ---\n`,
    );
    child.stdout?.on('data', (chunk) => this.logStream?.write(chunk));
    child.stderr?.on('data', (chunk) => this.logStream?.write(chunk));
    child.once('exit', (code, signal) => this.handleExit(child, code, signal));
    child.once('error', (error) => {
      this.logStream?.write(`spawn error: ${String(error)}\n`);
    });

    const ready = await this.waitUntilReady(child);
    if (!ready) {
      await this.terminateChild(child);
      if (this.child === child) this.child = null;
      const message =
        `Started ${binary}, but nothing is listening on ${this.host}:${this.port}. ` +
        `Check ${this.logPath} or run it in a terminal.`;
      this.setState({ phase: 'failed', owned: false, message, error: message });
      return this.getState();
    }

    this.restartCount = 0;
    this.setState({
      phase: 'connected',
      owned: true,
      pid: child.pid,
      binaryPath: binary,
      message: `Managed daemon is listening on ${this.host}:${this.port}.`,
      error: undefined,
    });
    return this.getState();
  }

  private async waitUntilReady(child: ChildProcess): Promise<boolean> {
    const deadline = Date.now() + READINESS_TIMEOUT_MS;
    let exited = false;
    const onExit = () => {
      exited = true;
    };
    child.once('exit', onExit);
    try {
      while (Date.now() < deadline) {
        if (exited) return false;
        if (await probePort(this.host, this.port)) {
          // The daemon writes the bearer token during startup.
          try {
            readDaemonToken();
            return true;
          } catch {
            // wait for token file
          }
        }
        await delay(READINESS_POLL_MS);
      }
      return false;
    } finally {
      child.off('exit', onExit);
    }
  }

  private handleExit(
    child: ChildProcess,
    code: number | null,
    signal: NodeJS.Signals | null,
  ) {
    if (this.child !== child) return;
    this.child = null;
    if (this.stopping) return;
    const detail = code === null ? `signal ${signal}` : `code ${code}`;
    const message = `The daemon exited unexpectedly (${detail}). Check ${this.logPath}.`;
    this.setState({
      phase: 'failed',
      owned: false,
      pid: undefined,
      message,
      error: message,
    });
    if (this.restartCount < 5) {
      const backoff = Math.min(1000 * 2 ** this.restartCount, 16_000);
      this.restartCount += 1;
      if (this.restartTimer) clearTimeout(this.restartTimer);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        void this.ensureRunning();
      }, backoff);
    }
  }

  async restart(): Promise<DaemonState> {
    if (this.child) {
      await this.terminateChild(this.child);
      this.child = null;
    }
    this.setState({
      phase: 'idle',
      owned: false,
      pid: undefined,
      message: 'Restarting daemon…',
      error: undefined,
    });
    return this.ensureRunning();
  }

  async stopOwned(): Promise<void> {
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.child;
    this.child = null;
    if (child) await this.terminateChild(child);
    this.setState({ phase: 'stopped', owned: false, pid: undefined });
  }

  private async terminateChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.killed) return;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
        finish();
      }, STOP_TIMEOUT_MS);
      child.once('exit', finish);
      try {
        child.kill('SIGTERM');
      } catch {
        finish();
      }
    });
  }
}
