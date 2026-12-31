import {
  driverDescriptorSchema,
  integrationSetupCheckSchema,
  setupGuideSchema,
  type IntegrationSetupCheck,
} from '@weavestream/shared';
import {
  DriverAuthError,
  DriverRateLimitError,
  type FetchRecordsContext,
  type IntegrationContext,
} from '../integration-driver.js';
import { UniFiSiteManagerDriver, classifyUnifiDeviceKind, matchesClientFilter } from './unifi.driver.js';
import { HOSTS_UNVERIFIED_NOTE } from './unifi.diagnose.js';
import { UNIFI_SETUP_GUIDE } from './unifi.setup-guide.js';
import {
  setDefaultFetchForTests,
  setDefaultResolveForTests,
} from '../../../common/egress/safe-fetch.js';
import {
  __resetUniFiPacingForTests,
  setUniFiSleepForTests,
} from './unifi.driver.js';

/** A device detail or statistics read on the Network site path. */
const DEVICE_READ_RE = /\/proxy\/network\/integration\/v1\/sites\/[^/]+\/devices\/[^/]+(\/statistics\/latest)?$/;

// The proxy spaces its calls; tests do not wait for that.
beforeEach(() => {
  setUniFiSleepForTests(async () => undefined);
});

afterEach(() => {
  setUniFiSleepForTests(null);
  __resetUniFiPacingForTests();
});

type ScriptedResponse =
  | {
      kind: 'json';
      status?: number;
      body: unknown;
      headers?: Record<string, string>;
    }
  | {
      kind: 'text';
      status: number;
      body: string;
      headers?: Record<string, string>;
    };

interface RecordedCall {
  url: string;
  method: string;
  body?: string;
  headers?: Record<string, string>;
}

function installFetchScript(script: ScriptedResponse[]) {
  const calls: RecordedCall[] = [];
  let i = 0;
  const shim = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;
    calls.push({
      url,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? init.body : undefined,
      headers: init?.headers as Record<string, string> | undefined,
    });
    // Device detail and statistics reads (site path) are answered here, so the
    // scripted list responses stay in order. An empty object is a read that
    // carries no detail: the device keeps its Device and Site groups.
    if (DEVICE_READ_RE.test(url)) {
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const next = script[i++];
    if (!next) {
      throw new Error(`UniFi driver test: unscripted fetch to ${url}`);
    }
    if (next.kind === 'json') {
      return new Response(JSON.stringify(next.body), {
        status: next.status ?? 200,
        headers: { 'content-type': 'application/json', ...next.headers },
      });
    }
    return new Response(next.body, {
      status: next.status,
      headers: { 'content-type': 'text/plain', ...next.headers },
    });
  }) as typeof fetch;
  setDefaultFetchForTests(shim);
  // Hermetic: resolve to a fixed public IP so the guard's pre-fetch DNS
  // lookup never hits the network. Any non-blocked (public) IP works.
  setDefaultResolveForTests(async () => ['1.2.3.4']);
  return {
    calls,
    restore: () => {
      setDefaultFetchForTests(null);
      setDefaultResolveForTests(null);
    },
  };
}

const HTTP = { timeoutMs: 5_000, maxRetries: 2, backoffMs: 1 };

const HOST_A = '9C05D6AC0FF7000000000805D60E000000000872D0910000000066234FA1:2119181625';
const HOST_B = 'F492BF90D66200000000051E5AC9000000000559A1F2000000005F95833C:753331971';

function makeCtx(): IntegrationContext {
  return {
    config: { baseUrl: 'https://api.ui.com' },
    secret: { apiKey: 'unifi-key' },
    correlationId: 'test-corr',
    http: HTTP,
  } as IntegrationContext;
}

function makeFetchCtx(
  hostId = HOST_A,
  resourceKey: string = 'devices',
): FetchRecordsContext {
  return {
    ...makeCtx(),
    externalOrgId: hostId,
    resourceKey,
    filter: {},
  } as FetchRecordsContext;
}

describe('UniFiSiteManagerDriver.testConnection', () => {
  it('uses X-API-Key auth and reports site visibility', async () => {
    const fx = installFetchScript([
      {
        kind: 'json',
        body: {
          data: [
            { hostId: HOST_A, hostName: 'Jaffe Chiropractic', devices: [] },
          ],
          nextToken: null,
        },
      },
    ]);
    try {
      const out = await new UniFiSiteManagerDriver().testConnection(makeCtx());
      expect(out).toEqual({
        ok: true,
        details: 'Reached UniFi Site Manager (at least 1 site visible).',
      });
      expect(fx.calls[0]!.url).toBe('https://api.ui.com/v1/devices?pageSize=1');
      expect(fx.calls[0]!.headers).toMatchObject({
        'X-API-Key': 'unifi-key',
        Accept: 'application/json',
      });
    } finally {
      fx.restore();
    }
  });

  it('maps 401/403 to DriverAuthError', async () => {
    const fx = installFetchScript([{ kind: 'text', status: 403, body: 'no' }]);
    try {
      await expect(
        new UniFiSiteManagerDriver().testConnection(makeCtx()),
      ).rejects.toBeInstanceOf(DriverAuthError);
    } finally {
      fx.restore();
    }
  });
});

describe('UniFiSiteManagerDriver.listSourceOrgs', () => {
  it('walks /v1/devices, dedupes hosts, and uses hostName for the friendly label', async () => {
    const fx = installFetchScript([
      {
        kind: 'json',
        body: {
          data: [
            { hostId: HOST_A, hostName: 'Jaffe Chiropractic', devices: [] },
            { hostId: HOST_B, hostName: 'Acme HQ', devices: [] },
          ],
          nextToken: 'next-1',
        },
      },
      {
        kind: 'json',
        body: {
          // HOST_A reappears on a later page (paginated devices) — must
          // not produce a duplicate org.
          data: [{ hostId: HOST_A, hostName: 'Jaffe Chiropractic', devices: [] }],
          nextToken: null,
        },
      },
      { kind: 'json', body: { data: [], nextToken: null } },
    ]);
    try {
      const orgs = await new UniFiSiteManagerDriver().listSourceOrgs(makeCtx());
      expect(orgs).toEqual([
        { externalId: HOST_A, name: 'Jaffe Chiropractic', hint: null },
        { externalId: HOST_B, name: 'Acme HQ', hint: null },
      ]);
      expect(fx.calls).toHaveLength(3);
      expect(fx.calls[0]!.url).toBe(
        'https://api.ui.com/v1/devices?pageSize=200',
      );
      expect(fx.calls[1]!.url).toContain('nextToken=next-1');
      expect(fx.calls[2]!.url).toBe('https://api.ui.com/v1/sites?pageSize=200');
    } finally {
      fx.restore();
    }
  });

  it('falls back to the hostId when the host has no name and surfaces a hint', async () => {
    const fx = installFetchScript([
      {
        kind: 'json',
        body: {
          data: [{ hostId: HOST_A, devices: [] }],
          nextToken: null,
        },
      },
      { kind: 'json', body: { data: [], nextToken: null } },
    ]);
    try {
      const orgs = await new UniFiSiteManagerDriver().listSourceOrgs(makeCtx());
      expect(orgs).toEqual([
        {
          externalId: HOST_A,
          name: HOST_A,
          hint: 'Host name not reported',
        },
      ]);
    } finally {
      fx.restore();
    }
  });
});

describe('UniFiSiteManagerDriver.listSourceOrgs: one row per site', () => {
  const devicesPage = {
    kind: 'json' as const,
    body: {
      data: [
        { hostId: HOST_A, hostName: 'Head Office UDM', devices: [] },
        { hostId: HOST_B, hostName: 'Acme HQ', devices: [] },
      ],
      nextToken: null,
    },
  };

  it('lists each site after the consoles, named by its description, with its console as the hint', async () => {
    const fx = installFetchScript([
      devicesPage,
      {
        kind: 'json',
        body: {
          data: [
            { siteId: 'S1', hostId: HOST_A, meta: { name: 'default', desc: 'Customer One' } },
            { siteId: 'S2', hostId: HOST_A, meta: { name: 'abc123', desc: 'Customer Two' } },
          ],
          nextToken: 's-next',
        },
      },
      {
        kind: 'json',
        body: {
          data: [{ siteId: 'S3', hostId: HOST_B, meta: { name: 'default', desc: '' } }],
          nextToken: null,
        },
      },
    ]);
    try {
      const orgs = await new UniFiSiteManagerDriver().listSourceOrgs(makeCtx());
      expect(orgs).toEqual([
        { externalId: HOST_A, name: 'Head Office UDM', hint: null },
        { externalId: HOST_B, name: 'Acme HQ', hint: null },
        { externalId: `${HOST_A}|S1`, name: 'Customer One', hint: 'on Head Office UDM' },
        { externalId: `${HOST_A}|S2`, name: 'Customer Two', hint: 'on Head Office UDM' },
        // No description: the site's own name stands in for it.
        { externalId: `${HOST_B}|S3`, name: 'default', hint: 'on Acme HQ' },
      ]);
      expect(fx.calls[1]!.url).toBe('https://api.ui.com/v1/sites?pageSize=200');
      expect(fx.calls[2]!.url).toContain('nextToken=s-next');
    } finally {
      fx.restore();
    }
  });

  it('names a site by its id when it has neither description nor name, and drops one with no id', async () => {
    const fx = installFetchScript([
      devicesPage,
      {
        kind: 'json',
        body: {
          data: [
            { siteId: 'S9', hostId: HOST_A },
            { hostId: HOST_A, meta: { name: 'no-id' } },
            { siteId: 'S8', meta: { name: 'no-host' } },
          ],
          nextToken: null,
        },
      },
    ]);
    try {
      const orgs = await new UniFiSiteManagerDriver().listSourceOrgs(makeCtx());
      expect(orgs.filter((o) => o.externalId.includes('|'))).toEqual([
        { externalId: `${HOST_A}|S9`, name: 'S9', hint: 'on Head Office UDM' },
      ]);
    } finally {
      fx.restore();
    }
  });

  it('keeps a site whose console is not in the device list, with no console hint', async () => {
    const fx = installFetchScript([
      devicesPage,
      {
        kind: 'json',
        body: {
          data: [{ siteId: 'S5', hostId: 'OTHER-HOST', meta: { desc: 'Elsewhere' } }],
          nextToken: null,
        },
      },
    ]);
    try {
      const orgs = await new UniFiSiteManagerDriver().listSourceOrgs(makeCtx());
      expect(orgs).toContainEqual({ externalId: 'OTHER-HOST|S5', name: 'Elsewhere', hint: null });
    } finally {
      fx.restore();
    }
  });

  it('still lists the consoles when the site list cannot be read', async () => {
    const fx = installFetchScript([devicesPage, { kind: 'text', status: 404, body: 'not found' }]);
    try {
      const orgs = await new UniFiSiteManagerDriver().listSourceOrgs(makeCtx());
      expect(orgs.map((o) => o.externalId)).toEqual([HOST_A, HOST_B]);
    } finally {
      fx.restore();
    }
  });

  it('does not hide a rejected API key behind the console rows', async () => {
    const fx = installFetchScript([devicesPage, { kind: 'text', status: 403, body: 'forbidden' }]);
    try {
      await expect(new UniFiSiteManagerDriver().listSourceOrgs(makeCtx())).rejects.toBeInstanceOf(
        DriverAuthError,
      );
    } finally {
      fx.restore();
    }
  });
});

describe('UniFiSiteManagerDriver: a site mapping reads one site', () => {
  const SITE = `${HOST_A}|SM-1`;
  const PROXY = `https://api.ui.com/v1/connector/consoles/${encodeURIComponent(HOST_A)}/proxy/network/integration/v1`;

  /** The Site Manager site list, filtered to the console: finds the site's `meta.name`. */
  const smSites = {
    kind: 'json' as const,
    body: {
      data: [
        { siteId: 'SM-0', hostId: HOST_A, meta: { name: 'other', desc: 'Other Customer' } },
        { siteId: 'SM-1', hostId: HOST_A, meta: { name: 'abc123', desc: 'Customer One' } },
      ],
      nextToken: null,
    },
  };
  /** The console's own site list: the Network site id is the one whose internalReference is that name. */
  const networkSites = {
    kind: 'json' as const,
    body: {
      offset: 0,
      limit: 200,
      count: 2,
      totalCount: 2,
      data: [
        { id: 'NET-0', name: 'Other Customer', internalReference: 'other' },
        { id: 'NET-1', name: 'Customer One', internalReference: 'abc123' },
      ],
    },
  };
  const device = (n: number) => ({
    id: `dev-${n}`,
    name: `Switch ${n}`,
    model: 'USW-24',
    macAddress: `aa:bb:cc:00:00:${String(n).padStart(2, '0')}`,
    ipAddress: `10.0.0.${n}`,
    state: 'ONLINE',
    firmwareVersion: '7.1.0',
    firmwareUpdatable: false,
    features: ['switching'],
  });

  describe('devices', () => {
    it('finds the Network site by its internal name, then reads only that site, with the usual field names', async () => {
      const fx = installFetchScript([
        smSites,
        networkSites,
        { kind: 'json', body: { offset: 0, limit: 200, count: 2, totalCount: 2, data: [device(1), device(2)] } },
      ]);
      try {
        const page = await new UniFiSiteManagerDriver().fetchRecords(makeFetchCtx(SITE), null);
        expect(page.hasMore).toBe(false);
        expect(page.cursor).toBeNull();
        expect(page.records.map((r) => r.externalId)).toEqual(['dev-1', 'dev-2']);
        expect(page.records[0]!.displayName).toBe('Switch 1');
        expect(page.records[0]!.fields).toMatchObject({
          name: 'Switch 1',
          model: 'USW-24',
          mac: 'aa:bb:cc:00:00:01',
          ip: '10.0.0.1',
          status: 'ONLINE',
          version: '7.1.0',
          updateAvailable: false,
          hostId: HOST_A,
          siteId: 'SM-1',
          siteName: 'Customer One',
        });
        // The first three are the lookups and the list page; then each device's detail and statistics (in any order).
        expect(fx.calls.slice(0, 3).map((c) => c.url)).toEqual([
          `https://api.ui.com/v1/sites?hostIds%5B%5D=${encodeURIComponent(HOST_A)}&pageSize=200`,
          `${PROXY}/sites?offset=0&limit=200`,
          `${PROXY}/sites/NET-1/devices?limit=200&offset=0`,
        ]);
        expect(fx.calls.slice(3).map((c) => c.url).sort()).toEqual(
          [
            `${PROXY}/sites/NET-1/devices/dev-1`,
            `${PROXY}/sites/NET-1/devices/dev-1/statistics/latest`,
            `${PROXY}/sites/NET-1/devices/dev-2`,
            `${PROXY}/sites/NET-1/devices/dev-2/statistics/latest`,
          ].sort(),
        );
      } finally {
        fx.restore();
      }
    });

    it('pages by offset, and later pages go straight to the site without looking it up again', async () => {
      const full = Array.from({ length: 200 }, (_, i) => device(i + 1));
      const fx = installFetchScript([
        smSites,
        networkSites,
        { kind: 'json', body: { offset: 0, limit: 200, count: 200, totalCount: 230, data: full } },
        { kind: 'json', body: { offset: 200, limit: 200, count: 30, totalCount: 230, data: Array.from({ length: 30 }, (_, i) => device(i + 201)) } },
      ]);
      try {
        const driver = new UniFiSiteManagerDriver();
        const first = await driver.fetchRecords(makeFetchCtx(SITE), null);
        expect(first.hasMore).toBe(true);
        expect(first.cursor).not.toBeNull();
        const second = await driver.fetchRecords(makeFetchCtx(SITE), first.cursor);
        expect(second.records).toHaveLength(30);
        expect(second.hasMore).toBe(false);
        const listCalls = fx.calls.filter((c) => !DEVICE_READ_RE.test(c.url));
        expect(listCalls[3]!.url).toBe(`${PROXY}/sites/NET-1/devices?limit=200&offset=200`);
        expect(listCalls).toHaveLength(4);
        // The site fields still ride along on a later page.
        expect(second.records[0]!.fields).toMatchObject({ siteId: 'SM-1', siteName: 'Customer One' });
      } finally {
        fx.restore();
      }
    });

    it('applies the device filters only where a device carries the field', async () => {
      const ctx = { ...makeFetchCtx(SITE), filter: { productLines: ['network'], managedOnly: true } } as FetchRecordsContext;
      const fx = installFetchScript([
        smSites,
        networkSites,
        {
          kind: 'json',
          body: {
            offset: 0,
            limit: 200,
            count: 3,
            totalCount: 3,
            data: [
              // No productLine or isManaged on a Network device: the filters cannot judge it.
              device(1),
              // A field that is present still decides.
              { ...device(2), productLine: 'protect', isManaged: true },
              { ...device(3), productLine: 'network', isManaged: false },
            ],
          },
        },
      ]);
      try {
        const page = await new UniFiSiteManagerDriver().fetchRecords(ctx, null);
        expect(page.records.map((r) => r.externalId)).toEqual(['dev-1']);
      } finally {
        fx.restore();
      }
    });

    it('fails the run, and returns no records, when the Network site cannot be found', async () => {
      const fx = installFetchScript([
        smSites,
        { kind: 'json', body: { offset: 0, limit: 200, count: 1, totalCount: 1, data: [{ id: 'NET-0', name: 'Other', internalReference: 'other' }] } },
      ]);
      try {
        await expect(new UniFiSiteManagerDriver().fetchRecords(makeFetchCtx(SITE), null)).rejects.toThrow(
          /Customer One/,
        );
      } finally {
        fx.restore();
      }
    });

    it('fails the run when the site is no longer in the Site Manager list', async () => {
      const fx = installFetchScript([{ kind: 'json', body: { data: [], nextToken: null } }]);
      try {
        await expect(new UniFiSiteManagerDriver().fetchRecords(makeFetchCtx(SITE), null)).rejects.toThrow(
          /SM-1/,
        );
      } finally {
        fx.restore();
      }
    });

    it('fails the run, rather than syncing nothing, when the console does not answer', async () => {
      const fx = installFetchScript([smSites, { kind: 'text', status: 404, body: 'gone' }]);
      try {
        await expect(new UniFiSiteManagerDriver().fetchRecords(makeFetchCtx(SITE), null)).rejects.toThrow();
      } finally {
        fx.restore();
      }
    });

    it('does not ask /v1/devices for a site mapping, and a legacy console mapping still does', async () => {
      const fx = installFetchScript([
        { kind: 'json', body: { data: [{ hostId: HOST_A, hostName: 'Head Office', devices: [{ id: 'old-1', mac: 'AA' }] }], nextToken: null } },
      ]);
      try {
        const page = await new UniFiSiteManagerDriver().fetchRecords(makeFetchCtx(HOST_A), null);
        expect(page.records.map((r) => r.externalId)).toEqual(['old-1']);
        expect(fx.calls[0]!.url).toContain('/v1/devices');
      } finally {
        fx.restore();
      }
    });

    it('offers the known field catalogue for a site mapping without calling the API', async () => {
      const fx = installFetchScript([]);
      try {
        const fields = await new UniFiSiteManagerDriver().listSourceFields({
          ...makeCtx(),
          externalOrgId: SITE,
          resourceKey: 'devices',
        });
        expect(fields.map((f) => f.key)).toContain('mac');
        expect(fx.calls).toHaveLength(0);
      } finally {
        fx.restore();
      }
    });
  });

  describe('clients', () => {
    it('reads only the mapped site, with no site walk', async () => {
      const fx = installFetchScript([
        smSites,
        networkSites,
        { kind: 'json', body: { offset: 0, limit: 200, count: 1, totalCount: 1, data: [{ id: 'cl-1', name: 'Laptop', ipAddress: '10.0.0.50' }] } },
      ]);
      try {
        const page = await new UniFiSiteManagerDriver().fetchRecords(
          makeFetchCtx(SITE, 'clients'),
          null,
        );
        expect(page.records.map((r) => r.externalId)).toEqual(['cl-1']);
        expect(page.hasMore).toBe(false);
        expect(page.records[0]!.fields).toMatchObject({ consoleId: HOST_A, siteId: 'NET-1', siteName: 'Customer One' });
        expect(fx.calls.map((c) => c.url)).toEqual([
          `https://api.ui.com/v1/sites?hostIds%5B%5D=${encodeURIComponent(HOST_A)}&pageSize=200`,
          `${PROXY}/sites?offset=0&limit=200`,
          `${PROXY}/sites/NET-1/clients?limit=200&offset=0`,
        ]);
      } finally {
        fx.restore();
      }
    });

    it('fails the run when the Network site cannot be found, and walks nothing', async () => {
      const fx = installFetchScript([
        smSites,
        { kind: 'json', body: { offset: 0, limit: 200, count: 0, totalCount: 0, data: [] } },
      ]);
      try {
        await expect(
          new UniFiSiteManagerDriver().fetchRecords(makeFetchCtx(SITE, 'clients'), null),
        ).rejects.toThrow(/Customer One/);
        expect(fx.calls).toHaveLength(2);
      } finally {
        fx.restore();
      }
    });
  });
});

describe('UniFiSiteManagerDriver.listSourceFields', () => {
  it('probes nested devices and exposes primitive fields plus the parent host fields', async () => {
    const fx = installFetchScript([
      {
        kind: 'json',
        body: {
          data: [
            {
              hostId: HOST_A,
              hostName: 'Jaffe Chiropractic',
              devices: [
                {
                  id: '6C63F8E43AFD',
                  mac: '6C63F8E43AFD',
                  name: 'USW-24-G2',
                  model: 'USW 24',
                  shortname: 'USL24B',
                  ip: '192.168.0.95',
                  productLine: 'network',
                  status: 'online',
                  version: '7.4.1',
                  firmwareStatus: 'upToDate',
                  isConsole: false,
                  isManaged: true,
                  startupTime: '2026-04-19T15:02:50Z',
                  adoptionTime: '2025-11-17T19:31:19Z',
                  note: '',
                  // Nested objects must be filtered out of the field set.
                  uidb: { iconId: 'abc', images: { default: 'x' } },
                },
              ],
              updatedAt: '2026-04-26T04:10:17Z',
            },
          ],
          nextToken: null,
        },
      },
    ]);
    try {
      const fields = await new UniFiSiteManagerDriver().listSourceFields({
        ...makeCtx(),
        externalOrgId: HOST_A,
        resourceKey: 'devices',
      });
      const keys = fields.map((f) => f.key);
      expect(keys).toEqual(
        expect.arrayContaining([
          'name',
          'model',
          'shortname',
          'mac',
          'ip',
          'productLine',
          'status',
          'version',
          'firmwareStatus',
          'startupTime',
          'adoptionTime',
          'isConsole',
          'isManaged',
          'hostId',
          'hostName',
        ]),
      );
      // `id` is the externalId, not user-mappable.
      expect(keys).not.toContain('id');
      // Nested objects are skipped.
      expect(keys).not.toContain('uidb');
      expect(fields.find((f) => f.key === 'startupTime')).toMatchObject({
        label: 'Last boot',
        hintType: 'DATETIME',
      });
      expect(fields.find((f) => f.key === 'isManaged')).toMatchObject({
        hintType: 'BOOLEAN',
      });
      expect(fields.find((f) => f.key === 'ip')).toMatchObject({
        hintType: 'IP_ADDRESS',
      });
    } finally {
      fx.restore();
    }
  });

  it('falls back to the curated catalogue when the probe fails', async () => {
    const fx = installFetchScript([
      { kind: 'text', status: 500, body: 'oops' },
      { kind: 'text', status: 500, body: 'oops' },
      { kind: 'text', status: 500, body: 'oops' },
    ]);
    try {
      const fields = await new UniFiSiteManagerDriver().listSourceFields({
        ...makeCtx(),
        externalOrgId: HOST_A,
        resourceKey: 'devices',
      });
      expect(fields.length).toBeGreaterThan(5);
      expect(fields.map((f) => f.key)).toEqual(
        expect.arrayContaining([
          'name',
          'model',
          'mac',
          'ip',
          'version',
          'startupTime',
        ]),
      );
    } finally {
      fx.restore();
    }
  });
});

describe('UniFiSiteManagerDriver.fetchRecords', () => {
  it('flattens the host group devices, filters by hostId, and paginates via nextToken', async () => {
    const driver = new UniFiSiteManagerDriver();
    const fx = installFetchScript([
      {
        kind: 'json',
        body: {
          data: [
            {
              hostId: HOST_A,
              hostName: 'Jaffe Chiropractic',
              updatedAt: '2026-04-26T04:10:17Z',
              devices: [
                {
                  id: '6C63F8E43AFD',
                  mac: '6C63F8E43AFD',
                  name: 'USW-24-G2',
                  model: 'USW 24',
                  ip: '192.168.0.95',
                  status: 'online',
                  version: '7.4.1',
                  startupTime: '2026-04-19T15:02:50Z',
                  uidb: { iconId: 'abc' },
                },
                {
                  id: '802AA80223C7',
                  mac: '802AA80223C7',
                  name: 'AC LR',
                  model: 'AC LR',
                  status: 'online',
                  version: '6.8.2',
                  startupTime: '2026-04-19T15:02:46Z',
                },
              ],
            },
            {
              // The Site Manager API doesn't honour every hostIds[] filter
              // tightly; some responses include unrelated hosts. The driver
              // must drop them client-side.
              hostId: HOST_B,
              hostName: 'Acme HQ',
              devices: [{ id: 'DEAD', mac: 'DEAD', name: 'Other' }],
            },
          ],
          nextToken: 'page-2',
        },
      },
      {
        kind: 'json',
        body: {
          data: [
            {
              hostId: HOST_A,
              hostName: 'Jaffe Chiropractic',
              updatedAt: '2026-04-26T04:10:17Z',
              devices: [
                {
                  id: '9C05D6AC0FF7',
                  mac: '9C05D6AC0FF7',
                  name: 'Jaffe Chiropractic',
                  model: 'UCG Ultra',
                  isConsole: true,
                  isManaged: true,
                },
              ],
            },
          ],
          nextToken: null,
        },
      },
    ]);
    try {
      const page1 = await driver.fetchRecords(makeFetchCtx(), null);
      expect(page1.records).toHaveLength(2);
      expect(page1.records[0]).toMatchObject({
        externalId: '6C63F8E43AFD',
        displayName: 'USW-24-G2',
        updatedAt: '2026-04-19T15:02:50.000Z',
      });
      expect(page1.records[0]!.fields).toMatchObject({
        model: 'USW 24',
        ip: '192.168.0.95',
        status: 'online',
        version: '7.4.1',
        hostId: HOST_A,
        hostName: 'Jaffe Chiropractic',
      });
      // Nested objects are not propagated as primitive fields.
      expect(page1.records[0]!.fields).not.toHaveProperty('uidb');
      expect(page1.hasMore).toBe(true);
      expect(page1.cursor).toBe('page-2');

      const page2 = await driver.fetchRecords(makeFetchCtx(), page1.cursor);
      expect(page2.records).toHaveLength(1);
      expect(page2.records[0]).toMatchObject({
        externalId: '9C05D6AC0FF7',
        displayName: 'Jaffe Chiropractic',
      });
      expect(page2.records[0]!.fields).toMatchObject({
        isConsole: true,
        isManaged: true,
        hostName: 'Jaffe Chiropractic',
      });
      expect(page2.hasMore).toBe(false);
      expect(page2.cursor).toBeNull();

      expect(fx.calls).toHaveLength(2);
      expect(fx.calls[0]!.url).toContain(`hostIds%5B%5D=${encodeURIComponent(HOST_A)}`);
      expect(fx.calls[1]!.url).toContain('nextToken=page-2');
    } finally {
      fx.restore();
    }
  });

  it('applies optional productLine and managed filters', async () => {
    const fx = installFetchScript([
      {
        kind: 'json',
        body: {
          data: [
            {
              hostId: HOST_A,
              hostName: 'Jaffe Chiropractic',
              devices: [
                {
                  id: 'switch-1',
                  mac: 'switch-1',
                  name: 'Switch 1',
                  productLine: 'network',
                  isManaged: true,
                },
                {
                  id: 'cam-1',
                  mac: 'cam-1',
                  name: 'Cam',
                  productLine: 'protect',
                  isManaged: true,
                },
                {
                  id: 'switch-2',
                  mac: 'switch-2',
                  name: 'Unmanaged switch',
                  productLine: 'network',
                  isManaged: false,
                },
              ],
            },
          ],
          nextToken: null,
        },
      },
    ]);
    try {
      const page = await new UniFiSiteManagerDriver().fetchRecords(
        {
          ...makeFetchCtx(),
          filter: { productLines: ['network'], managedOnly: true },
        } as FetchRecordsContext,
        null,
      );
      expect(page.records.map((r) => r.externalId)).toEqual(['switch-1']);
    } finally {
      fx.restore();
    }
  });

  it('rejects malformed filter blobs before issuing HTTP calls', async () => {
    const fx = installFetchScript([]);
    try {
      await expect(
        new UniFiSiteManagerDriver().fetchRecords(
          {
            ...makeFetchCtx(),
            filter: { productLines: 'network' },
          } as unknown as FetchRecordsContext,
          null,
        ),
      ).rejects.toThrow(/expected array/i);
      expect(fx.calls).toHaveLength(0);
    } finally {
      fx.restore();
    }
  });

  it('throws DriverRateLimitError when the retry budget is exhausted', async () => {
    const fx = installFetchScript([
      {
        kind: 'text',
        status: 429,
        body: '',
        headers: { 'Retry-After': '0' },
      },
      {
        kind: 'text',
        status: 429,
        body: '',
        headers: { 'Retry-After': '0' },
      },
      {
        kind: 'text',
        status: 429,
        body: '',
        headers: { 'Retry-After': '0' },
      },
    ]);
    try {
      await expect(
        new UniFiSiteManagerDriver().fetchRecords(makeFetchCtx(), null),
      ).rejects.toBeInstanceOf(DriverRateLimitError);
    } finally {
      fx.restore();
    }
  });
});

describe('UniFiSiteManagerDriver.descriptor', () => {
  it('offers company name suggestions from the consoles it lists', () => {
    const caps = new UniFiSiteManagerDriver().descriptor.capabilities;
    expect(caps.listSourceOrgs).toBe(true);
    expect(caps.matchSuggestions).toBe(true);
  });

  it('declares devices, the four device-kind resources, and clients with sensible match-key hints', () => {
    const desc = new UniFiSiteManagerDriver().descriptor;
    expect(desc.resources.map((r) => r.key)).toEqual([
      'devices',
      'devices-switches',
      'devices-access-points',
      'devices-gateways',
      'devices-other',
      'clients',
    ]);
    expect(desc.resources.find((r) => r.key === 'devices')).toMatchObject({
      label: 'Devices',
      defaultMatchKeyHint: 'mac',
    });
    expect(desc.resources.find((r) => r.key === 'clients')).toMatchObject({
      label: 'Clients',
      defaultMatchKeyHint: 'name',
    });
  });
});

describe('UniFiSiteManagerDriver.listSourceFields (clients)', () => {
  it('returns the curated client catalogue without hitting the network', async () => {
    const fx = installFetchScript([]);
    try {
      const fields = await new UniFiSiteManagerDriver().listSourceFields({
        ...makeCtx(),
        externalOrgId: HOST_A,
        resourceKey: 'clients',
      });
      expect(fx.calls).toHaveLength(0);
      const keys = fields.map((f) => f.key).sort();
      expect(keys).toEqual(
        [
          'name',
          'type',
          'ipAddress',
          'connectedAt',
          'accessType',
          'siteId',
          'siteName',
          'consoleId',
        ].sort(),
      );
      expect(fields.find((f) => f.key === 'ipAddress')).toMatchObject({
        hintType: 'IP_ADDRESS',
      });
      expect(fields.find((f) => f.key === 'connectedAt')).toMatchObject({
        hintType: 'DATETIME',
      });
    } finally {
      fx.restore();
    }
  });
});

describe('UniFiSiteManagerDriver.fetchRecords (clients)', () => {
  const SITE_A = 'site-aaa-0000';
  const SITE_B = 'site-bbb-1111';

  it('walks every site, paginates each via offset/limit, and stamps console + site context', async () => {
    const driver = new UniFiSiteManagerDriver();
    // 3 calls: list sites, then site A page 0 (2 clients = exact page), site A page 1 (empty),
    // then site B page 0 (1 client = partial = exhausted).
    const fx = installFetchScript([
      // list sites
      {
        kind: 'json',
        body: {
          offset: 0,
          limit: 0,
          count: 2,
          totalCount: 2,
          data: [
            { id: SITE_A, name: 'Site A' },
            { id: SITE_B, name: 'Site B' },
          ],
        },
      },
      // Site A page 0 (full page = 2 == UNIFI_CLIENT_PAGE_SIZE? No,
      // we set totalCount so the driver knows exhaustion.)
      {
        kind: 'json',
        body: {
          offset: 0,
          limit: 200,
          count: 2,
          totalCount: 2,
          data: [
            {
              id: 'c1-uuid',
              type: 'WIRED',
              name: 'desk-1',
              connectedAt: '2026-04-26T04:10:17Z',
              ipAddress: '192.168.0.10',
              access: { type: 'NETWORK' },
            },
            {
              id: 'c2-uuid',
              type: 'WIRELESS',
              name: 'phone-1',
              connectedAt: '2026-04-26T04:11:00Z',
              ipAddress: '192.168.0.11',
              access: null,
            },
          ],
        },
      },
      // Site B page 0 (1 client, totalCount=1 = exhausted).
      {
        kind: 'json',
        body: {
          offset: 0,
          limit: 200,
          count: 1,
          totalCount: 1,
          data: [
            {
              id: 'c3-uuid',
              type: 'WIRED',
              name: 'printer',
              connectedAt: '2026-04-26T05:00:00Z',
              ipAddress: '192.168.1.5',
              access: { type: 'GUEST' },
            },
          ],
        },
      },
    ]);
    try {
      const page1 = await driver.fetchRecords(
        makeFetchCtx(HOST_A, 'clients'),
        null,
      );
      expect(page1.records).toHaveLength(2);
      expect(page1.records.map((r) => r.externalId)).toEqual([
        'c1-uuid',
        'c2-uuid',
      ]);
      expect(page1.records[0]).toMatchObject({
        externalId: 'c1-uuid',
        displayName: 'desk-1',
        updatedAt: '2026-04-26T04:10:17.000Z',
      });
      expect(page1.records[0]!.fields).toMatchObject({
        type: 'WIRED',
        name: 'desk-1',
        ipAddress: '192.168.0.10',
        accessType: 'NETWORK',
        consoleId: HOST_A,
        siteId: SITE_A,
        siteName: 'Site A',
      });
      // `access` (object) must NOT leak through as a primitive.
      expect(page1.records[0]!.fields).not.toHaveProperty('access');
      // null `access` on c2 unwraps to no `accessType` rather than null.
      expect(page1.records[1]!.fields).not.toHaveProperty('accessType');
      expect(page1.hasMore).toBe(true);

      const page2 = await driver.fetchRecords(
        makeFetchCtx(HOST_A, 'clients'),
        page1.cursor,
      );
      expect(page2.records).toHaveLength(1);
      expect(page2.records[0]).toMatchObject({
        externalId: 'c3-uuid',
        displayName: 'printer',
      });
      expect(page2.records[0]!.fields).toMatchObject({
        consoleId: HOST_A,
        siteId: SITE_B,
        siteName: 'Site B',
        accessType: 'GUEST',
      });
      expect(page2.hasMore).toBe(false);
      expect(page2.cursor).toBeNull();

      // Verify URLs: list sites → site A clients → site B clients.
      expect(fx.calls).toHaveLength(3);
      expect(fx.calls[0]!.url).toContain(
        `/v1/connector/consoles/${encodeURIComponent(HOST_A)}/proxy/network/integration/v1/sites`,
      );
      expect(fx.calls[0]!.url).not.toContain('/clients');
      expect(fx.calls[1]!.url).toContain(
        `/sites/${encodeURIComponent(SITE_A)}/clients`,
      );
      expect(fx.calls[1]!.url).toContain('offset=0');
      expect(fx.calls[1]!.url).toContain('limit=200');
      expect(fx.calls[2]!.url).toContain(
        `/sites/${encodeURIComponent(SITE_B)}/clients`,
      );
    } finally {
      fx.restore();
    }
  });

  it('returns hasMore=false immediately when the console has no sites', async () => {
    const fx = installFetchScript([
      {
        kind: 'json',
        body: { offset: 0, limit: 0, count: 0, totalCount: 0, data: [] },
      },
    ]);
    try {
      const page = await new UniFiSiteManagerDriver().fetchRecords(
        makeFetchCtx(HOST_A, 'clients'),
        null,
      );
      expect(page).toEqual({ records: [], hasMore: false, cursor: null });
      expect(fx.calls).toHaveLength(1);
    } finally {
      fx.restore();
    }
  });

  it('maps 401/403 from the proxy URL to DriverAuthError', async () => {
    const fx = installFetchScript([
      { kind: 'text', status: 401, body: 'unauthorized' },
    ]);
    try {
      await expect(
        new UniFiSiteManagerDriver().fetchRecords(
          makeFetchCtx(HOST_A, 'clients'),
          null,
        ),
      ).rejects.toBeInstanceOf(DriverAuthError);
    } finally {
      fx.restore();
    }
  });

  it('skips clients without a stable id but keeps the rest', async () => {
    const fx = installFetchScript([
      {
        kind: 'json',
        body: {
          data: [{ id: 'site-only', name: 'Site' }],
          offset: 0,
          limit: 0,
          count: 1,
          totalCount: 1,
        },
      },
      {
        kind: 'json',
        body: {
          offset: 0,
          limit: 200,
          count: 2,
          totalCount: 2,
          data: [
            { name: 'no-id-client', type: 'WIRED' },
            { id: 'good-uuid', name: 'good', type: 'WIRELESS' },
          ],
        },
      },
    ]);
    try {
      const page = await new UniFiSiteManagerDriver().fetchRecords(
        makeFetchCtx(HOST_A, 'clients'),
        null,
      );
      expect(page.records.map((r) => r.externalId)).toEqual(['good-uuid']);
      expect(page.hasMore).toBe(false);
    } finally {
      fx.restore();
    }
  });
});

describe('UniFiSiteManagerDriver.fetchRecords (clients) site paging', () => {
  // listSites runs inside the clients walk. Each test scripts the site
  // pages, then one client page for the first site with a single record,
  // so fetchRecords returns after one client call. The cursor carries the
  // full site list, which is what these tests inspect.
  const ONE_CLIENT_PAGE: ScriptedResponse = {
    kind: 'json',
    body: {
      offset: 0,
      limit: 200,
      count: 1,
      totalCount: 1,
      data: [{ id: 'client-first', name: 'first', type: 'WIRED' }],
    },
  };

  function sitePage(
    from: number,
    count: number,
    totalCount?: number,
  ): ScriptedResponse {
    const body: Record<string, unknown> = {
      offset: from,
      limit: 200,
      count,
      data: Array.from({ length: count }, (_, i) => ({
        id: `site-${from + i}`,
        name: `Site ${from + i}`,
      })),
    };
    if (totalCount !== undefined) body.totalCount = totalCount;
    return { kind: 'json', body };
  }

  function siteCalls(calls: RecordedCall[]): RecordedCall[] {
    return calls.filter((c) => !c.url.includes('/clients'));
  }

  function walkedSiteIds(cursor: string | null): string[] {
    expect(cursor).not.toBeNull();
    const state = JSON.parse(
      Buffer.from(cursor!, 'base64').toString('utf8'),
    ) as { siteIds: string[] };
    return state.siteIds;
  }

  it('pages the sites list with offset and limit until totalCount is reached', async () => {
    const fx = installFetchScript([
      sitePage(0, 200, 250),
      sitePage(200, 50, 250),
      ONE_CLIENT_PAGE,
    ]);
    try {
      const page = await new UniFiSiteManagerDriver().fetchRecords(
        makeFetchCtx(HOST_A, 'clients'),
        null,
      );
      const sites = siteCalls(fx.calls);
      expect(sites).toHaveLength(2);
      expect(new URL(sites[0]!.url).search).toBe('?offset=0&limit=200');
      expect(new URL(sites[1]!.url).search).toBe('?offset=200&limit=200');
      const ids = walkedSiteIds(page.cursor);
      expect(ids).toHaveLength(250);
      expect(ids[0]).toBe('site-0');
      expect(ids[249]).toBe('site-249');
    } finally {
      fx.restore();
    }
  });

  it('makes one sites request when a short page reaches totalCount', async () => {
    const fx = installFetchScript([sitePage(0, 3, 3), ONE_CLIENT_PAGE]);
    try {
      const page = await new UniFiSiteManagerDriver().fetchRecords(
        makeFetchCtx(HOST_A, 'clients'),
        null,
      );
      expect(siteCalls(fx.calls)).toHaveLength(1);
      expect(new URL(siteCalls(fx.calls)[0]!.url).search).toBe(
        '?offset=0&limit=200',
      );
      expect(walkedSiteIds(page.cursor)).toEqual([
        'site-0',
        'site-1',
        'site-2',
      ]);
    } finally {
      fx.restore();
    }
  });

  it('stops after the empty page when totalCount is absent', async () => {
    const fx = installFetchScript([
      sitePage(0, 200),
      sitePage(200, 0),
      ONE_CLIENT_PAGE,
    ]);
    try {
      const page = await new UniFiSiteManagerDriver().fetchRecords(
        makeFetchCtx(HOST_A, 'clients'),
        null,
      );
      const sites = siteCalls(fx.calls);
      expect(sites).toHaveLength(2);
      expect(new URL(sites[1]!.url).search).toBe('?offset=200&limit=200');
      expect(walkedSiteIds(page.cursor)).toHaveLength(200);
    } finally {
      fx.restore();
    }
  });

  it('stops at the page cap when the proxy keeps returning full pages', async () => {
    const fullPage = sitePage(0, 200, 1_000_000);
    const fx = installFetchScript([
      ...Array.from({ length: 50 }, () => fullPage),
      ONE_CLIENT_PAGE,
    ]);
    try {
      await new UniFiSiteManagerDriver().fetchRecords(
        makeFetchCtx(HOST_A, 'clients'),
        null,
      );
      const sites = siteCalls(fx.calls);
      expect(sites).toHaveLength(50);
      expect(new URL(sites[49]!.url).search).toBe(
        '?offset=9800&limit=200',
      );
    } finally {
      fx.restore();
    }
  }, 30_000);
});

describe('UniFiSiteManagerDriver descriptor', () => {
  it('validates against the shared schema with a setup guide', () => {
    const parsed = driverDescriptorSchema.parse(
      new UniFiSiteManagerDriver().descriptor,
    );
    expect(parsed.setupGuide?.map((s) => s.id)).toEqual([
      'api-key',
      'credentials',
      'hosts',
      'fields',
      'sync',
    ]);
    expect(setupGuideSchema.safeParse(UNIFI_SETUP_GUIDE).success).toBe(true);
    for (const step of UNIFI_SETUP_GUIDE) {
      for (const link of step.links ?? []) {
        expect(link.href).toMatch(/^https:\/\//);
      }
    }
    // The secret and the resources stay as they were.
    expect(parsed.secretFields.map((f) => [f.key, f.kind])).toEqual([
      ['apiKey', 'password'],
    ]);
    expect(parsed.resources.map((r) => r.key)).toEqual([
      'devices',
      'devices-switches',
      'devices-access-points',
      'devices-gateways',
      'devices-other',
      'clients',
    ]);
  });
});

describe('UniFiSiteManagerDriver Check setup', () => {
  /** Provider error text that must never reach a Check setup message. */
  const PROVIDER_TEXT = 'PROVIDER-ERROR-TEXT-do-not-echo';
  const HOSTS: ScriptedResponse = {
    kind: 'json',
    body: {
      data: [{ hostId: HOST_A, hostName: 'Main office', devices: [] }],
      httpStatusCode: 200,
      traceId: 't-1',
      nextToken: 'next',
    },
  };
  const fail = (
    status: number,
    headers?: Record<string, string>,
  ): ScriptedResponse => ({
    kind: 'json',
    status,
    body: { code: 'X', httpStatusCode: status, message: PROVIDER_TEXT, traceId: 't-1' },
    headers,
  });

  async function check(
    script: ScriptedResponse[],
    ctx: IntegrationContext = makeCtx(),
  ): Promise<{ result: IntegrationSetupCheck; calls: RecordedCall[] }> {
    const fx = installFetchScript(script);
    try {
      const result = await new UniFiSiteManagerDriver().diagnose({
        mode: 'connection',
        ctx,
      });
      expect(integrationSetupCheckSchema.parse(result)).toEqual(result);
      expect(JSON.stringify(result)).not.toContain(PROVIDER_TEXT);
      expect(JSON.stringify(result)).not.toContain('unifi-key');
      return { result, calls: fx.calls };
    } finally {
      fx.restore();
    }
  }

  it('passes every step it can verify with one read-only GET', async () => {
    const { result, calls } = await check([HOSTS]);
    // Visible consoles do not prove a mapping, so the hosts step stays unverified.
    expect(result).toEqual({
      ok: true,
      passedStepIds: ['api-key', 'credentials'],
      failures: [],
      notes: [{ stepId: 'hosts', message: HOSTS_UNVERIFIED_NOTE }],
    });
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ['GET', 'https://api.ui.com/v1/devices?pageSize=1'],
    ]);
    expect(calls[0]!.headers).toMatchObject({ 'X-API-Key': 'unifi-key' });
  });

  it('points zero consoles at the account in step 1', async () => {
    const { result } = await check([
      { kind: 'json', body: { data: [], httpStatusCode: 200, nextToken: null } },
    ]);
    expect(result).toEqual({
      ok: false,
      passedStepIds: ['credentials'],
      failures: [
        { stepId: 'api-key', message: expect.stringMatching(/no consoles/) },
      ],
    });
  });

  it('points HTTP 401 at a bad or revoked key', async () => {
    const { result } = await check([fail(401)]);
    expect(result.failures).toEqual([
      { stepId: 'api-key', message: expect.stringMatching(/does not accept this API key/) },
    ]);
  });

  it('points HTTP 403 at the account permission', async () => {
    const { result } = await check([fail(403)]);
    expect(result.failures).toEqual([
      { stepId: 'api-key', message: expect.stringMatching(/no permission/) },
    ]);
  });

  it('asks to retry on a rate limit', async () => {
    const limited = fail(429, { 'Retry-After': '0' });
    const { result, calls } = await check([limited, limited, limited]);
    expect(calls).toHaveLength(3);
    expect(result).toEqual({
      ok: false,
      passedStepIds: [],
      failures: [{ stepId: null, message: expect.stringMatching(/rate limiting/) }],
    });
  });

  it('asks to retry on a server error', async () => {
    const { result } = await check([fail(502), fail(502), fail(502)]);
    expect(result.failures).toEqual([
      { stepId: null, message: expect.stringMatching(/did not answer as expected/) },
    ]);
  });

  it.each([
    ['HTTP 404', [fail(404)]],
    ['a non-JSON body', [{ kind: 'text', status: 200, body: '<html>' } as ScriptedResponse]],
  ])('points %s at the API Base URL', async (_label, script) => {
    const { result } = await check(script);
    expect(result.failures).toEqual([
      { stepId: 'credentials', message: expect.stringMatching(/does not point to the UniFi Site Manager API/) },
    ]);
  });

  it('reports an unreachable host without the network error text', async () => {
    const fx = installFetchScript([]);
    setDefaultFetchForTests((async () => {
      throw new Error(`connect ECONNREFUSED ${PROVIDER_TEXT}`);
    }) as typeof fetch);
    try {
      const result = await new UniFiSiteManagerDriver().diagnose({
        mode: 'connection',
        ctx: makeCtx(),
      });
      expect(result.failures).toEqual([
        { stepId: null, message: expect.stringMatching(/could not reach UniFi Site Manager/) },
      ]);
      expect(JSON.stringify(result)).not.toContain(PROVIDER_TEXT);
    } finally {
      fx.restore();
    }
  });

  it('points a blocked base URL at step 2', async () => {
    const fx = installFetchScript([]);
    setDefaultResolveForTests(async () => ['10.0.0.5']);
    try {
      const result = await new UniFiSiteManagerDriver().diagnose({
        mode: 'connection',
        ctx: { ...makeCtx(), config: { baseUrl: 'https://unifi.internal.example' } },
      });
      expect(result.failures).toEqual([
        { stepId: 'credentials', message: expect.stringMatching(/cannot connect to the saved API Base URL/) },
      ]);
      expect(fx.calls).toEqual([]);
    } finally {
      fx.restore();
    }
  });

  it('checks the saved key and base URL before any request', async () => {
    const noKey = await check([], { ...makeCtx(), secret: {} });
    expect(noKey.result.failures).toEqual([
      { stepId: 'credentials', message: expect.stringMatching(/No API key is saved/) },
    ]);
    expect(noKey.calls).toEqual([]);

    const badUrl = await check([], { ...makeCtx(), config: { baseUrl: 'not a url' } });
    expect(badUrl.result.failures).toEqual([
      { stepId: 'credentials', message: expect.stringMatching(/not a valid URL/) },
    ]);
    expect(badUrl.calls).toEqual([]);
  });

  it('has no OAuth app to check', async () => {
    const result = await new UniFiSiteManagerDriver().diagnose({
      mode: 'client',
    } as Parameters<UniFiSiteManagerDriver['diagnose']>[0]);
    expect(result).toEqual({
      ok: false,
      passedStepIds: [],
      failures: [{ stepId: null, message: 'UniFi has no OAuth app to check.' }],
    });
  });
});

describe('classifyUnifiDeviceKind: gateway feature and detail features', () => {
  it('a gateway feature in the list (string array) is a gateway, checked before the AP and switch features', () => {
    expect(classifyUnifiDeviceKind({ model: 'Whatever', features: ['gateway', 'accessPoint', 'switching'] })).toBe('gateway');
    expect(classifyUnifiDeviceKind({ model: 'Whatever', features: ['gateway'] })).toBe('gateway');
  });

  it('keeps the gateway-name check ahead of the features', () => {
    expect(classifyUnifiDeviceKind({ model: 'UXG-Pro', features: ['accessPoint'] })).toBe('gateway');
  });

  it('reads the detail features object by its keys (switching, accessPoint, gateway)', () => {
    expect(classifyUnifiDeviceKind({ model: 'Whatever', features: { switching: {} } })).toBe('switch');
    expect(classifyUnifiDeviceKind({ model: 'Whatever', features: { accessPoint: {} } })).toBe('accessPoint');
    expect(classifyUnifiDeviceKind({ model: 'Whatever', features: { gateway: {} } })).toBe('gateway');
    expect(classifyUnifiDeviceKind({ model: 'Whatever', features: { accessPoint: {}, switching: {} } })).toBe('accessPoint');
  });

  it('a features value that is neither an array nor an object is ignored, and falls back to the model', () => {
    expect(classifyUnifiDeviceKind({ model: 'USW-Lite', features: 'switching' })).toBe('switch');
    expect(classifyUnifiDeviceKind({ model: 'Whatever', features: null })).toBe('other');
  });
});

describe('classifyUnifiDeviceKind', () => {
  it('reads the features array first: accessPoint, then switching', () => {
    expect(classifyUnifiDeviceKind({ model: 'Whatever', features: ['accessPoint'] })).toBe('accessPoint');
    expect(classifyUnifiDeviceKind({ model: 'Whatever', features: ['switching'] })).toBe('switch');
  });

  it('keeps a gateway-switch hybrid a gateway when its model or shortname says so', () => {
    expect(classifyUnifiDeviceKind({ model: 'UDM-Pro', features: ['switching'] })).toBe('gateway');
    expect(classifyUnifiDeviceKind({ shortname: 'UDMPRO', features: ['switching'] })).toBe('gateway');
  });

  it('keeps a gateway a gateway even though it has a built-in AP feature', () => {
    // UDR / UDM-Pro report features including accessPoint (and often switching).
    expect(classifyUnifiDeviceKind({ model: 'UDR', features: ['switching', 'accessPoint'] })).toBe('gateway');
    expect(classifyUnifiDeviceKind({ model: 'UDM-Pro', features: ['switching', 'accessPoint'] })).toBe('gateway');
    expect(classifyUnifiDeviceKind({ shortname: 'UDMPRO', features: ['accessPoint'] })).toBe('gateway');
  });

  it.each([
    ['UDMPRO', 'gateway'],
    ['UDM SE', 'gateway'],
    ['UDR', 'gateway'],
    ['UXG Pro', 'gateway'],
    ['UCG Ultra', 'gateway'],
    ['USG', 'gateway'],
    ['UDW', 'gateway'],
    ['UX7', 'gateway'],
    ['USW-24', 'switch'],
    ['USW 24', 'switch'],
    ['USL24B', 'switch'],
    ['US-8-60W', 'switch'],
    ['USMINI', 'switch'],
    ['USW Flex Mini', 'switch'],
    ['Switch Lite', 'switch'],
    ['U6 Lite', 'accessPoint'],
    ['U7PRO', 'accessPoint'],
    ['U7 Pro', 'accessPoint'],
    ['UAP-AC-LR', 'accessPoint'],
    ['UAP', 'accessPoint'],
    ['E7', 'accessPoint'],
    ['UK-ULTRA', 'accessPoint'],
    ['Wireless AP', 'accessPoint'],
    ['U9000', 'other'],
    ['something else', 'other'],
    ['', 'other'],
  ])('model %j is %s', (model, expected) => {
    expect(classifyUnifiDeviceKind({ model })).toBe(expected);
  });

  it('is case-insensitive', () => {
    expect(classifyUnifiDeviceKind({ model: 'usw 24' })).toBe('switch');
  });

  it('uses shortname when the model is missing, and never the operator-chosen device name', () => {
    expect(classifyUnifiDeviceKind({ shortname: 'U7PRO' })).toBe('accessPoint');
    expect(classifyUnifiDeviceKind({ name: 'USW-24-G2' })).toBe('other');
  });

  it('returns other for unknown input and never throws', () => {
    for (const input of [null, undefined, 'USW-24', 42, [], {}, { model: 42 }, { model: null, features: 'switching' }, { features: [1, null] }]) {
      expect(() => classifyUnifiDeviceKind(input)).not.toThrow();
    }
    expect(classifyUnifiDeviceKind(null)).toBe('other');
    expect(classifyUnifiDeviceKind({ model: 42, features: 'switching' })).toBe('other');
  });
});

describe('UniFiSiteManagerDriver: device kind resources', () => {
  const SITE = `${HOST_A}|SM-1`;
  const smSites = {
    kind: 'json' as const,
    body: { data: [{ siteId: 'SM-1', hostId: HOST_A, meta: { name: 'abc123', desc: 'Customer One' } }], nextToken: null },
  };
  const networkSites = {
    kind: 'json' as const,
    body: { offset: 0, limit: 200, count: 1, totalCount: 1, data: [{ id: 'NET-1', name: 'Customer One', internalReference: 'abc123' }] },
  };

  const consoleDevice = (id: string, model: string, shortname?: string) => ({
    id,
    mac: id,
    name: `Name ${id}`,
    model,
    ...(shortname ? { shortname } : {}),
    productLine: 'network',
    isManaged: true,
  });
  const siteDevice = (id: string, model: string, features: string[]) => ({
    id,
    name: `Name ${id}`,
    model,
    macAddress: id,
    features,
  });
  const siteBody = (devices: unknown[], offset = 0, totalCount = devices.length) => ({
    kind: 'json' as const,
    body: { offset, limit: 200, count: devices.length, totalCount, data: devices },
  });

  it('keeps the existing devices resource on the console path, with every kind and a deviceKind on each record', async () => {
    const fx = installFetchScript([
      {
        kind: 'json',
        body: {
          data: [
            {
              hostId: HOST_A,
              hostName: 'Jaffe',
              devices: [
                consoleDevice('sw-1', 'USW 24', 'USL24B'),
                consoleDevice('ap-1', 'U6 Lite'),
                consoleDevice('gw-1', 'UDM-Pro'),
                consoleDevice('oth-1', 'Mystery'),
              ],
            },
          ],
          nextToken: null,
        },
      },
    ]);
    try {
      const page = await new UniFiSiteManagerDriver().fetchRecords(makeFetchCtx(HOST_A, 'devices'), null);
      expect(page.records.map((r) => r.externalId)).toEqual(['sw-1', 'ap-1', 'gw-1', 'oth-1']);
      expect(page.records.map((r) => r.fields.deviceKind)).toEqual(['switch', 'accessPoint', 'gateway', 'other']);
      expect(page.records[0]!.fields).toMatchObject({ model: 'USW 24', hostId: HOST_A });
    } finally {
      fx.restore();
    }
  });

  it('keeps only the matching kind on the console path, across pages, so the cursor still pages', async () => {
    const fx = installFetchScript([
      {
        kind: 'json',
        body: {
          data: [{ hostId: HOST_A, hostName: 'Jaffe', devices: [consoleDevice('sw-1', 'USW-24'), consoleDevice('ap-1', 'U7 Pro')] }],
          nextToken: 'page-2',
        },
      },
      {
        kind: 'json',
        body: {
          data: [{ hostId: HOST_A, hostName: 'Jaffe', devices: [consoleDevice('gw-1', 'UXG Pro'), consoleDevice('sw-2', 'USL8LP')] }],
          nextToken: null,
        },
      },
    ]);
    try {
      const driver = new UniFiSiteManagerDriver();
      const first = await driver.fetchRecords(makeFetchCtx(HOST_A, 'devices-switches'), null);
      expect(first.records.map((r) => r.externalId)).toEqual(['sw-1']);
      expect(first.hasMore).toBe(true);
      expect(first.cursor).toBe('page-2');
      const second = await driver.fetchRecords(makeFetchCtx(HOST_A, 'devices-switches'), first.cursor);
      expect(second.records.map((r) => r.externalId)).toEqual(['sw-2']);
      expect(second.hasMore).toBe(false);
      expect(fx.calls[1]!.url).toContain('nextToken=page-2');
    } finally {
      fx.restore();
    }
  });

  it.each([
    ['devices-switches', ['sw-1']],
    ['devices-access-points', ['ap-1']],
    ['devices-gateways', ['gw-1']],
    ['devices-other', ['oth-1']],
  ])('%s keeps only its kind on the site path', async (resourceKey, expected) => {
    const fx = installFetchScript([
      smSites,
      networkSites,
      siteBody([
        siteDevice('sw-1', 'USW-24', ['switching']),
        siteDevice('ap-1', 'U7 Pro', ['accessPoint']),
        siteDevice('gw-1', 'UDM-Pro', ['switching']),
        siteDevice('oth-1', 'Mystery', []),
      ]),
    ]);
    try {
      const page = await new UniFiSiteManagerDriver().fetchRecords(makeFetchCtx(SITE, resourceKey), null);
      expect(page.records.map((r) => r.externalId)).toEqual(expected);
      expect(page.hasMore).toBe(false);
    } finally {
      fx.restore();
    }
  });

  it('site path: a kind resource pages by the raw device offset, so filtered-out devices do not break the cursor', async () => {
    const full = Array.from({ length: 200 }, (_, i) => siteDevice(`ap-${i}`, i % 2 === 0 ? 'U6 Lite' : 'USW-24', []));
    const fx = installFetchScript([
      smSites,
      networkSites,
      siteBody(full, 0, 230),
    ]);
    try {
      const page = await new UniFiSiteManagerDriver().fetchRecords(makeFetchCtx(SITE, 'devices-access-points'), null);
      expect(page.records).toHaveLength(100);
      expect(page.hasMore).toBe(true);
      expect(page.cursor).not.toBeNull();
      // Three list calls; the rest are the detail reads of the 100 kept devices.
      expect(fx.calls.filter((c) => !DEVICE_READ_RE.test(c.url))).toHaveLength(3);
    } finally {
      fx.restore();
    }
  });

  it('the site path stamps deviceKind on every record of the devices resource', async () => {
    const fx = installFetchScript([
      smSites,
      networkSites,
      siteBody([siteDevice('sw-1', 'USW-24', ['switching']), siteDevice('ap-1', 'U7 Pro', ['accessPoint'])]),
    ]);
    try {
      const page = await new UniFiSiteManagerDriver().fetchRecords(makeFetchCtx(SITE, 'devices'), null);
      expect(page.records.map((r) => r.fields.deviceKind)).toEqual(['switch', 'accessPoint']);
    } finally {
      fx.restore();
    }
  });

  it.each(['devices', 'devices-gateways'])('%s offers an always-present deviceKind source field from the probe', async (resourceKey) => {
    const fx = installFetchScript([
      {
        kind: 'json',
        body: { data: [{ hostId: HOST_A, hostName: 'Jaffe', devices: [consoleDevice('sw-1', 'USW-24')] }], nextToken: null },
      },
    ]);
    try {
      const fields = await new UniFiSiteManagerDriver().listSourceFields({
        ...makeCtx(),
        externalOrgId: HOST_A,
        resourceKey,
      });
      expect(fields.find((f) => f.key === 'deviceKind')).toMatchObject({
        label: 'Device kind',
        hintType: 'TEXT',
        alwaysPresent: true,
      });
    } finally {
      fx.restore();
    }
  });

  it('a site mapping offers deviceKind for a kind resource without calling the API', async () => {
    const fx = installFetchScript([]);
    try {
      const fields = await new UniFiSiteManagerDriver().listSourceFields({
        ...makeCtx(),
        externalOrgId: SITE,
        resourceKey: 'devices-switches',
      });
      expect(fields.find((f) => f.key === 'deviceKind')).toMatchObject({ alwaysPresent: true });
      expect(fx.calls).toHaveLength(0);
    } finally {
      fx.restore();
    }
  });

  it('declares the four kind resources next to devices, each with the mac match-key hint', () => {
    const desc = new UniFiSiteManagerDriver().descriptor;
    const kinds = ['devices-switches', 'devices-access-points', 'devices-gateways', 'devices-other'];
    expect(desc.resources.filter((r) => kinds.includes(r.key)).map((r) => [r.key, r.label])).toEqual([
      ['devices-switches', 'Switches'],
      ['devices-access-points', 'Access points'],
      ['devices-gateways', 'Gateways'],
      ['devices-other', 'Other devices'],
    ]);
    for (const key of kinds) {
      const resource = desc.resources.find((r) => r.key === key);
      expect(resource).toMatchObject({ targetKind: 'asset', defaultMatchKeyHint: 'mac' });
      expect(resource!.description).toMatch(/only/i);
    }
  });

  it('the fields step explains the kind resources and says to map Devices or a kind resource, not both', () => {
    const step = UNIFI_SETUP_GUIDE.find((s) => s.id === 'fields');
    expect(step).toBeDefined();
    for (const label of ['Switches', 'Access points', 'Gateways', 'Other devices']) {
      expect(step!.body).toContain(label);
    }
    expect(step!.body).toMatch(/twice/);
    expect(step!.body).toMatch(/one or the other/);
  });
});

describe('UniFi new-integration defaults (Clients opt-in)', () => {
  it('seeds Clients, legacy Devices and Other devices off; switches, access points and gateways on', () => {
    // integrations.service seeds each resource with `defaultEnabled ?? true`.
    const seeded = Object.fromEntries(
      new UniFiSiteManagerDriver().descriptor.resources.map((r) => [r.key, r.defaultEnabled ?? true]),
    );
    expect(seeded).toEqual({
      devices: false,
      'devices-switches': true,
      'devices-access-points': true,
      'devices-gateways': true,
      'devices-other': false,
      clients: false,
    });
  });
});

describe('matchesClientFilter', () => {
  // Fields as toClientRecord builds them: `type` and `name` from the list,
  // `accessType` unwrapped from `access.type`.
  const wiredNetwork = { type: 'WIRED', name: 'desk-1', accessType: 'NETWORK' };
  const wirelessGuest = { type: 'WIRELESS', name: 'guest-phone', accessType: 'GUEST' };
  const vpnClient = { type: 'VPN', name: 'road-warrior', accessType: 'NETWORK' };

  it('keeps every client when the filter is empty', () => {
    expect(matchesClientFilter(vpnClient, {})).toBe(true);
    expect(matchesClientFilter({}, {})).toBe(true);
  });

  it('filters by connection type, comparing case-insensitively', () => {
    expect(matchesClientFilter(wiredNetwork, { clientConnectionTypes: ['wired'] })).toBe(true);
    expect(matchesClientFilter(wirelessGuest, { clientConnectionTypes: ['wired'] })).toBe(false);
    expect(matchesClientFilter({ type: 'wireless' }, { clientConnectionTypes: ['wireless'] })).toBe(true);
  });

  it('drops a client whose type is neither wired nor wireless once a type is chosen', () => {
    expect(matchesClientFilter(vpnClient, { clientConnectionTypes: ['wired', 'wireless'] })).toBe(false);
    expect(matchesClientFilter({ name: 'no-type' }, { clientConnectionTypes: ['wired'] })).toBe(false);
  });

  it('skips guest-network clients case-insensitively and keeps clients with no access type', () => {
    expect(matchesClientFilter(wirelessGuest, { excludeGuestClients: true })).toBe(false);
    expect(matchesClientFilter({ accessType: 'guest' }, { excludeGuestClients: true })).toBe(false);
    expect(matchesClientFilter(wiredNetwork, { excludeGuestClients: true })).toBe(true);
    expect(matchesClientFilter({ name: 'no-access' }, { excludeGuestClients: true })).toBe(true);
    expect(matchesClientFilter(wirelessGuest, { excludeGuestClients: false })).toBe(true);
  });

  it('drops clients with a missing or blank name only when a name is required', () => {
    expect(matchesClientFilter({ type: 'WIRED' }, { requireClientName: true })).toBe(false);
    expect(matchesClientFilter({ name: '   ' }, { requireClientName: true })).toBe(false);
    expect(matchesClientFilter({ name: '' }, { requireClientName: true })).toBe(false);
    expect(matchesClientFilter({ name: 'desk-1' }, { requireClientName: true })).toBe(true);
    expect(matchesClientFilter({ type: 'WIRED' }, { requireClientName: false })).toBe(true);
  });

  it('applies every chosen filter together', () => {
    const filter = {
      clientConnectionTypes: ['wired' as const, 'wireless' as const],
      excludeGuestClients: true,
      requireClientName: true,
    };
    expect(matchesClientFilter(wiredNetwork, filter)).toBe(true);
    expect(matchesClientFilter(wirelessGuest, filter)).toBe(false);
    expect(matchesClientFilter(vpnClient, filter)).toBe(false);
    expect(matchesClientFilter({ type: 'WIRELESS', accessType: 'NETWORK' }, filter)).toBe(false);
  });
});

describe('UniFiSiteManagerDriver.fetchRecords (client filters)', () => {
  const SITE_A = 'site-aaa-0000';
  const clientsPage = [
    { id: 'wired-user', type: 'WIRED', name: 'desk-1', connectedAt: '2026-04-26T04:10:17Z', access: { type: 'NETWORK' } },
    { id: 'wireless-guest', type: 'WIRELESS', name: 'guest-phone', connectedAt: '2026-04-26T04:11:00Z', access: { type: 'GUEST' } },
    { id: 'wireless-unnamed', type: 'WIRELESS', name: '  ', connectedAt: '2026-04-26T04:12:00Z', access: { type: 'NETWORK' } },
    { id: 'vpn-client', type: 'VPN', name: 'road-warrior', connectedAt: '2026-04-26T04:13:00Z', access: { type: 'NETWORK' } },
  ];

  /** Runs one site's client read with the given mapping filter and returns the record ids kept. */
  async function keptClientIds(filter: Record<string, unknown>): Promise<string[]> {
    const fx = installFetchScript([
      { kind: 'json', body: { data: [{ id: SITE_A, name: 'Site A' }], totalCount: 1 } },
      { kind: 'json', body: { data: clientsPage, totalCount: clientsPage.length } },
    ]);
    try {
      const page = await new UniFiSiteManagerDriver().fetchRecords(
        { ...makeFetchCtx(HOST_A, 'clients'), filter } as FetchRecordsContext,
        null,
      );
      return page.records.map((r) => r.externalId);
    } finally {
      fx.restore();
    }
  }

  it('keeps every client when no client filter is set (today behaviour)', async () => {
    expect(await keptClientIds({})).toEqual(['wired-user', 'wireless-guest', 'wireless-unnamed', 'vpn-client']);
  });

  it('ignores device-only keys on the clients resource', async () => {
    expect(await keptClientIds({ productLines: ['network'], managedOnly: true })).toEqual([
      'wired-user', 'wireless-guest', 'wireless-unnamed', 'vpn-client',
    ]);
  });

  it('keeps only wired clients', async () => {
    expect(await keptClientIds({ clientConnectionTypes: ['wired'] })).toEqual(['wired-user']);
  });

  it('keeps only wireless clients', async () => {
    expect(await keptClientIds({ clientConnectionTypes: ['wireless'] })).toEqual(['wireless-guest', 'wireless-unnamed']);
  });

  it('skips guest-network clients', async () => {
    expect(await keptClientIds({ excludeGuestClients: true })).toEqual(['wired-user', 'wireless-unnamed', 'vpn-client']);
  });

  it('keeps only named clients', async () => {
    expect(await keptClientIds({ requireClientName: true })).toEqual(['wired-user', 'wireless-guest', 'vpn-client']);
  });

  it('applies the chosen filters together', async () => {
    expect(
      await keptClientIds({
        clientConnectionTypes: ['wired', 'wireless'],
        excludeGuestClients: true,
        requireClientName: true,
      }),
    ).toEqual(['wired-user']);
  });

  it('rejects an unknown connection type before issuing HTTP calls', async () => {
    const fx = installFetchScript([]);
    try {
      await expect(
        new UniFiSiteManagerDriver().fetchRecords(
          { ...makeFetchCtx(HOST_A, 'clients'), filter: { clientConnectionTypes: ['vpn'] } } as unknown as FetchRecordsContext,
          null,
        ),
      ).rejects.toThrow();
      expect(fx.calls).toHaveLength(0);
    } finally {
      fx.restore();
    }
  });
});

describe('UniFi setup guide (Clients optional)', () => {
  it('says Clients are off by default and optional, and names the filters that are not offered', () => {
    const body = UNIFI_SETUP_GUIDE.map((s) => s.body).join('\n');
    expect(body).toMatch(/Clients are off by default/);
    expect(body).toMatch(/optional/);
    expect(body).toMatch(/fixed-IP[^.]*not offered/i);
  });
});
