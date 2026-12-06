import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { DriverDescriptor, IntegrationSetupCheck, SourceFieldDto, SourceOrgDto } from '@weavestream/shared';
import {
  DriverAuthError,
  DriverResourceUnavailableError,
  type CompanyProfileFacts,
  type DriverDiagnoseInput,
  type DriverBlockedInput,
  type DriverFetchPage,
  type DriverRecord,
  type FetchRecordsContext,
  type IntegrationContext,
  type IntegrationDriver,
  type LegacyDriverRecord,
  type TypedDriverRecord,
} from '../integration-driver.js';
import { fetchWithRetry, type RequestPace } from '../driver-utils.js';
import {
  LAYOUT_HINTS,
  MATCH_KEYS,
  STANDARD_FIELDS,
  STANDARD_LAYOUTS,
  standardRecommendedDestinations,
  standardResources,
  standardSourceFields,
  type StandardResourceSpec,
} from '../standard-resources.js';
import { evictRun, runCached } from '../run-cache.js';
import { containsSensitiveMaterial } from '../../sensitive-material.js';
import type { RelationReconstructionInput } from '../../reconstruction/reconstruction-target.js';
import {
  HALO_FORBIDDEN_MESSAGE,
  HaloAuthError,
  HaloConfigError,
  HaloRequestError,
  diagnoseHalo,
} from './halopsa.diagnose.js';
import { HALOPSA_SETUP_GUIDE } from './halopsa.setup-guide.js';
import {
  buildSiteSection,
  buildUserSection,
  companyProfileFrom,
  haloId,
  haloTimestamp,
  normalizeEmail,
  siteStandardFields,
  userDisplayName,
  userStandardFields,
  type HaloClient,
  type HaloSite,
  type HaloUser,
} from './halopsa.sections.js';
import { isHaloId, normalizeHaloBaseUrl } from './halopsa.urls.js';

/**
 * HaloPSA driver (read-only by construction). One integration = one Halo
 * instance; each Halo client is a source org. It issues exactly two kinds
 * of request: the client-credentials token POST to `{base}/auth/token`
 * and GETs under `{base}/api/`. No other method exists in this file.
 *
 * Resources:
 *   - `sites` -> the standard Sites layout, matched on `halo_site_id`;
 *   - `users` -> the shared People layout, matched on email (the same key
 *     as Microsoft 365 and Google Workspace, so one person is one asset);
 *     the Entra object id guards the match (see `identityGuardField`);
 *   - `user_sites` -> a relation from each person to their site.
 *
 * Tenant isolation: `fetchRecords` first reads the mapped client by id and
 * refuses unless Halo returns that exact client, every list is filtered by
 * `client_id`, and any row Halo returns for another client is dropped with
 * a warning that keeps the run from marking anything stale. A row that names
 * no client fails the resource.
 *
 * Primary email: Halo leaves `emailaddress` out of a list row when it is
 * empty, and has no list parameter that forces it. Whether this Halo lists
 * emails at all is decided once per run, on its first page with users: if no
 * row carries the key, the detail of up to three users is read. If none of
 * those has an email either, the list is trusted; otherwise every user's
 * detail is read (`GET /api/Users/{id}`) up to a budget per run. The decision
 * and the count travel in the cursor, so a resumed run keeps them.
 */

const PAGE_SIZE = 100;
const MAX_PAGES = 1_000;
/** User-detail reads one run may make (about four minutes at the pace below). */
const DETAIL_BUDGET = 500;
const EMAIL_PROBES = 3;
/** Users read for match suggestions before the email-domain tier is skipped. */
const DOMAIN_MAX_USERS = 5_000;
const TOKEN_SCOPE = 'read:customers';
const RESOURCE_KEYS = ['sites', 'users', 'user_sites'] as const;
type ResourceKey = (typeof RESOURCE_KEYS)[number];
const RELATION_TYPE = 'located_at';

/**
 * Minimum spacing between Halo requests per instance and client id. Halo
 * Cloud allows about 700 requests per five minutes per application; 450 ms
 * stays under that, and a 429 still backs off on its Retry-After.
 */
export const HALO_MIN_REQUEST_INTERVAL_MS = 450;
let requestIntervalMs = HALO_MIN_REQUEST_INTERVAL_MS;

/** @internal only `*.spec.ts` should call this (0 = no spacing). */
export function __setHaloRequestIntervalForTests(ms: number = HALO_MIN_REQUEST_INTERVAL_MS): void {
  requestIntervalMs = ms;
}

const configSchema = z.object({
  baseUrl: z.string().trim().min(1).max(2_048),
  tenant: z
    .string()
    .trim()
    .max(128)
    .regex(/^[A-Za-z0-9._-]*$/, 'Tenant may contain letters, digits, dots, dashes and underscores only')
    .optional()
    .nullable(),
}).passthrough();

const secretSchema = z.object({
  clientId: z.string().trim().min(1).max(512),
  clientSecret: z.string().min(1).max(4_096),
});

interface HaloConnection {
  base: string;
  tenant: string | null;
  clientId: string;
  clientSecret: string;
}

function connection(ctx: IntegrationContext): HaloConnection {
  const config = configSchema.safeParse(ctx.config ?? {});
  const base = config.success ? normalizeHaloBaseUrl(config.data.baseUrl) : null;
  if (!config.success || !base) {
    throw new HaloConfigError('The Halo base URL is missing or not usable. Enter the https address you sign in to Halo at (http is refused).');
  }
  const secret = secretSchema.safeParse(ctx.secret ?? {});
  if (!secret.success) throw new DriverAuthError('No Halo Client ID and Secret are saved. Paste them on the Credentials & schedule tab.');
  return { base, tenant: config.data.tenant || null, clientId: secret.data.clientId, clientSecret: secret.data.clientSecret };
}

/** Requests of one API application share one pace, whichever integration sends them. */
function pace(conn: HaloConnection): RequestPace {
  return { key: `halopsa:${conn.base}::${conn.clientId}`, minIntervalMs: requestIntervalMs };
}

// ---------------------------------------------------------------------
// Token cache (process-wide, memory only)
// ---------------------------------------------------------------------

interface CachedToken {
  token: string;
  expiresAt: number;
  /** sha256 of the connection, so a credential change invalidates without waiting for the TTL. */
  fingerprint: string;
}
const TOKEN_MAX_TTL_MS = 50 * 60_000;
const TOKEN_EARLY_EXPIRY_MS = 5 * 60_000;
const tokenCache = new Map<string, CachedToken>();

/** @internal only `*.spec.ts` should call this. */
export function __resetHaloTokenCacheForTests(): void {
  tokenCache.clear();
}

/** @internal only `*.spec.ts` should call this. */
export function __haloTokenCacheSizeForTests(): number {
  return tokenCache.size;
}

function fingerprintOf(conn: HaloConnection): string {
  return createHash('sha256').update(`${conn.base}\0${conn.tenant ?? ''}\0${conn.clientId}\0${conn.clientSecret}`).digest('hex');
}

function cacheKey(ctx: IntegrationContext, fingerprint: string): string {
  return ctx.integrationId ? `id:${ctx.integrationId}` : `fp:${fingerprint}`;
}

function httpOpts(ctx: IntegrationContext, conn: HaloConnection) {
  return {
    timeoutMs: ctx.http.timeoutMs,
    maxRetries: ctx.http.maxRetries,
    backoffMs: ctx.http.backoffMs,
    correlationId: ctx.correlationId,
    serviceName: 'HaloPSA',
    pace: pace(conn),
    // The host is the operator's to choose: keep the timeout on the body too.
    timeoutCoversBody: true,
  };
}

async function accessToken(ctx: IntegrationContext, conn: HaloConnection): Promise<string> {
  const fingerprint = fingerprintOf(conn);
  const key = cacheKey(ctx, fingerprint);
  const cached = tokenCache.get(key);
  if (cached && cached.fingerprint === fingerprint && cached.expiresAt > Date.now()) return cached.token;

  const url = new URL(`${conn.base}/auth/token`);
  if (conn.tenant) url.searchParams.set('tenant', conn.tenant);
  const res = await fetchWithRetry(url.toString(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: conn.clientId,
      client_secret: conn.clientSecret,
      scope: TOKEN_SCOPE,
    }).toString(),
    ...httpOpts(ctx, conn),
  });
  // Halo answers wrong credentials with 401 (invalid_client); some versions
  // use 400. Halo's own error text is never read into a message.
  if (res.status === 400 || res.status === 401 || res.status === 403) {
    tokenCache.delete(key);
    throw new HaloAuthError(`Halo did not accept the Client ID and Secret (HTTP ${res.status}). Check them and the tenant, then save again.`, res.status);
  }
  if (!res.ok) throw new HaloRequestError(`Halo token request failed (HTTP ${res.status}). Check the base URL, or try again later.`, res.status);
  const body = (await res.json().catch(() => ({}))) as { access_token?: unknown; expires_in?: unknown };
  if (typeof body.access_token !== 'string' || !body.access_token) {
    throw new HaloAuthError('Halo did not return an access token. Check the API application allows Client ID and Secret (Services).', res.status);
  }
  const expiresInMs = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in * 1_000 : TOKEN_MAX_TTL_MS;
  // Expired tokens of integrations that are gone must not stay in memory.
  for (const [k, entry] of tokenCache) if (entry.expiresAt <= Date.now()) tokenCache.delete(k);
  tokenCache.set(key, {
    token: body.access_token,
    expiresAt: Date.now() + Math.max(60_000, Math.min(TOKEN_MAX_TTL_MS, expiresInMs - TOKEN_EARLY_EXPIRY_MS)),
    fingerprint,
  });
  return body.access_token;
}

/** Authenticated GET under `{base}/api`; never echoes Halo's error text, only the status. */
async function haloGet<T>(ctx: IntegrationContext, path: string, params: Record<string, string | undefined> = {}): Promise<T> {
  const conn = connection(ctx);
  const token = await accessToken(ctx, conn);
  const url = new URL(`${conn.base}/api${path}`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  const res = await fetchWithRetry(url.toString(), {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    redirect: 'error',
    ...httpOpts(ctx, conn),
  });
  if (res.ok) {
    try {
      return (await res.json()) as T;
    } catch {
      // A parse error quotes the body: fixed text instead.
      throw new HaloRequestError('Halo returned a reply Weavestream could not read. Check the base URL.', 502);
    }
  }
  if (res.status === 401) {
    // Revoked or expired early: the next call mints a fresh token.
    tokenCache.delete(cacheKey(ctx, fingerprintOf(conn)));
    throw new HaloAuthError('Halo rejected the access token (HTTP 401). Check the API application is still active, then try again.', 401);
  }
  if (res.status === 403) throw new DriverResourceUnavailableError(HALO_FORBIDDEN_MESSAGE);
  throw new HaloRequestError(`Halo request failed (HTTP ${res.status}).`, res.status);
}

interface HaloPage {
  record_count?: number;
  clients?: HaloClient[];
  sites?: HaloSite[];
  users?: HaloUser[];
}

/** One page of a paginated Halo list (`pageinate=true`, 1-based `page_no`). */
async function listPage(
  ctx: IntegrationContext,
  path: '/Client' | '/Site' | '/Users',
  key: 'clients' | 'sites' | 'users',
  pageNo: number,
  params: Record<string, string | undefined>,
) {
  const body = await haloGet<HaloPage>(ctx, path, {
    ...params,
    pageinate: 'true',
    page_size: String(PAGE_SIZE),
    page_no: String(pageNo),
  });
  // An unreadable page must never look like "no more records": the runner
  // would mark everything unseen as stale.
  const rows: unknown = body?.[key];
  if (!Array.isArray(rows)) throw new HaloRequestError('Halo returned a list Weavestream could not read.', 502);
  const total = typeof body.record_count === 'number' ? body.record_count : null;
  // A short or empty page ends the list, whatever the count says: a wrong
  // count must neither cut the list short nor fail it for ever.
  const hasMore = rows.length >= PAGE_SIZE;
  // Every page before this one was full.
  const countMismatch = !hasMore && total !== null && total !== (pageNo - 1) * PAGE_SIZE + rows.length;
  return { rows: rows as unknown[], hasMore, total, countMismatch };
}

const UNREADABLE_RECORD = 'Halo returned a record Weavestream could not read (no id or no client). Nothing was written from this page.';

/** A list row or detail as a record with its id and client; anything else fails the resource safely. */
function clientRow(row: unknown): HaloSite & HaloUser {
  if (!isRecord(row) || !haloId(row['id']) || !haloId(row['client_id'])) throw new HaloRequestError(UNREADABLE_RECORD, 502);
  return row;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function dependencyNotice(reasonCode: string, candidateCount: number, message: string): DriverBlockedInput {
  return { kind: 'missing_dependency', externalId: null, message, details: { reasonCode, candidateCount } };
}

async function listAll<T>(ctx: IntegrationContext, path: '/Client' | '/Site' | '/Users', key: 'clients' | 'sites' | 'users', params: Record<string, string | undefined>): Promise<T[]> {
  const out: T[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const { rows, hasMore } = await listPage(ctx, path, key, page, params);
    out.push(...(rows as T[]));
    if (!hasMore) return out;
  }
  throw new HaloRequestError('Halo kept returning pages past the limit of one sync.', 502);
}

async function activeClients(ctx: IntegrationContext): Promise<SourceOrgDto[]> {
  const clients = await listAll<HaloClient>(ctx, '/Client', 'clients', {});
  const orgs: SourceOrgDto[] = [];
  for (const c of clients) {
    // A row that is no record is skipped, never a failed list (tolerant consumer).
    if (!isRecord(c)) continue;
    const id = haloId(c.id);
    if (!id || c.inactive === true) continue;
    // A label that looks like a credential is never shown, matched on or stored.
    const label = (value: unknown) => (typeof value === 'string' && value.trim() && !containsSensitiveMaterial(value.trim()) ? value.trim() : undefined);
    const name = label(c.name) ?? `Client ${id}`;
    const top = label(c.toplevel_name);
    const parent = top && top !== name ? top : undefined;
    orgs.push({ externalId: id, name, hint: parent ?? null, ...(parent ? { aliases: [parent.slice(0, 200)] } : {}) });
  }
  return orgs;
}

/**
 * Tenant isolation: the mapped org must be a client of this Halo instance.
 * Reads the client by id and refuses anything but that exact client.
 */
async function assertMappedClient(ctx: IntegrationContext, externalOrgId: string): Promise<HaloClient> {
  const refuse = () => new DriverAuthError('The mapped Halo client is not a client of this Halo instance. Map a client listed under Organizations.');
  if (!isHaloId(externalOrgId)) throw refuse();
  let client: HaloClient;
  try {
    client = await haloGet<HaloClient>(ctx, `/Client/${externalOrgId}`);
  } catch (e) {
    if (e instanceof HaloRequestError && e.status === 404) throw refuse();
    throw e;
  }
  if (haloId(client?.id) !== externalOrgId) throw refuse();
  return client;
}

// ---------------------------------------------------------------------
// Resources
// ---------------------------------------------------------------------

const RESOURCES: Readonly<Record<'sites' | 'users', StandardResourceSpec>> = {
  sites: {
    label: 'Sites',
    description: 'Halo sites per client: phone and time zone fill layout fields; client, main contact and invoice flag show on the asset page.',
    match: MATCH_KEYS.haloSiteId,
    layoutHints: LAYOUT_HINTS.sites,
    layout: STANDARD_LAYOUTS.sites,
    standardFields: [STANDARD_FIELDS.phone, STANDARD_FIELDS.timezone],
  },
  users: {
    label: 'Users',
    description: 'Halo users (contacts) into the shared People layout, matched by email so Microsoft 365, Google Workspace and Halo share one person.',
    match: MATCH_KEYS.email,
    layoutHints: LAYOUT_HINTS.people,
    layout: STANDARD_LAYOUTS.people,
    standardFields: [STANDARD_FIELDS.phone, STANDARD_FIELDS.entra_object_id],
  },
};

export const HALOPSA_RECOMMENDED_DESTINATIONS = standardRecommendedDestinations('halopsa', RESOURCES);

const standard = standardResources(RESOURCES);

const RESOURCE_DESCRIPTORS: DriverDescriptor['resources'] = [
  standard.find((r) => r.key === 'sites')!,
  {
    ...standard.find((r) => r.key === 'users')!,
    identityGuardField: STANDARD_FIELDS.entra_object_id.sourceField,
    // About half of Halo contacts have no object id, and anyone can be added
    // as a contact with any email.
    unverifiedFillsBlanksOnly: true,
    // Halo is the source of truth for a contact's phone; Microsoft 365 keeps
    // name and job title through the priority order.
    preferredFields: [STANDARD_FIELDS.phone.sourceField],
  },
  {
    key: 'user_sites',
    label: 'User sites',
    description: 'Links each person to their Halo site. Enable after Sites and Users sync.',
    targetKind: 'relation',
    targetConfig: {},
    dependsOnResourceKeys: ['sites', 'users'],
    defaultEnabled: false,
  },
];

// ---------------------------------------------------------------------
// Cursor: page number + running high-water, opaque to the runner
// ---------------------------------------------------------------------

/**
 * How a run reads primary emails: from the list, from details (with the
 * number already read), or not decided yet (no user seen).
 */
type EmailMode = 'list' | 'undecided' | { details: number };

interface RunCursor {
  page: number;
  hw: string | null;
  /** Absent: from the list. */
  email?: Exclude<EmailMode, 'list'>;
  /** Halo's record count on the first page of the walk. */
  n?: number;
}

const cursorSchema = z
  .object({
    page: z.number().int().min(2).max(MAX_PAGES),
    hw: z.string().datetime().nullable(),
    /** Halo's record count on the first page: a later page that counts differently means the list changed. */
    n: z.number().int().min(0).optional(),
    email: z.union([z.literal('undecided'), z.object({ details: z.number().int().min(0) }).strict()]).optional(),
  })
  .strict();

export function encodeCursor(page: number, hw: string | null, email: EmailMode = 'list', total: number | null = null): string {
  return Buffer.from(JSON.stringify({ page, hw, ...(email === 'list' ? {} : { email }), ...(total === null ? {} : { n: total }) }), 'utf8').toString('base64');
}

export function decodeCursor(cursor: string | null): RunCursor {
  const first: RunCursor = { page: 1, hw: null };
  if (!cursor) return first;
  try {
    const parsed = cursorSchema.safeParse(JSON.parse(Buffer.from(cursor, 'base64').toString('utf8')));
    return parsed.success ? parsed.data : first;
  } catch {
    // A malformed cursor restarts the walk from the first page.
    return first;
  }
}

function namespaced(org: string, resourceKey: string, id: string): string {
  return `${org}:${resourceKey}:${id}`;
}

export class HaloPsaDriver implements IntegrationDriver {
  readonly key = 'halopsa';

  readonly recommendedDestinations = HALOPSA_RECOMMENDED_DESTINATIONS;

  readonly descriptor: DriverDescriptor = {
    key: 'halopsa',
    label: 'HaloPSA',
    description: 'Read-only sync of HaloPSA clients, sites and users. Users join the shared People layout, so one person stays one asset across Halo and Microsoft 365. Nothing is written to Halo.',
    iconKey: 'halopsa',
    configFields: [
      {
        key: 'baseUrl',
        label: 'Base URL',
        kind: 'text',
        required: true,
        description: 'The address you sign in to Halo at, for example yourcompany.halopsa.com. https is added when left out; http is refused.',
      },
      {
        key: 'tenant',
        label: 'Tenant',
        kind: 'text',
        required: false,
        description: 'Only for a hosted Halo that uses a tenant name on its token URL. Leave blank otherwise.',
      },
    ],
    secretFields: [
      { key: 'clientId', label: 'Client ID', kind: 'text', required: true, description: 'The API application\'s Client ID.' },
      {
        key: 'clientSecret',
        label: 'Client Secret',
        kind: 'password',
        required: true,
        description: 'The API application\'s Client Secret. Stored AES-256-GCM encrypted; never returned to the UI.',
      },
    ],
    secretBoundConfigKeys: ['baseUrl', 'tenant'],
    setupGuide: HALOPSA_SETUP_GUIDE,
    resources: RESOURCE_DESCRIPTORS,
    capabilities: {
      kind: 'pull',
      listSourceOrgs: true,
      dryRun: true,
      ticketing: false,
      reconstructionCompleteness: false,
      companyProfile: true,
      matchSuggestions: true,
    },
  };

  validateConfiguration(config: Record<string, unknown> | null | undefined): void {
    const parsed = configSchema.safeParse(config ?? {});
    if (!parsed.success || !normalizeHaloBaseUrl(parsed.data.baseUrl)) {
      throw new HaloConfigError('Enter the Halo base URL as an https address (or a bare host name). http is refused.');
    }
  }

  normalizeConfig(config: Record<string, unknown>): Record<string, unknown> {
    const baseUrl = normalizeHaloBaseUrl(config['baseUrl']);
    return baseUrl ? { ...config, baseUrl } : config;
  }

  secretDestination(config: Record<string, unknown>): string | null {
    const baseUrl = normalizeHaloBaseUrl(config['baseUrl']);
    return baseUrl ? JSON.stringify([baseUrl, config['tenant'] || null]) : null;
  }

  diagnose(input: DriverDiagnoseInput): Promise<IntegrationSetupCheck> {
    if (input.mode !== 'connection') {
      return Promise.resolve({ ok: false, passedStepIds: [], failures: [{ stepId: null, message: 'HaloPSA has no OAuth app to check.' }] });
    }
    return diagnoseHalo(() => this.countClients(input.ctx));
  }

  private async countClients(ctx: IntegrationContext): Promise<number> {
    const { rows, total } = await listPage(ctx, '/Client', 'clients', 1, {});
    return total ?? rows.length;
  }

  async testConnection(ctx: IntegrationContext): Promise<{ ok: true; details?: string }> {
    const count = await this.countClients(ctx);
    return { ok: true, details: `Connected to HaloPSA (${count} clients).` };
  }

  listSourceOrgs(ctx: IntegrationContext): Promise<SourceOrgDto[]> {
    return activeClients(ctx);
  }

  /**
   * Email domains per client, from the users' email addresses (suggestions
   * only). Null past the cap: suggestions then go by name alone.
   */
  async listSourceOrgDomains(ctx: IntegrationContext): Promise<Map<string, string[]> | null> {
    const users: HaloUser[] = [];
    for (let page = 1; ; page += 1) {
      const { rows, hasMore, total } = await listPage(ctx, '/Users', 'users', page, {});
      users.push(...(rows as HaloUser[]));
      if ((total ?? 0) > DOMAIN_MAX_USERS) return null;
      if (!hasMore) break;
      if (page * PAGE_SIZE >= DOMAIN_MAX_USERS) return null;
    }
    const byClient = new Map<string, Set<string>>();
    for (const u of users) {
      if (!isRecord(u)) continue;
      const client = haloId(u.client_id);
      if (!client || u.inactive === true) continue;
      for (const email of [u.emailaddress, u.email2, u.email3]) {
        const domain = normalizeEmail(email)?.split('@')[1];
        if (!domain) continue;
        const set = byClient.get(client) ?? new Set<string>();
        set.add(domain);
        byClient.set(client, set);
      }
    }
    return new Map([...byClient].map(([id, set]) => [id, [...set].sort()]));
  }

  async fetchCompanyProfile(ctx: IntegrationContext, externalOrgId: string): Promise<CompanyProfileFacts | null> {
    const client = await assertMappedClient(ctx, externalOrgId);
    const siteId = haloId(client.main_site_id);
    let site: HaloSite | null = null;
    if (siteId) {
      site = await haloGet<HaloSite>(ctx, `/Site/${siteId}`);
      // The main site must belong to this client.
      if (haloId(site?.client_id) !== externalOrgId) site = null;
    }
    return companyProfileFrom(client, site);
  }

  async listSourceFields(ctx: IntegrationContext & { externalOrgId: string; resourceKey: string }): Promise<SourceFieldDto[]> {
    if (ctx.resourceKey === 'sites') return standardSourceFields(RESOURCES.sites, { matchAlwaysPresent: true });
    if (ctx.resourceKey === 'users') return standardSourceFields(RESOURCES.users, { matchAlwaysPresent: false });
    return [];
  }

  async fetchRecords(ctx: FetchRecordsContext, cursor: string | null): Promise<DriverFetchPage> {
    if (!(RESOURCE_KEYS as readonly string[]).includes(ctx.resourceKey)) throw new Error(`Unknown HaloPSA resource: ${ctx.resourceKey}`);
    const resourceKey = ctx.resourceKey as ResourceKey;
    const snapshotAt = ctx.snapshotAt ?? new Date().toISOString();
    const org = ctx.externalOrgId;
    await runCached(ctx, snapshotAt, `client:${org}`, () => assertMappedClient(ctx, org));

    const at = decodeCursor(cursor);
    const { page, hw } = at;
    const path = resourceKey === 'sites' ? '/Site' : '/Users';
    const listKey = resourceKey === 'sites' ? 'sites' : 'users';
    const listed = await listPage(ctx, path, listKey, page, { client_id: org });
    const { rows, hasMore, total } = listed;
    // A record added or removed between two pages shifts the rest by one, so
    // one can be skipped while the final count still balances: compare every
    // page's count with the first one's, not only the last.
    const firstTotal = page === 1 ? total : at.n ?? null;
    const countMismatch = listed.countMismatch || (total !== null && firstTotal !== null && total !== firstTotal);
    if (hasMore && page >= MAX_PAGES) throw new HaloRequestError('Halo kept returning pages past the limit of one sync.', 502);
    // Isolation backstop: only rows of the mapped client. A row that names no
    // client (or is no record at all) means the page cannot be trusted; one
    // of another client is dropped with a warning, and nothing goes stale.
    const readable = rows.map(clientRow);
    let foreign = readable.filter((r) => haloId(r.client_id) !== org).length;
    // Inactive rows go unseen on purpose, so they turn stale, then archive.
    const mine = readable.filter((r) => haloId(r.client_id) === org);
    const own = mine.filter((r) => r.inactive !== true);
    const inactive = mine.length - own.length;

    let records: DriverRecord[];
    // The runner checks each page against the stored checkpoint, and Halo
    // lists users in no time order: an incremental walk starts from that
    // checkpoint (its `updatedSince`), so no page ever reports less.
    const since = ctx.mode === 'incremental' ? ctx.updatedSince : null;
    let highWater = hw ?? since;
    let email: EmailMode = page === 1 ? 'undecided' : at.email ?? 'list';
    let overBudget = 0;
    if (resourceKey === 'sites') {
      records = (own as HaloSite[]).map((s) => this.siteRecord(s));
    } else {
      const users = own as HaloUser[];
      for (const u of users) {
        const updated = haloTimestamp(u.lastupdate);
        if (updated && updated <= snapshotAt && (!highWater || updated > highWater)) highWater = updated;
      }
      const detail = (id: string) => runCached(ctx, snapshotAt, `user:${org}:${id}`, () => this.userDetail(ctx, id));
      // What the probe read stays true whichever mode it picks: a probed user
      // Halo says is gone or another client's is not written from the list.
      const probed = new Map<string, 'foreign' | 'gone'>();
      if (resourceKey === 'users' && email === 'undecided' && users.length > 0) email = await this.emailMode(users, detail, probed);
      const changed = since
        ? users.filter((u) => {
            const updated = haloTimestamp(u.lastupdate);
            // No timestamp: cheap to re-emit from the list, but never worth a
            // detail read on every incremental run; a full run reads it.
            return updated === null ? typeof email !== 'object' : updated >= since;
          })
        : users;
      if (resourceKey === 'user_sites') {
        records = this.userSiteRecords(org, changed);
      } else if (typeof email === 'object') {
        const within = changed.slice(0, Math.max(0, DETAIL_BUDGET - email.details));
        overBudget = changed.length - within.length;
        email = { details: email.details + within.length };
        const read: HaloUser[] = [];
        for (const u of within) {
          const full = await detail(haloId(u.id)!);
          if (full === 'foreign') foreign += 1;
          else if (full) read.push({ ...u, ...full });
        }
        records = this.userRecords(read, 'detail', snapshotAt);
      } else {
        foreign += changed.filter((u) => probed.get(haloId(u.id)!) === 'foreign').length;
        records = this.userRecords(changed.filter((u) => !probed.has(haloId(u.id)!)), 'list', snapshotAt);
      }
    }

    const next = hasMore ? encodeCursor(page + 1, highWater, resourceKey === 'users' ? email : 'list', firstTotal) : null;
    if (next === null) evictRun(ctx, snapshotAt);
    const notices: DriverBlockedInput[] = [];
    if (overBudget > 0) {
      notices.push(dependencyNotice(
        'halo_detail_budget', overBudget,
        `Halo does not list email addresses, so each user is read on its own, and the limit of ${DETAIL_BUDGET} reads per sync was reached. The remaining users were not updated and nothing was marked stale.`,
      ));
    }
    if (countMismatch) {
      notices.push(dependencyNotice(
        'halo_count_mismatch', 1,
        'Halo counted a different number of records than it listed. What it listed was synced, and nothing was marked stale.',
      ));
    }
    if (foreign > 0) {
      notices.push(dependencyNotice(
        'halo_foreign_client', foreign,
        'Halo returned records of another client in the list of this one. They were dropped, and nothing was marked stale.',
      ));
    }
    return {
      records,
      hasMore: next !== null,
      cursor: next,
      snapshotAt,
      // A full walk does not know the checkpoint, so it reports no high-water
      // mark (one lower than the checkpoint would fail the run).
      ...(resourceKey !== 'sites' && ctx.mode === 'incremental' && highWater ? { sourceHighWater: highWater } : {}),
      // A dependency notice keeps the run from marking unseen records stale.
      ...(notices.length > 0 ? { blockedInputs: notices } : {}),
      ...(resourceKey === 'users' && inactive > 0 ? { notes: [{ code: 'halo_inactive_users', count: inactive, message: 'inactive users were skipped.' }] } : {}),
    };
  }

  private siteRecord(s: HaloSite): LegacyDriverRecord {
    const id = haloId(s.id)!;
    const name = (typeof s.name === 'string' && s.name.trim()) || `Site ${id}`;
    return {
      externalId: id,
      displayName: name,
      fields: { name, halo_site_id: id, ...siteStandardFields(s) },
      section: buildSiteSection(s),
      updatedAt: null,
    };
  }

  /** Decides once per run where primary emails come from (see the file comment). */
  private async emailMode(
    users: HaloUser[],
    detail: (id: string) => Promise<HaloUser | 'foreign' | null>,
    probed: Map<string, 'foreign' | 'gone'>,
  ): Promise<EmailMode> {
    if (users.some((u) => Object.hasOwn(u, 'emailaddress'))) return 'list';
    for (const u of users.slice(0, EMAIL_PROBES)) {
      const id = haloId(u.id)!;
      const full = await detail(id);
      if (full === null || full === 'foreign') probed.set(id, full === null ? 'gone' : 'foreign');
      else if (normalizeEmail(full.emailaddress)) return { details: 0 };
    }
    return 'list';
  }

  /** One user of the mapped client; null when it is gone, 'foreign' when Halo says it is another client's. */
  private async userDetail(ctx: FetchRecordsContext, id: string): Promise<HaloUser | 'foreign' | null> {
    try {
      const detail = clientRow(await haloGet<HaloUser>(ctx, `/Users/${id}`));
      if (haloId(detail.id) !== id) throw new HaloRequestError(UNREADABLE_RECORD, 502);
      return haloId(detail.client_id) === ctx.externalOrgId ? detail : 'foreign';
    } catch (e) {
      // Deleted between the list and this read: it goes unseen.
      if (e instanceof HaloRequestError && e.status === 404) return null;
      throw e;
    }
  }

  private userRecords(users: HaloUser[], emailSource: 'list' | 'detail', snapshotAt: string): LegacyDriverRecord[] {
    return users.map((u) => {
      const id = haloId(u.id)!;
      // A time past the snapshot (Halo's clock ahead of ours) is not carried:
      // the runner may keep a record's time as the checkpoint, and a
      // checkpoint past the next snapshot would fail every run until then.
      const updated = haloTimestamp(u.lastupdate);
      const email = normalizeEmail(u.emailaddress);
      const name = userDisplayName(u) ?? email ?? `Halo user ${id}`;
      return {
        externalId: id,
        displayName: name,
        // No email (Halo allows it): left empty, so the asset is matched only
        // by its Halo id inside this company, never by key across companies.
        fields: { name, email: email ?? null, ...userStandardFields(u) },
        section: buildUserSection(u, email ? emailSource : 'none'),
        updatedAt: updated && updated <= snapshotAt ? updated : null,
      };
    });
  }

  private userSiteRecords(org: string, users: HaloUser[]): TypedDriverRecord[] {
    const out: TypedDriverRecord[] = [];
    for (const u of users) {
      const userId = haloId(u.id);
      const siteId = haloId(u.site_id);
      if (!userId || !siteId) continue;
      const sourceId = `${userId}-${siteId}`;
      const input: RelationReconstructionInput = {
        targetKind: 'relation',
        externalId: namespaced(org, 'user_sites', sourceId),
        source: { externalOrgId: org, resourceKey: 'user_sites', sourceId },
        sourceRef: { resourceKey: 'users', externalId: namespaced(org, 'users', userId) },
        targetRef: { resourceKey: 'sites', externalId: namespaced(org, 'sites', siteId) },
        relationType: RELATION_TYPE,
      };
      out.push({ reconstructionInput: input });
    }
    return out;
  }
}
