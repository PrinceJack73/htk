import { app, BrowserWindow, dialog, screen } from 'electron';
import path from 'node:path';
import { appIconPath } from './app-icon';
import {
  asFiniteNumber,
  asRecord,
  dataDirectory,
  describeError,
  readJsonFileSync,
  writeJsonAtomic,
} from './paths';

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 820;
const MIN_WIDTH = 960;
const MIN_HEIGHT = 600;
const SAVE_DEBOUNCE_MS = 250;

interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowControllerHooks {
  /** True when closing the window should hide it instead of destroying it. */
  shouldHideOnClose(): boolean;
  /** True during app quit so the window must be allowed to close. */
  isQuitting(): boolean;
  /** Open an external URL safely from window.open / target=_blank. */
  openExternal(url: string): void;
}

function boundsFilePath(): string {
  return path.join(dataDirectory(), 'window.json');
}

function readStoredBounds(): WindowBounds | null {
  const record = asRecord(readJsonFileSync(boundsFilePath()));
  if (Object.keys(record).length === 0) return null;
  const x = record.x;
  const y = record.y;
  const width = record.width;
  const height = record.height;
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return { x, y, width, height };
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

function intersectionArea(a: WindowBounds, b: WindowBounds): number {
  const width = Math.max(
    0,
    Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x),
  );
  const height = Math.max(
    0,
    Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y),
  );
  return width * height;
}

function defaultBounds(): WindowBounds {
  const workArea = screen.getPrimaryDisplay().workArea;
  const width = Math.min(DEFAULT_WIDTH, workArea.width);
  const height = Math.min(DEFAULT_HEIGHT, workArea.height);
  return {
    x: Math.round(workArea.x + (workArea.width - width) / 2),
    y: Math.round(workArea.y + (workArea.height - height) / 2),
    width,
    height,
  };
}

/** Keep restored bounds on a connected display and above the minimum size. */
function sanitizeBounds(saved: WindowBounds | null): WindowBounds {
  if (!saved) return defaultBounds();
  const displays = screen.getAllDisplays();
  if (displays.length === 0) return defaultBounds();
  let chosen = screen.getPrimaryDisplay();
  let bestArea = 0;
  for (const display of displays) {
    const area = intersectionArea(saved, display.workArea);
    if (area > bestArea) {
      bestArea = area;
      chosen = display;
    }
  }
  const visible = chosen.workArea;
  const width = Math.min(Math.max(MIN_WIDTH, saved.width), visible.width);
  const height = Math.min(Math.max(MIN_HEIGHT, saved.height), visible.height);
  const x = clamp(saved.x, visible.x, visible.x + visible.width - width);
  const y = clamp(saved.y, visible.y, visible.y + visible.height - height);
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
}

function boundsDimension(value: number, fallback: number): number {
  return asFiniteNumber(value, fallback);
}

export class WindowController {
  private window: BrowserWindow | null = null;
  private saveTimer: NodeJS.Timeout | null = null;
  private unsaved: string[] = [];

  constructor(private readonly hooks: WindowControllerHooks) {}

  getWindow(): BrowserWindow | null {
    if (this.window && !this.window.isDestroyed()) return this.window;
    return null;
  }

  create(): BrowserWindow {
    const existing = this.getWindow();
    if (existing) return existing;

    const bounds = sanitizeBounds(readStoredBounds());
    const win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: boundsDimension(bounds.width, DEFAULT_WIDTH),
      height: boundsDimension(bounds.height, DEFAULT_HEIGHT),
      minWidth: MIN_WIDTH,
      minHeight: MIN_HEIGHT,
      show: false,
      backgroundColor: '#0A0B0D',
      title: 'HTK',
      icon: appIconPath(),
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });
    this.window = win;

    win.once('ready-to-show', () => {
      if (!win.isDestroyed() && !win.isVisible()) win.show();
    });
    win.on('move', () => this.scheduleSave());
    win.on('resize', () => this.scheduleSave());
    win.on('close', (event) => {
      this.saveBoundsNow(win);
      if (this.hooks.isQuitting()) return;
      if (this.hooks.shouldHideOnClose()) {
        event.preventDefault();
        win.hide();
      }
    });
    // The page blocks closing and reloading while it has unsaved API changes.
    win.webContents.on('will-prevent-unload', (event) => {
      if (this.hooks.isQuitting() || this.confirmDiscard()) event.preventDefault();
    });
    win.webContents.on('render-process-gone', () => {
      this.unsaved = [];
    });
    win.on('closed', () => {
      this.unsaved = [];
      if (this.saveTimer) {
        clearTimeout(this.saveTimer);
        this.saveTimer = null;
      }
      if (this.window === win) this.window = null;
    });
    win.webContents.setWindowOpenHandler(({ url }) => {
      this.hooks.openExternal(url);
      return { action: 'deny' };
    });

    const devUrl = process.env.VITE_DEV_SERVER_URL;
    if (devUrl) {
      void win.loadURL(devUrl).catch((error) => {
        console.error(`Failed to load ${devUrl}: ${describeError(error)}`);
      });
    } else {
      const indexFile = path.join(__dirname, '../../dist/index.html');
      void win.loadFile(indexFile).catch((error) => {
        console.error(`Failed to load ${indexFile}: ${describeError(error)}`);
      });
    }
    return win;
  }

  setUnsaved(names: string[]): void {
    this.unsaved = names;
  }

  /** True when nothing would be lost, or the user agrees to lose it. */
  confirmDiscard(): boolean {
    const win = this.getWindow();
    if (!win || this.unsaved.length === 0) return true;
    this.show();
    const shown = this.unsaved.slice(0, 5).join(', ');
    const more = this.unsaved.length > 5 ? ` and ${this.unsaved.length - 5} more` : '';
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      title: 'HTK',
      message: 'You have unsaved API changes',
      detail: `Changes in ${shown}${more} will be lost.`,
      buttons: ['Keep editing', 'Discard changes'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    return choice === 1;
  }

  show(): void {
    const win = this.getWindow() ?? this.create();
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    try {
      app.focus({ steal: true });
    } catch {
      // Focus stealing is only a hint; show() already presents the window.
    }
    win.focus();
  }

  isMaximized(): boolean {
    const win = this.getWindow();
    return win ? win.isMaximized() : false;
  }

  minimize(): void {
    this.getWindow()?.minimize();
  }

  toggleMaximize(): void {
    const win = this.getWindow();
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  }

  close(): void {
    this.getWindow()?.close();
  }

  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      const win = this.getWindow();
      if (win) this.saveBoundsNow(win);
    }, SAVE_DEBOUNCE_MS);
  }

  private saveBoundsNow(win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    if (win.isFullScreen()) return;
    const bounds = win.getNormalBounds();
    if (!Number.isFinite(bounds.width) || !Number.isFinite(bounds.height)) return;
    void writeJsonAtomic(boundsFilePath(), {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
    }).catch((error) => {
      console.error(`Could not persist window bounds: ${describeError(error)}`);
    });
  }
}
