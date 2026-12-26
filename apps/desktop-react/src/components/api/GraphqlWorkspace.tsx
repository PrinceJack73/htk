import { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Database,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import type { ApiWorkspace } from '@/lib/use-api';
import {
  formatGraphqlVariables,
  graphqlVariablesError,
  persistedQueryIdError,
  resolveGraphqlOperationSelection,
  schemaRootType,
  schemaToMonacoPayload,
  schemaTypeCount,
  validateGraphqlQuery,
  type GraphqlField,
  type GraphqlOperationType,
  type GraphqlSchema,
  type GraphqlType,
} from '@/lib/api/graphql';
import { GRAPHQL_INCREMENTAL_ACCEPT } from '@/lib/api/graphql-incremental';
import { CodeEditor } from '@/components/htk/CodeEditor';
import { configureMonaco } from '@/lib/monaco-env';
import { cn } from '@/lib/utils';
import { Button, IconButton, Input, Label } from './ui';
import { Switch } from '@/components/motion/switch';
import { GraphqlSubscriptionPanel } from './GraphqlSubscriptionPanel';

let graphqlLanguageRegistered = false;

function ensureGraphqlLanguage() {
  const m = configureMonaco();
  if (graphqlLanguageRegistered) return m;
  if (!m.languages.getLanguages().some((language) => language.id === 'graphql')) {
    m.languages.register({ id: 'graphql', extensions: ['.graphql', '.gql'] });
  }
  m.languages.setMonarchTokensProvider('graphql', {
    defaultToken: '',
    tokenPostfix: '.graphql',
    keywords: ['query', 'mutation', 'subscription', 'fragment', 'on', 'true', 'false', 'null'],
    tokenizer: {
      root: [
        [/#.*$/, 'comment'],
        [/"""/, 'string', '@blockString'],
        [/"/, 'string', '@string'],
        [/\b(query|mutation|subscription|fragment|on)\b/, 'keyword'],
        [/\$[A-Za-z_][A-Za-z0-9_]*/, 'variable'],
        [/@[A-Za-z_][A-Za-z0-9_]*/, 'annotation'],
        [/[A-Za-z_][A-Za-z0-9_]*/, 'identifier'],
        [/[{}()\[\]]/, '@brackets'],
        [/[0-9]+(?:\.[0-9]+)?/, 'number'],
        [/:/, 'delimiter'],
      ],
      string: [
        [/\\./, 'string.escape'],
        [/"/, 'string', '@pop'],
        [/[^\\"]+/, 'string'],
      ],
      blockString: [
        [/"""/, 'string', '@pop'],
        [/./, 'string'],
      ],
    },
  });
  graphqlLanguageRegistered = true;
  return m;
}

function namedType(reference: string): string {
  return reference.replace(/[\[\]!\s]/g, '');
}

function typeFor(schema: GraphqlSchema, reference: string): GraphqlType | undefined {
  return schema.types[namedType(reference)];
}

function isComposite(type: GraphqlType | undefined): boolean {
  if (!type) return false;
  const kind = type.kind.toUpperCase();
  if (kind === 'OBJECT' || kind === 'INTERFACE' || kind === 'UNION') return true;
  return kind === '' && type.fields.length > 0;
}

function childFields(schema: GraphqlSchema, type: GraphqlType): GraphqlField[] {
  if (type.fields.length) return type.fields;
  const seen = new Map<string, GraphqlField>();
  for (const name of type.possibleTypes) {
    const possible = schema.types[name];
    if (!possible) continue;
    for (const field of possible.fields) {
      if (!seen.has(field.name)) seen.set(field.name, field);
    }
  }
  return [...seen.values()];
}

function rootLabel(type: GraphqlOperationType): string {
  return type === 'query' ? 'Query' : type === 'mutation' ? 'Mutation' : 'Subscription';
}

function operationNameFor(type: GraphqlOperationType): string {
  return type === 'query' ? 'MyQuery' : type === 'mutation' ? 'MyMutation' : 'MySubscription';
}

function buildQuery(schema: GraphqlSchema, root: GraphqlOperationType, selected: Set<string>): string {
  const rootType = schemaRootType(schema, root);
  if (!rootType) return '';
  const maxDepth = 3;
  const buildSelection = (
    type: GraphqlType,
    prefix: string,
    depth: number,
    visitedTypes: Set<string>,
  ): string[] => {
    const lines: string[] = [];
    for (const field of childFields(schema, type)) {
      const path = prefix ? `${prefix}.${field.name}` : field.name;
      if (!selected.has(path)) continue;
      const fieldType = typeFor(schema, field.type);
      let children: string[] = [];
      if (depth < maxDepth && isComposite(fieldType) && fieldType && !visitedTypes.has(fieldType.name)) {
        children = buildSelection(
          fieldType,
          path,
          depth + 1,
          new Set([...visitedTypes, fieldType.name]),
        );
      }
      if (children.length) {
        lines.push(`  ${field.name} {\n${children.map((line) => `  ${line}`).join('\n')}\n  }`);
      } else if (!isComposite(fieldType)) {
        lines.push(`  ${field.name}`);
      } else {
        lines.push(`  ${field.name} { __typename }`);
      }
    }
    return lines;
  };
  const lines = buildSelection(rootType, '', 0, new Set([rootType.name]));
  if (!lines.length) return '';
  return `${root} ${operationNameFor(root)} {\n${lines.join('\n')}\n}\n`;
}

function SchemaExplorer({
  schema,
  onReplaceQuery,
}: {
  schema: GraphqlSchema;
  onReplaceQuery: (query: string) => void;
}) {
  const [activeRoot, setActiveRoot] = useState<GraphqlOperationType>('query');
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState<Record<GraphqlOperationType, Set<string>>>({
    query: new Set(),
    mutation: new Set(),
    subscription: new Set(),
  });
  const [expanded, setExpanded] = useState<Record<GraphqlOperationType, Set<string>>>({
    query: new Set(),
    mutation: new Set(),
    subscription: new Set(),
  });

  useEffect(() => {
    setSelected({ query: new Set(), mutation: new Set(), subscription: new Set() });
    setExpanded({ query: new Set(), mutation: new Set(), subscription: new Set() });
  }, [schema]);

  const availableRoots = (['query', 'mutation', 'subscription'] as GraphqlOperationType[]).filter(
    (type) => !!schemaRootType(schema, type),
  );
  const root = availableRoots.includes(activeRoot) ? activeRoot : availableRoots[0] ?? 'query';
  const rootType = schemaRootType(schema, root);
  const query = filter.trim().toLowerCase();

  const matches = (
    field: GraphqlField,
    depth: number,
    visited: Set<string>,
  ): boolean => {
    if (!query) return true;
    if (
      field.name.toLowerCase().includes(query) ||
      field.type.toLowerCase().includes(query)
    ) {
      return true;
    }
    if (depth >= 3) return false;
    const fieldType = typeFor(schema, field.type);
    if (!isComposite(fieldType) || !fieldType || visited.has(fieldType.name)) return false;
    const next = new Set(visited);
    next.add(fieldType.name);
    return childFields(schema, fieldType).some((child) =>
      matches(child, depth + 1, next),
    );
  };

  const firstLeafPath = (
    type: GraphqlType,
    prefix: string,
    depth: number,
    visited: Set<string>,
  ): string | null => {
    if (depth >= 3) return null;
    for (const field of childFields(schema, type)) {
      const path = prefix ? `${prefix}.${field.name}` : field.name;
      const fieldType = typeFor(schema, field.type);
      if (!isComposite(fieldType)) return path;
      if (fieldType && !visited.has(fieldType.name)) {
        const nested = firstLeafPath(
          fieldType,
          path,
          depth + 1,
          new Set([...visited, fieldType.name]),
        );
        if (nested) return nested;
      }
    }
    return null;
  };

  const toggle = (path: string, field: GraphqlField, depth: number, visited: Set<string>) => {
    setSelected((prev) => {
      const nextSet = new Set(prev[root]);
      const removing = nextSet.has(path);
      const fieldType = typeFor(schema, field.type);
      const descendants = [...nextSet].filter((item) => item.startsWith(`${path}.`));
      if (removing) {
        nextSet.delete(path);
        for (const item of descendants) nextSet.delete(item);
      } else {
        nextSet.add(path);
        if (
          isComposite(fieldType) &&
          fieldType &&
          depth < 3 &&
          !visited.has(fieldType.name) &&
          descendants.length === 0
        ) {
          const leaf = firstLeafPath(
            fieldType,
            path,
            depth + 1,
            new Set([...visited, fieldType.name]),
          );
          if (leaf) nextSet.add(leaf);
        }
      }
      const next = { ...prev, [root]: nextSet };
      const generated = buildQuery(schema, root, nextSet);
      if (generated) onReplaceQuery(generated);
      return next;
    });
  };

  const toggleExpanded = (path: string) => {
    setExpanded((prev) => {
      const nextSet = new Set(prev[root]);
      if (nextSet.has(path)) nextSet.delete(path);
      else nextSet.add(path);
      return { ...prev, [root]: nextSet };
    });
  };

  const renderRows = (
    type: GraphqlType,
    prefix: string,
    depth: number,
    visited: Set<string>,
  ) => {
    const rows: React.ReactNode[] = [];
    for (const field of childFields(schema, type)) {
      if (!matches(field, depth, visited)) continue;
      const path = prefix ? `${prefix}.${field.name}` : field.name;
      const fieldType = typeFor(schema, field.type);
      const expandable =
        depth < 3 &&
        isComposite(fieldType) &&
        fieldType != null &&
        !visited.has(fieldType.name) &&
        childFields(schema, fieldType).length > 0;
      const open = expanded[root].has(path);
      const checked = selected[root].has(path);
      rows.push(
        <div key={path}>
          <div
            className="flex items-center gap-1 rounded px-1 py-[3px] hover:bg-[var(--htk-raised)]"
            style={{ paddingLeft: 4 + depth * 12 }}
          >
            {expandable ? (
              <button
                type="button"
                onClick={() => toggleExpanded(path)}
                className="flex h-4 w-4 shrink-0 items-center justify-center text-[var(--htk-text-tertiary)]"
              >
                {open ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
              </button>
            ) : (
              <span className="w-4 shrink-0" />
            )}
            <Switch
              size="sm"
              checked={checked}
              onCheckedChange={() => toggle(path, field, depth, visited)}
              ariaLabel={`Select field ${field.name}`}
            />
            <button
              type="button"
              onClick={() => toggle(path, field, depth, visited)}
              className="flex min-w-0 flex-1 items-baseline gap-1 text-left outline-none"
              title={
                field.description
                  ? `${field.name}: ${field.description}`
                  : `${field.name}: ${field.type}`
              }
            >
              <span
                className={cn(
                  'truncate font-mono text-[11px]',
                  field.isDeprecated
                    ? 'text-[var(--htk-text-tertiary)] line-through'
                    : 'text-[var(--htk-text-primary)]',
                )}
              >
                {field.name}
              </span>
              {field.effectiveArgNames.length > 0 ? (
                <span className="shrink-0 font-mono text-[9px] text-[var(--htk-text-tertiary)]">
                  ({field.effectiveArgNames.length})
                </span>
              ) : null}
              <span className="ml-auto shrink-0 truncate font-mono text-[10px] text-[var(--htk-info)]">
                {field.type}
              </span>
            </button>
          </div>
          {expandable && open && fieldType ? (
            <div>{renderRows(fieldType, path, depth + 1, new Set([...visited, fieldType.name]))}</div>
          ) : null}
        </div>,
      );
    }
    return rows;
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b border-[var(--htk-hairline)] px-1.5 py-1">
        {availableRoots.map((type) => (
          <button
            key={type}
            type="button"
            onClick={() => setActiveRoot(type)}
            className={cn(
              'h-6 rounded px-2 text-[11px] outline-none',
              root === type
                ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                : 'text-[var(--htk-text-secondary)] hover:bg-[var(--htk-raised)]',
            )}
          >
            {rootLabel(type)}
          </button>
        ))}
      </div>
      <div className="shrink-0 p-1.5">
        <div className="flex h-6 items-center gap-1 rounded border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-1.5">
          <Search size={10} className="text-[var(--htk-text-tertiary)]" />
          <input
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Filter fields…"
            spellCheck={false}
            className="min-w-0 flex-1 border-0 bg-transparent text-[11px] text-[var(--htk-text-primary)] outline-none placeholder:text-[var(--htk-text-tertiary)]"
          />
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-1 pb-2">
        {!rootType ? (
          <div className="px-2 py-3 text-[11px] text-[var(--htk-text-tertiary)]">
            This schema has no {root} root type.
          </div>
        ) : (
          renderRows(rootType, '', 0, new Set([rootType.name]))
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5 border-t border-[var(--htk-hairline)] px-2 py-1.5">
        <span className="font-mono text-[10px] text-[var(--htk-text-tertiary)]">
          {selected[root].size} selected
        </span>
        <div className="flex-1" />
        <Button
          size="xs"
          variant="quiet"
          disabled={selected[root].size === 0}
          onClick={() =>
            setSelected((prev) => ({ ...prev, [root]: new Set() }))
          }
        >
          Clear
        </Button>
        <Button
          size="xs"
          variant="outline"
          disabled={selected[root].size === 0}
          onClick={() => {
            const generated = buildQuery(schema, root, selected[root]);
            if (generated) onReplaceQuery(generated);
          }}
        >
          Insert query
        </Button>
      </div>
    </div>
  );
}

export function GraphqlWorkspace({ workspace }: { workspace: ApiWorkspace }) {
  const request = workspace.selectedRequest;
  const [schemaOpen, setSchemaOpen] = useState(true);
  const [operationMenuOpen, setOperationMenuOpen] = useState(false);
  const query = request?.body.text ?? '';
  const variablesText = request?.body.graphqlVariables ?? '';
  const operationName = request?.body.operationName ?? '';
  const persistedId = request?.body.persistedQueryId ?? '';
  const schema = workspace.graphqlSchema;
  const selection = useMemo(
    () => resolveGraphqlOperationSelection(query, operationName),
    [query, operationName],
  );
  const operations = selection.operations;
  const validation = useMemo(
    () =>
      validateGraphqlQuery({
        query,
        operationName: operationName.trim() || null,
        schema,
      }),
    [query, operationName, schema],
  );
  const findings = validation.findings;
  const variablesError = graphqlVariablesError(variablesText);
  const persistedError = persistedQueryIdError(persistedId);
  const selectedIsMissing = selection.missing;
  const displayed = selection.operation;
  const operationButtonLabel = displayed
    ? displayed.label ||
      `${displayed.type} ${displayed.name ?? '(anonymous)'}`
    : selection.missing
      ? `Missing operation "${operationName}"`
      : selection.ambiguous
        ? `Choose operation (${operations.length})`
        : null;

  useEffect(() => {
    const m = ensureGraphqlLanguage();
    const payload = schema ? schemaToMonacoPayload(schema) : null;
    const disposable = m.languages.registerCompletionItemProvider('graphql', {
      triggerCharacters: ['.', '{', ' ', '$', '@'],
      provideCompletionItems(model, position) {
        const word = model.getWordUntilPosition(position);
        const range = new m.Range(
          position.lineNumber,
          word.startColumn,
          position.lineNumber,
          position.column,
        );
        const suggestions: {
          label: string;
          kind: number;
          insertText: string;
          detail?: string;
          documentation?: string;
          range: unknown;
        }[] = [];
        const seen = new Set<string>();
        const add = (
          label: string,
          kind: number,
          insertText: string,
          detail?: string,
          documentation?: string,
        ) => {
          if (!label || seen.has(`${kind}:${label}`)) return;
          seen.add(`${kind}:${label}`);
          suggestions.push({ label, kind, insertText, detail, documentation, range });
        };
        for (const keyword of [
          'query',
          'mutation',
          'subscription',
          'fragment',
          'on',
          '__typename',
        ]) {
          add(keyword, m.languages.CompletionItemKind.Keyword, keyword, 'keyword');
        }
        if (payload) {
          const fields = payload.fields as {
            name: string;
            detail: string;
            parent?: string;
            description?: string;
          }[];
          for (const field of fields) {
            add(
              field.name,
              m.languages.CompletionItemKind.Field,
              field.name,
              field.detail,
              field.description,
            );
          }
          for (const type of payload.types as { name: string; kind: string }[]) {
            add(
              type.name,
              m.languages.CompletionItemKind.TypeParameter,
              type.name,
              type.kind,
            );
          }
          for (const enumDef of payload.enums as { name: string; values: string[] }[]) {
            for (const value of enumDef.values) {
              add(
                value,
                m.languages.CompletionItemKind.EnumMember,
                value,
                enumDef.name,
              );
            }
          }
        }
        return { suggestions: suggestions as never };
      },
    });
    return () => disposable.dispose();
  }, [schema]);

  if (!request) return null;

  const updateBody = (patch: Partial<typeof request.body>) => {
    workspace.updateSelectedRequest((current) => ({
      ...current,
      body: { ...current.body, ...patch },
    }));
  };

  return (
    <div className="flex h-full min-h-0 min-w-0">
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col p-2">
        <div className="flex shrink-0 items-center gap-2">
          <Label>Operations</Label>
          <div className="flex-1" />
          <Button
            size="xs"
            variant={schemaOpen ? 'outline' : 'quiet'}
            onClick={() => setSchemaOpen((open) => !open)}
          >
            <Database size={11} /> Schema
          </Button>
        </div>
        <div className="mt-1 flex h-7 shrink-0 items-center gap-1.5">
          {operations.length > 0 && operationButtonLabel ? (
            <>
              <button
                type="button"
                onClick={() => setOperationMenuOpen((open) => !open)}
                className="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)] px-2 text-left text-[12px] text-[var(--htk-text-primary)] outline-none hover:bg-[var(--htk-raised)]"
              >
                <span className="min-w-0 flex-1 truncate">
                  {operationButtonLabel}
                </span>
                <ChevronDown size={11} className="text-[var(--htk-text-tertiary)]" />
              </button>
              {displayed ? (
                <span className="rounded border border-[color-mix(in_srgb,var(--htk-signal)_32%,transparent)] bg-[var(--htk-signal-dim)] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[var(--htk-signal)]">
                  {displayed.type}
                </span>
              ) : null}
            </>
          ) : null}
        </div>
        <div className="mt-0.5 h-[18px] shrink-0 truncate text-[11px]">
          {selectedIsMissing ? (
            <span className="text-[var(--htk-warn)]">
              Selected operation "{operationName}" is not declared in this query.
            </span>
          ) : selection.ambiguous ? (
            <span className="text-[var(--htk-warn)]">
              Multiple operations — choose one to validate and send.
            </span>
          ) : null}
        </div>
        <div className="mt-1 h-[58px] shrink-0 overflow-auto rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-raised)] px-2 py-1">
          {findings.length > 0 ? (
            <div className="space-y-0.5">
              {findings.map((finding, index) => (
                <div
                  key={`${finding.code}-${index}`}
                  className="text-[11px] leading-[1.3]"
                  style={{
                    color: finding.isError
                      ? 'var(--htk-danger)'
                      : 'var(--htk-warn)',
                  }}
                >
                  {finding.message}
                </div>
              ))}
            </div>
          ) : query.trim() && validation.isValid && !workspace.graphqlSchemaLoading ? (
            <div className="pt-0.5 text-[11px] text-[var(--htk-signal)]">
              Query valid
            </div>
          ) : null}
        </div>
        <div className="mt-1.5 flex min-h-[140px] flex-[3] flex-col overflow-hidden rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)]">
          <CodeEditor
            value={query}
            language="graphql"
            onChange={(value) => updateBody({ text: value })}
            ariaLabel="GraphQL query"
          />
        </div>
        <div className="mt-2 flex h-[18px] shrink-0 items-center gap-2">
          <Label>Variables</Label>
          {variablesError ? (
            <span
              className="ml-auto min-w-0 truncate text-[11px] text-[var(--htk-danger)]"
              title={variablesError}
            >
              Invalid JSON — fix before sending: {variablesError}
            </span>
          ) : null}
          <Button
            size="xs"
            variant="quiet"
            disabled={!variablesText.trim() || !!variablesError}
            className={cn(variablesError ? '' : 'ml-auto')}
            onClick={() => {
              const result = formatGraphqlVariables(variablesText);
              if (!result.error) updateBody({ graphqlVariables: result.formatted });
            }}
          >
            Format JSON
          </Button>
        </div>
        <div className="mt-1 flex min-h-[86px] flex-[2] flex-col overflow-hidden rounded-md border border-[var(--htk-hairline)] bg-[var(--htk-canvas)]">
          <CodeEditor
            value={variablesText}
            language="json"
            onChange={(value) => updateBody({ graphqlVariables: value })}
            ariaLabel="GraphQL variables"
          />
        </div>
        <div className="mt-2 flex h-[18px] shrink-0 items-center gap-2">
          <Label>Persisted query ID (optional)</Label>
          {persistedId ? (
            <span className="ml-auto truncate font-mono text-[10px] text-[var(--htk-text-tertiary)]">
              {persistedId}
            </span>
          ) : null}
        </div>
        <div className="mt-1 h-8 shrink-0">
          <Input
            value={persistedId}
            onChange={(value) => updateBody({ persistedQueryId: value })}
            placeholder="Apollo persisted query sha256Hash"
            className={cn('h-8', persistedError && 'border-[var(--htk-danger)]')}
          />
        </div>
        {persistedError ? (
          <div className="mt-1 shrink-0 text-[11px] text-[var(--htk-danger)]">
            {persistedError}
          </div>
        ) : null}
        <div className="mt-2 flex shrink-0 items-center gap-2">
          <Label>Incremental delivery</Label>
          <Switch
            size="sm"
            checked={!!request.body.graphqlIncremental}
            onCheckedChange={(checked) =>
              updateBody({ graphqlIncremental: checked })
            }
            ariaLabel="Enable GraphQL incremental delivery"
          />
          <span
            className="ml-auto truncate font-mono text-[9px] text-[var(--htk-text-tertiary)]"
            title={
              request.body.graphqlIncremental
                ? `Sends Accept: ${GRAPHQL_INCREMENTAL_ACCEPT}`
                : 'Enable to stream @defer / @stream multipart or SSE patches'
            }
          >
            {request.body.graphqlIncremental
              ? '@defer / @stream · multipart'
              : '@defer / @stream'}
          </span>
        </div>
        {request.body.graphqlIncremental ? (
          <div className="mt-0.5 shrink-0 truncate font-mono text-[9px] text-[var(--htk-text-tertiary)]">
            Accept: {GRAPHQL_INCREMENTAL_ACCEPT}
          </div>
        ) : null}
        {displayed?.type === 'subscription' ? (
          <GraphqlSubscriptionPanel
            key={`${request.id}:${displayed.index}`}
            workspace={workspace}
          />
        ) : null}
        {operationMenuOpen && operations.length > 0 ? (
          <div className="absolute left-2 right-2 top-[78px] z-30 max-h-[150px] overflow-auto rounded-md border border-[var(--htk-border-strong)] bg-[var(--htk-overlay)] p-1 shadow-xl">
            {operations.map((operation, index) => (
              <button
                key={`${operation.name ?? 'anonymous'}-${index}`}
                type="button"
                onClick={() => {
                  setOperationMenuOpen(false);
                  updateBody({ operationName: operation.name ?? '' });
                }}
                className={cn(
                  'flex h-6 w-full items-center gap-2 rounded px-2 text-left text-[12px] outline-none',
                  displayed?.index === operation.index
                    ? 'bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]'
                    : 'text-[var(--htk-text-primary)] hover:bg-[var(--htk-raised)]',
                )}
              >
                <span className="truncate">
                  {operation.label ||
                    `${operation.type} ${operation.name ?? '(anonymous)'}`}
                </span>
                <span className="ml-auto shrink-0 font-mono text-[9px] uppercase text-[var(--htk-text-tertiary)]">
                  {operation.type}
                </span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
      {schemaOpen ? (
        <>
          <div className="w-px shrink-0 bg-[var(--htk-hairline)]" />
          <div className="flex w-[224px] shrink-0 flex-col bg-[var(--htk-surface)]">
            <div className="flex shrink-0 items-center gap-1 px-2 py-1.5">
              <Label>Schema</Label>
              {schema ? (
                <span className="font-mono text-[10px] text-[var(--htk-signal)]">
                  {schemaTypeCount(schema)} types
                </span>
              ) : null}
              <div className="flex-1" />
              <IconButton
                label="Refresh schema"
                disabled={workspace.graphqlSchemaLoading}
                onClick={() => void workspace.refreshGraphqlSchema()}
              >
                <RefreshCw
                  size={12}
                  className={workspace.graphqlSchemaLoading ? 'animate-spin' : ''}
                />
              </IconButton>
              <IconButton label="Close schema explorer" onClick={() => setSchemaOpen(false)}>
                <X size={12} />
              </IconButton>
            </div>
            <div className="h-px shrink-0 bg-[var(--htk-hairline)]" />
            {workspace.graphqlSchemaError ? (
              <div className="mx-2 mt-1.5 line-clamp-3 text-[11px] text-[var(--htk-danger)]">
                {workspace.graphqlSchemaError}
              </div>
            ) : null}
            {workspace.graphqlSchemaLoading ? (
              <div className="mx-2 mt-1.5 flex items-center gap-1.5 text-[11px] text-[var(--htk-text-secondary)]">
                <span className="h-3 w-3 animate-spin rounded-full border border-[var(--htk-hairline)] border-t-[var(--htk-signal)]" />
                Loading schema…
              </div>
            ) : null}
            {schema ? (
              <SchemaExplorer
                schema={schema}
                onReplaceQuery={(generated) =>
                  updateBody({
                    text: generated,
                    operationName: resolveGraphqlOperationSelection(
                      generated,
                      '',
                    ).operationName,
                  })
                }
              />
            ) : !workspace.graphqlSchemaLoading ? (
              <div className="flex flex-1 items-center justify-center p-3 text-center text-[11px] leading-[1.4] text-[var(--htk-text-tertiary)]">
                Fetch schema or attach a schema in the Schema tab.
              </div>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}
