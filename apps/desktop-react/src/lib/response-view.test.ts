import { describe, expect, it } from 'vitest';
import {
  RESPONSE_TEXT_FORMAT_MAX_CHARS,
  RESPONSE_TEXT_SAFETY_MAX_CHARS,
  SYNTAX_TOKEN_COLORS,
  buildResponseTextLines,
  computeVirtualLineWindow,
  countSearchMatches,
  createResponseTextLineSource,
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

  it('builds numbered lines with filtering and highlights large bodies', () => {
    const filtered = buildResponseTextLines(
      '{"a": 1}\n{"b": 2}',
      'json',
      'b',
      true,
    );
    expect(filtered).toHaveLength(1);
    expect(filtered![0].tokens.map((token) => token.text).join('')).toBe('{"b": 2}');
    expect(filtered![0].tokens.some((token) => token.matched && token.text === 'b')).toBe(true);

    expect(buildResponseTextLines('', 'json')).toEqual([]);

    // > 192 KB and > 3,000 numbered lines stay highlighted instead of falling
    // back to plain text.
    const row = '{"key":"value-value-value-value-value"}';
    const large = Array.from({ length: 5_500 }, () => row).join('\n');
    expect(large.length).toBeGreaterThan(192 * 1024);
    const largeLines = buildResponseTextLines(large, 'json');
    expect(largeLines).not.toBeNull();
    expect(largeLines).toHaveLength(5_500);
    const lineTokens = largeLines![4_000].tokens;
    expect(lineTokens.some((token) => token.kind === 'key' && token.text === '"key"')).toBe(true);
    expect(lineTokens.some((token) => token.kind === 'string')).toBe(true);

    // 20k+ lines are numbered and tokenized lazily through the line source.
    const manyLines = Array.from({ length: 20_500 }, (_, index) => `line ${index}`).join('\n');
    const source = createResponseTextLineSource(manyLines, 'text');
    expect(source).not.toBeNull();
    expect(source!.lineCount).toBe(20_500);
    expect(source!.lineText(20_499)).toBe('line 20499');
    expect(source!.lineTokens(20_499)).toEqual([
      { kind: 'plain', text: 'line 20499', matched: false },
    ]);
    const numbered = buildResponseTextLines(manyLines, 'text');
    expect(numbered).toHaveLength(20_500);
    expect(numbered![20_499].tokens.map((token) => token.text).join('')).toBe('line 20499');

    // Search highlighting works through the lazy source on later lines.
    const searched = createResponseTextLineSource('a\nneedle here\nb', 'text', 'needle')!;
    expect(searched.lineTokens(1).some((token) => token.matched && token.text === 'needle')).toBe(true);
    expect(searched.lineTokens(2)).toEqual([
      { kind: 'plain', text: 'b', matched: false },
    ]);

    // Guard rails only refuse pathological inputs, with an overridable ceiling.
    expect(RESPONSE_TEXT_SAFETY_MAX_CHARS).toBeGreaterThan(128 * 1024 * 1024);
    expect(RESPONSE_TEXT_FORMAT_MAX_CHARS).toBeGreaterThan(1024 * 1024);
    expect(buildResponseTextLines('0123456789', 'text', '', false, { maxChars: 5 })).toBeNull();
  });

  it('chunks very long lines into lazy virtual rows with original line numbers', () => {
    const longLine = 'abcdefghij'.repeat(1_000);
    const source = createResponseTextLineSource(
      `${longLine}\nshort`,
      'text',
      '',
      false,
      { longLineChars: 2_048 },
    )!;
    expect(source.logicalLineCount).toBe(2);
    expect(source.lineCount).toBe(6);
    expect(source.lineText(0)).toHaveLength(2_048);
    expect(source.lineNumber(0)).toBe(1);
    expect(source.lineNumber(4)).toBe(1);
    expect(source.lineNumber(5)).toBe(2);
    expect(source.lineText(5)).toBe('short');
    const rebuilt = Array.from({ length: 5 }, (_, index) =>
      source.lineText(index),
    ).join('');
    expect(rebuilt).toBe(longLine);
    expect(source.lineTokens(0)[0].text).toHaveLength(2_048);
    // Filtering maps selected lines back to their original line numbers.
    const filtered = createResponseTextLineSource(
      'first\nsecond\nthird',
      'text',
      'THIRD',
      true,
    )!;
    expect(filtered.logicalLineCount).toBe(3);
    expect(filtered.lineCount).toBe(1);
    expect(filtered.lineText(0)).toBe('third');
    expect(filtered.lineNumber(0)).toBe(3);
  });

  it('resumes cross-line highlighting from checkpoints on backward jumps', () => {
    const lines = Array.from({ length: 700 }, (_, index) => {
      if (index === 0) return '/* start';
      if (index === 699) return 'end */ const x = 1;';
      return `const v${index} = ${index};`;
    });
    const source = createResponseTextLineSource(lines.join('\n'), 'javascript')!;
    expect(
      source.lineTokens(699).some((token) => token.kind === 'keyword' && token.text === 'const'),
    ).toBe(true);
    const backward = source.lineTokens(400);
    expect(backward.length).toBeGreaterThan(0);
    expect(backward.every((token) => token.kind === 'comment')).toBe(true);
    expect(
      source.lineTokens(699).some((token) => token.kind === 'keyword' && token.text === 'const'),
    ).toBe(true);
  });

  it('counts matches in large bodies without allocating a lowercase copy', () => {
    const large = 'needle '.repeat(320_000);
    expect(large.length).toBeGreaterThan(2 * 1024 * 1024);
    expect(countSearchMatches(large, 'NEEDLE')).toBe(320_000);
  });

  it('carries cross-line syntax state in the lazy line tokenizers', () => {
    const markdown = createResponseTextLineSource('```\nconst x = 1\n```\nafter', 'markdown')!;
    expect(markdown.lineTokens(1).every((token) => token.kind === 'code')).toBe(true);
    expect(markdown.lineTokens(3).some((token) => token.kind === 'plain')).toBe(true);

    const js = createResponseTextLineSource('/* start\nstill comment\nend */ const x = 1;', 'javascript')!;
    expect(js.lineTokens(1).every((token) => token.kind === 'comment')).toBe(true);
    expect(js.lineTokens(2).some((token) => token.kind === 'keyword' && token.text === 'const')).toBe(true);

    const css = createResponseTextLineSource('/* multi\nline */\n.card { color: red; }', 'css')!;
    expect(css.lineTokens(1).every((token) => token.kind === 'comment')).toBe(true);
    expect(css.lineTokens(2).some((token) => token.kind === 'selector' && token.text === 'card')).toBe(true);

    const markup = createResponseTextLineSource(
      '<!-- multi\nline -->\n<div\n  id="x">hi</div>',
      'html',
    )!;
    expect(markup.lineTokens(1).every((token) => token.kind === 'comment')).toBe(true);
    expect(markup.lineTokens(3).some((token) => token.kind === 'attr' && token.text === 'id')).toBe(true);
    expect(markup.lineTokens(3).some((token) => token.kind === 'plain' && token.text === 'hi')).toBe(true);

    const crlf = createResponseTextLineSource('a\r\nb', 'text')!;
    expect(crlf.lineCount).toBe(2);
    expect(crlf.lineText(0)).toBe('a');
    expect(crlf.lineText(1)).toBe('b');
  });
});

describe('response text virtualization helpers', () => {
  it('computes clamped virtual line windows with overscan', () => {
    expect(
      computeVirtualLineWindow({
        lineCount: 10_000,
        scrollTop: 0,
        viewportHeight: 400,
        estimatedLineHeight: 20,
        overscan: 4,
      }),
    ).toEqual({ startIndex: 0, endIndex: 24 });
    expect(
      computeVirtualLineWindow({
        lineCount: 10_000,
        scrollTop: 50_000,
        viewportHeight: 400,
        estimatedLineHeight: 20,
        overscan: 4,
      }),
    ).toEqual({ startIndex: 2_496, endIndex: 2_524 });
    expect(
      computeVirtualLineWindow({
        lineCount: 10,
        scrollTop: 100_000,
        viewportHeight: 400,
        estimatedLineHeight: 20,
        overscan: 3,
      }),
    ).toEqual({ startIndex: 6, endIndex: 10 });
    expect(
      computeVirtualLineWindow({
        lineCount: 0,
        scrollTop: 0,
        viewportHeight: 400,
        estimatedLineHeight: 20,
      }),
    ).toEqual({ startIndex: 0, endIndex: 0 });
    expect(
      computeVirtualLineWindow({
        lineCount: 100,
        scrollTop: -50,
        viewportHeight: 0,
        estimatedLineHeight: 20,
        overscan: 0,
      }),
    ).toEqual({ startIndex: 0, endIndex: 1 });
  });
});
