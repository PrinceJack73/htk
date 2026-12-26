import { describe, expect, it } from 'vitest';
import type { ApiCollectionDocument } from '@shared/contract';
import {
  authToRaw,
  emptyAuth,
  findRequest,
  parseCollection,
  type ApiAuthModel,
} from '../api-model';
import { resolveGrpcRequest } from './grpc-auth';

function collectionWithAuth(
  auth: Partial<ApiAuthModel>,
  options: {
    headers?: { key: string; value: string; enabled?: boolean }[];
    body?: Record<string, unknown>;
    url?: string;
  } = {},
) {
  const raw = {
    version: 3,
    id: 'col_grpc_auth',
    name: 'gRPC auth',
    items: [
      {
        type: 'request',
        id: 'req_grpc',
        name: 'Call',
        method: 'POST',
        url: options.url ?? 'https://grpc.example.test/demo.Pinger/Send',
        headers: options.headers ?? [],
        body: {
          mode: 'grpc',
          text: '{}',
          ...(options.body ?? {}),
        },
        settings: { timeout_ms: 5000 },
        auth: authToRaw({ ...emptyAuth(), ...auth }),
      },
    ],
  };
  const doc: ApiCollectionDocument = {
    id: 'col_grpc_auth',
    name: 'gRPC auth',
    document: JSON.stringify(raw),
    updatedAtUnixMs: 0,
  };
  const collection = parseCollection(doc);
  const request = findRequest(collection, 'req_grpc')!;
  return { collection, request };
}

describe('resolved gRPC metadata for sends and reflection', () => {
  it('applies API key, basic and bearer auth from the request headers', async () => {
    const apiKey = collectionWithAuth({
      type: 'apikey',
      apiKeyName: 'x-api-key',
      apiKeyValue: 'key-123',
      apiKeyInHeader: true,
    });
    const resolved = await resolveGrpcRequest(apiKey);
    expect(resolved.metadata['x-api-key']).toBe('key-123');
    expect(resolved.metadata['accept']).toBeUndefined();
    expect(resolved.metadata['content-type']).toBeUndefined();

    const bearer = collectionWithAuth({ type: 'bearer', token: 'token-abc' });
    expect((await resolveGrpcRequest(bearer)).metadata['authorization']).toBe(
      'Bearer token-abc',
    );

    const basic = collectionWithAuth({
      type: 'basic',
      username: 'user',
      password: 'pass',
    });
    expect((await resolveGrpcRequest(basic)).metadata['authorization']).toBe(
      `Basic ${Buffer.from('user:pass').toString('base64')}`,
    );
  });

  it('signs JWT bearer auth and resolves variable/secret TLS fields', async () => {
    const { collection, request } = collectionWithAuth(
      {
        type: 'jwtBearer',
        jwtAlgorithm: 'HS256',
        jwtSecret: '{{jwtSecret}}',
        jwtPayload: '{"sub":"grpc-user"}',
        jwtHeaderName: 'Authorization',
        jwtPrefix: 'Bearer',
      },
      {
        headers: [{ key: 'x-tenant', value: 'acme' }],
        body: {
          grpc_metadata: 'x-explicit: from-metadata',
          grpc_root_ca: '{{caPem}}',
          grpc_client_cert: '/certs/client.pem',
          grpc_client_key: '{{clientKeyPem}}',
          grpc_server_name: 'reflection.internal',
        },
      },
    );
    const resolved = await resolveGrpcRequest({
      collection,
      request,
      environment: {
        id: 'env',
        name: 'prod',
        variables: [
          { key: 'caPem', value: '', enabled: true, secret: true },
          {
            key: 'clientKeyPem',
            value: '-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----',
            enabled: true,
            secret: true,
          },
        ],
      },
      resolvedSecrets: {
        jwtSecret: 'top-secret',
        caPem: '-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----',
        clientKeyPem: '-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----',
      },
      secretNames: new Set(['caPem', 'clientKeyPem']),
    });
    expect(resolved.metadata['authorization']).toMatch(/^Bearer eyJ/);
    const token = resolved.metadata['authorization'].replace(/^Bearer /, '');
    const [header, payload, signature] = token.split('.');
    expect(JSON.parse(Buffer.from(header, 'base64url').toString('utf8')).alg).toBe('HS256');
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')).sub).toBe(
      'grpc-user',
    );
    expect(signature).toBeTruthy();
    expect(resolved.metadata['x-tenant']).toBe('acme');
    expect(resolved.metadata['x-explicit']).toBe('from-metadata');
    expect(resolved.rootCa).toContain('BEGIN CERTIFICATE');
    expect(resolved.clientCert).toBe('/certs/client.pem');
    expect(resolved.clientKey).toContain('BEGIN PRIVATE KEY');
    expect(resolved.serverName).toBe('reflection.internal');
    // The private key stays in the TLS config, never in outgoing metadata.
    expect(JSON.stringify(resolved.metadata)).not.toContain('PRIVATE KEY');
  });

  it('signs AWS SigV4 requests and lets explicit metadata override computed auth', async () => {
    const { collection, request } = collectionWithAuth(
      {
        type: 'awsSignature',
        awsAccessKey: 'AKIAIOSFODNN7EXAMPLE',
        awsSecretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        awsRegion: 'us-east-1',
        awsService: 'execute-api',
        awsAttachment: 'header',
      },
      { body: { grpc_metadata: 'x-tenant: demo' } },
    );
    const resolved = await resolveGrpcRequest({
      collection,
      request,
      url: 'https://grpc.example.test/demo.Pinger/Send',
    });
    expect(resolved.metadata['authorization']).toMatch(/^AWS4-HMAC-SHA256 /);
    expect(resolved.metadata['authorization']).toContain('Credential=AKIAIOSFODNN7EXAMPLE/');
    expect(resolved.metadata['authorization']).toContain('/execute-api/aws4_request');
    expect(resolved.metadata['x-tenant']).toBe('demo');

    // Explicit metadata lines win over computed auth and request headers.
    const overridden = await resolveGrpcRequest({
      collection,
      request,
      metadataText: 'authorization: Bearer explicit\nx-tenant: override',
    });
    expect(overridden.metadata['authorization']).toBe('Bearer explicit');
    expect(overridden.metadata['x-tenant']).toBe('override');
  });

  it('uses OAuth2 token resolution and collection session tokens', async () => {
    const oauth = collectionWithAuth({
      type: 'oauth2',
      oauthTokenUrl: 'https://auth.example.test/token',
      oauthClientId: 'client',
      oauthClientSecret: 'secret',
      oauthGrant: 'clientCredentials',
      oauthHeaderPrefix: 'Bearer',
    });
    const resolvedOAuth = await resolveGrpcRequest({
      collection: oauth.collection,
      request: oauth.request,
      oauthTokenResolver: async () => 'Bearer oauth-token-1',
    });
    expect(resolvedOAuth.metadata['authorization']).toBe('Bearer oauth-token-1');

    const session = collectionWithAuth({ type: 'session' });
    const resolvedSession = await resolveGrpcRequest({
      collection: session.collection,
      request: session.request,
      session: {
        kind: 'body',
        token: 'session-token-9',
        allowedOrigins: ['https://grpc.example.test'],
      },
    });
    expect(resolvedSession.metadata['authorization']).toBe('Bearer session-token-9');
  });

  it('keeps explicit headers over auto headers and reports session origin warnings', async () => {
    const { collection, request } = collectionWithAuth(
      { type: 'apikey', apiKeyName: 'x-api-key', apiKeyValue: 'auto-key', apiKeyInHeader: true },
      { headers: [{ key: 'x-api-key', value: 'explicit-key' }] },
    );
    const resolved = await resolveGrpcRequest({ collection, request });
    expect(resolved.metadata['x-api-key']).toBe('explicit-key');

    const session = collectionWithAuth({ type: 'session' });
    const blocked = await resolveGrpcRequest({
      collection: session.collection,
      request: session.request,
      session: {
        kind: 'body',
        token: 'session-token-9',
        allowedOrigins: ['https://other.example.test'],
      },
    });
    expect(blocked.metadata['authorization']).toBeUndefined();
    expect(blocked.warnings.join(' ')).toMatch(/allow-list/);
  });
});
