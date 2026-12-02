import { type ForbiddenException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { MFA_CHALLENGE_REQUIRED_CODE, MFA_ENROLLMENT_REQUIRED_CODE, type TenantContext } from '@weavestream/shared';
import { MfaEnrollmentGuard } from '../auth/guards/mfa-enrollment.guard.js';
import { IntegrationResolveController } from './integration-company-matching.controller.js';
import { assertTenantScope } from '../prisma/tenant-scoped-models.js';
import { PermissionService, type MembershipSnapshot } from '../rbac/permission.service.js';
import { IntegrationResolveService } from './integration-resolve.service.js';

const A = '10000000-0000-4000-8000-00000000000a';
const B = '10000000-0000-4000-8000-00000000000b';
const ASSET = '10000000-0000-4000-8000-0000000000aa';

interface Row { id: string; integrationId: string; companyId: string; externalOrgId: string; driver: string; archived?: boolean; enabled?: boolean; status?: 'ACTIVE' | 'PAUSED' | 'DISABLED' }
const row = (id: string, companyId: string, externalOrgId: string, over: Partial<Row> = {}): Row => ({ id, integrationId: 'int-1', companyId, externalOrgId, driver: 'halopsa', ...over });
const MAPPINGS: Row[] = [
  row('m101', A, '101'),
  row('m202', B, '202'),
  row('m303', A, '303', { driver: 'level' }),
  row('m404', A, '404', { archived: true }),
  row('m505', A, '505', { enabled: false }),
  row('m606', A, '606', { integrationId: 'int-off', status: 'DISABLED' }),
  row('m707', A, '707', { status: 'PAUSED' }),
  // Two Halo instances that both use client id 808.
  row('m808a', A, '808'),
  row('m808b', B, '808', { integrationId: 'int-2' }),
  // Two instances, one company: not ambiguous.
  row('m909a', A, '909'),
  row('m909b', A, '909', { integrationId: 'int-2' }),
];
const RECORDS = [
  { companyId: A, assetId: ASSET, externalId: '101:users:501', mapping: 'm101', resourceId: 'users-int-1' },
  // Same suffix, but not this mapping's own namespaced id.
  { companyId: A, assetId: ASSET, externalId: 'x:101:users:777', mapping: 'm101', resourceId: 'users-int-1' },
  { companyId: A, assetId: ASSET, externalId: '505:users:551', mapping: 'm505', resourceId: 'users-int-1' },
  { companyId: A, assetId: ASSET, externalId: '606:users:661', mapping: 'm606', resourceId: 'users-int-off' },
  { companyId: A, assetId: ASSET, externalId: '808:users:881', mapping: 'm808a', resourceId: 'users-int-1' },
  { companyId: B, assetId: '10000000-0000-4000-8000-0000000000bb', externalId: '808:users:881', mapping: 'm808b', resourceId: 'users-int-2' },
];

type User = { id: string; role: 'SUPER_ADMIN' | 'OPERATOR' | 'CONTRACTOR' | 'CLIENT_USER'; globalAccess: 'FULL' | 'READONLY' | 'NONE' | null; platformCapabilities: never[] };
const user = (over: Partial<User> = {}): User => ({ id: 'u1', role: 'OPERATOR', globalAccess: 'NONE', platformCapabilities: [], ...over });

const recordQueries: any[] = [];
beforeEach(() => { recordQueries.length = 0; });

/** In-memory rows behind the REAL tenant guard, evaluating the where clauses the service sends. */
function build(actor: User, memberOf: string[]) {
  const memberships: MembershipSnapshot[] = memberOf.map((companyId) => ({ companyId, role: 'READONLY', expiresAt: null, revokedAt: null, passwordAccess: 'inherit' }));
  const ctx = { userId: actor.id, allowedCompanyIds: memberOf, isSuperAdmin: actor.role === 'SUPER_ADMIN', globalAccess: actor.globalAccess } as unknown as TenantContext;
  const inScope = (where: any, companyId: string) => !where.companyId || where.companyId.in.includes(companyId);
  const guard = (model: string, args: any) => assertTenantScope({ model, action: 'findMany', args }, ctx);
  const prisma = {
    membership: { findMany: async () => memberOf.map((companyId) => ({ companyId })) },
    company: { findUnique: async ({ where }: any) => ({ slug: where.id === A ? 'company-a' : 'company-b' }) },
    integrationCompanyMapping: { findMany: async (args: any) => {
      guard('IntegrationCompanyMapping', args);
      const w = args.where;
      return MAPPINGS.filter((r) => inScope(w, r.companyId) && (w.externalOrgId === undefined || r.externalOrgId === w.externalOrgId)
        && r.driver === w.integration.driver && !r.archived
        && (w.enabled === undefined || (r.enabled ?? true) === w.enabled)
        && (w.integration.status === undefined || (r.status ?? 'ACTIVE') !== w.integration.status.not)).slice(0, args.take ?? 1e9);
    } },
    integrationResource: { findMany: async (args: any) => ['int-1', 'int-2', 'int-off'].filter((i) => args.where.integrationId.in.includes(i)).map((i) => ({ id: `users-${i}`, integrationId: i })) },
    integrationSyncRecord: { findMany: async (args: any) => {
      guard('IntegrationSyncRecord', args);
      recordQueries.push(args.where);
      return RECORDS.filter((r) => inScope(args.where, r.companyId) && args.where.OR.some((o: any) =>
        o.integrationCompanyMappingId === r.mapping && o.resourceId === r.resourceId && o.externalId === r.externalId))
        .map(({ companyId, assetId }) => ({ companyId, assetId }));
    } },
  };
  const permissions = { can: async (u: User, action: never, target: object) => PermissionService.evaluate(u as never, action, memberships, target) };
  return new IntegrationResolveService(prisma as never, permissions as never);
}

const client = (externalId: string) => ({ driver: 'halopsa' as const, kind: 'client' as const, externalId });
const person = (externalId: string) => ({ driver: 'halopsa' as const, kind: 'user' as const, externalId });

async function failure(p: Promise<unknown>) {
  const e = await p.then(() => { throw new Error('expected a 404'); }, (err: unknown) => err);
  expect(e).toBeInstanceOf(NotFoundException);
  return JSON.stringify((e as NotFoundException).getResponse());
}

describe('IntegrationResolveService', () => {
  it('opens the company a member may read', async () => {
    await expect(build(user(), [A]).resolve(user() as never, client('101'))).resolves.toEqual({ companyId: A, companySlug: 'company-a', assetId: null });
  });

  it('opens it for global readers and super admins without a membership', async () => {
    for (const actor of [user({ globalAccess: 'READONLY' }), user({ role: 'SUPER_ADMIN', globalAccess: null })]) {
      await expect(build(actor, []).resolve(actor as never, client('202'))).resolves.toEqual({ companyId: B, companySlug: 'company-b', assetId: null });
    }
  });

  it('opens the People asset for a Halo user, by its exact namespaced id', async () => {
    await expect(build(user(), [A]).resolve(user() as never, person('501'))).resolves.toEqual({ companyId: A, companySlug: 'company-a', assetId: ASSET });
    await failure(build(user(), [A]).resolve(user() as never, person('777')));
  });

  it('answers unknown, forbidden, other-driver and archived with the identical 404', async () => {
    const member = () => build(user(), [A]);
    const answers = await Promise.all([
      failure(member().resolve(user() as never, client('999'))), // unknown
      failure(member().resolve(user() as never, client('202'))), // exists, another company
      failure(member().resolve(user() as never, client('303'))), // another driver
      failure(member().resolve(user() as never, client('404'))), // archived company
      failure(build(user(), []).resolve(user() as never, client('101'))), // no access anywhere
      failure(build(user(), [B]).resolve(user() as never, person('501'))), // person of another company
      failure(build(user({ role: 'CLIENT_USER', globalAccess: null }), [B]).resolve(user({ role: 'CLIENT_USER', globalAccess: null }) as never, client('101'))),
    ]);
    expect(new Set(answers).size).toBe(1);
  });

  it('ignores disabled mappings and integrations, with the same 404; a paused integration still resolves', async () => {
    const answers = await Promise.all(['999', '505', '606'].map((id) => failure(build(user(), [A]).resolve(user() as never, client(id)))));
    answers.push(await failure(build(user(), [A]).resolve(user() as never, person('551'))), await failure(build(user(), [A]).resolve(user() as never, person('661'))));
    expect(new Set(answers).size).toBe(1);
    await expect(build(user(), [A]).resolve(user() as never, client('707'))).resolves.toEqual({ companyId: A, companySlug: 'company-a', assetId: null });
  });

  it('answers the same 404 when several different records match and the user may read more than one', async () => {
    const unknown = await failure(build(user(), [A, B]).resolve(user() as never, client('999')));
    expect(await failure(build(user(), [A, B]).resolve(user() as never, client('808')))).toBe(unknown);
    expect(await failure(build(user(), [A, B]).resolve(user() as never, person('881')))).toBe(unknown);
    const admin = user({ role: 'SUPER_ADMIN', globalAccess: null });
    expect(await failure(build(admin, []).resolve(admin as never, client('808')))).toBe(unknown);
  });

  it('opens the one the user may read, and one company reached twice', async () => {
    await expect(build(user(), [A]).resolve(user() as never, client('808'))).resolves.toEqual({ companyId: A, companySlug: 'company-a', assetId: null });
    await expect(build(user(), [A]).resolve(user() as never, person('881'))).resolves.toEqual({ companyId: A, companySlug: 'company-a', assetId: ASSET });
    await expect(build(user(), [A]).resolve(user() as never, client('909'))).resolves.toEqual({ companyId: A, companySlug: 'company-a', assetId: null });
  });

  it('looks a person up by the unique (mapping, resource, external id) key, never by a suffix', async () => {
    await build(user(), [A]).resolve(user() as never, person('501'));
    expect(recordQueries).toHaveLength(1);
    expect(recordQueries[0]).not.toHaveProperty('externalId');
    for (const pair of recordQueries[0].OR) expect(Object.keys(pair).sort()).toEqual(['externalId', 'integrationCompanyMappingId', 'resourceId']);
  });
});

describe('GET /integrations/resolve for a half-authenticated session', () => {
  const handler = IntegrationResolveController.prototype.resolve;
  const guardAnswer = (u: Record<string, unknown>) => {
    try {
      return new MfaEnrollmentGuard(new Reflector()).canActivate({
        getHandler: () => handler, getClass: () => IntegrationResolveController,
        switchToHttp: () => ({ getRequest: () => ({ user: u, method: 'GET', path: '/api/v1/integrations/resolve' }) }),
      } as never);
    } catch (e) {
      return (e as ForbiddenException).getResponse();
    }
  };

  it('is stopped by the MFA guard with a 403 that names the step, so no record is ever looked up', () => {
    expect(guardAnswer({ mfaEnforcementCompletedAt: new Date(), mfaPending: true })).toMatchObject({ code: MFA_CHALLENGE_REQUIRED_CODE });
    expect(guardAnswer({ mfaEnforcementCompletedAt: null, mfaPending: false })).toMatchObject({ code: MFA_ENROLLMENT_REQUIRED_CODE });
    expect(guardAnswer({ mfaEnforcementCompletedAt: new Date(), mfaPending: false })).toBe(true);
  });
});

describe('the real tenant guard on the resolver queries', () => {
  it.each([
    ['a super admin', user({ role: 'SUPER_ADMIN', globalAccess: null })],
    ['a full-access operator', user({ globalAccess: 'FULL' })],
    ['a read-only-everywhere operator', user({ globalAccess: 'READONLY' })],
  ])('accepts both queries without a company filter for %s with no membership', async (_label, actor) => {
    await expect(build(actor, []).resolve(actor as never, client('101'))).resolves.toEqual({ companyId: A, companySlug: 'company-a', assetId: null });
    await expect(build(actor, []).resolve(actor as never, person('501'))).resolves.toEqual({ companyId: A, companySlug: 'company-a', assetId: ASSET });
    expect(recordQueries).toHaveLength(1);
    expect(recordQueries[0]).not.toHaveProperty('companyId');
  });

  it('would refuse that same query from an operator without global access', () => {
    const ctx = { userId: 'u1', allowedCompanyIds: [A], isSuperAdmin: false, globalAccess: 'NONE' } as unknown as TenantContext;
    const args = (where: object) => ({ model: 'IntegrationSyncRecord', action: 'findMany', args: { where } });
    expect(() => assertTenantScope(args({ OR: [], state: 'active' }) as never, ctx)).toThrow();
    expect(() => assertTenantScope(args({ companyId: { in: [B] }, OR: [] }) as never, ctx)).toThrow();
    expect(() => assertTenantScope(args({ companyId: { in: [A] }, OR: [] }) as never, ctx)).not.toThrow();
  });
});
