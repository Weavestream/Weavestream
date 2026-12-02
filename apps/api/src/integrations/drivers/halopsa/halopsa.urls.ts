/**
 * HaloPSA base URL handling. Operators paste the address they sign in at,
 * often without a scheme (`example.halopsa.com`) and sometimes with the API
 * path (`https://example.halopsa.com/api`). Both become the bare https base
 * the driver adds `/auth/token` and `/api/...` to. Plain http is refused:
 * the client secret and the bearer token travel on every request.
 */

const HALO_ID = /^[0-9]{1,12}$/;

/** True for a Halo record id (Halo ids are positive integers). */
export function isHaloId(value: string): boolean {
  return HALO_ID.test(value);
}

/** The normalised https base (no trailing slash, no `/api` or `/auth`), or null when unusable. */
export function normalizeHaloBaseUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  if (hasScheme && !/^https:\/\//i.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(hasScheme ? trimmed : `https://${trimmed}`);
  } catch {
    // Not a URL: the caller reports a fixed "check the base URL" message.
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !url.hostname.includes('.')) {
    return null;
  }
  const path = url.pathname.replace(/\/+$/, '').replace(/\/(api|auth)$/i, '');
  return `${url.origin}${path}`;
}

/** Halo web app pages ("Open in Halo"); undefined when the id or base URL is unusable. */
export function halopsaClientUrl(clientId: string, config: unknown): string | undefined {
  const base = baseFromConfig(config);
  return base && isHaloId(clientId) ? `${base}/customers?clientid=${clientId}` : undefined;
}

/**
 * SOURCE_URLS builder: a synced site or user opens its Halo page. The
 * relation resource has no page of its own.
 */
export function halopsaRecordUrl(sourceId: string, ctx: { resourceKey: string; config: unknown }): string | undefined {
  const base = baseFromConfig(ctx.config);
  if (!base || !isHaloId(sourceId)) return undefined;
  if (ctx.resourceKey === 'sites') return `${base}/customers?siteid=${sourceId}`;
  if (ctx.resourceKey === 'users') return `${base}/customers?userid=${sourceId}`;
  return undefined;
}

function baseFromConfig(config: unknown): string | null {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
  return normalizeHaloBaseUrl((config as Record<string, unknown>)['baseUrl']);
}
