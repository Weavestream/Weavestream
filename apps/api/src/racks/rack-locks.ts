import type { Prisma } from '@prisma/client';

export async function lockRacks(
  tx: Prisma.TransactionClient,
  companyId: string,
  ids: readonly string[],
): Promise<void> {
  if (!ids.length) return;
  await tx.$queryRaw`
    SELECT id FROM racks
    WHERE company_id = ${companyId}::uuid AND id = ANY(${ids}::uuid[])
    ORDER BY id FOR UPDATE`;
}

export async function lockAssets(
  tx: Prisma.TransactionClient,
  companyId: string,
  ids: readonly string[],
): Promise<void> {
  if (!ids.length) return;
  await tx.$queryRaw`
    SELECT id FROM assets
    WHERE company_id = ${companyId}::uuid AND id = ANY(${ids}::uuid[])
    ORDER BY id FOR UPDATE`;
}
