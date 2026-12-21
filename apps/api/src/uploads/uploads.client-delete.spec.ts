import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { Upload } from '@prisma/client';
import { UploadsService } from './uploads.service.js';
import { FULL_PASSWORD_ACCESS, NO_PASSWORD_ACCESS } from '../passwords/password-access-policy.js';

/**
 * A user may not delete a file they may not read. Delete and the photos
 * delete run the same rule `assertReadable` applies to reads, for every
 * parent type that carries client visibility, and the password allow-list
 * holds for every non-super role. Attachments to a parent the actor
 * cannot read are refused at init and confirm (`assertAttachmentParent`).
 */

const CO = 'c1';
const meta = { ip: '127.0.0.1', userAgent: 'jest' };
const client = { id: 'client-1', role: 'CLIENT_USER', passwordAccess: FULL_PASSWORD_ACCESS } as never;
const operator = { id: 'op-1', role: 'OPERATOR', passwordAccess: FULL_PASSWORD_ACCESS } as never;
const operatorNoDefault = { id: 'op-1', role: 'OPERATOR', passwordAccess: NO_PASSWORD_ACCESS } as never;
const superAdmin = { id: 'sa-1', role: 'SUPER_ADMIN', passwordAccess: FULL_PASSWORD_ACCESS } as never;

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
    attachedToType: 'article',
    attachedToId: 'parent-1',
    fileFieldUpload: false,
    caption: null,
    deletedAt: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...over,
  };
}

type Parents = {
  article?: Record<string, unknown> | null;
  password?: Record<string, unknown> | null;
  assetField?: Record<string, unknown> | null;
};

/**
 * Parent lookups honour the `where` the service passes, the way Postgres
 * would, so a visibility or archive filter that is missing shows up.
 */
function matches(row: Record<string, unknown> | null | undefined, where: Record<string, unknown>) {
  if (!row) return null;
  for (const [k, v] of Object.entries(where)) {
    if (k === 'id' || k === 'companyId') continue;
    if (row[k] !== v) return null;
  }
  return row;
}

function build(row: Upload, parents: Parents) {
  const prisma = {
    upload: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findFirstOrThrow: jest.fn().mockResolvedValue({ ...row, deletedAt: new Date('2026-03-01T00:00:00Z') }),
      findFirst: jest.fn().mockResolvedValue(row),
      findMany: jest.fn().mockResolvedValue([row]),
    },
    article: {
      findFirst: jest.fn(async (a: { where: Record<string, unknown> }) => matches(parents.article, a.where)),
      findMany: jest.fn(async (a: { where: Record<string, unknown> }) => {
        const hit = matches(parents.article, a.where);
        return hit ? [hit] : [];
      }),
    },
    password: {
      findFirst: jest.fn(async (a: { where: Record<string, unknown> }) => matches(parents.password, a.where)),
    },
    assetField: {
      findFirst: jest.fn(async (a: { where: Record<string, unknown> }) => matches(parents.assetField, a.where)),
    },
    asset: { findFirst: jest.fn().mockResolvedValue({ id: 'asset-1' }) },
    // A client list page is chosen in SQL (`clientPageRows`): here the one row.
    $queryRaw: jest.fn(async (query: { sql: string }) =>
      query.sql.includes('ORDER BY u.created_at') ? [{ id: row.id }] : [],
    ),
  };
  const audit = { log: jest.fn() };
  const redisGet = jest.fn();
  const storage = { ensureBucket: jest.fn(), uploadKey: jest.fn(() => 'key'), headObject: jest.fn() };
  const service = new UploadsService(
    prisma as never,
    storage as never,
    { client: { set: jest.fn(), get: redisGet } } as never,
    audit as never,
    { values: { MAX_UPLOAD_MB: 1, ALLOWED_UPLOAD_MIME: 'image/png' } } as never,
  );
  return { service, prisma, redisGet, storage };
}

const visibleArticle = { id: 'parent-1', visibleToClients: true, archivedAt: null };
const hiddenArticle = { id: 'parent-1', visibleToClients: false, archivedAt: null };
const archivedArticle = { id: 'parent-1', visibleToClients: true, archivedAt: new Date('2026-02-01') };
const visiblePassword = {
  id: 'parent-1',
  companyId: CO,
  visibleToClients: true,
  archivedAt: null,
  restrictedToUserIds: [] as string[],
};

describe('client delete of an upload on a parent the client cannot read', () => {
  const cases: Array<[string, Upload, Parents, Parents]> = [
    ['hidden article', upload({ id: 'u1', attachedToType: 'article' }), { article: hiddenArticle }, { article: visibleArticle }],
    ['archived article', upload({ id: 'u1', attachedToType: 'article' }), { article: archivedArticle }, { article: visibleArticle }],
    ['hidden password', upload({ id: 'u1', attachedToType: 'password' }), { password: { ...visiblePassword, visibleToClients: false } }, { password: visiblePassword }],
    ['archived password', upload({ id: 'u1', attachedToType: 'password' }), { password: { ...visiblePassword, archivedAt: new Date('2026-02-01') } }, { password: visiblePassword }],
    ['hidden asset field', upload({ id: 'u1', attachedToType: 'asset_field' }), { assetField: { id: 'parent-1', visibleToClients: false, archivedAt: null } }, { assetField: { id: 'parent-1', visibleToClients: true, archivedAt: null } }],
  ];

  it.each(cases)('softDelete refuses a client on a %s with 404 and writes nothing', async (_n, row, hidden) => {
    const { service, prisma } = build(row, hidden);
    await expect(service.softDelete(client, CO, 'u1', meta)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.upload.updateMany).not.toHaveBeenCalled();
  });

  it.each(cases)('softDeleteFromPhotos refuses a client on a %s with 404 and writes nothing', async (_n, row, hidden) => {
    const { service, prisma } = build(row, hidden);
    await expect(service.softDeleteFromPhotos(client, CO, 'u1', meta)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.upload.updateMany).not.toHaveBeenCalled();
  });

  it.each(cases)('softDelete still lets a client delete on a readable %s', async (_n, row, _hidden, readable) => {
    const { service, prisma } = build(row, readable);
    await expect(service.softDelete(client, CO, 'u1', meta)).resolves.toMatchObject({ id: 'u1' });
    expect(prisma.upload.updateMany).toHaveBeenCalledTimes(1);
  });

  it.each(cases)('softDelete leaves staff unchanged on a hidden %s', async (name, row, hidden) => {
    // Staff are not narrowed by client visibility. A password parent is
    // governed by the allow-list instead (see below), and this one has none.
    void name;
    const { service, prisma } = build(row, hidden);
    await expect(service.softDelete(operator, CO, 'u1', meta)).resolves.toMatchObject({ id: 'u1' });
    expect(prisma.upload.updateMany).toHaveBeenCalledTimes(1);
  });
});

describe('deleting a password attachment honours the allow-list', () => {
  const row = upload({ id: 'u1', attachedToType: 'password' });
  const restricted = { ...visiblePassword, restrictedToUserIds: ['someone-else'] };

  it.each([
    ['softDelete', (s: UploadsService, a: never) => s.softDelete(a, CO, 'u1', meta)],
    ['softDeleteFromPhotos', (s: UploadsService, a: never) => s.softDeleteFromPhotos(a, CO, 'u1', meta)],
  ] as const)('%s refuses an operator who is not on the list', async (_n, call) => {
    const { service, prisma } = build(row, { password: restricted });
    await expect(call(service, operator)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.upload.updateMany).not.toHaveBeenCalled();
  });

  it('refuses an operator the company default does not cover', async () => {
    const { service, prisma } = build(row, { password: visiblePassword });
    await expect(service.softDelete(operatorNoDefault, CO, 'u1', meta)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.upload.updateMany).not.toHaveBeenCalled();
  });

  it('allows an operator on the list, and a super admin', async () => {
    const onList = { ...visiblePassword, restrictedToUserIds: ['op-1'] };
    const a = build(row, { password: onList });
    await expect(a.service.softDelete(operatorNoDefault, CO, 'u1', meta)).resolves.toMatchObject({ id: 'u1' });
    const b = build(row, { password: restricted });
    await expect(b.service.softDelete(superAdmin, CO, 'u1', meta)).resolves.toMatchObject({ id: 'u1' });
  });
});

describe('attaching an upload to a parent the actor cannot read', () => {
  const init = (service: UploadsService, actor: never, type: 'article' | 'asset_field' | 'password') =>
    service.init(actor, CO, {
      filename: 'f.png',
      mimeType: 'image/png',
      sizeBytes: 5,
      attachedToType: type,
      attachedToId: 'parent-1',
    } as never);

  it('init refuses a client on a hidden or archived article', async () => {
    for (const article of [hiddenArticle, archivedArticle]) {
      const { service } = build(upload({ id: 'u1' }), { article });
      await expect(init(service, client, 'article')).rejects.toBeInstanceOf(BadRequestException);
    }
  });

  it('init refuses a client on a hidden asset field', async () => {
    const { service } = build(upload({ id: 'u1' }), {
      assetField: { id: 'parent-1', visibleToClients: false, archivedAt: null },
    });
    await expect(init(service, client, 'asset_field')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('init refuses a client on an archived password', async () => {
    const { service } = build(upload({ id: 'u1' }), {
      password: { ...visiblePassword, archivedAt: new Date('2026-02-01') },
    });
    await expect(init(service, client, 'password')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('init still accepts a client on a visible article and staff on a hidden one', async () => {
    const ok = build(upload({ id: 'u1' }), { article: visibleArticle });
    await expect(init(ok.service, client, 'article')).resolves.toMatchObject({ relayUrl: expect.any(String) });
    const staff = build(upload({ id: 'u1' }), { article: hiddenArticle });
    await expect(init(staff.service, operator, 'article')).resolves.toMatchObject({ relayUrl: expect.any(String) });
  });
});

describe('the uploader id is not served to a client user', () => {
  const row = upload({ id: 'u1', attachedToType: 'article', uploaderId: 'staff-uploader-1' });

  it('get: null for a client, the id for staff', async () => {
    const { service } = build(row, { article: visibleArticle });
    expect(await service.get(CO, 'u1', client)).toMatchObject({ id: 'u1', uploaderId: null });
    expect(await service.get(CO, 'u1', operator)).toMatchObject({ uploaderId: 'staff-uploader-1' });
  });

  it('list (attachments): null for a client, the id for staff', async () => {
    const { service } = build(row, { article: visibleArticle });
    const args = { attachedToType: 'article', attachedToId: 'parent-1' } as const;
    const c = await service.listAttachments(CO, { ...args, actor: client });
    expect(c.items).toHaveLength(1);
    expect(c.items[0]!.uploaderId).toBeNull();
    const s = await service.listAttachments(CO, { ...args, actor: operator });
    expect(s.items[0]!.uploaderId).toBe('staff-uploader-1');
  });

  it('delete: the returned row carries null for a client, the id for staff', async () => {
    const c = build(row, { article: visibleArticle });
    expect(await c.service.softDelete(client, CO, 'u1', meta)).toMatchObject({ uploaderId: null });
    const s = build(row, { article: visibleArticle });
    expect(await s.service.softDelete(operator, CO, 'u1', meta)).toMatchObject({ uploaderId: 'staff-uploader-1' });
  });
});

describe('client delete of an orphan article upload (no attachedToId)', () => {
  it('lets a client delete their own', async () => {
    const own = upload({ id: 'u1', attachedToType: 'article', attachedToId: null, uploaderId: 'client-1' });
    const { service, prisma } = build(own, {});
    await expect(service.softDelete(client, CO, 'u1', meta)).resolves.toMatchObject({ id: 'u1' });
    expect(prisma.upload.updateMany).toHaveBeenCalledTimes(1);
  });

  it('refuses a client someone else\'s with 404 and writes nothing', async () => {
    const theirs = upload({ id: 'u1', attachedToType: 'article', attachedToId: null, uploaderId: 'staff-1' });
    const { service, prisma } = build(theirs, {});
    // `assertReadable` classifies an unparented article upload; nothing embeds it.
    (service as unknown as { classifyArticleUploads: () => Promise<Map<string, unknown>> }).classifyArticleUploads =
      async () => new Map<string, unknown>();
    await expect(service.softDelete(client, CO, 'u1', meta)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.upload.updateMany).not.toHaveBeenCalled();
  });
});

describe('staff delete on an archived password\'s file', () => {
  it('still works for an operator the password allows, and for a super admin', async () => {
    const row = upload({ id: 'u1', attachedToType: 'password' });
    const archived = { ...visiblePassword, archivedAt: new Date('2026-02-01') };
    const a = build(row, { password: archived });
    await expect(a.service.softDelete(operator, CO, 'u1', meta)).resolves.toMatchObject({ id: 'u1' });
    const b = build(row, { password: archived });
    await expect(b.service.softDelete(superAdmin, CO, 'u1', meta)).resolves.toMatchObject({ id: 'u1' });
  });
});

describe('confirm() attaches only to a parent the actor can read', () => {
  const pending = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      companyId: CO,
      filename: 'f.png',
      mimeType: 'image/png',
      sizeBytes: 5,
      storageKey: 'k',
      uploaderId: 'client-1',
      attachedToType: null,
      attachedToId: null,
      ...over,
    });
  const confirm = (service: UploadsService, input: Record<string, unknown>) =>
    service.confirm(client, CO, { uploadId: 'u1', ...input } as never, meta);

  it('refuses a hidden article named at confirm, before touching storage', async () => {
    const { service, redisGet, storage } = build(upload({ id: 'u1' }), { article: hiddenArticle });
    redisGet.mockResolvedValue(pending());
    await expect(
      confirm(service, { attachedToType: 'article', attachedToId: 'parent-1' }),
    ).rejects.toMatchObject({ response: { error: 'AttachmentParentInvalid' } });
    expect(storage.headObject).not.toHaveBeenCalled();
  });

  it('refuses a hidden parent stored at init when confirm names none', async () => {
    const { service, redisGet, storage } = build(upload({ id: 'u1' }), {
      assetField: { id: 'parent-1', visibleToClients: false, archivedAt: null },
    });
    redisGet.mockResolvedValue(pending({ attachedToType: 'asset_field', attachedToId: 'parent-1' }));
    await expect(confirm(service, {})).rejects.toBeInstanceOf(BadRequestException);
    expect(storage.headObject).not.toHaveBeenCalled();
  });

  it('lets a visible article through to the storage step', async () => {
    const { service, redisGet, storage } = build(upload({ id: 'u1' }), { article: visibleArticle });
    redisGet.mockResolvedValue(pending());
    storage.headObject.mockResolvedValue(null);
    await expect(
      confirm(service, { attachedToType: 'article', attachedToId: 'parent-1' }),
    ).rejects.toMatchObject({ response: { error: 'UploadNotFound' } });
    expect(storage.headObject).toHaveBeenCalledTimes(1);
  });
});
