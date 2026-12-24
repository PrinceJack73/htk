import { useMemo } from 'react';
import {
  Ban,
  Binary,
  Braces,
  CheckCircle2,
  ChevronDown,
  Code2,
  FileText,
  Info,
  KeyRound,
  List,
  MessageSquare,
  Paperclip,
  Plus,
  Save,
  Send,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react';
import type { ApiWorkspace } from '@/lib/use-api';
import {
  API_METHODS,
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
import { KeyValueEditor } from '@/components/htk/KeyValueEditor';
import { methodTone } from '@/lib/format';
import { cn } from '@/lib/utils';
import { AuthTab } from './AuthTab';
import { CommentsTab } from './CommentsTab';
import { GraphqlSchemaTab } from './GraphqlSchemaTab';
import { GraphqlWorkspace } from './GraphqlWorkspace';
import { MultipartEditor } from './MultipartEditor';
import { SettingsTab } from './SettingsTab';
import { TestsView } from './TestsView';
import { Button, Label, Notice, UnderlineTabs } from './ui';

const BODY_MODES: { value: BodyMode; label: string; icon: React.ReactNode }[] = [
  { value: 'none', label: 'None', icon: <Ban size={12} /> },
  { value: 'raw', label: 'Raw', icon: <FileText size={12} /> },
  { value: 'json', label: 'JSON', icon: <Braces size={12} /> },
  { value: 'base64', label: 'Base64', icon: <Binary size={12} /> },
  { value: 'multipart', label: 'Multipart', icon: <Paperclip size={12} /> },
];

function RequestBuilder({
  workspace,
  onOpenDetails,
  onOpenSnippets,
  onOpenGrpcStream,
  onOpenGrpcBidi,
}: {
  workspace: ApiWorkspace;
  onOpenDetails: () => void;
  onOpenSnippets: () => void;
  onOpenGrpcStream: () => void;
  onOpenGrpcBidi: () => void;
}) {
  const request = workspace.selectedRequest;
  const collection = workspace.selectedCollection;
  const methodValue = request?.method ?? 'GET';
  const urlValue = request?.url ?? '';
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
          Pick a request in the collection tree, or create a new HTTP, GraphQL, or gRPC request.
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button variant="signal" onClick={() => workspace.newRequest(false)}>
            <Plus size={13} /> New request
          </Button>
          <Button onClick={() => workspace.newRequest(true)}>GraphQL request</Button>
          <Button onClick={onOpenGrpcStream}>gRPC stream</Button>
          <Button onClick={onOpenGrpcBidi}>gRPC bidi</Button>
        </div>
      </div>
    );
  }

  const key = workspace.collectionKey(collection);
  const dirty = workspace.dirty.has(key);
  const requestDirty = workspace.dirtyRequests.has(request.id);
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
            icon: <SlidersHorizontal size={12} />,
          },
        ]),
    {
      value: 'headers',
      label: 'Headers',
      count: request.headers.length || undefined,
      icon: <List size={12} />,
    },
    {
      value: 'body',
      label: graphql ? 'Query' : 'Body',
      icon: <FileText size={12} />,
    },
    ...(graphql ? [{ value: 'schema', label: 'Schema', icon: <ShieldCheck size={12} /> }] : []),
    { value: 'auth', label: graphql ? 'Authorization' : 'Auth', icon: <KeyRound size={12} /> },
    { value: 'tests', label: 'Tests', icon: <CheckCircle2 size={12} /> },
    {
      value: 'comments',
      label: 'Comments',
      count: request.comments.length || undefined,
      icon: <MessageSquare size={12} />,
    },
    { value: 'settings', label: 'Settings', icon: <Settings size={12} /> },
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
        <input
          value={request.url}
          onChange={(event) =>
            update((current) => ({ ...current, url: event.target.value }))
          }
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
        <button
          type="button"
          onClick={() => void workspace.send()}
          disabled={workspace.sending}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-[var(--htk-signal)] px-3 text-[12px] font-medium text-[#0a0b0d] outline-none hover:brightness-95 disabled:opacity-50"
        >
          <Send size={13} />
          {workspace.sending ? 'Sending…' : 'Send'}
        </button>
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
        <div className="flex shrink-0 items-center gap-1 pr-2">
          <Button size="xs" variant="quiet" onClick={onOpenGrpcStream} title="Open gRPC stream composer">
            gRPC stream
          </Button>
          <Button size="xs" variant="quiet" onClick={onOpenGrpcBidi} title="Open gRPC bidi composer">
            gRPC bidi
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {tab === 'params' ? (
          <KeyValueEditor
            rows={request.params}
            onChange={(params) => update((current) => ({ ...current, params }))}
            keyPlaceholder="query key"
            valuePlaceholder="value"
            addLabel="Add parameter"
          />
        ) : tab === 'headers' ? (
          <KeyValueEditor
            rows={request.headers}
            onChange={(headers) => update((current) => ({ ...current, headers }))}
            keyPlaceholder="Header-Name"
            valuePlaceholder="value"
            addLabel="Add header"
          />
        ) : tab === 'auth' ? (
          <AuthTab workspace={workspace} />
        ) : tab === 'tests' ? (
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
                icons="selected"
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
                      icon={mode.icon}
                      className="h-8 min-h-0 px-2 pb-0 pt-0 text-[11px]"
                    >
                      {mode.label}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>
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
                  language={request.body.mode === 'json' ? 'json' : 'plaintext'}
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
  onOpenGrpcStream: () => void;
  onOpenGrpcBidi: () => void;
}) {
  return <RequestBuilder {...props} />;
}
