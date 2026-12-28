// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Answers the 6 API calls of the Weavestream Autofill extension with fake
 * data. Saves and updates mutate the in-memory demo entries for the life of
 * the isolate; nothing is logged and no other server is called.
 * `worker.test.js` runs the API client of the extension against it.
 */
import { DEMO_KEY, companies, entries, isPortal } from './public/data.js';

const UPDATED_AT = '2026-01-01T00:00:00.000Z';
const MAX_BODY_BYTES = 4096;

const json = (status, body) =>
  Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
const problem = (status, message, error) => json(status, { status, message, error });

/** What a search shows: never a password or a TOTP secret. */
function summary(entry, origin) {
  return {
    id: entry.id,
    companyId: entry.company.id,
    companyName: entry.company.name,
    name: entry.name,
    username: entry.username,
    url: isPortal(entry) ? origin : (entry.url ?? null),
    hasTotp: Boolean(entry.totpSecret),
    requireReasonToView: Boolean(entry.requireReasonToView),
    updatedAt: UPDATED_AT,
  };
}

function search(params, origin) {
  const q = (params.get('q') ?? '').toLowerCase();
  const companyId = params.get('companyId');
  return entries
    .map((entry) => summary(entry, origin))
    .filter((item) => !companyId || item.companyId === companyId)
    .filter((item) => [item.name, item.username, item.url].some((s) => s?.toLowerCase().includes(q)))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    .slice(Number(params.get('offset')) || 0);
}

function base32Bytes(text) {
  const bits = Array.from(text, (c) =>
    'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0'),
  ).join('');
  return Uint8Array.from(bits.match(/.{8}/g), (byte) => parseInt(byte, 2));
}

/** RFC 6238 with the usual settings: SHA-1, 6 digits, 30 seconds. */
export async function totpCode(secret, now) {
  const counter = new DataView(new ArrayBuffer(8));
  counter.setBigUint64(0, BigInt(Math.floor(now / 30_000)));
  const algorithm = { name: 'HMAC', hash: 'SHA-1' };
  const key = await crypto.subtle.importKey('raw', base32Bytes(secret), algorithm, false, ['sign']);
  const mac = new DataView(await crypto.subtle.sign('HMAC', key, counter));
  const number = mac.getUint32(mac.getUint8(19) & 15) & 0x7fffffff;
  return String(number % 1_000_000).padStart(6, '0');
}

async function readBody(request) {
  const length = Number(request.headers.get('Content-Length'));
  if (!length || length > MAX_BODY_BYTES) return null;
  try {
    const body = await request.json();
    return body && typeof body === 'object' ? body : null;
  } catch {
    // Not JSON: the caller answers 400.
    return null;
  }
}

async function handle(request) {
  const url = new URL(request.url);
  if (request.headers.get('Authorization') !== `Bearer ${DEMO_KEY}`) {
    return problem(401, 'This demo accepts only the API key from its start page.');
  }

  if (request.method === 'GET' && url.pathname === '/api/v1/companies') {
    return json(200, { items: companies, nextCursor: null });
  }
  if (request.method === 'GET' && url.pathname === '/api/v1/passwords') {
    return json(200, { items: search(url.searchParams, url.origin), truncated: false });
  }

  // Capture: a new credential, kept for the life of this isolate only.
  if (request.method === 'POST' && /^\/api\/v1\/companies\/[^/]+\/passwords$/.test(url.pathname)) {
    const company = companies.find((c) => c.id === url.pathname.split('/')[4]);
    const body = await readBody(request);
    if (!company) return problem(404, 'The demo does not have this.');
    if (!body || typeof body.password !== 'string' || !body.password) {
      return problem(400, 'The request is not valid.');
    }
    const entry = {
      id: crypto.randomUUID(),
      company,
      name: String(body.name || company.name),
      username: body.username ?? null,
      url: body.url ?? null,
      password: body.password,
    };
    entries.push(entry);
    return json(201, summary(entry, url.origin));
  }

  // Capture: a changed password on an existing entry.
  const [, updCompanyId, updId] =
    url.pathname.match(/^\/api\/v1\/companies\/([^/]+)\/passwords\/([^/]+)$/) ?? [];
  if (request.method === 'PATCH' && updId) {
    const entry = entries.find((e) => e.id === updId && e.company.id === updCompanyId);
    const body = await readBody(request);
    if (!entry) return problem(404, 'The demo does not have this.');
    if (!body || typeof body.password !== 'string' || !body.password) {
      return problem(400, 'The request is not valid.');
    }
    entry.password = body.password;
    return json(200, summary(entry, url.origin));
  }

  const [, companyId, id, action] =
    url.pathname.match(/^\/api\/v1\/companies\/([^/]+)\/passwords\/([^/]+)\/(reveal|totp)$/) ?? [];
  const entry = entries.find((e) => e.id === id && e.company.id === companyId);
  if (request.method !== 'POST' || !entry) return problem(404, 'The demo does not have this.');

  const body = await readBody(request);
  if (!body) return problem(400, 'The request is not valid.');
  if (action === 'totp') {
    if (!entry.totpSecret) return problem(400, 'no TOTP configured');
    const now = Date.now();
    return json(200, {
      code: await totpCode(entry.totpSecret, now),
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
      validUntil: new Date(Math.ceil(now / 30_000) * 30_000),
    });
  }
  if (body.expectedUpdatedAt && body.expectedUpdatedAt !== UPDATED_AT) {
    return problem(409, 'This entry changed. Reload it and try again.', 'PasswordChanged');
  }
  if (entry.requireReasonToView && !body.reason) {
    return problem(400, 'A reason is required to reveal this credential.', 'ReasonRequired');
  }
  return json(200, { password: entry.password });
}

export default { fetch: handle };
