import {
  problemMessage,
  type CompanyMatchSuggestionDto,
  type CompanyMatchTier,
  type IntegrationCompanyMappingDto,
} from '@weavestream/shared';
import { sortUpstreamOrgs } from '../upstream-org-order';

/**
 * Framework-free logic for the Organizations matching screen: merging the
 * suggestions into one row per upstream organization, choosing the best
 * suggestion, counts, search, paging. No React here, so it is unit-tested
 * directly (org-matching-model.spec.ts).
 */

export const UNREACHABLE = 'Could not reach Weavestream. Check the connection and try again.';

/** The API's per-request limit for mappings. */
export const MAPPINGS_PER_REQUEST = 500;
/** Small on purpose: each company takes a source read, and a failure loses at most one answer. */
export const COMPANIES_PER_REQUEST = 25;

export const PAGE_SIZES = [25, 50, 100] as const;
export const DEFAULT_PAGE_SIZE = 25;

export type MatchTab = 'unmatched' | 'matched';
export type MatchFilter = 'all' | 'suggested' | 'none';

/** The score badge text for a fuzzy suggestion (0..1), shared with the create-mapping dialog. */
export const scoreText = (score: number) => `${Math.round(score * 100)}% match`;

/** A one-to-one match on the organization's own name: safe to accept in one press. */
export const isExact = (s: CompanyMatchSuggestionDto) => s.tier === 'name' && !s.ambiguous;

export type UnmatchedRow = {
  /** Upstream organization id; also the React key. */
  id: string;
  externalId: string;
  name: string;
  /** The one suggestion offered for this organization, or null when none. */
  best: CompanyMatchSuggestionDto | null;
  /** Several companies are close, or the best pick is not a clean one-to-one match. */
  ambiguous: boolean;
  /** How many companies were suggested for this organization. */
  candidateCount: number;
};

export type MatchedRow = {
  /** Mapping id. */
  id: string;
  externalId: string;
  name: string;
  mapping: IntegrationCompanyMappingDto;
};

const TIER_RANK: Record<CompanyMatchTier, number> = { name: 3, domain: 2, fuzzy: 1 };

/**
 * Best first. A clean match beats an ambiguous one; then the stronger tier
 * (name, domain, fuzzy); then the higher score; then company name and id, so
 * the pick never depends on the order the API returned them.
 */
export function compareSuggestions(a: CompanyMatchSuggestionDto, b: CompanyMatchSuggestionDto): number {
  if (a.ambiguous !== b.ambiguous) return a.ambiguous ? 1 : -1;
  if (TIER_RANK[a.tier] !== TIER_RANK[b.tier]) return TIER_RANK[b.tier] - TIER_RANK[a.tier];
  const scoreA = a.score ?? 0;
  const scoreB = b.score ?? 0;
  if (scoreA !== scoreB) return scoreB - scoreA;
  const byName = a.companyName.localeCompare(b.companyName, undefined, { numeric: true, sensitivity: 'base' });
  return byName !== 0 ? byName : a.companyId.localeCompare(b.companyId);
}

/**
 * One row per upstream organization with no mapping: the organizations that
 * have suggestions (best one chosen) and those the API lists as unmatched.
 * An organization already mapped is dropped, so it never shows in both tabs
 * while the mapping prop is newer than the suggestions read.
 */
export function buildUnmatchedRows(
  suggestions: readonly CompanyMatchSuggestionDto[],
  unmatched: ReadonlyArray<{ externalOrgId: string; name: string }>,
  mappedOrgIds: ReadonlySet<string>,
): UnmatchedRow[] {
  const byOrg = new Map<string, { name: string; list: CompanyMatchSuggestionDto[] }>();
  for (const s of suggestions) {
    if (mappedOrgIds.has(s.externalOrgId)) continue;
    const entry = byOrg.get(s.externalOrgId) ?? { name: s.externalOrgName, list: [] };
    entry.list.push(s);
    byOrg.set(s.externalOrgId, entry);
  }
  const rows: UnmatchedRow[] = [];
  for (const [externalId, { name, list }] of byOrg) {
    const best = [...list].sort(compareSuggestions)[0] ?? null;
    rows.push({
      id: externalId,
      externalId,
      name,
      best,
      ambiguous: list.length > 1 || (best?.ambiguous ?? false),
      candidateCount: list.length,
    });
  }
  for (const u of unmatched) {
    if (mappedOrgIds.has(u.externalOrgId) || byOrg.has(u.externalOrgId)) continue;
    byOrg.set(u.externalOrgId, { name: u.name, list: [] });
    rows.push({ id: u.externalOrgId, externalId: u.externalOrgId, name: u.name, best: null, ambiguous: false, candidateCount: 0 });
  }
  return sortUpstreamOrgs(rows);
}

export function buildMatchedRows(mappings: readonly IntegrationCompanyMappingDto[]): MatchedRow[] {
  return sortUpstreamOrgs(
    mappings.map((mapping) => ({
      id: mapping.id,
      externalId: mapping.externalOrgId,
      name: mapping.externalOrgName ?? mapping.externalOrgId,
      mapping,
    })),
  );
}

export function chipCounts(rows: readonly UnmatchedRow[]): { all: number; suggested: number; none: number } {
  const suggested = rows.filter((r) => r.best !== null).length;
  return { all: rows.length, suggested, none: rows.length - suggested };
}

/** Case-insensitive substring over the upstream name and the upstream id. An empty query matches everything. */
export function matchesSearch(name: string, id: string, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (q === '') return true;
  return name.toLowerCase().includes(q) || id.toLowerCase().includes(q);
}

export function filterUnmatched(rows: readonly UnmatchedRow[], filter: MatchFilter, query: string): UnmatchedRow[] {
  return rows.filter(
    (r) =>
      (filter === 'all' || (filter === 'suggested' ? r.best !== null : r.best === null)) &&
      matchesSearch(r.name, r.externalId, query),
  );
}

export function filterMatched(rows: readonly MatchedRow[], query: string): MatchedRow[] {
  return rows.filter((r) => matchesSearch(r.name, r.externalId, query));
}

export function pageCount(total: number, size: number): number {
  return Math.max(1, Math.ceil(total / size));
}

/** The page asked for, clamped into range, with its slice of items. */
export function pageSlice<T>(items: readonly T[], page: number, size: number): { items: T[]; page: number; pages: number } {
  const pages = pageCount(items.length, size);
  const current = Math.min(Math.max(1, page), pages);
  const start = (current - 1) * size;
  return { items: items.slice(start, start + size), page: current, pages };
}

export function chunks<T>(items: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
}

/** The real cause; the API's own throttle has no operator text of its own. */
export function failureText(res: { status: number; problem?: unknown }, fallback: string): string {
  const text = problemMessage(res.problem);
  return res.status === 429 && (!text || /ThrottlerException|^Too Many Requests$/i.test(text))
    ? 'Too many requests. Wait a minute, then try again.'
    : (text ?? fallback);
}
