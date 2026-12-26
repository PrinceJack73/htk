import { describe, expect, it } from 'vitest';
import { makeNewRequest, validateRequestForSend } from '../api-model';
import {
  buildGraphqlWirePayload,
  effectiveGraphqlOperationName,
  formatGraphqlVariables,
  graphqlVariablesError,
  parseGraphqlResponseEnvelope,
  persistedQueryIdError,
  resolveGraphqlOperationSelection,
  validateGraphqlQuery,
  validateGraphqlResponse,
} from './graphql';
import {
  buildGraphqlSubscriptionParams,
  graphqlSubscriptionWebSocketUrl,
  graphqlWsCompleteMessage,
  graphqlWsConnectionInitMessage,
  graphqlWsPongMessage,
  graphqlWsSubscribeMessage,
  interpretGraphqlWsMessage,
  resolveGraphqlWsProtocol,
} from './graphql-subscription';

const multiOperationQuery = `
  query First($id: ID!) { user(id: $id) { id } }
  mutation Second { update(input: { ok: true }) { ok } }
`;

describe('GraphQL operation selection and payloads', () => {
  it('requires an explicit operationName when a document has multiple operations', () => {
    const ambiguous = resolveGraphqlOperationSelection(multiOperationQuery, '');
    expect(ambiguous.ambiguous).toBe(true);
    expect(ambiguous.operation).toBeNull();
    expect(ambiguous.operationName).toBe('');
    expect(effectiveGraphqlOperationName(multiOperationQuery, '')).toBe('');

    const selected = resolveGraphqlOperationSelection(multiOperationQuery, 'Second');
    expect(selected.operation?.type).toBe('mutation');
    expect(selected.operationName).toBe('Second');
    expect(selected.missing).toBe(false);

    const missing = resolveGraphqlOperationSelection(multiOperationQuery, 'Nope');
    expect(missing.missing).toBe(true);
    expect(missing.operation).toBeNull();

    const single = resolveGraphqlOperationSelection(
      'query Only { ping }',
      '',
    );
    expect(single.operation?.name).toBe('Only');
    expect(single.operationName).toBe('Only');

    const anonymous = resolveGraphqlOperationSelection('{ ping }', '');
    expect(anonymous.operation?.type).toBe('query');
    expect(anonymous.operationName).toBe('');
    expect(anonymous.ambiguous).toBe(false);

    const request = makeNewRequest('Multi', {
      graphql: true,
      url: 'https://api.test/graphql',
    });
    request.body.text = multiOperationQuery;
    request.body.operationName = '';
    expect(validateRequestForSend(request)).toMatch(/operationName is required/i);
    request.body.operationName = 'First';
    expect(validateRequestForSend(request)).toBeNull();
    const invalid = validateGraphqlQuery({
      query: multiOperationQuery,
      operationName: null,
    });
    expect(invalid.firstError?.code).toBe('multiple_operations');
  });

  it('validates and formats GraphQL variables JSON', () => {
    expect(graphqlVariablesError('')).toBeNull();
    expect(graphqlVariablesError('{"id":"{{item}}"}')).toBeNull();
    expect(graphqlVariablesError('{bad')).toMatch(/JSON/);
    expect(graphqlVariablesError('[1,2]')).toBe('GraphQL variables must be a JSON object.');
    expect(formatGraphqlVariables('')).toEqual({ formatted: '{}', error: null });
    expect(formatGraphqlVariables('{"id":1,"nested":{"ok":true}}')).toEqual({
      formatted: '{\n  "id": 1,\n  "nested": {\n    "ok": true\n  }\n}',
      error: null,
    });
    expect(formatGraphqlVariables('{bad').error).toBeTruthy();

    const request = makeNewRequest('GQL', {
      graphql: true,
      url: 'https://api.test/graphql',
    });
    request.body.text = 'query Q { ping }';
    request.body.operationName = 'Q';
    request.body.graphqlVariables = '{bad';
    expect(validateRequestForSend(request)).toMatch(/not valid JSON/);
    request.body.graphqlVariables = '{"ok":true}';
    expect(validateRequestForSend(request)).toBeNull();
  });

  it('builds wire payloads with resolved variables, operationName and persisted queries', () => {
    const body = {
      text: 'query Q($id: ID!) { user(id: $id) { id } }',
      graphqlVariables: '{"id":"{{orderId}}"}',
      operationName: '{{operation}}',
      persistedQueryId: '',
    };
    const resolve = (value: string) =>
      value.replace('{{orderId}}', '42').replace('{{operation}}', 'Q');
    expect(buildGraphqlWirePayload(body, resolve)).toEqual({
      query: 'query Q($id: ID!) { user(id: $id) { id } }',
      variables: { id: '42' },
      operationName: 'Q',
    });
    expect(
      buildGraphqlWirePayload({
        ...body,
        operationName: 'Q',
        persistedQueryId: 'abc_DEF-123',
      }),
    ).toEqual({
      extensions: {
        persistedQuery: { version: 1, sha256Hash: 'abc_DEF-123' },
      },
      variables: { id: '{{orderId}}' },
      operationName: 'Q',
    });
    expect(persistedQueryIdError('bad id')).toMatch(/spaces/);
  });
});

describe('GraphQL response envelope details', () => {
  it('surfaces structured errors, codes, locations, paths and extensions', () => {
    const body = JSON.stringify({
      data: { user: null },
      errors: [
        {
          message: 'User not found',
          path: ['user'],
          locations: [{ line: 2, column: 3 }],
          extensions: { code: 'NOT_FOUND', traceId: 't1' },
        },
      ],
      extensions: { tracing: { duration: 4 } },
    });
    const parsed = parseGraphqlResponseEnvelope(body);
    expect(parsed.error).toBeNull();
    expect(parsed.envelope?.errors[0]).toMatchObject({
      message: 'User not found',
      code: 'NOT_FOUND',
      path: ['user'],
      locations: [{ line: 2, column: 3 }],
    });
    expect(parsed.envelope?.extensions).toEqual({ tracing: { duration: 4 } });

    const validation = validateGraphqlResponse({
      status: 200,
      body,
      query: 'query { user { id } }',
    });
    expect(validation.severity).toBe('warning');
    const finding = validation.findings.find((item) => item.code === 'partial_success');
    expect(finding?.details[0]).toContain('User not found');
    expect(finding?.details[0]).toContain('NOT_FOUND');
    expect(finding?.details[0]).toContain('path: user');
    expect(finding?.details[0]).toContain('location: 2:3');
    expect(finding?.details[0]).toContain('traceId');

    const emptyErrors = validateGraphqlResponse({
      status: 200,
      body: JSON.stringify({ errors: [] }),
    });
    expect(emptyErrors.findings.map((item) => item.code)).toContain('missing_data');
    expect(emptyErrors.severity).toBe('error');
  });
});

describe('GraphQL subscriptions over WebSocket', () => {
  const subscriptionRequest = () => {
    const request = makeNewRequest('Sub', {
      graphql: true,
      url: 'https://api.test/graphql',
    });
    request.headers = [
      { id: 'h1', key: 'Authorization', value: 'Bearer {{token}}', enabled: true },
      { id: 'h2', key: 'X-Off', value: 'no', enabled: false },
    ];
    request.body.text = 'subscription OnMessage($room: ID!) { message(room: $room) { id } }';
    request.body.operationName = 'OnMessage';
    request.body.graphqlVariables = '{"room":"{{room}}"}';
    return request;
  };

  it('builds connect params and subscription payload with resolved variables', () => {
    expect(graphqlSubscriptionWebSocketUrl('https://api.test/graphql')).toEqual({
      url: 'wss://api.test/graphql',
      error: null,
    });
    expect(graphqlSubscriptionWebSocketUrl('http://localhost:4000/graphql')).toEqual({
      url: 'ws://localhost:4000/graphql',
      error: null,
    });
    expect(graphqlSubscriptionWebSocketUrl('ftp://api.test/graphql').error).toMatch(
      /Unsupported/,
    );
    const resolve = (value: string) =>
      value.replace('{{token}}', 'abc').replace('{{room}}', 'general');
    const built = buildGraphqlSubscriptionParams(subscriptionRequest(), resolve);
    expect(built.error).toBeNull();
    expect(built.operationType).toBe('subscription');
    expect(built.operationName).toBe('OnMessage');
    expect(built.params).toMatchObject({
      url: 'wss://api.test/graphql',
      headers: [{ name: 'Authorization', value: 'Bearer abc' }],
    });
    expect(built.params?.subprotocols).toEqual([
      'graphql-transport-ws',
      'graphql-ws',
    ]);
    expect(built.payload).toEqual({
      query: subscriptionRequest().body.text,
      variables: { room: 'general' },
      operationName: 'OnMessage',
    });

    const autoAuth = makeNewRequest('Sub auth', {
      graphql: true,
      url: 'https://api.test/graphql',
    });
    autoAuth.body.text = 'subscription S { tick }';
    autoAuth.body.operationName = 'S';
    autoAuth.auth = { ...autoAuth.auth, type: 'bearer', token: '{{token}}' };
    const autoBuilt = buildGraphqlSubscriptionParams(autoAuth, resolve);
    expect(autoBuilt.params?.headers).toEqual([
      { name: 'Authorization', value: 'Bearer abc' },
    ]);

    const nonSub = subscriptionRequest();
    nonSub.body.text = 'query OnMessage { message { id } }';
    expect(buildGraphqlSubscriptionParams(nonSub, resolve).error).toMatch(
      /not a subscription/,
    );

    const multi = subscriptionRequest();
    multi.body.text = `${subscriptionRequest().body.text}\nsubscription Other { other }`;
    multi.body.operationName = '';
    expect(buildGraphqlSubscriptionParams(multi, resolve).error).toMatch(
      /multiple operations/,
    );

    const badVars = subscriptionRequest();
    badVars.body.graphqlVariables = '[1]';
    expect(buildGraphqlSubscriptionParams(badVars, resolve).error).toMatch(/JSON object/);
  });

  it('handles modern and legacy protocol messages', () => {
    expect(resolveGraphqlWsProtocol('graphql-transport-ws')).toBe('graphql-transport-ws');
    expect(resolveGraphqlWsProtocol('graphql-ws')).toBe('graphql-ws');
    expect(resolveGraphqlWsProtocol('')).toBe('graphql-transport-ws');
    expect(resolveGraphqlWsProtocol('other')).toBeNull();

    expect(
      JSON.parse(
        graphqlWsConnectionInitMessage([{ name: 'Authorization', value: 'Bearer a' }]),
      ),
    ).toEqual({
      type: 'connection_init',
      payload: {
        Authorization: 'Bearer a',
        headers: { Authorization: 'Bearer a' },
      },
    });
    expect(graphqlWsConnectionInitMessage()).toBe(
      JSON.stringify({ type: 'connection_init', payload: {} }),
    );
    expect(
      JSON.parse(
        graphqlWsSubscribeMessage('graphql-transport-ws', '1', { query: '{ x }' }),
      ),
    ).toEqual({ type: 'subscribe', id: '1', payload: { query: '{ x }' } });
    expect(
      JSON.parse(graphqlWsSubscribeMessage('graphql-ws', '1', { query: '{ x }' })),
    ).toEqual({ type: 'start', id: '1', payload: { query: '{ x }' } });
    expect(JSON.parse(graphqlWsCompleteMessage('graphql-transport-ws', '1'))).toEqual({
      type: 'complete',
      id: '1',
    });
    expect(JSON.parse(graphqlWsCompleteMessage('graphql-ws', '1'))).toEqual({
      type: 'stop',
      id: '1',
    });
    expect(graphqlWsPongMessage()).toBe('{"type":"pong"}');

    expect(interpretGraphqlWsMessage('{"type":"connection_ack"}')).toEqual({ kind: 'ack' });
    expect(interpretGraphqlWsMessage('{"type":"ping"}')).toEqual({ kind: 'ping' });
    expect(interpretGraphqlWsMessage('{"type":"ka"}')).toEqual({ kind: 'keepalive' });
    expect(
      interpretGraphqlWsMessage('{"type":"next","id":"1","payload":{"data":{"x":1}}}'),
    ).toEqual({ kind: 'next', id: '1', payload: { data: { x: 1 } } });
    expect(
      interpretGraphqlWsMessage('{"type":"data","id":"1","payload":{"data":{"x":2}}}'),
    ).toEqual({ kind: 'next', id: '1', payload: { data: { x: 2 } } });
    expect(
      interpretGraphqlWsMessage('{"type":"error","id":"1","payload":[{"message":"bad"}]}'),
    ).toEqual({ kind: 'error', id: '1', payload: [{ message: 'bad' }] });
    expect(interpretGraphqlWsMessage('{"type":"complete","id":"1"}')).toEqual({
      kind: 'complete',
      id: '1',
    });
    expect(interpretGraphqlWsMessage('not json')).toEqual({
      kind: 'unknown',
      raw: 'not json',
    });
  });
});
