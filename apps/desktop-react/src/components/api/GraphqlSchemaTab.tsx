import { useEffect, useState } from 'react';
import {
  Database,
  FolderOpen,
  Globe,
  RefreshCw,
  X,
} from 'lucide-react';
import type { ApiWorkspace } from '@/lib/use-api';
import {
  schemaTypeCount,
  schemaToSdl,
} from '@/lib/api/graphql';
import { base64ToBytes, bytesToUtf8 } from '@/lib/api/encoding';
import { CodeEditor } from '@/components/htk/CodeEditor';
import { IconButton, Input } from './ui';
import { Button, Label, Notice } from './ui';

export function GraphqlSchemaTab({ workspace }: { workspace: ApiWorkspace }) {
  const request = workspace.selectedRequest;
  const [path, setPath] = useState('');
  const [url, setUrl] = useState('');
  const [showSdl, setShowSdl] = useState(false);

  const localFile = request ? workspace.localSchemaFilePathFor(request.id) : '';
  const attachedUrl = request?.graphqlSchemaUrl ?? '';

  useEffect(() => {
    setPath(localFile);
  }, [localFile]);
  useEffect(() => {
    setUrl(attachedUrl);
  }, [attachedUrl]);

  if (!request) return null;

  const source = attachedUrl.trim()
    ? 'url'
    : localFile.trim()
      ? 'file'
      : 'introspection';
  const schema = workspace.graphqlSchema;
  const loading = workspace.graphqlSchemaLoading;
  const error = workspace.graphqlSchemaError?.trim() ?? '';

  const importSchema = async () => {
    if (loading) return;
    try {
      const picked = await window.htk.dialogs.openFile([
        { name: 'GraphQL schema', extensions: ['graphql', 'gql', 'graphqls', 'sdl', 'json'] },
      ]);
      if (!picked) return;
      await workspace.attachGraphqlSchemaFile(picked);
    } catch (err) {
      // Surface as a schema error by attaching a path hint; the hook owns errors.
      console.error(err);
    }
  };

  return (
    <div className="space-y-3 p-3">
      <div className="flex items-center gap-2">
        <Label>Schema</Label>
        {schema ? (
          <span className="font-mono text-[11px] text-[var(--htk-signal)]">
            {schemaTypeCount(schema)} types
          </span>
        ) : null}
        <div className="flex-1" />
        {schema ? (
          <Button size="xs" variant="quiet" onClick={() => setShowSdl((open) => !open)}>
            {showSdl ? 'Hide SDL' : 'View SDL'}
          </Button>
        ) : null}
      </div>

      <div className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] p-3">
        <div className="flex items-start gap-2">
          <span
            className="mt-0.5"
            style={{
              color: source === 'introspection' ? 'var(--htk-text-tertiary)' : 'var(--htk-signal)',
            }}
          >
            {source === 'file' ? (
              <FolderOpen size={14} />
            ) : source === 'url' ? (
              <Globe size={14} />
            ) : (
              <Database size={14} />
            )}
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[12px] text-[var(--htk-text-primary)]">
              {source === 'file'
                ? 'Schema document attached from a local file'
                : source === 'url'
                  ? 'Schema document attached from a URL'
                  : 'No schema document attached. This request uses GraphQL introspection.'}
            </div>
            {source !== 'introspection' ? (
              <div className="mt-0.5 break-all font-mono text-[11px] text-[var(--htk-text-tertiary)]">
                {source === 'file' ? localFile : attachedUrl}
              </div>
            ) : null}
          </div>
        </div>
        {loading ? (
          <div className="mt-2 flex items-center gap-2 text-[11px] text-[var(--htk-text-secondary)]">
            <span className="h-3 w-3 animate-spin rounded-full border border-[var(--htk-hairline)] border-t-[var(--htk-signal)]" />
            Loading schema…
          </div>
        ) : null}
        {error ? (
          <div className="mt-2">
            <Notice tone="danger">{error}</Notice>
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" disabled={loading} onClick={() => void importSchema()}>
          <FolderOpen size={12} /> Import a GraphQL schema
        </Button>
        <Button
          size="sm"
          variant="quiet"
          disabled={loading}
          onClick={() => void workspace.refreshGraphqlSchema()}
        >
          <RefreshCw size={12} /> Refresh
        </Button>
        <Button
          size="sm"
          variant="quiet"
          disabled={loading}
          onClick={() => void workspace.useGraphqlIntrospection()}
        >
          <Database size={12} /> Use GraphQL introspection
        </Button>
      </div>

      <div>
        <Label>Local schema file</Label>
        <div className="mt-1 flex items-center gap-2">
          <Input
            value={path}
            onChange={setPath}
            placeholder="Path to a .graphql, .sdl or .json schema"
            onKeyDown={(event) => {
              if (event.key === 'Enter') void workspace.attachGraphqlSchemaPath(path);
            }}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={!path.trim() || loading}
            onClick={() => void workspace.attachGraphqlSchemaPath(path)}
          >
            Attach
          </Button>
        </div>
      </div>

      <div>
        <Label>Schema document URL</Label>
        <div className="mt-1 flex items-center gap-2">
          <Input
            value={url}
            onChange={setUrl}
            placeholder="https://example.com/schema.graphql"
            onKeyDown={(event) => {
              if (event.key === 'Enter') void workspace.attachGraphqlSchemaUrl(url);
            }}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={!url.trim() || loading}
            onClick={() => void workspace.attachGraphqlSchemaUrl(url)}
          >
            Attach
          </Button>
        </div>
        {attachedUrl ? (
          <button
            type="button"
            className="mt-1 text-[11px] text-[var(--htk-text-tertiary)] underline hover:text-[var(--htk-text-primary)]"
            onClick={() => void workspace.useGraphqlIntrospection()}
          >
            Detach schema URL
          </button>
        ) : null}
      </div>

      {workspace.graphqlRecent.length > 0 ? (
        <div>
          <Label>Recent locations</Label>
          <div className="mt-1 space-y-1">
            {workspace.graphqlRecent.map((location) => (
              <div
                key={`${location.kind}:${location.location}`}
                className="flex items-center gap-1 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)]"
              >
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => {
                    if (location.kind === 'file') {
                      void workspace.attachGraphqlSchemaPath(location.location);
                    } else {
                      void workspace.attachGraphqlSchemaUrl(location.location);
                    }
                  }}
                  className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left outline-none hover:bg-[var(--htk-raised)]"
                >
                  {location.kind === 'file' ? (
                    <FolderOpen size={12} className="text-[var(--htk-text-tertiary)]" />
                  ) : (
                    <Globe size={12} className="text-[var(--htk-text-tertiary)]" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[12px] text-[var(--htk-text-primary)]">
                      {workspace.locationDisplayName(location) || location.location}
                    </div>
                    <div className="truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
                      {location.location}
                    </div>
                  </div>
                </button>
                <IconButton
                  label="Forget recent location"
                  onClick={() => workspace.forgetRecentSchema(location)}
                >
                  <X size={11} />
                </IconButton>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {showSdl && schema ? (
        <div className="h-[280px] overflow-hidden rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)]">
          <CodeEditor
            value={schemaToSdl(schema)}
            language="graphql"
            readOnly
            ariaLabel="GraphQL schema SDL"
          />
        </div>
      ) : null}

      <div className="text-[11px] leading-[1.4] text-[var(--htk-text-tertiary)]">
        An attached schema document is a live reference: a URL travels with the request, while a
        local file stays on this machine. Schema URLs and introspection use the request's current
        headers, auth and variables; if a schema URL is a GraphQL endpoint, introspection is tried
        as a fallback. With no document attached, the schema is introspected from the request URL.
      </div>
    </div>
  );
}
