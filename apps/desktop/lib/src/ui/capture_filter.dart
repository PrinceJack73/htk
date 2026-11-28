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

/// The active filter set. Immutable; change it with [copyWith].
class CaptureFilter {
  const CaptureFilter({
    this.method = CaptureMethodFilter.any,
    this.status = CaptureStatusFilter.any,
    this.host = '',
  });

  final CaptureMethodFilter method;
  final CaptureStatusFilter status;

  /// Raw host text. Matching trims it and ignores case.
  final String host;

  String get hostTerm => host.trim();

  /// Whether any dimension would hide rows.
  bool get isActive =>
      method != CaptureMethodFilter.any ||
      status != CaptureStatusFilter.any ||
      hostTerm.isNotEmpty;

  CaptureFilter copyWith({
    CaptureMethodFilter? method,
    CaptureStatusFilter? status,
    String? host,
  }) => CaptureFilter(
    method: method ?? this.method,
    status: status ?? this.status,
    host: host ?? this.host,
  );

  bool matches(CapturedExchange exchange) =>
      _matchesMethod(exchange.method) &&
      _matchesStatus(exchange.status) &&
      _matchesHost(exchange.host);

  bool _matchesMethod(String value) {
    final upper = value.toUpperCase();
    return switch (method) {
      CaptureMethodFilter.any => true,
      CaptureMethodFilter.get => upper == 'GET',
      CaptureMethodFilter.post => upper == 'POST',
      CaptureMethodFilter.put => upper == 'PUT',
      CaptureMethodFilter.patch => upper == 'PATCH',
      CaptureMethodFilter.delete => upper == 'DELETE',
      CaptureMethodFilter.other =>
        upper != 'GET' &&
            upper != 'POST' &&
            upper != 'PUT' &&
            upper != 'PATCH' &&
            upper != 'DELETE',
    };
  }

  bool _matchesStatus(int value) => switch (status) {
    CaptureStatusFilter.any => true,
    CaptureStatusFilter.success => value >= 200 && value < 300,
    CaptureStatusFilter.redirect => value >= 300 && value < 400,
    CaptureStatusFilter.clientError => value >= 400 && value < 500,
    CaptureStatusFilter.serverError => value >= 500 && value < 600,
  };

  bool _matchesHost(String value) {
    final term = hostTerm.toLowerCase();
    return term.isEmpty || value.toLowerCase().contains(term);
  }

  /// Filter [rows] while preserving each row's source index.
  List<IndexedCapture> applyIndexed(List<CapturedExchange> rows) {
    final result = <IndexedCapture>[];
    for (var index = 0; index < rows.length; index++) {
      final row = rows[index];
      if (matches(row)) result.add(IndexedCapture(index, row));
    }
    return result;
  }

  /// Human summary used by saved views.
  String get summary {
    final parts = <String>[];
    if (method != CaptureMethodFilter.any) parts.add(method.label);
    if (status != CaptureStatusFilter.any) parts.add(status.label);
    if (hostTerm.isNotEmpty) parts.add('host ~ "$hostTerm"');
    return parts.isEmpty ? 'no filters' : parts.join(' · ');
  }

  Map<String, Object?> toJson() => {
    'method': method.name,
    'status': status.name,
    'host': host,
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
    );
  }

  @override
  bool operator ==(Object other) =>
      other is CaptureFilter &&
      other.method == method &&
      other.status == status &&
      other.host == host;

  @override
  int get hashCode => Object.hash(method, status, host);
}
