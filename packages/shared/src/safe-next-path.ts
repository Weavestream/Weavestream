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
 * Leaves the login or MFA page. A Halo link is a route handler, not a page,
 * so it needs a document request; everything else is a client navigation.
 */
export function leaveAuthPage(
  next: string | null | undefined,
  push: (path: string) => void,
  load: (path: string) => void = (path) => window.location.assign(path),
): void {
  const safe = safeNextPath(next);
  if (safe && HALO_GO_PATH.test(safe)) load(safe);
  else push(safe ?? '/');
}
