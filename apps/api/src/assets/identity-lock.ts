import type { Prisma } from '@prisma/client';

/**
 * Identity locks: advisory transaction locks shared by every integration
 * whose resource declares `identityGuardField`, held until the sync page
 * commits. Two kinds, in one list:
 *   - `identity-key:<company>:<match field>:<folded value>`, one per match
 *     value, taken even when no asset holds it yet: whoever holds it is the
 *     only one who may create or join an asset for that value, so one new
 *     person never becomes two assets;
 *   - `identity:<asset>`, one per asset: whoever holds it sees every other
 *     integration's committed binding, so two of them never write different
 *     object ids to one asset.
 *
 * Lock order inside a page transaction (keep it this way, or two pages can
 * deadlock):
 *   1. the scope row (`IntegrationProvenanceService.lockScope`);
 *   2. the identity locks of the whole page, both kinds in one sorted list
 *      (`lockIdentityAssets`);
 *   3. the co-bind lock (`AssetsService.isCoBindable`);
 *   4. row locks, by the writes.
 * A key step 2 could not foresee (a transform changed the match value, or
 * the asset was committed meanwhile) is locked when the record is written,
 * and then only by a non-blocking attempt; when it is busy the page rolls
 * back and is retried. Waiting happens in step 2 only, and there in one
 * order. Never a waiting call after step 2.
 *
 * Nothing read before a lock was held may decide a write: matching runs
 * after step 2, the per-run match index is dropped there, and a late lock
 * re-reads what it protects.
 */
export function identityKey(companyId: string, matchFieldId: string, value: string): string {
  return `identity-key:${companyId}:${matchFieldId}:${value}`;
}

function assetKey(assetId: string): string {
  return `identity:${assetId}`;
}

/** The one folding of match values: matching, the match index and the locks all use it, and only in JS. */
export function foldMatchValue(value: string): string {
  return value.trim().toLowerCase();
}

/** A match value as the locks see it; null when the record has none. */
export function lockableMatchValue(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  return foldMatchValue(String(value)) || null;
}

/** Keys held per transaction, so a record does not ask the database again for what its page holds. */
const held = new WeakMap<Prisma.TransactionClient, Set<string>>();

function heldKeys(tx: Prisma.TransactionClient): Set<string> {
  const keys = held.get(tx) ?? new Set<string>();
  held.set(tx, keys);
  return keys;
}

/**
 * Step 2. Locks the page's match values, the assets its records are bound
 * to, and the assets of the company that hold one of those values. The
 * stored values are folded here, not in SQL: PostgreSQL's `lower`/`btrim`
 * fold differently. The read uses the (company, field) index.
 */
export async function lockIdentityAssets(
  tx: Prisma.TransactionClient,
  page: {
    companyId: string;
    integrationCompanyMappingId: string;
    resourceId: string;
    externalIds: string[];
    matchKeys: Array<{ fieldId: string; values: string[] }>;
  },
): Promise<void> {
  if (page.externalIds.length === 0) return;
  const bound = await tx.integrationSyncRecord.findMany({
    where: {
      companyId: page.companyId,
      integrationCompanyMappingId: page.integrationCompanyMappingId,
      resourceId: page.resourceId,
      externalId: { in: page.externalIds },
    },
    select: { assetId: true },
  });
  const keys = new Set<string>();
  for (const row of bound) if (row.assetId) keys.add(assetKey(row.assetId));
  const matchKeys = page.matchKeys.filter((key) => key.values.length > 0);
  if (matchKeys.length > 0) {
    const wanted = new Map(matchKeys.map((key) => [key.fieldId, new Set(key.values)]));
    for (const { fieldId, values } of matchKeys) for (const value of values) keys.add(identityKey(page.companyId, fieldId, value));
    const stored = await tx.assetFieldValue.findMany({
      where: { companyId: page.companyId, assetFieldId: { in: [...wanted.keys()] } },
      select: { assetId: true, assetFieldId: true, value: true },
    });
    for (const row of stored) {
      const value = lockableMatchValue(row.value);
      if (value !== null && wanted.get(row.assetFieldId)?.has(value)) keys.add(assetKey(row.assetId));
    }
  }
  if (keys.size === 0) return;
  const sorted = [...keys].sort();
  // The sort runs below the locking call, so the locks are taken in this order.
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(k.key, 0))
    FROM (SELECT key FROM unnest(${sorted}::text[]) WITH ORDINALITY AS u(key, n) ORDER BY n OFFSET 0) AS k`;
  const mine = heldKeys(tx);
  for (const key of sorted) mine.add(key);
}

/** `held`: this transaction already had it. `acquired`: only now, so anything read before may be stale. */
export type IdentityLockResult = 'held' | 'acquired' | 'busy';

async function tryLock(tx: Prisma.TransactionClient, key: string): Promise<IdentityLockResult> {
  const mine = heldKeys(tx);
  if (mine.has(key)) return 'held';
  const [row] = await tx.$queryRaw<Array<{ locked: boolean }>>`
    SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS locked`;
  if (row?.locked !== true) return 'busy';
  mine.add(key);
  return 'acquired';
}

/** The lock of one asset, without waiting. */
export function tryLockIdentityAsset(tx: Prisma.TransactionClient, assetId: string): Promise<IdentityLockResult> {
  return tryLock(tx, assetKey(assetId));
}

/** The lock of one match value, without waiting. */
export function tryLockIdentityKey(tx: Prisma.TransactionClient, companyId: string, matchFieldId: string, value: string): Promise<IdentityLockResult> {
  return tryLock(tx, identityKey(companyId, matchFieldId, value));
}
