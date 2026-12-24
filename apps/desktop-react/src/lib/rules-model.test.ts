import { describe, expect, it } from 'vitest';
import {
  base64Problem,
  bodyPairProblem,
  captureRuleFromJson,
  createEmptyRule,
  decodeStandardBase64,
  encodeRules,
  headerBlock,
  nameBlock,
  parseHeaderBlock,
  parseNameBlock,
  parseRules,
  parseRulesDocument,
  parseRulesForLoad,
  regexProblem,
  validateRule,
  type CaptureRule,
} from './rules-model';

function rule(overrides: Partial<CaptureRule> = {}): CaptureRule {
  return { ...createEmptyRule('rule'), ...overrides };
}

describe('rules model', () => {
  it('round-trips all fields through the daemon JSON document', () => {
    const input: CaptureRule = {
      id: 'r1',
      name: 'Block ads',
      enabled: true,
      host: '*.ads.test',
      hostRegex: '^ads\\d*\\.test$',
      method: 'GET',
      pathContains: '/banner',
      pathRegex: '^/banner/\\d+$',
      delayMs: 250,
      setRequestHeaders: [{ name: 'X-Debug', value: '1' }],
      removeRequestHeaders: ['cookie'],
      requestBody: 'request text',
      requestBodyBase64: 'cmVxdWVzdA==',
      redirect: '',
      setResponseHeaders: [{ name: 'X-Rule', value: 'yes' }],
      removeResponseHeaders: ['content-type'],
      responseStatus: 201,
      responseBody: 'rewritten',
      responseBodyBase64: 'AAEC/w==',
      pauseRequest: true,
      pauseResponse: true,
      pauseConditions: {
        requestHeaders: [{ name: 'x-debug', value: 'yes' }],
        requestBodyContains: 'needle',
        responseHeaders: [{ name: 'content-type', value: 'json' }],
        responseBodyContains: 'error',
        statusMin: 500,
        statusMax: 599,
        urlContains: '/admin',
      },
      mock: { status: 403, headers: [], body: 'no' },
      mockSequence: [
        {
          status: 201,
          headers: [{ name: 'x-step', value: '1' }],
          body: 'one',
        },
        { status: 202, headers: [], body: 'two' },
      ],
      webSocketMock: {
        subprotocol: 'graphql-ws',
        frames: [
          { text: 'hello', binaryBase64: '' },
          { text: '', binaryBase64: 'AAEC/w==' },
        ],
        closeAfter: true,
      },
    };

    const encoded = encodeRules([input]);
    const parsed = parseRules(encoded)[0];
    expect(parsed.name).toBe('Block ads');
    expect(parsed.host).toBe('*.ads.test');
    expect(parsed.hostRegex).toBe('^ads\\d*\\.test$');
    expect(parsed.method).toBe('GET');
    expect(parsed.pathContains).toBe('/banner');
    expect(parsed.pathRegex).toBe('^/banner/\\d+$');
    expect(parsed.delayMs).toBe(250);
    expect(parsed.setRequestHeaders[0]).toEqual({ name: 'X-Debug', value: '1' });
    expect(parsed.removeRequestHeaders).toEqual(['cookie']);
    expect(parsed.requestBody).toBe('request text');
    expect(parsed.requestBodyBase64).toBe('cmVxdWVzdA==');
    expect(parsed.setResponseHeaders[0].value).toBe('yes');
    expect(parsed.removeResponseHeaders).toEqual(['content-type']);
    expect(parsed.responseStatus).toBe(201);
    expect(parsed.responseBody).toBe('rewritten');
    expect(parsed.responseBodyBase64).toBe('AAEC/w==');
    expect(parsed.pauseRequest).toBe(true);
    expect(parsed.pauseResponse).toBe(true);
    expect(parsed.pauseConditions).toMatchObject({
      requestHeaders: [{ name: 'x-debug', value: 'yes' }],
      requestBodyContains: 'needle',
      responseHeaders: [{ name: 'content-type', value: 'json' }],
      responseBodyContains: 'error',
      statusMin: 500,
      statusMax: 599,
      urlContains: '/admin',
    });
    expect(parsed.mock?.status).toBe(403);
    expect(parsed.mock?.body).toBe('no');
    expect(parsed.mockSequence).toHaveLength(2);
    expect(parsed.mockSequence[0].status).toBe(201);
    expect(parsed.mockSequence[0].body).toBe('one');
    expect(parsed.mockSequence[0].headers[0].value).toBe('1');
    expect(parsed.mockSequence[1].status).toBe(202);
    expect(parsed.webSocketMock?.subprotocol).toBe('graphql-ws');
    expect(parsed.webSocketMock?.closeAfter).toBe(true);
    expect(parsed.webSocketMock?.frames).toHaveLength(2);
    expect(parsed.webSocketMock?.frames[0].binaryBase64).toBe('');
    expect(parsed.webSocketMock?.frames[1].binaryBase64).toBe('AAEC/w==');
  });

  it('uses the daemon wire keys and omits empty fields', () => {
    const json = encodeRules([
      rule({
        name: 'wire',
        hostRegex: '^api',
        pathRegex: '/items$',
        requestBody: 'text',
        requestBodyBase64: 'dGV4dA==',
        webSocketMock: {
          subprotocol: '',
          frames: [{ text: 'frame', binaryBase64: '' }],
          closeAfter: false,
        },
      }),
    ]);
    expect(json).toContain('"host_regex": "^api"');
    expect(json).toContain('"path_regex": "/items$"');
    expect(json).toContain('"request_body": "text"');
    expect(json).toContain('"request_body_base64": "dGV4dA=="');
    expect(json).toContain('"mock_websocket"');
    expect(json).toContain('"frames"');
    expect(json).toContain('"close_after": false');
    expect(json).toContain('"text": "frame"');

    const empty = encodeRules([rule({ name: 'empty' })]);
    for (const field of [
      'host_regex',
      'path_regex',
      'request_body',
      'mock_websocket',
      'pause_conditions',
      'mock_sequence',
      'mock"',
    ]) {
      expect(empty).not.toContain(field);
    }
  });

  it('omits empty mock sequences and parses malformed entries tolerantly', () => {
    const single = encodeRules([
      rule({
        name: 'sequence',
        mock: { status: 500, headers: [], body: 'fallback' },
        mockSequence: [
          {
            status: 201,
            headers: [{ name: 'x-step', value: 'one' }],
            body: 'first',
          },
          { status: 202, headers: [], body: 'second' },
        ],
      }),
    ]);
    expect(single).toContain('"mock_sequence"');
    const parsed = parseRules(single)[0];
    expect(parsed.mock?.status).toBe(500);
    expect(parsed.mockSequence.map((mock) => mock.status)).toEqual([201, 202]);
    expect(parseRules(encodeRules([rule({ name: 'single' })]))[0].mockSequence).toEqual(
      [],
    );

    const tolerant = parseRules(
      '{"rules":[{"name":"mixed","mock_sequence":[{"status":201,"body":"ok"},"not a response",{"body":"defaults"}]}]}',
    )[0];
    expect(tolerant.mockSequence).toHaveLength(2);
    expect(tolerant.mockSequence[0].status).toBe(201);
    expect(tolerant.mockSequence[1].status).toBe(200);
    expect(tolerant.mockSequence[1].body).toBe('defaults');
  });

  it('normalises websocket frames with binary winning', () => {
    const frame = captureRuleFromJson({
      mock_websocket: {
        frames: [{ text: 'ignored', binary_base64: 'AAEC' }],
      },
    }).webSocketMock?.frames[0];
    expect(frame).toEqual({ text: '', binaryBase64: 'AAEC' });
    expect(encodeRules([rule({ webSocketMock: { subprotocol: '', frames: [frame!], closeAfter: false } })]))
      .toContain('"binary_base64": "AAEC"');
  });

  it('tolerates wrong types and reports unsupported fields as warnings', () => {
    const parsed = parseRulesDocument(
      JSON.stringify({
        rules: [
          {
            name: 42,
            enabled: 'false',
            host: 'api.test',
            delay_ms: '12',
            set_request_headers: [{ name: 'a', value: 1 }],
            future_field: true,
          },
        ],
        extra_top: 1,
      }),
    );
    expect(parsed.ok).toBe(true);
    expect(parsed.rules[0].name).toBe('42');
    expect(parsed.rules[0].enabled).toBe(false);
    expect(parsed.rules[0].delayMs).toBe(12);
    expect(parsed.rules[0].setRequestHeaders).toEqual([{ name: 'a', value: '1' }]);
    expect(parsed.warnings.some((warning) => warning.includes('future_field'))).toBe(
      true,
    );
    expect(parsed.warnings.some((warning) => warning.includes('extra_top'))).toBe(
      true,
    );
    expect(parseRules('not json')).toEqual([]);
    expect(parseRules('{"rules":{}}')).toEqual([]);
    expect(parseRules('   ')).toEqual([]);
  });

  it('decodes standard base64 and rejects URL-safe / malformed input', () => {
    expect(Array.from(decodeStandardBase64('AAEC/w==') ?? [])).toEqual([
      0, 1, 2, 255,
    ]);
    expect(Array.from(decodeStandardBase64('AAEC') ?? [])).toEqual([0, 1, 2]);
    expect(Array.from(decodeStandardBase64('AAEC\n/w==') ?? [])).toEqual([
      0, 1, 2, 255,
    ]);
    expect(decodeStandardBase64('')).toEqual(new Uint8Array());
    expect(base64Problem('AAEC/w==')).toBeNull();
    expect(base64Problem('AA EC/w==')).toBeNull();
    expect(base64Problem('not base64!')).not.toBeNull();
    expect(base64Problem('AA-_')).not.toBeNull();
    expect(base64Problem('A')).not.toBeNull();
    expect(bodyPairProblem('text', 'AAEC')).toBeNull();
    expect(bodyPairProblem('text', 'bad!')).toContain('base64 body');
  });

  it('validates regexes, bodies, statuses, redirects and websocket frames', () => {
    expect(regexProblem('')).toBeNull();
    expect(regexProblem('^api\\.example\\.com$')).toBeNull();
    expect(regexProblem('(')).not.toBeNull();

    const problems = validateRule(
      rule({
        hostRegex: '(',
        pathRegex: '[',
        requestBodyBase64: 'not base64!',
        responseBodyBase64: 'AA-_',
        delayMs: -1,
        redirect: 'ftp://example.com',
        responseStatus: 99,
        mock: { status: 600, headers: [], body: '' },
        mockSequence: [
          { status: 99, headers: [], body: '' },
          { status: 200, headers: [], body: '' },
        ],
        webSocketMock: {
          subprotocol: '',
          frames: [{ text: '', binaryBase64: '!' }],
          closeAfter: false,
        },
      }),
    );
    expect(problems).toContain('delay must not be negative');
    for (const fragment of [
      'host regex',
      'path regex',
      'request base64 body',
      'response base64 body',
      'redirect',
      'response status 99',
      'mock status 600',
      'mock sequence response 1 status 99',
      'WebSocket frame 1',
    ]) {
      expect(problems.some((problem) => problem.includes(fragment))).toBe(true);
    }
  });

  it('validates pause condition status ranges', () => {
    const outOfRange = validateRule(
      rule({
        pauseResponse: true,
        pauseConditions: {
          requestHeaders: [],
          requestBodyContains: '',
          responseHeaders: [],
          responseBodyContains: '',
          statusMin: 99,
          statusMax: 700,
          urlContains: '',
        },
      }),
    );
    expect(outOfRange).toContain('pause status min 99 is outside 100..599');
    expect(outOfRange).toContain('pause status max 700 is outside 100..599');

    const reversed = validateRule(
      rule({
        pauseResponse: true,
        pauseConditions: {
          requestHeaders: [],
          requestBodyContains: '',
          responseHeaders: [],
          responseBodyContains: '',
          statusMin: 500,
          statusMax: 400,
          urlContains: '',
        },
      }),
    );
    expect(reversed).toContain('pause status range 500..400 is reversed');
  });

  it('parseRulesDocument reports problems instead of throwing', () => {
    const empty = parseRulesDocument('   ');
    expect(empty.ok).toBe(true);
    expect(empty.rules).toEqual([]);

    const valid = parseRulesDocument(
      '{"rules":[{"name":"a","host_regex":"^a$","request_body":"ok"}]}',
    );
    expect(valid.ok).toBe(true);
    expect(valid.rules[0].hostRegex).toBe('^a$');
    expect(valid.rules[0].requestBody).toBe('ok');

    const malformed = parseRulesDocument('{');
    expect(malformed.ok).toBe(false);
    expect(malformed.problems[0]).toMatch(/^Invalid JSON/);

    const badRules = parseRulesDocument('{"rules":{}}');
    expect(badRules.ok).toBe(false);
    expect(badRules.problems[0]).toContain('"rules" must be an array');

    const badRegex = parseRulesDocument(
      '{"rules":[{"name":"bad","host_regex":"("}]}',
    );
    expect(badRegex.ok).toBe(false);
    expect(badRegex.problems[0]).toContain('host regex');

    const badBase64 = parseRulesDocument(
      '{"rules":[{"request_body_base64":"not base64!"}]}',
    );
    expect(badBase64.ok).toBe(false);
    expect(badBase64.problems[0]).toContain('base64');

    const badFrame = parseRulesDocument(
      '{"rules":[{"mock_websocket":{"frames":[{"binary_base64":"!"}]}}]}',
    );
    expect(badFrame.ok).toBe(false);
    expect(badFrame.problems[0]).toContain('WebSocket frame 1');

    const badSequence = parseRulesDocument(
      '{"rules":[{"mock_sequence":[{"status":42}]}]}',
    );
    expect(badSequence.ok).toBe(false);
    expect(badSequence.problems[0]).toContain('mock sequence response 1');
  });

  it('tolerantly loads daemon rules without blocking on validation quirks', () => {
    const badShape = parseRulesForLoad('{');
    expect(badShape.error).toMatch(/^Invalid JSON/);
    expect(parseRulesForLoad('{"rules":{}}').error).toContain(
      '"rules" must be an array',
    );
    const loaded = parseRulesForLoad(
      '{"rules":[{"name":"a","host_regex":"("},{"name":"b","unknown":1}]}',
    );
    expect(loaded.error).toBeNull();
    expect(loaded.rules.map((item) => item.name)).toEqual(['a', 'b']);
    expect(loaded.warnings.some((warning) => warning.includes('unknown'))).toBe(
      true,
    );
  });

  it('preserves document order and parses header/name blocks leniently', () => {
    const encoded = encodeRules([
      rule({ name: 'first' }),
      rule({ name: 'second' }),
      rule({ name: 'third' }),
    ]);
    expect(parseRules(encoded).map((item) => item.name)).toEqual([
      'first',
      'second',
      'third',
    ]);
    expect(
      (JSON.parse(encoded) as { rules: { name: string }[] }).rules.map(
        (item) => item.name,
      ),
    ).toEqual(['first', 'second', 'third']);

    expect(parseHeaderBlock('X-A: 1\n\nbad line\n X-B : two ')).toEqual([
      { name: 'X-A', value: '1' },
      { name: 'X-B', value: 'two' },
    ]);
    expect(parseNameBlock('cookie\n\n accept \n')).toEqual(['cookie', 'accept']);
    expect(headerBlock([{ name: 'A', value: '1' }])).toBe('A: 1');
    expect(nameBlock(['a', 'b'])).toBe('a\nb');
  });
});
