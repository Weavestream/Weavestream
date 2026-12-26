import { CloudflareDriver } from './drivers/cloudflare/cloudflare.driver.js';
import { IntegrationsController } from './integrations.controller.js';
import { IntegrationCompanyMatchingController } from './integration-company-matching.controller.js';
import { IntegrationsService } from './integrations.service.js';
import { OAUTH_CALLBACK_HOST_WARNING } from './oauth/integration-oauth-app.service.js';
import { REQUIRE_PERMISSION_KEY } from '../rbac/require-permission.decorator.js';
import { REQUIRE_STEP_UP_KEY } from '../auth/step-up/require-step-up.decorator.js';
import { integrationSecretAad } from '../crypto/integration-secret-encryption.service.js';
import { BadRequestException, ForbiddenException, Logger, NotFoundException } from '@nestjs/common';
import { DriverAuthError, DriverRateLimitError } from './drivers/integration-driver.js';

describe('IntegrationsController security contract', () => {
  const metadata = (key: string, handler: keyof IntegrationsController) =>
    Reflect.getMetadata(key, IntegrationsController.prototype[handler] as object);

  it.each(['create', 'update', 'delete'] as const)(
    '%s requires integration.manage and step-up',
    (handler) => {
      expect(metadata(REQUIRE_PERMISSION_KEY, handler)).toEqual({
        action: 'integration.manage',
        companyIdFrom: undefined,
      });
      expect(metadata(REQUIRE_STEP_UP_KEY, handler)).toEqual({});
    },
  );

  it.each([
    ['list', 'integration.manage'],
    ['get', 'integration.manage'],
    ['testConnection', 'integration.manage'],
    ['checkSetup', 'integration.manage'],
    ['listSourceOrgs', 'integration.manage'],
    ['listMappings', 'integration.manage'],
    ['createMapping', 'integration.manage'],
    ['getMapping', 'integration.manage'],
    ['updateMapping', 'integration.manage'],
    ['deleteMapping', 'integration.manage'],
    ['getCompleteness', 'integration.manage'],
    ['listGaps', 'integration.manage'],
    ['listHolds', 'integration.manage'],
    ['createResourceDestination', 'integration.manage'],
    ['triggerSync', 'sync.trigger'],
  ] as const)('%s retains the %s permission contract', (handler, action) => {
    expect(metadata(REQUIRE_PERMISSION_KEY, handler)).toEqual({
      action,
      companyIdFrom: undefined,
    });
  });

  it('returns all driver-listed organizations without filtering unmapped rows', async () => {
    const orgs = [
      { externalId: 'org-mapped', name: 'Mapped' },
      { externalId: 'org-unmapped', name: 'Unmapped' },
    ];
    const controller = new IntegrationsController(
      { listConnectedOrgs: jest.fn().mockResolvedValue(null), loadDriverContext: jest.fn().mockResolvedValue({ driver: 'breeze', config: {}, secret: {} }) } as never,
      {} as never,
      {} as never,
      { get: jest.fn().mockReturnValue({ listSourceOrgs: jest.fn().mockResolvedValue(orgs) }) } as never,
      { values: { INTEGRATION_HTTP_TIMEOUT_MS: 1, INTEGRATION_HTTP_MAX_RETRIES: 0, INTEGRATION_HTTP_BACKOFF_MS: 1 } } as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await expect(controller.listSourceOrgs({ role: 'SUPER_ADMIN' } as never, '00000000-0000-4000-8000-000000000001')).resolves.toEqual({ orgs });
  });

  it('lists OAuth organizations from connections without calling the provider', async () => {
    const connected = [{ externalId: 'C-a', name: 'tenant-a.example', hint: null }];
    const loadDriverContext = jest.fn();
    const controller = new IntegrationsController(
      { listConnectedOrgs: jest.fn().mockResolvedValue(connected), loadDriverContext } as never,
      {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    );
    await expect(controller.listSourceOrgs({ role: 'SUPER_ADMIN' } as never, '00000000-0000-4000-8000-000000000001')).resolves.toEqual({ orgs: connected });
    expect(loadDriverContext).not.toHaveBeenCalled();
  });

  it('refuses the organization list to an actor limited to some companies, before any source call', async () => {
    const listConnectedOrgs = jest.fn();
    const loadDriverContext = jest.fn();
    const controller = new IntegrationsController(
      { listConnectedOrgs, loadDriverContext } as never, {} as never, {} as never, {} as never, {} as never, {} as never,
      { membership: { findMany: async () => [{ companyId: 'company-a' }] } } as never, {} as never,
    );
    await expect(controller.listSourceOrgs({ id: 'op', role: 'OPERATOR', globalAccess: 'NONE' } as never, '00000000-0000-4000-8000-000000000001')).rejects.toBeInstanceOf(ForbiddenException);
    expect(listConnectedOrgs).not.toHaveBeenCalled();
    expect(loadDriverContext).not.toHaveBeenCalled();
  });

  it('reads source fields only for an organization mapped to a company the actor can reach', async () => {
    const actor = { id: 'op' } as never;
    const loadDriverContext = jest.fn().mockResolvedValue({ driver: 'action1', config: {}, secret: {} });
    const listSourceFields = jest.fn().mockResolvedValue([]);
    const list = jest.fn().mockResolvedValue([{ externalOrgId: 'org-1' }, { externalOrgId: 'org-2' }]);
    const controller = new IntegrationsController(
      { loadDriverContext } as never, { list } as never, {} as never, { get: () => ({ listSourceFields }) } as never,
      { values: { INTEGRATION_HTTP_TIMEOUT_MS: 1, INTEGRATION_HTTP_MAX_RETRIES: 0, INTEGRATION_HTTP_BACKOFF_MS: 1 } } as never,
      {} as never, {} as never, {} as never,
    );
    const id = '00000000-0000-4000-8000-000000000001';
    await expect(controller.listResourceSourceFields(actor, id, 'endpoints', 'org-9')).rejects.toBeInstanceOf(NotFoundException);
    expect(loadDriverContext).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledWith(actor, id);
    await controller.listResourceSourceFields(actor, id, 'endpoints', 'org-2');
    await controller.listResourceSourceFields(actor, id, 'endpoints');
    expect(listSourceFields.mock.calls.map(([ctx]) => ctx.externalOrgId)).toEqual(['org-2', 'org-1']);
  });

  it.each(['bulkCreate', 'createFromSource'] as const)('%s is throttled', (handler) => {
    expect(Reflect.getMetadata('THROTTLER:LIMITglobal', IntegrationCompanyMatchingController.prototype[handler])).toBe(30);
    expect(Reflect.getMetadata('THROTTLER:TTLglobal', IntegrationCompanyMatchingController.prototype[handler])).toBe(60_000);
  });

  function checkSetupController(env: { API_URL: string; APP_URL: string }) {
    const diagnose = jest.fn().mockResolvedValue({
      ok: false, passedStepIds: ['project'], failures: [{ stepId: 'apis', message: 'Enable it.' }],
    });
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    const loadDriverContext = jest.fn().mockResolvedValue({ integrationId: 'i-1', driver: 'google-workspace', config: {}, secret: { refreshToken: 'r' } });
    const testConnection = jest.fn().mockResolvedValue({ ok: true });
    const controller = new IntegrationsController(
      { loadDriverContext } as never,
      {} as never,
      {} as never,
      { get: jest.fn().mockReturnValue({ diagnose, testConnection }), kindOf: () => 'sync', describe: () => ({ oauth: { provider: 'google' } }) } as never,
      { values: { ...env, INTEGRATION_HTTP_TIMEOUT_MS: 1, INTEGRATION_HTTP_MAX_RETRIES: 0, INTEGRATION_HTTP_BACKOFF_MS: 1 } } as never,
      audit as never,
      {} as never,
      {} as never,
    );
    const run = (connectionId?: string) =>
      controller.checkSetup({ id: 'actor' } as never, '00000000-0000-4000-8000-000000000001', { ip: '127.0.0.1', headers: {} } as never, connectionId);
    const test = (connectionId?: string) =>
      controller.testConnection({ id: 'actor' } as never, '00000000-0000-4000-8000-000000000001', { ip: '127.0.0.1', headers: {} } as never, connectionId);
    return { diagnose, audit, run, test, loadDriverContext, testConnection };
  }

  it.each(['run', 'test'] as const)('%s scopes an OAuth integration to the picked connection, else to its only one', async (which) => {
    const ctl = checkSetupController({ API_URL: 'https://ws.example.test/api', APP_URL: 'https://ws.example.test' });
    await ctl[which]('00000000-0000-4000-8000-0000000000c1');
    expect(ctl.loadDriverContext).toHaveBeenLastCalledWith('00000000-0000-4000-8000-000000000001', { connectionId: '00000000-0000-4000-8000-0000000000c1' });
    await ctl[which]();
    expect(ctl.loadDriverContext).toHaveBeenLastCalledWith('00000000-0000-4000-8000-000000000001', { onlyConnection: true });
  });

  it('passes the loaded connection to the driver test', async () => {
    const ctl = checkSetupController({ API_URL: 'https://ws.example.test/api', APP_URL: 'https://ws.example.test' });
    ctl.loadDriverContext.mockResolvedValueOnce({ integrationId: 'i-1', driver: 'google-workspace', config: {}, secret: {}, connectionId: 'conn-1' });
    await ctl.test();
    expect(ctl.testConnection).toHaveBeenCalledWith(expect.objectContaining({ connectionId: 'conn-1' }));
  });

  it('runs the driver connection check and audits only the outcome and step ids', async () => {
    const { diagnose, audit, run } = checkSetupController({ API_URL: 'https://ws.example.test/api', APP_URL: 'https://ws.example.test' });
    const result = await run();
    expect(result.failures).toEqual([{ stepId: 'apis', message: 'Enable it.' }]);
    expect(diagnose).toHaveBeenCalledWith(expect.objectContaining({ mode: 'connection', ctx: expect.objectContaining({ integrationId: 'i-1' }) }));
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({
      action: 'integration.setup_check', after: { ok: false, failedStepIds: ['apis'] },
    }));
  });

  it('adds the fixed host warning to an OAuth check when API_URL and APP_URL hosts differ', async () => {
    const { audit, run } = checkSetupController({ API_URL: 'https://api.example.test', APP_URL: 'https://ws.example.test' });
    const result = await run();
    expect(result.failures).toContainEqual({ stepId: null, message: OAUTH_CALLBACK_HOST_WARNING });
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({
      after: { ok: false, failedStepIds: ['apis', null] },
    }));
  });

  it.each([
    ['auth', new DriverAuthError('refused'), 'The provider refused the connection. Reconnect the integration and try again.'],
    ['rate limit', new DriverRateLimitError('slow down'), 'The provider is rate limiting requests. Try again in a minute.'],
  ])('turns a driver %s error from diagnose into an audited failed check', async (_kind, error, message) => {
    const { diagnose, audit, run } = checkSetupController({ API_URL: 'https://ws.example.test/api', APP_URL: 'https://ws.example.test' });
    diagnose.mockRejectedValueOnce(error);
    const result = await run();
    expect(result).toEqual({ ok: false, passedStepIds: [], failures: [{ stepId: null, message }] });
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({
      action: 'integration.setup_check', after: { ok: false, failedStepIds: [null] },
    }));
  });

  it('lets an unexpected diagnose error surface as a server error', async () => {
    const { diagnose, audit, run } = checkSetupController({ API_URL: 'https://ws.example.test/api', APP_URL: 'https://ws.example.test' });
    diagnose.mockRejectedValueOnce(new Error('boom'));
    await expect(run()).rejects.toThrow('boom');
    expect(audit.log).not.toHaveBeenCalled();
  });

  it.each([true, false])('propagates dryRun=%s through the existing sync route', async (dryRun) => {
    const triggerManual = jest.fn().mockResolvedValue({ id: 'run' });
    const controller = new IntegrationsController(
      {} as never,
      {} as never,
      { triggerManual } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const user = { id: 'actor' } as never;
    const req = { ip: '127.0.0.1', headers: {} } as never;

    await controller.triggerSync(
      user,
      '00000000-0000-4000-8000-000000000001',
      { dryRun, mode: 'incremental', acceptSourceChanges: false },
      req,
    );

    expect(triggerManual).toHaveBeenCalledWith(
      user,
      expect.any(String),
      dryRun,
      expect.any(Object),
      'incremental',
    );
  });

  describe('accepting source changes', () => {
    function acceptController(allowed: boolean) {
      const triggerManual = jest.fn().mockResolvedValue({ id: 'run' });
      const can = jest.fn().mockResolvedValue(allowed ? { allowed: true } : { allowed: false, reason: 'no' });
      const controller = new IntegrationsController(
        {} as never, {} as never, { triggerManual } as never, {} as never,
        {} as never, {} as never, {} as never, { can } as never,
      );
      return { controller, triggerManual, can };
    }
    const user = { id: 'actor', role: 'MEMBER', platformCapabilities: [] } as never;
    const req = { ip: '127.0.0.1', headers: {} } as never;
    const id = '00000000-0000-4000-8000-000000000001';

    it('checks integration.manage at the handler and forces a full, accepting run', async () => {
      const { controller, triggerManual, can } = acceptController(true);
      await controller.triggerSync(user, id, { dryRun: false, mode: 'incremental', acceptSourceChanges: true }, req);
      expect(can).toHaveBeenCalledWith(user, 'integration.manage');
      expect(triggerManual).toHaveBeenCalledWith(
        user, id, false, expect.any(Object), 'full', { acceptSourceChanges: true },
      );
    });

    it('refuses an operator without integration.manage before creating a run', async () => {
      const { controller, triggerManual } = acceptController(false);
      await expect(controller.triggerSync(
        user, id, { dryRun: false, mode: 'full', acceptSourceChanges: true }, req,
      )).rejects.toBeInstanceOf(ForbiddenException);
      expect(triggerManual).not.toHaveBeenCalled();
    });

    it('refuses a dry run that accepts source changes', async () => {
      const { controller, triggerManual } = acceptController(true);
      await expect(controller.triggerSync(
        user, id, { dryRun: true, mode: 'full', acceptSourceChanges: true }, req,
      )).rejects.toBeInstanceOf(BadRequestException);
      expect(triggerManual).not.toHaveBeenCalled();
    });

    it('does not ask for integration.manage on a plain run', async () => {
      const { controller, can } = acceptController(false);
      await controller.triggerSync(user, id, { dryRun: false, mode: 'full', acceptSourceChanges: false }, req);
      expect(can).not.toHaveBeenCalled();
    });
  });

  it('lists holds without the internal held count', async () => {
    const listHolds = jest.fn().mockResolvedValue([{
      kind: 'removal', resourceKey: 'devices', resourceLabel: 'Devices',
      companyId: '00000000-0000-4000-8000-000000000009', companyName: 'Acme',
      since: '2026-11-01T00:00:00.000Z', detail: '4 of 10 records missing from two full syncs', heldCount: 4,
    }]);
    const controller = new IntegrationsController(
      {} as never, {} as never, { listHolds } as never, {} as never,
      {} as never, {} as never, {} as never, {} as never,
    );
    const holds = await controller.listHolds('00000000-0000-4000-8000-000000000001');
    expect(holds).toEqual([expect.not.objectContaining({ heldCount: expect.anything() })]);
    expect(holds[0]).toMatchObject({ kind: 'removal', resourceKey: 'devices' });
  });

  it('delegates validated completeness and gap filters to integration-scoped reads', async () => {
    const integrations = {
      getReconstructionCompleteness: jest.fn().mockResolvedValue({ counts: {}, rows: [] }),
      listReconstructionGaps: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
    };
    const controller = new IntegrationsController(
      integrations as never, {} as never, {} as never, {} as never, {} as never, {} as never,
      {} as never,
      {} as never,
    );
    const query = {
      mappingId: '00000000-0000-4000-8000-000000000002',
      resourceId: '00000000-0000-4000-8000-000000000003',
    };
    await controller.getCompleteness('00000000-0000-4000-8000-000000000001', query);
    await controller.listGaps('00000000-0000-4000-8000-000000000001', {
      ...query, resolution: 'active', limit: 50,
    });
    expect(integrations.getReconstructionCompleteness).toHaveBeenCalledWith(expect.any(String), query);
    expect(integrations.listReconstructionGaps).toHaveBeenCalledWith(expect.any(String), {
      ...query, resolution: 'active', limit: 50,
    });
  });
});

describe('IntegrationsService secret boundary', () => {
  const actorId = '00000000-0000-4000-8000-000000000010';
  const actor = { id: actorId } as never;
  const meta = { ip: '127.0.0.1', userAgent: 'jest' };

  function setup() {
    const id = '00000000-0000-4000-8000-000000000011';
    const now = new Date('2026-07-14T00:00:00.000Z');
    let ciphertext: string | null = null;
    const row = () => ({
      id,
      driver: 'breeze',
      name: 'Breeze',
      status: 'PAUSED',
      config: { baseUrl: 'https://breeze.example' },
      syncCron: null,
      createdBy: actorId,
      createdAt: now,
      updatedAt: now,
      lastRunAt: null,
      lastRunStatus: null,
      secret: ciphertext ? { ciphertext } : null,
      resources: [],
      _count: { companyMappings: 0 },
    });
    const tx = {
      // update() locks the row and reads it again inside the transaction.
      $executeRaw: jest.fn(async () => 0),
      integration: {
        create: jest.fn().mockResolvedValue(row()),
        update: jest.fn().mockResolvedValue(row()),
        findUnique: jest.fn(async () => row()),
      },
      integrationResource: { create: jest.fn() },
      integrationSecret: {
        create: jest.fn(async ({ data }: { data: { ciphertext: string } }) => {
          ciphertext = data.ciphertext;
        }),
        upsert: jest.fn(async ({ update }: { update: { ciphertext: string } }) => {
          ciphertext = update.ciphertext;
        }),
        deleteMany: jest.fn(),
      },
    };
    const prisma = {
      integration: {
        findUnique: jest.fn(async () => row()),
      },
      $transaction: jest.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)),
    };
    const plaintexts = new Map<string, string>();
    const crypto = {
      encrypt: jest.fn((plaintext: string, _aad: string) => {
        const blob = `cipher-${plaintexts.size + 1}`;
        plaintexts.set(blob, plaintext);
        return blob;
      }),
      decrypt: jest.fn((blob: string) => plaintexts.get(blob)!),
    };
    const audit = { logWithClient: jest.fn(), logChangeWithClient: jest.fn(), dispatch: jest.fn() };
    const descriptor = {
      key: 'breeze', label: 'Breeze', description: null, iconKey: null,
      configFields: [], secretFields: [], resources: [],
      capabilities: { kind: 'pull', listSourceOrgs: true, dryRun: true, ticketing: false },
    };
    const drivers = {
      describe: jest.fn().mockReturnValue(descriptor),
      get: jest.fn().mockReturnValue({}),
      kindOf: jest.fn().mockReturnValue('pull'),
      has: jest.fn().mockReturnValue(true),
    };
    const service = new IntegrationsService(
      prisma as never,
      crypto as never,
      audit as never,
      drivers as never,
      { values: { INTEGRATION_SYNC_DEFAULT_CRON: '*/15 * * * *' } } as never,
      { refreshFor: jest.fn() } as never,
      {} as never,
      {} as never,
    );
    return { service, id, crypto, audit, tx };
  }

  it('encrypts create secrets with integration AAD and returns only a mask', async () => {
    const { service, id, crypto, audit, tx } = setup();
    const apiKey = 'top-secret-api-key';
    const loggerError = jest.spyOn(Logger.prototype, 'error').mockImplementation();

    const dto = await service.create(actor, {
      driver: 'breeze', name: 'Breeze', config: {}, secret: { apiKey }, status: 'PAUSED',
    }, meta);

    expect(crypto.encrypt).toHaveBeenCalledWith(JSON.stringify({ apiKey }), integrationSecretAad(id));
    expect(tx.integrationSecret.create).toHaveBeenCalledWith({
      data: { integrationId: id, ciphertext: 'cipher-1' },
    });
    expect(dto).toMatchObject({ hasSecret: true, secretMask: { apiKey: '••••-key' } });
    expect(JSON.stringify(dto)).not.toContain(apiKey);
    expect(audit.logWithClient).toHaveBeenCalledWith(tx, expect.objectContaining({
      action: 'integration.create',
      after: { driver: 'breeze', name: 'Breeze', status: 'PAUSED', hasSecret: true, resources: [] },
    }));
    expect(JSON.stringify(audit.logWithClient.mock.calls)).not.toMatch(/top-secret-api-key|cipher-/);
    expect(JSON.stringify(loggerError.mock.calls)).not.toContain(apiKey);
    loggerError.mockRestore();
  });

  it.each([[true, { autoArchiveExpiredDomains: true }], [false, {}]])(
    'records the archive setting (%s) of a new Cloudflare integration, and nothing else of its config',
    async (on, recorded) => {
      const { service, audit, tx } = setup();
      tx.integration.create.mockResolvedValue({
        id: 'cf', driver: 'cloudflare', name: 'CF', status: 'PAUSED',
        config: { accountId: 'a', apiToken: 'misplaced-secret', autoArchiveExpiredDomains: on },
      });
      await service.create(actor, { driver: 'cloudflare', name: 'CF', config: {}, status: 'PAUSED' }, meta);
      expect(audit.logWithClient.mock.calls[0]![1].after).toEqual({
        driver: 'cloudflare', name: 'CF', status: 'PAUSED', hasSecret: false, resources: [], ...recorded,
      });
    },
  );

  it('encrypts rotated secrets with the same AAD and keeps audits confidential', async () => {
    const { service, id, crypto, audit, tx } = setup();
    const apiKey = 'replacement-secret';
    const loggerError = jest.spyOn(Logger.prototype, 'error').mockImplementation();

    const dto = await service.update(actor, id, { secret: { apiKey } }, meta);

    expect(crypto.encrypt).toHaveBeenCalledWith(JSON.stringify({ apiKey }), integrationSecretAad(id));
    expect(dto.secretMask).toEqual({ apiKey: '••••cret' });
    expect(audit.logWithClient).toHaveBeenCalledWith(tx, expect.objectContaining({ after: { cleared: false } }));
    expect(audit.logChangeWithClient).toHaveBeenCalledTimes(1);
    const entries = [...audit.logWithClient.mock.calls, ...audit.logChangeWithClient.mock.calls];
    expect(JSON.stringify(entries)).not.toMatch(/replacement-secret|cipher-/);
    expect(JSON.stringify(loggerError.mock.calls)).not.toContain(apiKey);
    loggerError.mockRestore();
  });
});

describe('IntegrationsService resource seeding', () => {
  it('seeds rows enabled unless the descriptor opts the resource out', async () => {
    const actor = { id: '00000000-0000-4000-8000-000000000010' } as never;
    const meta = { ip: '127.0.0.1', userAgent: 'jest' };
    const id = '00000000-0000-4000-8000-000000000012';
    const now = new Date('2026-07-14T00:00:00.000Z');
    const row = {
      id,
      driver: 'breeze',
      name: 'Breeze',
      status: 'PAUSED',
      config: {},
      syncCron: null,
      createdBy: '00000000-0000-4000-8000-000000000010',
      createdAt: now,
      updatedAt: now,
      lastRunAt: null,
      lastRunStatus: null,
      secret: null,
      resources: [],
      _count: { companyMappings: 0 },
    };
    const tx = {
      integration: { create: jest.fn().mockResolvedValue(row) },
      integrationResource: { create: jest.fn() },
      integrationSecret: { create: jest.fn() },
    };
    const prisma = {
      integration: { findUnique: jest.fn(async () => row) },
      $transaction: jest.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)),
    };
    const descriptor = {
      key: 'breeze', label: 'Breeze', description: null, iconKey: null,
      configFields: [], secretFields: [],
      resources: [
        {
          key: 'devices', label: 'Devices', targetKind: 'asset',
          targetConfig: {}, dependsOnResourceKeys: [],
        },
        {
          key: 'device-relationships', label: 'Device relationships', targetKind: 'relation',
          targetConfig: {}, dependsOnResourceKeys: ['devices'], defaultEnabled: false,
        },
      ],
      capabilities: { kind: 'pull', listSourceOrgs: true, dryRun: true, ticketing: false },
    };
    const drivers = {
      describe: jest.fn().mockReturnValue(descriptor),
      get: jest.fn().mockReturnValue({}),
      kindOf: jest.fn().mockReturnValue('pull'),
      has: jest.fn().mockReturnValue(true),
    };
    const service = new IntegrationsService(
      prisma as never,
      { encrypt: jest.fn(), decrypt: jest.fn() } as never,
      { logWithClient: jest.fn(), logChangeWithClient: jest.fn(), dispatch: jest.fn() } as never,
      drivers as never,
      { values: { INTEGRATION_SYNC_DEFAULT_CRON: '*/15 * * * *' } } as never,
      { refreshFor: jest.fn() } as never,
      {} as never,
      {} as never,
    );

    await service.create(actor, { driver: 'breeze', name: 'Breeze', config: {}, status: 'PAUSED' }, meta);

    expect(
      tx.integrationResource.create.mock.calls.map(
        ([{ data }]: [{ data: { resourceKey: string; enabled: boolean } }]) => [
          data.resourceKey,
          data.enabled,
        ],
      ),
    ).toEqual([
      ['devices', true],
      ['device-relationships', false],
    ]);
  });
});

describe('IntegrationsController Cloudflare domains company binding', () => {
  const ACTOR = { id: 'u-1', role: 'OPERATOR' } as never;
  const COMPANY = { id: '00000000-0000-4000-8000-0000000000c1', archivedAt: null };

  function make(allowed: boolean) {
    const create = jest.fn(async (_u: unknown, dto: { config: unknown }) => dto);
    const can = jest.fn().mockResolvedValue({ allowed });
    const driver = new CloudflareDriver({} as never);
    const controller = new IntegrationsController(
      { create, listDrivers: () => [driver.descriptor] } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { company: { findUnique: jest.fn().mockResolvedValue(COMPANY) } } as never,
      { can } as never,
    );
    return { controller, create, can };
  }
  const req = { headers: {}, ip: '198.51.100.7' } as never;

  it('stores the resolved company id once the saver may manage domains there', async () => {
    const { controller, create, can } = make(true);
    await controller.create(
      ACTOR,
      { driver: 'cloudflare', name: 'cf', config: { accountId: 'a', domainsCompanySlug: ' client ' } } as never,
      req,
    );
    expect(can).toHaveBeenCalledWith(ACTOR, 'domain.manage', { companyId: COMPANY.id });
    expect(create.mock.calls[0]![1].config).toEqual({
      accountId: 'a',
      domainsCompanySlug: 'client',
      domainsCompanyId: COMPANY.id,
    });
  });

  it('shows automatic archiving to everyone, with the reason to those who cannot turn it on', async () => {
    const { controller } = make(true);
    const reasons = async (user: unknown) => {
      const { drivers } = await controller.listDrivers(user as never);
      return Object.fromEntries(drivers[0]!.configFields.map((f) => [f.key, f.disabledReason]));
    };
    expect(await reasons(ACTOR)).toEqual({
      accountId: undefined,
      domainsCompanySlug: undefined,
      autoArchiveExpiredDomains: expect.stringMatching(/full access to every company/),
    });
    // The shared descriptor is not changed by the limited user's answer.
    expect(await reasons({ role: 'SUPER_ADMIN' })).toMatchObject({ autoArchiveExpiredDomains: undefined });
  });

  it('accepts an explicit opt-in with full access and rejects limited access and non-booleans', async () => {
    const { controller, create } = make(true);
    const config = { accountId: 'a', domainsCompanySlug: 'client', autoArchiveExpiredDomains: true };
    const dto = { driver: 'cloudflare', name: 'cf', config };
    await expect(controller.create(ACTOR, dto as never, req)).rejects.toThrow(/full access/);
    const admin = { id: 'admin', role: 'SUPER_ADMIN' } as never;
    await expect(controller.create(admin, {
      ...dto, config: { ...config, autoArchiveExpiredDomains: 'false' },
    } as never, req)).rejects.toThrow(/on or off/);
    expect(create).not.toHaveBeenCalled();
    await controller.create(admin, dto as never, req);
    expect(create.mock.calls[0]![1].config).toEqual({ ...config, domainsCompanyId: COMPANY.id });
  });

  it('refuses a company the saver cannot manage domains in', async () => {
    const { controller, create } = make(false);
    await expect(
      controller.create(
        ACTOR,
        { driver: 'cloudflare', name: 'cf', config: { accountId: 'a', domainsCompanySlug: 'other' } } as never,
        req,
      ),
    ).rejects.toThrow(/cannot manage domains/);
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps the bound id without re-checking when the slug is unchanged', async () => {
    // Re-resolving would 403 an editor without access to that company and,
    // after a slug rename, could silently point the sync at another company.
    const update = jest.fn(async (_u: unknown, _id: string, dto: { config: unknown }) => dto);
    const can = jest.fn();
    const findUnique = jest.fn();
    const controller = new IntegrationsController(
      {
        update,
        get: jest.fn().mockResolvedValue({
          driver: 'cloudflare',
          config: { accountId: 'a', domainsCompanySlug: 'client', domainsCompanyId: COMPANY.id },
        }),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { company: { findUnique } } as never,
      { can } as never,
    );
    await controller.update(
      ACTOR,
      '00000000-0000-4000-8000-000000000001',
      { config: { accountId: 'a', domainsCompanySlug: 'client', note: 'x' } } as never,
      req,
    );
    await expect(controller.update(ACTOR, '00000000-0000-4000-8000-000000000001', {
      config: { accountId: 'a', domainsCompanySlug: 'client', autoArchiveExpiredDomains: true },
    } as never, req)).rejects.toThrow(/full access/);
    expect(update).toHaveBeenCalledTimes(1);
    expect(can).not.toHaveBeenCalled();
    expect(findUnique).not.toHaveBeenCalled();
    expect(update.mock.calls[0]![2].config).toEqual({
      note: 'x',
      accountId: 'a',
      domainsCompanySlug: 'client',
      domainsCompanyId: COMPANY.id,
    });
  });

  describe('while automatic archiving is on', () => {
    const ID = '00000000-0000-4000-8000-000000000001';
    const ADMIN = { id: 'admin', role: 'SUPER_ADMIN' } as never;
    const stored = {
      accountId: 'a',
      domainsCompanySlug: 'client',
      domainsCompanyId: COMPANY.id,
      autoArchiveExpiredDomains: true,
    };
    const { domainsCompanyId: _id, ...sent } = stored;

    function makeStored() {
      const update = jest.fn(async (_u: unknown, _id: string, dto: { config: unknown }, ..._rest: unknown[]) => dto);
      const controller = new IntegrationsController(
        { update, get: jest.fn().mockResolvedValue({ driver: 'cloudflare', config: stored }) } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
        { company: { findUnique: jest.fn().mockResolvedValue(COMPANY) } } as never,
        { can: jest.fn().mockResolvedValue({ allowed: true }) } as never,
      );
      const save = (user: never, config: Record<string, unknown>) =>
        controller.update(user, ID, { config } as never, req);
      return { update, save };
    }

    it('lets someone with limited access save other changes, on condition the config is unchanged', async () => {
      const { save, update } = makeStored();
      await save(ACTOR, { ...sent, note: 'x' });
      expect(update.mock.calls[0]![2].config).toEqual({ ...stored, note: 'x' });
      expect(update.mock.calls[0]![4]).toEqual(stored);
    });

    it.each([{ accountId: 'b' }, { domainsCompanySlug: 'other' }])(
      'tells someone with limited access what to do when they change %j, and lets full access do it',
      async (change) => {
        const { save, update } = makeStored();
        await expect(save(ACTOR, { ...sent, ...change })).rejects.toThrow(/archiving is on.*Ask them/);
        expect(update).not.toHaveBeenCalled();
        await save(ADMIN, { ...sent, ...change });
        expect(update).toHaveBeenCalledTimes(1);
      },
    );

    it.each([undefined, null, ''])('drops the setting with the company (%j)', async (slug) => {
      const { save, update } = makeStored();
      await save(ACTOR, { ...stored, domainsCompanySlug: slug });
      expect(update.mock.calls[0]![2].config).toEqual({ accountId: 'a', domainsCompanySlug: slug });
    });

    it('keeps the setting when a save does not mention it', async () => {
      const { autoArchiveExpiredDomains: _on, ...stale } = sent;
      const { save, update } = makeStored();
      await save(ACTOR, { ...stale, note: 'x' });
      expect(update.mock.calls[0]![2].config).toEqual({ ...stored, note: 'x' });
      await save(ADMIN, { ...stale, domainsCompanySlug: 'other' });
      expect(update.mock.calls[1]![2].config).toMatchObject({ domainsCompanySlug: 'other', autoArchiveExpiredDomains: true });
      await expect(save(ACTOR, { ...stale, domainsCompanySlug: 'other' })).rejects.toThrow(/archiving is on.*Ask them/);
    });

    it('lets someone with limited access turn it off', async () => {
      const { save, update } = makeStored();
      await save(ACTOR, { ...sent, accountId: 'b', autoArchiveExpiredDomains: false });
      expect(update.mock.calls[0]![2].config).toMatchObject({ accountId: 'b', autoArchiveExpiredDomains: false });
    });
  });

  it('re-checks when the Cloudflare account changes, even with the same slug', async () => {
    // Otherwise someone with integration.manage could point an authorised
    // binding at their own account and write into a company they can't manage.
    const can = jest.fn().mockResolvedValue({ allowed: false });
    const controller = new IntegrationsController(
      {
        update: jest.fn(),
        get: jest.fn().mockResolvedValue({
          driver: 'cloudflare',
          config: { accountId: 'a', domainsCompanySlug: 'client', domainsCompanyId: COMPANY.id },
        }),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { company: { findUnique: jest.fn().mockResolvedValue(COMPANY) } } as never,
      { can } as never,
    );
    await expect(
      controller.update(
        ACTOR,
        '00000000-0000-4000-8000-000000000001',
        { config: { accountId: 'attacker', domainsCompanySlug: 'client' } } as never,
        req,
      ),
    ).rejects.toThrow(/cannot manage domains/);
    expect(can).toHaveBeenCalled();
  });

  it('discards a client-supplied company id and archive setting when domain sync is off', async () => {
    const { controller, create } = make(true);
    await controller.create(
      ACTOR,
      {
        driver: 'cloudflare',
        name: 'cf',
        config: { accountId: 'a', domainsCompanyId: '00000000-0000-4000-8000-0000000000ff', autoArchiveExpiredDomains: true },
      } as never,
      req,
    );
    expect(create.mock.calls[0]![1].config).toEqual({ accountId: 'a' });
  });
});

describe('IntegrationsController Create new layout permission', () => {
  const ACTOR = { id: 'u-1', role: 'OPERATOR' } as never;
  const req = { headers: {}, ip: '198.51.100.7' } as never;

  function make(allowed: boolean) {
    const createResourceDestination = jest.fn().mockResolvedValue({ key: 'devices' });
    const can = jest.fn().mockResolvedValue({ allowed });
    const controller = new IntegrationsController(
      { createResourceDestination } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { can } as never,
    );
    return { controller, createResourceDestination, can };
  }

  it('refuses with 403 when the operator cannot manage layouts', async () => {
    const { controller, createResourceDestination, can } = make(false);
    await expect(controller.createResourceDestination(ACTOR, 'i-1', 'devices', req)).rejects.toThrow(
      /manage asset layouts/,
    );
    expect(can).toHaveBeenCalledWith(ACTOR, 'layout.manage.global');
    expect(createResourceDestination).not.toHaveBeenCalled();
  });

  it('creates the layout when the operator may manage layouts', async () => {
    const { controller, createResourceDestination } = make(true);
    await expect(controller.createResourceDestination(ACTOR, 'i-1', 'devices', req)).resolves.toEqual({ key: 'devices' });
    expect(createResourceDestination).toHaveBeenCalled();
  });
});
