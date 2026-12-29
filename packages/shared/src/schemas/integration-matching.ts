import { z } from 'zod';
import { companySlugSchema } from './company.js';

// ---------------------------------------------------------------------
// Company match suggestions (Organizations tab)
// ---------------------------------------------------------------------

/**
 * How a suggestion was found, strongest first:
 *   - `name`: the normalised org name (or one of its aliases) equals the
 *     normalised company name;
 *   - `domain`: email domains seen in the source org overlap the company's
 *     website or monitored domains.
 *
 * There is no `exact` tier: Weavestream records no external id on a
 * company today, so a recorded-id match cannot be offered.
 */
export const companyMatchTierSchema = z.enum(['name', 'domain', 'fuzzy']);
export type CompanyMatchTier = z.infer<typeof companyMatchTierSchema>;

export const companyMatchSuggestionSchema = z.object({
  externalOrgId: z.string(),
  externalOrgName: z.string(),
  companyId: z.guid(),
  companyName: z.string(),
  tier: companyMatchTierSchema,
  /** Fixed operator text naming what matched (a domain, "name", "parent name", "Similar name"). */
  reason: z.string(),
  /** Not a clean one-to-one name or domain match (several candidates, or only a parent name): the operator must pick. */
  ambiguous: z.boolean(),
  /** Similarity 0..1 for a `fuzzy` suggestion (see `suggestMatches`). Absent for the other tiers. */
  score: z.number().min(0).max(1).optional(),
});
export type CompanyMatchSuggestionDto = z.infer<typeof companyMatchSuggestionSchema>;

export const companyMatchSuggestionsSchema = z.object({
  suggestions: z.array(companyMatchSuggestionSchema),
  /** Source orgs not mapped yet with no suggestion: candidates for "Create company". */
  unmatched: z.array(z.object({ externalOrgId: z.string(), name: z.string() })),
  /** False when the driver cannot report email domains (the domain tier was skipped). */
  domainTier: z.boolean(),
});
export type CompanyMatchSuggestionsDto = z.infer<typeof companyMatchSuggestionsSchema>;

const externalOrgIdSchema = z.string().trim().min(1).max(256);

/** `POST /admin/integrations/:id/mappings/bulk`: accept reviewed suggestions. */
export const bulkCreateMappingsSchema = z
  .object({
    mappings: z
      .array(
        z
          .object({
            externalOrgId: externalOrgIdSchema,
            companyId: z.guid(),
            /**
             * Accepted as an exact one-to-one match: refused when the company
             * holds another organization of this integration by the time it is
             * saved. Absent for a match the operator reviewed and picked.
             */
            exclusive: z.boolean().optional(),
          })
          .strict(),
      )
      .min(1)
      .max(500)
      .refine((rows) => new Set(rows.map((r) => r.externalOrgId)).size === rows.length, 'Each organization may appear once.'),
  })
  .strict();
export type BulkCreateMappingsInput = z.infer<typeof bulkCreateMappingsSchema>;

/**
 * `POST /admin/integrations/:id/companies-from-source`: create one company
 * per source org and map it. `confirm` must be true: companies are never
 * created without the operator's explicit confirmation.
 */
export const createCompaniesFromSourceSchema = z
  .object({
    externalOrgIds: z
      .array(externalOrgIdSchema)
      .min(1)
      .max(200)
      .refine((ids) => new Set(ids).size === ids.length, 'Each organization may appear once.'),
    confirm: z.literal(true),
  })
  .strict();
export type CreateCompaniesFromSourceInput = z.infer<typeof createCompaniesFromSourceSchema>;

export const bulkMappingResultSchema = z.object({
  created: z.number().int(),
  /** The organizations that were mapped; the count above. */
  createdOrgIds: z.array(z.string()),
  /** Every other organization of the request, with a fixed reason (already mapped, could not be created, not tried, ...). */
  skipped: z.array(z.object({ externalOrgId: z.string(), reason: z.string() })),
});
export type BulkMappingResultDto = z.infer<typeof bulkMappingResultSchema>;

// ---------------------------------------------------------------------
// Deep links from a source system ("Open in Weavestream")
// ---------------------------------------------------------------------

/** Drivers whose records can be opened by their source id. */
export const integrationResolveDriverSchema = z.enum(['halopsa']);

/**
 * `GET /integrations/resolve`: a source record id to the Weavestream page
 * the signed-in user may read. Ids are digits only (Halo ids are integers),
 * so nothing else reaches a query.
 */
export const integrationResolveQuerySchema = z
  .object({
    driver: integrationResolveDriverSchema,
    kind: z.enum(['client', 'user']),
    externalId: z.string().regex(/^[0-9]{1,12}$/),
  })
  .strict();
export type IntegrationResolveQuery = z.infer<typeof integrationResolveQuerySchema>;

export const integrationResolveResultSchema = z.object({
  companyId: z.guid(),
  /** For the portal pages, which use the slug. */
  companySlug: companySlugSchema,
  /** Set for a user: the People asset. */
  assetId: z.guid().nullable(),
});
export type IntegrationResolveResultDto = z.infer<typeof integrationResolveResultSchema>;

// ---------------------------------------------------------------------
// Company name normalisation (match suggestions)
// ---------------------------------------------------------------------

const LEGAL_SUFFIXES = new Set(['ltd', 'limited', 'plc', 'llp', 'llc', 'inc', 'incorporated', 'co', 'company', 'corp', 'corporation']);

/**
 * Folds a company name for comparison: case, accents, `&`/`and`,
 * punctuation, a leading "The", and trailing legal suffixes (Ltd, Limited,
 * PLC, ...), so "The Example Group Ltd" and "EXAMPLE GROUP LIMITED" are
 * equal. A name that is only a suffix ("Ltd") keeps it. Empty when nothing
 * is left.
 */
export function normalizeCompanyName(raw: string): string {
  const tokens = raw
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens[0] === 'the' && tokens.length > 1) tokens.shift();
  while (tokens.length > 1 && LEGAL_SUFFIXES.has(tokens[tokens.length - 1]!)) tokens.pop();
  return tokens.join(' ');
}

/** A fuzzy name match needs at least this similarity (0..1). */
export const COMPANY_NAME_MIN_SCORE = 0.75;
/** Candidates whose similarity is within this of the best one are a tie: the operator must pick. */
export const COMPANY_NAME_TIE_DELTA = 0.03;

/**
 * Jaro similarity (0..1) of two strings: matching characters within a
 * sliding window, penalised for transpositions.
 */
function jaro(a: string, b: string): number {
  if (a === b) return 1;
  const la = a.length;
  const lb = b.length;
  if (la === 0 || lb === 0) return 0;
  const window = Math.max(0, Math.floor(Math.max(la, lb) / 2) - 1);
  const aHit = new Array<boolean>(la).fill(false);
  const bHit = new Array<boolean>(lb).fill(false);
  let matches = 0;
  for (let i = 0; i < la; i++) {
    const to = Math.min(i + window + 1, lb);
    for (let j = Math.max(0, i - window); j < to; j++) {
      if (!bHit[j] && a[i] === b[j]) {
        aHit[i] = true;
        bHit[j] = true;
        matches++;
        break;
      }
    }
  }
  if (matches === 0) return 0;
  let halfTranspositions = 0;
  let k = 0;
  for (let i = 0; i < la; i++) {
    if (!aHit[i]) continue;
    while (!bHit[k]) k++;
    if (a[i] !== b[k]) halfTranspositions++;
    k++;
  }
  const t = halfTranspositions / 2;
  return (matches / la + matches / lb + (matches - t) / matches) / 3;
}

/**
 * Jaro-Winkler similarity (0..1). The common-prefix bonus (up to 4
 * characters) applies only above the usual 0.7 Jaro floor, so unrelated
 * strings that share a first letter are not lifted.
 */
export function jaroWinkler(a: string, b: string): number {
  const j = jaro(a, b);
  if (j <= 0.7) return j;
  let prefix = 0;
  while (prefix < 4 && prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  return j + prefix * 0.1 * (1 - j);
}

/**
 * Similarity of two company names, 0..1: both are folded with
 * `normalizeCompanyName`, then compared with Jaro-Winkler. Equal folded
 * names score 1; an empty fold scores 0, so it never matches.
 */
export function companyNameSimilarity(a: string, b: string): number {
  const x = normalizeCompanyName(a);
  const y = normalizeCompanyName(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  return jaroWinkler(x, y);
}

export interface CompanyNameCandidate {
  id: string;
  name: string;
}

export type CompanyNameMatch =
  | { status: 'none' }
  | { status: 'match'; candidate: CompanyNameCandidate; score: number }
  | { status: 'tie'; candidates: Array<CompanyNameCandidate & { score: number }> };

/**
 * The best of `candidates` for an upstream organization name.
 *
 * Candidates scoring below `minScore` are dropped. When the best two are
 * within `tieDelta` of each other, every candidate within `tieDelta` of the
 * best is returned as a tie: nothing is picked for the operator. Ties are
 * ordered by score, then id, so the result is deterministic.
 */
export function suggestMatches(
  upstreamName: string,
  candidates: readonly CompanyNameCandidate[],
  options: { minScore?: number; tieDelta?: number } = {},
): CompanyNameMatch {
  const minScore = options.minScore ?? COMPANY_NAME_MIN_SCORE;
  const tieDelta = options.tieDelta ?? COMPANY_NAME_TIE_DELTA;
  const scored = candidates
    .map((c) => ({ id: c.id, name: c.name, score: companyNameSimilarity(upstreamName, c.name) }))
    .filter((c) => c.score >= minScore)
    .sort((p, q) => q.score - p.score || (p.id < q.id ? -1 : p.id > q.id ? 1 : 0));
  const best = scored[0];
  if (!best) return { status: 'none' };
  const close = scored.filter((c) => best.score - c.score <= tieDelta);
  if (close.length > 1) return { status: 'tie', candidates: close };
  return { status: 'match', candidate: { id: best.id, name: best.name }, score: best.score };
}

/**
 * The registrable-looking host of an email address or URL, lowercased; null
 * when none. A value with a scheme or a path is a URL: an `@` in its query
 * or path ("?to=ops@other.example") is not its host.
 */
export function domainOf(value: string): string | null {
  const trimmed = value.trim().toLowerCase();
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//;
  const isUrl = scheme.test(trimmed) || trimmed.includes('/');
  const at = trimmed.lastIndexOf('@');
  let host = !isUrl && at >= 0
    ? trimmed.slice(at + 1)
    : (trimmed.replace(scheme, '').split(/[/?#]/)[0] ?? '').replace(/^.*@/, '').split(':')[0] ?? '';
  host = host.replace(/^www\./, '').replace(/\.$/, '');
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host : null;
}
