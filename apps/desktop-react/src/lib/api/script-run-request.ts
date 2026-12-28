/**
 * Orchestrates rq.execution.runRequest()/pm.execution.runRequest() against a
 * saved request in the same collection. Kept separate from use-api so the
 * guardrails and variable/response wiring can be unit tested.
 */
import type { ApiSendResponse } from '@shared/contract';
import { validateRequestForSend, type CollectionModel, type RequestModel } from '../api-model';
import type { ApiTestResult } from './assertions';
import { throwIfAborted } from './cancellation';
import {
  nextScriptRunRequestTarget,
  scriptRuntimeStringMap,
  type ApiScriptLogEntry,
  type ApiScriptNestedRunSummary,
  type ApiScriptVisualizerState,
  type ScriptHttpResponseData,
  type ScriptRunRequestChain,
} from './scripts';
import { applyRequestPlugins, applyResponsePlugins, loadRequestPlugins } from './request-plugins';

export interface ScriptSavedRequestBuildResult {
  skipped: boolean;
  document: Record<string, unknown>;
  collection: CollectionModel;
  request: RequestModel;
  /** Script output captured while building the nested request (pre-request). */
  scriptLogs?: ApiScriptLogEntry[];
  scriptTests?: ApiTestResult[];
  scriptVisualizer?: ApiScriptVisualizerState | null;
  scriptNestedRuns?: ApiScriptNestedRunSummary[];
}

export interface ScriptSavedRequestPostResult {
  logs?: ApiScriptLogEntry[];
  tests?: ApiTestResult[];
  visualizer?: ApiScriptVisualizerState | null;
  nestedRuns?: ApiScriptNestedRunSummary[];
}

export interface ScriptSavedRequestDeps {
  build: (
    collection: CollectionModel,
    target: RequestModel,
    chain: ScriptRunRequestChain,
    runVariables: Record<string, string>,
  ) => Promise<ScriptSavedRequestBuildResult>;
  send: (document: Record<string, unknown>) => Promise<ApiSendResponse>;
  runPost: (input: {
    collection: CollectionModel;
    request: RequestModel;
    response: ApiSendResponse;
    document: Record<string, unknown>;
    runVariables: Record<string, string>;
    chain: ScriptRunRequestChain;
  }) => Promise<ScriptSavedRequestPostResult | unknown>;
  now?: () => number;
  /** Cancellation signal for the whole top-level send/script chain. */
  signal?: AbortSignal;
}

export async function executeScriptSavedRequest(
  collection: CollectionModel,
  requestId: unknown,
  variables: Record<string, unknown> | undefined,
  chain: ScriptRunRequestChain,
  deps: ScriptSavedRequestDeps,
  explicitSignal?: AbortSignal,
): Promise<ScriptHttpResponseData> {
  const signal = deps.signal ?? explicitSignal;
  throwIfAborted(signal);
  const { request: target, chain: nextChain } = nextScriptRunRequestTarget(
    collection,
    requestId,
    chain,
  );
  const validation = validateRequestForSend(target);
  if (validation) throw new Error(validation);
  const runVariables = scriptRuntimeStringMap(variables ?? {});
  const built = await deps.build(collection, target, nextChain, runVariables);
  throwIfAborted(signal);
  if (built.skipped) {
    throw new Error(`Saved request "${target.name}" was skipped by a pre-request script.`);
  }
  const now = deps.now ?? Date.now;
  const started = now();
  const plugins = await loadRequestPlugins(target);
  const document = await applyRequestPlugins(built.document, plugins.request);
  throwIfAborted(signal);
  const response = await applyResponsePlugins(await deps.send(document), plugins.response);
  throwIfAborted(signal);
  if (response.error) throw new Error(response.error);
  const postResult = (await deps.runPost({
    collection: built.collection,
    request: built.request,
    response,
    document,
    runVariables,
    chain: nextChain,
  })) as ScriptSavedRequestPostResult | undefined | null;
  throwIfAborted(signal);
  const logs: ApiScriptLogEntry[] = [
    ...(built.scriptLogs ?? []),
    ...(Array.isArray(postResult?.logs) ? postResult!.logs! : []),
  ];
  const tests: ApiTestResult[] = [
    ...(built.scriptTests ?? []),
    ...(Array.isArray(postResult?.tests) ? postResult!.tests! : []),
  ];
  const nestedRuns: ApiScriptNestedRunSummary[] = [
    ...(built.scriptNestedRuns ?? []),
    ...(Array.isArray(postResult?.nestedRuns) ? postResult!.nestedRuns! : []),
  ];
  const visualizer = postResult?.visualizer ?? built.scriptVisualizer ?? null;
  const hasNestedOutput =
    logs.length > 0 ||
    tests.length > 0 ||
    nestedRuns.length > 0 ||
    visualizer !== null;
  return {
    status: response.status,
    headers: response.headers,
    bodyBase64: response.bodyBase64,
    durationMs: response.durationMs > 0 ? response.durationMs : Math.max(0, now() - started),
    ...(hasNestedOutput
      ? {
          nested: {
            requestId: target.id,
            requestName: target.name,
            depth: nextChain.depth,
            logs,
            tests,
            visualizer,
            ...(nestedRuns.length > 0 ? { nestedRuns } : {}),
          },
        }
      : {}),
  };
}
