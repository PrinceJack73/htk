import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/ui/code_snippets.dart';

const _request = SnippetRequest(
  method: 'POST',
  url: 'https://api.example.com/items?x=1',
  headers: {
    'authorization': 'Bearer abc',
    'content-type': 'application/json',
    'host': 'api.example.com',
    'x-trace': 'trace-1',
  },
  body: '{"name":"it\'s"}',
  status: 201,
);

void main() {
  group('snippet content', () {
    test('cURL includes body and skips Host', () {
      final snippet = buildSnippet(SnippetFormat.curl, _request);
      expect(snippet, contains('curl -X POST'));
      expect(snippet, contains('authorization: Bearer abc'));
      expect(snippet, contains('--data-raw'));
      expect(snippet, isNot(contains('host: api.example.com')));
    });

    test('HTTPie includes headers and raw body', () {
      final snippet = buildSnippet(SnippetFormat.httpie, _request);
      expect(snippet, contains('http POST'));
      expect(snippet, contains("'authorization: Bearer abc'"));
      expect(snippet, contains('--raw'));
    });

    test('JavaScript fetch uses headers and body', () {
      final snippet = buildSnippet(SnippetFormat.fetch, _request);
      expect(snippet, contains('await fetch("https://api.example.com'));
      expect(snippet, contains('method: "POST"'));
      expect(snippet, contains('headers: {'));
      expect(snippet, contains('body: "{\\"name\\":\\"it\'s\\"}"'));
      expect(snippet, contains('response.text()'));
    });

    test('Python requests and httpx use the right module', () {
      final requests = buildSnippet(SnippetFormat.pythonRequests, _request);
      expect(requests, contains('import requests'));
      expect(requests, contains('requests.request('));
      expect(requests, contains('headers=headers'));
      expect(requests, contains('data='));

      final httpx = buildSnippet(SnippetFormat.pythonHttpx, _request);
      expect(httpx, contains('import httpx'));
      expect(httpx, contains('httpx.request('));
    });

    test('Go uses net/http and escapes the body', () {
      final snippet = buildSnippet(SnippetFormat.go, _request);
      expect(snippet, contains('http.NewRequest("POST"'));
      expect(snippet, contains('req.Header.Set("authorization"'));
      expect(snippet, contains('strings.NewReader'));
      expect(snippet, contains('io.ReadAll'));
    });

    test('Rust uses reqwest with headers and body', () {
      final snippet = buildSnippet(SnippetFormat.rust, _request);
      expect(snippet, contains('reqwest::Client::new()'));
      expect(snippet, contains('.post("https://api.example.com'));
      expect(snippet, contains('.header("authorization"'));
      expect(snippet, contains('.body('));
      expect(snippet, contains('response.text()'));
    });

    test('raw HTTP includes request line, Host and Content-Length', () {
      final snippet = buildSnippet(SnippetFormat.raw, _request);
      expect(snippet, startsWith('POST /items?x=1 HTTP/1.1\n'));
      expect(snippet, contains('Host: api.example.com'));
      expect(snippet, contains('Content-Length:'));
      expect(snippet, contains('authorization: Bearer abc'));
    });

    test('test snippets assert the captured status', () {
      final pytest = buildSnippet(SnippetFormat.pytest, _request);
      expect(pytest, contains('def test_request():'));
      expect(pytest, contains('assert response.status_code == 201'));

      final jest = buildSnippet(SnippetFormat.jest, _request);
      expect(jest, contains("test('request'"));
      expect(jest, contains('expect(response.status).toBe(201)'));

      final goTest = buildSnippet(SnippetFormat.goTest, _request);
      expect(goTest, contains('func TestRequest(t *testing.T)'));
      expect(goTest, contains('resp.StatusCode != 201'));
    });

    test('omits the body when the request has none', () {
      const request = SnippetRequest(
        method: 'GET',
        url: 'https://api.example.com/items',
      );
      expect(
        buildSnippet(SnippetFormat.curl, request),
        isNot(contains('--data-raw')),
      );
      expect(
        buildSnippet(SnippetFormat.fetch, request),
        isNot(contains('body:')),
      );
    });
  });
}
