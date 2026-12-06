import { isHaloGoPath, safeNextPath } from '../safe-next-path.js';

/**
 * Leaves the login or MFA page. A Halo "Open in Weavestream" link is a route
 * handler, not a page, so it needs a document request; everything else is a
 * client navigation. Browser-only — it touches `window` by default, so it
 * lives in the `/browser` barrel rather than the node-safe root.
 */
export function leaveAuthPage(
  next: string | null | undefined,
  push: (path: string) => void,
  load: (path: string) => void = (path) => window.location.assign(path),
): void {
  const safe = safeNextPath(next);
  if (safe && isHaloGoPath(safe)) load(safe);
  else push(safe ?? '/');
}
