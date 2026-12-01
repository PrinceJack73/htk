/// Pure code-snippet generators for a captured request.
///
/// Snippets intentionally use the captured values as-is (including request
/// bodies) because they are copied locally for the developer's own use. The
/// share-report path is the one that redacts credentials.
library;

import 'dart:convert';

import 'capture_actions.dart';

enum SnippetFormat {
  curl('cURL'),
  httpie('HTTPie'),
  fetch('JavaScript fetch'),
  pythonRequests('Python requests'),
  pythonHttpx('Python httpx'),
  go('Go'),
  rust('Rust reqwest'),
  raw('Raw HTTP'),
  pytest('pytest'),
  jest('Jest'),
  goTest('Go test');

  const SnippetFormat(this.label);

  final String label;

  bool get isTest =>
      this == SnippetFormat.pytest ||
      this == SnippetFormat.jest ||
      this == SnippetFormat.goTest;
}

class SnippetRequest {
  const SnippetRequest({
    required this.method,
    required this.url,
    this.headers = const {},
    this.body,
    this.status = 0,
  });

  final String method;
  final String url;
  final Map<String, String> headers;
  final String? body;
  final int status;

  String get _method => method.toUpperCase();
  String get _body => body ?? '';
  bool get _hasBody => _body.isNotEmpty;

  List<MapEntry<String, String>> get snippetHeaders {
    return [
      for (final entry in headers.entries)
        if (entry.key.isNotEmpty &&
            !entry.key.startsWith(':') &&
            !curlSkippedHeaders.contains(entry.key.toLowerCase()))
          entry,
    ];
  }
}

String buildSnippet(SnippetFormat format, SnippetRequest request) {
  return switch (format) {
    SnippetFormat.curl => _curl(request),
    SnippetFormat.httpie => _httpie(request),
    SnippetFormat.fetch => _fetch(request),
    SnippetFormat.pythonRequests => _python(request, 'requests'),
    SnippetFormat.pythonHttpx => _python(request, 'httpx'),
    SnippetFormat.go => _go(request),
    SnippetFormat.rust => _rust(request),
    SnippetFormat.raw => _raw(request),
    SnippetFormat.pytest => _pytest(request),
    SnippetFormat.jest => _jest(request),
    SnippetFormat.goTest => _goTest(request),
  };
}

String _curl(SnippetRequest request) => buildCurlCommand(
  method: request._method,
  url: request.url,
  headers: Map.fromEntries(request.snippetHeaders),
  body: request._hasBody ? request._body : null,
);

String _httpie(SnippetRequest request) {
  final out = StringBuffer(
    'http ${request._method} ${shellQuote(request.url)}',
  );
  for (final entry in request.snippetHeaders) {
    out.write(' \\\n  ${shellQuote('${entry.key}: ${entry.value}')}');
  }
  if (request._hasBody) {
    out.write(' \\\n  --raw ${shellQuote(request._body)}');
  }
  return out.toString();
}

String _fetch(SnippetRequest request) {
  final out = StringBuffer()
    ..writeln('const response = await fetch(${_js(request.url)}, {')
    ..writeln('  method: ${_js(request._method)},');
  if (request.snippetHeaders.isNotEmpty) {
    out.writeln('  headers: {');
    for (final entry in request.snippetHeaders) {
      out.writeln('    ${_js(entry.key)}: ${_js(entry.value)},');
    }
    out.writeln('  },');
  }
  if (request._hasBody) {
    out.writeln('  body: ${_js(request._body)},');
  }
  out
    ..writeln('});')
    ..writeln()
    ..writeln('const text = await response.text();')
    ..writeln('console.log(response.status, text);');
  return out.toString();
}

String _python(SnippetRequest request, String package) {
  final out = StringBuffer()
    ..writeln('import $package')
    ..writeln();
  if (request.snippetHeaders.isNotEmpty) {
    out.writeln('headers = {');
    for (final entry in request.snippetHeaders) {
      out.writeln('    ${_py(entry.key)}: ${_py(entry.value)},');
    }
    out
      ..writeln('}')
      ..writeln();
  }
  out
    ..writeln('response = $package.request(')
    ..writeln('    ${_py(request._method)},')
    ..writeln('    ${_py(request.url)},');
  if (request.snippetHeaders.isNotEmpty) {
    out.writeln('    headers=headers,');
  }
  if (request._hasBody) {
    out.writeln('    data=${_py(request._body)},');
  }
  out
    ..writeln(')')
    ..writeln()
    ..writeln('print(response.status_code)')
    ..writeln('print(response.text)');
  return out.toString();
}

String _go(SnippetRequest request) {
  final out = StringBuffer()
    ..writeln('package main')
    ..writeln()
    ..writeln('import (')
    ..writeln('    "fmt"')
    ..writeln('    "io"')
    ..writeln('    "net/http"')
    ..writeln('    "strings"')
    ..writeln(')')
    ..writeln()
    ..writeln('func main() {');
  if (request._hasBody) {
    out.writeln('    body := strings.NewReader(${_goString(request._body)})');
  } else {
    out.writeln('    var body io.Reader');
  }
  out
    ..writeln(
      '    req, err := http.NewRequest(${_goString(request._method)}, '
      '${_goString(request.url)}, body)',
    )
    ..writeln('    if err != nil {')
    ..writeln('        panic(err)')
    ..writeln('    }');
  for (final entry in request.snippetHeaders) {
    out.writeln(
      '    req.Header.Set(${_goString(entry.key)}, '
      '${_goString(entry.value)})',
    );
  }
  out
    ..writeln('    resp, err := http.DefaultClient.Do(req)')
    ..writeln('    if err != nil {')
    ..writeln('        panic(err)')
    ..writeln('    }')
    ..writeln('    defer resp.Body.Close()')
    ..writeln('    data, _ := io.ReadAll(resp.Body)')
    ..writeln('    fmt.Println(resp.StatusCode, string(data))')
    ..writeln('}');
  return out.toString();
}

String _rust(SnippetRequest request) {
  final method = switch (request._method) {
    'GET' => 'get',
    'POST' => 'post',
    'PUT' => 'put',
    'PATCH' => 'patch',
    'DELETE' => 'delete',
    'HEAD' => 'head',
    _ => 'request',
  };
  final out = StringBuffer()
    ..writeln('let client = reqwest::Client::new();')
    ..writeln('let response = client');
  if (method == 'request') {
    out.writeln(
      '    .request(reqwest::Method::from_bytes(b${_rustString(request._method)}).unwrap(), '
      '${_rustString(request.url)})',
    );
  } else {
    out.writeln('    .$method(${_rustString(request.url)})');
  }
  for (final entry in request.snippetHeaders) {
    out.writeln(
      '    .header(${_rustString(entry.key)}, ${_rustString(entry.value)})',
    );
  }
  if (request._hasBody) {
    out.writeln('    .body(${_rustString(request._body)})');
  }
  out
    ..writeln('    .send()')
    ..writeln('    .await?;')
    ..writeln('println!("{}", response.status());')
    ..writeln('println!("{}", response.text().await?);');
  return out.toString();
}

String _raw(SnippetRequest request) {
  final uri = Uri.tryParse(request.url);
  final path = uri == null
      ? request.url
      : '${uri.path.isEmpty ? '/' : uri.path}'
            '${uri.hasQuery ? '?${uri.query}' : ''}';
  final headers = [
    for (final entry in request.snippetHeaders) entry,
    if (uri != null && uri.authority.isNotEmpty)
      MapEntry('Host', uri.authority),
    if (request._hasBody)
      MapEntry('Content-Length', '${utf8.encode(request._body).length}'),
  ];
  final out = StringBuffer()..writeln('${request._method} $path HTTP/1.1');
  for (final entry in headers) {
    out.writeln('${entry.key}: ${entry.value}');
  }
  out
    ..writeln()
    ..write(request._body);
  return out.toString();
}

String _pytest(SnippetRequest request) {
  final out = StringBuffer()
    ..writeln('import requests')
    ..writeln()
    ..writeln('def test_request():')
    ..writeln('    response = requests.request(')
    ..writeln('        ${_py(request._method)},')
    ..writeln('        ${_py(request.url)},');
  if (request.snippetHeaders.isNotEmpty) {
    out.writeln('        headers={');
    for (final entry in request.snippetHeaders) {
      out.writeln('            ${_py(entry.key)}: ${_py(entry.value)},');
    }
    out.writeln('        },');
  }
  if (request._hasBody) {
    out.writeln('        data=${_py(request._body)},');
  }
  out.writeln('    )');
  if (request.status > 0) {
    out.writeln('    assert response.status_code == ${request.status}');
  } else {
    out.writeln('    assert response.ok');
  }
  return out.toString();
}

String _jest(SnippetRequest request) {
  final out = StringBuffer()
    ..writeln("test('request', async () => {")
    ..writeln('  const response = await fetch(${_js(request.url)}, {')
    ..writeln('    method: ${_js(request._method)},');
  if (request.snippetHeaders.isNotEmpty) {
    out.writeln('    headers: {');
    for (final entry in request.snippetHeaders) {
      out.writeln('      ${_js(entry.key)}: ${_js(entry.value)},');
    }
    out.writeln('    },');
  }
  if (request._hasBody) {
    out.writeln('    body: ${_js(request._body)},');
  }
  out.writeln('  });');
  if (request.status > 0) {
    out.writeln('  expect(response.status).toBe(${request.status});');
  } else {
    out.writeln('  expect(response.ok).toBe(true);');
  }
  out
    ..writeln('  expect(await response.text()).toBeDefined();')
    ..writeln('});');
  return out.toString();
}

String _goTest(SnippetRequest request) {
  final out = StringBuffer()
    ..writeln('package main')
    ..writeln()
    ..writeln('import (')
    ..writeln('    "io"')
    ..writeln('    "net/http"')
    ..writeln('    "strings"')
    ..writeln('    "testing"')
    ..writeln(')')
    ..writeln()
    ..writeln('func TestRequest(t *testing.T) {');
  if (request._hasBody) {
    out.writeln('    body := strings.NewReader(${_goString(request._body)})');
  } else {
    out.writeln('    var body io.Reader');
  }
  out
    ..writeln(
      '    req, err := http.NewRequest(${_goString(request._method)}, '
      '${_goString(request.url)}, body)',
    )
    ..writeln('    if err != nil {')
    ..writeln('        t.Fatal(err)')
    ..writeln('    }');
  for (final entry in request.snippetHeaders) {
    out.writeln(
      '    req.Header.Set(${_goString(entry.key)}, '
      '${_goString(entry.value)})',
    );
  }
  out
    ..writeln('    resp, err := http.DefaultClient.Do(req)')
    ..writeln('    if err != nil {')
    ..writeln('        t.Fatal(err)')
    ..writeln('    }')
    ..writeln('    defer resp.Body.Close()');
  if (request.status > 0) {
    out.writeln('    if resp.StatusCode != ${request.status} {');
    out.writeln(
      '        t.Fatalf("expected ${request.status}, got %d", resp.StatusCode)',
    );
    out.writeln('    }');
  }
  out
    ..writeln('    _, _ = io.Copy(io.Discard, resp.Body)')
    ..writeln('}');
  return out.toString();
}

String _js(String value) => jsonEncode(value);

String _py(String value) =>
    "'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('\r', '\\r').replaceAll('\n', '\\n').replaceAll('\t', '\\t')}'";

String _goString(String value) => jsonEncode(value);

String _rustString(String value) =>
    '"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\r', '\\r').replaceAll('\n', '\\n').replaceAll('\t', '\\t')}"';
