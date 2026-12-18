import 'dart:io';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/primitives.dart';
import 'package:htk_desktop/design/text_field.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/graphql_schema_tab.dart';
import 'package:htk_desktop/src/graphql/graphql_schema_store.dart';
import 'package:htk_desktop/src/graphql/schema.dart';

GraphqlSchema _schema() => GraphqlSchema(
  queryType: 'Query',
  mutationType: '',
  subscriptionType: '',
  types: {
    'Query': GraphqlType(
      name: 'Query',
      kind: 'OBJECT',
      fields: const [
        GraphqlField(name: 'health', type: 'String', parent: 'Query'),
      ],
    ),
    'User': GraphqlType(
      name: 'User',
      kind: 'OBJECT',
      fields: const [
        GraphqlField(name: 'id', type: 'ID!', parent: 'User'),
      ],
    ),
  },
);

class _Host extends StatefulWidget {
  const _Host({
    super.key,
    required this.store,
    required this.attached,
    required this.urls,
    required this.refreshed,
    required this.introspected,
    this.initialLocalFilePath = '',
    this.initialAttachedUrl = '',
    this.schema,
    this.loading = false,
    this.error = '',
    this.filePicker,
    this.filePickerEnabled = true,
  });

  final GraphqlSchemaStore store;
  final List<String> attached;
  final List<String> urls;
  final List<int> refreshed;
  final List<int> introspected;
  final String initialLocalFilePath;
  final String initialAttachedUrl;
  final GraphqlSchema? schema;
  final bool loading;
  final String error;
  final Future<String?> Function()? filePicker;
  final bool filePickerEnabled;

  @override
  State<_Host> createState() => _HostState();
}

class _HostState extends State<_Host> {
  late String _localFilePath = widget.initialLocalFilePath;
  late String _attachedUrl = widget.initialAttachedUrl;

  void setAttachedUrl(String value) => setState(() => _attachedUrl = value);
  void setLocalFilePath(String value) =>
      setState(() => _localFilePath = value);

  @override
  Widget build(BuildContext context) {
    return GraphqlSchemaTab(
      requestId: 'req_1',
      attachedUrl: _attachedUrl,
      localFilePath: _localFilePath,
      store: widget.store,
      schema: widget.schema,
      loading: widget.loading,
      error: widget.error,
      onAttachFile: (value) {
        widget.attached.add(value);
        setLocalFilePath(value);
      },
      onAttachUrl: (value) {
        widget.urls.add(value);
        setAttachedUrl(value);
      },
      onUseIntrospection: () => widget.introspected.add(1),
      onRefresh: () => widget.refreshed.add(1),
      filePicker: widget.filePicker,
      filePickerEnabled: widget.filePickerEnabled,
    );
  }
}

Widget _app(Widget child) => HtkThemeScope(
  brightness: Brightness.dark,
  child: Directionality(
    textDirection: TextDirection.ltr,
    child: MediaQuery(
      data: const MediaQueryData(size: Size(900, 820)),
      child: Align(
        alignment: Alignment.topLeft,
        child: SizedBox(width: 900, height: 820, child: child),
      ),
    ),
  ),
);

class _Harness {
  _Harness(this.store)
    : attached = [],
      urls = [],
      refreshed = [],
      introspected = [];

  final GraphqlSchemaStore store;
  final List<String> attached;
  final List<String> urls;
  final List<int> refreshed;
  final List<int> introspected;
  final GlobalKey<_HostState> hostKey = GlobalKey<_HostState>();

  Future<void> pump(
    WidgetTester tester, {
    String localFilePath = '',
    String attachedUrl = '',
    GraphqlSchema? schema,
    bool loading = false,
    String error = '',
    Future<String?> Function()? filePicker,
    bool filePickerEnabled = true,
  }) async {
    await tester.pumpWidget(
      _app(
        _Host(
          key: hostKey,
          store: store,
          attached: attached,
          urls: urls,
          refreshed: refreshed,
          introspected: introspected,
          initialLocalFilePath: localFilePath,
          initialAttachedUrl: attachedUrl,
          schema: schema,
          loading: loading,
          error: error,
          filePicker: filePicker,
          filePickerEnabled: filePickerEnabled,
        ),
      ),
    );
    await tester.pump();
  }
}

Future<(_Harness harness, Directory temp)> _setUp() async {
  final temp = Directory.systemTemp.createTempSync('htk-graphql-schema-tab');
  addTearDown(() {
    if (temp.existsSync()) temp.deleteSync(recursive: true);
  });
  final store = GraphqlSchemaStore(
    path: '${temp.path}/graphql_schema_refs.json',
  );
  return (_Harness(store), temp);
}

void main() {
  testWidgets('introspection state describes the current source', (
    tester,
  ) async {
    final (harness, _) = await _setUp();
    await harness.pump(tester);

    expect(
      find.text(
        'No schema document attached. This request uses GraphQL introspection.',
      ),
      findsOneWidget,
    );
    expect(find.byKey(const ValueKey('api-graphql-schema-count')), findsNothing);
    expect(find.byKey(const ValueKey('api-graphql-schema-loading')), findsNothing);
    expect(find.byKey(const ValueKey('api-graphql-schema-error')), findsNothing);
    expect(
      find.byKey(const ValueKey('api-graphql-schema-import')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('api-graphql-schema-refresh')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('api-graphql-schema-use-introspection')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('api-graphql-schema-file-path')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('api-graphql-schema-url-input')),
      findsOneWidget,
    );
    expect(tester.takeException(), isNull);
  });

  testWidgets('file-attached state shows path, count, loading and error', (
    tester,
  ) async {
    final (harness, _) = await _setUp();
    await harness.pump(
      tester,
      localFilePath: '/tmp/schemas/shop.graphql',
      schema: _schema(),
      loading: true,
      error: 'Could not parse schema',
    );

    expect(find.text('Schema document attached from a local file'), findsOneWidget);
    expect(
      tester
          .widget<Text>(
            find.byKey(const ValueKey('api-graphql-schema-source-location')),
          )
          .data,
      '/tmp/schemas/shop.graphql',
    );
    expect(find.text('2 types'), findsOneWidget);
    expect(find.byKey(const ValueKey('api-graphql-schema-count')), findsOneWidget);
    expect(
      find.byKey(const ValueKey('api-graphql-schema-loading')),
      findsOneWidget,
    );
    expect(find.text('Loading schema…'), findsOneWidget);
    expect(find.byKey(const ValueKey('api-graphql-schema-error')), findsOneWidget);
    expect(find.text('Could not parse schema'), findsOneWidget);
    expect(
      tester
          .widget<HtkTextField>(
            find.byKey(const ValueKey('api-graphql-schema-file-path')),
          )
          .controller
          .text,
      '/tmp/schemas/shop.graphql',
    );
  });

  testWidgets('URL-attached state prefills the URL field', (tester) async {
    final (harness, _) = await _setUp();
    await harness.pump(
      tester,
      attachedUrl: 'https://api.example.com/schema.graphql',
    );

    expect(find.text('Schema document attached from a URL'), findsOneWidget);
    expect(
      find.text('https://api.example.com/schema.graphql'),
      findsWidgets,
    );
    expect(
      tester
          .widget<HtkTextField>(
            find.byKey(const ValueKey('api-graphql-schema-url-input')),
          )
          .controller
          .text,
      'https://api.example.com/schema.graphql',
    );
  });

  testWidgets('import button uses the injected picker and ignores cancellation', (
    tester,
  ) async {
    final (harness, _) = await _setUp();
    await harness.pump(
      tester,
      filePicker: () async => ' /picked/schema.graphql ',
    );

    await tester.tap(find.byKey(const ValueKey('api-graphql-schema-import')));
    await tester.pump();
    expect(harness.attached, ['/picked/schema.graphql']);

    await harness.pump(tester, filePicker: () async => null);
    await tester.tap(find.byKey(const ValueKey('api-graphql-schema-import')));
    await tester.pump();
    expect(harness.attached, ['/picked/schema.graphql']);
  });

  testWidgets('manual file path and URL rows attach their values', (
    tester,
  ) async {
    final (harness, _) = await _setUp();
    await harness.pump(tester);

    expect(
      tester
          .widget<HtkButton>(
            find.byKey(const ValueKey('api-graphql-schema-file-attach')),
          )
          .onPressed,
      isNull,
    );
    await tester.enterText(
      find.byKey(const ValueKey('api-graphql-schema-file-path')),
      ' /manual/schema.json ',
    );
    await tester.pump();
    await tester.tap(
      find.byKey(const ValueKey('api-graphql-schema-file-attach')),
    );
    await tester.pump();
    expect(harness.attached, ['/manual/schema.json']);

    await tester.enterText(
      find.byKey(const ValueKey('api-graphql-schema-url-input')),
      ' https://schemas.test/graphql ',
    );
    await tester.pump();
    await tester.tap(
      find.byKey(const ValueKey('api-graphql-schema-url-attach')),
    );
    await tester.pump();
    expect(harness.urls, ['https://schemas.test/graphql']);
  });

  testWidgets('refresh and use-introspection callbacks fire', (tester) async {
    final (harness, _) = await _setUp();
    await harness.pump(
      tester,
      localFilePath: '/tmp/schema.graphql',
      schema: _schema(),
    );

    await tester.tap(find.byKey(const ValueKey('api-graphql-schema-refresh')));
    await tester.pump();
    await tester.tap(
      find.byKey(const ValueKey('api-graphql-schema-use-introspection')),
    );
    await tester.pump();
    expect(harness.refreshed, [1]);
    expect(harness.introspected, [1]);
  });

  testWidgets('loading disables actions and unavailable picker shows a hint', (
    tester,
  ) async {
    final (harness, _) = await _setUp();
    await harness.pump(
      tester,
      localFilePath: '/tmp/schema.graphql',
      loading: true,
      filePickerEnabled: false,
    );

    await tester.tap(find.byKey(const ValueKey('api-graphql-schema-import')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('api-graphql-schema-refresh')));
    await tester.pump();
    await tester.tap(
      find.byKey(const ValueKey('api-graphql-schema-use-introspection')),
    );
    await tester.pump();
    expect(harness.attached, isEmpty);
    expect(harness.refreshed, isEmpty);
    expect(harness.introspected, isEmpty);

    await harness.pump(
      tester,
      filePickerEnabled: false,
      filePicker: null,
    );
    expect(
      find.byKey(const ValueKey('api-graphql-schema-import-hint')),
      findsOneWidget,
    );
    await tester.tap(find.byKey(const ValueKey('api-graphql-schema-import')));
    await tester.pump();
    expect(harness.attached, isEmpty);
    expect(
      find.byKey(const ValueKey('api-graphql-schema-import-hint')),
      findsOneWidget,
    );
  });

  testWidgets('recent locations attach and forget without attaching', (
    tester,
  ) async {
    final (harness, _) = await _setUp();
    final fileLocation = const GraphqlSchemaLocation(
      kind: GraphqlSchemaLocationKind.file,
      location: '/tmp/schemas/shop.graphql',
    );
    final urlLocation = const GraphqlSchemaLocation(
      kind: GraphqlSchemaLocationKind.url,
      location: 'https://api.example.com/schema.graphql',
    );
    await tester.runAsync(() async {
      await harness.store.rememberRecent(fileLocation);
      await harness.store.rememberRecent(urlLocation);
    });
    expect(harness.store.recent.length, 2);

    await harness.pump(tester);
    expect(find.text('RECENT LOCATIONS'), findsOneWidget);
    expect(find.byKey(const ValueKey('api-graphql-schema-recent-0')), findsOneWidget);
    expect(find.byKey(const ValueKey('api-graphql-schema-recent-1')), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('api-graphql-schema-recent-0')));
    await tester.pump();
    expect(harness.urls, ['https://api.example.com/schema.graphql']);

    await tester.tap(find.byKey(const ValueKey('api-graphql-schema-recent-1')));
    await tester.pump();
    expect(harness.attached, ['/tmp/schemas/shop.graphql']);

    await tester.tap(
      find.byKey(const ValueKey('api-graphql-schema-recent-forget-0')),
    );
    await tester.pump();
    await tester.pump();
    expect(harness.store.recent, [fileLocation]);
    expect(harness.urls, ['https://api.example.com/schema.graphql']);
    expect(find.byKey(const ValueKey('api-graphql-schema-recent-0')), findsOneWidget);
    expect(find.byKey(const ValueKey('api-graphql-schema-recent-1')), findsNothing);
  });

  testWidgets('URL controller follows attachedUrl updates', (tester) async {
    final (harness, _) = await _setUp();
    await harness.pump(tester, attachedUrl: 'https://one.test/schema.graphql');
    harness.hostKey.currentState!.setAttachedUrl(
      'https://two.test/schema.graphql',
    );
    await tester.pump();
    expect(
      tester
          .widget<HtkTextField>(
            find.byKey(const ValueKey('api-graphql-schema-url-input')),
          )
          .controller
          .text,
      'https://two.test/schema.graphql',
    );
  });
}
