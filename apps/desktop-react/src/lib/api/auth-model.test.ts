import { describe, expect, it } from 'vitest';
import type { ApiCollectionDocument } from '@shared/contract';
import {
  authToRaw,
  buildSendDocument,
  emptyAuth,
  findRequest,
  parseAuth,
  parseCollection,
  requestAutoHeaders,
  type ApiAuthModel,
} from '../api-model';
import { importPostmanCollection, encodePostmanCollection } from './importers/postman';
import { importRequestly } from './importers/requestly';

function docFrom(raw: Record<string, unknown>): ApiCollectionDocument {
  return {
    id: 'col_auth',
    name: 'Auth',
    document: JSON.stringify(raw),
    updatedAtUnixMs: 1,
  };
}

function fullAuth(partial: Partial<ApiAuthModel> = {}): ApiAuthModel {
  return {
    ...emptyAuth('custom'),
    username: 'ada',
    password: 'p@ss',
    token: 'tok',
    apiKeyName: 'X-Key',
    apiKeyValue: 'key-value',
    apiKeyInHeader: false,
    oauthTokenUrl: 'https://auth.test/token',
    oauthClientId: 'client',
    oauthClientSecret: 'secret',
    oauthScope: 'read write',
    oauthGrant: 'authorizationCodePkce',
    oauthRefreshToken: 'refresh',
    oauthLastRefreshAt: '2026-01-01T00:00:00.000Z',
    oauthAccessTokenExpiresAt: '2026-01-01T01:00:00.000Z',
    oauthAuthorizationUrl: 'https://auth.test/authorize',
    oauthCallbackUrl: 'https://app.test/cb',
    oauthHeaderPrefix: '',
    oauthTokenType: 'idToken',
    oauthCodeChallengeMethod: 'plain',
    oauthState: 'state',
    oauthCustomTokenParams: [
      { id: 'p1', key: 'audience', value: 'https://api.test', enabled: true },
      { id: 'p2', key: 'disabled_param', value: 'off', enabled: false },
    ],
    oauthCustomTokenHeaders: [
      { id: 'h1', key: 'X-Tenant', value: 'demo', enabled: true },
    ],
    digestAlgorithm: 'SHA-256-sess',
    digestQop: 'auth-int',
    digestDisableRetry: true,
    ntlmDomain: 'CORP',
    ntlmWorkstation: 'WS',
    oauth1ConsumerKey: 'ck',
    oauth1ConsumerSecret: 'cs',
    oauth1Token: 'at',
    oauth1TokenSecret: 'ts',
    oauth1SignatureMethod: 'RSA-SHA512',
    oauth1Realm: 'realm',
    oauth1PrivateKey: 'PRIVATE',
    oauth1AddTo: 'body',
    oauth1IncludeBodyHash: true,
    oauth1AddEmptyParams: true,
    oauth1EncodeHeader: true,
    hawkAuthId: 'hid',
    hawkAuthKey: 'hkey',
    hawkAlgorithm: 'sha1',
    hawkUser: 'user',
    hawkNonce: 'nonce',
    hawkTimestamp: '123',
    hawkExt: 'ext',
    hawkApp: 'app',
    hawkDlg: 'dlg',
    hawkIncludePayloadHash: true,
    awsAccessKey: 'AKIA',
    awsSecretKey: 'aws-secret',
    awsSessionToken: 'aws-session',
    awsRegion: 'eu-west-1',
    awsService: 's3',
    awsProfile: 'dev',
    awsAttachment: 'presigned',
    awsExpiry: '900',
    edgeGridAccessToken: 'edge-access',
    edgeGridClientToken: 'edge-client',
    edgeGridClientSecret: 'edge-secret',
    edgeGridHeaderPrefix: 'EG1-HMAC-SHA256',
    edgeGridNonce: 'edge-nonce',
    edgeGridTimestamp: '20260101T00:00:00+0000',
    asapIssuer: 'issuer',
    asapAudience: 'audience',
    asapKeyId: 'kid',
    asapSubject: 'sub',
    asapAdditionalClaims: '{"a":1}',
    asapPrivateKey: 'ASAP-KEY',
    asapAlgorithm: 'PS256',
    asapExpiry: '600',
    jwtAlgorithm: 'ES256',
    jwtSecret: 'jwt-secret',
    jwtSecretBase64: true,
    jwtPayload: '{"sub":"u"}',
    jwtHeaders: '{"kid":"k"}',
    jwtAddTo: 'query',
    jwtHeaderName: 'X-JWT',
    jwtPrefix: '',
    jwtQueryParam: 'jwt',
    customHeaderName: 'X-Custom',
    customHeaderValue: 'raw-value',
    ...partial,
  };
}

describe('auth model', () => {
  it('round-trips every auth field through authToRaw and parseAuth', () => {
    const original = fullAuth();
    const parsed = parseAuth(authToRaw(original));
    expect(parsed).toEqual(original);
  });

  it('preserves explicitly empty header prefixes', () => {
    const oauth2 = parseAuth({ type: 'oauth2', header_prefix: '' });
    expect(oauth2.oauthHeaderPrefix).toBe('');
    const queryJwt = parseAuth({
      type: 'jwtBearer',
      jwt_prefix: '',
      jwt_payload: '{}',
      jwt_secret: 's',
    });
    expect(queryJwt.jwtPrefix).toBe('');
    const requestlyJwt = parseAuth({
      type: 'jwt_bearer',
      algorithm: 'HS256',
      signingKey: 'secret',
      payload: '{}',
      jwtHeader: '{}',
      attachment: { placement: 'header', headerName: 'Authorization', prefix: '' },
    });
    expect(requestlyJwt.jwtPrefix).toBe('');
    expect(requestlyJwt.jwtAddTo).toBe('header');
  });

  it('parses Postman-style auth arrays for all supported auth types', () => {
    const cases: Record<string, [Record<string, any>, Partial<ApiAuthModel>]> = {
      basic: [{ type: 'basic', basic: [{ key: 'username', value: 'u' }, { key: 'password', value: 'p' }] }, { type: 'basic', username: 'u', password: 'p' }],
      bearer: [{ type: 'bearer', bearer: [{ key: 'token', value: 't' }] }, { type: 'bearer', token: 't' }],
      apikey: [
        { type: 'apikey', apikey: [{ key: 'key', value: 'X' }, { key: 'value', value: 'v' }, { key: 'in', value: 'query' }] },
        { type: 'apikey', apiKeyName: 'X', apiKeyValue: 'v', apiKeyInHeader: false },
      ],
      digest: [
        { type: 'digest', digest: [{ key: 'username', value: 'u' }, { key: 'password', value: 'p' }, { key: 'algorithm', value: 'SHA-512-256-sess' }, { key: 'qop', value: 'auth-int' }, { key: 'disableRetry', value: 'true' }] },
        { type: 'digest', username: 'u', password: 'p', digestAlgorithm: 'SHA-512-256-sess', digestQop: 'auth-int', digestDisableRetry: true },
      ],
      ntlm: [
        { type: 'ntlm', ntlm: [{ key: 'username', value: 'u' }, { key: 'password', value: 'p' }, { key: 'domain', value: 'D' }, { key: 'workstation', value: 'W' }] },
        { type: 'ntlm', username: 'u', password: 'p', ntlmDomain: 'D', ntlmWorkstation: 'W' },
      ],
      jwt: [
        { type: 'jwt', jwt: [{ key: 'algorithm', value: 'PS256' }, { key: 'secret', value: 'k' }, { key: 'secretBase64', value: 'true' }, { key: 'payload', value: '{"sub":"u"}' }, { key: 'headers', value: '{"kid":"k"}' }, { key: 'addTokenTo', value: 'queryParams' }, { key: 'queryParamKey', value: 'jwt' }, { key: 'headerPrefix', value: 'Token' }] },
        { type: 'jwtBearer', jwtAlgorithm: 'PS256', jwtSecret: 'k', jwtSecretBase64: true, jwtPayload: '{"sub":"u"}', jwtHeaders: '{"kid":"k"}', jwtAddTo: 'query', jwtQueryParam: 'jwt', jwtPrefix: 'Token' },
      ],
      oauth1: [
        { type: 'oauth1', oauth1: [{ key: 'consumerKey', value: 'ck' }, { key: 'consumerSecret', value: 'cs' }, { key: 'accessToken', value: 'at' }, { key: 'tokenSecret', value: 'ts' }, { key: 'signatureMethod', value: 'HMAC-SHA512' }, { key: 'realm', value: 'R' }, { key: 'addParamsToHeader', value: 'false' }, { key: 'includeBodyHash', value: 'true' }, { key: 'addEmptyParamsToSign', value: 'true' }, { key: 'encodeOAuthParamsInHeader', value: 'true' }, { key: 'privateKey', value: 'PK' }] },
        { type: 'oauth1', oauth1ConsumerKey: 'ck', oauth1ConsumerSecret: 'cs', oauth1Token: 'at', oauth1TokenSecret: 'ts', oauth1SignatureMethod: 'HMAC-SHA512', oauth1Realm: 'R', oauth1AddTo: 'body', oauth1IncludeBodyHash: true, oauth1AddEmptyParams: true, oauth1EncodeHeader: true, oauth1PrivateKey: 'PK' },
      ],
      hawk: [
        { type: 'hawk', hawk: [{ key: 'authId', value: 'id' }, { key: 'authKey', value: 'key' }, { key: 'algorithm', value: 'sha1' }, { key: 'user', value: 'u' }, { key: 'nonce', value: 'n' }, { key: 'timestamp', value: '1' }, { key: 'ext', value: 'e' }, { key: 'app', value: 'a' }, { key: 'dlg', value: 'd' }, { key: 'includePayloadHash', value: 'true' }] },
        { type: 'hawk', hawkAuthId: 'id', hawkAuthKey: 'key', hawkAlgorithm: 'sha1', hawkUser: 'u', hawkNonce: 'n', hawkTimestamp: '1', hawkExt: 'e', hawkApp: 'a', hawkDlg: 'd', hawkIncludePayloadHash: true },
      ],
      awsv4: [
        { type: 'awsv4', awsv4: [{ key: 'accessKey', value: 'AKIA' }, { key: 'secretKey', value: 'sk' }, { key: 'sessionToken', value: 'st' }, { key: 'region', value: 'eu-west-1' }, { key: 'service', value: 's3' }, { key: 'profileName', value: 'dev' }, { key: 'addAuthDataTo', value: 'queryParams' }, { key: 'expirySeconds', value: '120' }] },
        { type: 'awsSignature', awsAccessKey: 'AKIA', awsSecretKey: 'sk', awsSessionToken: 'st', awsRegion: 'eu-west-1', awsService: 's3', awsProfile: 'dev', awsAttachment: 'presigned', awsExpiry: '120' },
      ],
      edgegrid: [
        { type: 'edgegrid', edgegrid: [{ key: 'accessToken', value: 'at' }, { key: 'clientToken', value: 'ct' }, { key: 'clientSecret', value: 'cs' }, { key: 'headerPrefix', value: 'EG1-HMAC-SHA256' }, { key: 'nonce', value: 'n' }, { key: 'timestamp', value: 't' }] },
        { type: 'akamaiEdgeGrid', edgeGridAccessToken: 'at', edgeGridClientToken: 'ct', edgeGridClientSecret: 'cs', edgeGridNonce: 'n', edgeGridTimestamp: 't' },
      ],
      asap: [
        { type: 'asap', asap: [{ key: 'algorithm', value: 'PS256' }, { key: 'issuer', value: 'iss' }, { key: 'audience', value: 'aud' }, { key: 'keyId', value: 'kid' }, { key: 'subject', value: 'sub' }, { key: 'additionalClaims', value: '{"x":1}' }, { key: 'privateKey', value: 'PK' }, { key: 'expiry', value: '300' }] },
        { type: 'asap', asapAlgorithm: 'PS256', asapIssuer: 'iss', asapAudience: 'aud', asapKeyId: 'kid', asapSubject: 'sub', asapAdditionalClaims: '{"x":1}', asapPrivateKey: 'PK', asapExpiry: '300' },
      ],
      custom: [
        { type: 'custom', custom: [{ key: 'headerName', value: 'X-Raw' }, { key: 'headerValue', value: 'v' }] },
        { type: 'custom', customHeaderName: 'X-Raw', customHeaderValue: 'v' },
      ],
    };
    for (const [name, [raw, expected]] of Object.entries(cases)) {
      expect(parseAuth(raw), name).toMatchObject(expected);
    }
  });

  it('shows pending auto headers for computed auth without sending placeholder values', () => {
    const computed: Partial<ApiAuthModel>[] = [
      { type: 'jwtBearer', jwtAlgorithm: 'HS256', jwtSecret: 's', jwtPayload: '{}' },
      { type: 'oauth1', oauth1ConsumerKey: 'ck', oauth1SignatureMethod: 'HMAC-SHA256' },
      { type: 'hawk', hawkAuthId: 'id', hawkAuthKey: 'key' },
      { type: 'awsSignature', awsAccessKey: 'AKIA', awsSecretKey: 'sk' },
      { type: 'akamaiEdgeGrid', edgeGridAccessToken: 'a', edgeGridClientToken: 'c', edgeGridClientSecret: 's' },
      { type: 'asap', asapIssuer: 'i', asapAudience: 'a', asapKeyId: 'k', asapPrivateKey: 'p' },
      { type: 'custom', customHeaderName: 'X-Raw', customHeaderValue: 'raw' },
      { type: 'digest', username: 'u', password: 'p', digestAlgorithm: 'SHA-256-sess', digestQop: 'auth-int' },
      { type: 'ntlm', username: 'u', password: 'p', ntlmDomain: 'D', ntlmWorkstation: 'W' },
    ];
    for (const partial of computed) {
      const auth = { ...emptyAuth(), ...partial } as ApiAuthModel;
      const collection = parseCollection(
        docFrom({
          version: 3,
          id: 'col_auth',
          name: 'Auth',
          items: [
            {
              type: 'request',
              id: 'r1',
              name: 'R',
              method: 'GET',
              url: 'https://api.test/x',
              auth: authToRaw(auth),
              headers: [],
            },
          ],
        }),
      );
      const request = findRequest(collection, 'r1')!;
      const auto = requestAutoHeaders(request, collection.auth);
      expect(auto.some((header) => header.pending === true), auth.type).toBe(true);
      const document = buildSendDocument(collection, request);
      const sentHeaders = document.headers as { name: string; value: string }[];
      if (auth.type !== 'digest' && auth.type !== 'ntlm') {
        expect(sentHeaders.some((header) => header.name === 'Authorization'), auth.type).toBe(false);
      }
      expect(
        sentHeaders.some((header) => header.value.includes('generated at send time')),
        auth.type,
      ).toBe(false);
      if (auth.type === 'digest') {
        expect(document.auth).toMatchObject({
          type: 'digest',
          username: 'u',
          password: 'p',
          algorithm: 'SHA-256-sess',
          qop: 'auth-int',
        });
      }
      if (auth.type === 'ntlm') {
        expect(document.auth).toEqual({
          type: 'ntlm',
          username: 'u',
          password: 'p',
          domain: 'D',
          workstation: 'W',
        });
      }
    }
  });

  it('respects explicit overrides and disabled auto headers for challenge auth', () => {
    const baseRaw = {
      version: 3,
      id: 'col_auth',
      name: 'Auth',
      items: [
        {
          type: 'request',
          id: 'r1',
          name: 'R',
          method: 'GET',
          url: 'https://api.test/x',
          auth: authToRaw({ ...emptyAuth(), type: 'digest', username: 'u', password: 'p' }),
          headers: [],
        },
      ],
    };
    let collection = parseCollection(docFrom(baseRaw));
    let request = findRequest(collection, 'r1')!;
    expect(buildSendDocument(collection, request).auth).toMatchObject({ type: 'digest' });

    collection = parseCollection(
      docFrom({
        ...baseRaw,
        items: [
          {
            ...baseRaw.items[0],
            headers: [{ key: 'Authorization', value: 'Digest manual', enabled: true }],
          },
        ],
      }),
    );
    request = findRequest(collection, 'r1')!;
    expect(buildSendDocument(collection, request).auth).toBeUndefined();
    expect(
      (buildSendDocument(collection, request).headers as { name: string }[]).some(
        (header) => header.name === 'Authorization',
      ),
    ).toBe(true);

    collection = parseCollection(
      docFrom({
        ...baseRaw,
        items: [{ ...baseRaw.items[0], disabled_auto_headers: ['authorization'] }],
      }),
    );
    request = findRequest(collection, 'r1')!;
    expect(buildSendDocument(collection, request).auth).toBeUndefined();
  });

  it('imports every Requestly v1.1 auth type and field', () => {
    const authRecord = (id: string, auth: Record<string, unknown>) => ({
      id,
      type: 'api',
      parentId: 'c1',
      name: id,
      data: {
        type: 'http',
        request: { url: 'https://api.test/x', method: 'GET' },
        auth,
      },
    });
    const document = JSON.stringify({
      meta: { version: '1.1.0' },
      records: [
        { id: 'c1', type: 'collection', name: 'Auths', data: {} },
        authRecord('basic', { type: 'basic_auth', username: 'u', password: 'p' }),
        authRecord('bearer', { type: 'bearer_token', token: 't', headerPrefix: 'Bearer' }),
        authRecord('apikey', { type: 'api_key', key: 'X-Key', value: 'v', placement: 'query_param' }),
        authRecord('digest', {
          type: 'digest_auth',
          username: 'u',
          password: 'p',
          algorithm: 'SHA-256-sess',
          qop: 'auth-int',
          disableRetry: true,
        }),
        authRecord('ntlm', {
          type: 'ntlm',
          username: 'u',
          password: 'p',
          domain: 'CORP',
          workstation: 'WS',
        }),
        authRecord('oauth2', {
          type: 'oauth_2',
          config: {
            grantType: 'authorization_code_pkce',
            authUrl: 'https://auth.test/authorize',
            tokenUrl: 'https://auth.test/token',
            callbackUrl: 'https://app.test/cb',
            clientId: 'cid',
            clientSecret: 'cs',
            challengeMethod: 'plain',
            scope: 'read',
            state: 'st',
          },
          headerPrefix: 'Token',
          tokenSelection: 'id',
        }),
        authRecord('oauth2manual', {
          type: 'oauth_2',
          config: { grantType: 'manual', token: 'manual-token' },
        }),
        authRecord('oauth1', {
          type: 'oauth_1',
          consumerKey: 'ck',
          consumerSecret: 'cs',
          accessToken: 'at',
          tokenSecret: 'ts',
          signing: { signatureMethod: 'RSA-SHA256', privateKey: 'PRIVATE' },
          realm: 'realm',
          parameterTransmission: 'body',
          includeBodyHash: true,
          addEmptyParametersToSignature: true,
          encodeOAuthParametersInHeader: true,
        }),
        authRecord('jwt', {
          type: 'jwt_bearer',
          algorithm: 'PS256',
          signingKey: 'KEY',
          secretBase64Encoded: true,
          payload: '{"sub":"u"}',
          jwtHeader: '{"kid":"k"}',
          attachment: { placement: 'queryParam', paramName: 'jwt' },
        }),
        authRecord('hawk', {
          type: 'hawk',
          authId: 'hid',
          authKey: 'hkey',
          algorithm: 'sha1',
          user: 'u',
          nonce: 'n',
          timestamp: '1',
          ext: 'e',
          app: 'a',
          dlg: 'd',
          includePayloadHash: true,
        }),
        authRecord('aws', {
          type: 'aws_sig_v4',
          signatureVersion: 'v4',
          accessKeyId: 'AKIA',
          secretAccessKey: 'SK',
          sessionToken: 'ST',
          region: 'eu-west-1',
          service: 's3',
          profileName: 'dev',
          attachment: 'presigned_url',
          expirySeconds: 900,
        }),
        authRecord('awslive', {
          type: 'aws_sig_v4',
          signatureVersion: 'v4',
          accessKeyId: 'AKIA',
          secretAccessKey: 'SK',
          region: 'us-east-1',
          service: 'execute-api',
          attachment: 'live_request',
        }),
      ],
    });
    const result = importRequestly(document);
    const authOf = (name: string) => {
      const request = result.collections[0].items.find(
        (item) => item.kind === 'request' && item.name === name,
      );
      if (!request || request.kind !== 'request') throw new Error(`missing ${name}`);
      return request.auth;
    };
    expect(authOf('basic')).toMatchObject({ type: 'basic', username: 'u', password: 'p' });
    expect(authOf('bearer')).toMatchObject({ type: 'bearer', token: 't' });
    expect(authOf('apikey')).toMatchObject({
      type: 'apikey',
      apiKeyName: 'X-Key',
      apiKeyValue: 'v',
      apiKeyInHeader: false,
    });
    expect(authOf('digest')).toMatchObject({
      type: 'digest',
      username: 'u',
      password: 'p',
      digestAlgorithm: 'SHA-256-sess',
      digestQop: 'auth-int',
      digestDisableRetry: true,
    });
    expect(authOf('ntlm')).toMatchObject({
      type: 'ntlm',
      username: 'u',
      password: 'p',
      ntlmDomain: 'CORP',
      ntlmWorkstation: 'WS',
    });
    expect(authOf('oauth2')).toMatchObject({
      type: 'oauth2',
      oauthGrant: 'authorizationCodePkce',
      oauthAuthorizationUrl: 'https://auth.test/authorize',
      oauthTokenUrl: 'https://auth.test/token',
      oauthCallbackUrl: 'https://app.test/cb',
      oauthClientId: 'cid',
      oauthClientSecret: 'cs',
      oauthCodeChallengeMethod: 'plain',
      oauthScope: 'read',
      oauthState: 'st',
      oauthHeaderPrefix: 'Token',
      oauthTokenType: 'idToken',
    });
    expect(authOf('oauth2manual')).toMatchObject({
      type: 'oauth2',
      oauthGrant: 'manual',
      token: 'manual-token',
    });
    expect(authOf('oauth1')).toMatchObject({
      type: 'oauth1',
      oauth1ConsumerKey: 'ck',
      oauth1ConsumerSecret: 'cs',
      oauth1Token: 'at',
      oauth1TokenSecret: 'ts',
      oauth1SignatureMethod: 'RSA-SHA256',
      oauth1PrivateKey: 'PRIVATE',
      oauth1Realm: 'realm',
      oauth1AddTo: 'body',
      oauth1IncludeBodyHash: true,
      oauth1AddEmptyParams: true,
      oauth1EncodeHeader: true,
    });
    expect(authOf('jwt')).toMatchObject({
      type: 'jwtBearer',
      jwtAlgorithm: 'PS256',
      jwtSecret: 'KEY',
      jwtSecretBase64: true,
      jwtPayload: '{"sub":"u"}',
      jwtHeaders: '{"kid":"k"}',
      jwtAddTo: 'query',
      jwtQueryParam: 'jwt',
    });
    expect(authOf('hawk')).toMatchObject({
      type: 'hawk',
      hawkAuthId: 'hid',
      hawkAuthKey: 'hkey',
      hawkAlgorithm: 'sha1',
      hawkUser: 'u',
      hawkNonce: 'n',
      hawkTimestamp: '1',
      hawkExt: 'e',
      hawkApp: 'a',
      hawkDlg: 'd',
      hawkIncludePayloadHash: true,
    });
    expect(authOf('aws')).toMatchObject({
      type: 'awsSignature',
      awsAccessKey: 'AKIA',
      awsSecretKey: 'SK',
      awsSessionToken: 'ST',
      awsRegion: 'eu-west-1',
      awsService: 's3',
      awsProfile: 'dev',
      awsAttachment: 'presigned',
      awsExpiry: '900',
    });
    expect(authOf('awslive').awsAttachment).toBe('header');
  });

  it('round-trips every auth type through Postman export and import', () => {
    const auths: ApiAuthModel[] = [
      fullAuth({ type: 'basic' }),
      fullAuth({ type: 'bearer' }),
      fullAuth({ type: 'apikey' }),
      fullAuth({ type: 'oauth2' }),
      fullAuth({ type: 'digest' }),
      fullAuth({ type: 'ntlm' }),
      fullAuth({ type: 'jwtBearer' }),
      fullAuth({ type: 'oauth1' }),
      fullAuth({ type: 'hawk' }),
      fullAuth({ type: 'awsSignature' }),
      fullAuth({ type: 'akamaiEdgeGrid' }),
      fullAuth({ type: 'asap' }),
      fullAuth({ type: 'custom' }),
    ];
    const collection = parseCollection(
      docFrom({
        version: 3,
        id: 'col_auth',
        name: 'Auth export',
        items: auths.map((auth, index) => ({
          type: 'request',
          id: `r${index}`,
          name: auth.type,
          method: 'GET',
          url: 'https://api.test/x',
          auth: authToRaw(auth),
          headers: [],
        })),
      }),
    );
    const exported = encodePostmanCollection(collection);
    const imported = importPostmanCollection(exported).collection;
    for (const original of auths) {
      const request = imported.items.find(
        (item) => item.kind === 'request' && item.name === original.type,
      );
      expect(request, original.type).toBeTruthy();
      if (!request || request.kind !== 'request') continue;
      const parsed = request.auth;
      if (original.type === 'custom') {
        expect(parsed).toMatchObject({
          type: 'apikey',
          apiKeyName: original.customHeaderName,
          apiKeyValue: original.customHeaderValue,
          apiKeyInHeader: true,
        });
        continue;
      }
      const fieldsByType: Record<string, (keyof ApiAuthModel)[]> = {
        basic: ['username', 'password'],
        bearer: ['token'],
        apikey: ['apiKeyName', 'apiKeyValue', 'apiKeyInHeader'],
        oauth2: [
          'oauthTokenUrl',
          'oauthAuthorizationUrl',
          'oauthCallbackUrl',
          'oauthClientId',
          'oauthClientSecret',
          'oauthScope',
          'oauthGrant',
          'oauthRefreshToken',
          'oauthHeaderPrefix',
          'oauthTokenType',
          'oauthCodeChallengeMethod',
          'oauthState',
          'oauthCustomTokenParams',
          'oauthCustomTokenHeaders',
          'token',
        ],
        digest: ['username', 'password', 'digestAlgorithm', 'digestQop', 'digestDisableRetry'],
        ntlm: ['username', 'password', 'ntlmDomain', 'ntlmWorkstation'],
        jwtBearer: [
          'jwtAlgorithm',
          'jwtSecret',
          'jwtSecretBase64',
          'jwtPayload',
          'jwtHeaders',
          'jwtAddTo',
          'jwtHeaderName',
          'jwtPrefix',
          'jwtQueryParam',
        ],
        oauth1: [
          'oauth1ConsumerKey',
          'oauth1ConsumerSecret',
          'oauth1Token',
          'oauth1TokenSecret',
          'oauth1SignatureMethod',
          'oauth1Realm',
          'oauth1PrivateKey',
          'oauth1AddTo',
          'oauth1IncludeBodyHash',
          'oauth1AddEmptyParams',
          'oauth1EncodeHeader',
        ],
        hawk: [
          'hawkAuthId',
          'hawkAuthKey',
          'hawkAlgorithm',
          'hawkUser',
          'hawkNonce',
          'hawkTimestamp',
          'hawkExt',
          'hawkApp',
          'hawkDlg',
          'hawkIncludePayloadHash',
        ],
        awsSignature: [
          'awsAccessKey',
          'awsSecretKey',
          'awsSessionToken',
          'awsRegion',
          'awsService',
          'awsProfile',
          'awsAttachment',
          'awsExpiry',
        ],
        akamaiEdgeGrid: [
          'edgeGridAccessToken',
          'edgeGridClientToken',
          'edgeGridClientSecret',
          'edgeGridHeaderPrefix',
          'edgeGridNonce',
          'edgeGridTimestamp',
        ],
        asap: [
          'asapAlgorithm',
          'asapIssuer',
          'asapAudience',
          'asapKeyId',
          'asapSubject',
          'asapAdditionalClaims',
          'asapPrivateKey',
          'asapExpiry',
        ],
      };
      expect(parsed.type, original.type).toBe(original.type);
      for (const key of fieldsByType[original.type] ?? []) {
        expect(parsed[key], `${original.type}.${key}`).toEqual(original[key]);
      }
    }
  });

  it('replaces same-name query parameters for API key query auth', () => {
    const collection = parseCollection(
      docFrom({
        version: 3,
        id: 'col_auth',
        name: 'Auth',
        items: [
          {
            type: 'request',
            id: 'r1',
            name: 'R',
            method: 'GET',
            url: 'https://api.test/x?X-Key=old&keep=1',
            auth: authToRaw({
              ...emptyAuth(),
              type: 'apikey',
              apiKeyName: 'X-Key',
              apiKeyValue: 'new value',
              apiKeyInHeader: false,
            }),
          },
        ],
      }),
    );
    const document = buildSendDocument(collection, findRequest(collection, 'r1')!);
    const url = new URL(String(document.url));
    expect(url.searchParams.getAll('X-Key')).toEqual(['new value']);
    expect(url.searchParams.get('keep')).toBe('1');
  });
});
