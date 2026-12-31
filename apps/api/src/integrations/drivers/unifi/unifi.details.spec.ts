import { Logger } from '@nestjs/common';
import type { IntegrationSection } from '@weavestream/shared';
import type { FetchRecordsContext, IntegrationContext } from '../integration-driver.js';
import {
  UNIFI_DETAIL_DEVICE_CAP,
  UniFiSiteManagerDriver,
  __resetUniFiPacingForTests,
  setUniFiSleepForTests,
} from './unifi.driver.js';
import { UniFiAuthError } from './unifi.diagnose.js';
import {
  setDefaultFetchForTests,
  setDefaultResolveForTests,
} from '../../../common/egress/safe-fetch.js';

/**
 * Device detail enrichment on the Network site path: which calls happen,
 * how they are paced and capped, and that one failing device never fails
 * the page. Routed by URL, because up to four device reads run at once.
 */

type Resp =
  | { kind: 'json'; status?: number; body: unknown; headers?: Record<string, string> }
  | { kind: 'text'; status: number; body: string }
  | { kind: 'throw'; message: string };

interface Call {
  url: string;
  method: string;
  headers?: Record<string, string>;
}

const HOST = '9C05D6AC0FF7000000000805D60E000000000872D0910000000066234FA1:2119181625';
const ENC_HOST = encodeURIComponent(HOST);
const PROXY_PATH = `/v1/connector/consoles/${ENC_HOST}/proxy/network/integration/v1`;
const DEVICES_PATH = `${PROXY_PATH}/sites/NET-1/devices`;
const SITE = `${HOST}|SM-1`;
const HTTP = { timeoutMs: 5_000, maxRetries: 2, backoffMs: 1 };
const RATE_LIMIT_429 = (seconds: string): Resp => ({
  kind: 'text',
  status: 429,
  body: JSON.stringify({ code: 'rate_limit', message: `rate limit exceeded, retry after ${seconds}s` }),
});

const smSites: Resp = {
  kind: 'json',
  body: {
    data: [{ siteId: 'SM-1', hostId: HOST, meta: { name: 'abc123', desc: 'Customer One' } }],
    nextToken: null,
  },
};
const networkSites: Resp = {
  kind: 'json',
  body: {
    offset: 0,
    limit: 200,
    count: 1,
    totalCount: 1,
    data: [{ id: 'NET-1', name: 'Customer One', internalReference: 'abc123' }],
  },
};

function device(n: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: `dev-${n}`,
    name: `Switch ${n}`,
    model: 'USW-24',
    macAddress: `aa:bb:cc:00:00:${String(n % 256).padStart(2, '0')}`,
    ipAddress: `10.0.${Math.floor(n / 256)}.${n % 256}`,
    state: 'ONLINE',
    firmwareVersion: '7.1.0',
    firmwareUpdatable: false,
    features: ['switching'],
    ...overrides,
  };
}

const detailOk = (id: string): Resp => ({
  kind: 'json',
  body: {
    id,
    state: 'ONLINE',
    features: { switching: {} },
    interfaces: { ports: [{ idx: 1, state: 'UP', connector: 'RJ45', maxSpeedMbps: 1000, speedMbps: 1000 }] },
  },
});

const statsOk: Resp = { kind: 'json', body: { uptimeSec: 3_600, interfaces: { radios: [] } } };

interface SiteRouteOptions {
  /** The list page at this offset. */
  pageAt: (offset: number) => Record<string, unknown>[];
  totalCount: number;
  detail?: (id: string) => Resp;
  statistics?: (id: string) => Resp;
}

/** Route a fetch call by URL: the Site Manager site list, the console's site list, the device pages, details and statistics. */
function siteRoutes(options: SiteRouteOptions): (url: URL) => Resp {
  return (url) => {
    const path = url.pathname;
    if (path === '/v1/sites') return smSites;
    if (path === `${PROXY_PATH}/sites`) return networkSites;
    if (path === DEVICES_PATH) {
      const offset = Number(url.searchParams.get('offset') ?? '0');
      const data = options.pageAt(offset);
      return {
        kind: 'json',
        body: { offset, limit: 200, count: data.length, totalCount: options.totalCount, data },
      };
    }
    if (path.startsWith(`${DEVICES_PATH}/`)) {
      const statsMatch = /^(.+)\/statistics\/latest$/.exec(path.slice(DEVICES_PATH.length + 1));
      if (statsMatch) return (options.statistics ?? (() => statsOk))(decodeURIComponent(statsMatch[1]!));
      return (options.detail ?? ((id: string) => detailOk(id)))(decodeURIComponent(path.slice(DEVICES_PATH.length + 1)));
    }
    return { kind: 'json', status: 404, body: { code: 'not_found' } };
  };
}

function installRoutes(route: (url: URL) => Resp) {
  const calls: Call[] = [];
  const shim = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? new URL(input) : input instanceof URL ? input : new URL((input as Request).url);
    calls.push({
      url: url.toString(),
      method: init?.method ?? 'GET',
      headers: init?.headers as Record<string, string> | undefined,
    });
    const r = route(url);
    if (r.kind === 'throw') throw new Error(r.message);
    if (r.kind === 'json') {
      return new Response(JSON.stringify(r.body), {
        status: r.status ?? 200,
        headers: { 'content-type': 'application/json', ...r.headers },
      });
    }
    return new Response(r.body, { status: r.status, headers: { 'content-type': 'text/plain' } });
  }) as typeof fetch;
  setDefaultFetchForTests(shim);
  setDefaultResolveForTests(async () => ['1.2.3.4']);
  return { calls, restore: () => { setDefaultFetchForTests(null); setDefaultResolveForTests(null); } };
}

const sleeps: number[] = [];
const recordSleep = async (ms: number) => {
  sleeps.push(ms);
};

function ctx(): IntegrationContext {
  return {
    config: { baseUrl: 'https://api.ui.com' },
    secret: { apiKey: 'unifi-key' },
    correlationId: 'test-corr',
    http: HTTP,
  } as IntegrationContext;
}

function fetchCtx(): FetchRecordsContext {
  return { ...ctx(), externalOrgId: SITE, resourceKey: 'devices', filter: {} } as FetchRecordsContext;
}

const isDetail = (c: Call) => new URL(c.url).pathname.startsWith(`${DEVICES_PATH}/`) && !c.url.includes('/statistics/');
const isStats = (c: Call) => c.url.includes('/statistics/latest');
const sectionOf = (r: { section?: unknown }): IntegrationSection => r.section as IntegrationSection;
const groupKeys = (section: IntegrationSection) => section.groups.map((g) => g.key);

beforeEach(() => {
  sleeps.length = 0;
  __resetUniFiPacingForTests();
  setUniFiSleepForTests(recordSleep);
});

afterEach(() => {
  setUniFiSleepForTests(null);
  __resetUniFiPacingForTests();
  jest.restoreAllMocks();
});

describe('UniFi site path: details are read for the devices it keeps', () => {
  it('reads detail and statistics for each kept device, with the same API key header as the list call', async () => {
    const fx = installRoutes(siteRoutes({ pageAt: () => [device(1), device(2)], totalCount: 2 }));
    try {
      const page = await new UniFiSiteManagerDriver().fetchRecords(fetchCtx(), null);
      expect(page.records.map((r) => r.externalId)).toEqual(['dev-1', 'dev-2']);
      for (const record of page.records) {
        expect(groupKeys(sectionOf(record))).toEqual(['device', 'site', 'health', 'ports']);
      }
      const details = fx.calls.filter(isDetail).map((c) => new URL(c.url).pathname).sort();
      expect(details).toEqual([
        `${DEVICES_PATH}/dev-1`,
        `${DEVICES_PATH}/dev-2`,
      ]);
      expect(fx.calls.filter(isStats)).toHaveLength(2);
      for (const call of fx.calls.filter((c) => isDetail(c) || isStats(c))) {
        expect(call.headers).toMatchObject({ 'X-API-Key': 'unifi-key' });
        expect(call.method).toBe('GET');
      }
    } finally {
      fx.restore();
    }
  });

  it('a console (Site Manager) record takes no detail call and keeps only Device and Site groups', async () => {
    {
      const consoleRoute = installRoutes((url) => {
        if (url.pathname === '/v1/devices') {
          return {
            kind: 'json',
            body: {
              data: [{ hostId: HOST, hostName: 'Main console', devices: [{ id: 'c-1', name: 'Core', model: 'USW-24', state: 'online', ip: '10.0.0.2', mac: 'aa:bb:cc:00:00:01', features: ['switching'] }] }],
              nextToken: null,
            },
          };
        }
        return { kind: 'json', status: 404, body: {} };
      });
      try {
        const page = await new UniFiSiteManagerDriver().fetchRecords(
          { ...ctx(), externalOrgId: HOST, resourceKey: 'devices', filter: {} } as FetchRecordsContext,
          null,
        );
        expect(page.records).toHaveLength(1);
        expect(groupKeys(sectionOf(page.records[0]!))).toEqual(['device', 'site']);
        expect(consoleRoute.calls.map((c) => new URL(c.url).pathname)).toEqual(['/v1/devices']);
      } finally {
        consoleRoute.restore();
      }
    }
  });

  it('a kind resource reads details only for the devices of its kind', async () => {
    const fx = installRoutes(
      siteRoutes({
        pageAt: () => [device(1), device(2, { features: ['accessPoint'] })],
        totalCount: 2,
      }),
    );
    try {
      const page = await new UniFiSiteManagerDriver().fetchRecords(
        { ...fetchCtx(), resourceKey: 'devices-switches' } as FetchRecordsContext,
        null,
      );
      expect(page.records.map((r) => r.externalId)).toEqual(['dev-1']);
      expect(fx.calls.filter(isDetail).map((c) => new URL(c.url).pathname)).toEqual([`${DEVICES_PATH}/dev-1`]);
    } finally {
      fx.restore();
    }
  });
});

describe('UniFi site path: the per-run cap', () => {
  // The cap is large, so these build hundreds of devices and run long; the default 5 s is too short.
  it('reads at most the cap per run and marks the rest not loaded, with Device and Site kept', async () => {
    expect(UNIFI_DETAIL_DEVICE_CAP).toBe(600);
    const total = UNIFI_DETAIL_DEVICE_CAP + 5;
    const fx = installRoutes(
      siteRoutes({ pageAt: () => Array.from({ length: total }, (_, i) => device(i + 1)), totalCount: total }),
    );
    try {
      const page = await new UniFiSiteManagerDriver().fetchRecords(fetchCtx(), null);
      expect(page.records).toHaveLength(total);
      expect(fx.calls.filter(isDetail)).toHaveLength(UNIFI_DETAIL_DEVICE_CAP);
      expect(fx.calls.filter(isStats)).toHaveLength(UNIFI_DETAIL_DEVICE_CAP);

      const beyond = sectionOf(page.records[UNIFI_DETAIL_DEVICE_CAP]!);
      expect(groupKeys(beyond)).toEqual(['device', 'site']);
      expect(beyond.groups[0]!.rows).toContainEqual({
        kind: 'text',
        label: 'Details',
        value: 'Details not loaded this run (rate limit)',
      });
      expect(groupKeys(sectionOf(page.records[UNIFI_DETAIL_DEVICE_CAP - 1]!))).toContain('health');
    } finally {
      fx.restore();
    }
  }, 60_000);

  it('carries the cap across pages in the cursor, so a second page does not start the count again', async () => {
    const total = 700;
    const fx = installRoutes(
      siteRoutes({
        // Page one holds devices 1 to 400, page two devices 401 to 700.
        pageAt: (offset) => Array.from({ length: offset === 0 ? 400 : 300 }, (_, i) => device(offset + i + 1)),
        totalCount: total,
      }),
    );
    try {
      const driver = new UniFiSiteManagerDriver();
      const first = await driver.fetchRecords(fetchCtx(), null);
      expect(first.hasMore).toBe(true);
      expect(first.cursor).toEqual(expect.any(String));
      const second = await driver.fetchRecords(fetchCtx(), first.cursor);
      expect(fx.calls.filter(isDetail)).toHaveLength(UNIFI_DETAIL_DEVICE_CAP);
      expect(second.records).toHaveLength(300);
      // The run read 400 on page one, so page two reads devices 401 to 600 and leaves 601 onward.
      expect(groupKeys(sectionOf(second.records[0]!))).toContain('health');
      expect(groupKeys(sectionOf(second.records[199]!))).toContain('health');
      expect(groupKeys(sectionOf(second.records[200]!))).toEqual(['device', 'site']);
    } finally {
      fx.restore();
    }
  }, 60_000);
});

describe('UniFi site path: rate limits and failures', () => {
  it('retries a 429 once after the retry-after in its message, then marks the device not loaded and reads no more', async () => {
    const detailCalls: string[] = [];
    const fx = installRoutes(
      siteRoutes({
        pageAt: () => Array.from({ length: 30 }, (_, i) => device(i + 1)),
        totalCount: 30,
        detail: (id) => {
          detailCalls.push(id);
          return RATE_LIMIT_429('5.37');
        },
      }),
    );
    try {
      const page = await new UniFiSiteManagerDriver().fetchRecords(fetchCtx(), null);
      expect(page.records).toHaveLength(30);
      // Each started device asks once, retries once: at most the four in flight.
      expect(detailCalls.length).toBeLessThanOrEqual(8);
      expect(new Set(detailCalls).size).toBeLessThanOrEqual(4);
      expect(sleeps).toContain(5_370);
      const lastRecord = sectionOf(page.records[29]!);
      expect(groupKeys(lastRecord)).toEqual(['device', 'site']);
      expect(fx.calls.filter(isStats)).toHaveLength(0);
    } finally {
      fx.restore();
    }
  });

  it('caps a retry-after above 10 seconds at 10 seconds', async () => {
    const fx = installRoutes(
      siteRoutes({
        pageAt: () => [device(1)],
        totalCount: 1,
        detail: () => RATE_LIMIT_429('60'),
      }),
    );
    try {
      const page = await new UniFiSiteManagerDriver().fetchRecords(fetchCtx(), null);
      expect(sleeps).toContain(10_000);
      expect(sleeps.some((ms) => ms > 10_000)).toBe(false);
      expect(groupKeys(sectionOf(page.records[0]!))).toEqual(['device', 'site']);
    } finally {
      fx.restore();
    }
  });

  it('a 502 on one device degrades only that device: the others and the page are unaffected', async () => {
    const fx = installRoutes(
      siteRoutes({
        pageAt: () => [device(1), device(2), device(3)],
        totalCount: 3,
        detail: (id) => (id === 'dev-2' ? { kind: 'text', status: 502, body: 'bad gateway' } : detailOk(id)),
      }),
    );
    try {
      const page = await new UniFiSiteManagerDriver().fetchRecords(fetchCtx(), null);
      expect(page.records.map((r) => r.externalId)).toEqual(['dev-1', 'dev-2', 'dev-3']);
      const dev1 = sectionOf(page.records[0]!);
      const dev2 = sectionOf(page.records[1]!);
      const dev3 = sectionOf(page.records[2]!);
      expect(groupKeys(dev1)).toEqual(['device', 'site', 'health', 'ports']);
      expect(groupKeys(dev3)).toEqual(['device', 'site', 'health', 'ports']);
      expect(dev2.groups.find((g) => g.key === 'ports')!.rows).toEqual([
        { kind: 'badge', label: 'Ports', value: 'Unavailable', tone: 'neutral' },
      ]);
      expect(dev2.groups.find((g) => g.key === 'device')!.rows).toContainEqual({
        kind: 'text',
        label: 'Details',
        value: 'Details not loaded this run (UniFi did not answer)',
      });
      // The failed detail did not stop that device's statistics read.
      expect(fx.calls.filter(isStats).map((c) => c.url)).toContainEqual(expect.stringContaining('/dev-2/statistics/latest'));
    } finally {
      fx.restore();
    }
  });

  it('a failed statistics call shows Health as Unavailable and keeps the ports', async () => {
    const fx = installRoutes(
      siteRoutes({
        pageAt: () => [device(1)],
        totalCount: 1,
        statistics: () => ({ kind: 'text', status: 500, body: 'oops' }),
      }),
    );
    try {
      const page = await new UniFiSiteManagerDriver().fetchRecords(fetchCtx(), null);
      const section = sectionOf(page.records[0]!);
      expect(section.groups.find((g) => g.key === 'health')!.rows).toEqual([
        { kind: 'badge', label: 'Health', value: 'Unavailable', tone: 'neutral' },
      ]);
      expect(groupKeys(section)).toContain('ports');
    } finally {
      fx.restore();
    }
  });

  it('a detail body that is not an object is an unknown lookup, not an empty device', async () => {
    const fx = installRoutes(
      siteRoutes({
        pageAt: () => [device(1)],
        totalCount: 1,
        detail: () => ({ kind: 'json', body: 'not an object' }),
      }),
    );
    try {
      const page = await new UniFiSiteManagerDriver().fetchRecords(fetchCtx(), null);
      const section = sectionOf(page.records[0]!);
      expect(section.groups.find((g) => g.key === 'ports')!.rows).toEqual([
        { kind: 'badge', label: 'Ports', value: 'Unavailable', tone: 'neutral' },
      ]);
    } finally {
      fx.restore();
    }
  });

  it('a network error on one detail read degrades that device only', async () => {
    const fx = installRoutes(
      siteRoutes({
        pageAt: () => [device(1), device(2)],
        totalCount: 2,
        detail: (id) => (id === 'dev-1' ? { kind: 'throw', message: 'socket hang up' } : detailOk(id)),
      }),
    );
    try {
      const page = await new UniFiSiteManagerDriver().fetchRecords(fetchCtx(), null);
      expect(page.records).toHaveLength(2);
      expect(groupKeys(sectionOf(page.records[1]!))).toEqual(['device', 'site', 'health', 'ports']);
      expect(groupKeys(sectionOf(page.records[0]!))).toContain('health');
    } finally {
      fx.restore();
    }
  });

  it('a 401 on a detail read is an auth failure of the run, not a device note', async () => {
    const fx = installRoutes(
      siteRoutes({
        pageAt: () => [device(1)],
        totalCount: 1,
        detail: () => ({ kind: 'text', status: 401, body: 'no' }),
      }),
    );
    try {
      await expect(new UniFiSiteManagerDriver().fetchRecords(fetchCtx(), null)).rejects.toBeInstanceOf(UniFiAuthError);
    } finally {
      fx.restore();
    }
  });
});

describe('UniFi site path: pacing and logging', () => {
  it('spaces the proxy calls at least a second apart for the console', async () => {
    const fx = installRoutes(siteRoutes({ pageAt: () => [device(1), device(2)], totalCount: 2 }));
    try {
      await new UniFiSiteManagerDriver().fetchRecords(fetchCtx(), null);
      // Five proxy calls (list, two details, two statistics): the first is free, the rest wait their turn.
      expect(sleeps.length).toBeGreaterThanOrEqual(4);
      const waits = [...sleeps].sort((a, b) => a - b);
      expect(waits[waits.length - 1]!).toBeGreaterThanOrEqual(3_000);
      expect(fx.calls.length).toBeGreaterThanOrEqual(5);
    } finally {
      fx.restore();
    }
  });

  it('never logs the API key, a URL or a response body', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const fx = installRoutes(
      siteRoutes({
        pageAt: () => [device(1), device(2)],
        totalCount: 2,
        detail: (id) => (id === 'dev-1' ? RATE_LIMIT_429('1') : { kind: 'text', status: 502, body: 'unifi-key leak?' }),
      }),
    );
    try {
      await new UniFiSiteManagerDriver().fetchRecords(fetchCtx(), null);
      const written = [...warn.mock.calls, ...log.mock.calls, ...error.mock.calls].map((args) => JSON.stringify(args));
      for (const line of written) {
        expect(line).not.toContain('unifi-key');
        expect(line).not.toContain('https://');
        expect(line).not.toContain('leak');
      }
    } finally {
      fx.restore();
    }
  });
});
