import { runWithTenantContext } from '@weavestream/shared/server';
import { AuditLogService } from './audit.service.js';

function makePrisma() {
  return {
    user: {
      findFirst: jest.fn().mockResolvedValue({ id: 'actor-1' }),
    },
    auditLog: {
      create: jest.fn().mockResolvedValue(undefined),
      createMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  };
}

describe('AuditLogService integration transaction boundary', () => {
  it('writes through the supplied transaction client', async () => {
    const prisma = makePrisma();
    const tx = {
      auditLog: {
        create: jest.fn().mockResolvedValue({ id: 'audit-1' }),
      },
    };
    const svc = new AuditLogService(prisma as never);

    await svc.logWithClient(tx as never, {
      actorId: 'actor-1',
      action: 'integration.asset.created',
      entityType: 'Asset',
      entityId: 'asset-1',
      companyId: 'company-1',
      after: { integrationId: 'integration-1', change: 'created' },
    });

    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('persists many transaction-scoped audit entries with one bounded write', async () => {
    const prisma = makePrisma();
    const tx = {
      auditLog: {
        create: jest.fn(),
        createMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
    };
    const svc = new AuditLogService(prisma as never);

    await svc.logManyWithClient(tx as never, [{
      actorId: 'actor-1', action: 'integration.target.created',
      entityType: 'IntegrationTarget', entityId: 'asset-1', companyId: 'company-1',
      after: { targetId: 'asset-1' },
    }, {
      actorId: 'actor-1', action: 'integration.target.updated',
      entityType: 'IntegrationTarget', entityId: 'asset-2', companyId: 'company-1',
      after: { targetId: 'asset-2' },
    }]);

    expect(tx.auditLog.createMany).toHaveBeenCalledTimes(1);
    expect(tx.auditLog.createMany).toHaveBeenCalledWith({ data: [
      expect.objectContaining({ action: 'integration.target.created', entityId: 'asset-1' }),
      expect.objectContaining({ action: 'integration.target.updated', entityId: 'asset-2' }),
    ] });
    expect(tx.auditLog.create).not.toHaveBeenCalled();
    expect(prisma.auditLog.createMany).not.toHaveBeenCalled();
  });

  it('requires a persisted active authorized integration audit actor', async () => {
    const prisma = makePrisma();
    prisma.user.findFirst.mockResolvedValue(null);
    const svc = new AuditLogService(prisma as never);

    await expect(
      svc.assertIntegrationActor('actor-1', 'company-1'),
    ).rejects.toThrow('Integration audit actor is not active or authorized.');
    expect(prisma.user.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'actor-1', isActive: true, deactivatedAt: null }),
      }),
    );
  });

  it('checks the integration audit actor through a supplied transaction client', async () => {
    // A sync page transaction already holds a pool connection; a read on
    // the root client would take a 2nd and can starve a small pool.
    const prisma = makePrisma();
    const tx = { user: { findFirst: jest.fn().mockResolvedValue({ id: 'actor-1' }) } };
    const svc = new AuditLogService(prisma as never);

    await svc.assertIntegrationActor('actor-1', 'company-1', tx as never);

    expect(tx.user.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'actor-1' }) }),
    );
    expect(prisma.user.findFirst).not.toHaveBeenCalled();

    tx.user.findFirst.mockResolvedValue(null);
    await expect(
      svc.assertIntegrationActor('actor-1', 'company-1', tx as never),
    ).rejects.toThrow('Integration audit actor is not active or authorized.');
  });

  it('only authorizes an operator through an active, unexpired FULL membership', async () => {
    const prisma = makePrisma();
    const svc = new AuditLogService(prisma as never);

    await svc.assertIntegrationActor('actor-1', 'company-1');

    expect(prisma.user.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: expect.arrayContaining([
            expect.objectContaining({
              role: 'OPERATOR',
              OR: expect.arrayContaining([
                {
                  memberships: {
                    some: {
                      companyId: 'company-1',
                      role: 'FULL',
                      revokedAt: null,
                      OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }],
                    },
                  },
                },
                {
                  globalAccess: 'FULL',
                  memberships: {
                    none: {
                      companyId: 'company-1',
                      revokedAt: null,
                      OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }],
                    },
                  },
                },
              ]),
            }),
          ]),
        }),
      }),
    );
  });
});

describe('AuditLogService.logChange (Phase 9a)', () => {
  it('writes a row containing only the changed fields', async () => {
    const prisma = makePrisma();
    const svc = new AuditLogService(prisma as never);

    await svc.logChange({
      actorId: 'a',
      action: 'company.update',
      entityType: 'Company',
      entityId: 'c1',
      companyId: 'c1',
      before: { name: 'Old', slug: 'old', notes: 'same' },
      after: { name: 'New', slug: 'old', notes: 'same' },
      fields: ['name', 'slug', 'notes'],
    });

    expect(prisma.auditLog.create).toHaveBeenCalledTimes(1);
    const args = prisma.auditLog.create.mock.calls[0]![0] as {
      data: { before: unknown; after: unknown };
    };
    expect(args.data.before).toEqual({ name: 'Old' });
    expect(args.data.after).toEqual({ name: 'New' });
  });

  it('is a no-op when nothing changed', async () => {
    const prisma = makePrisma();
    const svc = new AuditLogService(prisma as never);

    await svc.logChange({
      actorId: 'a',
      action: 'company.update',
      entityType: 'Company',
      entityId: 'c1',
      companyId: 'c1',
      before: { name: 'Same' },
      after: { name: 'Same' },
      fields: ['name'],
    });

    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('logChangeWithClient writes in the given transaction and leaves the hooks to the caller', async () => {
    const prisma = makePrisma();
    const tx = makePrisma();
    const svc = new AuditLogService(prisma as never);
    const hook = jest.fn();
    svc.registerHook(hook);
    const change = { actorId: 'a', action: 'x.update', entityType: 'X', entityId: 'x', before: { a: 1, b: 2 } };

    await expect(svc.logChangeWithClient(tx as never, { ...change, after: { a: 1, b: 2 } })).resolves.toBeNull();
    expect(tx.auditLog.create).not.toHaveBeenCalled();

    await svc.logChangeWithClient(tx as never, { ...change, after: { a: 1, b: 3 } });
    expect(tx.auditLog.create.mock.calls[0]![0]).toMatchObject({ data: { before: { b: 2 }, after: { b: 3 } } });
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
    expect(hook).not.toHaveBeenCalled();
  });

  it('treats Date vs ISO string as equal', async () => {
    const prisma = makePrisma();
    const svc = new AuditLogService(prisma as never);

    const d = new Date('2024-01-01T00:00:00.000Z');
    await svc.logChange({
      actorId: 'a',
      action: 'entity.update',
      entityType: 'X',
      entityId: 'x',
      before: { t: d },
      after: { t: d.toISOString() },
      fields: ['t'],
    });

    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('treats undefined and null as equivalent "missing"', async () => {
    const prisma = makePrisma();
    const svc = new AuditLogService(prisma as never);

    await svc.logChange({
      actorId: 'a',
      action: 'entity.update',
      entityType: 'X',
      entityId: 'x',
      before: { foo: null },
      after: { foo: undefined },
      fields: ['foo'],
    });

    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  it('falls back to the union of keys when `fields` is omitted', async () => {
    const prisma = makePrisma();
    const svc = new AuditLogService(prisma as never);

    await svc.logChange({
      actorId: 'a',
      action: 'entity.update',
      entityType: 'X',
      entityId: 'x',
      before: { a: 1, b: 2 },
      after: { a: 1, c: 3 },
    });

    const args = prisma.auditLog.create.mock.calls[0]![0] as {
      data: { before: Record<string, unknown>; after: Record<string, unknown> };
    };
    expect(Object.keys(args.data.before).sort()).toEqual(['b', 'c']);
    expect(args.data.before).toEqual({ b: 2, c: null });
    expect(args.data.after).toEqual({ b: null, c: 3 });
  });

  it('deep-compares nested objects by JSON shape', async () => {
    const prisma = makePrisma();
    const svc = new AuditLogService(prisma as never);

    await svc.logChange({
      actorId: 'a',
      action: 'entity.update',
      entityType: 'X',
      entityId: 'x',
      before: { meta: { foo: 1, bar: 2 } },
      after: { meta: { foo: 1, bar: 2 } },
      fields: ['meta'],
    });

    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });
});

describe('AuditLogService API-key attribution', () => {
  const tenant = (apiKeyId?: string) => ({
    userId: 'u-1',
    role: 'SUPER_ADMIN' as const,
    email: 'u@example.com',
    allowedCompanyIds: [],
    isSuperAdmin: true,
    globalAccess: null,
    requestId: 'r-1',
    apiKeyId,
    ip: '198.51.100.7',
    userAgent: 'jest',
  });

  it('stamps the request\'s API key on rows written while serving it', async () => {
    const prisma = makePrisma();
    prisma.auditLog.create.mockResolvedValue({ id: 'a-1', createdAt: new Date() });
    const svc = new AuditLogService(prisma as never);
    await runWithTenantContext(tenant('k-1') as never, () =>
      svc.log({ actorId: 'u-1', action: 'password.revealed', entityType: 'Password', entityId: 'p-1' }),
    );
    expect(prisma.auditLog.create.mock.calls[0][0].data.apiKeyId).toBe('k-1');
  });

  it('leaves it null for an interactive session', async () => {
    const prisma = makePrisma();
    prisma.auditLog.create.mockResolvedValue({ id: 'a-1', createdAt: new Date() });
    const svc = new AuditLogService(prisma as never);
    await runWithTenantContext(tenant() as never, () =>
      svc.log({ actorId: 'u-1', action: 'password.revealed', entityType: 'Password', entityId: 'p-1' }),
    );
    expect(prisma.auditLog.create.mock.calls[0][0].data.apiKeyId).toBeNull();
  });
});
