import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/grpc/proto_encode.dart';
import 'package:htk_desktop/src/grpc/proto_schema.dart';
import 'package:htk_desktop/src/grpc/proto_wire.dart';

const _source = r'''
syntax = "proto3";

package codec.test;

enum Color {
  COLOR_UNSPECIFIED = 0;
  RED = 1;
  GREEN = 2;
  BLUE = 3;
}

message Scalars {
  double d = 1;
  float f = 2;
  int32 i32 = 3;
  int64 i64 = 4;
  uint32 u32 = 5;
  uint64 u64 = 6;
  sint32 s32 = 7;
  sint64 s64 = 8;
  fixed32 fx32 = 9;
  fixed64 fx64 = 10;
  sfixed32 sfx32 = 11;
  sfixed64 sfx64 = 12;
  bool flag = 13;
  string text = 14;
  bytes blob = 15;
}

message Nested {
  string label = 1;
}

message Item {
  string id = 1;
  int32 qty = 2;
}

message Zigzag {
  sint32 a = 1;
  sint64 b = 2;
}

message Fixed {
  fixed32 a = 1;
  fixed64 b = 2;
  sfixed32 c = 3;
  sfixed64 d = 4;
  float e = 5;
  double f = 6;
}

message Everything {
  string name = 1;
  int32 age = 2;
  repeated string tags = 3;
  Color color = 4;
  Nested nested = 5;
  map<string, int32> scores = 6;
  repeated int32 lucky = 7;
  bool active = 8;
  repeated Item items = 9;
  map<int32, Nested> by_id = 10;
  bytes payload = 11;
  optional string nickname = 12;
  oneof contact {
    string email = 13;
    int32 phone = 14;
  }
  repeated Color colors = 15;
}
''';

const _wktSource = r'''
syntax = "proto3";

package wkt.test;

import "google/protobuf/timestamp.proto";
import "google/protobuf/duration.proto";
import "google/protobuf/wrappers.proto";
import "google/protobuf/struct.proto";
import "google/protobuf/any.proto";
import "google/protobuf/empty.proto";
import "google/protobuf/field_mask.proto";

message Nested {
  string label = 1;
}

message Event {
  string name = 1;
  google.protobuf.Timestamp at = 2;
  google.protobuf.Duration took = 3;
  google.protobuf.Int32Value count = 4;
  google.protobuf.Struct meta = 5;
  google.protobuf.Any extra = 6;
  google.protobuf.FieldMask mask = 7;
  google.protobuf.Empty nothing = 8;
}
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

void main() {
  final schema = ProtoSchema.parse(_source);

  group('encodeMessage scalars', () {
    test('encodes and decodes every scalar type', () {
      final blob = base64.encode([0, 1, 2, 255]);
      final bytes = encodeMessage(schema, 'Scalars', {
        'd': 1.5,
        'f': -2.25,
        'i32': -123,
        'i64': -9000000000,
        'u32': 4294967295,
        'u64': 9007199254740993,
        's32': -2,
        's64': -3,
        'fx32': 0x01020304,
        'fx64': 0x0102030405060708,
        'sfx32': -2,
        'sfx64': -3,
        'flag': true,
        'text': 'héllo',
        'blob': blob,
      });

      final decoded = decodeMessage(schema, 'Scalars', bytes) as Map;
      expect(decoded['d'], 1.5);
      expect(decoded['f'], -2.25);
      expect(decoded['i32'], -123);
      expect(decoded['i64'], -9000000000);
      expect(decoded['u32'], 4294967295);
      expect(decoded['u64'], 9007199254740993);
      expect(decoded['s32'], -2);
      expect(decoded['s64'], -3);
      expect(decoded['fx32'], 0x01020304);
      expect(decoded['fx64'], 0x0102030405060708);
      expect(decoded['sfx32'], -2);
      expect(decoded['sfx64'], -3);
      expect(decoded['flag'], isTrue);
      expect(decoded['text'], 'héllo');
      expect(decoded['blob'], blob);
    });

    test('emits the expected wire bytes for sign and fixed encodings', () {
      expect(encodeMessage(schema, 'Zigzag', {'a': -2, 'b': -3}), [
        0x08,
        0x03,
        0x10,
        0x05,
      ]);

      expect(
        encodeMessage(schema, 'Fixed', {
          'a': 0x01020304,
          'b': 0x0102030405060708,
          'c': -2,
          'd': -3,
          'e': 1.5,
          'f': 1.5,
        }),
        [
          0x0d, 0x04, 0x03, 0x02, 0x01, //
          0x11, 0x08, 0x07, 0x06, 0x05, 0x04, 0x03, 0x02, 0x01,
          0x1d, 0xfe, 0xff, 0xff, 0xff,
          0x21, 0xfd, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
          0x2d, 0x00, 0x00, 0xc0, 0x3f,
          0x31, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xf8, 0x3f,
        ],
      );
    });

    test('sign-extends negative int32 values to ten-byte varints', () {
      final bytes = encodeMessage(schema, 'Scalars', {'i32': -1});
      expect(bytes, hasLength(11));
      expect(bytes[0], 0x18);
      expect(bytes.sublist(1, 10), List<int>.filled(9, 0xff));
      expect(bytes.last, 0x01);
    });

    test('accepts integer doubles and special floating point values', () {
      final decoded = decodeMessage(
        schema,
        'Scalars',
        encodeMessage(schema, 'Scalars', {
          'i32': 2.0,
          'd': 'Infinity',
          'f': 'NaN',
        }),
      ) as Map;
      expect(decoded['i32'], 2);
      expect(decoded['d'], double.infinity);
      expect(decoded['f']!.toString(), 'NaN');
    });
  });

  group('enums', () {
    test('accepts enum names and numbers', () {
      expect(encodeMessage(schema, 'Everything', {'color': 'GREEN'}), [
        0x20,
        0x02,
      ]);
      expect(encodeMessage(schema, 'Everything', {'color': 3}), [0x20, 0x03]);
    });

    test('decodes known names and keeps unknown numeric values', () {
      final known = decodeMessage(
        schema,
        'Everything',
        Uint8List.fromList([0x20, 0x02]),
      ) as Map;
      expect(known['color'], 'GREEN');

      final unknown = decodeMessage(
        schema,
        'Everything',
        Uint8List.fromList([0x20, 0x07]),
      ) as Map;
      expect(unknown['color'], 7);
    });

    test('rejects unknown enum names with a helpful message', () {
      expect(
        () => encodeMessage(schema, 'Everything', {'color': 'MAGENTA'}),
        throwsA(
          isA<ProtoEncodeException>().having(
            (error) => error.message,
            'message',
            allOf(contains('MAGENTA'), contains('GREEN')),
          ),
        ),
      );
    });

    test('packs repeated enums into one length-delimited field', () {
      final bytes = encodeMessage(schema, 'Everything', {
        'colors': ['RED', 'BLUE', 'GREEN'],
      });
      final message = ProtoWireMessage.parse(bytes);
      final colors = message.named(15).toList();
      expect(colors, hasLength(1));
      expect(colors.single.wireType, 2);
      expect(colors.single.bytes, [1, 3, 2]);

      final decoded = decodeMessage(schema, 'Everything', bytes) as Map;
      expect(decoded['colors'], ['RED', 'BLUE', 'GREEN']);
    });
  });

  group('nested, repeated and map fields', () {
    test('encodes and decodes a representative message', () {
      final bytes = encodeMessage(schema, 'Everything', {
        'name': 'Ada',
        'age': 36,
        'tags': ['a', 'b'],
        'color': 'BLUE',
        'nested': {'label': 'N'},
        'scores': {'math': 99, 'art': 1},
        'lucky': [7, 11, 13],
        'active': true,
        'items': [
          {'id': 'x', 'qty': 2},
          {'id': 'y', 'qty': 3},
        ],
        'by_id': {
          '1': {'label': 'one'},
          '2': {'label': 'two'},
        },
        'payload': base64.encode([255, 0, 1]),
        'nickname': 'addie',
        'email': 'a@example.com',
      });

      final decoded = decodeMessage(schema, 'Everything', bytes) as Map;
      expect(decoded['name'], 'Ada');
      expect(decoded['age'], 36);
      expect(decoded['tags'], ['a', 'b']);
      expect(decoded['color'], 'BLUE');
      expect(decoded['nested'], {'label': 'N'});
      expect(decoded['scores'], {'math': 99, 'art': 1});
      expect(decoded['lucky'], [7, 11, 13]);
      expect(decoded['active'], isTrue);
      expect(decoded['items'], [
        {'id': 'x', 'qty': 2},
        {'id': 'y', 'qty': 3},
      ]);
      expect(decoded['by_id'], {
        '1': {'label': 'one'},
        '2': {'label': 'two'},
      });
      expect(decoded['payload'], base64.encode([255, 0, 1]));
      expect(decoded['nickname'], 'addie');
      expect(decoded['email'], 'a@example.com');
      expect(decoded.containsKey('phone'), isFalse);
    });

    test('packs repeated numeric scalars and keeps strings unpacked', () {
      final bytes = encodeMessage(schema, 'Everything', {
        'tags': ['a', 'b'],
        'lucky': [1, 2, 300],
      });
      final message = ProtoWireMessage.parse(bytes);
      expect(message.named(3), hasLength(2));
      final lucky = message.named(7).toList();
      expect(lucky, hasLength(1));
      expect(lucky.single.wireType, 2);
      expect(lucky.single.bytes, isNotNull);

      final decoded = decodeMessage(schema, 'Everything', bytes) as Map;
      expect(decoded['tags'], ['a', 'b']);
      expect(decoded['lucky'], [1, 2, 300]);
    });

    test('accepts lowerCamelCase field names', () {
      final bytes = encodeMessage(schema, 'Everything', {
        'byId': {
          '1': {'label': 'one'},
        },
      });
      final decoded = decodeMessage(schema, 'Everything', bytes) as Map;
      expect(decoded['by_id'], {
        '1': {'label': 'one'},
      });
    });

    test('omits null and empty optional fields', () {
      final empty = encodeMessage(schema, 'Everything', {
        'name': null,
        'tags': <String>[],
      });
      expect(empty, isEmpty);

      final withNull = encodeMessage(schema, 'Everything', {
        'name': 'x',
        'nickname': null,
      });
      final decoded = decodeMessage(schema, 'Everything', withNull) as Map;
      expect(decoded['name'], 'x');
      expect(decoded.containsKey('nickname'), isFalse);
    });
  });

  group('invalid input', () {
    test('rejects unknown fields and unknown root messages', () {
      expect(
        () => encodeMessage(schema, 'Everything', {'missing': 1}),
        throwsA(
          isA<ProtoEncodeException>().having(
            (error) => error.message,
            'message',
            allOf(contains('Unknown field'), contains('missing')),
          ),
        ),
      );
      expect(
        () => encodeMessage(schema, 'NotAMessage', <String, Object?>{}),
        throwsA(
          isA<ProtoEncodeException>().having(
            (error) => error.message,
            'message',
            contains('Unknown message'),
          ),
        ),
      );
    });

    test('rejects wrong shapes with field-specific messages', () {
      expect(
        () => encodeMessage(schema, 'Everything', {'age': 'old'}),
        throwsA(
          isA<ProtoEncodeException>().having(
            (error) => error.message,
            'message',
            allOf(contains('age'), contains('int32')),
          ),
        ),
      );
      expect(
        () => encodeMessage(schema, 'Everything', {'tags': 'a'}),
        throwsA(
          isA<ProtoEncodeException>().having(
            (error) => error.message,
            'message',
            allOf(contains('tags'), contains('list')),
          ),
        ),
      );
      expect(
        () => encodeMessage(schema, 'Everything', {'scores': <int>[]}),
        throwsA(
          isA<ProtoEncodeException>().having(
            (error) => error.message,
            'message',
            allOf(contains('scores'), contains('object')),
          ),
        ),
      );
      expect(
        () => encodeMessage(schema, 'Everything', {'nested': 5}),
        throwsA(
          isA<ProtoEncodeException>().having(
            (error) => error.message,
            'message',
            allOf(contains('nested'), contains('object')),
          ),
        ),
      );
      expect(
        () => encodeMessage(schema, 'Everything', {'active': 'yes'}),
        throwsA(
          isA<ProtoEncodeException>().having(
            (error) => error.message,
            'message',
            contains('bool'),
          ),
        ),
      );
    });

    test('rejects out-of-range numbers and invalid bytes', () {
      expect(
        () => encodeMessage(schema, 'Everything', {'age': 0x80000000}),
        throwsA(
          isA<ProtoEncodeException>().having(
            (error) => error.message,
            'message',
            contains('range'),
          ),
        ),
      );
      expect(
        () => encodeMessage(schema, 'Scalars', {'u32': -1}),
        throwsA(isA<ProtoEncodeException>()),
      );
      expect(
        () => encodeMessage(schema, 'Scalars', {
          'blob': [300],
        }),
        throwsA(
          isA<ProtoEncodeException>().having(
            (error) => error.message,
            'message',
            contains('0..255'),
          ),
        ),
      );
      expect(
        () => encodeMessage(schema, 'Scalars', {'blob': 'a'}),
        throwsA(
          isA<ProtoEncodeException>().having(
            (error) => error.message,
            'message',
            contains('base64'),
          ),
        ),
      );
    });

    test('rejects null map values and bad map keys', () {
      expect(
        () => encodeMessage(schema, 'Everything', {
          'scores': {'x': null},
        }),
        throwsA(
          isA<ProtoEncodeException>().having(
            (error) => error.message,
            'message',
            contains('null value'),
          ),
        ),
      );
      expect(
        () => encodeMessage(schema, 'Everything', {
          'by_id': {
            'not-a-number': {'label': 'x'},
          },
        }),
        throwsA(
          isA<ProtoEncodeException>().having(
            (error) => error.message,
            'message',
            allOf(contains('by_id'), contains('keys')),
          ),
        ),
      );
    });
  });

  group('decodeMessage', () {
    test('skips unknown fields and accepts unpacked repeated scalars', () {
      final out = BytesBuilder();
      _scalar(99, 5, out);
      _string(1, 'kept', out);
      _scalar(7, 7, out);
      _scalar(7, 11, out);

      final decoded =
          decodeMessage(schema, 'Everything', out.takeBytes()) as Map;
      expect(decoded['name'], 'kept');
      expect(decoded['lucky'], [7, 11]);
      expect(decoded.containsKey('unknown'), isFalse);
    });

    test('reports malformed wire data', () {
      expect(
        () => decodeMessage(schema, 'Everything', Uint8List.fromList([0x18])),
        throwsA(isA<ProtoDecodeException>()),
      );
      expect(
        () => decodeMessage(schema, 'Everything', Uint8List.fromList([0x1b])),
        throwsA(
          isA<ProtoDecodeException>().having(
            (error) => error.message,
            'message',
            contains('wire type'),
          ),
        ),
      );
      expect(
        () => decodeMessage(schema, 'Missing', Uint8List(0)),
        throwsA(
          isA<ProtoDecodeException>().having(
            (error) => error.message,
            'message',
            contains('Unknown message'),
          ),
        ),
      );
    });
  });

  group('well-known types', () {
    final wkt = ProtoSchema.parse(_wktSource);

    test('encodes and decodes timestamp, duration and wrappers', () {
      final bytes = encodeMessage(wkt, 'Event', {
        'name': 'launch',
        'at': '2023-11-14T22:13:20Z',
        'took': '1.5s',
        'count': 42,
      });
      final decoded = decodeMessage(wkt, 'Event', bytes) as Map;
      expect(decoded['name'], 'launch');
      expect(decoded['at'], '2023-11-14T22:13:20Z');
      expect(decoded['took'], '1.5s');
      expect(decoded['count'], 42);
    });

    test('encodes and decodes Struct, Value and ListValue as plain JSON', () {
      final bytes = encodeMessage(wkt, 'Event', {
        'meta': {
          'a': 1,
          'b': [true, null, 'x'],
          'c': {'d': 2.5},
        },
      });
      final decoded = decodeMessage(wkt, 'Event', bytes) as Map;
      expect(decoded['meta'], {
        'a': 1.0,
        'b': [true, null, 'x'],
        'c': {'d': 2.5},
      });
    });

    test('handles Any raw payloads and inline schema fields', () {
      final raw = base64.encode(utf8.encode('raw'));
      final rawEvent = decodeMessage(
        wkt,
        'Event',
        encodeMessage(wkt, 'Event', {
          'extra': {
            'type_url': 'type.googleapis.com/wkt.test.Nested',
            'value': raw,
          },
        }),
      ) as Map;
      expect(rawEvent['extra'], {
        'type_url': 'type.googleapis.com/wkt.test.Nested',
        'value': raw,
      });

      final inline = decodeMessage(
        wkt,
        'Event',
        encodeMessage(wkt, 'Event', {
          'extra': {
            '@type': 'type.googleapis.com/wkt.test.Nested',
            'label': 'inside',
          },
        }),
      ) as Map;
      final any = inline['extra'] as Map;
      expect(any['type_url'], 'type.googleapis.com/wkt.test.Nested');
      final nested = decodeMessage(
        wkt,
        'wkt.test.Nested',
        base64.decode(any['value'] as String),
      );
      expect(nested, {'label': 'inside'});
    });

    test('handles Empty and FieldMask', () {
      final bytes = encodeMessage(wkt, 'Event', {
        'nothing': <String, Object?>{},
        'mask': 'foo_bar, baz',
      });
      final decoded = decodeMessage(wkt, 'Event', bytes) as Map;
      expect(decoded['nothing'], <String, Object?>{});
      expect(decoded['mask'], 'foo_bar,baz');
    });
  });

  group('GrpcFrameCodec', () {
    final message = Uint8List.fromList([1, 2, 3]);
    final empty = Uint8List(0);
    final large = Uint8List.fromList(List<int>.generate(1000, (i) => i & 0xff));

    test('adds and removes the five-byte header', () {
      final codec = GrpcFrameCodec();
      final frame = codec.encode(message);
      expect(frame, hasLength(8));
      expect(frame.sublist(0, 5), [0, 0, 0, 0, 3]);
      expect(frame.sublist(5), [1, 2, 3]);

      final decoded = codec.decode(frame);
      expect(decoded.message, message);
      expect(decoded.compressed, isFalse);
      expect(codec.removeHeader(frame), message);
    });

    test('records the compressed flag without changing the payload', () {
      final codec = GrpcFrameCodec();
      final frame = codec.encode(message, compressed: true);
      expect(frame.first, 1);
      expect(frame.sublist(5), [1, 2, 3]);
      final decoded = codec.decode(frame);
      expect(decoded.compressed, isTrue);
      expect(decoded.message, message);
    });

    test('encodes several frames and splits them incrementally', () {
      final codec = GrpcFrameCodec();
      final all = <int>[
        ...codec.encode(message),
        ...codec.encode(empty),
        ...codec.encode(large),
      ];

      final streaming = GrpcFrameCodec();
      final frames = <GrpcFrame>[];
      for (final byte in all) {
        frames.addAll(streaming.addChunk([byte]));
      }
      expect(frames.map((frame) => frame.message).toList(), [
        message,
        empty,
        large,
      ]);
      expect(streaming.hasPartialFrame, isFalse);
      expect(streaming.pendingBytes, 0);
    });

    test('returns frames already complete when a chunk contains several', () {
      final codec = GrpcFrameCodec();
      final combined = Uint8List.fromList([
        ...codec.encode(message),
        ...codec.encode(large),
      ]);
      final frames = codec.addChunk(combined);
      expect(frames, hasLength(2));
      expect(frames[0].message, message);
      expect(frames[1].message, large);
    });

    test('retains partial headers and payloads between chunks', () {
      final codec = GrpcFrameCodec();
      final frame = codec.encode(large);
      expect(codec.addChunk(frame.sublist(0, 2)), isEmpty);
      expect(codec.hasPartialFrame, isTrue);
      expect(codec.addChunk(frame.sublist(2, 100)), isEmpty);
      expect(codec.hasPartialFrame, isTrue);
      final frames = codec.addChunk(frame.sublist(100));
      expect(frames, hasLength(1));
      expect(frames.single.message, large);
      expect(codec.hasPartialFrame, isFalse);
    });

    test('ignores empty chunks and can reset a partial stream', () {
      final codec = GrpcFrameCodec();
      expect(codec.addChunk(const []), isEmpty);
      codec.addChunk(codec.encode(message).sublist(0, 3));
      expect(codec.hasPartialFrame, isTrue);
      codec.reset();
      expect(codec.hasPartialFrame, isFalse);
      expect(codec.pendingBytes, 0);
    });

    test('rejects malformed or oversized frames', () {
      final codec = GrpcFrameCodec();
      expect(
        () => codec.decode(Uint8List.fromList([0, 0, 0, 0])),
        throwsA(isA<GrpcFrameException>()),
      );
      expect(
        () => codec.decode(Uint8List.fromList([2, 0, 0, 0, 0])),
        throwsA(
          isA<GrpcFrameException>().having(
            (error) => error.message,
            'message',
            contains('flag'),
          ),
        ),
      );
      expect(
        () => codec.decode(Uint8List.fromList([0, 0, 0, 0, 2, 1])),
        throwsA(
          isA<GrpcFrameException>().having(
            (error) => error.message,
            'message',
            contains('declares'),
          ),
        ),
      );

      final small = GrpcFrameCodec(maxMessageSize: 2);
      expect(() => small.encode(message), throwsA(isA<GrpcFrameException>()));
      expect(
        () => small.addChunk(Uint8List.fromList([0, 0, 0, 0, 3])),
        throwsA(isA<GrpcFrameException>()),
      );
    });

    test('supports an empty message frame', () {
      final codec = GrpcFrameCodec();
      final frame = codec.encode(empty);
      expect(frame, [0, 0, 0, 0, 0]);
      expect(codec.decode(frame).message, isEmpty);
      expect(codec.addChunkMessages(frame).single, isEmpty);
    });
  });
}
