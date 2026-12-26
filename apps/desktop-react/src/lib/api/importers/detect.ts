/** Best-effort format detection for API collection imports. */
import { looksLikeHarDocument } from './har';
import { looksLikeBrunoDocument } from './bruno';
import { looksLikeCurlDocument } from './curl';
import { looksLikeGrpcurlDocument } from './grpcurl';
import { looksLikeRequestlyDocument } from './requestly';
import { looksLikeSoapDocument } from './soap';

export type ApiImportFormat =
  | 'postman'
  | 'openapi'
  | 'httpFile'
  | 'insomnia'
  | 'curl'
  | 'grpcurl'
  | 'soap'
  | 'har'
  | 'bruno'
  | 'requestly';

export function detectApiImportFormat(source: string): ApiImportFormat | null {
  const trimmed = source.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let decoded: unknown;
    try {
      decoded = JSON.parse(trimmed);
    } catch {
      return null;
    }
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      return null;
    }
    if (looksLikeRequestlyDocument(trimmed)) return 'requestly';
    if (looksLikeHarDocument(trimmed)) return 'har';
    const map = decoded as Record<string, any>;
    const type = String(map['_type'] ?? '').toLowerCase();
    if (type === 'export' || type === 'workspace') {
      const resources = map['resources'];
      if (
        Array.isArray(resources) &&
        resources.some(
          (item) =>
            item &&
            typeof item === 'object' &&
            String((item as Record<string, unknown>)['_type'] ?? '').toLowerCase() ===
              'request',
        )
      ) {
        return 'insomnia';
      }
    }
    if (map['openapi'] != null || map['swagger'] != null) return 'openapi';
    const info = map['info'];
    if (info && typeof info === 'object') {
      const schema = String((info as Record<string, any>)['schema'] ?? '').toLowerCase();
      if (
        schema.includes('postman') ||
        (info as Record<string, any>)['_postman_id'] != null ||
        map['_postman_id'] != null
      ) {
        return 'postman';
      }
    }
    if (map['info'] && typeof map['info'] === 'object' && Array.isArray(map['item'])) {
      return 'postman';
    }
    return null;
  }
  if (/^(openapi|swagger)\s*:/m.test(trimmed)) return 'openapi';
  if (looksLikeSoapDocument(trimmed)) return 'soap';
  if (looksLikeGrpcurlDocument(trimmed)) return 'grpcurl';
  if (looksLikeBrunoDocument(trimmed)) return 'bruno';
  if (
    trimmed.includes('###') ||
    /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\S+/im.test(trimmed)
  ) {
    return 'httpFile';
  }
  if (looksLikeCurlDocument(trimmed)) return 'curl';
  return null;
}

export const API_IMPORT_FORMAT_LABELS: Record<ApiImportFormat, string> = {
  postman: 'Postman collection',
  openapi: 'OpenAPI 3 (JSON/YAML)',
  httpFile: '.http file',
  insomnia: 'Insomnia export',
  curl: 'cURL command',
  grpcurl: 'gRPCurl command',
  soap: 'SoapUI project / WSDL',
  har: 'HAR 1.2 export',
  bruno: 'Bruno request',
  requestly: 'Requestly export',
};
