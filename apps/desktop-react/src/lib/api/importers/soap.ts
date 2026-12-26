/** SoapUI project XML and WSDL 1.1/2.0 import. */
import {
  emptyScripts,
  newId,
  type ApiAuthModel,
  type ApiItemModel,
  type CollectionModel,
  type FolderModel,
  type KeyValue,
  type RequestModel,
} from '../../api-model';
import {
  ImportWarningLog,
  bodyRaw,
  makeAuth,
  makeImportedCollection,
  makeImportedRequest,
} from './common';
import {
  parseXmlDocument,
  xmlAttr,
  xmlAttrLocal,
  xmlChild,
  xmlChildren,
  xmlDescendants,
  xmlLocalName,
  xmlResolveQName,
  xmlText,
  type XmlElement,
} from './xml';

export const DEFAULT_SOAP_COLLECTION_NAME = 'Imported SOAP requests';
export const DEFAULT_SOAPUI_COLLECTION_NAME = 'Imported SoapUI project';
export const DEFAULT_WSDL_COLLECTION_NAME = 'Imported WSDL services';

export type SoapImportKind = 'soapui' | 'wsdl';

export interface SoapImportResult {
  collection: CollectionModel;
  warnings: string[];
  requestCount: number;
  folderCount: number;
  kind: SoapImportKind;
}

type SoapVersion = '1.1' | '1.2';

interface QName {
  namespace: string;
  localName: string;
}

function stripXmlProlog(source: string): string {
  let text = source.replace(/^\uFEFF/, '').trimStart();
  while (text.startsWith('<?') || text.startsWith('<!--')) {
    if (text.startsWith('<?')) {
      const end = text.indexOf('?>');
      if (end < 0) return text;
      text = text.slice(end + 2).trimStart();
    } else {
      const end = text.indexOf('-->');
      if (end < 0) return text;
      text = text.slice(end + 3).trimStart();
    }
  }
  return text;
}

function rootOpeningTag(source: string): string | null {
  const cleaned = stripXmlProlog(source);
  if (!cleaned.startsWith('<')) return null;
  const match = /^<([A-Za-z_][\w.:-]*)(?=[\s/>])/.exec(cleaned);
  if (!match) return null;
  let end = cleaned.indexOf('>');
  if (end < 0) end = Math.min(cleaned.length, 4000);
  return cleaned.slice(0, end + 1);
}

export function looksLikeSoapUiProject(source: string): boolean {
  const tag = rootOpeningTag(source);
  if (!tag) return false;
  const match = /^<([A-Za-z_][\w.:-]*)/.exec(tag);
  return !!match && xmlLocalName(match[1]) === 'soapui-project';
}

export function looksLikeWsdlDocument(source: string): boolean {
  const tag = rootOpeningTag(source);
  if (!tag) return false;
  const match = /^<([A-Za-z_][\w.:-]*)/.exec(tag);
  if (!match) return false;
  const local = xmlLocalName(match[1]);
  if (local !== 'definitions' && local !== 'description') return false;
  if (/wsdl/i.test(tag) || /wsdl/i.test(match[1])) return true;
  const head = source.slice(0, 6000);
  return (
    /<(?:[A-Za-z_][\w.-]*:)?(?:service|portType|binding|message|interface)\b/.test(head) &&
    /wsdl/i.test(head)
  );
}

function soapVersionFromNamespace(namespace: string): SoapVersion | null {
  const lower = namespace.toLowerCase();
  if (
    lower.includes('wsdl/soap12') ||
    lower.includes('soap12') ||
    lower.includes('soap/1.2') ||
    lower.includes('2003/05')
  ) {
    return '1.2';
  }
  if (
    lower.includes('wsdl/soap') ||
    lower.includes('schemas.xmlsoap.org/soap') ||
    lower.includes('www.w3.org/ns/wsdl/soap')
  ) {
    return '1.1';
  }
  return null;
}

function isHttpBindingNamespace(namespace: string): boolean {
  const lower = namespace.toLowerCase();
  return lower.includes('wsdl/http') || /\/http\/?$/.test(lower);
}

function mergeVersion(
  current: SoapVersion | null,
  next: SoapVersion | null,
): SoapVersion | null {
  if (!next) return current;
  if (current === '1.2' || next === '1.2') return '1.2';
  return next;
}

function validSoapUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^https?:\/\//i.test(trimmed)) return true;
  return /\{\{[^{}]+\}\}/.test(trimmed);
}

function safeXmlName(value: string, fallback: string): string {
  const trimmed = value.trim();
  let name = trimmed.replace(/[^A-Za-z0-9_.-]+/g, '_');
  if (!name) name = fallback;
  if (/^[^A-Za-z_]/.test(name)) name = `_${name}`;
  return name;
}

// ---------------------------------------------------------------------------
// SOAP envelope generation
// ---------------------------------------------------------------------------

interface GenAttribute {
  name: string;
  value: string;
}

interface GenNode {
  localName: string;
  namespace: string;
  children: GenNode[];
  attributes: GenAttribute[];
  text?: string;
}

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeXmlAttr(value: string): string {
  return escapeXmlText(value).replace(/"/g, '&quot;');
}

class NamespaceScope {
  private map: Map<string, string>;
  private next: number;

  constructor(entries: Iterable<[string, string]> = [], next = 1) {
    this.map = new Map(entries);
    this.next = next;
  }

  clone(): NamespaceScope {
    return new NamespaceScope(this.map.entries(), this.next);
  }

  ensure(namespace: string): { prefix: string; declaration: string | null } {
    if (!namespace) return { prefix: '', declaration: null };
    const existing = this.map.get(namespace);
    if (existing !== undefined) return { prefix: existing, declaration: null };
    const used = new Set(this.map.values());
    let prefix = '';
    if (!used.has('tns')) {
      prefix = 'tns';
    } else {
      let index = this.next;
      while (used.has(`ns${index}`)) index++;
      prefix = `ns${index}`;
      this.next = index + 1;
    }
    this.map.set(namespace, prefix);
    return { prefix, declaration: `xmlns:${prefix}="${escapeXmlAttr(namespace)}"` };
  }
}

function serializeGenNode(node: GenNode, parentScope: NamespaceScope, depth: number): string {
  const scope = parentScope.clone();
  const ensured = scope.ensure(node.namespace);
  const qname = ensured.prefix ? `${ensured.prefix}:${node.localName}` : node.localName;
  const attrs: string[] = [];
  if (ensured.declaration) attrs.push(ensured.declaration);
  for (const attr of node.attributes) {
    attrs.push(`${attr.name}="${escapeXmlAttr(attr.value)}"`);
  }
  const attrText = attrs.length ? ` ${attrs.join(' ')}` : '';
  const pad = '  '.repeat(depth);
  if (node.children.length === 0 && !node.text) {
    return `${pad}<${qname}${attrText}/>`;
  }
  if (node.children.length === 0) {
    return `${pad}<${qname}${attrText}>${escapeXmlText(node.text ?? '')}</${qname}>`;
  }
  const childText = node.children
    .map((child) => serializeGenNode(child, scope, depth + 1))
    .join('\n');
  return `${pad}<${qname}${attrText}>\n${childText}\n${pad}</${qname}>`;
}

function buildSoapEnvelope(version: SoapVersion, bodyRoot: GenNode): string {
  const envNamespace =
    version === '1.2'
      ? 'http://www.w3.org/2003/05/soap-envelope'
      : 'http://schemas.xmlsoap.org/soap/envelope/';
  const scope = new NamespaceScope([[envNamespace, 'soapenv']], 1);
  const body = serializeGenNode(bodyRoot, scope, 2);
  return [
    `<soapenv:Envelope xmlns:soapenv="${envNamespace}">`,
    '  <soapenv:Header/>',
    '  <soapenv:Body>',
    body,
    '  </soapenv:Body>',
    '</soapenv:Envelope>',
  ].join('\n');
}

function buildSoapHeaders(version: SoapVersion, action: string | undefined): KeyValue[] {
  const headers: KeyValue[] = [];
  if (version === '1.2') {
    let contentType = 'application/soap+xml; charset=utf-8';
    if (action) {
      contentType += `; action="${action.replace(/"/g, '\\"')}"`;
    }
    headers.push({ key: 'Content-Type', value: contentType, enabled: true });
    return headers;
  }
  headers.push({ key: 'Content-Type', value: 'text/xml; charset=utf-8', enabled: true });
  if (action !== undefined) {
    headers.push({ key: 'SOAPAction', value: `"${action}"`, enabled: true });
  }
  return headers;
}

function makeSoapRequest(params: {
  name: string;
  url: string;
  version: SoapVersion;
  action?: string;
  envelope: string;
  auth?: ApiAuthModel;
}): RequestModel {
  return makeImportedRequest({
    name: params.name,
    method: 'POST',
    url: params.url.trim(),
    headers: buildSoapHeaders(params.version, params.action),
    body: bodyRaw(params.envelope, 'xml'),
    ...(params.auth ? { auth: params.auth } : {}),
  });
}

function makeFolder(name: string, items: ApiItemModel[]): FolderModel {
  return {
    kind: 'folder',
    id: newId('fld'),
    name,
    items,
    scripts: emptyScripts(),
    raw: { type: 'folder' },
  };
}

function uniqueName(base: string, used: Set<string>): string {
  const clean = base.trim() || 'Request';
  if (!used.has(clean)) {
    used.add(clean);
    return clean;
  }
  let index = 2;
  while (used.has(`${clean} ${index}`)) index++;
  const next = `${clean} ${index}`;
  used.add(next);
  return next;
}

function detectSoapVersion(xml: string): SoapVersion {
  return /https?:\/\/www\.w3\.org\/2003\/05\/soap-envelope/i.test(xml) ? '1.2' : '1.1';
}

function placeholderEnvelope(operationName: string, namespace: string): string {
  const bodyRoot: GenNode = {
    localName: safeXmlName(operationName, 'Operation'),
    namespace: namespace || 'http://example.com/',
    children: [],
    attributes: [],
  };
  return buildSoapEnvelope('1.1', bodyRoot);
}

// ---------------------------------------------------------------------------
// Inline XML Schema indexing and placeholder generation
// ---------------------------------------------------------------------------

interface SchemaInfo {
  targetNamespace: string;
  qualified: boolean;
}

interface SchemaEntry {
  node: XmlElement;
  schema: SchemaInfo;
}

interface SchemaModel {
  schemas: SchemaInfo[];
  elements: Map<string, SchemaEntry>;
  complexTypes: Map<string, SchemaEntry>;
  simpleTypes: Map<string, SchemaEntry>;
  elementsByLocal: Map<string, SchemaEntry[]>;
  complexTypesByLocal: Map<string, SchemaEntry[]>;
  simpleTypesByLocal: Map<string, SchemaEntry[]>;
}

function qKey(namespace: string, localName: string): string {
  return `${namespace}|${localName}`;
}

function qNameKey(q: QName): string {
  return qKey(q.namespace, q.localName);
}

function qNameDisplay(q: QName): string {
  return q.namespace ? `{${q.namespace}}${q.localName}` : q.localName;
}

function pushLocal<T>(map: Map<string, T[]>, key: string, value: T) {
  const list = map.get(key) ?? [];
  list.push(value);
  map.set(key, list);
}

function indexSchemas(root: XmlElement, warnings: ImportWarningLog): SchemaModel {
  const model: SchemaModel = {
    schemas: [],
    elements: new Map(),
    complexTypes: new Map(),
    simpleTypes: new Map(),
    elementsByLocal: new Map(),
    complexTypesByLocal: new Map(),
    simpleTypesByLocal: new Map(),
  };
  const visitSchema = (schemaEl: XmlElement) => {
    const targetNamespace = (xmlAttr(schemaEl, 'targetNamespace') ?? '').trim();
    const qualified =
      (xmlAttr(schemaEl, 'elementFormDefault') ?? '').trim().toLowerCase() === 'qualified';
    const schema: SchemaInfo = { targetNamespace, qualified };
    model.schemas.push(schema);
    for (const child of schemaEl.children) {
      const local = child.localName;
      if (local === 'import' || local === 'include' || local === 'redefine') {
        const location = (xmlAttr(child, 'schemaLocation') ?? xmlAttr(child, 'location') ?? '').trim();
        const namespace = (xmlAttr(child, 'namespace') ?? '').trim();
        if (location || namespace) {
          warnings.add(
            `XML schema ${local} "${location || namespace}" was not resolved; imported types may be missing from generated SOAP bodies.`,
          );
        }
        continue;
      }
      const name = (xmlAttr(child, 'name') ?? '').trim();
      if (!name) continue;
      const entry: SchemaEntry = { node: child, schema };
      if (local === 'element') {
        model.elements.set(qKey(targetNamespace, name), entry);
        pushLocal(model.elementsByLocal, name.toLowerCase(), entry);
      } else if (local === 'complexType') {
        model.complexTypes.set(qKey(targetNamespace, name), entry);
        pushLocal(model.complexTypesByLocal, name.toLowerCase(), entry);
      } else if (local === 'simpleType') {
        model.simpleTypes.set(qKey(targetNamespace, name), entry);
        pushLocal(model.simpleTypesByLocal, name.toLowerCase(), entry);
      }
    }
  };
  for (const typesEl of xmlDescendants(root, 'types')) {
    for (const child of typesEl.children) {
      if (child.localName === 'schema') visitSchema(child);
    }
  }
  return model;
}

function resolveIndexed(
  q: QName,
  model: SchemaModel,
  current: SchemaInfo | null,
  exactMap: Map<string, SchemaEntry>,
  localMap: Map<string, SchemaEntry[]>,
): SchemaEntry | null {
  const exact = exactMap.get(qNameKey(q));
  if (exact) return exact;
  if (!q.namespace && current) {
    const currentMatch = exactMap.get(qKey(current.targetNamespace, q.localName));
    if (currentMatch) return currentMatch;
  }
  const candidates = localMap.get(q.localName.toLowerCase()) ?? [];
  if (candidates.length === 1) return candidates[0];
  return null;
}

function resolveGlobalElement(model: SchemaModel, q: QName): SchemaEntry | null {
  return resolveIndexed(q, model, null, model.elements, model.elementsByLocal);
}

function resolveNamedType(
  model: SchemaModel,
  q: QName,
  current: SchemaInfo | null,
  kind: 'complex' | 'simple',
): SchemaEntry | null {
  return resolveIndexed(
    q,
    model,
    current,
    kind === 'complex' ? model.complexTypes : model.simpleTypes,
    kind === 'complex' ? model.complexTypesByLocal : model.simpleTypesByLocal,
  );
}

const XSD_BUILTINS = new Set([
  'anysimpletype',
  'anytype',
  'string',
  'normalizedstring',
  'token',
  'language',
  'name',
  'ncname',
  'nmtoken',
  'id',
  'idref',
  'entity',
  'boolean',
  'decimal',
  'integer',
  'nonpositiveinteger',
  'negativeinteger',
  'long',
  'int',
  'short',
  'byte',
  'nonnegativeinteger',
  'unsignedlong',
  'unsignedint',
  'unsignedshort',
  'unsignedbyte',
  'positiveinteger',
  'float',
  'double',
  'duration',
  'datetime',
  'time',
  'date',
  'gyearmonth',
  'gyear',
  'gmonthday',
  'gday',
  'gmonth',
  'hexbinary',
  'base64binary',
  'anyuri',
  'qname',
  'notation',
]);

function isBuiltinXsdType(q: QName): boolean {
  const namespace = q.namespace.toLowerCase();
  if (namespace.includes('xmlschema')) return true;
  return !q.namespace && XSD_BUILTINS.has(q.localName.toLowerCase());
}

interface BuildContext {
  model: SchemaModel;
  warnings: ImportWarningLog;
  nodes: number;
  depth: number;
  visitingTypes: Set<string>;
  visitingElements: Set<string>;
}

const MAX_SOAP_XML_NODES = 400;
const MAX_SOAP_XML_DEPTH = 20;

function makeBuildContext(model: SchemaModel, warnings: ImportWarningLog): BuildContext {
  return {
    model,
    warnings,
    nodes: 0,
    depth: 0,
    visitingTypes: new Set(),
    visitingElements: new Set(),
  };
}

function makeGenNode(name: string, namespace: string, ctx: BuildContext): GenNode {
  ctx.nodes++;
  return { localName: name, namespace, children: [], attributes: [] };
}

function withBuildDepth<T>(ctx: BuildContext, fn: () => T): T {
  ctx.depth++;
  try {
    return fn();
  } finally {
    ctx.depth--;
  }
}

function entryVisitKey(entry: SchemaEntry): string {
  const name = (xmlAttr(entry.node, 'name') ?? '').trim();
  return qKey(entry.schema.targetNamespace, name);
}

function buildGlobalElement(
  q: QName,
  ctx: BuildContext,
  warnMissing: boolean,
): GenNode {
  const entry = resolveGlobalElement(ctx.model, q);
  if (!entry) {
    if (warnMissing) {
      ctx.warnings.add(
        `WSDL schema element "${qNameDisplay(q)}" was not found in the inline schemas; generated a placeholder operation element.`,
      );
    }
    const ns = q.namespace || (ctx.model.schemas[0]?.targetNamespace ?? '');
    return makeGenNode(q.localName, ns, ctx);
  }
  const key = entryVisitKey(entry);
  if (ctx.visitingElements.has(key)) {
    return makeGenNode(q.localName, q.namespace || entry.schema.targetNamespace, ctx);
  }
  ctx.visitingElements.add(key);
  try {
    const namespace = q.namespace || entry.schema.targetNamespace;
    return buildElementNode(entry.node, entry.schema, ctx, q.localName, namespace);
  } finally {
    ctx.visitingElements.delete(key);
  }
}

function fillNodeFromType(
  node: GenNode,
  typeQName: QName,
  ctx: BuildContext,
): void {
  if (isBuiltinXsdType(typeQName)) return;
  const matchingSchema =
    ctx.model.schemas.find((schema) => schema.targetNamespace === typeQName.namespace) ??
    ctx.model.schemas[0] ??
    null;
  const complex = resolveNamedType(ctx.model, typeQName, matchingSchema, 'complex');
  if (complex) {
    const key = entryVisitKey(complex);
    if (ctx.visitingTypes.has(key)) return;
    if (ctx.depth >= MAX_SOAP_XML_DEPTH || ctx.nodes >= MAX_SOAP_XML_NODES) return;
    ctx.visitingTypes.add(key);
    try {
      withBuildDepth(ctx, () =>
        populateComplexType(complex.node, complex.schema, ctx, node.children, node.attributes),
      );
    } finally {
      ctx.visitingTypes.delete(key);
    }
    return;
  }
  const simple = resolveNamedType(ctx.model, typeQName, matchingSchema, 'simple');
  if (!simple) {
    ctx.warnings.add(
      `WSDL schema type "${qNameDisplay(typeQName)}" was not found in the inline schemas; generated empty placeholder values.`,
    );
  }
}

function buildElementNode(
  node: XmlElement,
  schema: SchemaInfo,
  ctx: BuildContext,
  name: string,
  namespace: string,
): GenNode {
  const out = makeGenNode(name, namespace, ctx);
  if (ctx.depth >= MAX_SOAP_XML_DEPTH || ctx.nodes >= MAX_SOAP_XML_NODES) return out;
  const inlineComplex = xmlChild(node, 'complexType');
  if (inlineComplex) {
    withBuildDepth(ctx, () =>
      populateComplexType(inlineComplex, schema, ctx, out.children, out.attributes),
    );
    return out;
  }
  const inlineSimple = xmlChild(node, 'simpleType');
  if (inlineSimple) return out;
  const typeRaw = xmlAttr(node, 'type');
  if (typeRaw) {
    const typeQ = xmlResolveQName(node, typeRaw);
    if (typeQ && !isBuiltinXsdType(typeQ)) {
      const complex = resolveNamedType(ctx.model, typeQ, schema, 'complex');
      if (complex) {
        const key = entryVisitKey(complex);
        if (!ctx.visitingTypes.has(key)) {
          ctx.visitingTypes.add(key);
          try {
            withBuildDepth(ctx, () =>
              populateComplexType(
                complex.node,
                complex.schema,
                ctx,
                out.children,
                out.attributes,
              ),
            );
          } finally {
            ctx.visitingTypes.delete(key);
          }
        }
      } else {
        const simple = resolveNamedType(ctx.model, typeQ, schema, 'simple');
        if (!simple) {
          ctx.warnings.add(
            `WSDL schema type "${qNameDisplay(typeQ)}" was not found in the inline schemas; generated empty placeholder values.`,
          );
        }
      }
    }
  }
  return out;
}

function buildLocalElement(
  node: XmlElement,
  schema: SchemaInfo,
  ctx: BuildContext,
): GenNode | null {
  if (ctx.depth >= MAX_SOAP_XML_DEPTH || ctx.nodes >= MAX_SOAP_XML_NODES) return null;
  const refRaw = xmlAttr(node, 'ref');
  if (refRaw) {
    const q = xmlResolveQName(node, refRaw);
    if (!q) return null;
    return buildGlobalElement(q, ctx, true);
  }
  const name = (xmlAttr(node, 'name') ?? '').trim() || 'element';
  const form = (xmlAttr(node, 'form') ?? '').trim().toLowerCase();
  const qualified = form ? form === 'qualified' : schema.qualified;
  const namespace = qualified ? schema.targetNamespace : '';
  return buildElementNode(node, schema, ctx, name, namespace);
}

function firstChoiceBranch(choice: XmlElement): XmlElement | null {
  for (const child of choice.children) {
    if (
      child.localName === 'element' ||
      child.localName === 'sequence' ||
      child.localName === 'all' ||
      child.localName === 'choice'
    ) {
      return child;
    }
  }
  return null;
}

function populateComplexType(
  complexEl: XmlElement,
  schema: SchemaInfo,
  ctx: BuildContext,
  outChildren: GenNode[],
  outAttributes: GenAttribute[],
): void {
  const visitExtension = (extension: XmlElement) => {
    const baseRaw = xmlAttr(extension, 'base');
    if (baseRaw) {
      const baseQ = xmlResolveQName(extension, baseRaw);
      if (baseQ && !isBuiltinXsdType(baseQ)) {
        const base = resolveNamedType(ctx.model, baseQ, schema, 'complex');
        if (base) {
          const key = entryVisitKey(base);
          if (!ctx.visitingTypes.has(key)) {
            ctx.visitingTypes.add(key);
            try {
              withBuildDepth(ctx, () =>
                populateComplexType(base.node, base.schema, ctx, outChildren, outAttributes),
              );
            } finally {
              ctx.visitingTypes.delete(key);
            }
          }
        } else {
          const simple = resolveNamedType(ctx.model, baseQ, schema, 'simple');
          if (!simple) {
            ctx.warnings.add(
              `WSDL schema type "${qNameDisplay(baseQ)}" was not found in the inline schemas; generated empty placeholder values.`,
            );
          }
        }
      }
    }
    for (const child of extension.children) visitNode(child);
  };

  const visitNode = (node: XmlElement) => {
    switch (node.localName) {
      case 'element': {
        const child = buildLocalElement(node, schema, ctx);
        if (child) outChildren.push(child);
        break;
      }
      case 'sequence':
      case 'all': {
        for (const child of node.children) visitNode(child);
        break;
      }
      case 'choice': {
        const first = firstChoiceBranch(node);
        if (first) visitNode(first);
        break;
      }
      case 'complexContent':
      case 'simpleContent': {
        const ext =
          node.children.find((child) => child.localName === 'extension') ??
          node.children.find((child) => child.localName === 'restriction');
        if (ext) visitExtension(ext);
        break;
      }
      case 'extension':
      case 'restriction': {
        visitExtension(node);
        break;
      }
      case 'attribute': {
        const use = (xmlAttr(node, 'use') ?? '').toLowerCase();
        const attrName = (xmlAttr(node, 'name') ?? '').trim();
        if (use === 'required' && attrName) {
          outAttributes.push({ name: attrName, value: '' });
        }
        break;
      }
      case 'group': {
        const nested = node.children.find(
          (child) =>
            child.localName === 'sequence' ||
            child.localName === 'all' ||
            child.localName === 'choice' ||
            child.localName === 'element',
        );
        if (nested) visitNode(nested);
        break;
      }
      default:
        break;
    }
  };

  for (const child of complexEl.children) visitNode(child);
}

// ---------------------------------------------------------------------------
// Unsupported policy / attachment scan
// ---------------------------------------------------------------------------

function scanUnsupportedFeatures(root: XmlElement, warnings: ImportWarningLog) {
  let security = false;
  let mtom = false;
  const visit = (el: XmlElement) => {
    const ns = el.namespace.toLowerCase();
    const local = el.localName.toLowerCase();
    if (
      ns.includes('ws-security') ||
      ns.includes('wsse') ||
      ns.includes('secext') ||
      ns.includes('oasis-200401-wss')
    ) {
      security = true;
    }
    if (
      ['security', 'usernametoken', 'transportbinding', 'supportingtokens', 'signedparts', 'encryptedparts'].includes(
        local,
      ) &&
      (ns.includes('security') ||
        ns.includes('wsse') ||
        ns.includes('secext') ||
        ns.includes('policy'))
    ) {
      security = true;
    }
    if (
      local.includes('optimizedmime') ||
      ns.includes('wsoma') ||
      local === 'attachment'
    ) {
      mtom = true;
    }
    for (const [key, value] of Object.entries(el.attributes)) {
      const lowerKey = key.toLowerCase();
      const lowerValue = value.toLowerCase();
      if (
        lowerKey.includes('expectedcontenttypes') ||
        lowerKey.includes('optimizedmime') ||
        lowerValue.includes('mtom') ||
        lowerValue.includes('multipart/related')
      ) {
        mtom = true;
      }
    }
    for (const child of el.children) visit(child);
  };
  visit(root);
  if (security) {
    warnings.add(
      'WS-Security policy assertions are not imported; configure authentication and headers manually.',
    );
  }
  if (mtom) {
    warnings.add(
      'MTOM/attachments are not imported; SOAP requests use XML envelopes only.',
    );
  }
}

// ---------------------------------------------------------------------------
// SoapUI project XML importer
// ---------------------------------------------------------------------------

function directEndpoint(scope: XmlElement): string {
  for (const child of scope.children) {
    if (child.localName === 'endpoint') {
      const text = xmlText(child).trim();
      if (text) return text;
    }
    if (child.localName === 'endpoints') {
      for (const endpoint of child.children) {
        if (endpoint.localName === 'endpoint') {
          const text = xmlText(endpoint).trim();
          if (text) return text;
        }
      }
    }
  }
  return '';
}

function interfaceEndpoint(iface: XmlElement): string {
  return directEndpoint(iface);
}

function findParentByLocal(el: XmlElement, localName: string): XmlElement | null {
  let current = el.parent;
  while (current) {
    if (current.localName === localName) return current;
    current = current.parent;
  }
  return null;
}

function collectSoapUiRequests(operation: XmlElement): XmlElement[] {
  const out: XmlElement[] = [];
  for (const el of xmlDescendants(operation, 'request')) {
    const hasIdentity = xmlAttr(el, 'name') !== undefined || xmlAttr(el, 'id') !== undefined;
    const hasBodyChild = el.children.some((child) => child.localName === 'request');
    const hasRequestChild = el.children.some(
      (child) =>
        child.localName === 'request' ||
        child.localName === 'endpoint' ||
        child.localName === 'credentials',
    );
    if (hasBodyChild || (hasIdentity && hasRequestChild)) {
      out.push(el);
    }
  }
  return out;
}

function firstDescendantText(root: XmlElement, names: string[]): string {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  for (const el of [root, ...xmlDescendants(root)]) {
    if (!wanted.has(el.localName.toLowerCase())) continue;
    const text = xmlText(el).trim();
    if (text) return text;
  }
  return '';
}

function directText(root: XmlElement, names: string[]): string {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  for (const child of root.children) {
    if (!wanted.has(child.localName.toLowerCase())) continue;
    const text = xmlText(child).trim();
    if (text) return text;
  }
  return '';
}

function parseSoapUiCredentials(
  scopes: XmlElement[],
  warnings: ImportWarningLog,
): ApiAuthModel | null {
  let credentials: XmlElement | null = null;
  for (const scope of scopes) {
    const found = xmlChild(scope, 'credentials');
    if (found) {
      credentials = found;
      break;
    }
  }
  const names = ['username', 'user', 'login'];
  const passwords = ['password', 'pass'];
  const authTypes = ['authType', 'selectedAuthProfile', 'authProfile'];
  const username = credentials
    ? firstDescendantText(credentials, names)
    : scopes.map((scope) => directText(scope, names)).find(Boolean) ?? '';
  const password = credentials
    ? firstDescendantText(credentials, passwords)
    : scopes.map((scope) => directText(scope, passwords)).find(Boolean) ?? '';
  const authType = credentials
    ? firstDescendantText(credentials, authTypes)
    : scopes.map((scope) => directText(scope, authTypes)).find(Boolean) ?? '';
  if (!username && !password) return null;
  const lowerType = authType.toLowerCase();
  if (
    lowerType.includes('oauth') ||
    lowerType.includes('bearer') ||
    lowerType.includes('digest') ||
    lowerType.includes('ntlm') ||
    lowerType.includes('kerberos') ||
    lowerType.includes('no auth') ||
    lowerType.includes('none')
  ) {
    warnings.add(
      `SoapUI auth type "${authType || 'unknown'}" is not imported; only Basic auth is mapped.`,
    );
    return null;
  }
  if (!username) {
    warnings.add('Skipped a SoapUI password without a username.');
    return null;
  }
  return makeAuth({ type: 'basic', username, password });
}

function soapUiRequestBody(request: XmlElement): string {
  const inner = xmlChild(request, 'request');
  if (!inner) return '';
  return xmlText(inner).trim();
}

function soapUiRequestName(operationName: string, requestName: string, count: number): string {
  const op = operationName.trim() || 'Operation';
  const rn = requestName.trim();
  if (!rn || rn.toLowerCase() === op.toLowerCase()) return op;
  if (/^request\s*\d*$/i.test(rn) && count <= 1) return op;
  return `${op} - ${rn}`;
}

function importSoapUiProject(
  root: XmlElement,
  warnings: ImportWarningLog,
): {
  folders: FolderModel[];
  requestCount: number;
  folderCount: number;
  suggestedName: string;
} {
  scanUnsupportedFeatures(root, warnings);
  const folders: FolderModel[] = [];
  let requestCount = 0;
  for (const el of xmlDescendants(root)) {
    const local = el.localName.toLowerCase();
    if (local !== 'restservice' && local !== 'rest-service') continue;
    const name = (xmlAttr(el, 'name') ?? '').trim() || 'REST service';
    warnings.add(`Skipped SoapUI REST service "${name}"; only SOAP projects are imported.`);
  }
  for (const iface of xmlDescendants(root, 'interface')) {
    const interfaceName = (xmlAttr(iface, 'name') ?? '').trim() || 'SOAP interface';
    const interfaceType = (xmlAttr(iface, 'type') ?? '').toLowerCase();
    const hasRestContent =
      interfaceType.includes('rest') ||
      xmlDescendants(iface).some((el) =>
        ['restresource', 'restmethod', 'restrequest'].includes(el.localName.toLowerCase()),
      );
    if (hasRestContent) {
      warnings.add(
        `Skipped SoapUI REST interface "${interfaceName}"; only SOAP interfaces are imported.`,
      );
      continue;
    }
    const ifaceEndpoint = interfaceEndpoint(iface);
    const ifaceNamespace = (xmlAttr(iface, 'namespace') ?? '').trim();
    const items: ApiItemModel[] = [];
    const usedNames = new Set<string>();
    const operations = xmlDescendants(iface, 'operation');
    for (const operation of operations) {
      const operationName =
        (xmlAttr(operation, 'name') ?? '').trim() ||
        (xmlAttr(operation, 'soapOperationName') ?? '').trim() ||
        'Operation';
      const actionAttr = xmlAttr(operation, 'action') ?? xmlAttr(operation, 'soapAction');
      const requests = collectSoapUiRequests(operation);
      if (requests.length === 0) {
        const call = xmlDescendants(operation, 'call')[0] ?? null;
        const endpoint =
          directEndpoint(operation) || (call ? directEndpoint(call) : '') || ifaceEndpoint;
        if (!validSoapUrl(endpoint)) {
          warnings.add(
            `Skipped SoapUI operation "${operationName}": no HTTP(S) endpoint was found.`,
          );
          continue;
        }
        warnings.add(
          `SoapUI operation "${operationName}" has no saved request; generated a placeholder request.`,
        );
        const envelope = placeholderEnvelope(operationName, ifaceNamespace);
        const version = detectSoapVersion(envelope);
        const name = uniqueName(operationName, usedNames);
        items.push(
          makeSoapRequest({
            name,
            url: endpoint,
            version,
            action: actionAttr,
            envelope,
          }),
        );
        requestCount++;
        continue;
      }
      for (const request of requests) {
        const requestLabel = (xmlAttr(request, 'name') ?? '').trim();
        const candidate = soapUiRequestName(operationName, requestLabel, requests.length);
        const call = findParentByLocal(request, 'call');
        const endpoint =
          directEndpoint(request) ||
          (call ? directEndpoint(call) : '') ||
          directEndpoint(operation) ||
          ifaceEndpoint;
        if (!validSoapUrl(endpoint)) {
          warnings.add(
            `Skipped SoapUI request "${candidate}": no HTTP(S) endpoint was found.`,
          );
          continue;
        }
        let envelope = soapUiRequestBody(request);
        if (!envelope) {
          warnings.add(
            `SoapUI request "${candidate}" has no stored envelope; generated a placeholder.`,
          );
          envelope = placeholderEnvelope(operationName, ifaceNamespace);
        }
        const version = detectSoapVersion(envelope);
        const scopes = [request, call, operation, iface].filter(
          (scope): scope is XmlElement => scope != null,
        );
        const auth = parseSoapUiCredentials(scopes, warnings);
        const name = uniqueName(candidate, usedNames);
        items.push(
          makeSoapRequest({
            name,
            url: endpoint,
            version,
            action: actionAttr,
            envelope,
            ...(auth ? { auth } : {}),
          }),
        );
        requestCount++;
      }
    }
    if (items.length > 0) folders.push(makeFolder(interfaceName, items));
  }
  const suggestedName =
    (xmlAttr(root, 'name') ?? '').trim() || DEFAULT_SOAPUI_COLLECTION_NAME;
  return { folders, requestCount, folderCount: folders.length, suggestedName };
}

// ---------------------------------------------------------------------------
// WSDL 1.1 and WSDL 2.0 import
// ---------------------------------------------------------------------------

interface WsdlPart {
  name: string;
  elementQName?: QName;
  typeQName?: QName;
  node: XmlElement;
}

interface WsdlMessage {
  name: string;
  parts: WsdlPart[];
}

interface WsdlPortTypeOperation {
  name: string;
  inputMessageQName?: QName;
}

interface WsdlPortType {
  name: string;
  operations: Map<string, WsdlPortTypeOperation>;
}

interface WsdlBindingOperation {
  name: string;
  action?: string;
  style?: string;
  bodyNamespace?: string;
  use?: string;
  hasSoapHeader: boolean;
}

interface WsdlBinding {
  name: string;
  portTypeQName?: QName;
  soapVersion: SoapVersion | null;
  hasHttpBinding: boolean;
  style?: string;
  operations: WsdlBindingOperation[];
}

interface KeyedIndex<T> {
  byKey: Map<string, T>;
  byLocal: Map<string, T[]>;
}

function createKeyedIndex<T>(): KeyedIndex<T> {
  return { byKey: new Map(), byLocal: new Map() };
}

function addIndexed<T>(
  index: KeyedIndex<T>,
  namespace: string,
  localName: string,
  value: T,
  options?: { byLocal?: boolean },
) {
  index.byKey.set(qKey(namespace, localName), value);
  if (options?.byLocal !== false) pushLocal(index.byLocal, localName, value);
}

function lookupIndexed<T>(index: KeyedIndex<T>, q: QName | null | undefined): T | null {
  if (!q) return null;
  const exact = index.byKey.get(qNameKey(q));
  if (exact) return exact;
  const candidates = index.byLocal.get(q.localName) ?? [];
  if (candidates.length === 1) return candidates[0];
  // Unprefixed QNames in WSDL often inherit the document's default WSDL
  // namespace instead of the targetNamespace, so a local-name scan is useful.
  if (candidates.length > 1) return candidates[0];
  return null;
}

function buildWsdl11Body(input: {
  operationName: string;
  style: string;
  inputMessage: WsdlMessage | null;
  bodyNamespace?: string;
  targetNamespace: string;
  ctx: BuildContext;
}): GenNode {
  const { operationName, style, inputMessage, ctx } = input;
  const rootName = safeXmlName(operationName, 'Operation');
  const rootNamespace = input.bodyNamespace || input.targetNamespace || '';
  if (inputMessage && inputMessage.parts.length > 0 && style !== 'rpc') {
    const elementPart = inputMessage.parts.find((part) => part.elementQName);
    if (elementPart?.elementQName) {
      return buildGlobalElement(elementPart.elementQName, ctx, true);
    }
    const root = makeGenNode(rootName, rootNamespace, ctx);
    for (const part of inputMessage.parts) {
      const partNode = makeGenNode(
        safeXmlName(part.name, 'part'),
        rootNamespace,
        ctx,
      );
      if (part.typeQName) fillNodeFromType(partNode, part.typeQName, ctx);
      root.children.push(partNode);
    }
    return root;
  }
  const root = makeGenNode(rootName, rootNamespace, ctx);
  if (style === 'rpc' && inputMessage) {
    for (const part of inputMessage.parts) {
      const partNode = makeGenNode(safeXmlName(part.name, 'arg'), rootNamespace, ctx);
      if (part.typeQName) fillNodeFromType(partNode, part.typeQName, ctx);
      root.children.push(partNode);
    }
  }
  return root;
}

function importWsdl11(
  root: XmlElement,
  schemaModel: SchemaModel,
  warnings: ImportWarningLog,
): {
  folders: FolderModel[];
  requestCount: number;
  folderCount: number;
  suggestedName: string;
} {
  const targetNamespace = (xmlAttr(root, 'targetNamespace') ?? '').trim();
  for (const importEl of xmlChildren(root, 'import')) {
    const namespace = (xmlAttr(importEl, 'namespace') ?? '').trim();
    const location = (xmlAttr(importEl, 'location') ?? '').trim();
    warnings.add(
      `WSDL import "${location || namespace || 'imported namespace'}" was not resolved; imported operations or types may be incomplete.`,
    );
  }

  const messages = createKeyedIndex<WsdlMessage>();
  for (const messageEl of xmlChildren(root, 'message')) {
    const name = (xmlAttr(messageEl, 'name') ?? '').trim();
    if (!name) continue;
    const parts: WsdlPart[] = xmlChildren(messageEl, 'part')
      .map((partEl) => {
        const partName = (xmlAttr(partEl, 'name') ?? '').trim() || 'part';
        const element = xmlResolveQName(partEl, xmlAttr(partEl, 'element'));
        const type = xmlResolveQName(partEl, xmlAttr(partEl, 'type'));
        return {
          name: partName,
          ...(element ? { elementQName: element } : {}),
          ...(type ? { typeQName: type } : {}),
          node: partEl,
        };
      })
      .filter(Boolean);
    addIndexed(messages, targetNamespace, name, { name, parts });
  }

  const portTypes = createKeyedIndex<WsdlPortType>();
  for (const portTypeEl of xmlChildren(root, 'portType')) {
    const name = (xmlAttr(portTypeEl, 'name') ?? '').trim();
    if (!name) continue;
    const operations = new Map<string, WsdlPortTypeOperation>();
    for (const opEl of xmlChildren(portTypeEl, 'operation')) {
      const opName = (xmlAttr(opEl, 'name') ?? '').trim();
      if (!opName) continue;
      const inputEl = xmlChild(opEl, 'input');
      const messageQ = inputEl
        ? xmlResolveQName(inputEl, xmlAttr(inputEl, 'message')) ?? undefined
        : undefined;
      operations.set(opName, { name: opName, inputMessageQName: messageQ });
    }
    addIndexed(portTypes, targetNamespace, name, { name, operations });
  }

  const bindings = createKeyedIndex<WsdlBinding>();
  for (const bindingEl of xmlChildren(root, 'binding')) {
    const name = (xmlAttr(bindingEl, 'name') ?? '').trim();
    if (!name) continue;
    let soapVersion: SoapVersion | null = null;
    let hasHttpBinding = false;
    let style: string | undefined;
    for (const child of bindingEl.children) {
      if (child.localName === 'binding') {
        soapVersion = mergeVersion(soapVersion, soapVersionFromNamespace(child.namespace));
        if (isHttpBindingNamespace(child.namespace)) hasHttpBinding = true;
        style = xmlAttr(child, 'style') ?? style;
      }
    }
    const operations: WsdlBindingOperation[] = [];
    for (const opEl of xmlChildren(bindingEl, 'operation')) {
      const opName = (xmlAttr(opEl, 'name') ?? '').trim() || 'operation';
      let action: string | undefined;
      let opStyle: string | undefined;
      let bodyNamespace: string | undefined;
      let bodyUse: string | undefined;
      let hasSoapHeader = false;
      for (const child of opEl.children) {
        if (child.localName === 'operation') {
          const version = soapVersionFromNamespace(child.namespace);
          soapVersion = mergeVersion(soapVersion, version);
          if (isHttpBindingNamespace(child.namespace)) hasHttpBinding = true;
          const actionAttr = xmlAttr(child, 'soapAction');
          if (actionAttr !== undefined) action = actionAttr;
          opStyle = xmlAttr(child, 'style') ?? opStyle;
        }
      }
      const inputEl = xmlChild(opEl, 'input');
      if (inputEl) {
        for (const descendant of xmlDescendants(inputEl)) {
          if (descendant.localName === 'body') {
            soapVersion = mergeVersion(
              soapVersion,
              soapVersionFromNamespace(descendant.namespace),
            );
            if (isHttpBindingNamespace(descendant.namespace)) hasHttpBinding = true;
            if (bodyNamespace === undefined) {
              bodyNamespace = xmlAttr(descendant, 'namespace');
            }
            if (bodyUse === undefined) bodyUse = xmlAttr(descendant, 'use');
          } else if (
            descendant.localName === 'header' &&
            soapVersionFromNamespace(descendant.namespace) !== null
          ) {
            hasSoapHeader = true;
          }
        }
      }
      operations.push({
        name: opName,
        ...(action !== undefined ? { action } : {}),
        ...(opStyle !== undefined ? { style: opStyle } : {}),
        ...(bodyNamespace !== undefined ? { bodyNamespace } : {}),
        ...(bodyUse !== undefined ? { use: bodyUse } : {}),
        hasSoapHeader,
      });
    }
    addIndexed(bindings, targetNamespace, name, {
      name,
      portTypeQName: xmlResolveQName(bindingEl, xmlAttr(bindingEl, 'type')) ?? undefined,
      soapVersion,
      hasHttpBinding,
      ...(style !== undefined ? { style } : {}),
      operations,
    });
  }

  const folders: FolderModel[] = [];
  let requestCount = 0;
  let firstServiceName = '';
  for (const serviceEl of xmlChildren(root, 'service')) {
    const serviceName = (xmlAttr(serviceEl, 'name') ?? '').trim() || 'Service';
    if (!firstServiceName) firstServiceName = serviceName;
    for (const portEl of xmlChildren(serviceEl, 'port')) {
      const portName = (xmlAttr(portEl, 'name') ?? '').trim() || 'Port';
      const addressEl = portEl.children.find((child) => child.localName === 'address') ?? null;
      const soapVersionAtAddress = addressEl
        ? soapVersionFromNamespace(addressEl.namespace)
        : null;
      if (!addressEl || !soapVersionAtAddress) {
        if (addressEl) {
          warnings.add(
            `Skipped non-SOAP WSDL port "${serviceName} / ${portName}" (only SOAP 1.1/1.2 bindings are imported).`,
          );
        } else {
          warnings.add(
            `Skipped WSDL port "${serviceName} / ${portName}": no SOAP address location was found.`,
          );
        }
        continue;
      }
      const endpoint = (xmlAttr(addressEl, 'location') ?? '').trim();
      if (!validSoapUrl(endpoint)) {
        warnings.add(
          `Skipped WSDL port "${serviceName} / ${portName}": SOAP address "${endpoint}" is not an HTTP(S) URL.`,
        );
        continue;
      }
      const bindingQName = xmlResolveQName(portEl, xmlAttr(portEl, 'binding'));
      const binding = lookupIndexed(bindings, bindingQName);
      if (!binding) {
        warnings.add(
          `Skipped WSDL port "${serviceName} / ${portName}": binding "${bindingQName?.localName ?? ''}" was not found.`,
        );
        continue;
      }
      if (!binding.soapVersion && binding.hasHttpBinding) {
        warnings.add(
          `Skipped non-SOAP WSDL binding "${binding.name}" (HTTP bindings are not imported).`,
        );
        continue;
      }
      const version = mergeVersion(binding.soapVersion, soapVersionAtAddress) ?? '1.1';
      const portType = lookupIndexed(portTypes, binding.portTypeQName);
      if (binding.portTypeQName && !portType) {
        warnings.add(
          `WSDL binding "${binding.name}" references missing portType "${binding.portTypeQName.localName}"; request bodies use placeholder operation elements.`,
        );
      }
      const folderName =
        serviceName === portName ? serviceName : `${serviceName} · ${portName}`;
      const items: ApiItemModel[] = [];
      const usedNames = new Set<string>();
      for (const operation of binding.operations) {
        const portTypeOperation = portType?.operations.get(operation.name) ?? null;
        const inputMessage = portTypeOperation?.inputMessageQName
          ? lookupIndexed(messages, portTypeOperation.inputMessageQName)
          : null;
        if (portTypeOperation?.inputMessageQName && !inputMessage) {
          warnings.add(
            `WSDL operation "${operation.name}" references missing message "${portTypeOperation.inputMessageQName.localName}"; generated a placeholder request body.`,
          );
        }
        const ctx = makeBuildContext(schemaModel, warnings);
        const style = (operation.style ?? binding.style ?? 'document').toLowerCase();
        const bodyRoot = buildWsdl11Body({
          operationName: operation.name,
          style,
          inputMessage,
          bodyNamespace: operation.bodyNamespace,
          targetNamespace,
          ctx,
        });
        const envelope = buildSoapEnvelope(version, bodyRoot);
        if (operation.hasSoapHeader) {
          warnings.add(
            `WSDL binding "${binding.name}" defines SOAP headers; header parts are not imported, add them manually.`,
          );
        }
        if (operation.use && operation.use.toLowerCase() === 'encoded') {
          warnings.add(
            `SOAP encoded use on binding "${binding.name}" is imported with literal XML placeholders; encoding rules are not applied.`,
          );
        }
        items.push(
          makeSoapRequest({
            name: uniqueName(operation.name, usedNames),
            url: endpoint,
            version,
            action: operation.action,
            envelope,
          }),
        );
        requestCount++;
      }
      if (items.length > 0) folders.push(makeFolder(folderName, items));
    }
  }

  const suggestedName =
    (xmlAttr(root, 'name') ?? '').trim() ||
    firstServiceName ||
    DEFAULT_WSDL_COLLECTION_NAME;
  return { folders, requestCount, folderCount: folders.length, suggestedName };
}

interface Wsdl2InterfaceInput {
  elementQName?: QName;
  action?: string;
}

interface Wsdl2InterfaceOperation {
  name: string;
  input?: Wsdl2InterfaceInput;
}

interface Wsdl2Interface {
  name: string;
  operations: Map<string, Wsdl2InterfaceOperation>;
}

interface Wsdl2BindingOperation {
  name: string;
  action?: string;
  style?: string;
}

interface Wsdl2Binding {
  name: string;
  interfaceQName?: QName;
  soapVersion: SoapVersion | null;
  hasHttpBinding: boolean;
  style?: string;
  operations: Wsdl2BindingOperation[];
}

function importWsdl20(
  root: XmlElement,
  schemaModel: SchemaModel,
  warnings: ImportWarningLog,
): {
  folders: FolderModel[];
  requestCount: number;
  folderCount: number;
  suggestedName: string;
} {
  const targetNamespace = (xmlAttr(root, 'targetNamespace') ?? '').trim();
  for (const importEl of xmlChildren(root, 'import')) {
    const namespace = (xmlAttr(importEl, 'namespace') ?? '').trim();
    const location = (xmlAttr(importEl, 'location') ?? '').trim();
    warnings.add(
      `WSDL import "${location || namespace || 'imported namespace'}" was not resolved; imported operations or types may be incomplete.`,
    );
  }

  const interfaces = createKeyedIndex<Wsdl2Interface>();
  for (const interfaceEl of xmlChildren(root, 'interface')) {
    const name = (xmlAttr(interfaceEl, 'name') ?? '').trim();
    if (!name) continue;
    const operations = new Map<string, Wsdl2InterfaceOperation>();
    for (const opEl of xmlChildren(interfaceEl, 'operation')) {
      const opName = (xmlAttr(opEl, 'name') ?? '').trim();
      if (!opName) continue;
      const inputEl = xmlChild(opEl, 'input');
      let input: Wsdl2InterfaceInput | undefined;
      if (inputEl) {
        const elementQ =
          xmlResolveQName(inputEl, xmlAttr(inputEl, 'element')) ?? undefined;
        const action =
          xmlAttr(inputEl, 'action') ??
          xmlAttrLocal(inputEl, 'Action') ??
          xmlAttrLocal(inputEl, 'action');
        input = {
          ...(elementQ ? { elementQName: elementQ } : {}),
          ...(action !== undefined ? { action } : {}),
        };
      }
      operations.set(opName, { name: opName, ...(input ? { input } : {}) });
    }
    addIndexed(interfaces, targetNamespace, name, { name, operations });
  }

  const parseDeclaredVersion = (el: XmlElement): SoapVersion | null => {
    const raw = (
      xmlAttr(el, 'soapVersion') ??
      xmlAttr(el, 'version') ??
      xmlAttrLocal(el, 'version') ??
      xmlAttrLocal(el, 'soapVersion') ??
      ''
    )
      .trim()
      .toLowerCase();
    if (!raw) return null;
    if (raw.includes('1.2') || raw.includes('2003')) return '1.2';
    if (raw.includes('1.1')) return '1.1';
    return null;
  };
  const isWsdl2SoapNamespace = (namespace: string): boolean => {
    const lower = namespace.toLowerCase();
    return lower.includes('w3.org/ns/wsdl/soap') || lower.includes('w3.org/ns/wsdl/soap12');
  };
  const isSoapBindingType = (type: string): boolean => {
    const lower = type.trim().toLowerCase();
    return lower.includes('/wsdl/soap') || lower.endsWith('/soap') || lower.includes('/soap12');
  };
  const isWsdl2HttpType = (type: string): boolean => {
    const lower = type.trim().toLowerCase();
    return lower.includes('/wsdl/http') || lower.endsWith('/http');
  };

  const bindings = createKeyedIndex<Wsdl2Binding>();
  for (const bindingEl of xmlChildren(root, 'binding')) {
    const name = (xmlAttr(bindingEl, 'name') ?? '').trim();
    if (!name) continue;
    const bindingType = (xmlAttr(bindingEl, 'type') ?? '').trim();
    const bindingDeclaredVersion = parseDeclaredVersion(bindingEl);
    let soapVersion: SoapVersion | null = isSoapBindingType(bindingType)
      ? bindingDeclaredVersion ?? '1.2'
      : bindingDeclaredVersion;
    let hasHttpBinding = isWsdl2HttpType(bindingType);
    let style: string | undefined;
    for (const child of bindingEl.children) {
      if (child.localName !== 'binding') continue;
      const childDeclaredVersion = parseDeclaredVersion(child);
      if (isWsdl2SoapNamespace(child.namespace)) {
        if (childDeclaredVersion) {
          soapVersion = mergeVersion(soapVersion, childDeclaredVersion);
        } else if (!soapVersion) {
          soapVersion = '1.2';
        }
      } else {
        soapVersion = mergeVersion(soapVersion, soapVersionFromNamespace(child.namespace));
      }
      if (isHttpBindingNamespace(child.namespace) || isWsdl2HttpType(xmlAttr(child, 'protocol') ?? '')) {
        hasHttpBinding = true;
      }
      style = xmlAttr(child, 'style') ?? style;
    }
    const operations: Wsdl2BindingOperation[] = [];
    for (const opEl of xmlChildren(bindingEl, 'operation')) {
      const refQ = xmlResolveQName(opEl, xmlAttr(opEl, 'ref'));
      const opName =
        (xmlAttr(opEl, 'name') ?? '').trim() ||
        (refQ?.localName ?? '').trim() ||
        'Operation';
      let action: string | undefined =
        xmlAttr(opEl, 'soapAction') ??
        xmlAttr(opEl, 'action') ??
        xmlAttrLocal(opEl, 'action') ??
        xmlAttrLocal(opEl, 'soapAction');
      let opStyle = xmlAttr(opEl, 'style');
      for (const child of opEl.children) {
        if (child.localName === 'operation') {
          const childDeclaredVersion = parseDeclaredVersion(child);
          if (isWsdl2SoapNamespace(child.namespace)) {
            if (childDeclaredVersion) {
              soapVersion = mergeVersion(soapVersion, childDeclaredVersion);
            } else if (!soapVersion) {
              soapVersion = '1.2';
            }
          } else {
            soapVersion = mergeVersion(soapVersion, soapVersionFromNamespace(child.namespace));
          }
          if (isWsdl2HttpType(xmlAttr(child, 'protocol') ?? '')) {
            hasHttpBinding = true;
          }
          if (isHttpBindingNamespace(child.namespace)) hasHttpBinding = true;
          const actionAttr =
            xmlAttr(child, 'soapAction') ??
            xmlAttr(child, 'action') ??
            xmlAttrLocal(child, 'action');
          if (actionAttr !== undefined) action = actionAttr;
          opStyle = xmlAttr(child, 'style') ?? opStyle;
        } else if (child.localName === 'input' || child.localName === 'output') {
          if (action === undefined) {
            action = xmlAttrLocal(child, 'Action') ?? xmlAttrLocal(child, 'action');
          }
        }
      }
      operations.push({
        name: opName,
        ...(action !== undefined ? { action } : {}),
        ...(opStyle !== undefined ? { style: opStyle } : {}),
      });
    }
    addIndexed(bindings, targetNamespace, name, {
      name,
      interfaceQName:
        xmlAttr(bindingEl, 'interface') !== undefined
          ? xmlResolveQName(bindingEl, xmlAttr(bindingEl, 'interface')) ?? undefined
          : undefined,
      soapVersion,
      hasHttpBinding,
      ...(style !== undefined ? { style } : {}),
      operations,
    });
  }

  const folders: FolderModel[] = [];
  let requestCount = 0;
  let firstServiceName = '';
  for (const serviceEl of xmlChildren(root, 'service')) {
    const serviceName = (xmlAttr(serviceEl, 'name') ?? '').trim() || 'Service';
    if (!firstServiceName) firstServiceName = serviceName;
    for (const endpointEl of xmlChildren(serviceEl, 'endpoint')) {
      const endpointName = (xmlAttr(endpointEl, 'name') ?? '').trim() || 'Endpoint';
      const bindingQName = xmlResolveQName(endpointEl, xmlAttr(endpointEl, 'binding'));
      const binding = lookupIndexed(bindings, bindingQName);
      if (binding && !binding.soapVersion && binding.hasHttpBinding) {
        warnings.add(
          `Skipped non-SOAP WSDL binding "${binding.name}" (HTTP bindings are not imported).`,
        );
        continue;
      }
      const addressEl = endpointEl.children.find((child) => child.localName === 'address') ?? null;
      let soapVersionAtAddress: SoapVersion | null = null;
      if (addressEl) {
        if (isWsdl2SoapNamespace(addressEl.namespace)) {
          soapVersionAtAddress = parseDeclaredVersion(addressEl) ?? '1.2';
        } else {
          soapVersionAtAddress = soapVersionFromNamespace(addressEl.namespace);
        }
      }
      let endpoint =
        addressEl
          ? (xmlAttr(addressEl, 'location') ??
              xmlAttr(addressEl, 'address') ??
              xmlText(addressEl)
            ).trim()
          : '';
      if (!endpoint) {
        endpoint = (
          xmlAttr(endpointEl, 'address') ??
          xmlAttr(endpointEl, 'location') ??
          ''
        ).trim();
      }
      if (!endpoint) {
        if (addressEl && !soapVersionAtAddress) {
          warnings.add(
            `Skipped non-SOAP WSDL endpoint "${serviceName} / ${endpointName}" (only SOAP 1.1/1.2 bindings are imported).`,
          );
        } else {
          warnings.add(
            `Skipped WSDL endpoint "${serviceName} / ${endpointName}": no SOAP address location was found.`,
          );
        }
        continue;
      }
      if (!validSoapUrl(endpoint)) {
        warnings.add(
          `Skipped WSDL endpoint "${serviceName} / ${endpointName}": SOAP address "${endpoint}" is not an HTTP(S) URL.`,
        );
        continue;
      }
      if (!binding) {
        warnings.add(
          `Skipped WSDL endpoint "${serviceName} / ${endpointName}": binding "${bindingQName?.localName ?? ''}" was not found.`,
        );
        continue;
      }
      if (!binding.soapVersion && !soapVersionAtAddress && !binding.hasHttpBinding) {
        // WSDL 2.0 SOAP bindings default to SOAP 1.2 when no version is given.
        binding.soapVersion = '1.2';
      }
      const version = mergeVersion(binding.soapVersion, soapVersionAtAddress) ?? '1.2';
      const wsdlInterface = lookupIndexed(interfaces, binding.interfaceQName);
      if (binding.interfaceQName && !wsdlInterface) {
        warnings.add(
          `WSDL binding "${binding.name}" references missing interface "${binding.interfaceQName.localName}"; request bodies use placeholder operation elements.`,
        );
      }
      const folderName =
        serviceName === endpointName ? serviceName : `${serviceName} · ${endpointName}`;
      const items: ApiItemModel[] = [];
      const usedNames = new Set<string>();
      for (const operation of binding.operations) {
        const interfaceOperation = wsdlInterface?.operations.get(operation.name) ?? null;
        const action = operation.action ?? interfaceOperation?.input?.action;
        const ctx = makeBuildContext(schemaModel, warnings);
        let bodyRoot: GenNode;
        const inputElement = interfaceOperation?.input?.elementQName;
        if (inputElement) {
          bodyRoot = buildGlobalElement(inputElement, ctx, true);
        } else {
          if (wsdlInterface && interfaceOperation) {
            warnings.add(
              `WSDL 2.0 operation "${operation.name}" has no input element; generated a placeholder operation element.`,
            );
          }
          bodyRoot = makeGenNode(
            safeXmlName(operation.name, 'Operation'),
            targetNamespace,
            ctx,
          );
        }
        const envelope = buildSoapEnvelope(version, bodyRoot);
        items.push(
          makeSoapRequest({
            name: uniqueName(operation.name, usedNames),
            url: endpoint,
            version,
            action,
            envelope,
          }),
        );
        requestCount++;
      }
      if (items.length > 0) folders.push(makeFolder(folderName, items));
    }
  }
  const suggestedName =
    (xmlAttr(root, 'name') ?? '').trim() ||
    firstServiceName ||
    DEFAULT_WSDL_COLLECTION_NAME;
  return { folders, requestCount, folderCount: folders.length, suggestedName };
}

function importWsdlDocument(
  root: XmlElement,
  warnings: ImportWarningLog,
): {
  folders: FolderModel[];
  requestCount: number;
  folderCount: number;
  suggestedName: string;
} {
  scanUnsupportedFeatures(root, warnings);
  const schemaModel = indexSchemas(root, warnings);
  return root.localName === 'description'
    ? importWsdl20(root, schemaModel, warnings)
    : importWsdl11(root, schemaModel, warnings);
}

export function importSoapDocument(
  document: string,
  options?: { fallbackName?: string },
): SoapImportResult {
  const normalized = String(document ?? '').replace(/^\uFEFF/, '');
  if (!normalized.trim()) {
    throw new Error(
      'The SoapUI/WSDL input is empty. Paste a SoapUI project XML or WSDL 1.1/2.0 document.',
    );
  }
  const root = parseXmlDocument(normalized);
  let kind: SoapImportKind;
  if (root.localName === 'soapui-project') kind = 'soapui';
  else if (root.localName === 'definitions' || root.localName === 'description') kind = 'wsdl';
  else {
    throw new Error(
      `Unsupported XML root <${root.name}>: expected <soapui-project> or WSDL <definitions>/<description>.`,
    );
  }
  const warnings = new ImportWarningLog(200);
  const result =
    kind === 'soapui'
      ? importSoapUiProject(root, warnings)
      : importWsdlDocument(root, warnings);
  if (result.requestCount === 0) {
    const warningList = warnings.finish();
    const detail = warningList.length ? ` ${warningList[0]}` : '';
    throw new Error(
      kind === 'soapui'
        ? `No importable SoapUI SOAP requests were found.${detail}`
        : `No importable WSDL SOAP operations were found.${detail}`,
    );
  }
  const warningList = warnings.finish();
  const requestedName = (options?.fallbackName ?? '').trim();
  const name = requestedName || result.suggestedName || DEFAULT_SOAP_COLLECTION_NAME;
  const collection = makeImportedCollection(name, result.folders);
  return {
    collection,
    warnings: warningList,
    requestCount: result.requestCount,
    folderCount: result.folderCount,
    kind,
  };
}

export function looksLikeSoapDocument(source: string): boolean {
  return looksLikeSoapUiProject(source) || looksLikeWsdlDocument(source);
}
