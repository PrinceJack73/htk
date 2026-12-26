import { describe, expect, it } from 'vitest';
import {
  BODY_HEX_RENDER_LIMIT,
  BODY_JSON_TREE_DEFAULT_NODE_LIMIT,
  BODY_JSON_TREE_LIMIT,
  BODY_RAW_RENDER_LIMIT,
  base64RowCount,
  base64RowText,
  collectJsonTreeExpansion,
  computeVirtualRowWindow,
  countHexSearchMatches,
  createJsonTreeModel,
  decodeGrpcBody,
  decodeProtobuf,
  detectBodyKind,
  flattenJsonTree,
  flattenJsonTreeWindow,
  formatHexRow,
  hexDump,
  hexRowCount,
  imageDimensions,
  imageExtension,
  isProbablyText,
  parseFormBody,
  parseMultipart,
  prettyJsonText,
  protobufWireTypeLabel,
  tryDecodeJson,
  utf8ToBytes,
} from './body-content';

describe('detectBodyKind', () => {
  it('uses declared content types', () => {
    const bytes = utf8ToBytes('hello');
    expect(detectBodyKind('application/json; charset=utf-8', bytes)).toBe('json');
    expect(detectBodyKind('application/problem+json', bytes)).toBe('json');
    expect(detectBodyKind('text/html', bytes)).toBe('html');
    expect(detectBodyKind('image/svg+xml', bytes)).toBe('image');
    expect(detectBodyKind('application/xml', bytes)).toBe('xml');
    expect(detectBodyKind('multipart/form-data; boundary=x', bytes)).toBe('multipart');
    expect(detectBodyKind('application/x-www-form-urlencoded', bytes)).toBe('form');
    expect(detectBodyKind('application/grpc+proto', bytes)).toBe('grpc');
    expect(detectBodyKind('application/x-protobuf', bytes)).toBe('protobuf');
    expect(detectBodyKind('text/plain', bytes)).toBe('text');
  });

  it('sniffs when content type is missing or uninformative', () => {
    expect(detectBodyKind('', utf8ToBytes('{"a":1}'))).toBe('json');
    expect(detectBodyKind(null, utf8ToBytes('[1,2]'))).toBe('json');
    expect(detectBodyKind('', utf8ToBytes('plain text'))).toBe('text');
    expect(detectBodyKind('', new Uint8Array([0, 1, 2, 3]))).toBe('binary');
    expect(detectBodyKind('application/octet-stream', new Uint8Array([0, 1, 2]))).toBe('binary');
  });

  it('does not second-guess explicit text types', () => {
    expect(detectBodyKind('text/plain', utf8ToBytes('{"a":1}'))).toBe('text');
  });
});

describe('JSON helpers', () => {
  it('tolerates a UTF-8 BOM', () => {
    expect(tryDecodeJson('\uFEFF {"ok":true}')).toEqual({ valid: true, value: { ok: true } });
    expect(prettyJsonText('[1, {"a": 2}]')).toBe('[\n  1,\n  {\n    "a": 2\n  }\n]');
    expect(prettyJsonText('not json')).toBeNull();
  });

  it('flattens an expanded JSON tree with child caps', () => {
    const value = { a: 1, b: [true, null] };
    const collapsed = flattenJsonTree(value, new Set<string>());
    expect(collapsed.map((row) => row.kind)).toEqual(['node']);
    const expanded = flattenJsonTree(value, new Set(['root', 'root|k1:b']), { maxChildren: 1 });
    expect(expanded.filter((row) => row.kind === 'node').map((row) => row.path)).toEqual([
      'root',
      'root/a',
    ]);
    expect(expanded).toContainEqual({ kind: 'more', depth: 1, hidden: 1 });
    const all = flattenJsonTree(value, new Set(['root', 'root|k1:b']));
    expect(all.filter((row) => row.kind === 'node').map((row) => row.path)).toEqual([
      'root',
      'root/a',
      'root/b',
      'root/b/0',
      'root/b/1',
    ]);
  });

  it('expands all JSON nodes by default, including large and wide trees', () => {
    const value = { a: { b: { c: 1 } }, list: [{ d: 2 }] };
    const all = collectJsonTreeExpansion(value);
    expect(all.total).toBe(5);
    expect(all.ids.size).toBe(5);
    expect(all.truncated).toBe(false);
    const rows = flattenJsonTree(value, all.ids);
    expect(rows.filter((row) => row.kind === 'node').map((row) => row.path)).toContain(
      'root/list/0/d',
    );

    const capped = collectJsonTreeExpansion(value, { maxNodes: 2 });
    expect(capped.ids.size).toBe(2);
    expect(capped.total).toBe(5);
    expect(capped.truncated).toBe(true);

    const leafOnly = collectJsonTreeExpansion({ x: 1 });
    expect(leafOnly.ids).toEqual(new Set(['root']));
    expect(leafOnly.total).toBe(1);
    expect(leafOnly.truncated).toBe(false);

    // 1 root array + 200 nested arrays + 1200 nested object nodes > old cap.
    const large = Array.from({ length: 200 }, () =>
      Array.from({ length: 6 }, () => ({ v: 1 })),
    );
    const expandedAll = collectJsonTreeExpansion(large);
    expect(expandedAll.ids.size).toBe(1401);
    expect(expandedAll.total).toBe(1401);
    expect(expandedAll.truncated).toBe(false);
    expect(BODY_JSON_TREE_DEFAULT_NODE_LIMIT).toBeGreaterThan(1401);
    const withLegacyOption = collectJsonTreeExpansion(large, {
      maxNodes: BODY_JSON_TREE_DEFAULT_NODE_LIMIT,
    });
    expect(withLegacyOption.ids.size).toBe(1401);
    expect(withLegacyOption.truncated).toBe(false);

    // Wide payloads (>1000 nodes and >200 children in one collection) expand
    // completely by default instead of stopping at child/node caps.
    const wide = {
      rows: Array.from({ length: 1_500 }, (_, index) => ({ index })),
    };
    const wideExpansion = collectJsonTreeExpansion(wide);
    expect(wideExpansion.total).toBeGreaterThan(1_000);
    expect(wideExpansion.ids.size).toBe(wideExpansion.total);
    expect(wideExpansion.truncated).toBe(false);
    const wideRows = flattenJsonTree(wide, wideExpansion.ids);
    expect(wideRows.some((row) => row.kind === 'more')).toBe(false);
    expect(
      wideRows.some((row) => row.kind === 'node' && row.path === 'root/rows/1499/index'),
    ).toBe(true);

    // Deep trees beyond the old depth guard also stay expandable.
    let deep: unknown = { leaf: true };
    for (let depth = 0; depth < 100; depth += 1) {
      deep = { next: deep };
    }
    const deepExpansion = collectJsonTreeExpansion(deep);
    expect(deepExpansion.total).toBe(101);
    expect(deepExpansion.ids.size).toBe(101);
    expect(deepExpansion.truncated).toBe(false);
  });

  it('parses and lazily windows JSON bodies larger than 256 KiB', () => {
    expect(BODY_JSON_TREE_LIMIT).toBeGreaterThan(256 * 1024);
    const payload = {
      items: Array.from({ length: 6_000 }, (_, index) => ({
        id: index,
        label: `item-${index}`,
        active: index % 2 === 0,
      })),
    };
    const text = JSON.stringify(payload);
    expect(text.length).toBeGreaterThan(256 * 1024);
    const parsed = tryDecodeJson(text);
    expect(parsed.valid).toBe(true);
    const expansion = collectJsonTreeExpansion(parsed.value);
    expect(expansion.total).toBeGreaterThan(6_000);
    expect(expansion.truncated).toBe(false);

    const full = flattenJsonTree(parsed.value, expansion.ids);
    const model = createJsonTreeModel(parsed.value, expansion.ids);
    expect(model.rowCount).toBe(full.length);
    expect(model.visibleNodeCount).toBe(
      full.reduce((count, row) => count + (row.kind === 'node' ? 1 : 0), 0),
    );
    const window = model.rows(15_000, 15_030);
    expect(window).toHaveLength(30);
    expect(window).toEqual(full.slice(15_000, 15_030));
    expect(flattenJsonTreeWindow(parsed.value, expansion.ids, 0, 5)).toEqual(
      full.slice(0, 5),
    );

    // Toggling a node updates only the model's incremental visible counts.
    const target = full.find(
      (row) => row.kind === 'node' && row.path === 'root/items/100',
    );
    expect(target).toBeTruthy();
    if (target && target.kind === 'node') {
      const before = model.rowCount;
      expect(model.toggle(target.id)).toBe(false);
      expect(model.rowCount).toBeLessThan(before);
      expect(model.rowAt(model.rowCount - 1)?.kind).toBe('close');
      expect(model.toggle(target.id)).toBe(true);
      expect(model.rowCount).toBe(before);
    }
    model.collapseAll();
    expect(model.rowCount).toBe(1);
    expect(model.visibleNodeCount).toBe(1);
    model.expandAll();
    expect(model.rowCount).toBe(full.length);
  });

  it('expands JSON deeper than the old 512-level cutoff iteratively', () => {
    const depth = 800;
    let deep: unknown = { leaf: true };
    for (let level = 0; level < depth; level += 1) {
      deep = { next: deep };
    }
    const expansion = collectJsonTreeExpansion(deep);
    expect(expansion.total).toBe(depth + 1);
    expect(expansion.ids.size).toBe(depth + 1);
    expect(expansion.truncated).toBe(false);
    const rows = flattenJsonTree(deep, expansion.ids);
    expect(Math.max(...rows.map((row) => row.depth))).toBe(depth + 1);
    expect(
      rows.some(
        (row) => row.kind === 'node' && row.depth === depth && row.canExpand,
      ),
    ).toBe(true);

    const model = createJsonTreeModel(deep, expansion.ids);
    expect(model.rowCount).toBe(rows.length);
    expect(model.rowAt(rows.length - 1)?.kind).toBe('close');
    expect(model.rows(500, 510)).toEqual(rows.slice(500, 510));

    // Deep JSON parsed through tryDecodeJson also flows through iterative helpers.
    const nestedText = `${'['.repeat(600)}0${']'.repeat(600)}`;
    const parsed = tryDecodeJson(nestedText);
    expect(parsed.valid).toBe(true);
    const parsedExpansion = collectJsonTreeExpansion(parsed.value);
    expect(parsedExpansion.total).toBeGreaterThan(512);
    const parsedModel = createJsonTreeModel(parsed.value, parsedExpansion.ids);
    expect(parsedModel.rowCount).toBeGreaterThan(512);
  });

  it('stops expanding cyclic object graphs instead of recursing forever', () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    const expanded = new Set(['root', 'root|k4:self']);
    const rows = flattenJsonTree(cyclic, expanded);
    const selfNode = rows.find(
      (row) => row.kind === 'node' && row.path === 'root/self',
    );
    expect(selfNode).toBeTruthy();
    if (selfNode && selfNode.kind === 'node') {
      expect(selfNode.canExpand).toBe(false);
    }
    const model = createJsonTreeModel(cyclic, expanded);
    expect(model.rowCount).toBe(rows.length);
    expect(model.rowAt(model.rowCount - 2)?.kind).toBe('node');
  });
});

describe('virtual hex and base64 rows', () => {
  it('formats hex rows lazily and matches the full dump', () => {
    const bytes = Uint8Array.from({ length: 35 }, (_, index) => index);
    expect(BODY_HEX_RENDER_LIMIT).toBeGreaterThan(256 * 1024);
    expect(hexRowCount(0)).toBe(0);
    expect(hexRowCount(1)).toBe(1);
    expect(hexRowCount(bytes.length)).toBe(3);
    const dump = hexDump(bytes, 32).split('\n');
    expect(formatHexRow(bytes, 0)).toBe(dump[0]);
    expect(formatHexRow(bytes, 1)).toBe(dump[1]);
    expect(formatHexRow(bytes, 2)).toContain('00000020');
    expect(formatHexRow(bytes, 3)).toBe('');
    expect(countHexSearchMatches(bytes, '0a 0b')).toBe(1);
  });

  it('slices base64 display windows without materializing all rows', () => {
    const base64 = 'A'.repeat(200);
    expect(base64RowCount(0)).toBe(0);
    expect(base64RowCount(base64.length, 76)).toBe(3);
    expect(base64RowText(base64, 0, 76)).toHaveLength(76);
    expect(base64RowText(base64, 2, 76)).toHaveLength(48);
    expect(base64RowText(base64, 3, 76)).toBe('');
  });

  it('virtualizes fixed row windows and scales huge scroll heights', () => {
    const small = computeVirtualRowWindow({
      rowCount: 1_000,
      rowHeight: 20,
      scrollTop: 400,
      viewportHeight: 200,
      overscan: 2,
    });
    expect(small.totalHeight).toBe(20_000);
    expect(small.startIndex).toBe(18);
    expect(small.endIndex).toBe(32);
    expect(small.offsetY).toBe(360);

    // Eight million hex rows exceed browser element-height limits; the
    // scaled layout still reaches the final row while keeping the spacer safe.
    const hugeCount = 8_000_000;
    const top = computeVirtualRowWindow({
      rowCount: hugeCount,
      rowHeight: 20,
      scrollTop: 0,
      viewportHeight: 600,
      overscan: 4,
    });
    expect(top.totalHeight).toBeLessThanOrEqual(16_000_000);
    expect(top.startIndex).toBe(0);
    const bottom = computeVirtualRowWindow({
      rowCount: hugeCount,
      rowHeight: 20,
      scrollTop: top.totalHeight - 600,
      viewportHeight: 600,
      overscan: 4,
    });
    expect(bottom.endIndex).toBe(hugeCount);
    expect(bottom.startIndex).toBeLessThan(hugeCount);
    expect(bottom.offsetY).toBeGreaterThanOrEqual(0);
  });
});

describe('text and form bodies', () => {
  it('detects text vs binary', () => {
    expect(isProbablyText(utf8ToBytes('hello\nworld'))).toBe(true);
    expect(isProbablyText(new Uint8Array([0xff, 0xfe, 0x00]))).toBe(false);
    // Chunked UTF-8 sniffing handles multi-byte characters across chunk edges.
    expect(isProbablyText(utf8ToBytes('é'.repeat(200_000)))).toBe(true);
    expect(isProbablyText(new Uint8Array([0x61, 0x00, 0x62]))).toBe(false);
    expect(BODY_RAW_RENDER_LIMIT).toBeGreaterThan(128 * 1024 * 1024);
  });

  it('parses urlencoded forms', () => {
    expect(parseFormBody('a=1&b=hello+world&c=%2Fpath&&flag')).toEqual([
      ['a', '1'],
      ['b', 'hello world'],
      ['c', '/path'],
      ['flag', ''],
    ]);
  });

  it('produces a classic hex dump', () => {
    const dump = hexDump(utf8ToBytes('hi'), 16);
    expect(dump).toContain('00000000  68 69');
    expect(dump).toContain('|hi|');
    expect(hexDump(new Uint8Array([1, 2, 3]), 2)).toContain('truncated: showing 2 of 3 bytes');
  });
});

describe('parseMultipart', () => {
  it('parses parts, headers, filename and exact bytes', () => {
    const body = [
      '--bnd',
      'Content-Disposition: form-data; name="title"',
      '',
      'Hello',
      '--bnd',
      'Content-Disposition: form-data; name="file"; filename="a.txt"',
      'Content-Type: text/plain',
      '',
      'file body',
      '--bnd--',
      '',
    ].join('\r\n');
    const parts = parseMultipart('multipart/form-data; boundary="bnd"', utf8ToBytes(body));
    expect(parts).toHaveLength(2);
    expect(parts[0].name).toBe('title');
    expect(new TextDecoder().decode(parts[0].body)).toBe('Hello');
    expect(parts[1].filename).toBe('a.txt');
    expect(parts[1].contentType).toBe('text/plain');
    expect(new TextDecoder().decode(parts[1].body)).toBe('file body');
  });

  it('returns an empty list for malformed or boundary-less input', () => {
    expect(parseMultipart('multipart/form-data', utf8ToBytes('nope'))).toEqual([]);
    expect(parseMultipart('multipart/form-data; boundary=x', utf8ToBytes('garbage'))).toEqual([]);
  });
});

describe('gRPC framing', () => {
  it('decodes gRPC-Web trailer frames and base64 text bodies', () => {
    const message = utf8ToBytes('hello');
    const head = [0, 0, 0, 0, message.length];
    const trailer = utf8ToBytes('grpc-status: 0\r\ngrpc-message: ok\r\n');
    const frame = [...head, ...message, 0x80, 0, 0, 0, trailer.length, ...trailer];
    const decoded = decodeGrpcBody('application/grpc-web+proto', new Uint8Array(frame));
    expect(decoded.messages).toHaveLength(1);
    expect(new TextDecoder().decode(decoded.messages[0].payload)).toBe('hello');
    expect(decoded.trailers['grpc-status']).toBe('0');
    expect(decoded.web).toBe(true);

    const text = btoa(String.fromCharCode(...frame));
    const fromText = decodeGrpcBody(
      'application/grpc-web-text',
      utf8ToBytes(text),
    );
    expect(fromText.textEncoded).toBe(true);
    expect(fromText.messages).toHaveLength(1);
    expect(fromText.trailers['grpc-message']).toBe('ok');
  });

  it('rejects URL-safe gRPC-Web text and reports trailing bytes', () => {
    const decoded = decodeGrpcBody('application/grpc-web-text', utf8ToBytes('ab-_'));
    expect(decoded.error).toBeTruthy();
    const partial = decodeGrpcBody('application/grpc', new Uint8Array([0, 0, 0]));
    expect(partial.messages).toHaveLength(0);
    expect(partial.trailingBytes).toBe(3);
  });
});

describe('protobuf wire decoding', () => {
  it('labels wire types', () => {
    expect(protobufWireTypeLabel(0)).toBe('varint');
    expect(protobufWireTypeLabel(1)).toBe('64-bit');
    expect(protobufWireTypeLabel(2)).toBe('length-delimited');
    expect(protobufWireTypeLabel(5)).toBe('32-bit');
    expect(protobufWireTypeLabel(3)).toBe('wire 3');
  });

  it('decodes varints, strings, nested messages and fixed fields', () => {
    // field 1 varint 150, field 2 string "hi", field 3 nested { field 1: 1 }
    const bytes = new Uint8Array([
      0x08, 0x96, 0x01,
      0x12, 0x02, 0x68, 0x69,
      0x1a, 0x02, 0x08, 0x01,
    ]);
    const decoded = decodeProtobuf(bytes);
    expect(decoded.error).toBeUndefined();
    expect(decoded.consumed).toBe(bytes.length);
    expect(decoded.fields).toHaveLength(3);
    expect(decoded.fields[0]).toMatchObject({ number: 1, wireType: 0, varint: 150n });
    expect(decoded.fields[1]).toMatchObject({ number: 2, text: 'hi' });
    expect(decoded.fields[2].message?.[0]).toMatchObject({ number: 1, varint: 1n });
  });

  it('reports malformed input without throwing', () => {
    const decoded = decodeProtobuf(new Uint8Array([0x08, 0x80]));
    expect(decoded.error).toContain('Truncated varint');
    expect(decoded.fields).toHaveLength(0);
  });
});

describe('image dimensions', () => {
  it('reads PNG dimensions and chooses save extensions', () => {
    const png = new Uint8Array(24);
    png.set([0x89, 0x50, 0x4e, 0x47], 0);
    new DataView(png.buffer).setUint32(16, 640);
    new DataView(png.buffer).setUint32(20, 480);
    expect(imageDimensions(png)).toEqual({ width: 640, height: 480 });
    expect(imageExtension('image/jpeg')).toBe('jpg');
    expect(imageExtension('image/svg+xml')).toBe('svg');
    expect(imageExtension('image/png')).toBe('png');
  });
});
