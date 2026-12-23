import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/graphql_query_workspace.dart';
import 'package:htk_desktop/src/graphql/schema.dart';

GraphqlSchema _schema() => GraphqlSchema(
  queryType: 'Query',
  mutationType: 'Mutation',
  subscriptionType: '',
  types: {
    'Query': GraphqlType(
      name: 'Query',
      kind: 'OBJECT',
      fields: const [
        GraphqlField(name: 'health', type: 'String', parent: 'Query'),
        GraphqlField(
          name: 'viewer',
          type: 'User',
          parent: 'Query',
          description: 'The signed-in user',
          args: ['id'],
          argValues: [GraphqlInputValue(name: 'id', type: 'ID!')],
        ),
      ],
    ),
    'User': GraphqlType(
      name: 'User',
      kind: 'OBJECT',
      fields: const [
        GraphqlField(name: 'id', type: 'ID!', parent: 'User'),
        GraphqlField(name: 'name', type: 'String', parent: 'User'),
      ],
    ),
    'Mutation': GraphqlType(
      name: 'Mutation',
      kind: 'OBJECT',
      fields: const [
        GraphqlField(name: 'renameUser', type: 'User', parent: 'Mutation'),
      ],
    ),
  },
);

class _Host extends StatefulWidget {
  const _Host({
    super.key,
    this.initialQuery = 'query GetThing { viewer { id } }',
    this.initialVariables = '{"id": 1}',
    this.initialPersisted = '',
    this.initialSelected = '',
    this.schema,
    this.loading = false,
    this.error,
    this.open = true,
    this.withPersistedEditor = true,
    required this.replaced,
    required this.selected,
    required this.refreshed,
  });

  final String initialQuery;
  final String initialVariables;
  final String initialPersisted;
  final String initialSelected;
  final GraphqlSchema? schema;
  final bool loading;
  final String? error;
  final bool open;
  final bool withPersistedEditor;
  final List<String> replaced;
  final List<String> selected;
  final List<int> refreshed;

  @override
  State<_Host> createState() => _HostState();
}

class _HostState extends State<_Host> {
  late String _query = widget.initialQuery;
  late final String _variables = widget.initialVariables;
  late final String _persisted = widget.initialPersisted;
  late String _selectedOperation = widget.initialSelected;

  @override
  Widget build(BuildContext context) {
    return GraphqlQueryWorkspace(
      queryEditor: Container(key: const ValueKey('query-editor')),
      variablesEditor: Container(key: const ValueKey('variables-editor')),
      persistedQueryEditor: widget.withPersistedEditor
          ? Container(key: const ValueKey('persisted-editor'))
          : null,
      queryText: _query,
      variablesText: _variables,
      persistedQueryId: _persisted,
      selectedOperation: _selectedOperation,
      onSelectOperation: (value) {
        widget.selected.add(value);
        setState(() => _selectedOperation = value);
      },
      onReplaceQuery: (value) {
        widget.replaced.add(value);
        setState(() => _query = value);
      },
      schema: widget.schema,
      schemaLoading: widget.loading,
      schemaError: widget.error,
      onRefreshSchema: () => widget.refreshed.add(1),
      initialSchemaPanelOpen: widget.open,
    );
  }
}

Widget _app(Widget child, {double width = 1000, double height = 700}) =>
    HtkThemeScope(
      brightness: Brightness.dark,
      child: WidgetsApp(
        color: HtkPalettes.dark.canvas,
        debugShowCheckedModeBanner: false,
        pageRouteBuilder: <T>(settings, builder) => PageRouteBuilder<T>(
          settings: settings,
          pageBuilder: (context, _, _) => builder(context),
        ),
        home: Align(
          alignment: Alignment.topLeft,
          child: SizedBox(width: width, height: height, child: child),
        ),
      ),
    );

Future<({List<String> replaced, List<String> selected, List<int> refreshed})>
_pump(
  WidgetTester tester, {
  String initialQuery = 'query GetThing { viewer { id } }',
  String initialVariables = '{"id": 1}',
  String initialPersisted = '',
  String initialSelected = '',
  GraphqlSchema? schema,
  bool loading = false,
  String? error,
  bool open = true,
  bool withPersistedEditor = true,
  double width = 1000,
  double height = 700,
}) async {
  tester.view.physicalSize = Size(width, height);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  final replaced = <String>[];
  final selected = <String>[];
  final refreshed = <int>[];
  await tester.pumpWidget(
    _app(
      _Host(
        key: UniqueKey(),
        initialQuery: initialQuery,
        initialVariables: initialVariables,
        initialPersisted: initialPersisted,
        initialSelected: initialSelected,
        schema: schema,
        loading: loading,
        error: error,
        open: open,
        withPersistedEditor: withPersistedEditor,
        replaced: replaced,
        selected: selected,
        refreshed: refreshed,
      ),
      width: width,
      height: height,
    ),
  );
  await tester.pump();
  return (replaced: replaced, selected: selected, refreshed: refreshed);
}

void main() {
  testWidgets('renders operations, variables, editors and schema panel', (
    tester,
  ) async {
    await _pump(tester);

    expect(find.text('OPERATIONS'), findsOneWidget);
    expect(find.text('VARIABLES'), findsOneWidget);
    expect(find.byKey(const ValueKey('query-editor')), findsOneWidget);
    expect(find.byKey(const ValueKey('variables-editor')), findsOneWidget);
    expect(find.byKey(const ValueKey('persisted-editor')), findsOneWidget);
    expect(find.text('PERSISTED QUERY ID (OPTIONAL)'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('api-graphql-operation-picker')),
      findsOneWidget,
    );
    expect(find.text('query GetThing'), findsOneWidget);
    expect(find.text('QUERY'), findsOneWidget);
    expect(
      find.byKey(const ValueKey('api-graphql-schema-explorer')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('api-graphql-schema-toggle')),
      findsOneWidget,
    );
    expect(
      find.text('Fetch schema or attach a schema in the Schema tab.'),
      findsOneWidget,
    );
  });

  testWidgets(
    'selects among multiple operations and warns when ambiguous or missing',
    (tester) async {
      const multi =
          'query GetUser { viewer { id } }\n'
          'mutation CreateUser { renameUser { id } }';
      final log = await _pump(tester, initialQuery: multi);

      expect(find.text('query GetUser'), findsOneWidget);
      expect(
        find.byKey(const ValueKey('api-graphql-operation-ambiguous')),
        findsOneWidget,
      );
      await tester.tap(
        find.byKey(const ValueKey('api-graphql-operation-picker')),
      );
      await tester.pump();
      expect(
        find.byKey(const ValueKey('api-graphql-operation-option-GetUser')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey('api-graphql-operation-option-CreateUser')),
        findsOneWidget,
      );
      await tester.tap(
        find.byKey(const ValueKey('api-graphql-operation-option-CreateUser')),
      );
      await tester.pump();
      expect(log.selected, ['CreateUser']);
      expect(find.text('mutation CreateUser'), findsOneWidget);
      expect(find.text('MUTATION'), findsOneWidget);
      expect(
        find.byKey(const ValueKey('api-graphql-operation-ambiguous')),
        findsNothing,
      );

      await _pump(tester, initialQuery: multi, initialSelected: 'MissingOp');
      expect(
        find.byKey(const ValueKey('api-graphql-operation-missing')),
        findsOneWidget,
      );
    },
  );

  testWidgets('validation state changes do not resize the editors', (
    tester,
  ) async {
    await _pump(tester, initialQuery: 'query Ok { health }');
    final validQueryRect = tester.getRect(
      find.byKey(const ValueKey('query-editor')),
    );
    final validVariablesRect = tester.getRect(
      find.byKey(const ValueKey('variables-editor')),
    );

    await _pump(tester, initialQuery: 'query Broken {');
    final invalidQueryRect = tester.getRect(
      find.byKey(const ValueKey('query-editor')),
    );
    final invalidVariablesRect = tester.getRect(
      find.byKey(const ValueKey('variables-editor')),
    );

    expect(invalidQueryRect, validQueryRect);
    expect(invalidVariablesRect, validVariablesRect);
  });

  testWidgets('shows validation findings and variables JSON warning', (
    tester,
  ) async {
    await _pump(
      tester,
      initialQuery: 'query Broken {',
      initialVariables: '{"id": ',
    );

    expect(
      find.byKey(const ValueKey('api-graphql-query-findings')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('api-graphql-query-finding-0')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('api-graphql-variables-invalid')),
      findsOneWidget,
    );
    expect(find.text('Invalid JSON — {} will be sent'), findsOneWidget);

    await _pump(tester, initialQuery: 'query Ok { health }');
    expect(
      find.byKey(const ValueKey('api-graphql-query-findings')),
      findsNothing,
    );
    expect(
      find.byKey(const ValueKey('api-graphql-query-valid')),
      findsOneWidget,
    );
  });

  testWidgets('toggles and closes the schema explorer and calls refresh', (
    tester,
  ) async {
    final log = await _pump(tester);
    final toggle = find.byKey(const ValueKey('api-graphql-schema-toggle'));

    await tester.tap(find.byKey(const ValueKey('api-graphql-schema-refresh')));
    await tester.pump();
    expect(log.refreshed, [1]);

    await tester.tap(toggle);
    await tester.pump();
    expect(
      find.byKey(const ValueKey('api-graphql-schema-explorer')),
      findsNothing,
    );
    await tester.tap(toggle);
    await tester.pump();
    expect(
      find.byKey(const ValueKey('api-graphql-schema-explorer')),
      findsOneWidget,
    );

    await tester.tap(find.byKey(const ValueKey('api-graphql-schema-close')));
    await tester.pump();
    expect(
      find.byKey(const ValueKey('api-graphql-schema-explorer')),
      findsNothing,
    );

    final log2 = await _pump(tester, open: false);
    expect(
      find.byKey(const ValueKey('api-graphql-schema-explorer')),
      findsNothing,
    );
    expect(log2.replaced, isEmpty);
  });

  testWidgets('shows loading and error states in the schema panel', (
    tester,
  ) async {
    await _pump(tester, loading: true);
    expect(
      find.byKey(const ValueKey('api-graphql-schema-loading')),
      findsOneWidget,
    );
    // While the schema is still loading, syntax-only validation must not claim
    // the query is valid (it may still fail schema checks once loaded).
    expect(find.byKey(const ValueKey('api-graphql-query-valid')), findsNothing);

    await _pump(tester, error: 'Could not fetch schema');
    expect(
      find.byKey(const ValueKey('api-graphql-schema-error')),
      findsOneWidget,
    );
    expect(find.text('Could not fetch schema'), findsOneWidget);
  });

  testWidgets('explorer selections write a generated query back', (
    tester,
  ) async {
    final log = await _pump(tester, schema: _schema());
    expect(
      find.byKey(const ValueKey('api-graphql-root-query')),
      findsOneWidget,
    );

    await tester.tap(
      find.byKey(const ValueKey('api-graphql-field-expand-viewer')),
    );
    await tester.pump();
    await tester.tap(
      find.byKey(const ValueKey('api-graphql-field-check-viewer')),
    );
    await tester.pump();

    expect(log.replaced, isNotEmpty);
    expect(log.replaced.last, contains('query MyQuery {'));
    expect(log.replaced.last, contains('viewer {'));
    expect(log.replaced.last, contains('id'));
    expect(log.replaced.last, contains('name'));
    expect(find.text('Query valid'), findsOneWidget);

    await tester.tap(
      find.byKey(const ValueKey('api-graphql-field-check-viewer')),
    );
    await tester.pump();
    expect(log.replaced.last, '');
  });

  testWidgets('narrow layout stacks explorer below without overflow', (
    tester,
  ) async {
    await _pump(tester, schema: _schema(), width: 420, height: 720);
    expect(tester.takeException(), isNull);
    expect(
      find.byKey(const ValueKey('api-graphql-schema-explorer')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('api-graphql-root-query')),
      findsOneWidget,
    );
    await tester.tap(find.byKey(const ValueKey('api-graphql-schema-toggle')));
    await tester.pump();
    expect(tester.takeException(), isNull);
    expect(
      find.byKey(const ValueKey('api-graphql-schema-explorer')),
      findsNothing,
    );
  });

  testWidgets('hides persisted query control when not supplied', (
    tester,
  ) async {
    await _pump(tester, withPersistedEditor: false);
    expect(find.byKey(const ValueKey('persisted-editor')), findsNothing);
    expect(find.text('PERSISTED QUERY ID (OPTIONAL)'), findsNothing);
    expect(tester.takeException(), isNull);
  });
}
