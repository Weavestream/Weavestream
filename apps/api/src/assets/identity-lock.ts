import type { Prisma } from '@prisma/client';

/**
 * Per-asset identity lock: one advisory transaction lock per asset, shared
 * by every integration whose resource declares `identityGuardField`, held
 * until the sync page commits. Whoever holds it sees every other
 * integration's committed binding, so two of them can never write different
 * object ids to one asset without noticing.
 *
 * Lock order inside a page transaction (keep it this way, or two pages can
 * deadlock):
 *   1. the scope row (`IntegrationProvenanceService.lockScope`);
 *   2. the identity locks of the whole page, sorted (`lockIdentityAssets`);
 *   3. the co-bind lock (`AssetsService.isCoBindable`);
 *   4. row locks, by the writes.
 * An asset step 2 could not foresee is locked later, and then only by a
 * non-blocking attempt (`tryLockIdentityAsset`): waiting happens in step 2
 * only, and there in one order. Never a waiting call after step 2.
 */
function identityLockKey(assetId: string): string {
  return `identity:${assetId}`;
}

/**
 * Step 2. The assets this page may write: those its records are bound to,
 * and those of the company whose match key equals one of its records'.
 */
export async function lockIdentityAssets(
  tx: Prisma.TransactionClient,
  page: {
    companyId: string;
    integrationCompanyMappingId: string;
    resourceId: string;
    externalIds: string[];
    matchFieldId: string | null;
    matchValues: string[];
  },
): Promise<void> {
  if (page.externalIds.length === 0) return;
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT asset_id::text AS id FROM integration_sync_records
    WHERE company_id = ${page.companyId}::uuid
      AND integration_company_mapping_id = ${page.integrationCompanyMappingId}::uuid
      AND resource_id = ${page.resourceId}::uuid
      AND external_id = ANY(${page.externalIds}::text[])
      AND asset_id IS NOT NULL
    UNION
    SELECT asset_id::text AS id FROM asset_field_values
    WHERE company_id = ${page.companyId}::uuid
      AND asset_field_id = ${page.matchFieldId}::uuid
      AND lower(btrim(value #>> '{}')) = ANY(${page.matchValues}::text[])`;
  const keys = [...new Set(rows.map((row) => identityLockKey(row.id)))].sort();
  if (keys.length === 0) return;
  // The sort runs below the locking call, so the locks are taken in this order.
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(k.key, 0))
    FROM (SELECT key FROM unnest(${keys}::text[]) WITH ORDINALITY AS u(key, n) ORDER BY n OFFSET 0) AS k`;
}

/** The lock of one asset, without waiting; true at once when this transaction already holds it. */
export async function tryLockIdentityAsset(tx: Prisma.TransactionClient, assetId: string): Promise<boolean> {
  const [row] = await tx.$queryRaw<Array<{ locked: boolean }>>`
    SELECT pg_try_advisory_xact_lock(hashtextextended(${identityLockKey(assetId)}, 0)) AS locked`;
  return row?.locked === true;
}
