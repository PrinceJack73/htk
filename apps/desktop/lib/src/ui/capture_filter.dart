/// Local, client-side filtering for the capture list.
///
/// The filter runs over the rows the screen currently holds (live rows or
/// daemon search results) so it composes with server-side search without
/// changing the daemon or the proto. Kept pure and dependency-free (apart
/// from the row model) so the dimensions, combinations and saved-view
/// serialisation are directly testable.
library;

import '../../data/capture_sample.dart';

/// Single-select request-method dimension.
///
/// [other] deliberately means "not one of the five named methods", which
/// includes HEAD, OPTIONS, CONNECT, TRACE and anything unexpected.
enum CaptureMethodFilter { any, get, post, put, patch, delete, other }

/// Single-select response-status class dimension.
enum CaptureStatusFilter { any, success, redirect, clientError, serverError }

extension CaptureMethodFilterLabel on CaptureMethodFilter {
  String get label => switch (this) {
    CaptureMethodFilter.any => 'Any',
    CaptureMethodFilter.get => 'GET',
    CaptureMethodFilter.post => 'POST',
    CaptureMethodFilter.put => 'PUT',
    CaptureMethodFilter.patch => 'PATCH',
    CaptureMethodFilter.delete => 'DELETE',
    CaptureMethodFilter.other => 'Other',
  };
}

extension CaptureStatusFilterLabel on CaptureStatusFilter {
  String get label => switch (this) {
    CaptureStatusFilter.any => 'Any',
    CaptureStatusFilter.success => '2xx',
    CaptureStatusFilter.redirect => '3xx',
    CaptureStatusFilter.clientError => '4xx',
    CaptureStatusFilter.serverError => '5xx',
  };

  /// Representative code used to colour the chip with the status palette.
  int get sampleStatus => switch (this) {
    CaptureStatusFilter.any => 0,
    CaptureStatusFilter.success => 200,
    CaptureStatusFilter.redirect => 300,
    CaptureStatusFilter.clientError => 400,
    CaptureStatusFilter.serverError => 500,
  };
}

/// A row plus its index in the unfiltered source list.
///
/// The index is what the daemon model's selection APIs take, so the screen can
/// keep using original indices while rendering a filtered list.
class IndexedCapture {
  const IndexedCapture(this.index, this.exchange);

  final int index;
  final CapturedExchange exchange;
}

/// How many exchanges in the active session carry one tag.
class CaptureTagCount {
  const CaptureTagCount({required this.tag, required this.count});

  /// Display spelling: the first spelling seen for this tag.
  final String tag;

  /// Number of exchanges carrying the tag, case-insensitively.
  final int count;

  /// Stable key for widgets and selection.
  String get key => normalizeTag(tag);
}

/// Normalise a tag for matching: trim and case-fold.
///
/// Tags are user-authored, so `Bug`, `bug` and ` bug ` all select the same
/// filter without changing the spelling stored in the annotation file.
String normalizeTag(String tag) => tag.trim().toLowerCase();

/// Whether two tag strings refer to the same tag.
bool sameTag(String a, String b) => normalizeTag(a) == normalizeTag(b);

/// Count tags across per-exchange tag lists.
///
/// Case-insensitive, preserving the first spelling seen and counting each tag
/// at most once per exchange. Sorted by label so the chip strip stays stable
/// while capture is live; counts still update as tags are edited.
List<CaptureTagCount> captureTagCounts(Iterable<Iterable<String>> tagLists) {
  final counts = <String, int>{};
  final labels = <String, String>{};
  for (final tags in tagLists) {
    final seen = <String>{};
    for (final raw in tags) {
      final tag = raw.trim();
      if (tag.isEmpty) continue;
      final key = normalizeTag(tag);
      if (!seen.add(key)) continue;
      counts[key] = (counts[key] ?? 0) + 1;
      labels.putIfAbsent(key, () => tag);
    }
  }
  final result = [
    for (final entry in counts.entries)
      CaptureTagCount(tag: labels[entry.key]!, count: entry.value),
  ];
  result.sort((a, b) {
    final byLabel = a.key.compareTo(b.key);
    return byLabel != 0 ? byLabel : a.tag.compareTo(b.tag);
  });
  return result;
}

/// The active filter set. Immutable; change it with [copyWith].
class CaptureFilter {
  const CaptureFilter({
    this.method = CaptureMethodFilter.any,
    this.status = CaptureStatusFilter.any,
    this.host = '',
    this.tags = const {},
  });

  final CaptureMethodFilter method;
  final CaptureStatusFilter status;

  /// Raw host text. Matching trims it and ignores case.
  final String host;

  /// Selected tags. Matching trims and ignores case; a row matches when it
  /// carries at least one selected tag (OR within the tag dimension).
  final Set<String> tags;

  String get hostTerm => host.trim();

  Iterable<String> get tagTerms =>
      tags.map((tag) => tag.trim()).where((tag) => tag.isNotEmpty);

  /// Whether any dimension would hide rows.
  bool get isActive =>
      method != CaptureMethodFilter.any ||
      status != CaptureStatusFilter.any ||
      hostTerm.isNotEmpty ||
      tagTerms.isNotEmpty;

  CaptureFilter copyWith({
    CaptureMethodFilter? method,
    CaptureStatusFilter? status,
    String? host,
    Set<String>? tags,
  }) => CaptureFilter(
    method: method ?? this.method,
    status: status ?? this.status,
    host: host ?? this.host,
    tags: tags ?? this.tags,
  );

  /// Remove every selected tag, leaving the other dimensions untouched.
  CaptureFilter clearTags() => copyWith(tags: const {});

  bool matches(
    CapturedExchange exchange, {
    Iterable<String> exchangeTags = const [],
  }) =>
      _matchesMethod(exchange.method) &&
      _matchesStatus(exchange.status) &&
      _matchesHost(exchange.host) &&
      _matchesTags(exchangeTags);

  bool _matchesMethod(String value) => _methodMatches(value, method);

  static bool _methodMatches(String value, CaptureMethodFilter filter) {
    return switch (filter) {
      CaptureMethodFilter.any => true,
      CaptureMethodFilter.get => _equalsIgnoreCase(value, 'GET'),
      CaptureMethodFilter.post => _equalsIgnoreCase(value, 'POST'),
      CaptureMethodFilter.put => _equalsIgnoreCase(value, 'PUT'),
      CaptureMethodFilter.patch => _equalsIgnoreCase(value, 'PATCH'),
      CaptureMethodFilter.delete => _equalsIgnoreCase(value, 'DELETE'),
      CaptureMethodFilter.other =>
        !_equalsIgnoreCase(value, 'GET') &&
            !_equalsIgnoreCase(value, 'POST') &&
            !_equalsIgnoreCase(value, 'PUT') &&
            !_equalsIgnoreCase(value, 'PATCH') &&
            !_equalsIgnoreCase(value, 'DELETE'),
    };
  }

  bool _matchesStatus(int value) => _statusMatches(value, status);

  static bool _statusMatches(int value, CaptureStatusFilter filter) {
    return switch (filter) {
      CaptureStatusFilter.any => true,
      CaptureStatusFilter.success => value >= 200 && value < 300,
      CaptureStatusFilter.redirect => value >= 300 && value < 400,
      CaptureStatusFilter.clientError => value >= 400 && value < 500,
      CaptureStatusFilter.serverError => value >= 500 && value < 600,
    };
  }

  bool _matchesHost(String value) =>
      _hostMatches(value, hostTerm.toLowerCase());

  static bool _hostMatches(String value, String term) {
    if (term.isEmpty) return true;
    if (_isAscii(term)) return _containsIgnoreCase(value, term);
    return value.toLowerCase().contains(term);
  }

  bool _matchesTags(Iterable<String> exchangeTags) {
    final selected = _selectedTagKeys();
    if (selected.isEmpty) return true;
    for (final tag in exchangeTags) {
      if (selected.contains(normalizeTag(tag))) return true;
    }
    return false;
  }

  Set<String> _selectedTagKeys() => {
    for (final tag in tagTerms) normalizeTag(tag),
  };

  /// Case-insensitive compare for the short, ASCII HTTP method names, without
  /// allocating an upper-case copy per row.
  static bool _equalsIgnoreCase(String value, String upper) {
    if (value.length != upper.length) return false;
    for (var i = 0; i < value.length; i++) {
      var code = value.codeUnitAt(i);
      if (code >= 0x61 && code <= 0x7a) code -= 0x20;
      if (code != upper.codeUnitAt(i)) return false;
    }
    return true;
  }

  static bool _isAscii(String value) {
    for (var i = 0; i < value.length; i++) {
      if (value.codeUnitAt(i) > 0x7f) return false;
    }
    return true;
  }

  /// Contains for a lower-case ASCII needle, folding ASCII case in the
  /// haystack. Hosts are DNS names in practice, so this avoids a lower-case
  /// allocation per row; non-ASCII terms fall back to [String.toLowerCase].
  static bool _containsIgnoreCase(String value, String lowerNeedle) {
    final needleLength = lowerNeedle.length;
    if (needleLength == 0) return true;
    final last = value.length - needleLength;
    for (var start = 0; start <= last; start++) {
      var matches = true;
      for (var i = 0; i < needleLength; i++) {
        var code = value.codeUnitAt(start + i);
        if (code >= 0x41 && code <= 0x5a) code += 0x20;
        if (code != lowerNeedle.codeUnitAt(i)) {
          matches = false;
          break;
        }
      }
      if (matches) return true;
    }
    return false;
  }

  /// Filter [rows] while preserving each row's source index.
  ///
  /// One pass, with the active dimensions hoisted out of the loop so a 50k-row
  /// list does not rebuild match state (or lower-case a host) per row.
  ///
  /// [tagsOf] resolves the tags carried by a row. It is only consulted when
  /// the tag dimension is active, so the common unfiltered case stays cheap.
  List<IndexedCapture> applyIndexed(
    List<CapturedExchange> rows, {
    Iterable<String> Function(CapturedExchange row)? tagsOf,
  }) {
    final result = <IndexedCapture>[];
    final methodFilter = method;
    final statusFilter = status;
    final term = hostTerm.toLowerCase();
    final checkHost = term.isNotEmpty;
    final asciiTerm = checkHost && _isAscii(term);
    final selectedTags = _selectedTagKeys();
    final tagResolver = tagsOf;
    // A tag selection without a resolver cannot match anything: no row has
    // observable tags.
    if (selectedTags.isNotEmpty && tagResolver == null) return const [];
    final checkTags = selectedTags.isNotEmpty;
    for (var index = 0; index < rows.length; index++) {
      final row = rows[index];
      if (!_methodMatches(row.method, methodFilter)) continue;
      if (!_statusMatches(row.status, statusFilter)) continue;
      if (checkHost &&
          !(asciiTerm
              ? _containsIgnoreCase(row.host, term)
              : row.host.toLowerCase().contains(term))) {
        continue;
      }
      if (checkTags) {
        var matched = false;
        for (final tag in tagResolver!(row)) {
          if (selectedTags.contains(normalizeTag(tag))) {
            matched = true;
            break;
          }
        }
        if (!matched) continue;
      }
      result.add(IndexedCapture(index, row));
    }
    return result;
  }

  /// Human summary used by saved views.
  String get summary {
    final parts = <String>[];
    if (method != CaptureMethodFilter.any) parts.add(method.label);
    if (status != CaptureStatusFilter.any) parts.add(status.label);
    if (hostTerm.isNotEmpty) parts.add('host ~ "$hostTerm"');
    final tags = tagTerms.toList()
      ..sort((a, b) => normalizeTag(a).compareTo(normalizeTag(b)));
    if (tags.isNotEmpty) parts.add('tags: ${tags.join(', ')}');
    return parts.isEmpty ? 'no filters' : parts.join(' · ');
  }

  Map<String, Object?> toJson() => {
    'method': method.name,
    'status': status.name,
    'host': host,
    'tags': tagTerms.toList(),
  };

  /// Tolerant of missing or unknown values so an older/newer views file never
  /// takes the whole list down.
  factory CaptureFilter.fromJson(Object? json) {
    if (json is! Map) return const CaptureFilter();
    return CaptureFilter(
      method: CaptureMethodFilter.values.firstWhere(
        (value) => value.name == json['method'],
        orElse: () => CaptureMethodFilter.any,
      ),
      status: CaptureStatusFilter.values.firstWhere(
        (value) => value.name == json['status'],
        orElse: () => CaptureStatusFilter.any,
      ),
      host: json['host'] is String ? json['host'] as String : '',
      tags: _parseTags(json['tags']),
    );
  }

  static Set<String> _parseTags(Object? raw) {
    if (raw is! List) return const {};
    final seen = <String>{};
    final tags = <String>{};
    for (final value in raw) {
      if (value is! String) continue;
      final tag = value.trim();
      if (tag.isEmpty) continue;
      if (seen.add(normalizeTag(tag))) tags.add(tag);
    }
    return tags;
  }

  static bool _sameTagSet(Set<String> a, Set<String> b) {
    if (identical(a, b)) return true;
    final left = {for (final tag in a) normalizeTag(tag)};
    final right = {for (final tag in b) normalizeTag(tag)};
    if (left.length != right.length) return false;
    for (final tag in left) {
      if (!right.contains(tag)) return false;
    }
    return true;
  }

  @override
  bool operator ==(Object other) =>
      other is CaptureFilter &&
      other.method == method &&
      other.status == status &&
      other.host == host &&
      _sameTagSet(other.tags, tags);

  @override
  int get hashCode => Object.hash(
    method,
    status,
    host,
    Object.hashAllUnordered(tags.map(normalizeTag)),
  );
}
