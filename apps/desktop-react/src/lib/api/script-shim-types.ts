import type { ScriptHttpResponseData } from './scripts';

export interface ScriptRequireContext {
  sendRequest: (request: {
    url: string;
    method: string;
    headers: Record<string, string>;
    bodyBase64?: string;
    timeoutMs?: number;
  }) => Promise<ScriptHttpResponseData>;
}

export interface ScriptCommonJsModule {
  id: string;
  exports: unknown;
  loaded?: boolean;
}

export type ScriptRequireFunction = ((id: string) => unknown) & {
  resolve: (id: string) => string;
  cache: Record<string, ScriptCommonJsModule>;
  /** Internal hook used by the generated module prelude inside the sandbox. */
  __htkRegisterBundledFactories?: (
    factories: Record<string, ScriptBundledModuleFactory>,
  ) => void;
};

export type ScriptShimFactory = (
  module: ScriptCommonJsModule,
  exports: Record<string, unknown>,
  require: ScriptRequireFunction,
  context: ScriptRequireContext,
) => void;

export type ScriptBundledModuleFactory = (
  this: unknown,
  module: ScriptCommonJsModule,
  exports: Record<string, unknown>,
  require: ScriptRequireFunction,
  filename: string,
  dirname: string,
) => void;
