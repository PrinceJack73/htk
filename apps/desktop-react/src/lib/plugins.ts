/**
 * User-authored JavaScript hooks stored in `~/.htk/plugins.json`.
 *
 * Schema, hook names and validation match the Flutter desktop plugin store.
 * Hooks execute inside a short-lived Web Worker when available (network APIs
 * shadowed/disabled), with a bounded timeout and output cap. In environments
 * without Blob Workers (tests, SSR) a sandboxed async Function fallback is
 * used; that fallback cannot pre-empt synchronous infinite loops.
 */
import {
  capturedUrl,
  headersToMap,
  redactBody,
  redactHeaders,
  redactUrl,
  type ExchangeLike,
  type HeaderInput,
} from './share';
import {
  bridgeStorage,
  describeError,
  writeJsonFile,
  type StorageLike,
} from './stores';

export { bridgeStorage, describeError } from './stores';

export const exchangeHookId = 'exchange';
export const viewHookId = 'view';
export const exportHookId = 'export';
export const requestHookId = 'request';
export const responseHookId = 'response';

export const knownHookIds = [
  exchangeHookId,
  viewHookId,
  exportHookId,
  requestHookId,
  responseHookId,
] as const;

export type PluginHookId = (typeof knownHookIds)[number];

export const pluginHookMaxBodyChars = 8 * 1024;
export const pluginHookMaxHeaders = 100;
export const pluginHookMaxHeaderValueChars = 1024;
export const pluginHookMaxOutputChars = 64 * 1024;
export const pluginHookMaxInputChars = 2 * 1024 * 1024;
export const pluginHookDefaultTimeoutMs = 5000;

export const pluginTransformMaxInputBodyBytes = 2 * 1024 * 1024;
export const pluginTransformMaxOutputChars = 60 * 1024;
export const pluginTransformMaxBodyBytes = 32 * 1024;
export const pluginTransformMaxHeaderCount = 200;
export const pluginTransformMaxHeaderNameChars = 256;
export const pluginTransformMaxHeaderValueChars = 8192;
export const pluginTransformMaxUrlChars = 16 * 1024;
export const pluginTransformMaxMethodChars = 32;

const PLUGIN_FILE = 'plugins.json';

export interface Plugin {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  source: string;
  hooks: string[];
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function pluginFromJson(raw: unknown): Plugin | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const map = raw as Record<string, unknown>;
  const id = asString(map.id).trim();
  if (!id) return null;
  const name = asString(map.name).trim();
  const hooks: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(map.hooks)) {
    for (const item of map.hooks) {
      const hook = asString(item).trim().toLowerCase();
      if (!hook || seen.has(hook)) continue;
      seen.add(hook);
      hooks.push(hook);
    }
  }
  return {
    id,
    name: name || id,
    description: asString(map.description),
    enabled: typeof map.enabled === 'boolean' ? map.enabled : true,
    source: asString(map.source),
    hooks: hooks.length ? hooks : [exchangeHookId],
  };
}

export function pluginToJson(plugin: Plugin): Record<string, unknown> {
  return {
    id: plugin.id,
    name: plugin.name,
    description: plugin.description,
    enabled: plugin.enabled,
    source: plugin.source,
    hooks: [...plugin.hooks],
  };
}

export function parsePluginHooks(input: string): string[] {
  const hooks: string[] = [];
  const seen = new Set<string>();
  for (const part of input.split(/[\s,]+/)) {
    const hook = part.trim().toLowerCase();
    if (!hook || seen.has(hook)) continue;
    seen.add(hook);
    hooks.push(hook);
  }
  return hooks;
}

export function newPluginId(name: string, now: Date = new Date()): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-]+|[-]+$/g, '');
  const stamp = Math.floor(now.getTime() * 1000).toString(36);
  return `${slug || 'plugin'}-${stamp}`;
}

export function validatePlugin(plugin: Plugin): string | null {
  if (!plugin.id.trim()) return 'Plugin id must not be empty.';
  if (!plugin.name.trim()) return 'Name is required.';
  if (plugin.hooks.length === 0) return 'Add at least one hook id.';
  if (plugin.hooks.some((hook) => !knownHookIds.includes(hook as PluginHookId))) {
    return 'Unknown hook. Available hooks: exchange, view, export, request, response.';
  }
  if (!plugin.source.trim()) return 'Plugin source is required.';
  return null;
}

export class PluginStore {
  readonly fileName = PLUGIN_FILE;

  constructor(private readonly storage: StorageLike = bridgeStorage()) {}

  get path(): string {
    return `~/.htk/${this.fileName}`;
  }

  async load(): Promise<Plugin[]> {
    try {
      const text = await this.storage.read(this.fileName);
      if (!text) return [];
      const decoded = JSON.parse(text) as unknown;
      const rows = Array.isArray(decoded)
        ? decoded
        : decoded && typeof decoded === 'object'
          ? (decoded as Record<string, unknown>).plugins
          : null;
      if (!Array.isArray(rows)) return [];
      const result: Plugin[] = [];
      const seen = new Set<string>();
      for (const row of rows) {
        const plugin = pluginFromJson(row);
        if (!plugin || seen.has(plugin.id)) continue;
        seen.add(plugin.id);
        result.push(plugin);
      }
      return result;
    } catch {
      return [];
    }
  }

  async save(plugins: Plugin[]): Promise<void> {
    await writeJsonFile(this.storage, this.fileName, {
      version: 1,
      plugins: plugins.map(pluginToJson),
    });
  }
}

// ---------------------------------------------------------------------------
// Hook input
// ---------------------------------------------------------------------------

export interface BuildPluginHookInputOptions {
  exchange: ExchangeLike;
  requestBody?: string | null;
  responseBody?: string | null;
  maxBodyChars?: number;
  hook?: string;
}

function boundedHeaders(headers: HeaderInput): {
  value: Record<string, string>;
  truncated: boolean;
} {
  const redacted = redactHeaders(headers);
  const result: Record<string, string> = {};
  const entries = Object.entries(redacted.value);
  let truncated = entries.length > pluginHookMaxHeaders;
  entries.slice(0, pluginHookMaxHeaders).forEach(([key, rawValue]) => {
    const value =
      rawValue.length > pluginHookMaxHeaderValueChars
        ? `${rawValue.slice(0, pluginHookMaxHeaderValueChars)}…`
        : rawValue;
    if (value.length !== rawValue.length) truncated = true;
    result[key] = value;
  });
  return { value: result, truncated };
}

function exchangeUrl(exchange: ExchangeLike): string {
  if (exchange.url) return exchange.url;
  const host = exchange.host ?? '';
  const path = exchange.path ?? '';
  return capturedUrl(host, path, exchange.scheme || undefined);
}

export function buildPluginHookInput(
  options: BuildPluginHookInputOptions,
): Record<string, unknown> {
  const { exchange } = options;
  const hook = options.hook ?? exchangeHookId;
  const maxBodyChars = options.maxBodyChars ?? pluginHookMaxBodyChars;
  const requestHeaders = headersToMap(exchange.requestHeaders);
  const responseHeaders = headersToMap(exchange.responseHeaders);
  const requestBounded = boundedHeaders(requestHeaders);
  const responseBounded = boundedHeaders(responseHeaders);
  const redactedUrl = redactUrl(exchangeUrl(exchange));
  const requestBody = redactBody(
    options.requestBody ?? exchange.requestBody ?? '',
    headerValue(requestHeaders, 'content-type'),
    { maxChars: maxBodyChars },
  );
  const responseBody = redactBody(
    options.responseBody ?? exchange.responseBody ?? '',
    headerValue(responseHeaders, 'content-type'),
    { maxChars: maxBodyChars },
  );
  const started = exchange.startedAtUnixMs ? new Date(exchange.startedAtUnixMs) : new Date();
  const time =
    exchange.time ??
    `${String(started.getHours()).padStart(2, '0')}:${String(started.getMinutes()).padStart(2, '0')}:${String(
      started.getSeconds(),
    ).padStart(2, '0')}.${String(started.getMilliseconds()).padStart(3, '0')}`;
  return {
    hook,
    exchange: {
      id: exchange.id ?? '',
      time,
      method: exchange.method,
      url: redactedUrl.value,
      host: exchange.host ?? '',
      path: exchange.path ?? '',
      scheme: exchange.scheme ?? '',
      protocol: exchange.protocol ?? exchange.httpVersion ?? '',
      status: exchange.status,
      durationMs: exchange.durationMs,
      request: {
        headers: requestBounded.value,
        headersTruncated: requestBounded.truncated,
        body: requestBody.text,
        bodyTruncated: requestBody.truncated,
      },
      response: {
        headers: responseBounded.value,
        headersTruncated: responseBounded.truncated,
        body: responseBody.text,
        bodyTruncated: responseBody.truncated,
      },
    },
  };
}

function headerValue(headers: Record<string, string>, name: string): string | null {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Sandboxed hook execution
// ---------------------------------------------------------------------------

export interface HookRunResult {
  ok: boolean;
  output: string;
  error: string | null;
  timedOut: boolean;
}

function failure(error: string, timedOut = false): HookRunResult {
  return { ok: false, output: '', error, timedOut };
}

function makeHookFactoryScript(): string {
  return `
function htkMakeHook(source) {
  var deny = function () { throw new Error('Network access is disabled in the plugin sandbox.'); };
  var sandbox = {};
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.fetch = deny;
  sandbox.XMLHttpRequest = undefined;
  sandbox.WebSocket = undefined;
  sandbox.EventSource = undefined;
  sandbox.navigator = { sendBeacon: deny };
  sandbox.importScripts = deny;
  sandbox.postMessage = function () {};
  var factory = new Function(
    'window', 'self', 'globalThis', 'fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'importScripts',
    '"use strict";\\n' + source +
    '\\n; if (typeof hook === "function") return hook;' +
    ' if (typeof window !== "undefined" && typeof window.hook === "function") return window.hook;' +
    ' if (typeof self !== "undefined" && typeof self.hook === "function") return self.hook;' +
    ' return null;'
  );
  return factory(sandbox, sandbox, sandbox, deny, undefined, undefined, undefined, deny);
}
`;
}

/**
 * Worker script with the plugin written into it. The app's content security
 * policy allows blob scripts but not evaluating strings, so `new Function`
 * cannot be used here. Network APIs are removed from the worker itself first.
 */
export function pluginWorkerScript(source: string): string {
  return `(function () {
  var deny = function () { throw new Error('Network access is disabled in the plugin sandbox.'); };
  var lock = function (target, name, value) {
    Object.defineProperty(target, name, { value: value, writable: false, configurable: false });
  };
  lock(self, 'fetch', deny);
  lock(self, 'importScripts', deny);
  ['XMLHttpRequest', 'WebSocket', 'EventSource', 'WebTransport', 'Worker'].forEach(function (name) {
    lock(self, name, undefined);
  });
  if (self.navigator) lock(self.navigator, 'sendBeacon', deny);
  var post = self.postMessage.bind(self);
  self.onmessage = async function (event) {
    var data = event.data || {};
    try {
      var sandbox = { fetch: deny, importScripts: deny, navigator: { sendBeacon: deny }, postMessage: function () {} };
      sandbox.window = sandbox.self = sandbox.globalThis = sandbox;
      var fn = self.htkPlugin(sandbox, sandbox, sandbox, sandbox.postMessage);
      if (typeof fn !== 'function') {
        throw new Error('Plugin source must define async function hook(input) { ... } or assign window.hook.');
      }
      var value = await fn(data.input);
      if (typeof value !== 'string') value = JSON.stringify(value === undefined ? null : value, null, 2);
      post({ id: data.id, ok: true, output: String(value) });
    } catch (error) {
      post({ id: data.id, ok: false, error: error && error.message ? error.message : String(error) });
    }
  };
})();
self.htkPlugin = function (window, self, globalThis, postMessage) {
"use strict";
${source}
; if (typeof hook === "function") return hook;
return typeof window.hook === "function" ? window.hook : null;
};
`;
}

function canUseWorker(): boolean {
  return (
    typeof Worker !== 'undefined' &&
    typeof Blob !== 'undefined' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  );
}

function runInWorker(
  source: string,
  input: Record<string, unknown>,
  timeoutMs: number,
): Promise<HookRunResult> {
  return new Promise((resolve) => {
    let settled = false;
    let url: string | null = null;
    let worker: Worker | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (result: HookRunResult) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      try {
        worker?.terminate();
      } catch {
        // Ignore terminate errors.
      }
      if (url) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Ignore revoke errors.
        }
      }
      resolve(result);
    };
    try {
      const blob = new Blob([pluginWorkerScript(source)], { type: 'text/javascript' });
      url = URL.createObjectURL(blob);
      worker = new Worker(url);
      const id = Math.random().toString(36).slice(2);
      worker.onmessage = (event: MessageEvent) => {
        const data = event.data as {
          id?: string;
          ok?: boolean;
          output?: string;
          error?: string;
        };
        if (data?.id !== id) return;
        if (data.ok) {
          const output = data.output ?? '';
          if (output.length > pluginHookMaxOutputChars) {
            finish(
              failure(
                `Plugin output is too large (${output.length} characters; limit ${pluginHookMaxOutputChars}).`,
              ),
            );
            return;
          }
          finish({ ok: true, output, error: null, timedOut: false });
        } else {
          finish(failure(data.error || 'Plugin failed.'));
        }
      };
      worker.onerror = (event) => {
        finish(failure(event.message || 'Plugin worker failed.'));
      };
      timer = setTimeout(() => {
        finish(
          failure(`Plugin timed out after ${durationLabel(timeoutMs)}.`, true),
        );
      }, timeoutMs);
      worker.postMessage({ id, input });
    } catch (error) {
      finish(failure(describeError(error)));
    }
  });
}

function runInProcess(
  source: string,
  input: Record<string, unknown>,
  timeoutMs: number,
): Promise<HookRunResult> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (result: HookRunResult) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve(result);
    };
    timer = setTimeout(() => {
      finish(failure(`Plugin timed out after ${durationLabel(timeoutMs)}.`, true));
    }, timeoutMs);
    try {
      // eslint-disable-next-line no-new-func
      const factory = new Function(
        'source',
        `${makeHookFactoryScript()}\nreturn htkMakeHook(source);`,
      ) as (source: string) => ((input: Record<string, unknown>) => unknown) | null;
      const fn = factory(source);
      if (typeof fn !== 'function') {
        finish(
          failure(
            'Plugin source must define async function hook(input) { ... } or assign window.hook.',
          ),
        );
        return;
      }
      Promise.resolve()
        .then(() => fn(input))
        .then((value) => {
          let output: string;
          if (typeof value === 'string') output = value;
          else {
            const json = JSON.stringify(value === undefined ? null : value, null, 2);
            output = typeof json === 'string' ? json : String(value);
          }
          if (output.length > pluginHookMaxOutputChars) {
            finish(
              failure(
                `Plugin output is too large (${output.length} characters; limit ${pluginHookMaxOutputChars}).`,
              ),
            );
            return;
          }
          finish({ ok: true, output, error: null, timedOut: false });
        })
        .catch((error) => finish(failure(describeError(error))));
    } catch (error) {
      finish(failure(describeError(error)));
    }
  });
}

export function pluginHookDurationLabel(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${Math.round(ms / 1000)} s`;
}

const durationLabel = pluginHookDurationLabel;

export async function runHookSource(options: {
  source: string;
  input: Record<string, unknown>;
  timeoutMs?: number;
  forceInProcess?: boolean;
}): Promise<HookRunResult> {
  const timeoutMs = options.timeoutMs ?? pluginHookDefaultTimeoutMs;
  const inputJson = JSON.stringify(options.input);
  if (inputJson.length > pluginHookMaxInputChars) {
    return failure(
      `Plugin input is too large (${inputJson.length} characters; limit ${pluginHookMaxInputChars}).`,
    );
  }
  if (!options.source.trim()) return failure('This plugin has no source.');
  if (!options.forceInProcess && canUseWorker()) {
    return runInWorker(options.source, options.input, timeoutMs);
  }
  return runInProcess(options.source, options.input, timeoutMs);
}

export async function runPluginHook(options: {
  plugin: Plugin;
  input: Record<string, unknown>;
  hook?: string;
  timeoutMs?: number;
  forceInProcess?: boolean;
}): Promise<HookRunResult> {
  const hook = options.hook ?? exchangeHookId;
  const { plugin } = options;
  if (!plugin.enabled) return failure('This plugin is disabled.');
  if (!plugin.hooks.includes(hook)) {
    return failure(`This plugin does not declare "${hook}".`);
  }
  if (!plugin.source.trim()) return failure('This plugin has no source.');
  return runHookSource({
    source: plugin.source,
    input: options.input,
    timeoutMs: options.timeoutMs,
    forceInProcess: options.forceInProcess,
  });
}

export const pluginSandboxLabel = 'Web Worker sandbox';
export const pluginSandboxDetail =
  'Network APIs are disabled inside a short-lived worker with a 5 s timeout; fallback execution in tests is best-effort, not a hard security boundary.';

// ---------------------------------------------------------------------------
// Request/response transforms (opt-in per API request)
// ---------------------------------------------------------------------------

export class PluginTransformException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PluginTransformException';
  }
}

const REQUEST_BODY_MODES = new Set([
  'none',
  'raw',
  'json',
  'base64',
  'multipart',
  'graphql',
]);
const METHOD_PATTERN = /^[A-Za-z!#$%&'*+\-.^_`|~0-9]+$/;
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

type JsonMap = Record<string, unknown>;

function asMap(value: unknown): JsonMap | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return { ...(value as JsonMap) };
  }
  return null;
}

function jsonSize(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length;
  } catch {
    throw new PluginTransformException('Transform input/output is not JSON-encodable.');
  }
}

function headerPairs(
  raw: unknown,
  pluginName: string,
  side: string,
): { name: string; value: string }[] {
  const result: { name: string; value: string }[] = [];
  const add = (rawName: unknown, rawValue: unknown) => {
    if (typeof rawName !== 'string' || typeof rawValue !== 'string') {
      throw new PluginTransformException(
        `Plugin "${pluginName}" ${side} headers must have string names and values.`,
      );
    }
    const name = rawName.trim();
    if (!name || name.length > pluginTransformMaxHeaderNameChars || !HEADER_NAME_PATTERN.test(name)) {
      throw new PluginTransformException(
        `Plugin "${pluginName}" returned an invalid ${side} header name.`,
      );
    }
    if (rawValue.length > pluginTransformMaxHeaderValueChars) {
      throw new PluginTransformException(
        `Plugin "${pluginName}" returned a ${side} header value longer than ${pluginTransformMaxHeaderValueChars} characters.`,
      );
    }
    if (rawValue.includes('\r') || rawValue.includes('\n')) {
      throw new PluginTransformException(
        `Plugin "${pluginName}" returned a ${side} header value containing a newline.`,
      );
    }
    result.push({ name, value: rawValue });
  };
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const map = asMap(entry);
      if (!map) {
        throw new PluginTransformException(
          `Plugin "${pluginName}" ${side} headers must be an object or a list of objects.`,
        );
      }
      add(map.name, map.value);
    }
  } else if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw as JsonMap)) add(key, value);
  } else {
    throw new PluginTransformException(
      `Plugin "${pluginName}" ${side} headers must be an object or a list of objects.`,
    );
  }
  if (result.length > pluginTransformMaxHeaderCount) {
    throw new PluginTransformException(
      `Plugin "${pluginName}" returned more than ${pluginTransformMaxHeaderCount} ${side} headers.`,
    );
  }
  return result;
}

function inputRequestHeaders(headers: unknown, side: string): { name: string; value: string }[] {
  if (!Array.isArray(headers)) {
    throw new PluginTransformException(`${side} headers are not a list; refusing to transform.`);
  }
  return headers.map((entry) => {
    const map = asMap(entry);
    if (!map || typeof map.name !== 'string' || typeof map.value !== 'string') {
      throw new PluginTransformException(
        `${side} headers must all be {"name": string, "value": string}.`,
      );
    }
    return { name: map.name, value: map.value };
  });
}

async function runTransformHook(
  plugin: Plugin,
  hook: 'request' | 'response',
  input: Record<string, unknown>,
  timeoutMs: number,
  forceInProcess?: boolean,
): Promise<JsonMap> {
  const result = await runPluginHook({
    plugin,
    hook,
    input,
    timeoutMs,
    forceInProcess,
  });
  if (!result.ok) {
    throw new PluginTransformException(
      `Plugin "${plugin.name}" ${hook} transform failed: ${result.error ?? 'unknown error'}${result.timedOut ? ' (timed out)' : ''}`,
    );
  }
  if (result.output.length > pluginTransformMaxOutputChars) {
    throw new PluginTransformException(
      `Plugin "${plugin.name}" ${hook} transform returned too much output (${result.output.length} characters; limit ${pluginTransformMaxOutputChars}).`,
    );
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(result.output);
  } catch (error) {
    throw new PluginTransformException(
      `Plugin "${plugin.name}" ${hook} transform returned invalid JSON: ${describeError(error)}`,
    );
  }
  const map = asMap(decoded);
  if (!map) {
    throw new PluginTransformException(
      `Plugin "${plugin.name}" ${hook} transform must return a JSON object.`,
    );
  }
  const nested = map[hook];
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    return { ...(nested as JsonMap) };
  }
  if (nested !== undefined && nested !== null) {
    throw new PluginTransformException(
      `Plugin "${plugin.name}" ${hook} transform returned a non-object "${hook}" value.`,
    );
  }
  return map;
}

export interface PluginTransformOptions {
  timeoutMs?: number;
  forceInProcess?: boolean;
}

export async function transformRequestWithPlugins(
  document: JsonMap,
  plugins: Plugin[],
  options: PluginTransformOptions = {},
): Promise<JsonMap> {
  let next: JsonMap = { ...document };
  for (const plugin of plugins) {
    const method = next.method;
    const url = next.url;
    const headers = next.headers;
    const body = asMap(next.body);
    if (typeof method !== 'string' || !method.trim()) {
      throw new PluginTransformException('Request has no method to transform.');
    }
    if (typeof url !== 'string') {
      throw new PluginTransformException('Request has no URL to transform.');
    }
    if (body === null) {
      throw new PluginTransformException('Request body is not an object; refusing to transform.');
    }
    if (jsonSize(body) > pluginTransformMaxInputBodyBytes) {
      throw new PluginTransformException(
        `Request body is too large for a transform (limit ${pluginTransformMaxInputBodyBytes} bytes).`,
      );
    }
    const input = {
      hook: requestHookId,
      request: {
        method,
        url,
        headers: inputRequestHeaders(headers, 'Request'),
        body,
      },
    };
    const payload = await runTransformHook(
      plugin,
      requestHookId,
      input,
      options.timeoutMs ?? pluginHookDefaultTimeoutMs,
      options.forceInProcess,
    );
    const updated: JsonMap = { ...next };
    let changed = false;
    if ('method' in payload) {
      if (typeof payload.method !== 'string') {
        throw new PluginTransformException(
          `Plugin "${plugin.name}" returned a non-string request method.`,
        );
      }
      const value = payload.method.trim().toUpperCase();
      if (!value || value.length > pluginTransformMaxMethodChars || !METHOD_PATTERN.test(value)) {
        throw new PluginTransformException(
          `Plugin "${plugin.name}" returned an invalid HTTP method.`,
        );
      }
      updated.method = value;
      changed = true;
    }
    if ('url' in payload) {
      if (typeof payload.url !== 'string') {
        throw new PluginTransformException(
          `Plugin "${plugin.name}" returned a non-string request URL.`,
        );
      }
      if (!payload.url.trim()) {
        throw new PluginTransformException(
          `Plugin "${plugin.name}" returned an empty request URL.`,
        );
      }
      if (payload.url.length > pluginTransformMaxUrlChars) {
        throw new PluginTransformException(
          `Plugin "${plugin.name}" returned a request URL longer than ${pluginTransformMaxUrlChars} characters.`,
        );
      }
      if (payload.url.includes('\r') || payload.url.includes('\n')) {
        throw new PluginTransformException(
          `Plugin "${plugin.name}" returned a request URL containing a newline.`,
        );
      }
      updated.url = payload.url;
      changed = true;
    }
    if ('headers' in payload) {
      updated.headers = headerPairs(payload.headers, plugin.name, 'request');
      changed = true;
    }
    if ('body' in payload) {
      const bodyMap = asMap(payload.body);
      if (!bodyMap) {
        throw new PluginTransformException(
          `Plugin "${plugin.name}" request body must be a JSON object.`,
        );
      }
      const modeRaw = 'mode' in bodyMap ? bodyMap.mode : (body.mode ?? 'raw');
      if (typeof modeRaw !== 'string' || !REQUEST_BODY_MODES.has(modeRaw.toLowerCase())) {
        throw new PluginTransformException(
          `Plugin "${plugin.name}" returned an unsupported request body mode.`,
        );
      }
      const out: JsonMap = { mode: modeRaw.toLowerCase() };
      for (const key of ['text', 'base64', 'graphql_variables']) {
        if (!(key in bodyMap)) continue;
        if (typeof bodyMap[key] !== 'string') {
          throw new PluginTransformException(
            `Plugin "${plugin.name}" returned a non-string request body "${key}".`,
          );
        }
        out[key] = bodyMap[key];
      }
      if ('multipart' in bodyMap) out.multipart = bodyMap.multipart;
      else if (body.multipart && out.mode === 'multipart') out.multipart = body.multipart;
      if (jsonSize(out) > pluginTransformMaxBodyBytes) {
        throw new PluginTransformException(
          `Plugin "${plugin.name}" returned a request body larger than ${pluginTransformMaxBodyBytes} bytes.`,
        );
      }
      updated.body = out;
      changed = true;
    }
    if (!changed) {
      throw new PluginTransformException(
        `Plugin "${plugin.name}" request transform returned no method, url, headers or body.`,
      );
    }
    next = updated;
  }
  return next;
}

export interface PluginResponseView {
  status: number;
  headers: { name: string; value: string }[];
  bodyBase64: string;
  contentType?: string;
  [key: string]: unknown;
}

export async function transformResponseWithPlugins(
  response: PluginResponseView,
  plugins: Plugin[],
  options: PluginTransformOptions = {},
): Promise<PluginResponseView> {
  let next: PluginResponseView = { ...response, headers: [...response.headers] };
  for (const plugin of plugins) {
    const bodyBytes = (() => {
      try {
        return base64Length(next.bodyBase64);
      } catch {
        throw new PluginTransformException('Response body is not valid base64.');
      }
    })();
    if (bodyBytes > pluginTransformMaxInputBodyBytes) {
      throw new PluginTransformException(
        `Response body is too large for a response transform (limit ${pluginTransformMaxInputBodyBytes} bytes).`,
      );
    }
    const contentType =
      next.contentType ??
      next.headers.find((header) => header.name.toLowerCase() === 'content-type')?.value ??
      '';
    const input = {
      hook: responseHookId,
      response: {
        status: next.status,
        headers: next.headers.map((header) => ({ name: header.name, value: header.value })),
        bodyBase64: next.bodyBase64,
        contentType,
      },
    };
    const payload = await runTransformHook(
      plugin,
      responseHookId,
      input,
      options.timeoutMs ?? pluginHookDefaultTimeoutMs,
      options.forceInProcess,
    );
    const updated: PluginResponseView = { ...next, headers: [...next.headers] };
    let changed = false;
    if ('status' in payload) {
      if (
        typeof payload.status !== 'number' ||
        !Number.isInteger(payload.status) ||
        payload.status < 100 ||
        payload.status > 599
      ) {
        throw new PluginTransformException(
          `Plugin "${plugin.name}" response status must be an integer from 100 to 599.`,
        );
      }
      updated.status = payload.status;
      changed = true;
    }
    if ('headers' in payload) {
      updated.headers = headerPairs(payload.headers, plugin.name, 'response');
      changed = true;
    }
    if ('bodyBase64' in payload) {
      if (typeof payload.bodyBase64 !== 'string') {
        throw new PluginTransformException(
          `Plugin "${plugin.name}" response bodyBase64 must be a string.`,
        );
      }
      const trimmed = payload.bodyBase64.trim();
      if (trimmed.length > pluginTransformMaxOutputChars) {
        throw new PluginTransformException(
          `Plugin "${plugin.name}" returned a response body larger than ${pluginTransformMaxBodyBytes} bytes.`,
        );
      }
      let length: number;
      try {
        length = validateBase64(trimmed);
      } catch {
        throw new PluginTransformException(
          `Plugin "${plugin.name}" response bodyBase64 is not valid base64.`,
        );
      }
      if (length > pluginTransformMaxBodyBytes) {
        throw new PluginTransformException(
          `Plugin "${plugin.name}" returned a response body larger than ${pluginTransformMaxBodyBytes} bytes.`,
        );
      }
      updated.bodyBase64 = trimmed;
      changed = true;
    }
    let contentTypeOut: string | undefined;
    if ('contentType' in payload) {
      if (typeof payload.contentType !== 'string') {
        throw new PluginTransformException(
          `Plugin "${plugin.name}" returned a non-string response contentType.`,
        );
      }
      const type = payload.contentType.trim();
      if (
        type.length > pluginTransformMaxHeaderValueChars ||
        type.includes('\r') ||
        type.includes('\n')
      ) {
        throw new PluginTransformException(
          `Plugin "${plugin.name}" returned an invalid response contentType.`,
        );
      }
      contentTypeOut = type;
      changed = true;
    }
    if (!changed) {
      throw new PluginTransformException(
        `Plugin "${plugin.name}" response transform returned no status, headers or bodyBase64.`,
      );
    }
    if (contentTypeOut !== undefined) {
      updated.headers = updated.headers.filter(
        (header) => header.name.toLowerCase() !== 'content-type',
      );
      if (contentTypeOut) updated.headers.push({ name: 'Content-Type', value: contentTypeOut });
      updated.contentType = contentTypeOut;
    }
    next = updated;
  }
  return next;
}

function validateBase64(text: string): number {
  const clean = text.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 === 1) {
    throw new Error('Invalid base64');
  }
  let padding = 0;
  if (clean.endsWith('==')) padding = 2;
  else if (clean.endsWith('=')) padding = 1;
  return (clean.length / 4) * 3 - padding;
}

function base64Length(text: string): number {
  return validateBase64(text ?? '');
}

// ---------------------------------------------------------------------------
// Export hook filename helpers
// ---------------------------------------------------------------------------

export const pluginExportDefaultExtension = 'md';
export const pluginExportFallbackName = 'plugin-export';

export function pluginExportExtensionFor(output: string): string {
  const trimmed = output.trimStart();
  if (!trimmed) return pluginExportDefaultExtension;
  const lower = trimmed.toLowerCase();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      JSON.parse(trimmed);
      return 'json';
    } catch {
      // Keep looking.
    }
  }
  if (lower.startsWith('<!doctype html') || lower.startsWith('<html')) return 'html';
  if (lower.startsWith('<?xml')) return 'xml';
  if (lower.startsWith('---') && lower.includes(':')) return 'yaml';
  const delimiter = csvDelimiter(trimmed);
  if (delimiter === '\t') return 'tsv';
  if (delimiter !== null) return 'csv';
  if (looksLikeMarkdown(trimmed)) return 'md';
  return 'txt';
}

function csvDelimiter(text: string): string | null {
  const lines = text.split(/\r?\n/).filter((line) => line.trim());
  if (lines.length < 2) return null;
  for (const candidate of [',', ';', '\t']) {
    const counts = lines.slice(0, 50).map((line) => countOutsideQuotes(line, candidate));
    if (counts[0] > 0 && counts.every((count) => count === counts[0])) return candidate;
  }
  return null;
}

function countOutsideQuotes(line: string, delimiter: string): number {
  let count = 0;
  let quoted = false;
  for (const ch of line) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === delimiter) count += 1;
  }
  return count;
}

function looksLikeMarkdown(text: string): boolean {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    if (
      trimmed.startsWith('# ') ||
      trimmed.startsWith('## ') ||
      trimmed.startsWith('### ') ||
      trimmed.startsWith('```') ||
      trimmed.startsWith('| ') ||
      trimmed.startsWith('- ') ||
      trimmed.startsWith('* ')
    ) {
      return true;
    }
  }
  return false;
}

export function pluginExportSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-]+|[-]+$/g, '');
}

export function safePluginExportFilename(
  input: string,
  fallbackExtension: string = pluginExportDefaultExtension,
): string {
  let name = input.trim().replace(/\\/g, '/');
  name = name.split('/').pop() ?? '';
  name = name.replace(/[\x00-\x1f\x7f<>:"|?*]/g, '-');
  name = name.replace(/\.{2,}/g, '.');
  name = name.replace(/\s+/g, ' ').trim();
  name = name.replace(/^[.]+/, '').trim();
  name = name.replace(/[. ]+$/, '');
  if (!name) name = pluginExportFallbackName;
  const extension = pluginExportSlug(fallbackExtension) || pluginExportDefaultExtension;
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) name = `${name}.${extension}`;
  const maxLength = 120;
  if (name.length > maxLength) {
    const dotIndex = name.lastIndexOf('.');
    const tail = dotIndex > 0 ? name.slice(dotIndex) : '';
    const base = dotIndex > 0 ? name.slice(0, dotIndex) : name;
    const room = maxLength - tail.length;
    name = `${base.slice(0, room < 1 ? 1 : room)}${tail}`;
  }
  return name;
}

export function suggestedPluginExportFilename(options: {
  pluginName: string;
  exchangeLabel: string;
  output?: string;
}): string {
  const extension = pluginExportExtensionFor(options.output ?? '');
  const parts = [options.pluginName, options.exchangeLabel]
    .map(pluginExportSlug)
    .filter(Boolean);
  const base = parts.length ? parts.join('-') : pluginExportFallbackName;
  return safePluginExportFilename(`${base}.${extension}`, extension);
}
