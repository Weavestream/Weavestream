import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { Prisma, RackPlacement as Placement } from '@prisma/client';
import { rackOverlaps, type RackMutationInput, type RackPlacementInput } from '@weavestream/shared';
import { AUDIT_ACTIONS } from '../audit/audit-actions.js';
import type { AuditEntry } from '../audit/audit.service.js';
import { lockAssets } from './rack-locks.js';
import { linkedIds, type LoadedRack, validateRackText } from './rack-views.js';

export type RackAudit = Pick<AuditEntry, 'action' | 'entityType' | 'entityId' | 'before' | 'after'>;
const actions = AUDIT_ACTIONS.rack;

function location(row: RackPlacementInput | Placement) {
  const { bottom, height, face, fullDepth, parentId, position, rail, railOrder } = row;
  return { bottom, height, face, fullDepth, parentId, position, rail, railOrder };
}

function reference(row: Placement) {
  return { rackId: row.rackId, assetId: row.assetId, ...location(row) };
}

function changesLocation(row: Placement, rackId: string, input: RackPlacementInput) {
  return (
    row.rackId !== rackId ||
    Object.entries(location(input)).some(
      ([field, value]) => row[field as keyof Placement] !== value,
    )
  );
}

export function validatePlacement(
  target: LoadedRack,
  row: RackPlacementInput,
  existing: Placement | undefined,
  children: Placement[],
) {
  validateRackText(row.label, row.notes);
  if (row.bottom !== null && row.height !== null && row.bottom + row.height > target.height) {
    throw new BadRequestException('The equipment extends beyond the rack.');
  }
  if (existing && existing.kind !== row.kind) {
    if (existing.kind !== 'reservation' || row.kind !== 'equipment') {
      throw new BadRequestException('Remove the original item or use the shelf conversion action.');
    }
    if (changesLocation(existing, target.id, row)) {
      throw new BadRequestException('Install equipment in the reserved position before moving it.');
    }
  }
  if (row.parentId) {
    const shelf = target.placements.find((p) => p.id === row.parentId && p.kind === 'shelf');
    if (!shelf) throw new NotFoundException();
    if (!shelf.positions || !row.position || row.position > shelf.positions) {
      throw new BadRequestException('Choose an existing shelf position.');
    }
  }
  const { positions } = row;
  if (positions && children.some((child) => (child.position ?? 0) > positions)) {
    throw new ConflictException('Move or release the occupied shelf positions before shrinking.');
  }
  const collision = target.placements.some(
    (other) =>
      other.id !== existing?.id &&
      (rackOverlaps(row, other) ||
        (row.parentId !== null &&
          row.parentId === other.parentId &&
          row.position === other.position)),
  );
  if (collision)
    throw new ConflictException('The requested space is already occupied or reserved.');
}

export async function applyMutation(
  tx: Prisma.TransactionClient,
  source: LoadedRack,
  target: LoadedRack,
  input: RackMutationInput,
): Promise<RackAudit | null> {
  const { companyId, id: rackId } = source;
  const existing = input.id ? source.placements.find((row) => row.id === input.id) : undefined;
  if (input.id && !existing) throw new NotFoundException();
  const children =
    existing?.kind === 'shelf'
      ? source.placements.filter((row) => row.parentId === existing.id)
      : [];
  const assetIds = existing ? linkedIds([existing, ...children]) : [];
  if (input.action === 'save') {
    validatePlacement(target, input.placement, existing, children);
    if (input.placement.assetId) assetIds.push(input.placement.assetId);
    if (input.placement.parentId) {
      await tx.$queryRaw`
        SELECT id FROM rack_placements
        WHERE company_id = ${companyId}::uuid AND rack_id = ${target.id}::uuid
          AND id = ${input.placement.parentId}::uuid FOR UPDATE`;
    }
  }
  await lockAssets(tx, companyId, assetIds);
  const entityType = 'RackPlacement';
  const where = { companyId, rackId, id: input.id, archivedAt: null };
  if (input.action !== 'save') {
    if (!existing) throw new NotFoundException();
    const before = reference(existing);
    if (input.action === 'remove') {
      if (children.length) throw new ConflictException('Empty the shelf before removing it.');
      const result = await tx.rackPlacement.deleteMany({ where });
      if (result.count !== 1) throw new ConflictException('Refresh the rack.');
      return { action: actions.placementRemove, entityType, entityId: existing.id, before };
    }
    if (existing.kind !== 'equipment' || existing.bottom === null) {
      throw new BadRequestException('Only mounted equipment can be converted to a shelf.');
    }
    const shelf = await tx.rackPlacement.create({
      data: {
        companyId,
        rackId,
        kind: 'shelf',
        positions: input.positions,
        ...location(existing),
      },
    });
    const moved = await tx.rackPlacement.updateMany({
      where,
      data: {
        parentId: shelf.id,
        position: 1,
        bottom: null,
        height: null,
        face: null,
        fullDepth: false,
      },
    });
    if (moved.count !== 1) throw new ConflictException('Refresh the rack.');
    return {
      action: actions.shelfConvert,
      entityType,
      entityId: shelf.id,
      before,
      after: { rackId, placementId: existing.id, position: 1 },
    };
  }
  const data = input.placement;
  if (data.assetId && data.assetId !== existing?.assetId) {
    const asset = await tx.asset.findFirst({
      where: { companyId, id: data.assetId, archivedAt: null },
      select: { id: true },
    });
    if (!asset) throw new NotFoundException();
  }
  if (!existing) {
    const created = await tx.rackPlacement.create({ data: { ...data, companyId, rackId } });
    return {
      action: actions.placementCreate,
      entityType,
      entityId: created.id,
      after: reference(created),
    };
  }
  if (
    target.id === rackId &&
    Object.entries(data).every(([field, value]) => existing[field as keyof Placement] === value)
  ) {
    return null;
  }
  const updated = await tx.rackPlacement.updateMany({
    where,
    data: {
      ...data,
      rackId: target.id,
      needsReview: existing.needsReview && !data.assetId && data.label === existing.label,
    },
  });
  if (updated.count !== 1) throw new ConflictException('Refresh the rack.');
  const before = reference(existing);
  const after = { rackId: target.id, assetId: data.assetId, ...location(data) };
  const moved = changesLocation(existing, target.id, data);
  return {
    action: moved ? actions.placementMove : actions.placementUpdate,
    entityType,
    entityId: existing.id,
    before,
    after,
  };
}
