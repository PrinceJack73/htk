/** Code snippet generation for API requests. */

export type SnippetFormat =
  | 'curl'
  | 'grpcurl'
  | 'httpie'
  | 'fetch'
  | 'pythonRequests'
  | 'pythonHttpx'
  | 'go'
  | 'rust'
  | 'raw'
  | 'pytest'
  | 'jest'
  | 'goTest';

export const SNIPPET_FORMATS: { id: SnippetFormat; label: string; isTest?: boolean }[] = [
  { id: 'curl', label: 'cURL' },
  { id: 'grpcurl', label: 'gRPCurl' },
  { id: 'httpie', label: 'HTTPie' },
  { id: 'fetch', label: 'JavaScript fetch' },
  { id: 'pythonRequests', label: 'Python requests' },
  { id: 'pythonHttpx', label: 'Python httpx' },
  { id: 'go', label: 'Go' },
  { id: 'rust', label: 'Rust reqwest' },
  { id: 'raw', label: 'Raw HTTP' },
  { id: 'pytest', label: 'pytest', isTest: true },
  { id: 'jest', label: 'Jest', isTest: true },
  { id: 'goTest', label: 'Go test', isTest: true },
];

export interface SnippetRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string | null;
  status?: number;
}

export const CURL_SKIPPED_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'upgrade',
  'proxy-connection',
]);

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function buildCurlCommand(request: {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string | null;
}): string {
  const parts = [`curl -X ${request.method.toUpperCase()} ${shellQuote(request.url)}`];
  for (const [name, value] of Object.entries(request.headers ?? {})) {
    const lower = name.toLowerCase();
    if (!name || lower.startsWith(':') || CURL_SKIPPED_HEADERS.has(lower)) continue;
    if (value.includes("'") || value.includes('\n') || value.includes('\r')) continue;
    parts.push(`-H ${shellQuote(`${name}: ${value}`)}`);
  }
  if (request.body) parts.push(`--data-raw ${shellQuote(request.body)}`);
  return parts.join(' ');
}

function grpcurlDuration(ms: number): string {
  if (ms > 0 && ms % 60000 === 0) return `${ms / 60000}m`;
  if (ms > 0 && ms % 1000 === 0) return `${ms / 1000}s`;
  return `${ms}ms`;
}

/** Build a gRPCurl command from a gRPC request model. */
export function buildGrpcurlCommand(input: {
  url: string;
  tls?: boolean;
  verifyTls?: boolean;
  timeoutMs?: number;
  messageJson?: string;
  metadataText?: string;
  headers?: Record<string, string>;
  schemaName?: string;
}): string {
  const rawUrl = input.url.trim();
  let scheme = '';
  let authority = '';
  let methodPath = '';
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/.exec(rawUrl);
  if (schemeMatch) {
    scheme = schemeMatch[1].toLowerCase();
    const rest = schemeMatch[2];
    const slash = rest.indexOf('/');
    authority = slash >= 0 ? rest.slice(0, slash) : rest;
    methodPath = slash >= 0 ? rest.slice(slash + 1) : '';
  } else {
    const slash = rawUrl.indexOf('/');
    authority = slash >= 0 ? rawUrl.slice(0, slash) : rawUrl;
    methodPath = slash >= 0 ? rawUrl.slice(slash + 1) : '';
  }
  methodPath = methodPath.split(/[?#]/)[0].replace(/^\/+/, '');
  const plaintext =
    input.tls === false || scheme === 'http' || scheme === 'grpc';
  const insecure = !plaintext && input.verifyTls === false;

  const metadata = new Map<string, string>();
  for (const [name, value] of Object.entries(input.headers ?? {})) {
    const key = name.trim();
    if (!key) continue;
    metadata.set(key.toLowerCase(), `${key}: ${value}`);
  }
  for (const line of String(input.metadataText ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    const key = trimmed.slice(0, colon).trim();
    if (!key) continue;
    metadata.set(key.toLowerCase(), `${key}: ${trimmed.slice(colon + 1).trim()}`);
  }

  const args: string[] = ['grpcurl'];
  if (plaintext) args.push('-plaintext');
  if (insecure) args.push('-insecure');
  for (const header of metadata.values()) {
    args.push('-H', shellQuote(header));
  }
  const messageJson = String(input.messageJson ?? '').trim() || '{}';
  args.push('-d', shellQuote(messageJson));
  if (input.timeoutMs != null && input.timeoutMs > 0) {
    args.push('-max-time', grpcurlDuration(input.timeoutMs));
  }
  if (authority) args.push(shellQuote(authority));
  if (methodPath) args.push(shellQuote(methodPath));
  const schemaName = String(input.schemaName ?? '').trim();
  const notes: string[] = [];
  if (schemaName && schemaName !== 'reflection') {
    notes.push(
      `# Schema source: ${schemaName}; use -proto/-import-path or rely on server reflection.`,
    );
  }
  return [...notes, args.join(' ')].join('\n');
}

const jsString = (value: string) => JSON.stringify(value);
const pyString = (value: string) =>
  `'${value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')}'`;
const goString = (value: string) => JSON.stringify(value);
const rustString = (value: string) =>
  `"${value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')}"`;

function headersOf(request: SnippetRequest): [string, string][] {
  return Object.entries(request.headers).filter(
    ([name]) =>
      name && !name.startsWith(':') && !CURL_SKIPPED_HEADERS.has(name.toLowerCase()),
  );
}

export function buildSnippet(format: SnippetFormat, raw: SnippetRequest): string {
  const request: SnippetRequest = {
    ...raw,
    method: raw.method.toUpperCase(),
    body: raw.body ?? '',
    status: raw.status ?? 0,
  };
  const hasBody = !!request.body;
  const headers = headersOf(request);
  switch (format) {
    case 'curl':
      return buildCurlCommand(request);
    case 'grpcurl':
      return `# gRPCurl snippets require a gRPC request (${request.url})`;
    case 'httpie': {
      const lines = [`http ${request.method} ${shellQuote(request.url)}`];
      for (const [key, value] of headers) lines.push(`  ${shellQuote(`${key}: ${value}`)}`);
      if (hasBody) lines.push(`  --raw ${shellQuote(request.body!)}`);
      return lines.join(' \\\n');
    }
    case 'fetch': {
      const lines = [
        `const response = await fetch(${jsString(request.url)}, {`,
        `  method: ${jsString(request.method)},`,
      ];
      if (headers.length) {
        lines.push('  headers: {');
        for (const [key, value] of headers) {
          lines.push(`    ${jsString(key)}: ${jsString(value)},`);
        }
        lines.push('  },');
      }
      if (hasBody) lines.push(`  body: ${jsString(request.body!)},`);
      lines.push('});', '', 'const text = await response.text();', 'console.log(response.status, text);');
      return lines.join('\n');
    }
    case 'pythonRequests':
    case 'pythonHttpx': {
      const pkg = format === 'pythonHttpx' ? 'httpx' : 'requests';
      const lines = [`import ${pkg}`, ''];
      if (headers.length) {
        lines.push('headers = {');
        for (const [key, value] of headers) {
          lines.push(`    ${pyString(key)}: ${pyString(value)},`);
        }
        lines.push('}', '');
      }
      lines.push(`response = ${pkg}.request(`, `    ${pyString(request.method)},`, `    ${pyString(request.url)},`);
      if (headers.length) lines.push('    headers=headers,');
      if (hasBody) lines.push(`    data=${pyString(request.body!)},`);
      lines.push(')', '', 'print(response.status_code)', 'print(response.text)');
      return lines.join('\n');
    }
    case 'go': {
      const lines = [
        'package main',
        '',
        'import (',
        '    "fmt"',
        '    "io"',
        '    "net/http"',
        '    "strings"',
        ')',
        '',
        'func main() {',
      ];
      if (hasBody) lines.push(`    body := strings.NewReader(${goString(request.body!)})`);
      else lines.push('    var body io.Reader');
      lines.push(
        `    req, err := http.NewRequest(${goString(request.method)}, ${goString(request.url)}, body)`,
        '    if err != nil {',
        '        panic(err)',
        '    }',
      );
      for (const [key, value] of headers) {
        lines.push(`    req.Header.Set(${goString(key)}, ${goString(value)})`);
      }
      lines.push(
        '    resp, err := http.DefaultClient.Do(req)',
        '    if err != nil {',
        '        panic(err)',
        '    }',
        '    defer resp.Body.Close()',
        '    data, _ := io.ReadAll(resp.Body)',
        '    fmt.Println(resp.StatusCode, string(data))',
        '}',
      );
      return lines.join('\n');
    }
    case 'rust': {
      const methodMap: Record<string, string> = {
        GET: 'get',
        POST: 'post',
        PUT: 'put',
        PATCH: 'patch',
        DELETE: 'delete',
        HEAD: 'head',
      };
      const method = methodMap[request.method] ?? 'request';
      const lines = ['let client = reqwest::Client::new();', 'let response = client'];
      if (method === 'request') {
        lines.push(
          `    .request(reqwest::Method::from_bytes(b${rustString(request.method)}).unwrap(), ${rustString(request.url)})`,
        );
      } else {
        lines.push(`    .${method}(${rustString(request.url)})`);
      }
      for (const [key, value] of headers) {
        lines.push(`    .header(${rustString(key)}, ${rustString(value)})`);
      }
      if (hasBody) lines.push(`    .body(${rustString(request.body!)})`);
      lines.push(
        '    .send()',
        '    .await?;',
        'println!("{}", response.status());',
        'println!("{}", response.text().await?);',
      );
      return lines.join('\n');
    }
    case 'raw': {
      let path = request.url;
      let authority = '';
      try {
        const url = new URL(request.url);
        path = `${url.pathname || '/'}${url.search}`;
        authority = url.host;
      } catch {
        // Keep raw URL.
      }
      const lines = [`${request.method} ${path} HTTP/1.1`];
      for (const [key, value] of headers) lines.push(`${key}: ${value}`);
      if (authority) lines.push(`Host: ${authority}`);
      if (hasBody) lines.push(`Content-Length: ${new TextEncoder().encode(request.body!).length}`);
      lines.push('', request.body ?? '');
      return lines.join('\n');
    }
    case 'pytest': {
      const lines = [
        'import requests',
        '',
        'def test_request():',
        '    response = requests.request(',
        `        ${pyString(request.method)},`,
        `        ${pyString(request.url)},`,
      ];
      if (headers.length) {
        lines.push('        headers={');
        for (const [key, value] of headers) {
          lines.push(`            ${pyString(key)}: ${pyString(value)},`);
        }
        lines.push('        },');
      }
      if (hasBody) lines.push(`        data=${pyString(request.body!)},`);
      lines.push('    )');
      lines.push(
        request.status
          ? `    assert response.status_code == ${request.status}`
          : '    assert response.ok',
      );
      return lines.join('\n');
    }
    case 'jest': {
      const lines = [
        "test('request', async () => {",
        `  const response = await fetch(${jsString(request.url)}, {`,
        `    method: ${jsString(request.method)},`,
      ];
      if (headers.length) {
        lines.push('    headers: {');
        for (const [key, value] of headers) {
          lines.push(`      ${jsString(key)}: ${jsString(value)},`);
        }
        lines.push('    },');
      }
      if (hasBody) lines.push(`    body: ${jsString(request.body!)},`);
      lines.push('  });');
      lines.push(
        request.status
          ? `  expect(response.status).toBe(${request.status});`
          : '  expect(response.ok).toBe(true);',
      );
      lines.push('  expect(await response.text()).toBeDefined();', '});');
      return lines.join('\n');
    }
    case 'goTest': {
      const lines = [
        'package main',
        '',
        'import (',
        '    "io"',
        '    "net/http"',
        '    "strings"',
        '    "testing"',
        ')',
        '',
        'func TestRequest(t *testing.T) {',
      ];
      if (hasBody) lines.push(`    body := strings.NewReader(${goString(request.body!)})`);
      else lines.push('    var body io.Reader');
      lines.push(
        `    req, err := http.NewRequest(${goString(request.method)}, ${goString(request.url)}, body)`,
        '    if err != nil {',
        '        t.Fatal(err)',
        '    }',
      );
      for (const [key, value] of headers) {
        lines.push(`    req.Header.Set(${goString(key)}, ${goString(value)})`);
      }
      lines.push(
        '    resp, err := http.DefaultClient.Do(req)',
        '    if err != nil {',
        '        t.Fatal(err)',
        '    }',
        '    defer resp.Body.Close()',
      );
      if (request.status) {
        lines.push(
          `    if resp.StatusCode != ${request.status} {`,
          `        t.Fatalf("expected ${request.status}, got %d", resp.StatusCode)`,
          '    }',
        );
      }
      lines.push('    _, _ = io.Copy(io.Discard, resp.Body)', '}');
      return lines.join('\n');
    }
  }
}
