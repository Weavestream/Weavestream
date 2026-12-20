import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { AUDIT_ACTIONS } from '../audit/audit-actions.js';
import type { AuditEntry } from '../audit/audit.service.js';
import { redactSensitiveText } from '../integrations/sensitive-material.js';
import { detachedLabel } from './rack-label.js';
import { lockAssets, lockRacks } from './rack-locks.js';

export class PurgeLocksChanged extends Error {}

export async function prepareAssetPurge(
  tx: Prisma.TransactionClient,
  companyId: string,
  assetId: string,
  actorId: string,
  meta: { ip: string; userAgent: string },
) {
  const where = { companyId, assetId };
  const candidates = await tx.rackPlacement.findMany({ where, select: { rackId: true } });
  const rackIds = new Set(candidates.map((p) => p.rackId));
  await lockRacks(tx, companyId, [...rackIds]);
  await lockAssets(tx, companyId, [assetId]);

  const asset = await tx.asset.findFirst({
    where: { companyId, id: assetId },
    select: {
      archivedAt: true,
      assetLayoutId: true,
      name: true,
      externalId: true,
      externalSource: true,
    },
  });
  if (!asset) throw new NotFoundException();
  if (!asset.archivedAt) {
    throw new BadRequestException('Archive the asset before permanently deleting it.');
  }

  const links = await tx.rackPlacement.findMany({
    where,
    select: { id: true, rackId: true, label: true, notes: true, rack: { select: { revision: true } } },
  });
  if (links.some((link) => !rackIds.has(link.rackId))) throw new PurgeLocksChanged();

  // A version whose name was scrubbed means the name once held a secret:
  // it must not survive the purge as a rack label or in the audit row.
  const nameScrubbed = !!(await tx.assetVersion.findFirst({
    where: { ...where, redactedAt: { not: null }, name: '' },
    select: { id: true },
  }));
  const events: AuditEntry[] = [];
  const revisions = new Map<string, number>();
  for (const link of links) {
    const label = detachedLabel(link.label, nameScrubbed ? '' : asset.name, link.notes);
    const update = await tx.rackPlacement.updateMany({
      where: { ...where, rackId: link.rackId, id: link.id },
      data: { assetId: null, label, needsReview: true },
    });
    if (update.count !== 1) throw new ConflictException('Asset changed. Refresh and try again.');
    revisions.set(link.rackId, link.rack.revision);
    events.push({
      actorId,
      companyId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      action: AUDIT_ACTIONS.rack.placementDetach,
      entityType: 'RackPlacement',
      entityId: link.id,
      before: { rackId: link.rackId, assetId },
      after: { rackId: link.rackId, assetId: null },
    });
  }
  for (const [id, revision] of revisions) {
    const update = await tx.rack.updateMany({
      where: { companyId, id, revision },
      data: { revision: { increment: 1 } },
    });
    if (update.count !== 1) throw new ConflictException('Asset changed. Refresh and try again.');
  }
  return {
    events,
    archivedAt: asset.archivedAt,
    assetLayoutId: asset.assetLayoutId,
    externalId: asset.externalId,
    externalSource: asset.externalSource,
    auditName: nameScrubbed ? null : redactSensitiveText(asset.name).text,
  };
}
