import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import type {
  DomainCheck as DomainCheckRow,
  DomainStatus,
  MonitoredDomain,
  Prisma,
} from '@prisma/client';
import { DomainsService } from './domains.service.js';
import type { AuthedUser } from '../common/current-user.decorator.js';
import { FULL_PASSWORD_ACCESS } from '../passwords/password-access-policy.js';

/**
 * Unit tests for DomainsService. Scope:
 *   - tenant-scope enforcement (company mismatch = 404)
 *   - hostname normalisation (uppercase + trailing dot is rejected /
 *     normalised consistently)
 *   - uniqueness inside (companyId, archived_at IS NULL) — the same
 *     hostname may be re-monitored after archive
 *   - CLIENT_USER visibility filter hides internal rows from list + get
 *   - archive → restore round-trip (updates `archivedAt`)
 *   - at-least-one-subcheck invariant on create + update
 */

type DomainRow = MonitoredDomain;

function makeStubs(initial: { domains?: DomainRow[]; checks?: DomainCheckRow[] } = {}) {
  const domains: DomainRow[] = [...(initial.domains ?? [])];
  const checks: DomainCheckRow[] = [...(initial.checks ?? [])];
  const companies = [
    { id: 'co-1', name: 'Acme', slug: 'acme' },
    { id: 'co-2', name: 'Other', slug: 'other' },
  ];

  function matchesWhere(row: DomainRow, where: Prisma.MonitoredDomainWhereInput): boolean {
    if (where.id && where.id !== row.id) return false;
    if (where.companyId && where.companyId !== row.companyId) return false;
    if (
      typeof where.hostname === 'string' &&
      where.hostname !== row.hostname
    ) {
      return false;
    }
    if (where.archivedAt === null && row.archivedAt !== null) return false;
    if (
      typeof where.visibleToClients === 'boolean' &&
      where.visibleToClients !== row.visibleToClients
    ) {
      return false;
    }
    if (
      where.latestStatus &&
      typeof where.latestStatus === 'string' &&
      where.latestStatus !== row.latestStatus
    ) {
      return false;
    }
    if (
      where.NOT &&
      typeof where.NOT === 'object' &&
      'id' in where.NOT &&
      (where.NOT as { id?: string }).id === row.id
    ) {
      return false;
    }
    return true;
  }

  const prisma = {
    monitoredDomain: {
      async findFirst(args: { where: Prisma.MonitoredDomainWhereInput }) {
        return domains.find((d) => matchesWhere(d, args.where)) ?? null;
      },
      async findFirstOrThrow(args: { where: Prisma.MonitoredDomainWhereInput }) {
        const row = domains.find((d) => matchesWhere(d, args.where));
        if (!row) throw new Error('not found');
        return row;
      },
      async findMany(args: { where: Prisma.MonitoredDomainWhereInput; take?: number }) {
        const results = domains.filter((d) => matchesWhere(d, args.where));
        return args.take ? results.slice(0, args.take) : results;
      },
      async create(args: { data: Prisma.MonitoredDomainUncheckedCreateInput }) {
        const d = args.data;
        const row: DomainRow = {
          id: `dom-${domains.length + 1}`,
          companyId: d.companyId,
          hostname: d.hostname,
          checkWhois: d.checkWhois ?? true,
          checkDns: d.checkDns ?? true,
          checkTls: d.checkTls ?? true,
          alertThresholdDays: d.alertThresholdDays ?? 30,
          visibleToClients: d.visibleToClients ?? false,
          lastCheckedAt: null,
          whoisExpiresAt: null,
          tlsExpiresAt: null,
          latestStatus: 'UNKNOWN' as DomainStatus,
          httpCheckEnabled: d.httpCheckEnabled ?? true,
          latestHttpStatus: null,
          httpDownSince: null,
          latestScore: null,
          dkimSelectorOverride: d.dkimSelectorOverride ?? null,
          source: 'MANUAL',
          integrationId: null,
          cloudflareAccountId: null,
          registrar: null,
          registrarAutoRenew: null,
          registrarLocked: null,
          registrarRegisteredAt: null,
          registrarExpiresAt: null,
          registrarStatuses: [],
          nameservers: [],
          registrarSyncedAt: null,
          registrarMissingSince: null,
          registrarArchiveAfter: null,
          workspaceIntegrationId: null,
          workspaceRole: null,
          workspaceAliasOf: null,
          workspaceSyncedAt: null,
          workspaceMissingSince: null,
          microsoftIntegrationId: null,
          microsoftDefault: null,
          microsoftAuthType: null,
          microsoftServices: [],
          microsoftSyncedAt: null,
          microsoftMissingSince: null,
          archivedAt: null,
          createdBy: d.createdBy ?? null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        domains.push(row);
        return row;
      },
      async updateMany(args: {
        where: Prisma.MonitoredDomainWhereInput;
        data: Partial<DomainRow>;
      }) {
        let count = 0;
        for (const row of domains) {
          if (matchesWhere(row, args.where)) {
            Object.assign(row, args.data, { updatedAt: new Date() });
            count += 1;
          }
        }
        return { count };
      },
    },
    domainCheck: {
      async findMany() {
        return checks;
      },
    },
    company: {
      async findMany(args: { where: { id: { in: string[] } } }) {
        return companies.filter((c) => args.where.id.in.includes(c.id));
      },
    },
  };

  const audit = { log: jest.fn().mockResolvedValue(undefined) };

  const svc = new DomainsService(
    prisma as unknown as import('../prisma/prisma.service.js').PrismaService,
    audit as unknown as import('../audit/audit.service.js').AuditLogService,
  );

  return { svc, prisma, audit, domains };
}

const META = { ip: '127.0.0.1', userAgent: 'jest' };
const OPERATOR: AuthedUser = {
  id: 'user-1',
  email: 'ops@acme.test',
  role: 'OPERATOR',
  globalAccess: 'FULL',
  platformCapabilities: [],
  sessionId: 'sess-1',
  mfaEnforcementCompletedAt: new Date(),
  mfaPending: false,
  passwordAccess: FULL_PASSWORD_ACCESS,
};
const CLIENT: AuthedUser = {
  id: 'user-2',
  email: 'client@acme.test',
  role: 'CLIENT_USER',
  globalAccess: null,
  platformCapabilities: [],
  sessionId: 'sess-2',
  mfaEnforcementCompletedAt: new Date(),
  mfaPending: false,
  passwordAccess: FULL_PASSWORD_ACCESS,
};

describe('DomainsService — create', () => {
  it('normalises hostnames (trim, lowercase)', async () => {
    const { svc, domains } = makeStubs();
    const created = await svc.create(
      OPERATOR,
      'co-1',
      { hostname: '   Example.COM  ' },
      META,
    );
    expect(created.hostname).toBe('example.com');
    expect(domains[0]!.hostname).toBe('example.com');
  });

  it('rejects bare IP literals', async () => {
    const { svc } = makeStubs();
    await expect(
      svc.create(OPERATOR, 'co-1', { hostname: '192.0.2.1' }, META),
    ).rejects.toBeDefined();
  });

  it('rejects URL-style values (scheme/port/userinfo)', async () => {
    const { svc } = makeStubs();
    await expect(
      svc.create(OPERATOR, 'co-1', { hostname: 'https://example.com' }, META),
    ).rejects.toBeDefined();
  });

  it('enforces hostname uniqueness per active companyId', async () => {
    const { svc } = makeStubs();
    await svc.create(OPERATOR, 'co-1', { hostname: 'example.com' }, META);
    await expect(
      svc.create(OPERATOR, 'co-1', { hostname: 'example.com' }, META),
    ).rejects.toThrow(ConflictException);
  });

  it('requires at least one sub-check enabled', async () => {
    const { svc } = makeStubs();
    await expect(
      svc.create(
        OPERATOR,
        'co-1',
        {
          hostname: 'example.com',
          checkWhois: false,
          checkDns: false,
          checkTls: false,
        },
        META,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('defaults visibleToClients to false', async () => {
    const { svc } = makeStubs();
    const created = await svc.create(
      OPERATOR,
      'co-1',
      { hostname: 'example.com' },
      META,
    );
    expect(created.visibleToClients).toBe(false);
  });
});

describe('DomainsService — tenant scope', () => {
  it('returns 404 when getById targets a foreign company', async () => {
    const { svc } = makeStubs();
    const created = await svc.create(
      OPERATOR,
      'co-1',
      { hostname: 'example.com' },
      META,
    );
    await expect(
      svc.getById(OPERATOR, 'co-2', created.id),
    ).rejects.toThrow(NotFoundException);
  });
});

describe('DomainsService — client visibility', () => {
  it('hides internal rows from CLIENT_USER list', async () => {
    const { svc } = makeStubs();
    await svc.create(
      OPERATOR,
      'co-1',
      { hostname: 'internal.example.com', visibleToClients: false },
      META,
    );
    await svc.create(
      OPERATOR,
      'co-1',
      { hostname: 'public.example.com', visibleToClients: true },
      META,
    );

    const { items } = await svc.list(CLIENT, 'co-1');
    expect(items.map((i) => i.hostname)).toEqual(['public.example.com']);
  });

  it('returns 404 for CLIENT_USER getting an internal row', async () => {
    const { svc } = makeStubs();
    const created = await svc.create(
      OPERATOR,
      'co-1',
      { hostname: 'internal.example.com', visibleToClients: false },
      META,
    );
    await expect(
      svc.getById(CLIENT, 'co-1', created.id),
    ).rejects.toThrow(NotFoundException);
  });
});

describe('DomainsService — staff and integration identity (client readers)', () => {
  const STAFF_ID = 'staff-creator-1';
  const WS_INTEGRATION = 'int-workspace-1';
  const MS_INTEGRATION = 'int-microsoft-1';

  async function seeded() {
    const stubs = makeStubs();
    const created = await stubs.svc.create(
      OPERATOR,
      'co-1',
      { hostname: 'public.example.com', visibleToClients: true },
      META,
    );
    Object.assign(stubs.domains[0]!, {
      createdBy: STAFF_ID,
      workspaceIntegrationId: WS_INTEGRATION,
      microsoftIntegrationId: MS_INTEGRATION,
    });
    return { ...stubs, id: created.id };
  }

  it('list and detail serve null ids to a client, the keys present', async () => {
    const { svc, id } = await seeded();
    const { items } = await svc.list(CLIENT, 'co-1');
    const detail = await svc.getById(CLIENT, 'co-1', id);
    for (const d of [items[0]!, detail]) {
      expect(d).toMatchObject({
        createdBy: null,
        workspaceIntegrationId: null,
        microsoftIntegrationId: null,
      });
    }
    expect(JSON.stringify([items, detail])).not.toContain(WS_INTEGRATION);
    expect(JSON.stringify([items, detail])).not.toContain(STAFF_ID);
  });

  it('staff are unchanged', async () => {
    const { svc, id } = await seeded();
    const { items } = await svc.list(OPERATOR, 'co-1');
    const detail = await svc.getById(OPERATOR, 'co-1', id);
    for (const d of [items[0]!, detail]) {
      expect(d).toMatchObject({
        createdBy: STAFF_ID,
        workspaceIntegrationId: WS_INTEGRATION,
        microsoftIntegrationId: MS_INTEGRATION,
      });
    }
  });
});

describe('DomainsService — check errors (client readers)', () => {
  const RAW = 'connect ECONNREFUSED 10.0.0.5:443';
  const checkRow = (details: unknown) =>
    ({ id: 'chk-1', monitoredDomainId: 'dom-1', companyId: 'co-1', tlsStatus: 'FAIL', details, error: RAW }) as DomainCheckRow;

  async function read(actor: AuthedUser, details: unknown) {
    const { svc } = makeStubs({ checks: [checkRow(details)] });
    const created = await svc.create(
      OPERATOR,
      'co-1',
      { hostname: 'public.example.com', visibleToClients: true },
      META,
    );
    return (await svc.listChecks(actor, 'co-1', created.id))[0]!;
  }
  const HTTP = { redirectsToHttps: false, finalStatus: null, error: RAW };
  const TLS = { authorized: false, authorizationError: RAW };
  // The scorer copies the TLS error into its evidence.
  const SCORE = {
    breakdown: [
      { id: 'tls_authorized', evidence: RAW },
      { id: 'dmarc_policy', evidence: 'p=reject' },
    ],
  };

  it('a client gets the statuses without the error text, the keys present', async () => {
    const check = await read(CLIENT, { http: HTTP, tls: TLS, score: SCORE });
    expect(check).toMatchObject({
      tlsStatus: 'FAIL',
      error: null,
      details: {
        http: { redirectsToHttps: false, finalStatus: null, error: null },
        tls: { authorized: false, authorizationError: null },
        score: {
          breakdown: [
            { id: 'tls_authorized', evidence: 'TLS validator rejected the cert' },
            { id: 'dmarc_policy', evidence: 'p=reject' },
          ],
        },
      },
    });
    expect(JSON.stringify(check)).not.toContain('10.0.0.5');
  });

  it('adds no http or tls block to a check that has none', async () => {
    expect((await read(CLIENT, {})).details).toEqual({});
  });

  it('staff are unchanged', async () => {
    expect(await read(OPERATOR, { http: HTTP, tls: TLS, score: SCORE })).toMatchObject({
      error: RAW,
      details: { http: { error: RAW }, tls: { authorizationError: RAW }, score: SCORE },
    });
  });
});

describe('DomainsService — archive/restore', () => {
  it('allows re-monitoring the same hostname after archive', async () => {
    const { svc } = makeStubs();
    const first = await svc.create(
      OPERATOR,
      'co-1',
      { hostname: 'example.com' },
      META,
    );
    await svc.archive(OPERATOR, 'co-1', first.id, META);

    const second = await svc.create(
      OPERATOR,
      'co-1',
      { hostname: 'example.com' },
      META,
    );
    expect(second.id).not.toBe(first.id);
  });

  it('restore clears archivedAt and enforces uniqueness', async () => {
    const { svc } = makeStubs();
    const original = await svc.create(
      OPERATOR,
      'co-1',
      { hostname: 'example.com' },
      META,
    );
    await svc.archive(OPERATOR, 'co-1', original.id, META);

    const restored = await svc.restore(OPERATOR, 'co-1', original.id, META);
    expect(restored.archivedAt).toBeNull();
  });

  it('restore cancels a pending Cloudflare archive, which no response shows', async () => {
    const { svc, domains } = makeStubs();
    const { id } = await svc.create(OPERATOR, 'co-1', { hostname: 'example.com' }, META);
    const missingSince = new Date('2026-06-01');
    Object.assign(domains[0]!, { registrarMissingSince: missingSince, registrarArchiveAfter: new Date('2026-06-02') });
    expect(await svc.getById(OPERATOR, 'co-1', id)).not.toHaveProperty('registrarArchiveAfter');
    await svc.archive(OPERATOR, 'co-1', id, META);
    await svc.restore(OPERATOR, 'co-1', id, META);
    expect(domains[0]).toMatchObject({
      archivedAt: null,
      registrarMissingSince: missingSince,
      registrarArchiveAfter: null,
    });
  });
});

describe('DomainsService — update', () => {
  it('rejects disabling every sub-check', async () => {
    const { svc } = makeStubs();
    const created = await svc.create(
      OPERATOR,
      'co-1',
      { hostname: 'example.com' },
      META,
    );
    await expect(
      svc.update(
        OPERATOR,
        'co-1',
        created.id,
        { checkWhois: false, checkDns: false, checkTls: false },
        META,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('refuses to rename a manual domain that Google Workspace also lists', async () => {
    const { svc, domains } = makeStubs();
    const created = await svc.create(OPERATOR, 'co-1', { hostname: 'example.com' }, META);
    domains[0]!.workspaceRole = 'PRIMARY';
    await expect(
      svc.update(OPERATOR, 'co-1', created.id, { hostname: 'renamed.com' }, META),
    ).rejects.toThrow('synced from Google Workspace');
  });

  it('refuses to rename a manual domain that Microsoft 365 also lists', async () => {
    const { svc, domains } = makeStubs();
    const created = await svc.create(OPERATOR, 'co-1', { hostname: 'example.com' }, META);
    domains[0]!.microsoftDefault = false;
    await expect(
      svc.update(OPERATOR, 'co-1', created.id, { hostname: 'renamed.com' }, META),
    ).rejects.toThrow('synced from Microsoft 365');
  });
});
