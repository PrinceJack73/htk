/// Loads a GraphQL schema from an SDL/introspection document, local file or URL.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import '../platform/platform_paths.dart';
import 'schema.dart';
import 'sdl.dart';

typedef GraphqlSchemaTextFetcher = Future<String> Function(Uri uri);
typedef GraphqlSchemaIntrospector = Future<GraphqlSchema> Function(String url);

const int _maxSchemaBytes = 5 * 1024 * 1024;
const Duration _urlTimeout = Duration(seconds: 10);

class GraphqlSchemaLoader {
  const GraphqlSchemaLoader({this.fetchText, this.readFile, this.introspect});

  final GraphqlSchemaTextFetcher? fetchText;
  final Future<String> Function(String path)? readFile;
  final GraphqlSchemaIntrospector? introspect;

  /// Parses an SDL document or a JSON introspection response.
  Future<GraphqlSchema> loadDocumentText(String text) async {
    var trimmed = text;
    while (true) {
      final next = trimmed.replaceFirst(RegExp(r'^\uFEFF'), '').trim();
      if (next == trimmed) break;
      trimmed = next;
    }
    if (trimmed.isEmpty) {
      throw const GraphqlSchemaException('The schema document is empty.');
    }
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      Object? decoded;
      var isJson = false;
      try {
        decoded = jsonDecode(trimmed);
        isJson = true;
      } on FormatException catch (error) {
        try {
          return parseGraphqlSdl(trimmed);
        } on GraphqlSchemaException catch (sdlError) {
          throw GraphqlSchemaException(
            'The schema document is not valid JSON (${error.message}) or '
            'valid GraphQL SDL (${sdlError.message})',
          );
        }
      }
      if (isJson) {
        try {
          return GraphqlSchema.fromIntrospection(decoded);
        } on GraphqlSchemaException catch (introspectionError) {
          try {
            return parseGraphqlSdl(trimmed);
          } on GraphqlSchemaException catch (sdlError) {
            throw GraphqlSchemaException(
              'The JSON document is not a GraphQL introspection response '
              '(${introspectionError.message}) and is not valid GraphQL SDL '
              '(${sdlError.message})',
            );
          }
        } on Object catch (error) {
          throw GraphqlSchemaException(
            'Could not read the JSON introspection response: $error',
          );
        }
      }
    }
    try {
      return parseGraphqlSdl(trimmed);
    } on GraphqlSchemaException {
      rethrow;
    } on Object catch (error) {
      throw GraphqlSchemaException(
        'Could not parse the GraphQL schema document: $error',
      );
    }
  }

  /// Reads and parses a local SDL or JSON schema file.
  Future<GraphqlSchema> loadFile(String path) async {
    final trimmed = path.trim();
    if (trimmed.isEmpty) {
      throw const GraphqlSchemaException('Enter a GraphQL schema file path.');
    }
    final expanded = _expandHome(trimmed);
    String content;
    try {
      final reader = readFile;
      if (reader != null) {
        content = await reader(expanded);
      } else {
        final file = File(expanded);
        if (!await file.exists()) {
          throw GraphqlSchemaException(
            'GraphQL schema file not found: $trimmed.',
          );
        }
        final length = await file.length();
        if (length > _maxSchemaBytes) {
          throw GraphqlSchemaException(
            'GraphQL schema file is larger than 5 MB: $trimmed.',
          );
        }
        content = await file.readAsString();
      }
    } on GraphqlSchemaException {
      rethrow;
    } on FileSystemException catch (error) {
      throw GraphqlSchemaException(
        'Could not read GraphQL schema file "$trimmed": '
        '${error.message.isEmpty ? error : error.message}.',
      );
    } on Object catch (error) {
      throw GraphqlSchemaException(
        'Could not read GraphQL schema file "$trimmed": $error',
      );
    }
    if (content.length > _maxSchemaBytes ||
        utf8.encode(content).length > _maxSchemaBytes) {
      throw GraphqlSchemaException(
        'GraphQL schema file is larger than 5 MB: $trimmed.',
      );
    }
    try {
      return await loadDocumentText(content);
    } on GraphqlSchemaException catch (error) {
      throw GraphqlSchemaException(
        'Could not load GraphQL schema file "$trimmed": ${error.message}',
      );
    }
  }

  /// Fetches a schema document from [url], falling back to introspection.
  Future<GraphqlSchema> loadUrl(String url) async {
    final trimmed = url.trim();
    final uri = Uri.tryParse(trimmed);
    if (trimmed.isEmpty ||
        uri == null ||
        !(uri.scheme == 'http' || uri.scheme == 'https') ||
        uri.host.isEmpty) {
      throw const GraphqlSchemaException(
        'Enter a valid GraphQL schema URL (http or https).',
      );
    }
    String body;
    try {
      final fetcher = fetchText;
      if (fetcher != null) {
        body = await fetcher(uri).timeout(_urlTimeout);
      } else {
        body = await fetchTextHttp(uri);
      }
    } on GraphqlSchemaException {
      rethrow;
    } on TimeoutException {
      throw const GraphqlSchemaException(
        'Timed out fetching the GraphQL schema URL after 10 seconds.',
      );
    } on Object catch (error) {
      throw GraphqlSchemaException(
        'Could not fetch the GraphQL schema URL "$trimmed": $error',
      );
    }
    if (utf8.encode(body).length > _maxSchemaBytes) {
      throw const GraphqlSchemaException(
        'The schema response is larger than 5 MB.',
      );
    }

    GraphqlSchemaException? documentError;
    try {
      return await loadDocumentText(body);
    } on GraphqlSchemaException catch (error) {
      documentError = error;
    }

    final introspector = introspect;
    if (introspector != null) {
      try {
        return await introspector(trimmed).timeout(_urlTimeout);
      } on GraphqlSchemaException catch (error) {
        throw GraphqlSchemaException(
          'That URL did not return a schema document, and introspecting it '
          'failed: ${error.message}',
        );
      } on TimeoutException {
        throw const GraphqlSchemaException(
          'That URL did not return a schema document, and introspecting it '
          'failed: timed out.',
        );
      } on Object catch (error) {
        throw GraphqlSchemaException(
          'That URL did not return a schema document, and introspecting it '
          'failed: $error',
        );
      }
    }
    throw GraphqlSchemaException(
      'That URL did not return a schema document: ${documentError.message}',
    );
  }

  Future<String> fetchTextHttp(Uri uri) async {
    final client = HttpClient()..connectionTimeout = _urlTimeout;
    try {
      final request = await client.getUrl(uri).timeout(_urlTimeout);
      request.followRedirects = true;
      request.maxRedirects = 5;
      request.headers.set(
        HttpHeaders.acceptHeader,
        'application/graphql-response+json, application/graphql, '
        'application/json, text/plain, */*',
      );
      final response = await request.close().timeout(_urlTimeout);
      if (response.statusCode < 200 || response.statusCode >= 300) {
        try {
          await response.drain<void>();
        } catch (_) {
          // The status is the useful error even if draining fails.
        }
        throw GraphqlSchemaException(
          'The schema URL returned HTTP ${response.statusCode}.',
        );
      }
      final builder = BytesBuilder(copy: false);
      await for (final chunk in response.timeout(_urlTimeout)) {
        builder.add(chunk);
        if (builder.length > _maxSchemaBytes) {
          throw const GraphqlSchemaException(
            'The schema response is larger than 5 MB.',
          );
        }
      }
      return utf8.decode(builder.takeBytes(), allowMalformed: true);
    } finally {
      client.close(force: true);
    }
  }

  String _expandHome(String path) {
    final home = userHomeDirectory;
    if (path == '~' && home != null && home.isNotEmpty) return home;
    if ((path.startsWith('~/') || path.startsWith(r'~\')) &&
        home != null &&
        home.isNotEmpty) {
      return '$home${Platform.pathSeparator}${path.substring(2)}';
    }
    return path;
  }
}
