import {
  ConflictException,
  Injectable,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type {
  CreateIntegrationCompanyMappingInput,
  IntegrationCompanyMappingDto,
  UpdateIntegrationCompanyMappingInput,
} from '@weavestream/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuditLogService } from '../audit/audit.service.js';
import { AUDIT_ACTIONS } from '../audit/audit-actions.js';
import type { AuthedUser } from '../common/current-user.decorator.js';
import { PermissionService, allowedCompanyIds } from '../rbac/permission.service.js';
import { assertStringIdList } from '../common/safe-id-list.js';
import { findUniFiMappingOverlap, parseUniFiOrgId } from './drivers/unifi/unifi.org-id.js';

interface AuditMeta {
  ip: string;
  userAgent: string;
}

/**
 * Binding an external organization is cross-tenant by nature: every one of
 * them is another customer's data until it is mapped. So seeing the ones the
 * source lists takes an actor who may see every company, and mapping one
 * (`write`) an actor who may also write to every company, as the tenant
 * guard requires for the insert.
 */
export async function assertEveryCompany(prisma: PrismaService, actor: AuthedUser, access: 'read' | 'write' = 'read'): Promise<void> {
  if ((await allowedCompanyIds(prisma, actor)) !== null) {
    throw new ForbiddenException('Mapping organizations requires access to every company.');
  }
  if (access === 'write' && !(await canWriteEveryCompany(prisma, actor))) {
    throw new ForbiddenException('Mapping organizations requires full access to every company.');
  }
}

export async function canWriteEveryCompany(prisma: PrismaService, actor: AuthedUser): Promise<boolean> {
  if (actor.role === 'SUPER_ADMIN') return true;
  if (actor.role !== 'OPERATOR' || actor.globalAccess !== 'FULL') return false;
  const limited = await prisma.membership.count({
    where: { userId: actor.id, role: { not: 'FULL' }, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
  });
  return limited === 0;
}

/**
 * The company already holds another organization of this integration, so a
 * match accepted as exact (one-to-one) is not saved.
 */
export class MappingNotExclusiveError extends ConflictException {
  constructor() {
    super('The company is already mapped to another organization of this integration.');
  }
}

/**
 * Phase 11 — `IntegrationCompanyMapping` CRUD.
 *
 * After the global field-mapping refactor (D-021) this service ONLY
 * deals with the per-tenant fan-out row (which company, which upstream
 * org, optional driver filter, enabled flag). Asset layout, match-key
 * field ids, and field mappings are configured GLOBALLY on the parent
 * `Integration` and are applied uniformly across every per-company
 * mapping during sync.
 *
 * Mappings are TENANT-scoped (the row carries `companyId`). The actor holds
 * `integration.manage`, which is global but does not widen which companies
 * they may reach: every read, update and delete here is limited to
 * companies the actor can see (`allowedCompanyIds`), and a mapping outside
 * that scope answers exactly like one that does not exist. Creating one
 * takes full access to every company (`assertEveryCompany`).
 */
@Injectable()
export class IntegrationCompanyMappingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditLogService,
    private readonly permissions: PermissionService,
  ) {}

  async list(actor: AuthedUser, integrationId: string): Promise<IntegrationCompanyMappingDto[]> {
    const scope = await this.companyScope(actor);
    // An empty list would reach the tenant guard as "no company filter".
    if (scope.companyId?.in.length === 0) return [];
    const rows = await this.prisma.integrationCompanyMapping.findMany({
      where: { integrationId, ...scope },
      orderBy: [{ externalOrgName: 'asc' }, { externalOrgId: 'asc' }],
      include: {
        company: { select: { name: true } },
      },
    });
    return rows.map((r) => this.toDto(r));
  }

  async get(
    actor: AuthedUser,
    integrationId: string,
    mappingId: string,
  ): Promise<IntegrationCompanyMappingDto> {
    return this.toDto(await this.loadMapping(actor, integrationId, mappingId));
  }

  async create(
    actor: AuthedUser,
    integrationId: string,
    input: CreateIntegrationCompanyMappingInput,
    meta: AuditMeta,
    /** Refuse (MappingNotExclusiveError) when the company holds another organization of this integration. */
    options: { exclusive?: boolean } = {},
  ): Promise<IntegrationCompanyMappingDto> {
    await assertEveryCompany(this.prisma, actor, 'write');
    const integration = await this.prisma.integration.findUnique({
      where: { id: integrationId },
    });
    if (!integration) {
      throw new NotFoundException(`Integration ${integrationId} not found`);
    }

    await this.assertCompany(input.companyId);

    try {
      // The mapping and its audit row commit together.
      const row = await this.prisma.$transaction(async (tx) => {
        // Every create for one (integration, company) takes this lock, so the
        // exclusive check below sees every mapping committed before it.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`integration-mapping:${integrationId}:${input.companyId}`}, 0))`;
        if (integration.driver === 'unifi') {
          // A console and its sites clash across companies, so this lock is
          // integration-wide: two creates cannot both pass the check below.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`integration-mapping-overlap:${integrationId}`}, 0))`;
          const mapped = await tx.integrationCompanyMapping.findMany({
            where: { integrationId },
            select: { externalOrgId: true, externalOrgName: true },
          });
          const clash = findUniFiMappingOverlap(mapped.map((m) => m.externalOrgId), input.externalOrgId);
          if (clash !== null) {
            const name = mapped.find((m) => m.externalOrgId === clash)?.externalOrgName ?? clash;
            const newIsSite = (parseUniFiOrgId(input.externalOrgId)?.siteId ?? null) !== null;
            throw new ConflictException(newIsSite
              ? `The console "${name}" is already mapped as a whole. Remove that mapping before mapping its sites.`
              : `A site of this console is already mapped ("${name}"). Remove it, or map the console's sites instead of the whole console.`);
          }
        }
        if (options.exclusive) {
          const taken = await tx.integrationCompanyMapping.count({ where: { integrationId, companyId: input.companyId } });
          if (taken > 0) throw new MappingNotExclusiveError();
        }
        const created = await tx.integrationCompanyMapping.create({
          data: {
            integrationId,
            companyId: input.companyId,
            externalOrgId: input.externalOrgId,
            externalOrgName: input.externalOrgName ?? null,
            enabled: input.enabled ?? true,
            filter: (input.filter ?? {}) as Prisma.InputJsonValue,
            createdBy: actor.id,
          },
        });
        await this.audit.logWithClient(tx, {
          actorId: actor.id,
          action: AUDIT_ACTIONS.integration.companyMappingCreate,
          entityType: 'IntegrationCompanyMapping',
          entityId: created.id,
          companyId: input.companyId,
          ip: meta.ip,
          userAgent: meta.userAgent,
          before: null,
          after: {
            integrationId,
            externalOrgId: input.externalOrgId,
            enabled: created.enabled,
          },
        });
        return created;
      });
      return this.get(actor, integrationId, row.id);
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        throw new ConflictException(
          `Source organisation "${input.externalOrgId}" is already mapped to a Weavestream company for this integration.`,
        );
      }
      throw e;
    }
  }

  async update(
    actor: AuthedUser,
    integrationId: string,
    mappingId: string,
    input: UpdateIntegrationCompanyMappingInput,
    meta: AuditMeta,
  ): Promise<IntegrationCompanyMappingDto> {
    const existing = await this.loadMapping(actor, integrationId, mappingId);
    await this.assertCompanyWrite(actor, existing.companyId);

    if (input.companyId && input.companyId !== existing.companyId) {
      throw new BadRequestException(
        'An organization mapping cannot be reassigned to another company. Delete it and create a new mapping instead.',
      );
    }

    if (input.profileFillEnabled !== undefined && input.profileFillEnabled !== existing.profileFillEnabled) {
      // The fill edits the company itself, so it takes the right to do that.
      const decision = await this.permissions.can(actor, 'company.manage', { companyId: existing.companyId });
      if (!decision.allowed) {
        throw new ForbiddenException('Filling company details requires permission to manage companies.');
      }
    }

    const before = {
      companyId: existing.companyId,
      externalOrgName: existing.externalOrgName,
      enabled: existing.enabled,
      filter: existing.filter,
      profileFillEnabled: existing.profileFillEnabled,
    };

    // `updateMany` rather than `update` so we can carry `companyId`
    // in the `where` clause for the tenant guard. The mapping id is
    // unique so this still touches at most one row.
    await this.prisma.integrationCompanyMapping.updateMany({
      where: { id: mappingId, companyId: existing.companyId },
      data: {
        externalOrgName:
          input.externalOrgName === undefined
            ? undefined
            : input.externalOrgName ?? null,
        enabled: input.enabled ?? undefined,
        filter: input.filter
          ? (input.filter as Prisma.InputJsonValue)
          : undefined,
        // Only a change, which the check above allowed: an equal value is not
        // written, so it cannot undo an opt-out saved meanwhile.
        profileFillEnabled: input.profileFillEnabled !== existing.profileFillEnabled ? input.profileFillEnabled : undefined,
      },
    });

    const fresh = await this.get(actor, integrationId, mappingId);
    await this.audit.logChange({
      actorId: actor.id,
      action: AUDIT_ACTIONS.integration.companyMappingUpdate,
      entityType: 'IntegrationCompanyMapping',
      entityId: mappingId,
      companyId: fresh.companyId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before,
      after: {
        companyId: fresh.companyId,
        externalOrgName: fresh.externalOrgName,
        enabled: fresh.enabled,
        filter: fresh.filter,
        profileFillEnabled: fresh.profileFillEnabled,
      },
      fields: ['externalOrgName', 'enabled', 'filter', 'profileFillEnabled'],
    });
    return fresh;
  }

  /**
   * Delete a company-mapping. Mirrors the integration-delete safety:
   * never delete or archive any Asset; clear `external_id` /
   * `external_source` on the affected assets and hard-delete every
   * sync record (cascade FKs handle the rest).
   */
  async delete(
    actor: AuthedUser,
    integrationId: string,
    mappingId: string,
    meta: AuditMeta,
  ): Promise<void> {
    const existing = await this.loadMapping(actor, integrationId, mappingId);
    await this.assertCompanyWrite(actor, existing.companyId);

    const records = await this.prisma.integrationSyncRecord.findMany({
      where: { integrationCompanyMappingId: mappingId, companyId: existing.companyId },
      select: { assetId: true, companyId: true },
    });
    // Relation (and other non-asset) bindings have no asset to release.
    const releasedAssetIds = records.flatMap((r) => (r.assetId ? [r.assetId] : []));

    await this.prisma.$transaction(async (tx) => {
      if (records.length > 0) {
        // Tenant middleware requires `companyId` on every write to a
        // tenant-scoped model; the mapping carries a single companyId
        // so every sync record + asset under it shares it.
        await tx.integrationSyncRecord.deleteMany({
          where: {
            integrationCompanyMappingId: mappingId,
            companyId: existing.companyId,
          },
        });
      }
      if (releasedAssetIds.length > 0) {
        const safeAssetIds = assertStringIdList(releasedAssetIds, 'releasedAssetIds');
        // Phase 11.2 — multi-integration assets stay linked to their
        // OTHER owners when this mapping disappears. Only the assets
        // that no longer have any sync records get their denormalised
        // externalId / externalSource cleared.
        const stillLinked = await tx.integrationSyncRecord.findMany({
          where: { assetId: { in: safeAssetIds }, companyId: existing.companyId },
          select: { assetId: true },
        });
        const stillLinkedIds = new Set(stillLinked.map((r) => r.assetId));
        const releasableAssetIds = safeAssetIds.filter(
          (id) => !stillLinkedIds.has(id),
        );
        if (releasableAssetIds.length > 0) {
          await tx.asset.updateMany({
            where: {
              id: { in: releasableAssetIds },
              companyId: { equals: existing.companyId },
            },
            data: { externalId: null, externalSource: null },
          });
        }
      }
      // `deleteMany` instead of `delete` so we can satisfy the tenant
      // guard with the `companyId` filter in the `where` clause.
      await tx.integrationCompanyMapping.deleteMany({
        where: { id: mappingId, companyId: existing.companyId },
      });
    });

    await this.audit.log({
      actorId: actor.id,
      action: AUDIT_ACTIONS.integration.companyMappingDelete,
      entityType: 'IntegrationCompanyMapping',
      entityId: mappingId,
      companyId: existing.companyId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: { externalOrgId: existing.externalOrgId },
      after: { releasedAssetCount: releasedAssetIds.length },
    });
    for (const r of records) {
      if (!r.assetId) continue;
      await this.audit.log({
        actorId: actor.id,
        action: AUDIT_ACTIONS.integration.assetReleased,
        entityType: 'Asset',
        entityId: r.assetId,
        companyId: r.companyId,
        ip: meta.ip,
        userAgent: meta.userAgent,
        before: null,
        after: null,
      });
    }
  }

  // -------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------

  /** The query filter of the actor's companies; empty for an actor who sees all. */
  private async companyScope(actor: AuthedUser): Promise<{ companyId?: { in: string[] } }> {
    const allowed = await allowedCompanyIds(this.prisma, actor);
    return allowed ? { companyId: { in: [...allowed] } } : {};
  }

  private async loadMapping(actor: AuthedUser, integrationId: string, mappingId: string) {
    const scope = await this.companyScope(actor);
    const row = scope.companyId?.in.length === 0 ? null : await this.prisma.integrationCompanyMapping.findFirst({
      where: { id: mappingId, integrationId, ...scope },
      include: {
        company: { select: { name: true } },
      },
    });
    if (!row) {
      throw new NotFoundException(
        `Integration mapping ${mappingId} not found for integration ${integrationId}`,
      );
    }
    return row;
  }

  /**
   * A mapping writes synced data into its company (and deleting it unlinks
   * that company's assets), so changing it takes write access there: a
   * READONLY membership is in the read scope but may not change it.
   */
  private async assertCompanyWrite(actor: AuthedUser, companyId: string): Promise<void> {
    const decision = await this.permissions.can(actor, 'asset.write', { companyId });
    if (!decision.allowed) {
      throw new ForbiddenException('Changing this mapping requires write access to the company.');
    }
  }

  private async assertCompany(companyId: string): Promise<void> {
    const c = await this.prisma.company.findUnique({
      where: { id: companyId },
      select: { id: true, archivedAt: true },
    });
    if (!c) throw new BadRequestException(`Company ${companyId} not found`);
    if (c.archivedAt) {
      throw new BadRequestException(
        `Company ${companyId} is archived and cannot receive synced data.`,
      );
    }
  }

  private toDto(row: {
    id: string;
    integrationId: string;
    companyId: string;
    externalOrgId: string;
    externalOrgName: string | null;
    enabled: boolean;
    filter: unknown;
    profileFillEnabled: boolean;
    createdAt: Date;
    updatedAt: Date;
    company?: { name: string } | null;
  }): IntegrationCompanyMappingDto {
    return {
      id: row.id,
      integrationId: row.integrationId,
      companyId: row.companyId,
      companyName: row.company?.name ?? null,
      externalOrgId: row.externalOrgId,
      externalOrgName: row.externalOrgName,
      enabled: row.enabled,
      filter: (row.filter ?? {}) as Record<string, unknown>,
      profileFillEnabled: row.profileFillEnabled,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}
