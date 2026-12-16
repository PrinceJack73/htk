/// Named filter sets for the capture list, persisted as local JSON.
///
/// Deliberately no new packages and no daemon involvement: a tiny file under
/// `~/.htk/views.json` is enough for a handful of views. Reads and writes are
/// synchronous (the file is small) so widget tests with a temporary path stay
/// deterministic.
library;

import 'dart:convert';
import 'dart:io';

import '../platform/platform_paths.dart';
import 'capture_filter.dart';

/// One named filter set.
class SavedView {
  const SavedView({required this.name, required this.filter});

  final String name;
  final CaptureFilter filter;

  Map<String, Object?> toJson() => {'name': name, 'filter': filter.toJson()};

  /// Returns null for entries without a usable name.
  static SavedView? fromJson(Object? json) {
    if (json is! Map) return null;
    final name = json['name'];
    if (name is! String || name.trim().isEmpty) return null;
    return SavedView(
      name: name.trim(),
      filter: CaptureFilter.fromJson(json['filter']),
    );
  }
}

/// Loads and saves [SavedView]s.
///
/// [path] is injectable so tests can point at a temporary file. Any read or
/// write failure degrades to an empty list / a failed write instead of
/// breaking the capture screen.
class SavedViewsStore {
  SavedViewsStore({String? path}) : path = path ?? defaultPath();

  final String path;

  /// `~/.htk/views.json`, with a working-directory fallback when `HOME` is
  /// missing (unusual outside tests, but avoids a null dereference).
  static String defaultPath() {
    final home = userHomeDirectory;
    if (home != null && home.isNotEmpty) {
      return '$home${Platform.pathSeparator}.htk'
          '${Platform.pathSeparator}views.json';
    }
    return '${Directory.current.path}${Platform.pathSeparator}.htk'
        '${Platform.pathSeparator}views.json';
  }

  Future<List<SavedView>> load() async {
    try {
      final file = File(path);
      if (!file.existsSync()) return const [];
      final decoded = jsonDecode(file.readAsStringSync());
      if (decoded is! Map) return const [];
      final raw = decoded['views'];
      if (raw is! List) return const [];
      final views = <SavedView>[];
      for (final item in raw) {
        final view = SavedView.fromJson(item);
        if (view != null) views.add(view);
      }
      return views;
    } catch (_) {
      // Missing, unreadable or malformed: start with no saved views.
      return const [];
    }
  }

  /// Writes [views] atomically enough for a local UI preference file.
  /// Returns false when the directory or file could not be written.
  Future<bool> save(List<SavedView> views) async {
    try {
      final file = File(path);
      file.parent.createSync(recursive: true);
      final document = <String, Object?>{
        'version': 1,
        'views': [for (final view in views) view.toJson()],
      };
      file.writeAsStringSync(
        const JsonEncoder.withIndent('  ').convert(document),
        flush: true,
      );
      return true;
    } catch (_) {
      return false;
    }
  }
}
