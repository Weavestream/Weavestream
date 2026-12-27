import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  type CheckResult,
  type DomainStatus,
  type MonitoredDomain,
  type Prisma,
  type DomainCheck as DomainCheckRow,
} from '@prisma/client';
import {
  domainHostnameSchema,
  type CreateMonitoredDomainInput,
  type DomainCheckDetails,
  type UpdateMonitoredDomainInput,
} from '@weavestream/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuditLogService } from '../audit/audit.service.js';
import { AUDIT_ACTIONS } from '../audit/audit-actions.js';
import type { AuthedUser } from '../common/current-user.decorator.js';
import type {
  DomainCheckResult,
  SubCheckResult,
  WhoisSubResult,
  DnsSubResult,
  TlsSubResult,
} from './engine/index.js';
import { expirationDismissalKey, type UserRole } from '@weavestream/shared';
import { loadDismissalMap } from '../expirations/expiration-dismissals.service.js';

/**
 * Phase 8 — DomainsService.
 *
 * Responsibilities
 *   1. CRUD for `monitored_domains`.
 *   2. Hostname normalisation + uniqueness inside (companyId, active-rows).
 *   3. Archive / restore soft-delete idiom shared with articles & assets.
 *   4. Client-visibility filter: CLIENT_USER callers only see rows where
 *      `visibleToClients = true`. This is enforced inside the service so
 *      the list + detail endpoints can't forget it.
 *   5. Persistence of engine results: `persistCheckResult()` writes a new
 *      `domain_checks` row and denormalises lastCheckedAt/expiries/status
 *      back onto the parent row.
 */

export interface AuditMeta {
  ip: string;
  userAgent: string;
}

export interface SerializedMonitoredDomain {
  id: string;
  companyId: string;
  hostname: string;
  checkWhois: boolean;
  checkDns: boolean;
  checkTls: boolean;
  alertThresholdDays: number;
  visibleToClients: boolean;
  lastCheckedAt: Date | null;
  whoisExpiresAt: Date | null;
  tlsExpiresAt: Date | null;
  latestStatus: DomainStatus;
  /** v2 — most-recent hygiene score (percentage 0-100). NULL if never scored. */
  latestScore: number | null;
  /** v2 — operator-supplied extra DKIM selectors to probe. */
  dkimSelectorOverride: string | null;
  /** Where the row came from. CLOUDFLARE rows are owned by the registrar sync. */
  source: 'MANUAL' | 'CLOUDFLARE' | 'GOOGLE_WORKSPACE' | 'MICROSOFT_365';
  /** Registrar facts as last seen by the sync. All null on MANUAL rows. */
  registrar: string | null;
  registrarAutoRenew: boolean | null;
  registrarLocked: boolean | null;
  registrarRegisteredAt: Date | null;
  registrarExpiresAt: Date | null;
  registrarStatuses: string[];
  nameservers: string[];
  registrarSyncedAt: Date | null;
  /** Set when a sync stopped finding the domain on the account. */
  registrarMissingSince: Date | null;
  /**
   * Google Workspace facts, written by the Workspace domain sync on rows it
   * created or matched. Null role = not (or no longer) in Workspace.
   */
  workspaceIntegrationId: string | null;
  workspaceRole: 'PRIMARY' | 'SECONDARY' | 'ALIAS' | null;
  workspaceAliasOf: string | null;
  workspaceSyncedAt: Date | null;
  workspaceMissingSince: Date | null;
  /** Detail view only, and never for client users: the integration's name. */
  workspaceIntegrationName?: string | null;
  /**
   * Microsoft 365 facts, written by the Microsoft domain sync on rows it
   * created or matched. Null `microsoftDefault` = not (or no longer) in the tenant.
   */
  microsoftIntegrationId: string | null;
  microsoftDefault: boolean | null;
  microsoftAuthType: 'MANAGED' | 'FEDERATED' | null;
  microsoftServices: string[];
  microsoftSyncedAt: Date | null;
  microsoftMissingSince: Date | null;
  /** Detail view only, and never for client users: the integration's name. */
  microsoftIntegrationName?: string | null;
  archivedAt: Date | null;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface SerializedDomainCheck {
  id: string;
  monitoredDomainId: string;
  companyId: string;
  checkedAt: Date;
  whoisStatus: CheckResult | null;
  dnsStatus: CheckResult | null;
  tlsStatus: CheckResult | null;
  whoisExpiresAt: Date | null;
  tlsExpiresAt: Date | null;
  details: DomainCheckDetails;
  error: string | null;
  /** v2 — denormalised percent score for this row (NULL on legacy rows). */
  score: number | null;
  /** v2 — rubric version this row was scored under. */
  schemaVersion: number | null;
}

export interface DomainListOptions {
  includeArchived?: boolean;
  status?: DomainStatus;
  q?: string;
  limit?: number;
  cursor?: string;
}

@Injectable()
export class DomainsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditLogService,
  ) {}

  // ------------------------------------------------------------------
  // Read
  // ------------------------------------------------------------------

  async list(
    actor: AuthedUser,
    companyId: string,
    options: DomainListOptions = {},
  ): Promise<{ items: SerializedMonitoredDomain[]; nextCursor: string | null }> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const where: Prisma.MonitoredDomainWhereInput = { companyId };
    if (!options.includeArchived) where.archivedAt = null;
    if (options.status) where.latestStatus = options.status;
    if (options.q) where.hostname = { contains: options.q, mode: 'insensitive' };
    if (actor.role === 'CLIENT_USER') where.visibleToClients = true;

    const rows = await this.prisma.monitoredDomain.findMany({
      where,
      orderBy: [{ archivedAt: 'asc' }, { hostname: 'asc' }],
      take: limit + 1,
      ...(options.cursor ? { cursor: { id: options.cursor }, skip: 1 } : {}),
    });
    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    return {
      items: slice.map((r) => this.serialize(r, actor.role)),
      nextCursor: hasMore ? slice[slice.length - 1]!.id : null,
    };
  }

  async getById(
    actor: AuthedUser,
    companyId: string,
    id: string,
  ): Promise<SerializedMonitoredDomain> {
    const row = await this.prisma.monitoredDomain.findFirst({
      where: { id, companyId },
      include: { workspaceIntegration: { select: { name: true } }, microsoftIntegration: { select: { name: true } } },
    });
    if (!row) throw new NotFoundException();
    if (actor.role === 'CLIENT_USER' && !row.visibleToClients) {
      throw new NotFoundException();
    }
    // Workspace facts follow the registrar rule (visible with the row); the
    // integration's name is MSP configuration, so client users never get it.
    const { workspaceIntegration, microsoftIntegration, ...domain } = row;
    return {
      ...this.serialize(domain, actor.role),
      workspaceIntegrationName:
        actor.role === 'CLIENT_USER' ? null : (workspaceIntegration?.name ?? null),
      microsoftIntegrationName:
        actor.role === 'CLIENT_USER' ? null : (microsoftIntegration?.name ?? null),
    };
  }

  async listChecks(
    actor: AuthedUser,
    companyId: string,
    domainId: string,
    limit = 30,
  ): Promise<SerializedDomainCheck[]> {
    // Ensure domain visibility before returning history.
    await this.getById(actor, companyId, domainId);
    const safe = Math.min(Math.max(limit, 1), 100);
    const rows = await this.prisma.domainCheck.findMany({
      where: { monitoredDomainId: domainId, companyId },
      orderBy: { checkedAt: 'desc' },
      take: safe,
    });
    return rows.map((r) => this.serializeCheck(r, actor.role));
  }

  /**
   * Cross-company alerts feed, consumed by the global admin dashboard.
   * Never exposed to CLIENT_USER callers (the controller guards that).
   * Returns domains in EXPIRING or EXPIRED status, newest problem first.
   */
  async listAlertsAcrossCompanies(
    limit = 50,
    opts: { minScore?: number; maxScore?: number } = {},
  ): Promise<
    Array<{
      companyId: string;
      companyName: string;
      companySlug: string;
      domainId: string;
      hostname: string;
      status: DomainStatus;
      visibleToClients: boolean;
      whoisExpiresAt: Date | null;
      tlsExpiresAt: Date | null;
      latestScore: number | null;
    }>
  > {
    const safe = Math.min(Math.max(limit, 1), 500);
    // v2 — the alerts feed now also surfaces low-score domains (a
    // domain can have OK latestStatus but a 35% score, e.g. cert
    // valid but no DNSSEC / DMARC / HSTS). We OR the score bucket
    // with the existing status bucket so the global dashboard sees
    // both kinds of trouble. Callers can filter to a specific
    // bucket via `minScore` / `maxScore`.
    const orClauses: Prisma.MonitoredDomainWhereInput[] = [
      { latestStatus: { in: ['EXPIRING', 'EXPIRED', 'FAIL'] } },
    ];
    if (opts.maxScore !== undefined) {
      orClauses.push({ latestScore: { lte: opts.maxScore } });
    } else {
      // Default low-score bucket: anything below 55% (`fair` and
      // below). Operators can tighten this with `maxScore` if the
      // feed gets noisy.
      orClauses.push({ latestScore: { lt: 55 } });
    }
    const where: Prisma.MonitoredDomainWhereInput = {
      archivedAt: null,
      OR: orClauses,
    };
    if (opts.minScore !== undefined) {
      where.latestScore = { gte: opts.minScore };
    }
    // Each dismissal hides at most one row, so over-fetch by that many and
    // trim after filtering; dismissed rows then never use up the limit.
    const dismissed = await loadDismissalMap(this.prisma, undefined, 'domain');
    const rows = await this.prisma.monitoredDomain.findMany({
      where,
      orderBy: [{ latestStatus: 'asc' }, { latestScore: 'asc' }, { hostname: 'asc' }],
      take: safe + dismissed.size,
    });

    if (rows.length === 0) return [];

    const companies = await this.prisma.company.findMany({
      where: { id: { in: Array.from(new Set(rows.map((r) => r.companyId))) } },
      select: { id: true, name: true, slug: true },
    });
    const byId = new Map(companies.map((c) => [c.id, c] as const));

    // Drop rows that are here only because of expiry dates the operator has
    // dismissed (Expiring-soon "Dismiss"). A row also here for a FAIL status
    // or a low score stays.
    const lowScoreCut = opts.maxScore ?? 54;
    const visible = rows.filter((r) => {
      if (dismissed.size === 0) return true;
      if (r.latestStatus !== 'EXPIRING' && r.latestStatus !== 'EXPIRED') return true;
      if (r.latestScore !== null && r.latestScore <= lowScoreCut) return true;
      const dueDates: Array<[string, Date]> = [];
      const now = Date.now();
      for (const [source, at] of [['registrar', r.whoisExpiresAt], ['tls', r.tlsExpiresAt]] as const) {
        if (!at) continue;
        const daysUntil = Math.floor((at.getTime() - now) / 86_400_000);
        if (daysUntil <= r.alertThresholdDays) dueDates.push([source, at]);
      }
      if (dueDates.length === 0) return true;
      return !dueDates.every(([source, at]) =>
        dismissed.has(expirationDismissalKey('domain', r.id, source, at)),
      );
    });

    return visible.slice(0, safe).map((r) => ({
      companyId: r.companyId,
      companyName: byId.get(r.companyId)?.name ?? 'Unknown',
      companySlug: byId.get(r.companyId)?.slug ?? 'unknown',
      domainId: r.id,
      hostname: r.hostname,
      status: r.latestStatus,
      visibleToClients: r.visibleToClients,
      whoisExpiresAt: r.whoisExpiresAt,
      tlsExpiresAt: r.tlsExpiresAt,
      latestScore: r.latestScore,
    }));
  }

  // ------------------------------------------------------------------
  // Write — CRUD
  // ------------------------------------------------------------------

  async create(
    actor: AuthedUser,
    companyId: string,
    input: CreateMonitoredDomainInput,
    meta: AuditMeta,
  ): Promise<SerializedMonitoredDomain> {
    // The controller already validates + normalises via the zod schema,
    // but we run it again here as a defence-in-depth so direct callers
    // (CLI, tests, future RPC) can't skip normalisation.
    const hostname = domainHostnameSchema.parse(input.hostname);
    await this.assertHostnameFree(companyId, hostname, null);

    // At least one sub-check must be enabled, otherwise we'd persist
    // rows that never get exercised — almost certainly user error.
    const flags = {
      checkWhois: input.checkWhois ?? true,
      checkDns: input.checkDns ?? true,
      checkTls: input.checkTls ?? true,
    };
    if (!flags.checkWhois && !flags.checkDns && !flags.checkTls) {
      throw new BadRequestException({
        error: 'NoSubChecksEnabled',
        message: 'Enable at least one of WHOIS, DNS, or TLS.',
      });
    }

    const created = await this.prisma.monitoredDomain.create({
      data: {
        companyId,
        hostname,
        checkWhois: flags.checkWhois,
        checkDns: flags.checkDns,
        checkTls: flags.checkTls,
        alertThresholdDays: input.alertThresholdDays ?? 30,
        visibleToClients: input.visibleToClients ?? false,
        dkimSelectorOverride: normaliseSelectorOverride(
          input.dkimSelectorOverride,
        ),
        createdBy: actor.id,
      },
    });

    await this.audit.log({
      actorId: actor.id,
      action: AUDIT_ACTIONS.domain.create,
      entityType: 'MonitoredDomain',
      entityId: created.id,
      companyId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: null,
      after: {
        hostname: created.hostname,
        checkWhois: created.checkWhois,
        checkDns: created.checkDns,
        checkTls: created.checkTls,
        alertThresholdDays: created.alertThresholdDays,
        visibleToClients: created.visibleToClients,
        dkimSelectorOverride: created.dkimSelectorOverride,
      },
    });
    return this.serialize(created);
  }

  async update(
    actor: AuthedUser,
    companyId: string,
    id: string,
    input: UpdateMonitoredDomainInput,
    meta: AuditMeta,
  ): Promise<SerializedMonitoredDomain> {
    const existing = await this.prisma.monitoredDomain.findFirst({
      where: { id, companyId },
    });
    if (!existing) throw new NotFoundException();
    if (existing.archivedAt) {
      throw new BadRequestException(
        'Cannot edit an archived domain — restore it first.',
      );
    }

    const data: Prisma.MonitoredDomainUncheckedUpdateManyInput = {};
    if (input.hostname !== undefined) {
      const normalised = domainHostnameSchema.parse(input.hostname);
      // A manual domain Google Workspace or Microsoft 365 also lists is synced too.
      if (
        normalised !== existing.hostname &&
        (existing.source !== 'MANUAL' || existing.workspaceRole !== null || existing.microsoftDefault !== null)
      ) {
        // The syncs match on hostname; a rename would orphan this row and
        // the next sweep would recreate the original beside it.
        const from =
          existing.source === 'CLOUDFLARE'
            ? 'Cloudflare'
            : existing.source === 'MICROSOFT_365' || (existing.source === 'MANUAL' && existing.workspaceRole === null)
              ? 'Microsoft 365'
              : 'Google Workspace';
        throw new BadRequestException(
          `This domain is synced from ${from}; its hostname cannot be changed here.`,
        );
      }
      if (normalised !== existing.hostname) {
        await this.assertHostnameFree(companyId, normalised, id);
      }
      data.hostname = normalised;
    }
    if (input.checkWhois !== undefined) data.checkWhois = input.checkWhois;
    if (input.checkDns !== undefined) data.checkDns = input.checkDns;
    if (input.checkTls !== undefined) data.checkTls = input.checkTls;
    if (input.alertThresholdDays !== undefined) {
      data.alertThresholdDays = input.alertThresholdDays;
    }
    if (input.visibleToClients !== undefined) {
      data.visibleToClients = input.visibleToClients;
    }
    if (input.dkimSelectorOverride !== undefined) {
      data.dkimSelectorOverride = normaliseSelectorOverride(
        input.dkimSelectorOverride,
      );
    }

    const nextFlags = {
      checkWhois: (data.checkWhois as boolean | undefined) ?? existing.checkWhois,
      checkDns: (data.checkDns as boolean | undefined) ?? existing.checkDns,
      checkTls: (data.checkTls as boolean | undefined) ?? existing.checkTls,
    };
    if (!nextFlags.checkWhois && !nextFlags.checkDns && !nextFlags.checkTls) {
      throw new BadRequestException({
        error: 'NoSubChecksEnabled',
        message: 'Enable at least one of WHOIS, DNS, or TLS.',
      });
    }

    await this.prisma.monitoredDomain.updateMany({
      where: { id: { equals: id }, companyId: { equals: companyId } },
      data,
    });
    const updated = await this.prisma.monitoredDomain.findFirstOrThrow({
      where: { id: { equals: id }, companyId: { equals: companyId } },
    });

    await this.audit.log({
      actorId: actor.id,
      action: AUDIT_ACTIONS.domain.update,
      entityType: 'MonitoredDomain',
      entityId: id,
      companyId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: {
        hostname: existing.hostname,
        checkWhois: existing.checkWhois,
        checkDns: existing.checkDns,
        checkTls: existing.checkTls,
        alertThresholdDays: existing.alertThresholdDays,
        visibleToClients: existing.visibleToClients,
        dkimSelectorOverride: existing.dkimSelectorOverride,
      },
      after: {
        hostname: updated.hostname,
        checkWhois: updated.checkWhois,
        checkDns: updated.checkDns,
        checkTls: updated.checkTls,
        alertThresholdDays: updated.alertThresholdDays,
        visibleToClients: updated.visibleToClients,
        dkimSelectorOverride: updated.dkimSelectorOverride,
      },
    });
    return this.serialize(updated);
  }

  async archive(
    actor: AuthedUser,
    companyId: string,
    id: string,
    meta: AuditMeta,
  ): Promise<SerializedMonitoredDomain> {
    const existing = await this.prisma.monitoredDomain.findFirst({
      where: { id, companyId },
    });
    if (!existing) throw new NotFoundException();
    if (existing.archivedAt) throw new BadRequestException('Already archived');

    await this.prisma.monitoredDomain.updateMany({
      where: { id, companyId },
      data: { archivedAt: new Date() },
    });
    const updated = await this.prisma.monitoredDomain.findFirstOrThrow({
      where: { id, companyId },
    });
    await this.audit.log({
      actorId: actor.id,
      action: AUDIT_ACTIONS.domain.archive,
      entityType: 'MonitoredDomain',
      entityId: id,
      companyId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: { archivedAt: null },
      after: { archivedAt: updated.archivedAt },
    });
    return this.serialize(updated);
  }

  async restore(
    actor: AuthedUser,
    companyId: string,
    id: string,
    meta: AuditMeta,
  ): Promise<SerializedMonitoredDomain> {
    const existing = await this.prisma.monitoredDomain.findFirst({
      where: { id, companyId },
    });
    if (!existing) throw new NotFoundException();
    if (!existing.archivedAt) throw new BadRequestException('Not archived');

    await this.assertHostnameFree(companyId, existing.hostname, id);
    await this.prisma.monitoredDomain.updateMany({
      where: { id, companyId },
      // Also cancels a pending automatic archive, so the next Cloudflare sync
      // does not archive the domain again.
      data: { archivedAt: null, registrarArchiveAfter: null },
    });
    const updated = await this.prisma.monitoredDomain.findFirstOrThrow({
      where: { id, companyId },
    });
    await this.audit.log({
      actorId: actor.id,
      action: AUDIT_ACTIONS.domain.restore,
      entityType: 'MonitoredDomain',
      entityId: id,
      companyId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: { archivedAt: existing.archivedAt },
      after: { archivedAt: null },
    });
    return this.serialize(updated);
  }

  // ------------------------------------------------------------------
  // Persistence of engine results
  // ------------------------------------------------------------------

  /**
   * Writes a `domain_checks` row and denormalises the summary back onto
   * the parent `monitored_domain`. Called from the BullMQ processor
   * (shared business logic) so both scheduled and ad-hoc "check now"
   * runs produce identical state.
   *
   * Transactional so we never end up with a check row + stale parent.
   */
  async persistCheckResult(args: {
    domainId: string;
    companyId: string;
    result: DomainCheckResult;
    status: DomainStatus;
    actorId: string | null;
    reason: 'scheduled' | 'manual';
    meta: AuditMeta;
  }): Promise<SerializedDomainCheck> {
    const {
      domainId,
      companyId,
      result,
      status,
      actorId,
      reason,
      meta,
    } = args;

    // v2 — `result.score` is `null` when the engine couldn't produce a
    // verdict (every sub-check failed). We persist NULL in that case
    // so the UI can render "Ungraded" rather than a misleading 0%.
    const scorePercent = result.score;
    const schemaVersion = result.details.schemaVersion ?? 1;

    const checkData: Prisma.DomainCheckUncheckedCreateInput = {
      monitoredDomainId: domainId,
      companyId,
      checkedAt: result.checkedAt,
      whoisStatus: result.whois.status,
      dnsStatus: result.dns.status,
      tlsStatus: result.tls.status,
      whoisExpiresAt: safeDate((result.whois as SubCheckResult<WhoisSubResult>).data?.expiresAt),
      tlsExpiresAt: safeDate((result.tls as SubCheckResult<TlsSubResult>).data?.validTo),
      details: result.details as unknown as Prisma.InputJsonValue,
      error: result.aggregateError,
      score: scorePercent,
      schemaVersion,
    };

    const stored = await this.prisma.$transaction(async (tx) => {
      const created = await tx.domainCheck.create({ data: checkData });
      await tx.monitoredDomain.updateMany({
        where: { id: domainId, companyId },
        data: {
          lastCheckedAt: result.checkedAt,
          whoisExpiresAt: checkData.whoisExpiresAt ?? null,
          tlsExpiresAt: checkData.tlsExpiresAt ?? null,
          latestStatus: status,
          // Only update `latestScore` when we have a fresh verdict;
          // leaving it untouched on null-result runs lets the UI keep
          // showing the last good score instead of disappearing the
          // chip on a transient resolver outage.
          ...(scorePercent !== null ? { latestScore: scorePercent } : {}),
        },
      });
      return created;
    });

    // Manual runs are actor-driven writes and must be auditable. We
    // deliberately skip the log for scheduled runs to avoid flooding
    // the audit table with one row per domain per day.
    if (reason === 'manual') {
      await this.audit.log({
        actorId,
        action: AUDIT_ACTIONS.domain.check,
        entityType: 'MonitoredDomain',
        entityId: domainId,
        companyId,
        ip: meta.ip,
        userAgent: meta.userAgent,
        before: null,
        after: {
          status,
          whoisStatus: result.whois.status,
          dnsStatus: result.dns.status,
          tlsStatus: result.tls.status,
          score: scorePercent,
        },
      });
    }

    // Touch unused typings to keep the compiler honest.
    const _dns: SubCheckResult<DnsSubResult> = result.dns;
    void _dns;

    return this.serializeCheck(stored);
  }

  // ------------------------------------------------------------------
  // Helpers
  // ------------------------------------------------------------------

  private async assertHostnameFree(
    companyId: string,
    hostname: string,
    excludeId: string | null,
  ): Promise<void> {
    // Matches the partial unique index on `monitored_domains`:
    // `(company_id, hostname) WHERE archived_at IS NULL`. We filter by
    // the same predicate so the race window between check and insert
    // is one RTT — the DB index is the final authority.
    const clash = await this.prisma.monitoredDomain.findFirst({
      where: {
        companyId,
        hostname,
        archivedAt: null,
        ...(excludeId ? { NOT: { id: excludeId } } : {}),
      },
      select: { id: true },
    });
    if (clash) {
      throw new ConflictException({
        error: 'HostnameTaken',
        hostname,
        message: `This company already monitors "${hostname}".`,
      });
    }
  }

  private serialize(row: MonitoredDomain, role?: UserRole): SerializedMonitoredDomain {
    // Integration ids and the creator's id are staff-only: a client reader
    // gets null, keys kept.
    const staff = role !== 'CLIENT_USER';
    return {
      id: row.id,
      companyId: row.companyId,
      hostname: row.hostname,
      checkWhois: row.checkWhois,
      checkDns: row.checkDns,
      checkTls: row.checkTls,
      alertThresholdDays: row.alertThresholdDays,
      visibleToClients: row.visibleToClients,
      lastCheckedAt: row.lastCheckedAt,
      whoisExpiresAt: row.whoisExpiresAt,
      tlsExpiresAt: row.tlsExpiresAt,
      latestStatus: row.latestStatus,
      latestScore: row.latestScore,
      dkimSelectorOverride: row.dkimSelectorOverride,
      source: row.source,
      registrar: row.registrar,
      registrarAutoRenew: row.registrarAutoRenew,
      registrarLocked: row.registrarLocked,
      registrarRegisteredAt: row.registrarRegisteredAt,
      registrarExpiresAt: row.registrarExpiresAt,
      registrarStatuses: row.registrarStatuses,
      nameservers: row.nameservers,
      registrarSyncedAt: row.registrarSyncedAt,
      registrarMissingSince: row.registrarMissingSince,
      workspaceIntegrationId: staff ? row.workspaceIntegrationId : null,
      workspaceRole: row.workspaceRole,
      workspaceAliasOf: row.workspaceAliasOf,
      workspaceSyncedAt: row.workspaceSyncedAt,
      workspaceMissingSince: row.workspaceMissingSince,
      microsoftIntegrationId: staff ? row.microsoftIntegrationId : null,
      microsoftDefault: row.microsoftDefault,
      microsoftAuthType: row.microsoftAuthType,
      microsoftServices: row.microsoftServices,
      microsoftSyncedAt: row.microsoftSyncedAt,
      microsoftMissingSince: row.microsoftMissingSince,
      archivedAt: row.archivedAt,
      createdBy: staff ? row.createdBy : null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private serializeCheck(row: DomainCheckRow, role?: UserRole): SerializedDomainCheck {
    const details = (row.details ?? {}) as DomainCheckDetails;
    // Raw probe errors can hold internal addresses and resolver output, so
    // they are staff-only. A client reader keeps every status and gets null
    // error text, keys kept.
    const staff = role !== 'CLIENT_USER';
    return {
      id: row.id,
      monitoredDomainId: row.monitoredDomainId,
      companyId: row.companyId,
      checkedAt: row.checkedAt,
      whoisStatus: row.whoisStatus,
      dnsStatus: row.dnsStatus,
      tlsStatus: row.tlsStatus,
      whoisExpiresAt: row.whoisExpiresAt,
      tlsExpiresAt: row.tlsExpiresAt,
      details: staff ? details : withoutErrorText(details),
      error: staff ? row.error : null,
      score: row.score,
      schemaVersion: row.schemaVersion,
    };
  }
}

/**
 * Check details for a client reader: the raw HTTP and TLS error text is
 * removed, with the copy of the TLS text the scorer puts in its evidence.
 */
function withoutErrorText(details: DomainCheckDetails): DomainCheckDetails {
  const { http, tls, score } = details;
  const tlsError = tls?.authorizationError;
  return {
    ...details,
    ...(http ? { http: { ...http, error: null } } : {}),
    ...(tls ? { tls: { ...tls, authorizationError: null } } : {}),
    ...(score && tlsError
      ? {
          score: {
            ...score,
            breakdown: score.breakdown.map((item) =>
              item.evidence === tlsError
                ? { ...item, evidence: 'TLS validator rejected the cert' }
                : item,
            ),
          },
        }
      : {}),
  };
}

function safeDate(d: Date | null | undefined): Date | null {
  if (!d) return null;
  if (Number.isNaN(d.getTime())) return null;
  return d;
}

/**
 * Trim + collapse whitespace inside the comma-separated selector list
 * before persisting. Empty / whitespace-only input round-trips to
 * `null` so the DB column stays semantically meaningful.
 */
function normaliseSelectorOverride(
  raw: string | null | undefined,
): string | null {
  if (raw === undefined || raw === null) return null;
  const cleaned = raw
    .split(/[,\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .join(',');
  return cleaned.length === 0 ? null : cleaned;
}
