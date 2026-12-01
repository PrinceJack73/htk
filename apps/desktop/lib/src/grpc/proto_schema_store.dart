/// Shared gRPC proto schema selection.
///
/// The schema is process-wide so imported `.proto` files apply to every gRPC
/// and protobuf body view without threading a controller through each screen.
/// Live reflection, when it lands, can populate the same store.
library;

import 'package:flutter/foundation.dart';

import 'proto_schema.dart';

class ProtoSchemaStore extends ChangeNotifier {
  ProtoSchemaStore();

  static final ProtoSchemaStore instance = ProtoSchemaStore();

  ProtoSchema? _schema;
  String _message = '';
  String _sourceName = '';
  String _source = '';
  String _target = '';

  ProtoSchema? get schema => _schema;
  String get message => _message;
  String get sourceName => _sourceName;

  /// The raw `.proto` text, so the import dialog can reopen with its contents.
  String get source => _source;

  /// Last reflection target, so the dialog can prefill it next time.
  String get target => _target;
  bool get hasSchema => _schema != null;

  /// Sorted message names for pickers; top-level messages come first.
  List<String> get messageNames {
    final schema = _schema;
    if (schema == null) return const [];
    final names = schema.userMessages.map((m) => m.fullName).toList()..sort();
    final topLevel = <String>[];
    final nested = <String>[];
    for (final name in names) {
      if (_isTopLevel(schema, name)) {
        topLevel.add(name);
      } else {
        nested.add(name);
      }
    }
    return [...topLevel, ...nested];
  }

  String? get suggestedMessage {
    final schema = _schema;
    if (schema == null) return null;
    for (final message in schema.userMessages) {
      if (_isTopLevel(schema, message.fullName)) return message.fullName;
    }
    return schema.userMessages.firstOrNull?.fullName;
  }

  void apply(
    ProtoSchema schema,
    String message, {
    String sourceName = '',
    String source = '',
    String target = '',
  }) {
    final root = message.isEmpty ? null : schema.message(message);
    _schema = schema;
    _message = (root?.fullName ?? message).isEmpty
        ? (schema.messages.keys.firstOrNull ?? '')
        : (root?.fullName ?? message);
    _sourceName = sourceName;
    _source = source;
    _target = target;
    notifyListeners();
  }

  void selectMessage(String message) {
    if (_schema == null || message == _message) return;
    _message = message;
    notifyListeners();
  }

  void clear() {
    if (_schema == null) return;
    _schema = null;
    _message = '';
    _sourceName = '';
    _source = '';
    _target = '';
    notifyListeners();
  }

  static bool _isTopLevel(ProtoSchema schema, String fullName) {
    final message = schema.message(fullName);
    if (message != null) return message.parent.isEmpty;
    final prefix = schema.package.isEmpty ? '' : '${schema.package}.';
    final name = fullName.startsWith(prefix)
        ? fullName.substring(prefix.length)
        : fullName;
    return !name.contains('.');
  }
}
