import type { ExchangeRow, Header } from '@shared/contract';

export interface HeaderDraftRow {
  id: string;
  capturedIndex?: number;
  capturedName?: string;
  capturedValue?: string;
  name: string;
  value: string;
  enabled: boolean;
}

export interface HeaderReplayOverrides {
  headers?: Header[];
  removeHeaders?: string[];
}

export function seedHeaderDraft(headers: Header[]): HeaderDraftRow[] {
  return headers.map((header, index) => ({
    id: `captured-${index}-${header.name}`,
    capturedIndex: index,
    capturedName: header.name,
    capturedValue: header.value,
    name: header.name,
    value: header.value,
    enabled: true,
  }));
}

export function headerDraftKey(headers: Header[]): string {
  return headers.map((header) => `${header.name}\u0000${header.value}`).join('\u0001');
}

/** Count user edits compared to the captured request headers. */
export function countHeaderDraftChanges(
  row: ExchangeRow,
  drafts: HeaderDraftRow[],
): number {
  let changes = 0;
  const byIndex = new Map<number, HeaderDraftRow>();
  for (const draft of drafts) {
    if (draft.capturedIndex !== undefined) byIndex.set(draft.capturedIndex, draft);
  }
  for (let index = 0; index < row.requestHeaders.length; index += 1) {
    const captured = row.requestHeaders[index];
    const draft = byIndex.get(index);
    if (!draft || !draft.enabled) {
      changes += 1;
    } else if (
      draft.name.trim() !== captured.name ||
      draft.value !== captured.value
    ) {
      changes += 1;
    }
  }
  for (const draft of drafts) {
    if (draft.capturedIndex === undefined && draft.enabled && (draft.name.trim() || draft.value)) {
      changes += 1;
    }
  }
  return changes;
}

export function buildHeaderDraftOverrides(
  row: ExchangeRow,
  drafts: HeaderDraftRow[],
): HeaderReplayOverrides {
  if (countHeaderDraftChanges(row, drafts) === 0) return {};
  // Rebuild the whole request header list when anything changed so renamed,
  // disabled, added and removed headers all apply consistently.
  const removeHeaders = Array.from(
    new Set(row.requestHeaders.map((header) => header.name)),
  );
  const headers: Header[] = [];
  for (const draft of drafts) {
    if (!draft.enabled) continue;
    const name = draft.name.trim();
    if (!name) continue;
    headers.push({ name, value: draft.value });
  }
  return { headers, removeHeaders };
}
