/**
 * gRPC composer support: a minimal .proto parser, schema-aware protobuf
 * JSON<->wire encoding/decoding, gRPC frame codec, compression helpers and
 * stream request document builders.
 */
import type {
  GrpcReflectedMethod,
  GrpcReflectedService,
} from '@shared/grpc-reflection';
import { base64ToBytes, bytesToBase64, utf8ToBase64 } from './encoding';

export class ProtoSchemaException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtoSchemaException';
  }
}

export class ProtoEncodeException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtoEncodeException';
  }
}

export class ProtoDecodeException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtoDecodeException';
  }
}

export interface ProtoField {
  name: string;
  number: number;
  type: string;
  repeated: boolean;
  optional: boolean;
  mapKey: string;
  mapValue: string;
}

export interface ProtoMessage {
  fullName: string;
  name: string;
  parent: string;
  fieldsByNumber: Record<number, ProtoField>;
}

export interface ProtoEnum {
  fullName: string;
  name: string;
  values: Record<string, number>;
}

export interface ProtoSchema {
  package: string;
  messages: Record<string, ProtoMessage>;
  enums: Record<string, ProtoEnum>;
  services: GrpcReflectedService[];
  userMessages: ProtoMessage[];
  userEnums: ProtoEnum[];
  message(name: string): ProtoMessage | null;
  resolveMessage(type: string, from?: string): ProtoMessage | null;
  resolveEnum(type: string, from?: string): ProtoEnum | null;
}

const SCALAR_TYPES = new Set([
  'double',
  'float',
  'int32',
  'int64',
  'uint32',
  'uint64',
  'sint32',
  'sint64',
  'fixed32',
  'fixed64',
  'sfixed32',
  'sfixed64',
  'bool',
  'string',
  'bytes',
]);

function tokenizeProto(source: string): string[] {
  const tokens: string[] = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (/\s/.test(char)) {
      index++;
      continue;
    }
    if (char === '/' && source[index + 1] === '/') {
      while (index < source.length && source[index] !== '\n') index++;
      continue;
    }
    if (char === '/' && source[index + 1] === '*') {
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) {
        index++;
      }
      index += 2;
      continue;
    }
    if (char === '"' || char === "'") {
      const quote = char;
      index++;
      let value = '';
      while (index < source.length && source[index] !== quote) {
        if (source[index] === '\\' && index + 1 < source.length) {
          const escape = source[index + 1];
          const map: Record<string, string> = {
            n: '\n',
            r: '\r',
            t: '\t',
            '\\': '\\',
            '"': '"',
            "'": "'",
          };
          value += map[escape] ?? escape;
          index += 2;
        } else {
          value += source[index++];
        }
      }
      index++;
      tokens.push(JSON.stringify(value));
      continue;
    }
    if (/[A-Za-z_0-9.]/.test(char) || (char === '-' && /[0-9]/.test(source[index + 1] ?? ''))) {
      const start = index++;
      while (index < source.length && /[A-Za-z_0-9.]/.test(source[index])) index++;
      tokens.push(source.slice(start, index));
      continue;
    }
    tokens.push(char);
    index++;
  }
  return tokens;
}

function makeProtoMessage(fullName: string, name: string, parent = ''): ProtoMessage {
  return { fullName, name, parent, fieldsByNumber: {} };
}

function wellKnownMessages(): Record<string, ProtoMessage> {
  const messages: Record<string, ProtoMessage> = {};
  const add = (
    name: string,
    fields: { name: string; number: number; type: string; repeated?: boolean }[],
  ) => {
    const full = `google.protobuf.${name}`;
    const message = makeProtoMessage(full, name);
    for (const field of fields) {
      message.fieldsByNumber[field.number] = {
        name: field.name,
        number: field.number,
        type: field.type,
        repeated: field.repeated ?? false,
        optional: false,
        mapKey: '',
        mapValue: '',
      };
    }
    messages[full] = message;
  };
  add('Timestamp', [
    { name: 'seconds', number: 1, type: 'int64' },
    { name: 'nanos', number: 2, type: 'int32' },
  ]);
  add('Duration', [
    { name: 'seconds', number: 1, type: 'int64' },
    { name: 'nanos', number: 2, type: 'int32' },
  ]);
  add('Empty', []);
  add('DoubleValue', [{ name: 'value', number: 1, type: 'double' }]);
  add('FloatValue', [{ name: 'value', number: 1, type: 'float' }]);
  add('Int64Value', [{ name: 'value', number: 1, type: 'int64' }]);
  add('UInt64Value', [{ name: 'value', number: 1, type: 'uint64' }]);
  add('Int32Value', [{ name: 'value', number: 1, type: 'int32' }]);
  add('UInt32Value', [{ name: 'value', number: 1, type: 'uint32' }]);
  add('BoolValue', [{ name: 'value', number: 1, type: 'bool' }]);
  add('StringValue', [{ name: 'value', number: 1, type: 'string' }]);
  add('BytesValue', [{ name: 'value', number: 1, type: 'bytes' }]);
  add('FieldMask', [{ name: 'paths', number: 1, type: 'string', repeated: true }]);
  add('Any', [
    { name: 'type_url', number: 1, type: 'string' },
    { name: 'value', number: 2, type: 'bytes' },
  ]);
  add('Struct', [
    { name: 'fields', number: 1, type: 'map', repeated: true },
  ]);
  add('Value', [
    { name: 'null_value', number: 1, type: 'int32' },
    { name: 'number_value', number: 2, type: 'double' },
    { name: 'string_value', number: 3, type: 'string' },
    { name: 'bool_value', number: 4, type: 'bool' },
    { name: 'struct_value', number: 5, type: 'Struct' },
    { name: 'list_value', number: 6, type: 'ListValue' },
  ]);
  add('ListValue', [
    { name: 'values', number: 1, type: 'Value', repeated: true },
  ]);
  return messages;
}

export function parseProtoSchema(source: string): ProtoSchema {
  const tokens = tokenizeProto(source);
  if (tokens.length === 0) {
    throw new ProtoSchemaException('The .proto file is empty.');
  }
  let index = 0;
  let packageName = '';
  const messages: Record<string, ProtoMessage> = {};
  const enums: Record<string, ProtoEnum> = {};
  const services: GrpcReflectedService[] = [];
  const peek = () => (index < tokens.length ? tokens[index] : '');
  const next = () => (index < tokens.length ? tokens[index++] : '');
  const done = () => index >= tokens.length;
  const skipUntil = (stop: string) => {
    while (!done()) {
      const token = next();
      if (token === stop) return;
      if (token === '{' && stop === ';') {
        let depth = 1;
        while (!done() && depth > 0) {
          const inner = next();
          if (inner === '{') depth++;
          if (inner === '}') depth--;
        }
        return;
      }
    }
  };
  const skipBlock = () => {
    skipUntil('{');
    let depth = 1;
    while (!done()) {
      const token = next();
      if (token === '{') depth++;
      if (token === '}') {
        depth--;
        if (depth <= 0) return;
      }
    }
  };
  const cleanTypeName = (value: string): string => {
    const text = value.trim();
    return text.startsWith('.') ? text.slice(1) : text;
  };
  const parseField = (message: ProtoMessage, scope: string) => {
    let repeated = false;
    let optional = false;
    let token = next();
    if (token === 'repeated') {
      repeated = true;
      token = next();
    } else if (token === 'optional' || token === 'required') {
      optional = true;
      token = next();
    }
    if (token === 'map') {
      next(); // <
      const key = next();
      next(); // ,
      const value = next();
      next(); // >
      const name = next();
      next(); // =
      const number = Number.parseInt(next(), 10);
      skipUntil(';');
      if (Number.isFinite(number) && number > 0 && name) {
        message.fieldsByNumber[number] = {
          name,
          number,
          type: 'map',
          repeated: true,
          optional: false,
          mapKey: key,
          mapValue: value,
        };
      }
      return;
    }
    const type = token;
    const rawName = next();
    const name = JSON.stringify(rawName) === rawName ? rawName : rawName;
    next(); // =
    const number = Number.parseInt(next(), 10);
    skipUntil(';');
    if (Number.isFinite(number) && number > 0 && name) {
      message.fieldsByNumber[number] = {
        name,
        number,
        type,
        repeated,
        optional,
        mapKey: '',
        mapValue: '',
      };
    }
  };
  const parseEnum = (scope: string) => {
    const name = next();
    if (!name) return;
    const full = scope ? `${scope}.${name}` : name;
    const target: ProtoEnum = { fullName: full, name, values: {} };
    enums[full] = target;
    if (peek() === '{') next();
    while (!done() && peek() !== '}') {
      if (peek() === 'option' || peek() === 'reserved') {
        skipUntil(';');
        continue;
      }
      const key = next();
      if (peek() === '=') {
        next();
        const number = Number.parseInt(next(), 10);
        if (Number.isFinite(number)) target.values[key] = number;
      }
      skipUntil(';');
    }
    if (peek() === '}') next();
  };
  const parseMessage = (scope: string, parent = '') => {
    const name = next();
    if (!name) return;
    const full = scope ? `${scope}.${name}` : name;
    const message = makeProtoMessage(full, name, parent);
    messages[full] = message;
    if (peek() === '{') next();
    const parseBody = (target: ProtoMessage) => {
      while (!done() && peek() !== '}') {
        const token = peek();
        if (token === 'message') {
          next();
          parseMessage(full, full);
        } else if (token === 'enum') {
          next();
          parseEnum(full);
        } else if (token === 'oneof') {
          next();
          skipUntil('{');
          while (!done() && peek() !== '}') {
            if (peek() === 'option' || peek() === ';') {
              skipUntil(';');
              continue;
            }
            parseField(target, full);
          }
          if (peek() === '}') next();
        } else if (
          token === 'reserved' ||
          token === 'option' ||
          token === 'extensions' ||
          token === 'extend'
        ) {
          skipUntil(';');
        } else if (token === ';') {
          next();
        } else {
          parseField(target, full);
        }
      }
      if (peek() === '}') next();
    };
    parseBody(message);
  };
  const parseService = (scope: string) => {
    const name = next();
    if (!name) return;
    const full = scope ? `${scope}.${name}` : name;
    const service: GrpcReflectedService = { name: full, methods: [] };
    if (peek() === '{') next();
    while (!done() && peek() !== '}') {
      const token = peek();
      if (token === 'rpc') {
        next();
        const methodName = next();
        if (!methodName) {
          skipUntil(';');
          continue;
        }
        if (peek() === '(') next();
        let clientStreaming = false;
        if (peek() === 'stream') {
          clientStreaming = true;
          next();
        }
        const inputType = cleanTypeName(next());
        if (peek() === ')') next();
        if (peek() === 'returns') next();
        if (peek() === '(') next();
        let serverStreaming = false;
        if (peek() === 'stream') {
          serverStreaming = true;
          next();
        }
        const outputType = cleanTypeName(next());
        if (peek() === ')') next();
        service.methods.push({
          name: methodName,
          inputType,
          outputType,
          clientStreaming,
          serverStreaming,
        });
        if (peek() === '{') skipBlock();
        else skipUntil(';');
      } else if (token === 'option' || token === 'reserved') {
        skipUntil(';');
      } else if (token === ';') {
        next();
      } else {
        next();
      }
    }
    if (peek() === '}') next();
    services.push(service);
  };
  while (!done()) {
    const token = peek();
    if (token === 'package') {
      next();
      packageName = next();
      skipUntil(';');
    } else if (token === 'message') {
      next();
      parseMessage(packageName);
    } else if (token === 'enum') {
      next();
      parseEnum(packageName);
    } else if (token === 'service') {
      next();
      parseService(packageName);
    } else if (token === 'extend') {
      skipBlock();
    } else {
      next();
    }
  }
  if (Object.keys(messages).length === 0) {
    throw new ProtoSchemaException('No messages found in the .proto file.');
  }
  const allMessages = { ...wellKnownMessages(), ...messages };
  const schema: ProtoSchema = {
    package: packageName,
    messages: allMessages,
    enums,
    services,
    userMessages: Object.values(messages).filter(
      (message) => !message.fullName.startsWith('google.protobuf.'),
    ),
    userEnums: Object.values(enums),
    message(name: string) {
      const clean = name.startsWith('.') ? name.slice(1) : name;
      const direct =
        allMessages[clean] ??
        allMessages[packageName ? `${packageName}.${clean}` : clean];
      if (direct) return direct;
      return (
        Object.values(allMessages).find((message) => message.name === clean) ??
        null
      );
    },
    resolveMessage(type: string, from?: string) {
      const clean = type.startsWith('.') ? type.slice(1) : type;
      const direct =
        allMessages[clean] ??
        (packageName ? allMessages[`${packageName}.${clean}`] : undefined);
      if (direct) return direct;
      if (from) {
        let scope = from;
        while (scope.includes('.')) {
          scope = scope.slice(0, scope.lastIndexOf('.'));
          const candidate = allMessages[`${scope}.${clean}`];
          if (candidate) return candidate;
        }
      }
      return Object.values(allMessages).find((message) => message.name === clean) ?? null;
    },
    resolveEnum(type: string, from?: string) {
      const clean = type.startsWith('.') ? type.slice(1) : type;
      const direct =
        enums[clean] ?? (packageName ? enums[`${packageName}.${clean}`] : undefined);
      if (direct) return direct;
      if (from) {
        let scope = from;
        while (scope.includes('.')) {
          scope = scope.slice(0, scope.lastIndexOf('.'));
          const candidate = enums[`${scope}.${clean}`];
          if (candidate) return candidate;
        }
      }
      return Object.values(enums).find((value) => value.name === clean) ?? null;
    },
  };
  return schema;
}

export function messageTemplate(schema: ProtoSchema, messageName: string): string {
  const root = schema.message(messageName);
  if (!root) return '{}';
  const build = (message: ProtoMessage, depth: number, visiting: Set<string>): unknown => {
    if (depth > 4 || visiting.has(message.fullName)) return {};
    visiting.add(message.fullName);
    const result: Record<string, unknown> = {};
    for (const field of Object.values(message.fieldsByNumber).sort(
      (a, b) => a.number - b.number,
    )) {
      if (field.type === 'map') {
        result[field.name] = {};
        continue;
      }
      if (field.repeated) {
        result[field.name] = [];
        continue;
      }
      const enumType = schema.resolveEnum(field.type, message.fullName);
      if (enumType) {
        result[field.name] = Object.keys(enumType.values)[0] ?? 0;
        continue;
      }
      const nested = schema.resolveMessage(field.type, message.fullName);
      if (nested) {
        result[field.name] = build(nested, depth + 1, visiting);
        continue;
      }
      result[field.name] =
        field.type === 'bool'
          ? false
          : field.type === 'double' || field.type === 'float'
            ? 0.0
            : field.type === 'string' || field.type === 'bytes'
              ? ''
              : 0;
    }
    visiting.delete(message.fullName);
    return result;
  };
  return JSON.stringify(build(root, 0, new Set()), null, 2);
}

// ---------------------------------------------------------------------------
// Wire write / read
// ---------------------------------------------------------------------------

class Output {
  private chunks: number[] = [];
  bytes() {
    return new Uint8Array(this.chunks);
  }
  varint(value: bigint | number) {
    let current = typeof value === 'bigint' ? value : BigInt(value);
    if (current < 0n) current = BigInt.asUintN(64, current);
    while (current >= 0x80n) {
      this.chunks.push(Number((current & 0x7fn) | 0x80n));
      current >>= 7n;
    }
    this.chunks.push(Number(current));
  }
  tag(number: number, wire: number) {
    this.varint((BigInt(number) << 3n) | BigInt(wire));
  }
  bytesField(number: number, value: Uint8Array) {
    this.tag(number, 2);
    this.varint(value.length);
    for (const byte of value) this.chunks.push(byte);
  }
  fixed32(number: number, value: number) {
    this.tag(number, 5);
    const buf = new ArrayBuffer(4);
    new DataView(buf).setUint32(0, value >>> 0, true);
    this.chunks.push(...new Uint8Array(buf));
  }
  fixed64(number: number, bytes: Uint8Array) {
    this.tag(number, 1);
    this.chunks.push(...bytes);
  }
  raw(bytes: Uint8Array) {
    this.chunks.push(...bytes);
  }
}

function camelCase(name: string): string {
  return name.replace(/_([a-z0-9])/g, (_m, ch: string) => ch.toUpperCase());
}

function isPackable(type: string): boolean {
  if (type === 'string' || type === 'bytes') return false;
  return type === 'bool' || type === 'enum' || SCALAR_TYPES.has(type);
}

function wireForScalar(type: string): number {
  if (type === 'fixed32' || type === 'sfixed32' || type === 'float') return 5;
  if (type === 'fixed64' || type === 'sfixed64' || type === 'double') return 1;
  return 0;
}

function encodeScalarPayload(type: string, value: unknown, path: string): Uint8Array {
  const out = new Output();
  switch (type) {
    case 'bool':
      out.varint(value ? 1 : 0);
      return out.bytes();
    case 'int32':
    case 'int64':
    case 'uint32':
    case 'uint64':
    case 'enum': {
      if (typeof value !== 'number' && typeof value !== 'string') {
        throw new ProtoEncodeException(`Field "${path}" expects a number.`);
      }
      const num = Number(value);
      if (!Number.isFinite(num)) {
        throw new ProtoEncodeException(`Field "${path}" expects a finite number.`);
      }
      out.varint(BigInt(Math.trunc(num)));
      return out.bytes();
    }
    case 'sint32':
    case 'sint64': {
      const num = BigInt(Math.trunc(Number(value)));
      const zigzag = (num << 1n) ^ (num >> 63n);
      out.varint(BigInt.asUintN(64, zigzag));
      return out.bytes();
    }
    case 'fixed32':
    case 'sfixed32': {
      const buf = new ArrayBuffer(4);
      const view = new DataView(buf);
      if (type === 'sfixed32') view.setInt32(0, Math.trunc(Number(value)), true);
      else view.setUint32(0, Math.trunc(Number(value)) >>> 0, true);
      return new Uint8Array(buf);
    }
    case 'float': {
      const buf = new ArrayBuffer(4);
      new DataView(buf).setFloat32(0, Number(value), true);
      return new Uint8Array(buf);
    }
    case 'fixed64':
    case 'sfixed64': {
      const buf = new ArrayBuffer(8);
      const view = new DataView(buf);
      const big = BigInt(Math.trunc(Number(value)));
      if (type === 'sfixed64') view.setBigInt64(0, big, true);
      else view.setBigUint64(0, BigInt.asUintN(64, big), true);
      return new Uint8Array(buf);
    }
    case 'double': {
      const buf = new ArrayBuffer(8);
      new DataView(buf).setFloat64(0, Number(value), true);
      return new Uint8Array(buf);
    }
    case 'string':
      return new TextEncoder().encode(String(value ?? ''));
    case 'bytes': {
      if (typeof value !== 'string') {
        throw new ProtoEncodeException(`Field "${path}" expects a base64 string.`);
      }
      try {
        return base64ToBytes(value);
      } catch {
        throw new ProtoEncodeException(`Field "${path}" is not valid base64.`);
      }
    }
    default:
      return new TextEncoder().encode(String(value ?? ''));
  }
}

function encodeMapKey(key: string, value: string): string {
  if (key === 'bool') return value === 'true' || value === '1' ? 'true' : 'false';
  return value;
}

function encodeMessageInternal(
  schema: ProtoSchema,
  message: ProtoMessage,
  value: unknown,
  depth: number,
  path: string,
): Uint8Array {
  if (depth > 64) {
    throw new ProtoEncodeException(
      `Message "${path}" exceeds the maximum nesting depth of 64.`,
    );
  }
  if (value == null) return new Uint8Array();
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ProtoEncodeException(
      `Message "${path}" (${message.fullName}) expects a JSON object.`,
    );
  }
  const fieldsByName: Record<string, ProtoField> = {};
  for (const field of Object.values(message.fieldsByNumber)) {
    fieldsByName[field.name] = field;
    if (!fieldsByName[camelCase(field.name)]) {
      fieldsByName[camelCase(field.name)] = field;
    }
  }
  const out = new Output();
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const field = fieldsByName[key];
    if (!field) {
      throw new ProtoEncodeException(
        `Unknown field "${key}" in message "${message.fullName}". Known fields: ${Object.values(message.fieldsByNumber)
          .map((item) => item.name)
          .sort()
          .join(', ')}.`,
      );
    }
    if (entry == null) continue;
    const fieldPath = `${path}.${field.name}`;
    if (field.type === 'map') {
      if (typeof entry !== 'object' || Array.isArray(entry)) {
        throw new ProtoEncodeException(`Field "${fieldPath}" expects an object map.`);
      }
      for (const [mapKey, mapValue] of Object.entries(entry as Record<string, unknown>)) {
        const entryOut = new Output();
        if (field.mapKey === 'string' || field.mapKey === 'bytes') {
          const encoded = encodeScalarPayload(field.mapKey, mapKey, fieldPath);
          entryOut.bytesField(1, encoded);
        } else {
          entryOut.tag(1, wireForScalar(field.mapKey));
          entryOut.raw(
            encodeScalarPayload(
              field.mapKey,
              encodeMapKey(field.mapKey, mapKey),
              fieldPath,
            ),
          );
        }
        const nestedMessage = schema.resolveMessage(field.mapValue, message.fullName);
        const enumType = schema.resolveEnum(field.mapValue, message.fullName);
        if (nestedMessage) {
          const encoded = encodeMessageInternal(
            schema,
            nestedMessage,
            mapValue,
            depth + 1,
            `${fieldPath}.${mapKey}`,
          );
          entryOut.bytesField(2, encoded);
        } else {
          const valueType = enumType ? 'int32' : field.mapValue;
          const encoded = encodeScalarPayload(
            valueType,
            enumType ? enumNumber(enumType, mapValue, fieldPath) : mapValue,
            fieldPath,
          );
          if (valueType === 'string' || valueType === 'bytes') {
            entryOut.bytesField(2, encoded);
          } else if (enumType) {
            entryOut.tag(2, 0);
            entryOut.raw(encoded);
          } else {
            entryOut.tag(2, wireForScalar(valueType));
            entryOut.raw(encoded);
          }
        }
        out.bytesField(field.number, entryOut.bytes());
      }
      continue;
    }
    const nestedMessage = schema.resolveMessage(field.type, message.fullName);
    const enumType = schema.resolveEnum(field.type, message.fullName);
    if (nestedMessage) {
      if (field.repeated) {
        if (!Array.isArray(entry)) {
          throw new ProtoEncodeException(`Field "${fieldPath}" expects an array.`);
        }
        entry.forEach((item, i) => {
          out.bytesField(
            field.number,
            encodeMessageInternal(schema, nestedMessage, item, depth + 1, `${fieldPath}[${i}]`),
          );
        });
      } else {
        out.bytesField(
          field.number,
          encodeMessageInternal(schema, nestedMessage, entry, depth + 1, fieldPath),
        );
      }
      continue;
    }
    if (field.repeated) {
      if (!Array.isArray(entry)) {
        throw new ProtoEncodeException(`Field "${fieldPath}" expects an array.`);
      }
      if (enumType || isPackable(field.type)) {
        const payload = new Output();
        entry.forEach((item, i) => {
          const itemPath = `${fieldPath}[${i}]`;
          if (enumType) {
            payload.varint(enumNumber(enumType, item, itemPath));
          } else {
            payload.raw(encodeScalarPayload(field.type, item, itemPath));
          }
        });
        out.bytesField(field.number, payload.bytes());
      } else {
        entry.forEach((item, i) => {
          const itemPath = `${fieldPath}[${i}]`;
          const encoded =
            field.type === 'string' || field.type === 'bytes'
              ? encodeScalarPayload(field.type, item, itemPath)
              : null;
          if (field.type === 'string' || field.type === 'bytes') {
            out.bytesField(field.number, encoded!);
          } else {
            const wire = wireForScalar(field.type);
            out.tag(field.number, wire);
            out.raw(encodeScalarPayload(field.type, item, itemPath));
          }
        });
      }
      continue;
    }
    if (enumType) {
      out.tag(field.number, 0);
      out.varint(enumNumber(enumType, entry, fieldPath));
      continue;
    }
    if (field.type === 'string' || field.type === 'bytes') {
      out.bytesField(field.number, encodeScalarPayload(field.type, entry, fieldPath));
      continue;
    }
    const wire = wireForScalar(field.type);
    out.tag(field.number, wire);
    out.raw(encodeScalarPayload(field.type, entry, fieldPath));
  }
  return out.bytes();
}

function enumNumber(enumType: ProtoEnum, value: unknown, path: string): number {
  if (typeof value === 'number') return Math.trunc(value);
  if (typeof value === 'string') {
    if (value in enumType.values) return enumType.values[value];
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return Math.trunc(numeric);
  }
  throw new ProtoEncodeException(`Unknown enum value "${String(value)}" for ${enumType.name} at ${path}.`);
}

export function encodeMessage(
  schema: ProtoSchema,
  messageName: string,
  value: unknown,
): Uint8Array {
  const message = schema.message(messageName);
  if (!message) throw new ProtoEncodeException(`Unknown message "${messageName}".`);
  return encodeMessageInternal(schema, message, value, 0, messageName);
}

class Reader {
  bytes: Uint8Array;
  offset = 0;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }
  get done() {
    return this.offset >= this.bytes.length;
  }
  get remaining() {
    return this.bytes.length - this.offset;
  }
  readVarint(): bigint | null {
    let result = 0n;
    let shift = 0n;
    while (this.offset < this.bytes.length && shift < 70n) {
      const byte = this.bytes[this.offset++];
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
    }
    return null;
  }
  readBytes(length: number): Uint8Array | null {
    if (length < 0 || this.offset + length > this.bytes.length) return null;
    const out = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return out;
  }
}

function decodeScalar(
  type: string,
  reader: Reader,
  wire: number,
): unknown {
  if (wire === 0) {
    const raw = reader.readVarint();
    if (raw == null) throw new ProtoDecodeException('Truncated varint field.');
    const num = Number(raw);
    if (type === 'bool') return raw !== 0n;
    if (type === 'sint32' || type === 'sint64') {
      const zigzag = Number((raw >> 1n) ^ -(raw & 1n));
      return zigzag;
    }
    if (type === 'int32' || type === 'sfixed32') {
      const low = Number(raw & 0xffffffffn);
      return low >= 0x80000000 ? low - 0x100000000 : low;
    }
    if (type === 'uint32' || type === 'fixed32') return Number(raw & 0xffffffffn);
    const safe = Number(raw);
    return Number.isSafeInteger(safe) ? safe : raw.toString();
  }
  if (wire === 1) {
    const bytes = reader.readBytes(8);
    if (!bytes) throw new ProtoDecodeException('Truncated 64-bit field.');
    const view = new DataView(bytes.buffer, bytes.byteOffset, 8);
    if (type === 'double') return view.getFloat64(0, true);
    if (type === 'sfixed64') {
      const big = view.getBigInt64(0, true);
      const num = Number(big);
      return Number.isSafeInteger(num) ? num : big.toString();
    }
    if (type === 'fixed64') {
      const big = view.getBigUint64(0, true);
      const num = Number(big);
      return Number.isSafeInteger(num) ? num : big.toString();
    }
    return view.getBigUint64(0, true).toString();
  }
  if (wire === 5) {
    const bytes = reader.readBytes(4);
    if (!bytes) throw new ProtoDecodeException('Truncated 32-bit field.');
    const view = new DataView(bytes.buffer, bytes.byteOffset, 4);
    if (type === 'float') return view.getFloat32(0, true);
    if (type === 'sfixed32') return view.getInt32(0, true);
    return view.getUint32(0, true);
  }
  if (wire === 2) {
    const lengthBig = reader.readVarint();
    if (lengthBig == null) throw new ProtoDecodeException('Truncated field length.');
    const length = Number(lengthBig);
    const bytes = reader.readBytes(length);
    if (!bytes) throw new ProtoDecodeException('Truncated length-delimited field.');
    if (type === 'string') return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    if (type === 'bytes') return bytesToBase64(bytes);
    return bytesToBase64(bytes);
  }
  throw new ProtoDecodeException(`Unsupported protobuf wire type ${wire}.`);
}

function enumName(enumType: ProtoEnum, value: unknown): unknown {
  if (typeof value !== 'number') return value;
  for (const [key, num] of Object.entries(enumType.values)) {
    if (num === value) return key;
  }
  return value;
}

function skipUnknown(reader: Reader, wire: number) {
  if (wire === 0) reader.readVarint();
  else if (wire === 1) reader.readBytes(8);
  else if (wire === 2) {
    const length = reader.readVarint();
    if (length != null) reader.readBytes(Number(length));
  } else if (wire === 5) reader.readBytes(4);
  else throw new ProtoDecodeException(`Unsupported protobuf wire type ${wire}.`);
}

export function decodeMessage(
  schema: ProtoSchema,
  messageName: string,
  bytes: Uint8Array,
): unknown {
  const root = schema.message(messageName);
  if (!root) throw new ProtoDecodeException(`Unknown message "${messageName}".`);
  return decodeMessageInternal(schema, root, bytes, 0, messageName);
}

function decodeMessageInternal(
  schema: ProtoSchema,
  message: ProtoMessage,
  bytes: Uint8Array,
  depth: number,
  path: string,
): Record<string, unknown> {
  if (depth > 64) {
    throw new ProtoDecodeException(`Message "${path}" exceeds the maximum nesting depth of 64.`);
  }
  const reader = new Reader(bytes);
  const values: Record<string, unknown> = {};
  const packable = (type: string) =>
    type !== 'string' && type !== 'bytes' && SCALAR_TYPES.has(type);
  while (!reader.done) {
    const tagBig = reader.readVarint();
    if (tagBig == null) throw new ProtoDecodeException(`Truncated field tag while decoding "${path}".`);
    const tag = Number(tagBig);
    const number = tag >> 3;
    const wire = tag & 7;
    if (number <= 0) throw new ProtoDecodeException(`Invalid field number ${number} while decoding "${path}".`);
    const field = message.fieldsByNumber[number];
    if (!field) {
      skipUnknown(reader, wire);
      continue;
    }
    const fieldPath = `${path}.${field.name}`;
    if (field.type === 'map') {
      if (wire !== 2) {
        skipUnknown(reader, wire);
        continue;
      }
      const length = Number(reader.readVarint() ?? 0n);
      const entryBytes = reader.readBytes(length);
      if (!entryBytes) throw new ProtoDecodeException(`Truncated map entry at "${fieldPath}".`);
      const entryReader = new Reader(entryBytes);
      let key = '';
      let value: unknown = null;
      while (!entryReader.done) {
        const entryTag = Number(entryReader.readVarint() ?? 0n);
        const entryNumber = entryTag >> 3;
        const entryWire = entryTag & 7;
        if (entryNumber === 1) {
          key = String(decodeScalar(field.mapKey, entryReader, entryWire) ?? '');
        } else if (entryNumber === 2) {
          const nested = schema.resolveMessage(field.mapValue, message.fullName);
          const en = schema.resolveEnum(field.mapValue, message.fullName);
          if (nested) {
            const len = Number(entryReader.readVarint() ?? 0n);
            const nestedBytes = entryReader.readBytes(len);
            if (!nestedBytes) throw new ProtoDecodeException(`Truncated nested map value at "${fieldPath}".`);
            value = decodeMessageInternal(schema, nested, nestedBytes, depth + 1, fieldPath);
          } else if (en) {
            const raw = decodeScalar('int32', entryReader, entryWire);
            value = enumName(en, raw);
          } else {
            value = decodeScalar(field.mapValue, entryReader, entryWire);
          }
        } else {
          skipUnknown(entryReader, entryWire);
        }
      }
      const existing = (values[field.name] as Record<string, unknown>) ?? {};
      existing[key] = value;
      values[field.name] = existing;
      continue;
    }
    const nested = schema.resolveMessage(field.type, message.fullName);
    const en = schema.resolveEnum(field.type, message.fullName);
    if (field.repeated) {
      const list = (values[field.name] as unknown[]) ?? [];
      values[field.name] = list;
      if (wire === 2 && (en || packable(field.type)) && !nested) {
        const length = Number(reader.readVarint() ?? 0n);
        const chunk = reader.readBytes(length);
        if (!chunk) throw new ProtoDecodeException(`Truncated packed field "${fieldPath}".`);
        const packed = new Reader(chunk);
        const wireScalar = wireForScalar(field.type === 'enum' || en ? 'int32' : field.type);
        while (!packed.done) {
          if (en) {
            const raw = decodeScalar('int32', packed, 0);
            list.push(enumName(en, raw));
          } else {
            list.push(decodeScalar(field.type, packed, wireScalar));
          }
        }
        continue;
      }
      if (nested) {
        const length = Number(reader.readVarint() ?? 0n);
        const nestedBytes = reader.readBytes(length);
        if (!nestedBytes) throw new ProtoDecodeException(`Truncated message field "${fieldPath}".`);
        list.push(decodeMessageInternal(schema, nested, nestedBytes, depth + 1, fieldPath));
      } else if (wire === 2 && (field.type === 'string' || field.type === 'bytes')) {
        list.push(decodeScalar(field.type, reader, wire));
      } else {
        const raw = decodeScalar(field.type, reader, wire);
        list.push(en ? enumName(en, raw) : raw);
      }
      continue;
    }
    if (nested) {
      if (wire !== 2) {
        skipUnknown(reader, wire);
        continue;
      }
      const length = Number(reader.readVarint() ?? 0n);
      const nestedBytes = reader.readBytes(length);
      if (!nestedBytes) throw new ProtoDecodeException(`Truncated message field "${fieldPath}".`);
      values[field.name] = decodeMessageInternal(schema, nested, nestedBytes, depth + 1, fieldPath);
    } else if (en) {
      const raw = decodeScalar('int32', reader, wire);
      values[field.name] = enumName(en, raw);
    } else {
      values[field.name] = decodeScalar(field.type, reader, wire);
    }
  }
  // Well-known JSON conveniences.
  if (message.fullName === 'google.protobuf.Timestamp') {
    const seconds = Number(values['seconds'] ?? 0);
    if (Number.isFinite(seconds)) {
      return { $timestamp: new Date(seconds * 1000).toISOString() };
    }
  }
  return values;
}

// ---------------------------------------------------------------------------
// gRPC framing + compression
// ---------------------------------------------------------------------------

export interface GrpcFrame {
  compressed: boolean;
  message: Uint8Array;
}

export class GrpcFrameException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GrpcFrameException';
  }
}

export class GrpcFrameCodec {
  private buffer: number[] = [];

  get pendingBytes(): number {
    return this.buffer.length;
  }

  reset() {
    this.buffer = [];
  }

  encode(payload: Uint8Array, compressed: boolean): Uint8Array {
    const out = new Uint8Array(5 + payload.length);
    out[0] = compressed ? 1 : 0;
    new DataView(out.buffer).setUint32(1, payload.length, false);
    out.set(payload, 5);
    return out;
  }

  addChunk(chunk: Uint8Array): GrpcFrame[] {
    for (const byte of chunk) this.buffer.push(byte);
    const frames: GrpcFrame[] = [];
    while (this.buffer.length >= 5) {
      const flag = this.buffer[0];
      if (flag !== 0 && flag !== 1) {
        throw new GrpcFrameException(`Invalid gRPC frame flag ${flag}.`);
      }
      const length = new DataView(new Uint8Array(this.buffer.slice(1, 5)).buffer).getUint32(0, false);
      if (this.buffer.length < 5 + length) break;
      const payload = new Uint8Array(this.buffer.slice(5, 5 + length));
      this.buffer.splice(0, 5 + length);
      frames.push({ compressed: flag === 1, message: payload });
    }
    return frames;
  }
}

export type GrpcCompression = 'identity' | 'gzip' | 'deflate';
export type GrpcTransport =
  | 'auto'
  | 'h2'
  | 'h3'
  | 'h2c'
  | 'grpc-web'
  | 'grpc-web-text';

export const GRPC_ACCEPTED_ENCODINGS = 'identity, gzip, deflate';

export async function compressGrpcMessage(
  compression: GrpcCompression,
  bytes: Uint8Array,
): Promise<Uint8Array> {
  if (compression === 'identity') return bytes;
  return runCompression(compression === 'gzip' ? 'gzip' : 'deflate', bytes, true);
}

export async function decompressGrpcMessage(
  compression: GrpcCompression,
  bytes: Uint8Array,
): Promise<Uint8Array> {
  if (compression === 'identity') return bytes;
  return runCompression(compression === 'gzip' ? 'gzip' : 'deflate', bytes, false);
}

async function runCompression(
  format: 'gzip' | 'deflate',
  bytes: Uint8Array,
  compress: boolean,
): Promise<Uint8Array> {
  if (typeof CompressionStream === 'undefined') {
    throw new Error(`This runtime does not support ${format} compression.`);
  }
  const stream = compress
    ? new CompressionStream(format)
    : new DecompressionStream(format);
  const source = new Blob([bytes as BlobPart]).stream();
  const transformed = source.pipeThrough(stream);
  const reader = transformed.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export function formatGrpcTimeout(timeoutMs: number): string {
  if (timeoutMs <= 0) return '1m';
  if (timeoutMs % 1000 === 0) {
    const seconds = timeoutMs / 1000;
    if (seconds <= 99999999) return `${seconds}S`;
  }
  if (timeoutMs % 60000 === 0) {
    const minutes = timeoutMs / 60000;
    if (minutes <= 99999999) return `${minutes}M`;
  }
  if (timeoutMs <= 99999999) return `${timeoutMs}m`;
  return `${Math.min(99999999, Math.ceil(timeoutMs / 3600000))}H`;
}

export function decodeGrpcMessage(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.includes('%')) return trimmed;
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

export function parseGrpcMetadata(text: string): Record<string, string> {
  const metadata: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) {
      throw new Error('Metadata lines must be "key: value".');
    }
    metadata[trimmed.slice(0, colon).trim()] = trimmed.slice(colon + 1).trim();
  }
  return metadata;
}

export type GrpcMethodMode = 'unary' | 'serverStreaming' | 'clientStreaming' | 'bidi';

export function grpcModeForMethod(
  method: Pick<GrpcReflectedMethod, 'clientStreaming' | 'serverStreaming'>,
): GrpcMethodMode {
  if (method.clientStreaming && method.serverStreaming) return 'bidi';
  if (method.clientStreaming) return 'clientStreaming';
  if (method.serverStreaming) return 'serverStreaming';
  return 'unary';
}

/** Replace the method path of a gRPC target, keeping its host and scheme. */
export function grpcMethodUrl(
  currentUrl: string,
  serviceName: string,
  methodName: string,
  options?: { secure?: boolean },
): string {
  const suffix = `${serviceName}/${methodName}`.replace(/^\/+/, '');
  const trimmed = currentUrl.trim();
  if (!trimmed) return '';
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/?#]+)/.exec(trimmed);
  if (schemeMatch) {
    return `${schemeMatch[1]}${schemeMatch[2]}/${suffix}`;
  }
  if (trimmed.startsWith('{{')) {
    const close = trimmed.indexOf('}}');
    if (close > 0) {
      const authority = trimmed.slice(0, close + 2);
      const rest = trimmed.slice(close + 2);
      if (rest.startsWith('/') || !rest) {
        return `${authority}/${suffix}`;
      }
    }
  }
  const clean = trimmed.split(/[?#]/)[0];
  const slash = clean.indexOf('/');
  const authority = slash >= 0 ? clean.slice(0, slash) : clean;
  if (!authority) return '';
  const scheme = options?.secure === false ? 'http' : 'https';
  return `${scheme}://${authority.replace(/\/+$/, '')}/${suffix}`;
}

/** Extract the trailing `/package.Service/Method` pair from a gRPC URL. */
export function grpcMethodPathFromUrl(
  url: string,
): { service: string; method: string } | null {
  const trimmed = url.trim();
  if (!trimmed) return null;
  let pathname = '';
  try {
    pathname = new URL(trimmed).pathname;
  } catch {
    const clean = trimmed.split(/[?#]/)[0];
    const scheme = clean.indexOf('://');
    const start = clean.indexOf('/', scheme >= 0 ? scheme + 3 : 0);
    if (start < 0) return null;
    pathname = clean.slice(start);
  }
  const parts = pathname
    .split('/')
    .filter(Boolean)
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
  if (parts.length < 2) return null;
  return {
    service: parts[parts.length - 2],
    method: parts[parts.length - 1],
  };
}

export interface GrpcStatusDetail {
  typeUrl: string;
  valueBase64: string;
}

export interface GrpcStatusDetails {
  code: number | null;
  message: string;
  details: GrpcStatusDetail[];
}

export interface GrpcStatusInfo {
  code: number | null;
  codeName: string | null;
  message: string | null;
  detailsRaw: Uint8Array | null;
  details: GrpcStatusDetails | null;
}

export const GRPC_STATUS_NAMES: Record<number, string> = {
  0: 'OK',
  1: 'CANCELLED',
  2: 'UNKNOWN',
  3: 'INVALID_ARGUMENT',
  4: 'DEADLINE_EXCEEDED',
  5: 'NOT_FOUND',
  6: 'ALREADY_EXISTS',
  7: 'PERMISSION_DENIED',
  8: 'RESOURCE_EXHAUSTED',
  9: 'FAILED_PRECONDITION',
  10: 'ABORTED',
  11: 'OUT_OF_RANGE',
  12: 'UNIMPLEMENTED',
  13: 'INTERNAL',
  14: 'UNAVAILABLE',
  15: 'DATA_LOSS',
  16: 'UNAUTHENTICATED',
};

export function grpcStatusName(code: number | null): string | null {
  return code != null ? GRPC_STATUS_NAMES[code] ?? 'UNKNOWN' : null;
}

function readLengthDelimited(reader: Reader): Uint8Array | null {
  const lengthBig = reader.readVarint();
  if (lengthBig == null) return null;
  const length = Number(lengthBig);
  if (!Number.isFinite(length) || length < 0) return null;
  return reader.readBytes(length);
}

function decodeStatusDetailAny(bytes: Uint8Array): GrpcStatusDetail | null {
  const reader = new Reader(bytes);
  let typeUrl = '';
  let value: Uint8Array = new Uint8Array();
  try {
    while (!reader.done) {
      const tagBig = reader.readVarint();
      if (tagBig == null) return null;
      const tag = Number(tagBig);
      const number = tag >> 3;
      const wire = tag & 7;
      if (wire === 2) {
        const data = readLengthDelimited(reader);
        if (data == null) return null;
        if (number === 1) {
          typeUrl = new TextDecoder('utf-8', { fatal: false }).decode(data);
        } else if (number === 2) {
          value = data;
        }
      } else {
        skipUnknown(reader, wire);
      }
    }
  } catch {
    return null;
  }
  return { typeUrl, valueBase64: bytesToBase64(value) };
}

function decodeGrpcStatusDetails(bytes: Uint8Array): GrpcStatusDetails {
  const reader = new Reader(bytes);
  let code: number | null = null;
  let message = '';
  const details: GrpcStatusDetail[] = [];
  try {
    while (!reader.done) {
      const tagBig = reader.readVarint();
      if (tagBig == null) break;
      const tag = Number(tagBig);
      const number = tag >> 3;
      const wire = tag & 7;
      if (number === 1 && wire === 0) {
        const raw = reader.readVarint();
        if (raw != null) {
          const low = Number(raw & 0xffffffffn);
          code = low >= 0x80000000 ? low - 0x100000000 : low;
        }
      } else if (number === 2 && wire === 2) {
        const data = readLengthDelimited(reader);
        if (data) message = new TextDecoder('utf-8', { fatal: false }).decode(data);
      } else if (number === 3 && wire === 2) {
        const data = readLengthDelimited(reader);
        if (data) {
          const detail = decodeStatusDetailAny(data);
          if (detail) details.push(detail);
        }
      } else {
        skipUnknown(reader, wire);
      }
    }
  } catch {
    // Keep whatever was decoded before the malformed tail.
  }
  return { code, message, details };
}

export function parseGrpcStatus(
  headers: Record<string, string>,
  trailers: Record<string, string>,
): GrpcStatusInfo {
  const rawCode = trailers['grpc-status'] ?? headers['grpc-status'];
  const rawMessage = trailers['grpc-message'] ?? headers['grpc-message'];
  const rawDetails =
    trailers['grpc-status-details-bin'] ?? headers['grpc-status-details-bin'];
  const parsed = rawCode == null ? null : Number.parseInt(rawCode.trim(), 10);
  const code = parsed != null && Number.isFinite(parsed) ? parsed : null;
  const message = rawMessage == null ? null : decodeGrpcMessage(rawMessage);
  let detailsRaw: Uint8Array | null = null;
  let details: GrpcStatusDetails | null = null;
  if (rawDetails) {
    try {
      detailsRaw = base64ToBytes(rawDetails.trim());
      details = decodeGrpcStatusDetails(detailsRaw);
    } catch {
      detailsRaw = null;
    }
  }
  return {
    code,
    codeName: grpcStatusName(code),
    message,
    detailsRaw,
    details,
  };
}

/** Decode a google.rpc.Status detail Any when the loaded schema knows its type. */
export function decodeGrpcStatusDetail(
  schema: ProtoSchema | null,
  detail: GrpcStatusDetail,
): { typeName: string; decoded: string | null } {
  const typeName = detail.typeUrl.includes('/')
    ? detail.typeUrl.slice(detail.typeUrl.lastIndexOf('/') + 1)
    : detail.typeUrl;
  if (!schema || !typeName) return { typeName, decoded: null };
  const message = schema.message(typeName);
  if (!message) return { typeName, decoded: null };
  try {
    const value = decodeMessage(
      schema,
      message.fullName,
      base64ToBytes(detail.valueBase64),
    );
    return { typeName, decoded: JSON.stringify(value, null, 2) };
  } catch {
    return { typeName, decoded: null };
  }
}

export function isGrpcWebTransport(transport: GrpcTransport | string): boolean {
  return transport === 'grpc-web' || transport === 'grpc-web-text';
}

export function grpcProtocolForTransport(
  transport: GrpcTransport | string,
): 'grpc' | 'grpc-web' | 'grpc-web-text' {
  if (transport === 'grpc-web') return 'grpc-web';
  if (transport === 'grpc-web-text') return 'grpc-web-text';
  return 'grpc';
}

function parseGrpcUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new Error('Enter a valid gRPC URL.');
  }
  if (!parsed.hostname) throw new Error('Enter a valid gRPC URL.');
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Enter a valid gRPC URL.');
  }
  return parsed;
}

function grpcHttpVersion(url: URL, transport: GrpcTransport): string {
  if (isGrpcWebTransport(transport)) return 'h1';
  if (transport === 'h2c') return 'h2c';
  if (transport === 'h3') return 'h3';
  if (transport === 'h2') return 'h2';
  return 'auto';
}

function grpcBaseHeaders(
  compression: GrpcCompression,
  timeoutMs: number,
  metadata: Record<string, string>,
  transport: GrpcTransport,
  verifyTls: boolean,
  url: URL,
): Record<string, unknown> {
  const protocol = grpcProtocolForTransport(transport);
  const web = protocol !== 'grpc';
  const contentType = web
    ? protocol === 'grpc-web-text'
      ? 'application/grpc-web-text+proto'
      : 'application/grpc-web+proto'
    : 'application/grpc+proto';
  const headers: { name: string; value: string }[] = [
    { name: 'content-type', value: contentType },
  ];
  if (!web) headers.push({ name: 'te', value: 'trailers' });
  headers.push(
    { name: 'grpc-encoding', value: compression },
    { name: 'grpc-accept-encoding', value: GRPC_ACCEPTED_ENCODINGS },
    { name: 'grpc-timeout', value: formatGrpcTimeout(timeoutMs) },
  );
  if (web) {
    headers.push(
      { name: 'x-grpc-web', value: '1' },
      { name: 'x-user-agent', value: 'grpc-web/htk' },
    );
  }
  for (const [key, value] of Object.entries(metadata)) {
    if (key.trim()) headers.push({ name: key.trim(), value: value.trim() });
  }
  return {
    headers,
    settings: {
      timeout_ms: timeoutMs,
      follow_redirects: false,
      max_redirects: 0,
      http_version: grpcHttpVersion(url, transport),
      verify_tls: verifyTls,
      cookies: true,
      grpc_protocol: protocol,
    },
  };
}

function validateGrpcUrl(url: string, transport: GrpcTransport): URL {
  const parsed = parseGrpcUrl(url);
  if (transport === 'h2c') {
    if (parsed.protocol !== 'http:') {
      throw new Error('h2c requires an http:// URL (prior-knowledge plaintext HTTP/2).');
    }
    return parsed;
  }
  if (transport === 'grpc-web' || transport === 'grpc-web-text') return parsed;
  if (transport === 'h3' && parsed.protocol !== 'https:') {
    throw new Error('HTTP/3 requires an https:// URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(
      'Native gRPC requires an https:// URL; use h2c for plaintext prior-knowledge HTTP/2 or grpc-web for HTTP/1.1.',
    );
  }
  return parsed;
}

export async function buildGrpcStreamDocument(input: {
  schema: ProtoSchema;
  messageName: string;
  url: string;
  messageJson: string;
  metadata?: Record<string, string>;
  timeoutMs?: number;
  compression?: GrpcCompression;
  transport?: GrpcTransport;
  verifyTls?: boolean;
}): Promise<string> {
  const transport = input.transport ?? 'auto';
  const parsedUrl = validateGrpcUrl(input.url, transport);
  let value: unknown;
  try {
    value = JSON.parse(input.messageJson);
  } catch (error) {
    throw new Error(
      `Message JSON is invalid: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const compression = input.compression ?? 'identity';
  const timeoutMs = input.timeoutMs ?? 60000;
  const encoded = encodeMessage(input.schema, input.messageName, value);
  const payload = await compressGrpcMessage(compression, encoded);
  const frame = new GrpcFrameCodec().encode(payload, compression !== 'identity');
  const base = grpcBaseHeaders(
    compression,
    timeoutMs,
    input.metadata ?? {},
    transport,
    input.verifyTls ?? true,
    parsedUrl,
  );
  return JSON.stringify({
    method: 'POST',
    url: input.url.trim(),
    headers: base.headers,
    body: { mode: 'base64', text: '', base64: bytesToBase64(frame) },
    settings: base.settings,
  });
}

export function buildGrpcBidiOpenDocument(input: {
  url: string;
  metadata?: Record<string, string>;
  timeoutMs?: number;
  compression?: GrpcCompression;
  transport?: GrpcTransport;
  verifyTls?: boolean;
}): string {
  const transport = input.transport ?? 'auto';
  if (isGrpcWebTransport(transport)) {
    throw new Error(
      'gRPC-Web supports unary and server-streaming calls only; choose native gRPC or h2c for client/bidirectional streaming.',
    );
  }
  const parsedUrl = validateGrpcUrl(input.url, transport);
  const compression = input.compression ?? 'identity';
  const timeoutMs = input.timeoutMs ?? 60000;
  const base = grpcBaseHeaders(
    compression,
    timeoutMs,
    input.metadata ?? {},
    transport,
    input.verifyTls ?? true,
    parsedUrl,
  );
  return JSON.stringify({
    method: 'POST',
    url: input.url.trim(),
    headers: base.headers,
    body: { mode: 'base64', text: '', base64: '' },
    settings: base.settings,
  });
}

export async function encodeGrpcClientFrame(input: {
  schema: ProtoSchema;
  messageName: string;
  messageJson: string;
  compression?: GrpcCompression;
}): Promise<{ bytes: Uint8Array; frame: Uint8Array; value: unknown }> {
  let value: unknown;
  try {
    value = JSON.parse(input.messageJson);
  } catch (error) {
    throw new Error(
      `Message JSON is invalid: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const compression = input.compression ?? 'identity';
  const bytes = encodeMessage(input.schema, input.messageName, value);
  const payload = await compressGrpcMessage(compression, bytes);
  const frame = new GrpcFrameCodec().encode(payload, compression !== 'identity');
  return { bytes, frame, value };
}

export function encodeGrpcOpenMessage(document: string): string {
  return utf8ToBase64(document);
}
