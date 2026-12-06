import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma, User } from '@prisma/client';
import type {
  CreateUserInput,
  UpdateUserInput,
  UserRole,
} from '@weavestream/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { PermissionService } from '../rbac/permission.service.js';
import { AuditLogService } from '../audit/audit.service.js';
import { MembershipCacheService } from '../cache/membership-cache.service.js';
import { SetupTokenService } from './setup-token.service.js';
import type { AuthedUser } from '../common/current-user.decorator.js';
import {
  lockUserForAuthorityChange,
  revokeDelegatedAccessForUser,
} from '../auth/revoke-api-keys.js';
import {
  assertActorMayManageTarget,
  assertAnotherActiveSuperAdmin,
  assertMayGrantOperatorAuthority,
  lockSuperAdminRoster,
  raisesAuthority,
} from '../rbac/actor-authority.js';

/**
 * The user fields an admin route may return. An explicit allowlist, applied
 * at the query: `passwordHash` and `mfaSecretEncrypted` are never selected,
 * so a new secret column cannot leak by default (AGENTS.md §2).
 */
const ADMIN_USER_SELECT = {
  id: true,
  email: true,
  name: true,
  role: true,
  globalAccess: true,
  platformCapabilities: true,
  isActive: true,
  mfaEnabled: true,
  mfaEnforcementCompletedAt: true,
  deactivatedAt: true,
  timezone: true,
  createdAt: true,
  updatedAt: true,
  lastLoginAt: true,
} satisfies Prisma.UserSelect;

export interface UserListOptions {
  q?: string;
  role?: UserRole;
  isActive?: boolean;
  limit?: number;
  cursor?: string;
}

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditLogService,
    private readonly cache: MembershipCacheService,
    private readonly setupTokens: SetupTokenService,
    private readonly permissions: PermissionService,
  ) {}

  async list(options: UserListOptions = {}) {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const where: Record<string, unknown> = {};
    if (options.q) {
      where.OR = [
        { name: { contains: options.q, mode: 'insensitive' } },
        { email: { contains: options.q, mode: 'insensitive' } },
      ];
    }
    if (options.role) where.role = options.role;
    if (options.isActive !== undefined) where.isActive = options.isActive;

    const items = await this.prisma.user.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit + 1,
      ...(options.cursor ? { cursor: { id: options.cursor }, skip: 1 } : {}),
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        globalAccess: true,
        platformCapabilities: true,
        isActive: true,
        mfaEnabled: true,
        deactivatedAt: true,
        timezone: true,
        createdAt: true,
        lastLoginAt: true,
      },
    });
    const hasMore = items.length > limit;
    const slice = hasMore ? items.slice(0, limit) : items;
    return {
      items: slice,
      nextCursor: hasMore ? slice[slice.length - 1]!.id : null,
    };
  }

  async get(id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: {
        ...ADMIN_USER_SELECT,
        memberships: {
          where: { revokedAt: null },
          select: {
            id: true,
            role: true,
            expiresAt: true,
            passwordAccess: true,
            createdAt: true,
            revokedAt: true,
            // `archivedAt` feeds the "archived" status chip on the
            // user's memberships table — without it the UI column
            // was always showing "active" regardless of the truth.
            company: {
              select: { id: true, name: true, slug: true, archivedAt: true },
            },
          },
        },
      },
    });
    if (!user) throw new NotFoundException();
    return user;
  }

  async create(
    actor: AuthedUser,
    input: CreateUserInput,
    meta: { ip: string; userAgent: string },
  ) {
    const existing = await this.prisma.user.findUnique({
      where: { email: input.email.toLowerCase() },
    });
    if (existing) throw new ConflictException('A user with that email already exists');

    // Hard guard: only SUPER_ADMIN can mint another SUPER_ADMIN.
    // Holding `USER_MANAGE` is intentionally insufficient — a senior
    // operator can manage every other role but cannot promote to SA.
    if (input.role === 'SUPER_ADMIN' && actor.role !== 'SUPER_ADMIN') {
      throw new ForbiddenException('Only SUPER_ADMIN can create SUPER_ADMIN users');
    }

    // Holding `user.manage` does not let an actor hand out authority they
    // lack: capabilities must be ones they hold, global access no higher
    // than their own.
    assertMayGrantOperatorAuthority(actor, {
      globalAccess: input.globalAccess,
      platformCapabilities: input.platformCapabilities,
    });

    // Operator-axes consistency. The Zod schema already rejects
    // mismatched combos; we double-check here so any bypass
    // (e.g. an internal callsite that hand-crafts an input) still
    // hits the correct invariant.
    if (input.role === 'OPERATOR') {
      if (!input.globalAccess) {
        throw new BadRequestException('OPERATOR users must declare a globalAccess');
      }
    } else if (input.globalAccess !== undefined || (input.platformCapabilities?.length ?? 0) > 0) {
      throw new BadRequestException(
        'globalAccess and platformCapabilities are only valid for OPERATOR users',
      );
    }

    if (input.membership) {
      // `user.manage` creates accounts; placing one in a company is a
      // membership change and needs the same permission as a single create.
      const decision = await this.permissions.can(actor, 'membership.manage', {
        companyId: input.membership.companyId,
      });
      if (!decision.allowed) throw new ForbiddenException(decision.reason);

      const company = await this.prisma.company.findUnique({
        where: { id: input.membership.companyId },
        select: { id: true, archivedAt: true },
      });
      if (!company) throw new NotFoundException('Company not found');
      if (company.archivedAt) {
        throw new BadRequestException('Cannot attach users to an archived company');
      }
      if (input.role === 'CLIENT_USER' && input.membership.role === 'FULL') {
        throw new BadRequestException(
          'CLIENT_USER memberships must be READONLY',
        );
      }
    }

    const { user, membership, invite } = await this.prisma.$transaction(async (tx) => {
      const createdUser = await tx.user.create({
        data: {
          email: input.email.toLowerCase(),
          name: input.name,
          role: input.role,
          globalAccess: input.role === 'OPERATOR' ? input.globalAccess! : null,
          platformCapabilities:
            input.role === 'OPERATOR' ? (input.platformCapabilities ?? []) : [],
          // No password — invite flow creates it.
          passwordHash: null,
          mfaEnabled: false,
          mfaEnforcementCompletedAt: null,
        },
      });

      let createdMembership: { id: string; role: string; expiresAt: Date | null } | null =
        null;
      if (input.membership) {
        const expiresAt = input.membership.expiresAt
          ? new Date(input.membership.expiresAt)
          : null;
        createdMembership = await tx.membership.create({
          data: {
            userId: createdUser.id,
            companyId: input.membership.companyId,
            role: input.membership.role,
            expiresAt,
            createdBy: actor.id,
          },
          select: { id: true, role: true, expiresAt: true },
        });
      }

      // In the same transaction: an account never exists without its link.
      const invite = await this.setupTokens.issue(createdUser.id, actor.id, tx);
      return { user: createdUser, membership: createdMembership, invite };
    });

    // Audit entries happen after the transaction: the rows are durable by
    // then, and the audit write must not be able to roll them back.
    await this.audit.log({
      actorId: actor.id,
      action: 'user.create',
      entityType: 'User',
      entityId: user.id,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: null,
      after: {
        email: user.email,
        name: user.name,
        role: user.role,
        globalAccess: user.globalAccess,
        platformCapabilities: user.platformCapabilities,
      },
    });
    await this.audit.log({
      actorId: actor.id,
      action: 'user.invite.created',
      entityType: 'User',
      entityId: user.id,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: null,
      after: { expiresAt: invite.expiresAt.toISOString() },
    });

    if (membership && input.membership) {
      await this.cache.invalidate(user.id);
      await this.audit.log({
        actorId: actor.id,
        action: 'membership.create',
        entityType: 'Membership',
        entityId: membership.id,
        companyId: input.membership.companyId,
        ip: meta.ip,
        userAgent: meta.userAgent,
        before: null,
        after: { role: membership.role, expiresAt: membership.expiresAt },
      });
    }

    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        globalAccess: user.globalAccess,
        platformCapabilities: user.platformCapabilities,
      },
      setupUrl: invite.url,
      expiresAt: invite.expiresAt,
      membership: membership
        ? {
            id: membership.id,
            role: membership.role,
            expiresAt: membership.expiresAt,
            companyId: input.membership!.companyId,
          }
        : null,
    };
  }

  async update(
    actor: AuthedUser,
    id: string,
    input: UpdateUserInput,
    meta: { ip: string; userAgent: string },
  ) {
    // Everything from the read of `before` to the revocations is one unit,
    // with the user row locked. Two concurrent edits must serialize: if
    // `before` were read outside, request A could compare its write against
    // a snapshot that request B has since changed — e.g. A reads FULL, B
    // downgrades to READONLY, the user mints a key, A writes FULL and sees
    // "no change" — leaving a key minted at lower authority live after a
    // promotion. The same applies to the SUPER_ADMIN gate below, which must
    // judge the role the write actually replaces.
    //
    // A failure part-way would otherwise leave the account flagged inactive
    // (or re-roled) with its sessions or keys still live, or revoked against
    // a profile write that rolled back.
    const {
      changed,
      before,
      row: updated,
      isRoleChange,
      isDeactivation,
      isActivation,
      authorityChanged,
      revoked,
      membershipsDowngraded,
    } = await this.prisma.$transaction(async (tx) => {
      // A role or activity change can remove an active SUPER_ADMIN. Join the
      // roster queue first (before the row lock, so lock order is fixed).
      if (input.role !== undefined || input.isActive === false) {
        await lockSuperAdminRoster(tx);
      }
      if (!(await lockUserForAuthorityChange(tx, id))) throw new NotFoundException();
      const before = await tx.user.findUnique({ where: { id } });
      if (!before) throw new NotFoundException();

      // Judged on the locked row: no edit to an account with more authority
      // than the actor's own.
      assertActorMayManageTarget(actor, before);

      if (input.isActive === false && before.id === actor.id) {
        throw new BadRequestException('Cannot deactivate yourself');
      }

      const isRoleChange = input.role !== undefined && input.role !== before.role;

      // A client user's memberships are portal access. Out of CLIENT_USER the
      // same rows grant staff reads (articles and fields hidden from clients),
      // so the role change widens company access as a membership grant does,
      // and needs the permission a grant needs (`membership.manage`).
      if (isRoleChange && before.role === 'CLIENT_USER' && actor.role !== 'SUPER_ADMIN') {
        const membership = await tx.membership.findFirst({
          where: { userId: id, revokedAt: null },
          select: { companyId: true },
        });
        if (membership) {
          const decision = await this.permissions.can(actor, 'membership.manage', {
            companyId: membership.companyId,
          });
          if (!decision.allowed) {
            throw new ForbiddenException(
              'Changing the role of a client user with company memberships needs membership management',
            );
          }
        }
      }

      // SUPER_ADMIN promotion/demotion is a strict SUPER_ADMIN-only
      // operation regardless of `USER_MANAGE`. Promotion: role becomes
      // SUPER_ADMIN. Demotion: was SUPER_ADMIN, role is changing.
      if (
        isRoleChange &&
        actor.role !== 'SUPER_ADMIN' &&
        (input.role === 'SUPER_ADMIN' || before.role === 'SUPER_ADMIN')
      ) {
        throw new ForbiddenException(
          'Only SUPER_ADMIN can promote to or demote from SUPER_ADMIN',
        );
      }

      if (
        before.role === 'SUPER_ADMIN' &&
        before.isActive &&
        (input.isActive === false || (isRoleChange && input.role !== 'SUPER_ADMIN'))
      ) {
        await assertAnotherActiveSuperAdmin(tx, id);
      }

      assertMayGrantOperatorAuthority(
        actor,
        {
          globalAccess: input.globalAccess,
          platformCapabilities: input.platformCapabilities,
        },
      );

      // Resolve the effective post-update role so we can validate the
      // OPERATOR axes against the right baseline.
      const nextRole = input.role ?? before.role;
      // An empty capability list grants nothing, so a non-OPERATOR role may
      // carry one — the same rule as `create` and the shared Zod schema.
      // Rejecting it made every demotion away from OPERATOR fail (#131).
      const operatorAxesTouched =
        input.globalAccess !== undefined ||
        (input.platformCapabilities?.length ?? 0) > 0;

      if (nextRole === 'OPERATOR') {
        // Non-OPERATOR -> OPERATOR transition needs an explicit
        // globalAccess; otherwise we fall back to the existing value.
        if (input.role === 'OPERATOR' && before.role !== 'OPERATOR') {
          if (!input.globalAccess) {
            throw new BadRequestException(
              'globalAccess is required when promoting a user to OPERATOR',
            );
          }
        }
      } else if (operatorAxesTouched) {
        throw new BadRequestException(
          'globalAccess and platformCapabilities are only valid for OPERATOR users',
        );
      }

      // A PATCH that changes nothing writes no row and no audit entry
      // (AGENTS.md §6) — e.g. a non-OPERATOR resent with the empty
      // capability list it already has, or a capability set only reordered.
      const changesSomething =
        hasAuthorityChanged(before, {
          role: nextRole,
          globalAccess:
            input.globalAccess !== undefined ? input.globalAccess : before.globalAccess,
          platformCapabilities: input.platformCapabilities ?? before.platformCapabilities,
        }) ||
        (input.name !== undefined && input.name !== before.name) ||
        (input.timezone !== undefined && input.timezone !== before.timezone) ||
        (input.isActive !== undefined && input.isActive !== before.isActive);
      if (!changesSomething) {
        const row = await tx.user.findUnique({ where: { id }, select: ADMIN_USER_SELECT });
        if (!row) throw new NotFoundException();
        return {
          changed: false,
          before,
          row,
          isRoleChange: false,
          isDeactivation: false,
          isActivation: false,
          authorityChanged: false,
          revoked: null,
          membershipsDowngraded: 0,
        };
      }

      const isDeactivation =
        input.isActive === false && before.isActive === true;
      const isActivation = input.isActive === true && before.isActive === false;

      // When demoting away from OPERATOR, clear the OPERATOR axes so a
      // re-promoted user doesn't inherit a stale globalAccess/capabilities
      // set from a prior life.
      const clearOperatorAxes =
        isRoleChange && before.role === 'OPERATOR' && nextRole !== 'OPERATOR';

      // A setup link sets a password and clears MFA when redeemed. Whoever
      // issued it may not be allowed to do that to the account as it is after
      // this edit, so any raise voids open links, in the same transaction and
      // under the same lock as the write. A promotion to SUPER_ADMIN voids
      // all of them; any other raise keeps the raising admin's own, who may
      // manage the account they just made. SQL `<>` skips a NULL issuer, so
      // it is named.
      const raised = raisesAuthority(before, {
        role: nextRole,
        globalAccess: clearOperatorAxes ? null : (input.globalAccess ?? before.globalAccess),
        platformCapabilities: clearOperatorAxes
          ? []
          : (input.platformCapabilities ?? before.platformCapabilities),
      });
      if (raised) {
        await tx.userSetupToken.updateMany({
          where: {
            userId: id,
            consumedAt: null,
            ...(nextRole === 'SUPER_ADMIN'
              ? {}
              : { OR: [{ createdBy: null }, { createdBy: { not: actor.id } }] }),
          },
          data: { consumedAt: new Date() },
        });
      }

      const row = await tx.user.update({
        where: { id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.role !== undefined ? { role: input.role } : {}),
          ...(input.timezone !== undefined ? { timezone: input.timezone } : {}),
          ...(input.isActive !== undefined
            ? {
                isActive: input.isActive,
                deactivatedAt: input.isActive ? null : new Date(),
              }
            : {}),
          ...(clearOperatorAxes
            ? { globalAccess: null, platformCapabilities: [] }
            : {
                ...(input.globalAccess !== undefined
                  ? { globalAccess: input.globalAccess }
                  : {}),
                ...(input.platformCapabilities !== undefined
                  ? { platformCapabilities: input.platformCapabilities }
                  : {}),
              }),
        },
        select: ADMIN_USER_SELECT,
      });

      // CLIENT_USER memberships are READONLY by product rule (MembershipsService
      // and `create` both refuse FULL for a client user): FULL satisfies every
      // write permission, and a client user is meant to see `visibleToClients`
      // data only. A role change must not smuggle a FULL membership past that
      // rule, so downgrade it here, under the same lock as the role write.
      const membershipsDowngraded =
        isRoleChange && input.role === 'CLIENT_USER'
          ? (
              await tx.membership.updateMany({
                where: { userId: id, role: 'FULL' },
                data: { role: 'READONLY' },
              })
            ).count
          : 0;

      if (isDeactivation) {
        // Sign the user out everywhere.
        await tx.session.updateMany({
          where: { userId: id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }

      // Compared on the written row against the locked read, not the input:
      // a no-op edit (same role, same capability set) must not cost the user
      // their keys.
      const authorityChanged = hasAuthorityChanged(before, row);

      // Deactivation: revoke keys rather than leaving them merely inert.
      // AuthGuard rejects on `!isActive`, so without this a reactivation a
      // week later silently resurrects every key an attacker minted
      // beforehand, and none of them appear in the sessions UI to warn anyone.
      //
      // Authority change (role, globalAccess, platformCapabilities), in
      // either direction: AuthGuard re-reads these per request, so a
      // demotion already bites. Revoking is about the key, not the user. The
      // holder scoped and placed that key against the authority they had
      // when they minted it; a promotion would silently turn a low-value
      // credential sitting in some script into an admin one, and a demotion
      // leaves a key whose reach no longer matches what anyone reviewed.
      // Revoking makes the user mint a fresh key against their new authority.
      const revoked =
        isDeactivation || authorityChanged
          ? await revokeDelegatedAccessForUser(tx, id)
          : null;

      return {
        changed: true,
        before,
        row,
        isRoleChange,
        isDeactivation,
        isActivation,
        authorityChanged,
        revoked,
        membershipsDowngraded,
      };
    });

    if (!changed) return updated;

    // Outside the transaction: cache invalidation is not part of the atomic
    // unit and must not be able to roll it back.
    if (isDeactivation || isActivation || authorityChanged) {
      await this.cache.invalidate(id);
    }
    if (isRoleChange) {
      await this.audit.log({
        actorId: actor.id,
        action: 'user.role.change',
        entityType: 'User',
        entityId: id,
        ip: meta.ip,
        userAgent: meta.userAgent,
        before: { role: before.role },
        // By reference: a count only. Present only when memberships changed.
        after: {
          role: updated.role,
          ...(membershipsDowngraded > 0 ? { membershipsDowngraded } : {}),
        },
      });
    }
    if (isDeactivation) {
      await this.audit.log({
        actorId: actor.id,
        action: 'user.deactivate',
        entityType: 'User',
        entityId: id,
        ip: meta.ip,
        userAgent: meta.userAgent,
        before: { isActive: before.isActive },
        after: { isActive: false, deactivatedAt: updated.deactivatedAt },
      });
    }

    await this.audit.log({
      actorId: actor.id,
      action: 'user.update',
      entityType: 'User',
      entityId: id,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: {
        name: before.name,
        role: before.role,
        isActive: before.isActive,
        timezone: before.timezone,
        globalAccess: before.globalAccess,
        platformCapabilities: before.platformCapabilities,
      },
      after: {
        name: updated.name,
        role: updated.role,
        isActive: updated.isActive,
        timezone: updated.timezone,
        globalAccess: updated.globalAccess,
        platformCapabilities: updated.platformCapabilities,
        // By reference: counts only (AGENTS.md §2).
        ...(revoked
          ? {
              apiKeysRevoked: revoked.apiKeys,
              mcpConnectionsRevoked: revoked.mcpConnections,
            }
          : {}),
      },
    });

    // Same counts as the audit row, so the admin UI can say what the edit
    // revoked. Counts only, never key values.
    return {
      ...updated,
      ...(revoked
        ? {
            apiKeysRevoked: revoked.apiKeys,
            mcpConnectionsRevoked: revoked.mcpConnections,
          }
        : {}),
    };
  }

  async deactivate(
    actor: AuthedUser,
    id: string,
    meta: { ip: string; userAgent: string },
  ) {
    if (id === actor.id) {
      throw new BadRequestException('Cannot deactivate yourself');
    }
    return this.update(actor, id, { isActive: false }, meta);
  }

  async reissueInvite(
    actor: AuthedUser,
    id: string,
    meta: { ip: string; userAgent: string },
  ) {
    // Lock, judge, revoke and issue as one unit. Judging the role before the
    // lock would let a concurrent promotion to SUPER_ADMIN land between the
    // check and the token write, leaving a live setup link on a super admin
    // that a non-super-admin issued. The promotion takes the same lock and
    // voids open links, so whichever commits second sees the other.
    const { invite, auditRow } = await this.prisma.$transaction(async (tx) => {
        if (!(await lockUserForAuthorityChange(tx, id))) throw new NotFoundException();
        const user = await tx.user.findUnique({ where: { id } });
        if (!user) throw new NotFoundException();
        assertActorMayManageTarget(actor, user);
        if (!user.isActive) throw new ForbiddenException('User is deactivated');

        // A re-invite answers a lost password or a suspected compromise. Kill
        // the user's API keys now rather than at acceptance: the link may sit
        // unused for days, or never be used, and the keys would stay live
        // throughout. Revoke *before* issuing so a failure in between can only
        // leave the account more locked down, never with a fresh link and live
        // keys.
        const revoked = await revokeDelegatedAccessForUser(tx, id);
        // Sessions too, for the same reason: a session opened with the lost
        // or compromised password would otherwise outlive the re-invite.
        // When an admin re-invites THEMSELVES, keep the session they are
        // using (the same rule `MeService` applies to its own revocations),
        // or the request that just succeeded would sign them out.
        const sessions = await tx.session.updateMany({
          where: {
            userId: id,
            revokedAt: null,
            ...(id === actor.id ? { id: { not: actor.sessionId } } : {}),
          },
          data: { revokedAt: new Date() },
        });
        const invite = await this.setupTokens.issue(id, actor.id, tx);
        // The audit row commits with the revocations and the link, so a
        // failed audit write rolls all of them back.
        const auditRow = await this.audit.logWithClient(tx, {
          actorId: actor.id,
          action: 'user.invite.created',
          entityType: 'User',
          entityId: id,
          ip: meta.ip,
          userAgent: meta.userAgent,
          before: null,
          after: {
            expiresAt: invite.expiresAt.toISOString(),
            apiKeysRevoked: revoked.apiKeys,
            mcpConnectionsRevoked: revoked.mcpConnections,
            sessionsRevoked: sessions.count,
          },
        });
        return { invite, auditRow };
      });
    this.audit.dispatch(auditRow);

    return { setupUrl: invite.url, expiresAt: invite.expiresAt };
  }

  async resetMfa(
    actor: AuthedUser,
    id: string,
    meta: { ip: string; userAgent: string },
  ) {
    // The actor's recent-sign-in gate that used to live here was replaced
    // by the unified step-up mechanism: this route now carries
    // `@RequireStepUp()` (see users.controller.ts), which re-confirms a
    // fresh credential bound to the session — strictly stronger than
    // trusting a 5-minute-old `lastLoginAt`.

    // The role is judged on the locked row, in the same transaction as the
    // writes, so a concurrent promotion to SUPER_ADMIN cannot slip between
    // the check and the reset.
    const before = await this.prisma.$transaction(async (tx) => {
      if (!(await lockUserForAuthorityChange(tx, id))) throw new NotFoundException();
      const before = await tx.user.findUnique({ where: { id } });
      if (!before) throw new NotFoundException();
      assertActorMayManageTarget(actor, before);

      await tx.user.update({
        where: { id },
        data: {
          mfaSecretEncrypted: null,
          mfaEnabled: false,
          mfaEnforcementCompletedAt: null,
        },
      });
      await tx.userMfaBackupCode.deleteMany({ where: { userId: id } });
      // Revoke every session so the user is forced back through login + MFA setup.
      await tx.session.updateMany({
        where: { userId: id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      // And every API key. This route exists to answer a suspected compromise.
      // MfaEnrollmentGuard would refuse a key while enrollment is incomplete,
      // but only until the user re-enrolls — at which point every surviving
      // key silently resumes full access, invisible on the sessions page.
      await revokeDelegatedAccessForUser(tx, id);
      return before;
    });

    await this.audit.log({
      actorId: actor.id,
      action: 'user.mfa.reset',
      entityType: 'User',
      entityId: id,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: {
        mfaEnabled: before.mfaEnabled,
        mfaEnforcementCompletedAt: before.mfaEnforcementCompletedAt,
      },
      after: { mfaEnabled: false, mfaEnforcementCompletedAt: null },
    });

    return { ok: true };
  }
}

type AuthorityFields = Pick<User, 'role' | 'globalAccess' | 'platformCapabilities'>;

/**
 * True when the user-level authority that API keys and remote MCP
 * connections inherit has changed: role, OPERATOR global access, or the
 * platform-capability set (order-insensitive).
 */
export function hasAuthorityChanged(before: AuthorityFields, after: AuthorityFields): boolean {
  if (before.role !== after.role) return true;
  if (before.globalAccess !== after.globalAccess) return true;
  const a = new Set(before.platformCapabilities);
  const b = new Set(after.platformCapabilities);
  return a.size !== b.size || [...a].some((c) => !b.has(c));
}
