import { BadRequestException } from '@nestjs/common';
import type { CreateIntegrationInput, UpdateIntegrationInput } from '@weavestream/shared';
import { IntegrationsService } from '../../integrations.service.js';
import { SECRET_BOUND_ORIGIN_MESSAGE } from '../../secret-bound-config.js';
import { IntegrationDriverRegistry } from '../integration-driver.registry.js';

/**
 * Halo's own config handling through the real service and the real registry
 * (mocked Prisma): the base URL is stored normalised, the saved secret is
 * bound to the base URL and tenant, and no other driver has either hook.
 */
const ID = '00000000-0000-4000-8000-0000000000d1';
const META = { ip: '127.0.0.1', userAgent: 'jest' };
const NOW = new Date('2026-11-20T00:00:00.000Z');
const SECRET = { clientId: 'client-id-example', clientSecret: 'client-secret-example' };

function setup(driver: string, config: Record<string, unknown>, secret: Record<string, unknown> = SECRET) {
  const state: { config: Record<string, unknown> } = { config };
  const row = () => ({
    id: ID, driver, name: 'Example', status: 'PAUSED', config: state.config, syncCron: null, createdBy: 'u', createdAt: NOW, updatedAt: NOW,
    lastRunAt: null, lastRunStatus: null, secret: { id: 's', ciphertext: JSON.stringify(secret), updatedAt: NOW }, resources: [], _count: { companyMappings: 0, connections: 0 },
  });
  const write = jest.fn(async ({ data }: { data: { config?: Record<string, unknown> } }) => {
    if (data.config) state.config = data.config;
    return row();
  });
  const tx = {
    $executeRaw: async () => 0,
    integration: { findUnique: async () => row(), update: write, create: write },
    integrationResource: { create: async () => undefined },
    integrationSecret: { upsert: async () => undefined, create: async () => undefined, deleteMany: async () => undefined },
  };
  const service = new IntegrationsService(
    { integration: { findUnique: async () => row() }, $transaction: async (fn: (client: typeof tx) => unknown) => fn(tx) } as never,
    { encrypt: (s: string) => s, decrypt: (s: string) => s } as never,
    { logWithClient: jest.fn(), logChangeWithClient: jest.fn(), dispatch: jest.fn() } as never,
    new IntegrationDriverRegistry(),
    { values: { INTEGRATION_SYNC_DEFAULT_CRON: 'off' } } as never,
    { refreshFor: jest.fn() } as never, {} as never, {} as never,
  );
  return {
    state,
    update: (input: Partial<UpdateIntegrationInput>) => service.update({ id: 'u' } as never, ID, input as UpdateIntegrationInput, META),
    create: (input: Partial<CreateIntegrationInput>) => service.create({ id: 'u' } as never, { driver, name: 'Example', ...input } as CreateIntegrationInput, META),
  };
}

describe('HaloPSA config', () => {
  it.each(['example.halopsa.com', ' https://example.halopsa.com/api/ ', 'https://example.halopsa.com'])('stores %s as the https base it is sent to', async (baseUrl) => {
    const created = setup('halopsa', {});
    await created.create({ config: { baseUrl, tenant: 't1' }, secret: SECRET });
    expect(created.state.config).toEqual({ baseUrl: 'https://example.halopsa.com', tenant: 't1' });
    const updated = setup('halopsa', {});
    await updated.update({ config: { baseUrl }, secret: SECRET });
    expect(updated.state.config).toEqual({ baseUrl: 'https://example.halopsa.com' });
  });

  it('never stores a base URL it refuses', async () => {
    const s = setup('halopsa', { baseUrl: 'https://example.halopsa.com' });
    await expect(s.update({ config: { baseUrl: 'http://example.halopsa.com' }, secret: SECRET })).rejects.toThrow();
    expect(s.state.config).toEqual({ baseUrl: 'https://example.halopsa.com' });
  });

  const SAVED = { baseUrl: 'https://example.halopsa.com', tenant: 't1' };
  it.each([
    ['the same host without a scheme', { baseUrl: 'example.halopsa.com', tenant: 't1' }],
    ['the same config', SAVED],
  ])('%s keeps the saved secret', async (_label, config) => {
    await expect(setup('halopsa', SAVED).update({ config })).resolves.toBeDefined();
  });

  it.each([
    ['another host', { baseUrl: 'other.halopsa.com', tenant: 't1' }],
    ['another tenant', { baseUrl: 'example.halopsa.com', tenant: 't2' }],
    ['a tenant that differs only in case', { baseUrl: 'example.halopsa.com', tenant: 'T1' }],
    ['no tenant', { baseUrl: 'example.halopsa.com' }],
  ])('%s needs the secret again', async (_label, config) => {
    await expect(setup('halopsa', SAVED).update({ config })).rejects.toThrow(new BadRequestException(SECRET_BOUND_ORIGIN_MESSAGE));
    await expect(setup('halopsa', SAVED).update({ config, secret: SECRET })).resolves.toBeDefined();
  });

  it('fails closed when either side is not a usable base URL', () => {
    const halo = new IntegrationDriverRegistry().get('halopsa');
    expect(halo.secretDestination!({ baseUrl: 'not a url' })).toBeNull();
    expect(halo.secretDestination!({})).toBeNull();
  });

  it('is the only driver that normalises its config or replaces the origin comparison', () => {
    const registry = new IntegrationDriverRegistry();
    const withHooks = registry.list().filter((d) => registry.kindOf(d.key) === 'pull')
      .map((d) => registry.get(d.key)).filter((d) => d.normalizeConfig || d.secretDestination).map((d) => d.key);
    expect(withHooks).toEqual(['halopsa']);
  });

  it('a bare host on another driver is still compared as upstream does, and stored as sent', async () => {
    const moved = setup('breeze', { baseUrl: 'https://breeze.example.com' }, { apiKey: 'example-key' });
    await expect(moved.update({ config: { baseUrl: 'breeze.example.com' } })).rejects.toThrow(SECRET_BOUND_ORIGIN_MESSAGE);
    const same = setup('breeze', { baseUrl: 'https://breeze.example.com/' }, { apiKey: 'example-key' });
    const config = { baseUrl: 'https://breeze.example.com/' };
    await same.update({ config });
    expect(same.state.config).toBe(config);
  });
});
