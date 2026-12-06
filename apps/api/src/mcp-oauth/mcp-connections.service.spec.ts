import { ForbiddenException } from '@nestjs/common';
import { McpConnectionsService } from './mcp-connections.service.js';
import type { AuthedUser } from '../common/current-user.decorator.js';
import { FULL_PASSWORD_ACCESS } from '../passwords/password-access-policy.js';

const META = { ip: '127.0.0.1', userAgent: 'jest' };
const CONN_ID = '33333333-3333-4333-8333-333333333333';

function actorOf(role: AuthedUser['role']): AuthedUser {
  return {
    id: 'actor-1',
    email: 'actor@example.com',
    role,
    globalAccess: role === 'OPERATOR' ? 'READONLY' : null,
    platformCapabilities: role === 'OPERATOR' ? ['USER_MANAGE'] : [],
    sessionId: 's-1',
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
    mcpConnection: { findFirst: jest.Mock; updateMany: jest.Mock };
    oAuthArtifact: { deleteMany: jest.Mock };
    user: { findUnique: jest.Mock };
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  } = {
    mcpConnection: {
      findFirst: jest.fn().mockResolvedValue({
        id: CONN_ID,
        userId: 'u-9',
        grantId: 'g-1',
        clientId: 'https://client.example.com/meta.json',
      }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    oAuthArtifact: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
    user: { findUnique: jest.fn().mockResolvedValue(owner) },
    $queryRaw: jest.fn().mockResolvedValue([]),
    $transaction: jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
  };
  const audit = { logWithClient: jest.fn().mockResolvedValue(undefined) };
  const service = new McpConnectionsService(prisma as never, audit as never);
  return { service, prisma, audit };
}

describe('McpConnectionsService.revokeAny judges the owner', () => {
  it('refuses a non-SUPER_ADMIN and revokes nothing', async () => {
    const { service, prisma, audit } = build(SUPER);
    await expect(service.revokeAny(actorOf('OPERATOR'), CONN_ID, META)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.mcpConnection.updateMany).not.toHaveBeenCalled();
    expect(prisma.oAuthArtifact.deleteMany).not.toHaveBeenCalled();
    expect(audit.logWithClient).not.toHaveBeenCalled();
  });

  it('lets a non-SUPER_ADMIN revoke an ordinary user connection', async () => {
    const { service } = build(CLIENT);
    await expect(service.revokeAny(actorOf('OPERATOR'), CONN_ID, META)).resolves.toEqual({ revoked: 1 });
  });

  it('lets a SUPER_ADMIN revoke a SUPER_ADMIN connection', async () => {
    const { service } = build(SUPER);
    await expect(service.revokeAny(actorOf('SUPER_ADMIN'), CONN_ID, META)).resolves.toEqual({ revoked: 1 });
  });

  it.each<[string, Owner]>([
    ['higher global access', MORE_ACCESS],
    ['a capability the actor lacks', MORE_CAPABILITY],
  ])('refuses an operator owner with %s', async (_label, owner) => {
    const { service, prisma } = build(owner);
    await expect(service.revokeAny(actorOf('OPERATOR'), CONN_ID, META)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(prisma.mcpConnection.updateMany).not.toHaveBeenCalled();
    expect(prisma.oAuthArtifact.deleteMany).not.toHaveBeenCalled();
  });

  it('lets an operator act on an owner with equal authority', async () => {
    const { service } = build(EQUAL);
    await expect(service.revokeAny(actorOf('OPERATOR'), CONN_ID, META)).resolves.toEqual({ revoked: 1 });
  });

  it('judges the owner after locking their row, before the write', async () => {
    const { service, prisma } = build(CLIENT);
    await service.revokeAny(actorOf('OPERATOR'), CONN_ID, META);
    const order = [
      prisma.$queryRaw.mock.invocationCallOrder[0]!,
      prisma.user.findUnique.mock.invocationCallOrder[0]!,
      prisma.mcpConnection.updateMany.mock.invocationCallOrder[0]!,
    ];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

describe('McpConnectionsService.revokeOwn is unchanged', () => {
  it('does not apply the target rule to a user revoking their own connection', async () => {
    const { service, prisma } = build(SUPER);
    // A non-SUPER_ADMIN actor can only reach revokeOwn for their own row; the
    // fixture's owner is irrelevant there and must not be consulted.
    await expect(service.revokeOwn(actorOf('OPERATOR'), CONN_ID, META)).resolves.toBeUndefined();
    expect(prisma.mcpConnection.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: CONN_ID, userId: 'actor-1' }) }),
    );
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    expect(prisma.mcpConnection.updateMany).toHaveBeenCalled();
  });
});
