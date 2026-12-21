import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type {
  ArchiveRackInput,
  CreateRackInput,
  RackDetail,
  RackMutationInput,
  RackSummary,
  RestoreRackInput,
  UpdateRackInput,
} from '@weavestream/shared';
import { AUDIT_ACTIONS } from '../audit/audit-actions.js';
import { AuditLogService, type PersistedAuditEntry } from '../audit/audit.service.js';
import type { AuthedUser } from '../common/current-user.decorator.js';
import type { RequestMeta } from '../common/request-meta.js';
import { isUniqueConstraintError } from '../prisma/prisma-errors.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { detachedLabel, scrubbedAssetIds } from './rack-label.js';
import { lockAssets, lockRacks } from './rack-locks.js';
import { applyMutation, type RackAudit } from './rack-mutation.js';
import {
  linkedIds,
  type LoadedRack,
  loadRack,
  rackDetail,
  rackLocation,
  summarize,
  validateRackText,
} from './rack-views.js';

type Tx = Prisma.TransactionClient;
const actions = AUDIT_ACTIONS.rack;
const stale = 'The rack changed. Refresh it before saving.';

function assertRevision(rack: LoadedRack, revision: number, archived = false) {
  if (rack.revision !== revision || !!rack.archivedAt !== archived) {
    throw new ConflictException(stale);
  }
}

async function advance(
  tx: Tx,
  rack: LoadedRack,
  data: Partial<CreateRackInput> & { archivedAt?: Date | null } = {},
) {
  const { id, companyId, revision, archivedAt } = rack;
  const result = await tx.rack.updateMany({
    where: { id, companyId, revision, archivedAt },
    data: { ...data, revision: { increment: 1 } },
  });
  if (result.count !== 1) throw new ConflictException(stale);
}

@Injectable()
export class RacksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditLogService,
  ) {}

  async list(_actor: AuthedUser, companyId: string): Promise<RackSummary[]> {
    const racks = await this.prisma.rack.findMany({
      where: { companyId },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      include: {
        placements: {
          where: { companyId, bottom: { not: null } },
          select: { bottom: true, height: true, fullDepth: true, face: true },
        },
      },
    });
    return racks.map(summarize);
  }

  detail(_actor: AuthedUser, companyId: string, id: string) {
    return this.prisma.$transaction(
      async (tx) => rackDetail(tx, await loadRack(tx, companyId, id)),
      { isolationLevel: 'RepeatableRead' },
    );
  }

  location(_actor: AuthedUser, companyId: string, assetId: string) {
    return this.prisma.$transaction(
      async (tx) => ({ location: await rackLocation(tx, companyId, assetId) }),
      { isolationLevel: 'RepeatableRead' },
    );
  }

  private async write(
    actor: AuthedUser,
    companyId: string,
    meta: RequestMeta,
    work: (tx: Tx, audit: RackAudit[]) => Promise<string>,
  ): Promise<RackDetail> {
    const committed: PersistedAuditEntry[] = [];
    try {
      const result = await this.prisma.$transaction(async (tx) => {
        const entries: RackAudit[] = [];
        const id = await work(tx, entries);
        for (const entry of entries) {
          committed.push(
            await this.audit.logWithClient(tx, {
              ...meta,
              actorId: actor.id,
              companyId,
              ...entry,
            }),
          );
        }
        return rackDetail(tx, await loadRack(tx, companyId, id));
      });
      for (const entry of committed) this.audit.dispatch(entry);
      return result;
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new ConflictException('The position or asset is already in use. Refresh the rack.');
      }
      throw error;
    }
  }

  create(actor: AuthedUser, companyId: string, input: CreateRackInput, meta: RequestMeta) {
    validateRackText(input.name, input.site, input.room, input.description);
    return this.write(actor, companyId, meta, async (tx, audit) => {
      const companies = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM companies
        WHERE id = ${companyId}::uuid AND archived_at IS NULL FOR SHARE`;
      if (!companies.length) throw new NotFoundException();
      const { id } = await tx.rack.create({ data: { ...input, companyId }, select: { id: true } });
      audit.push({ action: actions.create, entityType: 'Rack', entityId: id });
      return id;
    });
  }

  update(
    actor: AuthedUser,
    companyId: string,
    id: string,
    input: UpdateRackInput,
    meta: RequestMeta,
  ) {
    const { revision, ...data } = input;
    validateRackText(data.name, data.site, data.room, data.description);
    return this.write(actor, companyId, meta, async (tx, audit) => {
      await lockRacks(tx, companyId, [id]);
      const rack = await loadRack(tx, companyId, id);
      assertRevision(rack, revision);
      if (
        rack.placements.some(
          ({ bottom, height }) =>
            bottom !== null && height !== null && bottom + height > data.height,
        )
      ) {
        throw new ConflictException(
          'Move equipment and reservations below the new rack height first.',
        );
      }
      if (
        Object.entries(data).every(([key, value]) => rack[key as keyof CreateRackInput] === value)
      ) {
        return id;
      }
      await advance(tx, rack, data);
      audit.push({ action: actions.update, entityType: 'Rack', entityId: id });
      return id;
    });
  }

  archive(
    actor: AuthedUser,
    companyId: string,
    id: string,
    input: ArchiveRackInput,
    meta: RequestMeta,
  ) {
    return this.changeArchive(actor, companyId, id, input.revision, null, meta);
  }

  restore(
    actor: AuthedUser,
    companyId: string,
    id: string,
    input: RestoreRackInput,
    meta: RequestMeta,
  ) {
    return this.changeArchive(actor, companyId, id, input.revision, input.detachIds, meta);
  }

  private changeArchive(
    actor: AuthedUser,
    companyId: string,
    id: string,
    revision: number,
    detachIds: string[] | null,
    meta: RequestMeta,
  ) {
    return this.write(actor, companyId, meta, async (tx, audit) => {
      await lockRacks(tx, companyId, [id]);
      const rack = await loadRack(tx, companyId, id);
      assertRevision(rack, revision, detachIds !== null);
      await lockAssets(tx, companyId, linkedIds(rack.placements));
      if (detachIds !== null) {
        const detail = await rackDetail(tx, rack);
        const conflicts = detail.placements.filter((row) => row.conflict);
        const requested = new Set(detachIds);
        if (
          requested.size !== conflicts.length ||
          conflicts.some((row) => !requested.has(row.id))
        ) {
          throw new ConflictException({
            message: 'Review the assets already mounted elsewhere before restoring.',
            conflictingPlacementIds: conflicts.map((row) => row.id),
          });
        }
        const scrubbed = await scrubbedAssetIds(tx, companyId, linkedIds(conflicts));
        for (const row of conflicts) {
          if (!row.asset) throw new NotFoundException();
          const name = scrubbed.has(row.asset.id) ? '' : row.asset.name;
          const result = await tx.rackPlacement.updateMany({
            where: {
              companyId,
              rackId: id,
              id: row.id,
              archivedAt: rack.archivedAt,
              assetId: row.asset.id,
            },
            data: {
              assetId: null,
              label: detachedLabel(row.label, name, row.notes),
              needsReview: true,
            },
          });
          if (result.count !== 1) throw new ConflictException(stale);
          audit.push({
            action: actions.placementDetach,
            entityType: 'RackPlacement',
            entityId: row.id,
            before: { rackId: id, assetId: row.asset.id },
          });
        }
      }
      const archivedAt = detachIds === null ? new Date() : null;
      const updated = await tx.rackPlacement.updateMany({
        where: { companyId, rackId: id, archivedAt: rack.archivedAt },
        data: { archivedAt },
      });
      if (updated.count !== rack.placements.length) throw new ConflictException(stale);
      await advance(tx, rack, { archivedAt });
      audit.push({
        action: archivedAt ? actions.archive : actions.restore,
        entityType: 'Rack',
        entityId: id,
      });
      return id;
    });
  }

  mutate(
    actor: AuthedUser,
    companyId: string,
    id: string,
    input: RackMutationInput,
    meta: RequestMeta,
  ) {
    return this.write(actor, companyId, meta, async (tx, audit) => {
      const destination = input.action === 'save' ? input.destination : undefined;
      if (destination?.rackId === id)
        throw new BadRequestException('Choose a different destination rack.');
      await lockRacks(tx, companyId, destination ? [id, destination.rackId] : [id]);
      const source = await loadRack(tx, companyId, id);
      assertRevision(source, input.revision);
      const target = destination ? await loadRack(tx, companyId, destination.rackId) : source;
      if (destination) assertRevision(target, destination.revision);
      const change = await applyMutation(tx, source, target, input);
      if (change) {
        await advance(tx, source);
        if (destination) await advance(tx, target);
        audit.push(change);
      }
      return target.id;
    });
  }
}
