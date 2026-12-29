import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AuditLogService } from '../audit/audit.service.js';
import { FieldTypesRegistry } from '../field-types/field-types.registry.js';
import { integrationAssetExternalSource } from '../integrations/integration-asset-source.js';
import { RelationsService } from '../relations/relations.service.js';
import {
  createDisposableReconstructionDatabase,
  reconstructionDatabaseTemplate,
  type DisposableReconstructionDatabase,
} from '../integrations/reconstruction/reconstruction-test-database.js';
import { AssetsService, type IntegrationAssetWriteInput } from './assets.service.js';

// Disposable-database spec for legacy adoption (UniFi `devices` -> kind
// resources). Opt-in: WEAVESTREAM_RUN_DB_INTEGRATION_TESTS=1 and a dedicated
// weavestream_task11_* database in WEAVESTREAM_RECONSTRUCTION_TEST_DATABASE_URL.
// NOT RUN in the session that wrote it (no database on that box): compile-only
// until someone runs it against a throwaway database.

const dbUrl = process.env['WEAVESTREAM_RECONSTRUCTION_TEST_DATABASE_URL'];
const describeIfDb = dbUrl && process.env['WEAVESTREAM_RUN_DB_INTEGRATION_TESTS'] === '1' ? describe : describe.skip;

const ids = {
  actor: randomUUID(),
  companyA: randomUUID(),
  companyB: randomUUID(),
  integration: randomUUID(),
  mappingA: randomUUID(),
  mappingB: randomUUID(),
  layout: randomUUID(),
  macField: randomUUID(),
  devices: randomUUID(),
  switches: randomUUID(),
};
const ORG_A = randomUUID();
const ORG_B = randomUUID();
const EXTERNAL_SOURCE = integrationAssetExternalSource('unifi', ids.integration);
const MAC = 'AA:BB:CC:DD:EE:01';

describeIfDb('UniFi legacy adoption (disposable PostgreSQL)', () => {
  let database: DisposableReconstructionDatabase;
  let prisma: PrismaClient;
  let assets: AssetsService;

  beforeAll(async () => {
    const template = reconstructionDatabaseTemplate(dbUrl);
    database = await createDisposableReconstructionDatabase(template, `${process.pid}-${randomUUID()}`);
    prisma = database.prisma;
    await prisma.$connect();
    const audit = new AuditLogService(prisma as never);
    assets = new AssetsService(
      prisma as never,
      audit,
      new FieldTypesRegistry(),
      new RelationsService(prisma as never, audit),
      {} as never,
      { upsertAsset: jest.fn().mockResolvedValue(undefined) } as never,
      {} as never,
      {} as never,
      {} as never,
    );
  }, 120_000);

  beforeEach(async () => {
    await database.reset();
    await seed(prisma);
  }, 30_000);

  afterAll(async () => {
    await prisma.$disconnect();
    await database.drop();
  });

  it('adopts the legacy asset with the same MAC: one asset after the sync, id unchanged, fields updated', async () => {
    const legacy = await createLegacyBoundAsset(prisma, { mac: 'aa-bb-cc-dd-ee-01', externalId: `${ORG_A}:devices:sm-1`, name: 'Old name' });

    const result = await assets.writeFromIntegration(kindWrite({ mac: MAC, externalId: `${ORG_A}:devices-switches:net-1`, name: 'Core switch', adoptFrom: [ids.devices] }));

    expect(result).toMatchObject({ change: 'updated', targetId: legacy.id, reboundFromResource: true });
    expect(await prisma.asset.count({ where: { companyId: ids.companyA } })).toBe(1);
    const row = await prisma.asset.findUniqueOrThrow({ where: { id: legacy.id } });
    expect(row.name).toBe('Core switch');
    expect(row.externalId).toBe(`${ORG_A}:devices-switches:net-1`);
  });

  it('matches a mixed-case MAC written with colons against a dash-separated legacy value', async () => {
    const legacy = await createLegacyBoundAsset(prisma, { mac: 'Aa-Bb-Cc-Dd-Ee-01', externalId: `${ORG_A}:devices:sm-2`, name: 'Edge' });

    const result = await assets.writeFromIntegration(kindWrite({ mac: 'aa:bb:cc:dd:ee:01', externalId: `${ORG_A}:devices-switches:net-2`, name: 'Edge', adoptFrom: [ids.devices] }));

    expect(result).toMatchObject({ targetId: legacy.id, reboundFromResource: true });
  });

  it('does not adopt an asset of a different company with the same MAC', async () => {
    const otherCompany = await createLegacyBoundAsset(prisma, { mac: MAC, externalId: `${ORG_B}:devices:sm-9`, name: 'Other', companyId: ids.companyB, mappingId: ids.mappingB });

    const result = await assets.writeFromIntegration(kindWrite({ mac: MAC, externalId: `${ORG_A}:devices-switches:net-3`, name: 'Mine', adoptFrom: [ids.devices] }));

    expect(result.targetId).not.toBe(otherCompany.id);
    expect(result.reboundFromResource).toBeUndefined();
    expect(await prisma.asset.count({ where: { companyId: ids.companyA } })).toBe(1);
    expect((await prisma.asset.findUniqueOrThrow({ where: { id: otherCompany.id } })).name).toBe('Other');
  });

  it('skips and reports an ambiguous MAC (two same-MAC legacy assets) and creates nothing', async () => {
    await createLegacyBoundAsset(prisma, { mac: MAC, externalId: `${ORG_A}:devices:sm-10`, name: 'Dup 1' });
    await createLegacyBoundAsset(prisma, { mac: MAC, externalId: `${ORG_A}:devices:sm-11`, name: 'Dup 2' });

    const result = await assets.writeFromIntegration(kindWrite({ mac: MAC, externalId: `${ORG_A}:devices-switches:net-4`, name: 'Dup', adoptFrom: [ids.devices] }));

    expect(result).toMatchObject({ change: 'blocked', gap: { kind: 'ambiguous', details: { reasonCode: 'ambiguous_match' } } });
    expect(await prisma.asset.count({ where: { companyId: ids.companyA } })).toBe(2);
  });

  it('does not adopt while the legacy resource is enabled (no sibling ids passed): creates a second asset as today', async () => {
    const legacy = await createLegacyBoundAsset(prisma, { mac: MAC, externalId: `${ORG_A}:devices:sm-20`, name: 'Legacy' });

    const result = await assets.writeFromIntegration(kindWrite({ mac: MAC, externalId: `${ORG_A}:devices-switches:net-5`, name: 'Kind', adoptFrom: [] }));

    expect(result.targetId).not.toBe(legacy.id);
    expect(result.reboundFromResource).toBeUndefined();
    expect(await prisma.asset.count({ where: { companyId: ids.companyA } })).toBe(2);
  });

  it('does not adopt an archived asset', async () => {
    const legacy = await createLegacyBoundAsset(prisma, { mac: MAC, externalId: `${ORG_A}:devices:sm-30`, name: 'Archived', archivedAt: new Date('2026-12-01T00:00:00.000Z') });

    const result = await assets.writeFromIntegration(kindWrite({ mac: MAC, externalId: `${ORG_A}:devices-switches:net-6`, name: 'Fresh', adoptFrom: [ids.devices] }));

    expect(result.targetId).not.toBe(legacy.id);
    expect(result.reboundFromResource).toBeUndefined();
  });

  it('does not adopt an asset already bound under the kind resource', async () => {
    const legacy = await createLegacyBoundAsset(prisma, { mac: MAC, externalId: `${ORG_A}:devices:sm-40`, name: 'Taken' });
    await prisma.integrationSyncRecord.create({
      data: {
        integrationCompanyMappingId: ids.mappingA,
        resourceId: ids.switches,
        companyId: ids.companyA,
        targetKind: 'asset',
        assetId: legacy.id,
        externalId: `${ORG_A}:devices-switches:already`,
        lastSyncedAt: new Date(),
        lastSeenAt: new Date(),
        checksum: 'already-bound',
        state: 'active',
      },
    });

    const result = await assets.writeFromIntegration(kindWrite({ mac: MAC, externalId: `${ORG_A}:devices-switches:net-7`, name: 'Second', adoptFrom: [ids.devices] }));

    expect(result.targetId).not.toBe(legacy.id);
    expect(result.reboundFromResource).toBeUndefined();
  });

  it('is stable on the second sync: the same asset, no flip-flop, no duplicate', async () => {
    const legacy = await createLegacyBoundAsset(prisma, { mac: MAC, externalId: `${ORG_A}:devices:sm-50`, name: 'Stable' });
    const first = await assets.writeFromIntegration(kindWrite({ mac: MAC, externalId: `${ORG_A}:devices-switches:net-8`, name: 'Stable', adoptFrom: [ids.devices] }));
    expect(first.targetId).toBe(legacy.id);
    // The runner moves the legacy binding to the kind resource (same row), then its
    // upsert writes the provenance of the kind resource (ownership, resource key, id).
    const kindExternalId = `${ORG_A}:devices-switches:net-8`;
    await prisma.integrationSyncRecord.updateMany({
      where: { assetId: legacy.id, resourceId: ids.devices },
      data: {
        resourceId: ids.switches,
        externalId: kindExternalId,
        provenance: {
          ownership: 'breeze',
          state: 'active',
          integrationId: ids.integration,
          externalOrgId: ORG_A,
          resourceKey: 'devices-switches',
          externalId: kindExternalId,
        },
      },
    });

    const second = await assets.writeFromIntegration(kindWrite({
      mac: MAC,
      externalId: `${ORG_A}:devices-switches:net-8`,
      name: 'Stable',
      adoptFrom: [ids.devices],
      existingTargetId: legacy.id,
    }));

    expect(second).toMatchObject({ targetId: legacy.id, change: 'unchanged' });
    expect(second.reboundFromResource).toBeUndefined();
    expect(await prisma.asset.count({ where: { companyId: ids.companyA } })).toBe(1);
  });
});

function kindWrite(options: {
  mac: string;
  externalId: string;
  name: string;
  adoptFrom: string[];
  existingTargetId?: string | null;
}): IntegrationAssetWriteInput {
  return {
    companyId: ids.companyA,
    integrationId: ids.integration,
    integrationCompanyMappingId: ids.mappingA,
    resourceId: ids.switches,
    auditActorId: ids.actor,
    dryRun: false,
    externalId: options.externalId,
    externalSource: EXTERNAL_SOURCE,
    existingTargetId: options.existingTargetId ?? null,
    name: options.name,
    assetLayoutId: ids.layout,
    matchKeyFieldIds: [ids.macField],
    claimUnboundMatch: true,
    adoptFromResourceIds: options.adoptFrom,
    fieldValues: [{ targetFieldId: ids.macField, value: options.mac, syncDirection: 'source_wins' }],
    previousFieldChecksums: {},
  };
}

async function createLegacyBoundAsset(
  prisma: PrismaClient,
  options: {
    mac: string;
    externalId: string;
    name: string;
    companyId?: string;
    mappingId?: string;
    archivedAt?: Date;
  },
): Promise<{ id: string }> {
  const companyId = options.companyId ?? ids.companyA;
  const mappingId = options.mappingId ?? ids.mappingA;
  const asset = await prisma.asset.create({
    data: {
      companyId,
      assetLayoutId: ids.layout,
      name: options.name,
      externalId: options.externalId,
      externalSource: EXTERNAL_SOURCE,
      archivedAt: options.archivedAt ?? null,
      createdBy: ids.actor,
      updatedBy: ids.actor,
      fieldValues: { create: [{ companyId, assetFieldId: ids.macField, value: options.mac }] },
    },
    select: { id: true },
  });
  await prisma.integrationSyncRecord.create({
    data: {
      integrationCompanyMappingId: mappingId,
      resourceId: ids.devices,
      companyId,
      targetKind: 'asset',
      assetId: asset.id,
      externalId: options.externalId,
      lastSyncedAt: new Date(),
      lastSeenAt: new Date(),
      checksum: 'legacy-created',
      state: 'active',
    },
  });
  return asset;
}

async function seed(prisma: PrismaClient) {
  await prisma.user.create({ data: { id: ids.actor, email: 'unifi-adoption@example.test', name: 'UniFi adoption', role: 'SUPER_ADMIN' } });
  await prisma.company.createMany({ data: [
    { id: ids.companyA, name: 'Adoption Company A', slug: 'adoption-company-a' },
    { id: ids.companyB, name: 'Adoption Company B', slug: 'adoption-company-b' },
  ] });
  await prisma.assetLayout.create({ data: { id: ids.layout, name: 'Adoption Devices', slug: 'adoption-devices', icon: 'server', color: '#000000', createdBy: ids.actor } });
  await prisma.assetField.create({ data: { id: ids.macField, assetLayoutId: ids.layout, name: 'MAC address', slug: 'mac-address', fieldType: 'TEXT', position: 0, options: {} } });
  await prisma.integration.create({ data: { id: ids.integration, driver: 'unifi', name: 'Adoption UniFi', status: 'ACTIVE', config: {}, syncCron: '*/15 * * * *', createdBy: ids.actor } });
  await prisma.integrationResource.createMany({ data: [
    { id: ids.devices, integrationId: ids.integration, resourceKey: 'devices', enabled: false, targetKind: 'asset', assetLayoutId: ids.layout, targetConfig: {}, dependsOnResourceKeys: [] },
    { id: ids.switches, integrationId: ids.integration, resourceKey: 'devices-switches', enabled: true, targetKind: 'asset', assetLayoutId: ids.layout, targetConfig: {}, dependsOnResourceKeys: [] },
  ] });
  await prisma.integrationCompanyMapping.createMany({ data: [
    { id: ids.mappingA, integrationId: ids.integration, companyId: ids.companyA, externalOrgId: ORG_A, externalOrgName: 'Adoption A', createdBy: ids.actor },
    { id: ids.mappingB, integrationId: ids.integration, companyId: ids.companyB, externalOrgId: ORG_B, externalOrgName: 'Adoption B', createdBy: ids.actor },
  ] });
}
