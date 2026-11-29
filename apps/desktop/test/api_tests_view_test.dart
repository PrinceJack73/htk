import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/primitives.dart';
import 'package:htk_desktop/design/text_field.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/api_tests_view.dart';
import 'package:htk_desktop/src/api/assertions.dart';

Widget _app(Widget child) => HtkThemeScope(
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
      child: SizedBox(width: 1000, height: 820, child: child),
    ),
  ),
);

class _Host extends StatefulWidget {
  const _Host({
    required this.initial,
    required this.changes,
    this.results,
    this.enabled = true,
  });

  final List<ApiAssertion> initial;
  final List<List<ApiAssertion>> changes;
  final List<ApiTestResult>? results;
  final bool enabled;

  @override
  State<_Host> createState() => _HostState();
}

class _HostState extends State<_Host> {
  late List<ApiAssertion> _assertions = [...widget.initial];

  @override
  Widget build(BuildContext context) {
    return ApiTestsView(
      assertions: _assertions,
      results: widget.results,
      enabled: widget.enabled,
      onChanged: (next) {
        widget.changes.add(next);
        setState(() => _assertions = next);
      },
    );
  }
}

Future<List<List<ApiAssertion>>> _pump(
  WidgetTester tester, {
  List<ApiAssertion> initial = const [],
  List<ApiTestResult>? results,
  bool enabled = true,
}) async {
  tester.view.physicalSize = const Size(1000, 820);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  final changes = <List<ApiAssertion>>[];
  await tester.pumpWidget(
    _app(
      _Host(
        initial: initial,
        changes: changes,
        results: results,
        enabled: enabled,
      ),
    ),
  );
  await tester.pump();
  return changes;
}

Future<void> _tap(WidgetTester tester, Finder finder) async {
  await tester.ensureVisible(finder);
  await tester.pump();
  await tester.tap(finder);
  await tester.pump();
}

Future<void> _enter(WidgetTester tester, String key, String text) async {
  final finder = find.byKey(ValueKey(key));
  await tester.ensureVisible(finder);
  await tester.pump();
  await tester.enterText(finder, text);
  await tester.pump();
}

bool _ringVisible(WidgetTester tester, String key) {
  final ring = tester.widget<HtkFocusRing>(
    find.descendant(
      of: find.byKey(ValueKey(key)),
      matching: find.byType(HtkFocusRing),
    ),
  );
  return ring.visible;
}

ApiAssertion _status({String id = 'a', bool enabled = true}) => ApiAssertion(
  id: id,
  type: ApiAssertionType.status,
  operator: ApiAssertionOperator.equals,
  expected: '200',
  enabled: enabled,
);

void main() {
  testWidgets('shows the empty state and adds a default status assertion', (
    tester,
  ) async {
    final changes = await _pump(tester);

    expect(find.byKey(const ValueKey('api-tests-empty')), findsOneWidget);
    expect(find.text('No assertions yet'), findsOneWidget);
    expect(find.text('0 passed / 0 failed'), findsOneWidget);

    await _tap(tester, find.byKey(const ValueKey('api-tests-add')));

    expect(changes, hasLength(1));
    expect(changes.single, hasLength(1));
    final added = changes.single.single;
    expect(added.type, ApiAssertionType.status);
    expect(added.operator, ApiAssertionOperator.equals);
    expect(added.expected, '200');
    expect(added.enabled, isTrue);

    expect(find.byKey(const ValueKey('api-tests-empty')), findsNothing);
    expect(find.byKey(const ValueKey('api-tests-row-0')), findsOneWidget);
    expect(find.byKey(const ValueKey('api-tests-type-0')), findsOneWidget);
  });

  testWidgets('edits name, type, operator, path and expected value', (
    tester,
  ) async {
    final changes = await _pump(tester, initial: [_status()]);

    await _enter(tester, 'api-tests-name-0', 'Item id is 7');
    expect(changes.last.single.name, 'Item id is 7');

    await _tap(tester, find.byKey(const ValueKey('api-tests-type-0')));
    expect(
      find.byKey(const ValueKey('api-tests-option-0-body')),
      findsOneWidget,
    );
    await _tap(tester, find.byKey(const ValueKey('api-tests-option-0-body')));
    expect(changes.last.single.type, ApiAssertionType.body);
    expect(changes.last.single.operator, ApiAssertionOperator.contains);

    await _tap(tester, find.byKey(const ValueKey('api-tests-operator-0')));
    final pathOption = find.byKey(
      const ValueKey('api-tests-option-0-jsonPathEquals'),
    );
    expect(pathOption, findsOneWidget);
    await _tap(tester, pathOption);
    expect(changes.last.single.operator, ApiAssertionOperator.jsonPathEquals);
    expect(find.byKey(const ValueKey('api-tests-target-0')), findsOneWidget);

    await _enter(tester, 'api-tests-target-0', r'$.items[0].id');
    await _enter(tester, 'api-tests-expected-0', '7');
    expect(changes.last.single.target, r'$.items[0].id');
    expect(changes.last.single.expected, '7');
    expect(find.text('Item id is 7'), findsOneWidget);
  });

  testWidgets('toggles and removes assertions', (tester) async {
    final changes = await _pump(
      tester,
      initial: [
        _status(),
        _status(id: 'b'),
      ],
    );

    await _tap(tester, find.byKey(const ValueKey('api-tests-enabled-0')));
    expect(changes.last.first.enabled, isFalse);
    expect(changes.last.first.id, 'a');
    expect(changes.last, hasLength(2));

    await _tap(tester, find.byKey(const ValueKey('api-tests-remove-1')));
    expect(changes.last, hasLength(1));
    expect(changes.last.single.id, 'a');

    await _tap(tester, find.byKey(const ValueKey('api-tests-remove-0')));
    expect(changes.last, isEmpty);
    expect(find.byKey(const ValueKey('api-tests-empty')), findsOneWidget);
  });

  testWidgets('renders pass/fail results, details and a danger summary', (
    tester,
  ) async {
    await _pump(
      tester,
      initial: [
        _status(),
        _status(id: 'b'),
      ],
      results: [
        const ApiTestResult(
          assertionId: 'a',
          name: 'Status equals 200',
          passed: true,
          expected: '200',
          actual: '200',
          description: 'Status equals 200',
        ),
        const ApiTestResult(
          assertionId: 'b',
          name: 'Status equals 200',
          passed: false,
          expected: '200',
          actual: '500',
          description: 'Status 500 is not 200.',
        ),
      ],
    );

    final summary = tester.widget<Text>(
      find.byKey(const ValueKey('api-tests-summary')),
    );
    expect(summary.data, '1 passed / 1 failed');
    expect(summary.style?.color, HtkPalettes.dark.danger);
    expect(find.text('PASS'), findsOneWidget);
    expect(find.text('FAIL'), findsOneWidget);
    expect(find.byKey(const ValueKey('api-tests-result-0')), findsOneWidget);
    expect(
      tester
          .widget<Text>(find.byKey(const ValueKey('api-tests-detail-1')))
          .data,
      contains('actual 500'),
    );
    expect(find.text('Status 500 is not 200.'), findsOneWidget);
  });

  testWidgets('all-pass results use the signal colour', (tester) async {
    await _pump(
      tester,
      initial: [
        _status(),
        _status(id: 'b'),
      ],
      results: const [
        ApiTestResult(assertionId: 'a', name: 'a', passed: true),
        ApiTestResult(assertionId: 'b', name: 'b', passed: true),
      ],
    );

    final summary = tester.widget<Text>(
      find.byKey(const ValueKey('api-tests-summary')),
    );
    expect(summary.data, '2 passed / 0 failed');
    expect(summary.style?.color, HtkPalettes.dark.signal);
    expect(find.text('FAIL'), findsNothing);
  });

  testWidgets('enabled false makes editors and actions inert', (tester) async {
    final changes = await _pump(tester, initial: [_status()], enabled: false);

    final add = tester.widget<HtkButton>(
      find.byKey(const ValueKey('api-tests-add')),
    );
    expect(add.onPressed, isNull);
    final toggle = tester.widget<HtkToggle>(
      find.byKey(const ValueKey('api-tests-enabled-0')),
    );
    expect(toggle.onChanged, isNull);
    final name = tester.widget<HtkTextField>(
      find.byKey(const ValueKey('api-tests-name-0')),
    );
    expect(name.readOnly, isTrue);
    final expected = tester.widget<HtkTextField>(
      find.byKey(const ValueKey('api-tests-expected-0')),
    );
    expect(expected.readOnly, isTrue);

    await _tap(tester, find.byKey(const ValueKey('api-tests-type-0')));
    expect(find.byKey(const ValueKey('api-tests-option-0-body')), findsNothing);
    await _tap(tester, find.byKey(const ValueKey('api-tests-remove-0')));
    await _tap(tester, find.byKey(const ValueKey('api-tests-add')));
    expect(changes, isEmpty);
  });

  testWidgets('read-only empty state cannot add', (tester) async {
    final changes = await _pump(tester, enabled: false);

    final add = tester.widget<HtkButton>(
      find.byKey(const ValueKey('api-tests-empty-add')),
    );
    expect(add.onPressed, isNull);
    await _tap(tester, find.byKey(const ValueKey('api-tests-empty-add')));
    expect(changes, isEmpty);
  });

  testWidgets('keyboard focus opens and Escape closes the type menu', (
    tester,
  ) async {
    await _pump(tester, initial: [_status()]);

    var reached = false;
    for (var i = 0; i < 12 && !reached; i++) {
      await tester.sendKeyEvent(LogicalKeyboardKey.tab);
      await tester.pump();
      reached = _ringVisible(tester, 'api-tests-type-0');
    }
    expect(reached, isTrue, reason: 'the type control is reachable by Tab');

    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pump();
    expect(
      find.byKey(const ValueKey('api-tests-option-0-body')),
      findsOneWidget,
    );

    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await tester.pump();
    expect(find.byKey(const ValueKey('api-tests-option-0-body')), findsNothing);
  });
}
