import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { assertTenantScope } from '../prisma/tenant-scoped-models.js';
import { IntegrationCompanyMappingService } from './company-mapping.service.js';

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

  function setup(opts: { memberOf?: string[]; companyManage?: boolean } = {}) {
    const prisma = {
      membership: { findMany: jest.fn().mockResolvedValue((opts.memberOf ?? []).map((companyId) => ({ companyId }))) },
      integration: { findUnique: jest.fn().mockResolvedValue({ id: 'integration' }) },
      company: { findUnique: jest.fn().mockResolvedValue({ id: 'company-a', archivedAt: null }) },
      integrationCompanyMapping: {
        findMany: jest.fn(async ({ where }: any) => [existing].filter((m) => !where.companyId || where.companyId.in.includes(m.companyId))),
        findFirst: jest.fn(async ({ where }: any) => (!where.companyId || where.companyId.in.includes(existing.companyId) ? existing : null)),
        create: jest.fn().mockResolvedValue(existing),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const audit = { log: jest.fn(), logChange: jest.fn() };
    const permissions = { can: jest.fn(async () => ({ allowed: opts.companyManage ?? true })) };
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

    it.each([['FULL'], ['READONLY']])('lets an operator with %s access to every company map one', async (globalAccess) => {
      const { service, prisma } = setup();
      await service.create({ id: 'op', role: 'OPERATOR', globalAccess } as never, 'integration', { companyId: 'company-a', externalOrgId: 'org-9', enabled: true, filter: {} }, meta);
      expect(prisma.integrationCompanyMapping.create).toHaveBeenCalledTimes(1);
    });

    it('still lets a limited actor change and delete the mapping of their own company', async () => {
      const { service, prisma } = setup({ memberOf: ['company-a'] });
      await service.update(limited, 'integration', 'mapping', { enabled: false }, meta);
      expect(prisma.integrationCompanyMapping.updateMany).toHaveBeenCalledTimes(1);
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
      expect(permissions.can).not.toHaveBeenCalled();
      expect(prisma.integrationCompanyMapping.updateMany).toHaveBeenCalledTimes(1);
    });

    it('turns it on for a holder of company.manage', async () => {
      const { service, prisma } = setup({ memberOf: ['company-a'] });
      await service.update(limited, 'integration', 'mapping', { profileFillEnabled: true }, meta);
      expect(prisma.integrationCompanyMapping.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ profileFillEnabled: true }) }));
    });
  });
});
