import { describe, expect, it, vi } from 'vitest';
import {
  buildVisualizerDocument,
  renderVisualizerTemplate,
  VISUALIZER_CSP,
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
      '{{missing.path}}|{{user.__proto__.polluted}}|{{user.constructor.name}}|' +
        '{{lookup user "constructor"}}|{{lookup user "__proto__"}}',
      { user: { name: 'Ada' } },
    );
    expect(result.error).toBeNull();
    expect(result.html).toBe('||||');
  });

  it('reports unsupported syntax and missing helpers clearly', () => {
    const cases: [string, RegExp][] = [
      ['{{> partial}}', /Partial "partial" was not found/i],
      ['{{uppercase name}}', /Unknown helper "uppercase"/i],
      ['{{#custom value}}x{{/custom}}', /Unknown block helper "custom"/i],
      ['{{(missingName a)}}', /Unknown helper "missingName"/i],
      ['{{#> layout}}x{{/layout}}', /partial block/i],
      ['{{*decorator}}', /decorator/i],
      ['{{#*foo "x"}}y{{/foo}}', /decorator/i],
      ['{{#if a}}x', /unclosed block/i],
      ['{{/if}}', /unexpected closing/i],
      ['{{#if a}}x{{/each}}', /does not match/i],
      ['{{#if a}}x{{else}}y{{else}}z{{/if}}', /duplicate/i],
      ['{{#if a}}x{{else}}y{{else if b}}z{{/if}}', /cannot follow/i],
      ['{{name', /unclosed/i],
      ['{{}}', /expression/i],
      ['{{foo..bar}}', /Invalid template|Unsupported/i],
      ['{{#if a b=}}x{{/if}}', /no value|Invalid template/i],
      ['{{#each items as |x}}x{{/each}}', /unclosed block parameter/i],
    ];
    for (const [template, expected] of cases) {
      const result = renderVisualizerTemplate(template, { name: 'Ada', a: true });
      expect(result.html, template).toBe('');
      expect(result.error, template).toMatch(expected);
    }
  });

  it('supports subexpressions, hash arguments and else-if chains', () => {
    const result = renderVisualizerTemplate(
      '{{#if (eq a b)}}eq{{else}}ne{{/if}}|' +
        '{{#if zero}}A{{else if (eq n 2)}}two{{else if (gt n 5)}}big{{else}}other{{/if}}|' +
        '{{#if (and (gt n 0) (lt n 5) (not hidden))}}range{{/if}}|' +
        '{{#if (or hidden (gte n 2))}}or{{/if}}|' +
        '{{#unless (lte n 1)}}gt1{{/unless}}|' +
        '{{#if missing}}bad{{else if b}}fallback{{/if}}|' +
        '{{#if (eq (lookup user "name") "Ada")}}lookup{{/if}}',
      { a: 1, b: 1, n: 2, zero: 0, hidden: false, user: { name: 'Ada' } },
    );
    expect(result.error).toBeNull();
    expect(result.html).toBe('eq|two|range|or|gt1|fallback|lookup');
  });

  it('supports comparison and logical helpers in inline and block forms', () => {
    const result = renderVisualizerTemplate(
      '{{#eq a 1}}eq{{else}}no{{/eq}}' +
        '{{#ne a 2}}ne{{/ne}}' +
        '{{#gt 3 2}}gt{{/gt}}' +
        '{{#gte 2 2}}gte{{/gte}}' +
        '{{#lt 1 2}}lt{{/lt}}' +
        '{{#lte 2 2}}lte{{/lte}}' +
        '{{#and true 1 "x"}}and{{/and}}' +
        '{{#or false ""}}no{{else}}or{{/or}}' +
        '{{#not false}}not{{/not}}|' +
        '{{eq a 1}}/{{ne a 2}}/{{not true}}',
      { a: 1 },
    );
    expect(result.error).toBeNull();
    expect(result.html).toBe('eqnegtgteltlteandornot|true/true/false');
  });

  it('supports lookup, log, includeZero and literals', () => {
    const log = vi.fn();
    const result = renderVisualizerTemplate(
      '{{lookup map "a"}}|{{lookup list 1}}|{{log "hello" 2}}|' +
        '{{#if zero includeZero=true}}zero-true{{/if}}|{{#if false}}bad{{else}}false-ok{{/if}}|{{null}}|{{undefined}}',
      { map: { a: 'A', b: 'B' }, list: ['x', 'y'], zero: 0 },
      { log },
    );
    expect(result.error).toBeNull();
    expect(result.html).toBe('A|y||zero-true|false-ok||');
    expect(log).toHaveBeenCalledWith('hello', 2);
  });

  it('supports block params for each, object each and with', () => {
    const result = renderVisualizerTemplate(
      '{{#each items as |item idx|}}{{idx}}={{item.name}};{{/each}}|' +
        '{{#each map as |value key|}}{{key}}:{{value}};{{/each}}|' +
        '{{#with user as |u|}}{{u.name}}{{/with}}|' +
        '{{#each items as |outer|}}{{#each outer.tags as |tag|}}{{outer.name}}/{{tag}};{{/each}}{{/each}}',
      {
        items: [
          { name: 'a', tags: ['x', 'y'] },
          { name: 'b', tags: ['z'] },
        ],
        map: { one: 1 },
        user: { name: 'Ada' },
      },
    );
    expect(result.error).toBeNull();
    expect(result.html).toBe('0=a;1=b;|one:1;|Ada|a/x;a/y;b/z;');
  });

  it('supports bracketed paths with spaces and nested literals', () => {
    const result = renderVisualizerTemplate(
      '{{[weird key]}}|{{user["first name"]}}|{{#if (eq "a\\n" "a\n")}}escaped{{/if}}|{{-12.5}}',
      { 'weird key': 'ok', user: { 'first name': 'Ada' } },
    );
    expect(result.error).toBeNull();
    expect(result.html).toBe('ok|Ada|escaped|-12.5');
  });

  it('renders custom inline and block helpers with args, hash and options', () => {
    const upper = (...args: unknown[]) => {
      const options = args[args.length - 1] as {
        hash: Record<string, unknown>;
      };
      const suffix = options.hash?.suffix ? String(options.hash.suffix) : '';
      return `${String(args[0]).toUpperCase()}${suffix}`;
    };
    const repeat = (...args: unknown[]) => {
      const options = args[args.length - 1] as {
        hash: Record<string, unknown>;
        fn: (context?: unknown) => string;
        this: unknown;
      };
      const count = Number(args.length > 1 ? args[0] : options.hash?.count);
      return Array.from({ length: count }, () => options.fn(options.this)).join(',');
    };
    const isEven = (...args: unknown[]) => {
      const value = Number(args[0]);
      const options = args[args.length - 1] as {
        fn?: (context?: unknown) => string;
        inverse?: (context?: unknown) => string;
        this: unknown;
      };
      if (typeof options.fn !== 'function' || typeof options.inverse !== 'function') {
        return value % 2 === 0;
      }
      return value % 2 === 0 ? options.fn(options.this) : options.inverse(options.this);
    };
    const render = (template: string, data: unknown) =>
      renderVisualizerTemplate(template, data, {
        helpers: {
          upper: upper as never,
          repeat: repeat as never,
          isEven: isEven as never,
        },
      });

    const result = render(
      '{{upper name suffix="!"}}|{{{upper html}}}|' +
        '{{#repeat 3}}{{name}}{{/repeat}}|' +
        '{{#isEven n}}even{{else}}odd{{/isEven}}|' +
        '{{#if (isEven (lookup nums 1))}}even-sub{{/if}}|' +
        '{{#repeat count=(lookup counts "small")}}x{{/repeat}}',
      {
        name: 'ada',
        html: '<b>ada</b>',
        n: 3,
        nums: [1, 2],
        counts: { small: 2 },
      },
    );
    expect(result.error).toBeNull();
    expect(result.html).toBe(
      'ADA!|<B>ADA</B>|ada,ada,ada|odd|even-sub|x,x',
    );
  });

  it('supports custom helpers using block params via options.fn', () => {
    const withEach = (...args: unknown[]) => {
      const list = args[0] as unknown[];
      const options = args[args.length - 1] as {
        fn: (context?: unknown, opts?: { blockParams?: unknown[] }) => string;
      };
      return list
        .map((entry, index) => options.fn(entry, { blockParams: [entry, index] }))
        .join('');
    };
    const result = renderVisualizerTemplate(
      '{{#myEach items as |item i|}}{{i}}:{{item.name}};{{/myEach}}',
      { items: [{ name: 'a' }, { name: 'b' }] },
      { helpers: { myEach: withEach as never } },
    );
    expect(result.error).toBeNull();
    expect(result.html).toBe('0:a;1:b;');
  });

  it('renders partials from options with context, hash arguments and dynamic names', () => {
    const result = renderVisualizerTemplate(
      '{{> card user title="Hi"}}|' +
        '{{#each items}}{{> card this title=name}}{{/each}}|' +
        '{{> (lookup . "partialName")}}',
      {
        user: { name: 'Ada' },
        items: [{ name: 'x' }, { name: 'y' }],
        partialName: 'plain',
      },
      {
        partials: {
          card: '<{{title}}:{{name}}>',
          plain: 'plain-partial',
        },
      },
    );
    expect(result.error).toBeNull();
    expect(result.html).toBe('<Hi:Ada>|<x:x><y:y>|plain-partial');
  });

  it('supports inline partials and scoped partial lookup', () => {
    const result = renderVisualizerTemplate(
      '{{#*inline "badge"}}[{{label}}]{{/inline}}{{> badge}}|' +
        '{{#if show}}{{#*inline "local"}}L{{/inline}}{{> local}}{{/if}}',
      { label: 'ok', show: true },
    );
    expect(result.error).toBeNull();
    expect(result.html).toBe('[ok]|L');

    const scopedOut = renderVisualizerTemplate(
      '{{#if show}}{{#*inline "local"}}L{{/inline}}{{/if}}{{> local}}',
      { show: true },
    );
    expect(scopedOut.html).toBe('');
    expect(scopedOut.error).toMatch(/Partial "local" was not found/i);
  });

  it('detects recursive partials and limits depth', () => {
    const result = renderVisualizerTemplate('{{> loop}}', {}, { partials: { loop: '{{> loop}}' } });
    expect(result.html).toBe('');
    expect(result.error).toMatch(/maximum depth|recursive/i);
  });

  it('escapes helper results by default and allows raw helper output', () => {
    const result = renderVisualizerTemplate(
      '{{upper html}}|{{{upper html}}}|{{& upper html}}',
      { html: '<b>ada</b>' },
      { helpers: { upper: ((value: unknown) => String(value).toUpperCase()) as never } },
    );
    expect(result.error).toBeNull();
    expect(result.html).toBe(
      '&lt;B&gt;ADA&lt;/B&gt;|<B>ADA</B>|<B>ADA</B>',
    );

    const safe = renderVisualizerTemplate('{{tag}}|{{{tag}}}', { tag: '<i>x</i>' });
    expect(safe.html).toBe('&lt;i&gt;x&lt;/i&gt;|<i>x</i>');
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
