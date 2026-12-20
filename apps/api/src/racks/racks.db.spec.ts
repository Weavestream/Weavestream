import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { CreateRackInput, RackDetail, RackPlacementInput } from '@weavestream/shared';
import { AuditLogService } from '../audit/audit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { RacksService } from './racks.service.js';

const describeDb =
  process.env.WEAVESTREAM_RUN_DB_INTEGRATION_TESTS === '1' ? describe : describe.skip;

const cabinet: CreateRackInput = {
  name: 'Comms cabinet',
  site: 'Riverside',
  room: 'Server room',
  height: 12,
  u1AtTop: false,
  description: null,
};
const equipment: RackPlacementInput = {
  kind: 'equipment',
  bottom: 9,
  height: 1,
  face: 'front',
  fullDepth: false,
  label: 'Firewall',
  color: null,
  notes: null,
  assetId: null,
  parentId: null,
  position: null,
  positions: null,
  rail: null,
  railOrder: null,
};
const offRail = { bottom: null, height: null, face: null };

describeDb('company rack operations', () => {
  const db = new PrismaService();
  const audit = new AuditLogService(db);
  const hooks = jest.fn();
  const racks = new RacksService(db, audit);
  const companyId = randomUUID();
  const otherCompany = randomUUID();
  const assetLayoutId = randomUUID();
  const actor = { id: null } as never;
  const meta = { ip: '127.0.0.1', userAgent: 'jest' };

  beforeAll(async () => {
    audit.registerHook(hooks);
    await db.company.createMany({
      data: [companyId, otherCompany].map((id) => ({ id, name: 'Racks test', slug: id })),
    });
    await db.assetLayout.create({
      data: {
        id: assetLayoutId,
        name: 'Appliance',
        slug: assetLayoutId,
        color: '#0d7d72',
        icon: 'dns',
      },
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    hooks.mockClear();
  });

  afterAll(async () => {
    await db.rack.deleteMany({ where: { companyId: { in: [companyId, otherCompany] } } });
    await db.company.deleteMany({ where: { id: { in: [companyId, otherCompany] } } });
    await db.assetLayout.deleteMany({ where: { id: assetLayoutId } });
    await db.$disconnect();
  });

  const create = (id: string = companyId) => racks.create(actor, id, cabinet, meta);
  const asset = (name: string, id: string = companyId) =>
    db.asset.create({ data: { name, assetLayoutId, companyId: id } });
  const detail = (rack: RackDetail) => racks.detail(actor, companyId, rack.id);
  const save = (
    rack: RackDetail,
    changes: Partial<RackPlacementInput>,
    id?: string,
    target?: RackDetail,
  ) =>
    racks.mutate(
      actor,
      companyId,
      rack.id,
      {
        action: 'save',
        id,
        revision: rack.revision,
        placement: { ...equipment, ...changes },
        destination: target && { rackId: target.id, revision: target.revision },
      },
      meta,
    );
  const remove = (rack: RackDetail, id: string) =>
    racks.mutate(
      actor,
      companyId,
      rack.id,
      { action: 'remove', id, revision: rack.revision },
      meta,
    );
  const archive = (rack: RackDetail) =>
    racks.archive(actor, companyId, rack.id, { revision: rack.revision }, meta);
  const restore = (rack: RackDetail, detachIds: string[] = []) =>
    racks.restore(actor, companyId, rack.id, { revision: rack.revision, detachIds }, meta);

  it('keeps front equipment and other rear shelf occupants through conversion, install, removal and move', async () => {
    const ont = await asset('ONT-01');
    const backup = await asset('LTE-02');
    let rack = await save(await create(), {});
    const { id: firewall } = rack.placements[0]!;
    rack = await save(rack, { face: 'rear', label: 'Fiber', notes: 'Left side', assetId: ont.id });
    const { id: fiber } = rack.placements.find((p) => p.assetId === ont.id)!;
    rack = await racks.mutate(
      actor,
      companyId,
      rack.id,
      {
        revision: rack.revision,
        action: 'convert',
        id: fiber,
        positions: 3,
      },
      meta,
    );
    const shelf = rack.placements.find((p) => p.kind === 'shelf')!;
    const slot = { ...offRail, parentId: shelf.id, position: 2 };
    expect(rack.placements.find((p) => p.id === fiber)).toMatchObject({
      parentId: shelf.id,
      position: 1,
      notes: 'Left side',
      label: 'Fiber',
      asset: { name: 'ONT-01' },
    });
    rack = await save(rack, { ...slot, kind: 'reservation', label: 'LTE' });
    const reservation = rack.placements.find((p) => p.position === 2)!;
    rack = await save(rack, { ...slot, position: 3, label: 'Modem' });
    await expect(save(rack, { ...slot, position: 4 })).rejects.toThrow(BadRequestException);
    await expect(save(rack, { ...slot, position: 1 })).rejects.toThrow(ConflictException);
    await expect(
      save(rack, { kind: 'shelf', positions: 2, face: 'rear' }, shelf.id),
    ).rejects.toThrow(ConflictException);
    await expect(remove(rack, shelf.id)).rejects.toThrow(ConflictException);
    await expect(save(rack, { ...slot, kind: 'reservation', position: 1 }, fiber)).rejects.toThrow(
      BadRequestException,
    );
    await expect(save(rack, { ...slot, position: 1 }, reservation.id)).rejects.toThrow(
      BadRequestException,
    );
    rack = await save(rack, { ...slot, label: null, assetId: backup.id }, reservation.id);
    expect(rack.placements).toHaveLength(5);
    expect(rack.placements.find((p) => p.id === firewall)).toMatchObject({
      bottom: 9,
      face: 'front',
    });
    expect(await racks.location(actor, companyId, backup.id)).toMatchObject({
      location: {
        rackId: rack.id,
        unit: 'U10',
        face: 'rear',
        position: 2,
        placementId: reservation.id,
      },
    });
    await db.asset.updateMany({
      where: { id: backup.id, companyId },
      data: { name: 'LTE-RENAMED' },
    });
    rack = await remove(rack, fiber);
    expect(rack.placements.find((p) => p.id === reservation.id)).toMatchObject({
      position: 2,
      asset: { name: 'LTE-RENAMED', layoutName: 'Appliance', layoutColor: '#0d7d72' },
    });
    expect(await racks.location(actor, companyId, ont.id)).toEqual({ location: null });
    const target = await create();
    const move = { kind: 'shelf', positions: 3, bottom: 2, height: 2, fullDepth: true } as const;
    const destination = await save(rack, move, shelf.id, target);
    expect(destination.revision).toBe(target.revision + 1);
    expect(destination.placements.map((p) => p.position)).toEqual(
      expect.arrayContaining([null, 2, 3]),
    );
    expect(await detail(rack)).toMatchObject({
      revision: rack.revision + 1,
      placements: [{ id: firewall }],
    });
    expect(await racks.location(actor, companyId, backup.id)).toMatchObject({
      location: { rackId: target.id, unit: 'U3–4', fullDepth: true, position: 2 },
    });
    expect(JSON.stringify(hooks.mock.calls)).not.toMatch(/Fiber|Modem|RENAMED/);
  });

  it('respects physical bounds, fragmented gaps, full-depth reservations, numbering and 0U', async () => {
    let rack = await create();
    for (const placement of [
      { bottom: 9, height: 3 },
      { bottom: 7, face: 'rear' as const },
      { bottom: 5, height: 2, fullDepth: true },
      { bottom: 2 },
      { bottom: 0, height: 2, fullDepth: true, kind: 'reservation' as const },
    ])
      rack = await save(rack, placement);
    const side = await asset('PDU-A');
    rack = await save(rack, { ...offRail, rail: 'left', railOrder: 1, assetId: side.id });
    expect(await racks.location(actor, companyId, side.id)).toMatchObject({
      location: { unit: '0U', rail: 'left', railOrder: 1 },
    });
    expect(rack.largestOpening).toBe(2);
    expect((await racks.list(actor, companyId)).find((r) => r.id === rack.id)?.largestOpening).toBe(
      2,
    );
    await expect(save(rack, { bottom: 11, height: 2 })).rejects.toThrow(BadRequestException);
    await expect(save(rack, { bottom: 7, height: 2, fullDepth: true })).rejects.toThrow(
      ConflictException,
    );
    await expect(save(rack, { bottom: 1, face: 'rear' })).rejects.toThrow(ConflictException);
    const edit = { ...cabinet, revision: rack.revision };
    await expect(
      racks.update(actor, companyId, rack.id, { ...edit, height: 11 }, meta),
    ).rejects.toThrow(ConflictException);
    const flipped = await racks.update(actor, companyId, rack.id, { ...edit, u1AtTop: true }, meta);
    expect(flipped.placements).toEqual(rack.placements);
    expect((await save(flipped, { bottom: 3, height: 2, fullDepth: true })).largestOpening).toBe(1);
  });

  it('rejects foreign placements, racks, destinations and assets without disclosing a location', async () => {
    const foreign = await create(otherCompany);
    const local = await create();
    const device = await asset('Unrelated', otherCompany);
    await expect(detail(foreign)).rejects.toThrow(NotFoundException);
    await expect(racks.location(actor, companyId, device.id)).rejects.toThrow(NotFoundException);
    await expect(save(local, { assetId: device.id })).rejects.toThrow(NotFoundException);
    const occupied = await save(local, {});
    await expect(remove(occupied, randomUUID())).rejects.toThrow(NotFoundException);
    await expect(save(occupied, {}, occupied.placements[0]!.id, foreign)).rejects.toThrow(
      NotFoundException,
    );
    await expect(
      save(occupied, { ...offRail, parentId: randomUUID(), position: 1 }),
    ).rejects.toThrow(NotFoundException);
    expect(await detail(occupied)).toEqual(occupied);
    expect((await racks.list(actor, companyId)).map((r) => r.id)).not.toContain(foreign.id);
  });

  it('archive preserves layout and restore only detaches explicitly confirmed active conflicts', async () => {
    const device = await asset('Archived link');
    const rack = await save(await create(), { assetId: device.id, label: null });
    const linked = rack.placements[0]!;
    for (const archivedAt of [new Date(), null]) {
      await db.asset.updateMany({ where: { companyId, id: device.id }, data: { archivedAt } });
      expect(await detail(rack)).toMatchObject({
        revision: rack.revision,
        placements: [{ id: linked.id, needsReview: !!archivedAt }],
      });
    }
    const archived = await archive(rack);
    expect(archived.placements[0]!.archivedAt).toEqual(archived.archivedAt);
    expect(await racks.location(actor, companyId, device.id)).toEqual({ location: null });
    await expect(remove(archived, linked.id)).rejects.toThrow(ConflictException);
    const replacement = await save(await create(), { assetId: device.id });
    await expect(restore(archived)).rejects.toThrow(ConflictException);
    expect((await detail(archived)).placements[0]?.conflict).toBe(true);
    await expect(restore(archived, [randomUUID()])).rejects.toThrow(ConflictException);
    const recovered = await restore(archived, [linked.id]);
    expect(recovered).toMatchObject({
      archivedAt: null,
      placements: [
        {
          archivedAt: null,
          label: 'Archived link',
          assetId: null,
          needsReview: true,
        },
      ],
    });
    expect(await racks.location(actor, companyId, device.id)).toMatchObject({
      location: { rackId: replacement.id },
    });
  });

  it('rolls back both ends of a failed move, skips no-op edits and refuses stale destination revisions', async () => {
    const rack = await save(await create(), {});
    const target = await create();
    const id = rack.placements[0]!.id;
    hooks.mockClear();
    expect(await save(rack, {}, id)).toEqual(rack);
    expect(
      await racks.update(actor, companyId, rack.id, { ...cabinet, revision: rack.revision }, meta),
    ).toEqual(rack);
    expect(hooks).not.toHaveBeenCalled();
    const failure = jest
      .spyOn(audit, 'logWithClient')
      .mockRejectedValueOnce(new Error('audit failed'));
    await expect(save(rack, {}, id, target)).rejects.toThrow('audit failed');
    failure.mockRestore();
    expect(hooks).not.toHaveBeenCalled();
    expect(await detail(rack)).toEqual(rack);
    expect(await detail(target)).toEqual(target);
    const refreshed = await save(target, {});
    await expect(save(rack, { bottom: 3 }, id, target)).rejects.toThrow(ConflictException);
    await expect(save(rack, {}, id, refreshed)).rejects.toThrow(ConflictException);
    expect(await detail(rack)).toEqual(rack);
  });

  async function expectSingleWinner(a: Promise<RackDetail>, b: Promise<RackDetail>) {
    const results = await Promise.allSettled([a, b]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')?.reason).toBeInstanceOf(ConflictException);
  }

  it('serializes overlapping writes and competing reservations on one shelf position', async () => {
    const empty = await create();
    await expectSingleWinner(
      save(empty, { bottom: 3, height: 3 }),
      save(empty, { bottom: 5, height: 2 }),
    );
    expect((await detail(empty)).placements).toHaveLength(1);
    const shelf = await save(await create(), { kind: 'shelf', positions: 2 });
    const slot = { ...offRail, parentId: shelf.placements[0]!.id, position: 1 };
    await expectSingleWinner(save(shelf, slot), save(shelf, { ...slot, kind: 'reservation' }));
    expect((await detail(shelf)).placements).toHaveLength(2);
  });

  it('serializes placement and restore races across racks for one asset', async () => {
    const assetId = (await asset('Unique appliance')).id;
    const first = await create();
    const second = await create();
    await expectSingleWinner(save(first, { assetId }), save(second, { assetId }));
    const { location } = await racks.location(actor, companyId, assetId);
    const archived = await archive(await racks.detail(actor, companyId, location!.rackId));
    const other = await create();
    await expectSingleWinner(restore(archived), save(other, { assetId }));
    expect(await db.rackPlacement.count({ where: { companyId, assetId, archivedAt: null } })).toBe(
      1,
    );
  });
});
