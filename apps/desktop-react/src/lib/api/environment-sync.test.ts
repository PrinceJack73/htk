import { describe, expect, it } from 'vitest';
import {
  adoptOutsideChanges,
  environmentTexts,
  mergeVariableDraft,
  newApiVariable,
  type ApiEnvironmentModel,
} from './environments';

const row = (id: string, value: string, secret = false) =>
  newApiVariable({ id, key: id, value, secret });
const env = (id: string, ...variables: ReturnType<typeof row>[]): ApiEnvironmentModel => ({
  id,
  name: id,
  variables,
});

describe('environments changed by an AI tool', () => {
  it('takes over changed and new ones only', () => {
    const before = [env('a', row('url', 'old')), env('b', row('x', '1'))];
    const seen = environmentTexts(before);
    expect(adoptOutsideChanges(before, before, seen)).toBe(before);

    const stored = [env('a', row('url', 'new')), before[1], env('c')];
    const next = adoptOutsideChanges(before, stored, seen);
    expect(next.map((item) => item.id)).toEqual(['a', 'b', 'c']);
    expect(next[0].variables[0].value).toBe('new');
    expect(next[1]).toBe(before[1]);
  });

  it('keeps what only this window changed or deleted', () => {
    const stored = [env('a', row('url', 'old')), env('b')];
    const seen = environmentTexts(stored);
    const current = [env('a', row('url', 'set by a script'))];
    expect(adoptOutsideChanges(current, stored, seen)).toBe(current);
  });

  it('merges into an open editor without losing typing', () => {
    const base = [row('url', 'old'), row('mine', '1'), row('gone', 'x')];
    const draft = [row('url', 'old'), row('mine', 'typed'), row('gone', 'x'), row('added', 'y')];
    const latest = [row('url', 'new'), row('mine', '2'), row('ai', 'z')];
    expect(mergeVariableDraft(base, draft, latest).map((item) => [item.id, item.value])).toEqual([
      ['url', 'new'],
      ['mine', 'typed'],
      ['added', 'y'],
      ['ai', 'z'],
    ]);
  });

  it('clears a typed secret once it is saved', () => {
    const base = [row('key', '', true)];
    const saved = mergeVariableDraft(base, [row('key', 'typed', true)], [row('key', '', true)]);
    expect(saved[0].value).toBe('');
  });
});
