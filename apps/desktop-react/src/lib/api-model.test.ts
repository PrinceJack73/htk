import { describe, expect, it } from 'vitest';
import type { ApiCollectionDocument } from '@shared/contract';
import {
  addRequestToCollection,
  buildSendDocument,
  collectionToDocument,
  findRequest,
  parseCollection,
  updateRequest,
} from './api-model';

function docFrom(raw: Record<string, unknown>): ApiCollectionDocument {
  return {
    id: 'col_1',
    name: 'Test collection',
    document: JSON.stringify(raw),
    updatedAtUnixMs: 10,
  };
}

function sampleRaw(): Record<string, any> {
  return {
    version: 3,
    id: 'col_local',
    name: 'Test collection',
    custom_collection_flag: true,
    variables: [
      { key: 'host', value: 'api.test', enabled: true },
      { key: 'unused', value: 'no', enabled: false },
    ],
    auth: { type: 'bearer', token: 'collection-token' },
    items: [
      {
        type: 'request',
        id: 'req_1',
        name: 'Get thing',
        method: 'get',
        url: 'https://{{host}}/thing',
        custom_request_flag: 'keep',
        headers: [
          { key: 'X-Test', value: 'one', enabled: true },
          { name: 'X-Disabled', value: 'no', disabled: true },
        ],
        params: [
          { key: 'q', value: 'a b', enabled: true },
          { key: 'skip', value: 'nope', enabled: false },
        ],
        body: { mode: 'none', text: '', base64: '' },
        settings: {
          timeout_ms: 1234,
          follow_redirects: false,
          max_redirects: 2,
          http_version: 'h2',
          verify_tls: true,
          cookies: false,
        },
        auth: { type: 'inherit' },
      },
    ],
  };
}

describe('api model', () => {
  it('parses a collection document and resolves the request tree', () => {
    const collection = parseCollection(docFrom(sampleRaw()));
    const request = findRequest(collection, 'req_1');
    expect(request).not.toBeNull();
    expect(request?.method).toBe('GET');
    expect(request?.headers).toHaveLength(2);
    expect(request?.headers[1].enabled).toBe(false);
    expect(request?.settings.timeoutMs).toBe(1234);
    expect(request?.settings.followRedirects).toBe(false);
  });

  it('builds the daemon RequestSpec with resolved variables, auth, params and context', () => {
    const collection = parseCollection(docFrom(sampleRaw()));
    const request = findRequest(collection, 'req_1')!;
    const spec = buildSendDocument(collection, request);
    expect(spec.method).toBe('GET');
    expect(spec.url).toBe('https://api.test/thing?q=a%20b');
    expect(spec.headers).toEqual([
      { name: 'X-Test', value: 'one' },
      { name: 'Authorization', value: 'Bearer collection-token' },
    ]);
    expect(spec.settings).toMatchObject({
      timeout_ms: 1234,
      follow_redirects: false,
      max_redirects: 2,
      http_version: 'h2',
      cookies: false,
    });
    expect(spec.context_id).toBe('col_1');
  });

  it('updates a request while preserving unknown collection and request fields', () => {
    const collection = parseCollection(docFrom(sampleRaw()));
    const updated = updateRequest(collection, 'req_1', (request) => ({
      ...request,
      method: 'POST',
      body: { ...request.body, mode: 'json', text: '{"a":1}' },
    }));
    const saved = JSON.parse(collectionToDocument(updated).document);
    expect(saved.custom_collection_flag).toBe(true);
    const request = saved.items[0];
    expect(request.custom_request_flag).toBe('keep');
    expect(request.method).toBe('POST');
    expect(request.body).toEqual({
      mode: 'json',
      text: '{"a":1}',
      base64: '',
    });

    const rebuilt = parseCollection({
      ...collectionToDocument(updated),
      document: JSON.stringify(saved),
    });
    const spec = buildSendDocument(rebuilt, findRequest(rebuilt, 'req_1')!);
    expect(spec.body).toEqual({
      mode: 'json',
      text: '{"a":1}',
      base64: '',
    });
    expect((spec.headers as { name: string }[]).some((h) => h.name === 'Content-Type')).toBe(
      true,
    );
  });

  it('creates GraphQL requests as POST with query, variables and operation envelope', () => {
    const collection = parseCollection(docFrom(sampleRaw()));
    const added = addRequestToCollection(collection, 'GraphQL request', true);
    const request = added.request;
    expect(request.method).toBe('POST');
    expect(request.body.mode).toBe('graphql');
    expect(request.body.operationName).toBe('MyQuery');
    const edited = updateRequest(added.collection, request.id, (current) => ({
      ...current,
      url: 'https://api.test/graphql',
      body: {
        ...current.body,
        text: 'query Other($id: ID!) { viewer(id: $id) { id } }',
        graphqlVariables: '{"id": "7"}',
        operationName: 'Other',
      },
    }));
    const spec = buildSendDocument(
      edited,
      findRequest(edited, request.id)!,
    );
    expect(spec.method).toBe('POST');
    expect(spec.body.mode).toBe('graphql');
    expect(JSON.parse(String(spec.body.text))).toEqual({
      query: 'query Other($id: ID!) { viewer(id: $id) { id } }',
      variables: { id: '7' },
      operationName: 'Other',
    });
  });
});
