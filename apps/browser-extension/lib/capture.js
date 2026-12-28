/**
 * Decides what the extension offers after a login form is submitted: save the
 * credential, update the stored one, or stay quiet. Pure functions: no
 * network and no `chrome.*`, so `capture.test.js` can cover every rule.
 *
 * The rules mirror the fill rules in `lib/match.js`: an incomplete list is
 * never "no entry", a subdomain match is another site, and a unique exact
 * match is the only entry the extension may act on without asking.
 */

/**
 * @param {object} input
 * @param {Array} input.matches entries whose saved URL matches the page, in the
 *   order `matchesForPage` sorts them (exact first).
 * @param {Array<'exact'|'subdomain'>} input.kinds how each match matches.
 * @param {boolean} input.truncated the server had more entries than sent.
 * @param {string|undefined} input.storedPassword the decrypted stored secret,
 *   when the candidate entry was revealed for comparison.
 * @param {string} input.typedPassword what the page submitted.
 * @returns {{action: 'save'|'update'|'skip', entry?: object, reason?: string}}
 */
export function captureDecision({ matches, kinds, truncated, storedPassword, typedPassword }) {
  if (truncated) return { action: 'skip', reason: 'incomplete' };
  if (!matches.length) return { action: 'save' };
  if (matches.length === 1 && kinds[0] === 'exact') {
    if (storedPassword !== undefined && storedPassword === typedPassword) {
      return { action: 'skip', reason: 'unchanged' };
    }
    return { action: 'update', entry: matches[0] };
  }
  return { action: 'skip', reason: 'ambiguous' };
}