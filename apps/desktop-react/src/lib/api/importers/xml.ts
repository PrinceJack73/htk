/**
 * Compact, entity-safe XML parser for SoapUI project and WSDL imports.
 * It intentionally does not resolve DTDs, external entities or custom entities.
 */

export interface XmlElement {
  name: string;
  localName: string;
  prefix: string;
  namespace: string;
  attributes: Record<string, string>;
  namespaces: Record<string, string>;
  children: XmlElement[];
  text: string;
  parent: XmlElement | null;
}

export const XML_MAX_BYTES = 4 * 1024 * 1024;
export const XML_MAX_DEPTH = 64;
export const XML_MAX_NODES = 50000;
export const XML_MAX_ATTRIBUTES = 5000;

export function xmlLocalName(name: string): string {
  const colon = name.indexOf(':');
  return colon >= 0 ? name.slice(colon + 1) : name;
}

export function xmlPrefix(name: string): string {
  const colon = name.indexOf(':');
  return colon > 0 ? name.slice(0, colon) : '';
}

function decodeXmlEntities(value: string): string {
  if (!value.includes('&')) return value;
  return value.replace(
    /&(#[xX][0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g,
    (match, entity: string) => {
      switch (entity) {
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        default:
          break;
      }
      try {
        const code =
          entity[1].toLowerCase() === 'x'
            ? Number.parseInt(entity.slice(2), 16)
            : Number.parseInt(entity.slice(1), 10);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match;
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    },
  );
}

function isNameStart(char: string): boolean {
  return /[A-Za-z_:]/.test(char);
}

function isNameChar(char: string): boolean {
  return /[A-Za-z0-9_.:-]/.test(char);
}

export function parseXmlDocument(source: string): XmlElement {
  const text = String(source ?? '').replace(/^\uFEFF/, '');
  if (!text.trim()) throw new Error('XML document is empty.');
  const byteLength = new TextEncoder().encode(text).length;
  if (byteLength > XML_MAX_BYTES) {
    throw new Error(
      `XML document is ${byteLength} bytes; the import limit is ${XML_MAX_BYTES} bytes.`,
    );
  }
  const rootNamespaces: Record<string, string> = {
    xml: 'http://www.w3.org/XML/1998/namespace',
  };
  const stack: XmlElement[] = [];
  let root: XmlElement | null = null;
  let nodeCount = 0;
  let attributeCount = 0;
  let index = 0;
  let sawContent = false;

  const appendText = (raw: string, decode: boolean) => {
    if (!raw) return;
    const current = stack[stack.length - 1];
    if (!current) {
      if (raw.trim()) {
        throw new Error('XML document has text before the root element.');
      }
      return;
    }
    current.text += decode ? decodeXmlEntities(raw) : raw;
  };

  const readName = (start: number): { name: string; end: number } => {
    if (start >= text.length || !isNameStart(text[start])) {
      throw new Error('XML has an invalid name.');
    }
    let end = start + 1;
    while (end < text.length && isNameChar(text[end])) end++;
    return { name: text.slice(start, end), end };
  };

  while (index < text.length) {
    const lt = text.indexOf('<', index);
    if (lt < 0) {
      appendText(text.slice(index), true);
      break;
    }
    if (lt > index) appendText(text.slice(index, lt), true);
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4);
      if (end < 0) throw new Error('XML comment is not closed.');
      index = end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt + 9);
      if (end < 0) throw new Error('XML CDATA section is not closed.');
      appendText(text.slice(lt + 9, end), false);
      index = end + 3;
      continue;
    }
    if (text.startsWith('<?', lt)) {
      const end = text.indexOf('?>', lt + 2);
      if (end < 0) throw new Error('XML processing instruction is not closed.');
      index = end + 2;
      continue;
    }
    if (text.startsWith('<!', lt)) {
      const declaration = text.slice(lt, lt + 16).toUpperCase();
      if (declaration.startsWith('<!DOCTYPE') || declaration.startsWith('<!ENTITY')) {
        throw new Error(
          'XML DOCTYPE and custom entity declarations are not supported for safety.',
        );
      }
      throw new Error('XML markup declarations are not supported.');
    }
    if (text[lt + 1] === '/') {
      const parsed = readName(lt + 2);
      let cursor = parsed.end;
      while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
      if (text[cursor] !== '>') {
        throw new Error(`XML closing tag </${parsed.name}> is malformed.`);
      }
      const current = stack.pop();
      if (!current) throw new Error(`XML has an unexpected closing tag </${parsed.name}>.`);
      if (current.name !== parsed.name) {
        throw new Error(
          `XML closing tag </${parsed.name}> does not match <${current.name}>.`,
        );
      }
      sawContent = true;
      index = cursor + 1;
      continue;
    }

    const parsed = readName(lt + 1);
    const elementName = parsed.name;
    let cursor = parsed.end;
    const attributes: Record<string, string> = {};
    const namespaces: Record<string, string> = {
      ...(stack.length ? stack[stack.length - 1].namespaces : rootNamespaces),
    };
    let selfClosing = false;
    while (cursor < text.length) {
      while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
      if (cursor >= text.length) throw new Error(`XML start tag <${elementName}> is not closed.`);
      if (text[cursor] === '>') {
        cursor++;
        break;
      }
      if (text[cursor] === '/' && text[cursor + 1] === '>') {
        selfClosing = true;
        cursor += 2;
        break;
      }
      const attr = readName(cursor);
      cursor = attr.end;
      while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
      if (text[cursor] !== '=') {
        throw new Error(`XML attribute "${attr.name}" on <${elementName}> has no value.`);
      }
      cursor++;
      while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
      const quote = text[cursor];
      if (quote !== '"' && quote !== "'") {
        throw new Error(`XML attribute "${attr.name}" on <${elementName}> is not quoted.`);
      }
      cursor++;
      const end = text.indexOf(quote, cursor);
      if (end < 0) {
        throw new Error(`XML attribute "${attr.name}" on <${elementName}> is not closed.`);
      }
      const rawValue = text.slice(cursor, end);
      if (rawValue.includes('<')) {
        throw new Error(`XML attribute "${attr.name}" on <${elementName}> contains "<".`);
      }
      const value = decodeXmlEntities(rawValue);
      cursor = end + 1;
      attributeCount++;
      if (attributeCount > XML_MAX_ATTRIBUTES) {
        throw new Error(`XML document has more than ${XML_MAX_ATTRIBUTES} attributes.`);
      }
      if (Object.prototype.hasOwnProperty.call(attributes, attr.name)) {
        throw new Error(`XML attribute "${attr.name}" is duplicated on <${elementName}>.`);
      }
      attributes[attr.name] = value;
      if (attr.name === 'xmlns') namespaces[''] = value;
      else if (attr.name.startsWith('xmlns:')) {
        namespaces[attr.name.slice('xmlns:'.length)] = value;
      }
    }
    if (cursor > text.length) throw new Error(`XML start tag <${elementName}> is not closed.`);
    const prefix = xmlPrefix(elementName);
    const localName = xmlLocalName(elementName);
    const namespace = prefix ? namespaces[prefix] ?? '' : namespaces[''] ?? '';
    nodeCount++;
    if (nodeCount > XML_MAX_NODES) {
      throw new Error(`XML document has more than ${XML_MAX_NODES} elements.`);
    }
    const parent = stack[stack.length - 1] ?? null;
    const element: XmlElement = {
      name: elementName,
      localName,
      prefix,
      namespace,
      attributes,
      namespaces,
      children: [],
      text: '',
      parent,
    };
    if (parent) {
      parent.children.push(element);
    } else {
      if (root) throw new Error('XML document has more than one root element.');
      root = element;
    }
    if (!selfClosing) {
      if (stack.length >= XML_MAX_DEPTH) {
        throw new Error(`XML document is nested deeper than ${XML_MAX_DEPTH} levels.`);
      }
      stack.push(element);
    }
    sawContent = true;
    index = cursor;
  }
  if (stack.length > 0) {
    throw new Error(`XML element <${stack[stack.length - 1].name}> is not closed.`);
  }
  if (!root || !sawContent) throw new Error('XML document has no root element.');
  return root;
}

export function xmlChildren(element: XmlElement, localName?: string): XmlElement[] {
  if (!localName) return element.children;
  return element.children.filter((child) => child.localName === localName);
}

export function xmlChild(element: XmlElement, localName: string): XmlElement | null {
  return element.children.find((child) => child.localName === localName) ?? null;
}

export function xmlDescendants(element: XmlElement, localName?: string): XmlElement[] {
  const out: XmlElement[] = [];
  const walk = (node: XmlElement) => {
    for (const child of node.children) {
      if (!localName || child.localName === localName) out.push(child);
      walk(child);
    }
  };
  walk(element);
  return out;
}

export function xmlAttr(element: XmlElement, name: string): string | undefined {
  if (Object.prototype.hasOwnProperty.call(element.attributes, name)) {
    return element.attributes[name];
  }
  return undefined;
}

/** Match an attribute by its local name regardless of namespace prefix. */
export function xmlAttrLocal(element: XmlElement, localName: string): string | undefined {
  for (const [key, value] of Object.entries(element.attributes)) {
    if (xmlLocalName(key) === localName) return value;
  }
  return undefined;
}

export function xmlText(element: XmlElement): string {
  const chunks: string[] = [element.text];
  for (const child of element.children) chunks.push(xmlText(child));
  return chunks.join('');
}

export function xmlResolveQName(
  element: XmlElement,
  raw: string | undefined,
): { namespace: string; localName: string; prefix: string } | null {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  const colon = value.indexOf(':');
  const prefix = colon > 0 ? value.slice(0, colon) : '';
  const local = colon > 0 ? value.slice(colon + 1) : value;
  if (!local) return null;
  const namespace = prefix
    ? element.namespaces[prefix] ?? ''
    : element.namespaces[''] ?? '';
  return { namespace, localName: local, prefix };
}
