import { ForbiddenException } from '@nestjs/common';
import { SecurityService } from './security.service.js';
import type { AuthedUser } from '../common/current-user.decorator.js';
import { FULL_PASSWORD_ACCESS } from '../passwords/password-access-policy.js';

const META = { ip: '127.0.0.1', userAgent: 'jest' };

function actorOf(role: AuthedUser['role']): AuthedUser {
  return {
    id: 'actor-1',
    email: 'actor@example.com',
    role,
    globalAccess: role === 'OPERATOR' ? 'READONLY' : null,
    platformCapabilities: role === 'OPERATOR' ? ['USER_MANAGE'] : [],
    sessionId: 's-actor',
    mfaEnforcementCompletedAt: new Date(),
    mfaPending: false,
    passwordAccess: FULL_PASSWORD_ACCESS,
  };
}

type Owner = {
  role: AuthedUser['role'];
  globalAccess: AuthedUser['globalAccess'];
  platformCapabilities: AuthedUser['platformCapabilities'];
};

const SUPER: Owner = { role: 'SUPER_ADMIN', globalAccess: null, platformCapabilities: [] };
const CLIENT: Owner = { role: 'CLIENT_USER', globalAccess: null, platformCapabilities: [] };
// Same role as the operator actor, each with one thing the actor lacks.
const MORE_ACCESS: Owner = { role: 'OPERATOR', globalAccess: 'FULL', platformCapabilities: [] };
const MORE_CAPABILITY: Owner = {
  role: 'OPERATOR',
  globalAccess: 'NONE',
  platformCapabilities: ['SETTINGS_MANAGE'],
};
// Exactly what the operator actor holds.
const EQUAL: Owner = {
  role: 'OPERATOR',
  globalAccess: 'READONLY',
  platformCapabilities: ['USER_MANAGE'],
};

function build(owner: Owner) {
  const prisma: {
    session: { findUnique: jest.Mock; update: jest.Mock };
    apiKey: { findFirst: jest.Mock; updateMany: jest.Mock };
    user: { findUnique: jest.Mock };
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  } = {
    session: {
      findUnique: jest.fn().mockResolvedValue({
        id: 's-1',
        userId: 'u-9',
        revokedAt: null,
      }),
      update: jest.fn().mockResolvedValue(undefined),
    },
    apiKey: {
      findFirst: jest.fn().mockResolvedValue({ id: 'k-1', userId: 'u-9', name: 'key' }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    user: { findUnique: jest.fn().mockResolvedValue(owner) },
    $queryRaw: jest.fn().mockResolvedValue([]),
    $transaction: jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
  };
  const audit = { log: jest.fn(), logWithClient: jest.fn().mockResolvedValue(undefined) };
  const stepUp = { clear: jest.fn().mockResolvedValue(undefined) };
  const service = new SecurityService(
    prisma as never,
    {} as never,
    {} as never,
    audit as never,
    stepUp as never,
  );
  return { service, prisma, audit };
}

describe('security center revokes judge the owner', () => {
  it('refuses a non-SUPER_ADMIN revoking a SUPER_ADMIN session', async () => {
    const { service, prisma, audit } = build(SUPER);
    await expect(service.revokeSession(actorOf('OPERATOR'), 's-1', META)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.session.update).not.toHaveBeenCalled();
    expect(audit.logWithClient).not.toHaveBeenCalled();
  });

  it('refuses a non-SUPER_ADMIN revoking a SUPER_ADMIN API key', async () => {
    const { service, prisma } = build(SUPER);
    await expect(service.revokeApiKey(actorOf('OPERATOR'), 'k-1', META)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.apiKey.updateMany).not.toHaveBeenCalled();
  });

  it('lets a non-SUPER_ADMIN revoke an ordinary user session and key', async () => {
    const { service } = build(CLIENT);
    await expect(service.revokeSession(actorOf('OPERATOR'), 's-1', META)).resolves.toEqual({ revoked: 1 });
    await expect(service.revokeApiKey(actorOf('OPERATOR'), 'k-1', META)).resolves.toEqual({ revoked: 1 });
  });

  it('lets a SUPER_ADMIN revoke a SUPER_ADMIN session and key', async () => {
    const { service } = build(SUPER);
    await expect(service.revokeSession(actorOf('SUPER_ADMIN'), 's-1', META)).resolves.toEqual({ revoked: 1 });
    await expect(service.revokeApiKey(actorOf('SUPER_ADMIN'), 'k-1', META)).resolves.toEqual({ revoked: 1 });
  });

  it.each<[string, Owner]>([
    ['higher global access', MORE_ACCESS],
    ['a capability the actor lacks', MORE_CAPABILITY],
  ])('refuses an operator owner with %s', async (_label, owner) => {
    const { service, prisma, audit } = build(owner);
    await expect(service.revokeSession(actorOf('OPERATOR'), 's-1', META)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(service.revokeApiKey(actorOf('OPERATOR'), 'k-1', META)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.session.update).not.toHaveBeenCalled();
    expect(prisma.apiKey.updateMany).not.toHaveBeenCalled();
    expect(audit.logWithClient).not.toHaveBeenCalled();
  });

  it('lets an operator act on an owner with equal authority', async () => {
    const { service } = build(EQUAL);
    await expect(service.revokeSession(actorOf('OPERATOR'), 's-1', META)).resolves.toEqual({ revoked: 1 });
    await expect(service.revokeApiKey(actorOf('OPERATOR'), 'k-1', META)).resolves.toEqual({ revoked: 1 });
  });

  it('judges the owner after locking their row, before the write', async () => {
    const { service, prisma } = build(CLIENT);
    await service.revokeSession(actorOf('OPERATOR'), 's-1', META);
    const lock = prisma.$queryRaw.mock.calls[0]![0] as { strings: string[]; values: unknown[] };
    expect(lock.strings.join('?')).toMatch(/FROM users WHERE id = \?::uuid FOR SHARE/);
    expect(lock.values).toEqual(['u-9']);
    const order = [
      prisma.$queryRaw.mock.invocationCallOrder[0]!,
      prisma.user.findUnique.mock.invocationCallOrder[0]!,
      prisma.session.update.mock.invocationCallOrder[0]!,
    ];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});
