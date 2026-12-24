import { describe, expect, it } from 'vitest';
import {
  TEAM_BUNDLE_ENVELOPE_FORMAT_ID,
  TeamBundleException,
  TeamBundlePayload,
  base64ToBytes,
  base64ToUtf8,
  bytesToBase64,
  createTeamBundleEnvelope,
  decryptTeamBundleEnvelope,
  encryptTeamBundlePayload,
  parseTeamShareLink,
  teamBundleFileName,
  utf8ToBase64,
} from './team-bundle';

const collections = [
  {
    id: 'col_1',
    name: 'Demo collection',
    items: [{ type: 'request', id: 'r1', name: 'Get item', method: 'GET', url: 'https://api.example.com/item' }],
    variables: [{ key: 'secret', value: '', secret: true }],
  },
];

const salt = new Uint8Array(16).fill(7);
const nonce = new Uint8Array(12).fill(9);

describe('team bundle encryption', () => {
  it('encrypts and decrypts the Flutter-compatible envelope', async () => {
    const createdAt = new Date('2026-12-04T10:00:00.000Z');
    const envelope = await createTeamBundleEnvelope({
      collections,
      appVersion: '0.10.9',
      passphrase: 'correct horse battery staple',
      createdAt,
      salt,
      nonce,
      iterations: 1000,
    });
    const parsed = JSON.parse(envelope);
    expect(parsed).toMatchObject({
      format: TEAM_BUNDLE_ENVELOPE_FORMAT_ID,
      version: 1,
      kdf: 'PBKDF2-HMAC-SHA256',
      cipher: 'AES-256-GCM',
      iterations: 1000,
      salt: bytesToBase64(salt),
      nonce: bytesToBase64(nonce),
    });
    expect(base64ToBytes(parsed.mac)).toHaveLength(16);
    expect(envelope).not.toContain('Demo collection');
    expect(envelope).not.toContain('api.example.com');

    const payload = await decryptTeamBundleEnvelope(
      envelope,
      'correct horse battery staple',
    );
    expect(payload.collectionCount).toBe(1);
    expect(payload.collectionNames).toEqual(['Demo collection']);
    expect(payload.appVersion).toBe('0.10.9');
    expect(payload.createdAt.toISOString()).toBe(createdAt.toISOString());
    expect(payload.collections[0]).toEqual(collections[0]);
  });

  it('rejects wrong passphrases and tampered envelopes', async () => {
    const envelope = await createTeamBundleEnvelope({
      collections,
      appVersion: '1',
      passphrase: 'secret',
      salt,
      nonce,
      iterations: 1000,
    });
    await expect(decryptTeamBundleEnvelope(envelope, 'wrong')).rejects.toBeInstanceOf(
      TeamBundleException,
    );
    const tampered = JSON.parse(envelope);
    const cipher = base64ToBytes(tampered.ciphertext);
    cipher[0] ^= 0xff;
    tampered.ciphertext = bytesToBase64(cipher);
    await expect(
      decryptTeamBundleEnvelope(JSON.stringify(tampered), 'secret'),
    ).rejects.toBeInstanceOf(TeamBundleException);
    await expect(
      decryptTeamBundleEnvelope(envelope, ''),
    ).rejects.toBeInstanceOf(TeamBundleException);
    await expect(
      decryptTeamBundleEnvelope('not json', 'secret'),
    ).rejects.toBeInstanceOf(TeamBundleException);
  });

  it('validates payloads and options', async () => {
    expect(() => TeamBundlePayload.fromCollections([], { appVersion: '1' })).toThrow(
      TeamBundleException,
    );
    const payload = TeamBundlePayload.fromCollections(collections, {
      appVersion: '1',
      createdAt: new Date('2026-01-01T00:00:00Z'),
    });
    expect(payload.toJson()).toMatchObject({
      format: 'htk.team-bundle',
      version: 1,
      app_version: '1',
      created_at: '2026-01-01T00:00:00.000Z',
    });
    await expect(
      encryptTeamBundlePayload(payload, { passphrase: '', salt, nonce, iterations: 1000 }),
    ).rejects.toBeInstanceOf(TeamBundleException);
    await expect(
      encryptTeamBundlePayload(payload, { passphrase: 'x', salt, nonce, iterations: 500 }),
    ).rejects.toBeInstanceOf(TeamBundleException);
    expect(() =>
      TeamBundlePayload.fromJson({ ...payload.toJson(), version: 99 }),
    ).toThrow(/unsupported payload version/);
  });

  it('formats file names and base64 helpers', () => {
    expect(teamBundleFileName(new Date('2026-12-04T10:00:00Z'))).toBe(
      'htk-team-bundle-20261204T100000Z.htkb',
    );
    const text = 'héllo wörld';
    expect(base64ToUtf8(utf8ToBase64(text))).toBe(text);
    expect(base64ToUtf8(bytesToBase64(new Uint8Array([1, 2, 3, 250])))).toBe(
      new TextDecoder().decode(new Uint8Array([1, 2, 3, 250])),
    );
  });
});

describe('team share links', () => {
  it('parses /s/<id> and /v1/bundles/<id> relay links', () => {
    expect(parseTeamShareLink('https://relay.example.com/s/abc123')).toEqual({
      relayUrl: 'https://relay.example.com',
      id: 'abc123',
      downloadUrl: 'https://relay.example.com/s/abc123',
      shareLink: 'https://relay.example.com/s/abc123',
    });
    expect(
      parseTeamShareLink('https://example.com/team/v1/bundles/b1'),
    ).toMatchObject({
      relayUrl: 'https://example.com/team',
      id: 'b1',
      downloadUrl: 'https://example.com/team/s/b1',
    });
    expect(parseTeamShareLink('https://relay.example.com/no-id')).toBeNull();
    expect(parseTeamShareLink('https://relay.example.com/s/id?x=1')).toBeNull();
    expect(parseTeamShareLink('ftp://relay.example.com/s/id')).toBeNull();
  });
});
