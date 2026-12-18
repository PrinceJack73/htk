import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/text_field.dart';
import 'package:htk_desktop/design/tokens.dart';

Widget _field(TextEditingController controller, {bool selectAll = true}) {
  return HtkThemeScope(
    brightness: Brightness.dark,
    child: Directionality(
      textDirection: TextDirection.ltr,
      child: MediaQuery(
        data: const MediaQueryData(size: Size(400, 200)),
        child: Center(
          child: SizedBox(
            width: 240,
            child: HtkTextField(
              controller: controller,
              autofocus: true,
              selectAllOnDoubleTap: selectAll,
            ),
          ),
        ),
      ),
    ),
  );
}

void main() {
  testWidgets('double tap selects the whole value when enabled', (
    tester,
  ) async {
    final controller = TextEditingController(text: 'Collection');
    addTearDown(controller.dispose);

    await tester.pumpWidget(_field(controller));
    await tester.pump();

    final editable = find.byType(EditableText);
    await tester.tap(editable);
    await tester.pump(const Duration(milliseconds: 40));
    await tester.tap(editable);
    await tester.pump();

    expect(
      controller.selection,
      const TextSelection(baseOffset: 0, extentOffset: 10),
    );
  });

  testWidgets('single-line fields strip CRLF pasted from Windows', (
    tester,
  ) async {
    final controller = TextEditingController();
    addTearDown(controller.dispose);

    await tester.pumpWidget(_field(controller, selectAll: false));
    await tester.pump();

    await tester.enterText(find.byType(EditableText), 'Bearer abc123\r\n');
    await tester.pump();

    expect(controller.text, 'Bearer abc123');
  });

  testWidgets('double tap keeps the default word selection when disabled', (
    tester,
  ) async {
    final controller = TextEditingController(text: 'Two words');
    addTearDown(controller.dispose);

    await tester.pumpWidget(_field(controller, selectAll: false));
    await tester.pump();

    final editable = find.byType(EditableText);
    await tester.tap(editable);
    await tester.pump(const Duration(milliseconds: 40));
    await tester.tap(editable);
    await tester.pump();

    expect(
      controller.selection,
      isNot(const TextSelection(baseOffset: 0, extentOffset: 9)),
    );
  });
}
