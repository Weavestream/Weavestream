/**
 * MAC address comparison for match-first adoption (see
 * AssetsService.resolveLegacyAdoption). Both sides are reduced to twelve
 * lowercase hex digits; separators (`:`, `-`, `.`) and surrounding
 * whitespace carry no identity.
 */

const MAC_HEX = /^[0-9a-f]{12}$/;

/** The twelve-hex-digit form of a MAC address, or null when the value is not one. */
export function normalizeMacAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const key = value.trim().replace(/[:.-]/g, '').toLowerCase();
  return MAC_HEX.test(key) ? key : null;
}

/**
 * The ids of the rows whose value is the same MAC address as `incomingMac`
 * (after normalisation on both sides). Rows whose value is not a MAC never
 * match. The caller decides: none falls through, one is adopted, more than
 * one is ambiguous and skipped.
 */
export function pickMacAdoptionMatches(
  rows: ReadonlyArray<{ id: string; value: unknown }>,
  incoming: unknown,
): string[] {
  const wanted = normalizeMacAddress(incoming);
  if (wanted === null) return [];
  return rows
    .filter((row) => normalizeMacAddress(row.value) === wanted)
    .map((row) => row.id);
}
