import { ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  assertActorMayManageTarget,
  assertActorMayManageUser,
  assertMayGrantOperatorAuthority,
  type TargetAuthority,
} from './actor-authority.js';

const OPERATOR = {
  role: 'OPERATOR' as const,
  globalAccess: 'READONLY' as const,
  platformCapabilities: ['AUDIT_READ' as const],
};
const SUPER = { role: 'SUPER_ADMIN' as const, globalAccess: null, platformCapabilities: [] };

describe('assertActorMayManageTarget', () => {
  const target = (
    role: TargetAuthority['role'],
    globalAccess: TargetAuthority['globalAccess'] = null,
    platformCapabilities: TargetAuthority['platformCapabilities'] = [],
  ): TargetAuthority => ({ role, globalAccess, platformCapabilities });

  it('refuses a non-SUPER_ADMIN acting on a SUPER_ADMIN', () => {
    expect(() => assertActorMayManageTarget(OPERATOR, target('SUPER_ADMIN'))).toThrow(
      ForbiddenException,
    );
  });
  it('lets a non-SUPER_ADMIN act on every role up to their own', () => {
    for (const role of ['OPERATOR', 'CONTRACTOR', 'CLIENT_USER'] as const) {
      expect(() => assertActorMayManageTarget(OPERATOR, target(role))).not.toThrow();
    }
  });
  it('refuses a role above the actor even when it carries nothing else', () => {
    const contractor = { role: 'CONTRACTOR' as const, globalAccess: null, platformCapabilities: [] };
    expect(() => assertActorMayManageTarget(contractor, target('OPERATOR', 'NONE'))).toThrow(
      ForbiddenException,
    );
    expect(() => assertActorMayManageTarget(contractor, target('CLIENT_USER'))).not.toThrow();
  });
  it('refuses a target with a capability the actor lacks', () => {
    expect(() =>
      assertActorMayManageTarget(OPERATOR, target('OPERATOR', 'NONE', ['AUDIT_READ', 'TAG_MANAGE'])),
    ).toThrow(ForbiddenException);
  });
  it('judges stored capabilities whatever the target role', () => {
    expect(() =>
      assertActorMayManageTarget(OPERATOR, target('CLIENT_USER', null, ['TAG_MANAGE'])),
    ).toThrow(ForbiddenException);
  });
  it('refuses a target with higher global access', () => {
    expect(() => assertActorMayManageTarget(OPERATOR, target('OPERATOR', 'FULL'))).toThrow(
      ForbiddenException,
    );
  });
  it('counts the target globalAccess whatever its role', () => {
    // A value left on another role still widens tenant scope.
    for (const role of ['CONTRACTOR', 'CLIENT_USER'] as const) {
      expect(() => assertActorMayManageTarget(OPERATOR, target(role, 'FULL'))).toThrow(
        ForbiddenException,
      );
      expect(() => assertActorMayManageTarget(OPERATOR, target(role, 'READONLY'))).not.toThrow();
    }
  });
  it('allows an actor with such a value on their own account', () => {
    const contractor = { role: 'CONTRACTOR' as const, globalAccess: 'FULL' as const, platformCapabilities: [] };
    expect(() => assertActorMayManageTarget(contractor, contractor)).not.toThrow();
  });
  it('lets only an OPERATOR grant global access from their own', () => {
    const contractor = { role: 'CONTRACTOR' as const, globalAccess: 'FULL' as const, platformCapabilities: [] };
    expect(() =>
      assertMayGrantOperatorAuthority(contractor, { globalAccess: 'READONLY' }),
    ).toThrow(ForbiddenException);
  });
  it('treats an actor with no globalAccess as NONE', () => {
    const none = { ...OPERATOR, globalAccess: null };
    expect(() => assertActorMayManageTarget(none, target('OPERATOR', 'READONLY'))).toThrow(
      ForbiddenException,
    );
    expect(() => assertActorMayManageTarget(none, target('OPERATOR', 'NONE'))).not.toThrow();
  });
  it('allows exactly equal authority, which is what self-service has', () => {
    expect(() => assertActorMayManageTarget(OPERATOR, OPERATOR)).not.toThrow();
  });
  it('lets a SUPER_ADMIN act on anyone', () => {
    expect(() => assertActorMayManageTarget(SUPER, target('SUPER_ADMIN'))).not.toThrow();
    expect(() =>
      assertActorMayManageTarget(SUPER, target('OPERATOR', 'FULL', ['TAG_MANAGE'])),
    ).not.toThrow();
  });
});

describe('assertActorMayManageUser', () => {
  it('answers 404 when the locked row is gone', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      user: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    await expect(assertActorMayManageUser(tx as never, OPERATOR, 'u-1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe('assertMayGrantOperatorAuthority', () => {
  it('lets a SUPER_ADMIN grant anything', () => {
    expect(() =>
      assertMayGrantOperatorAuthority(SUPER, {
        globalAccess: 'FULL',
        platformCapabilities: ['AUDIT_READ', 'TAG_MANAGE'],
      }),
    ).not.toThrow();
  });
  it('refuses a capability the actor does not hold', () => {
    expect(() =>
      assertMayGrantOperatorAuthority(OPERATOR, { platformCapabilities: ['TAG_MANAGE'] }),
    ).toThrow(ForbiddenException);
  });
  it('allows a capability the actor holds', () => {
    expect(() =>
      assertMayGrantOperatorAuthority(OPERATOR, { platformCapabilities: ['AUDIT_READ'] }),
    ).not.toThrow();
  });
  it('refuses raising globalAccess above the actor', () => {
    expect(() => assertMayGrantOperatorAuthority(OPERATOR, { globalAccess: 'FULL' })).toThrow(
      ForbiddenException,
    );
  });
  it('allows globalAccess at or below the actor', () => {
    expect(() => assertMayGrantOperatorAuthority(OPERATOR, { globalAccess: 'READONLY' })).not.toThrow();
    expect(() => assertMayGrantOperatorAuthority(OPERATOR, { globalAccess: 'NONE' })).not.toThrow();
  });
  it('treats an actor with no globalAccess as NONE', () => {
    const contractorLike = { role: 'OPERATOR' as const, globalAccess: null, platformCapabilities: [] };
    expect(() => assertMayGrantOperatorAuthority(contractorLike, { globalAccess: 'READONLY' })).toThrow(
      ForbiddenException,
    );
  });
});
