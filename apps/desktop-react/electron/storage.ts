import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { safeStorage } from 'electron';
import { atomicWriteFile, dataDirectory, safeDataPath } from './paths';

export async function storageRead(name: string): Promise<string | null> {
  const filePath = safeDataPath(name);
  try {
    return await fs.promises.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function storageWrite(name: string, text: string): Promise<void> {
  const filePath = safeDataPath(name);
  await atomicWriteFile(filePath, String(text ?? ''), 0o600);
}

export async function storageRemove(name: string): Promise<void> {
  const filePath = safeDataPath(name);
  try {
    await fs.promises.unlink(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

// --------------------------------------------------------------------------
// Secrets: Electron safeStorage when a keyring/platform backend is available,
// otherwise an AES-256-GCM file with a per-install key under ~/.htk/secrets.
// --------------------------------------------------------------------------

interface StoredSecret {
  version: number;
  scheme: 'safeStorage' | 'aes-256-gcm';
  data: string;
}

function secretsDirectory(): string {
  return path.join(dataDirectory(), 'secrets');
}

function secretFilePath(name: string): string {
  const digest = crypto.createHash('sha256').update(name, 'utf8').digest('hex');
  return path.join(secretsDirectory(), `${digest}.json`);
}

function fallbackKeyPath(): string {
  return path.join(secretsDirectory(), 'fallback.key');
}

function requireSecretName(name: string): string {
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error('A secret name is required');
  }
  return name;
}

async function loadOrCreateFallbackKey(): Promise<Buffer> {
  const keyPath = fallbackKeyPath();
  await fs.promises.mkdir(secretsDirectory(), { recursive: true, mode: 0o700 });
  try {
    const existing = await fs.promises.readFile(keyPath);
    if (existing.length >= 32) return existing.subarray(0, 32);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const key = crypto.randomBytes(32);
  try {
    await fs.promises.writeFile(keyPath, key, { mode: 0o600, flag: 'wx' });
    return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      const existing = await fs.promises.readFile(keyPath);
      if (existing.length >= 32) return existing.subarray(0, 32);
    }
    throw error;
  }
}

async function encryptFallback(value: string): Promise<StoredSecret> {
  const key = await loadOrCreateFallbackKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([
    cipher.update(value, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  const payload = Buffer.concat([iv, tag, encrypted]);
  return {
    version: 1,
    scheme: 'aes-256-gcm',
    data: payload.toString('base64'),
  };
}

async function decryptFallback(encoded: string): Promise<string> {
  const key = await loadOrCreateFallbackKey();
  const payload = Buffer.from(encoded, 'base64');
  if (payload.length < 12 + 16) {
    throw new Error('Stored secret is corrupted');
  }
  const iv = payload.subarray(0, 12);
  const tag = payload.subarray(12, 28);
  const encrypted = payload.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString(
    'utf8',
  );
}

export async function secretGet(name: string): Promise<string | null> {
  const secretName = requireSecretName(name);
  let text: string;
  try {
    text = await fs.promises.readFile(secretFilePath(secretName), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  let stored: StoredSecret;
  try {
    stored = JSON.parse(text) as StoredSecret;
  } catch {
    throw new Error('Stored secret is corrupted');
  }
  if (stored?.scheme === 'safeStorage') {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('Electron safeStorage is not available to read this secret');
    }
    return safeStorage.decryptString(Buffer.from(String(stored.data ?? ''), 'base64'));
  }
  if (stored?.scheme === 'aes-256-gcm') {
    return decryptFallback(String(stored.data ?? ''));
  }
  throw new Error('Stored secret uses an unsupported format');
}

export async function secretSet(name: string, value: string): Promise<void> {
  const secretName = requireSecretName(name);
  const plaintext = String(value ?? '');
  let stored: StoredSecret | null = null;
  if (safeStorage.isEncryptionAvailable()) {
    try {
      stored = {
        version: 1,
        scheme: 'safeStorage',
        data: safeStorage.encryptString(plaintext).toString('base64'),
      };
    } catch {
      stored = null;
    }
  }
  if (!stored) stored = await encryptFallback(plaintext);
  await atomicWriteFile(
    secretFilePath(secretName),
    `${JSON.stringify(stored)}\n`,
    0o600,
  );
}

export async function secretDelete(name: string): Promise<void> {
  const secretName = requireSecretName(name);
  try {
    await fs.promises.unlink(secretFilePath(secretName));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
