/**
 * Resolved gRPC metadata/auth for gRPC sends and server reflection.
 *
 * Reflection is a direct @grpc/grpc-js call in Electron main (outside the
 * capture proxy), so it does not get the HTTP runner's resolved headers for
 * free. This helper reuses the exact same variable/secret resolution, OAuth2
 * token resolution, session injection and computed auth signing as the HTTP
 * send path, then projects the signed headers into gRPC metadata.
 *
 * Precedence (lowest to highest):
 *   1. Request headers (explicit, resolved)
 *   2. Auto headers (Accept/Accept-Encoding/Content-Type filtered out) and
 *      computed auth headers (Bearer/Basic/API key/OAuth/JWT/OAuth1/Hawk/AWS/
 *      Akamai/ASAP/custom) when not overridden/disabled
 *   3. Explicit metadata lines in the gRPC composer (resolved, last wins)
 *
 * Duplicate header names collapse to the last value. Challenge-based Digest
 * and NTLM cannot be pre-computed offline and are documented as not injected
 * into reflection metadata (they still work for HTTP sends).
 */
import {
  buildSendDocumentWithContext,
  type ApiAuthModel,
  type CollectionModel,
  type RequestModel,
} from '../api-model';

import { applyAuthSigning, COMPUTED_AUTH_TYPES } from './auth-signing';
import { parseGrpcMetadata } from './grpc';
import { normalizeApiBearerToken } from './session';
import type { SendBuildContext } from '../api-model';

export interface GrpcSessionContext {
  kind: string;
  token: string;
  allowedOrigins?: string[];
}

export interface GrpcAwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface ResolveGrpcRequestInput {
  collection: CollectionModel;
  request: RequestModel;
  /** Optional gRPC target override (for example the live composer URL). */
  url?: string;
  /** Explicit composer metadata text; defaults to request.body.grpcMetadata. */
  metadataText?: string;
  environment?: SendBuildContext['environment'];
  globals?: SendBuildContext['globals'];
  runVariables?: Record<string, string>;
  runtimeVariables?: Record<string, string>;
  resolvedSecrets?: Record<string, string>;
  secretNames?: Set<string>;
  session?: GrpcSessionContext | null;
  awsCredentials?: GrpcAwsCredentials | null;
  /** Pre-resolved OAuth2 Authorization header value. */
  oauthToken?: string | null;
  /** Async OAuth2 token resolution (provider/interactive cached token). */
  oauthTokenResolver?: (auth: ApiAuthModel) => Promise<string | null | undefined>;
  /** Async AWS profile credential resolution when no inline keys are set. */
  loadAwsCredentials?: (
    auth: ApiAuthModel,
  ) => Promise<GrpcAwsCredentials | null | undefined>;
}

export interface ResolvedGrpcRequest {
  metadata: Record<string, string>;
  auth: ApiAuthModel;
  warnings: string[];
  /** Variable-resolved target URL. */
  url: string;
  /** Variable/secret-resolved TLS reflection fields. */
  rootCa: string;
  clientCert: string;
  clientKey: string;
  serverName: string;
  metadataText: string;
  timeoutMs: number;
}

const SKIPPED_AUTO_METADATA = new Set([
  'accept',
  'accept-encoding',
  'content-type',
]);

function headerEntries(document: Record<string, unknown>): { name: string; value: string }[] {
  const raw = document['headers'];
  if (!Array.isArray(raw)) return [];
  const entries: { name: string; value: string }[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const name = typeof record['name'] === 'string' ? record['name'] : '';
    const value =
      typeof record['value'] === 'string'
        ? record['value']
        : String(record['value'] ?? '');
    if (name.trim()) entries.push({ name, value });
  }
  return entries;
}

function hasHeader(document: Record<string, unknown>, name: string): boolean {
  const lower = name.toLowerCase();
  return headerEntries(document).some((entry) => entry.name.toLowerCase() === lower);
}

/** Resolve gRPC metadata, auth, URL and TLS fields for a saved gRPC request. */
export async function resolveGrpcRequest(
  input: ResolveGrpcRequestInput,
): Promise<ResolvedGrpcRequest> {
  const warnings: string[] = [];
  const buildContext: SendBuildContext = {
    environment: input.environment ?? null,
    globals: input.globals ?? null,
    runVariables: input.runVariables,
    runtimeVariables: input.runtimeVariables,
    resolvedSecrets: input.resolvedSecrets,
    secretNames: input.secretNames,
    oauthToken: input.oauthToken ?? null,
  };
  let built = buildSendDocumentWithContext(
    input.collection,
    input.request,
    buildContext,
  );
  if (built.auth.type === 'oauth2') {
    const usingManualToken = Boolean(built.auth.token.trim());
    if (!usingManualToken && input.oauthTokenResolver) {
      const headerValue = await input.oauthTokenResolver(built.auth);
      if (headerValue) {
        built = buildSendDocumentWithContext(input.collection, input.request, {
          ...buildContext,
          oauthToken: headerValue,
        });
      }
    }
  }

  const scope = built.scope;
  const resolveValue = (value: string) => scope.resolve(value ?? '');
  const targetUrl = resolveValue(input.url ?? input.request.url).trim();
  let document: Record<string, unknown> = { ...built.document };
  if (input.url !== undefined) document['url'] = targetUrl;

  const sessionActive =
    built.auth.type === 'session' ||
    input.request.auth.type === 'session' ||
    input.collection.auth.type === 'session';
  const sessionToken = normalizeApiBearerToken(input.session?.token ?? '');
  if (sessionActive && input.session && input.session.kind === 'body') {
    if (!sessionToken) {
      warnings.push('The active collection session has no usable token and was not sent.');
    } else {
      let allowed = true;
      if (input.session.allowedOrigins && input.session.allowedOrigins.length > 0) {
        try {
          const origin = new URL(targetUrl).origin;
          allowed = input.session.allowedOrigins.some(
            (candidate) => candidate.replace(/\/+$/, '') === origin,
          );
        } catch {
          allowed = false;
        }
      }
      if (!allowed) {
        warnings.push(
          `Session token was not sent because ${targetUrl} is not in the session origin allow-list.`,
        );
      } else if (!hasHeader(document, 'authorization')) {
        const headers = headerEntries(document);
        headers.push({ name: 'Authorization', value: `Bearer ${sessionToken}` });
        document = { ...document, headers };
      }
    }
  }

  if (COMPUTED_AUTH_TYPES.has(built.auth.type)) {
    let awsCredentials = input.awsCredentials ?? null;
    if (
      !awsCredentials &&
      built.auth.type === 'awsSignature' &&
      !(built.auth.awsAccessKey && built.auth.awsSecretKey) &&
      input.loadAwsCredentials
    ) {
      try {
        awsCredentials = (await input.loadAwsCredentials(built.auth)) ?? null;
      } catch {
        awsCredentials = null;
      }
    }
    document = await applyAuthSigning(document, built.auth, {
      disabledAutoHeaders: input.request.disabledAutoHeaders,
      awsCredentials: awsCredentials ?? undefined,
    });
  }

  const explicitNames = new Set<string>();
  for (const header of input.request.headers) {
    if (!header.enabled || !header.key.trim()) continue;
    const name = resolveValue(header.key).trim().toLowerCase();
    if (name) explicitNames.add(name);
  }
  const metadata: Record<string, string> = {};
  for (const header of headerEntries(document)) {
    const key = resolveValue(header.name).trim().toLowerCase();
    if (!key) continue;
    if (SKIPPED_AUTO_METADATA.has(key) && !explicitNames.has(key)) continue;
    metadata[key] = resolveValue(header.value);
  }

  const rawMetadataText = resolveValue(
    input.metadataText ?? input.request.body.grpcMetadata,
  );
  for (const [key, value] of Object.entries(parseGrpcMetadata(rawMetadataText))) {
    const lower = key.trim().toLowerCase();
    if (lower) metadata[lower] = value;
  }

  const body = input.request.body;
  const timeoutResolved = Number.parseInt(resolveValue(String(input.request.settings.timeoutMs)), 10);
  const timeoutMs = Number.isFinite(timeoutResolved)
    ? Math.min(600_000, Math.max(1, timeoutResolved))
    : input.request.settings.timeoutMs;

  return {
    metadata,
    auth: built.auth,
    warnings,
    url: targetUrl,
    rootCa: resolveValue(body.grpcRootCa).trim(),
    clientCert: resolveValue(body.grpcClientCert).trim(),
    clientKey: resolveValue(body.grpcClientKey).trim(),
    serverName: resolveValue(body.grpcServerName).trim(),
    metadataText: rawMetadataText,
    timeoutMs,
  };
}
