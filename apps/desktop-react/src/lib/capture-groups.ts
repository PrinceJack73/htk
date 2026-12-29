import type { ExchangeRow } from '@shared/contract';
import { exchangeSizes } from './response-insights';

/** A site is promoted into a group once it has at least this many exchanges. */
export const CAPTURE_GROUP_MIN_SIZE = 3;
export const UNKNOWN_CAPTURE_DOMAIN = 'Unknown';

export interface CaptureDomainStats {
  domain: string;
  totalCount: number;
  errorCount: number;
  totalBytes: number;
  lastSeenAt: number;
}

export interface CaptureGroupSummary extends CaptureDomainStats {
  /** Exchanges for this domain that survive the active filter/search. */
  matchingCount: number;
  expanded: boolean;
}

export type CaptureListItem =
  | {
      kind: 'group';
      key: string;
      group: CaptureGroupSummary;
    }
  | {
      kind: 'row';
      key: string;
      row: ExchangeRow;
      /** Set when this row is rendered as a child of an expanded group. */
      groupDomain?: string;
    };

// Common two-label public suffixes. This is intentionally a compact list
// rather than a full PSL dependency; unknown suffixes fall back to the final
// two labels, which is the right answer for the vast majority of hosts.
const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
  'ac.in',
  'ac.jp',
  'ac.nz',
  'ac.uk',
  'co.id',
  'co.il',
  'co.in',
  'co.jp',
  'co.kr',
  'co.nz',
  'co.pk',
  'co.th',
  'co.uk',
  'co.za',
  'com.ar',
  'com.au',
  'com.br',
  'com.cn',
  'com.co',
  'com.hk',
  'com.mx',
  'com.my',
  'com.ph',
  'com.pk',
  'com.sg',
  'com.tr',
  'com.tw',
  'com.vn',
  'edu.au',
  'edu.pk',
  'go.jp',
  'gov.au',
  'gov.cn',
  'gov.in',
  'gov.pk',
  'gov.uk',
  'me.uk',
  'net.au',
  'net.br',
  'net.cn',
  'net.in',
  'net.nz',
  'net.pk',
  'net.uk',
  'ne.jp',
  'org.au',
  'org.br',
  'org.cn',
  'org.in',
  'org.nz',
  'org.pk',
  'org.uk',
  'or.jp',
]);

const IPv4Pattern = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export function exchangeHostname(row: ExchangeRow): string {
  try {
    return new URL(row.url).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return '';
  }
}

/** Registrable website label (eTLD+1) used to group requests. */
export function groupDomainForHostname(rawHostname: string): string {
  const hostname = rawHostname.trim().toLowerCase().replace(/\.$/, '');
  if (!hostname) return UNKNOWN_CAPTURE_DOMAIN;
  // IPv6 literals (with or without brackets), IPv4 and localhost stay intact.
  if (hostname.includes(':') || IPv4Pattern.test(hostname)) return hostname;
  const labels = hostname.split('.').filter(Boolean);
  if (labels.length <= 2) return hostname;
  const suffix = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
  if (MULTI_LABEL_PUBLIC_SUFFIXES.has(suffix)) {
    return labels.slice(-3).join('.');
  }
  return suffix;
}

const domainCache = new WeakMap<ExchangeRow, string>();

export function captureGroupDomain(row: ExchangeRow): string {
  const cached = domainCache.get(row);
  if (cached !== undefined) return cached;
  const domain = groupDomainForHostname(exchangeHostname(row));
  domainCache.set(row, domain);
  return domain;
}

const responseByteCache = new WeakMap<ExchangeRow, number>();

function rowResponseBytes(row: ExchangeRow): number {
  const cached = responseByteCache.get(row);
  if (cached !== undefined) return cached;
  const bytes = exchangeSizes(row).responseTotal;
  responseByteCache.set(row, bytes);
  return bytes;
}

/** Full-capture totals per website, independent of any active filter. */
export function captureDomainStats(
  rows: readonly ExchangeRow[],
): Map<string, CaptureDomainStats> {
  const stats = new Map<string, CaptureDomainStats>();
  for (const row of rows) {
    const domain = captureGroupDomain(row);
    let entry = stats.get(domain);
    if (!entry) {
      entry = {
        domain,
        totalCount: 0,
        errorCount: 0,
        totalBytes: 0,
        lastSeenAt: 0,
      };
      stats.set(domain, entry);
    }
    entry.totalCount += 1;
    if (row.status >= 400) entry.errorCount += 1;
    entry.totalBytes += rowResponseBytes(row);
    if (row.startedAtUnixMs > entry.lastSeenAt) entry.lastSeenAt = row.startedAtUnixMs;
  }
  return stats;
}

export interface BuildCaptureListOptions {
  expandedDomains: ReadonlySet<string>;
  minGroupSize?: number;
  /** Full-capture stats to keep groups stable while server search replaces rows. */
  domainStats?: ReadonlyMap<string, CaptureDomainStats>;
}

/**
 * Build the flattened, virtualizer-friendly capture list.
 *
 * Group membership is decided from the full capture (`allRows`), while the
 * visible rows come from the active filter/search (`visibleRows`). That keeps
 * a group stable when a filter leaves only one or two matching rows inside it.
 */
export function buildCaptureList(
  allRows: readonly ExchangeRow[],
  visibleRows: readonly ExchangeRow[],
  options: BuildCaptureListOptions,
): CaptureListItem[] {
  if (visibleRows.length === 0) return [];
  const minGroupSize = options.minGroupSize ?? CAPTURE_GROUP_MIN_SIZE;
  const statsByDomain = options.domainStats ?? captureDomainStats(allRows);

  const visibleByDomain = new Map<string, ExchangeRow[]>();
  for (const row of visibleRows) {
    const domain = captureGroupDomain(row);
    let list = visibleByDomain.get(domain);
    if (!list) {
      list = [];
      visibleByDomain.set(domain, list);
    }
    list.push(row);
  }

  const items: CaptureListItem[] = [];
  const emittedGroups = new Set<string>();
  for (const row of visibleRows) {
    const domain = captureGroupDomain(row);
    const stats = statsByDomain.get(domain);
    if (stats && stats.totalCount >= minGroupSize) {
      if (emittedGroups.has(domain)) continue;
      emittedGroups.add(domain);
      const matchingRows = visibleByDomain.get(domain) ?? [];
      const expanded = options.expandedDomains.has(domain);
      items.push({
        kind: 'group',
        key: `group:${domain}`,
        group: {
          ...stats,
          matchingCount: matchingRows.length,
          expanded,
        },
      });
      if (expanded) {
        for (const child of matchingRows) {
          items.push({
            kind: 'row',
            key: `row:${child.id}`,
            row: child,
            groupDomain: domain,
          });
        }
      }
      continue;
    }
    items.push({ kind: 'row', key: `row:${row.id}`, row });
  }
  return items;
}
