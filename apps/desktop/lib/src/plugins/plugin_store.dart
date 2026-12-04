/// JSON persistence for user plugins (`~/.htk/plugins.json`).
///
/// The file is local UI data, not a daemon document. Reads are deliberately
/// tolerant: a malformed file or entry loses that entry rather than breaking
/// the Settings page. Writes go through a temporary file and a rename so an
/// interrupted save cannot leave a half-written plugin list.
library;

import 'dart:convert';
import 'dart:io';

import 'plugin.dart';

/// `~/.htk/plugins.json`, with a working-directory fallback when the home
/// directory is unavailable (unusual outside tests).
String defaultPluginsPath({String? home}) {
  final resolved =
      home ??
      Platform.environment['HOME'] ??
      Platform.environment['USERPROFILE'];
  if (resolved == null || resolved.isEmpty) {
    return '${Directory.current.path}${Platform.pathSeparator}.htk'
        '${Platform.pathSeparator}plugins.json';
  }
  return '$resolved${Platform.pathSeparator}.htk'
      '${Platform.pathSeparator}plugins.json';
}

class PluginStore {
  PluginStore({String? path}) : path = path ?? defaultPluginsPath();

  /// Injectable so tests can point at a temporary file.
  final String path;

  /// Accepts either `{"plugins":[...]}` (the format this store writes) or a
  /// bare list. Missing or malformed entries are skipped.
  Future<List<Plugin>> load() async {
    final file = File(path);
    if (!await file.exists()) return const [];
    try {
      final decoded = jsonDecode(await file.readAsString());
      final rows = switch (decoded) {
        List() => decoded,
        Map() => decoded['plugins'],
        _ => null,
      };
      if (rows is! List) return const [];
      final plugins = <Plugin>[];
      final seen = <String>{};
      for (final row in rows) {
        final plugin = Plugin.fromJson(row);
        if (plugin == null || !seen.add(plugin.id)) continue;
        plugins.add(plugin);
      }
      return plugins;
    } on Object {
      return const [];
    }
  }

  /// Atomically replaces the file. Throws on failure so the editor can report
  /// a real error instead of silently losing the user's source.
  Future<void> save(List<Plugin> plugins) async {
    final file = File(path);
    await file.parent.create(recursive: true);
    final encoded = const JsonEncoder.withIndent('  ').convert({
      'version': 1,
      'plugins': [for (final plugin in plugins) plugin.toJson()],
    });
    final temporary = File('$path.tmp');
    await temporary.writeAsString(encoded, flush: true);
    try {
      await temporary.rename(path);
    } on FileSystemException {
      // Windows cannot always replace an existing file in one rename.
      if (await file.exists()) await file.delete();
      await temporary.rename(path);
    }
  }
}
