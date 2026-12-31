import type { DriverDescriptor } from '@weavestream/shared';
import { mutuallyExclusiveResourceKeys } from '@weavestream/shared';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { IntegrationsService, validateResourceRegistry } from './integrations.service.js';
import { UniFiSiteManagerDriver } from './drivers/unifi/unifi.driver.js';

const INTEGRATION = '00000000-0000-4000-8000-000000000002';
const ACTOR = '00000000-0000-4000-8000-000000000001';
const meta = { ip: '127.0.0.1', userAgent: 'jest' };

const baseDescriptor = {
  key: 'test',
  label: 'Test',
  description: null,
  iconKey: null,
  configFields: [],
  secretFields: [],
  capabilities: { kind: 'pull', listSourceOrgs: true, dryRun: true, ticketing: false },
} as const;

type Resource = {
  key: string;
  label: string;
  targetKind: 'asset';
  targetConfig: Record<string, never>;
  dependsOnResourceKeys: string[];
  mutuallyExclusiveWith?: string[];
};

function res(key: string, label: string, mutuallyExclusiveWith?: string[]): Resource {
  return {
    key,
    label,
    targetKind: 'asset',
    targetConfig: {},
    dependsOnResourceKeys: [],
    ...(mutuallyExclusiveWith ? { mutuallyExclusiveWith } : {}),
  };
}

// Mirrors the UniFi shape: Devices and its per-kind split exclude each other.
const UNIFI_LIKE: Resource[] = [
  res('devices', 'Devices', ['switches']),
  res('switches', 'Switches', ['devices']),
  res('clients', 'Clients'),
];

type Row = {
  id: string;
  integrationId: string;
  resourceKey: string;
  enabled: boolean;
  targetKind: 'asset';
  targetConfig: Record<string, never>;
  dependsOnResourceKeys: string[];
  assetLayoutId: null;
  assetLayout: null;
  matchKeyFieldIds: string[];
  _count: { fieldMappings: number };
  createdAt: Date;
  updatedAt: Date;
};

function row(resourceKey: string, enabled: boolean): Row {
  return {
    id: `row-${resourceKey}`,
    integrationId: INTEGRATION,
    resourceKey,
    enabled,
    targetKind: 'asset',
    targetConfig: {},
    dependsOnResourceKeys: [],
    assetLayoutId: null,
    assetLayout: null,
    matchKeyFieldIds: [],
    _count: { fieldMappings: 0 },
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

/** An in-memory integration_resource table behind the mocked Prisma client. */
function harness(resources: Resource[], rows: Row[], recommendedDestinations?: Record<string, unknown>) {
  const store = [...rows];
  const prisma = {
    integration: {
      findUnique: jest.fn().mockResolvedValue({ id: INTEGRATION, driver: 'test' }),
    },
    integrationResource: {
      findUnique: jest.fn(async ({ where }: { where: { integrationId_resourceKey: { resourceKey: string } } }) =>
        store.find((r) => r.resourceKey === where.integrationId_resourceKey.resourceKey) ?? null),
      findFirst: jest.fn(async ({ where }: { where: { enabled: boolean; resourceKey: { in: string[] } } }) =>
        store.find((r) => r.enabled === where.enabled && where.resourceKey.in.includes(r.resourceKey)) ?? null),
      create: jest.fn(async ({ data }: { data: { resourceKey: string; enabled: boolean } }) => {
        const created = row(data.resourceKey, data.enabled);
        store.push(created);
        return created;
      }),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: { enabled?: boolean } }) => {
        const target = store.find((r) => r.id === where.id)!;
        if (data.enabled !== undefined) target.enabled = data.enabled;
        return target;
      }),
    },
    integrationFieldMapping: { count: jest.fn().mockResolvedValue(0) },
  };
  const drivers = {
    get: jest.fn().mockReturnValue({
      descriptor: { ...baseDescriptor, resources },
      recommendedDestinations,
    }),
  };
  const audit = {
    log: jest.fn().mockResolvedValue(undefined),
    logChange: jest.fn().mockResolvedValue(undefined),
  };
  const service = new IntegrationsService(
    prisma as never, {} as never, audit as never, drivers as never,
    {} as never, {} as never, {} as never, {} as never,
  );
  return { prisma, service };
}

const registry = { has: () => true };
const asDescriptor = (resources: Resource[]) => ({ ...baseDescriptor, resources }) as unknown as DriverDescriptor;

describe('validateResourceRegistry: mutuallyExclusiveWith', () => {
  it('accepts a symmetric pair', () => {
    expect(() => validateResourceRegistry(asDescriptor(UNIFI_LIKE), registry)).not.toThrow();
  });

  it('rejects an exclusive key that names no resource', () => {
    const resources = [res('devices', 'Devices', ['nope'])];
    expect(() => validateResourceRegistry(asDescriptor(resources), registry)).toThrow(BadRequestException);
    expect(() => validateResourceRegistry(asDescriptor(resources), registry)).toThrow(/unknown mutually exclusive resource nope/);
  });

  it('rejects a resource that is exclusive with itself', () => {
    const resources = [res('devices', 'Devices', ['devices'])];
    expect(() => validateResourceRegistry(asDescriptor(resources), registry)).toThrow(/itself/);
  });

  it('rejects the same exclusive key listed twice', () => {
    const resources = [res('devices', 'Devices', ['switches', 'switches']), res('switches', 'Switches')];
    expect(() => validateResourceRegistry(asDescriptor(resources), registry)).toThrow(/more than once/);
  });
});

describe('updateResource: enabling is refused while an exclusive sibling is on', () => {
  it('refuses turning Switches on while Devices is on, names both, and writes nothing', async () => {
    const { prisma, service } = harness(UNIFI_LIKE, [row('devices', true), row('switches', false)]);
    const error = await service
      .updateResource({ id: ACTOR } as never, INTEGRATION, 'switches', { enabled: true }, meta)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as Error).message).toMatch(/Switches/);
    expect((error as Error).message).toMatch(/Devices/);
    expect(prisma.integrationResource.update).not.toHaveBeenCalled();
  });

  it('refuses turning Devices on while Switches is on (the other direction)', async () => {
    const { prisma, service } = harness(UNIFI_LIKE, [row('devices', false), row('switches', true)]);
    const error = await service
      .updateResource({ id: ACTOR } as never, INTEGRATION, 'devices', { enabled: true }, meta)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as Error).message).toMatch(/Devices/);
    expect((error as Error).message).toMatch(/Switches/);
    expect(prisma.integrationResource.update).not.toHaveBeenCalled();
  });

  it('treats a one-sided declaration symmetrically', async () => {
    const resources = [res('devices', 'Devices'), res('switches', 'Switches', ['devices'])];
    const { prisma, service } = harness(resources, [row('devices', false), row('switches', true)]);
    await expect(
      service.updateResource({ id: ACTOR } as never, INTEGRATION, 'devices', { enabled: true }, meta),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.integrationResource.update).not.toHaveBeenCalled();
  });

  it('allows turning Devices off while Switches is on', async () => {
    const { prisma, service } = harness(UNIFI_LIKE, [row('devices', true), row('switches', true)]);
    await service.updateResource({ id: ACTOR } as never, INTEGRATION, 'devices', { enabled: false }, meta);
    expect(prisma.integrationResource.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ enabled: false }),
    }));
  });

  it('allows turning Switches on while Devices is off', async () => {
    const { prisma, service } = harness(UNIFI_LIKE, [row('devices', false), row('switches', false)]);
    await service.updateResource({ id: ACTOR } as never, INTEGRATION, 'switches', { enabled: true }, meta);
    expect(prisma.integrationResource.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ enabled: true }),
    }));
  });

  it('leaves an unrelated resource alone while Devices is on', async () => {
    const { prisma, service } = harness(UNIFI_LIKE, [row('devices', true), row('clients', false)]);
    await service.updateResource({ id: ACTOR } as never, INTEGRATION, 'clients', { enabled: true }, meta);
    expect(prisma.integrationResource.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ enabled: true }),
    }));
    expect(prisma.integrationResource.findFirst).not.toHaveBeenCalled();
  });

  it('does not affect a driver that declares no exclusive resources', async () => {
    const resources = [res('a', 'Alpha'), res('b', 'Beta')];
    const { prisma, service } = harness(resources, [row('a', true), row('b', false)]);
    await service.updateResource({ id: ACTOR } as never, INTEGRATION, 'b', { enabled: true }, meta);
    expect(prisma.integrationResource.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ enabled: true }),
    }));
  });
});

describe('createResource and createResourceDestination: the same refusal', () => {
  it('refuses creating Switches enabled while Devices is on', async () => {
    const { prisma, service } = harness(UNIFI_LIKE, [row('devices', true)]);
    await expect(
      service.createResource({ id: ACTOR } as never, INTEGRATION, { resourceKey: 'switches' } as never, meta),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.integrationResource.create).not.toHaveBeenCalled();
  });

  it('still creates a resource with no exclusive sibling enabled', async () => {
    const { prisma, service } = harness(UNIFI_LIKE, [row('devices', true)]);
    await service.createResource({ id: ACTOR } as never, INTEGRATION, { resourceKey: 'clients' } as never, meta);
    expect(prisma.integrationResource.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ resourceKey: 'clients', enabled: true }),
    }));
  });

  it('refuses "create new layout" for Switches while Devices is on, and applies nothing', async () => {
    const { prisma, service } = harness(
      UNIFI_LIKE,
      [row('devices', true), row('switches', false)],
      { switches: {} },
    );
    await expect(
      service.createResourceDestination({ id: ACTOR } as never, INTEGRATION, 'switches', meta),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.integrationResource.update).not.toHaveBeenCalled();
  });
});

describe('seeding from the real UniFi descriptor', () => {
  it('never ends with two exclusive resources both enabled', () => {
    const { resources } = new UniFiSiteManagerDriver().descriptor;
    const enabled = resources.filter((r) => r.defaultEnabled ?? true).map((r) => r.key);
    for (const key of enabled) {
      const clashes = mutuallyExclusiveResourceKeys(resources, key).filter((other) => enabled.includes(other));
      expect({ key, clashes }).toEqual({ key, clashes: [] });
    }
  });
});
