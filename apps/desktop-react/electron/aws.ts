import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AwsCredentials } from '../shared/contract';

/** Parse one profile from an AWS shared credentials/config INI file. */
export function parseAwsCredentialsIni(
  text: string,
  profile: string,
): AwsCredentials | null {
  const wanted = profile.trim() || 'default';
  let current: string | null = null;
  const values = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      const section = line.slice(1, -1).trim();
      current = section.startsWith('profile ')
        ? section.slice('profile '.length).trim()
        : section;
      continue;
    }
    if (current !== wanted) continue;
    const equals = line.indexOf('=');
    if (equals <= 0) continue;
    const key = line.slice(0, equals).trim().toLowerCase();
    let value = line.slice(equals + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    values.set(key, value);
  }
  const accessKeyId = values.get('aws_access_key_id') ?? '';
  const secretAccessKey = values.get('aws_secret_access_key') ?? '';
  if (!accessKeyId || !secretAccessKey) return null;
  const sessionToken = values.get('aws_session_token') || undefined;
  return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
}

export async function awsCredentials(profile: string): Promise<AwsCredentials | null> {
  const envAccess = (process.env.AWS_ACCESS_KEY_ID ?? '').trim();
  const envSecret = (process.env.AWS_SECRET_ACCESS_KEY ?? '').trim();
  if (envAccess && envSecret) {
    const session = (process.env.AWS_SESSION_TOKEN ?? '').trim();
    return {
      accessKeyId: envAccess,
      secretAccessKey: envSecret,
      ...(session ? { sessionToken: session } : {}),
    };
  }
  const profileName = typeof profile === 'string' ? profile.trim() : '';
  if (!profileName) return null;
  const file =
    (process.env.AWS_SHARED_CREDENTIALS_FILE ?? '').trim() ||
    path.join(os.homedir(), '.aws', 'credentials');
  try {
    const text = await fs.readFile(file, 'utf8');
    return parseAwsCredentialsIni(text, profileName);
  } catch {
    return null;
  }
}
