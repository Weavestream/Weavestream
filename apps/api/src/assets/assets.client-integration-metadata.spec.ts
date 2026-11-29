import { AssetsService } from './assets.service.js';

/**
 * Integration metadata and staff identity are not served to a CLIENT_USER
 * on any asset read: external id and source, sync sources, the ids of
 * synced fields (hidden ones included), provenance, and the staff ids and
 * names that created or updated the asset. Keys stay present, as null or
 * an empty array, so the clients' types hold (mobile reads
 * `detail.provenance.some` and `detail.syncSources.map` unguarded).
 * Staff responses are unchanged.
 */

const CO = '00000000-0000-4000-8000-0000000000c1';
const ASSET = '00000000-0000-4000-8000-0000000000a1';
const LAYOUT = '00000000-0000-4000-8000-0000000000d1';
const F_VISIBLE = '00000000-0000-4000-8000-0000000000f1';
const F_HIDDEN = '00000000-0000-4000-8000-0000000000f2';
const INTEGRATION = '00000000-0000-4000-8000-0000000000b1';
const STAFF_ID = '00000000-0000-4000-8000-0000000000e1';

const client = { id: 'client-1', role: 'CLIENT_USER' } as never;
const staff = { id: 'staff-1', role: 'OPERATOR' } as never;

function field(id: string, slug: string, visibleToClients: boolean) {
  return {
    id, slug, name: slug, fieldType: 'TEXT', position: 0, isPrimary: false,
    visibleToClients, options: {}, archivedAt: null, showInTable: true,
  };
}

function assetRow() {
  return {
    id: ASSET, companyId: CO, assetLayoutId: LAYOUT, name: 'Router',
    externalId: 'ext-123', externalSource: `breeze:${INTEGRATION}`, archivedAt: null,
    createdBy: STAFF_ID, updatedBy: STAFF_ID, createdAt: new Date(0), updatedAt: new Date(0),
    assetLayout: {
      id: LAYOUT, name: 'Devices', slug: 'devices', icon: 'server', color: '#000',
      fields: [field(F_VISIBLE, 'model', true), field(F_HIDDEN, 'internal', false)],
    },
    fieldValues: [
      { assetFieldId: F_VISIBLE, value: 'RB4011' },
      { assetFieldId: F_HIDDEN, value: 'secret' },
    ],
  };
}

function build() {
  const syncRows = [{
    assetId: ASSET,
    lastSyncedAt: new Date('2026-10-01T00:00:00Z'),
    lastSyncedFieldChecksums: { [F_VISIBLE]: 'a', [F_HIDDEN]: 'b' },
    resource: { resourceKey: 'devices' },
    companyMapping: { integration: { id: INTEGRATION, driver: 'breeze', name: 'Acme Breeze' } },
  }];
  const syncFindMany = jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
    'targetKind' in where ? [] : 'sectionData' in where ? [] : syncRows,
  );
  const prisma = {
    asset: {
      findFirst: jest.fn().mockResolvedValue(assetRow()),
      findMany: jest.fn().mockResolvedValue([assetRow()]),
    },
    integrationSyncRecord: { findMany: syncFindMany },
    user: { findMany: jest.fn().mockResolvedValue([{ id: STAFF_ID, name: 'Sam Staff', email: 's@example.com' }]) },
  };
  const service = new AssetsService(
    prisma as never, {} as never, {} as never, {} as never, {} as never,
    {} as never, {} as never, { isStarred: jest.fn().mockResolvedValue(false) } as never, {} as never,
  );
  for (const name of ['hydrateFileFields', 'hydrateAssetReferences', 'hydrateTagFields']) {
    jest.spyOn(service as never, name as never).mockResolvedValue(undefined as never);
  }
  return { service, prisma, syncFindMany };
}

const NO_METADATA = {
  externalId: null,
  externalSource: null,
  createdBy: null,
  updatedBy: null,
  createdByUser: null,
  updatedByUser: null,
  lastSyncedAt: null,
  syncedFieldIds: [],
  syncSources: [],
  provenance: [],
};

describe('asset detail (get)', () => {
  it('a client gets no integration metadata, no staff identity and no hidden field id', async () => {
    const { service, syncFindMany } = build();
    const out = await service.get(client, CO, ASSET);
    expect(out).toMatchObject(NO_METADATA);
    expect(JSON.stringify(out)).not.toContain(F_HIDDEN);
    expect(JSON.stringify(out)).not.toContain(INTEGRATION);
    expect(JSON.stringify(out)).not.toContain('Sam Staff');
    expect(out).toMatchObject({ name: 'Router', fieldValues: { model: 'RB4011' } });
    expect(syncFindMany).not.toHaveBeenCalled();
  });

  it('staff are unchanged', async () => {
    const { service } = build();
    const out = await service.get(staff, CO, ASSET);
    expect(out).toMatchObject({
      externalId: 'ext-123',
      externalSource: `breeze:${INTEGRATION}`,
      createdBy: STAFF_ID,
      createdByUser: { id: STAFF_ID, name: 'Sam Staff' },
    });
    expect(out.syncedFieldIds.sort()).toEqual([F_VISIBLE, F_HIDDEN].sort());
    expect(out.syncSources).toHaveLength(1);
  });
});

describe('asset list', () => {
  it('a client gets no integration metadata or staff identity on any row', async () => {
    const { service, syncFindMany } = build();
    const { items } = await service.list(client, CO, {});
    expect(items[0]).toMatchObject(NO_METADATA);
    expect(JSON.stringify(items)).not.toContain(F_HIDDEN);
    expect(syncFindMany).not.toHaveBeenCalled();
  });

  it('staff are unchanged', async () => {
    const { service } = build();
    const { items } = await service.list(staff, CO, {});
    expect(items[0]).toMatchObject({
      externalId: 'ext-123',
      createdBy: STAFF_ID,
      createdByUser: { id: STAFF_ID, name: 'Sam Staff' },
    });
    expect(items[0]!.syncSources).toHaveLength(1);
  });
});
