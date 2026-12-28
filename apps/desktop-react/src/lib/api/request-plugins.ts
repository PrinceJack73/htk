import {
  PluginStore,
  transformRequestWithPlugins,
  transformResponseWithPlugins,
  type Plugin,
} from '../plugins';

interface PluginSelection {
  requestPluginIds: string[];
  responsePluginIds: string[];
}

interface PluginResponse {
  status: number;
  headers: { name: string; value: string }[];
  bodyBase64: string;
  error?: string;
}

/** The enabled plugins a request selected, for both hooks. */
export async function loadRequestPlugins(
  request: PluginSelection,
): Promise<{ request: Plugin[]; response: Plugin[] }> {
  if (!request.requestPluginIds.length && !request.responsePluginIds.length) {
    return { request: [], response: [] };
  }
  const plugins = (await new PluginStore().load()).filter((plugin) => plugin.enabled);
  const pick = (hook: string, ids: string[]) =>
    plugins.filter((plugin) => plugin.hooks.includes(hook) && ids.includes(plugin.id));
  return {
    request: pick('request', request.requestPluginIds),
    response: pick('response', request.responsePluginIds),
  };
}

export async function applyRequestPlugins(
  document: Record<string, unknown>,
  plugins: Plugin[],
): Promise<Record<string, unknown>> {
  return plugins.length ? transformRequestWithPlugins(document, plugins) : document;
}

export async function applyResponsePlugins<T extends PluginResponse>(
  response: T,
  plugins: Plugin[],
): Promise<T> {
  if (!plugins.length || response.error) return response;
  const headers = response.headers.map(({ name, value }) => ({ name, value }));
  const next = await transformResponseWithPlugins(
    {
      status: response.status,
      headers,
      bodyBase64: response.bodyBase64,
      contentType:
        headers.find((header) => header.name.toLowerCase() === 'content-type')?.value ?? '',
    },
    plugins,
  );
  return {
    ...response,
    status: next.status,
    headers: next.headers.map(({ name, value }) => ({ name, value })),
    bodyBase64: next.bodyBase64,
  };
}
