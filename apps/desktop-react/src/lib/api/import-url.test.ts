import { describe, expect, it } from 'vitest';
import { utf8ToBytes } from './encoding';
import {
  ImportUrlError,
  discoverScalarSpecUrls,
  loadImportDocumentFromUrl,
  looksLikeHtmlDocument,
  normalizeImportUrl,
  type ImportUrlFetcher,
  type ImportUrlResponse,
} from './import-url';

function response(body: string, options: Partial<ImportUrlResponse> = {}): ImportUrlResponse {
  return {
    status: 200,
    headers: [{ name: 'content-type', value: 'application/json' }],
    bytes: utf8ToBytes(body),
    ...options,
  };
}

const scalarHtml = `<!doctype html>
<html><head><title>GrabAndGo API</title></head>
<body>
<div id="app"></div>
<script type="module">
  initialize(
    '%2Fscalar%2F',
    false,
    {"operationTitleSource":"path","sources":[{"title":"v1","url":"openapi/v1.json"}],"agent":{"disabled":true}},
    '')
</script>
</body></html>`;

describe('normalizeImportUrl', () => {
  it('accepts http/https URLs and defaults missing schemes to https', () => {
    expect(normalizeImportUrl('https://apiv2.grabandgo.pk/scalar')).toBe(
      'https://apiv2.grabandgo.pk/scalar',
    );
    expect(normalizeImportUrl('apiv2.grabandgo.pk/openapi/v1.json')).toBe(
      'https://apiv2.grabandgo.pk/openapi/v1.json',
    );
    expect(normalizeImportUrl(' http://localhost:8080/openapi.json ')).toBe(
      'http://localhost:8080/openapi.json',
    );
  });

  it('rejects empty and non-http(s) URLs', () => {
    expect(() => normalizeImportUrl('')).toThrow(ImportUrlError);
    expect(() => normalizeImportUrl('file:///tmp/openapi.json')).toThrow(/http:\/\/ or https:\/\//);
    expect(() => normalizeImportUrl('javascript:alert(1)')).toThrow(ImportUrlError);
  });
});

describe('Scalar API docs discovery', () => {
  it('detects HTML documents without misclassifying XML', () => {
    expect(looksLikeHtmlDocument(scalarHtml)).toBe(true);
    expect(looksLikeHtmlDocument('any', 'text/html; charset=utf-8')).toBe(true);
    expect(looksLikeHtmlDocument('<?xml version="1.0"?><definitions/>', 'text/xml')).toBe(false);
    expect(looksLikeHtmlDocument('{"openapi":"3.1.1"}')).toBe(false);
  });

  it('extracts Scalar source URLs in page-relative and origin-root forms', () => {
    expect(discoverScalarSpecUrls(scalarHtml, 'https://apiv2.grabandgo.pk/scalar')).toEqual([
      'https://apiv2.grabandgo.pk/openapi/v1.json',
    ]);
    expect(discoverScalarSpecUrls(scalarHtml, 'https://apiv2.grabandgo.pk/scalar/')).toEqual([
      'https://apiv2.grabandgo.pk/scalar/openapi/v1.json',
      'https://apiv2.grabandgo.pk/openapi/v1.json',
    ]);
  });

  it('follows a Scalar page to its root-relative OpenAPI document', async () => {
    const calls: string[] = [];
    const fetchMock: ImportUrlFetcher = async (url) => {
      calls.push(url);
      if (url === 'https://apiv2.grabandgo.pk/scalar/') {
        return response(scalarHtml, {
          headers: [{ name: 'content-type', value: 'text/html; charset=utf-8' }],
        });
      }
      if (url === 'https://apiv2.grabandgo.pk/scalar/openapi/v1.json') {
        return response('{"message":"not found"}', { status: 404 });
      }
      if (url === 'https://apiv2.grabandgo.pk/openapi/v1.json') {
        return response('{"openapi":"3.1.1","info":{"title":"GrabAndGo.Api | v1"}}');
      }
      return response('', { status: 404 });
    };
    const loaded = await loadImportDocumentFromUrl(
      'https://apiv2.grabandgo.pk/scalar/',
      fetchMock,
    );
    expect(loaded.sourceUrl).toBe('https://apiv2.grabandgo.pk/openapi/v1.json');
    expect(loaded.discoveredFrom).toBe('https://apiv2.grabandgo.pk/scalar/');
    expect(loaded.content).toContain('GrabAndGo.Api');
    expect(calls).toEqual([
      'https://apiv2.grabandgo.pk/scalar/',
      'https://apiv2.grabandgo.pk/scalar/openapi/v1.json',
      'https://apiv2.grabandgo.pk/openapi/v1.json',
    ]);
  });

  it('discovers the spec from a no-trailing-slash Scalar URL', async () => {
    const calls: string[] = [];
    const fetchMock: ImportUrlFetcher = async (url) => {
      calls.push(url);
      if (url === 'https://apiv2.grabandgo.pk/scalar') {
        return response(scalarHtml, {
          headers: [{ name: 'content-type', value: 'text/html' }],
        });
      }
      if (url === 'https://apiv2.grabandgo.pk/openapi/v1.json') {
        return response('{"openapi":"3.1.1"}');
      }
      return response('', { status: 404 });
    };
    const loaded = await loadImportDocumentFromUrl(
      'https://apiv2.grabandgo.pk/scalar',
      fetchMock,
    );
    expect(loaded.sourceUrl).toBe('https://apiv2.grabandgo.pk/openapi/v1.json');
    expect(calls).toEqual([
      'https://apiv2.grabandgo.pk/scalar',
      'https://apiv2.grabandgo.pk/openapi/v1.json',
    ]);
  });

  it('reports clear errors for HTML pages with no discoverable spec', async () => {
    const fetchMock: ImportUrlFetcher = async () =>
      response('<html><body>Not API docs</body></html>', {
        headers: [{ name: 'content-type', value: 'text/html' }],
      });
    await expect(
      loadImportDocumentFromUrl('https://example.com/', fetchMock),
    ).rejects.toThrow(/returned an HTML page/);
  });
});

describe('loadImportDocumentFromUrl', () => {
  it('returns direct JSON/YAML documents unchanged', async () => {
    const fetchMock: ImportUrlFetcher = async () =>
      response('openapi: 3.1.0\ninfo:\n  title: Demo\n', {
        headers: [{ name: 'content-type', value: 'application/yaml' }],
      });
    const loaded = await loadImportDocumentFromUrl(
      'https://example.com/openapi.yaml',
      fetchMock,
    );
    expect(loaded.sourceUrl).toBe('https://example.com/openapi.yaml');
    expect(loaded.content).toContain('openapi: 3.1.0');
    expect(loaded.contentType).toBe('application/yaml');
    expect(loaded.discoveredFrom).toBeUndefined();
  });

  it('surfaces HTTP, transport and empty-document errors', async () => {
    await expect(
      loadImportDocumentFromUrl('https://example.com/missing', async () =>
        response('no', { status: 404 }),
      ),
    ).rejects.toThrow(/HTTP 404/);

    await expect(
      loadImportDocumentFromUrl('https://example.com/offline', async () => ({
        status: 0,
        bytes: new Uint8Array(),
        error: 'Request timed out after 30000 ms',
      })),
    ).rejects.toThrow(/Request timed out/);

    await expect(
      loadImportDocumentFromUrl('https://example.com/empty', async () =>
        response('   '),
      ),
    ).rejects.toThrow(/empty/);
  });

  it('enforces the URL import size limit', async () => {
    const fetchMock: ImportUrlFetcher = async () =>
      response('{"openapi":"3.1.1"}');
    await expect(
      loadImportDocumentFromUrl('https://example.com/openapi.json', fetchMock, {
        maxBytes: 8,
      }),
    ).rejects.toThrow(/exceeds the .* URL import limit/);
  });

  it('reports when discovered spec candidates all fail', async () => {
    const fetchMock: ImportUrlFetcher = async (url) => {
      if (url === 'https://example.com/scalar') {
        return response(scalarHtml, {
          headers: [{ name: 'content-type', value: 'text/html' }],
        });
      }
      return response('', { status: 404 });
    };
    await expect(
      loadImportDocumentFromUrl('https://example.com/scalar', fetchMock),
    ).rejects.toThrow(/no importable document could be fetched/);
  });
});
