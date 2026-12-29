/**
 * Order for lists of upstream organizations (any integration driver).
 *
 * A to Z by name, case-insensitive, with numbers in natural order so
 * "Site 2" sorts before "Site 10". Equal names fall back to the upstream
 * id, so the order never depends on the order the API returned them.
 */
export type OrderableUpstreamOrg = { externalId: string; name: string };

export function compareUpstreamOrgs(a: OrderableUpstreamOrg, b: OrderableUpstreamOrg): number {
  const byName = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  return byName !== 0 ? byName : a.externalId.localeCompare(b.externalId, undefined, { numeric: true, sensitivity: 'base' });
}

/** Returns a sorted copy; the input array is never mutated. */
export function sortUpstreamOrgs<T extends OrderableUpstreamOrg>(orgs: readonly T[]): T[] {
  return [...orgs].sort(compareUpstreamOrgs);
}
