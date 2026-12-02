import { createHash, randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { updateCompanySchema } from '@weavestream/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuditLogService } from '../audit/audit.service.js';
import { AUDIT_ACTIONS } from '../audit/audit-actions.js';
import { EnvService } from '../config/env.service.js';
import { normalizeWebsite } from '../companies/companies.service.js';
import { IntegrationsService } from './integrations.service.js';
import { containsSensitiveMaterial } from './sensitive-material.js';
import { IntegrationDriverRegistry } from './drivers/integration-driver.registry.js';
import {
  DriverAuthError,
  DriverRateLimitError,
  DriverResourceUnavailableError,
  type CompanyProfileFacts,
} from './drivers/integration-driver.js';

/** Company columns the fill may write, in a fixed order. */
export const PROFILE_FILL_COLUMNS = [
  'phone',
  'website',
  'addressLine1',
  'addressLine2',
  'city',
  'region',
  'postalCode',
  'country',
] as const satisfies ReadonlyArray<keyof CompanyProfileFacts>;
export type ProfileFillColumn = (typeof PROFILE_FILL_COLUMNS)[number];

const WORKER_META = { ip: '0.0.0.0', userAgent: 'weavestream-worker/integration-company-profile' };

export interface ProfileFillResult {
  /** Columns written (filled or updated). */
  written: ProfileFillColumn[];
  /** Columns a person edited, kept as they are. */
  keptManual: ProfileFillColumn[];
}

/** Short checksum of a stored value; compared, never shown. */
export function profileChecksum(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

/**
 * A source value as the Company column stores it, or null when it is not
 * valid there or looks like a credential (a token in a website's query
 * string): such a value is never stored, shown or audited.
 */
export function profileValue(column: ProfileFillColumn, raw: string | undefined): string | null {
  if (!raw) return null;
  const parsed = updateCompanySchema.safeParse({ [column]: raw });
  if (!parsed.success) return null;
  const value = (parsed.data as Record<string, unknown>)[column];
  if (typeof value !== 'string' || !value) return null;
  const stored = column === 'website' ? normalizeWebsite(value) : value;
  return stored && !containsSensitiveMaterial(stored) ? stored : null;
}

/** Thrown inside the fill transaction to roll back its baselines when the company changed meanwhile. */
class CompanyChangedError extends Error {}

/**
 * The preserve_manual decision for one column:
 *   - empty column: fill it, unless a value was recorded before: then a
 *     person cleared it, and it stays empty;
 *   - the column still holds what this mapping last wrote: follow the source;
 *   - anything else is a person's edit, or a value from before the fill was
 *     turned on (even one that equals the source): keep it, never overwrite.
 * An empty source value never clears a column.
 */
export function decideProfileColumn(
  current: string | null,
  source: string | null,
  baseline: string | undefined,
): 'write' | 'keep' | 'skip' {
  if (source === null) return 'skip';
  if (current === null || current === '') return baseline === undefined ? 'write' : 'keep';
  if (baseline === undefined || baseline !== profileChecksum(current)) return 'keep';
  return current === source ? 'skip' : 'write';
}

/**
 * Opt-in company profile fill (per mapping, `profileFillEnabled`): phone,
 * address and website from the source org, with preserve_manual semantics
 * (see `decideProfileColumn`). This is the only integration path that
 * writes a Company row. Scoped to the mapping's own company; the driver
 * checks the org belongs to the connected account. The update is
 * optimistic (pinned to the row's `updatedAt`), so a concurrent hand edit
 * is never overwritten, and every change is audited with its before and
 * after values.
 */
@Injectable()
export class IntegrationCompanyProfileService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly integrations: IntegrationsService,
    private readonly drivers: IntegrationDriverRegistry,
    private readonly audit: AuditLogService,
    private readonly env: EnvService,
  ) {}

  /** True when the driver can report a company profile. */
  supports(driverKey: string): boolean {
    if (!this.drivers.has(driverKey) || this.drivers.kindOf(driverKey) !== 'pull') return false;
    const driver = this.drivers.get(driverKey);
    return driver.descriptor.capabilities.companyProfile === true && typeof driver.fetchCompanyProfile === 'function';
  }

  async syncMapping(mappingId: string, actorId: string | null): Promise<ProfileFillResult> {
    const result: ProfileFillResult = { written: [], keptManual: [] };
    const mapping = await this.prisma.integrationCompanyMapping.findUnique({
      where: { id: mappingId },
      select: {
        id: true,
        companyId: true,
        externalOrgId: true,
        integrationId: true,
        enabled: true,
        profileFillEnabled: true,
        integration: { select: { driver: true } },
        company: { select: { archivedAt: true } },
      },
    });
    if (!mapping || !mapping.enabled || !mapping.profileFillEnabled || mapping.company.archivedAt) return result;
    if (!this.supports(mapping.integration.driver)) return result;
    // The same actor rule as the sync runner, which then refuses the
    // mapping's resources (and says so on the run): no actor allowed to
    // write this company, no company write.
    if (!actorId) return result;
    try {
      await this.audit.assertIntegrationActor(actorId, mapping.companyId);
    } catch {
      return result;
    }
    const driver = this.drivers.get(mapping.integration.driver);

    const loaded = await this.integrations.loadDriverContext(mapping.integrationId, { externalOrgId: mapping.externalOrgId });
    const facts = await driver.fetchCompanyProfile!(
      {
        config: loaded.config,
        secret: loaded.secret,
        integrationId: mapping.integrationId,
        credentialVersion: loaded.credentialVersion,
        http: {
          timeoutMs: this.env.values.INTEGRATION_HTTP_TIMEOUT_MS,
          maxRetries: this.env.values.INTEGRATION_HTTP_MAX_RETRIES,
          backoffMs: this.env.values.INTEGRATION_HTTP_BACKOFF_MS,
        },
        correlationId: randomUUID(),
      },
      mapping.externalOrgId,
    );
    if (!facts) return result;
    return this.apply(mapping.id, mapping.companyId, mapping.integrationId, facts, actorId);
  }

  /** Applies source facts to the mapping's company. Exposed for the spec and the create-from-source path. */
  async apply(
    mappingId: string,
    companyId: string,
    integrationId: string,
    facts: CompanyProfileFacts,
    actorId: string | null,
  ): Promise<ProfileFillResult> {
    const result: ProfileFillResult = { written: [], keptManual: [] };
    // Still opted in, still enabled: checked again here, because the source
    // read ran outside this transaction.
    const optedIn = { id: mappingId, companyId, enabled: true, profileFillEnabled: true };
    try {
      await this.prisma.$transaction(async (tx) => {
        const company = await tx.company.findUnique({
          where: { id: companyId },
          select: { id: true, archivedAt: true, updatedAt: true, ...Object.fromEntries(PROFILE_FILL_COLUMNS.map((c) => [c, true])) },
        });
        const mapping = await tx.integrationCompanyMapping.findFirst({
          where: optedIn,
          select: { profileFillChecksums: true },
        });
        if (!company || company.archivedAt || !mapping) return;
        const row = company as unknown as Record<ProfileFillColumn, string | null> & { updatedAt: Date };
        const baselines = { ...((mapping.profileFillChecksums ?? {}) as Record<string, string>) };
        const data: Partial<Record<ProfileFillColumn, string>> = {};
        const before: Record<string, string | null> = {};
        const after: Record<string, string> = {};
        for (const column of PROFILE_FILL_COLUMNS) {
          const source = profileValue(column, facts[column]);
          const decision = decideProfileColumn(row[column] ?? null, source, baselines[column]);
          if (decision === 'write') {
            data[column] = source!;
            before[column] = row[column] ?? null;
            after[column] = source!;
            baselines[column] = profileChecksum(source!);
            result.written.push(column);
          } else if (decision === 'keep') {
            result.keptManual.push(column);
          }
        }
        // A baseline changes only with a written column: a run that wrote none changes nothing.
        if (result.written.length === 0) return;
        // The baselines first: the write locks the mapping row, so an opt-out
        // either committed before (no row matches, nothing is written) or waits
        // for this transaction.
        const locked = await tx.integrationCompanyMapping.updateMany({
          where: optedIn,
          data: { profileFillChecksums: baselines as Prisma.InputJsonValue },
        });
        if (locked.count !== 1) {
          result.written = [];
          return;
        }
        // Pinned to the row read above: a hand edit in between wins (the
        // baselines roll back), and the next sync decides again from the new value.
        const updated = await tx.company.updateMany({
          where: { id: companyId, updatedAt: row.updatedAt, archivedAt: null },
          data,
        });
        if (updated.count !== 1) throw new CompanyChangedError();
        await this.audit.logWithClient(tx, {
          actorId,
          action: AUDIT_ACTIONS.integration.companyProfileFill,
          entityType: 'Company',
          entityId: companyId,
          companyId,
          ip: WORKER_META.ip,
          userAgent: WORKER_META.userAgent,
          before,
          after: { ...after, integrationId, integrationCompanyMappingId: mappingId },
        });
      });
    } catch (e) {
      if (!(e instanceof CompanyChangedError)) throw e;
      result.written = [];
    }
    return result;
  }
}

/**
 * Run-warning text for a failed profile fill. Driver errors carry fixed,
 * operator-safe text; anything else gets a generic line.
 */
export function profileFillWarning(err: unknown): string {
  const known = err instanceof DriverAuthError || err instanceof DriverRateLimitError || err instanceof DriverResourceUnavailableError;
  const detail = known ? (err as Error).message : 'an internal error occurred (see the worker log)';
  return `Company details were not filled from the source: ${detail}`;
}
