import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/primitives.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/graphql_schema_explorer.dart';
import 'package:htk_desktop/src/graphql/schema.dart';

GraphqlSchema _schema({bool includeSubscription = false}) => GraphqlSchema(
  queryType: 'Query',
  mutationType: 'Mutation',
  subscriptionType: includeSubscription ? 'Subscription' : '',
  types: {
    'Query': GraphqlType(
      name: 'Query',
      kind: 'OBJECT',
      description: 'Root query',
      fields: const [
        GraphqlField(
          name: 'health',
          type: 'String',
          parent: 'Query',
          description: 'Service health',
        ),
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
      description: 'A user account',
      fields: const [
        GraphqlField(name: 'id', type: 'ID!', parent: 'User'),
        GraphqlField(name: 'name', type: 'String', parent: 'User'),
        GraphqlField(name: 'profile', type: 'Profile', parent: 'User'),
      ],
    ),
    'Profile': GraphqlType(
      name: 'Profile',
      kind: 'OBJECT',
      fields: const [
        GraphqlField(name: 'bio', type: 'String', parent: 'Profile'),
        GraphqlField(name: 'avatar', type: 'String', parent: 'Profile'),
      ],
    ),
    'Mutation': GraphqlType(
      name: 'Mutation',
      kind: 'OBJECT',
      fields: const [
        GraphqlField(name: 'renameUser', type: 'User', parent: 'Mutation'),
      ],
    ),
    if (includeSubscription)
      'Subscription': GraphqlType(
        name: 'Subscription',
        kind: 'OBJECT',
        fields: const [
          GraphqlField(name: 'healthChanged', type: 'String', parent: 'Subscription'),
        ],
      ),
  },
);

Widget _app(Widget child, {double width = 280, double height = 620}) =>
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

Future<List<String>> _pump(
  WidgetTester tester, {
  GraphqlSchema? schema,
  double width = 280,
  double height = 620,
}) async {
  tester.view.physicalSize = Size(width, height);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  final replaced = <String>[];
  await tester.pumpWidget(
    _app(
      GraphqlSchemaExplorer(
        schema: schema ?? _schema(),
        onReplaceQuery: replaced.add,
      ),
      width: width,
      height: height,
    ),
  );
  await tester.pump();
  return replaced;
}

void main() {
  testWidgets('renders only roots that exist in the schema', (tester) async {
    await _pump(tester);

    expect(find.byKey(const ValueKey('api-graphql-root-query')), findsOneWidget);
    expect(
      find.byKey(const ValueKey('api-graphql-root-mutation')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('api-graphql-root-subscription')),
      findsNothing,
    );
    expect(find.byKey(const ValueKey('api-graphql-field-health')), findsOneWidget);
    expect(find.byKey(const ValueKey('api-graphql-field-viewer')), findsOneWidget);
    expect(find.byKey(const ValueKey('api-graphql-schema-search')), findsOneWidget);
    expect(
      find.byKey(const ValueKey('api-graphql-schema-add-type')),
      findsOneWidget,
    );
    expect(tester.takeException(), isNull);

    await _pump(tester, schema: _schema(includeSubscription: true));
    expect(
      find.byKey(const ValueKey('api-graphql-root-subscription')),
      findsOneWidget,
    );
  });

  testWidgets('expands fields with args and auto-selects leaf children', (
    tester,
  ) async {
    final replaced = await _pump(tester);
    expect(find.byKey(const ValueKey('api-graphql-field-viewer.id')), findsNothing);

    await tester.tap(
      find.byKey(const ValueKey('api-graphql-field-expand-viewer')),
    );
    await tester.pump();
    expect(find.byKey(const ValueKey('api-graphql-field-viewer.id')), findsOneWidget);
    expect(
      find.byKey(const ValueKey('api-graphql-field-viewer.name')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('api-graphql-field-viewer.profile')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('api-graphql-field-args-viewer')),
      findsOneWidget,
    );
    expect(find.textContaining('id: ID!'), findsOneWidget);
    expect(find.text('The signed-in user'), findsOneWidget);
    expect(find.text('A user account'), findsOneWidget);

    await tester.tap(
      find.byKey(const ValueKey('api-graphql-field-check-viewer')),
    );
    await tester.pump();
    expect(replaced, hasLength(1));
    expect(
      replaced.single,
      'query MyQuery {\n'
      '  viewer {\n'
      '    id\n'
      '    name\n'
      '    profile {\n'
      '      bio\n'
      '      avatar\n'
      '    }\n'
      '  }\n'
      '}',
    );

    await tester.tap(
      find.byKey(const ValueKey('api-graphql-field-check-viewer')),
    );
    await tester.pump();
    expect(replaced.last, '');
  });

  testWidgets('selects leaf fields, switches roots, and preserves selections', (
    tester,
  ) async {
    final replaced = await _pump(tester);

    await tester.tap(find.byKey(const ValueKey('api-graphql-field-check-health')));
    await tester.pump();
    expect(replaced.last, 'query MyQuery {\n  health\n}');

    await tester.tap(find.byKey(const ValueKey('api-graphql-root-mutation')));
    await tester.pump();
    expect(find.byKey(const ValueKey('api-graphql-field-health')), findsNothing);
    expect(
      find.byKey(const ValueKey('api-graphql-field-renameUser')),
      findsOneWidget,
    );

    await tester.tap(
      find.byKey(const ValueKey('api-graphql-field-check-renameUser')),
    );
    await tester.pump();
    expect(
      replaced.last,
      'mutation MyMutation {\n'
      '  renameUser {\n'
      '    id\n'
      '    name\n'
      '    profile {\n'
      '      bio\n'
      '      avatar\n'
      '    }\n'
      '  }\n'
      '}',
    );

    await tester.tap(find.byKey(const ValueKey('api-graphql-root-query')));
    await tester.pump();
    final checkbox = tester.widget<HtkCheckbox>(
      find.byKey(const ValueKey('api-graphql-field-check-health')),
    );
    expect(checkbox.value, isTrue);
    expect(replaced.last, contains('mutation MyMutation'));
  });

  testWidgets('footer add re-emits query for the selected operation type', (
    tester,
  ) async {
    final replaced = await _pump(tester);
    await tester.tap(find.byKey(const ValueKey('api-graphql-field-check-health')));
    await tester.pump();
    final first = replaced.last;
    expect(first, 'query MyQuery {\n  health\n}');

    await tester.tap(find.byKey(const ValueKey('api-graphql-schema-add')));
    await tester.pump();
    expect(replaced.last, first);

    await tester.tap(find.byKey(const ValueKey('api-graphql-schema-add-type')));
    await tester.pump();
    expect(
      find.byKey(const ValueKey('api-graphql-schema-add-type-mutation')),
      findsOneWidget,
    );
    await tester.tap(
      find.byKey(const ValueKey('api-graphql-schema-add-type-mutation')),
    );
    await tester.pump();
    expect(
      find.byKey(const ValueKey('api-graphql-field-renameUser')),
      findsOneWidget,
    );
    await tester.tap(
      find.byKey(const ValueKey('api-graphql-field-check-renameUser')),
    );
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('api-graphql-schema-add')));
    await tester.pump();
    expect(replaced.last, startsWith('mutation MyMutation {'));
  });

  testWidgets('search filters fields and types across the tree', (tester) async {
    await _pump(tester);

    await tester.enterText(
      find.byKey(const ValueKey('api-graphql-schema-search')),
      'health',
    );
    await tester.pump();
    expect(find.byKey(const ValueKey('api-graphql-field-health')), findsOneWidget);
    expect(find.byKey(const ValueKey('api-graphql-field-viewer')), findsNothing);

    await tester.enterText(
      find.byKey(const ValueKey('api-graphql-schema-search')),
      'bio',
    );
    await tester.pump();
    expect(find.byKey(const ValueKey('api-graphql-field-viewer')), findsOneWidget);
    expect(
      find.byKey(const ValueKey('api-graphql-field-viewer.profile.bio')),
      findsOneWidget,
    );
    expect(
      find.byKey(const ValueKey('api-graphql-field-viewer.id')),
      findsNothing,
    );

    await tester.enterText(
      find.byKey(const ValueKey('api-graphql-schema-search')),
      'zzz-nothing',
    );
    await tester.pump();
    expect(find.byKey(const ValueKey('api-graphql-schema-empty')), findsOneWidget);
  });

  testWidgets('guards recursive types and shows empty root state', (tester) async {
    final recursive = GraphqlSchema(
      queryType: 'Query',
      mutationType: '',
      subscriptionType: '',
      types: {
        'Query': GraphqlType(
          name: 'Query',
          kind: 'OBJECT',
          fields: const [
            GraphqlField(name: 'node', type: 'Node', parent: 'Query'),
          ],
        ),
        'Node': GraphqlType(
          name: 'Node',
          kind: 'OBJECT',
          fields: const [
            GraphqlField(name: 'id', type: 'ID!', parent: 'Node'),
            GraphqlField(name: 'child', type: 'Node', parent: 'Node'),
          ],
        ),
      },
    );
    final replaced = await _pump(tester, schema: recursive);
    await tester.tap(find.byKey(const ValueKey('api-graphql-field-expand-node')));
    await tester.pump();
    expect(find.byKey(const ValueKey('api-graphql-field-node.id')), findsOneWidget);
    expect(find.byKey(const ValueKey('api-graphql-field-node.child')), findsOneWidget);
    expect(
      find.byKey(const ValueKey('api-graphql-field-expand-node.child')),
      findsNothing,
    );
    await tester.tap(find.byKey(const ValueKey('api-graphql-field-check-node')));
    await tester.pump();
    expect(replaced.last, 'query MyQuery {\n  node {\n    id\n  }\n}');

    final empty = GraphqlSchema(
      queryType: 'Query',
      mutationType: '',
      subscriptionType: '',
      types: {
        'Query': GraphqlType(name: 'Query', kind: 'OBJECT'),
      },
    );
    await _pump(tester, schema: empty);
    expect(find.text('This root type has no fields.'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}
