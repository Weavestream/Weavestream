import { Injectable, NotFoundException } from '@nestjs/common';
import type { IntegrationResolveQuery, IntegrationResolveResultDto } from '@weavestream/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { PermissionService, allowedCompanyIds } from '../rbac/permission.service.js';
import type { AuthedUser } from '../common/current-user.decorator.js';

/** The one answer for "unknown" and "not yours": no oracle on which it was. */
export const RESOLVE_NOT_FOUND = 'Not found.';

type CompanyScope = { companyId?: { in: string[] } };
type Candidate = Omit<IntegrationResolveResultDto, 'companySlug'>;

/** Candidate (mapping, external id) pairs looked up per query. */
const LOOKUP_BATCH = 500;

/** A disabled mapping or integration opens nothing; a paused one still does. */
const LIVE_MAPPING = { enabled: true, company: { archivedAt: null } };
const liveIntegration = (driver: string) => ({ driver, status: { not: 'DISABLED' as const } });

/**
 * Deep links from a source system ("Open in Weavestream" in Halo): a
 * source record id to the Weavestream company (or People asset) behind it.
 *
 * Knowing an external id is never authorisation. Every candidate is
 * checked with `company.read` (and `asset.read` for a person) for the
 * signed-in user, and anything unknown, archived, disabled or not permitted
 * throws the same NotFoundException, so the response never tells which. So
 * does an id that leads this user to more than one record (two Halo
 * instances use the same id): guessing could open the wrong customer.
 */
@Injectable()
export class IntegrationResolveService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionService,
  ) {}

  async resolve(user: AuthedUser, query: IntegrationResolveQuery): Promise<IntegrationResolveResultDto> {
    // Tenant scope in the query itself: rows outside it are never read, so
    // "forbidden" and "unknown" take the same path.
    const allowed = await allowedCompanyIds(this.prisma, user);
    if (allowed?.size === 0) throw new NotFoundException(RESOLVE_NOT_FOUND);
    const scope = allowed ? { companyId: { in: [...allowed] } } : {};
    const candidates = query.kind === 'client'
      ? await this.clientCandidates(query, scope)
      : await this.userCandidates(query, scope);
    const readable = new Map<string, Candidate>();
    for (const candidate of candidates) {
      const company = await this.permissions.can(user, 'company.read', { companyId: candidate.companyId });
      if (!company.allowed) continue;
      if (candidate.assetId) {
        const asset = await this.permissions.can(user, 'asset.read', { companyId: candidate.companyId });
        if (!asset.allowed) continue;
      }
      readable.set(`${candidate.companyId}:${candidate.assetId ?? ''}`, candidate);
    }
    const [only, ...more] = readable.values();
    if (!only || more.length > 0) throw new NotFoundException(RESOLVE_NOT_FOUND);
    // The user may read this company (checked above); the slug is for the portal pages.
    const company = await this.prisma.company.findUnique({ where: { id: only.companyId }, select: { slug: true } });
    if (!company) throw new NotFoundException(RESOLVE_NOT_FOUND);
    return { ...only, companySlug: company.slug };
  }

  private async clientCandidates(query: IntegrationResolveQuery, scope: CompanyScope): Promise<Candidate[]> {
    const rows = await this.prisma.integrationCompanyMapping.findMany({
      where: {
        ...scope,
        externalOrgId: query.externalId,
        integration: liveIntegration(query.driver),
        ...LIVE_MAPPING,
      },
      // At most one row per integration (unique on integration + org id).
      select: { companyId: true },
    });
    return rows.map((r) => ({ companyId: r.companyId, assetId: null }));
  }

  /**
   * A Halo user is bound under its client's mapping as
   * `<client id>:users:<user id>`. The link carries only the user id, so the
   * exact external id is rebuilt for each mapping in scope and looked up on
   * the unique (mapping, resource, external id) key: one index probe per
   * mapping, no scan, and a suffix of another key never counts.
   */
  private async userCandidates(query: IntegrationResolveQuery, scope: CompanyScope): Promise<Candidate[]> {
    const mappings = await this.prisma.integrationCompanyMapping.findMany({
      where: { ...scope, integration: liveIntegration(query.driver), ...LIVE_MAPPING },
      select: { id: true, integrationId: true, externalOrgId: true },
    });
    if (mappings.length === 0) return [];
    const resources = await this.prisma.integrationResource.findMany({
      where: { integrationId: { in: [...new Set(mappings.map((m) => m.integrationId))] }, resourceKey: 'users' },
      select: { id: true, integrationId: true },
    });
    const resourceOf = new Map(resources.map((r) => [r.integrationId, r.id]));
    const pairs = mappings.flatMap((m) => {
      const resourceId = resourceOf.get(m.integrationId);
      return resourceId
        ? [{ integrationCompanyMappingId: m.id, resourceId, externalId: `${m.externalOrgId}:users:${query.externalId}` }]
        : [];
    });
    const found: Candidate[] = [];
    for (let i = 0; i < pairs.length; i += LOOKUP_BATCH) {
      const rows = await this.prisma.integrationSyncRecord.findMany({
        where: {
          ...scope,
          OR: pairs.slice(i, i + LOOKUP_BATCH),
          targetKind: 'asset',
          state: 'active',
          assetId: { not: null },
          asset: { archivedAt: null },
        },
        select: { companyId: true, assetId: true },
      });
      found.push(...rows);
    }
    return found;
  }
}
