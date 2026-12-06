/**
 * Where a page may send the user after login and MFA. The web login and MFA
 * pages and the API's single sign-on callback share this one rule, so the
 * two can never disagree about what is safe. Only two kinds of page need a
 * return path, so only they are allowed, each as an exact, same-origin path:
 * the remote MCP consent page with an interaction id, and the "Open in
 * Weavestream" links a Halo screen holds, with a numeric id. Anything else —
 * absolute URLs, `//host`, backslashes, `..`, encoded characters, query
 * strings — is ignored, so `?next=` can never become an open redirect.
 */
export const CONSENT_UID = /^[A-Za-z0-9_-]{16,64}$/;

const CONSENT_PATH = /^\/oauth\/consent\/([A-Za-z0-9_-]{16,64})$/;
const HALO_GO_PATH = /^\/admin\/go\/halo\/(client|user)\/[0-9]{1,12}$/;

export function safeNextPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  return CONSENT_PATH.test(raw) || HALO_GO_PATH.test(raw) ? raw : null;
}

/** `?next=…` for a validated path, or nothing. */
export function nextQuery(next: string | null | undefined): string {
  const safe = safeNextPath(next);
  return safe ? `?next=${encodeURIComponent(safe)}` : '';
}

/**
 * True for an "Open in Weavestream" Halo link. A Halo link is a route
 * handler, not a page, so leaving login or MFA for it needs a document
 * request rather than a client navigation (see `leaveAuthPage` in the
 * browser barrel). Lives here so the one allow-list regex stays in one place.
 */
export function isHaloGoPath(path: string): boolean {
  return HALO_GO_PATH.test(path);
}
