/// Device-local schema references attached to GraphQL requests.
///
/// Recent schema locations and per-request local file references live in
/// `~/.htk/graphql_schema_refs.json`, never inside the collection document.
/// Reads are tolerant of malformed or partial files; writes go through a temp
/// file and rename with a direct-write fallback.
library;

import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';

import '../platform/platform_paths.dart';

enum GraphqlSchemaLocationKind { file, url }

class GraphqlSchemaLocation {
  const GraphqlSchemaLocation({required this.kind, required this.location});

  final GraphqlSchemaLocationKind kind;
  final String location;

  String get displayName {
    final trimmed = location.trim();
    if (kind == GraphqlSchemaLocationKind.url) return trimmed;
    final normalized = trimmed.replaceAll('\\', '/');
    final parts = normalized.split('/').where((part) => part.isNotEmpty);
    return parts.isEmpty ? trimmed : parts.last;
  }

  @override
  bool operator ==(Object other) =>
      other is GraphqlSchemaLocation &&
      other.kind == kind &&
      other.location == location;

  @override
  int get hashCode => Object.hash(kind, location);

  @override
  String toString() => '${kind.name}:$location';
}

class GraphqlSchemaStore extends ChangeNotifier {
  GraphqlSchemaStore({String? path}) : path = path ?? defaultPath();

  static final GraphqlSchemaStore instance = GraphqlSchemaStore();

  static String defaultPath() {
    final directory = htkDataDirectory();
    return '$directory${Platform.pathSeparator}graphql_schema_refs.json';
  }

  final String path;

  final List<GraphqlSchemaLocation> _recent = [];
  final Map<String, String> _localFiles = {};
  Future<void>? _loadFuture;
  bool _loaded = false;

  List<GraphqlSchemaLocation> get recent => List.unmodifiable(_recent);

  bool get isLoaded => _loaded;

  Future<void> ensureLoaded() {
    if (_loaded) return Future.value();
    return _loadFuture ??= _load();
  }

  Future<void> _load() async {
    try {
      final file = File(path);
      if (await file.exists()) {
        final raw = await file.readAsString();
        if (raw.trim().isNotEmpty) {
          Object? decoded;
          try {
            decoded = jsonDecode(raw);
          } on Object {
            decoded = null;
          }
          if (decoded is Map) {
            final seen = <GraphqlSchemaLocation>{};
            final recent = decoded['recent'];
            if (recent is List) {
              for (final item in recent) {
                if (item is! Map) continue;
                final kindName = item['kind'];
                final location = item['location'];
                if (kindName is! String || location is! String) continue;
                final kind = switch (kindName) {
                  'file' => GraphqlSchemaLocationKind.file,
                  'url' => GraphqlSchemaLocationKind.url,
                  _ => null,
                };
                if (kind == null) continue;
                final trimmed = location.trim();
                if (trimmed.isEmpty) continue;
                final entry = GraphqlSchemaLocation(
                  kind: kind,
                  location: trimmed,
                );
                if (seen.add(entry)) _recent.add(entry);
              }
            }
            final files = decoded['request_files'];
            if (files is Map) {
              for (final entry in files.entries) {
                final id = '${entry.key}'.trim();
                final value = entry.value;
                if (id.isEmpty || value is! String) continue;
                final trimmed = value.trim();
                if (trimmed.isNotEmpty) _localFiles[id] = trimmed;
              }
            }
          }
        }
      }
    } on Object {
      // A corrupt or unreadable file only loses local history suggestions.
    }
    _loaded = true;
  }

  String? localFileFor(String requestId) {
    final value = _localFiles[requestId] ?? _localFiles[requestId.trim()];
    if (value == null || value.isEmpty) return null;
    return value;
  }

  Future<void> rememberRecent(GraphqlSchemaLocation location) async {
    await ensureLoaded();
    _recent.removeWhere((entry) => entry == location);
    _recent.insert(0, location);
    notifyListeners();
    await save();
  }

  Future<void> forgetRecent(GraphqlSchemaLocation location) async {
    await ensureLoaded();
    final before = _recent.length;
    _recent.removeWhere((entry) => entry == location);
    if (_recent.length == before) return;
    notifyListeners();
    await save();
  }

  Future<void> setLocalFile(String requestId, String path) async {
    await ensureLoaded();
    final id = requestId.trim();
    if (id.isEmpty) return;
    final value = path.trim();
    if (value.isEmpty) {
      await clearLocalFile(id);
      return;
    }
    if (_localFiles[id] == value) return;
    _localFiles[id] = value;
    notifyListeners();
    await save();
  }

  Future<void> clearLocalFile(String requestId) async {
    await ensureLoaded();
    final id = requestId.trim();
    if (id.isEmpty) return;
    final removed = _localFiles.remove(id);
    if (removed == null) return;
    notifyListeners();
    await save();
  }

  Future<void> save() async {
    await ensureLoaded();
    final document = const JsonEncoder.withIndent('  ').convert({
      'version': 1,
      'recent': [
        for (final entry in _recent)
          {'kind': entry.kind.name, 'location': entry.location},
      ],
      'request_files': Map<String, String>.from(_localFiles),
    });
    try {
      final file = File(path);
      await file.parent.create(recursive: true);
      final temp = File(
        '$path.tmp-${DateTime.now().microsecondsSinceEpoch}-$pid',
      );
      try {
        await temp.writeAsString(document, flush: true);
        await temp.rename(path);
      } on Object {
        try {
          if (await temp.exists()) await temp.delete();
        } on Object {
          // Ignore cleanup failure; the direct write below is authoritative.
        }
        await file.writeAsString(document, flush: true);
      }
    } on Object {
      // Persistence is best effort; the in-memory refs stay usable.
    }
  }
}
