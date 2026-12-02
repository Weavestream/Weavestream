import type { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AuditLogService } from '../audit/audit.service.js';
import { AssetsService } from '../assets/assets.service.js';
import { lockIdentityAssets, tryLockIdentityAsset } from '../assets/identity-lock.js';
import { FieldTypesRegistry } from '../field-types/field-types.registry.js';
import { IntegrationCompanyMappingService } from './company-mapping.service.js';
import { IntegrationCompanyMatchingService } from './company-matching.service.js';
import { IntegrationCompanyProfileService } from './company-profile-fill.service.js';
import { IntegrationDriverRegistry } from './drivers/integration-driver.registry.js';
import { IntegrationSyncRunnerService } from './integration-sync-runner.service.js';
import { AssetTargetWriter } from './reconstruction/asset-target.writer.js';
import { IntegrationCompletenessService } from './reconstruction/integration-completeness.service.js';
import { IntegrationProvenanceService } from './reconstruction/integration-provenance.service.js';
import {
  createDisposableReconstructionDatabase,
  reconstructionDatabaseTemplate,
  type DisposableReconstructionDatabase,
} from './reconstruction/reconstruction-test-database.js';

jest.mock('../uploads/uploads.service.js', () => ({ UploadsService: class UploadsService {} }));

/**
 * Real PostgreSQL: one person across Microsoft 365 and HaloPSA through the
 * real sync runner and asset writer, companies created from Halo clients
 * under a double submit, and the company profile fill after a person cleared
 * a field. Opt-in like the reconstruction suite: needs
 * WEAVESTREAM_RECONSTRUCTION_TEST_DATABASE_URL (a local, dedicated
 * weavestream_task11_* name); creates and drops its own database.
 */
const databaseUrl = process.env['WEAVESTREAM_RECONSTRUCTION_TEST_DATABASE_URL'];
const describeIfDb = databaseUrl ? describe : describe.skip;

const META = { ip: '127.0.0.1', userAgent: 'jest' };
const OID_1 = 'aaaaaaaa-1111-4222-8333-444444444444';
const OID_2 = 'bbbbbbbb-1111-4222-8333-444444444444';
const FACTS = ['name', 'email', 'phone', 'job_title', 'entra_object_id'] as const;
type DriverKey = 'microsoft-365' | 'halopsa';

describeIfDb('HaloPSA people, companies and profile fill (PostgreSQL)', () => {
  let database: DisposableReconstructionDatabase;
  let prisma: PrismaClient;
  let audit: AuditLogService;
  const registry = new IntegrationDriverRegistry();

  beforeAll(async () => {
    database = await createDisposableReconstructionDatabase(reconstructionDatabaseTemplate(databaseUrl), `halo-${process.pid}-${randomUUID()}`);
    prisma = database.prisma;
    audit = new AuditLogService(prisma as never);
  }, 120_000);

  afterAll(async () => {
    if (database) await database.drop();
  }, 30_000);

  async function seed() {
    const actor = await prisma.user.create({ data: { email: `${randomUUID()}@example.com`, name: 'Example Admin', role: 'SUPER_ADMIN' } });
    const slug = randomUUID();
    const company = await prisma.company.create({ data: { name: 'Example Co', slug } });
    const layout = await prisma.assetLayout.create({ data: { name: `People ${slug}`, slug: `people-${slug}`, icon: 'user', color: '#000000', createdBy: actor.id } });
    const fields = new Map<string, string>();
    for (const [position, fact] of FACTS.entries()) {
      const row = await prisma.assetField.create({ data: {
        assetLayoutId: layout.id, name: fact, slug: fact, position, options: {}, isPrimary: fact === 'name',
        fieldType: fact === 'email' ? 'EMAIL' : fact === 'phone' ? 'PHONE' : 'TEXT',
      } });
      fields.set(fact, row.id);
    }
    const sides = new Map<DriverKey, { integrationId: string; mappingId: string; resourceId: string }>();
    for (const driver of ['microsoft-365', 'halopsa'] as const) {
      const integration = await prisma.integration.create({ data: { driver, name: `${driver} ${slug}`, status: 'ACTIVE', config: {}, createdBy: actor.id } });
      const resource = await prisma.integrationResource.create({ data: {
        integrationId: integration.id, resourceKey: 'users', targetKind: 'asset', assetLayoutId: layout.id,
        targetConfig: {}, dependsOnResourceKeys: [], matchKeyFieldIds: [fields.get('email')!],
      } });
      await prisma.integrationFieldMapping.createMany({ data: FACTS.map((fact) => ({
        resourceId: resource.id, sourceField: fact, targetFieldId: fields.get(fact)!, syncDirection: 'source_wins' as const,
      })) });
      const mapping = await prisma.integrationCompanyMapping.create({ data: {
        integrationId: integration.id, companyId: company.id, externalOrgId: driver === 'halopsa' ? '101' : slug, createdBy: actor.id,
      } });
      sides.set(driver, { integrationId: integration.id, mappingId: mapping.id, resourceId: resource.id });
    }

    /** One real run of one resource, with the source's page supplied. */
    async function sync(driver: DriverKey, externalId: string, facts: Partial<Record<(typeof FACTS)[number], string>>) {
      const side = sides.get(driver)!;
      const run = await prisma.integrationSyncRun.create({ data: {
        integrationId: side.integrationId, kind: 'manual', mode: 'full', status: 'queued', dryRun: false, triggeredBy: actor.id,
      } });
      const snapshotAt = new Date().toISOString();
      const stub = {
        descriptor: registry.get(driver).descriptor,
        fetchRecords: async () => ({
          records: [{ externalId, displayName: facts.name ?? externalId, fields: facts, updatedAt: null }],
          hasMore: false, cursor: null, snapshotAt,
        }),
      };
      const assets = new AssetsService(
        prisma as never, audit, new FieldTypesRegistry(), {} as never, {} as never,
        { upsertAsset: async () => undefined } as never, {} as never, {} as never, {} as never,
      );
      const writer = new AssetTargetWriter(assets);
      const runner = new IntegrationSyncRunnerService(
        prisma as never,
        { values: { INTEGRATION_HTTP_TIMEOUT_MS: 5, INTEGRATION_HTTP_MAX_RETRIES: 0, INTEGRATION_HTTP_BACKOFF_MS: 0 } } as never,
        audit,
        { loadDriverContext: async () => ({ config: {}, secret: {}, integrationId: side.integrationId }) } as never,
        { get: () => stub, list: () => registry.list() } as never,
        { execute: async () => undefined } as never,
        { get: () => writer } as never,
        new IntegrationProvenanceService(prisma as never, audit),
        new IntegrationCompletenessService(prisma as never),
        new FieldTypesRegistry(),
      );
      const outcome = await runner.runMapping({
        syncRunId: run.id, integrationCompanyMappingId: side.mappingId, resourceId: side.resourceId, dryRun: false, actorId: actor.id, mode: 'full',
      });
      await prisma.integrationSyncRun.update({ where: { id: run.id }, data: { status: 'succeeded', finishedAt: new Date() } });
      expect(outcome).toMatchObject({ status: 'succeeded', totals: { errors: 0 } });
      return outcome;
    }
    const people = () => prisma.asset.findMany({ where: { companyId: company.id, archivedAt: null }, include: { fieldValues: true, integrationSyncRecords: true } });
    const value = (asset: Awaited<ReturnType<typeof people>>[number], fact: (typeof FACTS)[number]) =>
      asset.fieldValues.find((v) => v.assetFieldId === fields.get(fact))?.value;
    return { actor, company, sides, sync, people, value };
  }

  const M365 = { name: 'Alex M365', email: 'alex@example.com', job_title: 'Engineer', phone: '+442079460001', entra_object_id: OID_1 };
  const HALO = { name: 'Alex Halo', email: 'alex@example.com', phone: '+442079460002' };

  it.each([[true], [false]])('one email is one asset with two bindings; Microsoft 365 wins name and job title (Halo first: %s)', async (haloFirst) => {
    const w = await seed();
    const steps = [() => w.sync('microsoft-365', 'm1', M365), () => w.sync('halopsa', '501', HALO)];
    if (haloFirst) steps.reverse();
    for (let round = 0; round < 2; round += 1) for (const step of steps) await step();
    const [person, ...more] = await w.people();
    expect(more).toEqual([]);
    expect(person!.integrationSyncRecords.filter((r) => r.state === 'active')).toHaveLength(2);
    expect([w.value(person!, 'name'), w.value(person!, 'job_title'), w.value(person!, 'phone')]).toEqual(['Alex M365', 'Engineer', '+442079460001']);
  });

  it('a matching object id gives the phone to Halo; a second Halo user with that email is another person', async () => {
    const w = await seed();
    await w.sync('microsoft-365', 'm1', M365);
    await w.sync('halopsa', '501', { ...HALO, entra_object_id: OID_1 });
    const [joined] = await w.people();
    expect(w.value(joined!, 'phone')).toBe('+442079460002');

    // Halo already holds that person: 502 becomes its own asset and touches nothing else.
    await w.sync('halopsa', '502', { ...HALO, name: 'Someone Else', phone: '+442079460009', entra_object_id: OID_2 });
    const people = await w.people();
    expect(people).toHaveLength(2);
    const first = people.find((p) => p.id === joined!.id)!;
    expect(['name', 'job_title', 'phone', 'entra_object_id'].map((f) => w.value(first, f as (typeof FACTS)[number]))).toEqual(['Alex M365', 'Engineer', '+442079460002', OID_1]);
    const second = people.find((p) => p.id !== joined!.id)!;
    expect(second.integrationSyncRecords).toHaveLength(1);
    expect(w.value(second, 'entra_object_id')).toBe(OID_2);
  });

  it('a different object id is a conflict that writes nothing', async () => {
    const w = await seed();
    await w.sync('microsoft-365', 'm1', M365);
    const [before] = await w.people();
    const outcome = await w.sync('halopsa', '501', { ...HALO, entra_object_id: OID_2 });
    expect(outcome.conflicts).toEqual([expect.objectContaining({ kind: 'identity_conflict' })]);
    const [person, ...more] = await w.people();
    expect(more).toEqual([]);
    expect(person!.updatedAt).toEqual(before!.updatedAt);
    expect(FACTS.map((fact) => w.value(person!, fact))).toEqual(FACTS.map((fact) => w.value(before!, fact)));
    expect(person!.integrationSyncRecords).toHaveLength(1);
  });

  it('two integrations that send different object ids at once never both write to the asset', async () => {
    for (let round = 0; round < 10; round += 1) {
      const w = await seed();
      await w.sync('microsoft-365', 'm1', { name: 'Alex M365', email: 'alex@example.com' });
      await w.sync('halopsa', '501', HALO);
      const m365 = { ...M365, entra_object_id: OID_1 };
      const halo = { ...HALO, entra_object_id: OID_2 };
      const outcomes = await Promise.all([w.sync('microsoft-365', 'm1', m365), w.sync('halopsa', '501', halo)]);
      const [person, ...more] = await w.people();
      expect(more).toEqual([]);
      // Microsoft 365 second: Halo's id was unproven and left nothing. Halo second: a conflict.
      expect(w.value(person!, 'entra_object_id')).toBe(OID_1);
      // Halo filled the empty phone when it joined; Microsoft 365's replaces it in either order.
      expect(w.value(person!, 'phone')).toBe('+442079460001');
      expect(outcomes[0]!.conflicts.filter((c) => c.kind === 'identity_conflict')).toEqual([]);
      // Whichever came first, the next Halo run reports it and writes nothing.
      const next = await w.sync('halopsa', '501', { ...halo, name: 'Not Alex', phone: '+442079460009' });
      expect(next.conflicts.filter((c) => c.kind === 'identity_conflict')).toHaveLength(1);
      const [after] = await w.people();
      expect([w.value(after!, 'name'), w.value(after!, 'entra_object_id')]).toEqual(['Alex M365', OID_1]);
      expect(w.value(after!, 'phone')).toBe('+442079460001');
      expect(after!.integrationSyncRecords.filter((r) => r.state === 'active')).toHaveLength(1);
    }
  });

  it('two integrations that create the same new person at once end as one asset with two bindings', async () => {
    for (let round = 0; round < 10; round += 1) {
      const w = await seed();
      await Promise.all([w.sync('microsoft-365', 'm1', M365), w.sync('halopsa', '501', { ...HALO, email: 'ALEX@example.com' })]);
      const [person, ...more] = await w.people();
      expect(more).toEqual([]);
      expect(person!.integrationSyncRecords.filter((r) => r.state === 'active')).toHaveLength(2);
    }
  });

  it('identity locks: pages wait in one sorted order, and a late lock never waits', async () => {
    const w = await seed();
    for (const n of [1, 2, 3]) await w.sync('microsoft-365', `m${n}`, { name: `Person ${n}`, email: `p${n}@example.com` });
    const side = w.sides.get('microsoft-365')!;
    const records = await prisma.integrationSyncRecord.findMany({ where: { integrationCompanyMappingId: side.mappingId, companyId: w.company.id } });
    const externalIds = records.map((r) => r.externalId);
    const page = (ids: string[]) => ({
      companyId: w.company.id, integrationCompanyMappingId: side.mappingId, resourceId: side.resourceId,
      externalIds: ids, matchKeys: [],
    });
    // Opposite record order, many times over, at the same time: no deadlock.
    await Promise.all(Array.from({ length: 20 }, (_, i) => prisma.$transaction(
      (tx) => lockIdentityAssets(tx, page(i % 2 ? externalIds : [...externalIds].reverse())), { timeout: 30_000, maxWait: 30_000 },
    )));
    const assetId = records[0]!.assetId!;
    await prisma.$transaction(async (holder) => {
      await lockIdentityAssets(holder, page(externalIds));
      // Held by this transaction: at once. Held by another: refused, not awaited.
      await expect(tryLockIdentityAsset(holder, assetId)).resolves.toBe('held');
      await expect(prisma.$transaction((tx) => tryLockIdentityAsset(tx, assetId))).resolves.toBe('busy');
    }, { timeout: 30_000 });
    await expect(prisma.$transaction((tx) => tryLockIdentityAsset(tx, assetId))).resolves.toBe('acquired');
  });

  it('a concurrent double submit creates each company once, with its mapping, and leaves no orphan', async () => {
    const w = await seed();
    const integrationId = w.sides.get('halopsa')!.integrationId;
    const suffix = randomUUID().slice(0, 8);
    const orgs = Array.from({ length: 5 }, (_, i) => ({ externalId: String(9000 + i), name: `Double Submit ${suffix} ${i}` }));
    const driver = { key: 'halopsa', descriptor: { capabilities: { listSourceOrgs: true, matchSuggestions: true } }, listSourceOrgs: async () => orgs };
    const service = new IntegrationCompanyMatchingService(
      prisma as never,
      { loadDriverContext: async () => ({ config: {}, secret: {}, integrationId }) } as never,
      { kindOf: () => 'pull', get: () => driver } as never,
      new IntegrationCompanyMappingService(prisma as never, audit, { can: async () => ({ allowed: true }) } as never),
      { supports: () => false } as never,
      audit,
      { values: {} } as never,
    );
    const submit = () => service.createFromSource(w.actor as never, integrationId, { externalOrgIds: orgs.map((o) => o.externalId), confirm: true }, META);
    const results = await Promise.all([submit(), submit()]);

    expect(results.reduce((n, r) => n + r.created, 0)).toBe(orgs.length);
    expect(results.reduce((n, r) => n + r.skipped.length, 0)).toBe(orgs.length);
    const companies = await prisma.company.findMany({
      where: { name: { startsWith: `Double Submit ${suffix}` } },
      include: { integrationMappings: true },
    });
    expect(companies).toHaveLength(orgs.length);
    expect(companies.map((c) => c.integrationMappings.length)).toEqual(orgs.map(() => 1));
    const created = await prisma.auditLog.count({ where: { action: 'company.create', companyId: { in: companies.map((c) => c.id) } } });
    expect(created).toBe(orgs.length);
  });

  it('profile fill fills once, and leaves a field a person cleared empty', async () => {
    const w = await seed();
    const side = w.sides.get('halopsa')!;
    // The fill is opt-in per mapping.
    await prisma.integrationCompanyMapping.updateMany({ where: { id: side.mappingId, companyId: w.company.id }, data: { profileFillEnabled: true } });
    const service = new IntegrationCompanyProfileService(prisma as never, {} as never, registry, audit, { values: {} } as never);
    const apply = (phone: string) => service.apply(side.mappingId, w.company.id, side.integrationId, { phone, city: 'Example Town' }, w.actor.id);
    await expect(apply('+442079460000')).resolves.toEqual({ written: ['phone', 'city'], keptManual: [] });
    await prisma.company.update({ where: { id: w.company.id }, data: { phone: null } });
    for (const phone of ['+442079460000', '+442079461111']) {
      await expect(apply(phone)).resolves.toEqual({ written: [], keptManual: ['phone'] });
    }
    await expect(prisma.company.findUniqueOrThrow({ where: { id: w.company.id } })).resolves.toMatchObject({ phone: null, city: 'Example Town' });
  });
});
