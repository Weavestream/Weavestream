import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import {
  integrationProvenanceSchema,
  integrationReconstructionGapInputSchema,
  integrationSectionSchema,
  integrationTransformSchema,
  stripNul,
} from '@weavestream/shared';
import type {
  IntegrationSection,
  SafeIntegrationProvenance,
  SyncRunConflict,
  SyncRunTotals,
} from '@weavestream/shared';
import { lockIdentityAssets, lockableMatchValue } from '../assets/identity-lock.js';
import type { MatchFirstIndexCache } from '../assets/assets.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuditLogService, type AuditEntry } from '../audit/audit.service.js';
import { EnvService } from '../config/env.service.js';
import { IntegrationsService } from './integrations.service.js';
import { IntegrationDriverRegistry } from './drivers/integration-driver.registry.js';
import {
  DriverAuthError,
  DriverResourceUnavailableError,
  DriverSourceVersionHoldError,
  type DriverFetchPage,
  type DriverNote,
  type DriverRedaction,
  type DriverBlockedInput,
  type DriverObservedField,
  type DriverRecord,
  type FetchRecordsContext,
  type LegacyDriverRecord,
} from './drivers/integration-driver.js';
import { describeError } from '../common/describe-error.js';
import { FieldTypesRegistry } from '../field-types/field-types.registry.js';
import { IntegrationTransformService } from './transforms/integration-transform.service.js';
import { ReconstructionWriterRegistry } from './reconstruction/reconstruction-writer.registry.js';
import {
  type AssetReconstructionInput,
  type ReconstructionDependencyRef,
  type ReconstructionInput,
  type ReconstructionWriteContext,
  type ReconstructionWriteOutcome,
  type ReconstructionWriter,
} from './reconstruction/reconstruction-target.js';
import { integrationAssetExternalSource } from './integration-asset-source.js';
import { loadIntegrationPriority } from './integration-priority.service.js';
import { IntegrationProvenanceService } from './reconstruction/integration-provenance.service.js';
import { IntegrationCompletenessService } from './reconstruction/integration-completeness.service.js';
import { scanSensitiveMaterial } from './sensitive-material.js';
import { keptLocalFingerprints, mergeFieldDiffs } from './field-diffs.js';
import {
  integrationTargetAuditAction,
  integrationTargetAuditAfter,
} from '../audit/audit-actions.js';
import { RECONSTRUCTION_RUNTIME_LIMITS } from './reconstruction/reconstruction-limits.js';
import {
  PRESENCE_BASELINE_MIN_RECORDS,
  accumulatePresence,
  buildFieldPresence,
  fieldDriftMessage,
  findFieldDrift,
  presenceKey,
  mergeFieldHold,
  parseFieldHold,
  parseFieldPresence,
  parseRemovalHold,
  parseVersionHold,
  removalHoldMessage,
  validateObservedFields,
  watchedPaths,
  type PresenceCount,
} from './sync-holds.js';

export { RECONSTRUCTION_RUNTIME_LIMITS } from './reconstruction/reconstruction-limits.js';

/** Executes one resource inside a mapping DAG through its native writer. */

export interface MappingRunInput {
  syncRunId: string;
  integrationCompanyMappingId: string;
  /** Resource selected by the per-mapping DAG worker. */
  resourceId: string;
  dryRun: boolean;
  /** Triggered-by user id for audit attribution; null on scheduled runs. */
  actorId: string | null;
  mode?: 'incremental' | 'full';
  /**
   * The run accepts held source changes (read from the run row, set only by
   * an operator with `integration.manage`): field drift does not hold
   * pages, the mass-removal threshold is skipped (the two-miss rule stays),
   * the presence baseline is rebuilt, and both holds clear. Ignored on dry
   * runs.
   */
  acceptSourceChanges?: boolean;
}

export interface MappingRunOutcome {
  status: 'succeeded' | 'failed';
  /** Per-resource counters for this single (mapping, resource) job. */
  totals: SyncRunTotals;
  conflicts: SyncRunConflict[];
  error: string | null;
  companyId: string;
  /** Resource key the job ran against — used by the per-mapping merge. */
  resourceKey: string;
}

export interface ValidatedDriverFetchPage {
  records: DriverRecord[];
  hasMore: boolean;
  cursor: string | null;
  schemaVersion: string;
  snapshotAt: string;
  blockedInputs: DriverBlockedInput[];
  sourceHighWater: string | null;
  terminal: boolean;
  /** The driver's field-presence report; null when absent or not well formed. */
  observedFields: DriverObservedField[] | null;
  /** Records synced with values withheld; malformed entries are dropped. */
  redactions: DriverRedaction[];
  /** Informational counts for the run; malformed entries are dropped. */
  notes: DriverNote[];
}

export function validateDriverFetchPage(
  page: Partial<DriverFetchPage> & Pick<DriverFetchPage, 'records' | 'hasMore' | 'cursor'>,
  state: {
    traversalStartedAt: string;
    previousCursor: string | null;
    expectedSchemaVersion: string | null;
    expectedSnapshotAt: string | null;
  },
): ValidatedDriverFetchPage {
  if (
    !Array.isArray(page.records) ||
    page.records.length > RECONSTRUCTION_RUNTIME_LIMITS.recordsPerPage
  ) {
    throw new BadRequestException('Driver page records are invalid or unbounded.');
  }
  const schemaVersion = page.schemaVersion ?? 'legacy';
  if (schemaVersion.length < 1 || schemaVersion.length > 32) {
    throw new BadRequestException('Driver page schemaVersion must contain 1 to 32 characters.');
  }
  const snapshotAt = page.snapshotAt ?? state.expectedSnapshotAt ?? state.traversalStartedAt;
  assertIsoDate(snapshotAt, 'snapshotAt');
  if (page.sourceHighWater != null) assertIsoDate(page.sourceHighWater, 'sourceHighWater');
  const terminal = page.terminal ?? (!page.hasMore && page.cursor === null);
  if (page.hasMore && (page.cursor === null || terminal)) {
    throw new BadRequestException('A nonterminal driver page requires a non-null cursor.');
  }
  if (terminal && (page.hasMore || page.cursor !== null)) {
    throw new BadRequestException('A terminal driver page requires hasMore=false and cursor=null.');
  }
  if (page.cursor !== null && page.cursor === state.previousCursor) {
    throw new BadRequestException('Driver page cursor did not advance.');
  }
  if (state.expectedSchemaVersion && schemaVersion !== state.expectedSchemaVersion) {
    throw new BadRequestException('Driver page schemaVersion must remain stable across pages.');
  }
  if (state.expectedSnapshotAt && snapshotAt !== state.expectedSnapshotAt) {
    throw new BadRequestException('Driver page snapshotAt must remain stable across pages.');
  }
  if (page.sourceHighWater && page.sourceHighWater > snapshotAt) {
    throw new BadRequestException('Driver page sourceHighWater cannot exceed snapshotAt.');
  }
  const rawBlockedInputs = page.blockedInputs ?? [];
  if (!Array.isArray(rawBlockedInputs)) {
    throw new BadRequestException('Driver blockedInputs must be a list.');
  }
  // A gap notice that is malformed or not sanitized costs that notice, not
  // the page: it is replaced by a generic gap that keeps the traversal
  // non-authoritative, so nothing is archived because of it. Past the page
  // bound, the rest is folded into one overflow gap the same way.
  const limit = RECONSTRUCTION_RUNTIME_LIMITS.gapsPerPage;
  const blockedInputs: DriverBlockedInput[] = [];
  for (const blocked of rawBlockedInputs.slice(0, limit - 1)) {
    blockedInputs.push(isSanitizedBlockedInput(blocked, state.traversalStartedAt) ? blocked : {
      kind: 'validation',
      externalId: null,
      message: 'The integration reported a record it could not sync, in a form Weavestream could not read.',
      details: { reasonCode: 'invalid_blocked_input' },
    });
  }
  if (rawBlockedInputs.length > limit - 1) {
    blockedInputs.push({
      kind: 'validation',
      externalId: null,
      message: 'Additional bounded gap observations require operator review.',
      details: {
        reasonCode: 'gap_observation_overflow',
        candidateCount: Math.min(rawBlockedInputs.length - (limit - 1), 1_000_000),
      },
    });
  }
  return {
    records: page.records,
    hasMore: page.hasMore,
    cursor: page.cursor,
    schemaVersion,
    snapshotAt,
    blockedInputs,
    sourceHighWater: page.sourceHighWater ?? null,
    terminal,
    observedFields: validateObservedFields(page.observedFields),
    redactions: validateRedactions(page.redactions),
    notes: validateNotes(page.notes),
  };
}

function validateNotes(notes: unknown): DriverNote[] {
  if (!Array.isArray(notes)) return [];
  return notes.slice(0, MAX_DRIVER_NOTES).flatMap((note: Partial<DriverNote> | null) =>
    note && typeof note.code === 'string' && note.code.length > 0 && note.code.length <= 64 &&
    typeof note.message === 'string' && note.message.length > 0 && note.message.length <= 200 &&
    Number.isSafeInteger(note.count) && note.count! > 0
      ? [{ code: note.code, count: note.count!, message: note.message }]
      : [],
  );
}

function isSanitizedBlockedInput(blocked: DriverBlockedInput, at: string): boolean {
  if (
    !blocked ||
    typeof blocked.message !== 'string' ||
    blocked.message.length < 1 ||
    blocked.message.length > 512 ||
    (blocked.externalId !== null && (typeof blocked.externalId !== 'string' || blocked.externalId.length > 1_024))
  ) {
    return false;
  }
  return integrationReconstructionGapInputSchema.safeParse({
    companyId: '00000000-0000-0000-0000-000000000000',
    integrationCompanyMappingId: '00000000-0000-0000-0000-000000000000',
    resourceId: '00000000-0000-0000-0000-000000000000',
    externalId: blocked.externalId,
    kind: blocked.kind,
    message: blocked.message,
    details: blocked.details ?? {},
    firstSeenAt: at,
    lastSeenAt: at,
    resolvedAt: null,
  }).success;
}

const MAX_REDACTIONS_PER_PAGE = 1_000;
const MAX_REDACTION_PATHS = 20;
const REDACTION_PATH_PATTERN = /^[A-Za-z0-9_$.[\]()…-]{1,200}$/u;

/**
 * The driver's redaction report, bounded. A path that is not a plain key
 * path, or that the scan flags, is dropped (the count stays). An entry
 * without a usable id is dropped; the record was still written.
 */
function validateRedactions(raw: unknown): DriverRedaction[] {
  if (!Array.isArray(raw)) return [];
  const output: DriverRedaction[] = [];
  for (const entry of raw.slice(0, MAX_REDACTIONS_PER_PAGE)) {
    if (!entry || typeof entry !== 'object') continue;
    const { externalId, count, fieldPaths } = entry as Partial<DriverRedaction>;
    if (
      typeof externalId !== 'string' || externalId.length < 1 || externalId.length > 512 ||
      scanSensitiveMaterial(externalId) !== 'safe'
    ) continue;
    const paths = Array.isArray(fieldPaths)
      ? fieldPaths
        .filter((path): path is string =>
          typeof path === 'string' && REDACTION_PATH_PATTERN.test(path) && scanSensitiveMaterial(path) === 'safe')
        .slice(0, MAX_REDACTION_PATHS)
      : [];
    const safeCount = typeof count === 'number' && Number.isSafeInteger(count) && count > 0
      ? Math.min(count, 1_000_000)
      : Math.max(paths.length, 1);
    output.push({ externalId, count: safeCount, fieldPaths: paths });
  }
  return output;
}

/** Run-warning text for one redacted record: id, count, key paths. Never a value. */
export function redactionWarningMessage(redaction: DriverRedaction): string {
  const shown = redaction.fieldPaths.slice(0, 3).join(', ');
  const more = redaction.fieldPaths.length > 3 ? ` and ${redaction.fieldPaths.length - 3} more` : '';
  const where = shown ? ` (${shown}${more})` : '';
  const values = redaction.count === 1 ? '1 value' : `${redaction.count} values`;
  return `Weavestream withheld ${values} that looked like credentials${where}. The rest of the record was synced.`
    .slice(0, 500);
}

function assertIsoDate(value: string, field: string): void {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new BadRequestException(`Driver page ${field} must be an ISO date.`);
  }
  if (new Date(value).toISOString() !== value) {
    throw new BadRequestException(`Driver page ${field} must be a canonical ISO date.`);
  }
}

@Injectable()
export class IntegrationSyncRunnerService {
  private readonly logger = new Logger(IntegrationSyncRunnerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly env: EnvService,
    private readonly audit: AuditLogService,
    private readonly integrations: IntegrationsService,
    private readonly drivers: IntegrationDriverRegistry,
    private readonly transforms: IntegrationTransformService,
    private readonly writers: ReconstructionWriterRegistry,
    private readonly provenance: IntegrationProvenanceService,
    private readonly completeness: IntegrationCompletenessService,
    private readonly fieldTypes: FieldTypesRegistry,
  ) {}

  async runMapping(input: MappingRunInput): Promise<MappingRunOutcome> {
    const totals = emptyTotals();
    const conflicts: SyncRunConflict[] = [];
    const mapping = await this.prisma.integrationCompanyMapping.findUnique({
      where: { id: input.integrationCompanyMappingId },
      include: { integration: { select: { id: true, driver: true } } },
    });
    if (!mapping) {
      throw new NotFoundException(
        `IntegrationCompanyMapping ${input.integrationCompanyMappingId} not found`,
      );
    }
    const resource = await this.prisma.integrationResource.findFirst({
      where: { id: input.resourceId, integrationId: mapping.integrationId },
      include: {
        fieldMappings: {
          include: {
            targetField: {
              select: { id: true, slug: true, fieldType: true, options: true, archivedAt: true },
            },
          },
        },
        assetLayout: { include: { fields: { orderBy: { position: 'asc' } } } },
      },
    });
    if (!resource) {
      throw new NotFoundException(`IntegrationResource ${input.resourceId} not found.`);
    }
    if (!resource.enabled) {
      return { status: 'succeeded', totals, conflicts, error: null, companyId: mapping.companyId, resourceKey: resource.resourceKey };
    }
    // A resource row the driver no longer declares (a removed resource, still
    // enabled in the database) is skipped with a run warning: the driver
    // cannot fetch it, and failing would fail every run of the mapping.
    const declared = this.drivers.get(mapping.integration.driver).descriptor?.resources;
    if (declared && !declared.some((candidate) => candidate.key === resource.resourceKey)) {
      this.logger.warn(
        `Skipping resource ${resource.resourceKey}: driver ${mapping.integration.driver} no longer declares it (integration=${mapping.integrationId})`,
      );
      conflicts.push({
        kind: 'validation_error',
        externalId: '',
        message: `Skipped resource "${resource.resourceKey}": the ${mapping.integration.driver} driver no longer provides it. Disable or remove it in the integration settings.`,
      });
      return { status: 'succeeded', totals, conflicts, error: null, companyId: mapping.companyId, resourceKey: resource.resourceKey };
    }
    if (
      resource.targetKind === 'asset' &&
      (!resource.assetLayoutId || !resource.assetLayout || resource.fieldMappings.length === 0)
    ) {
      throw new BadRequestException(
        `Asset resource ${resource.resourceKey} requires an asset layout and field mappings.`,
      );
    }
    if (!input.actorId) {
      totals.blocked += 1;
      totals.missingDependency += 1;
      conflicts.push({
        kind: 'validation_error', externalId: '',
        message: 'missing_audit_actor: no authorized integration audit actor is available.',
      });
      return { status: 'failed', totals, conflicts, error: 'missing_audit_actor', companyId: mapping.companyId, resourceKey: resource.resourceKey };
    }
    try {
      await this.audit.assertIntegrationActor(input.actorId, mapping.companyId);
    } catch {
      totals.blocked += 1;
      totals.missingDependency += 1;
      conflicts.push({
        kind: 'validation_error', externalId: '',
        message: 'missing_audit_actor: the integration audit actor is not authorized for this company.',
      });
      return {
        status: 'failed', totals, conflicts, error: 'missing_audit_actor',
        companyId: mapping.companyId, resourceKey: resource.resourceKey,
      };
    }

    const mode = input.mode ?? 'incremental';
    const checkpoint = await this.prisma.integrationSyncCheckpoint.findUnique({
      where: {
        integrationCompanyMappingId_resourceId_mode: {
          integrationCompanyMappingId: mapping.id,
          resourceId: resource.id,
          mode,
        },
      },
    });
    // An accepted source version belongs to the mapping and resource, not to
    // one mode. A mode with no checkpoint when the version was accepted
    // (for example the first incremental run after an accepting full run)
    // reads it from a sibling checkpoint, so it does not pause again.
    const acceptedSourceVersion = checkpoint?.acceptedSourceVersion
      ?? (await this.prisma.integrationSyncCheckpoint.findFirst({
        where: {
          companyId: mapping.companyId,
          integrationCompanyMappingId: mapping.id,
          resourceId: resource.id,
          acceptedSourceVersion: { not: null },
        },
        orderBy: { updatedAt: 'desc' },
        select: { acceptedSourceVersion: true },
      }))?.acceptedSourceVersion
      ?? null;
    const driver = this.drivers.get(mapping.integration.driver);
    const claimUnboundMatches = driver.descriptor?.resources?.some(
      (candidate) =>
        candidate.key === resource.resourceKey &&
        (candidate.matchSuggestions !== undefined || candidate.matchFirst === true),
    ) ?? false;
    // Opt-in difference tracking: resources that fill standard layout fields.
    const recordFieldDiffs = driver.descriptor?.resources?.some(
      (candidate) =>
        candidate.key === resource.resourceKey && (candidate.standardFields?.length ?? 0) > 0,
    ) ?? false;
    // One lowercased match-first index per run, shared by every record.
    const matchFirstIndexes: MatchFirstIndexCache = new Map();
    const notes = new Map<string, DriverNote>();
    // Several integrations on one asset: match-first may co-bind to assets
    // owned by drivers that also fill standard fields (legacy drivers keep
    // their own assets), and the priority order, read once per run, decides
    // who owns each field. A driver key is the external source of that
    // driver's assets (see integrationAssetExternalSource).
    const coBindSources = claimUnboundMatches && recordFieldDiffs
      ? this.drivers.list()
        .filter((d) => d.resources.some((r) => (r.standardFields?.length ?? 0) > 0))
        .map((d) => d.key)
      : [];
    const resourceDescriptor = driver.descriptor?.resources?.find((candidate) => candidate.key === resource.resourceKey);
    // Adoption (`adoptsFromResourceKeys`): only while those sibling resources are disabled.
    const adoptFromResourceIds = await this.disabledSiblingResourceIds(
      mapping.integrationId,
      resourceDescriptor?.adoptsFromResourceKeys,
    );
    const activeMappings = resource.fieldMappings.filter((field) => field.targetField && field.targetField.archivedAt === null);
    const integrationPriority = recordFieldDiffs
      ? withFieldOrders(
        { driver: mapping.integration.driver, order: await loadIntegrationPriority(this.prisma, this.drivers) },
        activeMappings,
        this.drivers.list(),
      )
      : undefined;
    // The identity rules of the resource (see IntegrationAssetWriteInput.identityGuard).
    const identityGuardFieldId = resourceDescriptor?.identityGuardField
      ? activeMappings.find((field) => field.sourceField === resourceDescriptor.identityGuardField)?.targetField?.id
      : undefined;
    const identityGuard = resourceDescriptor?.identityGuardField || resourceDescriptor?.unverifiedFillsBlanksOnly
      ? {
          ...(identityGuardFieldId ? { fieldId: identityGuardFieldId } : {}),
          unverifiedFillsBlanksOnly: resourceDescriptor.unverifiedFillsBlanksOnly === true,
        }
      : undefined;
    // OAuth drivers: only the connection of this mapping's own tenant.
    const loaded = await this.integrations.loadDriverContext(mapping.integrationId, {
      externalOrgId: mapping.externalOrgId,
    });
    const traversalStartedAt = new Date().toISOString();
    const acceptSourceChanges = input.acceptSourceChanges === true && !input.dryRun;
    const fetchCtx: FetchRecordsContext = {
      config: loaded.config,
      secret: loaded.secret,
      oauthClient: loaded.oauthClient,
      connectionId: loaded.connectionId,
      credentialVersion: loaded.credentialVersion,
      integrationId: loaded.integrationId,
      http: {
        timeoutMs: this.env.values.INTEGRATION_HTTP_TIMEOUT_MS,
        maxRetries: this.env.values.INTEGRATION_HTTP_MAX_RETRIES,
        backoffMs: this.env.values.INTEGRATION_HTTP_BACKOFF_MS,
      },
      correlationId: randomUUID(),
      externalOrgId: mapping.externalOrgId,
      resourceKey: resource.resourceKey,
      filter: (mapping.filter ?? {}) as Record<string, unknown>,
      mode,
      updatedSince:
        mode === 'incremental' && checkpoint?.highWaterAt
          ? checkpoint.highWaterAt.toISOString()
          : null,
      snapshotAt:
        checkpoint?.cursor !== null && checkpoint?.cursor !== undefined && checkpoint.snapshotAt
          ? checkpoint.snapshotAt.toISOString()
          : null,
      acceptedSourceVersion,
      acceptAnySourceVersion: acceptSourceChanges,
    };

    let cursor = checkpoint?.cursor ?? null;
    // A mid-traversal resume must keep the schema version that produced the
    // pages already written under this snapshot; a driver that comes back
    // with a different version fails validation instead of silently mixing
    // wire schemas within one snapshot. Null (pre-column checkpoints) pins
    // nothing, matching a fresh traversal.
    let schemaVersion: string | null = cursor !== null
      ? checkpoint?.schemaVersion ?? null
      : null;
    let snapshotAt = checkpoint?.cursor !== null && checkpoint?.cursor !== undefined
      ? checkpoint.snapshotAt?.toISOString() ?? null
      : null;
    let traversalHighWater = checkpoint?.highWaterAt?.toISOString() ?? null;
    let traversalAuthoritative = checkpoint?.cursor != null
      ? checkpoint.authoritative ?? true
      : true;
    const seenCursors = new Set<string>();
    if (cursor !== null) seenCursors.add(cursor);
    // Source field keys the legacy records of this traversal carried, kept on
    // the checkpoint so Field mappings can flag a mapped key the source
    // stopped sending. Only a traversal this call saw from its first page
    // has the whole set; a resumed one leaves the stored keys as they are.
    const sourceFieldKeys = new Set<string>();
    const traversalStartedFresh = cursor === null;
    // Field presence (see sync-holds.ts): the baseline on this checkpoint
    // decides which fields are watched, and this traversal's totals rebuild
    // it when the traversal is clean. Only drivers that report
    // `observedFields` take part; for the others nothing is watched.
    const sourceLabel = driver.descriptor?.label ?? mapping.integration.driver;
    const resourceLabel =
      declared?.find((candidate) => candidate.key === resource.resourceKey)?.label ??
      resource.resourceKey;
    const watched = acceptSourceChanges
      ? []
      : watchedPaths(parseFieldPresence(checkpoint?.fieldPresence));
    const presenceTotals = new Map<string, PresenceCount>();
    let presenceComplete = true;
    let presenceRecords = 0;
    let fieldDriftSeen = false;
    let fieldHold = parseFieldHold(checkpoint?.fieldHold);
    const driftWarned = new Set<string>();
    let pages = 0;
    // Per-field legacy projection drops accumulate across the traversal and
    // surface as ONE authority-neutral gap observation per page flush
    // (externalId null + stable reasonCode share one dedupe row), so a
    // fleet-wide bad mapping stays a single operator-visible row instead of
    // one per device — and never fails the run or blocks the record.
    const legacyFieldDrops = new Map<string, number>();
    const recordLegacyFieldDrop = (drop: LegacyFieldDrop): void => {
      const path = [...`${drop.sourceField} -> ${drop.targetSlug}`]
        .slice(0, 256)
        .join('');
      legacyFieldDrops.set(path, (legacyFieldDrops.get(path) ?? 0) + 1);
    };
    try {
      while (true) {
        let rawPage: Awaited<ReturnType<typeof driver.fetchRecords>>;
        try {
          rawPage = await driver.fetchRecords({ ...fetchCtx, snapshotAt }, cursor);
        } catch (error) {
          // The tenant cannot provide this resource at all (not licensed, an
          // optional permission not granted): skip it with a run warning,
          // like a resource the driver no longer declares. Nothing is
          // reconciled, so existing bindings are neither staled nor archived.
          if (error instanceof DriverResourceUnavailableError && pages === 0) {
            conflicts.push({
              kind: 'validation_error',
              externalId: '',
              message: `Skipped resource "${resource.resourceKey}": ${error.message}`.slice(0, 500),
            });
            return { status: 'succeeded', totals, conflicts, error: null, companyId: mapping.companyId, resourceKey: resource.resourceKey };
          }
          // The source reported a schema version Weavestream does not know:
          // pause. Nothing from this response is read, written, or archived.
          if (error instanceof DriverSourceVersionHoldError) {
            if (!input.dryRun) {
              await this.holdForSourceVersion(mapping, resource.id, mode, checkpoint, error.sourceVersion);
            }
            totals.paused = 1;
            conflicts.length = Math.min(conflicts.length, MAX_RUN_CONFLICTS - 1);
            conflicts.push({ kind: 'validation_error', externalId: '', message: error.message.slice(0, 500) });
            return { status: 'succeeded', totals, conflicts, error: null, companyId: mapping.companyId, resourceKey: resource.resourceKey };
          }
          throw error;
        }
        const page = validateDriverFetchPage(rawPage, {
          traversalStartedAt,
          previousCursor: cursor,
          expectedSchemaVersion: schemaVersion,
          expectedSnapshotAt: snapshotAt,
        });
        schemaVersion = page.schemaVersion;
        snapshotAt = page.snapshotAt;
        if (page.cursor !== null) {
          if (seenCursors.has(page.cursor)) {
            throw new BadRequestException('Driver page cursor cycle detected.');
          }
          seenCursors.add(page.cursor);
        }
        if (page.sourceHighWater) {
          if (traversalHighWater && page.sourceHighWater < traversalHighWater) {
            throw new BadRequestException(
              'Driver source high-water cannot regress within a traversal.',
            );
          }
          traversalHighWater = page.sourceHighWater;
        }
        pages += 1;
        if (pages > RECONSTRUCTION_RUNTIME_LIMITS.pagesPerTraversal) {
          throw new BadRequestException('Driver traversal exceeded 1000 pages.');
        }

        collectSourceFieldKeys(sourceFieldKeys, page.records);
        if (!page.observedFields || !accumulatePresence(presenceTotals, page.observedFields)) {
          presenceComplete = false;
        }
        presenceRecords += page.records.length;
        const fieldDrift = findFieldDrift(watched, page.observedFields);
        const holdPage = fieldDrift.length > 0;
        if (holdPage) fieldDriftSeen = true;

        const pageTotals = emptyTotals();
        const pageConflicts: SyncRunConflict[] = [];
        let pageAuthoritative = true;
        const processPage = async (tx: Prisma.TransactionClient): Promise<void> => {
          const runClaim = await tx.integrationSyncRun.updateMany({
            where: {
              id: input.syncRunId,
              status: { in: ['queued', 'running'] },
            },
            data: { status: 'running' },
          });
          if (runClaim.count !== 1) {
            throw new BadRequestException(
              `Sync run ${input.syncRunId} is cancelled or not active; page reconciliation was rolled back.`,
            );
          }
          const observedAt = new Date(page.snapshotAt);
          if (!input.dryRun) {
            // Scope serialization point, acquired BEFORE the first
            // target or binding write of the page. Pages lock targets
            // before bindings while the stale sweep transitions
            // bindings before archiving targets; without this common
            // top lock, overlapping same-scope transactions can
            // deadlock on that inversion or reactivate a binding whose
            // target a sweep archived after the page's own target
            // write had already run. Dry runs write nothing and skip
            // it (the lock's absent-row branch would seed the
            // watermark tombstone — a write).
            await this.provenance.lockScope(tx, {
              companyId: mapping.companyId,
              integrationCompanyMappingId: mapping.id,
              resourceId: resource.id,
              observedAt,
            });
          }
          if (identityGuard && !input.dryRun && !holdPage) {
            await lockIdentityAssets(tx, {
              companyId: mapping.companyId,
              integrationCompanyMappingId: mapping.id,
              resourceId: resource.id,
              ...identityLockInputs(page.records, resource, mapping.externalOrgId),
            });
            // Built before the locks were held: it may miss what another
            // integration has committed since.
            matchFirstIndexes.clear();
          }
          // Field drift: the source stopped sending a field that was always
          // present. Write nothing from this page (no record, binding, gap,
          // or "seen" refresh), so a renamed key never reads as an empty
          // value, and keep the traversal non-authoritative so no stale
          // sweep runs. The checkpoint still advances, with a field hold.
          if (holdPage) {
            pageAuthoritative = false;
            pageTotals.fetched += page.records.length;
            pageTotals.blocked += page.records.length;
            const newDrift = fieldDrift.filter((path) => !driftWarned.has(presenceKey(path)));
            if (newDrift.length > 0) {
              pageConflicts.push({
                kind: 'validation_error',
                externalId: '',
                message: fieldDriftMessage(sourceLabel, resourceLabel, newDrift),
              });
            }
          }
          const pageGaps: Array<{
            externalId: string | null;
            syncRecordId: string | null;
            kind: DriverBlockedInput['kind'];
            message: string;
            details: Record<string, unknown>;
          }> = [];
          const targetAuditEntries: AuditEntry[] = [];
          let droppedGapCount = 0;
          const observeGap = (gap: (typeof pageGaps)[number]): void => {
            if (pageGaps.length < RECONSTRUCTION_RUNTIME_LIMITS.gapsPerPage - 1) {
              pageGaps.push(gap);
            }
            else droppedGapCount += 1;
          };
          for (const blocked of holdPage ? [] : page.blockedInputs) {
            if (
              blocked.kind === 'synchronization_error' &&
              blocked.details?.retryable === true
            ) {
              throw new Error(blocked.message);
            }
            this.accumulateBlockedInput(pageTotals, pageConflicts, blocked);
            if (isNonAuthoritativeGap(blocked.kind)) pageAuthoritative = false;
            observeGap({
              externalId: blocked.externalId,
              syncRecordId: null,
              kind: blocked.kind,
              message: blocked.message,
              details: { ...(blocked.details ?? {}) },
            });
            if (!input.dryRun && blocked.externalId) {
              await this.markBlockedBindingSeen(
                tx, mapping, resource, blocked.externalId, observedAt,
              );
            }
          }
          // Values withheld in place: the records are written below as usual;
          // each one is a run warning (id, count, key paths, never a value).
          for (const redaction of holdPage ? [] : page.redactions) {
            pageTotals.redacted += 1;
            pageConflicts.push({
              kind: 'secret_redacted',
              externalId: redaction.externalId,
              message: redactionWarningMessage(redaction),
            });
          }
          for (const record of holdPage ? [] : page.records) {
            pageTotals.fetched += 1;
            let reconstruction: ReconstructionInput | null;
            const safeRecord = record.reconstructionInput === undefined
              ? stripNul(record)
              : record;
            try {
              reconstruction = this.toReconstructionInput(
                safeRecord, resource, mapping, recordLegacyFieldDrop,
              );
              if (reconstruction === null) continue;
              this.assertTypedIdentity(reconstruction, resource.targetKind, mapping.externalOrgId, resource.resourceKey);
            } catch {
              pageAuthoritative = false;
              pageTotals.blocked += 1;
              pageTotals.errors += 1;
              pageConflicts.push({
                kind: 'validation_error', externalId: '',
                message: 'Source record failed bounded reconstruction validation.',
              });
              observeGap({
                externalId: safeRecord.reconstructionInput?.externalId ?? safeRecord.externalId ?? null,
                syncRecordId: null,
                kind: 'validation',
                message: 'Source record failed bounded reconstruction validation.',
                details: { reasonCode: 'invalid_reconstruction_input' },
              });
              continue;
            }
            const legacyRawId = safeRecord.reconstructionInput === undefined
              ? safeRecord.externalId
              : null;
            // Typed inputs carry no section; legacy records replace theirs on
            // every sync (absent clears it). An invalid section is dropped
            // with a run warning and never fails the record.
            const section = safeRecord.reconstructionInput === undefined
              ? parseRecordSection(safeRecord.section)
              : undefined;
            const sourceKind = safeRecord.reconstructionInput === undefined
              ? parseSourceKind(safeRecord.sourceKind)
              : undefined;
            if (section === 'invalid') {
              pageConflicts.push({
                kind: 'validation_error',
                externalId: reconstruction.externalId,
                message: 'Integration section failed validation and was dropped.',
              });
            }
            const writeNow = new Date();
            const existing = await this.findAndMigrateBinding(
              tx,
              mapping.id,
              resource.id,
              reconstruction.externalId,
              legacyRawId,
              mapping.integrationId,
              reconstruction,
              writeNow,
            );
            const moveConflict = await this.provenance.findMoveConflict(tx, {
              integrationId: mapping.integrationId,
              integrationCompanyMappingId: mapping.id,
              resourceId: resource.id,
              companyId: mapping.companyId,
              resourceKey: reconstruction.source.resourceKey,
              sourceId: reconstruction.source.sourceId,
            });
            if (moveConflict) {
              pageTotals.blocked += 1;
              pageTotals.skippedAmbiguous += 1;
              pageConflicts.push({
                kind: 'validation_error',
                externalId: reconstruction.externalId,
                message: 'Source identity is already bound under another organization mapping.',
              });
              observeGap({
                externalId: reconstruction.externalId,
                syncRecordId: null,
                kind: 'ambiguous',
                message: 'Source identity move requires operator review.',
                details: {
                  reasonCode: 'cross_org_move_quarantined',
                  sourceResource: reconstruction.source.resourceKey,
                  sourceOrgId: reconstruction.source.externalOrgId,
                  sourceId: reconstruction.source.sourceId,
                  candidateCount: moveConflict.count,
                },
              });
              continue;
            }
            const writeContext: ReconstructionWriteContext = {
              tx,
              companyId: mapping.companyId,
              integrationId: mapping.integrationId,
              integrationCompanyMappingId: mapping.id,
              resourceId: resource.id,
              resourceKey: resource.resourceKey,
              externalOrgId: mapping.externalOrgId,
              auditActorId: input.actorId!,
              now: writeNow,
              dryRun: input.dryRun,
              existingTargetId: targetIdFromBinding(existing),
              existingState: existing?.state ?? null,
              previousChecksum: existing?.checksum ?? null,
              previousFieldChecksums: (existing?.lastSyncedFieldChecksums ?? {}) as Record<string, string>,
              previousProvenance: parseProvenance(existing?.provenance),
              claimUnboundMatches: claimUnboundMatches,
              previousAdopted: existing?.adopted === true,
              ...(adoptFromResourceIds.length > 0 ? { adoptFromResourceIds } : {}),
              matchFirstIndexes,
              ...(recordFieldDiffs ? { recordFieldDiffs: true, keptLocal: keptLocalFingerprints(existing?.fieldResolutions) } : {}),
              ...(coBindSources.length > 0 ? { coBindSources } : {}),
              ...(integrationPriority ? { integrationPriority } : {}),
              ...(identityGuard ? { identityGuard } : {}),
              resolveBinding: (ref) => this.resolveBinding(tx, mapping.id, mapping.companyId, mapping.integrationId, ref),
            };
            const writer = this.writers.get(reconstruction.targetKind) as ReconstructionWriter<ReconstructionInput>;
            const outcome = explainLegacyValidationGaps(
              await writer.write(writeContext, reconstruction),
              safeRecord,
              resource,
              reconstruction,
            );
            const retryableGap = outcome.gaps.find(
              (gap) => gap.kind === 'synchronization_error',
            );
            if (retryableGap) throw new Error(retryableGap.message);
            if (outcome.gaps.some((gap) => isNonAuthoritativeGap(gap.kind))) {
              pageAuthoritative = false;
            }
            this.accumulateWriterOutcome(
              pageTotals,
              pageConflicts,
              reconstruction.externalId,
              outcome,
            );
            if (input.dryRun) continue;
            if (outcome.change !== 'unchanged') {
              const targetId = outcome.targetId || null;
              targetAuditEntries.push({
                actorId: input.actorId!,
                action: integrationTargetAuditAction(outcome.change),
                entityType: 'IntegrationTarget',
                entityId: targetId,
                companyId: mapping.companyId,
                ip: '0.0.0.0',
                userAgent: 'weavestream-worker/integration-reconstruction',
                after: integrationTargetAuditAfter({
                  integrationId: mapping.integrationId,
                  integrationCompanyMappingId: mapping.id,
                  resourceId: resource.id,
                  targetId,
                  targetKind: outcome.targetKind,
                  state: outcome.change === 'blocked' ? 'blocked' : 'active',
                  counts: { records: 1, gaps: outcome.gaps.length },
                  ...(outcome.gaps[0]
                    ? { reasonCategory: outcome.gaps[0].kind }
                    : {}),
                }),
              });
            }
            const activeProvenance = this.provenance.buildProvenance({
              integrationId: mapping.integrationId,
              externalOrgId: reconstruction.source.externalOrgId,
              resourceKey: reconstruction.source.resourceKey,
              externalId: reconstruction.externalId,
              sourceRevision: reconstruction.source.revision ?? null,
              sourceFingerprint: reconstruction.source.fingerprint ?? null,
              observedAt,
              syncedAt: outcome.change === 'blocked' ? null : writeNow,
              state: outcome.change === 'blocked' ? 'blocked' : 'active',
              previous: parseProvenance(existing?.provenance),
            });
            if (outcome.change === 'blocked') {
              if (existing) {
                await tx.integrationSyncRecord.update({
                  where: { id: existing.id },
                  data: {
                    state: 'blocked',
                    provenance: activeProvenance as unknown as Prisma.InputJsonValue,
                    lastSeenAt: observedAt,
                  },
                });
              }
              for (const gap of outcome.gaps) observeGap({
                externalId: reconstruction.externalId,
                syncRecordId: existing?.id ?? null,
                kind: gap.kind,
                message: gap.message,
                details: { ...(gap.details ?? {}) },
              });
              continue;
            }
            const diffs = recordFieldDiffs && outcome.targetKind === 'asset'
              ? mergeFieldDiffs(outcome.fieldDiffs ?? {}, existing?.fieldDiffs, existing?.fieldResolutions, writeNow)
              : undefined;
            if (outcome.targetKind === 'asset' && outcome.reboundFromResource && adoptFromResourceIds.length > 0) {
              // The adopted asset's binding under a disabled sibling resource moves
              // to this resource (same row, so no second binding is left behind).
              // The upsert below then updates that row. The sibling is disabled, so
              // its own sync never sweeps this row as stale.
              const sibling = await tx.integrationSyncRecord.findFirst({
                where: {
                  integrationCompanyMappingId: mapping.id,
                  resourceId: { in: [...adoptFromResourceIds] },
                  assetId: outcome.targetId,
                },
                select: { id: true },
              });
              if (sibling) {
                await tx.integrationSyncRecord.update({
                  where: { id: sibling.id },
                  data: { resourceId: resource.id, externalId: reconstruction.externalId },
                });
              }
            }
            const binding = await tx.integrationSyncRecord.upsert({
              where: {
                integrationCompanyMappingId_resourceId_externalId: {
                  integrationCompanyMappingId: mapping.id,
                  resourceId: resource.id,
                  externalId: reconstruction.externalId,
                },
              },
              create: bindingData(mapping.id, resource.id, mapping.companyId, input.syncRunId, reconstruction, outcome, activeProvenance, observedAt, writeNow, section, diffs, sourceKind),
              update: bindingData(mapping.id, resource.id, mapping.companyId, input.syncRunId, reconstruction, outcome, activeProvenance, observedAt, writeNow, section, diffs, sourceKind),
            });
            for (const gap of outcome.gaps) observeGap({
              externalId: reconstruction.externalId,
              syncRecordId: binding.id,
              kind: gap.kind,
              message: gap.message,
              details: { ...(gap.details ?? {}) },
            });
          }
          if (legacyFieldDrops.size > 0) {
            observeGap(legacyFieldDropGap(legacyFieldDrops));
          }
          if (!input.dryRun) {
            await this.audit.logManyWithClient(tx, targetAuditEntries);
            if (droppedGapCount > 0) {
              pageGaps.push({
                externalId: null,
                syncRecordId: null,
                kind: 'validation',
                message: 'Additional bounded gap observations require operator review.',
                details: {
                  reasonCode: 'gap_observation_overflow',
                  candidateCount: Math.min(droppedGapCount, 1_000_000),
                },
              });
            }
            await this.provenance.persistGaps(tx, {
              companyId: mapping.companyId,
              integrationCompanyMappingId: mapping.id,
              resourceId: resource.id,
              observedAt,
            }, pageGaps);
            const authoritativeThroughPage = traversalAuthoritative && pageAuthoritative;
            const holdData: CheckpointHoldData = {};
            // A readable page: the source version is known or accepted.
            if (checkpoint?.versionHold != null) holdData.versionHold = Prisma.DbNull;
            if (acceptSourceChanges) {
              // Remember the accepted version on every mode of this scope,
              // so later runs read it without a hold.
              holdData.acceptedSourceVersion = page.schemaVersion.slice(0, 32);
              holdData.versionHold = Prisma.DbNull;
              if (pages === 1) {
                await tx.integrationSyncCheckpoint.updateMany({
                  where: {
                    companyId: mapping.companyId,
                    integrationCompanyMappingId: mapping.id,
                    resourceId: resource.id,
                    mode: { not: mode },
                  },
                  data: { acceptedSourceVersion: holdData.acceptedSourceVersion, versionHold: Prisma.DbNull },
                });
              }
            }
            if (holdPage) {
              fieldHold = mergeFieldHold(fieldHold, fieldDrift, observedAt);
              holdData.fieldHold = fieldHold as unknown as Prisma.InputJsonValue;
            }
            if (page.terminal && authoritativeThroughPage) {
              await this.provenance.resolveAbsentGaps(tx, {
                companyId: mapping.companyId,
                integrationCompanyMappingId: mapping.id,
                resourceId: resource.id,
                observedAt,
              });
              if (mode === 'full') {
                const reconciled = await this.provenance.staleUnseen(tx, {
                  integrationId: mapping.integrationId,
                  companyId: mapping.companyId,
                  integrationCompanyMappingId: mapping.id,
                  resourceId: resource.id,
                  targetKind: resource.targetKind,
                  snapshotAt: observedAt,
                  auditActorId: input.actorId!,
                  acceptSourceChanges,
                });
                pageTotals.stale += reconciled.stale;
                pageTotals.archived += reconciled.archived;
                pageTotals.notSeen += reconciled.notSeen;
                if (reconciled.held) {
                  // Mass-removal hold: nothing was archived. Keep the first
                  // `since` so the banner says how long it has waited.
                  // `held` gives the run a warning badge; `notSeen` alone
                  // is a routine first miss and does not.
                  pageTotals.held += reconciled.held.count;
                  holdData.removalHold = {
                    since: parseRemovalHold(checkpoint?.removalHold)?.since ?? observedAt.toISOString(),
                    count: reconciled.held.count,
                    total: reconciled.held.total,
                  };
                  pageConflicts.push({
                    kind: 'validation_error',
                    externalId: '',
                    message: removalHoldMessage(sourceLabel, resourceLabel, reconciled.held),
                  });
                } else if (checkpoint?.removalHold != null) {
                  holdData.removalHold = Prisma.DbNull;
                }
              }
              // The capability scorecard only applies to dossier drivers
              // (Breeze). Asset-projection drivers clear any previously
              // persisted scorecard instead, so misclassified resources
              // self-heal on their next authoritative sync.
              if (driver.descriptor?.capabilities?.reconstructionCompleteness === true) {
                await this.completeness.recalculate(tx, {
                  companyId: mapping.companyId,
                  integrationCompanyMappingId: mapping.id,
                  resourceId: resource.id,
                  evaluatedAt: observedAt,
                });
              } else {
                await this.completeness.clearNonParticipant(tx, {
                  companyId: mapping.companyId,
                  integrationCompanyMappingId: mapping.id,
                  resourceId: resource.id,
                  evaluatedAt: observedAt,
                });
              }
            }
            const highWater = page.terminal
              ? traversalHighWater ?? deriveLegacyHighWater(page.records)
              : checkpoint?.highWaterAt?.toISOString() ?? null;
            const sourceFields = page.terminal && authoritativeThroughPage && traversalStartedFresh
              ? { sourceFields: storedSourceFields(sourceFieldKeys) }
              : {};
            if (page.terminal) {
              // A clean traversal: seen from its first page, every page
              // reported presence, and no page drifted.
              const cleanPresence = traversalStartedFresh && presenceComplete && !fieldDriftSeen;
              const baseline = cleanPresence
                ? buildFieldPresence(presenceTotals, presenceRecords, observedAt) as unknown as Prisma.InputJsonValue
                : Prisma.DbNull;
              if (acceptSourceChanges) {
                // Accepted: rebuild the baseline (or drop it when this
                // traversal cannot rebuild it, so the next clean run does)
                // and clear the field hold on every mode of this scope, so
                // the other mode's older baseline does not hold again.
                await tx.integrationSyncCheckpoint.updateMany({
                  where: {
                    companyId: mapping.companyId,
                    integrationCompanyMappingId: mapping.id,
                    resourceId: resource.id,
                    mode: { not: mode },
                  },
                  data: { fieldPresence: baseline, fieldHold: Prisma.DbNull },
                });
                holdData.fieldPresence = baseline;
                holdData.fieldHold = Prisma.DbNull;
              } else if (cleanPresence && presenceRecords >= PRESENCE_BASELINE_MIN_RECORDS) {
                holdData.fieldPresence = baseline;
                // The source sends the held fields again.
                if (checkpoint?.fieldHold != null) holdData.fieldHold = Prisma.DbNull;
              }
            }
            await tx.integrationSyncCheckpoint.upsert({
              where: {
                integrationCompanyMappingId_resourceId_mode: {
                  integrationCompanyMappingId: mapping.id,
                  resourceId: resource.id,
                  mode,
                },
              },
              create: {
                companyId: mapping.companyId, integrationCompanyMappingId: mapping.id,
                resourceId: resource.id, mode, cursor: page.terminal ? null : page.cursor,
                schemaVersion: page.terminal ? null : page.schemaVersion,
                snapshotAt: new Date(page.snapshotAt),
                authoritative: authoritativeThroughPage,
                highWaterAt: page.terminal && authoritativeThroughPage && highWater
                  ? new Date(highWater) : checkpoint?.highWaterAt ?? null,
                lastCompletedAt: page.terminal && authoritativeThroughPage ? new Date() : null,
                lastFullCompletedAt: page.terminal && authoritativeThroughPage && mode === 'full'
                  ? new Date() : null,
                ...sourceFields,
                ...holdData,
              },
              update: {
                cursor: page.terminal ? null : page.cursor,
                schemaVersion: page.terminal ? null : page.schemaVersion,
                snapshotAt: new Date(page.snapshotAt),
                authoritative: authoritativeThroughPage,
                ...(page.terminal && authoritativeThroughPage ? {
                  highWaterAt: highWater ? new Date(highWater) : undefined,
                  lastCompletedAt: new Date(),
                  ...(mode === 'full' ? { lastFullCompletedAt: new Date() } : {}),
                } : {}),
                ...sourceFields,
                ...holdData,
              },
            });
          }
          if (input.dryRun) throw new DryRunPageRollback();
        };
        if (input.dryRun) {
          try {
            await this.prisma.$transaction(async (tx) => processPage(tx), { timeout: 60_000 });
          } catch (error) {
            if (!(error instanceof DryRunPageRollback)) throw error;
          }
        } else {
          await this.prisma.$transaction(async (tx) => processPage(tx), { timeout: 60_000 });
        }
        traversalAuthoritative = traversalAuthoritative && pageAuthoritative;
        for (const note of page.notes) {
          const known = notes.get(note.code);
          if (known) known.count += note.count;
          else if (notes.size < MAX_DRIVER_NOTES) notes.set(note.code, { ...note });
        }
        mergePageOutcome(totals, conflicts, pageTotals, pageConflicts);
        for (const path of fieldDrift) driftWarned.add(presenceKey(path));
        if (page.terminal) {
          for (const note of notes.values()) {
            if (conflicts.length < MAX_RUN_CONFLICTS) conflicts.push({ kind: 'note', externalId: '', message: `${note.count} ${note.message}` });
          }
          // The walk finished, but some records carried a gap (unreadable,
          // withheld, or a link target that is not synced). The resource still
          // succeeds so its dependents run, and the gaps are warnings in the
          // conflict list. Safety does not depend on this status: the
          // checkpoint above stayed non-authoritative, so no stale sweep ran
          // and the next run reads these records again.
          if (!traversalAuthoritative) {
            // An explicit marker, because a resumed walk can finish here
            // with zero blocked records of its own.
            totals.incomplete = 1;
            conflicts.length = Math.min(conflicts.length, MAX_RUN_CONFLICTS - 1);
            conflicts.push({ kind: 'validation_error', externalId: '', message: INCOMPLETE_TRAVERSAL_WARNING });
          }
          break;
        }
        if (!page.hasMore) {
          throw new BadRequestException(
            'Driver traversal ended without a terminal page.',
          );
        }
        cursor = page.cursor;
      }
      await this.markConnection(loaded.connectionId, 'ok');
      return { status: 'succeeded', totals, conflicts, error: null, companyId: mapping.companyId, resourceKey: resource.resourceKey };
    } catch (error) {
      if (error instanceof DriverAuthError) await this.markConnection(loaded.connectionId, 'needs_reconnect');
      const message = describeError(error);
      totals.errors += 1;
      conflicts.push({ kind: 'driver_error', externalId: '', message: message.slice(0, 500) });
      return { status: 'failed', totals, conflicts, error: message.slice(0, 4_000), companyId: mapping.companyId, resourceKey: resource.resourceKey };
    }
  }

  /**
   * Record a version hold on this scope's checkpoint. The cursor is dropped,
   * so the walk restarts from its first page once the version is known or
   * accepted (pages under two versions are never mixed). Nothing else on
   * the checkpoint changes: no high-water, no completion, no baseline.
   */
  private async holdForSourceVersion(
    mapping: { id: string; companyId: string },
    resourceId: string,
    mode: 'incremental' | 'full',
    checkpoint: { versionHold: Prisma.JsonValue | null } | null,
    version: string,
  ): Promise<void> {
    const versionHold = {
      since: parseVersionHold(checkpoint?.versionHold)?.since ?? new Date().toISOString(),
      version: version.slice(0, 32),
    };
    await this.prisma.integrationSyncCheckpoint.upsert({
      where: {
        integrationCompanyMappingId_resourceId_mode: {
          integrationCompanyMappingId: mapping.id,
          resourceId,
          mode,
        },
      },
      create: {
        companyId: mapping.companyId,
        integrationCompanyMappingId: mapping.id,
        resourceId,
        mode,
        cursor: null,
        versionHold,
      },
      update: { cursor: null, schemaVersion: null, versionHold },
    });
  }

  /**
   * Connection status for the Connections tab: a refused grant marks the
   * tenant's connection `needs_reconnect`; a later clean fetch clears it.
   * Best effort: a status write never fails the run.
   */
  private async markConnection(connectionId: string | undefined, status: 'ok' | 'needs_reconnect'): Promise<void> {
    if (!connectionId) return;
    try {
      await this.prisma.integrationConnection.updateMany({
        where: { id: connectionId, ...(status === 'ok' ? { status: 'needs_reconnect' } : {}) },
        data: status === 'ok' ? { status } : { status, lastErrorAt: new Date() },
      });
    } catch (e) {
      this.logger.warn({ err: (e as Error).message, connectionId }, 'could not update the connection status');
    }
  }

  private async markBlockedBindingSeen(
    tx: Prisma.TransactionClient,
    mapping: {
      id: string;
      integrationId: string;
      companyId: string;
      externalOrgId: string;
    },
    resource: { id: string; resourceKey: string },
    externalId: string,
    observedAt: Date,
  ): Promise<void> {
    const prefix = `${mapping.externalOrgId}:${resource.resourceKey}:`;
    if (
      externalId.length > 1_024 ||
      !externalId.startsWith(prefix) ||
      externalId.length === prefix.length ||
      scanSensitiveMaterial(externalId) !== 'safe'
    ) return;
    const existing = await tx.integrationSyncRecord.findUnique({
      where: {
        integrationCompanyMappingId_resourceId_externalId: {
          integrationCompanyMappingId: mapping.id,
          resourceId: resource.id,
          externalId,
        },
      },
    });
    const previous = parseProvenance(existing?.provenance);
    if (!existing || !previous || previous.ownership !== 'breeze') return;
    const provenance = this.provenance.buildProvenance({
      integrationId: mapping.integrationId,
      externalOrgId: previous.externalOrgId,
      resourceKey: previous.resourceKey,
      externalId: previous.externalId,
      sourceRevision: previous.sourceRevision,
      sourceFingerprint: previous.sourceFingerprint,
      observedAt,
      syncedAt: null,
      state: 'blocked',
      previous,
    });
    await tx.integrationSyncRecord.update({
      where: { id: existing.id },
      data: { state: 'blocked', staleSince: null, lastSeenAt: observedAt, provenance },
    });
  }

  private toReconstructionInput(
    record: DriverRecord,
    resource: ResourceForReconstruction,
    mapping: {
      externalOrgId: string;
      integrationId: string;
      integration: { driver: string };
    },
    onFieldDrop?: (drop: LegacyFieldDrop) => void,
  ): ReconstructionInput | null {
    if (record.reconstructionInput !== undefined) return record.reconstructionInput;
    if (resource.targetKind !== 'asset' || !resource.assetLayoutId) {
      throw new BadRequestException('Legacy driver records may only target asset resources.');
    }
    const source = {
      externalOrgId: mapping.externalOrgId,
      resourceKey: resource.resourceKey,
      sourceId: record.externalId,
      revision: boundedLegacyProvenance(record.sourceRevision, 'sourceRevision'),
      fingerprint: boundedLegacyProvenance(
        record.sourceFingerprint,
        'sourceFingerprint',
      ),
      updatedAt: record.updatedAt,
    };
    const activeFieldMappings = resource.fieldMappings.filter(
      (field) => field.targetField && field.targetField.archivedAt === null,
    );
    let selectedFieldMappings = activeFieldMappings;
    if (record.mappingSourceField !== undefined) {
      if (!Object.prototype.hasOwnProperty.call(record.fields, record.mappingSourceField)) {
        throw new BadRequestException(
          'Definition-bound record does not contain its selected source field.',
        );
      }
      const sourceByTarget = new Map<string, string>();
      for (const field of activeFieldMappings) {
        const targetFieldId = field.targetField!.id;
        const existingSource = sourceByTarget.get(targetFieldId);
        if (existingSource !== undefined && existingSource !== field.sourceField) {
          throw new BadRequestException(
            'Custom-field definition mappings must use distinct target fields.',
          );
        }
        sourceByTarget.set(targetFieldId, field.sourceField);
      }
      selectedFieldMappings = activeFieldMappings.filter(
        (field) => field.sourceField === record.mappingSourceField,
      );
      if (selectedFieldMappings.length === 0) return null;
    }
    const fieldValues = selectedFieldMappings.flatMap((field) =>
      this.projectLegacyFieldValue(record, field, onFieldDrop),
    );
    return {
      targetKind: 'asset',
      externalId: `${source.externalOrgId}:${source.resourceKey}:${source.sourceId}`,
      source,
      name: record.displayName?.trim() || record.externalId,
      assetLayoutId: resource.assetLayoutId,
      externalSource: integrationAssetExternalSource(
        mapping.integration.driver,
        mapping.integrationId,
      ),
      matchKeyFieldIds: resource.matchKeyFieldIds,
      fieldValues,
      ...(record.bindingRef
        ? { bindingRef: record.bindingRef }
        : typeof (resource.targetConfig as Record<string, unknown>)['bindingResourceKey'] ===
            'string'
          ? {
              bindingResourceKey: (resource.targetConfig as Record<string, string>)[
                'bindingResourceKey'
              ],
            }
          : {}),
    } satisfies AssetReconstructionInput;
  }

  /**
   * Legacy-driver field projection with the pre-reconstruction
   * `projectFields` semantics, so one raw RMM value can never block or
   * corrupt the whole record:
   *   - source key absent           → skip the mapping entirely; the stored
   *     value survives (wrong-case mappings must never null good data);
   *   - null / '' (post-transform)  → propagate an intentional clear;
   *   - anything else               → coerce through the field-type
   *     strategy and drop only this field when the result cannot
   *     round-trip its `valueSchema`.
   * Drops are reported to `onFieldDrop` so the caller can surface them as
   * authority-neutral reconstruction gaps; they must never fail the run.
   * Typed driver inputs (`record.reconstructionInput`) never reach this
   * path and stay strictly validated.
   */
  private projectLegacyFieldValue(
    record: LegacyDriverRecord,
    field: ResourceForReconstruction['fieldMappings'][number],
    onFieldDrop?: (drop: LegacyFieldDrop) => void,
  ): Array<{
    targetFieldId: string;
    value: unknown;
    syncDirection: 'source_wins' | 'preserve_manual' | 'manual_only';
  }> {
    if (!Object.prototype.hasOwnProperty.call(record.fields, field.sourceField)) {
      return [];
    }
    const targetField = field.targetField!;
    const projected = (value: unknown) => [
      {
        targetFieldId: targetField.id,
        value,
        syncDirection: field.syncDirection,
      },
    ];
    try {
      const raw = record.fields[field.sourceField];
      const value = field.transform
        ? this.transforms.execute(raw, integrationTransformSchema.parse(field.transform), record.fields)
        : raw;
      if (value === null || value === undefined || value === '') return projected(null);
      const strategy = this.fieldTypes.get(targetField.fieldType as never);
      const options = (targetField.options ?? {}) as Record<string, unknown>;
      const normalized = strategy.normalize(value, options);
      if (normalized === null || normalized === undefined) return projected(null);
      if (!strategy.valueSchema(options).safeParse(normalized).success) {
        this.logger.debug(
          `toReconstructionInput: dropping ${field.sourceField} -> ${targetField.slug}; normalized value failed valueSchema`,
        );
        onFieldDrop?.({ sourceField: field.sourceField, targetSlug: targetField.slug });
        return [];
      }
      return projected(normalized);
    } catch (error) {
      this.logger.debug(
        `toReconstructionInput: dropping ${field.sourceField} -> ${targetField.slug}; ${describeError(error)}`,
      );
      onFieldDrop?.({ sourceField: field.sourceField, targetSlug: targetField.slug });
      return [];
    }
  }

  private assertTypedIdentity(
    input: ReconstructionInput,
    targetKind: string,
    externalOrgId: string,
    resourceKey: string,
  ): void {
    const expected = `${externalOrgId}:${resourceKey}:${input.source.sourceId}`;
    if (
      input.targetKind !== targetKind ||
      input.source.externalOrgId !== externalOrgId ||
      input.source.resourceKey !== resourceKey ||
      input.externalId !== expected
    ) {
      throw new BadRequestException('Driver reconstruction input identity does not match its resource context.');
    }
  }

  /**
   * Resource ids of this integration that the given keys name and that are
   * currently DISABLED: the sources a resource may adopt from. An enabled
   * sibling is never a source (both would fight over the same assets).
   */
  private async disabledSiblingResourceIds(
    integrationId: string,
    keys: readonly string[] | undefined,
  ): Promise<string[]> {
    if (!keys || keys.length === 0) return [];
    const disabled = await this.prisma.integrationResource.findMany({
      where: { integrationId, resourceKey: { in: [...keys] }, enabled: false },
      select: { id: true },
    });
    return disabled.map((row) => row.id);
  }

  private async findAndMigrateBinding(
    tx: Prisma.TransactionClient,
    mappingId: string,
    resourceId: string,
    externalId: string,
    legacyRawId: string | null,
    integrationId: string,
    reconstruction: ReconstructionInput,
    now: Date,
  ) {
    const exact = await tx.integrationSyncRecord.findUnique({
      where: { integrationCompanyMappingId_resourceId_externalId: {
        integrationCompanyMappingId: mappingId, resourceId, externalId,
      } },
    });
    if (exact || !legacyRawId || legacyRawId === externalId) return exact;
    const legacy = await tx.integrationSyncRecord.findUnique({
      where: { integrationCompanyMappingId_resourceId_externalId: {
        integrationCompanyMappingId: mappingId, resourceId, externalId: legacyRawId,
      } },
    });
    if (!legacy) return null;
    const provenance = parseProvenance(legacy.provenance);
    const migratedProvenance = provenance
      ? { ...provenance, externalId }
      : migrationProvenance(integrationId, reconstruction, now);
    return tx.integrationSyncRecord.update({
      where: { id: legacy.id },
      data: {
        externalId,
        provenance: migratedProvenance as unknown as Prisma.InputJsonValue,
      },
    });
  }

  private async resolveBinding(
    tx: Prisma.TransactionClient,
    mappingId: string,
    companyId: string,
    integrationId: string,
    ref: ReconstructionDependencyRef,
  ) {
    const dependency = await tx.integrationResource.findUnique({
      where: { integrationId_resourceKey: { integrationId, resourceKey: ref.resourceKey } },
      select: { id: true },
    });
    if (!dependency) return null;
    const binding = await tx.integrationSyncRecord.findUnique({
      where: { integrationCompanyMappingId_resourceId_externalId: {
        integrationCompanyMappingId: mappingId,
        resourceId: dependency.id,
        externalId: ref.externalId,
      } },
    });
    if (!binding) return null;
    const targetId = targetIdFromBinding(binding);
    return targetId
      ? {
          targetKind: binding.targetKind,
          targetId,
          companyId,
          resourceId: dependency.id,
          externalId: ref.externalId,
        }
      : null;
  }

  private accumulateWriterOutcome(
    totals: SyncRunTotals,
    conflicts: SyncRunConflict[],
    externalId: string,
    outcome: ReconstructionWriteOutcome,
  ): void {
    if (outcome.change === 'created') totals.created += 1;
    else if (outcome.change === 'updated') totals.updated += 1;
    else if (outcome.change === 'unchanged') totals.unchanged += 1;
    else if (outcome.change === 'restored') totals.restored += 1;
    else totals.blocked += 1;
    for (const gap of outcome.gaps.slice(0, 100)) {
      if (gap.kind === 'secret_blocked') totals.secretBlocked += 1;
      if (gap.kind === 'missing_dependency') totals.missingDependency += 1;
      conflicts.push({
        kind: gap.details?.reasonCode === 'identity_conflict' ? 'identity_conflict' : conflictKindForGap(gap.kind),
        externalId,
        message: gap.message.slice(0, 500),
      });
    }
    if (outcome.sameIdentityCandidates?.length) {
      // A suggestion only: the record was written as its own asset.
      conflicts.push({
        kind: 'ambiguous_match',
        externalId,
        message: SAME_IDENTITY_SUGGESTION,
        candidateAssetIds: outcome.sameIdentityCandidates.slice(0, 5),
      });
    }
  }

  private accumulateBlockedInput(
    totals: SyncRunTotals,
    conflicts: SyncRunConflict[],
    blocked: DriverBlockedInput,
  ): void {
    totals.blocked += 1;
    if (blocked.kind === 'secret_blocked') totals.secretBlocked += 1;
    if (blocked.kind === 'missing_dependency') totals.missingDependency += 1;
    conflicts.push({
      kind: conflictKindForGap(blocked.kind),
      externalId: blocked.externalId ?? '',
      message: blocked.message.slice(0, 500),
    });
  }

}

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------

interface ResourceForReconstruction {
  id: string;
  resourceKey: string;
  targetKind: 'asset' | 'subnet' | 'ip_reservation' | 'article' | 'relation';
  targetConfig: unknown;
  assetLayoutId: string | null;
  matchKeyFieldIds: string[];
  fieldMappings: Array<{
    sourceField: string;
    syncDirection: 'source_wins' | 'preserve_manual' | 'manual_only';
    transform: unknown;
    targetField: {
      id: string;
      slug: string;
      fieldType: string;
      options: unknown;
      archivedAt: Date | null;
    } | null;
  }>;
}

type BindingLike = {
  id: string;
  targetKind: 'asset' | 'subnet' | 'ip_reservation' | 'article' | 'relation';
  assetId: string | null;
  subnetId: string | null;
  ipReservationId: string | null;
  articleId: string | null;
  relationId: string | null;
  state: 'active' | 'stale' | 'blocked';
  checksum: string;
  lastSyncedFieldChecksums: unknown;
  provenance: unknown;
};

function targetIdFromBinding(binding: BindingLike | null | undefined): string | null {
  if (!binding) return null;
  if (binding.targetKind === 'asset') return binding.assetId;
  if (binding.targetKind === 'subnet') return binding.subnetId;
  if (binding.targetKind === 'ip_reservation') return binding.ipReservationId;
  if (binding.targetKind === 'article') return binding.articleId;
  return binding.relationId;
}

function parseProvenance(value: unknown): SafeIntegrationProvenance | null {
  const parsed = integrationProvenanceSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function bindingData(
  mappingId: string,
  resourceId: string,
  companyId: string,
  syncRunId: string,
  input: ReconstructionInput,
  outcome: ReconstructionWriteOutcome,
  provenance: SafeIntegrationProvenance,
  observedAt: Date,
  syncedAt: Date,
  section?: IntegrationSection | 'invalid' | null,
  diffs?: ReturnType<typeof mergeFieldDiffs>,
  sourceKind?: string | null,
) {
  return {
    ...(sourceKind === undefined ? {} : { sourceKind }),
    ...(diffs
      ? {
          fieldDiffs: diffs.fieldDiffs as unknown as Prisma.InputJsonValue,
          fieldResolutions: diffs.fieldResolutions as unknown as Prisma.InputJsonValue,
        }
      : {}),
    ...(section === undefined || outcome.targetKind !== 'asset'
      ? {}
      : {
          sectionData: section === null || section === 'invalid'
            ? Prisma.DbNull
            : (section as unknown as Prisma.InputJsonValue),
        }),
    integrationCompanyMappingId: mappingId,
    resourceId,
    syncRunId,
    companyId,
    targetKind: outcome.targetKind,
    assetId: outcome.targetKind === 'asset' ? outcome.targetId : null,
    subnetId: outcome.targetKind === 'subnet' ? outcome.targetId : null,
    ipReservationId: outcome.targetKind === 'ip_reservation' ? outcome.targetId : null,
    articleId: outcome.targetKind === 'article' ? outcome.targetId : null,
    relationId: outcome.targetKind === 'relation' ? outcome.targetId : null,
    externalId: input.externalId,
    lastSyncedAt: syncedAt,
    state: 'active' as const,
    lastSeenAt: observedAt,
    staleSince: null,
    sourceUpdatedAt: input.source.updatedAt ? new Date(input.source.updatedAt) : null,
    provenance: provenance as unknown as Prisma.InputJsonValue,
    checksum: outcome.checksum,
    lastSyncedFieldChecksums: (outcome.fieldChecksums ?? {}) as Prisma.InputJsonValue,
    // Sticky: set once when the binding adopts an operator asset, never cleared.
    ...(outcome.adopted ? { adopted: true } : {}),
  };
}

/**
 * Validate a legacy record's optional `section`. Returns null when absent,
 * 'invalid' when it fails the shared schema or carries credential-shaped
 * material (scanned per row so a full-size section stays within the
 * scanner's entry budget).
 */
export function parseRecordSection(raw: unknown): IntegrationSection | 'invalid' | null {
  if (raw === undefined || raw === null) return null;
  const parsed = integrationSectionSchema.safeParse(raw);
  if (!parsed.success) return 'invalid';
  const { groups, ...head } = parsed.data;
  const parts: unknown[] = [head];
  for (const { rows, ...group } of groups) parts.push(group, ...rows);
  return parts.every((part) => scanSensitiveMaterial(part) === 'safe') ? parsed.data : 'invalid';
}

/** A source kind is a short token; the `source_kind` column checks the same pattern. */
export const SOURCE_KIND_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

/** A legacy record's `sourceKind`, or null when absent or not a short token. */
export function parseSourceKind(raw: unknown): string | null {
  return typeof raw === 'string' && SOURCE_KIND_PATTERN.test(raw) ? raw : null;
}

/** Most source field keys kept per checkpoint; a larger set is stored as unknown (empty). */
export const SOURCE_FIELD_KEYS_CAP = 2_000;
const SOURCE_FIELD_KEY_MAX = 256;

/** Adds the field keys of a page's legacy records (typed inputs have none). */
export function collectSourceFieldKeys(keys: Set<string>, records: readonly DriverRecord[]): void {
  for (const record of records) {
    if (keys.size > SOURCE_FIELD_KEYS_CAP) return;
    if (record.reconstructionInput !== undefined || !record.fields) continue;
    for (const key of Object.keys(record.fields)) {
      // A key no mapping could name (too long, or a NUL Postgres cannot store) is skipped.
      if (key.length > 0 && key.length <= SOURCE_FIELD_KEY_MAX && !key.includes('\u0000')) keys.add(key);
    }
  }
}

/** The keys to store, sorted; none (unknown) when over the cap, so nothing is flagged. */
export function storedSourceFields(keys: ReadonlySet<string>): string[] {
  return keys.size > SOURCE_FIELD_KEYS_CAP ? [] : [...keys].sort();
}

function deriveLegacyHighWater(records: DriverRecord[]): string | null {
  let highest: string | null = null;
  for (const record of records) {
    if (record.reconstructionInput !== undefined || !record.updatedAt) continue;
    const timestamp = Date.parse(record.updatedAt);
    if (!Number.isFinite(timestamp)) continue;
    const canonical = new Date(timestamp).toISOString();
    if (!highest || canonical > highest) highest = canonical;
  }
  return highest;
}

export const INCOMPLETE_TRAVERSAL_WARNING =
  'Some records were not written (see the conflicts above). Last-known-good data was kept, and nothing was marked stale.';

/**
 * Run-viewer label for a gap. A withheld secret is neither a validation
 * failure nor a driver fault, so it keeps its own label instead of being
 * folded into `validation_error`, which read as a sync defect to operators.
 */
function conflictKindForGap(kind: DriverBlockedInput['kind']): SyncRunConflict['kind'] {
  if (kind === 'synchronization_error') return 'driver_error';
  if (kind === 'secret_blocked') return 'secret_blocked';
  return 'validation_error';
}

/**
 * What the page's records can point at, for `lockIdentityAssets`: their
 * binding ids (current and legacy form) and their match-key values.
 * Transforms are not applied: a value they change is locked, without
 * waiting, when the record is written.
 */
function identityLockInputs(
  records: readonly DriverRecord[],
  resource: ResourceForReconstruction,
  externalOrgId: string,
): { externalIds: string[]; matchKeys: Array<{ fieldId: string; values: string[] }> } {
  const externalIds = new Set<string>();
  const keys = resource.matchKeyFieldIds.map((fieldId) => ({
    fieldId,
    source: resource.fieldMappings.find((field) => field.targetField?.id === fieldId)?.sourceField,
    values: new Set<string>(),
  }));
  for (const record of records) {
    if (record.reconstructionInput !== undefined) continue;
    const safe = stripNul(record);
    externalIds.add(`${externalOrgId}:${resource.resourceKey}:${safe.externalId}`);
    externalIds.add(safe.externalId);
    for (const key of keys) {
      const value = key.source === undefined ? null : lockableMatchValue(safe.fields[key.source]);
      if (value !== null) key.values.add(value);
    }
  }
  return { externalIds: [...externalIds], matchKeys: keys.map(({ fieldId, values }) => ({ fieldId, values: [...values] })) };
}

/** Run-viewer text for a "probably the same person" suggestion (no values). */
export const SAME_IDENTITY_SUGGESTION =
  'Probably the same person as an existing asset: the Entra object id matches but the email differs. Nothing was merged; review the candidates and link them by hand if they are one person.';

/**
 * Per-field priority for the standard facts a driver owns by default
 * (`preferredFields`, e.g. Halo for a person's phone): on the layout field
 * this resource maps the fact to, those drivers move ahead of the order,
 * keeping their relative order; everyone else keeps theirs. Both sides of
 * a shared asset compute the same order, because both map the same fact
 * to the same layout field.
 */
export function withFieldOrders(
  priority: { driver: string; order: readonly string[] },
  fieldMappings: ReadonlyArray<{ sourceField: string; targetField: { id: string } | null }>,
  descriptors: ReadonlyArray<{ key: string; resources?: ReadonlyArray<{ preferredFields?: readonly string[] }> }>,
): { driver: string; order: readonly string[]; fieldOrders?: Record<string, readonly string[]> } {
  const preferredBy = new Map<string, Set<string>>();
  for (const d of descriptors) {
    for (const r of d.resources ?? []) {
      for (const fact of r.preferredFields ?? []) {
        const set = preferredBy.get(fact) ?? new Set<string>();
        set.add(d.key);
        preferredBy.set(fact, set);
      }
    }
  }
  const fieldOrders: Record<string, readonly string[]> = {};
  for (const field of fieldMappings) {
    const owners = preferredBy.get(field.sourceField);
    if (!owners || !field.targetField) continue;
    const full = [...priority.order, ...[...owners].filter((key) => !priority.order.includes(key)).sort()];
    fieldOrders[field.targetField.id] = [...full.filter((key) => owners.has(key)), ...full.filter((key) => !owners.has(key))];
  }
  return Object.keys(fieldOrders).length > 0 ? { ...priority, fieldOrders } : priority;
}

function isNonAuthoritativeGap(kind: DriverBlockedInput['kind']): boolean {
  return kind === 'validation' || kind === 'missing_dependency' || kind === 'synchronization_error';
}

interface LegacyFieldDrop {
  sourceField: string;
  targetSlug: string;
}

/**
 * Rewrites a `native_validation` gap on a legacy record so it names what
 * the operator can fix: for each failing target field, the mapped source
 * field and why it supplied nothing on this record (key absent, empty,
 * not convertible, or no mapping at all). Built only from the mapping
 * configuration and key presence on the record — never from a value.
 */
function explainLegacyValidationGaps(
  outcome: ReconstructionWriteOutcome,
  record: DriverRecord,
  resource: ResourceForReconstruction,
  input: ReconstructionInput,
): ReconstructionWriteOutcome {
  if (record.reconstructionInput !== undefined || input.targetKind !== 'asset') return outcome;
  let changed = false;
  const gaps = outcome.gaps.map((gap) => {
    const slugs = gap.details?.reasonCode === 'native_validation'
      ? gap.details.fieldPaths ?? []
      : [];
    if (slugs.length === 0) return gap;
    changed = true;
    const supplied = new Set(
      input.fieldValues
        .filter((field) => field.value !== null && field.syncDirection !== 'manual_only')
        .map((field) => field.targetFieldId),
    );
    const message = slugs
      .map((slug) => explainLegacyFieldFailure(slug, record.fields, resource, supplied))
      .join(' ');
    return { ...gap, message: message.slice(0, 512) };
  });
  return changed ? { ...outcome, gaps } : outcome;
}

function explainLegacyFieldFailure(
  slug: string,
  fields: Record<string, unknown>,
  resource: ResourceForReconstruction,
  supplied: ReadonlySet<string>,
): string {
  const mappings = resource.fieldMappings.filter(
    (field) => field.targetField?.slug === slug && field.targetField.archivedAt === null,
  );
  if (mappings.length === 0) {
    return `Required asset field "${slug}" has no value because no source field is mapped to it.`;
  }
  if (mappings.some((field) => supplied.has(field.targetField!.id))) {
    const sources = mappings.map((field) => `"${field.sourceField.slice(0, 128)}"`).join(', ');
    return `Asset field "${slug}" rejected the value from source field ${sources}.`;
  }
  const reasons = mappings.map((field) => {
    const source = `"${field.sourceField.slice(0, 128)}"`;
    if (field.syncDirection === 'manual_only') {
      return `the mapping from source field ${source} is manual only`;
    }
    if (!Object.prototype.hasOwnProperty.call(fields, field.sourceField)) {
      return `source field ${source} is not present on this record`;
    }
    const raw = fields[field.sourceField];
    if (raw === null || raw === undefined || raw === '') {
      return `source field ${source} is empty on this record`;
    }
    return field.transform
      ? `the value of source field ${source} was cleared by its transform or could not be converted to this field type`
      : `the value of source field ${source} could not be converted to this field type`;
  });
  return `Required asset field "${slug}" has no value: ${reasons.join('; ')}.`;
}

/**
 * One aggregated, authority-neutral observation for every legacy field
 * value dropped during a traversal. `kind: 'unsupported'` deliberately
 * stays outside `isNonAuthoritativeGap` — a dropped field must never turn
 * the page non-authoritative or fail the run. `externalId: null` plus the
 * stable reasonCode keep one dedupe row per (mapping, resource) no matter
 * how many devices share the bad mapping; the affected mappings are
 * enumerated in `details.fieldPaths`, bounded so the persisted details
 * always satisfy the allowlisted gap schema (≤64 entries, ≤4096 bytes).
 */
function legacyFieldDropGap(drops: ReadonlyMap<string, number>): {
  externalId: null;
  syncRecordId: null;
  kind: DriverBlockedInput['kind'];
  message: string;
  details: Record<string, unknown>;
} {
  const fieldPaths: string[] = [];
  let bytes = 0;
  for (const path of [...drops.keys()].sort()) {
    bytes += Buffer.byteLength(JSON.stringify(path), 'utf8') + 2;
    if (fieldPaths.length >= 64 || bytes > 2_800) break;
    fieldPaths.push(path);
  }
  let candidateCount = 0;
  for (const count of drops.values()) candidateCount += count;
  return {
    externalId: null,
    syncRecordId: null,
    kind: 'unsupported',
    message:
      'Mapped source values could not be represented in their target field types; the affected fields were skipped while their records synced.',
    details: {
      reasonCode: 'legacy_value_not_representable',
      fieldPaths,
      candidateCount: Math.min(candidateCount, 1_000_000),
    },
  };
}

function boundedLegacyProvenance(
  value: string | null | undefined,
  field: string,
): string | null {
  if (value == null) return null;
  if (typeof value !== 'string' || value.length > 256) {
    throw new BadRequestException(
      `Legacy driver ${field} must contain at most 256 characters.`,
    );
  }
  return value;
}

function migrationProvenance(
  integrationId: string,
  input: ReconstructionInput,
  now: Date,
): SafeIntegrationProvenance {
  const at = now.toISOString();
  return integrationProvenanceSchema.parse({
    integrationId,
    externalOrgId: input.source.externalOrgId,
    resourceKey: input.source.resourceKey,
    externalId: input.externalId,
    sourceRevision: input.source.revision ?? null,
    sourceFingerprint: input.source.fingerprint ?? null,
    firstSeenAt: at,
    lastSeenAt: at,
    lastSyncedAt: at,
    ownership: 'breeze',
    state: 'active',
  });
}

const MAX_DRIVER_NOTES = 8;
const MAX_RUN_CONFLICTS = RECONSTRUCTION_RUNTIME_LIMITS.conflictsPerRun;

type JsonColumn = Prisma.InputJsonValue | Prisma.NullTypes.DbNull;

/** Hold and presence columns a page writes on its checkpoint (only the ones that change). */
interface CheckpointHoldData {
  fieldPresence?: JsonColumn;
  fieldHold?: JsonColumn;
  removalHold?: JsonColumn;
  versionHold?: JsonColumn;
  acceptedSourceVersion?: string;
}


class DryRunPageRollback extends Error {}

function mergePageOutcome(
  totals: SyncRunTotals,
  conflicts: SyncRunConflict[],
  pageTotals: SyncRunTotals,
  pageConflicts: SyncRunConflict[],
): void {
  for (const key of [
    'fetched', 'created', 'updated', 'unchanged', 'claimed', 'archived',
    'skippedAmbiguous', 'skippedManual', 'skippedArchived', 'stale', 'restored',
    'blocked', 'secretBlocked', 'missingDependency', 'errors', 'incomplete', 'notSeen', 'redacted', 'paused', 'held',
  ] as const) {
    totals[key] += pageTotals[key];
  }
  const remaining = MAX_RUN_CONFLICTS - conflicts.length;
  if (remaining > 0) conflicts.push(...pageConflicts.slice(0, remaining));
}

function emptyTotals(): SyncRunTotals {
  return {
    fetched: 0,
    created: 0,
    updated: 0,
    unchanged: 0,
    claimed: 0,
    archived: 0,
    skippedAmbiguous: 0,
    skippedManual: 0,
    skippedArchived: 0,
    stale: 0,
    restored: 0,
    blocked: 0,
    secretBlocked: 0,
    missingDependency: 0,
    errors: 0,
    incomplete: 0,
    notSeen: 0,
    redacted: 0,
    paused: 0,
    held: 0,
  };
}

/**
 * Stable hash of the projection config — source key, target field,
 * and direction for every writable mapping. Order-independent so a
 * cosmetic re-order doesn't blow the cache, but any semantic change
 * does.
 */
export function computeMappingFingerprint(
  writableMappings: ReadonlyArray<{
    sourceField: string;
    syncDirection: 'source_wins' | 'preserve_manual' | 'manual_only';
    targetField: { id: string };
    transform?: unknown;
  }>,
): string {
  const rows = writableMappings
    .map((m) => ({
      sourceField: m.sourceField,
      targetFieldId: m.targetField.id,
      syncDirection: m.syncDirection,
      transform:
        m.transform == null
          ? null
          : sortedJson(integrationTransformSchema.parse(m.transform)),
    }))
    .sort((a, b) => {
      if (a.sourceField !== b.sourceField) {
        return a.sourceField.localeCompare(b.sourceField);
      }
      if (a.targetFieldId !== b.targetFieldId) {
        return a.targetFieldId.localeCompare(b.targetFieldId);
      }
      return JSON.stringify(a).localeCompare(JSON.stringify(b));
    });
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

function sortedJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedJson);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = sortedJson((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}
