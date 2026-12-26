import { describe, expect, it } from 'vitest';
import * as grpc from '@grpc/grpc-js';
import {
  buildProtoSourceFromDescriptors,
  encodeReflectionFileByFilenameRequest,
  encodeReflectionFileContainingSymbolRequest,
  encodeReflectionListServicesRequest,
  isBuiltinWellKnownProtoFile,
  parseGrpcReflectionTarget,
  parseReflectionResponse,
  summarizeGrpcDescriptor,
} from '@shared/grpc-reflection';
import { reflectGrpcServer } from '../../../electron/grpc-reflection';
import { decodeMessage, encodeMessage, parseProtoSchema } from './grpc';

// ---------------------------------------------------------------------------
// Minimal protobuf writer + descriptor fixtures
// ---------------------------------------------------------------------------

class TestWriter {
  private chunks: number[] = [];

  varint(value: number): void {
    let current = value;
    if (current < 0) current = 0xffffffff + current + 1;
    while (current >= 0x80) {
      this.chunks.push((current & 0x7f) | 0x80);
      current = Math.floor(current / 128);
    }
    this.chunks.push(current);
  }

  tag(field: number, wire: number): void {
    this.varint((field << 3) | wire);
  }

  stringField(field: number, value: string): this {
    return this.bytesField(field, Buffer.from(value, 'utf8'));
  }

  bytesField(field: number, value: Uint8Array): this {
    this.tag(field, 2);
    this.varint(value.length);
    for (const byte of value) this.chunks.push(byte);
    return this;
  }

  varintField(field: number, value: number): this {
    this.tag(field, 0);
    this.varint(value);
    return this;
  }

  done(): Buffer {
    return Buffer.from(this.chunks);
  }
}

function fieldDescriptor(
  name: string,
  number: number,
  type: number,
  options: {
    repeated?: boolean;
    optional?: boolean;
    typeName?: string;
  } = {},
): Buffer {
  const writer = new TestWriter()
    .stringField(1, name)
    .varintField(3, number)
    .varintField(4, options.repeated ? 3 : options.optional ? 2 : 1)
    .varintField(5, type);
  if (options.typeName) writer.stringField(6, options.typeName);
  if (options.optional) writer.varintField(17, 1);
  return writer.done();
}

function messageDescriptor(
  name: string,
  options: {
    fields?: Buffer[];
    nested?: Buffer[];
    enums?: Buffer[];
    mapEntry?: boolean;
  } = {},
): Buffer {
  const writer = new TestWriter().stringField(1, name);
  for (const field of options.fields ?? []) writer.bytesField(2, field);
  for (const nested of options.nested ?? []) writer.bytesField(3, nested);
  for (const enumValue of options.enums ?? []) writer.bytesField(4, enumValue);
  if (options.mapEntry) {
    writer.bytesField(7, new TestWriter().varintField(7, 1).done());
  }
  return writer.done();
}

function enumDescriptor(
  name: string,
  values: [string, number][],
): Buffer {
  const writer = new TestWriter().stringField(1, name);
  for (const [valueName, number] of values) {
    writer.bytesField(
      2,
      new TestWriter().stringField(1, valueName).varintField(2, number).done(),
    );
  }
  return writer.done();
}

function methodDescriptor(
  name: string,
  inputType: string,
  outputType: string,
  options: { clientStreaming?: boolean; serverStreaming?: boolean } = {},
): Buffer {
  const writer = new TestWriter()
    .stringField(1, name)
    .stringField(2, inputType)
    .stringField(3, outputType);
  if (options.clientStreaming) writer.varintField(5, 1);
  if (options.serverStreaming) writer.varintField(6, 1);
  return writer.done();
}

function serviceDescriptor(name: string, methods: Buffer[]): Buffer {
  const writer = new TestWriter().stringField(1, name);
  for (const method of methods) writer.bytesField(2, method);
  return writer.done();
}

function fileDescriptor(options: {
  name: string;
  package?: string;
  syntax?: string;
  dependencies?: string[];
  messages?: Buffer[];
  enums?: Buffer[];
  services?: Buffer[];
}): Buffer {
  const writer = new TestWriter().stringField(1, options.name);
  if (options.package) writer.stringField(2, options.package);
  for (const dependency of options.dependencies ?? []) {
    writer.stringField(3, dependency);
  }
  for (const message of options.messages ?? []) writer.bytesField(4, message);
  for (const enumValue of options.enums ?? []) writer.bytesField(5, enumValue);
  for (const service of options.services ?? []) writer.bytesField(6, service);
  writer.stringField(12, options.syntax ?? 'proto3');
  return writer.done();
}

function commonDescriptor(): Buffer {
  return fileDescriptor({
    name: 'common.proto',
    package: 'demo.common',
    messages: [
      messageDescriptor('Detail', {
        fields: [
          fieldDescriptor('label', 1, 9),
          fieldDescriptor('count', 2, 5),
        ],
      }),
    ],
    enums: [
      enumDescriptor('Kind', [
        ['KIND_UNSPECIFIED', 0],
        ['KIND_FAST', 1],
      ]),
    ],
  });
}

function timestampDescriptor(): Buffer {
  return fileDescriptor({
    name: 'google/protobuf/timestamp.proto',
    package: 'google.protobuf',
    messages: [
      messageDescriptor('Timestamp', {
        fields: [
          fieldDescriptor('seconds', 1, 3),
          fieldDescriptor('nanos', 2, 5),
        ],
      }),
    ],
  });
}

function demoDescriptor(): Buffer {
  const scoresEntry = messageDescriptor('ScoresEntry', {
    mapEntry: true,
    fields: [
      fieldDescriptor('key', 1, 9),
      fieldDescriptor('value', 2, 5),
    ],
  });
  const ping = messageDescriptor('Ping', {
    fields: [
      fieldDescriptor('text', 1, 9),
      fieldDescriptor('detail', 2, 11, { typeName: '.demo.common.Detail' }),
      fieldDescriptor('kind', 3, 14, { typeName: '.demo.common.Kind' }),
      fieldDescriptor('when', 4, 11, { typeName: '.google.protobuf.Timestamp' }),
      fieldDescriptor('scores', 5, 11, {
        repeated: true,
        typeName: '.demo.Ping.ScoresEntry',
      }),
      fieldDescriptor('note', 6, 9, { optional: true }),
    ],
    nested: [scoresEntry],
  });
  const pinger = serviceDescriptor('Pinger', [
    methodDescriptor('Send', '.demo.Ping', '.demo.Ping'),
    methodDescriptor('Watch', '.demo.Ping', '.demo.Ping', {
      serverStreaming: true,
    }),
    methodDescriptor('Upload', '.demo.Ping', '.demo.Ping', {
      clientStreaming: true,
    }),
    methodDescriptor('Chat', '.demo.Ping', '.demo.Ping', {
      clientStreaming: true,
      serverStreaming: true,
    }),
  ]);
  return fileDescriptor({
    name: 'demo.proto',
    package: 'demo',
    dependencies: ['common.proto', 'google/protobuf/timestamp.proto'],
    messages: [ping],
    services: [pinger],
  });
}

// ---------------------------------------------------------------------------
// Fake reflection server
// ---------------------------------------------------------------------------

type ReflectionRequest =
  | { kind: 'listServices' }
  | { kind: 'fileByFilename'; filename: string }
  | { kind: 'fileContainingSymbol'; symbol: string }
  | { kind: 'other' };

function parseReflectionRequest(bytes: Buffer): ReflectionRequest {
  let offset = 0;
  const readVarint = () => {
    let result = 0;
    let shift = 0;
    while (offset < bytes.length) {
      const byte = bytes[offset++];
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7;
    }
    return result;
  };
  while (offset < bytes.length) {
    const tag = readVarint();
    const field = tag >> 3;
    const wire = tag & 7;
    if (wire === 2) {
      const length = readVarint();
      const data = bytes.subarray(offset, offset + length).toString('utf8');
      offset += length;
      if (field === 3) return { kind: 'fileByFilename', filename: data };
      if (field === 4) return { kind: 'fileContainingSymbol', symbol: data };
      if (field === 7) return { kind: 'listServices' };
    } else if (wire === 0) {
      readVarint();
    } else {
      break;
    }
  }
  return { kind: 'other' };
}

function encodeListServicesResponse(services: string[]): Buffer {
  const list = new TestWriter();
  for (const service of services) {
    list.bytesField(1, new TestWriter().stringField(1, service).done());
  }
  return new TestWriter().bytesField(6, list.done()).done();
}

function encodeDescriptorResponse(files: Buffer[]): Buffer {
  const response = new TestWriter();
  for (const file of files) response.bytesField(1, file);
  return new TestWriter().bytesField(4, response.done()).done();
}

function encodeErrorResponse(code: number, message: string): Buffer {
  return new TestWriter()
    .bytesField(7, new TestWriter().varintField(1, code).stringField(2, message).done())
    .done();
}

interface FakeReflectionOptions {
  version?: 'v1' | 'v1alpha' | 'both' | 'none';
  files?: Map<string, Buffer>;
  services?: string[];
  serviceSymbols?: Map<string, string>;
  requiredMetadata?: { key: string; value: string };
  delayMs?: number;
  includeDependenciesInSymbolResponse?: boolean;
}

interface FakeReflectionServer {
  port: number;
  state: {
    requests: { path: string; request: ReflectionRequest }[];
    listCalls: number;
  };
  close(): void;
}

function reflectionServiceDefinition(path: string): grpc.ServiceDefinition {
  return {
    ServerReflectionInfo: {
      path,
      requestStream: true,
      responseStream: true,
      requestSerialize: (value: Buffer) => value,
      requestDeserialize: (value: Buffer) => value,
      responseSerialize: (value: Buffer) => value,
      responseDeserialize: (value: Buffer) => value,
    },
  } as unknown as grpc.ServiceDefinition;
}

async function startFakeReflectionServer(
  options: FakeReflectionOptions = {},
): Promise<FakeReflectionServer> {
  const version = options.version ?? 'v1';
  const files = options.files ?? new Map<string, Buffer>();
  const services = options.services ?? ['demo.Pinger'];
  const serviceSymbols = options.serviceSymbols ?? new Map([['demo.Pinger', 'demo.proto']]);
  const state: FakeReflectionServer['state'] = { requests: [], listCalls: 0 };
  const server = new grpc.Server();

  const handler = (path: string) => ({
    ServerReflectionInfo(call: grpc.ServerDuplexStream<Buffer, Buffer>) {
      if (options.requiredMetadata) {
        const { key, value } = options.requiredMetadata;
        const seen = call.metadata.get(key).map((entry) => String(entry));
        if (!seen.includes(value)) {
          call.emit('error', {
            code: grpc.status.UNAUTHENTICATED,
            details: 'missing or invalid authorization metadata',
          });
          return;
        }
      }
      call.on('error', () => undefined);
      call.on('data', (raw: Buffer) => {
        const request = parseReflectionRequest(raw);
        state.requests.push({ path, request });
        if (request.kind === 'listServices') state.listCalls += 1;
        const respond = () => {
          let response: Buffer;
          if (request.kind === 'listServices') {
            response = encodeListServicesResponse(services);
          } else if (request.kind === 'fileContainingSymbol') {
            const fileName = serviceSymbols.get(request.symbol);
            const file = fileName ? files.get(fileName) : undefined;
            if (!file) {
              response = encodeErrorResponse(
                grpc.status.NOT_FOUND,
                `symbol ${request.symbol} not found`,
              );
            } else if (options.includeDependenciesInSymbolResponse) {
              const summary = summarizeGrpcDescriptor(file);
              const included = [file];
              for (const dependency of summary.dependencies) {
                const dep = files.get(dependency);
                if (dep) included.push(dep);
              }
              response = encodeDescriptorResponse(included);
            } else {
              response = encodeDescriptorResponse([file]);
            }
          } else if (request.kind === 'fileByFilename') {
            const file = files.get(request.filename);
            response = file
              ? encodeDescriptorResponse([file])
              : encodeErrorResponse(
                  grpc.status.NOT_FOUND,
                  `file ${request.filename} not found`,
                );
          } else {
            response = encodeErrorResponse(grpc.status.INVALID_ARGUMENT, 'unsupported');
          }
          try {
            call.write(response);
          } catch {
            // stream already closed
          }
        };
        if (options.delayMs) {
          setTimeout(respond, options.delayMs);
        } else {
          respond();
        }
      });
      call.on('end', () => {
        try {
          call.end();
        } catch {
          // ignore
        }
      });
    },
  });

  if (version === 'v1' || version === 'both') {
    server.addService(
      reflectionServiceDefinition(
        '/grpc.reflection.v1.ServerReflection/ServerReflectionInfo',
      ),
      handler('/grpc.reflection.v1.ServerReflection/ServerReflectionInfo'),
    );
  }
  if (version === 'v1alpha' || version === 'both') {
    server.addService(
      reflectionServiceDefinition(
        '/grpc.reflection.v1alpha.ServerReflection/ServerReflectionInfo',
      ),
      handler('/grpc.reflection.v1alpha.ServerReflection/ServerReflectionInfo'),
    );
  }

  const port = await new Promise<number>((resolve, reject) => {
    server.bindAsync(
      '127.0.0.1:0',
      grpc.ServerCredentials.createInsecure(),
      (error, boundPort) => {
        if (error) reject(error);
        else resolve(boundPort);
      },
    );
  });
  return {
    port,
    state,
    close: () => server.forceShutdown(),
  };
}

describe('gRPC reflection protocol helpers', () => {
  it('parses targets with explicit schemes, bare host:port and IPv6', () => {
    expect(parseGrpcReflectionTarget('https://demo.test:8443/demo.Pinger/Send')).toEqual({
      host: 'demo.test',
      port: 8443,
      secure: true,
      address: 'demo.test:8443',
      label: 'demo.test:8443',
    });
    expect(parseGrpcReflectionTarget('http://localhost:50051')).toMatchObject({
      host: 'localhost',
      port: 50051,
      secure: false,
      address: 'localhost:50051',
    });
    expect(parseGrpcReflectionTarget('localhost:50051', false)).toMatchObject({
      secure: false,
      address: 'localhost:50051',
    });
    expect(parseGrpcReflectionTarget('localhost', true)).toMatchObject({
      port: 443,
      secure: true,
    });
    expect(parseGrpcReflectionTarget('[::1]:50051', false)).toMatchObject({
      host: '::1',
      port: 50051,
      address: '[::1]:50051',
    });
    expect(parseGrpcReflectionTarget('https://[::1]:8443/demo.Pinger/Send')).toMatchObject({
      host: '::1',
      port: 8443,
      secure: true,
      address: '[::1]:8443',
      label: '[::1]:8443',
    });
    expect(() => parseGrpcReflectionTarget('')).toThrow(/Enter a gRPC target/);
    expect(() => parseGrpcReflectionTarget('ftp://demo.test')).toThrow(/Unsupported gRPC URL scheme/);
    expect(() => parseGrpcReflectionTarget('demo.test:70000')).toThrow(/Invalid port/);
    expect(() => parseGrpcReflectionTarget('::1:50051')).toThrow(/IPv6/);
  });

  it('encodes reflection requests and parses responses', () => {
    const list = encodeReflectionListServicesRequest();
    expect(parseReflectionResponse(encodeListServicesResponse(['a.Svc', 'b.Svc']))).toEqual({
      kind: 'listServices',
      services: ['a.Svc', 'b.Svc'],
    });
    expect(encodeReflectionListServicesRequest('host').length).toBeGreaterThan(list.length);
    expect(encodeReflectionFileContainingSymbolRequest('demo.Pinger').length).toBeGreaterThan(0);
    expect(encodeReflectionFileByFilenameRequest('demo.proto').length).toBeGreaterThan(0);
    const descriptor = demoDescriptor();
    expect(parseReflectionResponse(encodeDescriptorResponse([descriptor]))).toEqual({
      kind: 'fileDescriptors',
      files: [descriptor],
    });
    expect(parseReflectionResponse(encodeErrorResponse(5, 'not found'))).toEqual({
      kind: 'error',
      code: 5,
      message: 'not found',
    });
    expect(parseReflectionResponse(Buffer.from([0x08, 0x01]))).toEqual({ kind: 'unrecognized' });
  });

  it('builds proto source from descriptors with dependencies, maps, enums and services', () => {
    const built = buildProtoSourceFromDescriptors([
      demoDescriptor(),
      commonDescriptor(),
      timestampDescriptor(),
    ]);
    expect(built.files).toEqual(['demo.proto', 'common.proto', 'google/protobuf/timestamp.proto']);
    expect(built.services).toEqual([
      {
        name: 'demo.Pinger',
        methods: [
          {
            name: 'Send',
            inputType: 'demo.Ping',
            outputType: 'demo.Ping',
            clientStreaming: false,
            serverStreaming: false,
          },
          {
            name: 'Watch',
            inputType: 'demo.Ping',
            outputType: 'demo.Ping',
            clientStreaming: false,
            serverStreaming: true,
          },
          {
            name: 'Upload',
            inputType: 'demo.Ping',
            outputType: 'demo.Ping',
            clientStreaming: true,
            serverStreaming: false,
          },
          {
            name: 'Chat',
            inputType: 'demo.Ping',
            outputType: 'demo.Ping',
            clientStreaming: true,
            serverStreaming: true,
          },
        ],
      },
    ]);
    expect(built.source).toContain('package demo;');
    expect(built.source).toContain('message Detail');
    expect(built.source).toContain('map<string, int32> scores = 5;');
    expect(built.source).toContain('optional string note = 6;');
    expect(built.source).toContain('service Pinger');
    expect(built.source).not.toContain('message Timestamp');
    expect(built.source).not.toContain('ScoresEntry');

    const schema = parseProtoSchema(built.source);
    expect(schema.services).toHaveLength(1);
    expect(schema.services[0].name).toBe('demo.Pinger');
    expect(schema.services[0].methods.map((method) => method.name)).toEqual([
      'Send',
      'Watch',
      'Upload',
      'Chat',
    ]);
    expect(schema.resolveMessage('demo.Ping')).not.toBeNull();
    expect(schema.resolveMessage('demo.Ping')!.fieldsByNumber[2].type).toBe(
      'demo.common.Detail',
    );
    expect(schema.resolveMessage('demo.Ping')!.fieldsByNumber[5]).toMatchObject({
      type: 'map',
      mapKey: 'string',
      mapValue: 'int32',
    });
    expect(schema.resolveMessage('google.protobuf.Timestamp')).not.toBeNull();
    expect(schema.resolveEnum('demo.common.Kind')?.values).toEqual({
      KIND_UNSPECIFIED: 0,
      KIND_FAST: 1,
    });

    const bytes = encodeMessage(schema, 'demo.Ping', {
      text: 'hello',
      detail: { label: 'x', count: 2 },
      kind: 'KIND_FAST',
      scores: { a: 1, b: 2 },
    });
    const decoded = decodeMessage(schema, 'demo.Ping', bytes);
    expect(decoded).toMatchObject({
      text: 'hello',
      detail: { label: 'x', count: 2 },
      kind: 'KIND_FAST',
      scores: { a: 1, b: 2 },
    });
    expect(isBuiltinWellKnownProtoFile('google/protobuf/timestamp.proto')).toBe(true);
    expect(isBuiltinWellKnownProtoFile('demo.proto')).toBe(false);
  });
});

describe('gRPC reflection client integration', () => {
  const baseFiles = () =>
    new Map<string, Buffer>([
      ['demo.proto', demoDescriptor()],
      ['common.proto', commonDescriptor()],
      ['google/protobuf/timestamp.proto', timestampDescriptor()],
    ]);

  it('fetches v1 descriptors, resolves transitive dependencies and sends metadata', async () => {
    const files = baseFiles();
    files.delete('google/protobuf/timestamp.proto');
    const server = await startFakeReflectionServer({
      version: 'v1',
      files,
      services: [
        'grpc.reflection.v1.ServerReflection',
        'demo.Pinger',
      ],
      requiredMetadata: { key: 'authorization', value: 'Bearer secret' },
    });
    try {
      const result = await reflectGrpcServer({
        target: `127.0.0.1:${server.port}`,
        tls: false,
        metadata: { authorization: 'Bearer secret' },
        timeoutMs: 5000,
      });
      expect(result.reflectionVersion).toBe('v1');
      expect(result.secure).toBe(false);
      expect(result.target).toBe(`127.0.0.1:${server.port}`);
      expect(result.services.map((service) => service.name)).toEqual(['demo.Pinger']);
      expect(result.services[0].methods.map((method) => method.name)).toEqual([
        'Send',
        'Watch',
        'Upload',
        'Chat',
      ]);
      expect(result.files).toEqual(['demo.proto', 'common.proto']);
      const schema = parseProtoSchema(result.protoSource);
      expect(schema.resolveMessage('demo.Ping')).not.toBeNull();
      expect(schema.resolveMessage('demo.common.Detail')).not.toBeNull();
      expect(schema.resolveMessage('google.protobuf.Timestamp')).not.toBeNull();
      expect(schema.services[0].methods[1]).toMatchObject({
        name: 'Watch',
        serverStreaming: true,
      });

      const kinds = server.state.requests.map((entry) => entry.request.kind);
      expect(kinds).toContain('listServices');
      expect(kinds).toContain('fileContainingSymbol');
      expect(kinds).toContain('fileByFilename');
      expect(
        server.state.requests.some(
          (entry) =>
            entry.request.kind === 'fileContainingSymbol' &&
            entry.request.symbol === 'demo.Pinger',
        ),
      ).toBe(true);
      expect(
        server.state.requests.some(
          (entry) =>
            entry.request.kind === 'fileContainingSymbol' &&
            entry.request.symbol === 'grpc.reflection.v1.ServerReflection',
        ),
      ).toBe(false);
      expect(
        server.state.requests.some(
          (entry) =>
            entry.request.kind === 'fileByFilename' &&
            entry.request.filename === 'common.proto',
        ),
      ).toBe(true);
      expect(
        server.state.requests.some(
          (entry) =>
            entry.request.kind === 'fileByFilename' &&
            entry.request.filename === 'google/protobuf/timestamp.proto',
        ),
      ).toBe(true);
    } finally {
      server.close();
    }
  });

  it('falls back from v1 to v1alpha and accepts descriptors returned inline', async () => {
    const server = await startFakeReflectionServer({
      version: 'v1alpha',
      files: baseFiles(),
      includeDependenciesInSymbolResponse: true,
    });
    try {
      const result = await reflectGrpcServer({
        target: `http://127.0.0.1:${server.port}`,
        timeoutMs: 5000,
      });
      expect(result.reflectionVersion).toBe('v1alpha');
      expect(result.secure).toBe(false);
      expect(result.services[0].name).toBe('demo.Pinger');
      expect(result.files).toEqual([
        'demo.proto',
        'common.proto',
        'google/protobuf/timestamp.proto',
      ]);
      const paths = new Set(server.state.requests.map((entry) => entry.path));
      expect(paths).toContain(
        '/grpc.reflection.v1alpha.ServerReflection/ServerReflectionInfo',
      );
      expect(result.reflectionVersion).toBe('v1alpha');
      // Dependencies were returned inline, so no fileByFilename calls were needed.
      expect(
        server.state.requests.some((entry) => entry.request.kind === 'fileByFilename'),
      ).toBe(false);
    } finally {
      server.close();
    }
  });

  it('reports clear errors for unavailable reflection, auth failures and missing dependencies', async () => {
    const noReflection = await startFakeReflectionServer({ version: 'none' });
    try {
      await expect(
        reflectGrpcServer({
          target: `127.0.0.1:${noReflection.port}`,
          tls: false,
          timeoutMs: 3000,
        }),
      ).rejects.toThrow(/does not expose gRPC reflection|UNIMPLEMENTED/i);
    } finally {
      noReflection.close();
    }

    const authServer = await startFakeReflectionServer({
      version: 'v1',
      files: baseFiles(),
      requiredMetadata: { key: 'x-api-key', value: 'token-1' },
    });
    try {
      await expect(
        reflectGrpcServer({
          target: `127.0.0.1:${authServer.port}`,
          tls: false,
          timeoutMs: 3000,
        }),
      ).rejects.toThrow(/authentication|UNAUTHENTICATED/i);
      await expect(
        reflectGrpcServer({
          target: `127.0.0.1:${authServer.port}`,
          tls: false,
          metadata: { 'x-api-key': 'wrong' },
          timeoutMs: 3000,
        }),
      ).rejects.toThrow(/authentication|UNAUTHENTICATED/i);
      const ok = await reflectGrpcServer({
        target: `127.0.0.1:${authServer.port}`,
        tls: false,
        metadata: { 'x-api-key': 'token-1' },
        timeoutMs: 3000,
      });
      expect(ok.services[0].name).toBe('demo.Pinger');
    } finally {
      authServer.close();
    }

    const files = baseFiles();
    files.set(
      'demo.proto',
      fileDescriptor({
        name: 'demo.proto',
        package: 'demo',
        dependencies: ['missing.proto'],
        messages: [messageDescriptor('Ping', { fields: [fieldDescriptor('text', 1, 9)] })],
        services: [
          serviceDescriptor('Pinger', [
            methodDescriptor('Send', '.demo.Ping', '.demo.Ping'),
          ]),
        ],
      }),
    );
    const missingDepServer = await startFakeReflectionServer({
      version: 'v1',
      files,
    });
    try {
      await expect(
        reflectGrpcServer({
          target: `127.0.0.1:${missingDepServer.port}`,
          tls: false,
          timeoutMs: 3000,
        }),
      ).rejects.toThrow(/missing\.proto/);
    } finally {
      missingDepServer.close();
    }
  });

  it('returns a deadline error when the server stalls', async () => {
    const server = await startFakeReflectionServer({
      version: 'v1',
      files: baseFiles(),
      delayMs: 300,
    });
    try {
      await expect(
        reflectGrpcServer({
          target: `127.0.0.1:${server.port}`,
          tls: false,
          timeoutMs: 40,
        }),
      ).rejects.toThrow(/deadline/i);
    } finally {
      server.close();
    }
  });

  it('connects over TLS with a custom root certificate and rejects untrusted certs', async () => {
    const server = new grpc.Server();
    const state = { calls: 0 };
    server.addService(
      reflectionServiceDefinition(
        '/grpc.reflection.v1.ServerReflection/ServerReflectionInfo',
      ),
      {
        ServerReflectionInfo(call: grpc.ServerDuplexStream<Buffer, Buffer>) {
          call.on('error', () => undefined);
          call.on('data', (raw: Buffer) => {
            state.calls += 1;
            const request = parseReflectionRequest(raw);
            if (request.kind === 'listServices') {
              call.write(encodeListServicesResponse(['demo.Pinger']));
            } else if (request.kind === 'fileContainingSymbol') {
              call.write(encodeDescriptorResponse([demoDescriptor()]));
            } else if (request.kind === 'fileByFilename') {
              const files = baseFiles();
              const file = files.get(request.filename);
              call.write(
                file
                  ? encodeDescriptorResponse([file])
                  : encodeErrorResponse(grpc.status.NOT_FOUND, 'not found'),
              );
            }
          });
          call.on('end', () => call.end());
        },
      },
    );
    const port = await new Promise<number>((resolve, reject) => {
      server.bindAsync(
        '127.0.0.1:0',
        grpc.ServerCredentials.createSsl(
          Buffer.from(TEST_CA_PEM),
          [
            {
              private_key: Buffer.from(TEST_SERVER_KEY),
              cert_chain: Buffer.from(TEST_SERVER_CERT),
            },
          ],
          false,
        ),
        (error, boundPort) => {
          if (error) reject(error);
          else resolve(boundPort);
        },
      );
    });
    try {
      const ok = await reflectGrpcServer({
        target: `https://localhost:${port}`,
        rootCertPem: TEST_CA_PEM,
        timeoutMs: 5000,
      });
      expect(ok.secure).toBe(true);
      expect(ok.services[0].name).toBe('demo.Pinger');
      expect(state.calls).toBeGreaterThan(0);
      await expect(
        reflectGrpcServer({
          target: `https://localhost:${port}`,
          timeoutMs: 3000,
        }),
      ).rejects.toThrow(/Could not connect|UNAVAILABLE/i);
    } finally {
      server.forceShutdown();
    }
  });
});

const TEST_CA_PEM = `-----BEGIN CERTIFICATE-----
MIIDEDCCAfigAwIBAgIUQPyxFUJSgRo3Ha62+8JihfjU9lkwDQYJKoZIhvcNAQEL
BQAwIDEeMBwGA1UEAwwVSFRLIFdlYlNvY2tldCBUZXN0IENBMB4XDTI2MTIyNjA5
MzQ1MFoXDTM2MTIyMzA5MzQ1MFowIDEeMBwGA1UEAwwVSFRLIFdlYlNvY2tldCBU
ZXN0IENBMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEArX/ANBeUjr76
jyyGp/DPmSjGZhGhvj0KpfUeBwshyglX/QLycfhtdDbHEMdTzlDjWlbnRGRqtQzG
IwhTXuiYEzhyEFfep4X1oFhsc5ZQEMZ3WdH9EHyHK8P8ga/izjJ+jwzVxudQDAdl
3IgUzfUY5aOgUzStujRmiNfwWeALsYuFj9U8xH8jUVVzBDaMykqt32qOPDpeZrkH
y77os7f4v84gojGRt6UzR6jAycpkv7+g0GZEKPoZRlD4h9AnCYm0ey3ll4cX833G
ZbzQ6bQTu4SodywXa0K5E/03Zn69kd3MeSmxn9rqpO3ZSD8yTm/lFmnC4P+AhPe8
OygZuS04PwIDAQABo0IwQDAdBgNVHQ4EFgQU/dX6hKBmXCnesE6bqmeC2Ciy/jkw
DwYDVR0TAQH/BAUwAwEB/zAOBgNVHQ8BAf8EBAMCAQYwDQYJKoZIhvcNAQELBQAD
ggEBAJSUyuncJdob1ua6XxyaRtKbTxSZUOhAHTbdHVa288QNs1Gtlt4eUtf014ID
Z4ubX1oIZvmvup3HhMgWCiiZ0ihjOqlpf6Qeh6jnktopE1T7FU00CKL13QxlfQJp
VJQwYjcH0q2cHAw5rYqE291QV1ABpd38RZgBU28aYAOKjpwfAi1dhY6f0d9zCJS7
epTOwCfiVP8tJ3F2jgMGxn8LX+IhyTvFdCyRtlDpVQmvmzWwaTIECq5iLh3b01Cu
4Tv9EqWdT1vmWUqwOsx+5GHKBfN7jYmHZ6YddQ5mfNzXAIrNToVoYE8M9PbOXNbm
byM9WO5t+GimAv3nZJ+GGvFDOJc=
-----END CERTIFICATE-----`;

const TEST_SERVER_CERT = `-----BEGIN CERTIFICATE-----
MIIDADCCAeigAwIBAgIUYkNfdKwM1Q/3WP+2KGj5gy2at/owDQYJKoZIhvcNAQEL
BQAwIDEeMBwGA1UEAwwVSFRLIFdlYlNvY2tldCBUZXN0IENBMB4XDTI2MTIyNjA5
MzQ1MFoXDTM2MTIyMzA5MzQ1MFowFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjAN
BgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAsyGg7Z1vD+XgJpsxHQxTmt4gEMd2
idV5HP72tkZu26XrMgMAkdlXK83FnteLwoIznGt2DAM/mBLpX8xo617FhvE4oqHK
m/RDHHaYJRiRcJUAjlA6XvRmTdboJC6mUfp7OM+qb3ZG9XlJZ8OXpj+Z4PLXHpuH
yep/92oYIAQ0GEUr/KNFPgrVDSLmPqM41UUREm1u2Hy2N0g/9UpJcFzoVmDUe+TX
pGXd62rgoUBgBSTphvsyM0J/NbhgdIsAo3dDLPS4hvO0Csc9tsDjtX2Q6lq+I2os
lTs+7EM505yygJq1yR16+ioIH3vFOYzx1h95hrTRzO1FWC2jA9qA9gGoZQIDAQAB
oz4wPDAaBgNVHREEEzARgglsb2NhbGhvc3SHBH8AAAEwEwYDVR0lBAwwCgYIKwYB
BQUHAwEwCQYDVR0TBAIwADANBgkqhkiG9w0BAQsFAAOCAQEApTfB3H2gJu2DaUWi
vR/ARGUPN5ij+F8Sf9PWgOAYZfRQvH45xSJcjrtzuGW3baB+3jppzWot5XlXoGWy
gPL5xveK/KXMze85C+6baYdPObQU3tEq/UOBLIW6K3YBBXuoyEueLR4WLNZzmiI+
0VsLzWzB1TsPDUy1+/f8XCB13Y0hp2eqxuCGguqBEKcDPG8VZkKA8QzevC8R0WUi
GroouODsr3JWOZt2GoExW6xahfpO3nLlYXsGoC5NRK/ILwhrhDDY8vseV2CY/41k
CHCn+tPI5wu1Je3Z1/hjNt4d2xVyKmJNfc+lbmbjgjncCxCJ+0gdUBVUhdvS/+us
w7yq1g==
-----END CERTIFICATE-----`;

const TEST_SERVER_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCzIaDtnW8P5eAm
mzEdDFOa3iAQx3aJ1Xkc/va2Rm7bpesyAwCR2VcrzcWe14vCgjOca3YMAz+YEulf
zGjrXsWG8Tiiocqb9EMcdpglGJFwlQCOUDpe9GZN1ugkLqZR+ns4z6pvdkb1eUln
w5emP5ng8tcem4fJ6n/3ahggBDQYRSv8o0U+CtUNIuY+ozjVRRESbW7YfLY3SD/1
SklwXOhWYNR75NekZd3rauChQGAFJOmG+zIzQn81uGB0iwCjd0Ms9LiG87QKxz22
wOO1fZDqWr4jaiyVOz7sQznTnLKAmrXJHXr6Kggfe8U5jPHWH3mGtNHM7UVYLaMD
2oD2AahlAgMBAAECggEAAOAzzE2bftFR0VErbOKuoEsgjtccJYGJbs1Gpq6n+UNx
p67bkxr5VzcRlbH5694dQ1EZhJFZ1NQXgiwlQYIBsblJXK7b/Htgfkm3JeFISWu1
ExJh2AKBDeA0hi7DNJM8BH5WwpDqY7taKEYiHkI2g010pKCVNJ/EoeX0eb2Y2psu
iokg//BRjFGQPaFodwomQE7zTFiHwoni+g+MeWjgKFup/6QjDVnesyWIX65B+jqO
QeJ+IHnPcIoKtxrHO97VXK+BklIx9VhfZcI4nzWiOvGHRj5BZxYjq+nxAk+7jEP3
LJkkr7M2MQM4GF56V0qxmlwpY2erXjWHiFb8V15vsQKBgQDhWYsBU3AmElo1UDnj
nZiLnN7TRXpkVRpaopBUUYYEtqVOTx3laNjFM2SKDw/Jd5rb8FFUB9JV3yEKrteQ
U6VMBDUi39yRgQau7Ft9IhQDiA9dtyyOf6kyze8RUe14ZOuRl1paod2mKSbAm148
BCnXKQOBbRIigos84BBmI1H9lQKBgQDLfs5VTmtsFx/dDVGe5Y5T9RitDEFJX26q
cSIPhPW6fZYWaNtuev9frg0/B+5qFpnX+QCLs8cMoRvkZxiR0N1uY4K5i1AroJdI
tctuFpIDs5ToGHWPsjMZDx/0X0TxzcZcAQnOgpdwOx00WhRPVn4S+fGyufWMyzJZ
/lte6tUrkQKBgGwxWozLa5fLzeW02+ZNXtUA/vZ+cBHFzj5fuF3TOj3/FwSu9ZKU
MScU0pt6OcEnnIEmM1Xd3319AFcptLNFhaImjwBsbHCrevL25cIBX4yGgaIj9M+B
uVF8D+DH7fSUt4kSGr5S4qEJNuLYdXjpItF7joRQQpmxBXq3tQfkw1O1AoGAARSf
S9yqvVwyEx5q/IkDhHactu6FujoDgGwxXhu6ok7gaSYNZDzK9lsaPudv4KhWEMuF
sTg3Kl4Ao+nYO438XwWwQAP5XQHxS7WLav47sEFX3ROkLCsqEkv+Q3HuD8qj7wEi
aDJRU4s80HZZ/UHcUYV6PxS1tRWvIsMzAQIGN8ECgYEA0E0bBASLvWj9NCEz979c
rlUTLW2qQswXK6FUyB1WL9Q5OJtSpfVdKlVT27+gFZ2sBi3Rz8RjDAr3RJfpsBDR
UbK+viN6DVuK/GF68jk33vQqg/ID9VkWkJ06rQS0sJ0lbEbBjWa4Lvi+beqXjC69
W9ySuOResIhKfhjUFGhGpdw=
-----END PRIVATE KEY-----`;
