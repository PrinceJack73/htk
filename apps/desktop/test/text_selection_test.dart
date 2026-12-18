import 'dart:convert';

import 'package:fixnum/fixnum.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/design/selectable_text.dart';
import 'package:htk_desktop/design/text_field.dart';
import 'package:htk_desktop/design/tokens.dart';
import 'package:htk_desktop/screens/body_inspector_view.dart';
import 'package:htk_desktop/screens/frame_detail_pane.dart';
import 'package:htk_desktop/src/proto/htk.pb.dart';

/// Builds the smallest app-like tree needed for text selection: design theme,
/// text direction, media query and the platform text-editing shortcuts that
/// [WidgetsApp] would normally install.
Widget _host(
  Widget child, {
  Size size = const Size(1000, 800),
  bool overlay = false,
}) {
  final content = overlay
      ? Overlay(initialEntries: [OverlayEntry(builder: (context) => child)])
      : child;
  return HtkThemeScope(
    brightness: Brightness.dark,
    child: DefaultTextEditingShortcuts(
      child: Directionality(
        textDirection: TextDirection.ltr,
        child: MediaQuery(
          data: MediaQueryData(size: size),
          child: SizedBox(
            width: size.width,
            height: size.height,
            child: content,
          ),
        ),
      ),
    ),
  );
}

Widget _field(TextEditingController controller, {int maxLines = 1}) {
  return _host(
    Align(
      alignment: Alignment.topLeft,
      child: Padding(
        padding: const EdgeInsets.all(20),
        child: SizedBox(
          width: 300,
          child: HtkTextField(
            controller: controller,
            maxLines: maxLines,
            selectAllOnDoubleTap: false,
          ),
        ),
      ),
    ),
  );
}

Widget _bodyView(
  String text, {
  required String contentType,
  Size size = const Size(1000, 800),
}) {
  return _host(
    BodyInspectorView(
      bytes: Uint8List.fromList(utf8.encode(text)),
      contentType: contentType,
      allowSave: false,
    ),
    size: size,
    overlay: true,
  );
}

Finder _bodyText(String text) => find.descendant(
  of: find.byType(BodyInspectorView),
  matching: find.text(text),
);

Finder get _bodyRegion => find.descendant(
  of: find.byType(BodyInspectorView),
  matching: find.byType(SelectableRegion),
);

Widget _framePane(String payload) {
  final frame = WebSocketFrame(
    sequence: Int64(1),
    clientToServer: true,
    opcode: 1,
    length: Int64(payload.length),
    timestampMs: Int64(1700000000000),
    preview: utf8.encode(payload),
    payloadBlobId: 'blob-1',
    payloadSize: Int64(payload.length),
    messageFirstSequence: Int64(1),
    messageBytes: Int64(payload.length),
  );
  return _host(
    FrameDetailPane(
      frame: frame,
      loadPayload: (_) async => Uint8List.fromList(utf8.encode(payload)),
    ),
    size: const Size(1100, 700),
  );
}

Finder _selectable(String text) => find.byWidgetPredicate(
  (widget) => widget is HtkSelectableText && widget.text == text,
);

Finder _editableUnder(Finder ancestor) =>
    find.descendant(of: ancestor, matching: find.byType(EditableText));

TextEditingValue _editableValue(WidgetTester tester, Finder editable) =>
    tester.state<EditableTextState>(editable).textEditingValue;

/// Real mouse drag from [from] to [to] within [target], in several steps so
/// Flutter's drag recognisers see actual movement.
Future<void> _mouseDrag(
  WidgetTester tester,
  Finder target, {
  Offset? from,
  Offset? to,
}) async {
  final rect = tester.getRect(target);
  final start = from ?? rect.topLeft + Offset(4, rect.height / 2);
  final end = to ?? rect.centerRight - const Offset(2, 0);
  final gesture = await tester.createGesture(kind: PointerDeviceKind.mouse);
  await gesture.down(start);
  await tester.pump();
  await gesture.moveTo(Offset.lerp(start, end, 0.5)!);
  await tester.pump();
  await gesture.moveTo(end);
  await tester.pump();
  await gesture.up();
  await tester.pump();
}

Future<void> _click(WidgetTester tester, Offset position) async {
  final gesture = await tester.createGesture(kind: PointerDeviceKind.mouse);
  await gesture.down(position);
  await tester.pump();
  await gesture.up();
  await tester.pump();
}

Future<void> _tapTwice(WidgetTester tester, Offset position) async {
  await tester.tapAt(position);
  await tester.pump(const Duration(milliseconds: 40));
  await tester.tapAt(position);
  await tester.pump(const Duration(milliseconds: 40));
}

Future<void> _shortcut(
  WidgetTester tester,
  LogicalKeyboardKey key, {
  bool shift = false,
}) async {
  final apple =
      defaultTargetPlatform == TargetPlatform.macOS ||
      defaultTargetPlatform == TargetPlatform.iOS;
  final modifier = apple
      ? LogicalKeyboardKey.metaLeft
      : LogicalKeyboardKey.controlLeft;
  await tester.sendKeyDownEvent(modifier);
  if (shift) await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
  await tester.sendKeyDownEvent(key);
  await tester.sendKeyUpEvent(key);
  if (shift) await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
  await tester.sendKeyUpEvent(modifier);
  await tester.pump();
}

List<MethodCall> _mockClipboard(WidgetTester tester) {
  final calls = <MethodCall>[];
  String? stored;
  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
  messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
    if (call.method == 'Clipboard.setData') {
      calls.add(call);
      stored = (call.arguments as Map)['text'] as String?;
      return null;
    }
    if (call.method == 'Clipboard.getData') {
      return stored == null ? null : <String, dynamic>{'text': stored};
    }
    return null;
  });
  addTearDown(
    () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
  );
  return calls;
}

String? _clipboardText(List<MethodCall> calls) =>
    calls.isEmpty ? null : (calls.last.arguments as Map)['text'] as String?;

void main() {
  group('HtkTextField', () {
    testWidgets('mouse drag selects in a single-line field', (tester) async {
      final controller = TextEditingController(text: 'Hello world');
      addTearDown(controller.dispose);
      await tester.pumpWidget(_field(controller));
      await tester.pump();

      await _mouseDrag(tester, find.byType(EditableText));

      expect(controller.selection.isCollapsed, isFalse);
      expect(
        controller.selection.textInside(controller.text).trim(),
        isNotEmpty,
      );
    }, variant: TargetPlatformVariant.only(TargetPlatform.macOS));

    testWidgets('mouse drag selects across lines in a multiline field', (
      tester,
    ) async {
      const text = 'first line\nsecond line\nthird line';
      final controller = TextEditingController(text: text);
      addTearDown(controller.dispose);
      await tester.pumpWidget(_field(controller, maxLines: 3));
      await tester.pump();

      final rect = tester.getRect(find.byType(EditableText));
      await _mouseDrag(
        tester,
        find.byType(EditableText),
        from: rect.topLeft + const Offset(2, 4),
        to: rect.bottomLeft + Offset(2, -4),
      );

      expect(controller.selection.isCollapsed, isFalse);
      expect(controller.selection.start, lessThanOrEqualTo(1));
      expect(controller.selection.end, greaterThan(text.indexOf('second')));
    }, variant: TargetPlatformVariant.only(TargetPlatform.macOS));

    testWidgets('single click places the caret', (tester) async {
      final controller = TextEditingController(text: 'caret here');
      addTearDown(controller.dispose);
      await tester.pumpWidget(_field(controller));
      await tester.pump();

      final state = tester.state<EditableTextState>(find.byType(EditableText));
      final caret = state.renderEditable.getLocalRectForCaret(
        const TextPosition(offset: 5),
      );
      await _click(tester, state.renderEditable.localToGlobal(caret.center));

      expect(controller.selection.isCollapsed, isTrue);
      expect(controller.selection.baseOffset, inInclusiveRange(4, 6));
    }, variant: TargetPlatformVariant.only(TargetPlatform.macOS));

    testWidgets('double-click selects a word', (tester) async {
      const text = 'alpha beta gamma';
      final controller = TextEditingController(text: text);
      addTearDown(controller.dispose);
      await tester.pumpWidget(_field(controller));
      await tester.pump();

      final state = tester.state<EditableTextState>(find.byType(EditableText));
      final caret = state.renderEditable.getLocalRectForCaret(
        const TextPosition(offset: 6),
      );
      final position = state.renderEditable.localToGlobal(caret.center);

      await _tapTwice(tester, position);

      expect(controller.selection.isCollapsed, isFalse);
      expect(controller.selection.textInside(text), 'beta');
    }, variant: TargetPlatformVariant.only(TargetPlatform.macOS));

    testWidgets(
      'Cmd/Ctrl+A selects all and Cmd/Ctrl+C copies',
      (tester) async {
        final clipboard = _mockClipboard(tester);
        final controller = TextEditingController(text: 'copy me');
        addTearDown(controller.dispose);
        await tester.pumpWidget(_field(controller));
        await tester.pump();

        await _click(tester, tester.getRect(find.byType(EditableText)).center);
        await _shortcut(tester, LogicalKeyboardKey.keyA);
        expect(
          controller.selection,
          const TextSelection(baseOffset: 0, extentOffset: 7),
        );

        await _shortcut(tester, LogicalKeyboardKey.keyC);
        expect(_clipboardText(clipboard), 'copy me');
      },
      variant: TargetPlatformVariant(const {
        TargetPlatform.macOS,
        TargetPlatform.linux,
        TargetPlatform.windows,
      }),
    );

    testWidgets('Cmd/Ctrl+X cuts and Cmd/Ctrl+V pastes', (tester) async {
      final clipboard = _mockClipboard(tester);
      final controller = TextEditingController(text: 'cut me');
      addTearDown(controller.dispose);
      await tester.pumpWidget(_field(controller));
      await tester.pump();

      await _click(tester, tester.getRect(find.byType(EditableText)).center);
      await _shortcut(tester, LogicalKeyboardKey.keyA);
      await _shortcut(tester, LogicalKeyboardKey.keyX);
      await tester.pump();
      expect(controller.text, isEmpty);
      expect(_clipboardText(clipboard), 'cut me');

      await _shortcut(tester, LogicalKeyboardKey.keyV);
      await tester.pump();
      await tester.pump();
      expect(controller.text, 'cut me');
    }, variant: TargetPlatformVariant.only(TargetPlatform.macOS));

    testWidgets('typing still replaces a drag selection', (tester) async {
      final controller = TextEditingController(text: 'replace this');
      addTearDown(controller.dispose);
      await tester.pumpWidget(_field(controller));
      await tester.pump();

      await _mouseDrag(
        tester,
        find.byType(EditableText),
        from: tester.getRect(find.byType(EditableText)).topLeft,
        to: tester.getRect(find.byType(EditableText)).center,
      );
      expect(controller.selection.isCollapsed, isFalse);

      tester.testTextInput.enterText('X');
      await tester.pump();
      expect(controller.text, isNot('replace this'));
      expect(controller.text, contains('X'));
    }, variant: TargetPlatformVariant.only(TargetPlatform.macOS));
  });

  group('read-only surfaces', () {
    testWidgets('raw body text is drag-selectable and copies', (tester) async {
      final clipboard = _mockClipboard(tester);
      const raw = 'alpha beta\nsecond line\nthird line';
      await tester.pumpWidget(_bodyView(raw, contentType: 'text/plain'));
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('body-mode-raw')));
      await tester.pump();

      final target = find.byKey(const ValueKey('body-raw-text'));
      expect(target, findsOneWidget);
      final rect = tester.getRect(target);
      await _mouseDrag(
        tester,
        target,
        from: rect.topLeft + const Offset(4, 6),
        to: rect.bottomLeft + Offset(4, -6),
      );

      await _shortcut(tester, LogicalKeyboardKey.keyC);
      expect(_clipboardText(clipboard), contains('second'));

      await _shortcut(tester, LogicalKeyboardKey.keyA);
      await _shortcut(tester, LogicalKeyboardKey.keyC);
      expect(_clipboardText(clipboard), raw);
      expect(_bodyRegion, findsOneWidget);
      expect(
        find.descendant(
          of: find.byType(BodyInspectorView),
          matching: find.byType(EditableText),
        ),
        findsNothing,
      );
    }, variant: TargetPlatformVariant.only(TargetPlatform.macOS));

    testWidgets('hex body text is drag-selectable', (tester) async {
      final clipboard = _mockClipboard(tester);
      await tester.pumpWidget(
        _bodyView('hello hex', contentType: 'application/octet-stream'),
      );
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('body-mode-hex')));
      await tester.pump();

      final target = find.byKey(const ValueKey('body-hex-text'));
      await _mouseDrag(tester, target);

      await _shortcut(tester, LogicalKeyboardKey.keyC);
      final copied = _clipboardText(clipboard);
      expect(copied, isNotNull);
      expect(copied!.trim(), isNotEmpty);
    }, variant: TargetPlatformVariant.only(TargetPlatform.macOS));

    testWidgets('JSON tree values are drag-selectable and copy', (
      tester,
    ) async {
      final clipboard = _mockClipboard(tester);
      await tester.pumpWidget(
        _bodyView(
          '{"name":"Ada","active":true}',
          contentType: 'application/json',
        ),
      );
      await tester.pump();

      final target = _bodyText('"Ada"');
      expect(target, findsOneWidget);
      await _mouseDrag(tester, target);

      await _shortcut(tester, LogicalKeyboardKey.keyC);
      expect(_clipboardText(clipboard), '"Ada"');
    }, variant: TargetPlatformVariant.only(TargetPlatform.macOS));

    testWidgets('form key/value rows are drag-selectable', (tester) async {
      final clipboard = _mockClipboard(tester);
      await tester.pumpWidget(
        _bodyView(
          'name=Ada&role=engineer',
          contentType: 'application/x-www-form-urlencoded',
        ),
      );
      await tester.pump();

      final target = _bodyText('Ada');
      expect(target, findsOneWidget);
      await _mouseDrag(tester, target);

      await _shortcut(tester, LogicalKeyboardKey.keyC);
      expect(_clipboardText(clipboard), 'Ada');
    }, variant: TargetPlatformVariant.only(TargetPlatform.macOS));

    testWidgets('frame payload text is drag-selectable and copies', (
      tester,
    ) async {
      final clipboard = _mockClipboard(tester);
      const payload = 'hello websocket payload';
      await tester.pumpWidget(_framePane(payload));
      await tester.pump();

      final target = _selectable(payload);
      expect(target, findsOneWidget);
      await _mouseDrag(tester, target);

      final value = _editableValue(tester, _editableUnder(target));
      expect(value.selection.isCollapsed, isFalse);
      expect(value.selection.textInside(value.text), payload);

      await _shortcut(tester, LogicalKeyboardKey.keyC);
      expect(_clipboardText(clipboard), payload);
    }, variant: TargetPlatformVariant.only(TargetPlatform.macOS));
  });
}
