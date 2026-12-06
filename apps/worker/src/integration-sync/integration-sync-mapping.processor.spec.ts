import { IntegrationSyncMappingWorker } from './integration-sync-mapping.processor.js';

describe('IntegrationSyncMappingWorker DAG execution', () => {
  it('runs reservations after subnets/devices and relations after all entity resources', async () => {
    const ids = {
      run: '00000000-0000-0000-0000-000000000001',
      mapping: '00000000-0000-0000-0000-000000000002',
      device: '00000000-0000-0000-0000-000000000003',
      subnet: '00000000-0000-0000-0000-000000000004',
      reservation: '00000000-0000-0000-0000-000000000005',
      article: '00000000-0000-0000-0000-000000000006',
      relation: '00000000-0000-0000-0000-000000000007',
      actor: '00000000-0000-0000-0000-000000000008',
    };
    const resources = [
      { id: ids.reservation, resourceKey: 'reservations', dependsOnResourceKeys: ['subnets', 'devices'] },
      { id: ids.relation, resourceKey: 'relations', dependsOnResourceKeys: ['devices', 'subnets', 'reservations', 'articles'] },
      { id: ids.device, resourceKey: 'devices', dependsOnResourceKeys: [] },
      { id: ids.subnet, resourceKey: 'subnets', dependsOnResourceKeys: [] },
      { id: ids.article, resourceKey: 'articles', dependsOnResourceKeys: [] },
    ];
    const calls: string[] = [];
    const runner = { runMapping: jest.fn(async ({ resourceId }: { resourceId: string }) => {
      calls.push(resourceId);
      const resource = resources.find((candidate) => candidate.id === resourceId)!;
      return {
        status: 'succeeded' as const, resourceKey: resource.resourceKey, companyId: 'company',
        totals: { fetched: 0, created: 0, updated: 0, unchanged: 0, claimed: 0, archived: 0,
          skippedAmbiguous: 0, skippedManual: 0, skippedArchived: 0, stale: 0, restored: 0,
          blocked: 0, secretBlocked: 0, missingDependency: 0, errors: 0 },
        conflicts: [], error: null,
      };
    }) };
    const prisma = {
      integrationSyncRun: { findUnique: jest.fn().mockResolvedValue({ id: ids.run, triggeredBy: ids.actor, integrationId: 'integration', integration: { createdBy: null, driver: 'breeze' } }) },
      integrationCompanyMapping: { findUnique: jest.fn().mockResolvedValue({ id: ids.mapping, companyId: 'company', integrationId: 'integration' }) },
      integrationResource: { findMany: jest.fn().mockResolvedValue(resources) },
    };
    const sync = {
      markMappingRunning: jest.fn(), mergeResourceResult: jest.fn(), closeRun: jest.fn(),
    };
    const worker = new IntegrationSyncMappingWorker(
      {} as never, {} as never, prisma as never, sync as never, runner as never,
      { log: jest.fn() } as never,
      { syncMapping: jest.fn() } as never,
      NO_PROFILE_FILL,
    );
    const handle = (worker as unknown as { handle(job: {
      data: unknown;
      attemptsMade?: number;
      opts?: { attempts?: number };
    }): Promise<unknown> }).handle.bind(worker);
    await handle({ data: {
      syncRunId: ids.run, integrationCompanyMappingId: ids.mapping,
      resourceId: ids.device, resourceIds: resources.map((resource) => resource.id),
      auditActorId: ids.actor,
    } });
    expect(calls.indexOf(ids.reservation)).toBeGreaterThan(calls.indexOf(ids.device));
    expect(calls.indexOf(ids.reservation)).toBeGreaterThan(calls.indexOf(ids.subnet));
    expect(calls.at(-1)).toBe(ids.relation);
    expect(runner.runMapping).toHaveBeenCalledWith(expect.objectContaining({ mode: 'incremental' }));
    expect(sync.mergeResourceResult).toHaveBeenCalledTimes(resources.length);
    expect(sync.closeRun).toHaveBeenCalledTimes(1);
  });

  it.each([
    [true, true],
    [false, false],
    [undefined, false],
  ])('passes acceptSourceChanges=%s from the run row (never the payload) as %s', async (stored, expected) => {
    const runId = '00000000-0000-0000-0000-000000000041';
    const mappingId = '00000000-0000-0000-0000-000000000042';
    const resourceId = '00000000-0000-0000-0000-000000000043';
    const runner = { runMapping: jest.fn().mockResolvedValue({
      status: 'succeeded', resourceKey: 'devices', companyId: 'company',
      totals: { ...totalsForWorker(), errors: 0 }, conflicts: [], error: null,
    }) };
    const prisma = {
      integrationSyncRun: { findUnique: jest.fn().mockResolvedValue({
        id: runId, triggeredBy: null, integrationId: 'integration', acceptSourceChanges: stored,
        integration: { createdBy: null },
      }) },
      integrationCompanyMapping: { findUnique: jest.fn().mockResolvedValue({
        id: mappingId, companyId: 'company', integrationId: 'integration',
      }) },
      integrationResource: { findMany: jest.fn().mockResolvedValue([
        { id: resourceId, resourceKey: 'devices', dependsOnResourceKeys: [] },
      ]) },
    };
    const worker = new IntegrationSyncMappingWorker(
      {} as never, {} as never, prisma as never,
      { markMappingRunning: jest.fn(), mergeResourceResult: jest.fn(), closeRun: jest.fn() } as never,
      runner as never,
      { log: jest.fn() } as never,
      { syncMapping: jest.fn() } as never,
      NO_PROFILE_FILL,
    );
    const handle = (worker as unknown as { handle(job: { data: unknown }): Promise<unknown> }).handle.bind(worker);
    await handle({ data: {
      syncRunId: runId, integrationCompanyMappingId: mappingId, resourceId,
      resourceIds: [resourceId], mode: 'full',
      // A forged payload flag has no effect.
      acceptSourceChanges: !expected,
    } });
    expect(runner.runMapping).toHaveBeenCalledWith(expect.objectContaining({ acceptSourceChanges: expected }));
    expect(prisma.integrationSyncRun.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ acceptSourceChanges: true }),
    }));
  });

  it('passes an explicit full run mode to every resource runner call', async () => {
    const runId = '00000000-0000-0000-0000-000000000021';
    const mappingId = '00000000-0000-0000-0000-000000000022';
    const resourceId = '00000000-0000-0000-0000-000000000023';
    const runner = { runMapping: jest.fn().mockResolvedValue({
      status: 'succeeded', resourceKey: 'devices', companyId: 'company',
      totals: { ...totalsForWorker(), errors: 0 }, conflicts: [], error: null,
    }) };
    const prisma = {
      integrationSyncRun: { findUnique: jest.fn().mockResolvedValue({
        id: runId, triggeredBy: null, integrationId: 'integration',
        integration: { createdBy: null },
      }) },
      integrationCompanyMapping: { findUnique: jest.fn().mockResolvedValue({
        id: mappingId, companyId: 'company', integrationId: 'integration',
      }) },
      integrationResource: { findMany: jest.fn().mockResolvedValue([
        { id: resourceId, resourceKey: 'devices', dependsOnResourceKeys: [] },
      ]) },
    };
    const sync = {
      markMappingRunning: jest.fn(), mergeResourceResult: jest.fn(), closeRun: jest.fn(),
    };
    const worker = new IntegrationSyncMappingWorker(
      {} as never, {} as never, prisma as never, sync as never, runner as never,
      { log: jest.fn() } as never,
      { syncMapping: jest.fn() } as never,
      NO_PROFILE_FILL,
    );
    const handle = (worker as unknown as { handle(job: {
      data: unknown;
      attemptsMade?: number;
      opts?: { attempts?: number };
    }): Promise<unknown> }).handle.bind(worker);

    await handle({ data: {
      syncRunId: runId, integrationCompanyMappingId: mappingId, resourceId,
      resourceIds: [resourceId], mode: 'full',
    } });
    expect(runner.runMapping).toHaveBeenCalledWith(expect.objectContaining({ mode: 'full' }));
  });

  it.each([
    ['real', false],
    ['dry-run', true],
  ] as const)('%s run still runs a dependent resource after its dependency failed, with no resource-wide gap', async (_label, dryRun) => {
    const runId = '00000000-0000-0000-0000-000000000031';
    const mappingId = '00000000-0000-0000-0000-000000000032';
    const deviceId = '00000000-0000-0000-0000-000000000033';
    const relationId = '00000000-0000-0000-0000-000000000034';
    const prisma = {
      integrationSyncRun: { findUnique: jest.fn().mockResolvedValue({
        id: runId, triggeredBy: null, integrationId: 'integration',
        integration: { createdBy: 'creator' },
      }) },
      integrationCompanyMapping: { findUnique: jest.fn().mockResolvedValue({
        id: mappingId, companyId: 'company', integrationId: 'integration',
      }) },
      integrationResource: { findMany: jest.fn().mockResolvedValue([
        { id: deviceId, resourceKey: 'devices', dependsOnResourceKeys: [] },
        { id: relationId, resourceKey: 'relations', dependsOnResourceKeys: ['devices'] },
      ]) },
      $transaction: jest.fn(),
    };
    const order: string[] = [];
    const runner = { runMapping: jest.fn(async ({ resourceId }: { resourceId: string }) => {
      order.push(resourceId);
      return resourceId === deviceId
        ? { status: 'failed', resourceKey: 'devices', companyId: 'company',
          totals: totalsForWorker(), conflicts: [], error: 'validation failed' }
        : { status: 'succeeded', resourceKey: 'relations', companyId: 'company',
          totals: totalsForWorker(), conflicts: [], error: null };
    }) };
    const sync = {
      markMappingRunning: jest.fn(), mergeResourceResult: jest.fn(), closeRun: jest.fn(),
    };
    const worker = new IntegrationSyncMappingWorker(
      {} as never, {} as never, prisma as never, sync as never, runner as never,
      { log: jest.fn() } as never,
      { syncMapping: jest.fn() } as never,
      NO_PROFILE_FILL,
    );
    const handle = (worker as unknown as { handle(job: {
      data: unknown; attemptsMade?: number; opts?: { attempts?: number };
    }): Promise<unknown> }).handle.bind(worker);

    await handle({ data: {
      syncRunId: runId, integrationCompanyMappingId: mappingId,
      resourceId: deviceId, resourceIds: [deviceId, relationId],
      dryRun,
    } });

    // The dependency order is kept; a failed parent does not skip the child.
    // A missing parent is a record gap the child's runner reports itself.
    expect(order).toEqual([deviceId, relationId]);
    expect(runner.runMapping).toHaveBeenCalledWith(expect.objectContaining({ resourceId: relationId, dryRun }));
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(sync.mergeResourceResult).toHaveBeenCalledWith(expect.objectContaining({
      resourceKey: 'relations', status: 'succeeded',
    }));
  });

  it('runs a resource whose dependency is disabled or not part of this run (issue 111)', async () => {
    const runId = '00000000-0000-0000-0000-000000000041';
    const mappingId = '00000000-0000-0000-0000-000000000042';
    const relationId = '00000000-0000-0000-0000-000000000043';
    const prisma = {
      integrationSyncRun: { findUnique: jest.fn().mockResolvedValue({
        id: runId, triggeredBy: null, integrationId: 'integration',
        integration: { createdBy: 'creator' },
      }) },
      integrationCompanyMapping: { findUnique: jest.fn().mockResolvedValue({
        id: mappingId, companyId: 'company', integrationId: 'integration',
      }) },
      // `custom-field-values` is disabled, so the run does not select it.
      integrationResource: { findMany: jest.fn().mockResolvedValue([
        { id: relationId, resourceKey: 'device-relationships', dependsOnResourceKeys: ['custom-field-values'] },
      ]) },
      $transaction: jest.fn(),
    };
    const runner = { runMapping: jest.fn().mockResolvedValue({
      status: 'succeeded', resourceKey: 'device-relationships', companyId: 'company',
      totals: totalsForWorker(), conflicts: [], error: null,
    }) };
    const sync = {
      markMappingRunning: jest.fn(), mergeResourceResult: jest.fn(), closeRun: jest.fn(),
    };
    const worker = new IntegrationSyncMappingWorker(
      {} as never, {} as never, prisma as never, sync as never, runner as never,
      { log: jest.fn() } as never,
      { syncMapping: jest.fn() } as never,
      NO_PROFILE_FILL,
    );
    const handle = (worker as unknown as { handle(job: {
      data: unknown; attemptsMade?: number; opts?: { attempts?: number };
    }): Promise<unknown> }).handle.bind(worker);

    await handle({ data: {
      syncRunId: runId, integrationCompanyMappingId: mappingId,
      resourceId: relationId, resourceIds: [relationId],
    } });

    expect(runner.runMapping).toHaveBeenCalledWith(expect.objectContaining({ resourceId: relationId }));
    expect(sync.mergeResourceResult).toHaveBeenCalledWith(expect.objectContaining({
      resourceKey: 'device-relationships', status: 'succeeded',
    }));
  });

  it('rethrows a hard resource failure after persisting and closing the mapping', async () => {
    const runId = '00000000-0000-0000-0000-000000000011';
    const mappingId = '00000000-0000-0000-0000-000000000012';
    const resourceId = '00000000-0000-0000-0000-000000000013';
    const resource = { id: resourceId, resourceKey: 'devices', dependsOnResourceKeys: [] };
    const prisma = {
      integrationSyncRun: { findUnique: jest.fn().mockResolvedValue({
        id: runId, triggeredBy: null, integrationId: 'integration',
        integration: { createdBy: 'creator' },
      }) },
      integrationCompanyMapping: { findUnique: jest.fn().mockResolvedValue({
        id: mappingId, companyId: 'company', integrationId: 'integration',
      }) },
      integrationResource: { findMany: jest.fn().mockResolvedValue([resource]) },
    };
    const failure = {
      status: 'failed' as const, resourceKey: 'devices', companyId: 'company', totals: totalsForWorker(),
      conflicts: [{ kind: 'driver_error' as const, externalId: '', message: 'transport failed' }],
      error: 'transport failed',
    };
    const sync = {
      markMappingRunning: jest.fn(), mergeResourceResult: jest.fn(), closeRun: jest.fn(),
      failMappingJob: jest.fn(),
    };
    const runner = { runMapping: jest.fn().mockResolvedValue(failure) };
    const worker = new IntegrationSyncMappingWorker(
      {} as never, {} as never, prisma as never, sync as never, runner as never,
      { log: jest.fn() } as never,
      { syncMapping: jest.fn() } as never,
      NO_PROFILE_FILL,
    );
    const handle = (worker as unknown as { handle(job: {
      data: unknown;
      attemptsMade?: number;
      opts?: { attempts?: number };
    }): Promise<unknown> }).handle.bind(worker);
    await expect(handle({ data: {
      syncRunId: runId, integrationCompanyMappingId: mappingId, resourceId,
      resourceIds: [resourceId],
    }, attemptsMade: 0, opts: { attempts: 3 } })).rejects.toThrow(/transport failed/);
    expect(sync.mergeResourceResult).not.toHaveBeenCalled();
    expect(sync.closeRun).not.toHaveBeenCalled();
    expect(sync.failMappingJob).not.toHaveBeenCalled();

    await expect(handle({ data: {
      syncRunId: runId, integrationCompanyMappingId: mappingId, resourceId,
      resourceIds: [resourceId],
    }, attemptsMade: 2, opts: { attempts: 3 } })).rejects.toThrow(/transport failed/);
    expect(runner.runMapping).toHaveBeenCalledWith(expect.objectContaining({ actorId: 'creator' }));
    expect(sync.mergeResourceResult).toHaveBeenCalledTimes(1);
    expect(sync.closeRun).toHaveBeenCalledTimes(1);
    expect(sync.failMappingJob).not.toHaveBeenCalled();

    runner.runMapping.mockRejectedValueOnce(new Error('unexpected preflight failure'));
    await expect(handle({ data: {
      syncRunId: runId, integrationCompanyMappingId: mappingId, resourceId,
      resourceIds: [resourceId],
    }, attemptsMade: 2, opts: { attempts: 3 } })).rejects.toThrow(/unexpected preflight/);
    expect(sync.failMappingJob).toHaveBeenCalledWith(expect.objectContaining({
      runId,
      mappingId,
      error: 'unexpected preflight failure',
    }));
  });
});

describe('IntegrationSyncMappingWorker legacy per-resource jobs', () => {
  // Jobs enqueued by a pre-DAG orchestrator (no `resourceIds`) survive an
  // upgrade in Redis and must drain under that generation's contract.
  const runId = '00000000-0000-0000-0000-000000000041';
  const mappingId = '00000000-0000-0000-0000-000000000042';
  const resourceId = '00000000-0000-0000-0000-000000000043';

  function build(overrides: {
    runner?: { runMapping: jest.Mock };
    resources?: unknown[];
    fanoutCount?: number;
  }) {
    const prisma = {
      integrationSyncRun: { findUnique: jest.fn().mockResolvedValue({
        id: runId, triggeredBy: null, integrationId: 'integration',
        integration: { createdBy: 'creator' },
      }) },
      integrationCompanyMapping: { findUnique: jest.fn().mockResolvedValue({
        id: mappingId, companyId: 'company', integrationId: 'integration',
      }) },
      integrationResource: {
        findMany: jest.fn().mockResolvedValue(overrides.resources ?? [
          { id: resourceId, resourceKey: 'devices', dependsOnResourceKeys: [] },
        ]),
        findFirst: jest.fn().mockResolvedValue({ resourceKey: 'devices' }),
        count: jest.fn().mockResolvedValue(overrides.fanoutCount ?? 1),
      },
      $transaction: jest.fn(),
    };
    const runner = overrides.runner ?? { runMapping: jest.fn().mockResolvedValue({
      status: 'succeeded', resourceKey: 'devices', companyId: 'company',
      totals: { ...totalsForWorker(), errors: 0 }, conflicts: [], error: null,
    }) };
    const sync = {
      markMappingRunning: jest.fn(), mergeResourceResult: jest.fn(), closeRun: jest.fn(),
      failMappingJob: jest.fn(),
    };
    const worker = new IntegrationSyncMappingWorker(
      {} as never, {} as never, prisma as never, sync as never, runner as never,
      { log: jest.fn() } as never,
      { syncMapping: jest.fn() } as never,
      NO_PROFILE_FILL,
    );
    const handle = (worker as unknown as { handle(job: {
      data: unknown; attemptsMade?: number; opts?: { attempts?: number };
    }): Promise<unknown> }).handle.bind(worker);
    return { prisma, runner, sync, handle };
  }

  it('runs a dep-carrying resource ungated and merges with the fan-out-wide count', async () => {
    const { runner, sync, handle } = build({
      resources: [
        // Deps point at siblings that run as independent legacy jobs (or were
        // backfilled by a post-upgrade driver refresh) — they must not gate.
        { id: resourceId, resourceKey: 'devices', dependsOnResourceKeys: ['companies'] },
      ],
      fanoutCount: 3,
    });

    await handle({ data: {
      syncRunId: runId, integrationCompanyMappingId: mappingId, resourceId,
    } });
    expect(runner.runMapping).toHaveBeenCalledWith(expect.objectContaining({
      resourceId, mode: 'incremental',
    }));
    expect(sync.mergeResourceResult).toHaveBeenCalledTimes(1);
    expect(sync.mergeResourceResult).toHaveBeenCalledWith(expect.objectContaining({
      resourceKey: 'devices', status: 'succeeded', expectedResources: 3,
    }));
    expect(sync.closeRun).toHaveBeenCalledTimes(1);
  });

  it('persists a final-attempt crash as that resource\'s failure, not the whole mapping\'s', async () => {
    const runner = { runMapping: jest.fn().mockRejectedValue(new Error('driver exploded')) };
    const { sync, handle } = build({ runner, fanoutCount: 2 });

    await expect(handle({ data: {
      syncRunId: runId, integrationCompanyMappingId: mappingId, resourceId,
    }, attemptsMade: 2, opts: { attempts: 3 } })).rejects.toThrow(/driver exploded/);
    expect(sync.failMappingJob).not.toHaveBeenCalled();
    expect(sync.mergeResourceResult).toHaveBeenCalledWith(expect.objectContaining({
      resourceKey: 'devices', status: 'failed', expectedResources: 2,
      error: 'driver exploded',
    }));
    expect(sync.closeRun).toHaveBeenCalledTimes(1);
  });

  it('skips a legacy job whose resource no longer exists instead of failing the mapping', async () => {
    const { runner, sync, handle } = build({ resources: [] });

    await expect(handle({ data: {
      syncRunId: runId, integrationCompanyMappingId: mappingId, resourceId,
    }, attemptsMade: 2, opts: { attempts: 3 } })).resolves.toBeNull();
    expect(runner.runMapping).not.toHaveBeenCalled();
    expect(sync.mergeResourceResult).not.toHaveBeenCalled();
    expect(sync.failMappingJob).not.toHaveBeenCalled();
  });
});

function totalsForWorker() {
  return {
    fetched: 0, created: 0, updated: 0, unchanged: 0, claimed: 0, archived: 0,
    skippedAmbiguous: 0, skippedManual: 0, skippedArchived: 0, stale: 0, restored: 0,
    blocked: 0, secretBlocked: 0, missingDependency: 0, errors: 1,
  };
}

/** A worker whose drivers report no company profile (the default for every test above). */
const NO_PROFILE_FILL = { supports: () => false, syncMapping: jest.fn() } as never;

describe('IntegrationSyncMappingWorker provider domains', () => {
  const runId = '00000000-0000-0000-0000-000000000041';
  const mappingId = '00000000-0000-0000-0000-000000000042';
  const resourceId = '00000000-0000-0000-0000-000000000043';

  function arrange(driver: string, syncMapping: jest.Mock) {
    const runner = { runMapping: jest.fn().mockResolvedValue({
      status: 'succeeded', resourceKey: 'users', companyId: 'company',
      totals: { ...totalsForWorker(), errors: 0 }, conflicts: [], error: null,
    }) };
    const prisma = {
      integrationSyncRun: { findUnique: jest.fn().mockResolvedValue({
        id: runId, triggeredBy: 'actor', integrationId: 'integration',
        integration: { createdBy: null, driver },
      }) },
      integrationCompanyMapping: { findUnique: jest.fn().mockResolvedValue({
        id: mappingId, companyId: 'company', integrationId: 'integration',
      }) },
      integrationResource: {
        findMany: jest.fn().mockResolvedValue([
          { id: resourceId, resourceKey: 'users', dependsOnResourceKeys: [] },
        ]),
        count: jest.fn().mockResolvedValue(1),
      },
    };
    const sync = { markMappingRunning: jest.fn(), mergeResourceResult: jest.fn(), closeRun: jest.fn() };
    const worker = new IntegrationSyncMappingWorker(
      {} as never, {} as never, prisma as never, sync as never, runner as never,
      { log: jest.fn() } as never,
      { syncMapping } as never,
      NO_PROFILE_FILL,
    );
    const handle = (worker as unknown as { handle(job: { data: unknown }): Promise<unknown> }).handle.bind(worker);
    return { handle, sync };
  }

  const job = (extra: Record<string, unknown> = {}) => ({ data: {
    syncRunId: runId, integrationCompanyMappingId: mappingId, resourceId,
    resourceIds: [resourceId], ...extra,
  } });

  it('syncs the mapping\'s domains once after the resources, for Google Workspace only', async () => {
    const syncMapping = jest.fn().mockResolvedValue({});
    await arrange('google-workspace', syncMapping).handle(job());
    expect(syncMapping).toHaveBeenCalledTimes(1);
    expect(syncMapping).toHaveBeenCalledWith(mappingId, 'actor');

    const other = jest.fn();
    await arrange('breeze', other).handle(job());
    expect(other).not.toHaveBeenCalled();
  });

  it('syncs Microsoft 365 domains the same way', async () => {
    const syncMapping = jest.fn().mockResolvedValue({});
    await arrange('microsoft-365', syncMapping).handle(job());
    expect(syncMapping).toHaveBeenCalledWith(mappingId, 'actor');
  });

  it('labels a failed Microsoft 365 domain sync warning with its provider', async () => {
    const syncMapping = jest.fn().mockRejectedValue(new Error('db detail'));
    const { handle, sync } = arrange('microsoft-365', syncMapping);
    await handle(job());
    const merged = sync.mergeResourceResult.mock.calls[0]![0] as { conflicts: Array<{ message: string }> };
    expect(merged.conflicts[0]!.message).toContain('Microsoft 365 domains were not synced');
  });

  it('skips the domain sync on a dry run and on legacy per-resource jobs', async () => {
    const syncMapping = jest.fn();
    await arrange('google-workspace', syncMapping).handle(job({ dryRun: true }));
    await arrange('google-workspace', syncMapping).handle({ data: {
      syncRunId: runId, integrationCompanyMappingId: mappingId, resourceId,
    } });
    expect(syncMapping).not.toHaveBeenCalled();
  });

  it('turns a domain sync failure into a run warning, not a failed mapping', async () => {
    const syncMapping = jest.fn().mockRejectedValue(new Error('db detail'));
    const { handle, sync } = arrange('google-workspace', syncMapping);
    await expect(handle(job())).resolves.toBeDefined();
    const merged = sync.mergeResourceResult.mock.calls[0]![0] as { status: string; conflicts: Array<{ message: string }> };
    expect(merged.status).toBe('succeeded');
    expect(merged.conflicts).toEqual([expect.objectContaining({ kind: 'validation_error' })]);
    expect(merged.conflicts[0]!.message).toContain('Google Workspace domains were not synced');
    expect(merged.conflicts[0]!.message).not.toContain('db detail');
  });
});

describe('IntegrationSyncMappingWorker company profile fill', () => {
  const runId = '00000000-0000-0000-0000-000000000051';
  const mappingId = '00000000-0000-0000-0000-000000000052';
  const resourceId = '00000000-0000-0000-0000-000000000053';

  function arrange(profile: { supports: jest.Mock; syncMapping: jest.Mock }) {
    const runner = { runMapping: jest.fn().mockResolvedValue({
      status: 'succeeded', resourceKey: 'users', companyId: 'company',
      totals: { ...totalsForWorker(), errors: 0 }, conflicts: [], error: null,
    }) };
    const prisma = {
      integrationSyncRun: { findUnique: jest.fn().mockResolvedValue({
        id: runId, triggeredBy: 'actor', integrationId: 'integration',
        integration: { createdBy: null, driver: 'halopsa' },
      }) },
      integrationCompanyMapping: { findUnique: jest.fn().mockResolvedValue({
        id: mappingId, companyId: 'company', integrationId: 'integration',
      }) },
      integrationResource: {
        findMany: jest.fn().mockResolvedValue([{ id: resourceId, resourceKey: 'users', dependsOnResourceKeys: [] }]),
        count: jest.fn().mockResolvedValue(1),
      },
    };
    const sync = { markMappingRunning: jest.fn(), mergeResourceResult: jest.fn(), closeRun: jest.fn() };
    const worker = new IntegrationSyncMappingWorker(
      {} as never, {} as never, prisma as never, sync as never, runner as never,
      { log: jest.fn() } as never,
      { syncMapping: jest.fn() } as never,
      profile as never,
    );
    const handle = (worker as unknown as { handle(job: { data: unknown }): Promise<unknown> }).handle.bind(worker);
    return { handle, sync };
  }

  const job = (extra: Record<string, unknown> = {}) => ({ data: {
    syncRunId: runId, integrationCompanyMappingId: mappingId, resourceId,
    resourceIds: [resourceId], ...extra,
  } });

  it('fills the company profile once after the resources for a driver that supports it', async () => {
    const profile = { supports: jest.fn().mockReturnValue(true), syncMapping: jest.fn().mockResolvedValue({ written: [], keptManual: [] }) };
    await arrange(profile).handle(job());
    expect(profile.syncMapping).toHaveBeenCalledTimes(1);
    expect(profile.syncMapping).toHaveBeenCalledWith(mappingId, 'actor');
  });

  it('never fills on a dry run or for drivers without a profile', async () => {
    const dry = { supports: jest.fn().mockReturnValue(true), syncMapping: jest.fn() };
    await arrange(dry).handle(job({ dryRun: true }));
    expect(dry.syncMapping).not.toHaveBeenCalled();
    const none = { supports: jest.fn().mockReturnValue(false), syncMapping: jest.fn() };
    await arrange(none).handle(job());
    expect(none.syncMapping).not.toHaveBeenCalled();
  });

  it('turns a failed fill into a run warning without internal detail', async () => {
    const profile = { supports: jest.fn().mockReturnValue(true), syncMapping: jest.fn().mockRejectedValue(new Error('db detail')) };
    const { handle, sync } = arrange(profile);
    await expect(handle(job())).resolves.toBeDefined();
    const merged = sync.mergeResourceResult.mock.calls[0]![0] as { status: string; conflicts: Array<{ message: string }> };
    expect(merged.status).toBe('succeeded');
    expect(merged.conflicts[0]!.message).toContain('Company details were not filled');
    expect(merged.conflicts[0]!.message).not.toContain('db detail');
  });
});
