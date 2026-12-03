import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/capture_filter_bar.dart';
import 'package:htk_desktop/src/ui/capture_filter.dart';

List<CaptureTagCount> _tags(int count) => [
  for (var i = 0; i < count; i++) CaptureTagCount(tag: 'tag-$i', count: i + 1),
];

Widget _host(Widget child) => HtkThemeScope(
  brightness: Brightness.dark,
  child: Directionality(
    textDirection: TextDirection.ltr,
    child: MediaQuery(
      data: const MediaQueryData(size: Size(900, 400)),
      child: Align(alignment: Alignment.topLeft, child: child),
    ),
  ),
);

void main() {
  testWidgets('tag chips toggle independently and clear-all stays visible', (
    tester,
  ) async {
    final hostController = TextEditingController();
    final hostFocus = FocusNode();
    addTearDown(hostController.dispose);
    addTearDown(hostFocus.dispose);

    var filter = const CaptureFilter();
    await tester.pumpWidget(
      StatefulBuilder(
        builder: (context, setState) => _host(
          SizedBox(
            width: 900,
            child: CaptureFilterBar(
              filter: filter,
              visible: 4,
              total: 4,
              tags: const [
                CaptureTagCount(tag: 'bug', count: 2),
                CaptureTagCount(tag: 'auth', count: 1),
              ],
              hostController: hostController,
              hostFocus: hostFocus,
              onChanged: (next) => setState(() => filter = next),
              onClear: () => setState(() => filter = const CaptureFilter()),
              onClearTags: () => setState(() => filter = filter.clearTags()),
              onOpenViews: () {},
            ),
          ),
        ),
      ),
    );

    expect(find.text('bug 2'), findsOneWidget);
    expect(find.text('auth 1'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('filter-tag-bug')));
    await tester.pump();
    expect(filter.tags, {'bug'});
    expect(
      find.byKey(const ValueKey('capture-filter-clear-tags')),
      findsOneWidget,
    );

    await tester.tap(find.byKey(const ValueKey('filter-tag-auth')));
    await tester.pump();
    expect(filter.tags, {'bug', 'auth'});

    // Deselecting keeps the other selection.
    await tester.tap(find.byKey(const ValueKey('filter-tag-bug')));
    await tester.pump();
    expect(filter.tags, {'auth'});

    await tester.tap(find.byKey(const ValueKey('capture-filter-clear-tags')));
    await tester.pump();
    expect(filter.tags, isEmpty);
    expect(
      find.byKey(const ValueKey('capture-filter-clear-tags')),
      findsNothing,
    );
  });

  testWidgets('many tags scroll instead of overflowing a narrow bar', (
    tester,
  ) async {
    final hostController = TextEditingController();
    final hostFocus = FocusNode();
    addTearDown(hostController.dispose);
    addTearDown(hostFocus.dispose);
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    tester.view.physicalSize = const Size(520, 400);
    tester.view.devicePixelRatio = 1.0;

    await tester.pumpWidget(
      _host(
        SizedBox(
          width: 520,
          child: CaptureFilterBar(
            filter: const CaptureFilter(tags: {'tag-0'}),
            visible: 4,
            total: 4,
            tags: _tags(24),
            hostController: hostController,
            hostFocus: hostFocus,
            onChanged: (_) {},
            onClear: () {},
            onClearTags: () {},
            onOpenViews: () {},
          ),
        ),
      ),
    );

    expect(tester.takeException(), isNull);
    expect(find.byKey(const ValueKey('capture-tag-scroll')), findsOneWidget);
    expect(find.byKey(const ValueKey('filter-tag-tag-0')), findsOneWidget);
  });

  testWidgets('no tag row or extra height when the session has no tags', (
    tester,
  ) async {
    final hostController = TextEditingController();
    final hostFocus = FocusNode();
    addTearDown(hostController.dispose);
    addTearDown(hostFocus.dispose);

    await tester.pumpWidget(
      _host(
        SizedBox(
          width: 900,
          child: CaptureFilterBar(
            filter: const CaptureFilter(),
            visible: 0,
            total: 0,
            tags: const [],
            hostController: hostController,
            hostFocus: hostFocus,
            onChanged: (_) {},
            onClear: () {},
            onClearTags: () {},
            onOpenViews: () {},
          ),
        ),
      ),
    );

    expect(find.byKey(const ValueKey('capture-tag-scroll')), findsNothing);
    expect(
      tester.getSize(find.byKey(const ValueKey('capture-filter-bar'))).height,
      60,
    );
  });
}
