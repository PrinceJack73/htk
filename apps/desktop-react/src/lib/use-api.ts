import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { APP_VERSION } from './app-version';
import type {
  ApiCollectionDocument,
  ApiHistoryEntry,
  ApiHistoryPage,
  ApiSendResponse,
  Header,
  HttpResponseData,
  PickedFile,
} from '@shared/contract';
import {
  addFolderToCollection,
  addItemToCollection,
  addRequestToCollection,
  buildSendDocumentWithContext,
  collectionToDocument,
  findItem,
  findRequest,
  flattenFolders,
  flattenRequests,
  hasInvalidGraphqlVariables,
  newCollectionModel,
  newId,
  parseCollection,
  removeItemFromCollection,
  requestFromHistoryDocument,
  splitUrlQuery,
  applySavedIdentity,
  collectionKey,
  withLiveVariables,
  updateItemMeta,
  updateRequest,
  validateRequestForSend,
  type ApiAuthModel,
  type ApiItemModel,
  type ApiAssertionModel,
  type ApiExtractionModel,
  type ApiScriptsModel,
  type CollectionModel,
  type RequestModel,
} from './api-model';
import {
  API_SECRET_MASK,
  apiBuildVariableScope,
  apiPreviewVariables,
  apiSecretVariables,
  resolvePreviewText,
  type ApiVariablePreview,
} from './api/variables';
import {
  apiExtractionErrors,
  evaluateApiAssertions,
  evaluateApiExtractions,
  type ApiExtractionResult,
  type ApiTestResult,
} from './api/assertions';
import {
  ApiCollectionRun,
  API_RUN_REPORT_FORMATS,
  apiRunReportFileName,
  makeRunRow,
  parseApiRunData,
  redactApiRunText,
  type ApiRunReportFormat,
} from './api/runner';
import {
  deleteEnvironment as deleteEnvironmentStore,
  environmentKeyValues,
  globalsKeyValues,
  adoptOutsideChanges,
  environmentTexts,
  loadEnvironmentData,
  newApiVariable,
  newEnvironment,
  readSecretsForScope,
  saveActiveEnvironmentId,
  saveEnvironment as saveEnvironmentStore,
  saveGlobals as saveGlobalsStore,
  type ApiEnvironmentModel,
  type ApiGlobalsModel,
  type ApiVariableModel,
} from './api/environments';
import {
  clearCollectionSession as clearCollectionSessionStore,
  detectTokensFromSendResponse,
  loadCollectionSession,
  normalizeApiBearerToken,
  saveCollectionSession as saveCollectionSessionStore,
  sessionAllowsUrl,
  type ApiSessionModel,
} from './api/session';
import {
  OAuth2Exception,
  OAuth2TokenProvider,
  isInteractiveOAuth2Grant,
  oauth2SecretAccount,
  parseStoredOAuth2Token,
  runOAuth2InteractiveFlow,
  serializeOAuth2Token,
  type OAuth2ManualCallbackContext,
  type OAuth2ManualCallbackResult,
  type OAuth2Token,
} from './api/oauth';
import { applyAuthSigning, COMPUTED_AUTH_TYPES } from './api/auth-signing';
import { resolveGrpcRequest } from './api/grpc-auth';
import {
  ScriptRuntimeVariables,
  applyScriptRuntimeOps,
  applyScriptVariableOps,
  applyImportedCollectionScriptTrust,
  collectionHasScripts,
  collectionScriptGuardMessage,
  collectionScriptsUntrusted,
  collectScriptSources,
  initialScriptRunRequestChain,
  requestAncestorFolders,
  scriptRequestFromDocument,
  scriptRuntimeStringMap,
  withCollectionScriptsTrust,
  type ApiScriptLogEntry,
  type ApiScriptNestedRunSummary,
  type ApiScriptRunResult,
  type ApiScriptSource,
  type ApiScriptVariableOp,
  type ApiScriptVisualizerState,
  type ScriptHttpResponseData,
  type ScriptRunRequestChain,
  type ScriptSendRequest,
} from './api/scripts';
import { runApiScriptsIsolated } from './api/script-runner';
import { executeScriptSavedRequest } from './api/script-run-request';
import {
  CancellationController,
  RequestCancelledError,
  awaitAbortable,
  isCancellationError,
  newCancellationId,
  throwIfAborted,
} from './api/cancellation';
import { base64ToBytes, bytesToUtf8, utf8ToBase64, utf8ToBytes } from './api/encoding';
import {
  deleteAuthSecrets,
  protectAuthSecrets,
  restoreAuthSecrets,
  withAuthSecretsRef,
  withoutAuthSecretsRef,
} from './api/auth-secrets';
import {
  applyRequestPlugins,
  applyResponsePlugins,
  loadRequestPlugins,
} from './api/request-plugins';
import { importPostmanCollection, encodePostmanCollection } from './api/importers/postman';
import { importOpenApi, type OpenApiImportResult } from './api/importers/openapi';
import { parseHttpFile } from './api/importers/http-file';
import { importCurlCommands } from './api/importers/curl';
import { importGrpcurlCommands } from './api/importers/grpcurl';
import { importSoapDocument } from './api/importers/soap';
import { importHarCollection } from './api/importers/har';
import { importInsomniaExport } from './api/importers/insomnia';
import { importBrunoRequest } from './api/importers/bruno';
import { importRequestly, encodeRequestlyCollection } from './api/importers/requestly';
import {
  resolveRequestlyDocumentPackages,
  resolveRequestlyScriptModules,
} from './api/requestly-package-bridge';
import { buildGrpcurlCommand } from './api/snippets';
import { loadMcpSettings } from './mcp-settings';
import { mergeCollections, reconcileCollections } from './api/merge-collections';
import { detectApiImportFormat, type ApiImportFormat } from './api/importers/detect';
import {
  encodePostmanEnvironment,
  importPostmanEnvironment as parsePostmanEnvironment,
} from './api/importers/postman-environment';
import {
  createTeamBundleEnvelope,
  decryptTeamBundleEnvelope,
  downloadTeamBundleLink,
  loadTeamShareSettings,
  parseTeamShareLink,
  teamBundleFileName,
  TeamBundleException,
  uploadTeamBundle as uploadTeamBundleApi,
  type TeamBundlePayload,
  type TeamShareUpload,
} from './api/team-bundle';
import {
  graphqlIntrospectionQuery,
  loadGraphqlSchemaDocument,
  schemaFromIntrospection,
  type GraphqlSchema,
} from './api/graphql';
import {
  GraphqlIncrementalResponseProcessor,
  graphqlIncrementalEnvelope,
  type GraphqlIncrementalUiState,
} from './api/graphql-incremental';
import {
  forgetRecentSchemaLocation,
  loadGraphqlSchemaDocs,
  loadGraphqlSchemaStore,
  locationDisplayName,
  rememberRecentSchemaLocation,
  saveGraphqlSchemaDocs,
  saveGraphqlSchemaStore,
  type GraphqlSchemaLocation,
  type GraphqlSchemaStoreData,
  type StoredSchemaDocument,
} from './api/graphql-schema-store';

function describe(error: unknown): string {
  const text =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : String(error);
  return text
    .replace(/^Error invoking remote method '[^']+': /, '')
    .replace(/^Exception: /, '')
    .replace(/^FormatException: /, '')
    .replace(/^OAuth2Exception: /, '')
    .replace(/^TeamBundleException: /, '');
}

export { collectionKey } from './api-model';

export function collectionContextId(collection: CollectionModel): string {
  return collection.docId || String(collection.raw.id ?? '');
}

function documentStreamingBodyBase64(document: Record<string, unknown>): string {
  const body = document['body'];
  if (!body || typeof body !== 'object' || Array.isArray(body)) return '';
  const map = body as Record<string, unknown>;
  const mode = String(map['mode'] ?? '');
  if (mode === 'none') return '';
  if (mode === 'base64') return String(map['base64'] ?? '');
  if (mode === 'json' || mode === 'raw' || mode === 'graphql') {
    const text = map['text'];
    return typeof text === 'string' ? utf8ToBase64(text) : '';
  }
  return '';
}

function oauth2StorageScopeId(
  collection: CollectionModel,
  requestId: string,
  requestOwnsAuth: boolean,
): string {
  const base = collectionContextId(collection) || collectionKey(collection);
  return requestOwnsAuth
    ? `${base}:request:${requestId}`
    : `${base}:collection`;
}

function headerValueFrom(
  headers: { name?: string; key?: string; value: string }[],
  name: string,
): string {
  const lower = name.toLowerCase();
  const match = headers.find(
    (header) => (header.name ?? header.key ?? '').toLowerCase() === lower,
  );
  return match?.value ?? '';
}

/** Shared so hidden results keep one identity between renders. */
const NO_RESULTS: never[] = [];

function makeRunDataLocal(content: string, fileName?: string) {
  return parseApiRunData(content, fileName);
}

async function attachLocalCookieJar(
  document: Record<string, any>,
): Promise<Record<string, any>> {
  const url = document['url'];
  if (typeof url !== 'string') return document;
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return document;
  }
  if (!host) return document;
  const headers = document['headers'];
  if (!Array.isArray(headers)) return document;
  if (
    headers.some(
      (header) =>
        header &&
        typeof header === 'object' &&
        String(header.name ?? '').trim().toLowerCase() === 'cookie',
    )
  ) {
    return document;
  }
  try {
    const raw = await window.htk.storage.read('cookies.json');
    if (!raw) return document;
    const decoded = JSON.parse(raw);
    const rows = Array.isArray(decoded) ? decoded : decoded?.cookies;
    if (!Array.isArray(rows)) return document;
    const now = Date.now();
    const active: string[] = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const cookie = row as Record<string, any>;
      const name = String(cookie.name ?? '');
      const value = String(cookie.value ?? '');
      if (!name) continue;
      const expiresRaw = cookie.expires;
      if (expiresRaw) {
        const expires =
          typeof expiresRaw === 'number'
            ? expiresRaw
            : Date.parse(String(expiresRaw));
        if (Number.isFinite(expires) && expires <= now) continue;
      }
      const cookieHost = String(cookie.host ?? '').toLowerCase();
      const domain = String(cookie.domain ?? '').toLowerCase();
      const bare = (value: string) => value.replace(/^\[|\]$/g, '').replace(/:\d+$/, '');
      const target = bare(host);
      if (domain) {
        const domainHost = bare(domain);
        if (!(target === domainHost || target.endsWith(`.${domainHost}`))) continue;
      } else if (bare(cookieHost) !== target) {
        continue;
      }
      active.push(`${name}=${value}`);
    }
    if (!active.length) return document;
    return {
      ...document,
      headers: [...headers, { name: 'Cookie', value: active.join('; ') }],
    };
  } catch {
    return document;
  }
}

export type BuilderTab =
  | 'params'
  | 'headers'
  | 'body'
  | 'schema'
  | 'auth'
  | 'scripts'
  | 'tests'
  | 'comments'
  | 'settings';

const TAB_ORDER: BuilderTab[] = [
  'params',
  'headers',
  'body',
  'schema',
  'auth',
  'scripts',
  'tests',
  'comments',
  'settings',
];

type ScriptVariableRow = {
  key: string;
  value: string;
  enabled: boolean;
  secret?: boolean;
};

function scriptVariableRecord(
  rows: ScriptVariableRow[],
  resolvedSecrets?: Record<string, string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const row of rows) {
    if (!row.enabled || !row.key.trim()) continue;
    const key = row.key.trim();
    out[key] = row.secret ? resolvedSecrets?.[key] ?? row.value : row.value;
  }
  return out;
}

function applyOpsToScriptRows<T extends ScriptVariableRow>(
  rows: T[],
  ops: ApiScriptVariableOp[],
): T[] {
  return applyScriptVariableOps(rows, ops);
}

function scriptLocationNames(
  collection: CollectionModel,
  request: RequestModel,
): string[] {
  return [
    collection.name,
    ...requestAncestorFolders(collection, request.id).map((folder) => folder.name),
    request.name,
  ];
}

export function useApiWorkspace(connected: boolean) {
  const [collectionsState, setCollectionsState] = useState<CollectionModel[]>([]);
  const collectionsRef = useRef<CollectionModel[]>([]);
  const commitCollections = useCallback(
    (updater: CollectionModel[] | ((prev: CollectionModel[]) => CollectionModel[])) => {
      const next =
        typeof updater === 'function'
          ? (updater as (prev: CollectionModel[]) => CollectionModel[])(
              collectionsRef.current,
            )
          : updater;
      collectionsRef.current = next;
      setCollectionsState(next);
    },
    [],
  );

  const [selectedCollectionKeyState, setSelectedCollectionKeyState] = useState<string | null>(null);
  const selectedCollectionKeyRef = useRef<string | null>(null);
  const setSelectedCollectionKey = useCallback(
    (value: string | null | ((prev: string | null) => string | null)) => {
      const next =
        typeof value === 'function'
          ? (value as (prev: string | null) => string | null)(
              selectedCollectionKeyRef.current,
            )
          : value;
      selectedCollectionKeyRef.current = next;
      setSelectedCollectionKeyState(next);
    },
    [],
  );

  const [selectedRequestIdState, setSelectedRequestIdState] = useState<string | null>(null);
  const selectedRequestIdRef = useRef<string | null>(null);
  const setSelectedRequestId = useCallback(
    (value: string | null | ((prev: string | null) => string | null)) => {
      const next =
        typeof value === 'function'
          ? (value as (prev: string | null) => string | null)(
              selectedRequestIdRef.current,
            )
          : value;
      selectedRequestIdRef.current = next;
      setSelectedRequestIdState(next);
    },
    [],
  );

  const [expandedState, setExpandedState] = useState<Set<string>>(new Set());
  const expandedRef = useRef<Set<string>>(new Set());
  const commitExpanded = useCallback(
    (updater: Set<string> | ((prev: Set<string>) => Set<string>)) => {
      const next =
        typeof updater === 'function'
          ? (updater as (prev: Set<string>) => Set<string>)(expandedRef.current)
          : updater;
      expandedRef.current = next;
      setExpandedState(next);
    },
    [],
  );

  const [dirtyState, setDirtyState] = useState<Set<string>>(new Set());
  const dirtyRef = useRef<Set<string>>(new Set());
  const commitDirty = useCallback(
    (updater: Set<string> | ((prev: Set<string>) => Set<string>)) => {
      const next =
        typeof updater === 'function'
          ? (updater as (prev: Set<string>) => Set<string>)(dirtyRef.current)
          : updater;
      dirtyRef.current = next;
      setDirtyState(next);
    },
    [],
  );

  const [dirtyRequestsState, setDirtyRequestsState] = useState<Set<string>>(new Set());
  const dirtyRequestsRef = useRef<Set<string>>(new Set());
  const commitDirtyRequests = useCallback(
    (updater: Set<string> | ((prev: Set<string>) => Set<string>)) => {
      const next =
        typeof updater === 'function'
          ? (updater as (prev: Set<string>) => Set<string>)(dirtyRequestsRef.current)
          : updater;
      dirtyRequestsRef.current = next;
      setDirtyRequestsState(next);
    },
    [],
  );

  const [loading, setLoading] = useState(false);
  const loadingRef = useRef(false);
  const [error, setErrorState] = useState<string | null>(null);
  const setError = useCallback((value: string | null) => setErrorState(value), []);
  const [notice, setNotice] = useState<string | null>(null);
  const [importWarnings, setImportWarnings] = useState<string[]>([]);
  const [lastExportWarnings, setLastExportWarnings] = useState<string[]>([]);
  const [exportStatus, setExportStatus] = useState<string | null>(null);

  const [history, setHistory] = useState<ApiHistoryEntry[]>([]);
  const historyRef = useRef<ApiHistoryEntry[]>([]);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [historyLoading, setHistoryLoading] = useState(false);
  const historyLoadingRef = useRef(false);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const [builderTab, setBuilderTab] = useState<BuilderTab>('params');
  const [response, setResponse] = useState<ApiSendResponse | null>(null);
  const [graphqlIncremental, setGraphqlIncremental] =
    useState<GraphqlIncrementalUiState | null>(null);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [cancelling, setCancelling] = useState(false);
  const [sendCancelled, setSendCancelled] = useState(false);
  const sendCancellationRef = useRef<CancellationController | null>(null);
  if (!sendCancellationRef.current) sendCancellationRef.current = new CancellationController();
  useEffect(
    () => () => {
      sendCancellationRef.current?.abort();
    },
    [],
  );
  const [sendError, setSendError] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<ApiTestResult[]>([]);
  const [extractionResults, setExtractionResults] = useState<ApiExtractionResult[]>([]);
  const [variableWarnings, setVariableWarnings] = useState<string[]>([]);
  const [sessionWarnings, setSessionWarnings] = useState<string[]>([]);
  const [scriptLogs, setScriptLogs] = useState<ApiScriptLogEntry[]>([]);
  const [scriptError, setScriptError] = useState<string | null>(null);
  const [scriptVisualizer, setScriptVisualizer] = useState<ApiScriptVisualizerState | null>(null);
  const [scriptNestedRuns, setScriptNestedRuns] = useState<ApiScriptNestedRunSummary[]>([]);
  const runtimeVariablesRef = useRef(new ScriptRuntimeVariables());
  // The request the response, tests and script output below belong to.
  const [resultRequestId, setResultRequestId] = useState<string | null>(null);
  const runScriptRequestRef = useRef<
    (
      collection: CollectionModel,
      requestId: string,
      variables: Record<string, unknown> | undefined,
      chain: ScriptRunRequestChain,
      signal?: AbortSignal,
    ) => Promise<ScriptHttpResponseData>
  >(async () => {
    throw new Error('Saved request execution is not ready.');
  });

  const connectedRef = useRef(connected);
  connectedRef.current = connected;
  const savedCollectionKeysRef = useRef<Set<string>>(new Set());
  /** Each collection as last read or saved: the common version for a merge. */
  const collectionBasesRef = useRef<Map<string, CollectionModel>>(new Map());
  const sessionSecretsRef = useRef<Set<string>>(new Set());
  const oauthProviderRef = useRef<OAuth2TokenProvider | null>(null);
  if (!oauthProviderRef.current) oauthProviderRef.current = new OAuth2TokenProvider();

  // Environments and globals
  const [environments, setEnvironmentsState] = useState<ApiEnvironmentModel[]>([]);
  const environmentsRef = useRef<ApiEnvironmentModel[]>([]);
  const setEnvironments = useCallback(
    (value: ApiEnvironmentModel[] | ((prev: ApiEnvironmentModel[]) => ApiEnvironmentModel[])) => {
      const next =
        typeof value === 'function'
          ? (value as (prev: ApiEnvironmentModel[]) => ApiEnvironmentModel[])(
              environmentsRef.current,
            )
          : value;
      environmentsRef.current = next;
      setEnvironmentsState(next);
    },
    [],
  );
  const [globalsState, setGlobalsState] = useState<ApiGlobalsModel>({ variables: [] });
  const globalsRef = useRef<ApiGlobalsModel>({ variables: [] });
  const setGlobals = useCallback(
    (value: ApiGlobalsModel | ((prev: ApiGlobalsModel) => ApiGlobalsModel)) => {
      const next =
        typeof value === 'function'
          ? (value as (prev: ApiGlobalsModel) => ApiGlobalsModel)(globalsRef.current)
          : value;
      globalsRef.current = next;
      setGlobalsState(next);
    },
    [],
  );
  const [activeEnvironmentId, setActiveEnvironmentIdState] = useState<string | null>(null);
  const activeEnvironmentIdRef = useRef<string | null>(null);
  const setActiveEnvironmentId = useCallback(
    (value: string | null | ((prev: string | null) => string | null)) => {
      const next =
        typeof value === 'function'
          ? (value as (prev: string | null) => string | null)(
              activeEnvironmentIdRef.current,
            )
          : value;
      activeEnvironmentIdRef.current = next;
      setActiveEnvironmentIdState(next);
    },
    [],
  );
  const environmentsSeenRef = useRef<Map<string, string>>(new Map());
  const [environmentsLoading, setEnvironmentsLoading] = useState(false);
  const [environmentsError, setEnvironmentsError] = useState<string | null>(null);
  const [environmentWarnings, setEnvironmentWarnings] = useState<string[]>([]);
  const [environmentStatus, setEnvironmentStatus] = useState<string | null>(null);
  const environmentsLoadedRef = useRef(false);

  // Sessions
  const [collectionSession, setCollectionSession] = useState<ApiSessionModel | null>(null);
  const sessionCollectionIdRef = useRef<string | null>(null);

  // Runner
  const [runState, setRunState] = useState<ApiCollectionRun | null>(null);
  const runRef = useRef<ApiCollectionRun | null>(null);
  const [runVersion, setRunVersion] = useState(0);
  const bumpRun = useCallback(() => setRunVersion((value) => value + 1), []);
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  const stopRunRef = useRef(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [runTargetFolderId, setRunTargetFolderIdState] = useState<string | null>(null);
  const [runIterations, setRunIterationsState] = useState(1);
  const [runStopOnFailure, setRunStopOnFailureState] = useState(false);
  const [runDataFileName, setRunDataFileName] = useState<string | null>(null);
  const [runDataContent, setRunDataContent] = useState<string | null>(null);
  const [runDataPreview, setRunDataPreview] = useState<ReturnType<typeof parseApiRunData> | null>(null);
  const [runDataError, setRunDataError] = useState<string | null>(null);

  // GraphQL
  const [graphqlSchemaStore, setGraphqlSchemaStoreState] = useState<GraphqlSchemaStoreData>({
    recent: [],
    requestFiles: {},
  });
  const graphqlSchemaStoreRef = useRef<GraphqlSchemaStoreData>({ recent: [], requestFiles: {} });
  const setGraphqlSchemaStore = useCallback(
    (value: GraphqlSchemaStoreData | ((prev: GraphqlSchemaStoreData) => GraphqlSchemaStoreData)) => {
      const next =
        typeof value === 'function'
          ? (value as (prev: GraphqlSchemaStoreData) => GraphqlSchemaStoreData)(
              graphqlSchemaStoreRef.current,
            )
          : value;
      graphqlSchemaStoreRef.current = next;
      setGraphqlSchemaStoreState(next);
    },
    [],
  );
  const [graphqlSchema, setGraphqlSchema] = useState<GraphqlSchema | null>(null);
  const [graphqlSchemaLoading, setGraphqlSchemaLoading] = useState(false);
  const [graphqlSchemaError, setGraphqlSchemaError] = useState<string | null>(null);
  const graphqlSchemaCacheRef = useRef<Map<string, GraphqlSchema>>(new Map());
  const localSchemaTextsRef = useRef<Map<string, string>>(new Map());
  const schemaDocsRef = useRef<Record<string, StoredSchemaDocument>>({});
  const lastAutoIntrospectRef = useRef<string>('');
  const graphqlRequestIdRef = useRef<string | null>(null);

  const selectedCollection =
    collectionsState.find(
      (collection) => collectionKey(collection) === selectedCollectionKeyState,
    ) ??
    collectionsState[0] ??
    undefined;
  const selectedRequest = findRequest(selectedCollection, selectedRequestIdState);
  useEffect(() => {
    setGraphqlIncremental(null);
  }, [selectedRequestIdState]);
  const selectedKey = selectedCollection ? collectionKey(selectedCollection) : null;
  const activeEnvironment =
    environments.find((environment) => environment.id === activeEnvironmentId) ?? null;
  const activeEnvironmentKey = activeEnvironment?.id ?? null;

  const selectedCollectionRef = useRef<CollectionModel | undefined>(undefined);
  selectedCollectionRef.current = selectedCollection;
  const selectedRequestRef = useRef<RequestModel | null>(null);
  selectedRequestRef.current = selectedRequest;

  const currentSelectedCollection = useCallback(() => {
    const key = selectedCollectionKeyRef.current;
    if (key) {
      const found = collectionsRef.current.find(
        (collection) => collectionKey(collection) === key,
      );
      if (found) return found;
    }
    return selectedCollectionRef.current;
  }, []);

  const rememberSecrets = useCallback((values: Iterable<string>) => {
    for (const value of values) {
      if (!value) continue;
      sessionSecretsRef.current.add(value);
      const normalized = normalizeApiBearerToken(value);
      if (normalized) sessionSecretsRef.current.add(normalized);
    }
  }, []);

  const redactSecret = useCallback((text: string): string => {
    let result = text;
    const secrets = [...sessionSecretsRef.current]
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
    for (const secret of secrets) {
      result = result.split(secret).join(API_SECRET_MASK);
    }
    return result;
  }, []);

  // -------------------------------------------------------------------------
  // Environments, globals and local storage
  // -------------------------------------------------------------------------

  const loadLocalVariables = useCallback(async () => {
    if (environmentsLoadedRef.current) return;
    setEnvironmentsLoading(true);
    try {
      const data = await loadEnvironmentData();
      let envs = data.environments;
      let warns = data.warnings;
      let active = data.activeEnvironmentId;
      if (!active && envs.length === 1 && !data.hasActiveRecord) {
        active = envs[0].id;
        void saveActiveEnvironmentId(active);
      }
      // Drop globals that duplicate values copied from environments by older builds.
      const environmentVariableIds = new Set<string>();
      for (const env of envs) {
        for (const variable of env.variables) {
          if (variable.key.trim()) {
            environmentVariableIds.add(`${variable.key.trim()}\u0000${variable.id}`);
          }
        }
      }
      let globals = data.globals;
      const keptGlobals = globals.variables.filter(
        (variable) => !environmentVariableIds.has(`${variable.key.trim()}\u0000${variable.id}`),
      );
      if (keptGlobals.length !== globals.variables.length) {
        globals = { variables: keptGlobals };
        const saved = await saveGlobalsStore(globals);
        warns = [...warns, ...saved.warnings];
      }
      environmentsSeenRef.current = environmentTexts(envs);
      setEnvironments(envs);
      setGlobals(globals);
      setActiveEnvironmentId(active && envs.some((env) => env.id === active) ? active : null);
      setEnvironmentWarnings(warns);
      setEnvironmentsError(null);
      environmentsLoadedRef.current = true;
    } catch (err) {
      setEnvironmentsError(describe(err));
    } finally {
      setEnvironmentsLoading(false);
    }
  }, [setActiveEnvironmentId, setEnvironments, setGlobals]);

  useEffect(() => {
    void loadLocalVariables();
    void (async () => {
      const [data, docs] = await Promise.all([
        loadGraphqlSchemaStore(),
        loadGraphqlSchemaDocs(),
      ]);
      schemaDocsRef.current = docs;
      for (const doc of Object.values(docs)) {
        localSchemaTextsRef.current.set(doc.path, doc.text);
      }
      setGraphqlSchemaStore(data);
    })();
  }, [loadLocalVariables, setGraphqlSchemaStore]);

  const selectEnvironment = useCallback(
    (id: string | null) => {
      setActiveEnvironmentId(id);
      void saveActiveEnvironmentId(id);
    },
    [setActiveEnvironmentId],
  );

  const createEnvironment = useCallback(
    async (name: string): Promise<ApiEnvironmentModel> => {
      const environment = newEnvironment(name.trim() || 'New environment');
      setEnvironments((prev) => [...prev, environment]);
      setActiveEnvironmentId(environment.id);
      void saveActiveEnvironmentId(environment.id);
      const saved = await saveEnvironmentStore(environment);
      setEnvironmentWarnings(saved.warnings);
      setEnvironmentStatus(saved.ok ? `Saved "${environment.name}"` : null);
      if (!saved.ok) setEnvironmentsError(saved.warnings[saved.warnings.length - 1] ?? 'Could not save the environment.');
      return environment;
    },
    [setActiveEnvironmentId, setEnvironments],
  );

  const renameEnvironment = useCallback(
    async (environment: ApiEnvironmentModel, name: string) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      const updated = { ...environment, name: trimmed };
      const saved = await saveEnvironmentStore(updated);
      setEnvironmentWarnings(saved.warnings);
      if (saved.ok) {
        setEnvironments((prev) =>
          prev.map((item) => (item.id === updated.id ? { ...item, name: trimmed } : item)),
        );
        setEnvironmentStatus(`Saved "${trimmed}"`);
        setEnvironmentsError(null);
      } else {
        setEnvironmentsError(
          saved.warnings[saved.warnings.length - 1] ?? 'Could not save the environment.',
        );
      }
    },
    [setEnvironments],
  );

  const saveEnvironment = useCallback(
    async (environment: ApiEnvironmentModel): Promise<boolean> => {
      const saved = await saveEnvironmentStore(environment);
      setEnvironmentWarnings(saved.warnings);
      if (!saved.ok) {
        setEnvironmentsError(saved.warnings[saved.warnings.length - 1] ?? 'Could not save the environment.');
        return false;
      }
      const nextEnv: ApiEnvironmentModel = {
        ...environment,
        variables: environment.variables.map((variable) => ({
          ...variable,
          value: variable.secret ? '' : variable.value,
        })),
      };
      setEnvironments((prev) => {
        const index = prev.findIndex((item) => item.id === environment.id);
        if (index < 0) return [...prev, nextEnv];
        const next = [...prev];
        next[index] = nextEnv;
        return next;
      });
      setEnvironmentsError(null);
      setEnvironmentStatus(`Saved "${environment.name}"`);
      return true;
    },
    [setEnvironments],
  );

  const deleteEnvironment = useCallback(
    async (environment: ApiEnvironmentModel): Promise<boolean> => {
      const result = await deleteEnvironmentStore(environment);
      setEnvironmentWarnings(result.warnings);
      if (!result.ok) {
        setEnvironmentsError(result.warnings[result.warnings.length - 1] ?? 'Could not delete the environment.');
        return false;
      }
      setEnvironments((prev) => prev.filter((item) => item.id !== environment.id));
      if (activeEnvironmentIdRef.current === environment.id) {
        setActiveEnvironmentId(null);
        void saveActiveEnvironmentId(null);
      }
      setEnvironmentsError(null);
      setEnvironmentStatus(`Deleted "${environment.name}"`);
      return true;
    },
    [setActiveEnvironmentId, setEnvironments],
  );

  const saveGlobals = useCallback(
    async (nextGlobals: ApiGlobalsModel): Promise<boolean> => {
      const result = await saveGlobalsStore(nextGlobals);
      setEnvironmentWarnings(result.warnings);
      if (!result.ok) {
        setEnvironmentsError(result.warnings[result.warnings.length - 1] ?? 'Could not save globals.');
        return false;
      }
      setGlobals(result.saved);
      setEnvironmentsError(null);
      setEnvironmentStatus('Saved globals');
      return true;
    },
    [setGlobals],
  );

  const importPostmanEnvironment = useCallback(
    async (source: string, name?: string): Promise<ApiEnvironmentModel> => {
      const trimmed = source.trim();
      if (!trimmed) throw new Error('Paste a Postman environment or choose a JSON file.');
      const parsed = parsePostmanEnvironment(
        trimmed,
        name?.trim() || 'Imported environment',
      );
      if (name?.trim()) parsed.environment.name = name.trim();
      await saveEnvironment(parsed.environment);
      setEnvironmentWarnings(parsed.warnings);
      return parsed.environment;
    },
    [saveEnvironment],
  );

  const exportPostmanEnvironment = useCallback(
    async (environment: ApiEnvironmentModel): Promise<string | null> => {
      const safe = environment.name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^[-.]+|[-.]+$/g, '') || 'environment';
      const path = await window.htk.dialogs.saveText(
        `htk-${safe}.postman_environment.json`,
        encodePostmanEnvironment(environment),
      );
      if (path) setEnvironmentStatus(`Exported environment to ${path}`);
      return path;
    },
    [],
  );

  // -------------------------------------------------------------------------
  // Collections
  // -------------------------------------------------------------------------

  const loadHistory = useCallback(async (options?: { append?: boolean; limit?: number }) => {
    const append = options?.append ?? false;
    const limit = options?.limit ?? 50;
    if (historyLoadingRef.current) return;
    if (!connectedRef.current) {
      historyRef.current = [];
      setHistory([]);
      setHistoryTotal(0);
      return;
    }
    historyLoadingRef.current = true;
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const offset = append ? historyRef.current.length : 0;
      const page: ApiHistoryPage = await window.htk.api.listHistory(offset, limit);
      if (append) {
        const seen = new Set(historyRef.current.map((entry) => entry.id));
        const merged = [
          ...historyRef.current,
          ...page.entries.filter((entry) => {
            if (seen.has(entry.id)) return false;
            seen.add(entry.id);
            return true;
          }),
        ];
        historyRef.current = merged;
        setHistory(merged);
      } else {
        historyRef.current = page.entries;
        setHistory(page.entries);
      }
      setHistoryTotal(page.total);
    } catch (err) {
      setHistoryError(describe(err));
    } finally {
      historyLoadingRef.current = false;
      setHistoryLoading(false);
    }
  }, []);

  const loadCollections = useCallback(async () => {
    if (!connectedRef.current) {
      setLoading(false);
      return;
    }
    if (loadingRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    setErrorState(null);
    try {
      const docs = await window.htk.api.listCollections();
      const warnings: string[] = [];
      const restored = await Promise.all(
        docs.map(async (doc) => ({
          ...doc,
          document: await restoreAuthSecrets(doc.document, doc.name, warnings),
        })),
      );
      const stored = restored.map((doc) => parseCollection(doc, warnings));
      const parsed = reconcileCollections(
        stored,
        collectionsRef.current,
        dirtyRef.current,
        collectionBasesRef.current,
      );
      for (const collection of stored) {
        const key = collectionKey(collection);
        const known = collectionBasesRef.current.get(key);
        if (!known || known.updatedAtUnixMs <= collection.updatedAtUnixMs) {
          collectionBasesRef.current.set(key, collection);
        }
      }
      const remoteKeys = new Set(parsed.map(collectionKey));
      savedCollectionKeysRef.current = new Set(remoteKeys);
      const localOnly = collectionsRef.current.filter(
        (collection) =>
          !remoteKeys.has(collectionKey(collection)) &&
          (collection.docId === '' || dirtyRef.current.has(collectionKey(collection))),
      );
      const next = [...parsed, ...localOnly];
      commitCollections(next);
      if (warnings.length) setImportWarnings(warnings);
      const currentKey = selectedCollectionKeyRef.current;
      if (!next.length) {
        setSelectedCollectionKey(null);
        setSelectedRequestId(null);
      } else if (!currentKey || !next.some((collection) => collectionKey(collection) === currentKey)) {
        const first = next[0];
        const key = collectionKey(first);
        setSelectedCollectionKey(key);
        commitExpanded((prev) => (prev.size ? prev : new Set([key])));
        const requests = flattenRequests(first);
        setSelectedRequestId(requests[0]?.id ?? null);
      }
      void loadHistory();
    } catch (err) {
      setErrorState(describe(err));
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  }, [commitCollections, commitExpanded, loadHistory, setSelectedCollectionKey, setSelectedRequestId]);

  useEffect(() => {
    if (!connected) return;
    void loadCollections();
  }, [connected, loadCollections]);

  // An AI tool (`htk mcp`) saves collections from outside this window.
  useEffect(() => {
    if (!connected) return;
    let stopped = false;
    let checking = false;
    const check = async () => {
      if (checking || document.hidden) return;
      checking = true;
      try {
        if (!(await loadMcpSettings()).enabled) return;
        const docs = await window.htk.api.listCollections();
        const changed = docs.some(
          (doc) =>
            (collectionBasesRef.current.get(doc.id)?.updatedAtUnixMs ?? 0) < doc.updatedAtUnixMs,
        );
        if (changed && !stopped) await loadCollections();
      } catch {
        // The connection state is shown elsewhere; the next check tries again.
      } finally {
        checking = false;
      }
    };
    const timer = window.setInterval(() => void check(), 3000);
    window.addEventListener('focus', check);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', check);
    };
  }, [connected, loadCollections]);

  // It changes environments too, and those do not need the service.
  useEffect(() => {
    let stopped = false;
    let checking = false;
    const check = async () => {
      if (checking || document.hidden || !environmentsLoadedRef.current) return;
      checking = true;
      try {
        if (!(await loadMcpSettings()).enabled) return;
        const { environments: stored } = await loadEnvironmentData();
        if (stopped) return;
        const next = adoptOutsideChanges(
          environmentsRef.current,
          stored,
          environmentsSeenRef.current,
        );
        // Merged, so an environment deleted here is not taken for a new one.
        environmentsSeenRef.current = new Map([
          ...environmentsSeenRef.current,
          ...environmentTexts(stored),
        ]);
        if (next !== environmentsRef.current) setEnvironments(next);
      } catch {
        // The next check tries again.
      } finally {
        checking = false;
      }
    };
    const timer = window.setInterval(() => void check(), 3000);
    window.addEventListener('focus', check);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.removeEventListener('focus', check);
    };
  }, [setEnvironments]);

  // Closing, quitting or reloading would lose these; the shell asks first.
  useEffect(() => {
    const unsaved = collectionsState
      .filter((collection) => dirtyState.has(collectionKey(collection)))
      .map((collection) => collection.name);
    window.htk?.window?.setUnsaved?.(unsaved);
    if (!unsaved.length) return;
    const guard = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [collectionsState, dirtyState]);

  useEffect(() => {
    if (!selectedCollection) {
      setCollectionSession(null);
      return;
    }
    const id = collectionContextId(selectedCollection);
    if (!id) {
      setCollectionSession(null);
      return;
    }
    if (sessionCollectionIdRef.current === id) return;
    sessionCollectionIdRef.current = id;
    void (async () => {
      const warnings: string[] = [];
      try {
        const session = await loadCollectionSession(id, { warnings });
        if (session) rememberSecrets([session.token]);
        if (sessionCollectionIdRef.current === id) setCollectionSession(session);
      } catch {
        if (sessionCollectionIdRef.current === id) setCollectionSession(null);
      }
    })();
  }, [selectedCollection, rememberSecrets]);

  const refreshCollectionSession = useCallback(async () => {
    const collection = currentSelectedCollection();
    if (!collection) {
      setCollectionSession(null);
      return;
    }
    const id = collectionContextId(collection);
    sessionCollectionIdRef.current = id;
    const warnings: string[] = [];
    try {
      const session = await loadCollectionSession(id, { warnings });
      if (session) rememberSecrets([session.token]);
      setCollectionSession(session);
    } catch {
      setCollectionSession(null);
    }
  }, [currentSelectedCollection, rememberSecrets]);

  const saveSessionForCollection = useCallback(
    async (session: ApiSessionModel): Promise<boolean> => {
      const warnings: string[] = [];
      const saved = await saveCollectionSessionStore(session, warnings);
      if (saved) {
        rememberSecrets([session.token]);
        setCollectionSession(session);
      }
      return saved;
    },
    [rememberSecrets],
  );

  const clearSessionForCollection = useCallback(async (): Promise<boolean> => {
    const collection = currentSelectedCollection();
    if (!collection) return false;
    const id = collectionContextId(collection);
    const warnings: string[] = [];
    let ok = await clearCollectionSessionStore(id, warnings);
    try {
      if (typeof window.htk.api.clearCookies === 'function') {
        await window.htk.api.clearCookies(id);
      }
    } catch (err) {
      ok = false;
      warnings.push(`Could not clear collection cookies: ${redactSecret(describe(err))}`);
    }
    setCollectionSession(null);
    return ok;
  }, [currentSelectedCollection, redactSecret]);

  const remapCollectionKey = useCallback(
    (oldKey: string, newKey: string) => {
      if (oldKey === newKey) return;
      runtimeVariablesRef.current.rename(oldKey, newKey);
      if (selectedCollectionKeyRef.current === oldKey) {
        setSelectedCollectionKey(newKey);
      }
      commitExpanded((prev) => {
        if (!prev.has(oldKey)) return prev;
        const next = new Set(prev);
        next.delete(oldKey);
        next.add(newKey);
        return next;
      });
      commitDirty((prev) => {
        if (!prev.has(oldKey)) return prev;
        const next = new Set(prev);
        next.delete(oldKey);
        next.add(newKey);
        return next;
      });
    },
    [commitDirty, commitExpanded, setSelectedCollectionKey],
  );

  const saveQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const persistCollectionInternal = useCallback(
    (submitted: CollectionModel): Promise<CollectionModel> => {
      const save = async () => {
        let collection = submitted;
        const base = collectionBasesRef.current.get(collection.docId);
        if (collection.docId && base) {
          const doc = (await window.htk.api.listCollections()).find(
            (item) => item.id === submitted.docId,
          );
          if (doc && doc.updatedAtUnixMs > base.updatedAtUnixMs) {
            // Changed outside this window since it was read: keep both sides.
            const remote = parseCollection({
              ...doc,
              document: await restoreAuthSecrets(doc.document, doc.name, []),
            });
            const merged = mergeCollections(base, submitted, remote);
            collection = merged;
            collectionBasesRef.current.set(submitted.docId, remote);
            commitCollections((prev) =>
              prev.map((item) => {
                if (item === submitted) return merged;
                return item.docId === submitted.docId
                  ? mergeCollections(base, item, remote)
                  : item;
              }),
            );
          }
        }
        const document = collectionToDocument(collection);
        // Passwords, tokens and keys go to the secret store, not the file.
        const secured = await protectAuthSecrets(document.document);
        const payload: ApiCollectionDocument = {
          id: collection.docId,
          name: document.name,
          document: secured.document,
          updatedAtUnixMs: document.updatedAtUnixMs,
        };
        const saved = await window.htk.api.saveCollection(payload);
        await secured.finish();
        const identify = (item: CollectionModel) => {
          const next = applySavedIdentity(item, collection, saved);
          return {
            ...next,
            raw: withAuthSecretsRef(withoutAuthSecretsRef(next.raw), secured.ref),
          };
        };
        const oldKey = collectionKey(collection);
        const updated = identify(collection);
        const newKey = collectionKey(updated);
        savedCollectionKeysRef.current.add(newKey);
        collectionBasesRef.current.set(newKey, updated);
        commitCollections((prev) =>
          prev.map((item) => {
            if (collectionKey(item) !== oldKey) return item;
            // Keep anything edited while the save was in flight; it stays dirty.
            return item === collection ? updated : identify(item);
          }),
        );
        remapCollectionKey(oldKey, newKey);
        return updated;
      };
      // One at a time: overlapping saves could drop each other's auth values.
      const run = saveQueueRef.current.then(save);
      saveQueueRef.current = run.catch(() => undefined);
      return run;
    },
    [commitCollections, remapCollectionKey],
  );

  const reconcileSelection = useCallback(
    (next: CollectionModel[]) => {
      if (!next.length) {
        setSelectedCollectionKey(null);
        setSelectedRequestId(null);
        return;
      }
      let key = selectedCollectionKeyRef.current;
      if (!key || !next.some((collection) => collectionKey(collection) === key)) {
        key = collectionKey(next[0]);
        setSelectedCollectionKey(key);
        setSelectedRequestId(null);
      }
      const collection = next.find((item) => collectionKey(item) === key);
      if (
        collection &&
        selectedRequestIdRef.current &&
        !findRequest(collection, selectedRequestIdRef.current)
      ) {
        const requests = flattenRequests(collection);
        setSelectedRequestId(requests[0]?.id ?? null);
      }
    },
    [setSelectedCollectionKey, setSelectedRequestId],
  );

  const selectCollection = useCallback(
    (key: string) => {
      if (selectedCollectionKeyRef.current !== key) setRunError(null);
      setSelectedCollectionKey(key);
      const collection = collectionsRef.current.find((item) => collectionKey(item) === key);
      const requests = collection ? flattenRequests(collection) : [];
      setSelectedRequestId((current) => {
        if (current && requests.some((request) => request.id === current)) return current;
        return requests[0]?.id ?? null;
      });
      setResponse(null);
      setSendError(null);
      setGraphqlSchema(null);
      setGraphqlSchemaError(null);
    },
    [setSelectedCollectionKey, setSelectedRequestId],
  );

  const selectRequest = useCallback(
    (key: string, requestId: string) => {
      setSelectedCollectionKey(key);
      setSelectedRequestId(requestId);
      setResponse(null);
      setSendError(null);
      setBuilderTab('params');
    },
    [setSelectedCollectionKey, setSelectedRequestId],
  );

  const toggleExpanded = useCallback(
    (id: string) => {
      commitExpanded((current) => {
        const next = new Set(current);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    },
    [commitExpanded],
  );

  const expandItem = useCallback(
    (id: string) => {
      commitExpanded((current) => {
        if (current.has(id)) return current;
        const next = new Set(current);
        next.add(id);
        return next;
      });
    },
    [commitExpanded],
  );

  const markDirty = useCallback(
    (key: string, requestId?: string | null) => {
      commitDirty((prev) => {
        if (prev.has(key)) return prev;
        const next = new Set(prev);
        next.add(key);
        return next;
      });
      if (requestId) {
        commitDirtyRequests((prev) => {
          if (prev.has(requestId)) return prev;
          const next = new Set(prev);
          next.add(requestId);
          return next;
        });
      }
    },
    [commitDirty, commitDirtyRequests],
  );

  const clearDirtyForCollection = useCallback(
    (key: string, collection: CollectionModel | undefined, requestIds?: Set<string>) => {
      const current = collectionsRef.current.find((item) => collectionKey(item) === key);
      // Edited since this version was saved: there is still something to save.
      if (collection && current && current !== collection) return;
      commitDirty((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      const ids =
        requestIds ??
        new Set(collection ? flattenRequests(collection).map((request) => request.id) : []);
      if (ids.size) {
        commitDirtyRequests((prev) => {
          let changed = false;
          const next = new Set(prev);
          for (const id of ids) {
            if (next.delete(id)) changed = true;
          }
          return changed ? next : prev;
        });
      }
    },
    [commitDirty, commitDirtyRequests],
  );

  const updateSelectedRequest = useCallback(
    (updater: (request: RequestModel) => RequestModel) => {
      const collection = currentSelectedCollection();
      const requestId = selectedRequestIdRef.current;
      if (!collection || !requestId) return;
      const key = collectionKey(collection);
      let changed = false;
      commitCollections((current) =>
        current.map((item) => {
          if (collectionKey(item) !== key) return item;
          const next = updateRequest(item, requestId, updater);
          changed = next !== item;
          return next;
        }),
      );
      if (changed) markDirty(key, requestId);
    },
    [commitCollections, currentSelectedCollection, markDirty],
  );

  const updateSelectedCollection = useCallback(
    (updater: (collection: CollectionModel) => CollectionModel) => {
      const key = selectedCollectionKeyRef.current;
      if (!key) return;
      commitCollections((current) =>
        current.map((collection) =>
          collectionKey(collection) === key ? updater(collection) : collection,
        ),
      );
      markDirty(key);
    },
    [commitCollections, markDirty],
  );

  const updateFolderScripts = useCallback(
    (folderId: string, updater: (scripts: ApiScriptsModel) => ApiScriptsModel) => {
      const collection = currentSelectedCollection();
      if (!collection) return;
      const key = collectionKey(collection);
      commitCollections((current) =>
        current.map((item) =>
          collectionKey(item) === key
            ? updateItemMeta(item, folderId, (node) =>
                node.kind === 'folder'
                  ? { ...node, scripts: updater(node.scripts) }
                  : node,
              )
            : item,
        ),
      );
      markDirty(key);
    },
    [commitCollections, currentSelectedCollection, markDirty],
  );

  const newCollection = useCallback(
    () => {
      const collection = newCollectionModel('New collection');
      const key = collectionKey(collection);
      commitCollections((current) => [...current, collection]);
      setSelectedCollectionKey(key);
      setSelectedRequestId(null);
      commitExpanded((current) => new Set(current).add(key));
      markDirty(key);
      setResponse(null);
      setSendError(null);
      setCollectionSession(null);
      return collection;
    },
    [
      commitCollections,
      commitExpanded,
      markDirty,
      setSelectedCollectionKey,
      setSelectedRequestId,
    ],
  );

  const newRequest = useCallback(
    (graphql = false, folderId?: string | null) => {
      let target = currentSelectedCollection();
      let key: string;
      if (!target) {
        target = newCollectionModel('New collection');
        key = collectionKey(target);
        commitCollections((current) => [...current, target as CollectionModel]);
      } else {
        key = collectionKey(target);
      }
      const { collection: updated, request } = addRequestToCollection(
        target,
        graphql ? 'GraphQL request' : 'New request',
        graphql,
        folderId ?? null,
      );
      commitCollections((current) =>
        current.map((item) => (collectionKey(item) === key ? updated : item)),
      );
      setSelectedCollectionKey(key);
      setSelectedRequestId(request.id);
      commitExpanded((current) => {
        const next = new Set(current);
        next.add(key);
        if (folderId) next.add(folderId);
        return next;
      });
      markDirty(key, request.id);
      setBuilderTab(graphql ? 'body' : 'params');
      setResponse(null);
      setSendError(null);
      return request;
    },
    [
      commitCollections,
      commitExpanded,
      currentSelectedCollection,
      markDirty,
      setBuilderTab,
      setSelectedCollectionKey,
      setSelectedRequestId,
    ],
  );

  const newGrpcRequest = useCallback(
    (folderId?: string | null) => {
      let target = currentSelectedCollection();
      let key: string;
      if (!target) {
        target = newCollectionModel('New collection');
        key = collectionKey(target);
        commitCollections((current) => [...current, target as CollectionModel]);
      } else {
        key = collectionKey(target);
      }
      const { collection: updated, request } = addRequestToCollection(
        target,
        'gRPC request',
        false,
        folderId ?? null,
        true,
      );
      commitCollections((current) =>
        current.map((item) => (collectionKey(item) === key ? updated : item)),
      );
      setSelectedCollectionKey(key);
      setSelectedRequestId(request.id);
      commitExpanded((current) => {
        const next = new Set(current);
        next.add(key);
        if (folderId) next.add(folderId);
        return next;
      });
      markDirty(key, request.id);
      setResponse(null);
      setSendError(null);
      return request;
    },
    [
      commitCollections,
      commitExpanded,
      currentSelectedCollection,
      markDirty,
      setSelectedCollectionKey,
      setSelectedRequestId,
    ],
  );

  const newWebSocketRequest = useCallback(
    (folderId?: string | null) => {
      let target = currentSelectedCollection();
      let key: string;
      if (!target) {
        target = newCollectionModel('New collection');
        key = collectionKey(target);
        commitCollections((current) => [...current, target as CollectionModel]);
      } else {
        key = collectionKey(target);
      }
      const { collection: updated, request } = addRequestToCollection(
        target,
        'WebSocket request',
        false,
        folderId ?? null,
        false,
        true,
      );
      commitCollections((current) =>
        current.map((item) => (collectionKey(item) === key ? updated : item)),
      );
      setSelectedCollectionKey(key);
      setSelectedRequestId(request.id);
      commitExpanded((current) => {
        const next = new Set(current);
        next.add(key);
        if (folderId) next.add(folderId);
        return next;
      });
      markDirty(key, request.id);
      setResponse(null);
      setSendError(null);
      return request;
    },
    [
      commitCollections,
      commitExpanded,
      currentSelectedCollection,
      markDirty,
      setSelectedCollectionKey,
      setSelectedRequestId,
    ],
  );

  const newSocketIoRequest = useCallback(
    (folderId?: string | null) => {
      let target = currentSelectedCollection();
      let key: string;
      if (!target) {
        target = newCollectionModel('New collection');
        key = collectionKey(target);
        commitCollections((current) => [...current, target as CollectionModel]);
      } else {
        key = collectionKey(target);
      }
      const { collection: updated, request } = addRequestToCollection(
        target,
        'Socket.IO request',
        false,
        folderId ?? null,
        false,
        false,
        true,
      );
      commitCollections((current) =>
        current.map((item) => (collectionKey(item) === key ? updated : item)),
      );
      setSelectedCollectionKey(key);
      setSelectedRequestId(request.id);
      commitExpanded((current) => {
        const next = new Set(current);
        next.add(key);
        if (folderId) next.add(folderId);
        return next;
      });
      markDirty(key, request.id);
      setResponse(null);
      setSendError(null);
      return request;
    },
    [
      commitCollections,
      commitExpanded,
      currentSelectedCollection,
      markDirty,
      setSelectedCollectionKey,
      setSelectedRequestId,
    ],
  );

  const newMqttRequest = useCallback(
    (folderId?: string | null) => {
      let target = currentSelectedCollection();
      let key: string;
      if (!target) {
        target = newCollectionModel('New collection');
        key = collectionKey(target);
        commitCollections((current) => [...current, target as CollectionModel]);
      } else {
        key = collectionKey(target);
      }
      const { collection: updated, request } = addRequestToCollection(
        target,
        'MQTT request',
        false,
        folderId ?? null,
        false,
        false,
        false,
        true,
      );
      commitCollections((current) =>
        current.map((item) => (collectionKey(item) === key ? updated : item)),
      );
      setSelectedCollectionKey(key);
      setSelectedRequestId(request.id);
      commitExpanded((current) => {
        const next = new Set(current);
        next.add(key);
        if (folderId) next.add(folderId);
        return next;
      });
      markDirty(key, request.id);
      setResponse(null);
      setSendError(null);
      return request;
    },
    [
      commitCollections,
      commitExpanded,
      currentSelectedCollection,
      markDirty,
      setSelectedCollectionKey,
      setSelectedRequestId,
    ],
  );

  const addCapturedRequest = useCallback(
    (draft: { method: string; url: string; headers: Header[]; bodyBase64: string }) => {
      let target = currentSelectedCollection();
      let key: string;
      if (!target) {
        target = newCollectionModel('Captured requests');
        key = collectionKey(target);
        commitCollections((current) => [...current, target as CollectionModel]);
      } else {
        key = collectionKey(target);
      }
      const { collection, request } = addRequestToCollection(
        target,
        `${draft.method.toUpperCase()} ${draft.url}`.trim(),
      );
      let mode: RequestModel['body']['mode'] = 'none';
      let text = '';
      let base64 = '';
      if (draft.bodyBase64) {
        try {
          const bytes = base64ToBytes(draft.bodyBase64);
          const decoded = bytesToUtf8(bytes);
          let binary = false;
          const sample = bytes.subarray(0, Math.min(bytes.length, 512));
          let control = 0;
          for (const byte of sample) {
            if (byte === 0) {
              binary = true;
              break;
            }
            if (byte < 7 || (byte > 13 && byte < 32)) control += 1;
          }
          if (!binary && sample.length > 0 && control / sample.length > 0.2) {
            binary = true;
          }
          const contentType =
            draft.headers
              .find((header) => header.name.toLowerCase() === 'content-type')
              ?.value.toLowerCase() ?? '';
          if (binary) {
            mode = 'base64';
            base64 = draft.bodyBase64;
          } else {
            text = decoded;
            mode = contentType.includes('json') ? 'json' : 'raw';
          }
        } catch {
          mode = 'base64';
          base64 = draft.bodyBase64;
        }
      }
      const [capturedUrl, capturedParams] = splitUrlQuery(draft.url);
      const nextRequest: RequestModel = {
        ...request,
        method: draft.method.toUpperCase(),
        url: capturedUrl,
        params: capturedParams,
        headers: draft.headers.map((header) => ({
          key: header.name,
          value: header.value,
          enabled: true,
        })),
        body: { ...request.body, mode, text, base64 },
      };
      const updatedCollection = updateRequest(collection, request.id, () => nextRequest);
      commitCollections((current) =>
        current.map((item) => (collectionKey(item) === key ? updatedCollection : item)),
      );
      setSelectedCollectionKey(key);
      setSelectedRequestId(request.id);
      commitExpanded((current) => new Set(current).add(key));
      markDirty(key, request.id);
      setBuilderTab(mode === 'none' ? 'params' : 'body');
      setResponse(null);
      setSendError(null);
      return request.id;
    },
    [
      commitCollections,
      commitExpanded,
      currentSelectedCollection,
      markDirty,
      setBuilderTab,
      setSelectedCollectionKey,
      setSelectedRequestId,
    ],
  );

  const newFolder = useCallback(
    (name = 'New folder', parentFolderId?: string | null) => {
      let target = currentSelectedCollection();
      let key: string;
      if (!target) {
        target = newCollectionModel('New collection');
        key = collectionKey(target);
        commitCollections((current) => [...current, target as CollectionModel]);
      } else {
        key = collectionKey(target);
      }
      const { collection: updated, folder } = addFolderToCollection(
        target,
        name,
        parentFolderId ?? null,
      );
      commitCollections((current) =>
        current.map((item) => (collectionKey(item) === key ? updated : item)),
      );
      setSelectedCollectionKey(key);
      commitExpanded((current) => {
        const next = new Set(current);
        next.add(key);
        next.add(folder.id);
        if (parentFolderId) next.add(parentFolderId);
        return next;
      });
      markDirty(key);
      return folder;
    },
    [commitCollections, commitExpanded, currentSelectedCollection, markDirty, setSelectedCollectionKey],
  );

  const persistCollectionIfPossible = useCallback(
    async (collection: CollectionModel) => {
      if (!connectedRef.current) return false;
      if (typeof window.htk.api.saveCollection !== 'function') return false;
      try {
        const updated = await persistCollectionInternal(collection);
        const key = collectionKey(updated);
        clearDirtyForCollection(key, updated);
        return true;
      } catch (err) {
        setErrorState(describe(err));
        return false;
      }
    },
    [clearDirtyForCollection, persistCollectionInternal],
  );

  const saveSelectedCollection = useCallback(async () => {
    const collection = currentSelectedCollection();
    if (!collection) return;
    setErrorState(null);
    try {
      if (!connectedRef.current) {
        setErrorState('Connect to the daemon to save collections.');
        return;
      }
      const updated = await persistCollectionInternal(collection);
      const nextKey = collectionKey(updated);
      clearDirtyForCollection(nextKey, updated);
      setNotice(`Saved ${updated.name}`);
    } catch (err) {
      setErrorState(describe(err));
    }
  }, [clearDirtyForCollection, currentSelectedCollection, persistCollectionInternal]);

  const setSelectedCollectionScriptsTrusted = useCallback(
    (trusted: boolean) => {
      const collection = currentSelectedCollection();
      if (!collection) return;
      const updated = withCollectionScriptsTrust(collection, trusted);
      const key = collectionKey(collection);
      commitCollections((current) =>
        current.map((item) => (collectionKey(item) === key ? updated : item)),
      );
      markDirty(key);
      if (updated.docId && connectedRef.current) {
        void persistCollectionIfPossible(updated);
      }
    },
    [commitCollections, currentSelectedCollection, markDirty, persistCollectionIfPossible],
  );

  const renameCollection = useCallback(
    async (key: string, name: string) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      const collection = collectionsRef.current.find((item) => collectionKey(item) === key);
      if (!collection) return;
      const updated = { ...collection, name: trimmed };
      commitCollections((current) =>
        current.map((item) => (collectionKey(item) === key ? updated : item)),
      );
      markDirty(key);
      if (updated.docId && connectedRef.current) {
        const persisted = await persistCollectionIfPossible(updated);
        if (!persisted) return;
      }
    },
    [commitCollections, markDirty, persistCollectionIfPossible],
  );

  const renameItem = useCallback(
    async (itemId: string, name: string) => {
      const trimmed = name.trim();
      const collection = currentSelectedCollection();
      if (!collection || !trimmed) return;
      const key = collectionKey(collection);
      let updatedCollection = collection;
      if (findItem(collection, itemId)?.kind === 'request') {
        updatedCollection = updateRequest(collection, itemId, (request) => ({
          ...request,
          name: trimmed,
        }));
      } else {
        updatedCollection = updateItemMeta(collection, itemId, (item) => ({
          ...item,
          name: trimmed,
        }));
      }
      commitCollections((current) =>
        current.map((item) => (collectionKey(item) === key ? updatedCollection : item)),
      );
      markDirty(key, findItem(collection, itemId)?.kind === 'request' ? itemId : undefined);
      if (updatedCollection.docId && connectedRef.current) {
        await persistCollectionIfPossible(updatedCollection);
      }
    },
    [commitCollections, currentSelectedCollection, markDirty, persistCollectionIfPossible],
  );

  const deleteItem = useCallback(
    async (itemId: string) => {
      const collection = currentSelectedCollection();
      if (!collection) return;
      const key = collectionKey(collection);
      const next = removeItemFromCollection(collection, itemId);
      commitCollections((current) =>
        current.map((item) => (collectionKey(item) === key ? next : item)),
      );
      if (selectedRequestIdRef.current === itemId) setSelectedRequestId(null);
      commitDirtyRequests((prev) => {
        if (!prev.has(itemId)) return prev;
        const set = new Set(prev);
        set.delete(itemId);
        return set;
      });
      markDirty(key);
      if (next.docId && connectedRef.current) {
        await persistCollectionIfPossible(next);
      }
    },
    [
      commitCollections,
      commitDirtyRequests,
      currentSelectedCollection,
      markDirty,
      persistCollectionIfPossible,
      setSelectedRequestId,
    ],
  );

  const deleteCollection = useCallback(
    async (key: string) => {
      const collection = collectionsRef.current.find((item) => collectionKey(item) === key);
      if (!collection) return;
      if (connectedRef.current && collection.docId) {
        try {
          if (typeof window.htk.api.deleteCollection === 'function') {
            await window.htk.api.deleteCollection(collection.docId);
          }
        } catch (err) {
          setErrorState(describe(err));
          return;
        }
      }
      const contextId = collectionContextId(collection);
      if (contextId) {
        try {
          await clearCollectionSessionStore(contextId);
        } catch {
          // Best effort cleanup.
        }
      }
      try {
        await deleteAuthSecrets(collection.raw);
      } catch {
        // Best effort cleanup.
      }
      const requestIds = new Set(flattenRequests(collection).map((request) => request.id));
      commitCollections((current) => current.filter((item) => collectionKey(item) !== key));
      savedCollectionKeysRef.current.delete(key);
      commitDirty((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      if (requestIds.size) {
        commitDirtyRequests((prev) => {
          const next = new Set(prev);
          for (const id of requestIds) next.delete(id);
          return next;
        });
      }
      if (selectedCollectionKeyRef.current === key) {
        setSelectedCollectionKey(null);
        setSelectedRequestId(null);
      }
      reconcileSelection(collectionsRef.current);
      setResponse(null);
      setSendError(null);
    },
    [
      commitCollections,
      commitDirty,
      commitDirtyRequests,
      reconcileSelection,
      setSelectedCollectionKey,
      setSelectedRequestId,
    ],
  );

  // -------------------------------------------------------------------------
  // Sending
  // -------------------------------------------------------------------------

  const persistOAuthMetadata = useCallback(
    (
      collectionKeyValue: string,
      requestId: string,
      requestOwnsAuth: boolean,
      token: OAuth2Token,
      options?: { storeAccessToken?: boolean; storageScopeId?: string },
    ) => {
      const nextRefreshToken = (current: string) =>
        token.refreshToken && token.refreshToken !== current
          ? token.refreshToken
          : current;
      const expiresAt = token.expiresAt ? token.expiresAt.toISOString() : null;
      commitCollections((current) =>
        current.map((collection) => {
          if (collectionKey(collection) !== collectionKeyValue) return collection;
          if (requestOwnsAuth) {
            return updateRequest(collection, requestId, (request) => ({
              ...request,
              auth: {
                ...request.auth,
                oauthRefreshToken: nextRefreshToken(request.auth.oauthRefreshToken),
                oauthLastRefreshAt: token.issuedAt.toISOString(),
                oauthAccessTokenExpiresAt: expiresAt,
              },
            }));
          }
          if (collection.auth.type !== 'oauth2') return collection;
          return {
            ...collection,
            auth: {
              ...collection.auth,
              oauthRefreshToken: nextRefreshToken(collection.auth.oauthRefreshToken),
              oauthLastRefreshAt: token.issuedAt.toISOString(),
              oauthAccessTokenExpiresAt: expiresAt,
            },
          };
        }),
      );
      if (
        options?.storeAccessToken &&
        options.storageScopeId &&
        typeof window !== 'undefined' &&
        window.htk?.secrets?.set
      ) {
        void window.htk.secrets
          .set(
            oauth2SecretAccount(options.storageScopeId),
            serializeOAuth2Token(token),
          )
          .catch(() => undefined);
      }
    },
    [commitCollections],
  );

  const loadStoredInteractiveToken = useCallback(
    async (auth: ApiAuthModel, storageScopeId: string) => {
      const provider = oauthProviderRef.current;
      if (!provider || provider.hasInteractiveToken(auth)) return;
      if (
        typeof window === 'undefined' ||
        !window.htk?.secrets?.get
      ) {
        return;
      }
      try {
        const raw = await window.htk.secrets.get(
          oauth2SecretAccount(storageScopeId),
        );
        const stored = parseStoredOAuth2Token(raw, auth);
        if (stored) provider.seedInteractiveToken(auth, stored);
      } catch {
        // Treat unavailable secrets as absent.
      }
    },
    [],
  );

  const persistInteractiveOAuthToken = useCallback(
    async (
      collection: CollectionModel,
      requestId: string | null,
      owner: 'request' | 'collection',
      token: OAuth2Token,
    ) => {
      const requestOwnsAuth = owner === 'request';
      const targetRequestId = requestOwnsAuth ? requestId ?? '' : '';
      if (requestOwnsAuth && !targetRequestId) {
        throw new OAuth2Exception('Select a request before authorizing OAuth 2.0.');
      }
      const storageScopeId = oauth2StorageScopeId(
        collection,
        targetRequestId,
        requestOwnsAuth,
      );
      if (
        typeof window !== 'undefined' &&
        window.htk?.secrets?.set
      ) {
        try {
          await window.htk.secrets.set(
            oauth2SecretAccount(storageScopeId),
            serializeOAuth2Token(token),
          );
        } catch {
          // The access token is still cached in memory for this session.
        }
      }
      const key = collectionKey(collection);
      const nextRefreshToken = (current: string) =>
        token.refreshToken && token.refreshToken !== current
          ? token.refreshToken
          : current;
      const expiresAt = token.expiresAt ? token.expiresAt.toISOString() : null;
      commitCollections((current) =>
        current.map((item) => {
          if (collectionKey(item) !== key) return item;
          if (requestOwnsAuth) {
            return updateRequest(item, targetRequestId, (request) => ({
              ...request,
              auth: {
                ...request.auth,
                token: '',
                oauthRefreshToken: nextRefreshToken(request.auth.oauthRefreshToken),
                oauthLastRefreshAt: token.issuedAt.toISOString(),
                oauthAccessTokenExpiresAt: expiresAt,
              },
            }));
          }
          if (item.auth.type !== 'oauth2') return item;
          return {
            ...item,
            auth: {
              ...item.auth,
              token: '',
              oauthRefreshToken: nextRefreshToken(item.auth.oauthRefreshToken),
              oauthLastRefreshAt: token.issuedAt.toISOString(),
              oauthAccessTokenExpiresAt: expiresAt,
            },
          };
        }),
      );
      rememberSecrets([token.accessToken, token.headerValue]);
      const updatedCollection = collectionsRef.current.find(
        (item) => collectionKey(item) === key,
      );
      if (updatedCollection) {
        markDirty(key, requestOwnsAuth ? targetRequestId : undefined);
        if (updatedCollection.docId) {
          await persistCollectionIfPossible(updatedCollection);
        }
      }
    },
    [
      commitCollections,
      markDirty,
      persistCollectionIfPossible,
      rememberSecrets,
    ],
  );

  const authorizeOAuth2 = useCallback(
    async (
      owner: 'request' | 'collection',
      auth: ApiAuthModel,
      options?: {
        flowId?: string;
        timeoutMs?: number;
        manualCallback?: (
          context: OAuth2ManualCallbackContext,
        ) =>
          | Promise<OAuth2ManualCallbackResult>
          | OAuth2ManualCallbackResult;
      },
    ): Promise<OAuth2Token> => {
      const collection = currentSelectedCollection();
      if (!collection) {
        throw new OAuth2Exception('Select a collection before authorizing OAuth 2.0.');
      }
      const requestId =
        owner === 'request' ? selectedRequestRef.current?.id ?? null : null;
      if (owner === 'request' && !requestId) {
        throw new OAuth2Exception('Select a request before authorizing OAuth 2.0.');
      }
      const result = await runOAuth2InteractiveFlow(auth, {
        flowId: options?.flowId,
        timeoutMs: options?.timeoutMs,
        manualCallback: options?.manualCallback,
        provider: oauthProviderRef.current ?? undefined,
      });
      await persistInteractiveOAuthToken(collection, requestId, owner, result.token);
      return result.token;
    },
    [currentSelectedCollection, persistInteractiveOAuthToken],
  );

  const refreshOAuth2 = useCallback(
    async (
      owner: 'request' | 'collection',
      auth: ApiAuthModel,
    ): Promise<OAuth2Token> => {
      const collection = currentSelectedCollection();
      if (!collection) {
        throw new OAuth2Exception('Select a collection before refreshing OAuth 2.0.');
      }
      const requestId =
        owner === 'request' ? selectedRequestRef.current?.id ?? null : null;
      if (owner === 'request' && !requestId) {
        throw new OAuth2Exception('Select a request before refreshing OAuth 2.0.');
      }
      const token = await oauthProviderRef.current!.refreshInteractiveToken(auth);
      await persistInteractiveOAuthToken(collection, requestId, owner, token);
      return token;
    },
    [currentSelectedCollection, persistInteractiveOAuthToken],
  );

  const cancelOAuth2 = useCallback(async (flowId: string) => {
    if (
      typeof window === 'undefined' ||
      !window.htk?.oauth?.cancelLoopback
    ) {
      return;
    }
    try {
      await window.htk.oauth.cancelLoopback(flowId);
    } catch {
      // Cancellation is best effort.
    }
  }, []);

  const sendCancellableDocument = useCallback(
    async (
      document: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<ApiSendResponse> => {
      throwIfAborted(signal);
      const requestId = newCancellationId('api');
      const notifyCancel = () => {
        try {
          if (typeof window.htk?.api?.cancelRequest === 'function') {
            void window.htk.api.cancelRequest(requestId).catch(() => undefined);
          }
        } catch {
          // Best-effort cancellation; the renderer still ignores the result.
        }
      };
      try {
        const response = await awaitAbortable(
          window.htk.api.sendRequest(JSON.stringify(document), requestId),
          signal,
          notifyCancel,
        );
        throwIfAborted(signal);
        return response;
      } catch (error) {
        if (signal?.aborted) throw new RequestCancelledError();
        throw error;
      }
    },
    [],
  );

  const sendIncrementalGraphqlDocument = useCallback(
    async (
      document: Record<string, unknown>,
      requestSettings: RequestModel['settings'],
      signal: AbortSignal | undefined,
      onPartial: (response: ApiSendResponse, state: GraphqlIncrementalUiState) => void,
    ): Promise<ApiSendResponse> => {
      throwIfAborted(signal);
      const bridge =
        typeof window !== 'undefined' ? window.htk?.httpStream : undefined;
      if (!bridge || typeof bridge.start !== 'function') {
        throw new Error(
          'Incremental GraphQL streaming is unavailable in this build (Electron httpStream bridge missing).',
        );
      }
      const url = String(document['url'] ?? '').trim();
      const method = String(document['method'] ?? 'POST').toUpperCase() || 'POST';
      const headers: Header[] = [];
      if (Array.isArray(document['headers'])) {
        for (const raw of document['headers']) {
          if (!raw || typeof raw !== 'object') continue;
          const map = raw as Record<string, unknown>;
          const name = String(map['name'] ?? '').trim();
          if (!name) continue;
          headers.push({ name, value: String(map['value'] ?? '') });
        }
      }
      const settings =
        document['settings'] &&
        typeof document['settings'] === 'object' &&
        !Array.isArray(document['settings'])
          ? (document['settings'] as Record<string, unknown>)
          : {};
      const rawTimeout = Number(settings['timeout_ms'] ?? requestSettings.timeoutMs);
      const timeoutMs =
        Number.isFinite(rawTimeout) && rawTimeout > 0
          ? rawTimeout
          : requestSettings.timeoutMs;
      const verifyTls =
        typeof settings['verify_tls'] === 'boolean'
          ? settings['verify_tls']
          : requestSettings.verifyTls;
      const bodyBase64 = documentStreamingBodyBase64(document);
      const startedAt = Date.now();
      const processor = new GraphqlIncrementalResponseProcessor();
      let responseStatus = 0;
      let responseHeaders: Header[] = [];
      let responseTrailers: Header[] = [];
      let finalUrl = url;
      let route: 'proxy' | 'direct' | undefined;
      let fallbackReason: string | undefined;
      let exchangeId: string | undefined;
      let receivedBytes = 0;
      let processorReady = false;
      let settled = false;
      let streamId = '';
      let requestedCancel = false;

      const pendingEvents: import('@shared/contract').StreamHttpEventRow[] = [];

      const snapshotResponse = (bodyBase64Text: string, error = ''): ApiSendResponse => ({
        status: responseStatus,
        headers: responseHeaders,
        bodyBase64: bodyBase64Text,
        trailers: responseTrailers,
        durationMs: Math.max(0, Date.now() - startedAt),
        finalUrl,
        redirectCount: 0,
        protocol: 'HTTP/1.1',
        error,
        redirectSetCookies: [],
      });

      const currentUi = (
        active: boolean,
        completed: boolean,
        cancelled: boolean,
        lastWarning?: string,
      ): GraphqlIncrementalUiState => ({
        active,
        completed,
        cancelled,
        hasNext: active ? processor.mergeState.hasNext : false,
        patchCount: processor.mergeState.patchCount,
        errorCount: processor.mergeState.errors.length,
        transport: processor.transport,
        labels: processor.mergeState.labels,
        malformedCount: processor.malformedEvents.length,
        receivedBytes,
        ...(route ? { route } : {}),
        ...(fallbackReason ? { fallbackReason } : {}),
        ...(exchangeId ? { exchangeId } : {}),
        ...(lastWarning ? { lastWarning } : {}),
      });

      const emitUpdates = (
        updates: ReturnType<GraphqlIncrementalResponseProcessor['finish']>,
      ) => {
        if (settled) return;
        if (!processorReady) return;
        for (const update of updates) {
          const bodyText = JSON.stringify(
            graphqlIncrementalEnvelope(update.state),
            null,
            2,
          );
          const warning =
            update.warnings.length > 0
              ? update.warnings[update.warnings.length - 1]
              : undefined;
          onPartial(
            snapshotResponse(utf8ToBase64(bodyText)),
            currentUi(true, false, false, warning),
          );
        }
      };

      const finalizeBodyText = (): string => {
        const state = processor.mergeState;
        const hasMerged =
          state.hasData ||
          state.errors.length > 0 ||
          state.extensions !== null ||
          state.patchCount > 0;
        return hasMerged
          ? JSON.stringify(graphqlIncrementalEnvelope(state), null, 2)
          : processor.rawResponseText;
      };

      let resolveTerminal!: (response: ApiSendResponse) => void;
      let rejectTerminal!: (error: unknown) => void;
      const terminal = new Promise<ApiSendResponse>((resolve, reject) => {
        resolveTerminal = resolve;
        rejectTerminal = reject;
      });

      const settleWithResponse = (
        response: ApiSendResponse,
        active: boolean,
        completed: boolean,
        cancelled: boolean,
        warning?: string,
      ) => {
        if (settled) return;
        settled = true;
        onPartial(response, currentUi(active, completed, cancelled, warning));
        resolveTerminal(response);
      };

      const processEvent = (
        event: import('@shared/contract').StreamHttpEventRow,
      ) => {
        if (settled) return;
        switch (event.kind) {
          case 'headers': {
            responseStatus = event.status ?? 0;
            responseHeaders = event.headers ?? [];
            finalUrl = url;
            route = event.route ?? route;
            fallbackReason = event.fallbackReason ?? fallbackReason;
            exchangeId = event.exchangeId ?? exchangeId;
            const contentType = headerValueFrom(responseHeaders, 'content-type');
            processor.setContentType(contentType);
            processorReady = true;
            onPartial(
              snapshotResponse(utf8ToBase64('')),
              currentUi(true, false, false),
            );
            break;
          }
          case 'data': {
            const bytes = base64ToBytes(event.dataBase64 ?? '');
            receivedBytes += bytes.length;
            if (!processorReady) break;
            emitUpdates(processor.pushBytes(bytes));
            break;
          }
          case 'trailers':
            responseTrailers = event.trailers ?? responseTrailers;
            break;
          case 'end': {
            if (processorReady) emitUpdates(processor.finish());
            const bodyText = finalizeBodyText();
            const malformed = processor.malformedEvents;
            const warning =
              malformed.length > 0
                ? malformed[malformed.length - 1].error
                : undefined;
            settleWithResponse(
              snapshotResponse(utf8ToBase64(bodyText)),
              false,
              true,
              false,
              warning,
            );
            break;
          }
          case 'error': {
            const message = event.error || 'Streaming HTTP request failed.';
            if (requestedCancel) {
              settled = true;
              onPartial(
                snapshotResponse('', message),
                currentUi(false, false, true, message),
              );
              rejectTerminal(new RequestCancelledError());
              break;
            }
            const bodyText = finalizeBodyText();
            settleWithResponse(
              snapshotResponse(utf8ToBase64(bodyText), message),
              false,
              false,
              false,
              message,
            );
            break;
          }
          case 'cancelled': {
            const message = event.error || 'Request cancelled.';
            settled = true;
            onPartial(
              snapshotResponse('', message),
              currentUi(false, false, true, message),
            );
            rejectTerminal(new RequestCancelledError());
            break;
          }
          default:
            break;
        }
      };

      const handler = (
        event: import('@shared/contract').StreamHttpEventRow,
      ) => {
        if (!streamId) {
          pendingEvents.push(event);
          if (pendingEvents.length > 500) pendingEvents.shift();
          return;
        }
        if (event.streamId !== streamId) return;
        processEvent(event);
      };
      const off = bridge.onEvent(handler);
      const onAbort = () => {
        requestedCancel = true;
        if (streamId) {
          void bridge.cancel(streamId).catch(() => undefined);
        }
        if (!settled) {
          settled = true;
          rejectTerminal(new RequestCancelledError());
        }
      };
      if (signal?.aborted) {
        off();
        throw new RequestCancelledError();
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        const started = await bridge.start({
          url,
          method,
          headers,
          bodyBase64,
          timeoutMs,
          verifyTls,
          label: 'GraphQL incremental request',
        });
        if (!started || started.error || !started.streamId) {
          throw new Error(started?.error || 'Could not start the streaming request.');
        }
        if (signal?.aborted) {
          requestedCancel = true;
          void bridge.cancel(started.streamId).catch(() => undefined);
          throw new RequestCancelledError();
        }
        streamId = started.streamId;
        route = started.route ?? route;
        fallbackReason = started.fallbackReason ?? fallbackReason;
        const queued = pendingEvents.splice(0);
        for (const event of queued) {
          if (event.streamId === streamId) processEvent(event);
        }
        return await terminal;
      } finally {
        signal?.removeEventListener('abort', onAbort);
        off();
      }
    },
    [],
  );

  const executeScriptHttpRequest = useCallback(
    async (
      request: ScriptSendRequest,
      signal?: AbortSignal,
    ): Promise<ScriptHttpResponseData> => {
      throwIfAborted(signal);
      const started = Date.now();
      const requestId = newCancellationId('http');
      const notifyCancel = () => {
        try {
          if (typeof window.htk?.http?.cancel === 'function') {
            void window.htk.http.cancel(requestId).catch(() => undefined);
          }
        } catch {
          // Best-effort cancellation.
        }
      };
      try {
        const response = await awaitAbortable(
          window.htk.http.request({
            url: request.url,
            method: request.method,
            headers: request.headers,
            bodyBase64: request.bodyBase64 ?? '',
            timeoutMs: request.timeoutMs ?? 30_000,
            requestId,
          }),
          signal,
          notifyCancel,
        );
        throwIfAborted(signal);
        if (response.error) {
          if (/^request cancell?ed\.?$/i.test(response.error)) {
            throw new RequestCancelledError();
          }
          throw new Error(response.error);
        }
        return {
          status: response.status,
          headers: response.headers,
          bodyBase64: response.bodyBase64,
          durationMs: Math.max(0, Date.now() - started),
        };
      } catch (error) {
        if (signal?.aborted || isCancellationError(error)) {
          throw new RequestCancelledError();
        }
        throw error;
      }
    },
    [],
  );

  const applyScriptVariableEffects = useCallback(
    async (
      collection: CollectionModel,
      result: ApiScriptRunResult,
      options?: { secrets?: Record<string, string>; persist?: boolean },
    ): Promise<{
      collection: CollectionModel;
      environment: ApiEnvironmentModel | null;
      globals: ApiGlobalsModel;
      secrets: Record<string, string>;
    }> => {
      const secrets = options?.secrets ?? {};
      // Another request this script ran may have changed the variables too.
      let nextCollection = withLiveVariables(collection, collectionsRef.current);
      if (result.variables.collection.length) {
        const nextVars = applyOpsToScriptRows(
          nextCollection.variables,
          result.variables.collection,
        );
        nextCollection = { ...collection, variables: nextVars };
        const key = collectionKey(collection);
        commitCollections((current) =>
          current.map((item) =>
            collectionKey(item) === key ? { ...item, variables: nextVars } : item,
          ),
        );
        markDirty(key);
      }

      let globals = globalsRef.current;
      if (result.variables.globals.length) {
        const nextVars = applyOpsToScriptRows(globals.variables, result.variables.globals);
        for (const op of result.variables.globals) {
          if (!op.key) continue;
          const variable = nextVars.find((item) => item.key.trim() === op.key);
          if (variable?.secret) {
            if (op.kind === 'set') secrets[op.key] = String(op.value ?? '');
            else delete secrets[op.key];
          }
        }
        globals = { variables: nextVars };
        setGlobals(globals);
        if (options?.persist !== false) {
          try {
            const saved = await saveGlobalsStore(globals);
            if (saved.ok) setGlobals(saved.saved);
            else {
              setEnvironmentsError(
                saved.warnings[saved.warnings.length - 1] ?? 'Could not save globals.',
              );
            }
            if (saved.warnings.length) setEnvironmentWarnings(saved.warnings);
          } catch (err) {
            setEnvironmentsError(describe(err));
          }
        }
      }

      let environment =
        environmentsRef.current.find(
          (item) => item.id === activeEnvironmentIdRef.current,
        ) ?? null;
      if (result.variables.environment.length && environment) {
        const nextVars = applyOpsToScriptRows(environment.variables, result.variables.environment);
        for (const op of result.variables.environment) {
          if (!op.key) continue;
          const variable = nextVars.find((item) => item.key.trim() === op.key);
          if (variable?.secret) {
            if (op.kind === 'set') secrets[op.key] = String(op.value ?? '');
            else delete secrets[op.key];
          }
        }
        environment = { ...environment, variables: nextVars };
        const updated = environment;
        setEnvironments((current) =>
          current.map((item) => (item.id === updated.id ? updated : item)),
        );
        if (options?.persist !== false) {
          try {
            const saved = await saveEnvironmentStore(updated);
            if (!saved.ok) {
              setEnvironmentsError(
                saved.warnings[saved.warnings.length - 1] ?? 'Could not save the environment.',
              );
            }
            if (saved.warnings.length) setEnvironmentWarnings(saved.warnings);
          } catch (err) {
            setEnvironmentsError(describe(err));
          }
        }
      }

      if (result.variables.runtime.length) {
        runtimeVariablesRef.current.apply(
          collectionKey(collection),
          result.variables.runtime,
        );
      }

      return { collection: nextCollection, environment, globals, secrets };
    },
    [commitCollections, markDirty, setEnvironments, setGlobals],
  );

  const runScriptPhase = useCallback(
    async (
      phase: 'pre-request' | 'post-response',
      collection: CollectionModel,
      request: RequestModel,
      options?: {
        response?: ApiSendResponse | null;
        requestDocument?: Record<string, unknown>;
        runVariables?: Record<string, string>;
        iteration?: number;
        iterationCount?: number;
        secrets?: Record<string, string>;
        persist?: boolean;
        scriptRunRequestChain?: ScriptRunRequestChain;
        signal?: AbortSignal;
      },
    ): Promise<{
      ran: boolean;
      collection: CollectionModel;
      request: RequestModel;
      environment: ApiEnvironmentModel | null;
      globals: ApiGlobalsModel;
      secrets: Record<string, string>;
      logs: ApiScriptLogEntry[];
      tests: ApiTestResult[];
      error: string | null;
      skipped: boolean;
      nextRequest: { set: boolean; value: string | null };
      visualizer: ApiScriptVisualizerState | null;
      nestedRuns: ApiScriptNestedRunSummary[];
    }> => {
      const signal = options?.signal;
      throwIfAborted(signal);
      const sources: ApiScriptSource[] = collectScriptSources(collection, request, phase);
      const environment =
        environmentsRef.current.find(
          (item) => item.id === activeEnvironmentIdRef.current,
        ) ?? null;
      const globals = globalsRef.current;
      const read = await readSecretsForScope({
        requestId: request.id,
        globals,
        environment,
        requestVariables: request.variables,
      });
      throwIfAborted(signal);
      const secrets = { ...read.values, ...(options?.secrets ?? {}) };
      if (sources.length === 0) {
        return {
          ran: false,
          collection,
          request,
          environment,
          globals,
          secrets,
          logs: [],
          tests: [],
          error: null,
          skipped: false,
          nextRequest: { set: false, value: null },
          visualizer: null,
          nestedRuns: [],
        };
      }
      if (collectionScriptsUntrusted(collection)) {
        const first = sources[0];
        return {
          ran: true,
          collection,
          request,
          environment,
          globals,
          secrets,
          logs: [
            {
              level: 'warn',
              phase,
              scope: first.scope,
              scopeName: first.name,
              requestId: request.id,
              requestName: request.name,
              depth: options?.scriptRunRequestChain?.depth ?? 0,
              message: collectionScriptGuardMessage(collection),
            },
          ],
          tests: [],
          error: null,
          skipped: false,
          nextRequest: { set: false, value: null },
          visualizer: null,
          nestedRuns: [],
        };
      }
      const scriptRequest =
        phase === 'post-response' && options?.requestDocument
          ? scriptRequestFromDocument(options.requestDocument, request)
          : request;
      const runChain = options?.scriptRunRequestChain ?? initialScriptRunRequestChain(request.id);
      const bundledModules = await resolveRequestlyScriptModules(
        sources.map((source) => source.source),
      );
      throwIfAborted(signal);
      const result = await runApiScriptsIsolated({
        phase,
        scripts: sources,
        request: scriptRequest,
        response: options?.response ?? null,
        depth: runChain.depth,
        ...(signal ? { signal } : {}),
        ...(bundledModules ? { bundledModules } : {}),
        variables: {
          environment: environment
            ? {
                id: environment.id,
                name: environment.name,
                values: scriptVariableRecord(environment.variables, secrets),
              }
            : null,
          collection: scriptVariableRecord(collection.variables, secrets),
          globals: scriptVariableRecord(globals.variables, secrets),
          request: scriptVariableRecord(request.variables, secrets),
          runtime: runtimeVariablesRef.current.get(collectionKey(collection)),
          iteration: options?.runVariables ?? {},
        },
        info: {
          requestId: request.id,
          requestName: request.name,
          iteration: options?.iteration ?? 1,
          iterationCount: options?.iterationCount ?? 1,
          location: scriptLocationNames(collection, request),
        },
        sendRequest: (requestSend) => executeScriptHttpRequest(requestSend, signal),
        runRequest: (id, variables) =>
          runScriptRequestRef.current(collection, id, variables, runChain, signal),
        timeoutMs: 15_000,
      }, signal ? { signal } : {});
      throwIfAborted(signal);
      const applied = await applyScriptVariableEffects(collection, result, {
        secrets,
        persist: options?.persist !== false,
      });
      throwIfAborted(signal);
      if (options?.runVariables && result.variables.iteration.length) {
        const nextIteration = applyScriptRuntimeOps(
          options.runVariables,
          result.variables.iteration,
        );
        for (const key of Object.keys(options.runVariables)) {
          delete options.runVariables[key];
        }
        Object.assign(options.runVariables, scriptRuntimeStringMap(nextIteration));
      }
      return {
        ran: true,
        collection: applied.collection,
        request: phase === 'pre-request' ? result.request : request,
        environment: applied.environment,
        globals: applied.globals,
        secrets: applied.secrets,
        logs: result.logs,
        tests: result.tests,
        error: result.error,
        skipped: result.skipped,
        nextRequest: result.nextRequest,
        visualizer: result.visualizer,
        nestedRuns: result.nestedRuns ?? [],
      };
    },
    [applyScriptVariableEffects, executeScriptHttpRequest],
  );

  const buildDocumentForRequest = useCallback(
    async (
      collectionInput: CollectionModel,
      requestInput: RequestModel,
      options?: {
        runVariables?: Record<string, string>;
        reportWarnings?: boolean;
        iteration?: number;
        iterationCount?: number;
        scriptRunRequestChain?: ScriptRunRequestChain;
        signal?: AbortSignal;
        skipScripts?: boolean;
      },
    ) => {
      const signal = options?.signal;
      throwIfAborted(signal);
      if (requestInput.body.mode === 'grpc') {
        throw new Error(
          'gRPC requests are sent from the gRPC request workspace, not the HTTP runner.',
        );
      }
      if (requestInput.body.mode === 'websocket') {
        throw new Error(
          'WebSocket requests connect and send from the WebSocket request workspace, not the HTTP runner.',
        );
      }
      if (requestInput.body.mode === 'socketio') {
        throw new Error(
          'Socket.IO requests connect and emit from the Socket.IO request workspace, not the HTTP runner.',
        );
      }
      if (requestInput.body.mode === 'mqtt') {
        throw new Error(
          'MQTT requests connect, subscribe and publish from the MQTT request workspace, not the HTTP runner.',
        );
      }
      const report = options?.reportWarnings ?? true;
      let collection = collectionInput;
      let request = requestInput;
      let scriptLogs: ApiScriptLogEntry[] = [];
      let scriptTests: ApiTestResult[] = [];
      let scriptError: string | null = null;
      let scriptVisualizer: ApiScriptVisualizerState | null = null;
      let scriptNestedRuns: ApiScriptNestedRunSummary[] = [];
      let nextRequest = { set: false, value: null as string | null };

      const pre = options?.skipScripts
        ? await (async () => {
            const environment =
              environmentsRef.current.find(
                (item) => item.id === activeEnvironmentIdRef.current,
              ) ?? null;
            const globals = globalsRef.current;
            const read = await readSecretsForScope({
              requestId: request.id,
              globals,
              environment,
              requestVariables: request.variables,
            });
            const secrets = { ...read.values };
            throwIfAborted(signal);
            return {
              ran: false,
              collection,
              request,
              environment,
              globals,
              secrets,
              logs: [] as ApiScriptLogEntry[],
              tests: [] as ApiTestResult[],
              error: null as string | null,
              skipped: false,
              nextRequest: { set: false, value: null as string | null },
              visualizer: null as ApiScriptVisualizerState | null,
              nestedRuns: [] as ApiScriptNestedRunSummary[],
            };
          })()
        : await runScriptPhase('pre-request', collection, request, {
            runVariables: options?.runVariables,
            iteration: options?.iteration,
            iterationCount: options?.iterationCount,
            persist: true,
            scriptRunRequestChain: options?.scriptRunRequestChain,
            signal,
          });
      throwIfAborted(signal);
      if (pre.ran) {
        scriptLogs = pre.logs;
        scriptTests = pre.tests;
        scriptVisualizer = pre.visualizer;
        scriptNestedRuns = pre.nestedRuns;
        nextRequest = pre.nextRequest;
        collection = pre.collection;
        request = pre.request;
        if (pre.error) {
          scriptError = `Pre-request script failed: ${pre.error}`;
          if (report) {
            setScriptLogs(pre.logs);
            setScriptNestedRuns(pre.nestedRuns);
            setScriptError(scriptError);
          }
          throw new Error(scriptError);
        }
        if (pre.skipped) {
          if (report) {
            setScriptLogs(pre.logs);
            setScriptNestedRuns(pre.nestedRuns);
            setScriptError(null);
            setScriptVisualizer(scriptVisualizer);
          }
          return {
            skipped: true,
            document: {} as Record<string, unknown>,
            warnings: [] as string[],
            sessionWarnings: [] as string[],
            scope: null,
            scriptLogs,
            scriptTests,
            scriptError,
            scriptVisualizer,
            scriptNestedRuns,
            nextRequest,
            collection,
            request,
          };
        }
      }

      const environment = pre.environment;
      const globals = pre.globals;
      const secrets = pre.secrets;
      const context = {
        environment: environmentKeyValues(environment),
        globals: globalsKeyValues(globals),
        runVariables: options?.runVariables ?? {},
        runtimeVariables: scriptRuntimeStringMap(
          runtimeVariablesRef.current.get(collectionKey(collection)),
        ),
        resolvedSecrets: secrets,
        secretNames: new Set(Object.keys(secrets)),
      };
      let built = buildSendDocumentWithContext(collection, request, context);
      const requestOwnsAuth = request.auth.type === 'oauth2';
      const oauthStorageScopeId = oauth2StorageScopeId(
        collection,
        request.id,
        requestOwnsAuth,
      );
      let sessionMessages: string[] = [];
      let oauthRequestError: string | null = null;

      if (built.auth.type === 'oauth2') {
        try {
          const interactiveGrant = isInteractiveOAuth2Grant(built.auth.oauthGrant);
          const usingManualToken = Boolean(built.auth.token.trim());
          if (interactiveGrant && !usingManualToken) {
            await loadStoredInteractiveToken(built.auth, oauthStorageScopeId);
          }
          const token = await oauthProviderRef.current!.obtainToken({
            type: built.auth.type,
            username: built.auth.username,
            password: built.auth.password,
            token: built.auth.token,
            oauthTokenUrl: built.auth.oauthTokenUrl,
            oauthClientId: built.auth.oauthClientId,
            oauthClientSecret: built.auth.oauthClientSecret,
            oauthScope: built.auth.oauthScope,
            oauthGrant: built.auth.oauthGrant,
            oauthRefreshToken: built.auth.oauthRefreshToken,
            oauthHeaderPrefix: built.auth.oauthHeaderPrefix,
            oauthTokenType: built.auth.oauthTokenType,
            oauthCustomTokenParams: built.auth.oauthCustomTokenParams,
            oauthCustomTokenHeaders: built.auth.oauthCustomTokenHeaders,
          });
          rememberSecrets([token.accessToken, token.headerValue]);
          persistOAuthMetadata(
            collectionKey(collection),
            request.id,
            requestOwnsAuth,
            token,
            {
              storeAccessToken: interactiveGrant && !usingManualToken,
              storageScopeId: oauthStorageScopeId,
            },
          );
          built = buildSendDocumentWithContext(collection, request, {
            ...context,
            oauthToken: token.headerValue,
          });
        } catch (err) {
          oauthRequestError = describe(err);
        }
      }
      if (oauthRequestError) throw new Error(oauthRequestError);

      let document = built.document;
      const sessionEnabled = built.auth.type === 'session';
      const collectionSessionAuth = collection.auth.type === 'session';
      if (sessionEnabled || collectionSessionAuth) {
        const contextId = collectionContextId(collection);
        const warnings: string[] = [];
        const session = contextId
          ? await loadCollectionSession(contextId, { warnings })
          : null;
        sessionMessages = [...warnings];
        if (session) rememberSecrets([session.token]);
        const allowJarCookies =
          sessionEnabled && session != null && session.kind === 'cookie';
        const rawSettings = document['settings'];
        if (rawSettings && typeof rawSettings === 'object') {
          document = {
            ...document,
            settings: { ...(rawSettings as Record<string, unknown>), send_cookies: allowJarCookies },
          };
        }
        if (sessionEnabled && session) {
          if (session.kind === 'body') {
            const token = normalizeApiBearerToken(session.token);
            if (!token) {
              sessionMessages.push(
                'The active collection session has no usable token and was not sent.',
              );
            } else {
              const rawUrl = document['url'];
              if (typeof rawUrl !== 'string' || !sessionAllowsUrl(session, rawUrl)) {
                sessionMessages.push(
                  typeof rawUrl !== 'string'
                    ? 'Session token was not sent because the request URL has no allowed HTTP(S) origin.'
                    : `Session token was not sent because ${rawUrl} is not in the session origin allow-list.`,
                );
              } else if (Array.isArray(document['headers'])) {
                const headers = document['headers'] as Record<string, unknown>[];
                const hasAuth = headers.some(
                  (header) =>
                    header &&
                    String(header['name']).trim().toLowerCase() === 'authorization',
                );
                if (!hasAuth) {
                  document = {
                    ...document,
                    headers: [...headers, { name: 'Authorization', value: `Bearer ${token}` }],
                  };
                }
              }
            }
          }
        }
      }

      if (COMPUTED_AUTH_TYPES.has(built.auth.type)) {
        let awsCredentials:
          | { accessKeyId: string; secretAccessKey: string; sessionToken?: string }
          | null = null;
        if (
          built.auth.type === 'awsSignature' &&
          !(built.auth.awsAccessKey && built.auth.awsSecretKey) &&
          typeof window.htk.aws?.credentials === 'function'
        ) {
          try {
            awsCredentials = await window.htk.aws.credentials(built.auth.awsProfile);
          } catch {
            awsCredentials = null;
          }
        }
        document = await applyAuthSigning(document, built.auth, {
          disabledAutoHeaders: request.disabledAutoHeaders,
          awsCredentials,
        });
      }

      if (request.settings.attachLocalCookieJar) {
        document = await attachLocalCookieJar(document);
      }
      throwIfAborted(signal);
      const warnings = [...built.scope.warnings];
      if (hasInvalidGraphqlVariables(request.body)) {
        warnings.push('GraphQL variables are not valid JSON; {} was sent.');
      }
      rememberSecrets(Object.values(secrets));
      if (report) {
        setVariableWarnings(warnings);
        setSessionWarnings(sessionMessages.map((message) => redactSecret(message)));
        setScriptLogs(scriptLogs);
        setScriptNestedRuns(scriptNestedRuns);
        setScriptError(scriptError);
        setScriptVisualizer(scriptVisualizer);
      }
      return {
        skipped: false,
        document,
        warnings,
        sessionWarnings: sessionMessages,
        scope: built.scope,
        scriptLogs,
        scriptTests,
        scriptError,
        scriptVisualizer,
        scriptNestedRuns,
        nextRequest,
        collection,
        request,
      };
    },
    [
      loadStoredInteractiveToken,
      persistOAuthMetadata,
      redactSecret,
      rememberSecrets,
      runScriptPhase,
    ],
  );

  const buildGraphqlSubscriptionDocument = useCallback(
    async (
      requestInput: RequestModel,
    ): Promise<{
      document: import('./api/graphql-subscription').ResolvedGraphqlSubscriptionDocument | null;
      error: string | null;
    }> => {
      const collection = currentSelectedCollection();
      if (!collection) {
        return { document: null, error: 'Select a collection before subscribing.' };
      }
      try {
        const built = await buildDocumentForRequest(collection, requestInput, {
          reportWarnings: false,
          skipScripts: true,
        });
        if (built.skipped) {
          return { document: null, error: 'The subscription request was skipped.' };
        }
        const document = built.document;
        const url = typeof document['url'] === 'string' ? document['url'] : '';
        const headers: Header[] = [];
        if (Array.isArray(document['headers'])) {
          for (const raw of document['headers']) {
            if (!raw || typeof raw !== 'object') continue;
            const map = raw as Record<string, unknown>;
            const name = String(map['name'] ?? '').trim();
            if (!name) continue;
            headers.push({ name, value: String(map['value'] ?? '') });
          }
        }
        let payload: Record<string, unknown> | null = null;
        const body = document['body'];
        if (body && typeof body === 'object' && !Array.isArray(body)) {
          const text = String((body as Record<string, unknown>)['text'] ?? '');
          if (text.trim()) {
            try {
              const decoded = JSON.parse(text);
              if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
                payload = decoded as Record<string, unknown>;
              }
            } catch {
              payload = null;
            }
          }
        }
        if (!url || !payload) {
          return { document: null, error: null };
        }
        return { document: { url, headers, payload }, error: null };
      } catch (err) {
        return { document: null, error: redactSecret(describe(err)) };
      }
    },
    [buildDocumentForRequest, currentSelectedCollection, redactSecret],
  );

  const resolveGrpcRequestContext = useCallback(
    async (
      collectionInput: CollectionModel,
      requestInput: RequestModel,
      options?: { url?: string; metadataText?: string },
    ) => {
      const environment =
        environmentsRef.current.find(
          (item) => item.id === activeEnvironmentIdRef.current,
        ) ?? null;
      const globals = globalsRef.current;
      const read = await readSecretsForScope({
        requestId: requestInput.id,
        globals,
        environment,
        requestVariables: requestInput.variables,
      });
      const secrets = read.values;
      const warnings: string[] = [];
      const sessionEnabled =
        requestInput.auth.type === 'session' ||
        collectionInput.auth.type === 'session';
      let session: { kind: string; token: string; allowedOrigins: string[] } | null =
        null;
      if (sessionEnabled) {
        const contextId = collectionContextId(collectionInput);
        if (contextId) {
          const sessionWarnings: string[] = [];
          const loaded = await loadCollectionSession(contextId, {
            warnings: sessionWarnings,
          });
          warnings.push(...sessionWarnings);
          if (loaded) {
            rememberSecrets([loaded.token]);
            session = {
              kind: loaded.kind,
              token: loaded.token,
              allowedOrigins: loaded.allowedOrigins,
            };
          }
        }
      }
      const resolved = await resolveGrpcRequest({
        collection: collectionInput,
        request: requestInput,
        url: options?.url,
        metadataText: options?.metadataText,
        environment: environmentKeyValues(environment),
        globals: globalsKeyValues(globals),
        resolvedSecrets: secrets,
        secretNames: read.names,
        runtimeVariables: scriptRuntimeStringMap(
          runtimeVariablesRef.current.get(collectionKey(collectionInput)),
        ),
        session,
        oauthTokenResolver: async (auth: ApiAuthModel) => {
          const requestOwnsAuth = requestInput.auth.type === 'oauth2';
          const oauthStorageScopeIdValue = oauth2StorageScopeId(
            collectionInput,
            requestInput.id,
            requestOwnsAuth,
          );
          const interactiveGrant = isInteractiveOAuth2Grant(auth.oauthGrant);
          if (interactiveGrant) {
            await loadStoredInteractiveToken(auth, oauthStorageScopeIdValue);
          }
          const token = await oauthProviderRef.current!.obtainToken({
            type: auth.type,
            username: auth.username,
            password: auth.password,
            token: auth.token,
            oauthTokenUrl: auth.oauthTokenUrl,
            oauthClientId: auth.oauthClientId,
            oauthClientSecret: auth.oauthClientSecret,
            oauthScope: auth.oauthScope,
            oauthGrant: auth.oauthGrant,
            oauthRefreshToken: auth.oauthRefreshToken,
            oauthHeaderPrefix: auth.oauthHeaderPrefix,
            oauthTokenType: auth.oauthTokenType,
            oauthCustomTokenParams: auth.oauthCustomTokenParams,
            oauthCustomTokenHeaders: auth.oauthCustomTokenHeaders,
          });
          rememberSecrets([token.accessToken, token.headerValue]);
          persistOAuthMetadata(
            collectionKey(collectionInput),
            requestInput.id,
            requestOwnsAuth,
            token,
            {
              storeAccessToken: interactiveGrant,
              storageScopeId: oauthStorageScopeIdValue,
            },
          );
          return token.headerValue;
        },
        loadAwsCredentials: async (auth: ApiAuthModel) => {
          if (typeof window === 'undefined' || typeof window.htk?.aws?.credentials !== 'function') {
            return null;
          }
          return window.htk.aws.credentials(auth.awsProfile);
        },
      });
      rememberSecrets(Object.values(secrets));
      return {
        ...resolved,
        warnings: [...warnings, ...resolved.warnings],
      };
    },
    [loadStoredInteractiveToken, persistOAuthMetadata, rememberSecrets],
  );

  const runScriptRequest = useCallback(
    async (
      collection: CollectionModel,
      requestId: string,
      variables: Record<string, unknown> | undefined,
      chain: ScriptRunRequestChain,
      signal?: AbortSignal,
    ): Promise<ScriptHttpResponseData> =>
      executeScriptSavedRequest(collection, requestId, variables, chain, {
        signal,
        build: (sourceCollection, target, nextChain, runVariables) =>
          buildDocumentForRequest(sourceCollection, target, {
            runVariables,
            reportWarnings: false,
            iteration: 1,
            iterationCount: 1,
            scriptRunRequestChain: nextChain,
            signal,
          }),
        send: (document) => sendCancellableDocument(document, signal),
        runPost: ({ collection: postCollection, request: postRequest, response, document, runVariables, chain: postChain }) =>
          runScriptPhase('post-response', postCollection, postRequest, {
            response,
            requestDocument: document,
            runVariables,
            iteration: 1,
            iterationCount: 1,
            persist: true,
            scriptRunRequestChain: postChain,
            signal,
          }),
      }),
    [buildDocumentForRequest, runScriptPhase, sendCancellableDocument],
  );
  runScriptRequestRef.current = runScriptRequest;

  const send = useCallback(async () => {
    const collection = currentSelectedCollection();
    const request =
      findRequest(collection, selectedRequestIdRef.current) ?? selectedRequestRef.current;
    if (!collection || !request || sendingRef.current) return;
    setResultRequestId(request.id);
    setSendCancelled(false);
    setSendError(null);
    setResponse(null);
    setGraphqlIncremental(null);
    setTestResults([]);
    setExtractionResults([]);
    setVariableWarnings([]);
    setSessionWarnings([]);
    setScriptLogs([]);
    setScriptNestedRuns([]);
    setScriptError(null);
    setScriptVisualizer(null);
    if (!connectedRef.current) {
      setSendError('Connect to the daemon to send requests.');
      return;
    }
    const validationError = validateRequestForSend(request);
    if (validationError) {
      setSendError(validationError);
      return;
    }
    const cancellation = sendCancellationRef.current!;
    const controller = cancellation.begin();
    const signal = controller.signal;
    sendingRef.current = true;
    setSending(true);
    setCancelling(false);
    setNotice(null);
    try {
      const built = await buildDocumentForRequest(collection, request, { signal });
      throwIfAborted(signal);
      if (built.skipped) {
        if (built.scriptTests.length) setTestResults(built.scriptTests);
        setNotice('Request skipped by a pre-request script.');
        return;
      }
      let document = built.document;
      const plugins = await loadRequestPlugins(request);
      throwIfAborted(signal);
      document = await applyRequestPlugins(document, plugins.request);
      throwIfAborted(signal);
      const incrementalGraphql =
        built.request.body.mode === 'graphql' &&
        built.request.body.graphqlIncremental;
      let result = incrementalGraphql
        ? await sendIncrementalGraphqlDocument(
            document,
            built.request.settings,
            signal,
            (partialResponse, incrementalState) => {
              setResponse(partialResponse);
              setGraphqlIncremental(incrementalState);
            },
          )
        : await sendCancellableDocument(document, signal);
      result = await applyResponsePlugins(result, plugins.response);
      throwIfAborted(signal);
      const postScripts = await runScriptPhase(
        'post-response',
        built.collection,
        built.request,
        {
          response: result,
          requestDocument: document,
          persist: true,
          signal,
        },
      );
      const postLogs = postScripts.ran ? postScripts.logs : [];
      const postTests = postScripts.ran ? postScripts.tests : [];
      const postNestedRuns = postScripts.ran ? postScripts.nestedRuns : [];
      if (signal.aborted || postScripts.error === 'Script was cancelled.') {
        if (postScripts.ran) {
          setScriptLogs([...built.scriptLogs, ...postLogs]);
          setScriptNestedRuns([...built.scriptNestedRuns, ...postNestedRuns]);
        }
        throw new RequestCancelledError();
      }
      const postError =
        postScripts.ran && postScripts.error
          ? `Post-response script failed: ${postScripts.error}`
          : null;
      if (postScripts.ran) {
        setScriptLogs([...built.scriptLogs, ...postLogs]);
        setScriptNestedRuns([...built.scriptNestedRuns, ...postNestedRuns]);
        setScriptError(postError);
        setScriptVisualizer(postScripts.visualizer ?? built.scriptVisualizer);
      } else {
        setScriptNestedRuns(built.scriptNestedRuns);
        setScriptVisualizer(built.scriptVisualizer);
      }
      throwIfAborted(signal);
      setResponse(result);
      const contentType = headerValueFrom(result.headers, 'content-type');
      const bodyBytes = base64ToBytes(result.bodyBase64);
      const headers = result.headers.map((header) => ({ key: header.name, value: header.value }));
      const assertionResults = evaluateApiAssertions(request.tests, {
        status: result.status,
        durationMs: result.durationMs,
        headers,
        body: bodyBytes,
        contentType,
      });
      setTestResults([...assertionResults, ...built.scriptTests, ...postTests]);
      setExtractionResults(
        evaluateApiExtractions(request.extract, {
          status: result.status,
          headers,
          body: bodyBytes,
          contentType,
        }),
      );
      void refreshCollectionSession();
      void loadHistory();
    } catch (err) {
      if (signal.aborted || isCancellationError(err)) {
        setSendCancelled(true);
        setSendError(null);
        setNotice('Request cancelled.');
        setGraphqlIncremental((current) =>
          current
            ? { ...current, active: false, cancelled: true }
            : null,
        );
      } else {
        setSendError(redactSecret(describe(err)));
        setGraphqlIncremental((current) =>
          current ? { ...current, active: false } : null,
        );
      }
    } finally {
      cancellation.end(controller);
      sendingRef.current = false;
      setSending(false);
      setCancelling(false);
    }
  }, [
    buildDocumentForRequest,
    currentSelectedCollection,
    loadHistory,
    redactSecret,
    refreshCollectionSession,
    runScriptPhase,
    sendCancellableDocument,
    sendIncrementalGraphqlDocument,
  ]);

  const cancelSend = useCallback(() => {
    const cancellation = sendCancellationRef.current;
    if (!cancellation?.activeSignal) return;
    setCancelling(true);
    cancellation.cancel();
  }, []);

  // -------------------------------------------------------------------------
  // History
  // -------------------------------------------------------------------------

  const clearHistory = useCallback(async () => {
    if (!connectedRef.current) {
      setHistoryError('Connect to the daemon to clear history.');
      return;
    }
    try {
      if (typeof window.htk.api.clearHistory === 'function') {
        await window.htk.api.clearHistory();
      }
      historyRef.current = [];
      setHistory([]);
      setHistoryTotal(0);
      setHistoryError(null);
    } catch (err) {
      setHistoryError(describe(err));
    }
  }, []);

  const reopenHistory = useCallback(
    (entry: ApiHistoryEntry): boolean => {
      const { request, warnings } = requestFromHistoryDocument(entry.requestDocument);
      if (!request) {
        setHistoryError('This history entry has an unreadable request document.');
        return false;
      }
      let collection = currentSelectedCollection();
      if (!collection) {
        collection = collectionsRef.current[0];
        if (!collection) {
          collection = newCollectionModel('History');
          commitCollections((current) => [...current, collection as CollectionModel]);
        }
        setSelectedCollectionKey(collectionKey(collection));
      }
      const key = collectionKey(collection);
      let entryLabel = '';
      try {
        entryLabel = new URL(entry.url).pathname || entry.url;
      } catch {
        entryLabel = entry.url;
      }
      request.name = entryLabel.trim() || 'History request';
      const updated = addItemToCollection(collection, request);
      commitCollections((current) =>
        current.map((item) => (collectionKey(item) === key ? updated : item)),
      );
      setSelectedCollectionKey(key);
      setSelectedRequestId(request.id);
      commitExpanded((current) => new Set(current).add(key));
      markDirty(key, request.id);
      if (warnings.length) setImportWarnings(warnings);
      return true;
    },
    [
      commitCollections,
      commitExpanded,
      markDirty,
      currentSelectedCollection,
      setSelectedCollectionKey,
      setSelectedRequestId,
    ],
  );

  // -------------------------------------------------------------------------
  // Imports / exports
  // -------------------------------------------------------------------------

  const addImportedCollections = useCallback(
    async (
      incoming: CollectionModel[],
      warnings: string[],
      options?: { trustScripts?: boolean },
    ): Promise<string[]> => {
      if (incoming.length === 0) return warnings;
      const trustScripts = options?.trustScripts === true;
      const existingKeys = new Set(collectionsRef.current.map(collectionKey));
      const normalized = incoming.map((collection) => {
        let rawId = String(collection.raw.id ?? '') || newId('col');
        while (existingKeys.has(rawId)) rawId = newId('col');
        existingKeys.add(rawId);
        const next = {
          ...collection,
          docId: '',
          raw: { ...withoutAuthSecretsRef(collection.raw), id: rawId },
        };
        // Imported collections with scripts stay disabled unless the import
        // explicitly consented to enabling them.
        return applyImportedCollectionScriptTrust(next, trustScripts);
      });
      const scriptGuardWarnings = normalized
        .filter((collection) => collectionScriptsUntrusted(collection))
        .map(
          (collection) =>
            `Imported scripts in "${collection.name}" are disabled until you review them and choose "Enable scripts" in the Scripts tab.`,
        );
      const firstKey = collectionKey(normalized[0]);
      commitCollections((current) => [...current, ...normalized]);
      setSelectedCollectionKey(firstKey);
      setSelectedRequestId(null);
      commitExpanded((current) => new Set(current).add(firstKey));
      markDirty(firstKey);
      let allWarnings = [...warnings, ...scriptGuardWarnings];
      setImportWarnings(allWarnings);
      if (connectedRef.current && typeof window.htk.api.saveCollection === 'function') {
        for (const collection of normalized) {
          try {
            const updated = await persistCollectionInternal(collection);
            const key = collectionKey(updated);
            clearDirtyForCollection(key, updated);
          } catch (err) {
            allWarnings = [
              ...allWarnings,
              `Could not save "${collection.name}": ${describe(err)}.`,
            ];
          }
        }
      } else {
        allWarnings = [
          ...allWarnings,
          'Offline: the imported collection is local until the daemon reconnects.',
        ];
      }
      setImportWarnings(allWarnings);
      return allWarnings;
    },
    [
      clearDirtyForCollection,
      commitCollections,
      commitExpanded,
      markDirty,
      persistCollectionInternal,
      setSelectedCollectionKey,
      setSelectedRequestId,
    ],
  );

  const saveImportedEnvironments = useCallback(
    async (
      incoming: ApiEnvironmentModel[],
      initialWarnings: string[] = [],
    ): Promise<string[]> => {
      if (incoming.length === 0) return initialWarnings;
      const warnings = [...initialWarnings];
      const existingIds = new Set(environmentsRef.current.map((item) => item.id));
      for (const environment of incoming) existingIds.add(environment.id);
      let activeCandidate: string | null = null;
      for (const incomingEnvironment of incoming) {
        let candidate = incomingEnvironment;
        if (environmentsRef.current.some((item) => item.id === candidate.id)) {
          let replacement = newEnvironment(candidate.name);
          while (existingIds.has(replacement.id)) {
            replacement = newEnvironment(candidate.name);
          }
          candidate = { ...candidate, id: replacement.id };
        }
        existingIds.add(candidate.id);
        rememberSecrets(
          candidate.variables
            .filter((variable) => variable.secret && variable.value)
            .map((variable) => variable.value),
        );
        let stored = candidate;
        try {
          const saved = await saveEnvironmentStore(candidate);
          warnings.push(...saved.warnings);
          if (saved.ok) {
            stored = {
              ...candidate,
              variables: candidate.variables.map((variable) => ({
                ...variable,
                value: variable.secret ? '' : variable.value,
              })),
            };
            if (!activeCandidate) activeCandidate = candidate.id;
          }
        } catch (error) {
          warnings.push(
            `Could not save Requestly environment "${candidate.name}": ${describe(error)}.`,
          );
        }
        setEnvironments((prev) => {
          const index = prev.findIndex((item) => item.id === stored.id);
          if (index < 0) return [...prev, stored];
          const next = [...prev];
          next[index] = stored;
          return next;
        });
      }
      if (!activeEnvironmentIdRef.current && activeCandidate) {
        setActiveEnvironmentId(activeCandidate);
        void saveActiveEnvironmentId(activeCandidate);
      }
      return warnings;
    },
    [
      rememberSecrets,
      setActiveEnvironmentId,
      setEnvironments,
    ],
  );

  const saveImportedOpenApi = useCallback(
    async (
      result: OpenApiImportResult,
      options?: { trustScripts?: boolean },
    ): Promise<string[]> => {
      const collection = result.collection;
      const imported = result.variables.filter((variable) => variable.key.trim());
      if (imported.length) {
        const importedKeys = new Set(imported.map((variable) => variable.key.trim()));
        collection.variables = collection.variables.filter(
          (variable) => !importedKeys.has(variable.key.trim()),
        );
      }
      let warnings = await addImportedCollections(
        [collection],
        result.warnings,
        options,
      );
      if (imported.length) {
        const baseName = collection.name.trim() || 'OpenAPI environment';
        let environment = environmentsRef.current.find(
          (candidate) => candidate.name.toLowerCase() === baseName.toLowerCase(),
        );
        if (!environment) {
          environment = newEnvironment(baseName);
        }
        for (const variable of imported) {
          const key = variable.key.trim();
          if (environment.variables.some((row) => row.key.trim() === key)) continue;
          environment.variables.push({ ...variable, id: variable.id || newApiVariable().id });
        }
        environment = { ...environment, variables: [...environment.variables] };
        setActiveEnvironmentId(environment.id);
        void saveActiveEnvironmentId(environment.id);
        const saved = await saveEnvironmentStore(environment);
        if (saved.ok) {
          const nextEnv = {
            ...environment,
            variables: environment.variables.map((variable) => ({
              ...variable,
              value: variable.secret ? '' : variable.value,
            })),
          };
          setEnvironments((prev) => {
            const index = prev.findIndex((item) => item.id === environment!.id);
            if (index < 0) return [...prev, nextEnv];
            const next = [...prev];
            next[index] = nextEnv;
            return next;
          });
        } else {
          setEnvironments((prev) => {
            const index = prev.findIndex((item) => item.id === environment!.id);
            if (index >= 0) return prev;
            return [...prev, environment!];
          });
        }
        warnings = [...warnings, ...saved.warnings];
        const defaults = new Map(imported.map((variable) => [variable.key.trim(), variable.value]));
        const globalsNext = globalsRef.current;
        const keptGlobals = globalsNext.variables.filter((row) => {
          const key = row.key.trim();
          if (!defaults.has(key)) return true;
          return row.value !== defaults.get(key);
        });
        if (keptGlobals.length !== globalsNext.variables.length) {
          const savedGlobals = await saveGlobalsStore({ variables: keptGlobals });
          if (savedGlobals.ok) setGlobals(savedGlobals.saved);
        }
        setImportWarnings(warnings);
      }
      return warnings;
    },
    [
      addImportedCollections,
      setActiveEnvironmentId,
      setEnvironments,
      setGlobals,
    ],
  );

  const importByFormat = useCallback(
    async (
      format: ApiImportFormat,
      content: string,
      name?: string,
      options?: { trustScripts?: boolean },
    ): Promise<string[]> => {
      const override = name?.trim() || undefined;
      const trustScripts = options?.trustScripts === true;
      switch (format) {
        case 'postman': {
          const result = importPostmanCollection(content, {
            fallbackName: override || 'Imported collection',
            trustScripts,
          });
          if (override) result.collection.name = override;
          return addImportedCollections([result.collection], result.warnings, options);
        }
        case 'openapi': {
          const result = importOpenApi(content, { name: override });
          return saveImportedOpenApi(result, options);
        }
        case 'httpFile': {
          const result = parseHttpFile(content, {
            fallbackName: override || undefined,
          });
          if (override) result.collection.name = override;
          return addImportedCollections([result.collection], result.warnings, options);
        }
        case 'insomnia': {
          const result = importInsomniaExport(content, { fallbackName: override });
          if (override) result.collection.name = override;
          return addImportedCollections([result.collection], result.warnings, options);
        }
        case 'curl': {
          const result = importCurlCommands(content, { fallbackName: override });
          if (override) result.collection.name = override;
          return addImportedCollections([result.collection], result.warnings, options);
        }
        case 'grpcurl': {
          const result = importGrpcurlCommands(content, { fallbackName: override });
          if (override) result.collection.name = override;
          return addImportedCollections([result.collection], result.warnings, options);
        }
        case 'soap': {
          const result = importSoapDocument(content, { fallbackName: override });
          if (override) result.collection.name = override;
          return addImportedCollections([result.collection], result.warnings, options);
        }
        case 'har': {
          const result = importHarCollection(content, { fallbackName: override });
          if (override) result.collection.name = override;
          return addImportedCollections([result.collection], result.warnings, options);
        }
        case 'bruno': {
          const result = importBrunoRequest(content, {
            fallbackName: override,
            trustScripts,
          });
          if (override) result.collection.name = override;
          return addImportedCollections([result.collection], result.warnings, options);
        }
        case 'requestly': {
          let packageResolution: Awaited<ReturnType<typeof resolveRequestlyDocumentPackages>> = null;
          const resolutionWarnings: string[] = [];
          try {
            packageResolution = await resolveRequestlyDocumentPackages(content);
          } catch (error) {
            resolutionWarnings.push(
              `Requestly npm package resolution failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          const result = importRequestly(content, {
            fallbackName: override || undefined,
            trustScripts,
            ...(packageResolution ? { packageResolution } : {}),
          });
          const warnings = [...result.warnings, ...resolutionWarnings];
          if (override && result.collections.length) {
            result.collections[0].name = override;
            if (result.collections.length > 1) {
              warnings.push(
                `Collection name "${override}" was applied only to the first of ${result.collections.length} imported collections.`,
              );
            }
          }
          let allWarnings = await addImportedCollections(
            result.collections,
            warnings,
            options,
          );
          if (result.environments.length) {
            allWarnings = await saveImportedEnvironments(
              result.environments,
              allWarnings,
            );
            setImportWarnings(allWarnings);
          }
          return allWarnings;
        }
      }
    },
    [addImportedCollections, saveImportedEnvironments, saveImportedOpenApi],
  );

  const importAuto = useCallback(
    async (
      content: string,
      name?: string,
      options?: { trustScripts?: boolean },
    ): Promise<string[]> => {
      const detected = detectApiImportFormat(content);
      if (!detected) {
        throw new Error(
          'Could not detect the import format. Choose Postman, OpenAPI 3, .http, Insomnia, cURL, gRPCurl, SoapUI/WSDL, HAR, Bruno or Requestly in the Format list.',
        );
      }
      return importByFormat(detected, content, name, options);
    },
    [importByFormat],
  );

  const exportPostman = useCallback(
    async (collection?: CollectionModel | null): Promise<string | null> => {
      const target = collection ?? selectedCollectionRef.current;
      if (!target) throw new Error('Select a collection to export.');
      const warnings: string[] = [];
      const document = encodePostmanCollection(target, warnings);
      setLastExportWarnings(warnings);
      const safe = target.name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^[-.]+|[-.]+$/g, '') || 'collection';
      const path = await window.htk.dialogs.saveText(
        `htk-${safe}.postman.json`,
        document,
      );
      if (path) setExportStatus(`Exported to ${path}`);
      return path;
    },
    [],
  );

  const exportRequestly = useCallback(
    async (collection?: CollectionModel | null): Promise<string | null> => {
      const target = collection ?? selectedCollectionRef.current;
      if (!target) throw new Error('Select a collection to export.');
      const warnings: string[] = [];
      const document = encodeRequestlyCollection(target, warnings);
      setLastExportWarnings(warnings);
      const safe = target.name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^[-.]+|[-.]+$/g, '') || 'collection';
      const path = await window.htk.dialogs.saveText(
        `htk-${safe}.requestly.json`,
        document,
      );
      if (path) setExportStatus(`Exported to ${path}`);
      return path;
    },
    [],
  );

  const exportGrpcurl = useCallback(
    async (collection?: CollectionModel | null): Promise<string | null> => {
      const target = collection ?? selectedCollectionRef.current;
      if (!target) throw new Error('Select a collection to export.');
      const warnings: string[] = [];
      const lines: string[] = ['#!/bin/sh', ''];
      let requestCount = 0;
      for (const request of flattenRequests(target)) {
        if (request.body.mode !== 'grpc') {
          warnings.push(
            `Skipped non-gRPC request "${request.name}" in gRPCurl export.`,
          );
          continue;
        }
        const previews = apiPreviewVariables({
          request,
          collection: target,
          environment: activeEnvironment,
          globals: globalsState,
        });
        const resolve = (value: string) => resolvePreviewText(value, previews);
        const headers: Record<string, string> = {};
        for (const header of request.headers) {
          if (!header.enabled || !header.key.trim()) continue;
          headers[resolve(header.key)] = resolve(header.value);
        }
        const command = buildGrpcurlCommand({
          url: resolve(request.url),
          tls: request.body.grpcTls,
          verifyTls: request.settings.verifyTls,
          timeoutMs: request.settings.timeoutMs,
          messageJson: resolve(request.body.text),
          metadataText: resolve(request.body.grpcMetadata),
          headers,
          schemaName: resolve(request.body.grpcSchemaName),
        });
        lines.push(`# ${request.name}`, command, '');
        if (command.includes('{{')) {
          warnings.push(
            `gRPCurl request "${request.name}" still contains unresolved {{variables}}.`,
          );
        }
        if (command.includes(API_SECRET_MASK)) {
          warnings.push(
            `Secret values in gRPCurl request "${request.name}" were masked in the exported script.`,
          );
        }
        requestCount++;
      }
      if (requestCount === 0) {
        throw new Error(
          'No gRPC requests were found in the selected collection for gRPCurl export.',
        );
      }
      setLastExportWarnings(warnings);
      const safe =
        target.name
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9._-]+/g, '-')
          .replace(/-{2,}/g, '-')
          .replace(/^[-.]+|[-.]+$/g, '') || 'collection';
      const path = await window.htk.dialogs.saveText(
        `htk-${safe}.grpcurl.sh`,
        lines.join('\n'),
      );
      if (path) setExportStatus(`Exported to ${path}`);
      return path;
    },
    [activeEnvironment, globalsState],
  );

  // -------------------------------------------------------------------------
  // Team bundle
  // -------------------------------------------------------------------------

  const exportTeamBundle = useCallback(
    async (passphrase: string, collectionId?: string | null): Promise<string | null> => {
      let selected = collectionsRef.current;
      if (collectionId) {
        selected = selected.filter(
          (collection) =>
            collection.docId === collectionId ||
            collectionKey(collection) === collectionId ||
            collection.name === collectionId,
        );
      }
      if (!selected.length) {
        throw new TeamBundleException(
          'There are no collections to export from this workspace.',
        );
      }
      let appVersion = APP_VERSION;
      try {
        if (typeof window.htk.app?.info === 'function') {
          appVersion = (await window.htk.app.info()).version || appVersion;
        }
      } catch {
        // Keep default.
      }
      const envelope = await createTeamBundleEnvelope({
        collections: selected,
        appVersion,
        passphrase,
      });
      const path = await window.htk.dialogs.saveText(
        teamBundleFileName(new Date()),
        envelope,
      );
      return path;
    },
    [],
  );

  const uploadTeamBundle = useCallback(
    async (passphrase: string, collectionId?: string | null): Promise<TeamShareUpload> => {
      const { settings, token } = await loadTeamShareSettings();
      if (!settings.enabled || !settings.relayUrl.trim()) {
        throw new TeamBundleException(
          'Relay sharing is off. Configure a relay URL before uploading.',
        );
      }
      let selected = collectionsRef.current;
      if (collectionId) {
        selected = selected.filter(
          (collection) =>
            collection.docId === collectionId ||
            collectionKey(collection) === collectionId ||
            collection.name === collectionId,
        );
      }
      if (!selected.length) {
        throw new TeamBundleException(
          'There are no collections to export from this workspace.',
        );
      }
      let appVersion = APP_VERSION;
      try {
        if (typeof window.htk.app?.info === 'function') {
          appVersion = (await window.htk.app.info()).version || appVersion;
        }
      } catch {
        // Keep default.
      }
      const envelope = await createTeamBundleEnvelope({
        collections: selected,
        appVersion,
        passphrase,
      });
      return uploadTeamBundleApi(settings.relayUrl, envelope, token);
    },
    [],
  );

  const previewTeamBundle = useCallback(
    async (source: string, passphrase: string): Promise<TeamBundlePayload> => {
      const trimmed = source.trim();
      if (!trimmed) {
        throw new TeamBundleException(
          'Paste a team bundle, choose a .htkb file, or enter a relay link.',
        );
      }
      let envelope = trimmed;
      const link = parseTeamShareLink(trimmed);
      if (link) {
        const { settings, token } = await loadTeamShareSettings();
        envelope = await downloadTeamBundleLink(link, {
          configuredRelay: settings.relayUrl,
          bearerToken: token,
        });
      } else if (!trimmed.startsWith('{')) {
        throw new TeamBundleException(
          'Could not read the team bundle. Paste the encrypted JSON, choose a .htkb file, or use a relay link.',
        );
      }
      return decryptTeamBundleEnvelope(envelope, passphrase);
    },
    [],
  );

  const importTeamBundle = useCallback(
    async (
      payload: TeamBundlePayload,
    ): Promise<{
      added: number;
      renamed: number;
      collectionNames: string[];
      warnings: string[];
    }> => {
      const warnings: string[] = [];
      const existingIds = new Set<string>();
      for (const collection of collectionsRef.current) {
        existingIds.add(collectionKey(collection));
        if (collection.docId) existingIds.add(collection.docId);
        const rawId = String(collection.raw.id ?? '');
        if (rawId) existingIds.add(rawId);
      }
      const imported: CollectionModel[] = [];
      let renamed = 0;
      for (const document of payload.collections) {
        if (
          !document ||
          (!Object.prototype.hasOwnProperty.call(document, 'name') &&
            !Object.prototype.hasOwnProperty.call(document, 'items'))
        ) {
          warnings.push('Skipped a collection document without a name or items.');
          continue;
        }
        const parseWarnings: string[] = [];
        const docCopy = { ...document };
        const rawId = typeof docCopy.id === 'string' ? docCopy.id : '';
        let localId = rawId || newId('col');
        if (!rawId || existingIds.has(rawId)) {
          if (rawId) renamed++;
          localId = newId('col');
        }
        docCopy.id = localId;
        const parsed = parseCollection(
          {
            id: '',
            name:
              typeof docCopy.name === 'string' && docCopy.name.trim()
                ? docCopy.name
                : 'Untitled collection',
            document: JSON.stringify(docCopy),
            updatedAtUnixMs: 0,
          },
          parseWarnings,
        );
        const label = parsed.name.trim() || 'Untitled collection';
        for (const warning of parseWarnings) warnings.push(`${label}: ${warning}`);
        parsed.raw = { ...parsed.raw, id: localId };
        parsed.docId = '';
        existingIds.add(localId);
        imported.push(parsed);
      }
      if (imported.length === 0) {
        throw new TeamBundleException(
          'The team bundle contains no valid collections.',
        );
      }
      const allWarnings = await addImportedCollections(imported, warnings);
      return {
        added: imported.length,
        renamed,
        collectionNames: imported.map((collection) => collection.name),
        warnings: allWarnings,
      };
    },
    [addImportedCollections],
  );

  // -------------------------------------------------------------------------
  // Runner
  // -------------------------------------------------------------------------

  const selectRunTarget = useCallback((folderId: string | null) => {
    setRunTargetFolderIdState(folderId);
    setRunError(null);
  }, []);
  const setRunIterations = useCallback((iterations: number) => {
    setRunIterationsState(Math.max(1, Math.min(1000, Math.trunc(iterations) || 1)));
    setRunError(null);
  }, []);
  const setRunStopOnFailure = useCallback((value: boolean) => {
    setRunStopOnFailureState(value);
  }, []);

  const applyRunData = useCallback((name: string | null, content: string | null) => {
    setRunDataFileName(name);
    setRunDataContent(content);
    setRunError(null);
    if (!content || !content.trim()) {
      setRunDataPreview(null);
      setRunDataError(null);
      return;
    }
    try {
      const data = makeRunDataLocal(content, name ?? undefined);
      setRunDataPreview(data);
      setRunDataError(null);
    } catch (err) {
      setRunDataPreview(null);
      setRunDataError(describe(err));
    }
  }, []);

  const setRunDataFile = useCallback(
    (name: string, content: string) => applyRunData(name, content),
    [applyRunData],
  );

  const clearRunData = useCallback(() => applyRunData(null, null), [applyRunData]);

  const chooseRunDataFile = useCallback(async () => {
    const picked = await window.htk.dialogs.openFile([
      { name: 'CSV or JSON data', extensions: ['csv', 'json'] },
    ]);
    if (!picked) return;
    const content = bytesToUtf8(base64ToBytes(picked.base64));
    applyRunData(picked.name, content);
  }, [applyRunData]);

  const runRequests = useCallback(
    (collection: CollectionModel, folderId: string | null) => {
      const folder = folderId ? findItem(collection, folderId) : null;
      const nodes = folder && folder.kind === 'folder' ? folder.items : collection.items;
      const requests: { request: RequestModel; folderPath: string }[] = [];
      const walk = (items: ApiItemModel[], path: string[]) => {
        for (const item of items) {
          if (item.kind === 'folder') {
            walk(item.items, [...path, item.name]);
          } else {
            requests.push({ request: item, folderPath: path.join(' / ') });
          }
        }
      };
      walk(nodes, folder && folder.kind === 'folder' ? [folder.name] : []);
      return requests;
    },
    [],
  );

  const runOneRequest = useCallback(
    async (
      row: ReturnType<typeof makeRunRow>,
      stored: RequestModel,
      collection: CollectionModel,
      runVariables: Record<string, string>,
    ) => {
      const started = Date.now();
      try {
        const request = { ...stored };
        const validation = validateRequestForSend(request);
        if (validation) {
          row.error = validation;
          return;
        }
        const iterationCount = runRef.current?.iterations ?? 1;
        const built = await buildDocumentForRequest(collection, request, {
          runVariables,
          reportWarnings: false,
          iteration: row.iteration,
          iterationCount,
        });
        if (built.skipped) {
          row.skipped = true;
          return;
        }
        if (built.nextRequest.set) {
          row.nextRequestSet = true;
          row.nextRequest = built.nextRequest.value;
        }
        const plugins = await loadRequestPlugins(request);
        const document = await applyRequestPlugins(built.document, plugins.request);
        const response = await applyResponsePlugins(
          await window.htk.api.sendRequest(JSON.stringify(document)),
          plugins.response,
        );
        row.status = response.status;
        row.durationMs =
          response.durationMs > 0 ? response.durationMs : Date.now() - started;
        row.error = redactSecret(response.error);
        const contentType = headerValueFrom(response.headers, 'content-type');
        const headers = response.headers.map((header) => ({
          key: header.name,
          value: header.value,
        }));
        const bodyBytes = base64ToBytes(response.bodyBase64);
        const postScripts = await runScriptPhase(
          'post-response',
          built.collection,
          built.request,
          {
            response,
            requestDocument: document,
            runVariables,
            iteration: row.iteration,
            iterationCount,
            persist: true,
          },
        );
        const assertionResults = evaluateApiAssertions(request.tests, {
          status: response.status,
          durationMs: row.durationMs,
          headers,
          body: bodyBytes,
          contentType,
        });
        row.assertions = [
          ...assertionResults,
          ...built.scriptTests,
          ...(postScripts.ran ? postScripts.tests : []),
        ];
        row.totalAssertions = row.assertions.length;
        if (postScripts.ran && postScripts.error) {
          const message = `Post-response script failed: ${postScripts.error}`;
          row.error = row.error ? `${row.error}; ${message}` : message;
        }
        if (postScripts.ran && postScripts.nextRequest.set) {
          row.nextRequestSet = true;
          row.nextRequest = postScripts.nextRequest.value;
        }
        row.extractions = evaluateApiExtractions(request.extract, {
          status: response.status,
          headers,
          body: bodyBytes,
          contentType,
        });
        if (!response.error) {
          const extracted: Record<string, string> = {};
          const missing: string[] = [];
          for (const result of row.extractions) {
            if (result.found && !result.error) {
              extracted[result.name] = result.value;
              runVariables[result.name] = result.value;
            } else {
              missing.push(result.name);
            }
          }
          row.extracted = extracted;
          row.missingVariables = missing;
        }
      } catch (err) {
        row.error = redactSecret(describe(err));
        row.durationMs =
          row.durationMs > 0 ? row.durationMs : Date.now() - started;
      } finally {
        row.done = true;
        bumpRun();
      }
    },
    [buildDocumentForRequest, bumpRun, redactSecret, runScriptPhase],
  );

  const startRun = useCallback(async () => {
    if (runningRef.current) return;
    setRunError(null);
    const collection = selectedCollectionRef.current;
    if (!collection) {
      setRunError('Select a collection before running.');
      return;
    }
    if (!connectedRef.current) {
      setRunError('Connect to the daemon to run collections.');
      return;
    }
    const folderId = runTargetFolderId;
    const folder = folderId ? findItem(collection, folderId) : null;
    if (folderId && (!folder || folder.kind !== 'folder')) {
      setRunError('The selected folder no longer exists.');
      return;
    }
    const requests = runRequests(collection, folderId);
    if (requests.length === 0) {
      setRunError('This target has no requests to run.');
      return;
    }
    let data: ReturnType<typeof parseApiRunData> | null = null;
    if (runDataContent && runDataContent.trim()) {
      try {
        data = makeRunDataLocal(runDataContent, runDataFileName ?? undefined);
      } catch (err) {
        setRunDataError(describe(err));
        return;
      }
    }
    if (runDataError) return;
    const iterations = data ? data.rows.length : Math.max(1, Math.min(1000, runIterations));
    if (iterations <= 0) {
      setRunError('Add at least one data row or iteration.');
      return;
    }
    if (iterations > 1000) {
      setRunError('A run is capped at 1000 iterations.');
      return;
    }
    const next = new ApiCollectionRun({
      collectionId: collectionContextId(collection),
      collectionName: collection.name,
      folderId: folderId ?? null,
      folderName: folder && folder.kind === 'folder' ? folder.name : null,
      requestCount: requests.length,
      iterations,
      dataFileName: runDataFileName,
      startedAt: new Date(),
      expectedRows: requests.length * iterations,
    });
    runRef.current = next;
    setRunState(next);
    runningRef.current = true;
    setRunning(true);
    stopRunRef.current = false;
    const restoreRuntimeVariables = runtimeVariablesRef.current.isolate(
      collectionKey(collection),
    );
    bumpRun();
    const iterationRows =
      data?.rows ??
      Array.from({ length: iterations }, () => ({}) as Record<string, string>);
    try {
      outer: for (let iteration = 0; iteration < iterationRows.length; iteration++) {
        if (stopRunRef.current) {
          next.stopped = true;
          break;
        }
        const runVariables: Record<string, string> = { ...iterationRows[iteration] };
        let requestIndex = 0;
        let steps = 0;
        let repeatCount = 0;
        while (requestIndex < requests.length) {
          if (stopRunRef.current) {
            next.stopped = true;
            break outer;
          }
          if (steps++ > 1000 + requests.length * 20) {
            setRunError('Script runner step limit reached; check execution.setNextRequest().');
            next.stopped = true;
            break outer;
          }
          const entry = requests[requestIndex];
          const row = makeRunRow({
            iteration: iteration + 1,
            requestId: entry.request.id,
            name: entry.request.name,
            method: entry.request.method,
            url: entry.request.url,
            folderPath: entry.folderPath,
            totalAssertions: entry.request.tests.filter((test) => test.enabled).length,
            totalExtractions: entry.request.extract.length,
          });
          next.rows.push(row);
          bumpRun();
          await runOneRequest(
            row,
            entry.request,
            withLiveVariables(collection, collectionsRef.current),
            runVariables,
          );
          if (runStopOnFailure && row.failed) {
            next.stopped = true;
            break outer;
          }
          if (row.nextRequestSet) {
            if (row.nextRequest === null) {
              next.stopped = true;
              break outer;
            }
            const target = requests.findIndex((item) => item.request.name === row.nextRequest);
            if (target < 0) {
              setRunError(`Script set the next request to unknown request "${row.nextRequest}".`);
              next.stopped = true;
              break outer;
            }
            if (target === requestIndex) {
              repeatCount++;
              if (repeatCount > 50) {
                setRunError('Script repeated the same request too many times.');
                next.stopped = true;
                break outer;
              }
            } else {
              repeatCount = 0;
            }
            requestIndex = target;
          } else {
            repeatCount = 0;
            requestIndex++;
          }
        }
      }
    } finally {
      restoreRuntimeVariables();
      next.finishedAt = new Date();
      next.finished = true;
      runningRef.current = false;
      stopRunRef.current = false;
      setRunning(false);
      bumpRun();
    }
  }, [
    bumpRun,
    runDataContent,
    runDataError,
    runDataFileName,
    runIterations,
    runRequests,
    runOneRequest,
    runStopOnFailure,
    runTargetFolderId,
  ]);

  const stopRun = useCallback(() => {
    if (!runningRef.current) return;
    stopRunRef.current = true;
    bumpRun();
  }, [bumpRun]);

  const exportRunReport = useCallback(
    async (format: ApiRunReportFormat = 'json'): Promise<string | null> => {
      const current = runRef.current;
      if (!current) throw new Error('Run a collection before exporting a report.');
      const secrets = [...sessionSecretsRef.current];
      const content =
        format === 'json'
          ? JSON.stringify(current.toJson(secrets), null, 2)
          : format === 'junit'
            ? current.toJUnitXml(secrets)
            : current.toSarif(secrets);
      const fileName = apiRunReportFileName(current.collectionName, current.startedAt, format);
      const path = await window.htk.dialogs.saveText(fileName, content);
      if (path) {
        current.reportPath = path;
        current.reportError = null;
        bumpRun();
      }
      return path;
    },
    [bumpRun],
  );

  // -------------------------------------------------------------------------
  // GraphQL schema loading
  // -------------------------------------------------------------------------

  const introspectGraphqlSchema = useCallback(
    async (request: RequestModel, collection: CollectionModel, urlOverride?: string) => {
      const probe: RequestModel = {
        ...request,
        method: 'POST',
        url: urlOverride?.trim() || request.url,
        params: urlOverride?.trim() ? [] : request.params,
        body: {
          ...request.body,
          mode: 'graphql',
          text: graphqlIntrospectionQuery,
          graphqlVariables: '{}',
          operationName: '',
          persistedQueryId: '',
        },
        tests: [],
        extract: [],
      };
      if (!probe.url.trim()) {
        throw new Error('Enter a GraphQL endpoint URL before fetching a schema.');
      }
      const built = await buildDocumentForRequest(collection, probe, {
        reportWarnings: false,
      });
      if (built.skipped) {
        throw new Error('GraphQL introspection was skipped by a pre-request script.');
      }
      const result = await window.htk.api.sendRequest(JSON.stringify(built.document));
      if (result.error) throw new Error(result.error);
      if (result.status < 200 || result.status >= 300) {
        throw new Error(`Introspection returned HTTP ${result.status}.`);
      }
      let decoded: unknown;
      try {
        decoded = JSON.parse(bytesToUtf8(base64ToBytes(result.bodyBase64)));
      } catch {
        throw new Error('Introspection returned a non-JSON response.');
      }
      try {
        return schemaFromIntrospection(decoded);
      } catch (err) {
        const errors =
          decoded && typeof decoded === 'object'
            ? (decoded as Record<string, unknown>)['errors']
            : null;
        if (Array.isArray(errors) && errors.length) {
          const first = errors[0];
          const message =
            first && typeof first === 'object' && typeof (first as Record<string, unknown>)['message'] === 'string'
              ? String((first as Record<string, unknown>)['message']).trim()
              : String(first);
          if (message) {
            throw new Error(`Introspection returned GraphQL errors: ${message}`);
          }
        }
        throw err;
      }
    },
    [buildDocumentForRequest],
  );

  const loadSchemaFromUrl = useCallback(
    async (url: string, request: RequestModel, collection: CollectionModel) => {
      let parsed: URL;
      try {
        parsed = new URL(url.trim());
      } catch {
        throw new Error('Enter a valid GraphQL schema URL (http or https).');
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Enter a valid GraphQL schema URL (http or https).');
      }
      // Fetch schema URLs with the saved request's headers and auth (including
      // resolved variables and signing/session headers), just like
      // introspection, so private schema endpoints work.
      const headers: Record<string, string> = {};
      try {
        const probe: RequestModel = {
          ...request,
          method: 'GET',
          url: url.trim(),
          params: [],
          body: {
            ...request.body,
            mode: 'none',
            text: '',
            base64: '',
            graphqlVariables: '',
            operationName: '',
            persistedQueryId: '',
          },
          tests: [],
          extract: [],
        };
        const built = await buildDocumentForRequest(collection, probe, {
          reportWarnings: false,
        });
        if (!built.skipped && Array.isArray(built.document['headers'])) {
          for (const rawHeader of built.document['headers'] as unknown[]) {
            if (!rawHeader || typeof rawHeader !== 'object') continue;
            const entry = rawHeader as Record<string, unknown>;
            const name = typeof entry['name'] === 'string' ? entry['name'].trim() : '';
            const value =
              typeof entry['value'] === 'string' ? entry['value'] : String(entry['value'] ?? '');
            if (name) headers[name] = value;
          }
        }
      } catch {
        // Fall back to an unauthenticated GET if the pre-request build fails;
        // the GET/introspection pair below still reports a useful error.
      }
      let documentError: string | null = null;
      try {
        const response: HttpResponseData = await window.htk.http.request({
          url: url.trim(),
          method: 'GET',
          headers: {
            Accept:
              'application/graphql-response+json, application/graphql, application/json, text/plain, */*',
            ...headers,
          },
          timeoutMs: 10000,
        });
        if (response.error) throw new Error(response.error);
        if (response.status < 200 || response.status >= 300) {
          throw new Error(`The schema URL returned HTTP ${response.status}.`);
        }
        const text = bytesToUtf8(base64ToBytes(response.bodyBase64));
        if (utf8BytesLength(text) > 5 * 1024 * 1024) {
          throw new Error('The schema response is larger than 5 MB.');
        }
        return await loadGraphqlSchemaDocument(text);
      } catch (err) {
        documentError = describe(err);
      }
      try {
        return await introspectGraphqlSchema(request, collection, url.trim());
      } catch (err) {
        const suffix = documentError ? ` (schema download: ${documentError})` : '';
        throw new Error(
          `That URL did not return a schema document${suffix}, and introspecting it failed: ${describe(err)}`,
        );
      }
    },
    [buildDocumentForRequest, introspectGraphqlSchema],
  );

  const loadGraphqlSchemaFor = useCallback(
    async (request: RequestModel, collection: CollectionModel) => {
      const localFile = graphqlSchemaStoreRef.current.requestFiles[request.id] ?? '';
      const sourceKey = `${request.id}|${request.graphqlSchemaUrl}|${localFile}|${request.url}`;
      const cached = graphqlSchemaCacheRef.current.get(sourceKey);
      if (cached) {
        setGraphqlSchema(cached);
        setGraphqlSchemaError(null);
        setGraphqlSchemaLoading(false);
        graphqlRequestIdRef.current = request.id;
        return;
      }
      graphqlRequestIdRef.current = request.id;
      setGraphqlSchemaLoading(true);
      setGraphqlSchemaError(null);
      setGraphqlSchema(null);
      try {
        let schema: GraphqlSchema;
        if (request.graphqlSchemaUrl.trim()) {
          schema = await loadSchemaFromUrl(request.graphqlSchemaUrl.trim(), request, collection);
        } else if (localFile) {
          const text = localSchemaTextsRef.current.get(localFile);
          if (!text) {
            throw new Error(
              'The attached schema file is not loaded in this session. Choose the file again to refresh it.',
            );
          }
          if (utf8BytesLength(text) > 5 * 1024 * 1024) {
            throw new Error('GraphQL schema file is larger than 5 MB.');
          }
          try {
            schema = await loadGraphqlSchemaDocument(text);
          } catch (err) {
            throw new Error(`Could not load GraphQL schema file "${localFile}": ${describe(err)}`);
          }
        } else {
          schema = await introspectGraphqlSchema(request, collection);
        }
        graphqlSchemaCacheRef.current.set(sourceKey, schema);
        if (
          graphqlRequestIdRef.current === request.id &&
          selectedRequestIdRef.current === request.id
        ) {
          setGraphqlSchema(schema);
          setGraphqlSchemaError(null);
        }
      } catch (err) {
        if (
          graphqlRequestIdRef.current === request.id &&
          selectedRequestIdRef.current === request.id
        ) {
          setGraphqlSchema(null);
          setGraphqlSchemaError(describe(err));
        }
      } finally {
        if (graphqlRequestIdRef.current === request.id) {
          setGraphqlSchemaLoading(false);
        }
      }
    },
    [introspectGraphqlSchema, loadSchemaFromUrl],
  );

  const refreshGraphqlSchema = useCallback(async () => {
    const request = selectedRequestRef.current;
    const collection = selectedCollectionRef.current;
    if (!request || !collection) return;
    const localFile = graphqlSchemaStoreRef.current.requestFiles[request.id] ?? '';
    const sourceKey = `${request.id}|${request.graphqlSchemaUrl}|${localFile}|${request.url}`;
    graphqlSchemaCacheRef.current.delete(sourceKey);
    lastAutoIntrospectRef.current = '';
    await loadGraphqlSchemaFor(request, collection);
  }, [loadGraphqlSchemaFor]);

  const updateSchemaStore = useCallback(
    (updater: (prev: GraphqlSchemaStoreData) => GraphqlSchemaStoreData) => {
      const next = updater(graphqlSchemaStoreRef.current);
      setGraphqlSchemaStore(next);
      void saveGraphqlSchemaStore(next);
    },
    [setGraphqlSchemaStore],
  );

  const attachGraphqlSchemaFile = useCallback(
    async (file: PickedFile) => {
      const request = selectedRequestRef.current;
      const collection = currentSelectedCollection();
      if (!request || !collection) return;
      const text = bytesToUtf8(base64ToBytes(file.base64));
      if (text.length > 5 * 1024 * 1024) {
        setGraphqlSchemaError('GraphQL schema file is larger than 5 MB.');
        return;
      }
      if (utf8BytesLength(text) > 5 * 1024 * 1024) {
        setGraphqlSchemaError('GraphQL schema file is larger than 5 MB.');
        return;
      }
      localSchemaTextsRef.current.set(file.path, text);
      schemaDocsRef.current = {
        ...schemaDocsRef.current,
        [request.id]: { path: file.path, text },
      };
      void saveGraphqlSchemaDocs(schemaDocsRef.current);
      const location: GraphqlSchemaLocation = { kind: 'file', location: file.path };
      updateSchemaStore((prev) => {
        let next = rememberRecentSchemaLocation(prev, location);
        next = {
          ...next,
          requestFiles: { ...next.requestFiles, [request.id]: file.path },
        };
        return next;
      });
      if (request.graphqlSchemaUrl) {
        updateSelectedRequest((current) => ({ ...current, graphqlSchemaUrl: '' }));
      }
      await loadGraphqlSchemaFor(
        { ...request, graphqlSchemaUrl: '' },
        collection,
      );
    },
    [currentSelectedCollection, loadGraphqlSchemaFor, updateSchemaStore, updateSelectedRequest],
  );

  const attachGraphqlSchemaPath = useCallback(
    async (path: string) => {
      const trimmed = path.trim();
      if (!trimmed) return;
      const request = selectedRequestRef.current;
      const collection = currentSelectedCollection();
      if (!request || !collection) return;
      const cached = localSchemaTextsRef.current.get(trimmed);
      const location: GraphqlSchemaLocation = { kind: 'file', location: trimmed };
      updateSchemaStore((prev) => {
        const next = rememberRecentSchemaLocation(prev, location);
        return {
          ...next,
          requestFiles: { ...next.requestFiles, [request.id]: trimmed },
        };
      });
      if (!cached) {
        setGraphqlSchemaError(
          'That file is not loaded in this session. Use Import a GraphQL schema to choose it.',
        );
        return;
      }
      if (request.graphqlSchemaUrl) {
        updateSelectedRequest((current) => ({ ...current, graphqlSchemaUrl: '' }));
      }
      await loadGraphqlSchemaFor({ ...request, graphqlSchemaUrl: '' }, collection);
    },
    [currentSelectedCollection, loadGraphqlSchemaFor, updateSchemaStore, updateSelectedRequest],
  );

  const attachGraphqlSchemaUrl = useCallback(
    async (url: string) => {
      const trimmed = url.trim();
      if (!trimmed) return;
      const request = selectedRequestRef.current;
      const collection = selectedCollectionRef.current;
      if (!request || !collection) return;
      updateSchemaStore((prev) =>
        rememberRecentSchemaLocation(prev, { kind: 'url', location: trimmed }),
      );
      updateSelectedRequest((current) => ({
        ...current,
        graphqlSchemaUrl: trimmed,
      }));
      await loadGraphqlSchemaFor(
        { ...request, graphqlSchemaUrl: trimmed },
        collection,
      );
    },
    [loadGraphqlSchemaFor, updateSchemaStore, updateSelectedRequest],
  );

  const useGraphqlIntrospection = useCallback(async () => {
    const request = selectedRequestRef.current;
    const collection = selectedCollectionRef.current;
    if (!request || !collection) return;
    updateSchemaStore((prev) => {
      const files = { ...prev.requestFiles };
      delete files[request.id];
      return { ...prev, requestFiles: files };
    });
    if (schemaDocsRef.current[request.id]) {
      const nextDocs = { ...schemaDocsRef.current };
      delete nextDocs[request.id];
      schemaDocsRef.current = nextDocs;
      void saveGraphqlSchemaDocs(nextDocs);
    }
    if (request.graphqlSchemaUrl) {
      updateSelectedRequest((current) => ({ ...current, graphqlSchemaUrl: '' }));
    }
    await loadGraphqlSchemaFor(
      { ...request, graphqlSchemaUrl: '' },
      collection,
    );
  }, [loadGraphqlSchemaFor, updateSchemaStore, updateSelectedRequest]);

  const forgetRecentSchema = useCallback(
    (location: GraphqlSchemaLocation) => {
      updateSchemaStore((prev) => forgetRecentSchemaLocation(prev, location));
    },
    [updateSchemaStore],
  );

  // Auto-introspect (debounced) when a GraphQL request has no attached schema.
  const selectedIsGraphql = selectedRequest?.body.mode === 'graphql';
  const selectedGraphqlSchemaUrl = selectedRequest?.graphqlSchemaUrl ?? '';
  const selectedGraphqlLocalFile =
    selectedRequest ? graphqlSchemaStore.requestFiles[selectedRequest.id] ?? '' : '';
  const selectedGraphqlUrl = selectedRequest?.url ?? '';
  useEffect(() => {
    if (!selectedRequest || !selectedCollection || !selectedIsGraphql) {
      setGraphqlSchema(null);
      setGraphqlSchemaError(null);
      setGraphqlSchemaLoading(false);
      graphqlRequestIdRef.current = null;
      return;
    }
    if (graphqlRequestIdRef.current !== selectedRequest.id) {
      graphqlRequestIdRef.current = selectedRequest.id;
      setGraphqlSchema(null);
      setGraphqlSchemaError(null);
      setGraphqlSchemaLoading(false);
    }
    const localFile =
      graphqlSchemaStoreRef.current.requestFiles[selectedRequest.id] ?? '';
    const hasAttached = !!selectedGraphqlSchemaUrl.trim() || !!localFile;
    const cacheKey = `${selectedRequest.id}|${selectedGraphqlSchemaUrl}|${localFile}|${selectedGraphqlUrl}`;
    const cached = graphqlSchemaCacheRef.current.get(cacheKey);
    if (cached) {
      setGraphqlSchema(cached);
      setGraphqlSchemaError(null);
      setGraphqlSchemaLoading(false);
      return;
    }
    if (hasAttached) {
      void loadGraphqlSchemaFor(selectedRequest, selectedCollection);
      return;
    }
    if (!selectedGraphqlUrl.trim()) return;
    if (lastAutoIntrospectRef.current === cacheKey) return;
    const timer = window.setTimeout(() => {
      if (lastAutoIntrospectRef.current === cacheKey) return;
      lastAutoIntrospectRef.current = cacheKey;
      void loadGraphqlSchemaFor(selectedRequest, selectedCollection);
    }, 900);
    return () => window.clearTimeout(timer);
    // selectedGraphqlLocalFile participates via cache/store updates.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    selectedIsGraphql,
    selectedRequest?.id,
    selectedGraphqlSchemaUrl,
    selectedGraphqlLocalFile,
    selectedGraphqlUrl,
    selectedCollection,
    loadGraphqlSchemaFor,
    graphqlSchemaStore.requestFiles,
  ]);

  // -------------------------------------------------------------------------
  // Derived preview variables
  // -------------------------------------------------------------------------

  const variablePreviews: Record<string, ApiVariablePreview> = useMemo(() => {
    if (!selectedRequest) return {};
    return apiPreviewVariables({
      request: selectedRequest,
      collection: selectedCollection,
      environment: activeEnvironment,
      globals: globalsState,
    });
  }, [selectedRequest, selectedCollection, activeEnvironment, globalsState]);

  const variablePreviewFor = useCallback(
    (name: string): ApiVariablePreview => {
      const key = name.trim();
      return (
        variablePreviews[key] ?? {
          name: key,
          value: null,
          source: null,
          secret: false,
          environmentName: null,
          defined: false,
          displayValue: '',
          scopeLabel: 'Undefined',
        }
      );
    },
    [variablePreviews],
  );

  const unresolvedVariableNames = useMemo(() => {
    if (!selectedRequest) return [];
    const scope = apiBuildVariableScope({
      request: selectedRequest,
      collection: selectedCollection,
      environment: activeEnvironment,
      globals: globalsState,
    });
    const check = (value: string) => scope.resolve(value);
    check(selectedRequest.url);
    for (const header of selectedRequest.headers) {
      if (!header.enabled) continue;
      check(header.key);
      check(header.value);
    }
    for (const param of selectedRequest.params) {
      if (!param.enabled) continue;
      check(param.key);
      check(param.value);
    }
    check(selectedRequest.body.text);
    check(selectedRequest.body.graphqlVariables);
    check(selectedRequest.body.websocketSubprotocols);
    for (const message of selectedRequest.body.websocketMessages) {
      check(message.payload);
    }
    check(selectedRequest.body.socketioNamespaces);
    check(selectedRequest.body.socketioAuth);
    check(selectedRequest.body.socketioEventNamespace);
    check(selectedRequest.body.socketioEventName);
    check(selectedRequest.body.socketioEventArgs);
    for (const event of selectedRequest.body.socketioEvents) {
      check(event.event);
      check(event.args);
      check(event.namespace);
    }
    check(selectedRequest.body.mqttClientId);
    check(selectedRequest.body.mqttUsername);
    check(selectedRequest.body.mqttPassword);
    check(selectedRequest.body.mqttAuthenticationMethod);
    check(selectedRequest.body.mqttAuthenticationData);
    for (const subscription of selectedRequest.body.mqttSubscriptions) {
      check(subscription.topic);
    }
    check(selectedRequest.body.mqttPublishTopic);
    check(selectedRequest.body.mqttPublishPayload);
    return [...scope.unresolved].sort();
  }, [selectedRequest, selectedCollection, activeEnvironment, globalsState]);

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  // Results stay with the request that was sent, even if another one is opened
  // before the response arrives.
  const showResults = resultRequestId !== null && resultRequestId === selectedRequest?.id;

  return {
    // Core collections / builder
    collections: collectionsState,
    selectedCollection,
    selectedCollectionKey: selectedKey,
    selectedRequest,
    selectedRequestId: selectedRequestIdState,
    expanded: expandedState,
    dirty: dirtyState,
    dirtyRequests: dirtyRequestsState,
    loading,
    error,
    notice,
    history,
    historyTotal,
    historyLoading,
    historyError,
    builderTab,
    response: showResults ? response : null,
    graphqlIncremental: showResults ? graphqlIncremental : null,
    sending,
    cancelling,
    sendCancelled: showResults && sendCancelled,
    cancelSend,
    sendError: showResults ? sendError : null,
    testResults: showResults ? testResults : NO_RESULTS,
    extractionResults: showResults ? extractionResults : NO_RESULTS,
    variableWarnings: showResults ? variableWarnings : NO_RESULTS,
    sessionWarnings: showResults ? sessionWarnings : NO_RESULTS,
    scriptLogs: showResults ? scriptLogs : NO_RESULTS,
    scriptError: showResults ? scriptError : null,
    scriptVisualizer: showResults ? scriptVisualizer : null,
    scriptNestedRuns: showResults ? scriptNestedRuns : NO_RESULTS,
    selectedCollectionHasScripts: selectedCollection ? collectionHasScripts(selectedCollection) : false,
    selectedCollectionScriptsUntrusted: Boolean(
      selectedCollection &&
        collectionScriptsUntrusted(selectedCollection) &&
        collectionHasScripts(selectedCollection),
    ),
    setSelectedCollectionScriptsTrusted,
    clearScriptLogs: () => {
      setScriptLogs([]);
      setScriptError(null);
      setScriptVisualizer(null);
      setScriptNestedRuns([]);
    },
    updateFolderScripts,
    selectCollection,
    selectRequest,
    toggleExpanded,
    expandItem,
    updateSelectedRequest,
    updateSelectedCollection,
    newCollection,
    newRequest,
    newGrpcRequest,
    resolveGrpcRequestContext,
    newWebSocketRequest,
    newSocketIoRequest,
    newMqttRequest,
    addCapturedRequest,
    newFolder,
    saveSelectedCollection,
    renameCollection,
    renameItem,
    deleteCollection,
    deleteItem,
    send,
    setBuilderTab,
    setNotice,
    setResponse,
    setSendError,
    setError,
    loadHistory,
    clearHistory,
    reopenHistory,
    reload: loadCollections,

    // Environments / globals / secrets
    environments,
    activeEnvironment,
    activeEnvironmentId,
    globals: globalsState,
    environmentsLoading,
    environmentsError,
    environmentWarnings,
    environmentStatus,
    selectEnvironment,
    createEnvironment,
    renameEnvironment,
    saveEnvironment,
    deleteEnvironment,
    saveGlobals,
    importPostmanEnvironment,
    exportPostmanEnvironment,
    variablePreviews,
    variablePreviewFor,
    unresolvedVariableNames,
    redactSecret,

    // Sessions
    collectionSession,
    refreshCollectionSession,
    saveCollectionSession: saveSessionForCollection,
    clearCollectionSession: clearSessionForCollection,
    detectSessionCandidates: (responseToInspect: ApiSendResponse | null) =>
      responseToInspect ? detectTokensFromSendResponse(responseToInspect) : [],
    resolvePreviewText: (text: string) => resolvePreviewText(text, variablePreviews),

    // Imports / exports
    importWarnings,
    setImportWarnings,
    lastExportWarnings,
    exportStatus,
    importByFormat,
    importAuto,
    saveImportedOpenApi,
    exportPostman,
    exportRequestly,
    exportGrpcurl,
    setExportStatus,

    // Team bundle
    exportTeamBundle,
    uploadTeamBundle,
    previewTeamBundle,
    importTeamBundle,

    // Runner
    run: runState,
    runVersion,
    running,
    runError,
    runTargetFolderId,
    runIterations,
    runStopOnFailure,
    runDataPath: runDataFileName ?? '',
    runDataPreview,
    runDataError,
    selectRunTarget,
    setRunIterations,
    setRunStopOnFailure,
    setRunDataFile,
    clearRunData,
    chooseRunDataFile,
    startRun,
    stopRun,
    exportRunReport,

    // GraphQL
    graphqlSchema,
    graphqlSchemaLoading,
    graphqlSchemaError,
    graphqlSchemaStore,
    graphqlRecent: graphqlSchemaStore.recent,
    graphqlLocalFileFor: (requestId: string) =>
      graphqlSchemaStore.requestFiles[requestId] ?? '',
    localSchemaFilePathFor: (requestId: string) =>
      graphqlSchemaStore.requestFiles[requestId] ?? '',
    attachGraphqlSchemaFile,
    attachGraphqlSchemaPath,
    attachGraphqlSchemaUrl,
    useGraphqlIntrospection,
    refreshGraphqlSchema,
    buildGraphqlSubscriptionDocument,
    forgetRecentSchema,
    locationDisplayName,

    // OAuth 2.0 interactive authorization
    authorizeOAuth2,
    refreshOAuth2,
    cancelOAuth2,

    // Helpers exposed for UI
    collectionKey,
    collectionContextId,
    findItem,
    flattenFolders,
    apiExtractionErrors,
  };
}

function utf8BytesLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export type ApiWorkspace = ReturnType<typeof useApiWorkspace>;
