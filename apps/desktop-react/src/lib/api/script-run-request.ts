/**
 * Orchestrates rq.execution.runRequest()/pm.execution.runRequest() against a
 * saved request in the same collection. Kept separate from use-api so the
 * guardrails and variable/response wiring can be unit tested.
 */
import type { ApiSendResponse } from '@shared/contract';
import { validateRequestForSend, type CollectionModel, type RequestModel } from '../api-model';
import {
  nextScriptRunRequestTarget,
  scriptRuntimeStringMap,
  type ScriptHttpResponseData,
  type ScriptRunRequestChain,
} from './scripts';

export interface ScriptSavedRequestBuildResult {
  skipped: boolean;
  document: Record<string, unknown>;
  collection: CollectionModel;
  request: RequestModel;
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
  }) => Promise<unknown>;
  now?: () => number;
}

export async function executeScriptSavedRequest(
  collection: CollectionModel,
  requestId: unknown,
  variables: Record<string, unknown> | undefined,
  chain: ScriptRunRequestChain,
  deps: ScriptSavedRequestDeps,
): Promise<ScriptHttpResponseData> {
  const { request: target, chain: nextChain } = nextScriptRunRequestTarget(
    collection,
    requestId,
    chain,
  );
  const validation = validateRequestForSend(target);
  if (validation) throw new Error(validation);
  const runVariables = scriptRuntimeStringMap(variables ?? {});
  const built = await deps.build(collection, target, nextChain, runVariables);
  if (built.skipped) {
    throw new Error(`Saved request "${target.name}" was skipped by a pre-request script.`);
  }
  const now = deps.now ?? Date.now;
  const started = now();
  const response = await deps.send(built.document);
  if (response.error) throw new Error(response.error);
  await deps.runPost({
    collection: built.collection,
    request: built.request,
    response,
    document: built.document,
    runVariables,
    chain: nextChain,
  });
  return {
    status: response.status,
    headers: response.headers,
    bodyBase64: response.bodyBase64,
    durationMs: response.durationMs > 0 ? response.durationMs : Math.max(0, now() - started),
  };
}
