/**
 * Weavestream API client shared by the background service worker, popup and
 * options page (ES module).
 *
 * Endpoints (global prefix `api`, version `1`):
 *   GET  /api/v1/companies                                -> { items: [...] }
 *   GET  /api/v1/companies/:companyId/passwords?q=...     -> { items: [PasswordSummary] }
 *   POST /api/v1/companies/:companyId/passwords/:id/reveal -> { password, totpSecret? }
 *   POST /api/v1/companies/:companyId/passwords/:id/totp   -> { code, validUntil, ... }
 *
 * Auth: `Authorization: Bearer ws_<keyId>_<secret>` (API key minted at
 * /me?tab=api-keys with "Allow this key to reveal stored passwords" enabled).
 *
 * Error bodies are RFC 7807 problem+json; we surface `message`/`detail`/`title`.
 */

export class ApiError extends Error {
  constructor(status, message, code) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code || null;
  }
}

export function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase();
  return (
    h === 'localhost' ||
    h === '127.0.0.1' ||
    h === '[::1]' ||
    h === '::1' ||
    h.endsWith('.localhost')
  );
}

export function normalizeOrigin(raw) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    if (u.protocol === 'https:') return u.origin;
    if (u.protocol === 'http:' && isLoopbackHost(u.hostname)) return u.origin;
    return '';
  } catch {
    return '';
  }
}

const API_KEY_PATTERN = /^ws_[0-9a-f]{18}_[A-Za-z0-9_-]+$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidApiKeyFormat(key) {
  return API_KEY_PATTERN.test(String(key || '').trim());
}

export function isValidUuid(value) {
  return UUID_PATTERN.test(String(value || '').trim());
}

export class WeaveApi {
  /**
   * @param {string} baseUrl e.g. https://weavestream.example.com
   * @param {string} apiKey  e.g. ws_<keyId>_<secret>
   */
  constructor(baseUrl, apiKey) {
    this.origin = normalizeOrigin(baseUrl);
    this.apiKey = String(apiKey || '').trim();
  }

  get configured() {
    return Boolean(this.origin && this.apiKey);
  }

  async request(path, { method = 'GET', body, query, timeoutMs = 15000 } = {}) {
    if (!this.configured) throw new ApiError(0, 'Not configured: set server URL and API key.');
    if (!isValidApiKeyFormat(this.apiKey)) {
      throw new ApiError(0, 'Invalid API key format (expected ws_<18-hex>_<secret>).');
    }
    const url = new URL(this.origin + path);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
      }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(url.toString(), {
        method,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
        // Never leak bearer tokens via redirects, cookies, referrers, or HTTP cache.
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      });
    } catch (err) {
      clearTimeout(timer);
      if (err && err.name === 'AbortError') throw new ApiError(0, 'Request timed out.');
      const detail = err && err.message ? err.message : String(err);
      if (detail === 'Failed to fetch') {
        throw new ApiError(
          0,
          'Could not reach server (check URL, HTTPS, and that the server does not redirect API requests).',
        );
      }
      throw new ApiError(0, `Network error: ${detail}`);
    }
    clearTimeout(timer);

    let data = null;
    const text = await res.text();
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }

    if (!res.ok) {
      const msg =
        (data && (data.message || data.detail || data.title || data.error)) ||
        `HTTP ${res.status}`;
      throw new ApiError(res.status, String(msg), data && data.error ? String(data.error) : null);
    }
    return data;
  }

  /** GET /api/v1/companies — companies the key's owner can see. */
  async listCompanies() {
    const data = await this.request('/api/v1/companies', { query: { limit: 200 } });
    return (data && data.items) || [];
  }

  /** GET /api/v1/companies/:companyId/passwords?q= — never carries secrets. */
  async listPasswords(companyId, q) {
    const data = await this.request(
      `/api/v1/companies/${encodeURIComponent(companyId)}/passwords`,
      { query: { q: q || undefined } },
    );
    return (data && data.items) || [];
  }

  /**
   * POST .../reveal — decrypts the secret; audited server-side as
   * `password.revealed`. `reason` is required when the record has
   * requireReasonToView (server answers 400 error=ReasonRequired).
   */
  async reveal(companyId, id, reason) {
    const body = reason ? { reason } : {};
    return this.request(
      `/api/v1/companies/${encodeURIComponent(companyId)}/passwords/${encodeURIComponent(id)}/reveal`,
      { method: 'POST', body },
    );
  }

  /** POST .../totp — fresh 6-digit code for a record with a TOTP secret. */
  async totp(companyId, id) {
    return this.request(
      `/api/v1/companies/${encodeURIComponent(companyId)}/passwords/${encodeURIComponent(id)}/totp`,
      { method: 'POST', body: {} },
    );
  }
}

/**
 * Hostname matching, Keeper-style:
 *  - normalize (lowercase, strip leading "www.")
 *  - exact match, or the record host is a subdomain of the page host
 *    (app.github.com matches github.com), or vice versa on shared suffix.
 */
export function normalizeHost(host) {
  return String(host || '').trim().toLowerCase().replace(/^www\./, '');
}

/**
 * Common two-label public suffixes we must never treat as a registrable domain
 * when matching subdomains (prevents `co.uk` from matching every `.co.uk` site).
 */
const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'gov.uk', 'ac.uk', 'me.uk', 'net.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.nz', 'net.nz', 'org.nz',
  'co.jp', 'or.jp', 'ne.jp', 'ac.jp', 'go.jp',
  'com.br', 'net.br', 'org.br',
  'co.in', 'net.in', 'org.in',
  'co.za', 'org.za',
  'com.mx', 'com.cn', 'com.tw', 'com.sg', 'com.hk',
]);

function isSafeSubdomainBase(host) {
  const labels = host.split('.').filter(Boolean);
  if (labels.length < 2) return false;
  if (labels.length === 2 && MULTI_PART_PUBLIC_SUFFIXES.has(host)) return false;
  return true;
}

/**
 * Parse a record URL or bare hostname into `{ host, protocol }`.
 */
function parseTarget(raw) {
  const s = String(raw || '').trim();
  if (!s) return { host: '', protocol: '' };
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      return { host: normalizeHost(u.hostname), protocol: u.protocol.toLowerCase() };
    } catch {
      return { host: '', protocol: '' };
    }
  }
  return {
    host: normalizeHost(s.split('/')[0].split('?')[0].split('#')[0]),
    protocol: '',
  };
}

/**
 * Hostname + scheme matching:
 *  - normalize (lowercase, strip leading "www.")
 *  - refuse protocol downgrade (`https://` record never auto-matches `http://` page,
 *    except on loopback dev hosts)
 *  - exact match, or (when `subdomains` is true) the page host is a subdomain of
 *    a safe multi-label record host (e.g. `login.example.com` matches `example.com`).
 *    Never leaks a subdomain-scoped credential up to a parent domain.
 */
export function hostMatches(recordUrl, pageHostOrUrl, { subdomains = true, pageProtocol } = {}) {
  if (!recordUrl) return false;
  const rec = parseTarget(recordUrl);
  const page = parseTarget(pageHostOrUrl);
  const proto = String(pageProtocol || page.protocol || '').toLowerCase();
  if (!rec.host || !page.host) return false;

  // Prevent HTTPS -> HTTP downgrade autofill on non-loopback hosts.
  if (rec.protocol === 'https:' && proto === 'http:' && !isLoopbackHost(page.host)) {
    return false;
  }

  if (rec.host === page.host) return true;
  if (!subdomains) return false;
  if (!isSafeSubdomainBase(rec.host)) return false;
  return page.host.endsWith('.' + rec.host);
}