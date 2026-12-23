/// Monaco editor hosted in a WKWebView (S5 seam).
///
/// Monaco is bundled with the app (see `assets/monaco/`) and loaded from the
/// Flutter asset bundle, so the editor works with no network access. The
/// Flutter side keeps the text and only asks the editor for it on demand, so a
/// 2 MB body is not shipped over the bridge on every keystroke.
library;

import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart' show mapEquals;
import 'package:flutter/widgets.dart';
import 'package:webview_flutter/webview_flutter.dart';

import '../../design/tokens.dart';
import 'monaco_variables.dart';

/// Page wrapper for the bundled Monaco distribution. Declared as a directory
/// asset in pubspec.yaml; `vs/` is resolved relative to it.
const _monacoAsset = 'assets/monaco/index.html';

class MonacoController {
  _MonacoPaneState? _state;

  /// Whether a [MonacoPane] is currently mounted and attached to this
  /// controller. A detached controller has no editor to read from or write to.
  bool get isAttached => _state != null;

  Future<String> getValue() async => _state?.readValue() ?? '';
  Future<void> setValue(String text) async => _state?.writeValue(text);

  void _attach(_MonacoPaneState state) => _state = state;

  void _detach(_MonacoPaneState state) {
    if (identical(_state, state)) _state = null;
  }
}

class MonacoPane extends StatefulWidget {
  const MonacoPane({
    super.key,
    required this.text,
    this.language = 'plaintext',
    this.readOnly = false,
    this.controller,
    this.onReady,
    this.onChanged,
    this.variables = const {},
    this.graphqlSchema,
  });

  /// Whether this platform can host the editor.
  ///
  /// `webview_flutter` registers no implementation on Windows or Linux, and
  /// creating a [WebViewController] there throws. Callers must show a native
  /// text field instead when this is false.
  static bool get isSupported => WebViewPlatform.instance != null;

  final String text;
  final String language;
  final bool readOnly;
  final MonacoController? controller;
  final VoidCallback? onReady;
  final VoidCallback? onChanged;

  /// Display-only `{{name}}` previews for the hover provider and decorations.
  /// This never changes the edited text or send-time resolution.
  final Map<String, MonacoVariable> variables;

  /// Introspection payload for GraphQL completion; null disables schema hints.
  final Map<String, Object?>? graphqlSchema;

  @override
  State<MonacoPane> createState() => _MonacoPaneState();
}

class _MonacoPaneState extends State<MonacoPane> {
  late final WebViewController _web;
  bool _ready = false;
  String _applied = '';
  Brightness? _brightness;

  Brightness get _currentBrightness => _brightness ?? Brightness.dark;

  @override
  void initState() {
    super.initState();
    widget.controller?._attach(this);

    _web = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..addJavaScriptChannel(
        'HtkMonaco',
        onMessageReceived: (message) {
          if (message.message == 'ready') {
            _ready = true;
            writeValue(widget.text);
            unawaited(_applyVariables());
            unawaited(_applyGraphqlSchema());
            widget.onReady?.call();
          } else if (message.message == 'change') {
            widget.onChanged?.call();
          }
        },
      )
      ..setNavigationDelegate(
        NavigationDelegate(
          // The page defines `window.startEditor`, which creates the editor
          // once both Monaco and the language/read-only config are available.
          onPageFinished: (_) => _startEditor(),
          onWebResourceError: (error) {
            debugPrint(
              'Monaco failed to load (${error.errorType}): '
              '${error.description}',
            );
          },
        ),
      )
      ..loadFlutterAsset(_monacoAsset);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final next = HtkTheme.of(context).brightness;
    if (_brightness == next) return;
    _brightness = next;
    if (_ready) unawaited(_applyTheme());
  }

  Future<void> _startEditor() async {
    final config = jsonEncode({
      'language': widget.language,
      'readOnly': widget.readOnly,
      'theme': _currentBrightness == Brightness.light ? 'light' : 'dark',
    });
    await _web.runJavaScript(
      'window.startEditor && window.startEditor($config);',
    );
  }

  @override
  void didUpdateWidget(MonacoPane oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.controller != oldWidget.controller) {
      oldWidget.controller?._detach(this);
      widget.controller?._attach(this);
    }
    if (widget.text != oldWidget.text && widget.text != _applied && _ready) {
      writeValue(widget.text);
    }
    if (!mapEquals(widget.variables, oldWidget.variables) && _ready) {
      unawaited(_applyVariables());
    }
    if (!mapEquals(widget.graphqlSchema, oldWidget.graphqlSchema) && _ready) {
      unawaited(_applyGraphqlSchema());
    }
  }

  @override
  void dispose() {
    widget.controller?._detach(this);
    super.dispose();
  }

  Future<void> _applyVariables() async {
    final payload = buildMonacoVariablePayload(widget.variables.values);
    await _web.runJavaScript(
      'window.setVariables && window.setVariables(${jsonEncode(payload)});',
    );
  }

  Future<void> _applyGraphqlSchema() async {
    final schema = widget.graphqlSchema;
    if (schema == null) return;
    await _web.runJavaScript(
      'window.setGraphqlSchema && window.setGraphqlSchema(${jsonEncode(schema)});',
    );
  }

  Future<void> _applyTheme() async {
    final name = _currentBrightness == Brightness.light ? 'light' : 'dark';
    await _web.runJavaScript(
      'window.setTheme && window.setTheme(${jsonEncode(name)});',
    );
  }

  Future<void> writeValue(String text) async {
    _applied = text;
    if (!_ready) return;
    // `runJavaScript` takes a script string; jsonEncode handles escaping.
    await _web.runJavaScript('window.setValue(${jsonEncode(text)});');
  }

  Future<String> readValue() async {
    // Before the WebView reports ready, the Flutter-provided widget text is
    // the source of truth (and the value `onReady` will push to Monaco).
    if (!_ready) return widget.text;
    final result = await _web.runJavaScriptReturningResult('window.getValue()');
    return result is String ? result : result.toString();
  }

  @override
  Widget build(BuildContext context) {
    return WebViewWidget(controller: _web);
  }
}
