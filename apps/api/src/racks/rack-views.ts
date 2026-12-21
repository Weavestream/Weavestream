import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { Prisma, Rack, RackPlacement as Placement } from '@prisma/client';
import {
  rackLargestOpening,
  rackUnitRange,
  type RackDetail,
  type RackLocation,
  type RackPlacement,
  type RackSummary,
} from '@weavestream/shared';
import { redactSensitiveText } from '../integrations/sensitive-material.js';

type Tx = Prisma.TransactionClient;
export type LoadedRack = Rack & { placements: Placement[] };

export function validateRackText(...fields: (string | null)[]): void {
  const values = fields.filter((value): value is string => !!value);
  if (
    [...values, values.join(''), values.join(' ')].some(
      (value) => redactSensitiveText(value).redacted,
    )
  ) {
    throw new BadRequestException('Remove sensitive material from rack fields.');
  }
}

export function summarize({
  placements,
  ...rack
}: Rack & {
  placements: Pick<Placement, 'bottom' | 'height' | 'face' | 'fullDepth'>[];
}): RackSummary {
  return {
    ...rack,
    archivedAt: rack.archivedAt?.toISOString() ?? null,
    createdAt: rack.createdAt.toISOString(),
    updatedAt: rack.updatedAt.toISOString(),
    largestOpening: rackLargestOpening(rack.height, placements),
  };
}

export async function loadRack(tx: Tx, companyId: string, id: string): Promise<LoadedRack> {
  const rack = await tx.rack.findFirst({
    where: { id, companyId },
    include: { placements: { where: { companyId }, orderBy: { id: 'asc' } } },
  });
  if (!rack) throw new NotFoundException();
  return rack;
}

export function linkedIds(rows: Pick<Placement, 'assetId'>[]): string[] {
  return rows.flatMap(({ assetId }) => (assetId ? [assetId] : []));
}

function locationFields(row: Placement) {
  const { face, rail, bottom, height, fullDepth, railOrder } = row;
  if (
    (face !== null && face !== 'front' && face !== 'rear') ||
    (rail !== null && rail !== 'left' && rail !== 'right')
  ) {
    throw new Error('Invalid rack location');
  }
  return { face, rail, bottom, height, fullDepth, railOrder } as const;
}

export async function rackDetail(tx: Tx, rack: LoadedRack): Promise<RackDetail> {
  const { companyId } = rack;
  const ids = linkedIds(rack.placements);
  const assets = ids.length
    ? await tx.asset.findMany({
        where: { companyId, id: { in: ids } },
        select: {
          id: true,
          name: true,
          archivedAt: true,
          assetLayout: { select: { name: true, color: true } },
        },
      })
    : [];
  const byId = new Map(assets.map((asset) => [asset.id, asset]));
  const current =
    rack.archivedAt && ids.length
      ? await tx.rackPlacement.findMany({
          where: { companyId, assetId: { in: ids }, archivedAt: null },
          select: { assetId: true },
        })
      : [];
  const mounted = new Set(current.map(({ assetId }) => assetId));
  const placements = rack.placements.map((row): RackPlacement => {
    const asset = row.assetId ? byId.get(row.assetId) : undefined;
    if (row.assetId && !asset) throw new NotFoundException();
    const { kind } = row;
    if (kind !== 'equipment' && kind !== 'shelf' && kind !== 'reservation') {
      throw new Error('Invalid rack placement kind');
    }
    return {
      ...row,
      kind,
      ...locationFields(row),
      archivedAt: row.archivedAt?.toISOString() ?? null,
      needsReview: row.needsReview || !!asset?.archivedAt,
      conflict: !!asset && mounted.has(asset.id),
      asset: asset
        ? {
            id: asset.id,
            name: redactSensitiveText(asset.name).text,
            archivedAt: asset.archivedAt?.toISOString() ?? null,
            layoutName: redactSensitiveText(asset.assetLayout.name).text,
            layoutColor: asset.assetLayout.color,
          }
        : null,
    };
  });
  const photoCount = await tx.upload.count({
    where: { companyId, attachedToType: 'rack', attachedToId: rack.id, deletedAt: null, isImage: true },
  });
  return { ...summarize(rack), placements, photoCount };
}

export async function rackLocation(
  tx: Tx,
  companyId: string,
  assetId: string,
): Promise<RackLocation | null> {
  const asset = await tx.asset.findFirst({
    where: { companyId, id: assetId },
    select: { id: true },
  });
  if (!asset) throw new NotFoundException();
  const row = await tx.rackPlacement.findFirst({ where: { companyId, assetId, archivedAt: null } });
  if (!row) return null;
  const rack = await tx.rack.findFirst({ where: { companyId, id: row.rackId, archivedAt: null } });
  if (!rack) throw new NotFoundException();
  const mount = row.parentId
    ? await tx.rackPlacement.findFirst({
        where: { companyId, id: row.parentId, rackId: row.rackId, archivedAt: null },
      })
    : row;
  if (!mount) throw new NotFoundException();
  const { face, fullDepth, rail, railOrder } = locationFields(mount);
  return {
    rackId: rack.id,
    rackName: rack.name,
    site: rack.site,
    room: rack.room,
    revision: rack.revision,
    placementId: row.id,
    position: row.position,
    face,
    fullDepth,
    rail,
    railOrder,
    unit: rackUnitRange(rack, mount),
  };
}
