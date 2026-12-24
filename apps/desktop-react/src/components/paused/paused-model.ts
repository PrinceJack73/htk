/**
 * Paused exchange editor model and resolve-payload building.
 *
 * Mirrors the Flutter breakpoint panel:
 * - Headers/status/body edits are only sent on Continue.
 * - Abort sends `{ continueRequest: false }` with no overrides.
 * - An unchanged (or truncated preview) body is never re-sent, so the daemon
 *   keeps its buffered body.
 * - Status overrides only apply to response pauses and must be 100..599.
 */
import type { Header, PausedRequest, ResolvePausedParams } from '@shared/contract';
import {
  bytesToBase64,
  decodeStandardBase64,
  decodeUtf8,
  textToBase64,
} from '@/lib/rules-model';
import { isResponsePauseDirection } from '@/lib/pause-conditions';

export interface EditableHeaderRow {
  id: string;
  enabled: boolean;
  name: string;
  value: string;
}

export interface PausedDraft {
  statusText: string;
  headers: EditableHeaderRow[];
  bodyText: string;
  bodyEdited: boolean;
  bodyBase64Mode: boolean;
  /** Canonical bytes of the buffered body as originally received. */
  loadedBodyBase64: string;
  /** Decoded baseline text when the original body was UTF-8 text. */
  loadedBodyText: string | null;
}

let headerRowCounter = 0;

export function newHeaderRow(
  partial: Partial<Omit<EditableHeaderRow, 'id'>> = {},
): EditableHeaderRow {
  headerRowCounter += 1;
  return {
    id: `hdr_${headerRowCounter}`,
    enabled: partial.enabled ?? true,
    name: partial.name ?? '',
    value: partial.value ?? '',
  };
}

export function isResponsePause(request: Pick<PausedRequest, 'direction'>): boolean {
  return isResponsePauseDirection(request.direction);
}

export function headerRowsFromHeaders(headers: Header[]): EditableHeaderRow[] {
  return headers.map((header) =>
    newHeaderRow({ enabled: true, name: header.name, value: header.value }),
  );
}

export function headersFromRows(rows: EditableHeaderRow[]): Header[] {
  const headers: Header[] = [];
  for (const row of rows) {
    if (!row.enabled) continue;
    const name = row.name.trim();
    if (name === '') continue;
    headers.push({ name, value: row.value.trim() });
  }
  return headers;
}

function bodyBytes(request: Pick<PausedRequest, 'bodyBase64'>): Uint8Array {
  return decodeStandardBase64(request.bodyBase64 ?? '') ?? new Uint8Array();
}

export function initialPausedDraft(request: PausedRequest): PausedDraft {
  const response = isResponsePause(request);
  const bytes = bodyBytes(request);
  let strictText: string | null = null;
  try {
    strictText = decodeUtf8(bytes, true);
  } catch {
    strictText = null;
  }
  // Response pauses with binary bodies open in base64 mode; request pauses
  // always start as UTF-8 text (mirroring Flutter).
  const bodyBase64Mode = response && strictText === null && bytes.length > 0;
  const looseText = decodeUtf8(bytes, false);
  const bodyText = bodyBase64Mode
    ? bytesToBase64(bytes)
    : response
      ? (strictText ?? '')
      : looseText;
  const loadedBodyText = bodyBase64Mode
    ? null
    : response
      ? (strictText ?? '')
      : looseText;
  return {
    statusText: response && request.status > 0 ? String(request.status) : '',
    headers: headerRowsFromHeaders(request.headers),
    bodyText,
    bodyEdited: false,
    bodyBase64Mode,
    loadedBodyBase64: bytesToBase64(bytes),
    loadedBodyText,
  };
}

export function setDraftBodyText(draft: PausedDraft, bodyText: string): PausedDraft {
  return { ...draft, bodyText, bodyEdited: true };
}

export function convertPausedBodyMode(
  draft: PausedDraft,
  toBase64: boolean,
): { draft: PausedDraft; error: string | null } {
  if (toBase64 === draft.bodyBase64Mode) return { draft, error: null };
  if (toBase64) {
    return {
      draft: {
        ...draft,
        bodyBase64Mode: true,
        bodyText: textToBase64(draft.bodyText),
      },
      error: null,
    };
  }
  const bytes = decodeStandardBase64(draft.bodyText);
  if (bytes === null) {
    return { draft, error: 'Body is not valid base64' };
  }
  return {
    draft: {
      ...draft,
      bodyBase64Mode: false,
      bodyText: decodeUtf8(bytes, false),
    },
    error: null,
  };
}

function encodeEditedBody(draft: PausedDraft): string | undefined {
  if (!draft.bodyEdited) return undefined;
  if (draft.bodyBase64Mode) {
    const bytes = decodeStandardBase64(draft.bodyText);
    if (bytes === null) throw new Error('Body is not valid base64');
    const canonical = bytesToBase64(bytes);
    if (canonical === draft.loadedBodyBase64) return undefined;
    return canonical;
  }
  if (draft.loadedBodyText !== null && draft.bodyText === draft.loadedBodyText) {
    return undefined;
  }
  return textToBase64(draft.bodyText);
}

/**
 * Build the exact `paused.resolve` payload for Continue or Abort.
 * Throws with a displayable message when an override is invalid.
 */
export function buildPausedResolvePayload(
  request: PausedRequest,
  draft: PausedDraft,
  continueRequest: boolean,
): ResolvePausedParams {
  if (!continueRequest) {
    return { id: request.id, continueRequest: false };
  }

  const headers = headersFromRows(draft.headers);
  let status: number | undefined;
  if (isResponsePause(request) && draft.statusText.trim() !== '') {
    const parsed = Number(draft.statusText.trim());
    if (!Number.isInteger(parsed) || parsed < 100 || parsed > 599) {
      throw new Error('Status must be 100..599');
    }
    status = parsed;
  }

  const bodyBase64 = encodeEditedBody(draft);
  const payload: ResolvePausedParams = {
    id: request.id,
    continueRequest: true,
    headers,
  };
  if (bodyBase64 !== undefined) payload.bodyBase64 = bodyBase64;
  if (status !== undefined) payload.status = status;
  return payload;
}

export function pausedPreviewBytes(request: Pick<PausedRequest, 'bodyBase64'>): number {
  return bodyBytes(request).length;
}

export function describePausedBodyNote(request: PausedRequest): string {
  const response = isResponsePause(request);
  const rule = request.ruleName || '—';
  const preview = pausedPreviewBytes(request);
  if (response) {
    if (request.bodyTruncated) {
      const limit =
        request.bodyLimitBytes > 0
          ? ` (pause_body_limit_bytes ${request.bodyLimitBytes})`
          : '';
      return `Response breakpoint · rule ${rule} · status ${request.status} · body truncated to ${preview} of ${request.bodyBytes} B${limit}`;
    }
    return `Response breakpoint · rule ${rule} · status ${request.status} · ${request.bodyBytes} B body`;
  }
  if (request.bodyTruncated) {
    return `Request breakpoint · rule ${rule} · body preview truncated to ${preview} of ${request.bodyBytes} B`;
  }
  return `Request breakpoint · rule ${rule} · ${request.bodyBytes} B body`;
}
