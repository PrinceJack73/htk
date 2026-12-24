import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, dialog } from 'electron';
import type { FileFilter, PickedFile } from '../shared/contract';
import { atomicWriteFile } from './paths';

function ownerWindow(): BrowserWindow | undefined {
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && !focused.isDestroyed()) return focused;
  const all = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
  return all[0];
}

function sanitizeFilters(filters?: FileFilter[]): FileFilter[] | undefined {
  if (!Array.isArray(filters)) return undefined;
  const cleaned: FileFilter[] = [];
  for (const filter of filters) {
    if (!filter || typeof filter.name !== 'string') continue;
    const extensions = Array.isArray(filter.extensions)
      ? filter.extensions
          .filter((ext): ext is string => typeof ext === 'string')
          .map((ext) => ext.trim().replace(/^\./, ''))
          .filter((ext) => ext.length > 0)
      : [];
    if (extensions.length === 0) continue;
    cleaned.push({ name: filter.name.trim() || extensions.join(', '), extensions });
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

function safeDefaultName(defaultName: string, fallback: string): string {
  const candidate = String(defaultName ?? '').trim();
  const base = path.basename(candidate || fallback);
  return base && base !== '.' && base !== path.sep ? base : fallback;
}

function defaultSavePath(defaultName: string): string {
  let directory: string;
  try {
    directory = app.getPath('downloads');
  } catch {
    directory = app.getPath('home');
  }
  return path.join(directory, safeDefaultName(defaultName, 'download'));
}

export async function openFileDialog(
  filters?: FileFilter[],
): Promise<PickedFile | null> {
  const options: Electron.OpenDialogOptions = {
    properties: ['openFile'],
  };
  const cleanFilters = sanitizeFilters(filters);
  if (cleanFilters) options.filters = cleanFilters;
  const owner = ownerWindow();
  const result = owner
    ? await dialog.showOpenDialog(owner, options)
    : await dialog.showOpenDialog(options);
  if (result.canceled || result.filePaths.length === 0) return null;
  const filePath = result.filePaths[0];
  const data = await fs.promises.readFile(filePath);
  return {
    path: filePath,
    name: path.basename(filePath),
    base64: data.toString('base64'),
  };
}

async function saveDialogPath(defaultName: string): Promise<string | null> {
  const options: Electron.SaveDialogOptions = {
    defaultPath: defaultSavePath(defaultName),
  };
  const owner = ownerWindow();
  const result = owner
    ? await dialog.showSaveDialog(owner, options)
    : await dialog.showSaveDialog(options);
  if (result.canceled || !result.filePath) return null;
  return result.filePath;
}

export async function saveFileDialog(
  defaultName: string,
  base64: string,
): Promise<string | null> {
  const filePath = await saveDialogPath(defaultName);
  if (!filePath) return null;
  const data = Buffer.from(String(base64 ?? ''), 'base64');
  await atomicWriteFile(filePath, data, 0o644);
  return filePath;
}

export async function saveTextDialog(
  defaultName: string,
  text: string,
): Promise<string | null> {
  const filePath = await saveDialogPath(defaultName);
  if (!filePath) return null;
  await atomicWriteFile(filePath, String(text ?? ''), 0o644);
  return filePath;
}
