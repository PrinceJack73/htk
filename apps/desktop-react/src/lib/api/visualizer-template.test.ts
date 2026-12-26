import { describe, expect, it } from 'vitest';
import {
  buildVisualizerDocument,
  VISUALIZER_CSP,
  renderVisualizerTemplate,
} from './visualizer-template';

describe('visualizer template rendering', () => {
  it('escapes {{expr}} and leaves {{{expr}}} unescaped', () => {
    const result = renderVisualizerTemplate(
      '<p>{{name}}</p><div>{{{html}}}</div><span>{{& html}}</span>',
      {
        name: `<script>alert("xss" & 'quotes')</script>`,
        html: '<b>bold</b>',
      },
    );
    expect(result.error).toBeNull();
    expect(result.html).toBe(
      '<p>&lt;script&gt;alert(&quot;xss&quot; &amp; &#x27;quotes&#x27;)&lt;/script&gt;</p>' +
        '<div><b>bold</b></div><span><b>bold</b></span>',
    );
  });

  it('resolves nested paths, arrays, this, parent and @root', () => {
    const result = renderVisualizerTemplate(
      '{{user.profile.name}}|{{items[0].title}}|{{items.1.title}}|' +
        '{{#each items}}{{this.title}}:{{../title}}:{{@root.title}};{{/each}}',
      {
        title: 'Root',
        user: { profile: { name: 'Ada' } },
        items: [{ title: 'First' }, { title: 'Second' }],
      },
    );
    expect(result.error).toBeNull();
    expect(result.html).toBe(
      'Ada|First|Second|First:Root:Root;Second:Root:Root;',
    );
  });

  it('renders #if/#else, #unless and #with blocks', () => {
    const template =
      '{{#if ok}}yes{{else}}no{{/if}}/' +
      '{{#if missing}}bad{{else}}fallback{{/if}}/' +
      '{{#unless hidden}}visible{{else}}hidden{{/unless}}/' +
      '{{#with user}}{{name}} ({{age}}){{/with}}';
    const result = renderVisualizerTemplate(template, {
      ok: true,
      missing: '',
      hidden: false,
      user: { name: 'Ada', age: 36 },
    });
    expect(result.error).toBeNull();
    expect(result.html).toBe('yes/fallback/visible/Ada (36)');
  });

  it('iterates arrays and objects and exposes @index, @key, @first and @last', () => {
    const result = renderVisualizerTemplate(
      '{{#each list}}[{{@index}}:{{name}}:{{#if @first}}first{{else}}{{#if @last}}last{{else}}mid{{/if}}{{/if}}]{{else}}empty{{/each}}' +
        '{{#each map}}{{@key}}={{this}}({{@index}}){{#unless @last}},{{/unless}}{{/each}}' +
        '{{#each none}}never{{else}}none{{/each}}',
      {
        list: [{ name: 'a' }, { name: 'b' }, { name: 'c' }],
        map: { x: 1, y: 2 },
        none: [],
      },
    );
    expect(result.error).toBeNull();
    expect(result.html).toBe('[0:a:first][1:b:mid][2:c:last]x=1(0),y=2(1)none');
  });

  it('supports comments, literals and whitespace control', () => {
    const result = renderVisualizerTemplate(
      'a{{! hidden }}b{{!-- also hidden --}}c {{~#if true~}} yes {{~else~}} no {{~/if}} {{score}} {{ "literal text" }}',
      { score: 0 },
    );
    expect(result.error).toBeNull();
    expect(result.html).toBe('abcyes 0 literal text');
  });

  it('treats empty arrays, empty strings, 0, false and null as falsy for #if', () => {
    const result = renderVisualizerTemplate(
      '{{#if a}}T{{else}}F{{/if}}{{#if b}}T{{else}}F{{/if}}{{#if c}}T{{else}}F{{/if}}{{#if d}}T{{else}}F{{/if}}{{#if e}}T{{else}}F{{/if}}',
      { a: [], b: '', c: 0, d: false, e: null },
    );
    expect(result.error).toBeNull();
    expect(result.html).toBe('FFFFF');
  });

  it('renders missing paths as empty and never leaks prototype properties', () => {
    const result = renderVisualizerTemplate(
      '{{missing.path}}|{{user.__proto__.polluted}}|{{user.constructor.name}}',
      { user: { name: 'Ada' } },
    );
    expect(result.error).toBeNull();
    expect(result.html).toBe('||');
  });

  it('reports unsupported syntax clearly instead of rendering it literally', () => {
    const cases: [string, RegExp][] = [
      ['{{> partial}}', /partial/i],
      ['{{uppercase name}}', /helper or subexpression/i],
      ['{{#if (eq a b)}}x{{/if}}', /helper or subexpression/i],
      ['{{#custom value}}x{{/custom}}', /block helper/i],
      ['{{#if a}}x', /unclosed block/i],
      ['{{/if}}', /unexpected closing/i],
      ['{{#if a}}x{{/each}}', /does not match/i],
      ['{{#if a}}x{{else}}y{{else}}z{{/if}}', /duplicate/i],
      ['{{#if a}}x{{else if b}}y{{/if}}', /else-if|Unsupported/i],
      ['{{name', /unclosed/i],
      ['{{}}', /expression/i],
      ['{{foo..bar}}', /Invalid template|Unsupported/i],
    ];
    for (const [template, expected] of cases) {
      const result = renderVisualizerTemplate(template, { name: 'Ada', a: true });
      expect(result.html).toBe('');
      expect(result.error, template).toMatch(expected);
    }
  });

  it('builds a sandboxed document with a restrictive CSP', () => {
    const html = renderVisualizerTemplate('<p>{{name}}</p>', { name: '<b>x</b>' }).html;
    const document = buildVisualizerDocument(html);
    expect(document).toContain('Content-Security-Policy');
    expect(document).toContain(VISUALIZER_CSP);
    expect(VISUALIZER_CSP).toContain("default-src 'none'");
    expect(VISUALIZER_CSP).toContain("script-src 'none'");
    expect(document).toContain('<body><p>&lt;b&gt;x&lt;/b&gt;</p></body>');
  });
});
