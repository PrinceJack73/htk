/// File naming and save helpers for the manual `export` plugin hook.
///
/// An export hook only returns text. The dialog asks the user to confirm a
/// filename and press Save; nothing here runs automatically, and no plugin code
/// is involved in choosing a path. [safePluginExportFilename] keeps the chosen
/// name inside the target directory and [writePluginExport] never clobbers an
/// existing file (it appends `-1`, `-2`, … instead).
library;

import 'dart:convert';
import 'dart:io';

/// Extension used when the export output gives no better hint.
const String pluginExportDefaultExtension = 'md';

/// Fallback filename when even the plugin/exchange labels produce nothing.
const String pluginExportFallbackName = 'plugin-export';

/// Suggested extension for an export hook's text output.
///
/// Detection is deliberately conservative and local: pretty-printed JSON is
/// recognised only when [jsonDecode] accepts it, HTML/XML by their opening
/// token, and CSV/TSV by a consistent delimiter across two or more lines.
/// Everything else that looks like Markdown gets `.md`; plain text gets `.txt`.
String pluginExportExtensionFor(String output) {
  final trimmed = output.trimLeft();
  if (trimmed.isEmpty) return pluginExportDefaultExtension;
  final lower = trimmed.toLowerCase();

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      jsonDecode(trimmed);
      return 'json';
    } on Object {
      // Not valid JSON; keep looking for a more useful extension.
    }
  }
  if (lower.startsWith('<!doctype html') || lower.startsWith('<html')) {
    return 'html';
  }
  if (lower.startsWith('<?xml')) return 'xml';
  if (lower.startsWith('---') && lower.contains(':')) return 'yaml';

  final delimiter = _csvDelimiter(trimmed);
  if (delimiter == '\t') return 'tsv';
  if (delimiter != null) return 'csv';

  if (_looksLikeMarkdown(trimmed)) return 'md';
  return 'txt';
}

String? _csvDelimiter(String text) {
  final lines = [
    for (final line in const LineSplitter().convert(text))
      if (line.trim().isNotEmpty) line,
  ];
  if (lines.length < 2) return null;
  for (final candidate in const [',', ';', '\t']) {
    final counts = [
      for (final line in lines.take(50)) _countOutsideQuotes(line, candidate),
    ];
    if (counts.first > 0 && counts.every((count) => count == counts.first)) {
      return candidate;
    }
  }
  return null;
}

int _countOutsideQuotes(String line, String delimiter) {
  var count = 0;
  var quoted = false;
  for (var i = 0; i < line.length; i++) {
    final char = line[i];
    if (char == '"') {
      quoted = !quoted;
    } else if (!quoted && char == delimiter) {
      count++;
    }
  }
  return count;
}

bool _looksLikeMarkdown(String text) {
  final lines = const LineSplitter().convert(text);
  for (final line in lines) {
    final trimmed = line.trimLeft();
    if (trimmed.startsWith('# ') ||
        trimmed.startsWith('## ') ||
        trimmed.startsWith('### ') ||
        trimmed.startsWith('```') ||
        trimmed.startsWith('| ') ||
        trimmed.startsWith('- ') ||
        trimmed.startsWith('* ')) {
      return true;
    }
  }
  return false;
}

/// A readable default filename for one export.
///
/// The output is used only to pick an extension. The name itself comes from the
/// plugin and exchange labels, so it is predictable, non-empty and safe to hand
/// to [writePluginExport].
String suggestedPluginExportFilename({
  required String pluginName,
  required String exchangeLabel,
  String output = '',
}) {
  final extension = pluginExportExtensionFor(output);
  final parts = [
    for (final value in [pluginName, exchangeLabel])
      if (pluginExportSlug(value).isNotEmpty) pluginExportSlug(value),
  ];
  final base = parts.isEmpty ? pluginExportFallbackName : parts.join('-');
  return safePluginExportFilename(
    '$base.$extension',
    fallbackExtension: extension,
  );
}

/// Lower-case, dash-separated text suitable for a filename.
String pluginExportSlug(String value) {
  return value
      .trim()
      .toLowerCase()
      .replaceAll(RegExp(r'[^a-z0-9]+'), '-')
      .replaceAll(RegExp('-{2,}'), '-')
      .replaceAll(RegExp(r'^[-]+|[-]+$'), '');
}

/// Make a user-edited filename safe to join onto a save directory.
///
/// Directory separators are removed (never treated as nested paths), control
/// characters and characters that are invalid on Windows are replaced, leading
/// dots and `..` components are stripped, and a missing extension is filled in
/// from [fallbackExtension]. The result is always a non-empty basename.
String safePluginExportFilename(
  String input, {
  String fallbackExtension = pluginExportDefaultExtension,
}) {
  var name = input.trim().replaceAll('\\', '/');
  name = name.split('/').last;
  name = name.replaceAll(RegExp(r'[\x00-\x1f\x7f<>:"|?*]'), '-');
  name = name.replaceAll(RegExp(r'\.{2,}'), '.');
  name = name.replaceAll(RegExp(r'\s+'), ' ').trim();
  name = name.replaceAll(RegExp(r'^[.]+'), '').trim();
  name = name.replaceAll(RegExp(r'[. ]+$'), '');
  if (name.isEmpty) name = pluginExportFallbackName;

  final extension = pluginExportSlug(fallbackExtension).isEmpty
      ? pluginExportDefaultExtension
      : pluginExportSlug(fallbackExtension);
  final dot = name.lastIndexOf('.');
  if (dot <= 0 || dot == name.length - 1) {
    name = '$name.$extension';
  }

  // Keep the basename well below common filesystem limits, preserving the
  // extension the user chose.
  const maxLength = 120;
  if (name.length > maxLength) {
    final extensionDot = name.lastIndexOf('.');
    final tail = extensionDot > 0 ? name.substring(extensionDot) : '';
    final base = extensionDot > 0 ? name.substring(0, extensionDot) : name;
    final room = maxLength - tail.length;
    name = '${base.substring(0, room < 1 ? 1 : room)}$tail';
  }
  return name;
}

/// The directory **Save** writes to when the caller does not inject one.
///
/// Matches the other desktop save actions: `~/Downloads` (created on demand)
/// with the home directory and system temp as fallbacks for sandboxed or
/// read-only environments.
String defaultPluginExportDirectory() {
  final environment = Platform.environment;
  final home = environment['HOME'] ?? environment['USERPROFILE'];
  if (home == null || home.isEmpty) return Directory.systemTemp.path;
  final downloads = '$home${Platform.pathSeparator}Downloads';
  try {
    Directory(downloads).createSync(recursive: true);
    return downloads;
  } on Object {
    return home;
  }
}

/// Write [contents] into [directory] and return the final path.
///
/// [filename] is sanitised with [safePluginExportFilename]. If the target
/// already exists, a numeric suffix is added instead of overwriting it. This is
/// synchronous so an explicit click has a single, testable completion point.
String writePluginExport({
  required String directory,
  required String filename,
  required String contents,
}) {
  final safeName = safePluginExportFilename(filename);
  final targetDirectory = Directory(directory)..createSync(recursive: true);
  final file = _availableFile(targetDirectory, safeName);
  file.writeAsStringSync(contents, flush: true);
  return file.path;
}

File _availableFile(Directory directory, String filename) {
  final dot = filename.lastIndexOf('.');
  final base = dot > 0 ? filename.substring(0, dot) : filename;
  final extension = dot > 0 ? filename.substring(dot) : '';
  var candidate = File('${directory.path}${Platform.pathSeparator}$filename');
  var index = 1;
  while (candidate.existsSync()) {
    candidate = File(
      '${directory.path}${Platform.pathSeparator}$base-$index$extension',
    );
    index++;
  }
  return candidate;
}
