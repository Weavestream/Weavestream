import { driverDescriptorSchema, integrationSectionSchema } from '@weavestream/shared';
import {
  DriverAuthError,
  DriverResourceUnavailableError,
  type FetchRecordsContext,
  type IntegrationContext,
  type LegacyDriverRecord,
  type TypedDriverRecord,
} from '../integration-driver.js';
import {
  HALOPSA_RECOMMENDED_DESTINATIONS,
  HaloPsaDriver,
  __resetHaloTokenCacheForTests,
  __haloTokenCacheSizeForTests,
  __setHaloRequestIntervalForTests,
  decodeCursor,
  encodeCursor,
} from './halopsa.driver.js';
import { HALOPSA_SETUP_STEP } from './halopsa.setup-guide.js';
import { halopsaClientUrl, halopsaRecordUrl, normalizeHaloBaseUrl } from './halopsa.urls.js';
import { entraObjectId, haloTimestamp, normalizeEmail } from './halopsa.sections.js';
import { __resetRunCacheForTests } from '../run-cache.js';
import { __resetRequestPaceForTests } from '../driver-utils.js';
import { MATCH_KEYS } from '../standard-resources.js';
import { IntegrationDriverRegistry } from '../integration-driver.registry.js';
import { sourceRecordUrl } from '../source-urls.js';
import { validateDriverFetchPage } from '../../integration-sync-runner.service.js';
import { setDefaultFetchForTests, setDefaultResolveForTests } from '../../../common/egress/safe-fetch.js';

const BASE = 'https://halo.example.com';
const TOKEN = `${BASE}/auth/token`;
const API = `${BASE}/api`;
const ORG = '101';
const OTHER_ORG = '202';
const SNAPSHOT = '2026-11-20T12:00:00.000Z';
/** Provider error text that must never reach a message. */
const HALO_TEXT = 'halo-internal-error-text';

type Reply = { status?: number; body: unknown } | ((url: string) => { status?: number; body: unknown });

interface Call {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: string;
  at: number;
}

/**
 * Scripted fetch table: the longest key that prefixes the URL answers it;
 * an unscripted URL throws. DNS is stubbed to a public IP so the egress
 * guard stays on but never touches the network.
 */
function installFetchTable(table: Record<string, Reply>) {
  const calls: Call[] = [];
  const keys = Object.keys(table).sort((a, b) => b.length - a.length);
  setDefaultFetchForTests((async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({
      url,
      method: init?.method ?? 'GET',
      headers: init?.headers as Record<string, string> | undefined,
      body: typeof init?.body === 'string' ? init.body : undefined,
      at: Date.now(),
    });
    const key = keys.find((k) => url.startsWith(k));
    if (!key) throw new Error(`HaloPSA driver test: unscripted fetch to ${url}`);
    const entry = table[key]!;
    const reply = typeof entry === 'function' ? entry(url) : entry;
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch);
  setDefaultResolveForTests(async () => ['1.2.3.4']);
  return calls;
}

let seq = 0;
function makeCtx(overrides: { config?: Record<string, unknown>; secret?: Record<string, unknown>; integrationId?: string } = {}): IntegrationContext {
  seq += 1;
  return {
    config: overrides.config ?? { baseUrl: 'halo.example.com', tenant: 'exampletenant' },
    secret: overrides.secret ?? { clientId: 'client-id-example', clientSecret: 'client-secret-example' },
    integrationId: overrides.integrationId ?? `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    correlationId: 'corr-1',
    http: { timeoutMs: 5_000, maxRetries: 0, backoffMs: 1 },
  };
}

function fetchCtx(base: IntegrationContext, resourceKey: string, extra: Partial<FetchRecordsContext> = {}): FetchRecordsContext {
  return { ...base, externalOrgId: ORG, resourceKey, filter: {}, mode: 'full', updatedSince: null, snapshotAt: SNAPSHOT, ...extra };
}

const TOKEN_REPLY = { body: { access_token: 'halo-access-token', token_type: 'Bearer', expires_in: 3600 } };
const CLIENT = { id: 101, name: 'Example Client Ltd', inactive: false, toplevel_name: 'Example Holdings', main_site_id: 11, website: 'www.example.com' };

const SITES = [
  { id: 11, name: 'Head Office', client_id: 101, client_name: 'Example Client Ltd', phonenumber: '+44 20 7946 0000', timezone: 'GMT Standard Time', maincontact_name: 'Alex Example', isinvoicesite: true, inactive: false },
  { id: 12, name: 'Closed Branch', client_id: 101, inactive: true },
  // Another client's site: Halo should never return it; the driver drops it anyway.
  { id: 99, name: 'Foreign', client_id: 202, inactive: false },
];

const USERS = [
  { id: 501, name: 'Alex Example', client_id: 101, site_id: 11, site_name: 'Head Office', emailaddress: '  Alex.Example@Example.COM ', azureoid: 'AAAAAAAA-1111-2222-3333-444444444444', phonenumber: '+44 20 7946 0001', lastupdate: '2026-11-10T09:00:00', isimportantcontact: true, email2: 'alex@example.org' },
  { id: 502, name: 'No Email', client_id: 101, site_id: 11, emailaddress: '', azureoid: '00000000-0000-0000-0000-000000000000', lastupdate: '2026-11-01T09:00:00' },
  { id: 503, name: 'Gone', client_id: 101, emailaddress: 'gone@example.com', inactive: true, lastupdate: '2026-11-12T09:00:00' },
  { id: 504, name: 'Service', client_id: 101, emailaddress: 'svc@example.com', isserviceaccount: true, lastupdate: '2026-10-01T09:00:00' },
  { id: 901, name: 'Foreign', client_id: 202, emailaddress: 'x@example.net' },
];

function table(overrides: Record<string, Reply> = {}): Record<string, Reply> {
  return {
    [TOKEN]: TOKEN_REPLY,
    [`${API}/Client/${ORG}`]: { body: CLIENT },
    [`${API}/Client?`]: { body: { record_count: 3, clients: [CLIENT, { id: 202, name: 'Other Client', toplevel_name: 'Other Client' }, { id: 303, name: 'Old Client', inactive: true }] } },
    [`${API}/Site?`]: { body: { record_count: SITES.length, sites: SITES } },
    [`${API}/Site/11`]: { body: { ...SITES[0], delivery_address: { line1: '1 Example Street', line2: 'Floor 2', line3: 'Example Town', line4: 'Example County', postcode: 'EX1 1AA' } } },
    [`${API}/Users?`]: { body: { record_count: USERS.length, users: USERS } },
    ...overrides,
  };
}

function assertReadOnly(calls: Call[]) {
  for (const call of calls) {
    if (call.method === 'GET') {
      expect(call.url.startsWith(`${API}/`)).toBe(true);
      continue;
    }
    expect(call.method).toBe('POST');
    expect(call.url.split('?')[0]).toBe(TOKEN);
  }
}

const driver = new HaloPsaDriver();

beforeEach(() => {
  __resetHaloTokenCacheForTests();
  __resetRunCacheForTests();
  __resetRequestPaceForTests();
  __setHaloRequestIntervalForTests(0);
});

afterEach(() => {
  setDefaultFetchForTests(null);
  setDefaultResolveForTests(null);
  __setHaloRequestIntervalForTests();
});

describe('HaloPSA descriptor', () => {
  it('validates against the shared schema and declares the standard resources', () => {
    const d = driverDescriptorSchema.parse(driver.descriptor);
    expect(d.key).toBe('halopsa');
    expect(d.resources.map((r) => r.key)).toEqual(['sites', 'users', 'user_sites']);
    expect(d.secretBoundConfigKeys).toEqual(['baseUrl', 'tenant']);
    expect(d.configFields.map((f) => f.key)).toEqual(['baseUrl', 'tenant']);
    expect(d.secretFields.map((f) => f.key)).toEqual(['clientId', 'clientSecret']);
    expect(d.capabilities.companyProfile).toBe(true);
    expect(d.capabilities.matchSuggestions).toBe(true);
    // Opt-in: only the drivers that declare it (HaloPSA, UniFi) offer it.
    expect(new IntegrationDriverRegistry().list().filter((x) => x.capabilities.matchSuggestions).map((x) => x.key).sort()).toEqual(['halopsa', 'unifi']);
    expect(d.setupGuide?.map((s) => s.id)).toEqual(Object.values(HALOPSA_SETUP_STEP));
  });

  it('users join the shared People layout on the standard email key, guarded by the Entra object id', () => {
    const users = driver.descriptor.resources.find((r) => r.key === 'users')!;
    expect(users.matchSuggestions?.sourceField).toBe(MATCH_KEYS.email.field);
    expect(users.matchSuggestions?.layoutHints[0]).toBe('people');
    expect(users.identityGuardField).toBe('entra_object_id');
    expect(users.preferredFields).toEqual(['phone']);
    expect(HALOPSA_RECOMMENDED_DESTINATIONS['users']!.layout.slug).toBe('people');
  });

  it('sites match on halo_site_id into the Sites layout', () => {
    const sites = driver.descriptor.resources.find((r) => r.key === 'sites')!;
    expect(sites.matchSuggestions?.sourceField).toBe('halo_site_id');
    expect(sites.matchSuggestions?.layoutHints).toEqual(['sites', 'locations', 'offices']);
    expect(HALOPSA_RECOMMENDED_DESTINATIONS['sites']!.layout.slug).toBe('sites');
  });

  it('user sites are relations that wait for sites and users and start disabled', () => {
    const rel = driver.descriptor.resources.find((r) => r.key === 'user_sites')!;
    expect(rel.targetKind).toBe('relation');
    expect(rel.dependsOnResourceKeys).toEqual(['sites', 'users']);
    expect(rel.defaultEnabled).toBe(false);
  });

  it('refuses an http or unusable base URL at save time', () => {
    expect(() => driver.validateConfiguration({ baseUrl: 'http://halo.example.com' })).toThrow(DriverAuthError);
    expect(() => driver.validateConfiguration({ baseUrl: '' })).toThrow(DriverAuthError);
    expect(() => driver.validateConfiguration({ baseUrl: 'halo.example.com', tenant: 'bad tenant!' })).toThrow(DriverAuthError);
    expect(() => driver.validateConfiguration({ baseUrl: 'halo.example.com' })).not.toThrow();
  });
});

describe('normalizeHaloBaseUrl', () => {
  it.each([
    ['halo.example.com', BASE],
    ['https://halo.example.com/', BASE],
    ['https://halo.example.com/api', BASE],
    ['HTTPS://halo.example.com/auth/', BASE],
    ['https://support.example.com/halo/api', 'https://support.example.com/halo'],
  ])('%s -> %s', (raw, base) => {
    expect(normalizeHaloBaseUrl(raw)).toBe(base);
  });

  it.each(['http://halo.example.com', 'ftp://halo.example.com', 'https://user:pw@halo.example.com', 'https://halo.example.com/?x=1', 'localhost', 'halo example.com', '', 42])(
    'refuses %p',
    (raw) => {
      expect(normalizeHaloBaseUrl(raw)).toBeNull();
    },
  );
});

describe('token exchange', () => {
  it('posts form-encoded client credentials with the tenant and the read scope only, then reuses the token', async () => {
    const calls = installFetchTable(table());
    const ctx = makeCtx();
    await driver.testConnection(ctx);
    await driver.listSourceOrgs(ctx);
    const tokenCalls = calls.filter((c) => c.method === 'POST');
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0]!.url).toBe(`${TOKEN}?tenant=exampletenant`);
    expect(tokenCalls[0]!.headers?.['Content-Type']).toBe('application/x-www-form-urlencoded');
    const form = new URLSearchParams(tokenCalls[0]!.body);
    expect(Object.fromEntries(form)).toEqual({
      grant_type: 'client_credentials',
      client_id: 'client-id-example',
      client_secret: 'client-secret-example',
      scope: 'read:customers',
    });
    const gets = calls.filter((c) => c.method === 'GET');
    expect(gets.every((c) => c.headers?.Authorization === 'Bearer halo-access-token')).toBe(true);
    assertReadOnly(calls);
  });

  it('keys the token cache per integration', async () => {
    const calls = installFetchTable(table());
    await driver.testConnection(makeCtx());
    await driver.testConnection(makeCtx());
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2);
  });

  it('mints a new token when the saved secret changes', async () => {
    const calls = installFetchTable(table());
    const id = '00000000-0000-4000-8000-0000000000aa';
    await driver.testConnection(makeCtx({ integrationId: id }));
    await driver.testConnection(makeCtx({ integrationId: id, secret: { clientId: 'client-id-example', clientSecret: 'rotated-secret-example' } }));
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2);
  });

  it('drops expired tokens instead of keeping them for integrations that are gone', async () => {
    installFetchTable(table());
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout', 'clearTimeout'], now: new Date('2026-11-20T12:00:00Z') });
    try {
      await driver.testConnection(makeCtx({ integrationId: '00000000-0000-4000-8000-0000000000a1' }));
      await driver.testConnection(makeCtx({ integrationId: '00000000-0000-4000-8000-0000000000a2' }));
      expect(__haloTokenCacheSizeForTests()).toBe(2);
      jest.setSystemTime(new Date('2026-11-20T13:30:00Z'));
      await driver.testConnection(makeCtx({ integrationId: '00000000-0000-4000-8000-0000000000a3' }));
      expect(__haloTokenCacheSizeForTests()).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('omits the tenant parameter when none is configured', async () => {
    const calls = installFetchTable(table());
    await driver.testConnection(makeCtx({ config: { baseUrl: 'https://halo.example.com/api' } }));
    expect(calls.find((c) => c.method === 'POST')!.url).toBe(TOKEN);
  });

  it.each([400, 401])('maps a token HTTP %i (invalid_client) to DriverAuthError with a fixed message', async (status) => {
    installFetchTable(table({ [TOKEN]: { status, body: { error: 'invalid_client', error_description: HALO_TEXT } } }));
    const err = await driver.testConnection(makeCtx()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DriverAuthError);
    expect((err as Error).message).not.toContain(HALO_TEXT);
    expect((err as Error).message).toContain(`HTTP ${status}`);
  });

  it('refuses to send credentials to an http base URL', async () => {
    const calls = installFetchTable(table());
    await expect(driver.testConnection(makeCtx({ config: { baseUrl: 'http://halo.example.com' } }))).rejects.toBeInstanceOf(DriverAuthError);
    expect(calls).toHaveLength(0);
  });

  it('fails without a saved secret and sends nothing', async () => {
    const calls = installFetchTable(table());
    await expect(driver.testConnection(makeCtx({ secret: {} }))).rejects.toBeInstanceOf(DriverAuthError);
    expect(calls).toHaveLength(0);
  });
});

describe('API errors', () => {
  it('maps a 401 on a read to DriverAuthError and drops the cached token', async () => {
    const calls = installFetchTable(table({ [`${API}/Client?`]: { status: 401, body: { message: HALO_TEXT } } }));
    const ctx = makeCtx();
    const err = await driver.listSourceOrgs(ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DriverAuthError);
    expect((err as Error).message).not.toContain(HALO_TEXT);
    await driver.listSourceOrgs(ctx).catch(() => undefined);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2);
  });

  it('maps a 403 to DriverResourceUnavailableError naming the Customers read role', async () => {
    installFetchTable(table({ [`${API}/Users?`]: { status: 403, body: { message: HALO_TEXT } } }));
    const err = await driver.fetchRecords(fetchCtx(makeCtx(), 'users'), null).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DriverResourceUnavailableError);
    expect((err as Error).message).toMatch(/customers/i);
    expect((err as Error).message).not.toContain(HALO_TEXT);
  });

  it('carries only the status for other failures', async () => {
    installFetchTable(table({ [`${API}/Client?`]: { status: 500, body: { message: HALO_TEXT } } }));
    const err = (await driver.listSourceOrgs(makeCtx()).catch((e: unknown) => e)) as Error;
    expect(err.message).toBe('Halo request failed (HTTP 500).');
  });
});

describe('listSourceOrgs', () => {
  it('lists active clients with the top-level name as hint and alias', async () => {
    installFetchTable(table());
    await expect(driver.listSourceOrgs(makeCtx())).resolves.toEqual([
      { externalId: '101', name: 'Example Client Ltd', hint: 'Example Holdings', aliases: ['Example Holdings'] },
      { externalId: '202', name: 'Other Client', hint: null },
    ]);
  });

  it('skips a row that is no record, in the client list and in the domain read', async () => {
    installFetchTable(table({
      [`${API}/Client?`]: { body: { record_count: 2, clients: [null, { id: 303, name: 'Kept' }] } },
      [`${API}/Users?`]: { body: { record_count: 2, users: [null, { id: 1, client_id: 303, emailaddress: 'a@kept.example' }] } },
    }));
    await expect(driver.listSourceOrgs(makeCtx())).resolves.toEqual([{ externalId: '303', name: 'Kept', hint: null }]);
    await expect(driver.listSourceOrgDomains(makeCtx())).resolves.toEqual(new Map([['303', ['kept.example']]]));
  });

  it('walks every page', async () => {
    const calls = installFetchTable(table({
      [`${API}/Client?`]: (url) => {
        const page = new URL(url).searchParams.get('page_no');
        const clients = page === '1'
          ? Array.from({ length: 100 }, (_, i) => ({ id: 1000 + i, name: `Client ${i}` }))
          : [{ id: 2000, name: 'Last' }];
        return { body: { record_count: 101, clients } };
      },
    }));
    const orgs = await driver.listSourceOrgs(makeCtx());
    expect(orgs).toHaveLength(101);
    const pages = calls.filter((c) => c.url.startsWith(`${API}/Client?`)).map((c) => new URL(c.url).searchParams);
    expect(pages.map((p) => [p.get('pageinate'), p.get('page_size'), p.get('page_no')])).toEqual([['true', '100', '1'], ['true', '100', '2']]);
  });
});

describe('tenant isolation', () => {
  it.each(['abc', '1;2', '../101', '', '1'.repeat(13)])('refuses a non-Halo org id %p before any list call', async (externalOrgId) => {
    const calls = installFetchTable(table());
    await expect(driver.fetchRecords({ ...fetchCtx(makeCtx(), 'users'), externalOrgId }, null)).rejects.toBeInstanceOf(DriverAuthError);
    expect(calls.some((c) => c.url.includes('/Users'))).toBe(false);
  });

  it('refuses a client Halo does not know', async () => {
    const calls = installFetchTable(table({ [`${API}/Client/${ORG}`]: { status: 404, body: {} } }));
    await expect(driver.fetchRecords(fetchCtx(makeCtx(), 'sites'), null)).rejects.toBeInstanceOf(DriverAuthError);
    expect(calls.some((c) => c.url.includes('/Site'))).toBe(false);
  });

  it('refuses when Halo answers with another client', async () => {
    installFetchTable(table({ [`${API}/Client/${ORG}`]: { body: { id: 202, name: 'Other Client' } } }));
    await expect(driver.fetchRecords(fetchCtx(makeCtx(), 'sites'), null)).rejects.toBeInstanceOf(DriverAuthError);
  });

  it('filters every list by client_id and drops rows of any other client', async () => {
    const calls = installFetchTable(table());
    const ctx = makeCtx();
    const sites = await driver.fetchRecords(fetchCtx(ctx, 'sites'), null);
    const users = await driver.fetchRecords(fetchCtx(ctx, 'users'), null);
    for (const call of calls.filter((c) => c.url.includes('/Site?') || c.url.includes('/Users?'))) {
      expect(new URL(call.url).searchParams.get('client_id')).toBe(ORG);
    }
    expect((sites.records as LegacyDriverRecord[]).map((r) => r.externalId)).toEqual(['11']);
    expect((users.records as LegacyDriverRecord[]).map((r) => r.externalId)).toEqual(['501', '502', '504']);
    // A dropped row never shrinks the page silently: warned, and nothing goes stale.
    for (const page of [sites, users]) {
      expect(page.blockedInputs).toEqual([{
        kind: 'missing_dependency', externalId: null, message: expect.stringContaining('another client'),
        details: { reasonCode: 'halo_foreign_client', candidateCount: 1 },
      }]);
      expect(JSON.stringify(page.blockedInputs)).not.toContain('Foreign');
    }
    // The mapped client is checked once per resource walk (the run cache is evicted on its last page).
    expect(calls.filter((c) => c.url === `${API}/Client/${ORG}`)).toHaveLength(2);
  });
});

describe('fetchRecords: rows that do not name their client', () => {
  const LISTS = { sites: ['Site', 'sites'], users: ['Users', 'users'], user_sites: ['Users', 'users'] } as const;
  const cases = (['sites', 'users', 'user_sites'] as const).flatMap((resource) => [
    ['no client_id', {}], ['a null client_id', { client_id: null }], ['client_id 0', { client_id: 0 }], ['an unreadable client_id', { client_id: 'abc' }],
  ].map(([label, over]) => [resource, label, over] as const));

  it.each(cases)('%s: a row with %s fails the resource', async (resource, _label, over) => {
    const [path, key] = LISTS[resource];
    const rows = [{ id: 1, name: 'Fine', client_id: 101, site_id: 11, emailaddress: 'a@example.com' }, { id: 2, name: 'Broken', inactive: true, ...(over as object) }];
    installFetchTable(table({ [`${API}/${path}?`]: { body: { record_count: 2, [key]: rows } } }));
    await expect(driver.fetchRecords(fetchCtx(makeCtx(), resource), null)).rejects.toThrow('could not read');
  });

  it.each([['a null row', null], ['a row without an id', { name: 'Nameless', client_id: 101 }]])('%s fails the resource', async (_label, row) => {
    installFetchTable(table({ [`${API}/Site?`]: { body: { record_count: 1, sites: [row] } } }));
    await expect(driver.fetchRecords(fetchCtx(makeCtx(), 'sites'), null)).rejects.toThrow('could not read');
  });

  it('a user detail without client_id fails the resource', async () => {
    installFetchTable(table({
      [`${API}/Users?`]: { body: { record_count: 1, users: [{ id: 501, client_id: 101, name: 'A' }] } },
      [`${API}/Users/501`]: { body: { id: 501, emailaddress: 'a@example.com' } },
    }));
    await expect(driver.fetchRecords(fetchCtx(makeCtx(), 'users'), null)).rejects.toThrow('could not read');
  });

  it('a page of the mapped client only raises no warning', async () => {
    installFetchTable(table({ [`${API}/Site?`]: { body: { record_count: 2, sites: SITES.slice(0, 2) } } }));
    const page = await driver.fetchRecords(fetchCtx(makeCtx(), 'sites'), null);
    expect(page.records).toHaveLength(1);
    expect(page.blockedInputs).toBeUndefined();
  });
});

describe('fetchRecords: sites', () => {
  it('writes the name, the site id match key and the standard facts; the rest goes into the section', async () => {
    installFetchTable(table());
    const page = await driver.fetchRecords(fetchCtx(makeCtx(), 'sites'), null);
    const site = page.records[0] as LegacyDriverRecord;
    expect(site.fields).toEqual({ name: 'Head Office', halo_site_id: '11', phone: '+442079460000', timezone: 'GMT Standard Time' });
    expect(() => integrationSectionSchema.parse(site.section)).not.toThrow();
    expect(JSON.stringify(site.section)).toContain('Alex Example');
    expect(page).toMatchObject({ hasMore: false, cursor: null });
    expect(page.sourceHighWater).toBeUndefined();
  });
});

describe('fetchRecords: users', () => {
  it('normalises the email, stores the Entra object id, and leaves email-less users unkeyed', async () => {
    installFetchTable(table());
    const page = await driver.fetchRecords(fetchCtx(makeCtx(), 'users'), null);
    const [alex, noEmail, svc] = page.records as LegacyDriverRecord[];
    expect(alex!.fields).toEqual({
      name: 'Alex Example',
      email: 'alex.example@example.com',
      phone: '+442079460001',
      entra_object_id: 'aaaaaaaa-1111-2222-3333-444444444444',
    });
    // No email: matched by Halo user id inside this company only.
    expect(noEmail!.fields).toEqual({ name: 'No Email', email: null });
    expect(JSON.stringify(svc!.section)).toContain('Service account');
    for (const r of page.records as LegacyDriverRecord[]) expect(() => integrationSectionSchema.parse(r.section)).not.toThrow();
    // A full walk does not know the checkpoint, so it reports no high-water mark.
    expect(page.sourceHighWater).toBeUndefined();
  });

  it('reads the detail of each user when the list leaves out the primary email', async () => {
    const listed = USERS.filter((u) => u.client_id === 101 && !u.inactive).map(({ emailaddress: _e, ...u }) => u);
    const calls = installFetchTable(table({
      [`${API}/Users?`]: { body: { record_count: listed.length, users: listed } },
      [`${API}/Users/501`]: { body: { id: 501, client_id: 101, emailaddress: 'Alex.Example@example.com' } },
      [`${API}/Users/502`]: { body: { id: 502, client_id: 101, emailaddress: '' } },
      // A detail for another client is refused.
      [`${API}/Users/504`]: { body: { id: 504, client_id: 202, emailaddress: 'svc@example.com' } },
    }));
    const page = await driver.fetchRecords(fetchCtx(makeCtx(), 'users'), null);
    expect((page.records as LegacyDriverRecord[]).map((r) => [r.externalId, r.fields['email']])).toEqual([
      ['501', 'alex.example@example.com'],
      ['502', null],
    ]);
    expect(calls.filter((c) => /\/Users\/\d+$/.test(c.url))).toHaveLength(3);
    expect(page.blockedInputs).toEqual([expect.objectContaining({ details: { reasonCode: 'halo_foreign_client', candidateCount: 1 } })]);
    assertReadOnly(calls);
  });

  it('incremental runs emit only users changed since the high-water mark', async () => {
    installFetchTable(table());
    const page = await driver.fetchRecords(fetchCtx(makeCtx(), 'users', { mode: 'incremental', updatedSince: '2026-11-05T00:00:00.000Z' }), null);
    expect((page.records as LegacyDriverRecord[]).map((r) => r.externalId)).toEqual(['501']);
    expect(page.sourceHighWater).toBe('2026-11-10T09:00:00.000Z');
  });

  it('pages with an opaque cursor that carries the running high-water mark', async () => {
    installFetchTable(table({
      [`${API}/Users?`]: (url) => {
        const page = new URL(url).searchParams.get('page_no');
        const users = page === '1'
          ? Array.from({ length: 100 }, (_, i) => ({ id: 600 + i, name: `User ${i}`, client_id: 101, emailaddress: `user${i}@example.com`, lastupdate: '2026-11-15T00:00:00' }))
          : [{ id: 800, name: 'Last', client_id: 101, emailaddress: 'last@example.com', lastupdate: '2026-11-01T00:00:00' }];
        return { body: { record_count: 101, users } };
      },
    }));
    const ctx = makeCtx();
    const incremental = { mode: 'incremental' as const, updatedSince: '2026-10-01T00:00:00.000Z' };
    const first = await driver.fetchRecords(fetchCtx(ctx, 'users', incremental), null);
    expect(first.hasMore).toBe(true);
    expect(decodeCursor(first.cursor)).toEqual({ page: 2, hw: '2026-11-15T00:00:00.000Z', n: 101 });
    const second = await driver.fetchRecords(fetchCtx(ctx, 'users', incremental), first.cursor);
    expect(second).toMatchObject({ hasMore: false, cursor: null, sourceHighWater: '2026-11-15T00:00:00.000Z' });
  });

  it('never reports a high-water mark below the checkpoint, whatever order Halo lists users in', async () => {
    installFetchTable(table());
    // The newest user of the last run is not on this page.
    const updatedSince = '2026-11-20T00:00:00.000Z';
    const page = await driver.fetchRecords(fetchCtx(makeCtx(), 'users', { mode: 'incremental', updatedSince }), null);
    expect(page.sourceHighWater).toBe(updatedSince);
  });

  it('carries no record time past the snapshot (Halo clock ahead), so it never becomes the checkpoint', async () => {
    installFetchTable(table({
      [`${API}/Users?`]: { body: { record_count: 1, users: [{ id: 900, name: 'Ahead', client_id: 101, emailaddress: 'ahead@example.com', lastupdate: '2026-11-20T12:05:00' }] } },
    }));
    const page = await driver.fetchRecords(fetchCtx(makeCtx(), 'users', { mode: 'incremental', updatedSince: null }), null);
    expect((page.records as LegacyDriverRecord[]).map((r) => [r.externalId, r.updatedAt])).toEqual([['900', null]]);
    expect(page.sourceHighWater).toBeUndefined();
  });

  it('does not write from the list a user the email probe found gone or moved', async () => {
    const listed = [501, 502, 503].map((id) => ({ id, name: `User ${id}`, client_id: 101, lastupdate: '2026-11-01T00:00:00' }));
    installFetchTable(table({
      [`${API}/Users?`]: { body: { record_count: 3, users: listed } },
      [`${API}/Users/501`]: { status: 404, body: {} },
      [`${API}/Users/502`]: { body: { id: 502, client_id: 202, emailaddress: '' } },
      [`${API}/Users/503`]: { body: { id: 503, client_id: 101, emailaddress: '' } },
    }));
    const page = await driver.fetchRecords(fetchCtx(makeCtx(), 'users'), null);
    expect((page.records as LegacyDriverRecord[]).map((r) => r.externalId)).toEqual(['503']);
    expect(page.blockedInputs).toEqual([expect.objectContaining({ details: { reasonCode: 'halo_foreign_client', candidateCount: 1 } })]);
  });

  it('a malformed cursor restarts from the first page', () => {
    expect(decodeCursor('not-base64-json')).toEqual({ page: 1, hw: null });
    expect(decodeCursor(encodeCursor(3, null))).toEqual({ page: 3, hw: null });
  });
});

describe('fetchRecords: user sites', () => {
  it('relates each person to their site through this mapping\'s bindings', async () => {
    installFetchTable(table());
    const page = await driver.fetchRecords(fetchCtx(makeCtx(), 'user_sites'), null);
    const inputs = (page.records as TypedDriverRecord[]).map((r) => r.reconstructionInput);
    expect(inputs).toEqual([
      expect.objectContaining({
        targetKind: 'relation',
        externalId: `${ORG}:user_sites:501-11`,
        sourceRef: { resourceKey: 'users', externalId: `${ORG}:users:501` },
        targetRef: { resourceKey: 'sites', externalId: `${ORG}:sites:11` },
        relationType: 'located_at',
      }),
      expect.objectContaining({ externalId: `${ORG}:user_sites:502-11` }),
    ]);
  });
});

describe('a page that cannot be trusted never ends the walk as complete', () => {
  it.each([
    ['rows missing', { record_count: 3 }],
    ['rows not a list', { record_count: 3, users: 'x' }],
  ])('%s: fails instead of reporting an empty terminal page', async (_name, body) => {
    installFetchTable(table({ [`${API}/Users?`]: { body } }));
    await expect(driver.fetchRecords(fetchCtx(makeCtx(), 'users'), null)).rejects.toThrow(/Halo/);
  });

  it('an empty list with a zero count is a real empty page', async () => {
    installFetchTable(table({ [`${API}/Users?`]: { body: { record_count: 0, users: [] } } }));
    await expect(driver.fetchRecords(fetchCtx(makeCtx(), 'users'), null)).resolves.toMatchObject({ records: [], hasMore: false });
  });

  const listed = (n: number, from = 1) => Array.from({ length: n }, (_, i) => ({ id: from + i, name: `U ${from + i}`, client_id: 101, emailaddress: `u${from + i}@example.com`, lastupdate: '2026-11-01T00:00:00' }));
  async function walkAll(resource: 'users' | 'sites', pages: unknown[][], record_count: unknown) {
    const key = resource === 'users' ? 'users' : 'sites';
    const calls = installFetchTable(table({
      [`${API}/${resource === 'users' ? 'Users' : 'Site'}?`]: (url) => ({ body: { record_count, [key]: pages[Number(new URL(url).searchParams.get('page_no')) - 1] ?? [] } }),
    }));
    const ctx = makeCtx();
    const out = [];
    let cursor: string | null = null;
    do {
      const page = await driver.fetchRecords(fetchCtx(ctx, resource), cursor);
      out.push(page);
      cursor = page.cursor;
    } while (cursor);
    return { out, records: out.flatMap((p) => p.records).length, notices: out.flatMap((p) => p.blockedInputs ?? []), calls };
  }
  const incomplete = expect.objectContaining({ kind: 'missing_dependency', details: expect.objectContaining({ reasonCode: 'halo_count_mismatch' }) });

  it.each([
    ['inflated, last page short', [listed(100), listed(40, 101)], 500, 140],
    ['inflated, last page full', [listed(100)], 500, 100],
    ['inflated, no rows at all', [[]], 3, 0],
    ['deflated: pages on until a short page', [listed(100), listed(100, 101), listed(7, 201)], 100, 207],
    ['deflated to zero', [listed(100), listed(1, 101)], 0, 101],
  ])('a wrong count (%s) reads everything, never fails, and nothing goes stale', async (_label, pages, count, want) => {
    for (const resource of ['users', 'sites'] as const) {
      const r = await walkAll(resource, pages, count);
      expect(r.records).toBe(want);
      expect(r.notices).toEqual([incomplete]);
      // Said on the last page, where the walk would otherwise count as complete.
      expect(r.out.at(-1)!.blockedInputs).toEqual([incomplete]);
    }
  });

  it.each([
    ['one short page', [listed(3)], 3],
    ['a full last page', [listed(100), listed(100, 101)], 200],
    ['no count sent', [listed(100), listed(2, 101)], undefined],
  ])('a right or absent count (%s) is complete', async (_label, pages, count) => {
    expect((await walkAll('users', pages, count)).notices).toEqual([]);
  });

  it('a list that changes between pages (the count moves) is not complete, even when the last page balances', async () => {
    // A record of page 1 went away before page 2 was read: Halo counts 140,
    // then 139, and the shifted page 2 still adds up to the new count.
    installFetchTable(table({
      [`${API}/Users?`]: (url) => {
        const pageNo = Number(new URL(url).searchParams.get('page_no'));
        return { body: pageNo === 1 ? { record_count: 140, users: listed(100) } : { record_count: 139, users: listed(39, 101) } };
      },
    }));
    const ctx = makeCtx();
    const first = await driver.fetchRecords(fetchCtx(ctx, 'users'), null);
    expect(first.blockedInputs).toBeUndefined();
    const last = await driver.fetchRecords(fetchCtx(ctx, 'users'), first.cursor);
    expect(last.blockedInputs).toEqual([incomplete]);
  });

  it('never shows, matches on or stores a client name that looks like a credential', async () => {
    installFetchTable(table({ [`${API}/Client?`]: { body: { record_count: 1, clients: [
      { id: 7, name: 'ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', toplevel_name: 'ghp_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
    ] } } }));
    await expect(driver.listSourceOrgs(makeCtx())).resolves.toEqual([{ externalId: '7', name: 'Client 7', hint: null }]);
  });

  it('the client list is never cut short by a wrong count', async () => {
    for (const count of [1, 100, 5_000]) {
      installFetchTable(table({ [`${API}/Client?`]: (url) => {
        const clients = [Array.from({ length: 100 }, (_, i) => ({ id: 1000 + i, name: `C ${i}` })), [{ id: 2000, name: 'Last' }]][Number(new URL(url).searchParams.get('page_no')) - 1] ?? [];
        return { body: { record_count: count, clients } };
      } }));
      await expect(driver.listSourceOrgs(makeCtx())).resolves.toHaveLength(101);
    }
  });

  it('notes how many inactive users were skipped, on the users resource only', async () => {
    installFetchTable(table());
    const users = await driver.fetchRecords(fetchCtx(makeCtx(), 'users'), null);
    expect(users.notes).toEqual([{ code: 'halo_inactive_users', count: 1, message: 'inactive users were skipped.' }]);
    const links = await driver.fetchRecords(fetchCtx(makeCtx(), 'user_sites'), null);
    expect(links.notes).toBeUndefined();
  });

  it('fails at the page limit instead of stopping early', async () => {
    const users = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, client_id: 101, emailaddress: 'a@example.com' }));
    installFetchTable(table({ [`${API}/Users?`]: { body: { record_count: 10_000_000, users } } }));
    await expect(driver.fetchRecords(fetchCtx(makeCtx(), 'users'), encodeCursor(1_000, null))).rejects.toThrow(/limit/);
  });

  it('a non-JSON reply gives a fixed message without Halo\'s text', async () => {
    installFetchTable(table());
    setDefaultFetchForTests((async (input: string | URL | Request) =>
      String(input).startsWith(TOKEN)
        ? new Response(JSON.stringify(TOKEN_REPLY.body), { status: 200 })
        : new Response(`<html>${HALO_TEXT}</html>`, { status: 200 })) as typeof fetch);
    const err = (await driver.listSourceOrgs(makeCtx()).catch((e: unknown) => e)) as Error;
    expect(err.message).toMatch(/^Halo/);
    expect(err.message).not.toMatch(/html|internal/);
  });
});

describe('Halo contract details', () => {
  const USERS_LIST_PARAMS = ['client_id', 'page_no', 'page_size', 'pageinate'];

  it('sends only list parameters Halo documents for Users', async () => {
    const calls = installFetchTable(table());
    await driver.fetchRecords(fetchCtx(makeCtx(), 'users'), null);
    const list = calls.find((c) => c.url.startsWith(`${API}/Users?`))!;
    expect([...new URL(list.url).searchParams.keys()].sort()).toEqual(USERS_LIST_PARAMS);
  });

  it('skips a user deleted between the list and the detail read', async () => {
    const listed = [{ id: 501, client_id: 101, name: 'Gone' }, { id: 502, client_id: 101, name: 'Here' }];
    installFetchTable(table({
      [`${API}/Users?`]: { body: { record_count: 2, users: listed } },
      [`${API}/Users/501`]: { status: 404, body: {} },
      [`${API}/Users/502`]: { body: { id: 502, client_id: 101, emailaddress: 'here@example.com' } },
    }));
    const page = await driver.fetchRecords(fetchCtx(makeCtx(), 'users'), null);
    expect((page.records as LegacyDriverRecord[]).map((r) => r.externalId)).toEqual(['502']);
  });

  it('falls back to the phone number when the preferred value is not a number', async () => {
    const listed = [{ id: 501, client_id: 101, name: 'A', emailaddress: 'a@example.com', phonenumber_preferred: '1', phonenumber: '+44 20 7946 0001' }];
    installFetchTable(table({ [`${API}/Users?`]: { body: { record_count: 1, users: listed } } }));
    const page = await driver.fetchRecords(fetchCtx(makeCtx(), 'users'), null);
    expect((page.records[0] as LegacyDriverRecord).fields['phone']).toBe('+442079460001');
  });

  it('reads the country from the site, not from the address object', async () => {
    installFetchTable(table({ [`${API}/Site/11`]: { body: { id: 11, client_id: 101, country_code_name: 'United Kingdom', delivery_address: { line1: '1 Example Street' } } } }));
    await expect(driver.fetchCompanyProfile(makeCtx(), ORG)).resolves.toMatchObject({ country: 'United Kingdom', addressLine1: '1 Example Street' });
  });
});

describe('country', () => {
  const country = async (site: Record<string, unknown>) => {
    installFetchTable(table({ [`${API}/Site/11`]: { body: { id: 11, client_id: 101, phonenumber: '+44 20 7946 0000', ...site } } }));
    return (await driver.fetchCompanyProfile(makeCtx(), ORG))?.country;
  };
  it('names an ISO country code', async () => {
    expect(await country({ country_code: 'GB' })).toBe('United Kingdom');
    expect(await country({ country_code: ' fr ' })).toBe('France');
  });
  it('prefers the name Halo sends', async () => {
    expect(await country({ country_code: 'GB', country_code_name: 'Scotland' })).toBe('Scotland');
  });
  it.each([[44], ['44'], ['ZZ'], ['QQ'], ['GBR1'], [''], [null]])('fills nothing from a code it cannot name (%j)', async (code) => {
    expect(await country({ country_code: code })).toBeUndefined();
  });
});

describe('primary email is decided once per run', () => {
  const user = (id: number, over: Record<string, unknown> = {}) => ({ id, client_id: 101, name: `User ${id}`, lastupdate: '2026-11-15T00:00:00', ...over });
  const details = (calls: Call[]) => calls.filter((c) => /\/Users\/\d+$/.test(c.url)).length;
  const paged = (pages: Array<Array<Record<string, unknown>>>): Reply => (url) => ({
    body: { record_count: (pages.length - 1) * 100 + pages[pages.length - 1]!.length, users: pages[Number(new URL(url).searchParams.get('page_no')) - 1] },
  });
  const range = (from: number, n: number, over: Record<string, unknown> = {}) => Array.from({ length: n }, (_, i) => user(from + i, over));
  async function walk(ctx: IntegrationContext, extra: Partial<FetchRecordsContext> = {}) {
    const pages = [];
    let cursor: string | null = null;
    do {
      const page = await driver.fetchRecords(fetchCtx(ctx, 'users', extra), cursor);
      pages.push(page);
      cursor = page.cursor;
    } while (cursor);
    return pages;
  }

  it('a later page without any email does not start per-user reads', async () => {
    const calls = installFetchTable(table({ [`${API}/Users?`]: paged([range(1000, 100, { emailaddress: 'a@example.com' }), range(2000, 30)]) }));
    const pages = await walk(makeCtx());
    expect(pages.flatMap((p) => p.records)).toHaveLength(130);
    expect(details(calls)).toBe(0);
  });

  it('a client whose users have no email costs three probe reads, not one per user, even with no lastupdate', async () => {
    const calls = installFetchTable(table({
      [`${API}/Users?`]: paged([range(1000, 100, { lastupdate: null }), range(2000, 50, { lastupdate: null })]),
      [`${API}/Users/`]: (url) => ({ body: user(Number(url.split('/').pop()), { emailaddress: '' }) }),
    }));
    for (const mode of ['full', 'incremental'] as const) {
      calls.length = 0;
      __resetRunCacheForTests();
      const pages = await walk(makeCtx(), { mode, updatedSince: mode === 'incremental' ? '2026-11-01T00:00:00.000Z' : null });
      expect(pages.flatMap((p) => p.records)).toHaveLength(150);
      expect(details(calls)).toBe(3);
    }
  });

  it('a list that leaves the email out reads each detail once, and keeps the decision across pages', async () => {
    const calls = installFetchTable(table({
      [`${API}/Users?`]: paged([range(1000, 100), range(2000, 5, { emailaddress: 'stray@example.com' })]),
      [`${API}/Users/`]: (url) => ({ body: user(Number(url.split('/').pop()), { emailaddress: `u${url.split('/').pop()}@example.com` }) }),
    }));
    const pages = await walk(makeCtx());
    expect(details(calls)).toBe(105);
    expect((pages[1]!.records[0] as LegacyDriverRecord).fields['email']).toBe('u2000@example.com');
  });

  it('per-user reads never repeat for users without a lastupdate on incremental runs', async () => {
    const calls = installFetchTable(table({
      [`${API}/Users?`]: paged([range(1000, 60, { lastupdate: null })]),
      [`${API}/Users/`]: (url) => ({ body: user(Number(url.split('/').pop()), { emailaddress: 'x@example.com' }) }),
    }));
    const pages = await walk(makeCtx(), { mode: 'incremental', updatedSince: '2026-11-01T00:00:00.000Z' });
    expect(details(calls)).toBeLessThanOrEqual(3);
    expect(pages.flatMap((p) => p.records)).toEqual([]);
  });

  it('stops at the detail budget with one warning per page that keeps unread users from going stale', async () => {
    const calls = installFetchTable(table({
      [`${API}/Users?`]: paged([range(1000, 100), range(2000, 100), range(3000, 100), range(4000, 100), range(5000, 100), range(6000, 100), range(7000, 20)]),
      [`${API}/Users/`]: (url) => ({ body: user(Number(url.split('/').pop()), { emailaddress: `u${url.split('/').pop()}@example.com` }) }),
    }));
    const pages = await walk(makeCtx());
    expect(details(calls)).toBe(500);
    expect(pages.flatMap((p) => p.records)).toHaveLength(500);
    const blocked = pages.flatMap((p) => p.blockedInputs ?? []);
    expect(blocked).toHaveLength(2);
    expect(blocked[0]).toMatchObject({ kind: 'missing_dependency', externalId: null, details: { reasonCode: 'halo_detail_budget', candidateCount: 100 } });
    // The runner accepts the notice as it is.
    const checked = validateDriverFetchPage(pages[5]!, { traversalStartedAt: SNAPSHOT, previousCursor: null, expectedSchemaVersion: null, expectedSnapshotAt: null });
    expect(checked.blockedInputs[0]!.details).toMatchObject({ reasonCode: 'halo_detail_budget' });
  });
});

describe('listSourceOrgDomains cap', () => {
  it('gives up after the first page when Halo has more users than the cap', async () => {
    const calls = installFetchTable(table({ [`${API}/Users?`]: { body: { record_count: 5_001, users: Array.from({ length: 100 }, (_, i) => ({ id: i + 1, client_id: 101, emailaddress: 'a@example.com' })) } } }));
    await expect(driver.listSourceOrgDomains(makeCtx())).resolves.toBeNull();
    expect(calls.filter((c) => c.url.startsWith(`${API}/Users?`))).toHaveLength(1);
  });

  it('gives up at the cap when Halo reports no count', async () => {
    const calls = installFetchTable(table({ [`${API}/Users?`]: { body: { users: Array.from({ length: 100 }, (_, i) => ({ id: i + 1, client_id: 101, emailaddress: 'a@example.com' })) } } }));
    await expect(driver.listSourceOrgDomains(makeCtx())).resolves.toBeNull();
    expect(calls.filter((c) => c.url.startsWith(`${API}/Users?`))).toHaveLength(50);
  });
});

describe('read-only by construction', () => {
  it('issues only the token POST and GETs across every operation', async () => {
    const calls = installFetchTable(table());
    const ctx = makeCtx();
    await driver.testConnection(ctx);
    await driver.listSourceOrgs(ctx);
    await driver.listSourceOrgDomains(ctx);
    await driver.fetchCompanyProfile(ctx, ORG);
    for (const key of ['sites', 'users', 'user_sites']) await driver.fetchRecords(fetchCtx(ctx, key), null);
    await driver.diagnose({ mode: 'connection', ctx });
    expect(new Set(calls.map((c) => c.method))).toEqual(new Set(['POST', 'GET']));
    assertReadOnly(calls);
  });
});

describe('pacing', () => {
  it('spaces requests of one API application', async () => {
    __setHaloRequestIntervalForTests(40);
    const calls = installFetchTable(table());
    await driver.listSourceOrgs(makeCtx());
    const [a, b] = calls;
    expect(b!.at - a!.at).toBeGreaterThanOrEqual(35);
  });
});

describe('company profile and domains', () => {
  it('reads phone and address from the main site and the website from the client', async () => {
    installFetchTable(table());
    await expect(driver.fetchCompanyProfile(makeCtx(), ORG)).resolves.toEqual({
      phone: '+442079460000',
      website: 'www.example.com',
      addressLine1: '1 Example Street',
      addressLine2: 'Floor 2',
      city: 'Example Town',
      region: 'Example County',
      postalCode: 'EX1 1AA',
    });
  });

  it('refuses a profile for a client of another instance', async () => {
    installFetchTable(table({ [`${API}/Client/${OTHER_ORG}`]: { status: 404, body: {} } }));
    await expect(driver.fetchCompanyProfile(makeCtx(), OTHER_ORG)).rejects.toBeInstanceOf(DriverAuthError);
  });

  it('collects email domains per active client', async () => {
    installFetchTable(table());
    const domains = (await driver.listSourceOrgDomains(makeCtx()))!;
    expect(domains.get('101')).toEqual(['example.com', 'example.org']);
    expect(domains.get('202')).toEqual(['example.net']);
  });
});

describe('diagnose', () => {
  it('passes the credential steps when clients are visible', async () => {
    installFetchTable(table());
    const check = await driver.diagnose({ mode: 'connection', ctx: makeCtx() });
    expect(check.ok).toBe(true);
    expect(check.passedStepIds).toEqual(['application', 'credentials', 'permissions']);
  });

  it('names the application step on bad credentials and the permissions step on 403', async () => {
    installFetchTable(table({ [TOKEN]: { status: 401, body: { error: 'invalid_client' } } }));
    expect((await driver.diagnose({ mode: 'connection', ctx: makeCtx() })).failures[0]!.stepId).toBe('application');
    __resetHaloTokenCacheForTests();
    installFetchTable(table({ [`${API}/Client?`]: { status: 403, body: { message: HALO_TEXT } } }));
    const forbidden = await driver.diagnose({ mode: 'connection', ctx: makeCtx() });
    expect(forbidden.failures[0]!.stepId).toBe('permissions');
    expect(JSON.stringify(forbidden)).not.toContain(HALO_TEXT);
  });
});

describe('Open in Halo', () => {
  const config = { baseUrl: 'halo.example.com' };

  it('links sites and users to their Halo pages', () => {
    expect(sourceRecordUrl('halopsa', { externalId: `${ORG}:sites:11`, externalOrgId: ORG, resourceKey: 'sites', config })).toBe(`${BASE}/customers?siteid=11`);
    expect(sourceRecordUrl('halopsa', { externalId: `${ORG}:users:501`, externalOrgId: ORG, resourceKey: 'users', config })).toBe(`${BASE}/customers?userid=501`);
    expect(halopsaClientUrl(ORG, config)).toBe(`${BASE}/customers?clientid=${ORG}`);
  });

  it('makes no link for a bad id, a relation, or an http base URL', () => {
    expect(halopsaRecordUrl('11/../x', { resourceKey: 'sites', config })).toBeUndefined();
    expect(halopsaRecordUrl('11', { resourceKey: 'user_sites', config })).toBeUndefined();
    expect(halopsaRecordUrl('11', { resourceKey: 'sites', config: { baseUrl: 'http://halo.example.com' } })).toBeUndefined();
  });
});

describe('field helpers', () => {
  it('treats the zero GUID and junk as no object id', () => {
    expect(entraObjectId('00000000-0000-0000-0000-000000000000')).toBeUndefined();
    expect(entraObjectId('not-a-guid')).toBeUndefined();
  });

  it('reads zone-less Halo timestamps as UTC and drops the 1900 "never" value', () => {
    expect(haloTimestamp('2026-11-10T09:00:00')).toBe('2026-11-10T09:00:00.000Z');
    expect(haloTimestamp('1900-01-01T00:00:00')).toBeNull();
  });

  it('lowercases and trims email and refuses non-addresses', () => {
    expect(normalizeEmail('  A@Example.COM ')).toBe('a@example.com');
    expect(normalizeEmail('nope')).toBeUndefined();
  });
});
