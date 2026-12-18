/// Local environment and globals storage.
///
/// One JSON file per environment under `~/.htk/api-environments/<id>.json`,
/// plus `~/.htk/api-globals.json`. Writes go through a temp file and rename so
/// a crash cannot leave a half-written document. Reads are tolerant: a
/// malformed file is skipped (with a warning) instead of failing the page.
library;

import 'dart:convert';
import 'dart:io';

import '../platform/platform_paths.dart';
import 'api_models.dart';

class ApiEnvironmentStore {
  ApiEnvironmentStore({
    String? directory,
    String? globalsPath,
    String? activePath,
  }) : directory = directory ?? defaultDirectory(),
       globalsPath = globalsPath ?? defaultGlobalsPath(),
       activePath =
           activePath ??
           '${File(globalsPath ?? defaultGlobalsPath()).parent.path}'
               '${Platform.pathSeparator}api-active-environment.json';

  final String directory;
  final String globalsPath;

  /// Stores the selected environment id independently of the environment
  /// documents so the same environment is active after an app restart.
  final String activePath;

  /// `~/.htk/api-environments`, with a working-directory fallback when HOME is
  /// unavailable.
  static String defaultDirectory() {
    final home = userHomeDirectory;
    if (home != null && home.isNotEmpty) {
      return '$home${Platform.pathSeparator}.htk'
          '${Platform.pathSeparator}api-environments';
    }
    return '${Directory.current.path}${Platform.pathSeparator}.htk'
        '${Platform.pathSeparator}api-environments';
  }

  static String defaultGlobalsPath() {
    final home = userHomeDirectory;
    if (home != null && home.isNotEmpty) {
      return '$home${Platform.pathSeparator}.htk'
          '${Platform.pathSeparator}api-globals.json';
    }
    return '${Directory.current.path}${Platform.pathSeparator}.htk'
        '${Platform.pathSeparator}api-globals.json';
  }

  String pathFor(String id) =>
      '$directory${Platform.pathSeparator}${_fileStem(id)}.json';

  /// Load every environment, sorted by name. Broken files are reported and
  /// skipped.
  Future<List<ApiEnvironment>> loadAll({List<String>? warnings}) async {
    final result = <ApiEnvironment>[];
    try {
      final dir = Directory(directory);
      if (!dir.existsSync()) return result;
      final files = dir
          .listSync()
          .whereType<File>()
          .where((file) => file.path.endsWith('.json'))
          .toList();
      for (final file in files) {
        try {
          final decoded = jsonDecode(file.readAsStringSync());
          var environment = ApiEnvironment.fromJson(
            decoded,
            warnings: warnings,
          );
          // The filename is the stable id when the document lost its own.
          if (_stringField(decoded, 'id') == null) {
            environment = ApiEnvironment(
              id: _idFromFile(file),
              name: environment.name,
              variables: environment.variables,
            );
          }
          result.add(environment);
        } catch (error) {
          warnings?.add(
            'Skipped environment ${file.uri.pathSegments.last}: $error',
          );
        }
      }
    } catch (error) {
      warnings?.add('Could not read environments: $error');
    }
    result.sort((a, b) => a.name.toLowerCase().compareTo(b.name.toLowerCase()));
    return result;
  }

  Future<bool> save(
    ApiEnvironment environment, {
    List<String>? warnings,
  }) async {
    try {
      final file = File(pathFor(environment.id));
      file.parent.createSync(recursive: true);
      _writeAtomic(
        file,
        const JsonEncoder.withIndent('  ').convert(environment.toJson()),
      );
      return true;
    } catch (error) {
      warnings?.add('Could not save environment "${environment.name}": $error');
      return false;
    }
  }

  Future<bool> delete(String id, {List<String>? warnings}) async {
    try {
      final file = File(pathFor(id));
      if (file.existsSync()) file.deleteSync();
      return true;
    } catch (error) {
      warnings?.add('Could not delete environment: $error');
      return false;
    }
  }

  Future<ApiGlobals> loadGlobals({List<String>? warnings}) async {
    try {
      final file = File(globalsPath);
      if (!file.existsSync()) return ApiGlobals();
      return ApiGlobals.fromJson(
        jsonDecode(file.readAsStringSync()),
        warnings: warnings,
      );
    } catch (error) {
      warnings?.add('Could not read globals: $error');
      return ApiGlobals();
    }
  }

  Future<bool> saveGlobals(ApiGlobals globals, {List<String>? warnings}) async {
    try {
      final file = File(globalsPath);
      file.parent.createSync(recursive: true);
      _writeAtomic(
        file,
        const JsonEncoder.withIndent('  ').convert(globals.toJson()),
      );
      return true;
    } catch (error) {
      warnings?.add('Could not save globals: $error');
      return false;
    }
  }

  /// Whether an active-environment selection has ever been saved.
  bool hasActiveEnvironmentRecord() => File(activePath).existsSync();

  /// Id of the environment selected last, or null when none is active.
  Future<String?> loadActiveEnvironmentId({List<String>? warnings}) async {
    try {
      final file = File(activePath);
      if (!file.existsSync()) return null;
      final decoded = jsonDecode(file.readAsStringSync());
      if (decoded is! Map) return null;
      final id =
          decoded['environment_id'] ??
          decoded['environmentId'] ??
          decoded['id'];
      if (id is String && id.trim().isNotEmpty) return id.trim();
      return null;
    } catch (error) {
      warnings?.add('Could not read the active environment: $error');
      return null;
    }
  }

  /// Persist the selected environment id (or null for no environment).
  Future<bool> saveActiveEnvironmentId(
    String? environmentId, {
    List<String>? warnings,
  }) async {
    try {
      final file = File(activePath);
      file.parent.createSync(recursive: true);
      _writeAtomic(
        file,
        const JsonEncoder.withIndent('  ')
            .convert({'version': 1, 'environment_id': environmentId}),
      );
      return true;
    } catch (error) {
      warnings?.add('Could not save the active environment: $error');
      return false;
    }
  }

  static void _writeAtomic(File file, String contents) {
    final temp = File('${file.path}.tmp');
    temp.writeAsStringSync(contents, flush: true);
    temp.renameSync(file.path);
  }

  static String _fileStem(String id) {
    final safe = id.replaceAll(RegExp(r'[^A-Za-z0-9._-]'), '_');
    return safe.isEmpty ? 'environment' : safe;
  }

  static String _idFromFile(File file) {
    final name = file.uri.pathSegments.last;
    return name.endsWith('.json') ? name.substring(0, name.length - 5) : name;
  }

  static String? _stringField(Object? decoded, String key) {
    if (decoded is! Map) return null;
    final value = decoded[key];
    return value is String && value.isNotEmpty ? value : null;
  }
}
