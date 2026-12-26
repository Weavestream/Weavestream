import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { runWithTenantContext } from '@weavestream/shared/server';
import { AuditLogService } from '../../audit/audit.service.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { IntegrationDriverRegistry } from '../drivers/integration-driver.registry.js';
import { IntegrationsService } from '../integrations.service.js';
import { CloudflareRegistrarSyncService, lockDomainHostname } from './cloudflare-registrar-sync.service.js';

/**
 * Real-PostgreSQL proof of what the mocked specs cannot show: the row locks
 * between a settings save and a running sync, the company scope of the write
 * that clears pending archives, which tenants still count as connected, and
 * the rollback when an audit entry fails.
 * Each side of a race has its own client, so its own connection.
 */
const describeDb =
  process.env.WEAVESTREAM_RUN_DB_INTEGRATION_TESTS === '1' ? describe : describe.skip;

const HOUR = 3_600_000;
const META = { ip: '127.0.0.1', userAgent: 'jest' };
const ACTOR = { id: null } as never;

/** Resolves when `open()` is called; holds a transaction at a chosen step. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

/** Everything but the date, so that only the clock is faked and the database client keeps working. */
const REAL_TIMERS = [
  'hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate',
  'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout',
] as const;

/** Whether `p` is still waiting after a moment, here on a lock. */
const waits = (p: Promise<unknown>) =>
  Promise.race([p.then(() => false), new Promise<boolean>((r) => setTimeout(() => r(true), 300))]);

describeDb('Cloudflare archive setting on PostgreSQL', () => {
  const db = new PrismaService();
  const syncDb = new PrismaService();
  const audit = new AuditLogService(db);
  const env = {
    values: {
      INTEGRATION_SYNC_DEFAULT_CRON: 'off',
      INTEGRATION_HTTP_TIMEOUT_MS: 1000,
      INTEGRATION_HTTP_MAX_RETRIES: 0,
      INTEGRATION_HTTP_BACKOFF_MS: 0,
    },
  } as never;
  const plain = { encrypt: (s: string) => s, decrypt: (s: string) => s } as never;
  const registry = new IntegrationDriverRegistry();
  const service = (client: PrismaService) =>
    new IntegrationsService(
      client, plain, audit, registry, env, { refreshFor: jest.fn() } as never, {} as never, {} as never,
    );
  const integrations = service(db);
  /**
   * Cloudflare lists nothing: every synced domain is gone. A run has read the
   * settings when it asks, and has written no domain yet, so a race starts here.
   */
  const listed = jest.fn(async (): Promise<never[]> => []);
  const sync = new CloudflareRegistrarSyncService(
    syncDb,
    service(syncDb),
    { getSecurity: () => ({ listRegistrarDomains: listed }) } as never,
    new AuditLogService(syncDb),
    env,
    { client: { set: async () => 'OK', exists: async () => 0, eval: async () => 1 } } as never,
    { get: () => ({ add: jest.fn() }), enqueueDomainCheck: jest.fn() } as never,
  );

  const home = randomUUID();
  const client = randomUUID();
  const companies = [home, client];
  let id: string;
  const providers: string[] = [];

  const config = (on: boolean) => ({
    accountId: 'acct', domainsCompanySlug: home, domainsCompanyId: home, autoArchiveExpiredDomains: on,
  });
  const save = (on: boolean) => integrations.update(ACTOR, id, { config: config(on) }, META);
  const domain = (hostname: string, p: Partial<Prisma.MonitoredDomainUncheckedCreateInput> = {}) =>
    db.monitoredDomain.create({
      data: {
        companyId: home, hostname, source: 'CLOUDFLARE', integrationId: id, cloudflareAccountId: 'acct',
        registrarStatuses: ['expired'], ...p,
      },
    });
  const pending = () => ({
    registrarMissingSince: new Date(Date.now() - 13 * HOUR),
    registrarArchiveAfter: new Date(Date.now() - HOUR),
  });
  const read = (row: { id: string }) => db.monitoredDomain.findUniqueOrThrow({ where: { id: row.id } });
  /** A sync that has read the settings, and a save after it that has written but not committed. */
  const saveDuringSync = async (on: boolean) => {
    const asked = gate();
    const answer = gate();
    const written = gate();
    const commit = gate();
    listed.mockImplementationOnce(async () => {
      asked.open();
      await answer.opened;
      return [];
    });
    const log = audit.logChangeWithClient.bind(audit);
    jest.spyOn(audit, 'logChangeWithClient').mockImplementationOnce(async (tx, entry) => {
      written.open();
      await commit.opened;
      return log(tx, entry);
    });
    const running = sync.sync(id, null);
    await asked.opened;
    const saving = save(on);
    await written.opened;
    answer.open();
    return { running, saving, commit: commit.open };
  };
  const auditRows = (action: string) =>
    db.auditLog.findMany({ where: { entityId: id, action }, orderBy: { createdAt: 'asc' } });

  beforeAll(async () => {
    await db.company.createMany({ data: companies.map((c) => ({ id: c, name: 'Archive test', slug: c })) });
  });

  beforeEach(async () => {
    const created = await integrations.create(
      ACTOR,
      { driver: 'cloudflare', name: 'CF', status: 'ACTIVE', config: config(true), secret: { apiToken: 'test-token' } },
      META,
    );
    id = created.id;
  });

  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    await db.monitoredDomain.deleteMany({ where: { companyId: { in: companies } } });
    await db.integration.deleteMany({ where: { id: { in: [id, ...providers.splice(0)] } } });
  });

  afterAll(async () => {
    await db.company.deleteMany({ where: { id: { in: companies } } });
    await db.$disconnect();
    await syncDb.$disconnect();
  });

  it('turning the setting off clears the dates in every company, also outside the scope of the actor', async () => {
    const rows = [await domain('a.com', pending()), await domain('b.com', { ...pending(), companyId: client })];
    const limited = { userId: randomUUID(), isSuperAdmin: false, globalAccess: 'NONE', allowedCompanyIds: [home] };

    await runWithTenantContext(limited as never, () => save(true));
    expect((await read(rows[1]!)).registrarArchiveAfter).toBeInstanceOf(Date);

    await runWithTenantContext(limited as never, () => save(false));
    for (const row of rows) {
      expect(await read(row)).toMatchObject({
        archivedAt: null, registrarMissingSince: row.registrarMissingSince, registrarArchiveAfter: null,
      });
    }

    // On again before the next sync: both count as already missing.
    await save(true);
    await expect(sync.sync(id, null)).resolves.toMatchObject({ archived: 0, missing: 0 });
    for (const row of rows) expect((await read(row)).archivedAt).toBeNull();
  });

  it('a save that turns the setting off waits for a date being written, then clears it', async () => {
    const row = await domain('a.com');
    const written = gate();
    const commit = gate();
    type Work = (tx: Prisma.TransactionClient) => Promise<unknown>;
    const transact = syncDb.$transaction.bind(syncDb) as (fn: Work) => Promise<unknown>;
    let date: Date | null = null;
    listed.mockImplementationOnce(async () => {
      jest.spyOn(syncDb, '$transaction').mockImplementationOnce(((fn: Work) =>
        transact(async (tx) => {
          const outcome = await fn(tx);
          date = (await tx.monitoredDomain.findUniqueOrThrow({ where: { id: row.id } })).registrarArchiveAfter;
          written.open();
          await commit.opened;
          return outcome;
        })) as never);
      return [];
    });

    const running = sync.sync(id, null);
    await written.opened;
    expect(date).toBeInstanceOf(Date);
    const saving = save(false);
    expect(await waits(saving)).toBe(true);
    commit.open();
    await expect(running).resolves.toMatchObject({ missing: 1 });
    await saving;
    expect((await read(row)).registrarArchiveAfter).toBeNull();
  });

  it('a first miss waits for a save that turns the setting on, and is left to the next run', async () => {
    await save(false);
    const row = await domain('a.com');
    const { running, commit, saving } = await saveDuringSync(true);
    expect(await waits(running)).toBe(true);
    commit();
    await saving;
    await expect(running).resolves.toMatchObject({ missing: 0, skipped: 1 });
    expect((await read(row)).registrarMissingSince).toBeNull();

    await expect(sync.sync(id, null)).resolves.toMatchObject({ missing: 1, skipped: 0 });
    expect((await read(row)).registrarArchiveAfter).toBeInstanceOf(Date);
  });

  it('keeps a domain of a connected tenant, also while it is paused, and archives it 12 hours after a disconnect', async () => {
    const start = Date.now();
    jest.useFakeTimers({ now: start, doNotFake: [...REAL_TIMERS] });
    const at = (hours: number) => new Date(start + hours * HOUR);
    const syncAt = (hours: number) => {
      jest.setSystemTime(at(hours));
      return sync.sync(id, null);
    };
    const provider = await db.integration.create({
      data: {
        driver: 'google-workspace', name: randomUUID(), status: 'PAUSED',
        connections: { create: { id: randomUUID(), externalOrgId: 'C01', secretCiphertext: 'x', status: 'needs_reconnect' } },
        companyMappings: { create: { companyId: home, externalOrgId: 'C01', enabled: false } },
      },
    });
    providers.push(provider.id);
    const listing = { workspaceIntegrationId: provider.id, workspaceRole: 'PRIMARY' as const };
    const row = await domain('a.com', listing);
    // The tenant is not mapped to this company, so it does not protect the domain.
    const elsewhere = await domain('b.com', { ...listing, companyId: client });

    await expect(syncAt(0)).resolves.toMatchObject({ archived: 0, missing: 2 });
    await expect(syncAt(12)).resolves.toMatchObject({ archived: 1, missing: 0 });
    expect((await read(elsewhere)).archivedAt).toEqual(at(12));
    expect(await read(row)).toMatchObject({
      archivedAt: null, registrarMissingSince: at(0), registrarArchiveAfter: at(24),
    });

    await db.integrationConnection.deleteMany({ where: { integrationId: provider.id } });
    await expect(syncAt(23)).resolves.toMatchObject({ archived: 0, missing: 0 });
    await expect(syncAt(24)).resolves.toMatchObject({ archived: 1, missing: 0 });
    expect(await read(row)).toMatchObject({
      archivedAt: at(24), registrarMissingSince: at(0), registrarArchiveAfter: null,
    });
  });

  it.each([
    ['writes no date', {}],
    ['does not archive', pending()],
  ])('a sync that read the setting before it was turned off %s after it', async (_name, fields) => {
    const row = await domain('a.com', fields);
    const { running, commit, saving } = await saveDuringSync(false);
    expect(await waits(running)).toBe(true);
    commit();
    await saving;
    await expect(running).resolves.toMatchObject({ archived: 0, missing: 0, skipped: 1 });
    expect(await read(row)).toMatchObject({ archivedAt: null, registrarArchiveAfter: null });
  });

  it('an archive waits for a sync that is verifying the domain, and leaves it listed', async () => {
    const row = await domain('a.com', pending());
    const verified = gate();
    const commit = gate();
    const verifying = db.$transaction(async (tx) => {
      await lockDomainHostname(tx, 'a.com');
      verified.open();
      await commit.opened;
      await tx.monitoredDomain.updateMany({
        where: { id: row.id, companyId: home }, data: { workspaceIntegrationId: id, workspaceRole: 'PRIMARY' },
      });
    });
    await verified.opened;
    const running = sync.sync(id, null);
    expect(await waits(running)).toBe(true);
    commit.open();
    await verifying;
    await expect(running).resolves.toMatchObject({ archived: 0, skipped: 1 });
    expect((await read(row)).archivedAt).toBeNull();
  });

  it('archives a due domain and keeps the audit entry with it', async () => {
    const row = await domain('a.com', { ...pending(), companyId: client });
    await expect(sync.sync(id, null)).resolves.toMatchObject({ archived: 1 });
    expect((await read(row)).archivedAt).toBeInstanceOf(Date);
    await expect(db.auditLog.count({ where: { entityId: row.id, action: 'domain.archive', companyId: client } })).resolves.toBe(1);
  });

  it('a failed audit entry rolls back a create and an update', async () => {
    // Its own name: other suites add and remove integrations in the same database.
    const name = `CF ${randomUUID()}`;
    jest.spyOn(audit, 'logWithClient').mockRejectedValue(new Error('audit down'));
    await expect(
      integrations.create(
        ACTOR,
        { driver: 'cloudflare', name, status: 'ACTIVE', config: config(true), secret: { apiToken: 'test-token' } },
        META,
      ),
    ).rejects.toThrow('audit down');
    await expect(db.integration.count({ where: { name } })).resolves.toBe(0);

    const row = await domain('a.com', pending());
    await expect(
      integrations.update(ACTOR, id, { name: 'Renamed', config: config(false), secret: { apiToken: 'other' } }, META),
    ).rejects.toThrow('audit down');
    await expect(
      db.integration.findUniqueOrThrow({ where: { id }, include: { secret: true } }),
    ).resolves.toMatchObject({ name: 'CF', config: config(true), secret: { ciphertext: JSON.stringify({ apiToken: 'test-token' }) } });
    expect((await read(row)).registrarArchiveAfter).toEqual(row.registrarArchiveAfter);
  });

  it('records the setting on create and on each change, and nothing for a save that changes nothing', async () => {
    await save(true);
    await save(false);
    const [created] = await auditRows('integration.create');
    expect(created!.after).toMatchObject({ autoArchiveExpiredDomains: true });
    expect(created!.after).not.toHaveProperty('config');
    const updates = await auditRows('integration.update');
    expect(updates.map(({ before, after }) => ({ before, after }))).toEqual([
      { before: { config: config(true) }, after: { config: config(false) } },
    ]);
  });
});
