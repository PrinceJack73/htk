/**
 * gRPC server reflection protocol helpers and descriptor-to-proto-source
 * conversion shared by the Electron main process, the renderer and tests.
 *
 * Keep this file free of Node/Electron imports so both tsconfigs can compile
 * it. Reflection messages are kept as raw protobuf wire data, so no generated
 * reflection or descriptor classes are needed.
 */

export type GrpcReflectionVersion = 'v1' | 'v1alpha';

export interface GrpcReflectedMethod {
  name: string;
  inputType: string;
  outputType: string;
  clientStreaming: boolean;
  serverStreaming: boolean;
}

export interface GrpcReflectedService {
  name: string;
  methods: GrpcReflectedMethod[];
}

export interface GrpcReflectionTarget {
  host: string;
  port: number;
  secure: boolean;
  /** host:port suitable for @grpc/grpc-js channel addresses. */
  address: string;
  /** Display label, e.g. `demo.test:443`. */
  label: string;
}

export class GrpcReflectionException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GrpcReflectionException';
  }
}

const WELL_KNOWN_BUILTIN_FILES = new Set([
  'google/protobuf/any.proto',
  'google/protobuf/duration.proto',
  'google/protobuf/empty.proto',
  'google/protobuf/field_mask.proto',
  'google/protobuf/struct.proto',
  'google/protobuf/timestamp.proto',
  'google/protobuf/wrappers.proto',
]);

/** Well-known files the local .proto parser already understands built-in. */
export function isBuiltinWellKnownProtoFile(fileName: string): boolean {
  return WELL_KNOWN_BUILTIN_FILES.has(fileName.trim());
}

/** Parse a gRPC target URL (`https://host:port/pkg.Svc/Method`) or `host:port`. */
export function parseGrpcReflectionTarget(
  input: string,
  tls = true,
): GrpcReflectionTarget {
  const trimmed = String(input ?? '').trim();
  if (!trimmed) {
    throw new GrpcReflectionException('Enter a gRPC target.');
  }
  let host = '';
  let port: number | null = null;
  let secure: boolean | null = null;

  if (trimmed.includes('://')) {
    let uri: URL;
    try {
      uri = new URL(trimmed);
    } catch {
      throw new GrpcReflectionException(`Invalid gRPC target "${input}".`);
    }
    const scheme = uri.protocol.toLowerCase();
    if (scheme === 'https:' || scheme === 'grpcs:') secure = true;
    else if (scheme === 'http:' || scheme === 'grpc:') secure = false;
    else
      throw new GrpcReflectionException(
        `Unsupported gRPC URL scheme "${uri.protocol}" (use https://, http://, grpcs:// or grpc://).`,
      );
    host = uri.hostname;
    if (host.startsWith('[') && host.endsWith(']')) {
      host = host.slice(1, -1);
    }
    if (!host) {
      throw new GrpcReflectionException(`Invalid gRPC target "${input}".`);
    }
    if (uri.port) {
      port = Number.parseInt(uri.port, 10);
      if (!Number.isFinite(port) || port <= 0 || port > 65535) {
        throw new GrpcReflectionException(`Invalid port in gRPC target "${input}".`);
      }
    }
  } else {
    let text = trimmed;
    const slash = text.indexOf('/');
    if (slash >= 0) text = text.slice(0, slash);
    text = text.replace(/\/+$/, '');
    if (!text) {
      throw new GrpcReflectionException('Enter a gRPC target.');
    }
    if (text.startsWith('[')) {
      const close = text.indexOf(']');
      if (close <= 1) {
        throw new GrpcReflectionException(`Invalid gRPC target "${input}".`);
      }
      host = text.slice(1, close);
      const rest = text.slice(close + 1);
      if (rest.startsWith(':')) {
        port = Number.parseInt(rest.slice(1), 10);
        if (!Number.isFinite(port) || port <= 0 || port > 65535) {
          throw new GrpcReflectionException(`Invalid port in gRPC target "${input}".`);
        }
      } else if (rest) {
        throw new GrpcReflectionException(`Invalid gRPC target "${input}".`);
      }
    } else {
      const firstColon = text.indexOf(':');
      const lastColon = text.lastIndexOf(':');
      if (firstColon > 0 && firstColon === lastColon) {
        host = text.slice(0, firstColon);
        port = Number.parseInt(text.slice(firstColon + 1), 10);
        if (!Number.isFinite(port) || port <= 0 || port > 65535) {
          throw new GrpcReflectionException(`Invalid port in gRPC target "${input}".`);
        }
      } else if (lastColon > 0) {
        throw new GrpcReflectionException(
          `Use [ipv6-address]:port for an IPv6 target in "${input}".`,
        );
      } else {
        host = text;
      }
    }
  }

  const effectiveSecure = secure ?? Boolean(tls);
  const effectivePort = port ?? (effectiveSecure ? 443 : 80);
  if (!host) {
    throw new GrpcReflectionException(`Invalid gRPC target "${input}".`);
  }
  const hostLabel = host.includes(':') ? `[${host}]` : host;
  return {
    host,
    port: effectivePort,
    secure: effectiveSecure,
    address: `${hostLabel}:${effectivePort}`,
    label: `${hostLabel}:${effectivePort}`,
  };
}

// ---------------------------------------------------------------------------
// Minimal protobuf wire codec
// ---------------------------------------------------------------------------

class ProtoWriter {
  private chunks: number[] = [];

  varint(value: number | bigint): void {
    let current = typeof value === 'bigint' ? value : BigInt(value);
    if (current < 0n) current = BigInt.asUintN(64, current);
    while (current >= 0x80n) {
      this.chunks.push(Number((current & 0x7fn) | 0x80n));
      current >>= 7n;
    }
    this.chunks.push(Number(current));
  }

  tag(field: number, wire: number): void {
    this.varint((BigInt(field) << 3n) | BigInt(wire));
  }

  bytesField(field: number, bytes: Uint8Array): void {
    this.tag(field, 2);
    this.varint(bytes.length);
    for (const byte of bytes) this.chunks.push(byte);
  }

  stringField(field: number, value: string): void {
    if (!value) return;
    this.bytesField(field, utf8Encode(value));
  }

  bytes(): Uint8Array {
    return new Uint8Array(this.chunks);
  }
}

interface WireField {
  number: number;
  wire: number;
  varint?: bigint;
  bytes?: Uint8Array;
}

function utf8Encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function utf8Decode(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function parseWireFields(input: Uint8Array): WireField[] {
  const fields: WireField[] = [];
  let offset = 0;
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const readVarint = (): bigint => {
    let result = 0n;
    let shift = 0n;
    while (offset < input.length && shift < 70n) {
      const byte = input[offset++];
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
    }
    throw new GrpcReflectionException('Truncated protobuf varint.');
  };
  while (offset < input.length) {
    const tag = readVarint();
    const number = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (number <= 0) {
      throw new GrpcReflectionException(`Invalid protobuf field number ${number}.`);
    }
    if (wire === 0) {
      fields.push({ number, wire, varint: readVarint() });
    } else if (wire === 1) {
      if (offset + 8 > input.length) {
        throw new GrpcReflectionException('Truncated 64-bit protobuf field.');
      }
      const bytes = input.slice(offset, offset + 8);
      offset += 8;
      fields.push({ number, wire, bytes });
    } else if (wire === 2) {
      const lengthBig = readVarint();
      if (lengthBig > BigInt(input.length - offset)) {
        throw new GrpcReflectionException('Truncated length-delimited protobuf field.');
      }
      const length = Number(lengthBig);
      const bytes = input.slice(offset, offset + length);
      offset += length;
      fields.push({ number, wire, bytes });
    } else if (wire === 5) {
      if (offset + 4 > input.length) {
        throw new GrpcReflectionException('Truncated 32-bit protobuf field.');
      }
      const bytes = input.slice(offset, offset + 4);
      offset += 4;
      fields.push({ number, wire, bytes });
    } else {
      throw new GrpcReflectionException(`Unsupported protobuf wire type ${wire}.`);
    }
  }
  return fields;
}

function fieldVarint(fields: WireField[], number: number): bigint | undefined {
  for (const field of fields) {
    if (field.number === number && field.wire === 0) return field.varint;
  }
  return undefined;
}

function fieldInt32(fields: WireField[], number: number): number {
  const raw = fieldVarint(fields, number);
  if (raw == null) return 0;
  const low = Number(raw & 0xffffffffn);
  return low >= 0x80000000 ? low - 0x100000000 : low;
}

function fieldBool(fields: WireField[], number: number): boolean {
  return (fieldVarint(fields, number) ?? 0n) !== 0n;
}

function fieldBytes(fields: WireField[], number: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (const field of fields) {
    if (field.number === number && field.wire === 2 && field.bytes) {
      out.push(field.bytes);
    }
  }
  return out;
}

function fieldString(fields: WireField[], number: number): string {
  const first = fieldBytes(fields, number)[0];
  return first ? utf8Decode(first) : '';
}

// ---------------------------------------------------------------------------
// Reflection request/response envelopes
// ---------------------------------------------------------------------------

export function encodeReflectionListServicesRequest(host = ''): Uint8Array {
  const writer = new ProtoWriter();
  writer.stringField(1, host);
  writer.bytesField(7, new Uint8Array());
  return writer.bytes();
}

export function encodeReflectionFileContainingSymbolRequest(
  symbol: string,
  host = '',
): Uint8Array {
  const writer = new ProtoWriter();
  writer.stringField(1, host);
  writer.stringField(4, symbol);
  return writer.bytes();
}

export function encodeReflectionFileByFilenameRequest(
  filename: string,
  host = '',
): Uint8Array {
  const writer = new ProtoWriter();
  writer.stringField(1, host);
  writer.stringField(3, filename);
  return writer.bytes();
}

export type GrpcReflectionResponse =
  | { kind: 'listServices'; services: string[] }
  | { kind: 'fileDescriptors'; files: Uint8Array[] }
  | { kind: 'error'; code: number; message: string }
  | { kind: 'unrecognized' };

export function parseReflectionResponse(
  bytes: Uint8Array,
): GrpcReflectionResponse {
  const fields = parseWireFields(bytes);
  const errorBytes = fieldBytes(fields, 7)[0];
  if (errorBytes) {
    const errorFields = parseWireFields(errorBytes);
    return {
      kind: 'error',
      code: fieldInt32(errorFields, 1),
      message: fieldString(errorFields, 2),
    };
  }
  const listBytes = fieldBytes(fields, 6)[0];
  if (listBytes) {
    const listFields = parseWireFields(listBytes);
    const services = fieldBytes(listFields, 1).map((entry) =>
      fieldString(parseWireFields(entry), 1),
    );
    return {
      kind: 'listServices',
      services: services.filter((name) => name.length > 0),
    };
  }
  const descriptorBytes = fieldBytes(fields, 4)[0];
  if (descriptorBytes) {
    const descriptorFields = parseWireFields(descriptorBytes);
    return { kind: 'fileDescriptors', files: fieldBytes(descriptorFields, 1) };
  }
  return { kind: 'unrecognized' };
}

// ---------------------------------------------------------------------------
// FileDescriptorProto decoding and proto source generation
// ---------------------------------------------------------------------------

interface RawFieldDescriptor {
  name: string;
  number: number;
  label: number;
  type: number;
  typeName: string;
  proto3Optional: boolean;
}

interface RawEnumDescriptor {
  name: string;
  values: { name: string; number: number }[];
}

interface RawMessageDescriptor {
  name: string;
  fields: RawFieldDescriptor[];
  nested: RawMessageDescriptor[];
  enums: RawEnumDescriptor[];
  mapEntry: boolean;
}

interface RawMethodDescriptor {
  name: string;
  inputType: string;
  outputType: string;
  clientStreaming: boolean;
  serverStreaming: boolean;
}

interface RawServiceDescriptor {
  name: string;
  methods: RawMethodDescriptor[];
}

interface DecodedFileDescriptor {
  name: string;
  package: string;
  syntax: string;
  dependencies: string[];
  messages: RawMessageDescriptor[];
  enums: RawEnumDescriptor[];
  services: RawServiceDescriptor[];
}

function cleanTypeName(value: string): string {
  let text = value.trim();
  if (text.startsWith('.')) text = text.slice(1);
  return text;
}

const SCALAR_TYPE_NAMES: Record<number, string> = {
  1: 'double',
  2: 'float',
  3: 'int64',
  4: 'uint64',
  5: 'int32',
  6: 'fixed64',
  7: 'fixed32',
  8: 'bool',
  9: 'string',
  12: 'bytes',
  13: 'uint32',
  15: 'sfixed32',
  16: 'sfixed64',
  17: 'sint32',
  18: 'sint64',
};

function decodeFieldDescriptor(bytes: Uint8Array): RawFieldDescriptor {
  const fields = parseWireFields(bytes);
  return {
    name: fieldString(fields, 1),
    number: fieldInt32(fields, 3),
    label: fieldInt32(fields, 4) || 1,
    type: fieldInt32(fields, 5),
    typeName: cleanTypeName(fieldString(fields, 6)),
    proto3Optional: fieldBool(fields, 17),
  };
}

function decodeEnumDescriptor(bytes: Uint8Array): RawEnumDescriptor {
  const fields = parseWireFields(bytes);
  const values = fieldBytes(fields, 2).map((valueBytes) => {
    const valueFields = parseWireFields(valueBytes);
    return {
      name: fieldString(valueFields, 1),
      number: fieldInt32(valueFields, 2),
    };
  });
  return { name: fieldString(fields, 1), values };
}

function decodeMessageDescriptor(bytes: Uint8Array): RawMessageDescriptor {
  const fields = parseWireFields(bytes);
  const optionsBytes = fieldBytes(fields, 7)[0];
  const mapEntry = optionsBytes
    ? fieldBool(parseWireFields(optionsBytes), 7)
    : false;
  return {
    name: fieldString(fields, 1),
    fields: fieldBytes(fields, 2).map(decodeFieldDescriptor),
    nested: fieldBytes(fields, 3).map(decodeMessageDescriptor),
    enums: fieldBytes(fields, 4).map(decodeEnumDescriptor),
    mapEntry,
  };
}

function decodeMethodDescriptor(bytes: Uint8Array): RawMethodDescriptor {
  const fields = parseWireFields(bytes);
  return {
    name: fieldString(fields, 1),
    inputType: cleanTypeName(fieldString(fields, 2)),
    outputType: cleanTypeName(fieldString(fields, 3)),
    clientStreaming: fieldBool(fields, 5),
    serverStreaming: fieldBool(fields, 6),
  };
}

function decodeServiceDescriptor(bytes: Uint8Array): RawServiceDescriptor {
  const fields = parseWireFields(bytes);
  return {
    name: fieldString(fields, 1),
    methods: fieldBytes(fields, 2).map(decodeMethodDescriptor),
  };
}

function decodeFileDescriptor(bytes: Uint8Array): DecodedFileDescriptor {
  const fields = parseWireFields(bytes);
  return {
    name: fieldString(fields, 1),
    package: fieldString(fields, 2),
    syntax: fieldString(fields, 12) || 'proto3',
    dependencies: fieldBytes(fields, 3).map((value) => utf8Decode(value)),
    messages: fieldBytes(fields, 4).map(decodeMessageDescriptor),
    enums: fieldBytes(fields, 5).map(decodeEnumDescriptor),
    services: fieldBytes(fields, 6).map(decodeServiceDescriptor),
  };
}

function serviceFullName(file: DecodedFileDescriptor, service: RawServiceDescriptor): string {
  return file.package ? `${file.package}.${service.name}` : service.name;
}

export interface GrpcDescriptorSummary {
  name: string;
  package: string;
  dependencies: string[];
  services: GrpcReflectedService[];
}

/** Read just the file name, dependencies and service signatures from a descriptor. */
export function summarizeGrpcDescriptor(bytes: Uint8Array): GrpcDescriptorSummary {
  const file = decodeFileDescriptor(bytes);
  return {
    name: file.name,
    package: file.package,
    dependencies: [...file.dependencies],
    services: file.services.map((service) => ({
      name: serviceFullName(file, service),
      methods: service.methods.map((method) => ({
        name: method.name,
        inputType: method.inputType,
        outputType: method.outputType,
        clientStreaming: method.clientStreaming,
        serverStreaming: method.serverStreaming,
      })),
    })),
  };
}

interface IndexedMessage {
  descriptor: RawMessageDescriptor;
  fullName: string;
  mapEntry: boolean;
}

function indexMessages(
  file: DecodedFileDescriptor,
  descriptor: RawMessageDescriptor,
  scope: string,
  index: Map<string, IndexedMessage>,
): void {
  const fullName = scope ? `${scope}.${descriptor.name}` : descriptor.name;
  index.set(fullName, {
    descriptor,
    fullName,
    mapEntry: descriptor.mapEntry,
  });
  for (const nested of descriptor.nested) {
    indexMessages(file, nested, fullName, index);
  }
}

function scalarTypeName(type: number): string {
  return SCALAR_TYPE_NAMES[type] ?? 'bytes';
}

function typeReference(field: Pick<RawFieldDescriptor, 'type' | 'typeName'>): string {
  if (field.type === 10 || field.type === 11 || field.type === 14) {
    if (field.typeName) return field.typeName;
  }
  return scalarTypeName(field.type);
}

function mapEntryFields(entry: RawMessageDescriptor): {
  keyType: string;
  valueType: string;
} {
  const key = entry.fields.find((field) => field.number === 1);
  const value = entry.fields.find((field) => field.number === 2);
  return {
    keyType: key ? typeReference(key) : 'string',
    valueType: value ? typeReference(value) : 'string',
  };
}

function emitEnum(descriptor: RawEnumDescriptor, indent: string, out: string[]): void {
  out.push(`${indent}enum ${descriptor.name} {`);
  for (const value of descriptor.values) {
    out.push(`${indent}  ${value.name} = ${value.number};`);
  }
  out.push(`${indent}}`);
}

function emitMessage(
  descriptor: RawMessageDescriptor,
  fullName: string,
  messages: Map<string, IndexedMessage>,
  indent: string,
  out: string[],
): void {
  if (descriptor.mapEntry) return;
  out.push(`${indent}message ${descriptor.name} {`);
  for (const field of descriptor.fields) {
    if (!field.name || field.number <= 0) continue;
    if (field.label === 3 && field.type === 11 && field.typeName) {
      const entry = messages.get(field.typeName);
      if (entry?.mapEntry) {
        const { keyType, valueType } = mapEntryFields(entry.descriptor);
        out.push(
          `${indent}  map<${keyType}, ${valueType}> ${field.name} = ${field.number};`,
        );
        continue;
      }
    }
    const repeated = field.label === 3 ? 'repeated ' : '';
    const optional = field.proto3Optional && field.label !== 3 ? 'optional ' : '';
    out.push(
      `${indent}  ${repeated}${optional}${typeReference(field)} ${field.name} = ${field.number};`,
    );
  }
  for (const nested of descriptor.nested) {
    if (nested.mapEntry) continue;
    emitMessage(nested, `${fullName}.${nested.name}`, messages, `${indent}  `, out);
  }
  for (const nestedEnum of descriptor.enums) {
    emitEnum(nestedEnum, `${indent}  `, out);
  }
  out.push(`${indent}}`);
}

function emitService(
  file: DecodedFileDescriptor,
  service: RawServiceDescriptor,
  indent: string,
  out: string[],
): void {
  out.push(`${indent}service ${service.name} {`);
  for (const method of service.methods) {
    if (!method.name) continue;
    const input = `${method.clientStreaming ? 'stream ' : ''}${method.inputType}`;
    const output = `${method.serverStreaming ? 'stream ' : ''}${method.outputType}`;
    out.push(`${indent}  rpc ${method.name} (${input}) returns (${output});`);
  }
  out.push(`${indent}}`);
}

export interface GrpcDescriptorBuild {
  source: string;
  services: GrpcReflectedService[];
  files: string[];
}

/**
 * Turn a set of serialized FileDescriptorProto messages into .proto text the
 * existing composer parser understands, plus the service/method catalog.
 */
export function buildProtoSourceFromDescriptors(
  descriptors: Uint8Array[],
): GrpcDescriptorBuild {
  const decodedFiles: DecodedFileDescriptor[] = [];
  const byName = new Map<string, DecodedFileDescriptor>();
  for (const bytes of descriptors) {
    const file = decodeFileDescriptor(bytes);
    if (!file.name) {
      throw new GrpcReflectionException('Reflection returned an unnamed file descriptor.');
    }
    if (byName.has(file.name)) continue;
    byName.set(file.name, file);
    decodedFiles.push(file);
  }
  if (decodedFiles.length === 0) {
    throw new GrpcReflectionException('Reflection returned no file descriptors.');
  }

  // Emit dependency files before the files that import them, so the parser's
  // active package ends on the requested service file.
  const ordered: DecodedFileDescriptor[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (file: DecodedFileDescriptor) => {
    if (visited.has(file.name)) return;
    if (visiting.has(file.name)) return;
    visiting.add(file.name);
    for (const dep of file.dependencies) {
      const target = byName.get(dep);
      if (target && !isBuiltinWellKnownProtoFile(dep)) visit(target);
    }
    visiting.delete(file.name);
    visited.add(file.name);
    ordered.push(file);
  };
  for (const file of decodedFiles) visit(file);

  const messages = new Map<string, IndexedMessage>();
  for (const file of ordered) {
    if (isBuiltinWellKnownProtoFile(file.name)) continue;
    for (const message of file.messages) {
      indexMessages(file, message, file.package, messages);
    }
  }

  const out: string[] = ['// Generated from gRPC server reflection descriptors.'];
  const services: GrpcReflectedService[] = [];
  const files: string[] = [];
  for (const file of decodedFiles) {
    files.push(file.name);
    if (isBuiltinWellKnownProtoFile(file.name)) continue;
    if (out.length > 1) out.push('');
    out.push(`// file: ${file.name}`);
    const syntax = file.syntax || 'proto3';
    out.push(`syntax = "${syntax}";`);
    if (file.package) out.push(`package ${file.package};`);
    for (const enumDescriptor of file.enums) {
      emitEnum(enumDescriptor, '', out);
    }
    for (const message of file.messages) {
      const fullName = file.package
        ? `${file.package}.${message.name}`
        : message.name;
      emitMessage(message, fullName, messages, '', out);
    }
    for (const service of file.services) {
      if (service.name) emitService(file, service, '', out);
      services.push({
        name: serviceFullName(file, service),
        methods: service.methods.map((method) => ({
          name: method.name,
          inputType: method.inputType,
          outputType: method.outputType,
          clientStreaming: method.clientStreaming,
          serverStreaming: method.serverStreaming,
        })),
      });
    }
  }
  return {
    source: `${out.join('\n')}\n`,
    services,
    files,
  };
}
