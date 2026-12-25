import { beforeAll, describe, expect, it } from 'vitest';
import {
  createHash,
  createHmac,
  createPublicKey,
  createVerify,
  generateKeyPairSync,
  constants,
} from 'node:crypto';
import { emptyAuth, type ApiAuthModel } from '../api-model';
import {
  applyAuthSigning,
  buildAsapToken,
  buildJwtBearerToken,
  computeEdgeGridAuthorization,
  jwtAlgorithmInfo,
} from './auth-signing';

let rsaPrivate = '';
let rsaPublic = '';
let ec256Private = '';
let ec384Private = '';
let ec521Private = '';

function makeKeyPair(type: 'rsa' | 'ec', curve = 'prime256v1') {
  const options: any =
    type === 'rsa'
      ? {
          modulusLength: 2048,
          publicKeyEncoding: { type: 'spki', format: 'pem' },
          privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        }
      : {
          namedCurve: curve,
          publicKeyEncoding: { type: 'spki', format: 'pem' },
          privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        };
  return (generateKeyPairSync as any)(type, options) as { publicKey: string; privateKey: string };
}

beforeAll(() => {
  const rsa = makeKeyPair('rsa');
  rsaPrivate = rsa.privateKey;
  rsaPublic = rsa.publicKey;
  ec256Private = makeKeyPair('ec', 'prime256v1').privateKey;
  ec384Private = makeKeyPair('ec', 'secp384r1').privateKey;
  ec521Private = makeKeyPair('ec', 'secp521r1').privateKey;
});

const FIXED_NOW = new Date('2026-01-01T00:00:00.000Z');
const FIXED_NOW_SECONDS = Math.floor(FIXED_NOW.getTime() / 1000);

function doc(
  url = 'https://api.example.test/v1/items',
  method = 'GET',
  options: {
    headers?: { name: string; value: string }[];
    body?: Record<string, any>;
  } = {},
) {
  return {
    method,
    url,
    headers: options.headers ?? [],
    body: options.body ?? { mode: 'none', text: '', base64: '' },
    settings: {},
  };
}

function auth(partial: Partial<ApiAuthModel>): ApiAuthModel {
  return { ...emptyAuth(), ...partial };
}

function decodeJwt(token: string) {
  const [header, payload, signature] = token.split('.');
  return {
    header: JSON.parse(Buffer.from(header, 'base64url').toString('utf8')),
    payload: JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')),
    signingInput: `${header}.${payload}`,
    signature,
  };
}

function headerValue(document: Record<string, any>, name: string): string {
  const found = (document.headers as { name: string; value: string }[]).find(
    (header) => header.name.toLowerCase() === name.toLowerCase(),
  );
  return found?.value ?? '';
}

function oauth1HeaderParams(value: string): Record<string, string> {
  const out: Record<string, string> = {};
  const body = value.replace(/^OAuth\s+/, '');
  const pattern = /([a-z0-9_]+)="((?:\\.|[^"])*)"/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body))) {
    out[match[1]] = decodeURIComponent(match[2].replace(/\\(.)/g, '$1'));
  }
  return out;
}

describe('computed authorization: JWT Bearer', () => {
  it('signs HS256/384/512 with iat, expiresIn, typ JWT and verifies with HMAC', async () => {
    for (const alg of ['HS256', 'HS384', 'HS512'] as const) {
      const token = await buildJwtBearerToken(
        auth({
          type: 'jwtBearer',
          jwtAlgorithm: alg,
          jwtSecret: 'shared-secret',
          jwtPayload: '{"sub":"u-1","exp":"{{expiresIn:15m}}"}',
          jwtHeaders: '{"kid":"k1"}',
        }),
        { now: FIXED_NOW },
      );
      const decoded = decodeJwt(token);
      expect(decoded.header).toEqual({ kid: 'k1', alg, typ: 'JWT' });
      expect(decoded.payload).toEqual({
        sub: 'u-1',
        exp: FIXED_NOW_SECONDS + 900,
        iat: FIXED_NOW_SECONDS,
      });
      const hash = alg === 'HS256' ? 'sha256' : alg === 'HS384' ? 'sha384' : 'sha512';
      const expected = createHmac(hash, 'shared-secret')
        .update(decoded.signingInput)
        .digest('base64url');
      expect(decoded.signature).toBe(expected);
    }
  });

  it('supports base64-decoded HMAC secrets and preserves explicit iat', async () => {
    const secretBytes = Buffer.from([0, 1, 2, 3, 250, 251, 252]);
    const token = await buildJwtBearerToken(
      auth({
        type: 'jwtBearer',
        jwtAlgorithm: 'HS256',
        jwtSecret: secretBytes.toString('base64'),
        jwtSecretBase64: true,
        jwtPayload: '{"iat":123,"sub":"u"}',
      }),
      { now: FIXED_NOW },
    );
    const decoded = decodeJwt(token);
    expect(decoded.payload.iat).toBe(123);
    const expected = createHmac('sha256', secretBytes)
      .update(decoded.signingInput)
      .digest('base64url');
    expect(decoded.signature).toBe(expected);
  });

  it('rejects malformed expiresIn directives and unknown algorithms', async () => {
    await expect(
      buildJwtBearerToken(
        auth({
          type: 'jwtBearer',
          jwtAlgorithm: 'HS256',
          jwtSecret: 's',
          jwtPayload: '{"exp":"{{ expiresIn:15m }}"}',
        }),
        { now: FIXED_NOW },
      ),
    ).rejects.toThrow(/malformed expiresIn/i);
    await expect(
      buildJwtBearerToken(
        auth({
          type: 'jwtBearer',
          jwtAlgorithm: 'none',
          jwtSecret: 's',
          jwtPayload: '{}',
        }),
        { now: FIXED_NOW },
      ),
    ).rejects.toThrow(/Unsupported JWT algorithm/i);
    await expect(
      buildJwtBearerToken(
        auth({
          type: 'jwtBearer',
          jwtAlgorithm: 'HS256',
          jwtSecret: '-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----',
          jwtPayload: '{}',
        }),
        { now: FIXED_NOW },
      ),
    ).rejects.toThrow(/refuses PEM/i);
  });

  it('signs RS256/384/512, PS256/384/512 and ES256/384/512 with private keys', async () => {
    const cases: [string, string, string][] = [
      ['RS256', rsaPrivate, 'SHA256'],
      ['RS384', rsaPrivate, 'SHA384'],
      ['RS512', rsaPrivate, 'SHA512'],
      ['PS256', rsaPrivate, 'SHA256'],
      ['PS384', rsaPrivate, 'SHA384'],
      ['PS512', rsaPrivate, 'SHA512'],
      ['ES256', ec256Private, 'SHA256'],
      ['ES384', ec384Private, 'SHA384'],
      ['ES512', ec521Private, 'SHA512'],
    ];
    for (const [algorithm, key, hash] of cases) {
      const token = await buildJwtBearerToken(
        auth({
          type: 'jwtBearer',
          jwtAlgorithm: algorithm,
          jwtSecret: key,
          jwtPayload: '{"sub":"service"}',
        }),
        { now: FIXED_NOW },
      );
      const decoded = decodeJwt(token);
      expect(decoded.header.alg).toBe(algorithm);
      const verifier = createVerify(hash);
      verifier.update(decoded.signingInput);
      const publicKey = createPublicKey(key);
      const signature = Buffer.from(decoded.signature, 'base64url');
      if (algorithm.startsWith('PS')) {
        expect(
          verifier.verify(
            {
              key: publicKey,
              padding: constants.RSA_PKCS1_PSS_PADDING,
              saltLength: jwtAlgorithmInfo(algorithm).hashBytes,
            },
            signature,
          ),
        ).toBe(true);
      } else if (algorithm.startsWith('ES')) {
        expect(
          verifier.verify(
            { key: publicKey, dsaEncoding: 'ieee-p1363' },
            signature,
          ),
        ).toBe(true);
      } else {
        expect(verifier.verify(publicKey, signature)).toBe(true);
      }
    }
  });

  it('attaches to headers (custom name, empty prefix) or query params', async () => {
    const headerDoc = doc();
    const appliedHeader = await applyAuthSigning(
      headerDoc,
      auth({
        type: 'jwtBearer',
        jwtAlgorithm: 'HS256',
        jwtSecret: 'secret',
        jwtPayload: '{"sub":"u"}',
        jwtHeaderName: 'X-Auth',
        jwtPrefix: '',
        jwtAddTo: 'header',
      }),
      { now: FIXED_NOW },
    );
    expect(headerValue(appliedHeader, 'X-Auth').startsWith('eyJ')).toBe(true);
    expect(headerValue(appliedHeader, 'X-Auth')).not.toContain('Bearer');

    const queryDoc = doc('https://api.example.test/v1/items?keep=1&token=old');
    const appliedQuery = await applyAuthSigning(
      queryDoc,
      auth({
        type: 'jwtBearer',
        jwtAlgorithm: 'HS256',
        jwtSecret: 'secret',
        jwtPayload: '{"sub":"u"}',
        jwtAddTo: 'query',
        jwtQueryParam: 'token',
      }),
      { now: FIXED_NOW },
    );
    const url = new URL(appliedQuery.url as string);
    expect(url.searchParams.get('keep')).toBe('1');
    expect(url.searchParams.getAll('token')).toHaveLength(1);
    expect(url.searchParams.get('token')?.split('.')).toHaveLength(3);
    expect(headerValue(appliedQuery, 'Authorization')).toBe('');

    // Explicit header wins; disabled auto header suppresses generation.
    const explicit = doc('https://api.example.test/x', 'GET', {
      headers: [{ name: 'Authorization', value: 'Bearer manual' }],
    });
    const kept = await applyAuthSigning(
      explicit,
      auth({
        type: 'jwtBearer',
        jwtAlgorithm: 'HS256',
        jwtSecret: 'secret',
        jwtPayload: '{}',
      }),
      { now: FIXED_NOW },
    );
    expect(headerValue(kept, 'Authorization')).toBe('Bearer manual');
    const disabledDoc = doc();
    const disabled = await applyAuthSigning(
      disabledDoc,
      auth({
        type: 'jwtBearer',
        jwtAlgorithm: 'HS256',
        jwtSecret: 'secret',
        jwtPayload: '{}',
      }),
      { now: FIXED_NOW, disabledAutoHeaders: ['authorization'] },
    );
    expect(headerValue(disabled, 'Authorization')).toBe('');
  });
});

describe('computed authorization: OAuth 1.0', () => {
  const baseAuth = {
    type: 'oauth1',
    oauth1ConsumerKey: 'ck',
    oauth1ConsumerSecret: 'cs',
    oauth1Token: 'at',
    oauth1TokenSecret: 'ts',
  } as const;

  function oauth1Doc() {
    return doc('https://api.example.test/v1/items?b=2&a=1', 'POST', {
      headers: [{ name: 'Content-Type', value: 'application/x-www-form-urlencoded' }],
      body: { mode: 'raw', text: 'name=ada&empty=', base64: '' },
    });
  }

  it('computes RFC 5849 HMAC signatures for SHA1, SHA256 and SHA512', async () => {
    const expected: Record<string, string> = {
      'HMAC-SHA1': 'XpGqonfYP+ehZzEvwlSYX8vUgEo=',
      'HMAC-SHA256': 'Mxum6aE+06RQpC5ZaBsaBxKkaQOHKlkmlc8dKgqKsxE=',
      'HMAC-SHA512':
        'GKzPnzTaB6me35RnhAtULN6LiSVrg3EYozBVtrYUd7tXlcNKjK54FuftQ4IC8b/OmrzH7OeocJ6hsUaGAUrwjA==',
    };
    for (const [method, signature] of Object.entries(expected)) {
      const result = await applyAuthSigning(
        oauth1Doc(),
        auth({ ...baseAuth, oauth1SignatureMethod: method }),
        { now: new Date(1700000000 * 1000), nonce: 'fixednonce' },
      );
      const params = oauth1HeaderParams(headerValue(result, 'Authorization'));
      expect(params.oauth_signature_method).toBe(method);
      expect(params.oauth_consumer_key).toBe('ck');
      expect(params.oauth_token).toBe('at');
      expect(params.oauth_timestamp).toBe('1700000000');
      expect(params.oauth_nonce).toBe('fixednonce');
      expect(params.oauth_version).toBe('1.0');
      expect(params.oauth_signature).toBe(signature);
    }
  });

  it('supports PLAINTEXT, double-encoded headers and realms', async () => {
    const plain = await applyAuthSigning(
      oauth1Doc(),
      auth({
        ...baseAuth,
        oauth1SignatureMethod: 'PLAINTEXT',
        oauth1Realm: 'Photos',
        oauth1EncodeHeader: true,
      }),
      { now: new Date(1700000000 * 1000), nonce: 'fixednonce' },
    );
    const rawHeader = headerValue(plain, 'Authorization');
    expect(rawHeader.startsWith('OAuth realm="Photos", ')).toBe(true);
    expect(rawHeader).toContain('oauth_signature="cs%2526ts"');
  });

  it('supports RSA-SHA1/256/512 signature methods', async () => {
    for (const [method, hash] of [
      ['RSA-SHA1', 'SHA1'],
      ['RSA-SHA256', 'SHA256'],
      ['RSA-SHA512', 'SHA512'],
    ] as const) {
      const result = await applyAuthSigning(
        oauth1Doc(),
        auth({
          ...baseAuth,
          oauth1SignatureMethod: method,
          oauth1PrivateKey: rsaPrivate,
        }),
        { now: new Date(1700000000 * 1000), nonce: 'fixednonce' },
      );
      const params = oauth1HeaderParams(headerValue(result, 'Authorization'));
      const verifier = createVerify(hash);
      // The base string for this test request was computed independently.
      const base =
        'POST&https%3A%2F%2Fapi.example.test%2Fv1%2Fitems&a%3D1%26b%3D2%26name%3Dada%26oauth_consumer_key%3Dck%26oauth_nonce%3Dfixednonce%26oauth_signature_method%3D' +
        encodeURIComponent(method).replace(/%20/g, '%20') +
        '%26oauth_timestamp%3D1700000000%26oauth_token%3Dat%26oauth_version%3D1.0';
      verifier.update(base);
      expect(verifier.verify(createPublicKey(rsaPrivate), params.oauth_signature, 'base64')).toBe(
        true,
      );
    }
  });

  it('places OAuth parameters in form bodies and respects includeBodyHash/empty params', async () => {
    const result = await applyAuthSigning(
      oauth1Doc(),
      auth({
        ...baseAuth,
        oauth1SignatureMethod: 'HMAC-SHA256',
        oauth1AddTo: 'body',
        oauth1IncludeBodyHash: true,
        oauth1AddEmptyParams: true,
      }),
      { now: new Date(1700000000 * 1000), nonce: 'fixednonce' },
    );
    expect(headerValue(result, 'Authorization')).toBe('');
    const body = String((result.body as Record<string, any>).text);
    expect(body).toContain('name=ada');
    expect(body).toContain('oauth_consumer_key=ck');
    expect(body).toContain('oauth_signature=');
    const params = new URLSearchParams(body);
    expect(params.get('oauth_body_hash')).toBe(
      createHash('sha256').update('name=ada&empty=').digest('base64'),
    );
    // Empty body/query parameters change the signature when included.
    const withoutEmpty = await applyAuthSigning(
      oauth1Doc(),
      auth({ ...baseAuth, oauth1SignatureMethod: 'HMAC-SHA256' }),
      { now: new Date(1700000000 * 1000), nonce: 'fixednonce' },
    );
    expect(oauth1HeaderParams(headerValue(withoutEmpty, 'Authorization')).oauth_signature).not.toBe(
      params.get('oauth_signature'),
    );
  });

  it('rejects body placement with a non-form body', async () => {
    await expect(
      applyAuthSigning(
        doc('https://api.example.test/x', 'POST', {
          headers: [{ name: 'Content-Type', value: 'application/json' }],
          body: { mode: 'json', text: '{"a":1}', base64: '' },
        }),
        auth({ ...baseAuth, oauth1AddTo: 'body' }),
      ),
    ).rejects.toThrow(/application\/x-www-form-urlencoded/);
  });
});

describe('computed authorization: Hawk', () => {
  const hawkAuth = auth({
    type: 'hawk',
    hawkAuthId: 'dh37fgj492je',
    hawkAuthKey: 'werxhqb98rpaxn39848xrunpaw3489ruxnpa98w4rxn',
    hawkAlgorithm: 'sha256',
    hawkTimestamp: '1353832234',
    hawkNonce: 'j4h3g2',
    hawkExt: 'some-app-ext-data',
  });

  it('computes the reference Hawk MAC and header', async () => {
    const result = await applyAuthSigning(
      doc('http://example.com/resource?a=1&b=2'),
      hawkAuth,
      { now: FIXED_NOW },
    );
    expect(headerValue(result, 'Authorization')).toBe(
      'Hawk id="dh37fgj492je", ts="1353832234", nonce="j4h3g2", ext="some-app-ext-data", mac="1PrT+rCU2r4zyytLzsYFJlgk+bW6LCI66fp6qAxwSNs="',
    );
  });

  it('supports SHA-1, payload hashes, app/dlg and auto nonce/timestamp', async () => {
    const sha1 = await applyAuthSigning(
      doc('http://example.com/resource?a=1&b=2'),
      { ...hawkAuth, hawkAlgorithm: 'sha1' },
      { now: FIXED_NOW },
    );
    expect(headerValue(sha1, 'Authorization')).toContain(
      'mac="sQ2yHomKf1Peo7mHtYfTJ149SYA="',
    );

    const payloadDoc = doc('https://example.com/upload', 'POST', {
      headers: [{ name: 'Content-Type', value: 'text/plain; charset=utf-8' }],
      body: { mode: 'raw', text: 'hello', base64: '' },
    });
    const payload = await applyAuthSigning(
      payloadDoc,
      auth({
        type: 'hawk',
        hawkAuthId: 'id',
        hawkAuthKey: 'key',
        hawkAlgorithm: 'sha256',
        hawkTimestamp: '1353832234',
        hawkNonce: 'j4h3g2',
        hawkApp: 'app-1',
        hawkDlg: 'dlg-1',
        hawkIncludePayloadHash: true,
      }),
      { now: FIXED_NOW },
    );
    const header = headerValue(payload, 'Authorization');
    expect(header).toContain('hash="zLb0GsYvXkH0Sj+aemFFnjVTzVC3+drcUXPAvZIqfo8="');
    expect(header).toContain('app="app-1"');
    expect(header).toContain('dlg="dlg-1"');
    // Verify the computed MAC with Node crypto.
    const normalized =
      'hawk.1.header\n1353832234\nj4h3g2\nPOST\n/upload\nexample.com\n443\n' +
      'zLb0GsYvXkH0Sj+aemFFnjVTzVC3+drcUXPAvZIqfo8=\n\napp-1\ndlg-1\n';
    const mac = createHmac('sha256', 'key').update(normalized).digest('base64');
    expect(header).toContain(`mac="${mac}"`);

    const auto = await applyAuthSigning(
      doc('https://example.com/'),
      auth({ type: 'hawk', hawkAuthId: 'id', hawkAuthKey: 'key' }),
      { now: FIXED_NOW, random: () => new Uint8Array(8).fill(7) },
    );
    const autoHeader = headerValue(auto, 'Authorization');
    expect(autoHeader).toContain(`ts="${FIXED_NOW_SECONDS}"`);
    expect(autoHeader).toContain('nonce="0707070707070707"');
    expect(autoHeader).not.toContain('user=');
  });
});

describe('computed authorization: AWS Signature v4', () => {
  const awsAuth = auth({
    type: 'awsSignature',
    awsAccessKey: 'AKIDEXAMPLE',
    awsSecretKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
    awsRegion: 'us-east-1',
    awsService: 'iam',
  });

  it('matches the AWS IAM SigV4 reference example', async () => {
    const result = await applyAuthSigning(
      doc('https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08', 'GET', {
        headers: [
          {
            name: 'content-type',
            value: 'application/x-www-form-urlencoded; charset=utf-8',
          },
        ],
      }),
      awsAuth,
      { now: new Date('2015-08-30T12:36:00Z') },
    );
    expect(headerValue(result, 'X-Amz-Date')).toBe('20150830T123600Z');
    expect(headerValue(result, 'Authorization')).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7',
    );
  });

  it('includes session tokens and s3 content hash and signs canonical query/path', async () => {
    const result = await applyAuthSigning(
      doc('https://examplebucket.s3.amazonaws.com/a%20b/file.txt?z=2&a=1', 'PUT', {
        headers: [{ name: 'Content-Type', value: 'text/plain' }],
        body: { mode: 'raw', text: 'hello', base64: '' },
      }),
      auth({
        ...awsAuth,
        awsService: 's3',
        awsSessionToken: 'session-token',
      }),
      { now: FIXED_NOW },
    );
    expect(headerValue(result, 'X-Amz-Security-Token')).toBe('session-token');
    expect(headerValue(result, 'X-Amz-Content-Sha256')).toBe(
      createHash('sha256').update('hello').digest('hex'),
    );
    const authHeader = headerValue(result, 'Authorization');
    expect(authHeader).toContain(
      'Credential=AKIDEXAMPLE/20260101/us-east-1/s3/aws4_request',
    );
    const signed = /SignedHeaders=([^,]+)/.exec(authHeader)?.[1] ?? '';
    expect(signed.split(';')).toEqual([
      'content-type',
      'host',
      'x-amz-content-sha256',
      'x-amz-date',
      'x-amz-security-token',
    ]);
  });

  it('generates presigned URLs with query auth and expiry, without an Authorization header', async () => {
    const result = await applyAuthSigning(
      doc('https://examplebucket.s3.amazonaws.com/test.txt?versionId=abc', 'GET'),
      auth({
        type: 'awsSignature',
        awsAccessKey: 'AKIDEXAMPLE',
        awsSecretKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
        awsSessionToken: 'token-1',
        awsRegion: 'us-east-1',
        awsService: 's3',
        awsAttachment: 'presigned',
        awsExpiry: '900',
      }),
      { now: FIXED_NOW },
    );
    expect(headerValue(result, 'Authorization')).toBe('');
    const url = new URL(result.url as string);
    expect(url.searchParams.get('versionId')).toBe('abc');
    expect(url.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(url.searchParams.get('X-Amz-Credential')).toBe(
      'AKIDEXAMPLE/20260101/us-east-1/s3/aws4_request',
    );
    expect(url.searchParams.get('X-Amz-Date')).toBe('20260101T000000Z');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
    expect(url.searchParams.get('X-Amz-Security-Token')).toBe('token-1');
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);

    const clamped = await applyAuthSigning(
      doc('https://examplebucket.s3.amazonaws.com/test.txt'),
      auth({
        type: 'awsSignature',
        awsAccessKey: 'AKIDEXAMPLE',
        awsSecretKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
        awsAttachment: 'presigned',
        awsExpiry: '999999',
      }),
      { now: FIXED_NOW },
    );
    expect(new URL(clamped.url as string).searchParams.get('X-Amz-Expires')).toBe('604800');
  });

  it('resolves environment/profile credentials and rejects missing credentials', async () => {
    const fromEnv = await applyAuthSigning(
      doc('https://example.test/'),
      auth({ type: 'awsSignature', awsRegion: 'eu-west-1', awsService: 'execute-api' }),
      {
        now: FIXED_NOW,
        awsEnv: {
          AWS_ACCESS_KEY_ID: 'ENVKEY',
          AWS_SECRET_ACCESS_KEY: 'env-secret',
          AWS_SESSION_TOKEN: 'env-token',
        },
      },
    );
    const authHeader = headerValue(fromEnv, 'Authorization');
    expect(authHeader).toContain('Credential=ENVKEY/');
    expect(headerValue(fromEnv, 'X-Amz-Security-Token')).toBe('env-token');
    await expect(
      applyAuthSigning(
        doc('https://example.test/'),
        auth({ type: 'awsSignature', awsProfile: 'missing' }),
        { now: FIXED_NOW },
      ),
    ).rejects.toThrow(/credentials/i);
  });
});

describe('computed authorization: Akamai EdgeGrid', () => {
  it('computes the EG1-HMAC-SHA256 Authorization header and body hash', async () => {
    const result = await applyAuthSigning(
      doc('https://example.test:8443/edge/v1?x=1', 'POST', {
        headers: [{ name: 'Content-Type', value: 'application/json' }],
        body: { mode: 'raw', text: '{"hello":"world"}', base64: '' },
      }),
      auth({
        type: 'akamaiEdgeGrid',
        edgeGridClientToken: 'client_token',
        edgeGridAccessToken: 'access_token',
        edgeGridClientSecret: 'client_secret',
        edgeGridHeaderPrefix: 'EG1-HMAC-SHA256',
      }),
      { now: new Date('2026-01-01T00:00:00Z'), nonce: 'fixednonce' },
    );
    expect(headerValue(result, 'Authorization')).toBe(
      'EG1-HMAC-SHA256 client_token=client_token;access_token=access_token;timestamp=20260101T00:00:00+0000;nonce=fixednonce;signature=wcg0FrACjj4GvPqF06DXxMPFiuHky0XF5s0V4ANJoNM=',
    );
    const none = await computeEdgeGridAuthorization(
      doc('https://example.test:8443/edge/v1'),
      auth({
        type: 'akamaiEdgeGrid',
        edgeGridClientToken: 'client_token',
        edgeGridAccessToken: 'access_token',
        edgeGridClientSecret: 'client_secret',
      }),
      { now: new Date('2026-01-01T00:00:00Z'), nonce: 'fixednonce' },
    );
    expect(none).toContain('nonce=fixednonce;signature=');
    expect(none.split('signature=')[1]).toMatch(/^[A-Za-z0-9+/=]+$/);
  });
});

describe('computed authorization: Atlassian ASAP', () => {
  const asapAuth = () =>
    auth({
      type: 'asap',
      asapAlgorithm: 'RS256',
      asapIssuer: 'micros/dev',
      asapAudience: 'identity-platform',
      asapKeyId: 'micros/dev/example',
      asapSubject: 'user-1',
      asapPrivateKey: rsaPrivate,
      asapExpiry: '600',
    });

  it('builds a verifiable RS256 JWT with registered claims and additional claims', async () => {
    const result = await applyAuthSigning(doc(), asapAuth(), {
      now: FIXED_NOW,
      jti: 'fixed-jti',
    });
    const header = headerValue(result, 'Authorization');
    expect(header.startsWith('Bearer ')).toBe(true);
    const decoded = decodeJwt(header.replace(/^Bearer /, ''));
    expect(decoded.header).toEqual({ alg: 'RS256', kid: 'micros/dev/example', typ: 'JWT' });
    expect(decoded.payload).toMatchObject({
      iss: 'micros/dev',
      aud: 'identity-platform',
      sub: 'user-1',
      iat: FIXED_NOW_SECONDS,
      exp: FIXED_NOW_SECONDS + 600,
      jti: 'fixed-jti',
    });
    const verifier = createVerify('SHA256');
    verifier.update(decoded.signingInput);
    expect(
      verifier.verify(createPublicKey(rsaPrivate), Buffer.from(decoded.signature, 'base64url')),
    ).toBe(true);
  });

  it('lets additional claims override claims, supports array audiences, base64 DER keys and rejects RSA-clamped expiry', async () => {
    const pemBody = rsaPrivate
      .replace(/-----BEGIN PRIVATE KEY-----/, '')
      .replace(/-----END PRIVATE KEY-----/, '')
      .replace(/\s+/g, '');
    const token = await buildAsapToken(
      {
        ...asapAuth(),
        asapAudience: '["a","b"]',
        asapPrivateKey: pemBody,
        asapAdditionalClaims: '{"iss":"override-iss","custom":"value"}',
        asapExpiry: '999999',
      },
      { now: FIXED_NOW, jti: 'j2' },
    );
    const decoded = decodeJwt(token);
    expect(decoded.payload.iss).toBe('override-iss');
    expect(decoded.payload.custom).toBe('value');
    expect(decoded.payload.aud).toEqual(['a', 'b']);
    expect(decoded.payload.exp - decoded.payload.iat).toBe(3600);
    await expect(
      buildAsapToken({ ...asapAuth(), asapAlgorithm: 'HS256' }, { now: FIXED_NOW }),
    ).rejects.toThrow(/asymmetric/i);
  });
});

describe('computed authorization: custom headers and model integration', () => {
  it('applies custom header auth and respects explicit overrides', async () => {
    const result = await applyAuthSigning(
      doc(),
      auth({
        type: 'custom',
        customHeaderName: 'X-Vendor-Auth',
        customHeaderValue: 'Token abc.def',
      }),
    );
    expect(headerValue(result, 'X-Vendor-Auth')).toBe('Token abc.def');
    const explicit = doc('https://api.example.test/x', 'GET', {
      headers: [{ name: 'X-Vendor-Auth', value: 'manual' }],
    });
    const kept = await applyAuthSigning(
      explicit,
      auth({
        type: 'custom',
        customHeaderName: 'X-Vendor-Auth',
        customHeaderValue: 'Token abc.def',
      }),
    );
    expect(headerValue(kept, 'X-Vendor-Auth')).toBe('manual');
  });

  it('returns documents unchanged for non-computed auth types', async () => {
    for (const type of ['none', 'inherit', 'session', 'basic', 'bearer', 'apikey', 'oauth2', 'digest', 'ntlm']) {
      const input = doc();
      const output = await applyAuthSigning(input, auth({ type }), { now: FIXED_NOW });
      expect(output).toBe(input);
    }
  });
});
