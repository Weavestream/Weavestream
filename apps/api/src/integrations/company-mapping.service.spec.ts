import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { assertTenantScope } from '../prisma/tenant-scoped-models.js';
import { IntegrationCompanyMappingService, MappingNotExclusiveError } from './company-mapping.service.js';

describe('IntegrationCompanyMappingService', () => {
  const actor = { id: 'actor', role: 'SUPER_ADMIN', globalAccess: null } as never;
  const limited = { id: 'op', role: 'OPERATOR', globalAccess: 'NONE' } as never;
  const meta = { ip: '127.0.0.1', userAgent: 'jest' };
  const existing = {
    id: 'mapping', integrationId: 'integration', companyId: 'company-a',
    externalOrgId: 'org-1', externalOrgName: 'Acme', enabled: true, filter: {}, profileFillEnabled: false,
    createdAt: new Date('2026-07-14T00:00:00.000Z'), updatedAt: new Date('2026-07-14T00:00:00.000Z'),
    company: { name: 'Company A' },
  };

  function setup(opts: { memberOf?: string[]; companyManage?: boolean; companyWrite?: boolean; companyTaken?: boolean; readonlyMemberships?: number } = {}) {
    const prisma = {
      membership: {
        findMany: jest.fn().mockResolvedValue((opts.memberOf ?? []).map((companyId) => ({ companyId }))),
        count: jest.fn().mockResolvedValue(opts.readonlyMemberships ?? 0),
      },
      integration: { findUnique: jest.fn().mockResolvedValue({ id: 'integration' }) },
      company: { findUnique: jest.fn().mockResolvedValue({ id: 'company-a', archivedAt: null }) },
      integrationCompanyMapping: {
        findMany: jest.fn(async ({ where }: any) => [existing].filter((m) => !where.companyId || where.companyId.in.includes(m.companyId))),
        findFirst: jest.fn(async ({ where }: any) => (!where.companyId || where.companyId.in.includes(existing.companyId) ? existing : null)),
        create: jest.fn().mockResolvedValue(existing),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        count: jest.fn().mockResolvedValue(opts.companyTaken ? 1 : 0),
      },
      $executeRaw: jest.fn().mockResolvedValue(1),
      $transaction: async (cb: (tx: unknown) => unknown) => cb(prisma),
    };
    const audit = { log: jest.fn(), logChange: jest.fn(), logWithClient: jest.fn() };
    const permissions = { can: jest.fn(async (_actor: unknown, action: string) => ({ allowed: action === 'company.manage' ? (opts.companyManage ?? true) : (opts.companyWrite ?? true) })) };
    return {
      permissions,
      service: new IntegrationCompanyMappingService(prisma as never, audit as never, permissions as never),
      prisma,
      audit,
    };
  }

  it('lists persisted mappings only and does not infer companies from source names', async () => {
    const { service, prisma } = setup();
    await expect(service.list(actor, 'integration')).resolves.toHaveLength(1);
    expect(prisma.integrationCompanyMapping.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { integrationId: 'integration' } }),
    );
    expect(prisma.company.findUnique).not.toHaveBeenCalled();
  });

  it('rejects a duplicate external organization as a conflict', async () => {
    const { service, prisma } = setup();
    prisma.integrationCompanyMapping.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('duplicate', { code: 'P2002', clientVersion: '5.22.0' }),
    );

    await expect(service.create(actor, 'integration', {
      companyId: 'company-a', externalOrgId: 'org-1', enabled: true, filter: {},
    }, meta)).rejects.toBeInstanceOf(ConflictException);
  });

  describe('UniFi: a console and its sites are never mapped together', () => {
    const HOST = 'HOST-1:99';
    const unifi = (mappings: Array<{ externalOrgId: string; externalOrgName: string | null }>) => {
      const ctx = setup();
      ctx.prisma.integration.findUnique.mockResolvedValue({ id: 'integration', driver: 'unifi' });
      ctx.prisma.integrationCompanyMapping.findMany.mockResolvedValue(mappings as never);
      return ctx;
    };
    const input = (externalOrgId: string) => ({ companyId: 'company-a', externalOrgId, enabled: true, filter: {} });

    it('refuses a site of a console already mapped as a whole, and names that mapping', async () => {
      const { service, prisma } = unifi([{ externalOrgId: HOST, externalOrgName: 'Head Office UDM' }]);
      const err = await service.create(actor, 'integration', input(`${HOST}|s1`), meta).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as Error).message).toContain('Head Office UDM');
      expect(prisma.integrationCompanyMapping.create).not.toHaveBeenCalled();
    });

    it('refuses a whole console when one of its sites is already mapped', async () => {
      const { service, prisma } = unifi([{ externalOrgId: `${HOST}|s1`, externalOrgName: 'Customer One' }]);
      const err = await service.create(actor, 'integration', input(HOST), meta).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as Error).message).toContain('Customer One');
      expect(prisma.integrationCompanyMapping.create).not.toHaveBeenCalled();
    });

    it('takes an integration-wide lock before it looks, so two creates cannot both pass', async () => {
      const { service, prisma } = unifi([]);
      await service.create(actor, 'integration', input(`${HOST}|s1`), meta);
      const locks = prisma.$executeRaw.mock.calls.map((c) => JSON.stringify(c));
      expect(locks.some((l) => l.includes('integration-mapping-overlap:integration'))).toBe(true);
      expect(prisma.integrationCompanyMapping.create).toHaveBeenCalledTimes(1);
    });

    it('lets another site of the same console through', async () => {
      const { service, prisma } = unifi([{ externalOrgId: `${HOST}|s1`, externalOrgName: 'Customer One' }]);
      await service.create(actor, 'integration', input(`${HOST}|s2`), meta);
      expect(prisma.integrationCompanyMapping.create).toHaveBeenCalledTimes(1);
    });

    it('asks nothing of other drivers', async () => {
      const { service, prisma } = setup();
      await service.create(actor, 'integration', input(`${HOST}|s1`), meta);
      expect(prisma.integrationCompanyMapping.findMany).not.toHaveBeenCalled();
    });
  });

  it('rejects missing and archived companies before writing', async () => {
    const { service, prisma } = setup();
    prisma.company.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'archived', archivedAt: new Date() });

    await expect(service.create(actor, 'integration', {
      companyId: 'missing', externalOrgId: 'org-2', enabled: true, filter: {},
    }, meta)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.create(actor, 'integration', {
      companyId: 'archived', externalOrgId: 'org-3', enabled: true, filter: {},
    }, meta)).rejects.toThrow(/archived/i);
    expect(prisma.integrationCompanyMapping.create).not.toHaveBeenCalled();
  });

  it('rejects attempts to reassign a source organization to another company before a write', async () => {
    const { service, prisma, audit } = setup();

    await expect(service.update(actor, 'integration', 'mapping', {
      companyId: 'company-b',
    }, meta)).rejects.toBeInstanceOf(BadRequestException);

    expect(prisma.integrationCompanyMapping.updateMany).not.toHaveBeenCalled();
    expect(audit.logChange).not.toHaveBeenCalled();
  });

  it('keeps every update and lookup scoped to the mapping integration and company axis', async () => {
    const { service, prisma } = setup();

    await service.update(actor, 'integration', 'mapping', { enabled: false }, meta);

    expect(prisma.integrationCompanyMapping.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'mapping', integrationId: 'integration' } }),
    );
    expect(prisma.integrationCompanyMapping.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'mapping', companyId: 'company-a' } }),
    );
  });

  describe('company scope', () => {
    it('refuses every new mapping to an actor limited to some companies, their own company included', async () => {
      for (const memberOf of [['company-a'], ['company-b'], []]) {
        const { service, prisma } = setup({ memberOf });
        for (const role of ['OPERATOR', 'CONTRACTOR'] as const) {
          await expect(service.create({ id: 'op', role, globalAccess: role === 'OPERATOR' ? 'NONE' : null } as never, 'integration', { companyId: 'company-a', externalOrgId: 'org-9', enabled: true, filter: {} }, meta)).rejects.toBeInstanceOf(ForbiddenException);
        }
        expect(prisma.integrationCompanyMapping.create).not.toHaveBeenCalled();
      }
    });

    it('lets an operator with full access to every company map one', async () => {
      const { service, prisma } = setup();
      await service.create({ id: 'op', role: 'OPERATOR', globalAccess: 'FULL' } as never, 'integration', { companyId: 'company-a', externalOrgId: 'org-9', enabled: true, filter: {} }, meta);
      expect(prisma.integrationCompanyMapping.create).toHaveBeenCalledTimes(1);
    });

    it('refuses an operator who may only read every company (the tenant guard would refuse the insert)', async () => {
      const { service, prisma } = setup();
      await expect(service.create({ id: 'op', role: 'OPERATOR', globalAccess: 'READONLY' } as never, 'integration', { companyId: 'company-a', externalOrgId: 'org-9', enabled: true, filter: {} }, meta)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.integrationCompanyMapping.create).not.toHaveBeenCalled();
    });

    it('refuses an operator with full access whose membership limits one company to reading', async () => {
      const { service, prisma } = setup({ readonlyMemberships: 1 });
      await expect(service.create({ id: 'op', role: 'OPERATOR', globalAccess: 'FULL' } as never, 'integration', { companyId: 'company-a', externalOrgId: 'org-9', enabled: true, filter: {} }, meta)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.membership.count).toHaveBeenCalledWith({ where: expect.objectContaining({ userId: 'op', role: { not: 'FULL' }, revokedAt: null }) });
      expect(prisma.integrationCompanyMapping.create).not.toHaveBeenCalled();
    });

    it('locks the company for the integration, and refuses an exclusive mapping once the company holds one', async () => {
      const { service, prisma } = setup({ companyTaken: true });
      const input = { companyId: 'company-a', externalOrgId: 'org-9', enabled: true, filter: {} };
      await expect(service.create(actor, 'integration', input, meta, { exclusive: true })).rejects.toBeInstanceOf(MappingNotExclusiveError);
      expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
      expect(prisma.integrationCompanyMapping.create).not.toHaveBeenCalled();
      // A mapping the operator picked on purpose may share the company.
      await service.create(actor, 'integration', input, meta);
      expect(prisma.integrationCompanyMapping.create).toHaveBeenCalledTimes(1);
    });

    it('still lets a limited actor change and delete the mapping of their own company', async () => {
      const { service, prisma } = setup({ memberOf: ['company-a'] });
      await service.update(limited, 'integration', 'mapping', { enabled: false }, meta);
      expect(prisma.integrationCompanyMapping.updateMany).toHaveBeenCalledTimes(1);
    });

    it('refuses to change or delete the mapping of a company the actor may only read', async () => {
      const { service, prisma, permissions } = setup({ memberOf: ['company-a'], companyWrite: false });
      await expect(service.update(limited, 'integration', 'mapping', { enabled: false }, meta)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(service.delete(limited, 'integration', 'mapping', meta)).rejects.toBeInstanceOf(ForbiddenException);
      expect(permissions.can).toHaveBeenCalledWith(limited, 'asset.write', { companyId: 'company-a' });
      expect(prisma.integrationCompanyMapping.updateMany).not.toHaveBeenCalled();
    });

    it('hides, and refuses to change or delete, a mapping of a company outside the scope', async () => {
      const { service, prisma } = setup({ memberOf: ['company-b'] });
      await expect(service.update(limited, 'integration', 'mapping', { enabled: false }, meta)).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.get(limited, 'integration', 'mapping')).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.delete(limited, 'integration', 'mapping', meta)).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.list(limited, 'integration')).resolves.toEqual([]);
      expect(prisma.integrationCompanyMapping.updateMany).not.toHaveBeenCalled();
    });

    it('list and get carry the company scope a limited operator needs, so the tenant guard does not throw', async () => {
      const { service, prisma } = setup({ memberOf: ['company-a'] });
      await expect(service.list(limited, 'integration')).resolves.toHaveLength(1);
      await service.get(limited, 'integration', 'mapping');
      const ctx = { userId: 'op', allowedCompanyIds: ['company-a'], isSuperAdmin: false, globalAccess: 'NONE' } as never;
      for (const [action, fn] of [['findMany', prisma.integrationCompanyMapping.findMany], ['findFirst', prisma.integrationCompanyMapping.findFirst]] as const) {
        const args = (fn as jest.Mock).mock.calls[0]![0];
        expect(() => assertTenantScope({ model: 'IntegrationCompanyMapping', action, args }, ctx)).not.toThrow();
      }
    });

    it('lists nothing for an operator with no company at all', async () => {
      await expect(setup().service.list(limited, 'integration')).resolves.toEqual([]);
    });
  });

  it('deletes a mapping whose bindings include relations (no asset), releasing only the assets', async () => {
    const { service, prisma, audit } = setup();
    const tx = {
      integrationSyncRecord: {
        deleteMany: jest.fn().mockResolvedValue({ count: 2 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      asset: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      integrationCompanyMapping: { deleteMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    Object.assign(prisma, {
      integrationSyncRecord: { findMany: jest.fn().mockResolvedValue([{ assetId: 'asset-1', companyId: 'company-a' }, { assetId: null, companyId: 'company-a' }]) },
      $transaction: async (cb: (t: unknown) => unknown) => cb(tx),
    });
    await service.delete(actor, 'integration', 'mapping', meta);
    expect(tx.integrationSyncRecord.deleteMany).toHaveBeenCalled();
    expect(tx.asset.updateMany.mock.calls[0]![0].where.id).toEqual({ in: ['asset-1'] });
    expect(tx.integrationCompanyMapping.deleteMany).toHaveBeenCalled();
    const released = audit.log.mock.calls.filter(([e]: any) => e.action === 'integration.asset.released');
    expect(released.map(([e]: any) => e.entityId)).toEqual(['asset-1']);
  });

  describe('profile fill', () => {
    it('needs company.manage on that company to turn it on', async () => {
      const { service, prisma, permissions } = setup({ memberOf: ['company-a'], companyManage: false });
      await expect(service.update(limited, 'integration', 'mapping', { profileFillEnabled: true }, meta)).rejects.toBeInstanceOf(ForbiddenException);
      expect(permissions.can).toHaveBeenCalledWith(limited, 'company.manage', { companyId: 'company-a' });
      expect(prisma.integrationCompanyMapping.updateMany).not.toHaveBeenCalled();
    });

    it('does not ask for it when the setting does not change', async () => {
      const { service, prisma, permissions } = setup({ memberOf: ['company-a'], companyManage: false });
      await service.update(limited, 'integration', 'mapping', { enabled: false, profileFillEnabled: false }, meta);
      expect(permissions.can).not.toHaveBeenCalledWith(expect.anything(), 'company.manage', expect.anything());
      expect(prisma.integrationCompanyMapping.updateMany).toHaveBeenCalledTimes(1);
      // An unchanged value is not written, so it cannot undo an opt-out saved meanwhile.
      expect(prisma.integrationCompanyMapping.updateMany.mock.calls[0]![0].data.profileFillEnabled).toBeUndefined();
    });

    it('turns it on for a holder of company.manage', async () => {
      const { service, prisma } = setup({ memberOf: ['company-a'] });
      await service.update(limited, 'integration', 'mapping', { profileFillEnabled: true }, meta);
      expect(prisma.integrationCompanyMapping.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ profileFillEnabled: true }) }));
    });
  });
});
