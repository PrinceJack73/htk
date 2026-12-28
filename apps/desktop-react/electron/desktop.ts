import {
  app,
  Menu,
  nativeImage,
  nativeTheme,
  Tray,
  type MenuItemConstructorOptions,
} from 'electron';
import path from 'node:path';
import type {
  DesktopSettings,
  DesktopTheme,
  ShellAction,
  TrayStatus,
} from '../shared/contract';
import { appIconPath } from './app-icon';
import {
  asRecord,
  dataDirectory,
  describeError,
  readJsonFileSync,
  writeJsonAtomic,
} from './paths';

const DEFAULT_SETTINGS: DesktopSettings = {
  theme: 'system',
  launchAtLogin: false,
  menuBarMode: false,
  closeToTray: false,
};

// 32x32 RGBA PNG: three signal bars. Marked as a template image on macOS so
// the menu bar tints it automatically.
const TRAY_ICON_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAQElEQVR4nO3OsQkAIAxFQfef1sZO0AW0kSiK9yBlPpeStKlcahsdAADAsXEAAIBlQNQ4AAAAwJuA2VP03Qv4sg6R5WuMvoVlSQAAAABJRU5ErkJggg==';

function settingsFilePath(): string {
  return path.join(dataDirectory(), 'desktop.json');
}

function sanitizeTheme(value: unknown, fallback: DesktopTheme): DesktopTheme {
  return value === 'system' || value === 'dark' || value === 'light'
    ? value
    : fallback;
}

function sanitizeSettings(
  value: unknown,
  base: DesktopSettings,
): DesktopSettings {
  const record = asRecord(value);
  return {
    theme: sanitizeTheme(record.theme, base.theme),
    launchAtLogin:
      typeof record.launchAtLogin === 'boolean'
        ? record.launchAtLogin
        : base.launchAtLogin,
    menuBarMode:
      typeof record.menuBarMode === 'boolean'
        ? record.menuBarMode
        : base.menuBarMode,
    closeToTray:
      typeof record.closeToTray === 'boolean'
        ? record.closeToTray
        : base.closeToTray,
  };
}

function loadSettings(): DesktopSettings {
  const stored = readJsonFileSync(settingsFilePath());
  if (stored === null) return { ...DEFAULT_SETTINGS };
  return sanitizeSettings(stored, DEFAULT_SETTINGS);
}

export interface DesktopShellHooks {
  showWindow(): void;
  quit(): void;
  onAction(action: ShellAction): void;
}

/**
 * Desktop shell integration: persisted appearance/behaviour settings,
 * login-item registration, menu-bar (Dock hidden) mode and the tray/status
 * item.
 */
export class DesktopShell {
  private settings: DesktopSettings;
  private tray: Tray | null = null;
  private trayStatus: TrayStatus = {
    recording: false,
    pausedCount: 0,
    systemProxy: false,
  };

  constructor(private readonly hooks: DesktopShellHooks) {
    this.settings = loadSettings();
  }

  /** Call once after `app.whenReady()`. */
  init(): void {
    this.applyAppearance();
    this.applyLaunchAtLogin();
    this.applyMenuBarMode();
    this.createTray();
  }

  getSettings(): DesktopSettings {
    return { ...this.settings };
  }

  async setSettings(patch: Partial<DesktopSettings>): Promise<DesktopSettings> {
    const next = sanitizeSettings(patch, this.settings);
    this.settings = next;
    await writeJsonAtomic(settingsFilePath(), next, 0o600);
    this.applyAppearance();
    this.applyLaunchAtLogin();
    this.applyMenuBarMode();
    this.rebuildTrayMenu();
    return { ...next };
  }

  updateTray(status: TrayStatus): void {
    const record = asRecord(status);
    const pausedRaw = record.pausedCount;
    const pausedCount =
      typeof pausedRaw === 'number' && Number.isFinite(pausedRaw)
        ? Math.max(0, Math.floor(pausedRaw))
        : this.trayStatus.pausedCount;
    this.trayStatus = {
      recording:
        typeof record.recording === 'boolean'
          ? record.recording
          : this.trayStatus.recording,
      pausedCount,
      systemProxy:
        typeof record.systemProxy === 'boolean'
          ? record.systemProxy
          : this.trayStatus.systemProxy,
    };
    this.rebuildTrayMenu();
  }

  dispose(): void {
    if (this.tray) {
      try {
        this.tray.destroy();
      } catch {
        // Tray may already be gone during shutdown.
      }
      this.tray = null;
    }
  }

  private applyAppearance(): void {
    try {
      nativeTheme.themeSource = this.settings.theme;
    } catch (error) {
      console.error(`Could not apply theme: ${describeError(error)}`);
    }
  }

  private applyLaunchAtLogin(): void {
    try {
      const current = app.getLoginItemSettings();
      if (current.openAtLogin !== this.settings.launchAtLogin) {
        app.setLoginItemSettings({ openAtLogin: this.settings.launchAtLogin });
      }
    } catch (error) {
      // Development builds or unsupported platforms may refuse login items.
      console.error(`Could not update launch-at-login: ${describeError(error)}`);
    }
  }

  private applyMenuBarMode(): void {
    if (process.platform !== 'darwin' || !app.dock) return;
    try {
      if (this.settings.menuBarMode) {
        app.dock.hide();
      } else {
        const result: unknown = app.dock.show();
        if (result && typeof (result as Promise<void>).catch === 'function') {
          void (result as Promise<void>).catch(() => undefined);
        }
      }
    } catch (error) {
      console.error(`Could not update Dock visibility: ${describeError(error)}`);
    }
  }

  private createTray(): void {
    if (this.tray) return;
    try {
      const fallback = nativeImage.createFromBuffer(
        Buffer.from(TRAY_ICON_BASE64, 'base64'),
        { scaleFactor: 2 },
      );
      const iconPath = appIconPath();
      let trayIcon: string | ReturnType<typeof nativeImage.createFromBuffer> =
        fallback;
      if (process.platform === 'win32' && iconPath) {
        // Windows accepts the multi-size .ico directly for a crisp tray icon.
        trayIcon = iconPath;
      } else if (process.platform !== 'darwin' && iconPath) {
        const loaded = nativeImage.createFromPath(iconPath);
        if (!loaded.isEmpty()) {
          trayIcon = loaded.resize({ width: 22, height: 22, quality: 'best' });
        }
      }
      if (process.platform === 'darwin' && typeof trayIcon !== 'string') {
        trayIcon.setTemplateImage(true);
      }
      const tray = new Tray(trayIcon);
      tray.setToolTip('HTK');
      if (process.platform !== 'darwin') {
        tray.on('click', () => {
          this.hooks.showWindow();
          this.hooks.onAction('openWindow');
        });
      }
      this.tray = tray;
      this.rebuildTrayMenu();
    } catch (error) {
      console.error(`Could not create tray icon: ${describeError(error)}`);
      this.tray = null;
    }
  }

  private rebuildTrayMenu(): void {
    const tray = this.tray;
    if (!tray) return;
    const { recording, pausedCount, systemProxy } = this.trayStatus;
    const pausedLabel =
      pausedCount === 1 ? '1 paused request' : `${pausedCount} paused requests`;
    const template: MenuItemConstructorOptions[] = [
      {
        label: 'Open HTK',
        click: () => {
          this.hooks.showWindow();
          this.hooks.onAction('openWindow');
        },
      },
      { type: 'separator' },
      {
        label: recording ? 'Pause capture' : 'Resume capture',
        click: () => this.hooks.onAction(recording ? 'pause' : 'resume'),
      },
      {
        label: pausedLabel,
        enabled: false,
        visible: pausedCount > 0,
      },
      {
        label: 'Toggle system proxy',
        type: 'checkbox',
        checked: systemProxy,
        click: () => this.hooks.onAction('toggleProxy'),
      },
      { type: 'separator' },
      {
        label: 'Quit HTK',
        click: () => {
          this.hooks.onAction('quit');
          this.hooks.quit();
        },
      },
    ];
    const menu = Menu.buildFromTemplate(template);
    tray.setContextMenu(menu);
    if (process.platform === 'darwin') {
      tray.setTitle(pausedCount > 0 ? ` ${pausedCount}` : '');
    }
    tray.setToolTip(
      pausedCount > 0 ? `HTK — ${pausedLabel}` : 'HTK',
    );
  }
}
