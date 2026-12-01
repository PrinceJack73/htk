import 'dart:io';
import 'dart:typed_data';

import 'package:path_provider/path_provider.dart';
import 'package:share_plus/share_plus.dart';

/// Writes [bytes] under [fileName] and returns the absolute path.
///
/// Injected in tests so no platform channel or real share sheet is required.
typedef HarFileWriter = Future<String> Function(
  String fileName,
  Uint8List bytes,
);

/// Opens the system share sheet for a written HAR [path].
typedef HarFileSharer = Future<void> Function(String path, String subject);

/// Writes a HAR to the app's temporary directory, ready for sharing.
Future<String> writeHarToTemp(String fileName, Uint8List bytes) async {
  final directory = await getTemporaryDirectory();
  final file = File('${directory.path}${Platform.pathSeparator}$fileName');
  await file.writeAsBytes(bytes, flush: true);
  return file.path;
}

/// Opens the native share sheet with the HAR file attached.
Future<void> shareHarFile(String path, String subject) async {
  await SharePlus.instance.share(
    ShareParams(
      files: [XFile(path, mimeType: 'application/json')],
      subject: subject,
    ),
  );
}

/// A safe, descriptive `.har` file name for [sessionName].
String harFileName(String sessionName, {String fallback = 'session'}) {
  final cleaned = sessionName
      .trim()
      .replaceAll(RegExp(r'[^A-Za-z0-9._-]+'), '-')
      .replaceAll(RegExp(r'-+'), '-')
      .replaceAll(RegExp(r'^-+|-+$'), '');
  final base = cleaned.isEmpty ? fallback : cleaned;
  return base.toLowerCase().endsWith('.har') ? base : '$base.har';
}
