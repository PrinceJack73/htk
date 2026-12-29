import { useMemo, useState } from 'react';
import {
  ChevronDown,
  Code2,
  Info,
  Plus,
  Save,
  Send,
} from 'lucide-react';
import type { ApiWorkspace } from '@/lib/use-api';
import {
  API_METHODS,
  RAW_BODY_TYPES,
  RAW_BODY_TYPE_LABELS,
  applyRequestUrlText,
  normalizeRawBodyType,
  rawBodyLanguage,
  requestAutoHeaders,
  requestUrlText,
  type BodyMode,
  type RequestModel,
} from '@/lib/api-model';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/motion/dropdown-menu';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { CodeEditor } from '@/components/htk/CodeEditor';
import { InputContextMenu } from '@/components/htk/InputContextMenu';
import { VariableContext, VariableInput } from '@/components/htk/VariableInput';
import { SelectMenu } from '@/components/htk/SelectMenu';
import { KeyValueEditor } from '@/components/htk/KeyValueEditor';
import { methodTone } from '@/lib/format';
import { cn } from '@/lib/utils';
import { AuthTab } from './AuthTab';
import { CommentsTab } from './CommentsTab';
import { GraphqlSchemaTab } from './GraphqlSchemaTab';
import { GraphqlWorkspace } from './GraphqlWorkspace';
import { MultipartEditor } from './MultipartEditor';
import { SettingsTab } from './SettingsTab';
import { ScriptsTab } from './ScriptsTab';
import { TestsView } from './TestsView';
import { Button, Label, Notice, UnderlineTabs } from './ui';

const BODY_MODES: { value: BodyMode; label: string }[] = [
  { value: 'none', label: 'None' },
  { value: 'raw', label: 'Raw' },
  { value: 'json', label: 'JSON' },
  { value: 'base64', label: 'Base64' },
  { value: 'multipart', label: 'Multipart' },
];

function RequestBuilder({
  workspace,
  onOpenDetails,
  onOpenSnippets,
}: {
  workspace: ApiWorkspace;
  onOpenDetails: () => void;
  onOpenSnippets: () => void;
}) {
  const request = workspace.selectedRequest;
  const collection = workspace.selectedCollection;
  const methodValue = request?.method ?? 'GET';
  const [urlDraft, setUrlDraft] = useState<{
    text: string;
    url: string;
    params: RequestModel['params'];
  } | null>(null);
  // Show the text exactly as typed until the URL or params change elsewhere.
  const urlValue = !request
    ? ''
    : urlDraft && urlDraft.url === request.url && urlDraft.params === request.params
      ? urlDraft.text
      : requestUrlText(request);
  const methodOptions = useMemo(() => {
    const options = API_METHODS.map((method) => ({ value: method, label: method }));
    if (!options.some((option) => option.value === methodValue)) {
      options.unshift({ value: methodValue, label: methodValue });
    }
    return options;
  }, [methodValue]);
  const resolvedUrlPreview = useMemo(() => {
    if (!urlValue.includes('{{')) return '';
    const resolved = workspace.resolvePreviewText(urlValue);
    return resolved === urlValue ? '' : resolved;
  }, [urlValue, workspace]);
  const warnings = useMemo(() => {
    const unique = new Set<string>();
    for (const name of workspace.unresolvedVariableNames) {
      unique.add(`Variable {{${name}}} is not defined; it will be sent literally.`);
    }
    for (const warning of workspace.variableWarnings) unique.add(warning);
    return [...unique];
  }, [workspace.unresolvedVariableNames, workspace.variableWarnings]);

  if (!collection || !request) {
    return (
      <div className="flex h-full min-h-0 flex-col items-center justify-center gap-3 bg-[var(--htk-canvas)] p-8 text-center">
        <div className="text-[13px] font-medium text-[var(--htk-text-secondary)]">
          No request open
        </div>
        <div className="max-w-[320px] text-[12px] leading-[1.45] text-[var(--htk-text-tertiary)]">
          Pick a request in the collection tree, or create a new HTTP, GraphQL, gRPC,
          WebSocket, Socket.IO, or MQTT request.
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button variant="signal" onClick={() => workspace.newRequest(false)}>
            <Plus size={13} /> New request
          </Button>
          <Button onClick={() => workspace.newRequest(true)}>GraphQL request</Button>
          <Button onClick={() => workspace.newGrpcRequest()}>gRPC request</Button>
          <Button onClick={() => workspace.newWebSocketRequest()}>WebSocket request</Button>
          <Button onClick={() => workspace.newSocketIoRequest()}>Socket.IO request</Button>
          <Button onClick={() => workspace.newMqttRequest()}>MQTT request</Button>
        </div>
      </div>
    );
  }

  const key = workspace.collectionKey(collection);
  const dirty = workspace.dirty.has(key);
  const requestDirty = workspace.dirtyRequests.has(request.id);
  const autoHeaders = requestAutoHeaders(request, collection.auth).filter(
    (header) => !header.overridden,
  );
  const graphql = request.body.mode === 'graphql';
  const tab =
    graphql && workspace.builderTab === 'params' ? 'body' : workspace.builderTab;
  const update = (updater: (request: RequestModel) => RequestModel) =>
    workspace.updateSelectedRequest(updater);

  const tabOptions = [
    ...(graphql
      ? []
      : [
          {
            value: 'params',
            label: 'Params',
            count: request.params.length || undefined,
          },
        ]),
    {
      value: 'headers',
      label: 'Headers',
      count:
        request.headers.length + autoHeaders.length || undefined,
    },
    { value: 'body', label: graphql ? 'Query' : 'Body' },
    ...(graphql ? [{ value: 'schema', label: 'Schema' }] : []),
    { value: 'auth', label: graphql ? 'Authorization' : 'Auth' },
    {
      value: 'scripts',
      label: 'Scripts',
      count:
        (request.scripts.preRequest.trim() ? 1 : 0) +
          (request.scripts.postResponse.trim() ? 1 : 0) || undefined,
    },
    { value: 'tests', label: 'Tests' },
    { value: 'comments', label: 'Comments', count: request.comments.length || undefined },
    { value: 'settings', label: 'Settings' },
  ];

  const setBodyMode = (mode: BodyMode) =>
    update((current) => ({
      ...current,
      body: { ...current.body, mode },
    }));

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-[var(--htk-canvas)]">
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3 py-2">
        {graphql ? (
          <span className="inline-flex h-8 items-center gap-1.5 rounded-md border border-[color-mix(in_srgb,var(--htk-signal)_35%,transparent)] bg-[color-mix(in_srgb,var(--htk-signal)_10%,transparent)] px-2 font-mono text-[11px] font-medium text-[var(--htk-signal)]">
            GQL
          </span>
        ) : (
          <DropdownMenu>
            <DropdownMenuTrigger>
              <button
                type="button"
                aria-label="Request method"
                className="group inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 font-mono text-[11px] font-medium outline-none transition-colors hover:bg-[var(--htk-raised)] focus-visible:border-[var(--htk-border-strong)]"
              >
                <span style={{ color: methodTone(request.method) }}>
                  {request.method}
                </span>
                <ChevronDown
                  size={11}
                  aria-hidden="true"
                  className="text-[var(--htk-text-tertiary)] transition-transform duration-200 group-data-[state=open]:rotate-180"
                />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent className="w-40" align="start" sideOffset={6}>
              <DropdownMenuRadioGroup
                value={request.method}
                onValueChange={(method) =>
                  update((current) => ({ ...current, method }))
                }
              >
                {methodOptions.map((option) => (
                  <DropdownMenuRadioItem
                    key={option.value}
                    value={option.value}
                    closeOnSelect
                    textValue={option.label}
                    className="font-mono text-[11px]"
                  >
                    <span style={{ color: methodTone(option.value) }}>
                      {option.label}
                    </span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <InputContextMenu>
          <VariableInput
            value={urlValue}
            onChange={(event) => {
              const text = event.target.value;
              const next = applyRequestUrlText(request, text);
              setUrlDraft({ text, url: next.url, params: next.params });
              update((current) => ({ ...current, url: next.url, params: next.params }));
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey) {
                event.preventDefault();
                void workspace.send();
              }
            }}
            placeholder={graphql ? 'https://api.example.com/graphql' : 'https://api.example.com/v1/…'}
            spellCheck={false}
            className="h-8 min-w-0 flex-1 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 font-mono text-[12px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)] focus:border-[var(--htk-border-strong)]"
            aria-label="Request URL"
          />
        </InputContextMenu>
        {request.documentation ? (
          <button
            type="button"
            title="API details (OpenAPI documentation)"
            onClick={onOpenDetails}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[var(--htk-hairline)] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
          >
            <Info size={13} />
          </button>
        ) : null}
        <button
          type="button"
          title="Generate code snippet"
          onClick={onOpenSnippets}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[var(--htk-hairline)] text-[var(--htk-text-secondary)] outline-none hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]"
        >
          <Code2 size={13} />
        </button>
        <button
          type="button"
          onClick={() => void workspace.saveSelectedCollection()}
          disabled={!dirty}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-[var(--htk-hairline)] px-2.5 text-[12px] text-[var(--htk-text-primary)] outline-none hover:bg-[var(--htk-raised)] disabled:opacity-40"
        >
          <Save size={13} />
          Save
        </button>
        {workspace.sending ? (
          <button
            type="button"
            onClick={workspace.cancelSend}
            disabled={workspace.cancelling}
            title="Cancel the active request and any script sub-requests"
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-[color-mix(in_srgb,var(--htk-danger)_45%,transparent)] bg-[color-mix(in_srgb,var(--htk-danger)_12%,transparent)] px-3 text-[12px] font-medium text-[var(--htk-danger)] outline-none hover:brightness-95 disabled:opacity-50"
          >
            <Send size={13} />
            {workspace.cancelling ? 'Cancelling…' : 'Cancel'}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => void workspace.send()}
            disabled={false}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-[var(--htk-signal)] px-3 text-[12px] font-medium text-[#0a0b0d] outline-none hover:brightness-95 disabled:opacity-50"
          >
            <Send size={13} />
            Send
          </button>
        )}
        {dirty || requestDirty ? (
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--htk-warn)]"
            title="Unsaved changes"
          />
        ) : null}
      </div>

      {resolvedUrlPreview || warnings.length > 0 ? (
        <div className="shrink-0 space-y-1 border-b border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-3 py-1.5">
          {resolvedUrlPreview ? (
            <div className="truncate font-mono text-[11px] text-[var(--htk-text-tertiary)]">
              <span className="uppercase tracking-[0.4px]">Preview</span>{' '}
              <span className="text-[var(--htk-text-secondary)]">{resolvedUrlPreview}</span>
            </div>
          ) : null}
          {warnings.length > 0 ? (
            <Notice tone="warn">
              {warnings.map((warning, index) => (
                <div key={index}>{warning}</div>
              ))}
            </Notice>
          ) : null}
        </div>
      ) : null}

      <div className="flex shrink-0 items-center border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
        <div className="min-w-0 flex-1 overflow-hidden">
          <UnderlineTabs
            value={tab}
            onChange={(value) =>
              workspace.setBuilderTab(value as ApiWorkspace['builderTab'])
            }
            options={tabOptions}
            className="border-b-0"
          />
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {tab === 'params' ? (
          <KeyValueEditor
            key={`params-${request.id}`}
            rows={request.params}
            onChange={(params) => update((current) => ({ ...current, params }))}
            keyPlaceholder="query key"
            valuePlaceholder="value"
            addLabel="Add parameter"
            showTypes
            bulkEdit
            autoAppendRow
          />
        ) : tab === 'headers' ? (
          <KeyValueEditor
            key={`headers-${request.id}`}
            rows={request.headers}
            onChange={(headers) => update((current) => ({ ...current, headers }))}
            keyPlaceholder="Header-Name"
            valuePlaceholder="value"
            addLabel="Add header"
            bulkEdit
            autoAppendRow
            autoRows={autoHeaders.map((header) => ({
              id: `auto-${header.name.toLowerCase()}`,
              key: header.name,
              value: header.value,
              enabled: header.enabled,
              hint: 'Auto-generated request header',
              onToggle: (enabled) =>
                update((current) => {
                  const name = header.name.toLowerCase();
                  const next = new Set(
                    current.disabledAutoHeaders.map((item) => item.toLowerCase()),
                  );
                  if (enabled) next.delete(name);
                  else next.add(name);
                  return {
                    ...current,
                    disabledAutoHeaders: Array.from(next).sort(),
                  };
                }),
            }))}
          />
        ) : tab === 'auth' ? (
          <AuthTab workspace={workspace} />
        ) : tab === 'scripts' ? (
          <VariableContext.Provider value={null}>
            <ScriptsTab workspace={workspace} />
          </VariableContext.Provider>
        ) : tab === 'tests' ? (
          <VariableContext.Provider value={null}>
            <TestsView
              assertions={request.tests}
              results={workspace.testResults}
              enabled={!workspace.sending}
              onChanged={(tests) =>
                update((current) => ({ ...current, tests }))
              }
              extractions={request.extract}
              extractionResults={workspace.extractionResults}
              onExtractionsChanged={(extract) =>
                update((current) => ({ ...current, extract }))
              }
            />
          </VariableContext.Provider>
        ) : tab === 'comments' ? (
          <CommentsTab workspace={workspace} />
        ) : tab === 'settings' ? (
          <SettingsTab workspace={workspace} />
        ) : tab === 'schema' && graphql ? (
          <GraphqlSchemaTab workspace={workspace} />
        ) : graphql ? (
          <div className="h-full min-h-[420px]">
            <GraphqlWorkspace workspace={workspace} />
          </div>
        ) : (
          <div className="flex h-full min-h-0 flex-col">
            <div className="flex shrink-0 items-center border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-3">
              <Tabs
                value={request.body.mode}
                onValueChange={(value) => setBodyMode(value as BodyMode)}
                variant="underline"
                className="inline-flex max-w-full min-w-0"
              >
                <TabsList
                  className="border-b-0 bg-transparent px-0"
                  wrapperClassName="shrink-0"
                >
                  {BODY_MODES.map((mode) => (
                    <TabsTrigger
                      key={mode.value}
                      value={mode.value}
                      className="h-8 min-h-0 px-2 pb-0 pt-0 text-[11px]"
                    >
                      {mode.label}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
              {request.body.mode === 'raw' ? (
                <div className="ml-auto flex shrink-0 items-center gap-1.5 pr-1">
                  <span className="text-[10px] font-medium uppercase tracking-[0.4px] text-[var(--htk-text-tertiary)]">
                    Type
                  </span>
                  <SelectMenu
                    ariaLabel="Raw body type"
                    value={request.body.rawType}
                    onChange={(value) =>
                      update((current) => ({
                        ...current,
                        body: {
                          ...current.body,
                          rawType: normalizeRawBodyType(value),
                        },
                      }))
                    }
                    options={RAW_BODY_TYPES.map((type) => ({
                      value: type,
                      label: RAW_BODY_TYPE_LABELS[type],
                    }))}
                    className="h-7 w-[112px] font-mono text-[11px]"
                    itemClassName="font-mono text-[11px]"
                  />
                </div>
              ) : null}
            </div>
            {request.body.mode === 'none' ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-1 p-8 text-center">
                <div className="text-[13px] text-[var(--htk-text-secondary)]">
                  No request body
                </div>
                <div className="text-[12px] text-[var(--htk-text-tertiary)]">
                  Choose Raw, JSON, Base64 or Multipart.
                </div>
              </div>
            ) : request.body.mode === 'multipart' ? (
              <div className="min-h-0 flex-1 overflow-auto">
                <MultipartEditor
                  fields={request.body.multipart}
                  onChange={(multipart) =>
                    update((current) => ({
                      ...current,
                      body: { ...current.body, multipart },
                    }))
                  }
                />
              </div>
            ) : (
              <div className="min-h-0 flex-1 overflow-hidden">
                <CodeEditor
                  value={
                    request.body.mode === 'base64'
                      ? request.body.base64
                      : request.body.text
                  }
                  language={
                    request.body.mode === 'json'
                      ? 'json'
                      : request.body.mode === 'raw'
                        ? rawBodyLanguage(request.body.rawType)
                        : 'plaintext'
                  }
                  onChange={(value) =>
                    update((current) => ({
                      ...current,
                      body:
                        current.body.mode === 'base64'
                          ? { ...current.body, base64: value }
                          : { ...current.body, text: value },
                    }))
                  }
                  ariaLabel="Request body"
                />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function RequestBuilderPane(props: {
  workspace: ApiWorkspace;
  onOpenDetails: () => void;
  onOpenSnippets: () => void;
}) {
  return <RequestBuilder {...props} />;
}
