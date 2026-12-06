import 'reflect-metadata';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { UsersService } from './users.service.js';
import { UsersController } from './users.controller.js';
import type { AuthedUser } from '../common/current-user.decorator.js';
import { REQUIRE_STEP_UP_KEY } from '../auth/step-up/require-step-up.decorator.js';
import { PermissionService } from '../rbac/permission.service.js';
import { FULL_PASSWORD_ACCESS } from '../passwords/password-access-policy.js';

const META = { ip: '127.0.0.1', userAgent: 'jest' };

function actorOf(overrides: Partial<AuthedUser>): AuthedUser {
  return {
    id: 'actor-1',
    email: 'actor@example.com',
    role: 'OPERATOR',
    globalAccess: 'READONLY',
    platformCapabilities: ['USER_MANAGE'],
    sessionId: 's-1',
    mfaEnforcementCompletedAt: new Date(),
    mfaPending: false,
    passwordAccess: FULL_PASSWORD_ACCESS,
    ...overrides,
  };
}

const OPERATOR_ACTOR = actorOf({});
const SUPER_ACTOR = actorOf({ role: 'SUPER_ADMIN', globalAccess: null, platformCapabilities: [] });

function userRow(overrides: Record<string, unknown>) {
  return {
    id: 'target-1',
    email: 't@example.com',
    name: 'T',
    role: 'SUPER_ADMIN',
    globalAccess: null,
    platformCapabilities: [],
    isActive: true,
    mfaEnabled: true,
    mfaEnforcementCompletedAt: null,
    deactivatedAt: null,
    timezone: null,
    ...overrides,
  };
}

function build(target: Record<string, unknown>, otherActiveSuperAdmins = 1) {
  const prisma: {
    user: {
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      count: jest.Mock;
    };
    session: { updateMany: jest.Mock };
    membership: { updateMany: jest.Mock; findFirst: jest.Mock };
    userMfaBackupCode: { deleteMany: jest.Mock };
    apiKey: { updateMany: jest.Mock };
    mcpConnection: { findMany: jest.Mock; updateMany: jest.Mock };
    oAuthArtifact: { deleteMany: jest.Mock };
    userSetupToken: { updateMany: jest.Mock };
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  } = {
    user: {
      findUnique: jest.fn().mockResolvedValue(target),
      create: jest.fn(),
      update: jest.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
        ...target,
        ...data,
      })),
      count: jest.fn().mockResolvedValue(otherActiveSuperAdmins),
    },
    session: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    membership: {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    userMfaBackupCode: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    apiKey: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    mcpConnection: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    oAuthArtifact: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    userSetupToken: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    $queryRaw: jest.fn().mockResolvedValue([{ id: 'locked' }]),
    $transaction: jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
  };
  const audit = {
    log: jest.fn().mockResolvedValue(undefined),
    logWithClient: jest.fn(async (_client: unknown, entry: unknown) => entry),
    dispatch: jest.fn(),
  };
  const cache = { invalidate: jest.fn().mockResolvedValue(undefined) };
  const tokens = {
    issue: jest.fn().mockResolvedValue({
      token: 't',
      expiresAt: new Date(Date.now() + 1000),
      url: 'https://weavestream.example/setup/t',
    }),
  };
  const svc = new UsersService(
    prisma as never,
    audit as never,
    cache as never,
    tokens as never,
    // `membership.manage` is capability-gated: no database or cache read.
    new PermissionService({} as never, {} as never),
  );
  return { svc, prisma, tokens, audit, cache };
}

describe('a non-SUPER_ADMIN cannot act on a SUPER_ADMIN', () => {
  it('refuses invite re-issue, and issues no token', async () => {
    const { svc, tokens, prisma } = build(userRow({}));
    await expect(svc.reissueInvite(OPERATOR_ACTOR, 'target-1', META)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(tokens.issue).not.toHaveBeenCalled();
    expect(prisma.apiKey.updateMany).not.toHaveBeenCalled();
  });

  it('refuses reset MFA, and writes nothing', async () => {
    const { svc, prisma } = build(userRow({}));
    await expect(svc.resetMfa(OPERATOR_ACTOR, 'target-1', META)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    // The check now runs on the locked row inside the transaction, which
    // rolls back on the throw: no write of any kind may have happened.
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(prisma.userMfaBackupCode.deleteMany).not.toHaveBeenCalled();
    expect(prisma.session.updateMany).not.toHaveBeenCalled();
    expect(prisma.apiKey.updateMany).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, unknown>]>([
    ['a name edit', { name: 'Renamed' }],
    ['a timezone edit', { timezone: 'Europe/London' }],
    ['a deactivation', { isActive: false }],
    ['a role resubmitted unchanged', { role: 'SUPER_ADMIN' }],
  ])('refuses update: %s', async (_label, input) => {
    const { svc, prisma } = build(userRow({}));
    await expect(svc.update(OPERATOR_ACTOR, 'target-1', input as never, META)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('refuses deactivate', async () => {
    const { svc, prisma } = build(userRow({}));
    await expect(svc.deactivate(OPERATOR_ACTOR, 'target-1', META)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('still lets a non-SUPER_ADMIN act on an ordinary user', async () => {
    const { svc } = build(userRow({ role: 'CLIENT_USER' }));
    await expect(svc.reissueInvite(OPERATOR_ACTOR, 'target-1', META)).resolves.toBeDefined();
    await expect(svc.update(OPERATOR_ACTOR, 'target-1', { name: 'N' }, META)).resolves.toBeDefined();
  });

  it('lets a SUPER_ADMIN act on a SUPER_ADMIN', async () => {
    const { svc } = build(userRow({}));
    await expect(svc.reissueInvite(SUPER_ACTOR, 'target-1', META)).resolves.toBeDefined();
    await expect(svc.resetMfa(SUPER_ACTOR, 'target-1', META)).resolves.toEqual({ ok: true });
  });
});

describe('a non-SUPER_ADMIN cannot act on an account with more authority', () => {
  const MORE: Array<[string, Record<string, unknown>]> = [
    ['higher global access', { role: 'OPERATOR', globalAccess: 'FULL', platformCapabilities: [] }],
    [
      'a capability the actor lacks',
      { role: 'OPERATOR', globalAccess: 'NONE', platformCapabilities: ['SETTINGS_MANAGE'] },
    ],
  ];

  it.each(MORE)('refuses every route on a target with %s', async (_label, target) => {
    const { svc, prisma, tokens } = build(userRow(target));
    const attempts = [
      () => svc.reissueInvite(OPERATOR_ACTOR, 'target-1', META),
      () => svc.resetMfa(OPERATOR_ACTOR, 'target-1', META),
      () => svc.update(OPERATOR_ACTOR, 'target-1', { name: 'Renamed' }, META),
      // Lowering the target does not make it manageable either.
      () =>
        svc.update(
          OPERATOR_ACTOR,
          'target-1',
          { globalAccess: 'NONE', platformCapabilities: [] },
          META,
        ),
      () => svc.deactivate(OPERATOR_ACTOR, 'target-1', META),
    ];
    for (const attempt of attempts) {
      await expect(attempt()).rejects.toBeInstanceOf(ForbiddenException);
    }
    expect(tokens.issue).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(prisma.session.updateMany).not.toHaveBeenCalled();
    expect(prisma.apiKey.updateMany).not.toHaveBeenCalled();
  });

  const EQUAL = { role: 'OPERATOR', globalAccess: 'READONLY', platformCapabilities: ['USER_MANAGE'] };

  it('allows every route on a target with equal authority', async () => {
    const { svc } = build(userRow(EQUAL));
    await expect(svc.reissueInvite(OPERATOR_ACTOR, 'target-1', META)).resolves.toBeDefined();
    await expect(svc.resetMfa(OPERATOR_ACTOR, 'target-1', META)).resolves.toEqual({ ok: true });
    await expect(svc.update(OPERATOR_ACTOR, 'target-1', { name: 'N' }, META)).resolves.toBeDefined();
    await expect(svc.deactivate(OPERATOR_ACTOR, 'target-1', META)).resolves.toBeDefined();
  });

  it('leaves an admin able to work on their own account', async () => {
    const { svc } = build(userRow({ ...EQUAL, id: 'actor-1' }));
    await expect(svc.reissueInvite(OPERATOR_ACTOR, 'actor-1', META)).resolves.toBeDefined();
    await expect(svc.resetMfa(OPERATOR_ACTOR, 'actor-1', META)).resolves.toEqual({ ok: true });
    await expect(svc.update(OPERATOR_ACTOR, 'actor-1', { name: 'N' }, META)).resolves.toBeDefined();
  });
});

describe('creating a user with a membership', () => {
  const COMPANY = '22222222-2222-4222-8222-222222222222';
  const INPUT = {
    email: 'n@example.com',
    name: 'N',
    role: 'CLIENT_USER' as const,
    membership: { companyId: COMPANY, role: 'READONLY' as const },
  };

  function withCompany() {
    const built = build(userRow({ role: 'CLIENT_USER' }));
    built.prisma.user.findUnique.mockResolvedValue(null);
    built.prisma.user.create.mockResolvedValue(userRow({ role: 'CLIENT_USER' }));
    const company = {
      findUnique: jest.fn().mockResolvedValue({ id: COMPANY, archivedAt: null }),
    };
    const create = jest.fn().mockResolvedValue({ id: 'm-1', role: 'READONLY', expiresAt: null });
    Object.assign(built.prisma, { company });
    Object.assign(built.prisma.membership, { create });
    return { ...built, company, membershipCreate: create };
  }

  it('is refused without membership.manage, before the company is looked up', async () => {
    const { svc, prisma, company, membershipCreate } = withCompany();
    await expect(svc.create(OPERATOR_ACTOR, INPUT, META)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(company.findUnique).not.toHaveBeenCalled();
    expect(prisma.user.create).not.toHaveBeenCalled();
    expect(membershipCreate).not.toHaveBeenCalled();
  });

  it('issues the link in the transaction that creates the account', async () => {
    const { svc, prisma, tokens } = withCompany();
    await svc.create(SUPER_ACTOR, INPUT, META);
    expect(tokens.issue).toHaveBeenCalledWith('target-1', SUPER_ACTOR.id, prisma);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('fails as a whole when the link cannot be issued', async () => {
    const { svc, tokens, audit } = withCompany();
    tokens.issue.mockRejectedValue(new Error('no link'));
    await expect(svc.create(SUPER_ACTOR, INPUT, META)).rejects.toThrow('no link');
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('is allowed with membership.manage', async () => {
    const { svc, membershipCreate } = withCompany();
    const actor = actorOf({ platformCapabilities: ['USER_MANAGE', 'MEMBERSHIP_MANAGE'] });
    await expect(svc.create(actor, INPUT, META)).resolves.toMatchObject({
      membership: { id: 'm-1', companyId: COMPANY },
    });
    expect(membershipCreate).toHaveBeenCalledTimes(1);
  });

  it('needs no membership.manage without a membership', async () => {
    const { svc } = withCompany();
    const { membership: _membership, ...plain } = INPUT;
    await expect(svc.create(OPERATOR_ACTOR, plain, META)).resolves.toBeDefined();
  });

  it('asks for step-up by the same rule as a single membership create', () => {
    const meta = Reflect.getMetadata(REQUIRE_STEP_UP_KEY, UsersController.prototype.create) as {
      when: (req: unknown) => boolean;
    };
    const asks = (membership: unknown) =>
      meta.when({ body: { role: 'CLIENT_USER', membership } });
    expect(asks({ companyId: COMPANY, role: 'READONLY', passwordAccess: 'allow' })).toBe(true);
    expect(asks({ companyId: COMPANY, role: 'READONLY', passwordAccess: 'deny' })).toBe(true);
    expect(asks({ companyId: COMPANY, role: 'READONLY', passwordAccess: 'inherit' })).toBe(false);
    expect(asks({ companyId: COMPANY, role: 'FULL' })).toBe(false);
    expect(asks(null)).toBe(false);
    expect(asks(undefined)).toBe(false);
  });
});

describe('the invite route needs a step-up', () => {
  it('carries @RequireStepUp()', () => {
    expect(
      Reflect.getMetadata(REQUIRE_STEP_UP_KEY, UsersController.prototype.reissueInvite),
    ).toBeDefined();
  });
});

describe('the last active SUPER_ADMIN cannot be demoted or deactivated', () => {
  it('refuses deactivating the last active SUPER_ADMIN', async () => {
    const { svc, prisma } = build(userRow({}), 0);
    await expect(svc.update(SUPER_ACTOR, 'target-1', { isActive: false }, META)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('refuses demoting the last active SUPER_ADMIN', async () => {
    const { svc, prisma } = build(userRow({}), 0);
    await expect(
      svc.update(SUPER_ACTOR, 'target-1', { role: 'CLIENT_USER' }, META),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('allows it when another active SUPER_ADMIN exists, counting others only', async () => {
    const { svc, prisma } = build(userRow({}), 1);
    await svc.update(SUPER_ACTOR, 'target-1', { isActive: false }, META);
    expect(prisma.user.count).toHaveBeenCalledWith({
      where: { role: 'SUPER_ADMIN', isActive: true, id: { not: 'target-1' } },
    });
    expect(prisma.user.update).toHaveBeenCalled();
  });

  it('serializes on a roster lock taken before the target row is locked and read', async () => {
    const { svc, prisma } = build(userRow({}), 1);
    await svc.update(SUPER_ACTOR, 'target-1', { isActive: false }, META);
    const firstLock = prisma.$queryRaw.mock.calls[0]![0] as { strings: string[] };
    expect(firstLock.strings.join('?')).toMatch(/pg_advisory_xact_lock/);
    expect(prisma.$queryRaw.mock.invocationCallOrder[0]!).toBeLessThan(
      prisma.user.findUnique.mock.invocationCallOrder[0]!,
    );
    expect(prisma.user.count.mock.invocationCallOrder[0]!).toBeGreaterThan(
      prisma.user.findUnique.mock.invocationCallOrder[0]!,
    );
  });

  it('does not count when the target is not an active SUPER_ADMIN', async () => {
    const { svc, prisma } = build(userRow({ role: 'CLIENT_USER' }), 0);
    await svc.update(SUPER_ACTOR, 'target-1', { isActive: false }, META);
    expect(prisma.user.count).not.toHaveBeenCalled();
  });
});

describe('a non-SUPER_ADMIN cannot grant authority they do not hold', () => {
  const OPERATOR_TARGET = userRow({
    role: 'OPERATOR',
    globalAccess: 'NONE',
    platformCapabilities: [],
  });

  it('update refuses a new capability the actor lacks', async () => {
    const { svc, prisma } = build(OPERATOR_TARGET);
    await expect(
      svc.update(OPERATOR_ACTOR, 'target-1', { platformCapabilities: ['AUDIT_READ'] }, META),
    ).rejects.toThrow('Cannot grant platform capabilities');
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('update keeps a capability both hold', async () => {
    const { svc } = build({ ...OPERATOR_TARGET, platformCapabilities: ['USER_MANAGE'] });
    await expect(
      svc.update(OPERATOR_ACTOR, 'target-1', { platformCapabilities: ['USER_MANAGE'] }, META),
    ).resolves.toBeDefined();
  });

  it('update refuses raising globalAccess above the actor', async () => {
    const { svc } = build(OPERATOR_TARGET);
    await expect(
      svc.update(OPERATOR_ACTOR, 'target-1', { globalAccess: 'FULL' }, META),
    ).rejects.toThrow('Cannot grant global access');
  });

  it('create refuses a capability the actor lacks', async () => {
    const { svc, prisma } = build(OPERATOR_TARGET);
    prisma.user.findUnique.mockResolvedValue(null);
    await expect(
      svc.create(
        OPERATOR_ACTOR,
        { email: 'n@example.com', name: 'N', role: 'OPERATOR', globalAccess: 'NONE', platformCapabilities: ['TAG_MANAGE'] },
        META,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it('create refuses globalAccess above the actor', async () => {
    const { svc, prisma } = build(OPERATOR_TARGET);
    prisma.user.findUnique.mockResolvedValue(null);
    await expect(
      svc.create(
        OPERATOR_ACTOR,
        { email: 'n@example.com', name: 'N', role: 'OPERATOR', globalAccess: 'FULL', platformCapabilities: [] },
        META,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('promoting a user to SUPER_ADMIN voids their open setup links', () => {
  function withTokens(target: Record<string, unknown>) {
    const built = build(target);
    const userSetupToken = { updateMany: jest.fn().mockResolvedValue({ count: 1 }) };
    built.prisma.userSetupToken = userSetupToken;
    return { ...built, userSetupToken };
  }

  it('consumes unconsumed tokens in the promotion transaction, before the write', async () => {
    const { svc, prisma, userSetupToken } = withTokens(userRow({ role: 'CLIENT_USER' }));
    await svc.update(SUPER_ACTOR, 'target-1', { role: 'SUPER_ADMIN' }, META);
    expect(userSetupToken.updateMany).toHaveBeenCalledWith({
      where: { userId: 'target-1', consumedAt: null },
      data: { consumedAt: expect.any(Date) },
    });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(userSetupToken.updateMany.mock.invocationCallOrder[0]!).toBeLessThan(
      prisma.user.update.mock.invocationCallOrder[0]!,
    );
  });

  it('leaves tokens alone on edits that raise nothing', async () => {
    const { svc, userSetupToken } = withTokens(userRow({ role: 'CLIENT_USER' }));
    await svc.update(SUPER_ACTOR, 'target-1', { name: 'N' }, META);
    await svc.update(SUPER_ACTOR, 'target-1', { isActive: true }, META);
    expect(userSetupToken.updateMany).not.toHaveBeenCalled();
  });
});

describe('raising an account voids the setup links someone else issued for it', () => {
  // A link sets a password and clears MFA. Its issuer may have been allowed
  // to manage the account as it was, but not as it is now.
  const LOW = userRow({
    role: 'OPERATOR',
    globalAccess: 'READONLY',
    platformCapabilities: ['AUDIT_READ'],
  });
  const OTHERS_LINKS = {
    where: {
      userId: 'target-1',
      consumedAt: null,
      // SQL `<>` skips a NULL issuer, so it is named.
      OR: [{ createdBy: null }, { createdBy: { not: SUPER_ACTOR.id } }],
    },
    data: { consumedAt: expect.any(Date) },
  };

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['a new capability', LOW, { platformCapabilities: ['AUDIT_READ', 'SETTINGS_MANAGE'] }],
    ['a capability swapped for another', LOW, { platformCapabilities: ['SETTINGS_MANAGE'] }],
    ['higher global access', LOW, { globalAccess: 'FULL' }],
    ['a role change away from CLIENT_USER', userRow({ role: 'CLIENT_USER' }), { role: 'CONTRACTOR' }],
    [
      'becoming an operator',
      userRow({ role: 'CONTRACTOR' }),
      { role: 'OPERATOR', globalAccess: 'NONE' },
    ],
    [
      'more access beside a lower one',
      LOW,
      { globalAccess: 'NONE', platformCapabilities: ['AUDIT_READ', 'TAG_MANAGE'] },
    ],
  ])('on %s, in the transaction, under the row lock, before the write', async (_l, row, input) => {
    const { svc, prisma } = build(row);
    await svc.update(SUPER_ACTOR, 'target-1', input as never, META);
    expect(prisma.userSetupToken.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.userSetupToken.updateMany).toHaveBeenCalledWith(OTHERS_LINKS);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    const order = [
      prisma.user.findUnique.mock.invocationCallOrder[0]!,
      prisma.userSetupToken.updateMany.mock.invocationCallOrder[0]!,
      prisma.user.update.mock.invocationCallOrder[0]!,
    ];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['the same values again', LOW, { role: 'OPERATOR', globalAccess: 'READONLY', platformCapabilities: ['AUDIT_READ'] }],
    ['lower global access', LOW, { globalAccess: 'NONE' }],
    ['fewer capabilities', LOW, { platformCapabilities: [] }],
    ['a lower role', LOW, { role: 'CONTRACTOR' }],
    ['a name', LOW, { name: 'N' }],
    ['a name, beside access left on another role', userRow({ role: 'CONTRACTOR', globalAccess: 'FULL' }), { name: 'N' }],
    ['a deactivation', LOW, { isActive: false }],
    [
      'a demotion from super admin, whatever the new account is given',
      userRow({}),
      { role: 'OPERATOR', globalAccess: 'FULL', platformCapabilities: ['AUDIT_READ'] },
    ],
  ])('not on %s', async (_label, row, input) => {
    const { svc, prisma } = build(row);
    await svc.update(SUPER_ACTOR, 'target-1', input as never, META);
    expect(prisma.userSetupToken.updateMany).not.toHaveBeenCalled();
  });
});

describe('re-issue and MFA reset judge the target under its row lock', () => {
  it('reissueInvite locks, reads, revokes and issues inside one transaction', async () => {
    const { svc, prisma, tokens } = build(userRow({ role: 'CLIENT_USER' }));
    await svc.reissueInvite(OPERATOR_ACTOR, 'target-1', META);

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    const lock = prisma.$queryRaw.mock.calls[0]![0] as { strings: string[] };
    expect(lock.strings.join('?')).toMatch(/FROM users WHERE id = \?::uuid FOR NO KEY UPDATE/);
    // The token is written through the transaction's client.
    expect(tokens.issue).toHaveBeenCalledWith('target-1', OPERATOR_ACTOR.id, prisma);
    const order = [
      prisma.$transaction.mock.invocationCallOrder[0]!,
      prisma.$queryRaw.mock.invocationCallOrder[0]!,
      prisma.user.findUnique.mock.invocationCallOrder[0]!,
      prisma.apiKey.updateMany.mock.invocationCallOrder[0]!,
      tokens.issue.mock.invocationCallOrder[0]!,
    ];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('reissueInvite revokes the user\'s sessions with their keys, before issuing the link', async () => {
    const { svc, prisma, tokens, audit } = build(userRow({ role: 'CLIENT_USER' }));
    prisma.session.updateMany.mockResolvedValue({ count: 3 });
    await svc.reissueInvite(OPERATOR_ACTOR, 'target-1', META);
    expect(prisma.session.updateMany).toHaveBeenCalledWith({
      where: { userId: 'target-1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(prisma.session.updateMany.mock.invocationCallOrder[0]!).toBeLessThan(
      tokens.issue.mock.invocationCallOrder[0]!,
    );
    expect(audit.logWithClient).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        action: 'user.invite.created',
        after: expect.objectContaining({ sessionsRevoked: 3 }),
      }),
    );
  });

  it('reissueInvite on someone else revokes every session of theirs (the actor session is not spared)', async () => {
    const { svc, prisma } = build(userRow({ role: 'CLIENT_USER' }));
    await svc.reissueInvite(OPERATOR_ACTOR, 'target-1', META);
    expect(prisma.session.updateMany).toHaveBeenCalledWith({
      where: { userId: 'target-1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
  });

  it('reissueInvite on yourself keeps the session you are using, like me.service does', async () => {
    const { svc, prisma, audit } = build(userRow({ id: 'actor-1', role: 'CLIENT_USER' }));
    prisma.session.updateMany.mockResolvedValue({ count: 2 });
    await svc.reissueInvite(OPERATOR_ACTOR, 'actor-1', META);
    expect(prisma.session.updateMany).toHaveBeenCalledWith({
      where: { userId: 'actor-1', revokedAt: null, id: { not: OPERATOR_ACTOR.sessionId } },
      data: { revokedAt: expect.any(Date) },
    });
    expect(audit.logWithClient).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        action: 'user.invite.created',
        after: expect.objectContaining({ sessionsRevoked: 2 }),
      }),
    );
  });

  it('reissueInvite 404s without issuing when the locked row is gone', async () => {
    const { svc, prisma, tokens } = build(userRow({ role: 'CLIENT_USER' }));
    prisma.$queryRaw.mockResolvedValue([]);
    await expect(svc.reissueInvite(OPERATOR_ACTOR, 'target-1', META)).rejects.toThrow('Not Found');
    expect(tokens.issue).not.toHaveBeenCalled();
  });

  it('reissueInvite still refuses a deactivated user, issuing nothing', async () => {
    const { svc, tokens } = build(userRow({ role: 'CLIENT_USER', isActive: false }));
    await expect(svc.reissueInvite(OPERATOR_ACTOR, 'target-1', META)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(tokens.issue).not.toHaveBeenCalled();
  });

  it('reissueInvite audits with the revoked counts inside the transaction, then dispatches', async () => {
    const built = build(userRow({ role: 'CLIENT_USER' }));
    built.prisma.apiKey.updateMany.mockResolvedValue({ count: 2 });
    await built.svc.reissueInvite(OPERATOR_ACTOR, 'target-1', META);
    expect(built.audit.log).not.toHaveBeenCalled();
    expect(built.audit.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'user.invite.created' }),
    );
    expect(built.audit.logWithClient.mock.invocationCallOrder[0]!).toBeGreaterThan(
      built.tokens.issue.mock.invocationCallOrder[0]!,
    );
    expect(built.audit.logWithClient).toHaveBeenCalledWith(
      built.prisma,
      expect.objectContaining({
        action: 'user.invite.created',
        entityId: 'target-1',
        after: expect.objectContaining({ apiKeysRevoked: 2, mcpConnectionsRevoked: 0 }),
      }),
    );
  });

  it('resetMfa locks the row, then reads it, inside the transaction', async () => {
    const { svc, prisma } = build(userRow({ role: 'CLIENT_USER' }));
    await svc.resetMfa(OPERATOR_ACTOR, 'target-1', META);
    const lock = prisma.$queryRaw.mock.calls[0]![0] as { strings: string[] };
    expect(lock.strings.join('?')).toMatch(/FROM users WHERE id = \?::uuid FOR NO KEY UPDATE/);
    const order = [
      prisma.$transaction.mock.invocationCallOrder[0]!,
      prisma.$queryRaw.mock.invocationCallOrder[0]!,
      prisma.user.findUnique.mock.invocationCallOrder[0]!,
      prisma.user.update.mock.invocationCallOrder[0]!,
    ];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('resetMfa 404s without writing when the locked row is gone', async () => {
    const { svc, prisma } = build(userRow({ role: 'CLIENT_USER' }));
    prisma.$queryRaw.mockResolvedValue([]);
    await expect(svc.resetMfa(OPERATOR_ACTOR, 'target-1', META)).rejects.toThrow('Not Found');
    expect(prisma.user.update).not.toHaveBeenCalled();
  });
});

describe('a CLIENT_USER never keeps a FULL membership', () => {
  // CLIENT_USER memberships are READONLY by product rule: MembershipsService
  // and UsersService.create both refuse FULL for a client user, because FULL
  // satisfies every write permission (asset.write, article.write, ...).
  const OPERATOR_ROW = userRow({ role: 'OPERATOR', globalAccess: 'FULL' });

  it('downgrades every FULL membership to READONLY when the role becomes CLIENT_USER', async () => {
    const { svc, prisma, audit } = build(OPERATOR_ROW);
    prisma.membership.updateMany.mockResolvedValue({ count: 2 });
    await svc.update(SUPER_ACTOR, 'target-1', { role: 'CLIENT_USER' }, META);

    expect(prisma.membership.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.membership.updateMany).toHaveBeenCalledWith({
      where: { userId: 'target-1', role: 'FULL' },
      data: { role: 'READONLY' },
    });
    // Inside the transaction, under the user-row lock, with the role write.
    const lockAt = prisma.$queryRaw.mock.invocationCallOrder.at(-1)!;
    expect(prisma.membership.updateMany.mock.invocationCallOrder[0]!).toBeGreaterThan(lockAt);
    expect(prisma.membership.updateMany.mock.invocationCallOrder[0]!).toBeGreaterThan(
      prisma.user.update.mock.invocationCallOrder[0]!,
    );
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'user.role.change',
        before: { role: 'OPERATOR' },
        after: { role: 'CLIENT_USER', membershipsDowngraded: 2 },
      }),
    );
  });

  it('leaves memberships alone for a role change to anything other than CLIENT_USER', async () => {
    const { svc, prisma } = build(userRow({ role: 'CLIENT_USER' }));
    await svc.update(SUPER_ACTOR, 'target-1', { role: 'CONTRACTOR' }, META);
    expect(prisma.membership.updateMany).not.toHaveBeenCalled();
  });

  it('does not touch memberships when the role is unchanged', async () => {
    const { svc, prisma } = build(userRow({ role: 'CLIENT_USER' }));
    await svc.update(SUPER_ACTOR, 'target-1', { role: 'CLIENT_USER', name: 'N' }, META);
    await svc.update(SUPER_ACTOR, 'target-1', { name: 'N2' }, META);
    expect(prisma.membership.updateMany).not.toHaveBeenCalled();
  });

  it('a role change out of CLIENT_USER with a membership needs membership.manage', async () => {
    const client = userRow({ role: 'CLIENT_USER' });
    const refused = build(client);
    refused.prisma.membership.findFirst.mockResolvedValue({ companyId: 'co-1' });
    await expect(
      refused.svc.update(OPERATOR_ACTOR, 'target-1', { role: 'CONTRACTOR' }, META),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(refused.prisma.user.update).not.toHaveBeenCalled();

    const manager = actorOf({ platformCapabilities: ['USER_MANAGE', 'MEMBERSHIP_MANAGE'] });
    const allowed = build(client);
    allowed.prisma.membership.findFirst.mockResolvedValue({ companyId: 'co-1' });
    await allowed.svc.update(manager, 'target-1', { role: 'CONTRACTOR' }, META);
    expect(allowed.prisma.user.update).toHaveBeenCalled();

    // No membership: nothing widens, so user management is enough.
    const bare = build(client);
    await bare.svc.update(OPERATOR_ACTOR, 'target-1', { role: 'CONTRACTOR' }, META);
    expect(bare.prisma.user.update).toHaveBeenCalled();
  });

  it('the downgrade busts the membership cache like any authority change', async () => {
    const built = build(OPERATOR_ROW);
    await built.svc.update(SUPER_ACTOR, 'target-1', { role: 'CLIENT_USER' }, META);
    expect(built.prisma.membership.updateMany).toHaveBeenCalled();
    expect(built.cache.invalidate).toHaveBeenCalledWith('target-1');
  });
});
