import { describe, expect, it } from 'vitest';
import {
  buildGrpcBidiOpenDocument,
  buildGrpcStreamDocument,
  decodeGrpcStatusDetail,
  encodeMessage,
  grpcMethodPathFromUrl,
  grpcMethodUrl,
  grpcModeForMethod,
  grpcStatusName,
  parseGrpcMetadata,
  parseGrpcStatus,
  parseProtoSchema,
} from './grpc';

function varint(value: number): number[] {
  const out: number[] = [];
  let current = value;
  while (current >= 0x80) {
    out.push((current & 0x7f) | 0x80);
    current = Math.floor(current / 128);
  }
  out.push(current);
  return out;
}

function bytesField(field: number, data: Uint8Array): number[] {
  return [...varint((field << 3) | 2), ...varint(data.length), ...data];
}

function varintField(field: number, value: number): number[] {
  return [...varint((field << 3) | 0), ...varint(value)];
}

describe('gRPC parity helpers', () => {
  it('parses custom metadata and rejects malformed lines', () => {
    expect(
      parseGrpcMetadata('authorization: Bearer abc\n# comment\n\nx-tenant : demo '),
    ).toEqual({
      authorization: 'Bearer abc',
      'x-tenant': 'demo',
    });
    expect(() => parseGrpcMetadata('missing-colon')).toThrow(/key: value/);
  });

  it('maps reflected methods to call modes and updates method URLs', () => {
    expect(grpcModeForMethod({ clientStreaming: false, serverStreaming: false })).toBe('unary');
    expect(grpcModeForMethod({ clientStreaming: false, serverStreaming: true })).toBe(
      'serverStreaming',
    );
    expect(grpcModeForMethod({ clientStreaming: true, serverStreaming: false })).toBe(
      'clientStreaming',
    );
    expect(grpcModeForMethod({ clientStreaming: true, serverStreaming: true })).toBe('bidi');

    expect(
      grpcMethodUrl('https://grpc.test:443/old.Svc/Old?x=1', 'demo.Pinger', 'Watch'),
    ).toBe('https://grpc.test:443/demo.Pinger/Watch');
    expect(grpcMethodUrl('localhost:50051', 'demo.Pinger', 'Send')).toBe(
      'https://localhost:50051/demo.Pinger/Send',
    );
    expect(
      grpcMethodUrl('localhost:50051', 'demo.Pinger', 'Send', { secure: false }),
    ).toBe('http://localhost:50051/demo.Pinger/Send');
    expect(grpcMethodUrl('{{baseUrl}}/old/path', 'demo.Pinger', 'Send')).toBe(
      '{{baseUrl}}/demo.Pinger/Send',
    );
    expect(grpcMethodPathFromUrl('https://grpc.test:443/demo.Pinger/Watch')).toEqual({
      service: 'demo.Pinger',
      method: 'Watch',
    });
    expect(grpcMethodPathFromUrl('grpc.test:443/demo.Pinger/Send')).toEqual({
      service: 'demo.Pinger',
      method: 'Send',
    });
    expect(grpcMethodPathFromUrl('https://grpc.test:443')).toBeNull();
  });

  it('parses grpc-status-details-bin and decodes typed Any details', () => {
    expect(grpcStatusName(0)).toBe('OK');
    expect(grpcStatusName(16)).toBe('UNAUTHENTICATED');
    expect(grpcStatusName(99)).toBe('UNKNOWN');
    expect(grpcStatusName(null)).toBeNull();

    const schema = parseProtoSchema(
      'syntax = "proto3"; package demo; message ErrorDetail { string reason = 1; }',
    );
    const anyPayload = encodeMessage(schema, 'demo.ErrorDetail', { reason: 'bad' });
    const anyBytes = [
      ...bytesField(1, new TextEncoder().encode('type.googleapis.com/demo.ErrorDetail')),
      ...bytesField(2, anyPayload),
    ];
    const statusBytes = [
      ...varintField(1, 3),
      ...bytesField(2, new TextEncoder().encode('invalid payload')),
      ...bytesField(3, new Uint8Array(anyBytes)),
    ];
    const encodedDetails = Buffer.from(statusBytes).toString('base64');
    const status = parseGrpcStatus(
      { 'grpc-encoding': 'identity' },
      {
        'grpc-status': '3',
        'grpc-message': 'invalid%20payload',
        'grpc-status-details-bin': encodedDetails,
      },
    );
    expect(status).toMatchObject({
      code: 3,
      codeName: 'INVALID_ARGUMENT',
      message: 'invalid payload',
    });
    expect(status.details).toEqual({
      code: 3,
      message: 'invalid payload',
      details: [
        {
          typeUrl: 'type.googleapis.com/demo.ErrorDetail',
          valueBase64: Buffer.from(anyPayload).toString('base64'),
        },
      ],
    });
    const detail = status.details!.details[0];
    expect(decodeGrpcStatusDetail(schema, detail)).toEqual({
      typeName: 'demo.ErrorDetail',
      decoded: JSON.stringify({ reason: 'bad' }, null, 2),
    });
    expect(decodeGrpcStatusDetail(null, detail).decoded).toBeNull();
  });

  it('supports a custom deadline in stream request documents and metadata', async () => {
    const schema = parseProtoSchema(
      'syntax = "proto3"; package demo; message Ping { string text = 1; }',
    );
    const document = JSON.parse(
      await buildGrpcStreamDocument({
        schema,
        messageName: 'demo.Ping',
        url: 'https://grpc.test/demo.Pinger/Send',
        messageJson: '{"text":"hi"}',
        metadata: { 'x-trace': '1' },
        timeoutMs: 2500,
        compression: 'gzip',
        transport: 'h2',
      }),
    );
    expect(document.headers).toContainEqual({ name: 'grpc-timeout', value: '2500m' });
    expect(document.headers).toContainEqual({ name: 'x-trace', value: '1' });
    expect(document.headers).toContainEqual({ name: 'grpc-encoding', value: 'gzip' });
    expect(document.settings.timeout_ms).toBe(2500);

    const open = JSON.parse(
      buildGrpcBidiOpenDocument({
        url: 'https://grpc.test/demo.Pinger/Chat',
        timeoutMs: 7000,
      }),
    );
    expect(open.headers).toContainEqual({ name: 'grpc-timeout', value: '7S' });
    expect(open.settings.timeout_ms).toBe(7000);
  });

  it('parses service and streaming method definitions from pasted .proto files', () => {
    const schema = parseProtoSchema(`
      syntax = "proto3";
      package demo;
      message Ping { string text = 1; }
      service Pinger {
        option deprecated = true;
        rpc Send (Ping) returns (Ping);
        rpc Watch (Ping) returns (stream Ping);
        rpc Upload (stream Ping) returns (Ping) {
          option idempotency_level = NO_SIDE_EFFECTS;
        }
        rpc Chat (stream Ping) returns (stream Ping);
      }
    `);
    expect(schema.services).toEqual([
      {
        name: 'demo.Pinger',
        methods: [
          {
            name: 'Send',
            inputType: 'Ping',
            outputType: 'Ping',
            clientStreaming: false,
            serverStreaming: false,
          },
          {
            name: 'Watch',
            inputType: 'Ping',
            outputType: 'Ping',
            clientStreaming: false,
            serverStreaming: true,
          },
          {
            name: 'Upload',
            inputType: 'Ping',
            outputType: 'Ping',
            clientStreaming: true,
            serverStreaming: false,
          },
          {
            name: 'Chat',
            inputType: 'Ping',
            outputType: 'Ping',
            clientStreaming: true,
            serverStreaming: true,
          },
        ],
      },
    ]);
  });

  it('builds h2c, grpc-web and grpc-web-text request documents with TLS verification', async () => {
    const schema = parseProtoSchema(
      'syntax = "proto3"; package demo; message Ping { string text = 1; }',
    );
    const h2c = JSON.parse(
      await buildGrpcStreamDocument({
        schema,
        messageName: 'demo.Ping',
        url: 'http://localhost:50051/demo.Pinger/Send',
        messageJson: '{"text":"hi"}',
        metadata: { authorization: 'Bearer token' },
        transport: 'h2c',
        verifyTls: false,
      }),
    );
    expect(h2c.headers).toContainEqual({
      name: 'content-type',
      value: 'application/grpc+proto',
    });
    expect(h2c.headers).toContainEqual({ name: 'te', value: 'trailers' });
    expect(h2c.headers.some((header: any) => header.name === 'x-grpc-web')).toBe(false);
    expect(h2c.settings).toMatchObject({
      http_version: 'h2c',
      verify_tls: false,
      grpc_protocol: 'grpc',
      follow_redirects: false,
    });

    const web = JSON.parse(
      await buildGrpcStreamDocument({
        schema,
        messageName: 'demo.Ping',
        url: 'https://grpc.test/demo.Pinger/Watch',
        messageJson: '{"text":"stream"}',
        metadata: { 'x-trace': '1' },
        transport: 'grpc-web',
        verifyTls: true,
      }),
    );
    expect(web.headers).toContainEqual({
      name: 'content-type',
      value: 'application/grpc-web+proto',
    });
    expect(web.headers).toContainEqual({ name: 'x-grpc-web', value: '1' });
    expect(web.headers.some((header: any) => header.name === 'te')).toBe(false);
    expect(web.settings).toMatchObject({
      http_version: 'h1',
      verify_tls: true,
      grpc_protocol: 'grpc-web',
    });
    const webFrame = Buffer.from(web.body.base64, 'base64');
    expect(webFrame[0]).toBe(0);
    expect(webFrame.length).toBeGreaterThan(5);

    const webText = JSON.parse(
      await buildGrpcStreamDocument({
        schema,
        messageName: 'demo.Ping',
        url: 'http://grpc.test/demo.Pinger/Watch',
        messageJson: '{"text":"stream"}',
        transport: 'grpc-web-text',
      }),
    );
    expect(webText.headers).toContainEqual({
      name: 'content-type',
      value: 'application/grpc-web-text+proto',
    });
    expect(webText.settings).toMatchObject({
      http_version: 'h1',
      grpc_protocol: 'grpc-web-text',
    });
    // The document body stays binary-base64; the daemon owns wire base64 text.
    expect(Buffer.from(webText.body.base64, 'base64')[0]).toBe(0);

    await expect(
      buildGrpcStreamDocument({
        schema,
        messageName: 'demo.Ping',
        url: 'http://localhost:50051/demo.Pinger/Send',
        messageJson: '{}',
        transport: 'auto',
      }),
    ).rejects.toThrow(/Native gRPC requires an https/);

    await expect(
      buildGrpcStreamDocument({
        schema,
        messageName: 'demo.Ping',
        url: 'https://localhost:50051/demo.Pinger/Send',
        messageJson: '{}',
        transport: 'h2c',
      }),
    ).rejects.toThrow(/h2c requires an http/);
    await expect(
      buildGrpcStreamDocument({
        schema,
        messageName: 'demo.Ping',
        url: 'http://localhost:50051/demo.Pinger/Send',
        messageJson: '{}',
        transport: 'h3',
      }),
    ).rejects.toThrow(/HTTP\/3 requires an https/);

    const bidiH2c = JSON.parse(
      buildGrpcBidiOpenDocument({
        url: 'http://localhost:50051/demo.Pinger/Chat',
        transport: 'h2c',
        verifyTls: false,
      }),
    );
    expect(bidiH2c.settings).toMatchObject({
      http_version: 'h2c',
      verify_tls: false,
      grpc_protocol: 'grpc',
    });
    expect(() =>
      buildGrpcBidiOpenDocument({
        url: 'http://localhost:50051/demo.Pinger/Chat',
        transport: 'grpc-web',
      }),
    ).toThrow(/gRPC-Web supports unary/);
    expect(() =>
      buildGrpcBidiOpenDocument({
        url: 'http://localhost:50051/demo.Pinger/Chat',
        transport: 'grpc-web-text',
      }),
    ).toThrow(/gRPC-Web supports unary/);
  });

});
