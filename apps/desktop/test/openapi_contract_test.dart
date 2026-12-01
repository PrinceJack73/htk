import 'package:flutter_test/flutter_test.dart';
import 'package:htk_desktop/src/api/openapi_contract.dart';

const _spec = '''
{
  "openapi": "3.0.3",
  "info": {"title": "Demo", "version": "1.0"},
  "servers": [{"url": "https://api.example.com/v1"}],
  "paths": {
    "/users/{id}": {
      "get": {
        "parameters": [
          {"name": "id", "in": "path", "required": true, "schema": {"type": "string"}},
          {"name": "q", "in": "query", "required": true, "schema": {"type": "string"}}
        ],
        "responses": {
          "200": {
            "description": "ok",
            "content": {
              "application/json": {
                "schema": {"\$ref": "#/components/schemas/User"}
              }
            }
          },
          "404": {"description": "missing"}
        }
      },
      "post": {
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": ["name"],
                "properties": {"name": {"type": "string"}}
              }
            }
          }
        },
        "responses": {
          "201": {
            "description": "created",
            "content": {
              "application/json": {
                "schema": {
                  "type": "object",
                  "required": ["id"],
                  "properties": {"id": {"type": "integer"}}
                }
              }
            }
          }
        }
      }
    }
  },
  "components": {
    "schemas": {
      "User": {
        "type": "object",
        "required": ["id", "name"],
        "properties": {
          "id": {"type": "string"},
          "name": {"type": "string"},
          "age": {"type": "integer"}
        }
      }
    }
  }
}
''';

ContractRequest _get({
  String url = 'https://api.example.com/v1/users/42?q=x',
  int status = 200,
  String body = '{"id":"42","name":"A","age":3}',
  String contentType = 'application/json',
}) => ContractRequest(
  method: 'GET',
  url: url,
  status: status,
  responseHeaders: {'content-type': contentType},
  responseBody: body,
);

void main() {
  final contract = OpenApiContract.parse(_spec);

  test('matches a templated path and a \$ref schema', () {
    final validation = contract.validate(_get());
    expect(validation.matched, isTrue);
    expect(validation.operation, 'GET /users/{id}');
    expect(validation.findings, isEmpty);
  });

  test('reports missing required query parameters', () {
    final validation = contract.validate(
      _get(url: 'https://api.example.com/v1/users/42'),
    );
    expect(
      validation.findings.any(
        (finding) => finding.title == 'Missing required query parameter',
      ),
      isTrue,
    );
  });

  test('reports required and typed response properties', () {
    final missing = contract.validate(_get(body: '{"id":"42"}'));
    expect(
      missing.findings.any(
        (finding) => finding.title == 'Missing required property',
      ),
      isTrue,
    );

    final wrong = contract.validate(
      _get(body: '{"id":"42","name":"A","age":"old"}'),
    );
    expect(
      wrong.findings.any((finding) => finding.title == 'Unexpected type'),
      isTrue,
    );
  });

  test('reports undocumented status and content type', () {
    final status = contract.validate(_get(status: 500));
    expect(
      status.findings.any(
        (finding) => finding.title == 'Status not documented',
      ),
      isTrue,
    );

    final contentType = contract.validate(
      _get(contentType: 'text/plain', body: 'hello'),
    );
    expect(
      contentType.findings.any(
        (finding) => finding.title == 'Response content type not documented',
      ),
      isTrue,
    );
  });

  test('reports unknown paths and methods', () {
    final path = contract.validate(
      _get(url: 'https://api.example.com/v1/unknown'),
    );
    expect(path.findings.single.title, 'Path not documented');

    final method = contract.validate(
      ContractRequest(
        method: 'DELETE',
        url: 'https://api.example.com/v1/users/42?q=x',
        status: 200,
      ),
    );
    expect(method.findings.single.title, 'Method not documented');
  });

  test('validates request bodies', () {
    final validation = contract.validate(
      ContractRequest(
        method: 'POST',
        url: 'https://api.example.com/v1/users/42',
        status: 201,
        requestHeaders: {'content-type': 'application/json'},
        requestBody: '{}',
        responseHeaders: {'content-type': 'application/json'},
        responseBody: '{"id":1}',
      ),
    );
    expect(
      validation.findings.any(
        (finding) => finding.title == 'Missing required property',
      ),
      isTrue,
    );
  });

  test('parses YAML documents', () {
    final yaml = OpenApiContract.parse('''
openapi: 3.0.3
info:
  title: YAML Demo
  version: 1.0.0
paths: {}
''');
    expect(yaml.title, 'YAML Demo');
    expect(yaml.version, '3.0.3');
  });
}
