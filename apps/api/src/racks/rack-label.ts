import type { Prisma } from '@prisma/client';
import { rackPlacementSchema } from '@weavestream/shared';
import { redactSensitiveText } from '../integrations/sensitive-material.js';

export async function scrubbedAssetIds(
  tx: Prisma.TransactionClient,
  companyId: string,
  assetIds: string[],
): Promise<Set<string>> {
  if (!assetIds.length) return new Set();
  const versions = await tx.assetVersion.groupBy({
    by: ['assetId'],
    where: { companyId, assetId: { in: assetIds }, redactedAt: { not: null }, name: '' },
  });
  return new Set(versions.map(({ assetId }) => assetId));
}

export function detachedLabel(label: string | null, assetName: string, notes?: string | null): string {
  const parsed = rackPlacementSchema.shape.label.safeParse(label ?? assetName);
  const candidate = parsed.data;
  if (
    !candidate ||
    /\[(?:redacted|withheld)\]/i.test(candidate) ||
    redactSensitiveText(candidate).redacted ||
    (notes && (redactSensitiveText(candidate + notes).redacted ||
      redactSensitiveText(candidate + ' ' + notes).redacted))
  ) {
    return 'Unlinked equipment';
  }
  return candidate;
}
