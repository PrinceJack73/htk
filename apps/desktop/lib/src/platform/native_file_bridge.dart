/// Native file picker and window file-drop bridge for the Windows and macOS runners.
///
/// Uses the `htk/files` method channel:
/// - Dart -> native `pickFile` opens the native file dialog and returns the
///   selected path (or null when cancelled).
/// - Native -> Dart `fileDropped` sends the dropped file paths, and
///   `fileDragActive` reports whether a file drag is hovering the window.
///
/// Other platforms fall back to the text path field until they provide a
/// native implementation.
library;

import 'dart:async';
import 'dart:io';

import 'package:flutter/services.dart';

class NativeFileBridge {
  NativeFileBridge({MethodChannel? channel})
    : _channel = channel ?? const MethodChannel(channelName) {
    _channel.setMethodCallHandler(_handleMethodCall);
  }

  static const String channelName = 'htk/files';
  static final NativeFileBridge instance = NativeFileBridge();

  final MethodChannel _channel;
  final StreamController<List<String>> _drops =
      StreamController<List<String>>.broadcast();
  final StreamController<bool> _dragActive = StreamController<bool>.broadcast();

  /// True when the running platform has a native file picker implementation.
  bool get isSupported => Platform.isWindows || Platform.isMacOS;

  /// File paths dropped onto the app window, in drop order.
  Stream<List<String>> get fileDrops => _drops.stream;

  /// Whether an OS file drag is currently hovering the window.
  Stream<bool> get dragActive => _dragActive.stream;

  /// Open the native file chooser and return the selected path, or null when
  /// cancelled/unavailable. [extensions] are bare extensions such as `yaml`.
  Future<String?> pickFile({
    String title = 'Select file',
    List<String> extensions = const [],
  }) async {
    if (!isSupported) return null;
    try {
      final result = await _channel.invokeMethod<String>('pickFile', {
        'title': title,
        'extensions': extensions,
      });
      final path = result?.trim() ?? '';
      return path.isEmpty ? null : path;
    } on MissingPluginException {
      return null;
    } on PlatformException {
      return null;
    }
  }

  Future<void> _handleMethodCall(MethodCall call) async {
    switch (call.method) {
      case 'fileDropped':
        final arguments = call.arguments;
        if (arguments is! List) return;
        final paths = [
          for (final item in arguments)
            if (item is String && item.trim().isNotEmpty) item.trim(),
        ];
        if (paths.isNotEmpty) _drops.add(List.unmodifiable(paths));
      case 'fileDragActive':
        final active = call.arguments;
        if (active is bool) _dragActive.add(active);
    }
  }
}
