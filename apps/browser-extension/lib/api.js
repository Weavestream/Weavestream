/**
 * Weavestream API client shared by the background service worker, popup and
 * options page (ES module).
 *
 * Endpoints (global prefix `api`, version `1`):
 *   GET  /api/v1/companies                                -> { items: [...] }
 *   GET  /api/v1/passwords?q=...&companyId=...&offset=...  -> { items, truncated }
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

/** The only http hosts that the manifest can ask permission for. */
function isLocalDevHost(host) {
  return host === 'localhost' || host === '127.0.0.1';
}

export function normalizeOrigin(raw) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    if (u.protocol === 'https:') return u.origin;
    if (u.protocol === 'http:' && isLocalDevHost(u.hostname)) return u.origin;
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

export class WeavestreamApi {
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
    let res;
    let text;
    try {
      res = await fetch(url.toString(), {
        method,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        // Covers the response body as well as the headers.
        signal: AbortSignal.timeout(timeoutMs),
        // Never leak bearer tokens via redirects, cookies, referrers, or HTTP cache.
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      });
      text = await res.text();
    } catch (err) {
      if (err && err.name === 'TimeoutError') throw new ApiError(0, 'Request timed out.');
      throw new ApiError(
        0,
        'Could not reach server (check URL, HTTPS, and that the server does not redirect API requests).',
      );
    }

    let data = null;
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

  /** GET /api/v1/companies — every company the key's owner can see, all pages. */
  async listCompanies() {
    const items = [];
    let cursor;
    do {
      const data = await this.request('/api/v1/companies', { query: { limit: 200, cursor } });
      if (!data || !Array.isArray(data.items)) {
        throw new ApiError(0, 'This address did not answer like a Weavestream server.');
      }
      items.push(...data.items);
      // A repeated cursor would loop forever.
      if (data.nextCursor && data.nextCursor === cursor) {
        throw new ApiError(0, 'The server returned an incomplete company list.');
      }
      cursor = data.nextCursor || undefined;
    } while (cursor);
    return items;
  }

  /**
   * GET /api/v1/passwords?q=&companyId=&offset= — one company, or all that the
   * key's owner can see. No text lists everything, in parts. No secrets. A server without this route also ignores
   * `expectedUpdatedAt`, so there is no fallback to an older route.
   */
  async searchPasswords(q, companyId, offset) {
    let data;
    try {
      data = await this.request('/api/v1/passwords', { query: { q, companyId, offset } });
    } catch (err) {
      if (err.status !== 404) throw err;
      throw new ApiError(404, 'This Weavestream server is too old for the extension. Update it.');
    }
    if (!data || !Array.isArray(data.items)) {
      throw new ApiError(0, 'The server returned an incomplete password list.');
    }
    return { items: data.items, truncated: Boolean(data.truncated) };
  }

  /**
   * POST .../reveal — decrypts the secret; audited server-side as
   * `password.revealed`. `reason` is required when the record has
   * requireReasonToView (server answers 400 error=ReasonRequired).
   * `expectedUpdatedAt` is the version whose address was checked: the server
   * answers 409 error=PasswordChanged when the entry changed since then.
   */
  async reveal(companyId, id, { reason, expectedUpdatedAt } = {}) {
    const body = { reason: reason || undefined, expectedUpdatedAt };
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

  /**
   * POST /api/v1/companies/:companyId/passwords — a new credential. Needs a
   * key minted with write access; without it the server answers 403.
   */
  async createPassword(companyId, { name, username, url, password }) {
    return this.request(`/api/v1/companies/${encodeURIComponent(companyId)}/passwords`, {
      method: 'POST',
      body: { name, username: username || undefined, url: url || undefined, password },
    });
  }

  /**
   * PATCH .../passwords/:id — change the stored password. The update route
   * carries no version check of its own, so the caller compares what it is
   * about to overwrite first (see `captureCandidate` in the worker).
   */
  async updatePassword(companyId, id, { password }) {
    return this.request(
      `/api/v1/companies/${encodeURIComponent(companyId)}/passwords/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: { password } },
    );
  }
}
