/// Per-exchange notes and tags, persisted separately from captures.
library;

import 'dart:convert';
import 'dart:io';

class ExchangeAnnotation {
  const ExchangeAnnotation({this.note = '', this.tags = const []});

  static const empty = ExchangeAnnotation();

  final String note;
  final List<String> tags;

  bool get isEmpty => note.trim().isEmpty && tags.isEmpty;

  ExchangeAnnotation copyWith({String? note, List<String>? tags}) =>
      ExchangeAnnotation(note: note ?? this.note, tags: tags ?? this.tags);

  Map<String, dynamic> toJson() => {'note': note, 'tags': tags};

  factory ExchangeAnnotation.fromJson(Object? raw) {
    if (raw is! Map) return empty;
    return ExchangeAnnotation(
      note: raw['note'] as String? ?? '',
      tags: [
        for (final tag in (raw['tags'] as List? ?? const []))
          if (tag is String && tag.trim().isNotEmpty) tag.trim(),
      ],
    );
  }
}

String annotationKey(String sessionId, String exchangeId) =>
    '$sessionId/$exchangeId';

String defaultAnnotationsPath({String? home}) {
  final resolved =
      home ??
      Platform.environment['HOME'] ??
      Platform.environment['USERPROFILE'];
  if (resolved == null || resolved.isEmpty) {
    return '${Directory.systemTemp.path}${Platform.pathSeparator}'
        'annotations.json';
  }
  return '$resolved${Platform.pathSeparator}.htk'
      '${Platform.pathSeparator}annotations.json';
}

class AnnotationStore {
  AnnotationStore({String? path}) : path = path ?? defaultAnnotationsPath();

  final String path;

  Future<Map<String, ExchangeAnnotation>> load() async {
    final file = File(path);
    if (!await file.exists()) return {};
    try {
      final decoded = jsonDecode(await file.readAsString());
      if (decoded is! Map) return {};
      final annotations = decoded['annotations'];
      if (annotations is! Map) return {};
      return {
        for (final entry in annotations.entries)
          if (entry.value is Map)
            '${entry.key}': ExchangeAnnotation.fromJson(entry.value),
      };
    } on Object {
      return {};
    }
  }

  Future<void> save(Map<String, ExchangeAnnotation> annotations) async {
    final file = File(path);
    await file.parent.create(recursive: true);
    await file.writeAsString(
      const JsonEncoder.withIndent('  ').convert({
        'annotations': {
          for (final entry in annotations.entries)
            if (!entry.value.isEmpty) entry.key: entry.value.toJson(),
        },
      }),
      flush: true,
    );
  }
}

/// Normalise a comma/space separated tag field and drop duplicates.
List<String> parseTags(String input) {
  final seen = <String>{};
  final tags = <String>[];
  for (final part in input.split(RegExp(r'[,\s]+'))) {
    final tag = part.trim();
    if (tag.isEmpty) continue;
    final key = tag.toLowerCase();
    if (seen.add(key)) tags.add(tag);
  }
  return tags;
}
