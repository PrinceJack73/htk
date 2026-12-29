import { describe, expect, it } from 'vitest';
import { newApiVariable } from './environments';
import { storedVariableValue, variableTokens, withVariableValue } from './variables';

const create = (key: string, value: string) => newApiVariable({ key, value });

describe('variable tokens', () => {
  it('finds each name with its position and skips escaped ones', () => {
    const text = '{{host}}/\\{{raw}}/{{ id }}?a={{}}';
    expect(variableTokens(text).map((token) => [token.name, text.slice(token.start, token.end)])).toEqual([
      ['host', '{{host}}'],
      ['id', '{{ id }}'],
    ]);
    expect(variableTokens('no variables')).toEqual([]);
  });
});

describe('editing a variable', () => {
  const rows = [
    newApiVariable({ key: 'host', value: 'first' }),
    newApiVariable({ key: 'host', value: 'https://{{name}}.test' }),
    newApiVariable({ key: 'host', value: 'off', enabled: false }),
  ];

  it('reads and changes the row that is used when sending', () => {
    expect(storedVariableValue(rows, 'host')).toBe('https://{{name}}.test');
    const next = withVariableValue(rows, 'host', 'new', create);
    expect(next.map((row) => row.value)).toEqual(['first', 'new', 'off']);
    expect(next[1].id).toBe(rows[1].id);
    expect(rows[1].value).toBe('https://{{name}}.test');
  });

  it('adds a variable that does not exist', () => {
    const next = withVariableValue(rows, 'token', 'abc', create);
    expect(next).toHaveLength(4);
    expect(next[3]).toMatchObject({ key: 'token', value: 'abc', enabled: true, secret: false });
    expect(storedVariableValue(rows, 'token')).toBe('');
  });
});
