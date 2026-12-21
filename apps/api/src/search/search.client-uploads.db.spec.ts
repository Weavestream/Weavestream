import { NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { runWithTenantContext, type TenantContext } from '@weavestream/shared/server';
import { SearchService } from './search.service.js';
import { UploadsService } from '../uploads/uploads.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { AuthedUser } from '../common/current-user.decorator.js';
import { FULL_PASSWORD_ACCESS } from '../passwords/password-access-policy.js';

/**
 * DB-backed proof that search hits of type `upload` for a client user
 * follow the same read rule as `UploadsService`, so a file name or snippet
 * of a file the client cannot open is never returned, and paging cannot
 * reveal it. The suite also compares the search SQL with
 * `UploadsService.get` upload by upload, so the two rules cannot drift.
 *
 * Opt-in via `WEAVESTREAM_RUN_DB_INTEGRATION_TESTS=1`, like the other
 * `*.db.spec.ts` files. Every row uses the ids below and is removed in
 * `afterAll`. Run locally with:
 *   WEAVESTREAM_RUN_DB_INTEGRATION_TESTS=1 pnpm --filter @weavestream/api test search.client-uploads.db
 */
const describeIfDb =
  process.env.WEAVESTREAM_RUN_DB_INTEGRATION_TESTS === '1' ? describe : describe.skip;

const id = (suffix: string) => `5ad00000-0000-4000-8000-${suffix.padStart(12, '0')}`;

const CLIENT_ID = id('a001');
const OPERATOR_ID = id('a002');
const OTHER_ID = id('a003');
const CO = id('c001');
const CO2 = id('c002'); // another company: its rows must never count for CO
const LAYOUT = id('d001');
const ASSET = id('b001');
const F_VISIBLE = id('f001');
const F_HIDDEN = id('f002');
const ART_VISIBLE = id('a101');
const ART_HIDDEN = id('a102');
const ART_EMBEDDER = id('a103');
const PW_VISIBLE = id('a201');
const PW_HIDDEN = id('a202');
const PW_RESTRICTED = id('a203');
const ART_ARCHIVED = id('a104');
const ART_OTHER_CO = id('a106'); // company 2, embeds a company 1 upload
const PW_ARCHIVED = id('a204');
const PW_OTHER_CO = id('a205'); // company 2, visible
const F_ARCHIVED = id('f003'); // visible_to_clients but archived
const ASSET_OTHER_CO = id('b002');
const ASSET_PURGED = id('b003'); // no row, as after a purge
const ART_JSON = id('a107'); // embeds in its JSON content

/** A word only this spec's rows contain. */
const WORD = 'wombatfjordzz';

/** Uploads, with what the client should get. */
const U = {
  inVisibleField: id('e001'),
  inHiddenField: id('e002'),
  inHiddenFieldUpperCase: id('e003'),
  panel: id('e004'),
  visibleArticle: id('e005'),
  hiddenArticle: id('e006'),
  embeddedUnlinkedArticle: id('e007'),
  orphanUnlinkedArticle: id('e008'),
  visiblePassword: id('e009'),
  hiddenPassword: id('e00a'),
  restrictedHiddenPassword: id('e00b'),
  ownUnlinked: id('e00c'),
  othersUnlinked: id('e00d'),
  noParentType: id('e00e'),
  archivedArticle: id('e010'),
  archivedPassword: id('e011'),
  archivedAssetField: id('e012'),
  visibleAssetField: id('e013'),
  purgedAsset: id('e014'),
  parentInOtherCompany: id('e015'),
  embeddedOnlyByOtherCompany: id('e016'),
  panelHeldHiddenOnlyInOtherCompany: id('e017'),
  assetInOtherCompany: id('e018'),
  embeddedUpperCase: id('e019'),
  embeddedInJson: id('e01a'),
  inBothFields: id('e01b'),
  formerFieldFile: id('e01c'),
  rack: id('e01d'),
};
/** A company 2 file; never in the client's scope, nor in a company 1 pinned search. */
const OTHER_CO_UPLOAD = id('e0f0');
const ALLOWED: string[] = [
  U.inVisibleField,
  U.panel,
  U.visibleArticle,
  U.embeddedUnlinkedArticle,
  U.visiblePassword,
  U.ownUnlinked,
  U.visibleAssetField,
  U.panelHeldHiddenOnlyInOtherCompany,
  U.embeddedUpperCase,
  U.embeddedInJson,
  U.inBothFields,
];
const ALL = Object.values(U);
/** The operator is not on this password's own list, so staff do not see its files either. */
const STAFF_VISIBLE = ALL.filter((u) => u !== U.restrictedHiddenPassword);

function actor(role: 'OPERATOR' | 'CLIENT_USER', userId: string): AuthedUser {
  return {
    id: userId,
    email: `search-client-uploads-spec-${role.toLowerCase()}@example.com`,
    role,
    globalAccess: role === 'OPERATOR' ? 'FULL' : null,
    platformCapabilities: [],
    sessionId: id('e100'),
    mfaEnforcementCompletedAt: null,
    mfaPending: false,
    passwordAccess: FULL_PASSWORD_ACCESS,
  };
}

const CLIENT = actor('CLIENT_USER', CLIENT_ID);
const OPERATOR = actor('OPERATOR', OPERATOR_ID);

function ctxFor(user: AuthedUser): TenantContext {
  return {
    userId: user.id,
    role: user.role,
    email: user.email,
    allowedCompanyIds: [CO],
    isSuperAdmin: false,
    globalAccess: user.globalAccess,
    requestId: 'search-client-uploads-spec',
    ip: '127.0.0.1',
    userAgent: 'jest',
  };
}

describeIfDb('search: client upload visibility (DB integration)', () => {
  const prisma = new PrismaService();
  const search = new SearchService(prisma);
  const uploads = new UploadsService(
    prisma,
    {} as never,
    { client: {} } as never,
    { log: async () => undefined } as never,
    { values: { MAX_UPLOAD_MB: 1, ALLOWED_UPLOAD_MIME: '' } } as never,
  );

  async function uploadHits(
    user: AuthedUser,
    extra: { limit?: number; offset?: number; includeArchived?: boolean; companyId?: string } = {},
  ) {
    const result = await runWithTenantContext(ctxFor(user), () =>
      search.search(user, { q: WORD, types: ['upload'], limit: 50, ...extra }),
    );
    return result.items;
  }
  const ids = async (user: AuthedUser, extra: { limit?: number; offset?: number; includeArchived?: boolean; companyId?: string } = {}) =>
    (await uploadHits(user, extra)).map((h) => h.id).sort();
  const sorted = (xs: string[]) => [...xs].sort();

  async function cleanup() {
    await prisma.company.deleteMany({ where: { id: { in: [CO, CO2] } } }); // cascades uploads, articles, passwords, assets
    await prisma.assetField.deleteMany({ where: { assetLayoutId: LAYOUT } });
    await prisma.assetLayout.deleteMany({ where: { id: LAYOUT } });
    await prisma.user.deleteMany({ where: { id: { in: [CLIENT_ID, OPERATOR_ID, OTHER_ID] } } });
  }

  beforeAll(async () => {
    await prisma.$connect();
    await cleanup();
    await prisma.user.createMany({
      data: [
        { id: CLIENT_ID, email: 'search-client-uploads-spec-client@example.com', name: 'Spec Client', passwordHash: 'x', role: 'CLIENT_USER' },
        { id: OPERATOR_ID, email: 'search-client-uploads-spec-operator@example.com', name: 'Spec Operator', passwordHash: 'x', role: 'OPERATOR', globalAccess: 'FULL' },
        { id: OTHER_ID, email: 'search-client-uploads-spec-other@example.com', name: 'Spec Other', passwordHash: 'x', role: 'OPERATOR', globalAccess: 'FULL' },
      ],
    });
    await prisma.company.createMany({
      data: [
        { id: CO, name: 'Search Client Uploads Spec Co', slug: 'search-client-uploads-spec' },
        { id: CO2, name: 'Search Client Uploads Spec Other Co', slug: 'search-client-uploads-spec-other' },
      ],
    });
    await prisma.assetLayout.create({
      data: {
        id: LAYOUT,
        name: 'Search Client Uploads Spec',
        slug: 'search-client-uploads-spec',
        icon: 'dns',
        color: '#0d7d72',
        fields: {
          create: [
            { id: F_VISIBLE, name: 'Visible docs', slug: 'visible_docs', fieldType: 'FILE', position: 0 },
            { id: F_HIDDEN, name: 'Hidden docs', slug: 'hidden_docs', fieldType: 'FILE', position: 1, visibleToClients: false },
            { id: F_ARCHIVED, name: 'Archived docs', slug: 'archived_docs', fieldType: 'FILE', position: 2, archivedAt: new Date('2026-01-01T00:00:00Z') },
          ],
        },
      },
    });
    await prisma.asset.createMany({
      data: [
        { id: ASSET, companyId: CO, assetLayoutId: LAYOUT, name: 'Spec asset' },
        { id: ASSET_OTHER_CO, companyId: CO2, assetLayoutId: LAYOUT, name: 'Other company asset' },
      ],
    });

    const article = (articleId: string, title: string, over: Partial<Prisma.ArticleUncheckedCreateInput> = {}) => ({
      id: articleId,
      companyId: CO,
      title,
      slug: `search-client-uploads-${articleId.slice(-4)}`,
      editorMode: 'markdown',
      markdownSource: 'plain body',
      contentPlaintext: 'plain body',
      ...over,
    });
    await prisma.article.createMany({
      data: [
        article(ART_VISIBLE, 'Spec visible article', { visibleToClients: true }),
        article(ART_HIDDEN, 'Spec hidden article', { visibleToClients: false }),
        article(ART_ARCHIVED, 'Spec archived article', { visibleToClients: true, archivedAt: new Date('2026-01-01T00:00:00Z') }),
        {
          ...article(ART_OTHER_CO, 'Spec other company article', {
            visibleToClients: true,
            markdownSource: `![x](/api/v1/companies/${CO}/uploads/${U.embeddedOnlyByOtherCompany})`,
          }),
          companyId: CO2,
        },
        article(ART_EMBEDDER, 'Spec embedding article', {
          visibleToClients: true,
          markdownSource: [
            `![x](/api/v1/companies/${CO}/uploads/${U.embeddedUnlinkedArticle})`,
            `![x](/api/v1/companies/${CO.toUpperCase()}/uploads/${U.embeddedUpperCase.toUpperCase()})`,
          ].join('\n'),
        }),
        article(ART_JSON, 'Spec JSON article', {
          visibleToClients: true,
          editorMode: 'tiptap',
          content: {
            type: 'doc',
            content: [
              {
                type: 'image',
                attrs: { src: `/api/v1/companies/${CO}/uploads/${U.embeddedInJson}/image` },
              },
            ],
          },
        }),
      ],
    });
    const password = (pid: string, label: string, over: Partial<Prisma.PasswordUncheckedCreateInput>) => ({
      id: pid,
      companyId: CO,
      name: `Spec password ${label}`,
      passwordCiphertext: 'not-a-real-ciphertext',
      createdBy: OPERATOR_ID,
      updatedBy: OPERATOR_ID,
      ...over,
    });
    await prisma.password.createMany({
      data: [
        password(PW_VISIBLE, 'visible', { visibleToClients: true }),
        password(PW_HIDDEN, 'hidden', { visibleToClients: false }),
        password(PW_RESTRICTED, 'restricted', { visibleToClients: false, restrictedToUserIds: [OTHER_ID] }),
        password(PW_ARCHIVED, 'archived', { visibleToClients: true, archivedAt: new Date('2026-01-01T00:00:00Z') }),
        { ...password(PW_OTHER_CO, 'other company', { visibleToClients: true }), companyId: CO2 },
      ],
    });

    const file = (uploadId: string, label: string, over: Partial<Prisma.UploadUncheckedCreateInput> = {}) => ({
      id: uploadId,
      companyId: CO,
      uploaderId: OPERATOR_ID,
      filename: `${WORD} ${label}.txt`,
      mimeType: 'text/plain',
      sizeBytes: 1,
      storageKey: `search-client-uploads-spec/${uploadId}`,
      sha256: '0'.repeat(64),
      attachedToType: 'asset',
      attachedToId: ASSET,
      ...over,
    });
    const rack = await prisma.rack.create({
      data: { companyId: CO, name: 'Cabinet', height: 12 },
    });
    await prisma.upload.createMany({
      data: [
        file(U.rack, 'cabinet photo', {
          attachedToType: 'rack',
          attachedToId: rack.id,
          isImage: true,
          mimeType: 'image/png',
          filename: `${WORD} rack.png`,
        }),
        file(U.inVisibleField, 'in visible field'),
        file(U.inHiddenField, 'in hidden field'),
        file(U.inHiddenFieldUpperCase, 'in hidden field, upper case'),
        file(U.panel, 'panel attachment', {
          isImage: true,
          mimeType: 'image/png',
          filename: `${WORD} panel.png`,
          createdAt: new Date('2024-01-01T00:00:00Z'),
        }),
        file(U.visibleArticle, 'visible article', { attachedToType: 'article', attachedToId: ART_VISIBLE }),
        file(U.hiddenArticle, 'hidden article', { attachedToType: 'article', attachedToId: ART_HIDDEN }),
        file(U.embeddedUnlinkedArticle, 'embedded unlinked', { attachedToType: 'article', attachedToId: null }),
        file(U.orphanUnlinkedArticle, 'orphan unlinked', { attachedToType: 'article', attachedToId: null }),
        file(U.visiblePassword, 'visible password', { attachedToType: 'password', attachedToId: PW_VISIBLE }),
        file(U.hiddenPassword, 'hidden password', { attachedToType: 'password', attachedToId: PW_HIDDEN }),
        file(U.restrictedHiddenPassword, 'restricted password', { attachedToType: 'password', attachedToId: PW_RESTRICTED }),
        file(U.ownUnlinked, 'own unlinked', { attachedToId: null, uploaderId: CLIENT_ID }),
        file(U.othersUnlinked, 'others unlinked', { attachedToId: null, uploaderId: OPERATOR_ID }),
        file(U.noParentType, 'no parent type', { attachedToType: null, attachedToId: null }),
        file(U.archivedArticle, 'archived article', { attachedToType: 'article', attachedToId: ART_ARCHIVED }),
        file(U.archivedPassword, 'archived password', { attachedToType: 'password', attachedToId: PW_ARCHIVED }),
        file(U.archivedAssetField, 'archived asset field parent', { attachedToType: 'asset_field', attachedToId: F_ARCHIVED }),
        file(U.visibleAssetField, 'visible asset field parent', { attachedToType: 'asset_field', attachedToId: F_VISIBLE }),
        file(U.purgedAsset, 'purged asset', { attachedToId: ASSET_PURGED }),
        file(U.assetInOtherCompany, 'asset in other company', { attachedToId: ASSET_OTHER_CO }),
        file(U.embeddedUpperCase, 'embedded upper case', { attachedToType: 'article', attachedToId: null }),
        file(U.embeddedInJson, 'embedded in json', { attachedToType: 'article', attachedToId: null }),
        file(U.inBothFields, 'in a visible and a hidden field'),
        // Was a FILE field value; cleared or replaced since, so no field holds it.
        file(U.formerFieldFile, 'former field file', { fileFieldUpload: true }),
        // A company 1 file whose parent lives in company 2: not a valid parent.
        file(U.parentInOtherCompany, 'parent in other company', { attachedToType: 'password', attachedToId: PW_OTHER_CO }),
        // Embedded only by a company 2 article: does not count for company 1.
        file(U.embeddedOnlyByOtherCompany, 'embedded only by other company', { attachedToType: 'article', attachedToId: null }),
        file(U.panelHeldHiddenOnlyInOtherCompany, 'panel, held only by other company value'),
        { ...file(OTHER_CO_UPLOAD, 'other company file', { attachedToId: null }), companyId: CO2 },
      ],
    });
    const entry = (uploadId: string) => ({ uploadId, filename: 'f.txt' });
    await prisma.assetFieldValue.createMany({
      data: [
        { companyId: CO, assetId: ASSET, assetFieldId: F_VISIBLE, value: [entry(U.inVisibleField), entry(U.inBothFields)] },
        { companyId: CO, assetId: ASSET, assetFieldId: F_HIDDEN, value: [entry(U.inHiddenField), entry(U.inBothFields), entry(U.inHiddenFieldUpperCase.toUpperCase())] },
        // Not a list: must be stepped over, not fail the query.
        { companyId: CO, assetId: ASSET, assetFieldId: F_ARCHIVED, value: 'a string' },
        // Company 2 value naming a company 1 upload: must not count for it.
        { companyId: CO2, assetId: ASSET_OTHER_CO, assetFieldId: F_HIDDEN, value: [entry(U.panelHeldHiddenOnlyInOtherCompany)] },
      ],
    });
  });

  afterAll(async () => {
    await cleanup();
    await prisma.$disconnect();
  });

  it('a client gets only the files they could open, from every parent type', async () => {
    expect(await ids(CLIENT)).toEqual(sorted(ALLOWED));
  });

  it('hidden FILE field: hidden; visible FILE field: shown', async () => {
    const got = await ids(CLIENT);
    expect(got).not.toContain(U.inHiddenField);
    expect(got).toContain(U.inVisibleField);
  });

  it('a file of a hidden field stays hidden when the stored id is in upper case', async () => {
    expect(await ids(CLIENT)).not.toContain(U.inHiddenFieldUpperCase);
  });

  it('a file in a visible and a hidden field is shown', async () => {
    expect(await ids(CLIENT)).toContain(U.inBothFields);
  });

  it('keeps rack photos out of client and programmatic search and gallery results', async () => {
    for (const user of [
      CLIENT,
      { ...OPERATOR, apiKeyId: id('a010') },
      { ...OPERATOR, mcpConnectionId: id('a011') },
    ]) {
      expect(await ids(user)).not.toContain(U.rack);
      await expect(uploads.get(CO, U.rack, user)).rejects.toThrow(NotFoundException);
      const page = await uploads.listPhotos(CO, { actor: user });
      expect(page.items.map((p) => p.id)).toEqual([U.panel]);
      expect(await uploads.listPhotos(CO, { actor: user, cursor: U.rack })).toEqual({
        items: [],
        nextCursor: null,
      });
    }
    const photos = await uploads.listPhotos(CO, { actor: OPERATOR, attachedToType: 'rack' });
    expect(photos.items.map((p) => p.id)).toEqual([U.rack]);
  });

  it('hidden article, hidden password and restricted hidden password files are hidden', async () => {
    const got = await ids(CLIENT);
    for (const hidden of [U.hiddenArticle, U.hiddenPassword, U.restrictedHiddenPassword]) {
      expect(got).not.toContain(hidden);
    }
    expect(got).toContain(U.visibleArticle);
    expect(got).toContain(U.visiblePassword);
  });

  it('an unlinked upload is shown to its uploader only; no parent type is hidden', async () => {
    const got = await ids(CLIENT);
    expect(got).toContain(U.ownUnlinked);
    expect(got).not.toContain(U.othersUnlinked);
    expect(got).not.toContain(U.noParentType);
  });

  it('an unlinked article upload shows only while a live visible article embeds it', async () => {
    const got = await ids(CLIENT);
    expect(got).toContain(U.embeddedUnlinkedArticle);
    expect(got).toContain(U.embeddedInJson);
    expect(got).toContain(U.embeddedUpperCase);
    expect(got).not.toContain(U.orphanUnlinkedArticle);
  });

  it('never returns a hidden file name or snippet, however the page is cut', async () => {
    const seen: string[] = [];
    const text: string[] = [];
    for (let offset = 0; offset < 40; offset += 2) {
      const page = await uploadHits(CLIENT, { limit: 2, offset });
      if (page.length === 0) break;
      for (const hit of page) {
        seen.push(hit.id);
        text.push(JSON.stringify(hit));
      }
    }
    expect(sorted(seen)).toEqual(sorted(ALLOWED));
    for (const hiddenLabel of ['in hidden field', 'purged asset', 'asset in other company', 'hidden article', 'hidden password', 'restricted password', 'others unlinked', 'no parent type', 'orphan unlinked']) {
      expect(text.join('\n')).not.toContain(hiddenLabel);
    }
  });

  it('includeArchived does not reveal anything extra to a client', async () => {
    expect(await ids(CLIENT, { includeArchived: true })).toEqual(sorted(ALLOWED));
  });

  it('archived article, password and asset_field parents hide their files', async () => {
    const got = await ids(CLIENT);
    for (const hidden of [U.archivedArticle, U.archivedPassword, U.archivedAssetField]) {
      expect(got).not.toContain(hidden);
    }
    expect(got).toContain(U.visibleAssetField);
  });

  it('a file that was a FILE field value and no field holds now is hidden', async () => {
    expect(await ids(CLIENT)).not.toContain(U.formerFieldFile);
  });

  it('a file whose asset is gone, or belongs to another company, is hidden', async () => {
    const got = await ids(CLIENT);
    expect(got).not.toContain(U.purgedAsset);
    expect(got).not.toContain(U.assetInOtherCompany);
  });

  it('cross-company rows never count: parent, embedding article and field value of another company', async () => {
    const got = await ids(CLIENT);
    expect(got).not.toContain(U.parentInOtherCompany);
    expect(got).not.toContain(U.embeddedOnlyByOtherCompany);
    // A hidden-field value in company 2 does not hide the company 1 panel file.
    expect(got).toContain(U.panelHeldHiddenOnlyInOtherCompany);
    // And a company 2 file is outside the client's scope entirely.
    expect(got).not.toContain(OTHER_CO_UPLOAD);
  });

  // The uploads trigger deletes the index row of a soft-deleted upload, so
  // the file is gone from search because of that, not because of the client
  // rule. The predicate's `deleted_at IS NULL` is a second line of defence.
  it('a soft-deleted upload is no longer returned (the uploads trigger removes its index row)', async () => {
    await prisma.upload.update({ where: { id: U.panel }, data: { deletedAt: new Date() } });
    try {
      expect(await ids(CLIENT, { includeArchived: true })).not.toContain(U.panel);
    } finally {
      await prisma.upload.update({ where: { id: U.panel }, data: { deletedAt: null } });
    }
  });

  it('agrees with UploadsService.get for every upload', async () => {
    const hits = new Set(await ids(CLIENT));
    for (const uploadId of ALL) {
      let readable = true;
      try {
        await uploads.get(CO, uploadId, CLIENT);
      } catch (err) {
        if (!(err instanceof NotFoundException)) throw err;
        readable = false;
      }
      expect({ uploadId, inSearch: hits.has(uploadId) }).toEqual({ uploadId, inSearch: readable });
    }
  });

  it('staff are unaffected by the client rule, except the password allow-list they already had', async () => {
    const got = await ids(OPERATOR, { companyId: CO });
    expect(got).toEqual(sorted(STAFF_VISIBLE));
    // Existing staff rule: the operator is not on this password's own list.
    expect(got).not.toContain(U.restrictedHiddenPassword);
    // Staff do see what the client rule hides.
    expect(got).toContain(U.inHiddenField);
    expect(got).toContain(U.archivedArticle);
  });
});
