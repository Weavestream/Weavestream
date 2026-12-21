import { ConflictException, NotFoundException } from '@nestjs/common';
import type { Prisma, Upload } from '@prisma/client';
import { AUDIT_ACTIONS } from '../audit/audit-actions.js';
import type { AuditLogService } from '../audit/audit.service.js';
import type { AuthedUser } from '../common/current-user.decorator.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { canAccessRacks } from '../racks/rack-access.js';
import { lockRacks } from '../racks/rack-locks.js';
import { isUniqueConstraintError } from '../prisma/prisma-errors.js';
import type { AuditMeta } from './uploads.service.js';

export const excludeRackPhotos = {
  OR: [{ attachedToType: null }, { attachedToType: { not: 'rack' } }],
} satisfies Prisma.UploadWhereInput;

type PhotoChange =
  | { kind: 'create'; photo: Prisma.UploadUncheckedCreateInput & { id: string } }
  | { kind: 'delete' | 'restore'; photo: Upload };

export async function writeRackPhoto(
  prisma: PrismaService,
  audit: AuditLogService,
  actor: AuthedUser,
  companyId: string,
  change: PhotoChange,
  meta: AuditMeta,
): Promise<Upload> {
  const { photo, kind } = change;
  const rackId = photo.attachedToId;
  if (
    !canAccessRacks(actor, true) ||
    !rackId ||
    photo.companyId !== companyId ||
    photo.attachedToType !== 'rack' ||
    !photo.isImage ||
    (kind === 'restore' && actor.role !== 'SUPER_ADMIN')
  )
    throw new NotFoundException();
  const result = await prisma.$transaction(async (tx) => {
    await lockRacks(tx, companyId, [rackId]);
    const rack = await tx.rack.findFirst({
      where: { companyId, id: rackId },
      select: { archivedAt: true },
    });
    if (!rack) throw new NotFoundException();
    if (rack.archivedAt)
      throw new ConflictException('Restore the rack before changing its photos.');

    let saved: Upload;
    if (change.kind === 'create') {
      try {
        saved = await tx.upload.create({ data: change.photo });
      } catch (err) {
        if (isUniqueConstraintError(err)) throw new ConflictException('Photo already uploaded.');
        throw err;
      }
    } else {
      const where = { companyId, id: photo.id, attachedToType: 'rack', attachedToId: rackId };
      const { count } = await tx.upload.updateMany({
        where: { ...where, deletedAt: change.photo.deletedAt },
        data: { deletedAt: kind === 'delete' ? new Date() : null },
      });
      if (!count) throw new ConflictException('The photo changed. Refresh and try again.');
      saved = await tx.upload.findFirstOrThrow({ where });
    }
    const parent = { attachedToType: 'rack', attachedToId: rackId };
    const event = await audit.logWithClient(tx, {
      action: AUDIT_ACTIONS.upload[kind],
      actorId: actor.id,
      companyId,
      entityType: 'Upload',
      entityId: photo.id,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: kind === 'create' ? null : { ...parent, deletedAt: photo.deletedAt },
      after: { ...parent, deletedAt: saved.deletedAt },
    });
    return { saved, event };
  });
  audit.dispatch(result.event);
  return result.saved;
}
