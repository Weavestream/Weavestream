import { randomUUID } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { AuditLogService } from '../audit/audit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { lockAssets, lockRacks } from '../racks/rack-locks.js';
import { RacksService } from '../racks/racks.service.js';
import { RelationsService } from '../relations/relations.service.js';
import { SearchIndexService } from '../search/search-index.service.js';
import { AssetsService } from './assets.service.js';

const describeDb = process.env.WEAVESTREAM_RUN_DB_INTEGRATION_TESTS === '1' ? describe : describe.skip;

describeDb('rack placement integrity during asset purge', () => {
  const prisma = new PrismaService();
  const audit = new AuditLogService(prisma);
  const hook = jest.fn();
  const service = new AssetsService(
    prisma, audit, {} as never, new RelationsService(prisma), {} as never,
    new SearchIndexService(prisma, {} as never), {} as never, {} as never, {} as never,
  );
  const companyId = randomUUID();
  const assetLayoutId = randomUUID();
  const actor = { id: null } as never;
  const meta = { ip: '127.0.0.1', userAgent: 'jest' };
  const archivedAt = new Date();
  const mounted = { companyId, bottom: 0, height: 1, face: 'front' };
  let afterDiscovery: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    audit.registerHook(hook);
    prisma.$use(async (params, next) => {
      const result = await next(params);
      if (afterDiscovery && params.model === 'RackPlacement' && params.action === 'findMany') {
        const run = afterDiscovery;
        afterDiscovery = undefined;
        await run();
      }
      return result;
    });
    await prisma.company.create({ data: { id: companyId, name: 'Rack spec', slug: companyId } });
    await prisma.assetLayout.create({
      data: { id: assetLayoutId, name: 'Rack spec', slug: assetLayoutId, icon: 'dns', color: '#123456' },
    });
  });

  afterEach(() => {
    afterDiscovery = undefined;
    hook.mockClear();
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await prisma.rack.deleteMany({ where: { companyId } });
    await prisma.company.deleteMany({ where: { id: companyId } });
    await prisma.assetLayout.deleteMany({ where: { id: assetLayoutId } });
    await prisma.$disconnect();
  });

  const asset = (name = 'Core switch') => prisma.asset.create({
    data: { companyId, assetLayoutId, name, archivedAt },
  });
  const rack = (archived = false) => prisma.rack.create({
    data: { companyId, name: 'Closet', height: 12, archivedAt: archived ? archivedAt : null },
  });
  const placement = (id: string) => prisma.rackPlacement.findFirstOrThrow({ where: { companyId, id } });
  const revision = async (id: string) =>
    (await prisma.rack.findFirstOrThrow({ where: { companyId, id } })).revision;

  it('enforces physical shapes, shelf scope, unique positions and one active placement per asset', async () => {
    const { id: rackId } = await rack();
    const other = await rack();
    const { id: assetId } = await asset();
    const data = { ...mounted, rackId, kind: 'equipment', assetId };
    for (const changes of [
      { height: 0 }, { face: null }, { rail: 'left', railOrder: 1 }, { bottom: -1 },
      { assetId: null }, { kind: 'reservation' }, { kind: 'shelf', assetId: null, positions: 1 },
    ]) {
      await expect(prisma.rackPlacement.create({ data: { ...data, ...changes } }))
        .rejects.toThrow('rack_placements_');
    }
    await expect(prisma.rackPlacement.create({ data: { ...data, companyId: randomUUID() } }))
      .rejects.toMatchObject({ code: 'P2003' });
    const { id: parentId } = await prisma.rackPlacement.create({
      data: { ...mounted, rackId, kind: 'shelf', positions: 2 },
    });
    const slot = { companyId, rackId, parentId, position: 1, kind: 'reservation' };
    await expect(prisma.rackPlacement.create({ data: { ...slot, rackId: other.id } }))
      .rejects.toMatchObject({ code: 'P2003' });
    await prisma.rackPlacement.create({ data: { ...slot, kind: 'equipment', assetId } });
    await expect(prisma.rackPlacement.create({ data: slot })).rejects.toMatchObject({ code: 'P2002' });
    await expect(prisma.rackPlacement.create({ data: { ...data, rackId: other.id } }))
      .rejects.toMatchObject({ code: 'P2002' });
  });

  it('unlinks active and archived copies, retains safe labels, and dispatches one hook per committed row', async () => {
    const { id: assetId } = await asset();
    const active = await rack();
    const archived = await rack(true);
    const data = { ...mounted, assetId, kind: 'equipment' };
    const first = await prisma.rackPlacement.create({ data: { ...data, rackId: active.id } });
    const other = await prisma.rackPlacement.create({
      data: { ...data, rackId: archived.id, archivedAt, label: 'Rack label' },
    });
    await expect(prisma.asset.deleteMany({ where: { companyId, id: assetId } }))
      .rejects.toMatchObject({ code: 'P2003' });
    await service.purge(actor, companyId, assetId, meta);
    expect(await placement(first.id)).toMatchObject({
      assetId: null, needsReview: true, label: 'Core switch', archivedAt: null, bottom: 0,
    });
    expect(await placement(other.id)).toMatchObject({
      assetId: null, needsReview: true, label: 'Rack label', archivedAt,
    });
    expect(await revision(active.id)).toBe(2);
    expect(await revision(archived.id)).toBe(2);
    expect(hook.mock.calls.map(([entry]) => entry.action)).toEqual([
      'rack.placement.detach', 'rack.placement.detach', 'asset.purge',
    ]);
    const events = hook.mock.calls.map(([entry]) => entry);
    for (const { id, rackId } of [first, other]) {
      const entry = events.find((event) => event.entityId === id);
      expect(entry.before).toEqual({ rackId, assetId });
      expect(entry.after).toEqual({ rackId, assetId: null });
    }
    expect(events[2]).toMatchObject({ entityId: assetId, before: { name: 'Core switch' } });
    expect(JSON.stringify(hook.mock.calls)).not.toContain('Rack label');
  });

  it('does not retain a scrubbed name when a restore detaches a link before purge', async () => {
    const racks = new RacksService(prisma, audit);
    const archived = await rack(true);
    const active = await rack();
    const { id: assetId, name } = await prisma.asset.create({
      data: { companyId, assetLayoutId, name: 'Device with redacted history' },
    });
    const data = { ...mounted, assetId, kind: 'equipment' };
    const oldLink = await prisma.rackPlacement.create({
      data: { ...data, rackId: archived.id, archivedAt },
    });
    const current = await prisma.rackPlacement.create({ data: { ...data, rackId: active.id } });
    await prisma.assetVersion.create({ data: { companyId, assetId, version: 1, name } });
    await service.redactVersions(actor, companyId, assetId, { version: 1 }, meta);
    hook.mockClear();

    const restored = await racks.restore(
      actor, companyId, archived.id, { revision: archived.revision, detachIds: [oldLink.id] }, meta,
    );
    const detached = { assetId: null, label: 'Unlinked equipment', needsReview: true };
    expect(restored.placements[0]).toMatchObject(detached);
    expect((await placement(current.id)).assetId).toBe(assetId);

    await prisma.asset.updateMany({
      where: { companyId, id: assetId, archivedAt: null }, data: { archivedAt },
    });
    await service.purge(actor, companyId, assetId, meta);
    expect(await placement(oldLink.id)).toMatchObject(detached);
    expect(await placement(current.id)).toMatchObject(detached);
    expect(JSON.stringify(hook.mock.calls)).not.toContain(name);
  });

  it('protects redacted names and oversized labels during bulk purge', async () => {
    const redacted = await asset();
    const oversized = await asset('é'.repeat(257));
    const unplaced = await asset();
    await prisma.assetVersion.create({
      data: { companyId, assetId: redacted.id, version: 1, name: '', redactedAt: new Date() },
    });
    const { id: rackId } = await rack();
    await prisma.rackPlacement.createMany({
      data: [redacted, oversized].map(({ id }, bottom) => ({
        ...mounted, bottom, rackId, kind: 'equipment', assetId: id,
      })),
    });
    const ids = [redacted.id, oversized.id, unplaced.id];
    expect(await service.purgeMany(actor, companyId, ids, meta)).toEqual({ ok: ids, failed: [] });
    expect(await prisma.rackPlacement.count({
      where: { companyId, rackId, assetId: null, label: 'Unlinked equipment' },
    })).toBe(2);
    expect(await revision(rackId)).toBe(3);
    expect(hook).toHaveBeenCalledTimes(5);
  });

  it.each([true, false])('rolls back all cleanup if the purge audit fails (mounted=%s)', async (linked) => {
    const { id: assetId } = await asset();
    const { id: rackId } = await rack();
    if (linked) await prisma.rackPlacement.create({
      data: { ...mounted, rackId, assetId, kind: 'equipment' },
    });
    const { id: relationId } = await prisma.relation.create({
      data: {
        companyId, sourceType: 'Asset', sourceId: assetId, targetType: 'Asset',
        targetId: (await asset()).id, relationType: 'related',
      },
    });
    const key = { companyId, entityId: assetId, entityType: 'asset' };
    await prisma.searchIndex.create({ data: { ...key, title: 'Core switch', updatedAt: new Date() } });
    const persist = audit.logWithClient.bind(audit);
    jest.spyOn(audit, 'logWithClient').mockImplementation(async (tx, event) => {
      if (event.action === 'asset.purge') throw new Error('audit unavailable');
      return persist(tx, event);
    });
    await expect(service.purge(actor, companyId, assetId, meta)).rejects.toThrow('audit unavailable');
    expect(await prisma.asset.count({ where: { companyId, id: assetId } })).toBe(1);
    expect(await prisma.relation.count({ where: { companyId, id: relationId } })).toBe(1);
    expect(await prisma.searchIndex.count({ where: key })).toBe(1);
    expect(await revision(rackId)).toBe(1);
    const placements = await prisma.rackPlacement.findMany({ where: { companyId, rackId, assetId } });
    expect(placements).toHaveLength(linked ? 1 : 0);
    expect(await prisma.auditLog.count({
      where: { companyId, entityId: { in: [assetId, ...placements.map((p) => p.id)] } },
    })).toBe(0);
    expect(hook).not.toHaveBeenCalled();
  });

  it('preserves a concurrently restored asset and its position', async () => {
    const { id: assetId } = await asset();
    const { id: rackId } = await rack();
    const item = await prisma.rackPlacement.create({
      data: { ...mounted, rackId, assetId, kind: 'equipment' },
    });
    afterDiscovery = async () => {
      await prisma.asset.updateMany({ where: { companyId, id: assetId, archivedAt }, data: { archivedAt: null } });
    };
    await expect(service.purge(actor, companyId, assetId, meta)).rejects.toThrow(BadRequestException);
    expect((await placement(item.id)).assetId).toBe(assetId);
    expect(await revision(rackId)).toBe(1);
    expect(hook).not.toHaveBeenCalled();
  });

  it('rediscovers the rack if a shelf moves after lookup and keeps sibling positions intact', async () => {
    const { id: assetId } = await asset();
    const { id: rackId } = await rack();
    const destination = await rack();
    const { id: parentId } = await prisma.rackPlacement.create({
      data: { ...mounted, rackId, kind: 'shelf', positions: 2 },
    });
    const child = { companyId, rackId, parentId, kind: 'equipment' };
    const item = await prisma.rackPlacement.create({ data: { ...child, assetId, position: 1 } });
    const peer = await prisma.rackPlacement.create({ data: { ...child, label: 'ONT', position: 2 } });
    afterDiscovery = async () => {
      await prisma.$transaction(async (tx) => {
        await lockRacks(tx, companyId, [rackId, destination.id]);
        await lockAssets(tx, companyId, [assetId]);
        await tx.rackPlacement.updateMany({
          where: { companyId, rackId, id: parentId }, data: { rackId: destination.id },
        });
        await tx.rack.updateMany({
          where: { companyId, id: { in: [rackId, destination.id] }, revision: 1 },
          data: { revision: { increment: 1 } },
        });
      });
    };
    await service.purge(actor, companyId, assetId, meta);
    expect(await placement(item.id)).toMatchObject({
      rackId: destination.id, parentId, position: 1, assetId: null, needsReview: true,
    });
    expect(await placement(peer.id)).toMatchObject({
      rackId: destination.id, parentId, position: 2, label: 'ONT', needsReview: false,
    });
    expect(await revision(rackId)).toBe(2);
    expect(await revision(destination.id)).toBe(3);
    expect(hook).toHaveBeenCalledTimes(2);
  });
});
