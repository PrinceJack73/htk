import type { ApiSendResponse, ExchangeRow, Header } from '@shared/contract';
import type { RequestModel } from './api-model';
import { decodeBase64 } from './format';

export interface RequestResponseSizes {
  requestHeaders: number;
  requestCookies: number;
  requestBody: number;
  requestTotal: number;
  responseHeaders: number;
  responseCookies: number;
  responseBody: number;
  responseTotal: number;
}

export interface ResponseTimingInput {
  prepareMs?: number;
  socketMs?: number;
  dnsMs?: number;
  /** TCP connect duration. API responses use `tcpMs`; captures use `connectMs`. */
  connectMs?: number;
  tcpMs?: number;
  tlsMs?: number;
  ttfbMs?: number;
  downloadMs?: number;
  processMs?: number;
}

export interface TimingPhaseRow {
  id:
    | 'prepare'
    | 'socket'
    | 'dns'
    | 'connect'
    | 'tls'
    | 'ttfb'
    | 'download'
    | 'process';
  label: string;
  ms: number;
  color: string;
}

const textEncoder = new TextEncoder();

function textBytes(text: string): number {
  return text ? textEncoder.encode(text).length : 0;
}

function headerLineBytes(header: Header): number {
  if (!header.name) return 0;
  return textBytes(`${header.name}: ${header.value}\r\n`);
}

function partitionHeaderBytes(
  headers: Header[],
  cookieHeaderName: 'cookie' | 'set-cookie',
): { headers: number; cookies: number } {
  let headerBytes = 0;
  let cookieBytes = 0;
  for (const header of headers) {
    const bytes = headerLineBytes(header);
    if (header.name.toLowerCase() === cookieHeaderName) cookieBytes += bytes;
    else headerBytes += bytes;
  }
  return { headers: headerBytes, cookies: cookieBytes };
}

export function exchangeSizes(row: ExchangeRow): RequestResponseSizes {
  const request = partitionHeaderBytes(
    [...row.requestHeaders, ...row.requestTrailers],
    'cookie',
  );
  const response = partitionHeaderBytes(
    [...row.responseHeaders, ...row.trailers],
    'set-cookie',
  );
  const requestBody = Math.max(0, row.requestBodyBytes || 0);
  const responseBody = Math.max(0, row.responseBodyBytes || 0);
  return {
    requestHeaders: request.headers,
    requestCookies: request.cookies,
    requestBody,
    requestTotal: request.headers + request.cookies + requestBody,
    responseHeaders: response.headers,
    responseCookies: response.cookies,
    responseBody,
    responseTotal: response.headers + response.cookies + responseBody,
  };
}

function apiRequestBodyBytes(request: RequestModel): number {
  const body = request.body;
  switch (body.mode) {
    case 'none':
      return 0;
    case 'base64':
      return body.base64 ? decodeBase64(body.base64).length : 0;
    case 'multipart':
      return body.multipart
        .filter((field) => field.enabled)
        .reduce((total, field) => {
          const payload = field.isFile
            ? `${field.path}${field.filename}${field.contentType}`
            : field.value;
          return total + textBytes(`${field.name}: ${payload}\r\n`);
        }, 0);
    case 'graphql':
      return textBytes(body.text) + textBytes(body.graphqlVariables);
    case 'grpc':
    case 'json':
    case 'raw':
    default:
      return textBytes(body.text);
  }
}

export function apiResponseSizes(
  request: RequestModel,
  response: ApiSendResponse,
): RequestResponseSizes {
  const requestHeaderLines = request.headers
    .filter((header) => header.enabled && header.key.trim())
    .map((header) => ({ name: header.key, value: header.value }));
  const requestParts = partitionHeaderBytes(requestHeaderLines, 'cookie');
  const responseHeaders = response.headers.map((header) => ({
    name: header.name,
    value: header.value,
  }));
  const responseParts = partitionHeaderBytes(responseHeaders, 'set-cookie');
  const redirectCookies = response.redirectSetCookies.reduce(
    (total, header) =>
      total + textBytes(`set-cookie: ${header.value}\r\n`),
    0,
  );
  const responseTrailers = partitionHeaderBytes(response.trailers, 'set-cookie');
  const requestBody = apiRequestBodyBytes(request);
  const responseBody = response.bodyBase64
    ? decodeBase64(response.bodyBase64).length
    : 0;
  const responseHeaderTotal = responseParts.headers + responseTrailers.headers;
  const responseCookieTotal =
    responseParts.cookies + redirectCookies + responseTrailers.cookies;
  return {
    requestHeaders: requestParts.headers,
    requestCookies: requestParts.cookies,
    requestBody,
    requestTotal: requestParts.headers + requestParts.cookies + requestBody,
    responseHeaders: responseHeaderTotal,
    responseCookies: responseCookieTotal,
    responseBody,
    responseTotal: responseHeaderTotal + responseCookieTotal + responseBody,
  };
}

const TIMING_PHASES: {
  id: TimingPhaseRow['id'];
  label: string;
  color: string;
}[] = [
  { id: 'prepare', label: 'Prepare', color: 'var(--htk-info)' },
  { id: 'socket', label: 'Socket Initialization', color: 'var(--htk-method-patch)' },
  { id: 'dns', label: 'DNS Lookup', color: 'var(--htk-method-put)' },
  { id: 'connect', label: 'TCP Handshake', color: 'var(--htk-method-delete)' },
  { id: 'tls', label: 'SSL Handshake', color: 'var(--htk-signal)' },
  { id: 'ttfb', label: 'Waiting (TTFB)', color: 'var(--htk-signal)' },
  { id: 'download', label: 'Download', color: 'var(--htk-text-tertiary)' },
  { id: 'process', label: 'Process', color: 'var(--htk-info)' },
];

function positiveTiming(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

export function responseTimingPhases(
  totalMs: number,
  timing?: ResponseTimingInput,
): TimingPhaseRow[] {
  const source = timing ?? {};
  const total = positiveTiming(totalMs);
  const values: Record<TimingPhaseRow['id'], number> = {
    prepare: positiveTiming(source.prepareMs),
    socket: positiveTiming(source.socketMs),
    dns: positiveTiming(source.dnsMs),
    connect: positiveTiming(source.connectMs ?? source.tcpMs),
    tls: positiveTiming(source.tlsMs),
    ttfb: positiveTiming(source.ttfbMs),
    download: positiveTiming(source.downloadMs),
    process: positiveTiming(source.processMs),
  };
  const hasReportedTiming = Object.values(values).some((value) => value > 0);
  if (hasReportedTiming) {
    if (values.ttfb <= 0 && total > 0) {
      const others =
        values.prepare +
        values.socket +
        values.dns +
        values.connect +
        values.tls +
        values.download +
        values.process;
      values.ttfb = Math.max(0, total - others);
    }
  } else {
    values.ttfb = total;
  }
  return TIMING_PHASES.map((phase) => ({
    ...phase,
    ms: values[phase.id],
  }));
}

export function hasReportedTiming(timing?: ResponseTimingInput): boolean {
  if (!timing) return false;
  return Object.values(timing).some(
    (value) => typeof value === 'number' && Number.isFinite(value) && value > 0,
  );
}

export function totalTimingMs(
  timing: ResponseTimingInput | undefined,
  fallbackMs: number,
): number {
  if (!timing) return positiveTiming(fallbackMs);
  const sum =
    positiveTiming(timing.prepareMs) +
    positiveTiming(timing.socketMs) +
    positiveTiming(timing.dnsMs) +
    positiveTiming(timing.connectMs ?? timing.tcpMs) +
    positiveTiming(timing.tlsMs) +
    positiveTiming(timing.ttfbMs) +
    positiveTiming(timing.downloadMs) +
    positiveTiming(timing.processMs);
  return sum > 0 ? sum : positiveTiming(fallbackMs);
}

export function exchangeTiming(row: ExchangeRow): ResponseTimingInput {
  return {
    dnsMs: row.dnsMs,
    connectMs: row.connectMs,
    tlsMs: row.tlsMs,
    ttfbMs: row.ttfbMs,
    downloadMs: row.downloadMs,
  };
}
