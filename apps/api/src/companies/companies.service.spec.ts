import { BadRequestException, ConflictException } from '@nestjs/common';
import { CompaniesService } from './companies.service.js';
import {
  getTenantContext,
  runWithTenantContext,
  type TenantContext,
} from '@weavestream/shared/server';
import type { AuthedUser } from '../common/current-user.decorator.js';
import { assertTenantScope } from '../prisma/tenant-scoped-models.js';
import { FULL_PASSWORD_ACCESS } from '../passwords/password-access-policy.js';

/**
 * Phase 9a service coverage. These are pure unit tests backed by
 * hand-mocked `Prisma`, `Audit`, and storage collaborators. We focus
 * on the branches that are purely business logic and don't touch the
 * DB in a meaningful way:
 *
 *   - cycle detection when setting a parent company
 *   - self-parent rejection
 *   - cross-tenant guard on logo uploads
 *   - diff-based audit writes (no-op updates produce no audit row)
 *   - website normalisation
 */

const ACTOR: AuthedUser = {
  id: 'actor-1',
  role: 'SUPER_ADMIN',
  globalAccess: null,
  platformCapabilities: [],
  email: 'a@x',
  sessionId: 's-1',
  mfaEnforcementCompletedAt: new Date(),
  mfaPending: false,
  passwordAccess: FULL_PASSWORD_ACCESS,
};

const META = { ip: '127.0.0.1', userAgent: 'jest' };

type CompanyRow = Record<string, unknown> & {
  id: string;
  name: string;
  slug: string;
  parentCompanyId: string | null;
  archivedAt: Date | null;
};

function makeCompany(overrides: Partial<CompanyRow> = {}): CompanyRow {
  return {
    id: overrides.id ?? 'c-1',
    name: 'Acme',
    slug: 'acme',
    notes: null,
    quickNotes: null,
    archivedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    type: 'CLIENT',
    parentCompanyId: null,
    logoUploadId: null,
    contactName: null,
    contactTitle: null,
    contactEmail: null,
    contactPhone: null,
    generalEmail: null,
    phone: null,
    fax: null,
    website: null,
    addressLine1: null,
    addressLine2: null,
    city: null,
    region: null,
    postalCode: null,
    country: null,
    stickyNoteText: null,
    stickyNoteSeverity: null,
    ...overrides,
  };
}

function makePrisma(companies: Record<string, CompanyRow> = {}) {
  return {
    company: {
      findUnique: jest.fn(({ where }: { where: { id?: string; slug?: string } }) => {
        if (where.id) return Promise.resolve(companies[where.id] ?? null);
        if (where.slug) {
          return Promise.resolve(
            Object.values(companies).find((c) => c.slug === where.slug) ?? null,
          );
        }
        return Promise.resolve(null);
      }),
      update: jest.fn(({ where, data }: { where: { id: string }; data: Partial<CompanyRow> }) => {
        const next = { ...companies[where.id]!, ...data };
        companies[where.id] = next;
        return Promise.resolve(next);
      }),
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
    membership: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    starredCompany: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    upload: {
      findFirst: jest.fn().mockResolvedValue(null),
    },
  };
}

function makeAudit() {
  return {
    log: jest.fn().mockResolvedValue(undefined),
    logChange: jest.fn().mockResolvedValue(undefined),
  };
}

function makeCache() {
  return { invalidateMany: jest.fn().mockResolvedValue(undefined) };
}

describe('CompaniesService list visibility', () => {
  const MEMBER: AuthedUser = {
    ...ACTOR,
    role: 'CLIENT_USER',
    globalAccess: null,
  };

  /** The `where` the service handed to `membership.findMany`. */
  function membershipWhere(prisma: ReturnType<typeof makePrisma>) {
    return prisma.membership.findMany.mock.calls[0]![0]!.where as {
      userId: string;
      revokedAt: null;
      OR?: unknown[];
    };
  }

  it('excludes expired memberships from the membership branch', async () => {
    // The resolver (`resolveEffectiveAccess`) only counts a membership
    // while `expiresAt` is null or in the future. If this query drifts
    // back to `revokedAt`-only, an expired member sees companies that
    // `company.read` would deny on the very next request.
    const prisma = makePrisma();
    const svc = new CompaniesService(
      prisma as never,
      makeAudit() as never,
      makeCache() as never,
    );

    await svc.list(MEMBER);

    const where = membershipWhere(prisma);
    expect(where.userId).toBe(MEMBER.id);
    expect(where.revokedAt).toBeNull();
    // `null` expiry OR a future expiry — strict `gt`, mirroring the
    // resolver's `expiresAt > now`.
    expect(where.OR).toEqual([
      { expiresAt: null },
      { expiresAt: { gt: expect.any(Date) } },
    ]);
  });

  it('returns nothing when every membership has lapsed', async () => {
    const prisma = makePrisma();
    // Prisma applies the predicate; the lapsed row simply isn't returned.
    prisma.membership.findMany.mockResolvedValue([]);
    const svc = new CompaniesService(
      prisma as never,
      makeAudit() as never,
      makeCache() as never,
    );

    await expect(svc.list(MEMBER)).resolves.toEqual({
      items: [],
      nextCursor: null,
    });
    expect(prisma.company.findMany).not.toHaveBeenCalled();
  });

  it('still scopes to the surviving memberships', async () => {
    const prisma = makePrisma();
    prisma.membership.findMany.mockResolvedValue([{ companyId: 'c-live' }]);
    const svc = new CompaniesService(
      prisma as never,
      makeAudit() as never,
      makeCache() as never,
    );

    await svc.list(MEMBER);

    const where = prisma.company.findMany.mock.calls[0]![0]!.where as {
      id?: { in?: string[] };
    };
    expect(where.id?.in).toEqual(['c-live']);
  });

  it('never consults memberships for an operator with global access', async () => {
    // WS-016: expiry reverts to `globalAccess`, so an operator with
    // non-NONE global access must not be narrowed by this branch at all.
    const prisma = makePrisma();
    const svc = new CompaniesService(
      prisma as never,
      makeAudit() as never,
      makeCache() as never,
    );

    await svc.list({ ...MEMBER, role: 'OPERATOR', globalAccess: 'READONLY' });

    expect(prisma.membership.findMany).not.toHaveBeenCalled();
  });

  it('never consults memberships for a super admin', async () => {
    const prisma = makePrisma();
    const svc = new CompaniesService(
      prisma as never,
      makeAudit() as never,
      makeCache() as never,
    );

    await svc.list(ACTOR);

    expect(prisma.membership.findMany).not.toHaveBeenCalled();
  });
});

describe('CompaniesService parent hierarchy', () => {
  it('rejects self-parent', async () => {
    const companies = { a: makeCompany({ id: 'a' }) };
    const prisma = makePrisma(companies);
    const svc = new CompaniesService(
      prisma as never,
      makeAudit() as never,
      makeCache() as never,
    );

    await expect(
      svc.update(ACTOR, 'a', { parentCompanyId: 'a' }, META),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects an unknown parent id', async () => {
    const companies = { a: makeCompany({ id: 'a' }) };
    const prisma = makePrisma(companies);
    const svc = new CompaniesService(
      prisma as never,
      makeAudit() as never,
      makeCache() as never,
    );

    await expect(
      svc.update(ACTOR, 'a', { parentCompanyId: 'ghost' }, META),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects an assignment that would introduce a cycle', async () => {
    // Topology: a → b → c. If we try to parent `a` under `c`, the chain
    // c → a → b → c loops back to itself.
    const companies = {
      a: makeCompany({ id: 'a', parentCompanyId: null }),
      b: makeCompany({ id: 'b', parentCompanyId: 'a' }),
      c: makeCompany({ id: 'c', parentCompanyId: 'b' }),
    };
    const prisma = makePrisma(companies);
    const svc = new CompaniesService(
      prisma as never,
      makeAudit() as never,
      makeCache() as never,
    );

    await expect(
      svc.update(ACTOR, 'a', { parentCompanyId: 'c' }, META),
    ).rejects.toThrow(/circular hierarchy/i);
  });

  it('allows a legitimate parent assignment', async () => {
    const companies = {
      a: makeCompany({ id: 'a' }),
      b: makeCompany({ id: 'b' }),
    };
    const prisma = makePrisma(companies);
    const audit = makeAudit();
    const svc = new CompaniesService(
      prisma as never,
      audit as never,
      makeCache() as never,
    );

    const out = await svc.update(ACTOR, 'b', { parentCompanyId: 'a' }, META);
    expect(out.parentCompanyId).toBe('a');
    expect(audit.logChange).toHaveBeenCalledTimes(1);
  });

  it('lists every direct child, bounded, without an access or archive filter', async () => {
    // The list must agree with `childrenCount`, which counts every
    // child — so the query filters on the parent edge and nothing else.
    const prisma = makePrisma();
    const child = { id: 'b', name: 'Branch', slug: 'branch', archivedAt: null };
    prisma.company.findMany.mockResolvedValueOnce([child]);
    const svc = new CompaniesService(
      prisma as never,
      makeAudit() as never,
      makeCache() as never,
    );

    await expect(svc.listChildren(ACTOR, 'a')).resolves.toEqual({ items: [child] });
    expect(prisma.company.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { parentCompanyId: 'a' },
        select: { id: true, name: true, slug: true, archivedAt: true },
        take: 500,
      }),
    );
  });

  it('gives a client user no parent and no children', async () => {
    const parent = { id: 'p', name: 'Other tenant', slug: 'other', archivedAt: null };
    const prisma = makePrisma({
      a: makeCompany({ id: 'a', parentCompanyId: 'p', parent, _count: { memberships: 1 } }),
    });
    prisma.company.count.mockResolvedValue(2);
    Object.assign(prisma.starredCompany, { findUnique: jest.fn().mockResolvedValue(null) });
    const svc = new CompaniesService(prisma as never, makeAudit() as never, makeCache() as never);
    const client: AuthedUser = { ...ACTOR, role: 'CLIENT_USER' };

    expect(await svc.get(client, 'a')).toMatchObject({
      parentCompanyId: null,
      parent: null,
      childrenCount: 0,
    });
    await expect(svc.listChildren(client, 'a')).resolves.toEqual({ items: [] });
    expect(prisma.company.findMany).not.toHaveBeenCalled();
    expect(await svc.get(ACTOR, 'a')).toMatchObject({ parentCompanyId: 'p', parent, childrenCount: 2 });
  });
});

describe('CompaniesService logo guard', () => {
  function setup(upload: null | { companyId: string; isImage: boolean; deletedAt: Date | null }) {
    const companies = { c1: makeCompany({ id: 'c1' }) };
    const prisma = makePrisma(companies);
    // Runs the real tenant guard under the active context, and only
    // returns the row when the query's company filter can see it.
    prisma.upload.findFirst.mockImplementation(
      async (args: { where: { companyId?: string } }) => {
        const ctx = getTenantContext();
        if (ctx) assertTenantScope({ model: 'Upload', action: 'findFirst', args }, ctx);
        if (upload === null || args.where.companyId !== upload.companyId) return null;
        return { id: 'u-1', isImage: upload.isImage, deletedAt: upload.deletedAt };
      },
    );
    return {
      prisma,
      svc: new CompaniesService(
        prisma as never,
        makeAudit() as never,
        makeCache() as never,
      ),
    };
  }

  it('rejects a logo upload that belongs to another tenant', async () => {
    const { svc } = setup({ companyId: 'other', isImage: true, deletedAt: null });
    await expect(
      svc.update(ACTOR, 'c1', { logoUploadId: 'u-1' }, META),
    ).rejects.toThrow(/not found/i);
  });

  it('lets a COMPANY_MANAGE holder with no membership set the logo', async () => {
    // `company.manage` is a global capability. Before the scoped read,
    // the tenant middleware rejected the unscoped upload lookup (500).
    const { svc } = setup({ companyId: 'c1', isImage: true, deletedAt: null });
    const tenant: TenantContext = {
      userId: 'op-1',
      role: 'OPERATOR',
      email: 'op@x',
      allowedCompanyIds: [],
      isSuperAdmin: false,
      globalAccess: 'NONE',
      requestId: 'req-1',
      ip: META.ip,
      userAgent: META.userAgent,
    };
    const out = await runWithTenantContext(tenant, () =>
      svc.update(ACTOR, 'c1', { logoUploadId: 'u-1' }, META),
    );
    expect(out.logoUploadId).toBe('u-1');
  });

  it('rejects non-image uploads', async () => {
    const { svc } = setup({ companyId: 'c1', isImage: false, deletedAt: null });
    await expect(
      svc.update(ACTOR, 'c1', { logoUploadId: 'u-1' }, META),
    ).rejects.toThrow(/must be an image/i);
  });

  it('rejects soft-deleted uploads', async () => {
    const { svc } = setup({
      companyId: 'c1',
      isImage: true,
      deletedAt: new Date(),
    });
    await expect(
      svc.update(ACTOR, 'c1', { logoUploadId: 'u-1' }, META),
    ).rejects.toThrow(/not found/i);
  });

  it('accepts a valid same-tenant image upload', async () => {
    const { svc } = setup({ companyId: 'c1', isImage: true, deletedAt: null });
    const out = await svc.update(ACTOR, 'c1', { logoUploadId: 'u-1' }, META);
    expect(out.logoUploadId).toBe('u-1');
  });

  it('accepts clearing the logo (null)', async () => {
    const companies = { c1: makeCompany({ id: 'c1', logoUploadId: 'u-1' as never }) };
    const prisma = makePrisma(companies);
    const svc = new CompaniesService(
      prisma as never,
      makeAudit() as never,
      makeCache() as never,
    );
    const out = await svc.update(ACTOR, 'c1', { logoUploadId: null }, META);
    expect(out.logoUploadId).toBeNull();
  });
});

describe('CompaniesService slug uniqueness', () => {
  it('throws ConflictException when the new slug is taken', async () => {
    const companies = {
      a: makeCompany({ id: 'a', slug: 'a' }),
      b: makeCompany({ id: 'b', slug: 'b' }),
    };
    const prisma = makePrisma(companies);
    const svc = new CompaniesService(
      prisma as never,
      makeAudit() as never,
      makeCache() as never,
    );

    await expect(
      svc.update(ACTOR, 'a', { slug: 'b' }, META),
    ).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('CompaniesService sticky note reconciliation', () => {
  it('defaults severity to INFO when text is set without one', async () => {
    const companies = { c: makeCompany({ id: 'c' }) };
    const prisma = makePrisma(companies);
    const svc = new CompaniesService(
      prisma as never,
      makeAudit() as never,
      makeCache() as never,
    );

    const out = await svc.update(
      ACTOR,
      'c',
      { stickyNoteText: 'heads up' },
      META,
    );
    expect(out.stickyNoteText).toBe('heads up');
    expect(out.stickyNoteSeverity).toBe('INFO');
  });

  it('clears severity when text is cleared', async () => {
    const companies = {
      c: makeCompany({
        id: 'c',
        stickyNoteText: 'old' as never,
        stickyNoteSeverity: 'WARN' as never,
      }),
    };
    const prisma = makePrisma(companies);
    const svc = new CompaniesService(
      prisma as never,
      makeAudit() as never,
      makeCache() as never,
    );

    const out = await svc.update(
      ACTOR,
      'c',
      { stickyNoteText: null },
      META,
    );
    expect(out.stickyNoteText).toBeNull();
    expect(out.stickyNoteSeverity).toBeNull();
  });

  it('honours an explicit severity', async () => {
    const companies = { c: makeCompany({ id: 'c' }) };
    const prisma = makePrisma(companies);
    const svc = new CompaniesService(
      prisma as never,
      makeAudit() as never,
      makeCache() as never,
    );

    const out = await svc.update(
      ACTOR,
      'c',
      { stickyNoteText: 'urgent', stickyNoteSeverity: 'CRITICAL' },
      META,
    );
    expect(out.stickyNoteSeverity).toBe('CRITICAL');
  });

  it('leaves an existing severity alone when only the text is updated', async () => {
    const companies = {
      c: makeCompany({
        id: 'c',
        stickyNoteText: 'old' as never,
        stickyNoteSeverity: 'WARN' as never,
      }),
    };
    const prisma = makePrisma(companies);
    const svc = new CompaniesService(
      prisma as never,
      makeAudit() as never,
      makeCache() as never,
    );

    const out = await svc.update(
      ACTOR,
      'c',
      { stickyNoteText: 'new text' },
      META,
    );
    expect(out.stickyNoteText).toBe('new text');
    expect(out.stickyNoteSeverity).toBe('WARN');
  });
});

describe('CompaniesService website normalisation', () => {
  it('prepends https:// to a bare hostname', async () => {
    const companies = { c: makeCompany({ id: 'c' }) };
    const prisma = makePrisma(companies);
    const svc = new CompaniesService(
      prisma as never,
      makeAudit() as never,
      makeCache() as never,
    );

    const out = await svc.update(ACTOR, 'c', { website: 'example.com' }, META);
    expect(out.website).toBe('https://example.com');
  });

  it('leaves a full URL untouched', async () => {
    const companies = { c: makeCompany({ id: 'c' }) };
    const prisma = makePrisma(companies);
    const svc = new CompaniesService(
      prisma as never,
      makeAudit() as never,
      makeCache() as never,
    );

    const out = await svc.update(
      ACTOR,
      'c',
      { website: 'https://example.com/path' },
      META,
    );
    expect(out.website).toBe('https://example.com/path');
  });
});

describe('CompaniesService staff-only fields', () => {
  const CLIENT: AuthedUser = { ...ACTOR, id: 'client-1', role: 'CLIENT_USER' };
  const STAFF_ONLY = {
    notes: 'Internal: owes us money',
    quickNotes: 'Call before visiting',
    stickyNoteText: 'Do not discuss the renewal',
    stickyNoteSeverity: 'WARN',
    createdBy: 'staff-user-1',
  };

  function setup(extra: Record<string, unknown> = {}) {
    const row = makeCompany({
      id: 'c-1',
      contactName: 'Pat Contact',
      contactEmail: 'pat@client.example',
      addressLine1: '1 High Street',
      city: 'Leeds',
      ...STAFF_ONLY,
      ...extra,
    });
    const prisma = makePrisma({ 'c-1': row });
    prisma.company.findMany.mockResolvedValue([{ ...row, _count: { memberships: 1 }, logoUpload: null }]);
    prisma.membership.findMany.mockResolvedValue([{ companyId: 'c-1' }]);
    (prisma as unknown as Record<string, unknown>).starredCompany = {
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn().mockResolvedValue(null),
    };
    (prisma.company.findUnique as jest.Mock).mockImplementation(() =>
      Promise.resolve({ ...row, _count: { memberships: 1 }, logoUpload: null, parent: null }),
    );
    const svc = new CompaniesService(prisma as never, makeAudit() as never, makeCache() as never);
    return { svc };
  }

  it('get: a client reader gets null staff fields and keeps contact and address', async () => {
    const { svc } = setup();
    const out = await svc.get(CLIENT, 'c-1');
    expect(out).toMatchObject({
      notes: null,
      quickNotes: null,
      stickyNoteText: null,
      stickyNoteSeverity: null,
      createdBy: null,
      contactName: 'Pat Contact',
      contactEmail: 'pat@client.example',
      addressLine1: '1 High Street',
      city: 'Leeds',
    });
  });

  it('list: a client reader gets null notes', async () => {
    const { svc } = setup();
    const { items } = await svc.list(CLIENT);
    expect(items[0]).toMatchObject({ name: 'Acme', city: 'Leeds', notes: null });
  });

  it('staff responses are unchanged', async () => {
    const { svc } = setup();
    expect(await svc.get(ACTOR, 'c-1')).toMatchObject(STAFF_ONLY);
    const { items } = await svc.list(ACTOR);
    expect(items[0]).toMatchObject({ notes: STAFF_ONLY.notes });
  });
});
