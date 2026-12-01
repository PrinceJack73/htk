import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/proto_schema_dialog.dart';
import 'package:htk_desktop/src/grpc/proto_schema.dart';
import 'package:htk_desktop/src/grpc/proto_schema_store.dart';
import 'package:htk_desktop/src/grpc/reflection.dart';

const _source = '''
syntax = "proto3";
package demo;

message Item {
  string id = 1;
  Details details = 2;

  message Details {
    string name = 1;
  }
}

message Empty {}
''';

Widget _dialog(
  String initialSource, {
  String initialTarget = '',
  GrpcReflectionFetcher? fetcher,
  VoidCallback? onClose,
}) => HtkThemeScope(
  brightness: Brightness.dark,
  child: Directionality(
    textDirection: TextDirection.ltr,
    child: MediaQuery(
      data: const MediaQueryData(size: Size(1000, 800)),
      child: SizedBox(
        width: 1000,
        height: 800,
        child: ProtoSchemaDialog(
          initialSource: initialSource,
          initialTarget: initialTarget,
          reflectionFetcher: fetcher,
          onClose: onClose ?? () {},
        ),
      ),
    ),
  ),
);

void main() {
  tearDown(ProtoSchemaStore.instance.clear);

  testWidgets('route helper opens the dialog with the active theme', (
    tester,
  ) async {
    await tester.pumpWidget(
      WidgetsApp(
        color: const Color(0xFF000000),
        pageRouteBuilder: <T>(settings, builder) => PageRouteBuilder<T>(
          settings: settings,
          pageBuilder: (context, _, _) => builder(context),
        ),
        home: HtkThemeScope(
          brightness: Brightness.dark,
          child: Builder(
            builder: (context) => GestureDetector(
              onTap: () =>
                  showProtoSchemaDialog(context, initialSource: _source),
              child: const Text('open schema'),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('open schema'));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('proto-schema-dialog')), findsOneWidget);
    expect(find.text('gRPC schema'), findsOneWidget);
  });

  testWidgets('parses a pasted schema and applies the selected message', (
    tester,
  ) async {
    await tester.pumpWidget(_dialog(_source));
    await tester.pump();

    expect(find.byKey(const ValueKey('proto-schema-dialog')), findsOneWidget);
    expect(find.byKey(const ValueKey('proto-schema-apply')), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('proto-schema-load')));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('proto-schema-error')), findsNothing);
    expect(find.textContaining('demo · 3 messages'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('proto-schema-message-demo.Item')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('proto-schema-message-demo.Item.Details')),
      findsOneWidget,
    );
    expect(find.textContaining('Decode as Item'), findsOneWidget);

    await tester.tap(
      find.byKey(const ValueKey('proto-schema-message-demo.Item.Details')),
    );
    await tester.pump();
    expect(find.textContaining('Decode as Item.Details'), findsOneWidget);

    await tester.tap(
      find.byKey(const ValueKey('proto-schema-message-demo.Empty')),
    );
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('proto-schema-apply')));
    await tester.pump();

    expect(ProtoSchemaStore.instance.hasSchema, isTrue);
    expect(ProtoSchemaStore.instance.message, 'demo.Empty');
    expect(ProtoSchemaStore.instance.source, _source.trim());
    expect(ProtoSchemaStore.instance.sourceName, 'pasted .proto');
  });

  testWidgets('shows a parse error and keeps Apply disabled', (tester) async {
    await tester.pumpWidget(_dialog('not a proto document'));
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('proto-schema-load')));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('proto-schema-error')), findsOneWidget);
    expect(find.textContaining('path ending in .proto'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('proto-schema-apply')));
    await tester.pump();
    expect(ProtoSchemaStore.instance.hasSchema, isFalse);
  });

  testWidgets('fetches reflection and selects a method input or output', (
    tester,
  ) async {
    final schema = ProtoSchema.parse('''
      syntax = "proto3";
      message Ping { string text = 1; }
      message Pong { string text = 1; }
    ''');
    final result = GrpcReflectionResult(
      schema: schema,
      services: [
        GrpcServiceInfo(
          name: 'demo.Pinger',
          methods: [
            GrpcMethodInfo(name: 'Send', inputType: 'Ping', outputType: 'Pong'),
          ],
        ),
      ],
      target: 'localhost:50051',
      descriptorFiles: const ['demo.proto'],
    );
    String? seenTarget;
    bool? seenSecure;
    Map<String, String>? seenMetadata;

    await tester.pumpWidget(
      _dialog(
        '',
        initialTarget: 'localhost:50051',
        fetcher: (target, secure, metadata) async {
          seenTarget = target;
          seenSecure = secure;
          seenMetadata = metadata;
          return result;
        },
      ),
    );
    await tester.pump();

    expect(find.byKey(const ValueKey('proto-schema-source')), findsNothing);
    expect(find.byKey(const ValueKey('proto-reflect-target')), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('proto-schema-fetch')));
    await tester.pumpAndSettle();

    expect(seenTarget, 'localhost:50051');
    expect(seenSecure, isTrue);
    expect(seenMetadata, isEmpty);
    expect(find.textContaining('1 services'), findsOneWidget);
    expect(find.textContaining('demo.Pinger'), findsOneWidget);
    expect(find.textContaining('Decode as Ping'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('proto-reflect-input-demo.Pinger-Send')),
      findsOneWidget,
    );

    await tester.tap(
      find.byKey(const ValueKey('proto-reflect-output-demo.Pinger-Send')),
    );
    await tester.pump();
    expect(find.textContaining('Decode as Pong'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('proto-schema-apply')));
    await tester.pump();

    expect(ProtoSchemaStore.instance.message, 'Pong');
    expect(ProtoSchemaStore.instance.target, 'localhost:50051');
    expect(ProtoSchemaStore.instance.sourceName, contains('reflection'));
  });

  testWidgets('rejects input without messages', (tester) async {
    await tester.pumpWidget(_dialog('syntax = "proto3";'));
    await tester.pump();

    await tester.tap(find.byKey(const ValueKey('proto-schema-load')));
    await tester.pumpAndSettle();

    expect(find.textContaining('No messages found'), findsOneWidget);
    expect(ProtoSchemaStore.instance.hasSchema, isFalse);
  });
}
