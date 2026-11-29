import { ForbiddenException } from '@nestjs/common';
import { AssetsService } from './assets.service.js';
import { AssetsController } from './assets.controller.js';
import { REQUIRE_PERMISSION_KEY } from '../rbac/require-permission.decorator.js';

const SRC = 'co-src';
const DST = 'co-dst';
const ACTOR = { id: 'u-1', role: 'OPERATOR' } as never;
const META = { ip: '198.51.100.7', userAgent: 'jest' };

const LAYOUT = {
  id: 'layout-1',
  fields: [
    { id: 'f-host', slug: 'hostname', name: 'Hostname', fieldType: 'TEXT', archivedAt: null, isRequired: false },
    { id: 'f-link', slug: 'linked', name: 'Location', fieldType: 'ASSET_REFERENCE', archivedAt: null, isRequired: false },
    { id: 'f-file', slug: 'receipt', name: 'Receipt', fieldType: 'FILE', archivedAt: null, isRequired: false },
    { id: 'f-secret', slug: 'secret_note', name: 'Internal', fieldType: 'TEXT', archivedAt: null, isRequired: false },
    { id: 'f-old', slug: 'old', name: 'Old', fieldType: 'TEXT', archivedAt: new Date(), isRequired: false },
  ],
};

function harness(
  opts: {
    archived?: boolean;
    createFails?: boolean;
    archiveFails?: boolean;
    hiddenValue?: boolean;
    fileValue?: unknown;
    synced?: number;
    passwords?: number;
    linkAlive?: boolean;
    requiredLink?: boolean;
  } = {},
) {
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const prisma = {
    asset: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'a-1',
        companyId: SRC,
        name: 'FW13',
        externalId: 'ext-1',
        externalSource: 'breeze',
        archivedAt: opts.archived ? new Date() : null,
        assetLayout: opts.requiredLink
          ? { ...LAYOUT, fields: LAYOUT.fields.map((f) => (f.slug === 'linked' ? { ...f, isRequired: true } : f)) }
          : LAYOUT,
        // A value in a field serialize() hid from this actor.
        fieldValues: [
          ...(opts.hiddenValue ? [{ assetFieldId: 'f-secret', value: 'staff only' }] : []),
          ...(opts.fileValue ? [{ assetFieldId: 'f-file', value: opts.fileValue }] : []),
        ],
      }),
      findMany: jest.fn().mockResolvedValue(opts.linkAlive === false ? [] : [{ id: 'a-9' }]),
    },
    upload: {
      updateMany,
      findMany: jest.fn().mockResolvedValue([{ id: 'up-panel' }]),
      update: jest.fn().mockResolvedValue({}),
    },
    integrationSyncRecord: { count: jest.fn().mockResolvedValue(opts.synced ?? 0) },
    password: { count: jest.fn().mockResolvedValue(opts.passwords ?? 0) },
  };
  let n = 0;
  const uploads = {
    copyToCompany: jest.fn(async () => `up-new-${++n}`),
    heldOnlyByHiddenFields: jest.fn().mockResolvedValue(new Set<string>()),
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const svc = new AssetsService(
    prisma as never,
    audit as never,
    {} as never,
    {} as never,
    uploads as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  // serialize() applies role visibility; here it returns what the actor sees.
  jest.spyOn(svc as never, 'serialize' as never).mockReturnValue({
    fieldValues: {
      hostname: 'fw13.local',
      linked: 'a-9',
      receipt: [{ uploadId: 'up-1', filename: 'r.pdf', mimeType: 'application/pdf', sizeBytes: 10 }],
    },
  } as never);
  const create = jest
    .spyOn(svc, 'create')
    .mockImplementation(async () =>
      opts.createFails
        ? Promise.reject(new Error('unique clash'))
        : ({ id: 'a-new' } as never),
    );
  const archive = jest
    .spyOn(svc, 'archive')
    .mockImplementation(async () =>
      opts.archiveFails ? Promise.reject(new Error('lock timeout')) : ({} as never),
    );
  return { svc, uploads, create, archive, updateMany, audit, prisma };
}

describe('AssetsService.clone', () => {
  it('copies into another company: files duplicated, links and external identity dropped', async () => {
    const { svc, uploads, create, archive } = harness();
    await svc.clone(ACTOR, SRC, 'a-1', DST, { archiveOriginal: false }, META);

    expect(uploads.copyToCompany).toHaveBeenCalledWith(ACTOR, SRC, 'a-1', 'up-1', DST, META);
    expect(create).toHaveBeenCalledWith(
      ACTOR,
      DST,
      {
        assetLayoutId: 'layout-1',
        name: 'FW13',
        fieldValues: {
          hostname: 'fw13.local',
          receipt: [{ uploadId: 'up-new-1', filename: 'r.pdf', mimeType: 'application/pdf', sizeBytes: 10 }],
        },
      },
      META,
    );
    expect(archive).not.toHaveBeenCalled();
  });

  it('keeps links when copying within the same company', async () => {
    const { svc, create } = harness();
    await svc.clone(ACTOR, SRC, 'a-1', SRC, { archiveOriginal: false }, META);
    expect((create.mock.calls[0]![2] as { fieldValues: Record<string, unknown> }).fieldValues.linked).toBe('a-9');
  });

  it('archives the original only after the copy exists, when asked to move', async () => {
    const { svc, create, archive } = harness();
    await svc.clone(ACTOR, SRC, 'a-1', DST, { archiveOriginal: true }, META);
    expect(archive).toHaveBeenCalledWith(ACTOR, SRC, 'a-1', META);
    expect(create.mock.invocationCallOrder[0]!).toBeLessThan(archive.mock.invocationCallOrder[0]!);
  });

  it('on a failed copy retires the duplicated files and leaves the original alone', async () => {
    const { svc, archive, updateMany } = harness({ createFails: true });
    await expect(svc.clone(ACTOR, SRC, 'a-1', DST, { archiveOriginal: true }, META)).rejects.toThrow(
      'unique clash',
    );
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['up-new-1'] }, companyId: DST, attachedToId: null },
      data: { deletedAt: expect.any(Date) },
    });
    expect(archive).not.toHaveBeenCalled();
  });

  it('a copy whose original could not be archived is reported as kept, not failed', async () => {
    // Reporting it as failed would invite a retry that copies it twice.
    const { svc, audit } = harness({ archiveFails: true });
    const res = await svc.clone(ACTOR, SRC, 'a-1', DST, { archiveOriginal: true }, META);
    expect(res).toMatchObject({ id: 'a-new', originalArchived: false });
    expect(audit.log.mock.calls[0][0].after).toMatchObject({ moveRequested: true, archivedOriginal: false });

    const bulk = await harness({ archiveFails: true }).svc.cloneMany(
      ACTOR, SRC, ['a-1'], DST, { archiveOriginal: true }, META,
    );
    expect(bulk.ok).toEqual(['a-1']);
    expect(bulk.failed).toEqual([expect.objectContaining({ id: 'a-1', code: 'original_not_archived' })]);
  });

  it('a failed provenance audit row does not fail a committed copy', async () => {
    const { svc, audit } = harness();
    audit.log.mockRejectedValueOnce(new Error('audit down'));
    await expect(svc.clone(ACTOR, SRC, 'a-1', DST, { archiveOriginal: false }, META)).resolves.toMatchObject({
      id: 'a-new',
    });
  });

  it('refuses a move within one company and copying an archived asset', async () => {
    await expect(
      harness().svc.clone(ACTOR, SRC, 'a-1', SRC, { archiveOriginal: true }, META),
    ).rejects.toThrow(/different target company/);
    await expect(
      harness({ archived: true }).svc.clone(ACTOR, SRC, 'a-1', DST, { archiveOriginal: false }, META),
    ).rejects.toThrow(/Restore the asset/);
  });

  it('copies attachments-panel files and attaches them to the copy', async () => {
    const { svc, uploads, prisma } = harness();
    await svc.clone(ACTOR, SRC, 'a-1', DST, { archiveOriginal: false }, META);
    expect(uploads.copyToCompany).toHaveBeenCalledWith(ACTOR, SRC, 'a-1', 'up-panel', DST, META);
    // Tenant-scoped attach: companyId in the filter.
    expect(prisma.upload.updateMany).toHaveBeenCalledWith({
      where: { id: 'up-new-2', companyId: DST, attachedToId: null },
      data: { attachedToId: 'a-new' },
    });
  });

  it('does not copy a panel file that a hidden field of another asset holds, and keeps the original', async () => {
    // The copy would be a plain panel attachment, open to client users.
    const { svc, uploads, archive } = harness();
    uploads.heldOnlyByHiddenFields.mockResolvedValue(new Set(['up-panel']));
    const res = await svc.clone(ACTOR, SRC, 'a-1', DST, { archiveOriginal: true }, META);
    expect(uploads.heldOnlyByHiddenFields).toHaveBeenCalledWith(SRC, ['up-panel']);
    expect(uploads.copyToCompany).not.toHaveBeenCalledWith(ACTOR, SRC, 'a-1', 'up-panel', DST, META);
    expect(res).toMatchObject({ attachmentsIncomplete: true, originalArchived: false });
    expect(archive).not.toHaveBeenCalled();
  });

  it('excludes the files of its own fields from the panel copy in any letter case', async () => {
    const { svc, prisma } = harness({ fileValue: [{ uploadId: 'UP-Field' }] });
    await svc.clone(ACTOR, SRC, 'a-1', DST, { archiveOriginal: false }, META);
    expect(prisma.upload.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: { notIn: ['up-field'] } }) }),
    );
  });

  it('drops a file that is gone or not the asset\'s instead of failing the copy', async () => {
    const { svc, uploads, create } = harness();
    const { NotFoundException } = await import('@nestjs/common');
    uploads.copyToCompany.mockRejectedValueOnce(new NotFoundException('File not found'));
    await svc.clone(ACTOR, SRC, 'a-1', DST, { archiveOriginal: false }, META);
    expect((create.mock.calls[0]![2] as { fieldValues: Record<string, unknown> }).fieldValues.receipt).toEqual([]);
  });

  it('a field file with missing content makes the copy incomplete, so a move keeps the original', async () => {
    // A thumbnail-only gap no longer reaches here (copyToCompany copies
    // without it); a missing original must not be dropped silently.
    const { svc, uploads, archive } = harness();
    const { UploadContentMissingException } = await import('../uploads/uploads.service.js');
    uploads.copyToCompany.mockRejectedValueOnce(new UploadContentMissingException());
    const res = await svc.clone(ACTOR, SRC, 'a-1', DST, { archiveOriginal: true }, META);
    expect(res).toMatchObject({ originalArchived: false, attachmentsIncomplete: true });
    expect(archive).not.toHaveBeenCalled();

    const h = harness();
    h.uploads.copyToCompany.mockRejectedValueOnce(new UploadContentMissingException());
    const bulk = await h.svc.cloneMany(ACTOR, SRC, ['a-1'], DST, { archiveOriginal: false }, META);
    expect(bulk.failed).toEqual([expect.objectContaining({ id: 'a-1', code: 'attachments_incomplete' })]);
  });

  it('bulk: an unexpected error is reported with a reference, never its message', async () => {
    // Storage errors (EACCES, ENOSPC) carry absolute server paths.
    const { svc, uploads } = harness();
    uploads.copyToCompany.mockRejectedValueOnce(
      new Error("EACCES: permission denied, open '/srv/weavestream/storage/co-dst/x'"),
    );
    const bulk = await svc.cloneMany(ACTOR, SRC, ['a-1'], DST, { archiveOriginal: false }, META);
    expect(bulk.ok).toEqual([]);
    expect(bulk.failed).toEqual([
      { id: 'a-1', code: 'error', reason: expect.stringMatching(/^Something went wrong\. Reference: [\w-]+$/) },
    ]);
    expect(JSON.stringify(bulk)).not.toContain('/srv/');
  });

  it('carries only the tags the read side shows (legacy names and deleted tags are dropped)', async () => {
    // Pre-global-Tag rows hold raw names; create() would reject them.
    const h = harness();
    const TAG = '11111111-1111-4111-8111-111111111111';
    const GONE = '22222222-2222-4222-8222-222222222222';
    h.prisma.asset.findFirst.mockResolvedValueOnce({
      id: 'a-1', companyId: SRC, name: 'FW13', archivedAt: null,
      assetLayout: { ...LAYOUT, fields: [...LAYOUT.fields, { id: 'f-tags', slug: 'tags', name: 'Tags', fieldType: 'TAGS', archivedAt: null, isRequired: false }] },
      fieldValues: [],
    });
    jest.spyOn(h.svc as never, 'serialize' as never).mockReturnValueOnce({
      fieldValues: { hostname: 'fw13.local', tags: ['server', TAG, GONE] },
    } as never);
    const getMany = jest.fn(async () => new Map([[TAG, { id: TAG, name: 'web' }]]));
    (h.svc as unknown as { tags: unknown }).tags = { getMany };
    await h.svc.clone(ACTOR, SRC, 'a-1', DST, { archiveOriginal: true }, META);
    expect(getMany).toHaveBeenCalledWith(['server', TAG, GONE]);
    expect((h.create.mock.calls[0]![2] as { fieldValues: Record<string, unknown> }).fieldValues.tags).toEqual([TAG]);
  });

  it('drops same-company links whose target no longer exists', async () => {
    const { svc, create } = harness({ linkAlive: false });
    await svc.clone(ACTOR, SRC, 'a-1', SRC, { archiveOriginal: false }, META);
    expect((create.mock.calls[0]![2] as { fieldValues: Record<string, unknown> }).fieldValues.linked).toBeNull();
  });

  it('says plainly why a required link blocks a cross-company copy', async () => {
    await expect(
      harness({ requiredLink: true }).svc.clone(ACTOR, SRC, 'a-1', DST, { archiveOriginal: false }, META),
    ).rejects.toThrow(/"Location" is a required link/);
  });

  it.each([
    [{ hiddenValue: true }, /hidden from you/],
    [{ synced: 1 }, /kept in sync by an integration/],
    [{ passwords: 2 }, /2 linked passwords/],
  ])('refuses a move that would lose or undo something (%o)', async (o, msg) => {
    const h = harness(o);
    await expect(h.svc.clone(ACTOR, SRC, 'a-1', DST, { archiveOriginal: true }, META)).rejects.toThrow(msg);
    expect(h.create).not.toHaveBeenCalled();
  });

  it('keeps the original when an attachment fails to copy during a move', async () => {
    const { svc, prisma, archive } = harness();
    prisma.upload.updateMany.mockRejectedValueOnce(new Error('db blip'));
    const res = await svc.clone(ACTOR, SRC, 'a-1', DST, { archiveOriginal: true }, META);
    expect(res).toMatchObject({ originalArchived: false, attachmentsIncomplete: true });
    expect(archive).not.toHaveBeenCalled();
    // The unattached copy is retired.
    expect(prisma.upload.updateMany).toHaveBeenCalledWith({
      where: { id: 'up-new-2', companyId: DST, attachedToId: null },
      data: { deletedAt: expect.any(Date) },
    });
  });

  it('scopes the move checks to the company (the tenant guard rejects unscoped reads)', async () => {
    const { svc, prisma } = harness();
    await svc.clone(ACTOR, SRC, 'a-1', DST, { archiveOriginal: true }, META);
    expect(prisma.integrationSyncRecord.count).toHaveBeenCalledWith({ where: { companyId: SRC, assetId: 'a-1' } });
  });

  it('never copies, via the attachments panel, a file that sits in a field hidden from the actor', async () => {
    const h = harness();
    // The asset has a hidden FILE field holding up-hidden; serialize() hides it.
    (h.svc as unknown as { prisma: { asset: { findFirst: jest.Mock } } }).prisma.asset.findFirst.mockResolvedValueOnce({
      id: 'a-1', companyId: SRC, name: 'FW13', archivedAt: null,
      assetLayout: { ...LAYOUT, fields: [...LAYOUT.fields, { id: 'f-hfile', slug: 'hidden_file', name: 'Hidden', fieldType: 'FILE', archivedAt: null, isRequired: false }] },
      fieldValues: [{ assetFieldId: 'f-hfile', value: [{ uploadId: 'up-hidden' }] }],
    });
    await h.svc.clone(ACTOR, SRC, 'a-1', DST, { archiveOriginal: false }, META);
    const panelWhere = h.prisma.upload.findMany.mock.calls[0]![0].where;
    expect(panelWhere.id.notIn).toEqual(expect.arrayContaining(['up-hidden']));
  });
});

describe('AssetsController clone authorisation', () => {
  function controller(allowed: Record<string, boolean>) {
    const can = jest.fn(async (_u: unknown, action: string) => ({ allowed: allowed[action] ?? false }));
    const assets = { clone: jest.fn().mockResolvedValue({}), cloneMany: jest.fn().mockResolvedValue({}) };
    return { c: new AssetsController(assets as never, { can } as never), can, assets };
  }
  const req = { headers: {}, ip: '198.51.100.7' } as never;

  it('requires asset.read on the source company via the route', () => {
    for (const h of ['clone', 'bulkClone']) {
      expect(
        Reflect.getMetadata(REQUIRE_PERMISSION_KEY, AssetsController.prototype[h as keyof AssetsController] as object),
      ).toEqual({ action: 'asset.read', companyIdFrom: 'params.companyId' });
    }
  });

  it('refuses without asset.write on the target company', async () => {
    const { c, assets } = controller({ 'asset.write': false });
    await expect(
      c.clone(ACTOR, SRC, 'a-1', { targetCompanyId: DST, archiveOriginal: false }, req),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(assets.clone).not.toHaveBeenCalled();
  });

  it('a move also needs asset.archive on the source', async () => {
    const { c, can, assets } = controller({ 'asset.write': true, 'asset.archive': false });
    await expect(
      c.bulkClone(ACTOR, SRC, { ids: ['a-1'], targetCompanyId: DST, archiveOriginal: true }, req),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(can).toHaveBeenCalledWith(ACTOR, 'asset.archive', { companyId: SRC });
    expect(assets.cloneMany).not.toHaveBeenCalled();
  });
});
