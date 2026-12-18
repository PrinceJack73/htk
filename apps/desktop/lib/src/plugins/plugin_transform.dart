/// Opt-in API request/response transforms.
///
/// A transform is just the existing [runPluginHook] contract applied to the
/// parsed RequestSpec (before sending) or the decoded response (after the
/// daemon returns). The service is deliberately independent of Flutter widgets
/// and the plugin store: callers resolve the selected [Plugin]s, inject a
/// [PluginHookRunner], and keep all persistence decisions outside this file.
///
/// ## Request hook
///
/// Input:
///
/// ```json
/// {
///   "hook": "request",
///   "request": {
///     "method": "POST",
///     "url": "https://api.example.com/v1/items",
///     "headers": [{"name": "Content-Type", "value": "application/json"}],
///     "body": {"mode": "json", "text": "{\"a\":1}", "base64": ""}
///   }
/// }
/// ```
///
/// The hook returns a JSON object, either directly or under a `request` key.
/// Only `method`, `url`, `headers` and `body` are merged back into the
/// RequestSpec; `settings`, `auth` and `context_id` are never plugin-editable.
///
/// ## Response hook
///
/// Input:
///
/// ```json
/// {
///   "hook": "response",
///   "response": {
///     "status": 200,
///     "headers": [{"name": "content-type", "value": "application/json"}],
///     "bodyBase64": "eyJvayI6dHJ1ZX0=",
///     "contentType": "application/json"
///   }
/// }
/// ```
///
/// The hook may change `status`, `headers`, `bodyBase64` and `contentType`.
/// Trailers, duration, final URL, redirect count, protocol and transport error
/// are preserved from the real response.
///
/// Unlike the manual exchange hook, these inputs contain real request and
/// response data (including credentials). That is why selection is explicit per
/// request and why the Settings UI shows a warning.
library;

import 'dart:convert';
import 'dart:typed_data';

import '../api/api_history.dart';
import '../api/api_models.dart';
import 'plugin.dart';
import 'plugin_hook.dart';

/// Largest request/response body copied into a transform input.
const int pluginTransformMaxInputBodyBytes = 2 * 1024 * 1024;

/// Largest JSON string accepted from a hook. The WebView runner caps its own
/// output at 64 KiB, so staying below that keeps a valid JSON document intact.
const int pluginTransformMaxOutputChars = 60 * 1024;

/// Largest request/response body a hook may write back.
const int pluginTransformMaxBodyBytes = 32 * 1024;

const int pluginTransformMaxHeaderCount = 200;
const int pluginTransformMaxHeaderNameChars = 256;
const int pluginTransformMaxHeaderValueChars = 8192;
const int pluginTransformMaxUrlChars = 16 * 1024;
const int pluginTransformMaxMethodChars = 32;

const Set<String> _requestBodyModes = {
  'none',
  'raw',
  'json',
  'base64',
  'multipart',
  'graphql',
};

final RegExp _methodPattern = RegExp(r"^[A-Za-z!#$%&'*+\-.^_`|~0-9]+$");
final RegExp _headerNamePattern = RegExp(r"^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$");

/// A transform failed cleanly. [toString] is the user-facing message so the
/// workspace's existing `sendError` reset can display it unchanged.
class PluginTransformException implements Exception {
  const PluginTransformException(this.message);

  final String message;

  @override
  String toString() => message;
}

/// Run selected request/response plugins in order.
class PluginTransformService {
  const PluginTransformService({
    required this.runner,
    this.timeout = pluginHookDefaultTimeout,
  });

  final PluginHookRunner runner;

  /// Budget for each plugin. A chain of plugins therefore has a per-plugin
  /// timeout, matching the manual runner.
  final Duration timeout;

  /// Transform the parsed RequestSpec document.
  ///
  /// [plugins] must already be the explicitly selected, enabled plugins in
  /// execution order. The returned map is a new document; the input is not
  /// mutated.
  Future<Map<String, dynamic>> transformRequest({
    required Map<String, dynamic> document,
    required List<Plugin> plugins,
  }) async {
    if (plugins.isEmpty) return Map<String, dynamic>.from(document);
    var next = Map<String, dynamic>.from(document);
    for (final plugin in plugins) {
      final input = {'hook': requestHookId, 'request': _requestInput(next)};
      final payload = await _run(plugin, requestHookId, input);
      next = _applyRequest(next, payload, plugin.name);
    }
    return next;
  }

  /// Transform a decoded API response.
  ///
  /// [plugins] must already be the explicitly selected, enabled plugins in
  /// execution order. All response fields not named in the hook output survive.
  Future<ApiResponseView> transformResponse({
    required ApiResponseView response,
    required List<Plugin> plugins,
  }) async {
    if (plugins.isEmpty) return response;
    var next = response;
    for (final plugin in plugins) {
      final input = {'hook': responseHookId, 'response': _responseInput(next)};
      final payload = await _run(plugin, responseHookId, input);
      next = _applyResponse(next, payload, plugin.name);
    }
    return next;
  }

  Future<Map<String, dynamic>> _run(
    Plugin plugin,
    String hook,
    Map<String, Object?> input,
  ) async {
    final result = await runPluginHook(
      runner: runner,
      plugin: plugin,
      input: input,
      timeout: timeout,
      hook: hook,
    );
    if (!result.ok) {
      final timedOut = result.timedOut ? ' (timed out)' : '';
      throw PluginTransformException(
        'Plugin "${plugin.name}" $hook transform failed: '
        '${result.error ?? 'unknown error'}$timedOut',
      );
    }
    final output = result.output;
    if (output.length > pluginTransformMaxOutputChars) {
      throw PluginTransformException(
        'Plugin "${plugin.name}" $hook transform returned too much output '
        '(${output.length} characters; limit $pluginTransformMaxOutputChars).',
      );
    }
    Object? decoded;
    try {
      decoded = jsonDecode(output);
    } on Object catch (error) {
      throw PluginTransformException(
        'Plugin "${plugin.name}" $hook transform returned invalid JSON: '
        '$error',
      );
    }
    if (decoded is! Map) {
      throw PluginTransformException(
        'Plugin "${plugin.name}" $hook transform must return a JSON object.',
      );
    }
    final raw = Map<String, dynamic>.from(decoded);
    final nested = raw[hook];
    if (nested is Map) return Map<String, dynamic>.from(nested);
    if (nested != null) {
      throw PluginTransformException(
        'Plugin "${plugin.name}" $hook transform returned a non-object '
        '"$hook" value.',
      );
    }
    return raw;
  }

  // -------------------------------------------------------------------------
  // Request side
  // -------------------------------------------------------------------------

  Map<String, Object?> _requestInput(Map<String, dynamic> document) {
    final method = document['method'];
    final url = document['url'];
    final headers = document['headers'];
    final body = document['body'];
    if (method is! String || method.trim().isEmpty) {
      throw const PluginTransformException(
        'Request has no method to transform.',
      );
    }
    if (url is! String) {
      throw const PluginTransformException('Request has no URL to transform.');
    }
    if (headers is! List) {
      throw const PluginTransformException(
        'Request headers are not a list; refusing to transform.',
      );
    }
    final bodyMap = _asMap(body);
    if (bodyMap == null) {
      throw const PluginTransformException(
        'Request body is not an object; refusing to transform.',
      );
    }
    _checkInputBodySize(bodyMap, 'Request');
    return {
      'method': method,
      'url': url,
      'headers': _inputHeaders(headers, 'Request'),
      'body': bodyMap,
    };
  }

  Map<String, dynamic> _applyRequest(
    Map<String, dynamic> document,
    Map<String, dynamic> payload,
    String pluginName,
  ) {
    final next = Map<String, dynamic>.from(document);
    var changed = false;
    if (payload.containsKey('method')) {
      next['method'] = _outputMethod(payload['method'], pluginName);
      changed = true;
    }
    if (payload.containsKey('url')) {
      next['url'] = _outputUrl(payload['url'], pluginName);
      changed = true;
    }
    if (payload.containsKey('headers')) {
      next['headers'] = _outputHeaders(
        payload['headers'],
        pluginName,
        'request',
      );
      changed = true;
    }
    if (payload.containsKey('body')) {
      next['body'] = _outputRequestBody(
        payload['body'],
        _asMap(document['body']),
        pluginName,
      );
      changed = true;
    }
    if (!changed) {
      throw PluginTransformException(
        'Plugin "$pluginName" request transform returned no method, url, '
        'headers or body.',
      );
    }
    return next;
  }

  String _outputMethod(Object? raw, String pluginName) {
    if (raw is! String) {
      throw PluginTransformException(
        'Plugin "$pluginName" returned a non-string request method.',
      );
    }
    final method = raw.trim().toUpperCase();
    if (method.isEmpty ||
        method.length > pluginTransformMaxMethodChars ||
        !_methodPattern.hasMatch(method)) {
      throw PluginTransformException(
        'Plugin "$pluginName" returned an invalid HTTP method.',
      );
    }
    return method;
  }

  String _outputUrl(Object? raw, String pluginName) {
    if (raw is! String) {
      throw PluginTransformException(
        'Plugin "$pluginName" returned a non-string request URL.',
      );
    }
    if (raw.trim().isEmpty) {
      throw PluginTransformException(
        'Plugin "$pluginName" returned an empty request URL.',
      );
    }
    if (raw.length > pluginTransformMaxUrlChars) {
      throw PluginTransformException(
        'Plugin "$pluginName" returned a request URL longer than '
        '$pluginTransformMaxUrlChars characters.',
      );
    }
    if (raw.contains('\r') || raw.contains('\n')) {
      throw PluginTransformException(
        'Plugin "$pluginName" returned a request URL containing a newline.',
      );
    }
    return raw;
  }

  Map<String, dynamic> _outputRequestBody(
    Object? raw,
    Map<String, dynamic>? previous,
    String pluginName,
  ) {
    final map = _asMap(raw);
    if (map == null) {
      throw PluginTransformException(
        'Plugin "$pluginName" request body must be a JSON object.',
      );
    }
    final mode = map.containsKey('mode')
        ? map['mode']
        : previous?['mode'] ?? 'raw';
    if (mode is! String || !_requestBodyModes.contains(mode.toLowerCase())) {
      throw PluginTransformException(
        'Plugin "$pluginName" returned an unsupported request body mode.',
      );
    }
    final output = <String, dynamic>{'mode': mode.toLowerCase()};
    for (final key in const ['text', 'base64', 'graphql_variables']) {
      if (!map.containsKey(key)) continue;
      final value = map[key];
      if (value is! String) {
        throw PluginTransformException(
          'Plugin "$pluginName" returned a non-string request body "$key".',
        );
      }
      output[key] = value;
    }
    if (map.containsKey('multipart')) {
      output['multipart'] = _outputMultipart(map['multipart'], pluginName);
    } else if (previous?['multipart'] is Map && output['mode'] == 'multipart') {
      // A plugin that only changes text/base64 should not accidentally drop
      // the existing multipart fields.
      output['multipart'] = _outputMultipart(
        previous!['multipart'],
        pluginName,
      );
    }
    _checkOutputBodySize(output, pluginName, 'request');
    return output;
  }

  Map<String, dynamic> _outputMultipart(Object? raw, String pluginName) {
    final map = _asMap(raw);
    final fields = map?['fields'];
    if (fields is! List) {
      throw PluginTransformException(
        'Plugin "$pluginName" multipart body must contain a "fields" list.',
      );
    }
    if (fields.length > pluginTransformMaxHeaderCount) {
      throw PluginTransformException(
        'Plugin "$pluginName" returned too many multipart fields.',
      );
    }
    final cleaned = <Map<String, dynamic>>[];
    for (final field in fields) {
      final source = _asMap(field);
      if (source == null) {
        throw PluginTransformException(
          'Plugin "$pluginName" multipart fields must be objects.',
        );
      }
      final next = <String, dynamic>{};
      for (final key in const [
        'name',
        'value',
        'path',
        'filename',
        'content_type',
      ]) {
        if (!source.containsKey(key)) continue;
        final value = source[key];
        if (value is! String) {
          throw PluginTransformException(
            'Plugin "$pluginName" multipart field "$key" must be a string.',
          );
        }
        next[key] = value;
      }
      if ((next['name'] as String?)?.isEmpty ?? true) {
        throw PluginTransformException(
          'Plugin "$pluginName" multipart field is missing its name.',
        );
      }
      cleaned.add(next);
    }
    return {'fields': cleaned};
  }

  // -------------------------------------------------------------------------
  // Response side
  // -------------------------------------------------------------------------

  Map<String, Object?> _responseInput(ApiResponseView response) {
    if (response.body.length > pluginTransformMaxInputBodyBytes) {
      throw PluginTransformException(
        'Response body is too large for a response transform '
        '(${response.body.length} bytes; limit '
        '$pluginTransformMaxInputBodyBytes).',
      );
    }
    return {
      'status': response.status,
      'headers': [
        for (final header in response.headers)
          {'name': header.key, 'value': header.value},
      ],
      'bodyBase64': base64Encode(response.body),
      'contentType': response.headerValue('content-type') ?? '',
    };
  }

  ApiResponseView _applyResponse(
    ApiResponseView response,
    Map<String, dynamic> payload,
    String pluginName,
  ) {
    var changed = false;
    var status = response.status;
    var headers = response.headers;
    var body = response.body;
    String? contentType;

    if (payload.containsKey('status')) {
      final rawStatus = payload['status'];
      if (rawStatus is! int || rawStatus < 100 || rawStatus > 599) {
        throw PluginTransformException(
          'Plugin "$pluginName" response status must be an integer from '
          '100 to 599.',
        );
      }
      status = rawStatus;
      changed = true;
    }
    if (payload.containsKey('headers')) {
      headers = _outputResponseHeaders(payload['headers'], pluginName);
      changed = true;
    }
    if (payload.containsKey('bodyBase64')) {
      body = _outputResponseBody(payload['bodyBase64'], pluginName);
      changed = true;
    }
    if (payload.containsKey('contentType')) {
      final rawType = payload['contentType'];
      if (rawType is! String) {
        throw PluginTransformException(
          'Plugin "$pluginName" returned a non-string response contentType.',
        );
      }
      final type = rawType.trim();
      if (type.length > pluginTransformMaxHeaderValueChars ||
          type.contains('\r') ||
          type.contains('\n')) {
        throw PluginTransformException(
          'Plugin "$pluginName" returned an invalid response contentType.',
        );
      }
      contentType = type;
      changed = true;
    }
    if (!changed) {
      throw PluginTransformException(
        'Plugin "$pluginName" response transform returned no status, headers '
        'or bodyBase64.',
      );
    }
    if (contentType != null) {
      headers = [
        for (final header in headers)
          if (header.key.toLowerCase() != 'content-type') header,
        if (contentType.isNotEmpty)
          ApiKeyValue(key: 'Content-Type', value: contentType),
      ];
    }
    return ApiResponseView(
      status: status,
      headers: List.of(headers),
      trailers: response.trailers,
      redirectSetCookies: response.redirectSetCookies,
      body: body,
      durationMs: response.durationMs,
      finalUrl: response.finalUrl,
      redirectCount: response.redirectCount,
      protocol: response.protocol,
      error: response.error,
    );
  }

  List<ApiKeyValue> _outputResponseHeaders(Object? raw, String pluginName) {
    return [
      for (final pair in _parseHeaderPairs(raw, pluginName, 'response'))
        ApiKeyValue(key: pair.name, value: pair.value),
    ];
  }

  Uint8List _outputResponseBody(Object? raw, String pluginName) {
    if (raw is! String) {
      throw PluginTransformException(
        'Plugin "$pluginName" response bodyBase64 must be a string.',
      );
    }
    final trimmed = raw.trim();
    if (trimmed.length > pluginTransformMaxOutputChars) {
      throw PluginTransformException(
        'Plugin "$pluginName" returned a response body larger than '
        '$pluginTransformMaxBodyBytes bytes.',
      );
    }
    Uint8List bytes;
    try {
      bytes = base64Decode(trimmed);
    } on Object {
      throw PluginTransformException(
        'Plugin "$pluginName" response bodyBase64 is not valid base64.',
      );
    }
    if (bytes.length > pluginTransformMaxBodyBytes) {
      throw PluginTransformException(
        'Plugin "$pluginName" returned a response body larger than '
        '$pluginTransformMaxBodyBytes bytes.',
      );
    }
    return bytes;
  }

  // -------------------------------------------------------------------------
  // Shared validation
  // -------------------------------------------------------------------------

  List<Map<String, String>> _inputHeaders(List headers, String side) {
    final result = <Map<String, String>>[];
    for (final entry in headers) {
      final map = _asMap(entry);
      final name = map?['name'];
      final value = map?['value'];
      if (map == null || name is! String || value is! String) {
        throw PluginTransformException(
          '$side headers must all be {"name": string, "value": string}.',
        );
      }
      result.add({'name': name, 'value': value});
    }
    return result;
  }

  List<({String name, String value})> _parseHeaderPairs(
    Object? raw,
    String pluginName,
    String side,
  ) {
    final result = <({String name, String value})>[];
    void add(Object? name, Object? value) {
      if (name is! String || value is! String) {
        throw PluginTransformException(
          'Plugin "$pluginName" $side headers must have string names and '
          'values.',
        );
      }
      final trimmedName = name.trim();
      if (trimmedName.isEmpty ||
          trimmedName.length > pluginTransformMaxHeaderNameChars ||
          !_headerNamePattern.hasMatch(trimmedName)) {
        throw PluginTransformException(
          'Plugin "$pluginName" returned an invalid $side header name.',
        );
      }
      if (value.length > pluginTransformMaxHeaderValueChars) {
        throw PluginTransformException(
          'Plugin "$pluginName" returned a $side header value longer than '
          '$pluginTransformMaxHeaderValueChars characters.',
        );
      }
      if (value.contains('\r') || value.contains('\n')) {
        throw PluginTransformException(
          'Plugin "$pluginName" returned a $side header value containing a '
          'newline.',
        );
      }
      result.add((name: trimmedName, value: value));
    }

    if (raw is Map) {
      for (final entry in raw.entries) {
        add(entry.key, entry.value);
      }
    } else if (raw is List) {
      for (final entry in raw) {
        final map = _asMap(entry);
        if (map == null) {
          throw PluginTransformException(
            'Plugin "$pluginName" $side headers must be an object or a list '
            'of objects.',
          );
        }
        add(map['name'], map['value']);
      }
    } else {
      throw PluginTransformException(
        'Plugin "$pluginName" $side headers must be an object or a list of '
        'objects.',
      );
    }
    if (result.length > pluginTransformMaxHeaderCount) {
      throw PluginTransformException(
        'Plugin "$pluginName" returned more than '
        '$pluginTransformMaxHeaderCount $side headers.',
      );
    }
    return result;
  }

  List<Map<String, dynamic>> _outputHeaders(
    Object? raw,
    String pluginName,
    String side,
  ) {
    return [
      for (final pair in _parseHeaderPairs(raw, pluginName, side))
        {'name': pair.name, 'value': pair.value},
    ];
  }

  void _checkInputBodySize(Map<String, dynamic> body, String side) {
    final size = _jsonSize(body);
    if (size > pluginTransformMaxInputBodyBytes) {
      throw PluginTransformException(
        '$side body is too large for a transform ($size bytes; limit '
        '$pluginTransformMaxInputBodyBytes).',
      );
    }
  }

  void _checkOutputBodySize(
    Map<String, dynamic> body,
    String pluginName,
    String side,
  ) {
    final size = _jsonSize(body);
    if (size > pluginTransformMaxBodyBytes) {
      throw PluginTransformException(
        'Plugin "$pluginName" returned a $side body larger than '
        '$pluginTransformMaxBodyBytes bytes.',
      );
    }
  }

  int _jsonSize(Object? value) {
    try {
      return utf8.encode(jsonEncode(value)).length;
    } on Object {
      throw const PluginTransformException(
        'Transform input/output is not JSON-encodable.',
      );
    }
  }

  Map<String, dynamic>? _asMap(Object? value) {
    if (value is Map<String, dynamic>) return Map.of(value);
    if (value is Map) return Map<String, dynamic>.from(value);
    return null;
  }
}
