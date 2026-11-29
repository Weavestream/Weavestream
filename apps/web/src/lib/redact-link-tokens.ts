// Keeps account setup (invite) tokens out of web-tier log lines. A token in a
// path is a credential until it is used, and log output outlives the link.
//
// Mirrors the API's `redactSetupTokenPath` (apps/api/src/common), which the
// web app cannot import. The token-bearing routes must stay the same in both:
// `/auth/invite/<token>` and `/setup/<token>`. Works on a path or on free text
// that contains one (an error message that echoes the request URL), and drops
// whatever follows the token, query string included.

export const LINK_TOKEN_PLACEHOLDER = '[redacted]';

// What may end a path inside free text.
const REST = `[^\\s"'<>)]*`;

const RULES: readonly RegExp[] = [
  new RegExp(`(/auth/invite)/${REST}`, 'gi'),
  // Only a path that starts here: `/mfa/setup` and friends are not tokens.
  new RegExp(`(?<![A-Za-z0-9_.~%-])(/setup)/${REST}`, 'gi'),
];

export function redactLinkTokens(text: string): string {
  return RULES.reduce((out, re) => out.replace(re, `$1/${LINK_TOKEN_PLACEHOLDER}`), text);
}
