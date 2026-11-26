import { PrismaService } from '../prisma/prisma.service.js';
import { pruneAssetVersions } from './asset-versions-retention.js';
import { enforceVersionCap } from './asset-versions.js';
import { AssetsService } from './assets.service.js';
import { FieldTypesRegistry } from '../field-types/field-types.registry.js';

/**
 * DB-backed proof of the SQL that mocks cannot check: FK cascade on purge,
 * the JSONB key removal used by redaction, and the retention prune that
 * keeps the first and latest version. Opt-in via
 * `WEAVESTREAM_RUN_DB_INTEGRATION_TESTS=1` (same gating as the other
 * `*.db.spec.ts`). NOT run in the sandbox this was written in (no Docker).
 */
const describeIfDb =
  process.env.WEAVESTREAM_RUN_DB_INTEGRATION_TESTS === '1' ? describe : describe.skip;

const COMPANY = 'cb200000-0000-4000-8000-00000000c001';
const LAYOUT = 'cb200000-0000-4000-8000-00000000d001';
const ASSET = 'cb200000-0000-4000-8000-00000000b001';
const FIELD = 'cb200000-0000-4000-8000-00000000f001';

describeIfDb('asset_versions (DB integration)', () => {
  const prisma = new PrismaService();

  beforeAll(async () => {
    await prisma.$connect();
    await prisma.company.create({ data: { id: COMPANY, name: 'Versions Spec Co', slug: 'versions-spec' } });
    await prisma.assetLayout.create({
      data: { id: LAYOUT, name: 'Versions Spec', slug: 'versions-spec', icon: 'dns', color: '#0d7d72' },
    });
    await prisma.asset.create({
      data: { id: ASSET, companyId: COMPANY, assetLayoutId: LAYOUT, name: 'Spec asset' },
    });
    const old = new Date('2020-01-01T00:00:00.000Z');
    for (let version = 1; version <= 4; version += 1) {
      await prisma.assetVersion.create({
        data: {
          assetId: ASSET,
          companyId: COMPANY,
          version,
          name: 'Spec asset',
          fieldValues: { [FIELD]: `secret-${version}`, other: 'keep' },
          createdAt: old,
        },
      });
    }
  });

  afterAll(async () => {
    await prisma.asset.deleteMany({ where: { companyId: COMPANY } });
    await prisma.assetLayout.deleteMany({ where: { id: LAYOUT } });
    await prisma.company.deleteMany({ where: { id: COMPANY } });
    await prisma.$disconnect();
  });

  it('the retention prune keeps the first and latest version of the asset', async () => {
    const dry = await pruneAssetVersions(prisma, { olderThanDays: 30, dryRun: true });
    expect(dry.eligible).toBeGreaterThanOrEqual(2);
    // The prune spans every tenant, so it runs in a transaction that is rolled
    // back: history outside this spec's fixtures is never deleted.
    const ROLLBACK = new Error('rollback');
    let left: number[] = [];
    await prisma
      .$transaction(async (tx) => {
        await pruneAssetVersions(tx, { olderThanDays: 30, dryRun: false });
        const rows = await tx.assetVersion.findMany({
          where: { assetId: ASSET, companyId: COMPANY },
          orderBy: { version: 'asc' },
          select: { version: true },
        });
        left = rows.map((v) => v.version);
        throw ROLLBACK;
      })
      .catch((err: unknown) => {
        if (err !== ROLLBACK) throw err;
      });
    expect(left).toEqual([1, 4]);
    expect(await prisma.assetVersion.count({ where: { assetId: ASSET, companyId: COMPANY } })).toBe(4);
  });

  it('the batched prune deletes in bounded steps and ends with the same result', async () => {
    const ROLLBACK = new Error('rollback');
    const steps: number[] = [];
    let left: number[] = [];
    await prisma
      .$transaction(async (tx) => {
        for (;;) {
          const r = await pruneAssetVersions(tx, { olderThanDays: 30, dryRun: false, limit: 1 });
          steps.push(r.deleted);
          if (r.eligible === 0) break;
        }
        const rows = await tx.assetVersion.findMany({
          where: { assetId: ASSET, companyId: COMPANY },
          orderBy: { version: 'asc' },
          select: { version: true },
        });
        left = rows.map((v) => v.version);
        throw ROLLBACK;
      })
      .catch((err: unknown) => {
        if (err !== ROLLBACK) throw err;
      });
    expect(steps.every((n) => n <= 1)).toBe(true);
    expect(left).toEqual([1, 4]);
  });

  it('the per-asset cap keeps the first version and the newest cap - 1, in one statement', async () => {
    const ROLLBACK = new Error('rollback');
    let deleted = -1;
    let none = -1;
    let left: number[] = [];
    await prisma
      .$transaction(async (tx) => {
        none = await enforceVersionCap(tx, COMPANY, ASSET, 4);
        deleted = await enforceVersionCap(tx, COMPANY, ASSET, 2);
        const rows = await tx.assetVersion.findMany({
          where: { assetId: ASSET, companyId: COMPANY },
          orderBy: { version: 'asc' },
          select: { version: true },
        });
        left = rows.map((v) => v.version);
        throw ROLLBACK;
      })
      .catch((err: unknown) => {
        if (err !== ROLLBACK) throw err;
      });
    expect(none).toBe(0);
    expect(deleted).toBe(2);
    expect(left).toEqual([1, 4]);
  });

  it('field redaction through the service also scrubs a name copy that outlived the field', async () => {
    const asset2 = 'cb200000-0000-4000-8000-00000000b002';
    await prisma.assetField.create({
      data: { id: FIELD, assetLayoutId: LAYOUT, name: 'Secret', slug: 'secret', fieldType: 'TEXT', position: 0 },
    });
    await prisma.asset.create({
      data: { id: asset2, companyId: COMPANY, assetLayoutId: LAYOUT, name: 'value-1' },
    });
    const rows = [
      { version: 1, name: 'value-1', fieldValues: { [FIELD]: 'value-1' } },
      // The field was cleared, the derived name kept: a copy with no key.
      { version: 2, name: 'value-1', fieldValues: {} },
      { version: 3, name: 'Renamed', fieldValues: { other: 'keep' } },
    ];
    for (const r of rows) {
      await prisma.assetVersion.create({ data: { assetId: asset2, companyId: COMPANY, ...r } });
    }
    const audit = { log: jest.fn(), logWithClient: jest.fn() };
    const service = new AssetsService(
      prisma, audit as never, new FieldTypesRegistry() as never,
      {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    );
    const out = await service.redactVersions(
      { id: 'cb200000-0000-4000-8000-0000000000a1', role: 'SUPER_ADMIN' } as never,
      COMPANY,
      asset2,
      { fieldId: FIELD },
      { ip: null, userAgent: null } as never,
    );
    expect(out).toEqual({ versionsRedacted: 1 });
    const after = await prisma.assetVersion.findMany({
      where: { assetId: asset2, companyId: COMPANY },
      orderBy: { version: 'asc' },
    });
    expect(after.map((v) => v.name)).toEqual(['', '', 'Renamed']);
    expect(after[0]!.redactedFields.sort()).toEqual([FIELD, 'name'].sort());
    expect(after[1]!.redactedFields).toEqual(['name']);
    expect(after[2]!.redactedAt).toBeNull();
    expect(JSON.stringify(after)).not.toContain('value-1');
    expect(audit.logWithClient.mock.calls[0]![1].after).toMatchObject({ versionsRedacted: 1, namesRedacted: 2 });
  });

  it('field redaction matches a numeric name as JavaScript derived it, not as Postgres prints it', async () => {
    const asset3 = 'cb200000-0000-4000-8000-00000000b003';
    await prisma.asset.create({
      data: { id: asset3, companyId: COMPANY, assetLayoutId: LAYOUT, name: '1e-7' },
    });
    for (const r of [
      { version: 1, name: '1e-7', fieldValues: { [FIELD]: 1e-7 } },
      { version: 2, name: 'Renamed', fieldValues: {} },
    ]) {
      await prisma.assetVersion.create({ data: { assetId: asset3, companyId: COMPANY, ...r } });
    }
    // The mismatch the typed read avoids: text extraction prints the number differently.
    const printed = await prisma.$queryRaw<Array<{ t: string }>>`SELECT field_values ->> ${FIELD}::text AS t
      FROM asset_versions WHERE asset_id = ${asset3}::uuid AND version = 1`;
    expect(printed[0]!.t).not.toBe('1e-7');
    const audit = { log: jest.fn(), logWithClient: jest.fn() };
    const service = new AssetsService(
      prisma, audit as never, new FieldTypesRegistry() as never,
      {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    );
    await service.redactVersions(
      { id: 'cb200000-0000-4000-8000-0000000000a1', role: 'SUPER_ADMIN' } as never,
      COMPANY,
      asset3,
      { fieldId: FIELD },
      { ip: null, userAgent: null } as never,
    );
    const after = await prisma.assetVersion.findMany({
      where: { assetId: asset3, companyId: COMPANY },
      orderBy: { version: 'asc' },
    });
    expect(after.map((v) => v.name)).toEqual(['', 'Renamed']);
  });

  it('removes a JSON key from every version of the asset only', async () => {
    const n = await prisma.$executeRaw`UPDATE asset_versions
      SET field_values = field_values - ${FIELD}::text, redacted_at = now()
      WHERE asset_id = ${ASSET}::uuid AND company_id = ${COMPANY}::uuid
        AND jsonb_exists(field_values, ${FIELD}::text)`;
    expect(n).toBe(4);
    const rows = await prisma.assetVersion.findMany({ where: { assetId: ASSET, companyId: COMPANY } });
    for (const r of rows) {
      expect(r.fieldValues).toEqual({ other: 'keep' });
      expect(r.redactedAt).not.toBeNull();
    }
  });

  it('purging the asset cascades its versions', async () => {
    await prisma.asset.delete({ where: { id: ASSET } });
    const left = await prisma.assetVersion.count({ where: { assetId: ASSET, companyId: COMPANY } });
    expect(left).toBe(0);
  });
});
