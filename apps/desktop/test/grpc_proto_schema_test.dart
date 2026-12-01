import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/grpc/proto_schema.dart';

const _source = r'''
syntax = "proto3";

package demo.v1;

// A representative mixed schema.
message Person {
  string name = 1;
  int32 age = 2;
  repeated string email = 3;
  Status status = 4;
  Address address = 5;
  map<string, int32> scores = 6;
  repeated int32 lucky = 7;
  bool active = 8;

  message Address {
    string street = 1;
    string city = 2;
  }
}

enum Status {
  STATUS_UNKNOWN = 0;
  STATUS_ACTIVE = 1;
  STATUS_BLOCKED = 2;
}

message Empty {}
''';

void _varint(int value, BytesBuilder out) {
  var current = value;
  while (current >= 0x80) {
    out.addByte((current & 0x7f) | 0x80);
    current >>= 7;
  }
  out.addByte(current);
}

void _tag(int field, int wire, BytesBuilder out) =>
    _varint((field << 3) | wire, out);

void _scalar(int field, int value, BytesBuilder out) {
  _tag(field, 0, out);
  _varint(value, out);
}

void _string(int field, String value, BytesBuilder out) {
  final bytes = utf8.encode(value);
  _tag(field, 2, out);
  _varint(bytes.length, out);
  out.add(bytes);
}

void _bytes(int field, List<int> value, BytesBuilder out) {
  _tag(field, 2, out);
  _varint(value.length, out);
  out.add(value);
}

Uint8List _personBytes() {
  final out = BytesBuilder();
  _string(1, 'Ada', out);
  _scalar(2, 36, out);
  _string(3, 'ada@example.com', out);
  _string(3, 'ada@work.example', out);
  _scalar(4, 1, out);
  final address = BytesBuilder();
  _string(1, 'Main St', address);
  _string(2, 'London', address);
  _bytes(5, address.takeBytes(), out);
  final score = BytesBuilder();
  _string(1, 'math', score);
  _scalar(2, 99, score);
  _bytes(6, score.takeBytes(), out);
  final packed = BytesBuilder();
  _varint(7, packed);
  _varint(11, packed);
  _varint(13, packed);
  _bytes(7, packed.takeBytes(), out);
  _scalar(8, 1, out);
  return out.takeBytes();
}

void main() {
  group('ProtoSchema.parse', () {
    test(
      'parses package, nested messages, enums, maps and repeated fields',
      () {
        final schema = ProtoSchema.parse(_source);
        expect(schema.package, 'demo.v1');
        expect(schema.messages.keys, contains('demo.v1.Person'));
        expect(schema.messages.keys, contains('demo.v1.Person.Address'));
        expect(schema.messages.keys, contains('demo.v1.Empty'));

        final person = schema.message('demo.v1.Person')!;
        expect(person.fieldsByNumber[1]!.name, 'name');
        expect(person.fieldsByNumber[3]!.repeated, isTrue);
        expect(person.fieldsByNumber[4]!.type, 'Status');
        expect(person.fieldsByNumber[5]!.type, 'Address');
        expect(person.fieldsByNumber[6]!.type, 'map');
        expect(person.fieldsByNumber[6]!.mapKey, 'string');
        expect(person.fieldsByNumber[6]!.mapValue, 'int32');
        expect(person.fieldsByNumber[8]!.type, 'bool');

        final status = schema.resolveEnum('Status', from: 'demo.v1.Person')!;
        expect(status.values['STATUS_ACTIVE'], 1);
      },
    );

    test('resolves unqualified nested types from the enclosing scope', () {
      final schema = ProtoSchema.parse(_source);
      final address = schema.resolveMessage('Address', from: 'demo.v1.Person');
      expect(address, isNotNull);
      expect(address!.fullName, 'demo.v1.Person.Address');
    });

    test('skips services, options and comments', () {
      final schema = ProtoSchema.parse('''
        syntax = "proto3";
        option java_package = "x";
        message Ping { option deprecated = true; string id = 1; }
        service Echo {
          rpc Unary (Ping) returns (Ping);
        }
      ''');
      expect(schema.message('Ping')!.fieldsByNumber[1]!.name, 'id');
    });

    test('rejects empty and message-less sources', () {
      expect(
        () => ProtoSchema.parse('   '),
        throwsA(isA<ProtoSchemaException>()),
      );
      expect(
        () => ProtoSchema.parse('syntax = "proto3";'),
        throwsA(isA<ProtoSchemaException>()),
      );
    });
  });

  group('ProtoSchema.decodeToString', () {
    test('decodes scalars, enums, nested messages, maps and packed fields', () {
      final schema = ProtoSchema.parse(_source);
      final text = schema.decodeToString(_personBytes(), 'demo.v1.Person');

      expect(text, contains('name: "Ada"'));
      expect(text, contains('age: 36'));
      expect(text, contains('email[]: "ada@example.com"'));
      expect(text, contains('email[]: "ada@work.example"'));
      expect(text, contains('status: STATUS_ACTIVE'));
      expect(text, contains('address:'));
      expect(text, contains('street: "Main St"'));
      expect(text, contains('city: "London"'));
      expect(text, contains('scores{"math"}: 99'));
      expect(text, contains('lucky[0]: 7'));
      expect(text, contains('lucky[1]: 11'));
      expect(text, contains('lucky[2]: 13'));
      expect(text, contains('active: true'));
    });

    test('keeps unknown fields visible', () {
      final schema = ProtoSchema.parse(_source);
      final out = BytesBuilder();
      _scalar(99, 5, out);
      final text = schema.decodeToString(out.takeBytes(), 'Empty');
      expect(text, contains('unknown 99'));
    });

    test('decodes sint32 zigzag values', () {
      final schema = ProtoSchema.parse('''
        message Delta {
          sint32 value = 1;
        }
      ''');
      final out = BytesBuilder();
      _scalar(1, 3, out); // zigzag(-2) = 3
      final text = schema.decodeToString(out.takeBytes(), 'Delta');
      expect(text, contains('value: -2'));
    });

    test('decodes imported well-known types without their files', () {
      final schema = ProtoSchema.parse('''
        syntax = "proto3";
        import "google/protobuf/timestamp.proto";
        message Event {
          string name = 1;
          google.protobuf.Timestamp at = 2;
        }
      ''');
      final at = BytesBuilder();
      _scalar(1, 1700000000, at);
      _scalar(2, 500, at);
      final out = BytesBuilder();
      _string(1, 'launch', out);
      _bytes(2, at.takeBytes(), out);

      final text = schema.decodeToString(out.takeBytes(), 'Event');
      expect(text, contains('name: "launch"'));
      expect(text, contains('at:'));
      expect(text, contains('seconds: 1700000000'));
      expect(text, contains('nanos: 500'));
    });

    test('rejects unknown root messages', () {
      final schema = ProtoSchema.parse(_source);
      expect(
        () => schema.decodeToString(Uint8List(0), 'Missing'),
        throwsA(isA<ProtoSchemaException>()),
      );
    });
  });
}
