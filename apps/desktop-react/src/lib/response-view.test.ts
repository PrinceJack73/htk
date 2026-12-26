import { describe, expect, it } from 'vitest';
import {
  RESPONSE_TEXT_HIGHLIGHT_MAX_CHARS,
  RESPONSE_TEXT_MAX_NUMBERED_LINES,
  SYNTAX_TOKEN_COLORS,
  buildResponseTextLines,
  countSearchMatches,
  detectResponseTextFormat,
  filterTextLines,
  formatCss,
  formatJavascript,
  formatMarkup,
  formatResponseText,
  highlightLineTokens,
  splitSyntaxLines,
  tokenizeResponseText,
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

  it('formats HTML/XML, CSS and JavaScript when selected', () => {
    expect(formatMarkup('<root><item>one</item><br></root>')).toBe(
      '<root>\n  <item>\n    one\n  </item>\n  <br>\n</root>',
    );
    expect(formatCss('body{color:red;margin:0}')).toBe(
      'body {\n  color:red;\n  margin:0\n}',
    );
    expect(formatJavascript('function f(){return 1;}')).toContain('function f() {');
    expect(formatJavascript('function f(){return 1;}')).toContain('return 1;');
    expect(formatResponseText('<a><b>x</b></a>', 'xml').text).toContain('  <b>');
  });

  it('counts and filters search matches', () => {
    expect(countSearchMatches('Alpha alpha ALPHA', 'alpha')).toBe(3);
    expect(countSearchMatches('alpha', '')).toBe(0);
    expect(filterTextLines('one\ntwo\none more', 'ONE')).toBe('one\none more');
  });
});


describe('response syntax highlighting', () => {
  it('tokenizes JSON with the tree field colors', () => {
    const source = '{\n  "name": "Ada",\n  "age": 36,\n  "active": true,\n  "note": null\n}';
    const tokens = tokenizeResponseText(source, 'json');
    expect(tokens.map((token) => token.text).join('')).toBe(source);
    const find = (text: string) => tokens.find((token) => token.text === text);
    expect(find('"name"')?.kind).toBe('key');
    expect(find('"Ada"')?.kind).toBe('string');
    expect(find('36')?.kind).toBe('number');
    expect(find('true')?.kind).toBe('boolean');
    expect(find('null')?.kind).toBe('null');
    expect(SYNTAX_TOKEN_COLORS.key).toBe('var(--htk-info)');
    expect(SYNTAX_TOKEN_COLORS.string).toBe('var(--htk-signal)');
    expect(SYNTAX_TOKEN_COLORS.number).toBe('var(--htk-warn)');
    expect(SYNTAX_TOKEN_COLORS.boolean).toBe('var(--htk-method-patch)');
    expect(SYNTAX_TOKEN_COLORS.null).toBe('var(--htk-text-tertiary)');
  });

  it('tokenizes HTML/XML markup without changing text', () => {
    const source = '<!-- hi --><a href="x">link &amp; text</a>';
    const tokens = tokenizeResponseText(source, 'html');
    expect(tokens.map((token) => token.text).join('')).toBe(source);
    expect(tokens).toContainEqual({ kind: 'comment', text: '<!-- hi -->' });
    expect(tokens).toContainEqual({ kind: 'tag', text: 'a' });
    expect(tokens).toContainEqual({ kind: 'attr', text: 'href' });
    expect(tokens).toContainEqual({ kind: 'string', text: '"x"' });
    const xml = '<?xml version="1.0"?><root><item id="1">one</item></root>';
    const xmlTokens = tokenizeResponseText(xml, 'xml');
    expect(xmlTokens.map((token) => token.text).join('')).toBe(xml);
    expect(xmlTokens).toContainEqual({ kind: 'meta', text: '<?xml version="1.0"?>' });
    expect(xmlTokens).toContainEqual({ kind: 'tag', text: 'root' });
  });

  it('tokenizes CSS, JavaScript, YAML, markdown and plain fallback', () => {
    const css = '/* c */\n.card { color: red; width: 12px; }';
    const cssTokens = tokenizeResponseText(css, 'css');
    expect(cssTokens.map((token) => token.text).join('')).toBe(css);
    expect(cssTokens).toContainEqual({ kind: 'comment', text: '/* c */' });
    expect(cssTokens).toContainEqual({ kind: 'selector', text: 'card' });
    expect(cssTokens).toContainEqual({ kind: 'property', text: 'color' });
    expect(cssTokens).toContainEqual({ kind: 'keyword', text: 'red' });
    expect(cssTokens).toContainEqual({ kind: 'number', text: '12px' });

    const js = 'const s = "hi"; // note\nfunction f() { return 3; }';
    const jsTokens = tokenizeResponseText(js, 'javascript');
    expect(jsTokens.map((token) => token.text).join('')).toBe(js);
    expect(jsTokens).toContainEqual({ kind: 'keyword', text: 'const' });
    expect(jsTokens).toContainEqual({ kind: 'string', text: '"hi"' });
    expect(jsTokens).toContainEqual({ kind: 'comment', text: '// note' });
    expect(jsTokens).toContainEqual({ kind: 'keyword', text: 'function' });
    expect(jsTokens).toContainEqual({ kind: 'number', text: '3' });

    const yaml = '# comment\nname: Ada\nage: 36\nactive: true\nmissing: null';
    const yamlTokens = tokenizeResponseText(yaml, 'yaml');
    expect(yamlTokens.map((token) => token.text).join('')).toBe(yaml);
    expect(yamlTokens).toContainEqual({ kind: 'comment', text: '# comment' });
    expect(yamlTokens).toContainEqual({ kind: 'key', text: 'name' });
    expect(yamlTokens).toContainEqual({ kind: 'string', text: 'Ada' });
    expect(yamlTokens).toContainEqual({ kind: 'number', text: '36' });
    expect(yamlTokens).toContainEqual({ kind: 'boolean', text: 'true' });
    expect(yamlTokens).toContainEqual({ kind: 'null', text: 'null' });

    const markdown = '# Title\n- [link](https://x.test) and `code`\n```\nraw\n```';
    const mdTokens = tokenizeResponseText(markdown, 'markdown');
    expect(mdTokens.map((token) => token.text).join('')).toBe(markdown);
    expect(mdTokens).toContainEqual({ kind: 'heading', text: '# Title' });
    expect(mdTokens).toContainEqual({ kind: 'link', text: '[link](https://x.test)' });
    expect(mdTokens).toContainEqual({ kind: 'code', text: '`code`' });
    expect(mdTokens).toContainEqual({ kind: 'code', text: 'raw' });

    expect(tokenizeResponseText('plain <text>', 'text')).toEqual([
      { kind: 'plain', text: 'plain <text>' },
    ]);
  });

  it('splits tokens into lines and highlights search matches across tokens', () => {
    const tokens = tokenizeResponseText('{"a":1}\n{"b":2}', 'json');
    const lines = splitSyntaxLines(tokens);
    expect(lines.map((line) => line.map((token) => token.text).join(''))).toEqual([
      '{"a":1}',
      '{"b":2}',
    ]);
    const highlighted = highlightLineTokens(
      [
        { kind: 'key', text: '"a"' },
        { kind: 'punctuation', text: ': ' },
        { kind: 'string', text: '"bc"' },
      ],
      ': "b',
    );
    expect(
      highlighted
        .filter((token) => token.matched)
        .map((token) => token.text)
        .join(''),
    ).toBe(': "b');
    expect(highlighted[0].kind).toBe('key');
  });

  it('builds numbered lines with filtering and caps huge text', () => {
    const filtered = buildResponseTextLines(
      '{"a": 1}\n{"b": 2}',
      'json',
      'b',
      true,
    );
    expect(filtered).toHaveLength(1);
    expect(filtered![0].tokens.map((token) => token.text).join('')).toBe('{"b": 2}');
    expect(filtered![0].tokens.some((token) => token.matched && token.text === 'b')).toBe(true);

    const huge = 'x'.repeat(RESPONSE_TEXT_HIGHLIGHT_MAX_CHARS + 1);
    expect(buildResponseTextLines(huge, 'text')).toBeNull();
    const tooManyLines = Array.from(
      { length: RESPONSE_TEXT_MAX_NUMBERED_LINES + 1 },
      () => 'a',
    ).join('\n');
    expect(buildResponseTextLines(tooManyLines, 'text')).toBeNull();
    expect(buildResponseTextLines('', 'json')).toEqual([]);
  });
});
