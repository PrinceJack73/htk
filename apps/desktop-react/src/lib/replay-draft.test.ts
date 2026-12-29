import { describe, expect, it } from 'vitest';
import type { ExchangeRow } from '@shared/contract';
import {
  buildHeaderDraftOverrides,
  countHeaderDraftChanges,
  seedHeaderDraft,
  type HeaderDraftRow,
} from './replay-draft';

const row = {
  id: 'ex-1',
  requestHeaders: [
    { name: 'Authorization', value: 'Bearer old' },
    { name: 'Accept', value: 'application/json' },
  ],
} as ExchangeRow;

describe('replay header drafts', () => {
  it('returns no overrides until something changes', () => {
    const draft = seedHeaderDraft(row.requestHeaders);
    expect(countHeaderDraftChanges(row, draft)).toBe(0);
    expect(buildHeaderDraftOverrides(row, draft)).toEqual({});
  });

  it('replaces the captured header list with value edits, renames and additions', () => {
    const draft = seedHeaderDraft(row.requestHeaders);
    draft[0] = { ...draft[0], value: 'Bearer new' };
    draft[1] = { ...draft[1], name: 'X-Accept' };
    draft.push({ id: 'new-0', name: 'X-Trace', value: '123', enabled: true });

    expect(countHeaderDraftChanges(row, draft)).toBe(3);
    expect(buildHeaderDraftOverrides(row, draft)).toEqual({
      removeHeaders: ['Authorization', 'Accept'],
      headers: [
        { name: 'Authorization', value: 'Bearer new' },
        { name: 'X-Accept', value: 'application/json' },
        { name: 'X-Trace', value: '123' },
      ],
    });
  });

  it('drops disabled and removed rows and ignores empty new rows', () => {
    const draft: HeaderDraftRow[] = seedHeaderDraft(row.requestHeaders);
    draft[0] = { ...draft[0], enabled: false };
    draft.push({ id: 'new-empty', name: '   ', value: '', enabled: true });
    draft.push({ id: 'new-off', name: 'X-Off', value: '1', enabled: false });
    expect(countHeaderDraftChanges(row, draft)).toBe(1);
    expect(buildHeaderDraftOverrides(row, draft)).toEqual({
      removeHeaders: ['Authorization', 'Accept'],
      headers: [{ name: 'Accept', value: 'application/json' }],
    });

    const cleared = seedHeaderDraft(row.requestHeaders).filter(
      (item) => item.capturedIndex !== 1,
    );
    expect(buildHeaderDraftOverrides(row, cleared)).toEqual({
      removeHeaders: ['Authorization', 'Accept'],
      headers: [{ name: 'Authorization', value: 'Bearer old' }],
    });
  });
});
