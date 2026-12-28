import { useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Eraser,
  Eye,
  FileCode2,
  ShieldAlert,
} from 'lucide-react';
import type { ApiWorkspace } from '@/lib/use-api';
import type { ApiScriptsModel } from '@/lib/api-model';
import {
  requestAncestorFolders,
  type ApiScriptVisualizerState,
} from '@/lib/api/scripts';
import {
  buildVisualizerDocument,
  renderVisualizerTemplate,
} from '@/lib/api/visualizer-template';
import { CodeEditor } from '@/components/htk/CodeEditor';
import { cn } from '@/lib/utils';
import { Button, Label, Notice, UnderlineTabs } from './ui';

type Phase = 'pre' | 'post';

const SNIPPETS: Record<Phase, { label: string; code: string }[]> = {
  pre: [
    {
      label: 'Bearer token',
      code:
        'const token = rq.environment.get("token");\n' +
        'if (token) {\n' +
        '  rq.request.headers.upsert({ key: "Authorization", value: "Bearer " + token });\n' +
        '}\n',
    },
    {
      label: 'Set variable',
      code: 'rq.environment.set("timestamp", Date.now());\n',
    },
    {
      label: 'Send request',
      code:
        'const res = await rq.sendRequest("https://api.example.com/health");\n' +
        'console.log("health:", res.code, res.json());\n',
    },
    {
      label: 'Add header',
      code: 'rq.request.headers.add({ key: "X-Trace-Id", value: rq.$randomUUID() });\n',
    },
  ],
  post: [
    {
      label: 'Test status',
      code:
        'rq.test("Status is 200", () => {\n' +
        '  rq.expect(rq.response.code).to.equal(200);\n' +
        '});\n',
    },
    {
      label: 'Test JSON',
      code:
        'rq.test("Response has user data", () => {\n' +
        '  const data = rq.response.json();\n' +
        '  rq.expect(data).to.have.property("id");\n' +
        '});\n',
    },
    {
      label: 'Extract token',
      code:
        'const data = rq.response.json();\n' +
        'if (data.token) rq.environment.set("token", data.token);\n',
    },
    {
      label: 'Log response',
      code: 'console.log(rq.response.code, rq.response.responseTime + " ms", rq.response.body);\n',
    },
  ],
};

function ScriptEditor({
  value,
  onChange,
  label,
  hint,
  ariaLabel,
  heightClass = 'h-[260px]',
  readOnly,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  hint?: string;
  ariaLabel: string;
  heightClass?: string;
  readOnly?: boolean;
}) {
  return (
    <div className="overflow-hidden rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)]">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-2.5 py-1.5">
        <div className="min-w-0">
          <Label>{label}</Label>
          {hint ? (
            <div className="mt-0.5 truncate text-[10px] text-[var(--htk-text-tertiary)]">
              {hint}
            </div>
          ) : null}
        </div>
        <span className="shrink-0 font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          JavaScript
        </span>
      </div>
      <div className={cn('min-h-0', heightClass)}>
        <CodeEditor
          value={value}
          language="javascript"
          onChange={onChange}
          readOnly={readOnly}
          ariaLabel={ariaLabel}
        />
      </div>
    </div>
  );
}

function ScopeScriptSection({
  title,
  subtitle,
  scripts,
  onChange,
  defaultOpen = false,
}: {
  title: string;
  subtitle: string;
  scripts: ApiScriptsModel;
  onChange: (patch: Partial<ApiScriptsModel>) => void;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const hasCode = scripts.preRequest.trim() !== '' || scripts.postResponse.trim() !== '';
  return (
    <div className="rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)]">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-2 px-2.5 py-2 text-left outline-none"
      >
        {open ? (
          <ChevronDown size={12} className="text-[var(--htk-text-tertiary)]" />
        ) : (
          <ChevronRight size={12} className="text-[var(--htk-text-tertiary)]" />
        )}
        <FileCode2 size={13} className="text-[var(--htk-text-secondary)]" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12px] font-medium text-[var(--htk-text-primary)]">
            {title}
          </span>
          <span className="block truncate text-[10px] text-[var(--htk-text-tertiary)]">
            {subtitle}
          </span>
        </span>
        {hasCode ? (
          <span className="shrink-0 rounded border border-[color-mix(in_srgb,var(--htk-signal)_35%,transparent)] bg-[var(--htk-signal-dim)] px-1 py-0.5 font-mono text-[9px] uppercase text-[var(--htk-signal)]">
            script
          </span>
        ) : null}
      </button>
      {open ? (
        <div className="space-y-2 border-t border-[var(--htk-hairline)] p-2">
          <ScriptEditor
            label="Pre-request"
            value={scripts.preRequest}
            onChange={(preRequest) => onChange({ preRequest })}
            ariaLabel={`${title} pre-request script`}
            heightClass="h-[160px]"
          />
          <ScriptEditor
            label="Post-response"
            value={scripts.postResponse}
            onChange={(postResponse) => onChange({ postResponse })}
            ariaLabel={`${title} post-response script`}
            heightClass="h-[160px]"
          />
        </div>
      ) : null}
    </div>
  );
}

export function ScriptsTab({ workspace }: { workspace: ApiWorkspace }) {
  const request = workspace.selectedRequest;
  const collection = workspace.selectedCollection;
  const [phase, setPhase] = useState<Phase>('pre');
  const [scopesOpen, setScopesOpen] = useState(false);
  const [visualizerTab, setVisualizerTab] = useState<'rendered' | 'html' | 'data'>('rendered');
  const [htmlView, setHtmlView] = useState<'rendered' | 'raw'>('rendered');
  const [copiedVisualizer, setCopiedVisualizer] = useState<string | null>(null);
  const [selectedVisualizerKey, setSelectedVisualizerKey] = useState<string>('main');
  const folders = useMemo(
    () => (collection && request ? requestAncestorFolders(collection, request.id) : []),
    [collection, request],
  );
  const visualizerOptions = useMemo(() => {
    const options: {
      key: string;
      label: string;
      visualizer: ApiScriptVisualizerState;
    }[] = [];
    if (workspace.scriptVisualizer) {
      options.push({
        key: 'main',
        label: `${workspace.scriptVisualizer.scopeName} (this request)`,
        visualizer: workspace.scriptVisualizer,
      });
    }
    (workspace.scriptNestedRuns ?? []).forEach((run, index) => {
      if (!run.visualizer) return;
      options.push({
        key: `nested:${run.depth}:${run.requestId}:${index}`,
        label: `${run.requestName} (#${run.requestId}) · depth ${run.depth}`,
        visualizer: run.visualizer,
      });
    });
    return options;
  }, [workspace.scriptVisualizer, workspace.scriptNestedRuns]);
  const activeVisualizerOption =
    visualizerOptions.find((option) => option.key === selectedVisualizerKey) ??
    visualizerOptions[0] ??
    null;
  const visualizer = activeVisualizerOption?.visualizer ?? null;
  const visualizerDataText = useMemo(() => {
    if (!visualizer) return '';
    if (typeof visualizer.data === 'string') return visualizer.data;
    try {
      return JSON.stringify(visualizer.data, null, 2) ?? String(visualizer.data);
    } catch {
      return String(visualizer.data);
    }
  }, [visualizer]);
  const renderedVisualizer = useMemo(() => {
    if (!visualizer) return { html: '', error: null };
    if (visualizer.renderedHtml !== undefined) {
      return { html: visualizer.renderedHtml, error: visualizer.renderError ?? null };
    }
    return renderVisualizerTemplate(visualizer.template, visualizer.data, {
      ...(visualizer.partials ? { partials: visualizer.partials } : {}),
    });
  }, [visualizer]);
  const visualizerDocument = useMemo(
    () => buildVisualizerDocument(renderedVisualizer.html),
    [renderedVisualizer.html],
  );
  if (!request || !collection) return null;

  const visualizerCopyText =
    visualizerTab === 'rendered'
      ? renderedVisualizer.html
      : visualizerTab === 'html'
        ? htmlView === 'raw'
          ? visualizer?.template ?? ''
          : renderedVisualizer.html
        : visualizerDataText;
  const copyVisualizer = async () => {
    try {
      await navigator.clipboard.writeText(visualizerCopyText);
      setCopiedVisualizer(visualizerTab);
      window.setTimeout(() => {
        setCopiedVisualizer((current) => (current === visualizerTab ? null : current));
      }, 1_600);
    } catch {
      // Ignore clipboard denial.
    }
  };

  const scripts = request.scripts;
  const setScripts = (patch: Partial<ApiScriptsModel>) =>
    workspace.updateSelectedRequest((current) => ({
      ...current,
      scripts: { ...current.scripts, ...patch },
    }));
  const currentValue = phase === 'pre' ? scripts.preRequest : scripts.postResponse;
  const setCurrentValue = (value: string) =>
    setScripts(phase === 'pre' ? { preRequest: value } : { postResponse: value });
  const appendSnippet = (code: string) => {
    const prefix = currentValue.trim() ? `${currentValue.replace(/\s+$/, '')}\n\n` : '';
    setCurrentValue(`${prefix}${code}`);
  };
  const scriptTests = workspace.testResults.filter((result) =>
    result.assertionId.startsWith('script:'),
  );
  const scriptTestsPassed = scriptTests.filter((test) => test.passed).length;
  const scriptTestsFailed = scriptTests.filter((test) => test.failed).length;

  return (
    <div className="space-y-3 p-3">
      {workspace.selectedCollectionScriptsUntrusted && workspace.selectedCollectionHasScripts ? (
        <Notice tone="warn">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldAlert size={13} className="shrink-0" />
            <span className="min-w-0 flex-1">
              Scripts in this imported collection are disabled until you review them. They
              stay off until you enable them.
            </span>
            <Button
              size="xs"
              variant="outline"
              onClick={() => workspace.setSelectedCollectionScriptsTrusted(true)}
              title="Trust this collection and enable its scripts"
            >
              Enable scripts
            </Button>
          </div>
        </Notice>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <UnderlineTabs
            value={phase}
            onChange={(value) => setPhase(value as Phase)}
            options={[
              {
                value: 'pre',
                label: 'Pre-request script',
                count: scripts.preRequest.trim() ? 1 : undefined,
              },
              {
                value: 'post',
                label: 'Post-response script',
                count: scripts.postResponse.trim() ? 1 : undefined,
              },
            ]}
            className="border-b-0"
          />
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {SNIPPETS[phase].map((snippet) => (
            <Button
              key={snippet.label}
              size="xs"
              variant="quiet"
              onClick={() => appendSnippet(snippet.code)}
              title={`Append snippet: ${snippet.label}`}
            >
              + {snippet.label}
            </Button>
          ))}
        </div>
      </div>

      <ScriptEditor
        value={currentValue}
        onChange={setCurrentValue}
        label={phase === 'pre' ? 'Before the request is built and sent' : 'After the response is received'}
        hint={
          phase === 'pre'
            ? 'Use rq.request / pm.request to modify the request before variables and auth are applied.'
            : 'Use rq.response / pm.response to inspect the response and rq.test() / pm.test() to add checks.'
        }
        ariaLabel={phase === 'pre' ? 'Pre-request script' : 'Post-response script'}
        heightClass="h-[280px]"
      />

      <div className="space-y-1 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-surface)] px-2.5 py-2 text-[11px] leading-[1.5] text-[var(--htk-text-tertiary)]">
        <div>
          Compatible with both Requestly <span className="font-mono text-[var(--htk-text-secondary)]">rq.*</span> and
          Postman <span className="font-mono text-[var(--htk-text-secondary)]">pm.*</span>:{' '}
          <span className="font-mono">environment</span>,{' '}
          <span className="font-mono">collectionVariables</span>,{' '}
          <span className="font-mono">globals</span>,{' '}
          <span className="font-mono">variables</span>,{' '}
          <span className="font-mono">iterationData</span>,{' '}
          <span className="font-mono">request</span>,{' '}
          <span className="font-mono">response</span>,{' '}
          <span className="font-mono">test</span>,{' '}
          <span className="font-mono">expect</span>,{' '}
          <span className="font-mono">sendRequest</span>,{' '}
          <span className="font-mono">execution</span>,{' '}
          <span className="font-mono">visualizer</span>.
        </div>
        <div>
          Scripts support top-level <span className="font-mono">await</span>, timers and{' '}
          <span className="font-mono">console.log()</span>. Values written to environment, collection
          or global variables are saved; runtime variables belong to one collection and last for the
          current session. Each collection run starts without them.
        </div>
        <div>
          Scripts run in an isolated Web Worker with a 15 s hard timeout. Scripts in imported
          collections stay disabled until enabled here.
        </div>
      </div>

      <div className="space-y-2 border-t border-[var(--htk-hairline)] pt-3">
        <button
          type="button"
          onClick={() => setScopesOpen((open) => !open)}
          className="flex w-full items-center gap-1.5 text-left text-[11px] text-[var(--htk-text-secondary)] outline-none hover:text-[var(--htk-text-primary)]"
        >
          {scopesOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          Inherited collection &amp; folder scripts
          <span className="text-[var(--htk-text-tertiary)]">
            ({1 + folders.length} scope{folders.length === 0 ? '' : 's'})
          </span>
        </button>
        {scopesOpen ? (
          <div className="space-y-2">
            <div className="text-[11px] leading-[1.45] text-[var(--htk-text-tertiary)]">
              Pre-request scripts run from collection to folder to request; post-response scripts
              run in the same order after the response arrives. Variables are not yet resolved for
              pre-request scripts.
            </div>
            <ScopeScriptSection
              title={`Collection · ${collection.name}`}
              subtitle="Applies to every request in this collection unless overridden."
              scripts={collection.scripts}
              defaultOpen={!collection.scripts.preRequest && !collection.scripts.postResponse}
              onChange={(patch) =>
                workspace.updateSelectedCollection((current) => ({
                  ...current,
                  scripts: { ...current.scripts, ...patch },
                }))
              }
            />
            {folders.map((folder) => (
              <ScopeScriptSection
                key={folder.id}
                title={`Folder · ${folder.name}`}
                subtitle="Runs after the collection script and before the request script."
                scripts={folder.scripts}
                onChange={(patch) =>
                  workspace.updateFolderScripts(folder.id, (current) => ({
                    ...current,
                    ...patch,
                  }))
                }
              />
            ))}
          </div>
        ) : null}
      </div>

      {visualizer ? (
        <div className="space-y-2 border-t border-[var(--htk-hairline)] pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <Label>Visualizer</Label>
            <span className="truncate text-[10px] text-[var(--htk-text-tertiary)]">
              {visualizer.phase === 'pre-request' ? 'pre' : 'post'} · {visualizer.scopeName}
              {visualizer.helperNames && visualizer.helperNames.length > 0
                ? ` · helpers: ${visualizer.helperNames.join(', ')}`
                : ''}
            </span>
            <div className="flex-1" />
            <UnderlineTabs
              value={visualizerTab}
              onChange={(value) =>
                setVisualizerTab(value as 'rendered' | 'html' | 'data')
              }
              options={[
                { value: 'rendered', label: 'Rendered' },
                { value: 'html', label: 'HTML' },
                { value: 'data', label: 'Data' },
              ]}
              className="border-b-0"
            />
            <Button
              size="xs"
              variant="quiet"
              onClick={() => void copyVisualizer()}
              title="Copy the current visualizer view"
            >
              {copiedVisualizer === visualizerTab ? (
                <Check size={11} />
              ) : (
                <Copy size={11} />
              )}
              {copiedVisualizer === visualizerTab ? 'Copied' : 'Copy'}
            </Button>
          </div>
          {visualizerOptions.length > 1 ? (
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-[10px] text-[var(--htk-text-tertiary)]">Source:</span>
              {visualizerOptions.map((option) => (
                <Button
                  key={option.key}
                  size="xs"
                  variant={activeVisualizerOption?.key === option.key ? 'outline' : 'quiet'}
                  onClick={() => setSelectedVisualizerKey(option.key)}
                  title={`Show visualizer from ${option.label}`}
                >
                  {option.label}
                </Button>
              ))}
            </div>
          ) : null}
          {visualizerTab === 'rendered' ? (
            renderedVisualizer.error ? (
              <Notice tone="danger">
                Visualizer template error: {renderedVisualizer.error}
              </Notice>
            ) : !visualizer.template.trim() ? (
              <div className="rounded-md border border-dashed border-[var(--htk-hairline)] px-3 py-3 text-center text-[11px] text-[var(--htk-text-tertiary)]">
                (empty template)
              </div>
            ) : (
              <iframe
                title="Visualizer rendered preview"
                sandbox=""
                srcDoc={visualizerDocument}
                className="h-[280px] w-full rounded-md border border-[var(--htk-hairline)] bg-white"
              />
            )
          ) : visualizerTab === 'html' ? (
            <div className="space-y-2">
              <div className="flex items-center gap-1">
                <Button
                  size="xs"
                  variant={htmlView === 'rendered' ? 'outline' : 'quiet'}
                  onClick={() => setHtmlView('rendered')}
                >
                  Rendered HTML
                </Button>
                <Button
                  size="xs"
                  variant={htmlView === 'raw' ? 'outline' : 'quiet'}
                  onClick={() => setHtmlView('raw')}
                >
                  Raw template
                </Button>
              </div>
              {htmlView === 'rendered' && renderedVisualizer.error ? (
                <Notice tone="danger">
                  Visualizer template error: {renderedVisualizer.error}
                </Notice>
              ) : (
                <div className="max-h-[220px] overflow-auto whitespace-pre-wrap break-words rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2 font-mono text-[11px] leading-[1.5] text-[var(--htk-text-secondary)]">
                  {htmlView === 'raw' ? (
                    visualizer.template || (
                      <span className="text-[var(--htk-text-tertiary)]">
                        (empty template)
                      </span>
                    )
                  ) : (
                    renderedVisualizer.html || (
                      <span className="text-[var(--htk-text-tertiary)]">
                        (empty HTML)
                      </span>
                    )
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="max-h-[220px] overflow-auto whitespace-pre-wrap break-words rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2 font-mono text-[11px] leading-[1.5] text-[var(--htk-text-secondary)]">
              {visualizerDataText || (
                <span className="text-[var(--htk-text-tertiary)]">(no data)</span>
              )}
            </div>
          )}
          <div className="text-[10px] leading-[1.45] text-[var(--htk-text-tertiary)]">
            <span className="inline-flex items-center gap-1">
              <Eye size={10} /> Rendered from{' '}
              <span className="font-mono">rq.visualizer.set()</span> /{' '}
              <span className="font-mono">pm.visualizer.set()</span> in a sandboxed iframe
              (scripts, forms and network disabled). Handlebars-compatible syntax:
              escaped/raw values, paths, <span className="font-mono">#if</span>/
              <span className="font-mono">#unless</span>/
              <span className="font-mono">#each</span>/
              <span className="font-mono">#with</span>,{' '}
              <span className="font-mono">else if</span>, subexpressions, hash arguments,
              block params, comparison/logical helpers (
              <span className="font-mono">eq ne gt gte lt lte and or not lookup log</span>),
              custom <span className="font-mono">helpers</span> and partials
              (including <span className="font-mono">{'{{#*inline}}'}</span>).
            </span>
          </div>
        </div>
      ) : null}

      <div className="space-y-2 border-t border-[var(--htk-hairline)] pt-3">
        <div className="flex items-center gap-2">
          <Label>Script console</Label>
          {scriptTests.length > 0 ? (
            <span
              className="rounded border px-1.5 py-0.5 font-mono text-[10px]"
              style={{
                color: scriptTestsFailed > 0 ? 'var(--htk-danger)' : 'var(--htk-signal)',
                borderColor:
                  scriptTestsFailed > 0
                    ? 'color-mix(in srgb, var(--htk-danger) 35%, transparent)'
                    : 'color-mix(in srgb, var(--htk-signal) 35%, transparent)',
              }}
            >
              script tests: {scriptTestsPassed} passed · {scriptTestsFailed} failed
            </span>
          ) : null}
          <div className="flex-1" />
          <Button
            size="xs"
            variant="quiet"
            disabled={
              workspace.scriptLogs.length === 0 &&
              !workspace.scriptError &&
              workspace.scriptNestedRuns.length === 0
            }
            onClick={workspace.clearScriptLogs}
            title="Clear script console"
          >
            <Eraser size={11} /> Clear
          </Button>
        </div>
        {workspace.scriptNestedRuns.length > 0 ? (
          <div className="text-[10px] leading-[1.45] text-[var(--htk-text-tertiary)]">
            Nested script runs merged:{' '}
            {workspace.scriptNestedRuns
              .map(
                (run) =>
                  `${run.requestName} (#${run.requestId}) · depth ${run.depth}`,
              )
              .join(' · ')}
          </div>
        ) : null}
        {workspace.scriptError ? <Notice tone="danger">{workspace.scriptError}</Notice> : null}
        {workspace.scriptLogs.length === 0 ? (
          <div className="rounded-md border border-dashed border-[var(--htk-hairline)] px-3 py-3 text-center text-[11px] text-[var(--htk-text-tertiary)]">
            Script console output appears here after you send the request.
          </div>
        ) : (
          <div className="max-h-[190px] overflow-auto rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] p-2 font-mono text-[11px] leading-[1.5]">
            {workspace.scriptLogs.map((entry, index) => (
              <div
                key={index}
                className={cn(
                  'flex gap-2 whitespace-pre-wrap break-words',
                  entry.level === 'error'
                    ? 'text-[var(--htk-danger)]'
                    : entry.level === 'warn'
                      ? 'text-[var(--htk-warn)]'
                      : 'text-[var(--htk-text-secondary)]',
                )}
              >
                <span className="shrink-0 text-[var(--htk-text-tertiary)]">
                  [{entry.phase === 'pre-request' ? 'pre' : 'post'} · {entry.scopeName}
                  {entry.depth && entry.depth > 0
                    ? ` · ${entry.requestName ?? 'nested'} #${entry.requestId ?? ''} · depth ${entry.depth}`
                    : ''}
                  ]
                </span>
                <span className="min-w-0">{entry.message}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
