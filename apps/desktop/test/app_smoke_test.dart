import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:htk_desktop/design_main.dart';

void main() {
  testWidgets('app boots and renders the capture shell', (tester) async {
    tester.view.physicalSize = const Size(1280, 800);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    await tester.pumpWidget(const HtkDesignApp());
    await tester.pump();

    expect(find.text('Recording'), findsOneWidget);
    expect(find.text('Response body'), findsOneWidget);
    expect(find.text('HOST / PATH'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}
