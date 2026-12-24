/**
 * Compact .proto parser and schema-aware protobuf wire decoder.
 * Ported from the Flutter proto_schema.dart core (paste/import flow; live
 * reflection is intentionally out of scope for the React build).
 */

export class ProtoSchemaError extends Error {}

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
  fieldsByNumber: Map<number, ProtoField>;
}

export interface ProtoEnum {
  fullName: string;
  name: string;
  values: Map<string, number>;
}

export interface ProtoSchema {
  package: string;
  messages: Map<string, ProtoMessage>;
  enums: Map<string, ProtoEnum>;
  userMessages: ProtoMessage[];
}

function tokenizeProto(source: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < source.length) {
    const char = source[i];
    if (/\s/.test(char)) {
      i += 1;
      continue;
    }
    if (source.startsWith('//', i)) {
      const end = source.indexOf('\n', i);
      i = end < 0 ? source.length : end + 1;
      continue;
    }
    if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2);
      i = end < 0 ? source.length : end + 2;
      continue;
    }
    if (char === '"' || char === "'") {
      const quote = char;
      const start = i;
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      tokens.push(source.slice(start, i));
      continue;
    }
    if (/[A-Za-z_]/.test(char) || (char === '.' && i + 1 < source.length && /[A-Za-z_]/.test(source[i + 1]))) {
      const start = i;
      i += 1;
      while (i < source.length && /[A-Za-z0-9_.]/.test(source[i])) i += 1;
      tokens.push(source.slice(start, i));
      continue;
    }
    if (/[0-9]/.test(char)) {
      const start = i;
      i += 1;
      while (i < source.length && /[0-9a-fA-FxX]/.test(source[i])) i += 1;
      tokens.push(source.slice(start, i));
      continue;
    }
    if ('{}[]<>;=(),'.includes(char)) {
      tokens.push(char);
      i += 1;
      continue;
    }
    i += 1;
  }
  return tokens;
}

class ProtoParser {
  private index = 0;
  package = '';
  messages = new Map<string, ProtoMessage>();
  enums = new Map<string, ProtoEnum>();

  constructor(private readonly tokens: string[]) {}

  private peek(): string {
    return this.index < this.tokens.length ? this.tokens[this.index] : '';
  }

  private next(): string {
    return this.index < this.tokens.length ? this.tokens[this.index++] : '';
  }

  private expect(token: string): void {
    if (this.peek() === token) this.next();
  }

  private skipUntil(stop: string): void {
    while (this.index < this.tokens.length) {
      const token = this.next();
      if (token === stop) return;
      if (token === '{') {
        let depth = 1;
        while (this.index < this.tokens.length && depth > 0) {
          const next = this.next();
          if (next === '{') depth += 1;
          if (next === '}') depth -= 1;
        }
        if (stop === ';') return;
      }
    }
  }

  private skipBlock(): void {
    this.skipUntil('{');
    let depth = 0;
    while (this.index < this.tokens.length) {
      const token = this.next();
      if (token === '{') depth += 1;
      if (token === '}') {
        depth -= 1;
        if (depth <= 0) return;
      }
    }
  }

  parse(): void {
    while (this.index < this.tokens.length) {
      const token = this.peek();
      if (token === 'package') {
        this.next();
        this.package = this.next();
        this.skipUntil(';');
      } else if (token === 'message') {
        this.next();
        this.parseMessage(this.package, '');
      } else if (token === 'enum') {
        this.next();
        this.parseEnum(this.package);
      } else if (token === 'service' || token === 'extend') {
        this.skipBlock();
      } else {
        this.next();
      }
    }
    if (this.messages.size === 0) throw new ProtoSchemaError('No messages found in the .proto file.');
  }

  private parseMessage(scope: string, parent: string): void {
    const name = this.next();
    if (!name) return;
    const full = scope ? `${scope}.${name}` : name;
    const message: ProtoMessage = { fullName: full, name, parent, fieldsByNumber: new Map() };
    this.messages.set(full, message);
    this.expect('{');
    while (this.index < this.tokens.length && this.peek() !== '}') {
      const token = this.peek();
      if (token === 'message') {
        this.next();
        this.parseMessage(full, full);
      } else if (token === 'enum') {
        this.next();
        this.parseEnum(full);
      } else if (token === 'oneof') {
        this.next();
        this.skipUntil('{');
        this.parseFields(message, full);
      } else if (['reserved', 'option', 'extensions', 'extend'].includes(token)) {
        this.skipUntil(';');
      } else if (token === ';') {
        this.next();
      } else {
        this.parseField(message, full);
      }
    }
    this.expect('}');
  }

  private parseFields(message: ProtoMessage, scope: string): void {
    while (this.index < this.tokens.length && this.peek() !== '}') {
      const token = this.peek();
      if (token === ';' || token === 'option' || token === 'reserved') {
        this.skipUntil(';');
        continue;
      }
      if (token === 'oneof') {
        this.next();
        this.skipUntil('{');
        this.parseFields(message, scope);
        continue;
      }
      this.parseField(message, scope);
    }
    this.expect('}');
  }

  private parseField(message: ProtoMessage, _scope: string): void {
    let repeated = false;
    let optional = false;
    let token = this.next();
    if (token === 'repeated') {
      repeated = true;
      token = this.next();
    } else if (token === 'optional' || token === 'required') {
      optional = true;
      token = this.next();
    }
    if (token === 'map') {
      this.expect('<');
      const key = this.next();
      this.expect(',');
      const value = this.next();
      this.expect('>');
      const name = this.next();
      this.expect('=');
      const number = Number.parseInt(this.next(), 10) || 0;
      this.skipUntil(';');
      if (number > 0 && name) {
        message.fieldsByNumber.set(number, {
          name,
          number,
          type: 'map',
          repeated: true,
          optional: false,
          mapKey: key,
          mapValue: value,
        });
      }
      return;
    }
    const type = token;
    const name = this.next();
    this.expect('=');
    const number = Number.parseInt(this.next(), 10) || 0;
    this.skipUntil(';');
    if (number > 0 && name) {
      message.fieldsByNumber.set(number, {
        name,
        number,
        type,
        repeated,
        optional,
        mapKey: '',
        mapValue: '',
      });
    }
  }

  private parseEnum(scope: string): void {
    const name = this.next();
    if (!name) return;
    const full = scope ? `${scope}.${name}` : name;
    const value: ProtoEnum = { fullName: full, name, values: new Map() };
    this.enums.set(full, value);
    this.expect('{');
    while (this.index < this.tokens.length && this.peek() !== '}') {
      if (this.peek() === 'option' || this.peek() === 'reserved') {
        this.skipUntil(';');
        continue;
      }
      const key = this.next();
      if (this.peek() === '=') {
        this.next();
        const number = Number.parseInt(this.next(), 10);
        if (Number.isFinite(number)) value.values.set(key, number);
      }
      this.skipUntil(';');
    }
    this.expect('}');
  }
}

function addWellKnown(schema: ProtoSchema): void {
  const addMessage = (fullName: string, fields: [string, number, string, boolean?][]): void => {
    const name = fullName.split('.').pop() ?? fullName;
    const message: ProtoMessage = { fullName, name, parent: 'google.protobuf', fieldsByNumber: new Map() };
    for (const [fieldName, number, type, repeated] of fields) {
      message.fieldsByNumber.set(number, {
        name: fieldName,
        number,
        type,
        repeated: repeated ?? false,
        optional: false,
        mapKey: '',
        mapValue: '',
      });
    }
    schema.messages.set(fullName, message);
  };
  const wkt = 'google.protobuf';
  addMessage(`${wkt}.Timestamp`, [['seconds', 1, 'int64'], ['nanos', 2, 'int32']]);
  addMessage(`${wkt}.Duration`, [['seconds', 1, 'int64'], ['nanos', 2, 'int32']]);
  addMessage(`${wkt}.Any`, [['type_url', 1, 'string'], ['value', 2, 'bytes']]);
  addMessage(`${wkt}.Empty`, []);
  addMessage(`${wkt}.FieldMask`, [['paths', 1, 'string', true]]);
  addMessage(`${wkt}.StringValue`, [['value', 1, 'string']]);
  addMessage(`${wkt}.Int64Value`, [['value', 1, 'int64']]);
  addMessage(`${wkt}.UInt64Value`, [['value', 1, 'uint64']]);
  addMessage(`${wkt}.BoolValue`, [['value', 1, 'bool']]);
  const nullEnum: ProtoEnum = {
    fullName: `${wkt}.NullValue`,
    name: 'NullValue',
    values: new Map([['NULL_VALUE', 0]]),
  };
  schema.enums.set(nullEnum.fullName, nullEnum);
}

export function parseProtoSchema(source: string): ProtoSchema {
  const tokens = tokenizeProto(source);
  if (tokens.length === 0) throw new ProtoSchemaError('The .proto file is empty.');
  const parser = new ProtoParser(tokens);
  parser.parse();
  const schema: ProtoSchema = {
    package: parser.package,
    messages: parser.messages,
    enums: parser.enums,
    userMessages: Array.from(parser.messages.values()),
  };
  addWellKnown(schema);
  return schema;
}

export function findProtoMessage(schema: ProtoSchema, name: string): ProtoMessage | null {
  const clean = name.startsWith('.') ? name.slice(1) : name;
  const direct =
    schema.messages.get(clean) ??
    (schema.package ? schema.messages.get(`${schema.package}.${clean}`) : undefined);
  if (direct) return direct;
  for (const message of schema.messages.values()) {
    if (message.name === clean) return message;
  }
  return null;
}

export function resolveProtoMessage(schema: ProtoSchema, type: string, from?: string): ProtoMessage | null {
  const clean = type.startsWith('.') ? type.slice(1) : type;
  const direct =
    schema.messages.get(clean) ??
    (schema.package ? schema.messages.get(`${schema.package}.${clean}`) : undefined);
  if (direct) return direct;
  if (from) {
    let scope = from;
    while (scope.includes('.')) {
      scope = scope.slice(0, scope.lastIndexOf('.'));
      const candidate = schema.messages.get(`${scope}.${clean}`);
      if (candidate) return candidate;
    }
  }
  for (const message of schema.messages.values()) {
    if (message.name === clean) return message;
  }
  return null;
}

export function resolveProtoEnum(schema: ProtoSchema, type: string, from?: string): ProtoEnum | null {
  const clean = type.startsWith('.') ? type.slice(1) : type;
  const direct =
    schema.enums.get(clean) ??
    (schema.package ? schema.enums.get(`${schema.package}.${clean}`) : undefined);
  if (direct) return direct;
  if (from) {
    let scope = from;
    while (scope.includes('.')) {
      scope = scope.slice(0, scope.lastIndexOf('.'));
      const candidate = schema.enums.get(`${scope}.${clean}`);
      if (candidate) return candidate;
    }
  }
  for (const value of schema.enums.values()) {
    if (value.name === clean) return value;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Schema-aware wire decoding
// ---------------------------------------------------------------------------

class WireReader {
  offset = 0;

  constructor(private readonly bytes: Uint8Array) {}

  get done(): boolean {
    return this.offset >= this.bytes.length;
  }

  get remaining(): number {
    return this.bytes.length - this.offset;
  }

  readVarint(): bigint | null {
    let result = 0n;
    let shift = 0n;
    while (this.offset < this.bytes.length && shift < 64n) {
      const byte = this.bytes[this.offset++];
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
    }
    return null;
  }

  readBytes(length: number): Uint8Array | null {
    if (length < 0 || this.offset + length > this.bytes.length) return null;
    const value = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }
}

const PACKABLE_SCALARS = new Set([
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
  'enum',
]);

function wireForScalar(type: string): number {
  switch (type) {
    case 'fixed32':
    case 'sfixed32':
    case 'float':
      return 5;
    case 'fixed64':
    case 'sfixed64':
    case 'double':
      return 1;
    default:
      return 0;
  }
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes.subarray(0, 64))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join(' ');
}

function bytesPreview(bytes: Uint8Array): string {
  if (bytes.length === 0) return '""';
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  if (!text.includes('\uFFFD')) {
    let printable = true;
    for (const char of text) {
      const code = char.codePointAt(0) ?? 0;
      if (code < 0x20 && code !== 9 && code !== 10 && code !== 13) {
        printable = false;
        break;
      }
    }
    if (printable) return `"${text.replace(/"/g, '\\"')}"`;
  }
  return hex(bytes);
}

function enumName(enumType: ProtoEnum | null, raw: string): string | null {
  if (!enumType) return null;
  const number = Number.parseInt(raw, 10);
  if (!Number.isFinite(number)) return null;
  for (const [name, value] of enumType.values) {
    if (value === number) return name;
  }
  return null;
}

function formatVarint(type: string, value: bigint): string {
  switch (type) {
    case 'bool':
      return value === 0n ? 'false' : 'true';
    case 'sint32':
    case 'sint64':
      return ((value >> 1n) ^ -(value & 1n)).toString();
    case 'int32':
      return BigInt.asIntN(32, value).toString();
    case 'uint32':
      return BigInt.asUintN(32, value).toString();
    case 'int64':
    case 'sfixed64':
      return BigInt.asIntN(64, value).toString();
    case 'uint64':
    case 'fixed64':
      return BigInt.asUintN(64, value).toString();
    default:
      return value.toString();
  }
}

function formatFixed32(type: string, bytes: Uint8Array): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (type === 'float') return String(view.getFloat32(0, true));
  if (type === 'sfixed32') return String(view.getInt32(0, true));
  return String(view.getUint32(0, true));
}

function formatFixed64(type: string, bytes: Uint8Array): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (type === 'double') return String(view.getFloat64(0, true));
  if (type === 'sfixed64') return view.getBigInt64(0, true).toString();
  return view.getBigUint64(0, true).toString();
}

function readScalarText(type: string, reader: WireReader, wire: number): string | null {
  if (wire === 0) {
    const value = reader.readVarint();
    return value === null ? null : formatVarint(type, value);
  }
  if (wire === 1) {
    const bytes = reader.readBytes(8);
    return bytes ? formatFixed64(type, bytes) : null;
  }
  if (wire === 5) {
    const bytes = reader.readBytes(4);
    return bytes ? formatFixed32(type, bytes) : null;
  }
  if (wire === 2) {
    const lengthValue = reader.readVarint();
    if (lengthValue === null || lengthValue < 0n || lengthValue > BigInt(reader.remaining)) return null;
    const bytes = reader.readBytes(Number(lengthValue));
    if (!bytes) return null;
    if (type === 'bytes') return bytesPreview(bytes);
    const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    return `"${text.replace(/"/g, '\\"')}"`;
  }
  return null;
}

function readUnknown(reader: WireReader, wire: number): string | null {
  if (wire === 0) return reader.readVarint()?.toString() ?? null;
  if (wire === 1) {
    const bytes = reader.readBytes(8);
    return bytes ? hex(bytes) : null;
  }
  if (wire === 2) {
    const length = reader.readVarint();
    if (length === null || length < 0n || length > BigInt(reader.remaining)) return null;
    const bytes = reader.readBytes(Number(length));
    return bytes ? bytesPreview(bytes) : null;
  }
  if (wire === 5) {
    const bytes = reader.readBytes(4);
    return bytes ? hex(bytes) : null;
  }
  return null;
}

function decodeMessage(
  schema: ProtoSchema,
  message: ProtoMessage,
  bytes: Uint8Array,
  depth: number,
  indent: string,
  maxDepth: number,
  fieldCounter: { count: number },
  fieldLimit: number,
): string[] {
  const out: string[] = [];
  if (depth > maxDepth) {
    out.push(`${indent}… depth limit`);
    return out;
  }
  const reader = new WireReader(bytes);
  while (!reader.done) {
    if (fieldCounter.count >= fieldLimit) {
      out.push(`${indent}… field limit`);
      return out;
    }
    const key = reader.readVarint();
    if (key === null) break;
    const number = Number(key >> 3n);
    const wire = Number(key & 7n);
    const field = message.fieldsByNumber.get(number);
    if (!field) {
      const value = readUnknown(reader, wire);
      if (value === null) break;
      out.push(`${indent}[unknown ${number}] ${value}`);
      fieldCounter.count += 1;
      continue;
    }
    fieldCounter.count += 1;
    const isMessage = resolveProtoMessage(schema, field.type, message.fullName);
    const isEnum = resolveProtoEnum(schema, field.type, message.fullName);
    if (wire === 2 && field.type === 'map') {
      const length = reader.readVarint();
      if (length === null || length < 0n || length > BigInt(reader.remaining)) break;
      const entryBytes = reader.readBytes(Number(length));
      if (!entryBytes) break;
      const { key: mapKey, value: mapValue } = readMapEntry(
        schema,
        field,
        entryBytes,
        message.fullName,
        depth,
        maxDepth,
        fieldCounter,
        fieldLimit,
      );
      out.push(`${indent}${field.name}{${mapKey}}: ${mapValue}`);
      continue;
    }
    if (
      wire === 2 &&
      field.repeated &&
      (isEnum !== null || PACKABLE_SCALARS.has(field.type) || field.type === 'enum')
    ) {
      const length = reader.readVarint();
      if (length === null || length < 0n || length > BigInt(reader.remaining)) break;
      const chunk = reader.readBytes(Number(length));
      if (!chunk) break;
      const packed = new WireReader(chunk);
      const scalarWire = wireForScalar(field.type);
      let i = 0;
      while (!packed.done) {
        const raw = readScalarText(field.type, packed, scalarWire);
        if (raw === null) break;
        out.push(`${indent}${field.name}[${i}]: ${enumName(isEnum, raw) ?? raw}`);
        i += 1;
      }
      continue;
    }
    const value = readValue(
      schema,
      reader,
      wire,
      field,
      isMessage,
      isEnum,
      depth,
      indent,
      maxDepth,
      fieldCounter,
      fieldLimit,
    );
    if (value === null) break;
    out.push(field.repeated ? `${indent}${field.name}[]: ${value}` : `${indent}${field.name}: ${value}`);
  }
  return out;
}

function readValue(
  schema: ProtoSchema,
  reader: WireReader,
  wire: number,
  field: ProtoField,
  message: ProtoMessage | null,
  enumType: ProtoEnum | null,
  depth: number,
  indent: string,
  maxDepth: number,
  fieldCounter: { count: number },
  fieldLimit: number,
): string | null {
  if (wire === 2 && message) {
    const length = reader.readVarint();
    if (length === null || length < 0n || length > BigInt(reader.remaining)) return null;
    const nested = reader.readBytes(Number(length));
    if (!nested) return null;
    const lines = decodeMessage(
      schema,
      message,
      nested,
      depth + 1,
      `${indent}  `,
      maxDepth,
      fieldCounter,
      fieldLimit,
    );
    return `\n${lines.join('\n')}`;
  }
  if (wire === 2) {
    const length = reader.readVarint();
    if (length === null || length < 0n || length > BigInt(reader.remaining)) return null;
    const raw = reader.readBytes(Number(length));
    if (!raw) return null;
    if (field.type === 'string') {
      const text = new TextDecoder('utf-8', { fatal: false }).decode(raw);
      return `"${text.replace(/"/g, '\\"')}"`;
    }
    return bytesPreview(raw);
  }
  const raw = readScalarText(field.type, reader, wire);
  if (raw === null) return null;
  return enumName(enumType, raw) ?? raw;
}

function readMapEntry(
  schema: ProtoSchema,
  field: ProtoField,
  bytes: Uint8Array,
  scope: string,
  depth: number,
  maxDepth: number,
  fieldCounter: { count: number },
  fieldLimit: number,
): { key: string; value: string } {
  let key = '';
  let value = '';
  const reader = new WireReader(bytes);
  while (!reader.done) {
    const tag = reader.readVarint();
    if (tag === null) break;
    const number = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (number === 1) {
      const raw = readScalarText(field.mapKey, reader, wire);
      if (raw === null) break;
      key = enumName(resolveProtoEnum(schema, field.mapKey, scope), raw) ?? raw;
    } else if (number === 2) {
      if (wire === 2) {
        const message = resolveProtoMessage(schema, field.mapValue, scope);
        const enumType = resolveProtoEnum(schema, field.mapValue, scope);
        const formatted = readValue(
          schema,
          reader,
          wire,
          { ...field, name: 'value', number: 2, type: field.mapValue },
          message,
          enumType,
          depth + 1,
          '',
          maxDepth,
          fieldCounter,
          fieldLimit,
        );
        if (formatted === null) break;
        value = formatted.replace(/^\n/, '');
      } else {
        const raw = readScalarText(field.mapValue, reader, wire);
        if (raw === null) break;
        value = enumName(resolveProtoEnum(schema, field.mapValue, scope), raw) ?? raw;
      }
    } else {
      if (readUnknown(reader, wire) === null) break;
    }
  }
  return { key, value };
}

/** Decode bytes as a message into an indented transcript. */
export function decodeProtoToString(
  schema: ProtoSchema,
  messageName: string,
  bytes: Uint8Array,
  options: { maxDepth?: number; maxFields?: number } = {},
): string {
  const root = findProtoMessage(schema, messageName);
  if (!root) throw new ProtoSchemaError(`Unknown message "${messageName}".`);
  const fieldCounter = { count: 0 };
  const maxFields = options.maxFields ?? 1000;
  const lines = decodeMessage(
    schema,
    root,
    bytes,
    options.maxDepth ?? 24,
    '',
    options.maxDepth ?? 24,
    fieldCounter,
    maxFields,
  );
  return lines.join('\n');
}

/** Sorted message names with top-level messages first. */
export function protoMessageNames(schema: ProtoSchema): string[] {
  const prefix = schema.package ? `${schema.package}.` : '';
  const names = schema.userMessages.map((message) => message.fullName).sort();
  const top: string[] = [];
  const nested: string[] = [];
  for (const name of names) {
    const short = name.startsWith(prefix) ? name.slice(prefix.length) : name;
    if (short.includes('.')) nested.push(name);
    else top.push(name);
  }
  return [...top, ...nested];
}

/** Short display name without the package prefix. */
export function protoShortName(schema: ProtoSchema, fullName: string): string {
  const prefix = schema.package ? `${schema.package}.` : '';
  return fullName.startsWith(prefix) ? fullName.slice(prefix.length) : fullName;
}
