/**
 * UniFi source org ids for per-site rows.
 *
 * A site row is `${hostId}|${siteId}`: the console it lives on, then the
 * site. Host ids contain ':' but never '|', so the first '|' divides them.
 * A bare hostId (no pipe, or an empty site part) is the legacy
 * whole-console mapping.
 */

export interface ParsedUniFiOrgId {
  hostId: string;
  siteId: string | null;
}

export function formatSiteOrgId(hostId: string, siteId: string): string {
  if (!hostId.trim() || !siteId.trim()) {
    throw new Error('UniFi site org id needs both a console id and a site id.');
  }
  if (hostId.includes('|') || siteId.includes('|')) {
    throw new Error('UniFi site org id parts must not contain "|".');
  }
  return `${hostId}|${siteId}`;
}

export function parseUniFiOrgId(raw: string): ParsedUniFiOrgId | null {
  if (!raw.trim()) return null;
  const pipe = raw.indexOf('|');
  if (pipe === -1) return { hostId: raw, siteId: null };
  const hostId = raw.slice(0, pipe);
  const sitePart = raw.slice(pipe + 1);
  if (!hostId.trim()) return null;
  return { hostId, siteId: sitePart.trim() ? sitePart : null };
}

/**
 * The first existing mapping that a new org id would clash with, or null.
 *
 * A console mapped as a whole and one of its sites must not both be mapped:
 * the same devices would sync twice. Two sites of one console, and anything
 * on another console, do not clash. An id that cannot be read clashes with
 * nothing.
 */
export function findUniFiMappingOverlap(existingOrgIds: readonly string[], newOrgId: string): string | null {
  const next = parseUniFiOrgId(newOrgId);
  if (!next) return null;
  for (const existingOrgId of existingOrgIds) {
    const existing = parseUniFiOrgId(existingOrgId);
    if (!existing || existing.hostId !== next.hostId) continue;
    if ((existing.siteId === null) !== (next.siteId === null)) return existingOrgId;
  }
  return null;
}
