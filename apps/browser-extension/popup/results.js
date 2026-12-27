/** What the popup lists. Pure functions, so `results.test.js` can cover them. */

import { parseHttpUrl } from '../lib/match.js';

/** The site of a page as the popup shows it. A plain `http` address says so. */
export function siteLabel(url) {
  const page = parseHttpUrl(url);
  if (!page) return '';
  return page.protocol === 'http:' ? page.origin : page.host;
}

/** The saved address of an entry, short. An address that cannot be read is shown as it is. */
export const savedSite = (item) => siteLabel(item.url) || item.url || '';

/** The saved address with its path, for entries that look the same without it. */
export function savedAddress(item) {
  const url = parseHttpUrl(item.url);
  return url ? siteLabel(item.url) + url.pathname + url.search : savedSite(item);
}

const lookOf = ({ item }) => JSON.stringify([item.companyId, item.name, item.username || '']);

/** The rows that have the company, name and username of another row. */
export function lookAlikes(rows) {
  const count = new Map();
  for (const row of rows) count.set(lookOf(row), (count.get(lookOf(row)) || 0) + 1);
  return new Set(rows.filter((row) => count.get(lookOf(row)) > 1));
}

/**
 * Split entries into those for the open page and the rest. `site` holds every
 * match for the page, `found` the server's answer to the search text, or the
 * whole vault for "Show all" (null without either). Both carry `kinds`: how
 * each saved address matches the page.
 *
 * The server does not search company names. For the entries of this page the
 * popup does it here, because "which customer" is the usual question.
 */
export function groupResults(query, site, found) {
  const pairs = ({ items, kinds }) => items.map((item, i) => ({ item, kind: kinds[i] }));
  if (!found) return { here: pairs(site), other: [] };

  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const has = ({ name, username, url, companyName }) => {
    const text = [name, username, url, companyName].join('\n').toLowerCase();
    return words.every((word) => text.includes(word));
  };
  const keyOf = ({ item }) => `${item.companyId}/${item.id}`;
  const all = pairs(found);
  const foundRows = new Map(all.map((row) => [keyOf(row), row]));
  // An entry can change while the popup is open. The later answer counts, also
  // when it says that the entry belongs to another site now.
  // The whole vault without the entry means that the entry is gone.
  const gone = !words.length && !found.truncated;
  const here = pairs(site)
    .filter((row) => foundRows.has(keyOf(row)) || (!gone && has(row.item)))
    .map((row) => foundRows.get(keyOf(row)) || row)
    .filter((row) => row.kind);
  const hereKeys = new Set(here.map(keyOf));
  const rest = all.filter((row) => !hereKeys.has(keyOf(row)));
  return {
    // The list for the page can be incomplete, so a match can come from the search only.
    here: [...here, ...rest.filter((row) => row.kind)],
    other: rest.filter((row) => !row.kind),
  };
}
