/// Monaco editor hosted in a WKWebView (S5 seam).
///
/// Monaco is loaded from a CDN for the spike; production must bundle it (the
/// editor should work offline). The Flutter side keeps the text and only asks
/// the editor for it on demand, so a 2 MB body is not shipped over the bridge
/// on every keystroke.
library;

import 'dart:convert';

import 'package:flutter/widgets.dart';
import 'package:webview_flutter/webview_flutter.dart';

class MonacoController {
  _MonacoPaneState? _state;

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
  });

  final String text;
  final String language;
  final bool readOnly;
  final MonacoController? controller;
  final VoidCallback? onReady;
  final VoidCallback? onChanged;

  @override
  State<MonacoPane> createState() => _MonacoPaneState();
}

class _MonacoPaneState extends State<MonacoPane> {
  late final WebViewController _web;
  bool _ready = false;
  String _applied = '';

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
            widget.onReady?.call();
          } else if (message.message == 'change') {
            widget.onChanged?.call();
          }
        },
      )
      ..loadHtmlString(_html(language: widget.language, readOnly: widget.readOnly));
  }

  @override
  void didUpdateWidget(MonacoPane oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.controller != oldWidget.controller) {
      oldWidget.controller?._detach(this);
      widget.controller?._attach(this);
    }
    if (widget.text != oldWidget.text &&
        widget.text != _applied &&
        _ready) {
      writeValue(widget.text);
    }
  }

  @override
  void dispose() {
    widget.controller?._detach(this);
    super.dispose();
  }

  Future<void> writeValue(String text) async {
    if (!_ready) return;
    _applied = text;
    // `runJavaScript` takes a script string; jsonEncode handles escaping.
    await _web.runJavaScript('window.setValue(${jsonEncode(text)});');
  }

  Future<String> readValue() async {
    if (!_ready) return _applied;
    final result = await _web.runJavaScriptReturningResult('window.getValue()');
    return result is String ? result : result.toString();
  }

  @override
  Widget build(BuildContext context) {
    return WebViewWidget(controller: _web);
  }
}

String _html({required String language, required bool readOnly}) {
  final readOnlyJs = readOnly ? 'true' : 'false';
  return '''
<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body, #editor { margin: 0; height: 100%; width: 100%; background: #0A0B0D; }
  .monaco-editor, .monaco-editor-background { background-color: #0A0B0D !important; }
</style>
</head>
<body>
<div id="editor"></div>
<script src="https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs/loader.js"></script>
<script>
  require.config({ paths: { vs: 'https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs' } });
  require(['vs/editor/editor.main'], function () {
    monaco.editor.defineTheme('htk', {
      base: 'vs-dark',
      inherit: true,
      rules: [
        { token: 'string.key.json', foreground: '6EA8FE' },
        { token: 'string.value.json', foreground: 'C8F751' },
        { token: 'number', foreground: 'F5B65C' }
      ],
      colors: { 'editor.background': '#0A0B0D', 'editorLineNumber.foreground': '#3A3F47' }
    });
    const editor = monaco.editor.create(document.getElementById('editor'), {
      value: '',
      language: ${jsonEncode(language)},
      theme: 'htk',
      readOnly: $readOnlyJs,
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize: 12.5,
      fontFamily: 'JetBrainsMono, Menlo, monospace',
      lineNumbers: 'on',
      scrollBeyondLastLine: false,
      wordWrap: 'off'
    });
    let timer = null;
    editor.onDidChangeModelContent(function () {
      clearTimeout(timer);
      timer = setTimeout(function () { HtkMonaco.postMessage('change'); }, 350);
    });
    window.setValue = function (text) {
      const position = editor.getPosition();
      editor.setValue(text);
      if (position) editor.setPosition(position);
    };
    window.getValue = function () { return editor.getValue(); };
    HtkMonaco.postMessage('ready');
  });
</script>
</body>
</html>
''';
}
