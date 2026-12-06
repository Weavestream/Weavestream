import { NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { UploadsService } from './uploads.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { AuthedUser } from '../common/current-user.decorator.js';
import { FULL_PASSWORD_ACCESS } from '../passwords/password-access-policy.js';

/**
 * DB-backed proof that a CLIENT_USER cannot reach a file held by a FILE
 * field hidden from clients, or a file whose asset no longer exists. Runs the
 * real SQL.
 *
 * Opt-in via `WEAVESTREAM_RUN_DB_INTEGRATION_TESTS=1`, like the other
 * `*.db.spec.ts` files. Every row uses the ids below and is removed in
 * `afterAll`. Run locally with:
 *   WEAVESTREAM_RUN_DB_INTEGRATION_TESTS=1 pnpm --filter @weavestream/api test uploads.client-files.db
 */
const describeIfDb =
  process.env.WEAVESTREAM_RUN_DB_INTEGRATION_TESTS === '1' ? describe : describe.skip;

const id = (suffix: string) => `3fc10000-0000-4000-8000-${suffix.padStart(12, '0')}`;

const COMPANY = id('c001');
const OTHER_COMPANY = id('c002');
const LAYOUT = id('d001');
const ASSET = id('b001');
const OTHER_ASSET = id('b002');
const PURGED_ASSET = id('b003'); // no row, as after a purge
const FIELD_VISIBLE = id('f001');
const FIELD_HIDDEN = id('f002');
const FIELD_ARCHIVED = id('f003');
const FIELD_NOT_A_LIST = id('f004');
const FIELD_MIXED = id('f005');

const U = {
  inHidden: id('e001'),
  inVisible: id('e002'),
  inBoth: id('e003'),
  inArchived: id('e004'),
  panel: id('e005'),
  noLongerHeld: id('e006'),
  purgedAsset: id('e007'),
  assetOfOtherCompany: id('e009'),
  inHiddenUpperCase: id('e00a'),
  unlinkedOwn: id('e008'),
};

function actor(role: 'OPERATOR' | 'CLIENT_USER'): AuthedUser {
  return {
    id: id(role === 'OPERATOR' ? 'a001' : 'a002'),
    email: `uploads-client-files-spec-${role.toLowerCase()}@example.com`,
    role,
    globalAccess: role === 'OPERATOR' ? 'FULL' : null,
    platformCapabilities: [],
    sessionId: id('a003'),
    mfaEnforcementCompletedAt: null,
    mfaPending: false,
    passwordAccess: FULL_PASSWORD_ACCESS,
  };
}

const OPERATOR = actor('OPERATOR');
const CLIENT = actor('CLIENT_USER');

describeIfDb('uploads: client access to files in hidden FILE fields (DB integration)', () => {
  const prisma = new PrismaService();
  const uploads = new UploadsService(
    prisma,
    {} as never,
    { client: {} } as never,
    { log: async () => undefined } as never,
    { values: { MAX_UPLOAD_MB: 1, ALLOWED_UPLOAD_MIME: '' } } as never,
  );

  async function cleanup() {
    await prisma.upload.deleteMany({ where: { companyId: COMPANY } });
    await prisma.asset.deleteMany({ where: { companyId: { in: [COMPANY, OTHER_COMPANY] } } });
    await prisma.assetField.deleteMany({ where: { assetLayoutId: LAYOUT } });
    await prisma.assetLayout.deleteMany({ where: { id: LAYOUT } });
    await prisma.company.deleteMany({ where: { id: { in: [COMPANY, OTHER_COMPANY] } } });
  }

  const readable = async (uploadId: string, who: AuthedUser) => {
    try {
      await uploads.get(COMPANY, uploadId, who);
      return true;
    } catch (err) {
      if (err instanceof NotFoundException) return false;
      throw err;
    }
  };

  beforeAll(async () => {
    await prisma.$connect();
    await cleanup();
    await prisma.company.createMany({
      data: [
        { id: COMPANY, name: 'Uploads Client Files Spec Co', slug: 'uploads-client-files-spec' },
        { id: OTHER_COMPANY, name: 'Uploads Client Files Spec Other Co', slug: 'uploads-client-files-spec-other' },
      ],
    });
    await prisma.assetLayout.create({
      data: {
        id: LAYOUT,
        name: 'Uploads Client Files Spec',
        slug: 'uploads-client-files-spec',
        icon: 'dns',
        color: '#0d7d72',
        fields: {
          create: [
            { id: FIELD_VISIBLE, name: 'Visible docs', slug: 'visible_docs', fieldType: 'FILE', position: 0 },
            {
              id: FIELD_HIDDEN,
              name: 'Hidden docs',
              slug: 'hidden_docs',
              fieldType: 'FILE',
              position: 1,
              visibleToClients: false,
            },
            {
              id: FIELD_ARCHIVED,
              name: 'Archived docs',
              slug: 'archived_docs',
              fieldType: 'FILE',
              position: 2,
              archivedAt: new Date('2026-01-01T00:00:00Z'),
            },
            {
              id: FIELD_NOT_A_LIST,
              name: 'Odd docs',
              slug: 'odd_docs',
              fieldType: 'FILE',
              position: 3,
              visibleToClients: false,
            },
            {
              id: FIELD_MIXED,
              name: 'Mixed docs',
              slug: 'mixed_docs',
              fieldType: 'FILE',
              position: 4,
              visibleToClients: false,
            },
          ],
        },
      },
    });
    await prisma.asset.createMany({
      data: [
        { id: ASSET, companyId: COMPANY, assetLayoutId: LAYOUT, name: 'Spec asset' },
        { id: OTHER_ASSET, companyId: OTHER_COMPANY, assetLayoutId: LAYOUT, name: 'Spec other asset' },
      ],
    });
    const row = (uploadId: string, over: Partial<Prisma.UploadUncheckedCreateInput> = {}) => ({
      id: uploadId,
      companyId: COMPANY,
      filename: `${uploadId}.png`,
      mimeType: 'image/png',
      sizeBytes: 10,
      storageKey: `uploads-client-files-spec/${uploadId}`,
      sha256: 'abc',
      isImage: true,
      attachedToType: 'asset',
      attachedToId: ASSET,
      ...over,
    });
    await prisma.upload.createMany({
      data: [
        // An asset save flags every upload it puts in a FILE field.
        row(U.inHidden, { fileFieldUpload: true }),
        row(U.inVisible, { fileFieldUpload: true }),
        row(U.inBoth, { fileFieldUpload: true }),
        row(U.inArchived, { fileFieldUpload: true }),
        row(U.panel),
        // Cleared or replaced in a field since: flagged, held by none.
        row(U.noLongerHeld, { fileFieldUpload: true }),
        row(U.purgedAsset, { attachedToId: PURGED_ASSET }),
        row(U.assetOfOtherCompany, { attachedToId: OTHER_ASSET }),
        row(U.inHiddenUpperCase),
        row(U.unlinkedOwn, { attachedToId: null, uploaderId: null }),
      ],
    });
    const entry = (uploadId: string) => ({ uploadId, filename: `${uploadId}.png` });
    await prisma.assetFieldValue.createMany({
      data: [
        { companyId: COMPANY, assetId: ASSET, assetFieldId: FIELD_VISIBLE, value: [entry(U.inVisible), entry(U.inBoth)] },
        { companyId: COMPANY, assetId: ASSET, assetFieldId: FIELD_HIDDEN, value: [entry(U.inHidden), entry(U.inBoth), entry(U.inHiddenUpperCase.toUpperCase())] },
        { companyId: COMPANY, assetId: ASSET, assetFieldId: FIELD_ARCHIVED, value: [entry(U.inArchived)] },
        // Values of the wrong shape, which the query must step over.
        { companyId: COMPANY, assetId: ASSET, assetFieldId: FIELD_NOT_A_LIST, value: { uploadId: U.panel } },
        {
          companyId: COMPANY,
          assetId: ASSET,
          assetFieldId: FIELD_MIXED,
          value: [1, 'x', null, [], { noUploadId: true }, { uploadId: 7 }],
        },
      ],
    });
  });

  afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
  });

  it('denies a client a file held only by a hidden FILE field', async () => {
    expect(await readable(U.inHidden, CLIENT)).toBe(false);
  });

  it('denies a client a file held only by an archived FILE field', async () => {
    expect(await readable(U.inArchived, CLIENT)).toBe(false);
  });

  it('allows a client a file held by a visible FILE field, alone or beside a hidden one', async () => {
    expect(await readable(U.inVisible, CLIENT)).toBe(true);
    expect(await readable(U.inBoth, CLIENT)).toBe(true);
  });

  it('allows a client a plain panel attachment', async () => {
    expect(await readable(U.panel, CLIENT)).toBe(true);
  });

  // Cleared or replaced in a hidden field: version history keeps the file,
  // and the field it came from is no longer known.
  it('denies a client a file that was a FILE field value and no field holds now', async () => {
    expect(await readable(U.noLongerHeld, CLIENT)).toBe(false);
  });

  it('denies a client a file whose asset is gone, or belongs to another company', async () => {
    expect(await readable(U.purgedAsset, CLIENT)).toBe(false);
    expect(await readable(U.assetOfOtherCompany, CLIENT)).toBe(false);
  });

  it('denies a file of a hidden field whose stored id is in upper case', async () => {
    expect(await readable(U.inHiddenUpperCase, CLIENT)).toBe(false);
  });

  it('denies a client an unlinked asset upload that is not theirs', async () => {
    expect(await readable(U.unlinkedOwn, CLIENT)).toBe(false);
  });

  it('allows staff every one of them', async () => {
    for (const uploadId of Object.values(U)) {
      expect(await readable(uploadId, OPERATOR)).toBe(true);
    }
  });

  it('filters a client photo listing the same way, and leaves staff the full list', async () => {
    const clientPage = await uploads.listPhotos(COMPANY, { actor: CLIENT, limit: 50 });
    expect(clientPage.items.map((i) => i.id).sort()).toEqual(
      [U.inVisible, U.inBoth, U.panel].sort(),
    );
    const staffPage = await uploads.listPhotos(COMPANY, { actor: OPERATOR, limit: 50 });
    expect(staffPage.items).toHaveLength(Object.keys(U).length);
  });

  it('pages a client from a hidden upload id as from an id that does not exist', async () => {
    const fromHidden = await uploads.listPhotos(COMPANY, { actor: CLIENT, limit: 50, cursor: U.inHidden });
    const fromMissing = await uploads.listPhotos(COMPANY, {
      actor: CLIENT,
      limit: 50,
      cursor: '3fc10000-0000-4000-8000-00000000ffff',
    });
    expect(fromHidden).toEqual({ items: [], nextCursor: null });
    expect(fromMissing).toEqual({ items: [], nextCursor: null });
  });

  it('pages a client one row at a time through the same rows, in the staff order', async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await uploads.listPhotos(COMPANY, { actor: CLIENT, limit: 1, cursor });
      seen.push(...page.items.map((item) => item.id));
      if (!page.nextCursor) break;
      expect(page.items.map((item) => item.id)).toEqual([page.nextCursor]);
      cursor = page.nextCursor;
    }
    const staffOrder = (await uploads.listPhotos(COMPANY, { actor: OPERATOR, limit: 50 })).items.map((i) => i.id);
    expect(seen).toEqual(staffOrder.filter((id) => [U.inVisible, U.inBoth, U.panel].includes(id)));
  });
});
