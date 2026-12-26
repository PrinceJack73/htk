/**
 * gRPC server reflection client for the Electron main process.
 *
 * Uses the existing @grpc/grpc-js generic client plus the manual reflection
 * wire codec in shared/grpc-reflection, so no generated reflection stubs or
 * system grpcurl are needed.
 */
import * as grpc from '@grpc/grpc-js';
import type {
  GrpcReflectedService,
  GrpcReflectionParams,
  GrpcReflectionResult,
  GrpcReflectionVersion,
} from '../shared/contract';
import {
  GrpcReflectionException,
  buildProtoSourceFromDescriptors,
  encodeReflectionFileByFilenameRequest,
  encodeReflectionFileContainingSymbolRequest,
  encodeReflectionListServicesRequest,
  isBuiltinWellKnownProtoFile,
  parseGrpcReflectionTarget,
  parseReflectionResponse,
  summarizeGrpcDescriptor,
  type GrpcReflectionResponse,
} from '../shared/grpc-reflection';

const REFLECTION_PATHS: { version: GrpcReflectionVersion; path: string }[] = [
  {
    version: 'v1',
    path: '/grpc.reflection.v1.ServerReflection/ServerReflectionInfo',
  },
  {
    version: 'v1alpha',
    path: '/grpc.reflection.v1alpha.ServerReflection/ServerReflectionInfo',
  },
];

const GRPC_STATUS_NAMES: Record<number, string> = {
  0: 'OK',
  1: 'CANCELLED',
  2: 'UNKNOWN',
  3: 'INVALID_ARGUMENT',
  4: 'DEADLINE_EXCEEDED',
  5: 'NOT_FOUND',
  6: 'ALREADY_EXISTS',
  7: 'PERMISSION_DENIED',
  8: 'RESOURCE_EXHAUSTED',
  9: 'FAILED_PRECONDITION',
  10: 'ABORTED',
  11: 'OUT_OF_RANGE',
  12: 'UNIMPLEMENTED',
  13: 'INTERNAL',
  14: 'UNAVAILABLE',
  15: 'DATA_LOSS',
  16: 'UNAUTHENTICATED',
};

const DEFAULT_REFLECTION_TIMEOUT_MS = 10_000;
const MAX_REFLECTION_TIMEOUT_MS = 10 * 60 * 1000;

class ReflectionRpcError extends GrpcReflectionException {
  grpcCode?: number;

  constructor(message: string, grpcCode?: number) {
    super(message);
    this.name = 'GrpcReflectionException';
    this.grpcCode = grpcCode;
  }
}

function statusName(code: number): string {
  return GRPC_STATUS_NAMES[code] ?? `code ${code}`;
}

function describeGrpcStatus(code: number | undefined, details: string): string {
  const cleanDetails = details.trim();
  if (code === grpc.status.UNIMPLEMENTED) {
    return 'Server does not expose gRPC reflection (UNIMPLEMENTED).';
  }
  if (code === grpc.status.UNAVAILABLE) {
    return cleanDetails
      ? `Could not connect to the gRPC server: ${cleanDetails}`
      : 'Could not connect to the gRPC server.';
  }
  if (code === grpc.status.DEADLINE_EXCEEDED) {
    return 'The gRPC server did not answer before the deadline.';
  }
  if (code === grpc.status.UNAUTHENTICATED) {
    return cleanDetails
      ? `The server rejected reflection authentication (UNAUTHENTICATED): ${cleanDetails}`
      : 'The server rejected reflection authentication (UNAUTHENTICATED).';
  }
  if (code === grpc.status.PERMISSION_DENIED) {
    return cleanDetails
      ? `The server denied reflection permission (PERMISSION_DENIED): ${cleanDetails}`
      : 'The server denied reflection permission (PERMISSION_DENIED).';
  }
  if (code === undefined) {
    return cleanDetails || 'gRPC reflection failed.';
  }
  const name = statusName(code);
  return `Reflection failed (${name})${cleanDetails ? `: ${cleanDetails}` : '.'}`;
}

function reflectionResponseError(code: number, message: string): ReflectionRpcError {
  const clean = message.trim();
  return new ReflectionRpcError(
    `Server reflection error (${statusName(code)})${clean ? `: ${clean}` : '.'}`,
    code,
  );
}

function rpcError(error: unknown): ReflectionRpcError {
  const raw = error as { code?: unknown; details?: unknown; message?: unknown } | null;
  const code = typeof raw?.code === 'number' ? raw.code : undefined;
  const details =
    typeof raw?.details === 'string' && raw.details
      ? raw.details
      : typeof raw?.message === 'string'
        ? raw.message
        : String(error ?? '');
  return new ReflectionRpcError(describeGrpcStatus(code, details), code);
}

function buildMetadata(input?: Record<string, string>): grpc.Metadata {
  const metadata = new grpc.Metadata();
  for (const [rawKey, rawValue] of Object.entries(input ?? {})) {
    const key = rawKey.trim().toLowerCase();
    if (!key) continue;
    try {
      if (key.endsWith('-bin')) {
        metadata.add(key, Buffer.from(String(rawValue ?? '').trim(), 'base64'));
      } else {
        metadata.add(key, String(rawValue ?? ''));
      }
    } catch (error) {
      throw new GrpcReflectionException(
        `Invalid gRPC metadata header "${rawKey}": ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  return metadata;
}

function withDeadline<T>(promise: Promise<T>, deadlineMs: number): Promise<T> {
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) {
    return Promise.reject(
      new GrpcReflectionException('The gRPC server did not answer before the deadline.'),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new GrpcReflectionException('The gRPC server did not answer before the deadline.'),
      );
    }, remaining);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

class ReflectionSession {
  private readonly call: grpc.ClientDuplexStream<Buffer, Buffer>;
  private readonly responses: Buffer[] = [];
  private waiter:
    | { resolve: (value: Buffer) => void; reject: (error: Error) => void }
    | null = null;
  private failure: Error | null = null;

  constructor(call: grpc.ClientDuplexStream<Buffer, Buffer>) {
    this.call = call;
    call.on('data', (data: Buffer) => {
      const response = Buffer.isBuffer(data) ? data : Buffer.from(data as Uint8Array);
      if (this.waiter) {
        const waiter = this.waiter;
        this.waiter = null;
        waiter.resolve(response);
      } else {
        this.responses.push(response);
      }
    });
    call.on('error', (error: grpc.ServiceError) => {
      this.fail(rpcError(error));
    });
    call.on('end', () => {
      this.fail(
        new GrpcReflectionException(
          'The reflection stream ended before the server replied.',
        ),
      );
    });
    call.on('close', () => {
      this.fail(
        new GrpcReflectionException(
          'The reflection stream closed before the server replied.',
        ),
      );
    });
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    const waiter = this.waiter;
    this.waiter = null;
    if (waiter) waiter.reject(error);
  }

  send(request: Uint8Array): Promise<Buffer> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.responses.length > 0) {
      return Promise.resolve(this.responses.shift()!);
    }
    return new Promise<Buffer>((resolve, reject) => {
      const waiter = { resolve, reject };
      this.waiter = waiter;
      try {
        this.call.write(Buffer.from(request), (error?: Error | null) => {
          if (error && this.waiter === waiter) {
            this.waiter = null;
            reject(rpcError(error));
          }
        });
      } catch (error) {
        if (this.waiter === waiter) this.waiter = null;
        reject(rpcError(error));
      }
    });
  }

  close(): void {
    try {
      this.call.cancel();
    } catch {
      // ignore
    }
  }
}

interface OpenedReflection {
  session: ReflectionSession;
  services: string[];
}

async function openReflectionSession(
  client: grpc.Client,
  path: string,
  metadata: grpc.Metadata,
  deadlineMs: number,
): Promise<OpenedReflection> {
  const call = client.makeBidiStreamRequest<Buffer, Buffer>(
    path,
    (value) => value,
    (value) => value,
    metadata,
    { deadline: new Date(deadlineMs) },
  );
  const session = new ReflectionSession(call);
  try {
    const response = parseReflectionResponse(
      await withDeadline(session.send(encodeReflectionListServicesRequest()), deadlineMs),
    );
    if (response.kind === 'error') {
      throw reflectionResponseError(response.code, response.message);
    }
    if (response.kind !== 'listServices') {
      throw new GrpcReflectionException(
        'The server returned an unexpected gRPC reflection response.',
      );
    }
    return { session, services: response.services };
  } catch (error) {
    session.close();
    throw error;
  }
}

export interface ReflectGrpcOptions extends GrpcReflectionParams {
  /** Optional PEM roots for tests or private CAs; defaults to system roots. */
  rootCertPem?: string | Buffer;
}

/**
 * Fetch the service/method catalog and complete .proto schema from a gRPC
 * server's reflection service (v1, falling back to v1alpha).
 */
export async function reflectGrpcServer(
  options: ReflectGrpcOptions,
): Promise<GrpcReflectionResult> {
  const target = parseGrpcReflectionTarget(options.target, options.tls ?? true);
  const requestedTimeout = Number(options.timeoutMs ?? DEFAULT_REFLECTION_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(requestedTimeout)
    ? Math.min(MAX_REFLECTION_TIMEOUT_MS, Math.max(1, Math.trunc(requestedTimeout)))
    : DEFAULT_REFLECTION_TIMEOUT_MS;
  const deadlineMs = Date.now() + timeoutMs;
  const metadata = buildMetadata(options.metadata);

  const credentials = target.secure
    ? options.rootCertPem
      ? grpc.credentials.createSsl(Buffer.from(options.rootCertPem))
      : grpc.credentials.createSsl()
    : grpc.credentials.createInsecure();
  const client = new grpc.Client(target.address, credentials, {
    'grpc.max_receive_message_length': 64 * 1024 * 1024,
    'grpc.max_send_message_length': 16 * 1024 * 1024,
  });

  let session: ReflectionSession | null = null;
  let reflectionVersion: GrpcReflectionVersion = 'v1';
  let listedServices: string[] = [];
  try {
    for (const candidate of REFLECTION_PATHS) {
      try {
        const opened = await openReflectionSession(
          client,
          candidate.path,
          metadata,
          deadlineMs,
        );
        session = opened.session;
        listedServices = opened.services;
        reflectionVersion = candidate.version;
        break;
      } catch (error) {
        const code = error instanceof ReflectionRpcError ? error.grpcCode : undefined;
        if (code === grpc.status.UNIMPLEMENTED) continue;
        throw error;
      }
    }
    if (!session) {
      throw new GrpcReflectionException(
        'Server does not expose gRPC reflection (UNIMPLEMENTED on both v1 and v1alpha).',
      );
    }

    const appServices = listedServices.filter(
      (name) => !name.startsWith('grpc.reflection.'),
    );
    if (appServices.length === 0) {
      throw new GrpcReflectionException(
        'The server returned no services from gRPC reflection.',
      );
    }

    const descriptors = new Map<string, Uint8Array>();
    const dependencyQueue: string[] = [];
    const queuedDependencies = new Set<string>();

    const addDescriptor = (bytes: Uint8Array): void => {
      const summary = summarizeGrpcDescriptor(bytes);
      if (!summary.name) {
        throw new GrpcReflectionException('Reflection returned an unnamed file descriptor.');
      }
      if (descriptors.has(summary.name)) return;
      descriptors.set(summary.name, bytes);
      for (const dependency of summary.dependencies) {
        if (descriptors.has(dependency) || queuedDependencies.has(dependency)) {
          continue;
        }
        queuedDependencies.add(dependency);
        dependencyQueue.push(dependency);
      }
    };

    const request = async (requestBytes: Uint8Array): Promise<GrpcReflectionResponse> => {
      const raw = await withDeadline(session!.send(requestBytes), deadlineMs);
      return parseReflectionResponse(raw);
    };

    for (const symbol of appServices) {
      const response = await request(
        encodeReflectionFileContainingSymbolRequest(symbol),
      );
      if (response.kind === 'error') {
        const detail = response.message.trim();
        throw new ReflectionRpcError(
          `Server reflection could not describe service "${symbol}" (${statusName(
            response.code,
          )})${detail ? `: ${detail}` : '.'}`,
          response.code,
        );
      }
      if (response.kind !== 'fileDescriptors' || response.files.length === 0) {
        throw new GrpcReflectionException(
          `The server returned no descriptor for service "${symbol}".`,
        );
      }
      for (const file of response.files) addDescriptor(file);
    }

    while (dependencyQueue.length > 0) {
      const dependency = dependencyQueue.shift()!;
      if (descriptors.has(dependency)) continue;
      const response = await request(
        encodeReflectionFileByFilenameRequest(dependency),
      );
      if (response.kind === 'error') {
        if (
          response.code === grpc.status.NOT_FOUND &&
          isBuiltinWellKnownProtoFile(dependency)
        ) {
          continue;
        }
        const detail = response.message.trim();
        throw new ReflectionRpcError(
          `Reflection did not return dependency "${dependency}" (${statusName(
            response.code,
          )})${detail ? `: ${detail}` : '.'}`,
          response.code,
        );
      }
      if (response.kind !== 'fileDescriptors' || response.files.length === 0) {
        if (isBuiltinWellKnownProtoFile(dependency)) continue;
        throw new GrpcReflectionException(
          `Reflection did not return a descriptor for dependency "${dependency}".`,
        );
      }
      for (const file of response.files) addDescriptor(file);
      if (!descriptors.has(dependency) && !isBuiltinWellKnownProtoFile(dependency)) {
        throw new GrpcReflectionException(
          `Reflection did not return a descriptor named "${dependency}".`,
        );
      }
    }

    const built = buildProtoSourceFromDescriptors([...descriptors.values()]);
    const byName = new Map(built.services.map((service) => [service.name, service]));
    const services: GrpcReflectedService[] = [];
    for (const name of appServices) {
      const service = byName.get(name);
      if (service) services.push(service);
    }
    if (services.length === 0) {
      throw new GrpcReflectionException(
        'Reflection descriptors did not define any requested services.',
      );
    }
    return {
      target: target.label,
      secure: target.secure,
      reflectionVersion,
      files: built.files,
      protoSource: built.source,
      services,
    };
  } finally {
    session?.close();
    client.close();
  }
}
