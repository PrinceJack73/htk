import { describe, expect, it } from 'vitest';
import {
  countSearchMatches,
  detectResponseTextFormat,
  filterTextLines,
  formatResponseText,
} from './response-view';

describe('response view formats', () => {
  it('auto-detects format from content type and text sniffing', () => {
    expect(detectResponseTextFormat('application/json', 'json', '{}')).toBe('json');
    expect(detectResponseTextFormat('text/html; charset=utf-8', 'html', '')).toBe('html');
    expect(detectResponseTextFormat('text/css', 'text', '')).toBe('css');
    expect(detectResponseTextFormat('text/markdown', 'text', '')).toBe('markdown');
    expect(detectResponseTextFormat('application/yaml', 'text', '')).toBe('yaml');
    expect(detectResponseTextFormat('', 'text', '{"a":1}')).toBe('json');
    expect(detectResponseTextFormat('text/plain', 'text', 'hello')).toBe('text');
  });

  it('pretty-prints JSON and converts YAML', () => {
    expect(formatResponseText('{"a":1}', 'json')).toEqual({
      text: '{\n  "a": 1\n}',
      warning: null,
    });
    expect(formatResponseText('not json', 'json').warning).toMatch(/Not valid JSON/);
    const yaml = formatResponseText('{"a":1,"b":true}', 'yaml');
    expect(yaml.warning).toBeNull();
    expect(yaml.text).toContain('a: 1');
    expect(yaml.text).toContain('b: true');
  });

  it('counts and filters search matches', () => {
    expect(countSearchMatches('Alpha alpha ALPHA', 'alpha')).toBe(3);
    expect(countSearchMatches('alpha', '')).toBe(0);
    expect(filterTextLines('one\ntwo\none more', 'ONE')).toBe('one\none more');
  });
});
