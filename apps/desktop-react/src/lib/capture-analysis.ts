/**
 * Capture analysis helpers: diagnosis, local-only explanation, response diff
 * and timeline segments. Ported from the Flutter pure helpers.
 */
import type { ExchangeRow, Header } from '@shared/contract';
import { formatBytes, splitUrl } from './format';
import { redactUrl } from './capture-share';

export type FindingSeverity = 'info' | 'warning' | 'error';

export interface ExchangeFinding {
  title: string;
  detail: string;
  severity: FindingSeverity;
}

function lowerHeaders(headers: Header[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const header of headers) {
    const key = header.name.toLowerCase();
    if (!map.has(key)) map.set(key, header.value);
  }
  return map;
}

function isLoopbackHost(host: string): boolean {
  const lower = host.toLowerCase();
  return (
    lower === 'localhost' ||
    lower.startsWith('localhost:') ||
    lower === '127.0.0.1' ||
    lower.startsWith('127.0.0.1:') ||
    lower === '::1' ||
    lower === '[::1]' ||
    lower.startsWith('[::1]') ||
    lower.startsWith('[::1]:')
  );
}

function looksLikeError(body: string): boolean {
  if (!body) return false;
  const lower = body.toLowerCase();
  return (
    lower.includes('"error"') ||
    lower.includes('"exception"') ||
    lower.includes('"failed"') ||
    lower.includes('stack trace')
  );
}

export function rowHostPathScheme(row: ExchangeRow): { host: string; path: string; scheme: string } {
  return splitUrl(row.url);
}

function absoluteUrl(row: ExchangeRow): string {
  if (row.url) return row.url;
  return '';
}

export function diagnoseExchange(row: ExchangeRow, responseBody = ''): ExchangeFinding[] {
  const findings: ExchangeFinding[] = [];
  const status = row.status;
  const request = lowerHeaders(row.requestHeaders);
  const response = lowerHeaders(row.responseHeaders);
  const { host, scheme } = rowHostPathScheme(row);

  if (status === 0) {
    findings.push({
      title: 'Request did not complete',
      detail:
        'No status was captured. Check the desktop connection and the upstream error shown in the row.',
      severity: 'warning',
    });
  } else if (status >= 500) {
    findings.push({
      title: `Server error (${status})`,
      detail:
        'The origin returned a server error. Check the response body and the origin logs; this is usually not a client-side bug.',
      severity: 'error',
    });
  } else if (status === 401 || status === 403) {
    const challenge = response.get('www-authenticate');
    findings.push({
      title: status === 401 ? 'Authentication required' : 'Forbidden',
      detail: challenge
        ? `Authentication challenge: ${challenge}`
        : 'The request was rejected. Check the Authorization header, token expiry and the account permissions.',
      severity: 'error',
    });
  } else if (status === 404) {
    findings.push({
      title: 'Endpoint not found',
      detail:
        'Check the path, base URL and API version. A proxy or gateway may also be rewriting the route.',
      severity: 'warning',
    });
  } else if (status === 429) {
    const retry = response.get('retry-after');
    findings.push({
      title: 'Rate limited',
      detail: retry
        ? `Retry after ${retry}.`
        : 'The origin is throttling requests. Add backoff or check the rate-limit headers.',
      severity: 'warning',
    });
  } else if (status >= 400) {
    findings.push({
      title: `Client error (${status})`,
      detail: 'The origin rejected the request. Check the body, query and headers against the API contract.',
      severity: 'warning',
    });
  }

  const location = response.get('location');
  if (status >= 300 && status < 400 && location) {
    let loops = false;
    try {
      const target = new URL(location, absoluteUrl(row) || undefined);
      const current = new URL(absoluteUrl(row));
      loops = target.pathname === current.pathname && target.host === current.host;
    } catch {
      loops = false;
    }
    findings.push({
      title: loops ? 'Redirect loop' : `Redirect (${status})`,
      detail: loops
        ? 'The response redirects to the same path. Check the server or your rules for a redirect loop.'
        : `Location: ${location}. The client will follow this automatically.`,
      severity: loops ? 'error' : 'info',
    });
  }

  const origin = request.get('origin');
  if (origin) {
    const allowOrigin = response.get('access-control-allow-origin');
    const allowCredentials = response.get('access-control-allow-credentials');
    if (!allowOrigin) {
      findings.push({
        title: 'CORS header missing',
        detail:
          'The request has an Origin header but the response has no Access-Control-Allow-Origin. A browser will block the response.',
        severity: 'warning',
      });
    } else if (allowOrigin === '*' && allowCredentials?.toLowerCase() === 'true') {
      findings.push({
        title: 'CORS wildcard with credentials',
        detail: 'Access-Control-Allow-Origin: * cannot be used with credentials. Echo the specific Origin instead.',
        severity: 'warning',
      });
    }
  }

  const setCookie = response.get('set-cookie');
  if (setCookie) {
    const lower = setCookie.toLowerCase();
    const https = scheme.toLowerCase() === 'https' || host.includes('://https');
    if (https && !lower.includes('secure')) {
      findings.push({
        title: 'Cookie missing Secure',
        detail: 'A Set-Cookie on HTTPS does not include Secure. The cookie can be sent over plain HTTP.',
        severity: 'warning',
      });
    }
    if (!lower.includes('httponly')) {
      findings.push({
        title: 'Cookie missing HttpOnly',
        detail:
          'The cookie is readable from JavaScript. Use HttpOnly for session cookies unless the client needs access.',
        severity: 'info',
      });
    }
    if (lower.includes('samesite=none') && !lower.includes('secure')) {
      findings.push({
        title: 'SameSite=None without Secure',
        detail: 'Browsers reject SameSite=None cookies that are not Secure.',
        severity: 'error',
      });
    }
  }

  const contentType = response.get('content-type') ?? '';
  const trimmed = responseBody.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    if (!contentType.toLowerCase().includes('json')) {
      findings.push({
        title: 'JSON body with a non-JSON content type',
        detail: contentType
          ? `Content-Type is "${contentType}" but the body looks like JSON.`
          : 'The response body looks like JSON but Content-Type is missing.',
        severity: 'info',
      });
    }
  }

  if (status >= 200 && status < 300 && looksLikeError(responseBody)) {
    findings.push({
      title: 'Error-shaped body with a success status',
      detail:
        'The body mentions an error or exception. Some APIs return errors inside 200 responses; check the application-level result.',
      severity: 'info',
    });
  }

  if (row.durationMs >= 1000) {
    findings.push({
      title: `Slow request (${row.durationMs} ms)`,
      detail: 'The request took over a second. Check the timeline for the phase that dominates.',
      severity: 'info',
    });
  }

  if (scheme.toLowerCase() === 'http' && !isLoopbackHost(host)) {
    findings.push({
      title: 'Plain HTTP to a remote host',
      detail: 'Traffic is not encrypted. Use HTTPS unless this is a local development endpoint.',
      severity: 'warning',
    });
  }

  return findings;
}

// ---------------------------------------------------------------------------
// Timeline
// ---------------------------------------------------------------------------

export type TimelinePhase = 'dns' | 'connect' | 'tls' | 'ttfb' | 'download' | 'total';

export interface TimelineSegment {
  label: string;
  ms: number;
  phase: TimelinePhase;
}

type RowWithOptionalTiming = ExchangeRow & {
  dnsMs?: number;
  connectMs?: number;
  tlsMs?: number;
  ttfbMs?: number;
  downloadMs?: number;
};

export function timelineSegments(row: ExchangeRow): TimelineSegment[] {
  const timed = row as RowWithOptionalTiming;
  const segments: TimelineSegment[] = [];
  if ((timed.dnsMs ?? 0) > 0) segments.push({ label: 'DNS', ms: timed.dnsMs ?? 0, phase: 'dns' });
  if ((timed.connectMs ?? 0) > 0) segments.push({ label: 'Connect', ms: timed.connectMs ?? 0, phase: 'connect' });
  if ((timed.tlsMs ?? 0) > 0) segments.push({ label: 'TLS', ms: timed.tlsMs ?? 0, phase: 'tls' });
  if ((timed.ttfbMs ?? 0) > 0) segments.push({ label: 'TTFB', ms: timed.ttfbMs ?? 0, phase: 'ttfb' });
  if ((timed.downloadMs ?? 0) > 0) segments.push({ label: 'Download', ms: timed.downloadMs ?? 0, phase: 'download' });
  if (segments.length > 0) return segments;
  if (row.durationMs <= 0) return [];
  return [{ label: 'Total', ms: row.durationMs, phase: 'total' }];
}

// ---------------------------------------------------------------------------
// Response diff
// ---------------------------------------------------------------------------

function headerDiff(previous: Header[], current: Header[]): string[] {
  const lines: string[] = [];
  const previousMap = new Map<string, Header>();
  for (const header of previous) {
    const key = header.name.toLowerCase();
    if (!previousMap.has(key)) previousMap.set(key, header);
  }
  const currentMap = new Map<string, Header>();
  for (const header of current) {
    const key = header.name.toLowerCase();
    if (!currentMap.has(key)) currentMap.set(key, header);
  }
  for (const [key, header] of previousMap) {
    const other = currentMap.get(key);
    if (!other) {
      lines.push(`- ${header.name}: ${header.value}`);
    } else if (other.value !== header.value) {
      lines.push(`- ${header.name}: ${header.value}`);
      lines.push(`+ ${other.name}: ${other.value}`);
    }
  }
  for (const [key, header] of currentMap) {
    if (!previousMap.has(key)) lines.push(`+ ${header.name}: ${header.value}`);
  }
  return lines;
}

function bodyDiff(previous: string, current: string, maxLines = 800): string {
  if (previous === current) return '(no body changes)';
  const left = previous === '' ? [''] : previous.split('\n');
  const right = current === '' ? [''] : current.split('\n');
  const truncated = left.length > maxLines || right.length > maxLines;
  const a = left.slice(0, maxLines);
  const b = right.slice(0, maxLines);
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: string[] = ['--- previous', '+++ current'];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      out.push(` ${a[i]}`);
      i += 1;
      j += 1;
    } else if (j < m && (i === n || dp[i][j + 1] >= dp[i + 1][j])) {
      out.push(`+${b[j]}`);
      j += 1;
    } else if (i < n) {
      out.push(`-${a[i]}`);
      i += 1;
    }
  }
  if (truncated) out.push(`… [diff truncated at ${maxLines} lines]`);
  return out.join('\n');
}

export function buildResponseDiff(options: {
  previous: ExchangeRow;
  current: ExchangeRow;
  previousBody?: string | null;
  currentBody?: string | null;
}): string {
  const { previous, current } = options;
  const out: string[] = [];
  out.push(
    `Previous: ${previous.method} ${splitUrl(previous.url).path || previous.url}  ${previous.status}  ${previous.durationMs} ms`,
  );
  out.push(
    `Current:  ${current.method} ${splitUrl(current.url).path || current.url}  ${current.status}  ${current.durationMs} ms`,
  );
  out.push('');
  if (previous.status !== current.status) out.push(`Status: ${previous.status} -> ${current.status}`);
  else out.push(`Status: ${current.status} (unchanged)`);
  const headerLines = headerDiff(previous.responseHeaders, current.responseHeaders);
  out.push('', 'Headers');
  if (headerLines.length === 0) out.push('(no header changes)');
  else out.push(headerLines.join('\n'));
  out.push('', 'Body');
  out.push(bodyDiff(options.previousBody ?? '', options.currentBody ?? ''));
  return `${out.join('\n')}\n`;
}

/** Nearest earlier row with the same method/host/path; else the previous row. */
export function findPreviousComparable(rows: ExchangeRow[], current: ExchangeRow): ExchangeRow | null {
  const currentIdx = rows.findIndex((row) => row.id === current.id);
  if (currentIdx < 0) return null;
  const sorted = [...rows].sort((a, b) => a.startedAtUnixMs - b.startedAtUnixMs);
  const idx = sorted.findIndex((row) => row.id === current.id);
  if (idx <= 0) return null;
  const currentParts = splitUrl(current.url);
  for (let i = idx - 1; i >= 0; i -= 1) {
    const row = sorted[i];
    if (row.method !== current.method) continue;
    const parts = splitUrl(row.url);
    if (parts.host === currentParts.host && parts.path === currentParts.path) return row;
  }
  return sorted[idx - 1];
}

// ---------------------------------------------------------------------------
// Local-only explainer
// ---------------------------------------------------------------------------

export interface ExchangeEvidence {
  label: string;
  value: string;
}

export interface ExchangeExplanation {
  headline: string;
  summary: string;
  likelyCause: string;
  evidence: ExchangeEvidence[];
  nextSteps: string[];
  findings: ExchangeFinding[];
  localOnly: true;
  toPlainText(): string;
  toPromptText(): string;
}

function primaryFinding(findings: ExchangeFinding[]): ExchangeFinding | null {
  for (const severity of ['error', 'warning', 'info'] as const) {
    for (const finding of findings) {
      if (finding.severity === severity) return finding;
    }
  }
  return null;
}

function safeFindingDetail(finding: ExchangeFinding, response: Map<string, string>): string {
  if (!finding.title.startsWith('Redirect')) return finding.detail;
  const location = response.get('location');
  if (!location) return finding.detail;
  const safe = redactUrl(location).value;
  if (finding.title === 'Redirect loop') {
    return `The response redirects to the same path (${safe}). Check the server or your rules for a redirect loop.`;
  }
  return `Location: ${safe}. The client will follow this automatically.`;
}

function healthyCause(status: number): string {
  if (status >= 200 && status < 300) {
    return 'Nothing in the captured status, headers or body points to a server or protocol problem. If the client still fails, the issue is likely in response parsing, schema validation or application state.';
  }
  return 'The capture contains too little information to name a cause. Check the status, timing and body panes for the first failing detail.';
}

export function explainExchange(row: ExchangeRow, responseBody = ''): ExchangeExplanation {
  const findings = diagnoseExchange(row, responseBody);
  const primary = primaryFinding(findings);
  const request = lowerHeaders(row.requestHeaders);
  const response = lowerHeaders(row.responseHeaders);
  const url = redactUrl(absoluteUrl(row)).value;
  const status = row.status;
  const outcome = status === 0 ? 'did not complete' : `returned ${status}`;
  const contentType = response.get('content-type');
  const timeline = timelineSegments(row);
  const slowest = timeline.length
    ? timeline.reduce((a, b) => (a.ms >= b.ms ? a : b))
    : null;

  const evidence: ExchangeEvidence[] = [
    { label: 'Request', value: `${row.method} ${url}` },
    { label: 'Outcome', value: status === 0 ? 'No response status' : `HTTP ${status}` },
    {
      label: 'Duration',
      value: `${row.durationMs} ms${slowest ? ` · slowest: ${slowest.label} (${slowest.ms} ms)` : ''}`,
    },
    { label: 'Protocol', value: row.httpVersion || 'not reported' },
    {
      label: 'Response type',
      value: contentType || 'not declared',
    },
  ];
  if (request.has('authorization')) {
    evidence.push({ label: 'Authorization', value: 'present (value not shown)' });
  }
  if (request.has('cookie')) {
    evidence.push({ label: 'Request cookie', value: 'present (value not shown)' });
  }
  if (response.has('set-cookie')) {
    evidence.push({ label: 'Set-Cookie', value: 'present (value not shown)' });
  }
  const retryAfter = response.get('retry-after');
  if (retryAfter) evidence.push({ label: 'Retry-After', value: retryAfter });
  const location = response.get('location');
  if (location) evidence.push({ label: 'Location', value: redactUrl(location).value });
  const allowOrigin = response.get('access-control-allow-origin');
  if (allowOrigin) evidence.push({ label: 'CORS allow origin', value: allowOrigin });
  evidence.push({
    label: 'Response body',
    value: responseBody.trim() ? `${responseBody.length} characters captured` : 'empty',
  });

  const headline =
    primary?.title ?? (status >= 200 && status < 300 ? 'No obvious issue detected' : 'Exchange captured');
  const summary = `${row.method} ${url} ${outcome} in ${row.durationMs} ms.${
    contentType ? ` Response type: ${contentType}.` : ''
  }`;

  const nextSteps: string[] = [];
  const addStep = (step: string) => {
    if (!nextSteps.includes(step) && nextSteps.length < 6) nextSteps.push(step);
  };
  if (status === 0) {
    addStep('Check the daemon connection and the upstream error shown on the row.');
    addStep('Retry the request once and compare the new row.');
  } else if (status >= 500) {
    addStep('Open the response body and look for an error code or request id.');
    addStep('Compare with a successful request to the same endpoint.');
    addStep('Check origin or gateway logs for the matching request id.');
  } else if (status === 401 || status === 403) {
    addStep('Inspect the Authorization header and JWT expiry in the Session section.');
    addStep('Confirm the account has permission for this route and tenant.');
    addStep('Replay with a known-good token or cookie to isolate the credential.');
  } else if (status === 404) {
    addStep('Verify the path, base URL and API version against the API contract.');
    addStep('Check whether a gateway or mock rule is rewriting the route.');
  } else if (status === 429) {
    addStep(
      retryAfter
        ? `Retry after ${retryAfter}; add backoff to the client.`
        : 'Read the rate-limit headers and add backoff.',
    );
  } else if (status >= 300 && status < 400) {
    addStep('Check the Location target and whether the client follows redirects.');
    addStep('Look for a redirect loop or an auth redirect that drops the body.');
  } else if (status >= 400) {
    addStep('Compare the request body, query and headers with the API contract.');
    addStep('Check validation errors in the response body.');
  }
  if ((primary?.title ?? '').includes('CORS') || findings.some((finding) => finding.title.includes('CORS'))) {
    addStep('Compare the request Origin with Access-Control-Allow-Origin.');
    addStep('If credentials are used, echo the exact Origin instead of *.');
  }
  if (row.durationMs >= 1000) addStep('Use the timeline to find the dominant phase before changing code.');
  if (splitUrl(row.url).scheme.toLowerCase() === 'http') {
    addStep('Repeat over HTTPS if this is not a local development endpoint.');
  }
  if (nextSteps.length === 0) {
    addStep('Send the request to the API client and replay it with one change.');
    addStep('Validate the response against the OpenAPI contract.');
    addStep('Add a regression test or mock from this captured exchange.');
  }

  const render = (includePrivacyFooter: boolean): string => {
    const lines: string[] = ['HTK local explanation', headline, '', summary, '', 'Likely cause', primary ? safeFindingDetail(primary, response) : healthyCause(status), '', 'Evidence'];
    for (const item of evidence) lines.push(`- ${item.label}: ${item.value}`);
    lines.push('', 'Next checks');
    nextSteps.forEach((step, index) => lines.push(`${index + 1}. ${step}`));
    if (includePrivacyFooter) {
      lines.push('', 'Generated locally by HTK from the captured request/response. No data left this Mac.');
    }
    return lines.join('\n').trimEnd();
  };

  return {
    headline,
    summary,
    likelyCause: primary ? safeFindingDetail(primary, response) : healthyCause(status),
    evidence,
    nextSteps,
    findings,
    localOnly: true,
    toPlainText: () => render(true),
    toPromptText: () => render(false),
  };
}

export function formatCaptureSize(row: ExchangeRow): string {
  return row.responseBodyBytes > 0 ? formatBytes(row.responseBodyBytes) : '—';
}
