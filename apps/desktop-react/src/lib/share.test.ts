import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  OpenApiContract,
  buildCurlCommand,
  buildResponseDiff,
  buildShareReport,
  buildSnippet,
  diagnoseExchange,
  explainExchange,
  jwtFromHeaders,
  jwtSignatureStatus,
  parseHarDocument,
  parseJwt,
  parseOpenApiDocument,
  parseProtoSchema,
  parseYamlSubset,
  redactBody,
  redactHeaders,
  redactUrl,
  shellQuote,
  verifyJwtHmac,
} from './share';

const base64url = (value: string | Buffer): string =>
  Buffer.from(value).toString('base64url');

function makeJwt(header: object, payload: object, secret?: string): string {
  const head = base64url(JSON.stringify(header));
  const body = base64url(JSON.stringify(payload));
  const data = `${head}.${body}`;
  const sig = secret
    ? createHmac('sha256', secret).update(data).digest('base64url')
    : base64url('signature');
  return `${data}.${sig}`;
}

describe('JWT helpers', () => {
  it('decodes header/payload claims and reports validity', () => {
    const token = makeJwt(
      { alg: 'HS256', typ: 'JWT' },
      {
        sub: 'user-1',
        iss: 'https://issuer.test',
        aud: ['api', 'web'],
        scope: 'read write',
        jti: 'id-1',
        iat: 1000,
        exp: 2000,
        nbf: 1000,
      },
    );
    const parsed = parseJwt(`Bearer ${token}`)!;
    expect(parsed).not.toBeNull();
    expect(parsed.algorithm).toBe('HS256');
    expect(parsed.type).toBe('JWT');
    expect(parsed.subject).toBe('user-1');
    expect(parsed.issuer).toBe('https://issuer.test');
    expect(parsed.audience).toEqual(['api', 'web']);
    expect(parsed.scopes).toEqual(['read', 'write']);
    expect(parsed.tokenId).toBe('id-1');
    expect(parsed.expiresAt?.toISOString()).toBe('1970-01-01T00:33:20.000Z');
    expect(parsed.issuedAt?.toISOString()).toBe('1970-01-01T00:16:40.000Z');
    expect(parsed.notBefore?.toISOString()).toBe('1970-01-01T00:16:40.000Z');
    expect(parsed.validityAt(new Date(1500 * 1000))).toBe('valid');
    expect(parsed.validityAt(new Date(2000 * 1000))).toBe('expired');
    expect(parsed.expiryLabel(new Date(1500 * 1000))).toBe('expires in 8m');
    expect(parsed.expiryLabel(new Date(2100 * 1000))).toBe('expired 1m ago');
    expect(parsed.prettyPayload()).toContain('"sub": "user-1"');
    expect(parsed.prettyHeader()).toContain('"alg": "HS256"');
    expect(jwtSignatureStatus(parsed)).toBe('unverified');
  });

  it('handles invalid tokens, not-yet-valid and no-expiry tokens, and finds JWTs in headers/cookies', () => {
    expect(parseJwt('opaque')).toBeNull();
    expect(parseJwt('a.b.c')).toBeNull();
    expect(parseJwt('')).toBeNull();
    const noExp = parseJwt(makeJwt({ alg: 'none' }, { sub: 'a', nbf: 5000 }))!;
    expect(noExp.validityAt(new Date(1000 * 1000))).toBe('notYetValid');
    expect(noExp.expiryLabel(new Date())).toBe('no expiry');
    expect(jwtSignatureStatus(noExp)).toBe('unsecured');
    const fut = parseJwt(makeJwt({ alg: 'none' }, { sub: 'a', nbf: 5000 }))!;
    expect(fut.validityAt(new Date(6000 * 1000))).toBe('noExpiry');
    const cookieToken = makeJwt({ alg: 'HS256' }, { sub: 'cookie' });
    expect(jwtFromHeaders({ Cookie: `a=1; session=${cookieToken}` })?.subject).toBe(
      'cookie',
    );
    expect(jwtFromHeaders({ 'X-Jwt': cookieToken })?.subject).toBe('cookie');
    expect(jwtFromHeaders({ 'X-Other': 'none' })).toBeNull();
  });

  it('verifies HMAC signatures locally', async () => {
    const token = parseJwt(makeJwt({ alg: 'HS256' }, { sub: 'a', exp: 9999999999 }, 'topsecret'))!;
    expect(await verifyJwtHmac(token, 'topsecret')).toBe('verified');
    expect(await verifyJwtHmac(token, 'wrong')).toBe('invalid');
    expect(await verifyJwtHmac(token, '')).toBe('unverified');
  });
});

describe('code snippets', () => {
  const request = {
    method: 'post',
    url: "https://api.example.com/v1/items?x=it's",
    headers: {
      Host: 'api.example.com',
      'Content-Type': 'application/json',
      'Content-Length': '9',
      Authorization: "Bearer it's-secret",
      'X-Plain': 'value',
    },
    body: '{"a":"b"}',
    status: 201,
  };

  it('builds curl with shell quoting and skips transport headers', () => {
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    const curl = buildCurlCommand({
      method: 'post',
      url: request.url,
      headers: request.headers,
      body: request.body,
    });
    expect(curl).toMatch(/^curl -X POST /);
    expect(curl).not.toContain('-H \'Host:');
    expect(curl).not.toContain('Content-Length');
    // Header values with single quotes are skipped for readability.
    expect(curl).not.toContain('Authorization');
    expect(curl).toContain("-H 'Content-Type: application/json'");
    expect(curl).toContain("-H 'X-Plain: value'");
    expect(curl).toContain(`--data-raw '{"a":"b"}'`);
    expect(buildSnippet('curl', request)).toBe(curl);
  });

  it('builds every snippet format with method, url, headers and body', () => {
    for (const format of [
      'httpie',
      'fetch',
      'node',
      'pythonRequests',
      'pythonHttpx',
      'go',
      'rust',
      'raw',
      'pytest',
      'jest',
      'goTest',
    ] as const) {
      const snippet = buildSnippet(format, request);
      expect(snippet).toContain('api.example.com');
      expect(snippet.toLowerCase()).toContain('post');
    }
    const fetch = buildSnippet('fetch', request);
    expect(fetch).toContain('await fetch(');
    expect(fetch).toContain('"X-Plain": "value"');
    expect(fetch).toContain('body: "{\\"a\\":\\"b\\"}"');
    const py = buildSnippet('pythonRequests', request);
    expect(py).toContain('import requests');
    expect(py).toContain("'X-Plain': 'value'");
    const pytest = buildSnippet('pytest', request);
    expect(pytest).toContain('assert response.status_code == 201');
    const raw = buildSnippet('raw', request);
    expect(raw).toContain('POST /v1/items?x=it%27s HTTP/1.1');
    expect(raw).toContain('Host: api.example.com');
    expect(raw).toContain('Content-Length: 9');
  });
});

describe('redaction and share reports', () => {
  it('redacts URLs, headers, text and JSON/form bodies', () => {
    expect(redactUrl('https://u:p@api.test/a?token=abc&q=1&api_key=xyz')).toEqual({
      value: 'https://[redacted]@api.test/a?token=[redacted]&q=1&api_key=[redacted]',
      redactions: 3,
    });
    const headers = redactHeaders({
      Authorization: 'Bearer abc',
      Cookie: 'sid=1',
      'X-Info': 'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig',
    });
    expect(headers.value.Authorization).toBe('[redacted]');
    expect(headers.value.Cookie).toBe('[redacted]');
    expect(headers.value['X-Info']).toBe('jwt [redacted]');
    expect(headers.redactions).toBe(3);
    const json = redactBody('{"password":"hunter2","nested":{"token":"x"},"ok":1}', 'application/json');
    expect(json.text).toContain('"password": "[redacted]"');
    expect(json.text).toContain('"token": "[redacted]"');
    expect(json.text).not.toContain('hunter2');
    expect(json.redactions).toBe(2);
    const form = redactBody('user=a&password=b&token=c', 'application/x-www-form-urlencoded');
    expect(form.text).toBe('user=a&password=[redacted]&token=[redacted]');
    const long = redactBody('x'.repeat(40), 'text/plain', { maxChars: 20 });
    expect(long.truncated).toBe(true);
    expect(long.text).toContain('truncated at 0 KiB');
    expect(redactBody('<binary 10 bytes>', 'application/octet-stream').binary).toBe(true);
  });

  it('builds a redacted markdown/HTML/JSON report with curl', () => {
    const report = buildShareReport({
      exchange: {
        method: 'POST',
        url: 'https://api.example.com/login?token=secret',
        host: 'api.example.com',
        path: '/login?token=secret',
        scheme: 'https',
        protocol: 'h2',
        status: 401,
        durationMs: 42,
        size: 20,
        requestHeaders: {
          Authorization: 'Bearer topsecret',
          'Content-Type': 'application/json',
        },
        responseHeaders: { 'Content-Type': 'application/json' },
        requestBody: '{"password":"hunter2"}',
        responseBody: '{"error":"bad"}',
      },
      sessionLabel: 'demo',
      appVersion: '0.10.9',
      appBuild: '42',
      platform: 'macos',
      generatedAt: new Date('2026-12-04T10:00:00Z'),
    });
    expect(report.redactions).toBeGreaterThanOrEqual(3);
    expect(report.markdown).toContain('# HTK request report');
    expect(report.markdown).toContain('**Status:** 401');
    expect(report.markdown).not.toContain('topsecret');
    expect(report.markdown).not.toContain('hunter2');
    expect(report.markdown).toContain('token=[redacted]');
    expect(report.html).toContain('<!doctype html>');
    expect(JSON.parse(report.json)).toMatchObject({
      format: 'htk.share-report',
      version: 1,
      request: { method: 'POST', url: 'https://api.example.com/login?token=[redacted]' },
      response: { status: 401 },
    });
    expect(report.fileName('markdown')).toBe('htk-report-20261204T100000Z.md');
    expect(report.textFor('json')).toBe(report.json);
  });
});

describe('response diff and diagnosis', () => {
  const previous = {
    method: 'GET',
    path: '/items',
    status: 200,
    durationMs: 10,
    responseHeaders: { 'Content-Type': 'application/json', Etag: 'a' },
  };
  const current = {
    method: 'GET',
    path: '/items',
    status: 500,
    durationMs: 20,
    responseHeaders: { 'Content-Type': 'text/plain', 'X-New': '1' },
  };

  it('reports status, header and body changes', () => {
    const diff = buildResponseDiff({
      previous,
      current,
      previousBody: 'a\nb\nc',
      currentBody: 'a\nx\nc',
    });
    expect(diff).toContain('Status: 200 -> 500');
    expect(diff).toContain('- Etag: a');
    expect(diff).toContain('- Content-Type: application/json');
    expect(diff).toContain('+ Content-Type: text/plain');
    expect(diff).toContain('+ X-New: 1');
    expect(diff).toContain('-b');
    expect(diff).toContain('+x');
    expect(
      buildResponseDiff({ previous, current: previous, previousBody: 'same', currentBody: 'same' }),
    ).toContain('(no body changes)');
  });

  it('diagnoses common failures and produces a local explanation', () => {
    const exchange = {
      method: 'GET',
      url: 'https://api.example.com/items',
      host: 'api.example.com',
      path: '/items',
      scheme: 'https',
      status: 401,
      durationMs: 1200,
      requestHeaders: { Authorization: 'Bearer secret', Origin: 'https://app.test' },
      responseHeaders: { 'Content-Type': 'application/json', 'Retry-After': '5' },
      responseBody: '{"error":"nope"}',
    };
    const findings = diagnoseExchange(exchange);
    expect(findings.map((finding) => finding.title)).toEqual(
      expect.arrayContaining([
        'Authentication required',
        'CORS header missing',
        'Slow request (1200 ms)',
      ]),
    );
    const explanation = explainExchange(exchange);
    expect(explanation.headline).toBe('Authentication required');
    expect(explanation.toPromptText()).not.toContain('Bearing');
    expect(explanation.toPromptText()).not.toContain('Bearer secret');
    expect(explanation.toPlainText()).toContain('HTK local explanation');
    expect(explanation.toPlainText()).toContain('Next checks');
    expect(explanation.evidence.some((item) => item.label === 'Authorization')).toBe(true);
  });
});

describe('OpenAPI contract validation', () => {
  const spec = {
    openapi: '3.0.3',
    info: { title: 'Demo API', version: '1.0.0' },
    servers: [{ url: 'https://api.example.com/v1' }],
    paths: {
      '/items/{id}': {
        get: {
          parameters: [{ name: 'id', in: 'path', required: true }],
          responses: {
            '200': {
              description: 'ok',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['id', 'name'],
                    properties: {
                      id: { type: 'string' },
                      name: { type: 'string' },
                      tags: { type: 'array', items: { type: 'string' } },
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/items': {
        post: {
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['name'],
                  properties: { name: { type: 'string' } },
                },
              },
            },
          },
          responses: { '201': { description: 'created' } },
        },
      },
    },
  };

  it('parses JSON and YAML specs and validates exchanges', () => {
    const contract = parseOpenApiDocument(JSON.stringify(spec));
    expect(contract.title).toBe('Demo API');
    expect(contract.version).toBe('3.0.3');
    expect(contract.operations()).toHaveLength(2);

    const ok = contract.validate({
      method: 'GET',
      url: 'https://api.example.com/v1/items/42',
      status: 200,
      responseHeaders: { 'Content-Type': 'application/json' },
      responseBody: '{"id":"42","name":"thing","tags":["a"]}',
    });
    expect(ok.matched).toBe(true);
    expect(ok.operation).toBe('GET /items/{id}');
    expect(ok.clean).toBe(true);

    const bad = contract.validate({
      method: 'GET',
      url: 'https://api.example.com/v1/items/42',
      status: 200,
      responseHeaders: { 'Content-Type': 'application/json' },
      responseBody: '{"id":42,"tags":["a",3]}',
    });
    expect(bad.clean).toBe(false);
    expect(bad.findings.map((finding) => finding.title)).toEqual(
      expect.arrayContaining([
        'Unexpected type',
        'Missing required property',
        'Unexpected type',
      ]),
    );

    const missing = contract.validate({
      method: 'GET',
      url: 'https://api.example.com/v1/nope',
      status: 200,
    });
    expect(missing.matched).toBe(false);
    expect(missing.findings[0].title).toBe('Path not documented');
  });

  it('parses a simple YAML OpenAPI document', () => {
    const yaml = `
openapi: 3.0.3
info:
  title: YAML API
  version: 1.0.0
paths:
  /ping:
    get:
      responses:
        '200':
          description: ok
`;
    const contract = OpenApiContract.parse(yaml);
    expect(contract.title).toBe('YAML API');
    expect(contract.operations()).toEqual([
      { method: 'GET', path: '/ping', operationId: '', summary: '' },
    ]);
    const parsed = parseYamlSubset('a:\n  - x\n  - y\nb: true\n');
    expect(parsed).toEqual({ a: ['x', 'y'], b: true });
  });
});

describe('proto parser and HAR preview', () => {
  it('parses packages, messages, nested fields, maps, enums and services', () => {
    const schema = parseProtoSchema(`
      syntax = "proto3";
      package demo.v1;
      import "google/protobuf/timestamp.proto";

      message Item {
        string id = 1;
        repeated int32 counts = 2 [packed = true];
        map<string, string> labels = 3;
        message Meta { bool ok = 1; }
        Meta meta = 4;
        oneof choice {
          string a = 5;
          int64 b = 6;
        }
        enum Kind { KIND_UNKNOWN = 0; KIND_A = 1; }
        Kind kind = 7;
        optional google.protobuf.Timestamp created_at = 8;
      }

      enum Status { STATUS_UNKNOWN = 0; STATUS_ACTIVE = 1; }

      service Items {
        rpc Get(Item) returns (stream Item);
        rpc Upload(stream Item) returns (Item);
      }
    `);
    expect(schema.package).toBe('demo.v1');
    expect(schema.messageNames).toEqual(
      expect.arrayContaining(['demo.v1.Item', 'demo.v1.Item.Meta']),
    );
    const item = schema.messages.find((message) => message.fullName === 'demo.v1.Item')!;
    expect(item.fields.map((field) => `${field.label} ${field.type} ${field.name}=${field.number}`)).toEqual(
      expect.arrayContaining([
        'singular string id=1',
        'repeated int32 counts=2',
        'repeated map<string, string> labels=3',
        'singular Meta meta=4',
        'singular string a=5',
        'singular int64 b=6',
        'singular Kind kind=7',
        'optional google.protobuf.Timestamp created_at=8',
      ]),
    );
    expect(schema.enums.map((item) => item.fullName)).toEqual(
      expect.arrayContaining(['demo.v1.Item.Kind', 'demo.v1.Status']),
    );
    expect(schema.services[0].fullName).toBe('demo.v1.Items');
    expect(schema.services[0].rpcs).toEqual([
      {
        name: 'Get',
        input: 'Item',
        output: 'Item',
        clientStreaming: false,
        serverStreaming: true,
        service: 'demo.v1.Items',
      },
      {
        name: 'Upload',
        input: 'Item',
        output: 'Item',
        clientStreaming: true,
        serverStreaming: false,
        service: 'demo.v1.Items',
      },
    ]);
    expect(() => parseProtoSchema('')).toThrow(/empty/);
  });

  it('parses and previews HAR entries', () => {
    const har = {
      log: {
        version: '1.2',
        creator: { name: 'Chrome DevTools', version: '120' },
        entries: [
          {
            startedDateTime: '2026-01-01T00:00:00.000Z',
            time: 15.5,
            request: {
              method: 'get',
              url: 'https://api.example.com/items',
              headers: [{ name: 'Accept', value: 'application/json' }],
            },
            response: {
              status: 200,
              statusText: 'OK',
              headers: [{ name: 'Content-Type', value: 'application/json' }],
              content: { mimeType: 'application/json', text: '{"ok":true}', size: 11 },
            },
          },
        ],
      },
    };
    const preview = parseHarDocument(JSON.stringify(har));
    expect(preview.version).toBe('1.2');
    expect(preview.creator).toBe('Chrome DevTools 120');
    expect(preview.entries).toHaveLength(1);
    expect(preview.entries[0]).toMatchObject({
      method: 'GET',
      url: 'https://api.example.com/items',
      status: 200,
      mimeType: 'application/json',
      durationMs: 15.5,
    });
    expect(preview.entries[0].responseBodySize).toBe(11);
    expect(() => parseHarDocument('{')).toThrow(/valid JSON/);
    expect(() => parseHarDocument('{}')).toThrow(/missing/);
  });
});
