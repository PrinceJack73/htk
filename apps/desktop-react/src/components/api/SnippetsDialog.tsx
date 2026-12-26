import { useMemo, useState } from 'react';
import { Check, Copy, Code2 } from 'lucide-react';
import type { ApiWorkspace } from '@/lib/use-api';
import {
  effectiveAuth,
  authAuthorizationValue,
  mergeUrlParams,
} from '@/lib/api-model';
import {
  SNIPPET_FORMATS,
  buildGrpcurlCommand,
  buildSnippet,
  type SnippetFormat,
} from '@/lib/api/snippets';
import { buildGraphqlWirePayload } from '@/lib/api/graphql';
import { CodeEditor } from '@/components/htk/CodeEditor';
import { cn } from '@/lib/utils';
import { Button, Label, Modal } from './ui';

function languageFor(format: SnippetFormat): string {
  if (format === 'curl' || format === 'grpcurl' || format === 'httpie' || format === 'raw') {
    return 'plaintext';
  }
  if (format === 'fetch' || format === 'jest') return 'javascript';
  if (format === 'pythonRequests' || format === 'pythonHttpx' || format === 'pytest') return 'python';
  if (format === 'go' || format === 'goTest') return 'go';
  if (format === 'rust') return 'rust';
  return 'plaintext';
}

export function SnippetsDialog({
  workspace,
  onClose,
}: {
  workspace: ApiWorkspace;
  onClose: () => void;
}) {
  const [format, setFormat] = useState<SnippetFormat>('curl');
  const [copied, setCopied] = useState(false);
  const request = workspace.selectedRequest;
  const collection = workspace.selectedCollection;
  const isGrpc = request?.body.mode === 'grpc';
  const activeFormat: SnippetFormat = isGrpc ? 'grpcurl' : format;
  const formats = isGrpc
    ? SNIPPET_FORMATS.filter((item) => item.id === 'grpcurl')
    : SNIPPET_FORMATS.filter((item) => item.id !== 'grpcurl');

  const snippet = useMemo(() => {
    if (!request || !collection) return '';
    const resolve = (value: string) => workspace.resolvePreviewText(value);
    const resolvedAuth = effectiveAuth(request.auth, collection.auth);
    let url = resolve(request.url);
    const params = request.params
      .filter((param) => param.enabled && param.key)
      .map((param) => ({
        ...param,
        key: resolve(param.key),
        value: resolve(param.value),
      }));
    const hasQuery = url.includes('?');
    for (const param of params) {
      const separator = hasQuery || url.includes('?') ? '&' : '?';
      url += `${separator}${encodeURIComponent(param.key)}=${encodeURIComponent(param.value)}`;
    }
    if (resolvedAuth.type === 'apikey' && resolvedAuth.apiKeyName && !resolvedAuth.apiKeyInHeader) {
      const separator = url.includes('?') ? '&' : '?';
      url += `${separator}${encodeURIComponent(resolve(resolvedAuth.apiKeyName))}=${encodeURIComponent(resolve(resolvedAuth.apiKeyValue))}`;
    }
    const headers: Record<string, string> = {};
    for (const header of request.headers) {
      if (!header.enabled || !header.key) continue;
      headers[resolve(header.key)] = resolve(header.value);
    }
    const ensureHeader = (name: string, value: string) => {
      if (
        !Object.keys(headers).some(
          (key) => key.toLowerCase() === name.toLowerCase(),
        )
      ) {
        headers[name] = value;
      }
    };
    const auth = {
      ...resolvedAuth,
      username: resolve(resolvedAuth.username),
      password: resolve(resolvedAuth.password),
      token: resolve(resolvedAuth.token),
      apiKeyName: resolve(resolvedAuth.apiKeyName),
      apiKeyValue: resolve(resolvedAuth.apiKeyValue),
    };
    const authorization = authAuthorizationValue(auth);
    if (authorization) ensureHeader('Authorization', authorization);
    if (auth.type === 'apikey' && auth.apiKeyName && auth.apiKeyInHeader) {
      ensureHeader(auth.apiKeyName, auth.apiKeyValue);
    }
    if (request.body.mode === 'grpc') {
      return buildGrpcurlCommand({
        url,
        tls: request.body.grpcTls,
        verifyTls: request.settings.verifyTls,
        timeoutMs: request.settings.timeoutMs,
        messageJson: resolve(request.body.text),
        metadataText: resolve(request.body.grpcMetadata),
        headers,
        schemaName: resolve(request.body.grpcSchemaName),
      });
    }
    let bodyText: string | null = null;
    const body = request.body;
    if (body.mode === 'raw' || body.mode === 'json') {
      bodyText = resolve(body.text);
      if (body.mode === 'json') ensureHeader('Content-Type', 'application/json');
    } else if (body.mode === 'base64') {
      bodyText = resolve(body.base64);
      ensureHeader('Content-Type', 'application/octet-stream');
    } else if (body.mode === 'graphql') {
      const payload = buildGraphqlWirePayload(body, resolve);
      bodyText = JSON.stringify(payload, null, 2);
      ensureHeader('Content-Type', 'application/json');
    } else if (body.mode === 'multipart') {
      bodyText = body.multipart
        .filter((field) => field.enabled && field.name)
        .map((field) =>
          field.isFile
            ? `${resolve(field.name)}=@${resolve(field.path)}`
            : `${resolve(field.name)}=${resolve(field.value)}`,
        )
        .join('&');
    }
    return buildSnippet(format, {
      method: body.mode === 'graphql' ? 'POST' : resolve(request.method).toUpperCase(),
      url,
      headers,
      body: bodyText,
    });
  }, [request, collection, format, workspace]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(snippet);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Ignore clipboard denial.
    }
  };

  return (
    <Modal
      title="Code snippet"
      subtitle={request?.name ?? 'Generate a ready-to-run request'}
      icon={<Code2 size={16} />}
      onClose={onClose}
      width={820}
      height={620}
      footer={
        <div className="flex w-full items-center gap-2">
          <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
            Uses resolved visible variables; secret values are masked.
          </span>
          <div className="flex-1" />
          <Button size="sm" variant="signal" onClick={() => void copy()}>
            {copied ? <Check size={12} /> : <Copy size={12} />}
            {copied ? 'Copied' : 'Copy snippet'}
          </Button>
        </div>
      }
    >
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex shrink-0 flex-wrap gap-1 border-b border-[var(--htk-hairline)] p-2">
          {formats.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setFormat(item.id)}
              className={cn(
                'h-6 rounded px-2 text-[11px] outline-none',
                activeFormat === item.id
                  ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                  : 'text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)]',
              )}
            >
              {item.label}
            </button>
          ))}
        </div>
        <div className="min-h-0 flex-1">
          <CodeEditor
            value={snippet}
            language={languageFor(activeFormat)}
            readOnly
            ariaLabel="Generated code snippet"
          />
        </div>
      </div>
    </Modal>
  );
}
