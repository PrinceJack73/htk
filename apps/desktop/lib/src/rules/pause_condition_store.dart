/// Desktop-only persistence for breakpoint conditions.
///
/// Conditions cannot live in `rules.json`: the daemon parses known rule
/// fields only and drops everything else when it rewrites the document. They
/// are therefore stored beside the desktop's other local state and merged
/// back onto rules (and onto paused exchanges) by rule name.
library;

import 'dart:convert';
import 'dart:io';

import 'rules_model.dart';

String pauseConditionKey(String name) {
  final trimmed = name.trim();
  return trimmed.isEmpty ? 'Untitled rule' : trimmed;
}

String defaultPauseConditionsPath({String? home}) {
  final resolved =
      home ??
      Platform.environment['HOME'] ??
      Platform.environment['USERPROFILE'];
  if (resolved == null || resolved.isEmpty) {
    return '${Directory.systemTemp.path}${Platform.pathSeparator}'
        'pause_conditions.json';
  }
  return '$resolved${Platform.pathSeparator}.htk'
      '${Platform.pathSeparator}pause_conditions.json';
}

class PauseConditionStore {
  PauseConditionStore({String? path})
    : path = path ?? defaultPauseConditionsPath();

  final String path;

  Future<Map<String, PauseConditions>> load() async {
    final file = File(path);
    // Synchronous read: this is a tiny local file and loading it must not add
    // an event-loop turn before the rules editor renders.
    if (!file.existsSync()) return {};
    try {
      final decoded = jsonDecode(file.readAsStringSync());
      if (decoded is! Map) return {};
      final rules = decoded['rules'];
      if (rules is! Map) return {};
      return {
        for (final entry in rules.entries)
          if (entry.value is Map)
            '${entry.key}': PauseConditions.fromJson(
              Map<String, dynamic>.from(entry.value as Map),
            ),
      };
    } on Object {
      return {};
    }
  }

  Future<void> save(Map<String, PauseConditions> conditions) async {
    final file = File(path);
    await file.parent.create(recursive: true);
    await file.writeAsString(
      const JsonEncoder.withIndent('  ').convert({
        'rules': {
          for (final entry in conditions.entries)
            if (entry.value.isNotEmpty) entry.key: entry.value.toJson(),
        },
      }),
      flush: true,
    );
  }
}
