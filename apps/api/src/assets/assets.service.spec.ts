import { randomBytes } from 'node:crypto';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import {
  AssetsService,
  classifyIntegrationAssetChange,
  exportCellText,
  rowHasTag,
} from './assets.service.js';
import { FieldTypesRegistry } from '../field-types/field-types.registry.js';

/**
 * Focused unit test for the FILE-field upload backfill that runs
 * inside the asset write transaction. The dropzone on the new-asset
 * form calls `upload.init` with no `assetId` (the asset doesn't exist
 * yet), which leaves the upload row with `attached_to_id = null`. The
 * helper is responsible for patching those rows once the asset save
 * commits so the photos gallery can deep-link back to the asset.
 *
 * We exercise the private helper directly via a typed escape hatch
 * rather than spinning up the whole AssetsService dependency graph
 * (audit / search-index / relations / passwords / stars / tags), since
 * the helper itself only depends on a Prisma TransactionClient.
 */
describe('AssetsService.linkFileFieldUploadsToAsset', () => {
  type Tx = { upload: { updateMany: jest.Mock }; $executeRaw: jest.Mock };

  function makeService(): {
    service: AssetsService;
    updateMany: jest.Mock;
    tx: Tx;
  } {
    const updateMany = jest.fn().mockResolvedValue({ count: 0 });
    // The shared lock that orders the save against upload confirmation.
    const tx: Tx = { upload: { updateMany }, $executeRaw: jest.fn().mockResolvedValue(1) };
    const service = new AssetsService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    return { service, updateMany, tx };
  }

  function fileField(slug: string) {
    return {
      id: `field-${slug}`,
      slug,
      fieldType: 'FILE',
      archivedAt: null,
    } as never;
  }

  function textField(slug: string) {
    return {
      id: `field-${slug}`,
      slug,
      fieldType: 'TEXT',
      archivedAt: null,
    } as never;
  }

  it('patches every FILE-field upload id with the asset id', async () => {
    const { service, updateMany, tx } = makeService();
    const layout = {
      fields: [fileField('photo'), fileField('docs'), textField('name')],
    };
    const values = {
      name: 'PC-01',
      photo: [
        { uploadId: 'u-1', filename: 'a.png', mimeType: 'image/png', sizeBytes: 1 },
      ],
      docs: [
        { uploadId: 'u-2', filename: 'b.pdf', mimeType: 'application/pdf', sizeBytes: 1 },
        { uploadId: 'u-3', filename: 'c.pdf', mimeType: 'application/pdf', sizeBytes: 1 },
      ],
    };

    await (
      service as unknown as {
        linkFileFieldUploadsToAsset: (
          tx: unknown,
          companyId: string,
          assetId: string,
          layout: unknown,
          values: Record<string, unknown>,
        ) => Promise<void>;
      }
    ).linkFileFieldUploadsToAsset(tx, 'c1', 'asset-1', layout, values);

    // Link, then flag as a FILE field file.
    expect(updateMany).toHaveBeenCalledTimes(2);
    const call = updateMany.mock.calls[0][0] as {
      where: {
        id: { in: string[] };
        companyId: string;
        attachedToType: string;
        attachedToId: null;
        deletedAt: null;
      };
      data: { attachedToId: string };
    };
    expect(call.where.companyId).toBe('c1');
    expect(call.where.attachedToType).toBe('asset');
    expect(call.where.attachedToId).toBeNull();
    expect(call.where.deletedAt).toBeNull();
    expect(call.where.id.in.sort()).toEqual(['u-1', 'u-2', 'u-3']);
    expect(call.data.attachedToId).toBe('asset-1');
  });

  it('flags every FILE-field upload of the company, whichever asset it is linked to', async () => {
    const { service, updateMany, tx } = makeService();
    const layout = { fields: [fileField('photo'), fileField('docs')] };
    const values = {
      photo: [{ uploadId: 'u-1', filename: 'a.png', mimeType: 'image/png', sizeBytes: 1 }],
      docs: [{ uploadId: 'u-2', filename: 'b.pdf', mimeType: 'application/pdf', sizeBytes: 1 }],
    };

    await (
      service as unknown as {
        linkFileFieldUploadsToAsset: (
          tx: unknown,
          companyId: string,
          assetId: string,
          layout: unknown,
          values: Record<string, unknown>,
        ) => Promise<void>;
      }
    ).linkFileFieldUploadsToAsset(tx, 'c1', 'asset-1', layout, values);

    const flag = updateMany.mock.calls[1][0] as {
      where: Record<string, unknown> & { id: { in: string[] } };
      data: Record<string, unknown>;
    };
    expect(flag.where.companyId).toBe('c1');
    expect(flag.where.attachedToType).toBe('asset');
    expect(flag.where).not.toHaveProperty('attachedToId');
    expect(flag.where.id.in.sort()).toEqual(['u-1', 'u-2']);
    expect(flag.data).toEqual({ fileFieldUpload: true });
    // The shared per-upload lock is taken before the writes, in sorted order.
    const lock = tx.$executeRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    expect(lock[0].join('?')).toContain('pg_advisory_xact_lock_shared');
    expect(lock[1]).toEqual(['upload-file-field:u-1', 'upload-file-field:u-2']);
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(updateMany.mock.invocationCallOrder[0]!);
  });

  it('is a no-op when there are no FILE fields with uploads', async () => {
    const { service, updateMany, tx } = makeService();
    const layout = { fields: [fileField('photo'), textField('name')] };
    const values = { name: 'PC-01', photo: [] };

    await (
      service as unknown as {
        linkFileFieldUploadsToAsset: (
          tx: unknown,
          companyId: string,
          assetId: string,
          layout: unknown,
          values: Record<string, unknown>,
        ) => Promise<void>;
      }
    ).linkFileFieldUploadsToAsset(tx, 'c1', 'asset-1', layout, values);

    expect(updateMany).not.toHaveBeenCalled();
  });

  it('ignores malformed FILE entries that lack uploadId', async () => {
    const { service, updateMany, tx } = makeService();
    const layout = { fields: [fileField('photo')] };
    const values = {
      photo: [
        { filename: 'orphan.png' }, // missing uploadId — skip
        { uploadId: 'u-real', filename: 'ok.png', mimeType: 'image/png', sizeBytes: 1 },
      ],
    };

    await (
      service as unknown as {
        linkFileFieldUploadsToAsset: (
          tx: unknown,
          companyId: string,
          assetId: string,
          layout: unknown,
          values: Record<string, unknown>,
        ) => Promise<void>;
      }
    ).linkFileFieldUploadsToAsset(tx, 'c1', 'asset-1', layout, values);

    expect(updateMany).toHaveBeenCalledTimes(2);
    const call = updateMany.mock.calls[0][0] as { where: { id: { in: string[] } } };
    expect(call.where.id.in).toEqual(['u-real']);
  });

  it('only patches uploads that are still unowned (attached_to_id IS NULL)', async () => {
    const { service, updateMany, tx } = makeService();
    const layout = { fields: [fileField('photo')] };
    const values = {
      photo: [
        { uploadId: 'u-1', filename: 'a.png', mimeType: 'image/png', sizeBytes: 1 },
      ],
    };

    await (
      service as unknown as {
        linkFileFieldUploadsToAsset: (
          tx: unknown,
          companyId: string,
          assetId: string,
          layout: unknown,
          values: Record<string, unknown>,
        ) => Promise<void>;
      }
    ).linkFileFieldUploadsToAsset(tx, 'c1', 'asset-1', layout, values);

    const call = updateMany.mock.calls[0][0] as {
      where: { attachedToId: null };
    };
    // The clause is the load-bearing safety: never claim an upload
    // that already belongs to a different asset.
    expect(call.where.attachedToId).toBeNull();
  });
});

describe('classifyIntegrationAssetChange', () => {
  it('uses the same unchanged classification for dry-run and live writes', () => {
    expect(
      classifyIntegrationAssetChange({
        exists: true,
        restored: false,
        identityChanged: false,
        fieldsChanged: false,
      }),
    ).toBe('unchanged');
  });

  it('prioritizes restore and otherwise reports update/create', () => {
    expect(classifyIntegrationAssetChange({ exists: true, restored: true, identityChanged: false, fieldsChanged: false })).toBe('restored');
    expect(classifyIntegrationAssetChange({ exists: true, restored: false, identityChanged: true, fieldsChanged: false })).toBe('updated');
    expect(classifyIntegrationAssetChange({ exists: false, restored: false, identityChanged: false, fieldsChanged: false })).toBe('created');
  });
});

describe('AssetsService integration reconstruction helpers', () => {
  function makeIntegrationService(
    prisma: Record<string, unknown>,
    registry: Record<string, unknown> = {},
  ) {
    return new AssetsService(
      prisma as never,
      {} as never,
      registry as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { upsertByName: jest.fn().mockResolvedValue('tag-id') } as never,
    );
  }

  it('uses case-insensitive variants for TEXT match keys', async () => {
    const candidate = {
      id: 'asset-1',
      companyId: 'company-1',
      assetLayoutId: 'layout-1',
      externalSource: 'breeze',
      externalId: 'source-id',
      fieldValues: [],
    };
    const findMany = jest.fn().mockResolvedValue([candidate]);
    const service = makeIntegrationService({
      integrationSyncRecord: { findUnique: jest.fn().mockResolvedValue(null) },
      asset: { findFirst: jest.fn().mockResolvedValue(null), findMany },
    });
    const result = await (
      service as unknown as {
        resolveIntegrationAssetTarget: (
          input: Record<string, unknown>,
          layout: Record<string, unknown>,
          values: Record<string, unknown>,
        ) => Promise<{ target: unknown; ambiguous: boolean }>;
      }
    ).resolveIntegrationAssetTarget(
      {
        companyId: 'company-1',
        integrationCompanyMappingId: 'mapping-1',
        resourceId: 'resource-1',
        externalId: 'source-id',
        externalSource: 'breeze',
        assetLayoutId: 'layout-1',
        matchKeyFieldIds: ['field-1'],
      },
      { fields: [{ id: 'field-1', slug: 'hostname', fieldType: 'TEXT' }] },
      { hostname: 'EDGE-01' },
    );

    expect(result).toEqual({ target: candidate, ambiguous: false });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          AND: [
            expect.objectContaining({
              fieldValues: {
                some: expect.objectContaining({
                  OR: expect.arrayContaining([
                    { value: { equals: 'EDGE-01' } },
                    { value: { equals: 'edge-01' } },
                  ]),
                }),
              },
            }),
          ],
        }),
      }),
    );
  });

  it('canonicalizes async field values before persistence checksums are computed', async () => {
    const normalize = jest.fn((value: unknown) => value);
    const preResolve = jest.fn().mockResolvedValue(['tag-id']);
    const service = makeIntegrationService({}, {
      get: jest.fn().mockReturnValue({ preResolve, normalize }),
    });
    const canonical = await (
      service as unknown as {
        canonicalizeFieldValues: (
          tx: unknown,
          layout: Record<string, unknown>,
          values: Record<string, unknown>,
          actorId: string,
          meta: unknown,
        ) => Promise<Record<string, unknown>>;
      }
    ).canonicalizeFieldValues(
      {},
      {
        fields: [
          { id: 'field-tags', slug: 'tags', fieldType: 'TAGS', options: {}, archivedAt: null },
        ],
      },
      { tags: [{ name: 'Production' }] },
      'actor-1',
      { ip: '0.0.0.0', userAgent: 'jest' },
    );

    expect(canonical).toEqual({ tags: ['tag-id'] });
    expect(preResolve).toHaveBeenCalled();
    expect(normalize).toHaveBeenCalledWith(['tag-id'], {});
  });

  it('resolves existing tag names read-only for dry-run classification', async () => {
    const normalize = jest.fn((value: unknown) => value);
    const preResolve = jest.fn();
    const findMany = jest.fn().mockResolvedValue([
      { id: 'tag-id', nameLower: 'production' },
    ]);
    const service = makeIntegrationService(
      { tag: { findMany } },
      { get: jest.fn().mockReturnValue({ preResolve, normalize }) },
    );
    const canonical = await (
      service as unknown as {
        canonicalizeFieldValuesForDryRun: (
          layout: Record<string, unknown>,
          values: Record<string, unknown>,
        ) => Promise<Record<string, unknown>>;
      }
    ).canonicalizeFieldValuesForDryRun(
      {
        fields: [
          { id: 'field-tags', slug: 'tags', fieldType: 'TAGS', options: {}, archivedAt: null },
        ],
      },
      { tags: [{ name: 'Production' }] },
    );

    expect(canonical).toEqual({ tags: ['tag-id'] });
    expect(findMany).toHaveBeenCalled();
    expect(preResolve).not.toHaveBeenCalled();
  });
});

/**
 * Archive-first purge invariant (WS-015). Permanent deletion must be
 * enforced server-side for both the single-item and bulk paths — the
 * typed-"delete" confirmation dialog in the UI is UX, not a security
 * control. These tests pin:
 *   - purge rejects active assets before the delete transaction runs,
 *   - the delete predicate itself re-asserts `archivedAt != null`
 *     (closes the read→delete race with a concurrent restore),
 *   - purgeMany reports active ids as `not_archived` soft failures.
 */
describe('AssetsService purge (archive-first, WS-015)', () => {
  const actor = { id: 'user-1' } as never;
  const meta = { ip: '127.0.0.1', userAgent: 'jest' } as never;
  const companyId = 'c1';

  function makePurgeService(rows: Record<string, { archivedAt: Date | null; name?: string }>) {
    const findFirst = jest.fn(({ where }: { where: { id: string } }) => {
      const row = rows[where.id];
      return Promise.resolve(
        row
          ? {
              id: where.id,
              name: row.name ?? `Asset ${where.id}`,
              assetLayoutId: 'layout-1',
              archivedAt: row.archivedAt,
              externalId: `ext-${where.id}`,
              externalSource: 'breeze',
            }
          : null,
      );
    });
    const deleteMany = jest.fn().mockResolvedValue({ count: 1 });
    const txFindFirst = jest.fn().mockImplementation(findFirst);
    const findLinks = jest.fn().mockResolvedValue([]);
    const findScrubbed = jest.fn().mockResolvedValue([]);
    const tx = {
      asset: { deleteMany, findFirst: txFindFirst },
      rackPlacement: { findMany: findLinks },
      assetVersion: { groupBy: findScrubbed },
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    const $transaction = jest.fn(
      async (cb: (t: unknown) => Promise<unknown>) => cb(tx),
    );
    const prisma = { asset: { findFirst }, $transaction };
    const audit = {
      logWithClient: jest.fn(async (_tx, event) => event),
      dispatch: jest.fn(),
    };
    const relations = { cleanupForAsset: jest.fn().mockResolvedValue(undefined) };
    const searchIndex = { removeAsset: jest.fn().mockResolvedValue(undefined) };
    const service = new AssetsService(
      prisma as never,
      audit as never,
      {} as never,
      relations as never,
      {} as never,
      searchIndex as never,
      {} as never,
      {} as never,
      {} as never,
    );
    return {
      service,
      findFirst,
      deleteMany,
      txFindFirst,
      $transaction,
      audit,
      tx,
      findLinks,
      findScrubbed,
    };
  }

  describe('purge', () => {
    it('deletes an archived asset and re-asserts archivedAt in the delete predicate', async () => {
      const { service, deleteMany, audit, tx } = makePurgeService({
        'a-1': { archivedAt: new Date('2026-01-01') },
      });

      await expect(service.purge(actor, companyId, 'a-1', meta)).resolves.toEqual(
        { id: 'a-1' },
      );

      expect(deleteMany).toHaveBeenCalledTimes(1);
      expect(deleteMany.mock.calls[0][0]).toEqual({
        where: { id: 'a-1', companyId, archivedAt: { not: null } },
      });
      expect(audit.logWithClient).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          action: 'asset.purge',
          entityId: 'a-1',
          before: {
            name: 'Asset a-1',
            assetLayoutId: 'layout-1',
            archivedAt: new Date('2026-01-01'),
            externalId: 'ext-a-1',
            externalSource: 'breeze',
          },
        }),
      );
      expect(audit.dispatch).toHaveBeenCalledTimes(1);
    });

    it('runs secret detection on the name before it reaches the audit row', async () => {
      const sensitive = randomBytes(12).toString('hex');
      const { service, audit } = makePurgeService({
        'a-1': { archivedAt: new Date(), name: `fw01 password=${sensitive}` },
      });
      await service.purge(actor, companyId, 'a-1', meta);
      const event = audit.logWithClient.mock.calls.at(-1)![1];
      expect(event.action).toBe('asset.purge');
      expect(JSON.stringify(event)).not.toContain(sensitive);
      expect(event.before.name).toContain('fw01');
    });

    it('leaves a name scrubbed from version history out of the audit row', async () => {
      const { service, audit, findScrubbed } = makePurgeService({
        'a-1': { archivedAt: new Date(), name: 'Asset with a scrubbed past' },
      });
      findScrubbed.mockResolvedValue([{ assetId: 'a-1' }]);
      await service.purge(actor, companyId, 'a-1', meta);
      const event = audit.logWithClient.mock.calls.at(-1)![1];
      expect(event.before.name).toBeNull();
      expect(JSON.stringify(event)).not.toContain('scrubbed past');
    });

    it('restarts discovery if a placement moved to a new rack before lock acquisition', async () => {
      const { service, findLinks, $transaction, deleteMany, audit } = makePurgeService({
        'a-1': { archivedAt: new Date() },
      });
      findLinks.mockResolvedValueOnce([{ rackId: 'old' }]).mockResolvedValueOnce([{ rackId: 'new' }]);
      await service.purge(actor, companyId, 'a-1', meta);
      expect($transaction).toHaveBeenCalledTimes(2);
      expect(deleteMany).toHaveBeenCalledTimes(1);
      expect(audit.dispatch).toHaveBeenCalledTimes(1);
    });

    it('stops a repeatedly contested purge without deleting or dispatching', async () => {
      const { service, findLinks, $transaction, deleteMany, audit } = makePurgeService({
        'a-1': { archivedAt: new Date() },
      });
      for (let i = 0; i < 3; i++) {
        findLinks.mockResolvedValueOnce([]).mockResolvedValueOnce([{ rackId: 'new' }]);
      }
      const result = await service.purgeMany(actor, companyId, ['a-1'], meta);
      expect(result.failed[0]?.code).toBe('conflict');
      expect($transaction).toHaveBeenCalledTimes(3);
      expect(deleteMany).not.toHaveBeenCalled();
      expect(audit.dispatch).not.toHaveBeenCalled();
    });

    it('rejects an active asset before the delete transaction runs', async () => {
      const { service, $transaction, deleteMany } = makePurgeService({
        'a-1': { archivedAt: null },
      });

      await expect(service.purge(actor, companyId, 'a-1', meta)).rejects.toThrow(
        BadRequestException,
      );
      await expect(service.purge(actor, companyId, 'a-1', meta)).rejects.toThrow(
        /archive the asset before/i,
      );
      expect($transaction).not.toHaveBeenCalled();
      expect(deleteMany).not.toHaveBeenCalled();
    });

    it('rejects a missing asset with NotFound', async () => {
      const { service } = makePurgeService({});

      await expect(service.purge(actor, companyId, 'ghost', meta)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('rejects with the archive gate when the asset is restored between the read and the delete', async () => {
      // Archived at findFirst time, but the guarded deleteMany matches
      // nothing (count 0) because a concurrent restore cleared archivedAt;
      // the row still exists, so this is `not_archived`, not `not_found`.
      const { service, deleteMany, txFindFirst, audit } = makePurgeService({
        'a-1': { archivedAt: new Date('2026-01-01') },
      });
      deleteMany.mockResolvedValue({ count: 0 });
      txFindFirst.mockResolvedValueOnce({ archivedAt: new Date(), name: 'Asset a-1' }).mockResolvedValueOnce({ id: 'a-1' });

      await expect(service.purge(actor, companyId, 'a-1', meta)).rejects.toThrow(
        /archive the asset before/i,
      );
      expect(audit.logWithClient).not.toHaveBeenCalled();
    });

    it('rejects with NotFound when a concurrent request already purged the row', async () => {
      // Archived at findFirst time, guarded delete matches nothing AND the
      // row is gone — another request won the race. API clients should see
      // 404, not the archive gate.
      const { service, deleteMany, txFindFirst, audit } = makePurgeService({
        'a-1': { archivedAt: new Date('2026-01-01') },
      });
      deleteMany.mockResolvedValue({ count: 0 });
      txFindFirst.mockResolvedValueOnce({ archivedAt: new Date(), name: 'Asset a-1' }).mockResolvedValueOnce(null);

      await expect(service.purge(actor, companyId, 'a-1', meta)).rejects.toThrow(
        NotFoundException,
      );
      expect(audit.logWithClient).not.toHaveBeenCalled();
    });
  });

  describe('purgeMany', () => {
    it('deletes all archived ids', async () => {
      const { service, deleteMany } = makePurgeService({
        'a-1': { archivedAt: new Date('2026-01-01') },
        'a-2': { archivedAt: new Date('2026-01-02') },
      });

      const result = await service.purgeMany(actor, companyId, ['a-1', 'a-2'], meta);

      expect(result).toEqual({ ok: ['a-1', 'a-2'], failed: [] });
      expect(deleteMany).toHaveBeenCalledTimes(2);
    });

    it('reports active ids as not_archived and deletes only the archived ones', async () => {
      const { service, deleteMany } = makePurgeService({
        'a-1': { archivedAt: new Date('2026-01-01') },
        'a-2': { archivedAt: null },
        'a-3': { archivedAt: null },
      });

      const result = await service.purgeMany(
        actor,
        companyId,
        ['a-1', 'a-2', 'a-3'],
        meta,
      );

      expect(result.ok).toEqual(['a-1']);
      expect(result.failed).toEqual([
        {
          id: 'a-2',
          code: 'not_archived',
          reason: 'Archive the asset before permanently deleting it.',
        },
        {
          id: 'a-3',
          code: 'not_archived',
          reason: 'Archive the asset before permanently deleting it.',
        },
      ]);
      expect(deleteMany).toHaveBeenCalledTimes(1);
      expect(deleteMany.mock.calls[0][0].where.id).toBe('a-1');
    });

    it('deletes nothing when every id is active', async () => {
      const { service, deleteMany } = makePurgeService({
        'a-1': { archivedAt: null },
        'a-2': { archivedAt: null },
      });

      const result = await service.purgeMany(actor, companyId, ['a-1', 'a-2'], meta);

      expect(result.ok).toEqual([]);
      expect(result.failed.map((f) => f.code)).toEqual([
        'not_archived',
        'not_archived',
      ]);
      expect(deleteMany).not.toHaveBeenCalled();
    });

    it('dedupes repeated ids to one operation each', async () => {
      const { service, deleteMany } = makePurgeService({
        'a-1': { archivedAt: new Date('2026-01-01') },
      });

      const result = await service.purgeMany(
        actor,
        companyId,
        ['a-1', 'a-1', 'a-1'],
        meta,
      );

      expect(result).toEqual({ ok: ['a-1'], failed: [] });
      expect(deleteMany).toHaveBeenCalledTimes(1);
    });
  });
});

describe('AssetsService.get integration sections', () => {
  const companyId = '00000000-0000-4000-8000-0000000000c1';
  const assetId = '00000000-0000-4000-8000-0000000000a1';
  const integrationId = '00000000-0000-4000-8000-0000000000b1';
  const section = {
    title: 'Workspace',
    groups: [{ key: 'account', title: 'Account', rows: [{ label: 'Admin', kind: 'boolean', value: true }] }],
  };

  function makeService() {
    const sectionRows = [
      {
        id: 'rec-1',
        lastSyncedAt: new Date('2026-10-01T00:00:00.000Z'),
        sectionData: section,
        fieldDiffs: {
          'f-title': { sourceValue: 'Engineer', sourceFingerprint: 's', localFingerprint: 'l', detectedAt: '2026-10-01T00:00:00.000Z' },
          'f-gone': { sourceValue: 'x', sourceFingerprint: 's', localFingerprint: 'l', detectedAt: '2026-10-01T00:00:00.000Z' },
        },
        state: 'active',
        resource: { resourceKey: 'users' },
        companyMapping: { externalOrgId: 'org1', integration: { id: integrationId, driver: 'google-workspace', name: 'Acme Workspace' } },
      },
      {
        // The record left the source: kept as history, flagged inactive.
        id: 'rec-2',
        lastSyncedAt: new Date('2026-09-15T00:00:00.000Z'),
        sectionData: section,
        state: 'stale',
        resource: { resourceKey: 'users' },
        companyMapping: { externalOrgId: 'org1', integration: { id: integrationId, driver: 'google-workspace', name: 'Acme Workspace' } },
      },
      {
        // A driver with a source page: the link is built from the source id on read.
        id: 'rec-3',
        externalId: 'grp1:devices:dev-9',
        lastSyncedAt: new Date('2026-09-10T00:00:00.000Z'),
        sectionData: section,
        state: 'active',
        resource: { resourceKey: 'devices' },
        companyMapping: { externalOrgId: 'grp1', integration: { id: integrationId, driver: 'level', name: 'Level' } },
      },
      {
        // Never rendered: fails the schema on read.
        lastSyncedAt: new Date('2026-09-01T00:00:00.000Z'),
        sectionData: { title: '<b>x</b>', groups: [] },
        resource: { resourceKey: 'users' },
        companyMapping: { externalOrgId: 'org1', integration: { id: integrationId, driver: 'google-workspace', name: 'Acme Workspace' } },
      },
    ];
    const findMany = jest.fn(({ where }: { where: Record<string, unknown> }) =>
      Promise.resolve('sectionData' in where ? sectionRows : []),
    );
    const prisma = {
      asset: {
        findFirst: jest.fn().mockResolvedValue({
          id: assetId, companyId, assetLayoutId: 'layout-1', name: 'User One',
          externalId: null, externalSource: null, archivedAt: null,
          createdBy: null, updatedBy: null, createdAt: new Date(), updatedAt: new Date(),
          assetLayout: { id: 'layout-1', name: 'People', slug: 'people', icon: 'user', color: '#000', fields: [] },
          fieldValues: [],
        }),
      },
      integrationSyncRecord: { findMany },
      // f-gone was archived: its difference is not shown.
      assetField: { findMany: jest.fn().mockResolvedValue([{ id: 'f-title', name: 'Job title' }]) },
      assetFieldValue: { findMany: jest.fn().mockResolvedValue([{ assetFieldId: 'f-title', value: 'Senior engineer' }]) },
    };
    const stars = { isStarred: jest.fn().mockResolvedValue(false) };
    const service = new AssetsService(
      prisma as never, {} as never, {} as never, {} as never, {} as never,
      {} as never, {} as never, stars as never, {} as never,
    );
    for (const name of ['hydrateFileFields', 'hydrateAssetReferences', 'hydrateTagFields', 'hydrateActors']) {
      jest.spyOn(service as never, name as never).mockResolvedValue(undefined as never);
    }
    return { service, findMany };
  }

  it('returns validated sections per sync source to staff', async () => {
    const { service, findMany } = makeService();
    const asset = await service.get({ id: 'u1', role: 'SUPER_ADMIN' } as never, companyId, assetId);
    expect(asset.integrationSections).toEqual([{
      integrationId, driver: 'google-workspace', integrationName: 'Acme Workspace',
      lastSyncedAt: new Date('2026-10-01T00:00:00.000Z'), active: true, section,
      syncRecordId: 'rec-1',
      differences: [{
        syncRecordId: 'rec-1', assetFieldId: 'f-title', fieldLabel: 'Job title',
        localValue: 'Senior engineer', sourceValue: 'Engineer', detectedAt: '2026-10-01T00:00:00.000Z',
      }],
    }, {
      integrationId, driver: 'google-workspace', integrationName: 'Acme Workspace',
      lastSyncedAt: new Date('2026-09-15T00:00:00.000Z'), active: false, section,
      syncRecordId: 'rec-2', differences: [],
    }, {
      integrationId, driver: 'level', integrationName: 'Level',
      lastSyncedAt: new Date('2026-09-10T00:00:00.000Z'), active: true, section,
      sourceUrl: 'https://app.level.io/device/dev-9/overview',
      syncRecordId: 'rec-3', differences: [],
    }]);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ companyId, assetId }),
    }));
  });

  it('never returns sections to a client user, even on a readable asset', async () => {
    const { service, findMany } = makeService();
    const asset = await service.get({ id: 'u2', role: 'CLIENT_USER' } as never, companyId, assetId);
    expect(asset.integrationSections).toEqual([]);
    expect(findMany).not.toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ sectionData: expect.anything() }),
    }));
  });
});

describe('rowHasTag', () => {
  const TAG = 'tag-1';

  it('matches a hydrated chip in any TAGS field', () => {
    expect(rowHasTag({ a: [], b: [{ id: TAG, name: 'Prod' }] }, ['a', 'b'], TAG)).toBe(true);
  });

  it('ignores other tags, non-TAGS slugs, and legacy string values', () => {
    expect(rowHasTag({ a: [{ id: 'tag-2', name: 'Dev' }] }, ['a'], TAG)).toBe(false);
    expect(rowHasTag({ other: [{ id: TAG }] }, ['a'], TAG)).toBe(false);
    expect(rowHasTag({ a: [TAG] }, ['a'], TAG)).toBe(false);
    expect(rowHasTag({ a: null }, ['a'], TAG)).toBe(false);
  });
});

describe('exportCellText', () => {
  const registry = new FieldTypesRegistry();
  const refs = { r1: { id: 'r1', name: 'Core switch', archivedAt: null } };
  const cell = (type: Parameters<typeof exportCellText>[0], value: unknown, options = {}) =>
    exportCellText(type, value, options, refs, registry);

  it('returns an empty cell for absent and null values', () => {
    expect(cell('TEXT', undefined)).toBe('');
    expect(cell('TEXT', null)).toBe('');
    expect(cell('ASSET_REFERENCE', null)).toBe('');
  });

  it('keeps 0 and false', () => {
    expect(cell('NUMBER', 0)).toBe('0');
    expect(cell('BOOLEAN', false)).toBe('no');
    expect(cell('BOOLEAN', true)).toBe('yes');
  });

  it('resolves references as an array, keeping unresolved ids', () => {
    expect(cell('ASSET_REFERENCE', ['r1'])).toBe('Core switch');
    expect(cell('ASSET_REFERENCE', ['r1', 'gone'])).toBe('Core switch, gone');
    expect(cell('ASSET_REFERENCE', [])).toBe('');
    expect(cell('ASSET_REFERENCE', 'r1')).toBe('Core switch');
  });

  it('exports tag names and file names only', () => {
    expect(cell('TAGS', [{ id: 't', name: 'Prod' }, { id: 'u', name: 'Edge' }])).toBe('Prod, Edge');
    expect(
      cell('FILE', [{ uploadId: 'x', filename: 'a.pdf', downloadUrl: '/api/v1/uploads/x/download' }]),
    ).toBe('a.pdf');
  });

  it('uses choice labels and flat rich text', () => {
    const options = { choices: [{ slug: 'dell', label: 'Dell Technologies' }] };
    expect(cell('DROPDOWN', 'dell', options)).toBe('Dell Technologies');
    expect(cell('RICH_TEXT', { v: null, plain: 'Rack four' })).toBe('Rack four');
  });
});
