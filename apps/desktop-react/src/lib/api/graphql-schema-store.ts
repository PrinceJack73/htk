/**
 * Device-local GraphQL schema references (recent locations and per-request
 * local files) stored in ~/.htk/graphql_schema_refs.json, never inside the
 * collection document.
 */

export const GRAPHQL_SCHEMA_REFS_FILE = 'graphql_schema_refs.json';
export const GRAPHQL_SCHEMA_DOCS_FILE = 'graphql_schema_docs.json';

export interface GraphqlSchemaLocation {
  kind: 'file' | 'url';
  location: string;
}

export interface GraphqlSchemaStoreData {
  recent: GraphqlSchemaLocation[];
  requestFiles: Record<string, string>;
}

export function locationDisplayName(location: GraphqlSchemaLocation): string {
  const trimmed = location.location.trim();
  if (location.kind === 'url') return trimmed;
  const parts = trimmed.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : trimmed;
}

export async function loadGraphqlSchemaStore(): Promise<GraphqlSchemaStoreData> {
  try {
    const raw = await window.htk.storage.read(GRAPHQL_SCHEMA_REFS_FILE);
    if (!raw) return { recent: [], requestFiles: {} };
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      return { recent: [], requestFiles: {} };
    }
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      return { recent: [], requestFiles: {} };
    }
    const map = decoded as Record<string, unknown>;
    const recent: GraphqlSchemaLocation[] = [];
    const seen = new Set<string>();
    if (Array.isArray(map['recent'])) {
      for (const item of map['recent']) {
        if (!item || typeof item !== 'object') continue;
        const entry = item as Record<string, unknown>;
        const kind = entry['kind'];
        const location = entry['location'];
        if ((kind !== 'file' && kind !== 'url') || typeof location !== 'string') {
          continue;
        }
        const trimmed = location.trim();
        if (!trimmed) continue;
        const key = `${kind}:${trimmed}`;
        if (seen.has(key)) continue;
        seen.add(key);
        recent.push({ kind, location: trimmed });
      }
    }
    const requestFiles: Record<string, string> = {};
    const files = map['request_files'];
    if (files && typeof files === 'object' && !Array.isArray(files)) {
      for (const [key, value] of Object.entries(files as Record<string, unknown>)) {
        const id = String(key).trim();
        if (id && typeof value === 'string' && value.trim()) {
          requestFiles[id] = value.trim();
        }
      }
    }
    return { recent, requestFiles };
  } catch {
    return { recent: [], requestFiles: {} };
  }
}

export async function saveGraphqlSchemaStore(
  data: GraphqlSchemaStoreData,
): Promise<void> {
  try {
    await window.htk.storage.write(
      GRAPHQL_SCHEMA_REFS_FILE,
      JSON.stringify(
        {
          version: 1,
          recent: data.recent.map((entry) => ({
            kind: entry.kind,
            location: entry.location,
          })),
          request_files: data.requestFiles,
        },
        null,
        2,
      ),
    );
  } catch {
    // Persistence is best effort.
  }
}

export function rememberRecentSchemaLocation(
  data: GraphqlSchemaStoreData,
  location: GraphqlSchemaLocation,
): GraphqlSchemaStoreData {
  const recent = [
    location,
    ...data.recent.filter(
      (entry) =>
        !(entry.kind === location.kind && entry.location === location.location),
    ),
  ].slice(0, 12);
  return { ...data, recent };
}

export function forgetRecentSchemaLocation(
  data: GraphqlSchemaStoreData,
  location: GraphqlSchemaLocation,
): GraphqlSchemaStoreData {
  return {
    ...data,
    recent: data.recent.filter(
      (entry) =>
        !(entry.kind === location.kind && entry.location === location.location),
    ),
  };
}


export interface StoredSchemaDocument {
  path: string;
  text: string;
}

export async function loadGraphqlSchemaDocs(): Promise<
  Record<string, StoredSchemaDocument>
> {
  try {
    const raw = await window.htk.storage.read(GRAPHQL_SCHEMA_DOCS_FILE);
    if (!raw) return {};
    const decoded = JSON.parse(raw);
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return {};
    const map = (decoded as Record<string, unknown>)['documents'];
    if (!map || typeof map !== 'object' || Array.isArray(map)) return {};
    const out: Record<string, StoredSchemaDocument> = {};
    for (const [key, value] of Object.entries(map as Record<string, unknown>)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const entry = value as Record<string, unknown>;
      if (
        typeof entry['path'] === 'string' &&
        entry['path'].trim() &&
        typeof entry['text'] === 'string'
      ) {
        out[key] = { path: entry['path'].trim(), text: entry['text'] };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export async function saveGraphqlSchemaDocs(
  docs: Record<string, StoredSchemaDocument>,
): Promise<void> {
  try {
    await window.htk.storage.write(
      GRAPHQL_SCHEMA_DOCS_FILE,
      JSON.stringify({ version: 1, documents: docs }, null, 2),
    );
  } catch {
    // Persistence is best effort.
  }
}
