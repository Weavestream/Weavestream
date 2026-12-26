import { ForbiddenException, Logger } from '@nestjs/common';
import type { MonitoredDomain } from '@prisma/client';
import { isDeepStrictEqual } from 'node:util';
import { DriverAuthError } from '../drivers/integration-driver.js';
import type { CloudflareRegistrarDomain } from '../drivers/cloudflare/cloudflare-api.client.js';
import { CloudflareRegistrarSyncService, matchRow } from './cloudflare-registrar-sync.service.js';

const INT = 'int-1';
const HODY = '00000000-0000-4000-8000-0000000000aa';

function row(p: Partial<MonitoredDomain>): MonitoredDomain {
  return {
    id: p.id ?? `d-${Math.random()}`,
    companyId: HODY,
    hostname: 'example.com',
    source: 'MANUAL',
    integrationId: null,
    archivedAt: null,
    registrarMissingSince: null,
    registrarArchiveAfter: null,
    registrarExpiresAt: null,
    registrarStatuses: [],
    cloudflareAccountId: 'acct',
    workspaceIntegrationId: null,
    workspaceRole: null,
    workspaceMissingSince: null,
    microsoftIntegrationId: null,
    microsoftDefault: null,
    microsoftMissingSince: null,
    updatedAt: new Date(),
    ...p,
  } as MonitoredDomain;
}

function cf(name: string, p: Partial<CloudflareRegistrarDomain> = {}): CloudflareRegistrarDomain {
  return {
    name,
    cloudflareRegistration: true,
    registrar: 'Cloudflare',
    autoRenew: true,
    locked: true,
    registeredAt: new Date('2020-01-01'),
    expiresAt: new Date('2027-01-01'),
    registryStatuses: ['clientTransferProhibited'],
    nameservers: ['a.ns.cloudflare.com'],
    hasZone: true,
    ...p,
  };
}

/**
 * Stand-in for Postgres transaction-scoped advisory locks: `$executeRaw`
 * inside a `$transaction` waits for the key, and the transaction's end
 * releases it. Shared between harnesses to model two integrations' runs.
 */
function advisoryLocks() {
  const held = new Map<string, Promise<void>>();
  return {
    async acquire(key: string): Promise<() => void> {
      while (held.has(key)) await held.get(key);
      let release!: () => void;
      held.set(key, new Promise<void>((r) => (release = r)));
      return () => {
        held.delete(key);
        release();
      };
    },
  };
}

type SyncRun = {
  id: string;
  integrationId: string;
  kind: 'manual' | 'scheduled';
  status: string;
  triggeredBy?: string | null;
  createdAt: Date;
  startedAt?: Date | null;
  finishedAt?: Date | null;
  totals?: unknown;
  error?: string | null;
};

type Tenant = {
  id: string;
  connections: Array<{ externalOrgId: string }>;
  companyMappings: Array<{ externalOrgId: string; companyId: string }>;
};

/** A provider integration with one tenant, connected and mapped to the sync's company. */
const tenant = (id: string, p: Partial<Tenant> = {}): Tenant => ({
  id,
  connections: [{ externalOrgId: 'org-a' }],
  companyMappings: [{ externalOrgId: 'org-a', companyId: HODY }],
  ...p,
});

function harness(opts: {
  rows: MonitoredDomain[];
  cfDomains: CloudflareRegistrarDomain[];
  /** Resolved company id in config; '' = sync not configured. */
  companyId?: string;
  integrationId?: string;
  accountId?: string;
  autoArchiveExpiredDomains?: boolean;
  tenants?: Tenant[];
  locks?: ReturnType<typeof advisoryLocks>;
  runs?: SyncRun[];
}) {
  const integrationId = opts.integrationId ?? INT;
  const accountId = opts.accountId ?? 'acct';
  const companyId = opts.companyId ?? HODY;
  const locks = opts.locks ?? advisoryLocks();
  const rows = opts.rows;
  const runs: SyncRun[] = opts.runs ?? [];
  const matches = (r: object, w: Record<string, unknown>): boolean =>
    Object.entries(w).every(([k, v]) => {
      if (k === 'OR') return (v as Array<Record<string, unknown>>).some((part) => matches(r, part));
      const actual = (r as Record<string, unknown>)[k];
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        const op = v as { in?: unknown[]; notIn?: unknown[]; lt?: Date; not?: null };
        if (op.not === null) return actual !== null;
        if (op.notIn) return !op.notIn.includes(actual);
        if (op.in) return op.in.includes(actual);
        if (op.lt) return actual instanceof Date && actual < op.lt;
      }
      return actual === v;
    });
  const tick = () => new Promise((r) => setImmediate(r));
  const monitoredDomain = {
    findMany: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
      await tick();
      // Copies, like a real read: a later change to the row does not show in them.
      return rows.filter((r) => matches(r, where)).map((r) => ({ ...r }));
    }),
    create: jest.fn(async ({ data }: { data: Partial<MonitoredDomain> }) => {
      await tick();
      const r = row({ id: `new-${rows.length}`, ...data });
      rows.push(r);
      return r;
    }),
    updateMany: jest.fn(async ({ where, data }: { where: Record<string, unknown>; data: object }) => {
      const hits = rows.filter((r) => matches(r, where));
      for (const r of hits) Object.assign(r, data, { updatedAt: new Date() });
      return { count: hits.length };
    }),
  };
  /** Someone else writes `r` right after the sync's next read. */
  const changeAfterRead = (r: MonitoredDomain) => {
    const read = monitoredDomain.findMany.getMockImplementation()!;
    monitoredDomain.findMany.mockImplementationOnce(async (args) => {
      const found = await read(args);
      r.updatedAt = new Date(r.updatedAt.getTime() + 1);
      return found;
    });
  };
  const integrationSyncRun = {
    create: jest.fn(async ({ data }: { data: Omit<SyncRun, 'id' | 'createdAt'> }) => {
      const r: SyncRun = { id: `run-${runs.length + 1}`, createdAt: new Date(), ...data };
      runs.push(r);
      return r;
    }),
    findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
      const hits = runs.filter((r) => matches(r, where));
      return hits.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null;
    }),
    findMany: jest.fn(async ({ where, skip }: { where: Record<string, unknown>; skip?: number }) =>
      runs
        .filter((r) => matches(r, where))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(skip ?? 0),
    ),
    updateMany: jest.fn(async ({ where, data }: { where: Record<string, unknown>; data: object }) => {
      const hits = runs.filter((r) => matches(r, where));
      for (const r of hits) Object.assign(r, data);
      return { count: hits.length };
    }),
    deleteMany: jest.fn(async ({ where }: { where: { id: { in: string[] } } }) => {
      const before = runs.length;
      for (const id of where.id.in) runs.splice(runs.findIndex((r) => r.id === id), 1);
      return { count: before - runs.length };
    }),
  };
  const config = {
    accountId,
    autoArchiveExpiredDomains: opts.autoArchiveExpiredDomains,
    ...(opts.companyId === '' ? {} : { domainsCompanyId: companyId }),
  };
  const prisma = {
    integration: {
      findUnique: jest.fn(async () => ({
        id: integrationId,
        driver: 'cloudflare',
        status: 'ACTIVE',
        config,
      })),
      findMany: jest.fn(async () => opts.tenants ?? [tenant('google'), tenant('microsoft')]),
    },
    company: { findUnique: jest.fn(async () => ({ id: companyId, archivedAt: null })) },
    monitoredDomain,
    integrationSyncRun,
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      const releases: Array<() => void> = [];
      const tx = {
        monitoredDomain,
        integration: {
          count: jest.fn(async ({ where }: { where: object }) =>
            isDeepStrictEqual(where, { id: integrationId, status: 'ACTIVE', config: { equals: config } }) ? 1 : 0),
        },
        $executeRaw: jest.fn(async (_sql: TemplateStringsArray, ...values: unknown[]) => {
          releases.push(await locks.acquire(values.join('|')));
          return 1;
        }),
      };
      try {
        return await fn(tx);
      } finally {
        for (const release of releases) release();
      }
    }),
  };
  const integrations = {
    // A copy: `config` stays the saved row, which a test can change mid-run.
    loadDriverContext: jest.fn(async () => ({ config: { ...config }, secret: { apiToken: 't' } })),
  };
  const driver = { listRegistrarDomains: jest.fn(async () => opts.cfDomains) };
  const drivers = { getSecurity: jest.fn(() => driver) };
  const audit = {
    log: jest.fn().mockResolvedValue(undefined),
    logWithClient: jest.fn().mockResolvedValue({ id: 'archive' }),
    dispatch: jest.fn(),
    assertIntegrationActor: jest.fn(),
  };
  const env = {
    values: {
      INTEGRATION_HTTP_TIMEOUT_MS: 1000,
      INTEGRATION_HTTP_MAX_RETRIES: 0,
      INTEGRATION_HTTP_BACKOFF_MS: 0,
    },
  };
  const kv = new Map<string, string>();
  const redis = {
    client: {
      set: jest.fn(async (k: string, v: string, ..._rest: unknown[]) => {
        if (kv.has(k)) return null;
        kv.set(k, v);
        return 'OK';
      }),
      exists: jest.fn(async (k: string) => (kv.has(k) ? 1 : 0)),
      // Mirrors the two Lua scripts: compare-and-renew, compare-and-delete.
      eval: jest.fn(async (script: string, _n: number, k: string, token: string) => {
        if (kv.get(k) !== token) return 0;
        if (!script.includes('expire')) kv.delete(k);
        return 1;
      }),
    },
  };
  const add = jest.fn().mockResolvedValue(undefined);
  const enqueueDomainCheck = jest.fn().mockResolvedValue('job-1');
  const queues = { get: jest.fn(() => ({ add })), enqueueDomainCheck };
  const svc = new CloudflareRegistrarSyncService(
    prisma as never,
    integrations as never,
    drivers as never,
    audit as never,
    env as never,
    redis as never,
    queues as never,
  );
  return { svc, rows, runs, audit, driver, kv, add, enqueueDomainCheck, prisma, config, changeAfterRead };
}

describe('matchRow', () => {
  const m = (rows: MonitoredDomain[]) => matchRow(rows, INT, 'acct', HODY);

  it('updates the row this integration owns, wherever it was moved', () => {
    const owned = row({ id: 'owned', source: 'CLOUDFLARE', integrationId: INT, companyId: 'co-client' });
    expect(m([row({ id: 'mh' }), owned])).toEqual({ kind: 'update', row: owned });
  });

  it('leaves an archived owned row alone instead of recreating the domain', () => {
    const archived = row({ source: 'CLOUDFLARE', integrationId: INT, archivedAt: new Date() });
    expect(m([archived])).toEqual({ kind: 'skip', reason: 'archived' });
  });

  it('reclaims a row orphaned by a deleted integration for the same account only', () => {
    const orphan = row({ id: 'o', source: 'CLOUDFLARE', integrationId: null, cloudflareAccountId: 'acct' });
    expect(m([orphan])).toEqual({ kind: 'update', row: orphan });
    const otherAccount = row({ source: 'CLOUDFLARE', integrationId: null, cloudflareAccountId: 'acct-2' });
    expect(m([otherAccount]).kind).toBe('skip');
    // Same account, but another company: not this config's to take.
    const otherCompany = row({
      source: 'CLOUDFLARE',
      integrationId: null,
      cloudflareAccountId: 'acct',
      companyId: 'co-client',
    });
    expect(m([otherCompany]).kind).toBe('skip');
  });

  it('adopts manual rows only in the configured company', () => {
    const mine = row({ id: 'mine' });
    expect(m([mine])).toEqual({ kind: 'adopt', row: mine });
    expect(m([row({ companyId: 'co-client' })])).toEqual({
      kind: 'skip',
      reason: 'exists in another company',
    });
  });

  it('adopts a Google Workspace-created row in the configured company (Cloudflare wins)', () => {
    const google = row({ id: 'g', source: 'GOOGLE_WORKSPACE', integrationId: 'int-google' });
    expect(m([google])).toEqual({ kind: 'adopt', row: google });
    expect(m([row({ source: 'GOOGLE_WORKSPACE', companyId: 'co-client' })]).kind).toBe('skip');
  });

  it('adopts a Microsoft 365-created row in the configured company (Cloudflare wins)', () => {
    const microsoft = row({ id: 'ms', source: 'MICROSOFT_365', integrationId: 'int-microsoft' });
    expect(m([microsoft])).toEqual({ kind: 'adopt', row: microsoft });
    expect(m([row({ source: 'MICROSOFT_365', companyId: 'co-client' })]).kind).toBe('skip');
  });

  it('never takes another integration\'s row, and creates only when nothing exists', () => {
    expect(m([row({ source: 'CLOUDFLARE', integrationId: 'int-2' })]).kind).toBe('skip');
    expect(m([])).toEqual({ kind: 'create' });
  });
});

describe('CloudflareRegistrarSyncService.sync', () => {
  it('is a no-op when no domains company is configured', async () => {
    const { svc, driver, runs } = harness({ rows: [], cfDomains: [], companyId: '' });
    await expect(svc.sync(INT, null)).resolves.toMatchObject({ enabled: false });
    expect(driver.listRegistrarDomains).not.toHaveBeenCalled();
    // A sweep with nothing to do leaves no run row behind.
    expect(runs).toHaveLength(0);
  });

  it('creates new domains in the default company, adopts manual rows, and leaves company assignment alone', async () => {
    const moved = row({
      id: 'moved',
      hostname: 'client.com',
      companyId: 'co-client',
      source: 'CLOUDFLARE',
      integrationId: INT,
    });
    const manual = row({ id: 'manual', hostname: 'acme.dev' });
    const { svc, rows } = harness({
      rows: [moved, manual],
      cfDomains: [cf('client.com'), cf('acme.dev'), cf('New.Example.ORG')],
    });

    const res = await svc.sync(INT, 'u-1');

    expect(res).toEqual({ enabled: true, created: 1, updated: 1, adopted: 1, missing: 0, skipped: 0 });
    expect(moved.companyId).toBe('co-client');
    expect(manual).toMatchObject({ source: 'CLOUDFLARE', integrationId: INT, registrarAutoRenew: true });
    const created = rows.find((r) => r.hostname === 'new.example.org');
    expect(created).toMatchObject({ companyId: HODY, source: 'CLOUDFLARE', createdBy: 'u-1' });
  });

  it('queues a first check for each newly created domain, and only those', async () => {
    const existing = row({
      id: 'old',
      hostname: 'old.com',
      source: 'CLOUDFLARE',
      integrationId: INT,
      registrarExpiresAt: new Date('2027-01-01'),
    });
    const { svc, rows, enqueueDomainCheck } = harness({ rows: [existing], cfDomains: [cf('old.com'), cf('new.com')] });
    await svc.sync(INT, 'u-1');
    const created = rows.find((r) => r.hostname === 'new.com')!;
    expect(enqueueDomainCheck).toHaveBeenCalledTimes(1);
    expect(enqueueDomainCheck).toHaveBeenCalledWith({ kind: 'single', domainId: created.id, actorId: 'u-1' });
  });

  it('stamps missing once and never deletes', async () => {
    const gone = row({ id: 'gone', hostname: 'old.com', source: 'CLOUDFLARE', integrationId: INT });
    const { svc, rows } = harness({ rows: [gone], cfDomains: [] });

    await expect(svc.sync(INT, null)).resolves.toMatchObject({ missing: 1 });
    const stamped = gone.registrarMissingSince;
    expect(stamped).toBeInstanceOf(Date);
    expect(rows).toHaveLength(1);

    // A later sweep must not move the date forward.
    await expect(svc.sync(INT, null)).resolves.toMatchObject({ missing: 0 });
    expect(gone.registrarMissingSince).toBe(stamped);
  });

  it('checks a renewed domain at once instead of leaving it Expired until the nightly sweep', async () => {
    const renewed = row({
      id: 'renewed',
      hostname: 'renewed.com',
      source: 'CLOUDFLARE',
      integrationId: INT,
      registrarExpiresAt: new Date('2026-01-01'),
      registrarStatuses: ['expired'],
    });
    const { svc, enqueueDomainCheck } = harness({
      rows: [renewed],
      cfDomains: [cf('renewed.com', { registryStatuses: ['active'] })],
    });
    await svc.sync(INT, null);
    expect(enqueueDomainCheck).toHaveBeenCalledWith({ kind: 'single', domainId: 'renewed', actorId: null });

    enqueueDomainCheck.mockClear();
    await svc.sync(INT, null);
    expect(enqueueDomainCheck).not.toHaveBeenCalled();
  });

  it('checks a domain at once when Cloudflare reports it lapsed, even if the date is unchanged', async () => {
    const lapsing = row({
      id: 'lapsing',
      hostname: 'old.com',
      source: 'CLOUDFLARE',
      integrationId: INT,
      registrarExpiresAt: new Date('2027-01-01'),
      registrarStatuses: ['active'],
    });
    const { svc, enqueueDomainCheck } = harness({
      rows: [lapsing],
      cfDomains: [cf('old.com', { registryStatuses: ['expired'] })],
    });
    await svc.sync(INT, null);
    expect(enqueueDomainCheck).toHaveBeenCalledWith({ kind: 'single', domainId: 'lapsing', actorId: null });
  });

  describe('a registration Cloudflare no longer has', () => {
    const expiresAt = new Date('2026-01-01');
    const synced = (p: Partial<MonitoredDomain>) =>
      row({ hostname: 'old.com', source: 'CLOUDFLARE', integrationId: INT, registrarExpiresAt: expiresAt, ...p });
    const zoneOnly = cf('old.com', {
      cloudflareRegistration: false,
      registrar: null,
      expiresAt: null,
      registryStatuses: [],
    });

    it.each([
      ['its DNS zone is still there', [zoneOnly]],
      ['the zone is gone too', []],
    ])('keeps a lapsed domain listed with its last facts when %s', async (_name, cfDomains) => {
      const lapsed = synced({ registrarStatuses: ['expired'] });
      const { svc, audit } = harness({ rows: [lapsed], cfDomains });

      await expect(svc.sync(INT, null)).resolves.toMatchObject({ missing: 1, updated: 0 });
      const stamped = lapsed.registrarMissingSince;
      expect(stamped).toBeInstanceOf(Date);
      expect(audit.log.mock.calls[0][0].after).toMatchObject({ missingHostnames: ['old.com'] });

      // Later sweeps change neither the facts nor the date it went missing.
      await expect(svc.sync(INT, null)).resolves.toMatchObject({ missing: 0 });
      expect(lapsed).toMatchObject({
        archivedAt: null,
        registrarExpiresAt: expiresAt,
        registrarStatuses: ['expired'],
        registrarMissingSince: stamped,
      });
    });

    describe('with automatic archiving on', () => {
      const FIRST_MISS = new Date('2026-06-01T00:00:00Z');
      const HALF_DAY = 12 * 3_600_000;
      const later = (hours: number) => jest.setSystemTime(Date.now() + hours * 3_600_000);
      const archiving = (rows: MonitoredDomain[], cfDomains: CloudflareRegistrarDomain[]) =>
        harness({ rows, cfDomains, autoArchiveExpiredDomains: true });
      /** Missed 12 hours ago or more by a run with the setting on. */
      const due = (p: Partial<MonitoredDomain> = {}) =>
        synced({
          registrarStatuses: ['expired'],
          registrarMissingSince: new Date(FIRST_MISS.getTime() - HALF_DAY),
          registrarArchiveAfter: FIRST_MISS,
          ...p,
        });
      const paths: Array<[string, CloudflareRegistrarDomain[]]> = [
        ['its DNS zone is still there', [zoneOnly]],
        ['the zone is gone too', []],
      ];

      // The harness waits on real `setImmediate`; only the clock is faked.
      beforeEach(() =>
        jest.useFakeTimers({ now: FIRST_MISS, doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] }),
      );
      afterEach(() => jest.useRealTimers());

      it.each([
        ['expired', [zoneOnly]],
        ['expired', []],
        ['redemption_period', []],
        ['pending_delete', [zoneOnly]],
      ] as const)('archives a dropped %s registration on a second miss 12 hours later', async (status, domains) => {
        const domain = synced({ companyId: 'moved', registrarStatuses: [status] });
        const { svc, audit, prisma } = archiving([domain], [...domains]);

        await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 0, missing: 1 });
        expect(domain).toMatchObject({
          archivedAt: null,
          registrarMissingSince: FIRST_MISS,
          registrarArchiveAfter: new Date(FIRST_MISS.getTime() + HALF_DAY),
        });

        later(11);
        await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 0, missing: 0 });
        expect(domain).toMatchObject({
          archivedAt: null,
          registrarMissingSince: FIRST_MISS,
          registrarArchiveAfter: new Date(FIRST_MISS.getTime() + HALF_DAY),
        });
        expect(audit.logWithClient).not.toHaveBeenCalled();

        later(1);
        await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 1, missing: 0 });
        expect(domain).toMatchObject({
          archivedAt: new Date(FIRST_MISS.getTime() + HALF_DAY),
          registrarMissingSince: FIRST_MISS,
          registrarArchiveAfter: null,
          registrarStatuses: [status],
          registrarExpiresAt: expiresAt,
        });
        expect(audit.logWithClient).toHaveBeenCalledTimes(1);
        expect(audit.logWithClient).toHaveBeenCalledWith(
          expect.objectContaining({ monitoredDomain: prisma.monitoredDomain }),
          expect.objectContaining({
            action: 'domain.archive', companyId: 'moved', entityId: domain.id,
            after: expect.objectContaining({ integrationId: INT, runId: 'run-3', reason: expect.any(String) }),
          }),
        );
        expect(audit.dispatch).toHaveBeenCalledWith({ id: 'archive' });
        expect(audit.log.mock.calls.at(-1)![0].after).toMatchObject({
          archivedHostnames: ['old.com'],
          missingHostnames: [],
        });
      });

      it.each(paths)('leaves a restored domain listed when %s', async (_name, cfDomains) => {
        const domain = due();
        const { svc } = archiving([domain], cfDomains);
        await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 1 });
        // What DomainsService.restore writes, also after a manual archive.
        Object.assign(domain, { archivedAt: null, registrarArchiveAfter: null });
        later(24);
        await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 0, missing: 0 });
        expect(domain.archivedAt).toBeNull();
      });

      it.each(paths)('starts over when the registration comes back and is dropped again (%s)', async (_name, cfDomains) => {
        const domain = due();
        const { svc, driver } = archiving([domain], cfDomains);
        driver.listRegistrarDomains.mockResolvedValueOnce([cf('old.com', { registryStatuses: ['expired'] })]);
        await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 0, updated: 1 });
        expect(domain).toMatchObject({ registrarMissingSince: null, registrarArchiveAfter: null });

        later(1);
        await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 0, missing: 1 });
        later(12);
        await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 1 });
      });

      it.each(paths)('cancels a pending archive when the setting is turned off (%s)', async (_name, cfDomains) => {
        const domain = due();
        const { svc, config } = archiving([domain], cfDomains);
        config.autoArchiveExpiredDomains = false;
        await svc.sync(INT, null);
        expect(domain).toMatchObject({ archivedAt: null, registrarArchiveAfter: null });

        // Turned on again, the domain counts as one that was already missing.
        config.autoArchiveExpiredDomains = true;
        later(24);
        await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 0, missing: 0 });
        expect(domain.archivedAt).toBeNull();
      });

      it.each(paths)('does not archive on the second miss when the account changed (%s)', async (_name, cfDomains) => {
        const domain = due({ cloudflareAccountId: 'other' });
        const { svc, audit } = archiving([domain], cfDomains);
        await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 0, missing: 0 });
        expect(domain).toMatchObject({ archivedAt: null, registrarArchiveAfter: null });
        expect(audit.logWithClient).not.toHaveBeenCalled();
      });

      describe.each([
        ['Google Workspace', 'google', 'workspaceMissingSince', { workspaceIntegrationId: 'google', workspaceRole: 'ALIAS' as const }],
        ['Microsoft 365', 'microsoft', 'microsoftMissingSince', { microsoftIntegrationId: 'microsoft', microsoftDefault: false }],
      ] as const)('and a domain that %s lists', (_label, provider, missing, fields) => {
        const listed = (cfDomains: CloudflareRegistrarDomain[]) => {
          const domain = synced({ registrarStatuses: ['expired'], ...fields });
          const source = tenant(provider);
          const h = harness({ rows: [domain], cfDomains, autoArchiveExpiredDomains: true, tenants: [source] });
          return { ...h, domain, source };
        };
        const inHours = (hours: number) => new Date(FIRST_MISS.getTime() + hours * 3_600_000);

        it.each(paths)('keeps it, and archives 12 hours after the last sync before a disconnect (%s)', async (_name, cfDomains) => {
          const { svc, domain, source, audit } = listed(cfDomains);
          await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 0, missing: 1 });
          expect(domain.registrarArchiveAfter).toEqual(inHours(12));

          later(20);
          await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 0, missing: 0, skipped: 0 });
          expect(domain).toMatchObject({
            archivedAt: null, registrarMissingSince: FIRST_MISS, registrarArchiveAfter: inHours(32),
          });

          source.connections = [];
          later(11);
          await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 0, missing: 0 });
          expect(audit.logWithClient).not.toHaveBeenCalled();
          later(1);
          await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 1, missing: 0 });
          expect(domain).toMatchObject({ archivedAt: inHours(32), registrarMissingSince: FIRST_MISS });
        });

        it.each(paths)('keeps it when the tenant is connected again within 12 hours (%s)', async (_name, cfDomains) => {
          const { svc, domain, source } = listed(cfDomains);
          const { connections } = source;
          await svc.sync(INT, null);
          source.connections = [];
          later(8);
          await svc.sync(INT, null);
          expect(domain.registrarArchiveAfter).toEqual(inHours(12));

          source.connections = connections;
          later(8);
          await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 0 });
          expect(domain).toMatchObject({ archivedAt: null, registrarArchiveAfter: inHours(28) });
        });

        it.each(paths)('archives it 12 hours after the last sync before the tenant dropped it (%s)', async (_name, cfDomains) => {
          const { svc, domain } = listed(cfDomains);
          await svc.sync(INT, null);
          later(20);
          await svc.sync(INT, null);
          Object.assign(domain, { [missing]: new Date() });
          later(11);
          await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 0 });
          later(1);
          await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 1 });
        });

        it.each(paths)('does not move the date when the settings changed during the run (%s)', async (_name, cfDomains) => {
          const { svc, domain, driver, config } = listed(cfDomains);
          await svc.sync(INT, null);
          later(1);
          driver.listRegistrarDomains.mockImplementationOnce(async () => {
            config.autoArchiveExpiredDomains = false;
            return cfDomains;
          });
          await expect(svc.sync(INT, null)).resolves.toMatchObject({ skipped: 1 });
          expect(domain.registrarArchiveAfter).toEqual(inHours(12));
        });
      });

      it('does not count a moved date in the gone list as an update', async () => {
        const domain = due({ workspaceIntegrationId: 'google', workspaceRole: 'PRIMARY' });
        const { svc, audit } = archiving([domain], []);
        await expect(svc.sync(INT, null)).resolves.toMatchObject({ updated: 0, missing: 0, archived: 0, skipped: 0 });
        expect(audit.log.mock.calls[0][0].after).toMatchObject({ missingHostnames: [], archivedHostnames: [] });
      });

      it.each([
        { registrarStatuses: ['active'] },
        { registrarStatuses: ['unknown'] },
        { registrarMissingSince: new Date('2026-05-01') },
        {
          registrarMissingSince: new Date('2026-05-01'),
          workspaceIntegrationId: 'google',
          workspaceRole: 'ALIAS' as const,
        },
        { cloudflareAccountId: 'other' },
      ])('never archives a missing domain with %j', async (fields) => {
        const domain = synced({ registrarStatuses: ['expired'], ...fields });
        const { svc, audit } = archiving([domain], []);
        await svc.sync(INT, null);
        later(24);
        await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 0, missing: 0 });
        expect(domain).toMatchObject({ archivedAt: null, registrarArchiveAfter: null });
        expect(audit.logWithClient).not.toHaveBeenCalled();
      });

      it.each([{ workspaceRole: 'PRIMARY' as const }, { microsoftDefault: true }])(
        'archives a domain whose %j is left over from a deleted integration',
        async (fields) => {
          const domain = synced({ registrarStatuses: ['expired'], ...fields });
          const { svc } = archiving([domain], []);
          await expect(svc.sync(INT, null)).resolves.toMatchObject({ missing: 1 });
          later(12);
          await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 1 });
        },
      );

      it.each([
        ['a disconnected tenant', { connections: [] }],
        ['a removed mapping', { companyMappings: [] }],
        ['a mapping to another company', { companyMappings: [{ externalOrgId: 'org-a', companyId: 'other' }] }],
        ['a connection of another tenant', { connections: [{ externalOrgId: 'org-b' }] }],
      ])('archives a domain that only %s listed', async (_name, change) => {
        for (const fields of [
          { workspaceIntegrationId: 'google', workspaceRole: 'PRIMARY' as const },
          { microsoftIntegrationId: 'microsoft', microsoftDefault: true },
        ]) {
          const domain = synced({ registrarStatuses: ['expired'], ...fields });
          const { svc } = harness({
            rows: [domain],
            cfDomains: [],
            autoArchiveExpiredDomains: true,
            tenants: [tenant('google', change), tenant('microsoft', change)],
          });
          jest.setSystemTime(FIRST_MISS);
          await expect(svc.sync(INT, null)).resolves.toMatchObject({ missing: 1 });
          later(12);
          await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 1 });
        }
      });

      it('matches a tenant to its mapping in any case, as the domain sync does', async () => {
        const domain = due({ microsoftIntegrationId: 'microsoft', microsoftDefault: true });
        const { svc } = harness({
          rows: [domain],
          cfDomains: [],
          autoArchiveExpiredDomains: true,
          tenants: [tenant('microsoft', { connections: [{ externalOrgId: 'ORG-A' }] })],
        });
        await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 0 });
        expect(domain.archivedAt).toBeNull();
      });

      it.each(paths)('leaves a first miss to the next run when the setting is turned on during the run (%s)', async (_name, cfDomains) => {
        const domain = synced({ registrarStatuses: ['expired'] });
        const { svc, driver, config, prisma } = harness({ rows: [domain], cfDomains });
        driver.listRegistrarDomains.mockImplementationOnce(async () => {
          config.autoArchiveExpiredDomains = true;
          return cfDomains;
        });
        await expect(svc.sync(INT, null)).resolves.toMatchObject({ missing: 0, skipped: 1 });
        expect(domain).toMatchObject({ registrarMissingSince: null, registrarArchiveAfter: null });
        expect(prisma.integration.findMany).not.toHaveBeenCalled();

        await expect(svc.sync(INT, null)).resolves.toMatchObject({ missing: 1, skipped: 0 });
        later(12);
        await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 1 });
        expect(prisma.integration.findMany).toHaveBeenCalledTimes(2);
      });

      it.each(paths)('sets no date when the setting is turned off during the run (%s)', async (_name, cfDomains) => {
        const domain = synced({ registrarStatuses: ['expired'] });
        const { svc, driver, config } = archiving([domain], cfDomains);
        driver.listRegistrarDomains.mockImplementationOnce(async () => {
          config.autoArchiveExpiredDomains = false;
          return cfDomains;
        });
        await expect(svc.sync(INT, null)).resolves.toMatchObject({ missing: 0, skipped: 1 });
        expect(domain).toMatchObject({ registrarMissingSince: null, registrarArchiveAfter: null });

        await expect(svc.sync(INT, null)).resolves.toMatchObject({ missing: 1, skipped: 0 });
        expect(domain).toMatchObject({ registrarMissingSince: FIRST_MISS, registrarArchiveAfter: null });
      });

      it.each(paths)('waits for a sync that is verifying the domain, then leaves it listed (%s)', async (_name, cfDomains) => {
        const domain = due();
        const locks = advisoryLocks();
        const { svc } = harness({ rows: [domain], cfDomains, autoArchiveExpiredDomains: true, locks });
        const release = await locks.acquire('old.com');
        const run = svc.sync(INT, null);
        for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
        expect(domain.archivedAt).toBeNull();
        Object.assign(domain, {
          workspaceIntegrationId: 'google',
          workspaceRole: 'PRIMARY',
          updatedAt: new Date(domain.updatedAt.getTime() + 1),
        });
        release();
        await expect(run).resolves.toMatchObject({ archived: 0 });
        expect(domain.archivedAt).toBeNull();
      });

      it.each(['expired', 'redemption_period', 'pending_delete'])('keeps a listed %s registration', async (status) => {
        const domain = synced({ registrarStatuses: [status] });
        const { svc } = archiving([domain], [cf('old.com', { registryStatuses: [status] })]);
        await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 0, updated: 1 });
        expect(domain).toMatchObject({ archivedAt: null, registrarArchiveAfter: null });
      });

      it('drops the date a deleted integration left when it reclaims the domain', async () => {
        const domain = due({ integrationId: null });
        const { svc } = archiving([domain], [zoneOnly]);
        await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 0, updated: 1 });
        expect(domain).toMatchObject({ integrationId: INT, archivedAt: null, registrarArchiveAfter: null });
      });

      it('reclaims a lapsed domain of a deleted integration on its first miss', async () => {
        const domain = synced({ integrationId: null, registrarStatuses: ['expired'] });
        const { svc } = archiving([domain], [zoneOnly]);
        await expect(svc.sync(INT, null)).resolves.toMatchObject({ missing: 1, skipped: 0 });
        expect(domain).toMatchObject({ integrationId: INT, registrarMissingSince: FIRST_MISS });
      });

      it.each(paths)('skips only the archive a manual run may not make, and a scheduled run makes it (%s)', async (_name, cfDomains) => {
        const domain = due({ companyId: 'moved' });
        const { svc, audit, rows } = archiving([domain], [cf('new.com'), ...cfDomains]);
        audit.assertIntegrationActor.mockRejectedValueOnce(new ForbiddenException('No access'));
        await expect(svc.sync(INT, 'operator')).resolves.toMatchObject({ archived: 0, created: 1, skipped: 1 });
        expect(audit.assertIntegrationActor).toHaveBeenCalledWith('operator', 'moved', expect.anything());
        expect(domain).toMatchObject({ archivedAt: null, registrarArchiveAfter: FIRST_MISS });
        expect(rows).toHaveLength(2);
        expect(audit.logWithClient).not.toHaveBeenCalled();
        expect(audit.log.mock.calls[0][0].after.skipped).toEqual({
          'old.com': expect.stringMatching(/cannot manage domains/),
        });

        await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 1, skipped: 0 });
        expect(domain.archivedAt).toBeInstanceOf(Date);
      });

      it('fails the run when the access check itself fails', async () => {
        const domain = due();
        const { svc, audit } = archiving([domain], []);
        audit.assertIntegrationActor.mockRejectedValueOnce(new Error('database down'));
        await expect(svc.sync(INT, 'operator')).rejects.toThrow('database down');
        expect(domain.archivedAt).toBeNull();
      });

      it.each(paths)('does not archive or audit a domain that changed since it was read (%s)', async (_name, cfDomains) => {
        const domain = due();
        const { svc, audit, changeAfterRead } = archiving([domain], cfDomains);
        changeAfterRead(domain);
        await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 0, skipped: 1 });
        expect(domain.archivedAt).toBeNull();
        expect(audit.logWithClient).not.toHaveBeenCalled();
        expect(audit.log.mock.calls[0][0].after.skipped).toEqual({ 'old.com': 'changed during the sync' });

        await expect(svc.sync(INT, null)).resolves.toMatchObject({ archived: 1, skipped: 0 });
      });
    });

    it('takes fresh facts and checks again when the domain is registered at Cloudflare again', async () => {
      const back = synced({ id: 'back', registrarStatuses: ['expired'], registrarMissingSince: new Date() });
      const { svc, enqueueDomainCheck } = harness({
        rows: [back],
        cfDomains: [cf('old.com', { registryStatuses: ['active'] })],
      });
      await svc.sync(INT, null);
      expect(back).toMatchObject({ registrarStatuses: ['active'], registrarMissingSince: null });
      expect(enqueueDomainCheck).toHaveBeenCalledWith({ kind: 'single', domainId: 'back', actorId: null });
    });

    it('clears the facts of a domain that was active, so WHOIS takes over', async () => {
      const moved = synced({ id: 'moved', registrarStatuses: ['active'] });
      const { svc, enqueueDomainCheck } = harness({ rows: [moved], cfDomains: [zoneOnly] });
      await expect(svc.sync(INT, null)).resolves.toMatchObject({ updated: 1 });
      expect(moved).toMatchObject({ registrarExpiresAt: null, registrarStatuses: [] });
      expect(enqueueDomainCheck).toHaveBeenCalledWith({ kind: 'single', domainId: 'moved', actorId: null });
    });
  });

  it('skips a domain that changed since it was read, and goes on with the rest', async () => {
    const listed = row({ hostname: 'listed.com', source: 'CLOUDFLARE', integrationId: INT });
    const { svc, rows, audit, enqueueDomainCheck, changeAfterRead } = harness({
      rows: [listed],
      cfDomains: [cf('listed.com'), cf('new.com')],
    });
    changeAfterRead(listed);
    await expect(svc.sync(INT, null)).resolves.toMatchObject({ created: 1, updated: 0, skipped: 1 });
    expect(rows).toHaveLength(2);
    expect(listed.registrarExpiresAt).toBeNull();
    expect(audit.log.mock.calls[0][0].after.skipped).toEqual({ 'listed.com': 'changed during the sync' });
    expect(enqueueDomainCheck).toHaveBeenCalledTimes(1);

    await expect(svc.sync(INT, null)).resolves.toMatchObject({ updated: 2, skipped: 0 });
  });

  it('skips a missing domain that changed since it was read, and stamps it on the next run', async () => {
    const gone = row({ hostname: 'gone.com', source: 'CLOUDFLARE', integrationId: INT });
    const { svc, changeAfterRead } = harness({ rows: [gone], cfDomains: [] });
    changeAfterRead(gone);
    await expect(svc.sync(INT, null)).resolves.toMatchObject({ missing: 0, skipped: 1 });
    expect(gone.registrarMissingSince).toBeNull();
    await expect(svc.sync(INT, null)).resolves.toMatchObject({ missing: 1, skipped: 0 });
  });

  it('skips a name Domains cannot hold and syncs the others', async () => {
    const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { svc, rows } = harness({ rows: [], cfDomains: [cf('münchen.de'), cf('_dmarc.a.com'), cf('a.com')] });
    await expect(svc.sync(INT, null)).resolves.toMatchObject({ created: 1 });
    expect(rows.map((r) => r.hostname)).toEqual(['a.com']);
    expect(warned).toHaveBeenCalledTimes(2);
    warned.mockRestore();
  });

  it('checks the domains it already wrote when the run then fails, and keeps the original error', async () => {
    const { svc, rows, runs, prisma, enqueueDomainCheck } = harness({ rows: [], cfDomains: [cf('a.com'), cf('b.com')] });
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const transact = prisma.$transaction.getMockImplementation()!;
    prisma.$transaction.mockImplementationOnce(transact).mockRejectedValueOnce(new Error('connection lost'));
    enqueueDomainCheck.mockRejectedValueOnce(new Error('redis down'));

    await expect(svc.sync(INT, null)).rejects.toThrow('connection lost');

    expect(rows.map((r) => r.hostname)).toEqual(['a.com']);
    expect(enqueueDomainCheck).toHaveBeenCalledTimes(1);
    expect(enqueueDomainCheck).toHaveBeenCalledWith({ kind: 'single', domainId: rows[0]!.id, actorId: null });
    expect(runs[0]).toMatchObject({ status: 'failed' });
    logged.mockRestore();
    warned.mockRestore();
  });

  it('clears the missing stamp when the domain comes back', async () => {
    const back = row({
      hostname: 'back.com',
      source: 'CLOUDFLARE',
      integrationId: INT,
      registrarMissingSince: new Date('2026-01-01'),
    });
    const { svc } = harness({ rows: [back], cfDomains: [cf('back.com')] });
    await svc.sync(INT, null);
    expect(back.registrarMissingSince).toBeNull();
  });

  it('skips a hostname another Cloudflare integration already owns instead of duplicating it', async () => {
    const theirs = row({ hostname: 'shared.com', source: 'CLOUDFLARE', integrationId: 'int-2' });
    const { svc, rows } = harness({ rows: [theirs], cfDomains: [cf('shared.com')] });
    await expect(svc.sync(INT, null)).resolves.toMatchObject({ created: 0, updated: 0, skipped: 1 });
    expect(rows).toHaveLength(1);
  });

  it('audits one summary row by hostname, with no token or account secrets', async () => {
    const { svc, audit } = harness({ rows: [], cfDomains: [cf('a.com')] });
    await svc.sync(INT, null);
    const entry = audit.log.mock.calls[0][0];
    expect(entry).toMatchObject({
      action: 'integration.cloudflare.registrar_sync',
      entityId: INT,
      after: expect.objectContaining({ createdHostnames: ['a.com'] }),
    });
    expect(JSON.stringify(entry)).not.toContain('apiToken');
  });

  it('refuses to run twice at once for one integration, and releases the lock after', async () => {
    const { svc, kv } = harness({ rows: [], cfDomains: [cf('a.com')] });
    kv.set(`lock:cf-registrar-sync:${INT}`, 'someone-else');
    await expect(svc.sync(INT, null)).rejects.toThrow(/already running/);
    // The other run's lock is untouched.
    expect(kv.get(`lock:cf-registrar-sync:${INT}`)).toBe('someone-else');

    kv.clear();
    await svc.sync(INT, null);
    expect(kv.size).toBe(0);
  });

  it('does not recreate a domain whose synced row was archived', async () => {
    const archived = row({ hostname: 'old.com', source: 'CLOUDFLARE', integrationId: INT, archivedAt: new Date() });
    const { svc, rows } = harness({ rows: [archived], cfDomains: [cf('old.com')] });
    await expect(svc.sync(INT, null)).resolves.toMatchObject({ created: 0, updated: 0 });
    expect(rows).toHaveLength(1);
  });

  it('writes nothing if the lock was lost during the listing phase', async () => {
    const { svc, rows, kv, driver } = harness({ rows: [], cfDomains: [cf('a.com')] });
    driver.listRegistrarDomains.mockImplementationOnce(async () => {
      kv.set(`lock:cf-registrar-sync:${INT}`, 'stolen');
      return [cf('a.com')];
    });
    await expect(svc.sync(INT, null)).rejects.toThrow(/lost its lock/);
    expect(rows).toHaveLength(0);
  });

  it('records a scheduled run and its counts', async () => {
    const { svc, runs } = harness({ rows: [], cfDomains: [cf('a.com')] });
    await svc.sync(INT, null);
    expect(runs).toEqual([
      expect.objectContaining({
        kind: 'scheduled',
        status: 'succeeded',
        totals: expect.objectContaining({ created: 1 }),
      }),
    ]);
  });

  it('records and audits a Cloudflare failure with its reason, then rethrows', async () => {
    const { svc, runs, audit, rows, driver } = harness({ rows: [], cfDomains: [] });
    driver.listRegistrarDomains.mockRejectedValueOnce(
      new DriverAuthError('Cloudflare GET https://api.cloudflare.com/x returned 403: Authentication error'),
    );
    await expect(svc.sync(INT, 'u-1')).rejects.toThrow(/403/);
    expect(runs[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('403') });
    expect(audit.log).toHaveBeenCalledTimes(1);
    expect(audit.log.mock.calls[0][0]).toMatchObject({
      action: 'integration.cloudflare.registrar_sync.failed',
      actorId: 'u-1',
      entityId: INT,
      after: {
        runId: runs[0]!.id,
        correlationId: expect.any(String),
        error: expect.stringContaining('Authentication error'),
      },
    });
    expect(rows).toHaveLength(0);
  });

  it('keeps internal error details out of the run row and the audit row', async () => {
    const { svc, runs, audit, prisma } = harness({ rows: [], cfDomains: [cf('a.com')] });
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const internal = 'Invalid `prisma.monitoredDomain.findMany()` invocation in /srv/app/dist/sync.js:42 relation "x" does not exist';
    prisma.$transaction.mockRejectedValueOnce(new Error(internal));

    await expect(svc.sync(INT, 'u-1')).rejects.toThrow(/does not exist/);

    const { correlationId, error } = audit.log.mock.calls[0][0].after;
    expect(error).toBe(`The domain sync failed because of an internal error. Reference: ${correlationId}`);
    expect(runs[0]!.error).toBe(error);
    expect(JSON.stringify(runs[0])).not.toMatch(/prisma|\/srv\//);
    // The details are in the server log, under the same id.
    expect(logged.mock.calls.flat().join(' ')).toMatch(
      new RegExp(`correlationId=${correlationId}.*does not exist`),
    );
    logged.mockRestore();
  });

  it('runs a manual request on its queued row', async () => {
    const runs: SyncRun[] = [
      { id: 'run-q', integrationId: INT, kind: 'manual', status: 'queued', createdAt: new Date() },
    ];
    const { svc } = harness({ rows: [], cfDomains: [cf('a.com')], runs });
    await svc.sync(INT, 'u-1', { runId: 'run-q' });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'succeeded', startedAt: expect.any(Date) });
  });

  it('fails a manual run that finds the lock taken, so the page does not wait forever', async () => {
    const runs: SyncRun[] = [
      { id: 'run-q', integrationId: INT, kind: 'manual', status: 'queued', createdAt: new Date() },
    ];
    const { svc, kv } = harness({ rows: [], cfDomains: [], runs });
    kv.set(`lock:cf-registrar-sync:${INT}`, 'sweep');
    await expect(svc.sync(INT, 'u-1', { runId: 'run-q' })).rejects.toThrow(/already running/);
    expect(runs[0]).toMatchObject({ status: 'failed', error: expect.stringMatching(/already running/) });
  });

  it('lets two integrations claim one new hostname only once, even when they run at the same time', async () => {
    const rows: MonitoredDomain[] = [];
    const locks = advisoryLocks();
    const a = harness({ rows, cfDomains: [cf('shared.com')], locks });
    const b = harness({
      rows,
      cfDomains: [cf('shared.com')],
      locks,
      integrationId: 'int-2',
      accountId: 'acct-2',
      companyId: '00000000-0000-4000-8000-0000000000bb',
    });
    const [ra, rb] = await Promise.all([a.svc.sync(INT, null), b.svc.sync('int-2', null)]);
    expect(rows.filter((r) => r.hostname === 'shared.com')).toHaveLength(1);
    expect(ra.created + rb.created).toBe(1);
  });
});

describe('CloudflareRegistrarSyncService.enqueue', () => {
  it('writes a queued run and queues a manual job carrying it and who asked', async () => {
    const { svc, add, runs } = harness({ rows: [], cfDomains: [] });
    const res = await svc.enqueue(INT, 'u-1');
    expect(runs).toEqual([
      expect.objectContaining({ kind: 'manual', status: 'queued', triggeredBy: 'u-1' }),
    ]);
    expect(res).toEqual({ queued: true, runId: runs[0]!.id });
    expect(add).toHaveBeenCalledWith(
      'manual',
      { integrationId: INT, triggeredBy: 'u-1', runId: runs[0]!.id },
      expect.objectContaining({ jobId: `manual-domains-${runs[0]!.id}` }),
    );
  });

  it('refuses up front while a sync holds the lock, instead of queueing a job that fails unseen', async () => {
    const { svc, add, kv } = harness({ rows: [], cfDomains: [] });
    kv.set(`lock:cf-registrar-sync:${INT}`, 'running');
    await expect(svc.enqueue(INT, 'u-1')).rejects.toThrow(/already running/);
    expect(add).not.toHaveBeenCalled();
  });

  it('refuses while a run is still queued', async () => {
    const runs: SyncRun[] = [
      { id: 'run-q', integrationId: INT, kind: 'manual', status: 'queued', createdAt: new Date() },
    ];
    const { svc, add } = harness({ rows: [], cfDomains: [], runs });
    await expect(svc.enqueue(INT, 'u-1')).rejects.toThrow(/already running/);
    expect(add).not.toHaveBeenCalled();
  });

  it('marks the run failed when the job cannot be queued', async () => {
    const { svc, add, runs } = harness({ rows: [], cfDomains: [] });
    add.mockRejectedValueOnce(new Error('redis down'));
    await expect(svc.enqueue(INT, 'u-1')).rejects.toThrow('redis down');
    expect(runs[0]).toMatchObject({ status: 'failed', error: 'Could not queue the sync job.' });
  });

  it('settles a run abandoned by a dead worker so it no longer blocks', async () => {
    const runs: SyncRun[] = [
      {
        id: 'run-old',
        integrationId: INT,
        kind: 'manual',
        status: 'running',
        createdAt: new Date(Date.now() - 3 * 3_600_000),
      },
    ];
    const { svc, add } = harness({ rows: [], cfDomains: [], runs });
    await svc.enqueue(INT, 'u-1');
    expect(runs[0]).toMatchObject({ status: 'failed', error: expect.stringMatching(/Interrupted/) });
    expect(add).toHaveBeenCalledTimes(1);
  });
});

describe('CloudflareRegistrarSyncService.latestRun', () => {
  it('returns the newest run with its counts or error', async () => {
    const runs: SyncRun[] = [
      { id: 'r1', integrationId: INT, kind: 'scheduled', status: 'succeeded', createdAt: new Date(1000) },
      {
        id: 'r2',
        integrationId: INT,
        kind: 'manual',
        status: 'failed',
        createdAt: new Date(2000),
        error: 'boom',
      },
    ];
    const { svc } = harness({ rows: [], cfDomains: [], runs });
    await expect(svc.latestRun(INT)).resolves.toMatchObject({ id: 'r2', status: 'failed', error: 'boom' });
  });

  it('reports a run stuck past both leases as failed', async () => {
    const runs: SyncRun[] = [
      {
        id: 'r1',
        integrationId: INT,
        kind: 'manual',
        status: 'running',
        createdAt: new Date(Date.now() - 3 * 3_600_000),
      },
    ];
    const { svc } = harness({ rows: [], cfDomains: [], runs });
    await expect(svc.latestRun(INT)).resolves.toMatchObject({
      status: 'failed',
      error: expect.stringMatching(/Interrupted/),
    });
  });
});
