/// Cross-platform filesystem locations for the desktop app.
///
/// macOS and Linux set `HOME`; Windows sets `USERPROFILE` (and optionally
/// `HOMEDRIVE`/`HOMEPATH`). The daemon and CLI accept either, so the desktop
/// resolves the same directory before reading tokens or writing local state.
library;

import 'dart:io';

/// Resolve the current user's home from [environment], or null when unset.
String? homeDirectoryFrom(Map<String, String> environment) {
  for (final key in const ['HOME', 'USERPROFILE']) {
    final value = environment[key]?.trim();
    if (value != null && value.isNotEmpty) return value;
  }
  final drive = environment['HOMEDRIVE']?.trim() ?? '';
  final path = environment['HOMEPATH']?.trim() ?? '';
  if (drive.isNotEmpty && path.isNotEmpty) return '$drive$path';
  return null;
}

/// The current user's home directory, or null when the environment omits it.
String? get userHomeDirectory => homeDirectoryFrom(Platform.environment);

/// `<home>/.htk`, falling back to `./.htk` when no home is available.
String htkDataDirectory({Map<String, String>? environment}) {
  final env = environment ?? Platform.environment;
  final home = homeDirectoryFrom(env);
  if (home == null) return '.htk';
  return '$home${Platform.pathSeparator}.htk';
}

/// `<home>/<name>`, or a relative `./<name>` without a home directory.
String homeChildPath(String name, {Map<String, String>? environment}) {
  final env = environment ?? Platform.environment;
  final home = homeDirectoryFrom(env);
  if (home == null) return name;
  return '$home${Platform.pathSeparator}$name';
}

/// `<home>/Downloads`, the preferred export destination on every desktop OS.
String downloadsDirectory({Map<String, String>? environment}) {
  final env = environment ?? Platform.environment;
  final home = homeDirectoryFrom(env);
  if (home == null) return 'Downloads';
  return '$home${Platform.pathSeparator}Downloads';
}
