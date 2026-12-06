import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { GlobalAccess, PlatformCapability, UserRole } from '@weavestream/shared';
import type { AuthedUser } from '../common/current-user.decorator.js';

type ActorAuthority = Pick<AuthedUser, 'role' | 'globalAccess' | 'platformCapabilities'>;

export interface OperatorAuthority {
  globalAccess?: GlobalAccess | null;
  platformCapabilities?: readonly PlatformCapability[];
}

/** The authority an account holds. The actor's own must cover it. */
export interface TargetAuthority {
  role: UserRole;
  globalAccess: GlobalAccess | null;
  platformCapabilities: readonly PlatformCapability[];
}

const GLOBAL_ACCESS_RANK: Record<GlobalAccess, number> = { NONE: 0, READONLY: 1, FULL: 2 };
const ROLE_RANK: Record<UserRole, number> = {
  CLIENT_USER: 0,
  CONTRACTOR: 1,
  OPERATOR: 2,
  SUPER_ADMIN: 3,
};

function rankOf(access: GlobalAccess | null | undefined): number {
  return access ? GLOBAL_ACCESS_RANK[access] : 0;
}

/** The global access an actor may hand out: only an OPERATOR's own counts. */
function grantableAccessRank(actor: ActorAuthority): number {
  return actor.role === 'OPERATOR' ? rankOf(actor.globalAccess) : 0;
}

/** The capabilities in `wanted` that `base` does not hold, whatever the role. */
function capabilitiesBeyond(
  base: Pick<TargetAuthority, 'platformCapabilities'>,
  wanted: readonly PlatformCapability[] | undefined,
): PlatformCapability[] {
  const held = new Set(base.platformCapabilities);
  return (wanted ?? []).filter((cap) => !held.has(cap));
}

/**
 * True when `account` has a higher role, a capability or global access that
 * `base` has not. `globalAccess` is compared as stored, whatever the role: the
 * tenant scope and the cross-company feeds honour it for any role, so a value
 * left on a non-OPERATOR is access too.
 */
function exceeds(base: TargetAuthority, account: TargetAuthority): boolean {
  return (
    ROLE_RANK[account.role] > ROLE_RANK[base.role] ||
    capabilitiesBeyond(base, account.platformCapabilities).length > 0 ||
    rankOf(account.globalAccess) > rankOf(base.globalAccess)
  );
}

/**
 * True when an edit gives an account more than it had: a higher role (any role
 * away from CLIENT_USER included), a capability or global access. Nothing is
 * more than SUPER_ADMIN.
 */
export function raisesAuthority(before: TargetAuthority, after: TargetAuthority): boolean {
  return before.role !== 'SUPER_ADMIN' && exceeds(before, after);
}

/**
 * Holding `user.manage` does not let an actor take over an account with more
 * authority than their own. Every operation that can reset, edit or sign out
 * another account (re-invite, MFA reset, edit, deactivate, session, key or
 * connection revocation) refuses a non-SUPER_ADMIN when the target's role,
 * capabilities or global access go beyond theirs. Equal authority is allowed,
 * which is also what an actor working on their own account has.
 *
 * Company memberships, password allow-lists and password overrides are not
 * compared, so this does not bound what the target can open in a company.
 *
 * Pass a target read under its row lock, so a concurrent promotion cannot
 * land between the check and the write.
 */
export function assertActorMayManageTarget(actor: ActorAuthority, target: TargetAuthority): void {
  if (actor.role === 'SUPER_ADMIN') return;
  if (target.role === 'SUPER_ADMIN') {
    throw new ForbiddenException('Only SUPER_ADMIN can act on a SUPER_ADMIN account');
  }
  if (exceeds(actor, target)) {
    throw new ForbiddenException('Cannot act on an account with more authority than your own');
  }
}

/**
 * `assertActorMayManageTarget` for a route that acts on something the user
 * owns (a session, an API key, a connection) and does not write the user row.
 *
 * A share lock is enough to hold the user's role, capabilities and global
 * access still until the transaction ends. Call it before writing the owned
 * row: user row first, then what hangs off it, as in the callers of
 * `lockUserForAuthorityChange`.
 */
export async function assertActorMayManageUser(
  tx: Prisma.TransactionClient,
  actor: ActorAuthority,
  userId: string,
): Promise<void> {
  await tx.$queryRaw(Prisma.sql`
    SELECT id FROM users WHERE id = ${userId}::uuid FOR SHARE
  `);
  const target = await tx.user.findUnique({
    where: { id: userId },
    select: { role: true, globalAccess: true, platformCapabilities: true },
  });
  if (!target) throw new NotFoundException('User not found');
  assertActorMayManageTarget(actor, target);
}

/**
 * A non-SUPER_ADMIN may not hand out authority they do not hold: every
 * platform capability granted must be one the actor has, and `globalAccess`
 * may not exceed the actor's own. The test is on the value being set. An edit
 * of an existing account has already passed `assertActorMayManageTarget`, so
 * a value the target holds and keeps is one the actor holds too.
 */
export function assertMayGrantOperatorAuthority(
  actor: ActorAuthority,
  requested: OperatorAuthority,
): void {
  if (actor.role === 'SUPER_ADMIN') return;
  const missing = capabilitiesBeyond(actor, requested.platformCapabilities);
  if (missing.length > 0) {
    throw new ForbiddenException(
      `Cannot grant platform capabilities you do not hold: ${missing.join(', ')}`,
    );
  }
  if (rankOf(requested.globalAccess) > grantableAccessRank(actor)) {
    throw new ForbiddenException('Cannot grant global access above your own');
  }
}

/**
 * Serialize every change that could remove an active SUPER_ADMIN. Locking
 * only the target row is not enough: two admins demoting each other lock
 * different rows, each sees the other still active, and both commit. A
 * transaction-scoped advisory lock gives them one queue. Take it BEFORE any
 * user-row lock so every caller acquires the two in the same order.
 *
 * Selects a constant rather than returning the bare lock call: the function
 * returns `void`, which the query client cannot deserialize.
 */
export async function lockSuperAdminRoster(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$queryRaw(Prisma.sql`
    SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtext('weavestream:super-admin-roster'))) AS l
  `);
}

/**
 * Throws unless a SUPER_ADMIN other than `userId` is active. Call after
 * `lockSuperAdminRoster`, inside the same transaction as the write.
 */
export async function assertAnotherActiveSuperAdmin(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<void> {
  const others = await tx.user.count({
    where: { role: 'SUPER_ADMIN', isActive: true, id: { not: userId } },
  });
  if (others === 0) {
    throw new ConflictException('Cannot demote or deactivate the last active SUPER_ADMIN');
  }
}
