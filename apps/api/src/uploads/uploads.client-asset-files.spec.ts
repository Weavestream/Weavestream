import { NotFoundException } from '@nestjs/common';
import type { Prisma, Upload } from '@prisma/client';
import { UploadsService } from './uploads.service.js';

/**
 * A CLIENT_USER must not reach a file that is stored in a FILE field
 * hidden from clients (field `visibleToClients = false` or archived), even
 * though the upload row only records the asset id.
 */

const CO = 'c1';
const clientActor = { id: 'client-1', role: 'CLIENT_USER' } as never;
const staffActor = { id: 'staff-1', role: 'OPERATOR' } as never;

function upload(over: Partial<Upload> & { id: string }): Upload {
  return {
    companyId: CO,
    uploaderId: 'staff-1',
    filename: 'f.png',
    mimeType: 'image/png',
    sizeBytes: 10,
    storageKey: `k-${over.id}`,
    sha256: 'abc',
    isImage: true,
    width: null,
    height: null,
    thumbnailKey: null,
    attachedToType: 'asset',
    attachedToId: 'asset-1',
    fileFieldUpload: false,
    caption: null,
    deletedAt: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...over,
  };
}

interface FieldValueRow {
  value: Array<{ uploadId: string; filename: string }>;
  assetField: { visibleToClients: boolean; archivedAt: Date | null };
}

/** A FILE field value row holding the given upload ids. */
function fileValue(
  uploadIds: string[],
  field: { visibleToClients: boolean; archivedAt?: Date | null },
): FieldValueRow {
  return {
    value: uploadIds.map((uploadId) => ({ uploadId, filename: 'f.png' })),
    assetField: { visibleToClients: field.visibleToClients, archivedAt: field.archivedAt ?? null },
  };
}

/**
 * `fieldValues` are answered the way the reference query does: one row per
 * wanted upload id held by any of them, visible if any holder is. The query
 * itself is checked as text below and run for real in the database specs.
 */
function build(rows: Upload[], fieldValues: FieldValueRow[], existingAssets = ['asset-1']) {
  const refsQuery = jest.fn(async (query: Prisma.Sql) => {
    const wanted = query.values.find((v): v is string[] => Array.isArray(v)) ?? [];
    const visibleById = new Map<string, boolean>();
    for (const { value, assetField } of fieldValues) {
      const visible = assetField.visibleToClients && assetField.archivedAt === null;
      for (const { uploadId } of value) {
        const key = uploadId.toLowerCase();
        if (wanted.includes(key)) {
          visibleById.set(key, (visibleById.get(key) ?? false) || visible);
        }
      }
    }
    return [...visibleById].map(([upload_id, visible]) => ({ upload_id, visible }));
  });
  const assetFindMany = jest.fn(
    async (args: { where: { id: { in: string[] }; companyId: string } }) =>
      args.where.id.in.filter((id) => existingAssets.includes(id)).map((id) => ({ id })),
  );
  // A client list page is chosen in SQL (`clientPageRows`); here it is every
  // row after the cursor, so the service's own filter still decides.
  const pageQuery = jest.fn(async (query: Prisma.Sql) => {
    const cursor = query.values.find((v) => rows.some((r) => r.id === v));
    const take = query.values[query.values.length - 1] as number;
    const from = cursor ? rows.findIndex((r) => r.id === cursor) + 1 : 0;
    return rows.slice(from, from + take).map((r) => ({ id: r.id }));
  });
  const audit = { log: jest.fn() };
  const prisma = {
    $queryRaw: jest.fn((query: Prisma.Sql) =>
      query.sql.includes('ORDER BY u.created_at') ? pageQuery(query) : refsQuery(query),
    ),
    upload: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findFirstOrThrow: jest
        .fn()
        .mockImplementation(async (args: { where: { id: string } }) => ({
          ...rows.find((r) => r.id === args.where.id)!,
          deletedAt: new Date('2026-03-01T00:00:00Z'),
        })),
      findFirst: jest
        .fn()
        .mockImplementation(async (args: { where: { id: string } }) =>
          rows.find((r) => r.id === args.where.id) ?? null,
        ),
      // The flag lookup (`fileFieldUpload: true`) is answered from the rows;
      // a listing pages through them in the given order, by id cursor.
      findMany: jest.fn(
        async (args?: {
          where?: { id?: { in: string[] }; fileFieldUpload?: boolean };
          take?: number;
          cursor?: { id: string };
          skip?: number;
        }) => {
          if (args?.where?.fileFieldUpload === true) {
            return rows
              .filter((r) => r.fileFieldUpload && (args.where?.id?.in ?? []).includes(r.id))
              .map((r) => ({ id: r.id }));
          }
          if (args?.where?.id?.in) return rows.filter((r) => args.where!.id!.in.includes(r.id));
          const from = args?.cursor
            ? rows.findIndex((r) => r.id === args.cursor!.id) + (args.skip ?? 0)
            : 0;
          const rest = rows.slice(from);
          return args?.take ? rest.slice(0, args.take) : rest;
        },
      ),
    },
    asset: { findMany: assetFindMany },
    article: { findMany: jest.fn().mockResolvedValue([]) },
    password: { findMany: jest.fn().mockResolvedValue([]) },
    assetField: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const service = new UploadsService(
    prisma as never,
    {} as never,
    { client: {} } as never,
    audit as never,
    { values: { MAX_UPLOAD_MB: 1, ALLOWED_UPLOAD_MIME: '' } } as never,
  );
  return { service, prisma, refsQuery, pageQuery, assetFindMany };
}

describe('UploadsService asset uploads and hidden FILE fields (single read)', () => {
  it('denies CLIENT_USER an upload referenced only by a hidden FILE field', async () => {
    const { service } = build([upload({ id: 'u1' })], [fileValue(['u1'], { visibleToClients: false })]);
    await expect(service.get(CO, 'u1', clientActor)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('denies CLIENT_USER an upload referenced only by an archived FILE field', async () => {
    const { service } = build(
      [upload({ id: 'u1' })],
      [fileValue(['u1'], { visibleToClients: true, archivedAt: new Date('2026-02-01T00:00:00Z') })],
    );
    await expect(service.get(CO, 'u1', clientActor)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('allows an upload referenced by a visible FILE field', async () => {
    const { service } = build([upload({ id: 'u1' })], [fileValue(['u1'], { visibleToClients: true })]);
    await expect(service.get(CO, 'u1', clientActor)).resolves.toMatchObject({ id: 'u1' });
  });

  it('allows an upload referenced by one hidden and one visible FILE field', async () => {
    const { service } = build(
      [upload({ id: 'u1' })],
      [fileValue(['u1'], { visibleToClients: false }), fileValue(['u1', 'u9'], { visibleToClients: true })],
    );
    await expect(service.get(CO, 'u1', clientActor)).resolves.toMatchObject({ id: 'u1' });
  });

  it('keeps a plain panel attachment (no FILE field reference) readable', async () => {
    const { service } = build([upload({ id: 'u1' })], []);
    await expect(service.get(CO, 'u1', clientActor)).resolves.toMatchObject({ id: 'u1' });
  });

  it('ignores a FILE field row that holds other uploads only', async () => {
    const { service } = build([upload({ id: 'u1' })], [fileValue(['u-other'], { visibleToClients: false })]);
    await expect(service.get(CO, 'u1', clientActor)).resolves.toMatchObject({ id: 'u1' });
  });

  it('denies an unlinked, unreferenced asset upload that is not the client\'s own', async () => {
    const { service } = build([upload({ id: 'u1', attachedToId: null, uploaderId: 'staff-1' })], []);
    await expect(service.get(CO, 'u1', clientActor)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('allows an unlinked asset upload the client uploaded themselves', async () => {
    const { service } = build([upload({ id: 'u1', attachedToId: null, uploaderId: 'client-1' })], []);
    await expect(service.get(CO, 'u1', clientActor)).resolves.toMatchObject({ id: 'u1' });
  });

  it('denies an unlinked upload referenced only by a hidden field, even if it is the client\'s own', async () => {
    const { service } = build(
      [upload({ id: 'u1', attachedToId: null, uploaderId: 'client-1' })],
      [fileValue(['u1'], { visibleToClients: false })],
    );
    await expect(service.get(CO, 'u1', clientActor)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('does not look anything up for staff', async () => {
    const { service, refsQuery } = build(
      [upload({ id: 'u1' })],
      [fileValue(['u1'], { visibleToClients: false })],
    );
    await expect(service.get(CO, 'u1', staffActor)).resolves.toMatchObject({ id: 'u1' });
    expect(refsQuery).not.toHaveBeenCalled();
  });

  it('scopes the lookup to the company and FILE fields, with the id as a bound value', async () => {
    const { service, refsQuery } = build([upload({ id: 'u1' })], []);
    await service.get(CO, 'u1', clientActor);
    expect(refsQuery).toHaveBeenCalledTimes(1);
    const query = refsQuery.mock.calls[0]![0];
    expect(query.sql).toContain("f.field_type = 'FILE'");
    expect(query.sql).toMatch(/afv\.company_id = \?::uuid/);
    expect(query.sql).not.toContain('u1');
    expect(query.values).toEqual([CO, ['u1']]);
  });

  it('compares upload ids in any letter case', async () => {
    const { service, refsQuery } = build(
      [upload({ id: 'abc-1' })],
      [fileValue(['ABC-1'], { visibleToClients: false })],
    );
    await expect(service.get(CO, 'abc-1', clientActor)).rejects.toBeInstanceOf(NotFoundException);
    const { sql } = refsQuery.mock.calls[0]![0];
    expect(sql).toMatch(/lower\(e\.entry ->> 'uploadId'\) = ANY\(\?::text\[\]\)/);
  });

  it('steps over a field value that is not a list', async () => {
    const { service, refsQuery } = build([upload({ id: 'u1' })], []);
    await service.get(CO, 'u1', clientActor);
    expect(refsQuery.mock.calls[0]![0].sql).toContain("jsonb_typeof(afv.value) = 'array'");
  });
});

describe('UploadsService asset uploads and hidden FILE fields (lists)', () => {
  const rows = [
    upload({ id: 'u-hidden' }),
    upload({ id: 'u-visible' }),
    upload({ id: 'u-panel' }),
    upload({ id: 'u-unlinked', attachedToId: null }),
    upload({ id: 'u-own', attachedToId: null, uploaderId: 'client-1' }),
  ];
  const fieldValues = [
    fileValue(['u-hidden'], { visibleToClients: false }),
    fileValue(['u-visible'], { visibleToClients: true }),
  ];

  it('filters the photos listing in one batched lookup', async () => {
    const { service, refsQuery } = build(rows, fieldValues);
    const page = await service.listPhotos(CO, { actor: clientActor });
    expect(page.items.map((i) => i.id).sort()).toEqual(['u-own', 'u-panel', 'u-visible']);
    expect(refsQuery).toHaveBeenCalledTimes(1);
    expect(refsQuery.mock.calls[0]![0].values).toEqual([CO, rows.map((r) => r.id)]);
  });

  it('filters the attachments listing the same way', async () => {
    const { service } = build(rows, fieldValues);
    const page = await service.listAttachments(CO, {
      attachedToType: 'asset',
      attachedToId: 'asset-1',
      actor: clientActor,
    });
    expect(page.items.map((i) => i.id)).not.toContain('u-hidden');
    expect(page.items.map((i) => i.id)).toContain('u-visible');
  });

  it('leaves staff listings unfiltered and does no lookup', async () => {
    const { service, refsQuery } = build(rows, fieldValues);
    const page = await service.listPhotos(CO, { actor: staffActor });
    expect(page.items).toHaveLength(rows.length);
    expect(refsQuery).not.toHaveBeenCalled();
  });

  it('does no lookup when the page holds no asset uploads', async () => {
    const { service, refsQuery } = build(
      [upload({ id: 'u-art', attachedToType: 'article', attachedToId: 'art-1' })],
      [],
    );
    await service.listPhotos(CO, { actor: clientActor });
    expect(refsQuery).not.toHaveBeenCalled();
  });
});

describe('UploadsService.heldOnlyByHiddenFields', () => {
  it('names the ids every holder hides, and no other', async () => {
    const { service } = build([], [
      fileValue(['u-hidden', 'u-both'], { visibleToClients: false }),
      fileValue(['u-both', 'u-visible'], { visibleToClients: true }),
      fileValue(['u-archived'], { visibleToClients: true, archivedAt: new Date('2026-02-01T00:00:00Z') }),
    ]);
    const held = await service.heldOnlyByHiddenFields(CO, ['u-hidden', 'u-both', 'u-visible', 'u-archived', 'u-panel']);
    expect([...held].sort()).toEqual(['u-archived', 'u-hidden']);
  });
});

describe('UploadsService a file that was a FILE field value', () => {
  // Cleared or replaced in a hidden field: no field holds it, but it is not a
  // panel attachment either.
  it('is denied to a client once no field holds it', async () => {
    const { service } = build([upload({ id: 'u1', fileFieldUpload: true })], []);
    await expect(service.get(CO, 'u1', clientActor)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('stays readable to a client while a visible field holds it', async () => {
    const { service } = build(
      [upload({ id: 'u1', fileFieldUpload: true })],
      [fileValue(['u1'], { visibleToClients: true })],
    );
    await expect(service.get(CO, 'u1', clientActor)).resolves.toMatchObject({ id: 'u1' });
  });

  it('is left out of a client photo listing, beside a panel attachment that stays', async () => {
    const { service, assetFindMany } = build(
      [upload({ id: 'u-former', fileFieldUpload: true }), upload({ id: 'u-panel' })],
      [],
    );
    const page = await service.listPhotos(CO, { actor: clientActor });
    expect(page.items.map((i) => i.id)).toEqual(['u-panel']);
    // The flagged file needs no asset lookup.
    expect(assetFindMany).toHaveBeenCalledWith({
      where: { id: { in: ['asset-1'] }, companyId: CO },
      select: { id: true },
    });
  });

  it('stays readable to staff', async () => {
    const { service } = build([upload({ id: 'u1', fileFieldUpload: true })], []);
    await expect(service.get(CO, 'u1', staffActor)).resolves.toMatchObject({ id: 'u1' });
  });
});

describe('UploadsService client-readable FILE entries (asset version history)', () => {
  const former = 'aa000000-0000-4000-8000-000000000001';
  const panel = 'aa000000-0000-4000-8000-000000000002';

  it('applies the upload read rule, by id in any case, and skips ids that are not UUIDs', async () => {
    const { service, prisma } = build([upload({ id: former, fileFieldUpload: true }), upload({ id: panel })], []);
    const readable = await service.clientReadableFileUploadIds(CO, [former, panel.toUpperCase(), 'not-a-uuid'], clientActor);
    expect([...readable]).toEqual([panel]);
    const where = (prisma.upload.findMany as jest.Mock).mock.calls[0]![0].where;
    expect(where).toMatchObject({ companyId: CO, deletedAt: null, attachedToType: 'asset' });
    expect(where.id.in).toEqual([former, panel]);
  });

  it('reads nothing for no ids', async () => {
    const { service, prisma } = build([], []);
    expect(await service.clientReadableFileUploadIds(CO, ['x'], clientActor)).toEqual(new Set());
    expect(prisma.upload.findMany).not.toHaveBeenCalled();
  });
});

describe('UploadsService list pages for a client', () => {
  // Hidden rows lead the list and sit between visible ones.
  const rows = [
    upload({ id: 'h1', fileFieldUpload: true }),
    upload({ id: 'h2', fileFieldUpload: true }),
    upload({ id: 'h3', fileFieldUpload: true }),
    upload({ id: 'p1' }),
    upload({ id: 'p2' }),
    upload({ id: 'h4', fileFieldUpload: true }),
    upload({ id: 'p3' }),
  ];
  const hidden = ['h1', 'h2', 'h3', 'h4'];

  it('fills each page with readable rows and never returns a hidden id as the cursor', async () => {
    const { service } = build(rows, []);
    const first = await service.listPhotos(CO, { actor: clientActor, limit: 2 });
    expect(first.items.map((i) => i.id)).toEqual(['p1', 'p2']);
    expect(first.nextCursor).toBe('p2');
    const second = await service.listPhotos(CO, { actor: clientActor, limit: 2, cursor: first.nextCursor! });
    expect(second.items.map((i) => i.id)).toEqual(['p3']);
    expect(second.nextCursor).toBeNull();
    for (const cursor of [first.nextCursor, second.nextCursor]) {
      expect(hidden).not.toContain(cursor);
    }
  });

  it('ends with no cursor when only hidden rows are left', async () => {
    const { service } = build([upload({ id: 'p1' }), ...hidden.map((id) => upload({ id, fileFieldUpload: true }))], []);
    const page = await service.listPhotos(CO, { actor: clientActor, limit: 1 });
    expect(page.items.map((i) => i.id)).toEqual(['p1']);
    expect(page.nextCursor).toBeNull();
  });

  it('keeps paging when a selected row is deleted before it is fetched', async () => {
    const list = ['p1', 'p2', 'p3', 'p4'].map((id) => upload({ id }));
    const { service, prisma } = build(list, []);
    const findMany = prisma.upload.findMany as jest.Mock;
    const real = findMany.getMockImplementation()!;
    // p2 is chosen by the page query, then deleted before the row fetch.
    findMany.mockImplementation(async (args: { where?: { id?: { in?: string[] } } }) => {
      const found = (await real(args)) as Upload[];
      return args?.where?.id?.in ? found.filter((r) => r.id !== 'p2') : found;
    });
    const page = await service.listPhotos(CO, { actor: clientActor, limit: 2 });
    expect(page.items.map((i) => i.id)).toEqual(['p1', 'p3']);
    expect(page.nextCursor).toBe('p3');
  });

  it('checks a cursor from the caller against the read rule, but not its own continuation', async () => {
    const { service, pageQuery } = build(rows, []);
    // From the caller's cursor h1, the first batch (h2, h3, p1) fills one
    // item of two, so a second batch starts after p1.
    await service.listPhotos(CO, { actor: clientActor, limit: 2, cursor: 'h1' });
    expect(pageQuery).toHaveBeenCalledTimes(2);
    const [first, second] = pageQuery.mock.calls.map(([q]) => q);
    expect(first!.sql).toContain('c.deleted_at IS NULL');
    expect(first!.values).toContain('h1');
    expect(second!.sql).not.toContain('c.deleted_at IS NULL');
    expect(second!.values).toContain('p1');
  });

  it('chooses a client page in the database by the client read rule', async () => {
    const { service, pageQuery } = build(rows, []);
    await service.listPhotos(CO, { actor: clientActor, limit: 2 });
    const { sql } = pageQuery.mock.calls[0]![0];
    expect(sql).toContain('file_field_upload');
    expect(sql).toContain('ORDER BY u.created_at DESC, u.id ASC');
  });

  it('pages staff through every row', async () => {
    const { service, pageQuery } = build(rows, []);
    const first = await service.listPhotos(CO, { actor: staffActor, limit: 2 });
    expect(first.items.map((i) => i.id)).toEqual(['h1', 'h2']);
    expect(first.nextCursor).toBe('h2');
    expect(pageQuery).not.toHaveBeenCalled();
  });

  it('reads one batch for a staff page, even when the page comes out short', async () => {
    const { service, prisma } = build(rows, []);
    const findMany = prisma.upload.findMany as jest.Mock;
    // The gallery filter drops every row of this batch.
    jest.spyOn(service as never, 'filterForActor').mockResolvedValue([] as never);
    const page = await service.listPhotos(CO, { actor: staffActor, limit: 2 });
    expect(page.items).toEqual([]);
    expect(page.nextCursor).toBe('h2');
    expect(findMany.mock.calls.filter(([args]) => args?.orderBy)).toHaveLength(1);
  });
});

describe('UploadsService a file whose linked asset no longer exists', () => {
  // Purging an asset removes its field values but not its upload rows, so a
  // file from a hidden field would otherwise pass for a panel attachment.
  const meta = { ip: '127.0.0.1', userAgent: 'jest' };

  it('is denied to a client', async () => {
    const { service } = build([upload({ id: 'u1' })], [], []);
    await expect(service.get(CO, 'u1', clientActor)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('looks the asset up in the same company, once for the whole list', async () => {
    const rows = [
      upload({ id: 'u-purged', attachedToId: 'asset-gone' }),
      upload({ id: 'u-panel' }),
      upload({ id: 'u-also-panel' }),
    ];
    const { service, assetFindMany } = build(rows, []);
    const page = await service.listPhotos(CO, { actor: clientActor });
    expect(page.items.map((i) => i.id).sort()).toEqual(['u-also-panel', 'u-panel']);
    expect(assetFindMany).toHaveBeenCalledTimes(1);
    expect(assetFindMany).toHaveBeenCalledWith({
      where: { id: { in: ['asset-gone', 'asset-1'] }, companyId: CO },
      select: { id: true },
    });
  });

  it('stays readable while a visible field of another asset holds it', async () => {
    const { service } = build(
      [upload({ id: 'u1' })],
      [fileValue(['u1'], { visibleToClients: true })],
      [],
    );
    await expect(service.get(CO, 'u1', clientActor)).resolves.toMatchObject({ id: 'u1' });
  });

  it('is not looked up for staff, for unlinked uploads or for uploads a field holds', async () => {
    const staff = build([upload({ id: 'u1' })], [], []);
    await expect(staff.service.get(CO, 'u1', staffActor)).resolves.toMatchObject({ id: 'u1' });
    expect(staff.assetFindMany).not.toHaveBeenCalled();

    const unlinked = build([upload({ id: 'u1', attachedToId: null, uploaderId: 'client-1' })], []);
    await unlinked.service.get(CO, 'u1', clientActor);
    expect(unlinked.assetFindMany).not.toHaveBeenCalled();

    const held = build([upload({ id: 'u1' })], [fileValue(['u1'], { visibleToClients: true })]);
    await held.service.get(CO, 'u1', clientActor);
    expect(held.assetFindMany).not.toHaveBeenCalled();
  });

  describe('delete is behind the same read rule for a client', () => {
    it('refuses to delete a file held by a hidden FILE field', async () => {
      const { service, prisma } = build([upload({ id: 'u1' })], [fileValue(['u1'], { visibleToClients: false })]);
      await expect(service.softDelete(clientActor, CO, 'u1', meta)).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.upload.updateMany).not.toHaveBeenCalled();
    });

    it('refuses to delete a file of an asset that no longer exists', async () => {
      const { service, prisma } = build([upload({ id: 'u1' })], [], []);
      await expect(service.softDelete(clientActor, CO, 'u1', meta)).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.upload.updateMany).not.toHaveBeenCalled();
    });

    it('refuses the photos-page delete the same way', async () => {
      const { service, prisma } = build([upload({ id: 'u1' })], [fileValue(['u1'], { visibleToClients: false })]);
      await expect(service.softDeleteFromPhotos(clientActor, CO, 'u1', meta)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(prisma.upload.updateMany).not.toHaveBeenCalled();
    });

    it('still lets a client delete a file in a visible field', async () => {
      const { service, prisma } = build([upload({ id: 'u1' })], [fileValue(['u1'], { visibleToClients: true })]);
      await service.softDelete(clientActor, CO, 'u1', meta);
      expect(prisma.upload.updateMany).toHaveBeenCalledTimes(1);
    });

    it('leaves staff delete unchanged and does no lookup', async () => {
      const { service, prisma, refsQuery } = build(
        [upload({ id: 'u1' })],
        [fileValue(['u1'], { visibleToClients: false })],
      );
      await service.softDelete(staffActor, CO, 'u1', meta);
      expect(prisma.upload.updateMany).toHaveBeenCalledTimes(1);
      expect(refsQuery).not.toHaveBeenCalled();
    });

    // The delete gate covers asset uploads only. Every other type deletes
    // exactly as it did before, so these two stay deletable by a client.
    it('lets a client delete their own pending upload with no attachment type, as before', async () => {
      const { service, prisma } = build([
        upload({ id: 'u1', attachedToType: null, attachedToId: null, uploaderId: 'client-1' }),
      ], []);
      await service.softDelete(clientActor, CO, 'u1', meta);
      expect(prisma.upload.updateMany).toHaveBeenCalledTimes(1);
    });

    it('lets a client delete their own not-yet-live article upload, as before', async () => {
      const { service, prisma } = build([
        upload({ id: 'u1', attachedToType: 'article', attachedToId: null, uploaderId: 'client-1' }),
      ], []);
      await service.softDelete(clientActor, CO, 'u1', meta);
      expect(prisma.upload.updateMany).toHaveBeenCalledTimes(1);
    });

    it('lets a client delete the same two from the photos page, as before', async () => {
      const { service, prisma } = build([
        upload({ id: 'u1', attachedToType: null, attachedToId: null, uploaderId: 'client-1' }),
        upload({ id: 'u2', attachedToType: 'article', attachedToId: null, uploaderId: 'client-1' }),
      ], []);
      (service as unknown as { classifyArticleUpload: () => Promise<null> }).classifyArticleUpload =
        async () => null; // no article embeds it: orphan, deletable
      await service.softDeleteFromPhotos(clientActor, CO, 'u1', meta);
      await service.softDeleteFromPhotos(clientActor, CO, 'u2', meta);
      expect(prisma.upload.updateMany).toHaveBeenCalledTimes(2);
    });

    it('lists a client\'s own unlinked asset upload with the uploader id withheld', async () => {
      // Ownership reads the raw row; only the served copy is scrubbed.
      const { service } = build([
        upload({ id: 'u1', attachedToId: null, uploaderId: 'client-1' }),
        upload({ id: 'u2', attachedToId: null, uploaderId: 'staff-1' }),
      ], []);
      const out = await service.listAttachments(CO, {
        attachedToType: 'asset',
        attachedToId: 'asset-1',
        actor: clientActor,
      });
      expect(out.items.map((i) => i.id)).toEqual(['u1']);
      expect(out.items[0]!.uploaderId).toBeNull();
    });

    it('keeps restore and restore-info SUPER_ADMIN-only, so a client cannot reach them', async () => {
      const { service } = build([upload({ id: 'u1' })], []);
      await expect(service.restore(clientActor, CO, 'u1', meta)).rejects.toThrow('SUPER_ADMIN');
      await expect(service.restoreInfo(clientActor, CO, 'u1')).rejects.toThrow('SUPER_ADMIN');
    });
  });
});
