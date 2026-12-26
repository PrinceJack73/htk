import { describe, expect, it } from 'vitest';
import { OpenApiContract, parseOpenApiYaml, parseYamlSubset } from './capture-openapi';
import { decodeProtoToString, parseProtoSchema } from './capture-proto';

const spec = JSON.stringify({
  openapi: '3.0.0',
  info: { title: 'Users API', version: '1.0.0' },
  paths: {
    '/users/{id}': {
      get: {
        parameters: [
          { name: 'id', in: 'path', required: true },
          { name: 'X-Tenant', in: 'header', required: true },
          { name: 'verbose', in: 'query', required: true },
        ],
        responses: {
          '200': {
            description: 'ok',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['id', 'name'],
                  properties: {
                    id: { type: 'integer' },
                    name: { type: 'string' },
                    role: { type: 'string', enum: ['admin', 'user'] },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
});

describe('OpenAPI contract validation', () => {
  it('parses YAML documents with anchors, merge keys, block scalars and flow collections', () => {
    const parsed = parseOpenApiYaml(
      [
        '# leading comment',
        'openapi: 3.0.3',
        'info:',
        '  title: Test # trailing comment',
        'base: &base',
        '  type: object',
        '  required: [id]',
        '  properties:',
        '    id: { type: integer }',
        'merged:',
        '  <<: *base',
        '  description: "value # not a comment"',
        'quoted:',
        '  "quoted key": [1, 2, { nested: true }]',
        "  'single key': ok",
        'literal: |-',
        '  line one',
        '  line two',
        'folded: >',
        '  hello',
        '  world',
      ].join('\n'),
    ) as Record<string, unknown>;
    expect(parsed.openapi).toBe('3.0.3');
    expect((parsed.info as Record<string, unknown>).title).toBe('Test');
    const merged = parsed.merged as Record<string, unknown>;
    expect(merged.type).toBe('object');
    expect(merged.required).toEqual(['id']);
    expect(merged.description).toBe('value # not a comment');
    expect(merged.properties).toEqual({ id: { type: 'integer' } });
    expect((parsed.quoted as Record<string, unknown>)['quoted key']).toEqual([
      1,
      2,
      { nested: true },
    ]);
    expect((parsed.quoted as Record<string, unknown>)['single key']).toBe('ok');
    expect(parsed.literal).toBe('line one\nline two');
    expect(parsed.folded).toBe('hello world\n');
    expect(parseYamlSubset('a:\n  - x\n  - y\nb: true\n')).toEqual({
      a: ['x', 'y'],
      b: true,
    });
  });

  it('validates a documented YAML OpenAPI document with parameters', () => {
    const yaml = [
      'openapi: 3.0.0',
      'info:',
      '  title: YAML API',
      'paths:',
      '  /items:',
      '    get:',
      '      parameters:',
      '        - name: limit',
      '          in: query',
      '          required: true',
      '      responses:',
      "        '200':",
      '          description: ok',
      '          content:',
      '            application/json:',
      '              schema:',
      '                type: array',
      '                items:',
      '                  type: object',
      '                  required: [id]',
      '                  properties:',
      '                    id: {type: integer}',
    ].join('\n');
    const contract = OpenApiContract.parse(yaml);
    expect(contract.title).toBe('YAML API');
    const result = contract.validate({
      method: 'GET',
      url: 'https://api.test/items?limit=10',
      status: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
      responseBody: '[{"id":1}]',
    });
    expect(result.clean).toBe(true);
    expect(result.operation).toBe('GET /items');
    const missing = contract.validate({
      method: 'GET',
      url: 'https://api.test/items',
      status: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
      responseBody: '[{"id":"bad"}]',
    });
    expect(missing.findings.map((f) => f.title)).toContain('Missing required query parameter');
    expect(missing.findings.map((f) => f.title)).toContain('Unexpected type');
  });

  it('matches documented operations and validates responses', () => {
    const contract = OpenApiContract.parse(spec);
    expect(contract.title).toBe('Users API');
    const ok = contract.validate({
      method: 'GET',
      url: 'https://api.test/users/42?verbose=1',
      status: 200,
      requestHeaders: [{ name: 'x-tenant', value: 't1' }],
      responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
      responseBody: '{"id":42,"name":"Ada","role":"admin"}',
    });
    expect(ok.matched).toBe(true);
    expect(ok.operation).toBe('GET /users/{id}');
    expect(ok.findings).toEqual([]);
    expect(ok.clean).toBe(true);

    const bad = contract.validate({
      method: 'GET',
      url: 'https://api.test/users/42',
      status: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
      responseBody: '{"id":"nope","role":"root"}',
    });
    const titles = bad.findings.map((f) => f.title);
    expect(titles).toContain('Missing required header parameter');
    expect(titles).toContain('Missing required query parameter');
    expect(titles).toContain('Unexpected type');
    expect(titles).toContain('Missing required property');
    expect(titles).toContain('Value not in enum');
  });

  it('reports undocumented paths, methods and malformed documents', () => {
    const contract = OpenApiContract.parse(spec);
    expect(contract.validate({ method: 'GET', url: 'https://api.test/nope', status: 200 }).findings[0].title).toBe(
      'Path not documented',
    );
    expect(contract.validate({ method: 'POST', url: 'https://api.test/users/1', status: 200 }).findings[0].title).toBe(
      'Method not documented',
    );
    expect(() => OpenApiContract.parse('')).toThrow('empty');
    expect(() => OpenApiContract.parse('{"swagger":"2.0"}')).toThrow('Not an OpenAPI 3');
    expect(() => OpenApiContract.parse('{bad json')).toThrow('not valid JSON');
  });
});

describe('OpenAPI YAML full parser', () => {
  it('validates realistic OpenAPI 3 YAML with anchors, multiline text and quoted keys', () => {
    const yaml = `---
# Real-world-like OpenAPI document
openapi: 3.0.3
info:
  title: "Orders API: v2"
  version: "2.0.0"
  description: >-
    Multi-line description
    with a folded paragraph.
servers:
  - url: https://api.test/v1 # production base path
    description: Production
components:
  parameters:
    IdParam: &idParam
      name: id
      in: path
      required: true
      schema:
        type: integer
  schemas:
    Order: &order
      type: object
      required:
        - id
        - status
      properties:
        id:
          type: integer
        status:
          type: string
          enum:
            - pending
            - paid
        metadata:
          type: object
          additionalProperties: true
paths:
  "/orders/{id}":
    parameters:
      - *idParam
    get:
      summary: |
        Fetch an order
        by id
      parameters:
        - name: expand
          in: query
          required: true
          schema:
            type: string
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                <<: *order
                description: Order response
`;
    const contract = OpenApiContract.parse(yaml);
    expect(contract.title).toBe('Orders API: v2');
    expect(contract.version).toBe('3.0.3');
    const ok = contract.validate({
      method: 'GET',
      url: 'https://api.test/v1/orders/7?expand=items',
      status: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'application/json; charset=utf-8' }],
      responseBody: '{"id":7,"status":"paid","metadata":{"source":"web"}}',
    });
    expect(ok.matched).toBe(true);
    expect(ok.operation).toBe('GET /orders/{id}');
    expect(ok.clean).toBe(true);
    const missing = contract.validate({
      method: 'GET',
      url: 'https://api.test/v1/orders/7',
      status: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
      responseBody: '{"id":"wrong","status":"lost"}',
    });
    const titles = missing.findings.map((finding) => finding.title);
    expect(titles).toContain('Missing required query parameter');
    expect(titles).toContain('Unexpected type');
    expect(titles).toContain('Value not in enum');
  });

  it('reports clear errors for invalid YAML documents', () => {
    expect(() =>
      OpenApiContract.parse('openapi: 3.0.3\ninfo:\n  title: "unterminated\n'),
    ).toThrow(/not valid YAML/);
    expect(() => OpenApiContract.parse('openapi: 3.0.3\npaths: [unclosed\n')).toThrow(
      /not valid YAML/,
    );
    expect(() =>
      OpenApiContract.parse('openapi: 3.0.3\ninfo: {}\n---\nopenapi: 3.0.3\ninfo: {}\n'),
    ).toThrow(/not valid YAML/);
    expect(() => parseOpenApiYaml('a: &a [*a]')).toThrow();
  });
});

describe('proto schema parsing and decoding', () => {
  const proto = `
    syntax = "proto3";
    package demo;
    enum Role { USER = 0; ADMIN = 1; }
    message User {
      int64 id = 1;
      string name = 2;
      Role role = 3;
      repeated string tags = 4;
    }
  `;

  it('parses messages, enums and fields and decodes bytes', () => {
    const schema = parseProtoSchema(proto);
    expect(schema.package).toBe('demo');
    expect(schema.messages.has('demo.User')).toBe(true);
    expect(schema.userMessages.map((m) => m.fullName)).toEqual(['demo.User']);
    // id=7, name="Ada", role=ADMIN, tags=["x","y"]
    const bytes = new Uint8Array([
      0x08, 0x07,
      0x12, 0x03, 0x41, 0x64, 0x61,
      0x18, 0x01,
      0x22, 0x01, 0x78,
      0x22, 0x01, 0x79,
    ]);
    const text = decodeProtoToString(schema, 'demo.User', bytes);
    expect(text).toContain('id: 7');
    expect(text).toContain('name: "Ada"');
    expect(text).toContain('role: ADMIN');
    expect(text).toContain('tags[]: "x"');
    expect(text).toContain('tags[]: "y"');
  });

  it('rejects empty or message-less proto files', () => {
    expect(() => parseProtoSchema('')).toThrow('empty');
    expect(() => parseProtoSchema('syntax = "proto3";')).toThrow('No messages');
  });
});
