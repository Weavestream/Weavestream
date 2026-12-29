import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import {
  Prisma,
  type Asset,
  type AssetField,
  type AssetFieldValue,
  type AssetLayout,
} from '@prisma/client';
import type {
  AssetExportColumns,
  BulkAssetResult,
  CreateAssetInput,
  UpdateAssetInput,
  UserRole,
} from '@weavestream/shared';
import { ASSET_EXPORT_MAX_ROWS } from '@weavestream/shared';
import { foldMatchValue, lockableMatchValue, tryLockIdentityAsset, tryLockIdentityKey } from './identity-lock.js';
import { toCsv } from '../common/csv.js';
import type { FieldType, IntegrationTargetProvenance } from '@weavestream/shared';
import { readTargetProvenance } from '../integrations/reconstruction/integration-provenance.service.js';
import { FILTERABLE_FIELD_TYPES, integrationSectionSchema } from '@weavestream/shared';
import type { AssetIntegrationSection } from '@weavestream/shared';
import type { FileFieldEntry } from '@weavestream/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { isUniqueConstraintError } from '../prisma/prisma-errors.js';
import { prepareAssetPurge, PurgeLocksChanged } from '../racks/rack-purge.js';
import { AUDIT_ACTIONS } from '../audit/audit-actions.js';
import { AuditLogService, type AuditEntry, type PersistedAuditEntry } from '../audit/audit.service.js';
import { FieldTypesRegistry } from '../field-types/field-types.registry.js';
import { choices as choiceOptions } from '../field-types/strategies/choice.strategy.js';
import { escapeLikePattern } from '../common/like-pattern.js';
import { RelationsService } from '../relations/relations.service.js';
import { getTenantContext } from '@weavestream/shared/server';
import { UploadContentMissingException, UploadsService } from '../uploads/uploads.service.js';
import { lockFileFieldUploads } from '../uploads/client-upload-visibility.js';
import { describeError } from '../common/describe-error.js';
import { SearchIndexService, assetSearchWords } from '../search/search-index.service.js';
import { PasswordsService } from '../passwords/passwords.service.js';
import { StarsService } from '../stars/stars.service.js';
import { TagsService } from '../tags/tags.service.js';
import { buildAssetZodSchema } from './build-asset-schema.js';
import {
  buildAssetSnapshot,
  lockAndSnapshotAsset,
  fileUploadIdsIn,
  projectVersionDetail,
  projectVersionSummary,
  withoutUnreadableFiles,
  readableFieldsFor,
  restoreChangeReason,
  recordAssetVersion,
  sameAssetValue,
  type StoredAssetVersion,
} from './asset-versions.js';
import type { AuthedUser } from '../common/current-user.decorator.js';
import { INTEGRATION_WRITE_ACTOR } from '../common/integration-write-actor.js';
import { expandMatchValueVariants } from '../integrations/match-resolver.service.js';
import { normalizeMacAddress, pickMacAdoptionMatches } from '../integrations/mac-address.js';
import { hasEligibleNativeBinding } from '../integrations/reconstruction/native-binding-ownership.js';
import { differenceDisplayValue, parseFieldDiffs } from '../integrations/field-diffs.js';
import { sourceRecordUrl } from '../integrations/drivers/source-urls.js';

export interface AuditMeta {
  ip: string;
  userAgent: string;
}

/**
 * Write-side field checksum recorded into
 * `IntegrationSyncRecord.lastSyncedFieldChecksums`. Exported so readers
 * (company export, WS-CR-019) can verify field-level integration
 * authorship against the exact algorithm the writer used.
 */
export function assetFieldChecksum(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex');
}

/** `changeReason` on versions written by reconstruction/sync. */
const INTEGRATION_VERSION_REASON = {
  created: 'initial version (integration sync)',
  updated: 'integration sync',
} as const;

export function classifyIntegrationAssetChange(input: {
  exists: boolean;
  restored: boolean;
  identityChanged: boolean;
  fieldsChanged: boolean;
}): IntegrationAssetWriteResult['change'] {
  if (!input.exists) return 'created';
  if (input.restored) return 'restored';
  return input.identityChanged || input.fieldsChanged ? 'updated' : 'unchanged';
}

function integrationAssetBlocked(
  companyId: string,
  kind: 'missing_dependency' | 'validation' | 'ambiguous' | 'synchronization_error',
  message: string,
  reasonCode: string,
  targetId = '',
): IntegrationAssetWriteResult {
  return {
    targetId,
    companyId,
    change: 'blocked',
    gap: { kind, message, details: { reasonCode } },
  };
}

export interface IntegrationAssetWriteInput {
  tx?: Prisma.TransactionClient;
  companyId: string;
  integrationId: string;
  integrationCompanyMappingId: string;
  resourceId: string;
  auditActorId: string;
  dryRun: boolean;
  externalId: string;
  externalSource?: string;
  existingTargetId?: string | null;
  ownershipBinding?: { resourceId: string; externalId: string };
  name: string;
  assetLayoutId: string;
  matchKeyFieldIds: string[];
  /**
   * Match-first (runner-controlled, see ReconstructionWriteContext): adopt
   * a single unbound asset with no external identity whose match-key
   * values equal the record's. Off by default: an integration otherwise
   * never takes over a manually created asset.
   */
  claimUnboundMatch?: boolean;
  /**
   * The binding adopted an operator-created asset (match-first), so the
   * asset keeps the operator's name on every later sync. Assets the
   * integration created itself keep following the source name.
   */
  keepTargetName?: boolean;
  /**
   * Per-run cache for the match-first case-insensitive fallback, owned by
   * the sync runner so the lowercased index is built once per run instead
   * of once per record. Absent: a throwaway index per call.
   */
  matchFirstIndexes?: MatchFirstIndexCache;
  /**
   * Adoption (runner-controlled, `adoptsFromResourceKeys`): ids of disabled
   * sibling resources of this integration. An asset bound under one of them
   * (same mapping, same match-key MAC) is taken over by this record.
   */
  adoptFromResourceIds?: readonly string[];
  /**
   * Co-binding (runner-controlled, with `claimUnboundMatch`): asset
   * external sources (driver keys) whose assets this record may share.
   * When no manual asset matches, one asset carrying one of these sources
   * and no binding of this integration is bound instead of creating a
   * duplicate; its identity and name stay with the integration that owns it.
   */
  coBindSources?: readonly string[];
  /**
   * Integration priority (driver keys, highest first) and this
   * integration's driver. With several integrations bound to one asset,
   * the highest-priority one that provides a value owns a standard field;
   * a lower one only fills it when empty and otherwise reports a difference.
   */
  priority?: {
    driver: string;
    order: readonly string[];
    /**
     * Per-field order (AssetField.id -> driver keys, highest first) for the
     * standard facts some driver owns by default (`preferredFields`);
     * fields not listed follow `order`.
     */
    fieldOrders?: Readonly<Record<string, readonly string[]>>;
  };
  /**
   * Set when the resource declares an identity rule (the identity fact is
   * the Entra object id). Decided again on every write, bound records
   * included.
   *   - Different ids on the two sides are a conflict: nothing is written.
   *   - With `unverifiedFillsBlanksOnly`, a record that shares the asset
   *     without proof (both sides hold the same id) only fills empty fields
   *     and updates its own values.
   */
  identityGuard?: {
    /** The layout field holding the fact; absent when it is not mapped. */
    fieldId?: string;
    unverifiedFillsBlanksOnly: boolean;
  };
  fieldValues: Array<{
    targetFieldId: string;
    value: unknown;
    syncDirection: 'source_wins' | 'preserve_manual' | 'manual_only';
  }>;
  previousFieldChecksums: Readonly<Record<string, string>>;
  /**
   * Runner-controlled (resources that declare `standardFields`): a
   * `preserve_manual` field a person changed is reported in `fieldDiffs`
   * instead of being silently kept, and a person's value that already
   * equals the source makes the field follow the source again.
   */
  recordFieldDiffs?: boolean;
  /**
   * With `recordFieldDiffs`: this binding's "Keep ours" choices, keyed by
   * AssetField.id, each with the source fingerprint it was made against.
   * While the source still sends that value, the field is never written.
   */
  keptLocal?: Readonly<Record<string, string>>;
}

/** A standard field a person changed that now differs from the source value. */
export interface IntegrationFieldDiff {
  sourceValue: unknown;
  sourceFingerprint: string;
  localFingerprint: string;
}

/**
 * Lowercased match-key value -> ids of unbound, identity-free assets, keyed
 * by company + layout + mapping + resource + match fields. `'overflow'`
 * marks an index whose source exceeded MATCH_FIRST_INDEX_CAP.
 */
export type MatchFirstIndexCache = Map<string, Map<string, string[]> | 'overflow'>;

/** Most unbound manual assets one match-first index may hold. */
const MATCH_FIRST_INDEX_CAP = 5_000;

/** Checksums of the values that mean "no value" (never a provided value). */
const EMPTY_FIELD_CHECKSUMS = new Set([null, '', []].map((value) => assetFieldChecksum(value)));

function isEmptyFieldValue(value: unknown): boolean {
  return EMPTY_FIELD_CHECKSUMS.has(assetFieldChecksum(value));
}

/** Another integration's binding on the same asset, as the write policy sees it. */
interface CoBinding {
  /** The bound integration's driver; its rank is read per field. */
  driver: string;
  /** AssetField.id -> checksum of the value that integration last wrote. */
  checksums: Record<string, string>;
  /** False for a blocked binding: its recorded values no longer prove anything. */
  active: boolean;
}

function priorityRank(priority: IntegrationAssetWriteInput['priority'], driver: string, fieldId?: string): number {
  const order = (fieldId !== undefined ? priority?.fieldOrders?.[fieldId] : undefined) ?? priority?.order ?? [];
  const index = order.indexOf(driver);
  return index === -1 ? order.length : index;
}

function providesValue(checksum: string | undefined): boolean {
  return checksum !== undefined && !EMPTY_FIELD_CHECKSUMS.has(checksum);
}

/** The record's identity-fact value (folded), or null when it has none. */
function identityValue(
  input: Pick<IntegrationAssetWriteInput, 'identityGuard'>,
  layout: LayoutWithFields,
  values: Record<string, unknown>,
): { field: AssetField; value: string } | null {
  const field = input.identityGuard?.fieldId ? layout.fields.find((f) => f.id === input.identityGuard!.fieldId) : undefined;
  const raw = field ? values[field.slug] : undefined;
  return field && typeof raw === 'string' && raw.trim() ? { field, value: foldMatchValue(raw) } : null;
}

/** The stored id is one a person typed and the source agrees with it. */
function claimedByPerson(
  stored: unknown,
  sourceValue: unknown,
  previousChecksum: string | undefined,
  storedChecksum: string,
  otherCount: number,
): boolean {
  return (
    otherCount === 0 && previousChecksum !== storedChecksum &&
    typeof stored === 'string' && typeof sourceValue === 'string' && foldMatchValue(stored) === foldMatchValue(sourceValue)
  );
}

/** Where a record stands towards the asset it shares (see `identityGuard`). */
interface IdentityStanding {
  /** The record's id differs from one the asset or another integration holds. */
  conflict: boolean;
  /** The record has an id, and nothing contradicts or lacks it on the other side. */
  verified: boolean;
  /** Fill-blanks-only applies: joined without proof. */
  restricted: boolean;
  /** Both this record and that integration hold the same id. */
  verifiedWith: (other: CoBinding) => boolean;
}

/**
 * The stored id alone never proves a match: a joining record may have
 * written it. Proof is another integration that recorded the same id, or a
 * stored id this integration did not write (a person, or the owner).
 */
function identityStanding(
  input: IntegrationAssetWriteInput,
  layout: LayoutWithFields,
  values: Record<string, unknown>,
  target: (Asset & { fieldValues: AssetFieldValue[] }) | null,
  claimed: boolean,
  others: CoBinding[],
): IdentityStanding {
  const guard = input.identityGuard;
  if (!guard) return { conflict: false, verified: false, restricted: false, verifiedWith: () => false };
  const incoming = identityValue(input, layout, values);
  const ownChecksum = incoming ? assetFieldChecksum(values[incoming.field.slug]) : null;
  const verifiedWith = (other: CoBinding) =>
    incoming !== null && other.active && other.checksums[incoming.field.id] === ownChecksum;
  if (!target) return { conflict: false, verified: false, restricted: false, verifiedWith };

  const joined =
    claimed ||
    input.keepTargetName === true ||
    (target.externalSource !== null &&
      target.externalSource !== (input.externalSource ?? null) &&
      target.externalSource !== legacyIntegrationExternalSource(input));
  let conflict = false;
  let verified = false;
  if (incoming) {
    const otherIds = others
      .filter((other) => other.active)
      .map((other) => other.checksums[incoming.field.id])
      .filter(providesValue);
    const raw = target.fieldValues.find((v) => v.assetFieldId === incoming.field.id)?.value;
    const stored = typeof raw === 'string' && raw.trim() ? foldMatchValue(raw) : null;
    const storedIsOwn = input.previousFieldChecksums[incoming.field.id] === assetFieldChecksum(raw);
    // A bound record under the usual precedence answers to other
    // integrations only: a hand-edited id follows the sync direction.
    const answersToStored = claimed || (joined && guard.unverifiedFillsBlanksOnly);
    conflict =
      otherIds.some((id) => id !== ownChecksum) ||
      (answersToStored && stored !== null && stored !== incoming.value && !storedIsOwn);
    verified = !conflict && (otherIds.includes(ownChecksum!) || (stored === incoming.value && !storedIsOwn));
  }
  return { conflict, verified, restricted: guard.unverifiedFillsBlanksOnly && joined && !verified, verifiedWith };
}

/** Most assets one record scans for legacy adoption; beyond it nothing is adopted (overflow). */
const LEGACY_ADOPTION_CANDIDATE_LIMIT = 2000;

function legacyIntegrationExternalSource(
  input: IntegrationAssetWriteInput,
): string | null {
  return input.externalSource === `breeze:${input.integrationId}`
    ? 'breeze'
    : null;
}

/**
 * Raised when one of the partial unique indexes on
 * (companyId, externalSource, externalId) — migration 0062 — rejects a
 * write that raced another identity claim past `assertExternalIdFree`.
 * Carries no payload; each catch site translates it for its write mode.
 */
class AssetExternalIdentityConflictError extends Error {
  constructor() {
    super('Another asset claimed this external identity concurrently.');
  }
}

/** The 409 payload shape shared by the pre-check and the index backstop. */
function externalIdTakenConflict(
  externalId: string,
  externalSource: string | null,
): ConflictException {
  return new ConflictException({
    error: 'ExternalIdTaken',
    externalId,
    externalSource,
    message: `Another asset already carries external id "${externalId}".`,
  });
}

/**
 * Outcome for an integration write that lost an identity race to a
 * concurrent writer. Under a caller-provided transaction the unique
 * violation has already aborted the surrounding page transaction, so a
 * re-read is impossible — report a retryable synchronization gap; the
 * runner rolls the page back and the next run resolves against the
 * winner (or lands on the pre-check's `manual_ownership`/409 block if
 * the conflict persists). Standalone writes retry from a fresh read.
 */
function integrationIdentityConflictResult(
  input: IntegrationAssetWriteInput,
): IntegrationAssetWriteResult | 'revision_conflict' {
  if (!input.tx) return 'revision_conflict';
  return integrationAssetBlocked(
    input.companyId,
    'synchronization_error',
    'Another asset claimed this external identity while reconstruction was writing.',
    'external_identity_conflict',
  );
}

export interface IntegrationAssetWriteResult {
  targetId: string;
  companyId: string;
  change: 'created' | 'updated' | 'unchanged' | 'restored' | 'blocked';
  fieldChecksums?: Record<string, string>;
  /** Present when `recordFieldDiffs` was set: keyed by AssetField.id. */
  fieldDiffs?: Record<string, IntegrationFieldDiff>;
  /** This write adopted an operator-created asset (match-first). */
  adopted?: boolean;
  /** This write adopted the asset a disabled sibling resource bound (`adoptFromResourceIds`). */
  reboundFromResource?: boolean;
  /**
   * A created asset whose identity fact (`identityGuard`) equals
   * that of these existing assets: probably the same person under another
   * email. A suggestion for the run viewer only; nothing was merged.
   */
  sameIdentityCandidates?: string[];
  gap?: {
    kind: 'missing_dependency' | 'validation' | 'ambiguous' | 'synchronization_error';
    message: string;
    details?: { reasonCode?: string; candidateCount?: number };
  };
}

const INTEGRATION_AUDIT_META: AuditMeta = {
  ip: '0.0.0.0',
  userAgent: 'weavestream-worker/integration-reconstruction',
};

/**
 * Guarded-attempt budget for `writeFromIntegration` when a concurrent
 * operator write invalidates the observed asset snapshot. A retry
 * costs one re-read and re-merge; exhaustion is reported as a
 * `synchronization_error` gap so the next sync run tries again.
 */
const INTEGRATION_WRITE_MAX_ATTEMPTS = 3;

/** Most search terms (`q` values) one asset list request may stack. */
export const MAX_ASSET_SEARCH_TERMS = 10;

export interface AssetListOptions {
  layoutId?: string;
  /** One search term, or several stacked ones (`?q=a&q=b`). */
  q?: string | string[];
  includeArchived?: boolean;
  /** Raw `field.<slug>=<value>` filters, parsed from `req.query`. */
  fieldFilters?: Record<string, string>;
  limit?: number;
  cursor?: string;
}

export interface ActorRef {
  id: string;
  name: string;
}

export interface SerializedAsset {
  id: string;
  companyId: string;
  assetLayoutId: string;
  layoutName: string;
  layoutSlug: string;
  layoutIcon: string;
  layoutColor: string;
  name: string;
  externalId: string | null;
  externalSource: string | null;
  archivedAt: Date | null;
  createdBy: string | null;
  updatedBy: string | null;
  createdByUser: ActorRef | null;
  updatedByUser: ActorRef | null;
  createdAt: Date;
  updatedAt: Date;
  /**
   * Phase 11 — sync provenance. Populated when an `IntegrationSyncRecord`
   * exists for this asset; null otherwise. The UI uses these fields to
   * render the subtle "synced from <driver>" indicators on lists, the
   * detail header, and the per-field labels in the edit form.
   */
  lastSyncedAt: Date | null;
  /**
   * Field ids the integration most recently wrote during a successful
   * sync. Drives the per-field label icon. Empty array when not synced.
   */
  syncedFieldIds: string[];
  /**
   * Phase 11.2 — every IntegrationSyncRecord currently linked to this
   * asset. An asset can be synced from many integrations at once (e.g.
   * Action1 endpoint + UniFi client representing the same physical
   * machine), so the UI surfaces all of them rather than just the
   * "primary" one stored on `Asset.externalSource`. Empty array when
   * the asset is unsynced.
   */
  syncSources: Array<{
    integrationId: string;
    integrationName: string;
    driver: string;
    resourceKey: string;
    lastSyncedAt: Date;
  }>;
  /** Safe, tenant-scoped reconstruction provenance for the exact native target. */
  provenance: IntegrationTargetProvenance[];
  /**
   * Driver-supplied integration sections, one per binding that carries
   * one. Detail only, and never for CLIENT_USER (see `get`).
   */
  integrationSections?: Array<Omit<AssetIntegrationSection, 'lastSyncedAt'> & { lastSyncedAt: Date }>;
  fieldValues: Record<string, unknown>;
  fields: Array<{
    id: string;
    slug: string;
    name: string;
    fieldType: FieldType;
    isPrimary: boolean;
    visibleToClients: boolean;
    options: Record<string, unknown>;
  }>;
  /**
   * Sidecar label map for ASSET_REFERENCE field values so the UI can
   * render the target asset's display name without a round trip. Keyed
   * by the referenced asset id. Missing entries indicate the reference
   * points at an asset the caller can't see (cross-tenant guard) or
   * that has been hard-deleted — renderers should fall back to the raw
   * uuid in that case.
   */
  references: Record<
    string,
    { id: string; name: string; archivedAt: Date | null }
  >;
  /**
   * True if the signed-in user has starred this asset.
   */
  isStarred: boolean;
}

type LayoutWithFields = AssetLayout & { fields: AssetField[] };

export interface AssetExportOptions {
  layoutId: string;
  q?: string | string[];
  includeArchived?: boolean;
  /** Tag-table id; applied in memory after the row cap (see `exportCsv`). */
  tagId?: string;
  columns: AssetExportColumns;
}

/**
 * Field types that never appear in a CSV export, in either column mode.
 * A Vaultwarden link points at a vault item; it is not inventory data.
 */
export const EXPORT_EXCLUDED_FIELD_TYPES: ReadonlySet<FieldType> = new Set<FieldType>([
  'VAULTWARDEN_LINK',
]);

/** Non-archived fields the role may read — the single visibility rule. */
function fieldsVisibleTo(fields: AssetField[], role: UserRole): AssetField[] {
  return fields.filter(
    (f) => f.archivedAt === null && (role !== 'CLIENT_USER' || f.visibleToClients),
  );
}

/**
 * True when any of `tagFieldSlugs` holds a hydrated `{ id }` chip equal
 * to `tagId` — the same match the per-layout table's tag filter uses.
 */
export function rowHasTag(
  fieldValues: Record<string, unknown>,
  tagFieldSlugs: readonly string[],
  tagId: string,
): boolean {
  return tagFieldSlugs.some((slug) => {
    const v = fieldValues[slug];
    if (!Array.isArray(v)) return false;
    return v.some(
      (entry: unknown) =>
        !!entry && typeof entry === 'object' && (entry as { id?: unknown }).id === tagId,
    );
  });
}

/**
 * Plain-text CSV cell for one hydrated field value. Absent and null
 * values are empty cells; `0` and `false` keep their meaning.
 */
export function exportCellText(
  fieldType: FieldType,
  value: unknown,
  options: Record<string, unknown>,
  references: SerializedAsset['references'],
  registry: Pick<FieldTypesRegistry, 'get'>,
): string {
  if (value === null || value === undefined) return '';
  switch (fieldType) {
    case 'TAGS':
      return (Array.isArray(value) ? value : [])
        .map((v: unknown) =>
          v && typeof v === 'object' && typeof (v as { name?: unknown }).name === 'string'
            ? (v as { name: string }).name
            : typeof v === 'string'
              ? v
              : '',
        )
        .filter(Boolean)
        .join(', ');
    case 'ASSET_REFERENCE':
      // Stored as an array even for single-target fields.
      return (Array.isArray(value) ? value : [value])
        .map((v: unknown) => {
          const id = String(v);
          return references[id]?.name ?? id;
        })
        .join(', ');
    case 'FILE':
      // File names only: hydrated entries also carry download URLs.
      return (Array.isArray(value) ? value : [])
        .map((e: unknown) =>
          e && typeof e === 'object' && typeof (e as { filename?: unknown }).filename === 'string'
            ? (e as { filename: string }).filename
            : '',
        )
        .filter(Boolean)
        .join(', ');
    case 'RICH_TEXT':
    case 'DROPDOWN':
    case 'MULTISELECT':
    case 'BOOLEAN':
      return registry.get(fieldType).toPlaintext(value, options);
    default:
      if (typeof value === 'object') return JSON.stringify(value);
      return String(value);
  }
}

/**
 * The distinct, non-blank search terms in a `q` value. A term repeated
 * in another letter case counts once.
 */
function searchTerms(q: string | string[] | undefined): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of Array.isArray(q) ? q : q === undefined ? [] : [q]) {
    const term = raw.trim();
    if (!term || seen.has(term.toLowerCase())) continue;
    seen.add(term.toLowerCase());
    terms.push(term);
  }
  return terms;
}

/**
 * The names a value can have been derived as: the first 200 code points
 * (current, and what Postgres `left()` counts), then the first 200 UTF-16
 * units that earlier releases cut, where a split pair was stored as U+FFFD.
 * Redaction matches both, so a live name from before this release that a
 * version captured is erased with its value.
 */
function namePrefixes(v: string): string[] {
  const current = Array.from(v).slice(0, 200).join('');
  const legacy = v
    .slice(0, 200)
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
  return legacy === current ? [current] : [current, legacy];
}

/**
 * Every asset name a primary-field value can have produced: the derivation
 * `derivePrimaryName` applies now, plus the legacy string cut. Redaction
 * reads the value as typed JSON and runs it through this, so a number is
 * matched as JavaScript wrote it (`1e-7`), not as Postgres prints it.
 */
function derivedNames(v: unknown): string[] {
  if (typeof v === 'string') return namePrefixes(v);
  if (typeof v === 'number' || typeof v === 'boolean') return [String(v)];
  return [];
}

/** Referenced ids in a restore, each with the name of its field. */
interface RestoreReferences {
  uploads: Map<string, string>;
  tags: Map<string, string>;
  assets: Map<string, string>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Record the uploads, tags and assets a restored value points at. */
function collectReferences(
  refs: RestoreReferences,
  field: { fieldType: string; name: string },
  value: unknown,
): void {
  const list = Array.isArray(value) ? value : value != null ? [value] : [];
  for (const v of list) {
    if (field.fieldType === 'FILE') {
      const uploadId = v && typeof v === 'object' ? (v as FileFieldEntry).uploadId : undefined;
      if (typeof uploadId === 'string' && UUID_RE.test(uploadId)) refs.uploads.set(uploadId, field.name);
    } else if (field.fieldType === 'TAGS') {
      // Legacy non-UUID values are dropped on read anyway (`validTagIds`).
      if (typeof v === 'string' && UUID_RE.test(v)) refs.tags.set(v, field.name);
    } else if (field.fieldType === 'ASSET_REFERENCE') {
      if (typeof v === 'string' && UUID_RE.test(v)) refs.assets.set(v, field.name);
    }
  }
}

interface UpdateOptions {
  changeReason?: string;
  /**
   * Store exactly this name: not trimmed, not derived from the primary
   * field. A restore uses it to keep (or bring back) a stored name as it is.
   */
  exactName?: string;
  /** Set by `restoreVersion`: audit `asset.version.restored` in the same transaction. */
  restore?: { fromVersion: number; fields?: string[] };
  /**
   * Slug → the field id the caller resolved it to. The write re-reads the
   * layout, so a field archived and replaced under the same slug in between
   * would otherwise receive a value meant for the old one: refuse instead.
   */
  fieldIds?: Record<string, string>;
}

@Injectable()
export class AssetsService {
  private readonly logger = new Logger(AssetsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditLogService,
    private readonly registry: FieldTypesRegistry,
    private readonly relations: RelationsService,
    private readonly uploads: UploadsService,
    private readonly searchIndex: SearchIndexService,
    private readonly passwords: PasswordsService,
    private readonly stars: StarsService,
    private readonly tags: TagsService,
  ) {}

  // --------------------------------------------------------------------
  // Read
  // --------------------------------------------------------------------

  /**
   * List assets for a company with layout filter, text search, archive
   * filter, and `field.<slug>=<value>` filter DSL. Each `field.*` filter
   * is resolved against the field definitions (filterable types only —
   * see `FILTERABLE_FIELD_TYPES`) and the filters are ANDed. See
   * `resolveFieldFilters` for the match rules.
   *
   * `q` matches when every word is in the name or in any indexed field
   * value (`SearchIndexService.matchAssetIds`), so a pasted serial
   * number, IP address or custom value finds its asset. The direct
   * name match stays as well, for an asset whose index row is missing.
   * Several `q` terms stack: an asset must match every one.
   */
  async list(
    actor: AuthedUser,
    companyId: string,
    options: AssetListOptions = {},
  ): Promise<{ items: SerializedAsset[]; nextCursor: string | null }> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const where = await this.buildListWhere(actor, companyId, options);

    const items = await this.prisma.asset.findMany({
      where,
      // `id` is the unique tie-breaker Prisma cursor pagination needs:
      // without it, duplicate names (integration-synced hardware,
      // `Untitled <Layout>` rows) make the cursor row's position
      // ambiguous and pages skip or repeat rows. Accepted limitation:
      // `name` is mutable, so renaming the cursor row *between* pages can
      // still skip/duplicate its neighbours — inherent to cursoring over a
      // user-visible alphabetical order; a refresh self-heals. Do not
      // claim (or test) stability under concurrent renames.
      orderBy: [{ archivedAt: 'asc' }, { name: 'asc' }, { id: 'asc' }],
      take: limit + 1,
      ...(options.cursor ? { cursor: { id: options.cursor }, skip: 1 } : {}),
      include: {
        assetLayout: { include: { fields: { orderBy: { position: 'asc' } } } },
        // List projection (Phase 4): rows used to carry EVERY field
        // value — the heaviest list in the app. List consumers need
        // only what they render: desktop tables show showInTable
        // columns + the primary name cell, mobile cards show
        // `isPrimary || showInTable` (card-fields.ts), and the admin
        // table's tag-filter chips walk TAGS values regardless of
        // showInTable — the TAGS clause is load-bearing, dropping it
        // silently breaks tag filtering. RICH_TEXT/FILE (the heavy
        // types) drop automatically: `showInTable` is schema-banned
        // for them. Detail (`getById`) still loads everything.
        fieldValues: {
          where: {
            assetField: {
              archivedAt: null,
              OR: [
                { isPrimary: true },
                { showInTable: true },
                { fieldType: 'TAGS' },
              ],
            },
          },
        },
      },
    });
    const hasMore = items.length > limit;
    const slice = hasMore ? items.slice(0, limit) : items;

    const serialized = slice.map((a) =>
      this.serialize(a, a.assetLayout, a.fieldValues, actor.role),
    );
    await this.hydrateFileFields(companyId, serialized);
    await this.hydrateAssetReferences(companyId, serialized);
    await this.hydrateTagFields(serialized);
    await this.hydrateActors(serialized);
    // Integration metadata is staff-only: a client reader's rows keep the
    // empty defaults and no sync lookup is made.
    if (actor.role !== 'CLIENT_USER') await this.hydrateSyncMetadata(companyId, serialized);
    return {
      items: serialized,
      nextCursor: hasMore ? slice[slice.length - 1]!.id : null,
    };
  }

  /**
   * The `WHERE` shared by `list` and `exportCsv`: tenant scope, archive
   * toggle, layout, stacked search terms, and `field.<slug>=` filters.
   */
  private async buildListWhere(
    actor: AuthedUser,
    companyId: string,
    options: Pick<AssetListOptions, 'layoutId' | 'q' | 'includeArchived' | 'fieldFilters'>,
  ): Promise<Prisma.AssetWhereInput> {
    const where: Prisma.AssetWhereInput = { companyId };
    if (!options.includeArchived) where.archivedAt = null;
    if (options.layoutId) where.assetLayoutId = options.layoutId;
    const terms = searchTerms(options.q);
    if (terms.length > MAX_ASSET_SEARCH_TERMS) {
      throw new BadRequestException({
        error: 'TooManySearchTerms',
        message: `Use at most ${MAX_ASSET_SEARCH_TERMS} search terms.`,
      });
    }
    // Check every term first, so a bad last term costs no search queries.
    for (const term of terms) assetSearchWords(term);
    const searchClauses: Prisma.AssetWhereInput[] = [];
    for (const term of terms) {
      const matched = await this.searchIndex.matchAssetIds(companyId, term, {
        clientVisibleOnly: actor.role === 'CLIENT_USER',
      });
      searchClauses.push({
        OR: [
          { name: { contains: escapeLikePattern(term), mode: 'insensitive' } },
          { id: { in: matched } },
        ],
      });
    }

    const filterClauses = [
      ...searchClauses,
      ...(await this.resolveFieldFilters(
        companyId,
        options.layoutId,
        options.fieldFilters ?? {},
        actor.role === 'CLIENT_USER',
      )),
    ];

    if (filterClauses.length > 0) {
      where.AND = filterClauses;
    }
    return where;
  }

  /**
   * CSV export of one layout's list, with the same rows the per-layout
   * table shows: the base list (search + archive toggle) capped at
   * `ASSET_EXPORT_MAX_ROWS` first, then the tag filter in memory — the
   * page loads, caps, and tag-filters in that same order.
   *
   * Field visibility follows `serialize` (CLIENT_USER sees
   * `visibleToClients` fields only); `EXPORT_EXCLUDED_FIELD_TYPES` drop
   * out of both column modes. One `asset.export` audit row per call,
   * awaited and not caught: no file leaves without its audit row.
   */
  async exportCsv(
    actor: AuthedUser,
    companyId: string,
    options: AssetExportOptions,
    meta: AuditMeta,
  ): Promise<{ filename: string; csv: string; rowCount: number; truncated: boolean }> {
    const layout = await this.loadLayout(options.layoutId);
    if (layout.archivedAt) throw new NotFoundException(`Layout ${options.layoutId} not found`);
    const company = await this.prisma.company.findUnique({
      where: { id: companyId },
      select: { slug: true },
    });
    if (!company) throw new NotFoundException(`Company ${companyId} not found`);

    const fields = fieldsVisibleTo(layout.fields, actor.role)
      .filter((f) => !EXPORT_EXCLUDED_FIELD_TYPES.has(f.fieldType))
      .sort((a, b) => a.position - b.position);
    const fieldColumns =
      options.columns === 'all'
        ? fields.filter((f) => !f.isPrimary)
        : fields.filter((f) => f.showInTable && !f.isPrimary);

    const where = await this.buildListWhere(actor, companyId, {
      layoutId: layout.id,
      q: options.q,
      includeArchived: options.includeArchived,
    });
    const fieldIds = fieldColumns.map((f) => f.id);
    const rows: Array<Asset & { fieldValues: AssetFieldValue[] }> = [];
    let cursor: string | undefined;
    const BATCH = 500;
    while (rows.length <= ASSET_EXPORT_MAX_ROWS) {
      const batch = await this.prisma.asset.findMany({
        where,
        // Same order as `list`, so the cap keeps the rows the page keeps.
        orderBy: [{ archivedAt: 'asc' }, { name: 'asc' }, { id: 'asc' }],
        take: Math.min(BATCH, ASSET_EXPORT_MAX_ROWS + 1 - rows.length),
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        include: {
          fieldValues: {
            where: {
              assetField: {
                archivedAt: null,
                OR: [{ id: { in: fieldIds } }, { fieldType: 'TAGS' }],
              },
            },
          },
        },
      });
      rows.push(...batch);
      if (batch.length === 0 || rows.length > ASSET_EXPORT_MAX_ROWS) break;
      cursor = batch[batch.length - 1]!.id;
    }
    const truncated = rows.length > ASSET_EXPORT_MAX_ROWS;
    const capped = truncated ? rows.slice(0, ASSET_EXPORT_MAX_ROWS) : rows;

    let serialized = capped.map((a) => this.serialize(a, layout, a.fieldValues, actor.role));
    await this.hydrateFileFields(companyId, serialized);
    await this.hydrateAssetReferences(companyId, serialized);
    await this.hydrateTagFields(serialized);

    if (options.tagId) {
      const tagFieldSlugs = fields.filter((f) => f.fieldType === 'TAGS').map((f) => f.slug);
      const tagId = options.tagId;
      serialized = serialized.filter((a) => rowHasTag(a.fieldValues, tagFieldSlugs, tagId));
    }

    const iso = (d: Date | null) => (d ? d.toISOString() : '');
    const columns: Array<{ header: string; cell: (a: SerializedAsset) => string }> = [
      { header: 'Name', cell: (a) => a.name },
      ...fieldColumns.map((f) => ({
        header: f.name,
        cell: (a: SerializedAsset) =>
          exportCellText(
            f.fieldType,
            a.fieldValues[f.slug],
            (f.options ?? {}) as Record<string, unknown>,
            a.references,
            this.registry,
          ),
      })),
      ...(options.columns === 'all'
        ? [
            { header: 'ID', cell: (a: SerializedAsset) => a.id },
            { header: 'Created', cell: (a: SerializedAsset) => iso(a.createdAt) },
            { header: 'Updated', cell: (a: SerializedAsset) => iso(a.updatedAt) },
            { header: 'Archived at', cell: (a: SerializedAsset) => iso(a.archivedAt) },
          ]
        : [
            { header: 'Updated', cell: (a: SerializedAsset) => iso(a.updatedAt) },
            ...(options.includeArchived
              ? [{ header: 'Archived at', cell: (a: SerializedAsset) => iso(a.archivedAt) }]
              : []),
          ]),
    ];
    const csv = toCsv(
      columns.map((c) => c.header),
      serialized.map((a) => columns.map((c) => c.cell(a))),
    );

    await this.audit.log({
      actorId: actor.id,
      action: AUDIT_ACTIONS.asset.export,
      entityType: 'AssetLayout',
      entityId: layout.id,
      companyId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: null,
      after: {
        columns: options.columns,
        fieldSlugs: fieldColumns.map((f) => f.slug),
        rowCount: serialized.length,
        truncated,
        filters: {
          searchTermCount: searchTerms(options.q).length,
          includeArchived: options.includeArchived === true,
          tagId: options.tagId ?? null,
        },
      },
    });

    const date = new Date().toISOString().slice(0, 10);
    return {
      filename: `${company.slug}-${layout.slug}-${date}.csv`,
      csv,
      rowCount: serialized.length,
      truncated,
    };
  }

  /**
   * Returns a `{ layoutId -> count }` map of active (non-archived)
   * assets grouped by layout, scoped to a single company. Used by the
   * company-scoped sidebar to render `(n)` counts next to each layout
   * without issuing N separate `list` calls. Permission is enforced
   * at the controller via `asset.read` on the company — an empty map
   * is a perfectly valid answer (e.g. brand new company).
   */
  async countsByLayout(
    companyId: string,
  ): Promise<Record<string, number>> {
    const rows = await this.prisma.asset.groupBy({
      by: ['assetLayoutId'],
      where: { companyId, archivedAt: null },
      _count: { _all: true },
    });
    const out: Record<string, number> = {};
    for (const r of rows) out[r.assetLayoutId] = r._count._all;
    return out;
  }

  async get(
    actor: AuthedUser,
    companyId: string,
    id: string,
  ): Promise<SerializedAsset> {
    const asset = await this.prisma.asset.findFirst({
      where: { id, companyId },
      include: {
        assetLayout: { include: { fields: { orderBy: { position: 'asc' } } } },
        fieldValues: true,
      },
    });
    if (!asset) throw new NotFoundException();
    const serialized = this.serialize(asset, asset.assetLayout, asset.fieldValues, actor.role);
    serialized.isStarred = await this.stars.isStarred(actor.id, 'asset', id);
    await this.hydrateFileFields(companyId, [serialized]);
    await this.hydrateAssetReferences(companyId, [serialized]);
    await this.hydrateTagFields([serialized]);
    await this.hydrateActors([serialized]);
    // Sync sources, synced field ids (hidden fields included) and
    // provenance name integrations and their ids: staff-only. A client
    // reader keeps the empty defaults and no lookup is made.
    // Sections carry MSP-internal posture (admin roles, 2SV, alerts,
    // licences) with no per-row client visibility, so client users never
    // receive them, even on an asset they can read.
    if (actor.role !== 'CLIENT_USER') {
      await this.hydrateSyncMetadata(companyId, [serialized]);
      serialized.provenance = await readTargetProvenance(this.prisma, {
        companyId,
        targetKind: 'asset',
        targetId: id,
      });
      serialized.integrationSections = await this.readIntegrationSections(companyId, id);
    }
    return serialized;
  }

  private async readIntegrationSections(
    companyId: string,
    assetId: string,
  ): Promise<NonNullable<SerializedAsset['integrationSections']>> {
    const rows = await this.prisma.integrationSyncRecord.findMany({
      where: { companyId, assetId, sectionData: { not: Prisma.DbNull } },
      select: {
        id: true,
        externalId: true,
        lastSyncedAt: true,
        sectionData: true,
        fieldDiffs: true,
        state: true,
        sourceKind: true,
        resource: { select: { resourceKey: true } },
        companyMapping: {
          select: { externalOrgId: true, integration: { select: { id: true, driver: true, name: true, config: true } } },
        },
      },
      orderBy: { lastSyncedAt: 'desc' },
    });
    const diffsByRow = new Map(rows.map((row) => [row.id, parseFieldDiffs(row.fieldDiffs)]));
    const fieldIds = [...new Set([...diffsByRow.values()].flatMap((diffs) => Object.keys(diffs)))];
    const [fields, values] = fieldIds.length === 0
      ? [[], []]
      : await Promise.all([
          this.prisma.assetField.findMany({
            where: { id: { in: fieldIds }, archivedAt: null },
            select: { id: true, name: true },
          }),
          this.prisma.assetFieldValue.findMany({
            where: { companyId, assetId, assetFieldId: { in: fieldIds } },
            select: { assetFieldId: true, value: true },
          }),
        ]);
    const labelById = new Map(fields.map((field) => [field.id, field.name]));
    const valueById = new Map(values.map((value) => [value.assetFieldId, value.value]));
    const out: NonNullable<SerializedAsset['integrationSections']> = [];
    for (const row of rows) {
      // Re-validated on read: the column is only ever written validated,
      // but the renderer must never see anything outside the schema.
      const parsed = integrationSectionSchema.safeParse(row.sectionData);
      if (!parsed.success) continue;
      const { integration } = row.companyMapping;
      const sourceUrl = sourceRecordUrl(integration.driver, {
        externalId: row.externalId,
        externalOrgId: row.companyMapping.externalOrgId,
        resourceKey: row.resource.resourceKey,
        sourceKind: row.sourceKind,
        config: integration.config,
      });
      out.push({
        integrationId: integration.id,
        driver: integration.driver,
        integrationName: integration.name,
        lastSyncedAt: row.lastSyncedAt,
        active: row.state === 'active',
        section: parsed.data,
        ...(sourceUrl ? { sourceUrl } : {}),
        syncRecordId: row.id,
        differences: Object.entries(diffsByRow.get(row.id) ?? {}).flatMap(([assetFieldId, diff]) => {
          const fieldLabel = labelById.get(assetFieldId);
          // A field archived since the sync has nothing left to resolve.
          if (fieldLabel === undefined) return [];
          return [{
            syncRecordId: row.id,
            assetFieldId,
            fieldLabel,
            localValue: differenceDisplayValue(valueById.get(assetFieldId)),
            sourceValue: differenceDisplayValue(diff.sourceValue),
            detectedAt: diff.detectedAt,
          }];
        }),
      });
    }
    // ponytail: section values are not indexed for search in v1; add them
    // to SearchIndex (upsertAsset) when operators ask to search them.
    return out;
  }

  // --------------------------------------------------------------------
  // Create / update
  // --------------------------------------------------------------------

  async create(
    actor: AuthedUser,
    companyId: string,
    input: CreateAssetInput,
    meta: AuditMeta,
  ): Promise<SerializedAsset> {
    const layout = await this.loadLayout(input.assetLayoutId);
    if (layout.archivedAt)
      throw new BadRequestException('Cannot create assets on an archived layout');

    const validated = this.validateValues(layout, input.fieldValues, actor.role, 'write');
    await this.assertUniqueValues(layout, companyId, validated, null);

    const primaryField = layout.fields.find((f) => f.isPrimary && f.archivedAt === null);
    const name = input.name?.trim() || this.derivePrimaryName(layout, primaryField, validated);

    if (input.externalId) {
      await this.assertExternalIdFree(companyId, input.externalId, input.externalSource ?? null, null);
    }

    const asset = await this.prisma.$transaction(async (tx) => {
      let created: Asset;
      try {
        created = await tx.asset.create({
          data: {
            companyId,
            assetLayoutId: layout.id,
            name,
            externalId: input.externalId ?? null,
            externalSource: input.externalSource ?? null,
            createdBy: actor.id,
            updatedBy: actor.id,
          },
        });
      } catch (error) {
        // Backstop for the `assertExternalIdFree` pre-check above: the
        // 0062 partial identity indexes reject a concurrent claim of the
        // same external identity. Surface the same 409 as the pre-check
        // rather than a 500.
        if (input.externalId && isUniqueConstraintError(error)) {
          throw externalIdTakenConflict(input.externalId, input.externalSource ?? null);
        }
        throw error;
      }

      await this.persistFieldValues(
        tx,
        layout,
        created.id,
        companyId,
        validated,
        actor.id,
        meta,
      );
      await this.linkFileFieldUploadsToAsset(
        tx,
        companyId,
        created.id,
        layout,
        validated,
      );
      // Phase 6: rebuild search_index inside the same tx so the row
      // only becomes discoverable after its field values are visible
      // to the rest of the app.
      await this.searchIndex.upsertAsset(tx, created.id, companyId);
      // Version 1 ("initial version"), same transaction as the write.
      await recordAssetVersion(tx, {
        companyId,
        assetId: created.id,
        previous: null,
        changedBy: actor.id,
      });

      return created;
    });

    await this.audit.log({
      actorId: actor.id,
      action: 'asset.create',
      entityType: 'Asset',
      entityId: asset.id,
      companyId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: null,
      after: {
        name: asset.name,
        assetLayoutId: layout.id,
        // Accepted plaintext copy (WS-004) — full field values incl. hidden
        // fields. Secondary store; see docs/security/data-retention.md.
        fieldValues: validated,
      },
    });
    return this.get(actor, companyId, asset.id);
  }

  async update(
    actor: AuthedUser,
    companyId: string,
    id: string,
    input: UpdateAssetInput,
    meta: AuditMeta,
  ): Promise<SerializedAsset> {
    await this.applyUpdate(actor, companyId, id, input, meta);
    return this.get(actor, companyId, id);
  }

  /**
   * The same write inside the caller's transaction (it holds a lock the write
   * must not outlive). Every read goes through `tx`, so the write needs no
   * second pool connection while the lock is held; the caller reads the
   * result after its commit.
   */
  async updateWithin(
    tx: Prisma.TransactionClient,
    actor: AuthedUser,
    companyId: string,
    id: string,
    input: UpdateAssetInput,
    meta: AuditMeta,
    options?: UpdateOptions,
  ): Promise<PersistedAuditEntry> {
    // The `asset.update` row, written in `tx`. Its hooks (alerts) have not
    // run: the caller passes it to `audit.dispatch` after the commit.
    return (await this.applyUpdate(actor, companyId, id, input, meta, tx, options))!;
  }

  private async applyUpdate(
    actor: AuthedUser,
    companyId: string,
    id: string,
    input: UpdateAssetInput,
    meta: AuditMeta,
    client?: Prisma.TransactionClient,
    options?: UpdateOptions,
  ): Promise<PersistedAuditEntry | null> {
    const db = client ?? this.prisma;
    const existing = await db.asset.findFirst({
      where: { id, companyId },
      include: {
        assetLayout: { include: { fields: { orderBy: { position: 'asc' } } } },
        fieldValues: true,
      },
    });
    if (!existing) throw new NotFoundException();
    if (existing.archivedAt)
      throw new BadRequestException('Cannot edit an archived asset — restore it first.');

    const layout = existing.assetLayout;
    for (const [slug, fieldId] of Object.entries(options?.fieldIds ?? {})) {
      const live = layout.fields.find((f) => f.slug === slug && f.archivedAt === null);
      if (live?.id !== fieldId) {
        throw new ConflictException('The layout changed while restoring. Reload and try again.');
      }
    }
    const incoming = input.fieldValues ?? {};
    const validated = this.validateValues(layout, incoming, actor.role, 'update');

    await this.assertUniqueValues(layout, companyId, validated, id, db);

    // The identity pair this update would leave on the row. A
    // source-only change (external_source moves while external_id is
    // untouched) can collide just like an external_id change, so the
    // pre-check compares the resulting pair, not just the incoming id.
    const nextExternalId =
      input.externalId !== undefined ? input.externalId : existing.externalId;
    const nextExternalSource =
      input.externalSource !== undefined
        ? input.externalSource
        : existing.externalSource;
    if (
      nextExternalId !== null &&
      (input.externalId !== undefined || input.externalSource !== undefined)
    ) {
      await this.assertExternalIdFree(companyId, nextExternalId, nextExternalSource, id, db);
    }

    const primaryField = layout.fields.find((f) => f.isPrimary && f.archivedAt === null);
    const mergedForName: Record<string, unknown> = {
      ...this.currentValuesAsMap(layout, existing.fieldValues),
      ...validated,
    };
    const nextName =
      options?.exactName ??
      (input.name?.trim() ||
      (primaryField && mergedForName[primaryField.slug] != null
        ? this.derivePrimaryName(layout, primaryField, mergedForName)
        : existing.name));

    const before = {
      name: existing.name,
      externalId: existing.externalId,
      externalSource: existing.externalSource,
      fieldValues: this.currentValuesAsMap(layout, existing.fieldValues),
    };

    const runTransaction = <T>(callback: (tx: Prisma.TransactionClient) => Promise<T>) =>
      client ? callback(client) : this.prisma.$transaction(callback);
    await runTransaction(async (tx) => {
      // Lock the row, then take the "before" state for the version diff
      // here, inside the transaction, so a concurrent editor's committed
      // change is what we diff against (never a stale pre-read).
      const previousState = await lockAndSnapshotAsset(tx, companyId, id);
      if (!previousState) throw new NotFoundException();
      // `updateMany` lets us carry `companyId` in the `where` clause so
      // the tenant-scope middleware can verify the write is in-scope.
      // Plain `update` requires a unique `where`, which would only
      // contain `id` and therefore fail the "no companyId filter was
      // supplied" guard. The `{ id, companyId }` pair also defends
      // against a cross-tenant id collision (cheap belt-and-suspenders
      // on top of the `findFirst` pre-check above).
      try {
        await tx.asset.updateMany({
          where: { id, companyId },
          data: {
            name: nextName,
            ...(input.externalId !== undefined ? { externalId: input.externalId } : {}),
            ...(input.externalSource !== undefined
              ? { externalSource: input.externalSource }
              : {}),
            updatedBy: actor.id,
          },
        });
      } catch (error) {
        // Backstop for the `assertExternalIdFree` pre-check above — only
        // an update whose resulting identity pair is non-null can trip
        // the 0062 partial indexes.
        if (nextExternalId != null && isUniqueConstraintError(error)) {
          throw externalIdTakenConflict(nextExternalId, nextExternalSource);
        }
        throw error;
      }
      await this.persistFieldValues(tx, layout, id, companyId, validated, actor.id, meta);
      await this.linkFileFieldUploadsToAsset(tx, companyId, id, layout, validated);
      // Phase 6: rewrite the denormalised plaintext so the asset's
      // updated field values and name surface in the next search
      // query. Same-tx so a rollback cleans both sides up together.
      await this.searchIndex.upsertAsset(tx, id, companyId);
      // A version row only when the normalised state truly changed.
      const recorded = await recordAssetVersion(tx, {
        companyId,
        assetId: id,
        previous: previousState,
        changedBy: actor.id,
        changeReason: options?.changeReason ?? null,
      });
      // The restore audit row commits with the version it describes, and
      // only exists when a version was actually recorded.
      if (recorded && options?.restore) {
        await this.audit.logWithClient(tx, {
          actorId: actor.id,
          action: AUDIT_ACTIONS.asset.versionRestored,
          entityType: 'Asset',
          entityId: id,
          companyId,
          ip: meta.ip,
          userAgent: meta.userAgent,
          before: null,
          // Field NAMES only (staff-readable audit), never values.
          after: options.restore.fields
            ? { fromVersion: options.restore.fromVersion, fields: options.restore.fields }
            : { fromVersion: options.restore.fromVersion },
        });
      }
    });

    const entry: AuditEntry = {
      actorId: actor.id,
      action: 'asset.update',
      entityType: 'Asset',
      entityId: id,
      companyId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before,
      after: {
        name: nextName,
        externalId: input.externalId ?? existing.externalId,
        externalSource:
          input.externalSource !== undefined
            ? input.externalSource
            : existing.externalSource,
        // Accepted plaintext copy (WS-004) — full field values incl. hidden
        // fields. Secondary store; see docs/security/data-retention.md.
        fieldValues: validated,
      },
    };
    // A caller transaction owns the commit: the row goes in with it, so a
    // rollback leaves no audit of a write that never happened.
    if (client) return this.audit.logWithClient(client, entry);
    await this.audit.log(entry);
    return null;
  }

  // --------------------------------------------------------------------
  // Version history (migration 0098)
  // --------------------------------------------------------------------

  private async loadVersionContext(companyId: string, id: string) {
    const asset = await this.prisma.asset.findFirst({
      where: { id, companyId },
      select: { id: true, assetLayout: { select: { fields: { orderBy: { position: 'asc' } } } } },
    });
    if (!asset) throw new NotFoundException();
    return asset.assetLayout.fields;
  }

  private async versionAuthorNames(userIds: Array<string | null>): Promise<Map<string, string>> {
    const ids = Array.from(new Set(userIds.filter((u): u is string => u !== null)));
    if (ids.length === 0) return new Map();
    const users = await this.prisma.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
    });
    return new Map(users.map((u) => [u.id, u.name] as const));
  }

  /**
   * Lightweight edit history, newest first, keyset-paginated on the
   * version number (`cursor` = last version of the previous page). Rows
   * carry no captured values (see `getVersion`). Same authorisation as
   * reading the asset (route: `asset.read`; the asset is looked up by
   * `{ id, companyId }` so a foreign id is a 404). Client users never get
   * author names or free-text reasons, and only see readable fields.
   */
  async listVersions(
    actor: AuthedUser,
    companyId: string,
    id: string,
    page: { limit: number; cursor?: number } = { limit: 20 },
  ): Promise<{
    fields: Array<{
      id: string;
      name: string;
      fieldType: FieldType;
      options: Record<string, unknown>;
    }>;
    items: Array<ReturnType<typeof projectVersionSummary>>;
    nextCursor: number | null;
  }> {
    const layoutFields = await this.loadVersionContext(companyId, id);
    const limit = Math.min(Math.max(Math.trunc(page.limit) || 20, 1), 100);
    const rows = await this.prisma.assetVersion.findMany({
      where: {
        assetId: id,
        companyId,
        ...(page.cursor !== undefined ? { version: { lt: page.cursor } } : {}),
      },
      select: {
        version: true,
        changedFields: true,
        changedBy: true,
        changeReason: true,
        redactedAt: true,
        redactedFields: true,
        createdAt: true,
      },
      orderBy: { version: 'desc' },
      take: limit + 1,
    });
    const pageRows = rows.slice(0, limit);
    const nameById =
      actor.role === 'CLIENT_USER'
        ? new Map<string, string>()
        : await this.versionAuthorNames(pageRows.map((r) => r.changedBy));
    return {
      fields: readableFieldsFor(layoutFields, actor.role).map((f) => ({
        id: f.id,
        name: f.name,
        fieldType: f.fieldType,
        options: (f.options ?? {}) as Record<string, unknown>,
      })),
      items: pageRows.map((r) => projectVersionSummary(r, layoutFields, actor.role, nameById)),
      nextCursor: rows.length > limit ? pageRows[pageRows.length - 1]!.version : null,
    };
  }

  /**
   * One version with its captured values, plus the state of the version
   * right before it (for "was: ..."), under the same projection rules as
   * the list. 404 for an unknown asset/version or another company.
   */
  async getVersion(
    actor: AuthedUser,
    companyId: string,
    id: string,
    version: number,
  ): Promise<ReturnType<typeof projectVersionDetail>> {
    if (!Number.isInteger(version) || version < 1 || version > 2_147_483_647) {
      throw new NotFoundException('version not found');
    }
    // The versions first, the field visibility after: a field hidden while
    // this request runs is then hidden for every value it returns, including
    // a value saved after the change. (Both reads are scoped to the company.)
    const row = await this.prisma.assetVersion.findFirst({
      where: { assetId: id, companyId, version },
    });
    // Only the version right before: after a prune the nearest retained one
    // is not what this edit changed from, so a gap shows no "was".
    const previous = row
      ? await this.prisma.assetVersion.findFirst({
          where: { assetId: id, companyId, version: version - 1 },
        })
      : null;
    const layoutFields = await this.loadVersionContext(companyId, id);
    if (!row) throw new NotFoundException('version not found');
    const nameById =
      actor.role === 'CLIENT_USER'
        ? new Map<string, string>()
        : await this.versionAuthorNames([row.changedBy]);
    const detail = projectVersionDetail(
      row as StoredAssetVersion,
      previous as StoredAssetVersion | null,
      layoutFields,
      actor.role,
      nameById,
    );
    if (actor.role !== 'CLIENT_USER') return detail;
    // A client sees a file in history only if it may read the file now, by
    // the rule every upload read applies.
    const readable = await this.uploads.clientReadableFileUploadIds(
      companyId,
      fileUploadIdsIn([detail, detail.previous], layoutFields),
      actor,
    );
    return {
      ...withoutUnreadableFiles(detail, layoutFields, readable),
      previous: detail.previous ? withoutUnreadableFiles(detail.previous, layoutFields, readable) : null,
    };
  }

  /**
   * Erasure path for history (route: `asset.purge` + step-up + interactive
   * only). `fieldId` blanks that field's value in ALL versions of the asset;
   * `version` blanks every captured value of that one version; both blank
   * that field in that version only; a name equal to the scrubbed value
   * (derived from the primary field) is blanked with it. A whole-version
   * redaction also blanks the name and the integration identity. Rows and
   * numbers stay, marked redacted. Does NOT touch the live value, audit
   * rows or backups.
   * Raw SQL because Prisma cannot delete a JSON key; every statement
   * carries `company_id` in its WHERE (the tenant middleware cannot see
   * raw queries). Audit holds ids and counts only, in the same transaction.
   */
  async redactVersions(
    actor: AuthedUser,
    companyId: string,
    id: string,
    input: { fieldId?: string; version?: number },
    meta: AuditMeta,
  ): Promise<{ versionsRedacted: number }> {
    if (input.fieldId === undefined && input.version === undefined) {
      throw new BadRequestException('Provide fieldId, version, or both.');
    }
    const layoutFields = await this.loadVersionContext(companyId, id);
    // Retired fields stay in the layout (archived), which is exactly when an
    // operator needs to scrub them; an id that is not on this layout is a typo.
    if (input.fieldId !== undefined && !layoutFields.some((f) => f.id === input.fieldId)) {
      throw new NotFoundException('field not found');
    }
    if (input.version !== undefined) {
      const exists = await this.prisma.assetVersion.findFirst({
        where: { assetId: id, companyId, version: input.version },
        select: { version: true },
      });
      if (!exists) throw new NotFoundException('version not found');
    }

    const count = await this.prisma.$transaction(async (tx) => {
      // The same row lock every edit and restore takes, so a restore that
      // already read a version cannot write a value this scrubs back.
      if (!(await lockAndSnapshotAsset(tx, companyId, id))) throw new NotFoundException();
      let affected: number;
      let namesRedacted = 0;
      if (input.fieldId !== undefined) {
        const fieldId = input.fieldId;
        const versionFilter =
          input.version !== undefined
            ? Prisma.sql`AND version = ${input.version}`
            : Prisma.empty;
        // Every value this field held in the versions being redacted. A name
        // derived from the field is a second copy of it, and that copy can
        // outlive the field (clearing the primary field keeps the name), so
        // it is scrubbed in every version of this asset, not only these.
        // Read as typed JSON (`->`, not `->>`): the name was derived in
        // JavaScript, and Postgres prints a number differently (0.0000001
        // for a value JavaScript wrote as 1e-7).
        const erased = [
          ...new Set(
            (
              await tx.$queryRaw<Array<{ v: unknown }>>`SELECT DISTINCT field_values -> ${fieldId}::text AS v
                FROM asset_versions
                WHERE asset_id = ${id}::uuid AND company_id = ${companyId}::uuid
                  AND jsonb_exists(field_values, ${fieldId}::text)
                  ${versionFilter}`
            ).flatMap((r) => derivedNames(r.v)),
          ),
        ].filter((name) => name !== '');
        affected = await tx.$executeRaw`UPDATE asset_versions
          SET field_values = field_values - ${fieldId}::text,
              redacted_at = now(),
              redacted_fields = (
                SELECT COALESCE(array_agg(DISTINCT f), ARRAY[]::text[])
                FROM unnest(redacted_fields || ARRAY[${fieldId}::text]) AS f
              )
          WHERE asset_id = ${id}::uuid AND company_id = ${companyId}::uuid
            AND jsonb_exists(field_values, ${fieldId}::text)
            ${versionFilter}`;
        if (erased.length > 0) {
          namesRedacted = await tx.$executeRaw`UPDATE asset_versions
            SET name = '',
                redacted_at = now(),
                redacted_fields = (
                  SELECT COALESCE(array_agg(DISTINCT f), ARRAY[]::text[])
                  FROM unnest(redacted_fields || ARRAY['name']::text[]) AS f
                )
            WHERE asset_id = ${id}::uuid AND company_id = ${companyId}::uuid
              AND name <> '' AND name = ANY(${erased}::text[])`;
        }
      } else {
        // Every captured value: the name and the integration identity too.
        affected = await tx.$executeRaw`UPDATE asset_versions
          SET field_values = '{}'::jsonb, name = '', external_id = NULL, external_source = NULL,
              redacted_at = now(), redacted_fields = ARRAY[]::text[]
          WHERE asset_id = ${id}::uuid AND company_id = ${companyId}::uuid
            AND version = ${input.version!}`;
      }
      await this.audit.logWithClient(tx, {
        actorId: actor.id,
        action: AUDIT_ACTIONS.asset.versionRedacted,
        entityType: 'Asset',
        entityId: id,
        companyId,
        ip: meta.ip,
        userAgent: meta.userAgent,
        before: null,
        // Ids and a count only: never a value.
        after: {
          ...(input.fieldId !== undefined ? { fieldId: input.fieldId } : {}),
          ...(input.version !== undefined ? { version: input.version } : {}),
          versionsRedacted: affected,
          ...(input.fieldId !== undefined ? { namesRedacted } : {}),
        },
      });
      return affected;
    });
    return { versionsRedacted: count };
  }

  /**
   * Forward-only restore of a historical version (whole, or only the
   * named `fields`), routed through `update()` so validation, uniqueness,
   * the search index, the `asset.update` audit row, the new version row
   * and permissions all behave like an ordinary edit. Never restores the
   * external identity (`externalId` / `externalSource`) - a stale sync
   * binding must not be re-applied from history.
   *
   * `fields` entries must be `name` or the id of a field the actor can
   * read that exists on that version (has a stored value or is listed in
   * its `changedFields`). Unchosen fields keep their CURRENT values.
   */
  async restoreVersion(
    actor: AuthedUser,
    companyId: string,
    id: string,
    version: number,
    meta: AuditMeta,
    fields?: readonly string[],
  ): Promise<SerializedAsset> {
    if (!Number.isInteger(version) || version < 1 || version > 2_147_483_647) {
      throw new NotFoundException('version not found');
    }
    // One transaction that locks the asset FIRST, then reads the version and
    // the live row. Redaction and every edit take the same lock, so a
    // redaction cannot commit between this read and the write (bringing a
    // scrubbed value back), and a concurrent rename is what gets pinned.
    const updated = await this.prisma.$transaction(async (tx) => {
      if (!(await lockAndSnapshotAsset(tx, companyId, id))) throw new NotFoundException();
      const existing = await tx.asset.findFirst({
        where: { id, companyId },
        include: {
          assetLayout: { include: { fields: { orderBy: { position: 'asc' } } } },
          fieldValues: true,
        },
      });
      if (!existing) throw new NotFoundException();
      if (existing.archivedAt) {
        throw new BadRequestException(
          'Cannot restore a version on an archived asset — restore the asset first.',
        );
      }
      const v = await tx.assetVersion.findFirst({
        where: { assetId: id, companyId, version },
      });
      if (!v) throw new NotFoundException('version not found');
      // A redacted value is gone, not empty: restoring it would overwrite the
      // live value with nothing. A whole-version redaction (empty list) leaves
      // nothing to restore; a per-field one rules out just those fields (and
      // `name` when the name carried a scrubbed value).
      if (v.redactedAt !== null && v.redactedFields.length === 0) {
        throw new BadRequestException(
          'The values of this version were redacted, so it cannot be restored.',
        );
      }
      const redacted = new Set(v.redactedFields);

      const readable = readableFieldsFor(existing.assetLayout.fields, actor.role);
      const readableById = new Map(readable.map((f) => [f.id, f]));
      const stored =
        v.fieldValues && typeof v.fieldValues === 'object' && !Array.isArray(v.fieldValues)
          ? (v.fieldValues as Record<string, unknown>)
          : {};

      // Defence in depth: the controller validates with zod, but the service
      // is also called directly, so re-check the allow-list here.
      let wantName: boolean;
      let wantFieldIds: string[];
      if (fields) {
        const requested = Array.from(new Set(fields));
        const valid = (f: string): boolean =>
          f === 'name' ||
          (readableById.has(f) && (f in stored || v.changedFields.includes(f)));
        if (requested.length === 0 || !requested.every(valid)) {
          throw new BadRequestException('Unknown or empty restore field list.');
        }
        if (requested.some((f) => redacted.has(f))) {
          throw new BadRequestException('A redacted value cannot be restored.');
        }
        wantName = requested.includes('name');
        wantFieldIds = requested.filter((f) => f !== 'name');
      } else {
        // Redacted fields (and a scrubbed name) keep their current value.
        wantName = !redacted.has('name');
        wantFieldIds = readable.map((f) => f.id).filter((f) => !redacted.has(f));
      }

      const currentById = new Map(existing.fieldValues.map((r) => [r.assetFieldId, r.value]));
      const fieldValues: Record<string, unknown> = {};
      const fieldIds: Record<string, string> = {};
      const restoredNames: string[] = [];
      const refs: RestoreReferences = { uploads: new Map(), tags: new Map(), assets: new Map() };
      for (const fieldId of wantFieldIds) {
        const field = readableById.get(fieldId)!;
        const target = fieldId in stored ? stored[fieldId] : null;
        // Skip fields already at the historical value: it avoids re-validating
        // untouched data (options may have tightened since) and keeps the
        // new version's changedFields honest.
        if (sameAssetValue(currentById.get(fieldId), target)) continue;
        fieldValues[field.slug] = target;
        fieldIds[field.slug] = field.id;
        restoredNames.push(field.name);
        collectReferences(refs, field, target);
      }
      // Files, tags and linked assets are stored as references, not copies.
      // Once the target is deleted, restoring the reference would swap a
      // working value for a dead link or an empty field, so refuse.
      const gone = await this.firstMissingReference(tx, companyId, id, refs);
      if (gone) {
        throw new BadRequestException(
          `"${gone}" refers to something deleted since this version, so it cannot be restored.`,
        );
      }
      const nameChanged = wantName && existing.name !== v.name;
      if (nameChanged) restoredNames.unshift('name');
      // Already identical to that version: nothing to write or audit.
      if (restoredNames.length === 0) return null;

      return this.updateWithin(
        tx,
        actor,
        companyId,
        id,
        { fieldValues },
        meta,
        {
          // Pin the name exactly unless it is being restored: a write
          // otherwise re-derives it from the primary field (or trims it),
          // which would let a per-field restore change a name the user did
          // not choose. Read under the lock, so a concurrent rename is kept.
          exactName: nameChanged ? v.name : existing.name,
          // Generic on purpose: field names (possibly hidden-from-client
          // ones) are never stored in the reason.
          changeReason: restoreChangeReason(version, fields !== undefined),
          restore: { fromVersion: version, ...(fields ? { fields: restoredNames } : {}) },
          fieldIds,
        },
      );
    });
    // After the commit, as `update()` does: asset-update alerts fire for a
    // restore too, and never for one that rolled back.
    if (updated) this.audit.dispatch(updated);
    // Read after the commit (`update()` in a caller transaction cannot).
    return this.get(actor, companyId, id);
  }

  /** The name of the first field whose referenced upload, tag or asset is gone. */
  private async firstMissingReference(
    tx: Prisma.TransactionClient,
    companyId: string,
    assetId: string,
    refs: RestoreReferences,
  ): Promise<string | null> {
    const missing = (wanted: Map<string, string>, found: Array<{ id: string }>): string | null => {
      const ids = new Set(found.map((r) => r.id));
      for (const [refId, fieldName] of wanted) if (!ids.has(refId)) return fieldName;
      return null;
    };
    if (refs.uploads.size > 0) {
      const live = await tx.upload.findMany({
        where: {
          id: { in: [...refs.uploads.keys()] },
          companyId,
          attachedToType: 'asset',
          deletedAt: null,
          OR: [{ attachedToId: assetId }, { attachedToId: null }],
        },
        select: { id: true },
      });
      const gone = missing(refs.uploads, live);
      if (gone) return gone;
    }
    if (refs.tags.size > 0) {
      const live = await tx.tag.findMany({ where: { id: { in: [...refs.tags.keys()] } }, select: { id: true } });
      const gone = missing(refs.tags, live);
      if (gone) return gone;
    }
    if (refs.assets.size > 0) {
      const live = await tx.asset.findMany({
        where: { companyId, id: { in: [...refs.assets.keys()] } },
        select: { id: true },
      });
      const gone = missing(refs.assets, live);
      if (gone) return gone;
    }
    return null;
  }

  /**
   * Explicit non-request asset write used by reconstruction workers.
   * It shares layout/field validation and persistence with interactive
   * writes but receives a real audit actor and company scope directly.
   * Bound updates are optimistic: each attempt merges against the row
   * (and field values) it read and the UPDATE refuses (in its WHERE
   * clause) if the row moved, so a concurrent operator edit is never
   * overwritten or misclassified from a stale snapshot. External
   * identity is additionally backed by the 0062 partial unique indexes:
   * a create or identity adoption that races past `assertExternalIdFree`
   * surfaces as a retryable `external_identity_conflict` gap instead of
   * a duplicate row.
   */
  async writeFromIntegration(
    input: IntegrationAssetWriteInput,
  ): Promise<IntegrationAssetWriteResult> {
    const readClient = input.tx ?? this.prisma;
    await this.audit.assertIntegrationActor(input.auditActorId, input.companyId, input.tx);
    const layout = await this.loadLayout(input.assetLayoutId, readClient);
    if (layout.archivedAt) {
      return integrationAssetBlocked(input.companyId, 'validation', 'The asset layout is archived.', 'layout_archived');
    }
    const fieldById = new Map(layout.fields.map((field) => [field.id, field]));
    if (
      input.matchKeyFieldIds.some((id) => !fieldById.has(id)) ||
      input.fieldValues.some((entry) => !fieldById.has(entry.targetFieldId))
    ) {
      return integrationAssetBlocked(input.companyId, 'validation', 'A configured asset field is not part of the target layout.', 'field_layout_mismatch');
    }

    const writableBySlug: Record<string, unknown> = {};
    const directionByFieldId = new Map<string, IntegrationAssetWriteInput['fieldValues'][number]>();
    for (const entry of input.fieldValues) {
      if (directionByFieldId.has(entry.targetFieldId)) {
        return integrationAssetBlocked(input.companyId, 'validation', 'An asset field is mapped more than once.', 'duplicate_target_field');
      }
      directionByFieldId.set(entry.targetFieldId, entry);
      if (entry.syncDirection !== 'manual_only') {
        writableBySlug[fieldById.get(entry.targetFieldId)!.slug] = entry.value;
      }
    }
    const normalizedForMatch = this.validateValues(
      layout,
      writableBySlug,
      'SUPER_ADMIN',
      'update',
    );

    for (let attempt = 0; attempt < INTEGRATION_WRITE_MAX_ATTEMPTS; attempt += 1) {
      let result: IntegrationAssetWriteResult | 'revision_conflict';
      try {
        result = await this.attemptIntegrationAssetWrite(input, {
          layout,
          fieldById,
          directionByFieldId,
          writableBySlug,
          normalizedForMatch,
        });
      } catch (error) {
        if (!(error instanceof AssetExternalIdentityConflictError)) throw error;
        const conflict = integrationIdentityConflictResult(input);
        // Terminal under a caller transaction (already aborted by the
        // unique violation — no further statements may run on it);
        // standalone attempts re-enter the loop against a fresh read.
        if (conflict !== 'revision_conflict') return conflict;
        continue;
      }
      if (result !== 'revision_conflict') return result;
    }
    return integrationAssetBlocked(
      input.companyId,
      'synchronization_error',
      'The asset was modified concurrently while reconstruction was writing it.',
      'target_revision_conflict',
      input.existingTargetId ?? '',
    );
  }

  /**
   * One guarded attempt of the integration asset write. The
   * `preserve_manual` checksum gate, the identity/restore diff, and the
   * per-field merge are computed from the `target` row (and its field
   * values) read here, and the UPDATE pins that observed snapshot
   * (`archivedAt`, `updatedAt`) in its WHERE clause.
   * `'revision_conflict'` reports a zero-row match — the asset changed
   * after the read (operator field edit, rename, archive, or restore) —
   * and `writeFromIntegration` retries from a fresh read. Identity
   * unique-violations (0062) throw `AssetExternalIdentityConflictError`
   * through the — now aborted — transaction; the attempt loop in
   * `writeFromIntegration` translates them per write mode.
   */
  private async attemptIntegrationAssetWrite(
    input: IntegrationAssetWriteInput,
    prepared: {
      layout: LayoutWithFields;
      fieldById: Map<string, AssetField>;
      directionByFieldId: Map<string, IntegrationAssetWriteInput['fieldValues'][number]>;
      writableBySlug: Record<string, unknown>;
      normalizedForMatch: Record<string, unknown>;
    },
  ): Promise<IntegrationAssetWriteResult | 'revision_conflict'> {
    const runTransaction = <T>(callback: (tx: Prisma.TransactionClient) => Promise<T>) =>
      input.tx ? callback(input.tx) : this.prisma.$transaction(callback);
    const readClient = input.tx ?? this.prisma;
    const { layout, fieldById, directionByFieldId, writableBySlug, normalizedForMatch } = prepared;
    const guardTx = input.identityGuard && !input.dryRun ? input.tx : undefined;
    const lockBusy = (targetId = '') =>
      // Rolls the page back: a binding must not be marked blocked for this,
      // because only an active one proves its object id to the others.
      integrationAssetBlocked(
        input.companyId,
        'synchronization_error',
        'Another integration is writing one of these assets right now. Nothing was written; the next sync reads this page again.',
        'identity_lock_busy',
        targetId,
      );
    if (guardTx) {
      // Before matching: whoever creates or joins an asset for this match
      // value holds its lock, so the match below sees what they committed.
      const keys = input.matchKeyFieldIds.flatMap((fieldId) => {
        const value = lockableMatchValue(normalizedForMatch[fieldById.get(fieldId)!.slug]);
        return value === null ? [] : [{ fieldId, value }];
      });
      for (const { fieldId, value } of keys) {
        const lock = await tryLockIdentityKey(guardTx, input.companyId, fieldId, value);
        if (lock === 'busy') return lockBusy(input.existingTargetId ?? '');
        if (lock === 'acquired') input.matchFirstIndexes?.clear();
      }
    }
    const resolution = await this.resolveIntegrationAssetTarget(
      input,
      layout,
      normalizedForMatch,
      readClient,
    );
    if (resolution.overflow) {
      return integrationAssetBlocked(
        input.companyId,
        'ambiguous',
        'Too many unlinked assets in the layout to match safely; link this record manually.',
        'match_first_index_overflow',
      );
    }
    if (resolution.ambiguous) {
      return integrationAssetBlocked(
        input.companyId,
        'ambiguous',
        'Multiple assets match the configured asset keys.',
        'ambiguous_match',
      );
    }
    const target = resolution.target;
    const claimed = resolution.claimed === true;
    const coBound = resolution.coBound === true;
    // Adoption: the asset is bound under a disabled sibling resource (checked
    // by the candidate query above), so the eligibility check below is skipped.
    const adopted = resolution.adopted === true;
    const sameIdentityCandidates = !target
      ? await this.sameIdentityAssets(input, layout, normalizedForMatch, readClient)
      : [];
    if (input.existingTargetId && !target) {
      return integrationAssetBlocked(
        input.companyId,
        'missing_dependency',
        'The bound asset no longer exists.',
        'target_not_found',
        input.existingTargetId,
      );
    }
    if (target?.companyId !== undefined && target.companyId !== input.companyId) {
      return { targetId: target.id, companyId: target.companyId, change: 'blocked' };
    }
    if (target && target.assetLayoutId !== input.assetLayoutId) {
      return integrationAssetBlocked(input.companyId, 'validation', 'The bound asset uses a different layout.', 'target_layout_mismatch', target.id);
    }
    if (target && guardTx) {
      // Everything below compares identities: only under the asset's identity
      // lock, and only from what is committed once it is held.
      if ((await tryLockIdentityAsset(guardTx, target.id)) === 'busy') return lockBusy(target.id);
      const fresh = await readClient.asset.findUnique({ where: { id: target.id }, select: { updatedAt: true } });
      if (fresh?.updatedAt.getTime() !== target.updatedAt.getTime()) return 'revision_conflict';
    }
    // Other integrations bound to the same asset (standard-field resources
    // only): the priority order decides who owns each field.
    const others = input.recordFieldDiffs === true && target
      ? await this.coBindings(input, target.id, readClient)
      : [];
    const identity = identityStanding(input, layout, normalizedForMatch, target, claimed, others);
    if (target && identity.conflict) {
      return integrationAssetBlocked(
        input.companyId,
        'ambiguous',
        'This record shares its key with an asset that belongs to a different directory account (the Entra object ids differ). Nothing was written; correct the id in the source, or link this record manually if it is the same person.',
        'identity_conflict',
        target.id,
      );
    }
    const guardFieldId = input.identityGuard?.fieldId;
    const fillsBlanksOnly = input.identityGuard?.unverifiedFillsBlanksOnly === true;

    const normalized = this.validateValues(
      layout,
      writableBySlug,
      'SUPER_ADMIN',
      target ? 'update' : 'write',
    );
    const fieldChecksums: Record<string, string> = {};
    const fieldDiffs: Record<string, IntegrationFieldDiff> = {};
    const valuesToWrite: Record<string, unknown> = {};
    const existingValues = target
      ? this.currentValuesAsMap(layout, target.fieldValues)
      : {};
    // An existing binding (not a first sync or a match-first adoption): a
    // field newly mapped onto it has no baseline of its own, but the value
    // it holds was put there by a person, not by this integration.
    const establishedBinding = input.recordFieldDiffs === true && !!input.existingTargetId;
    const ownDriver = input.priority?.driver ?? '';
    for (const [fieldId, entry] of directionByFieldId) {
      const field = fieldById.get(fieldId)!;
      const stored = existingValues[field.slug];
      const storedChecksum = assetFieldChecksum(stored);
      if (entry.syncDirection === 'manual_only') continue;
      const previousChecksum = input.previousFieldChecksums[fieldId];
      const sourceValue = normalized[field.slug];
      const sourceFingerprint = assetFieldChecksum(sourceValue);
      const storedEmpty = stored === null || stored === undefined;
      // The recorded baseline stays the last integration-authored
      // checksum. Recording the manual value's checksum instead would
      // adopt the operator edit as "last synced", so the next run to
      // reach this path would see no edit and overwrite it:
      // preserve_manual retains the operator value until the operator
      // reverts the field to the last synced value themselves.
      const keepBaseline = (): void => {
        if (previousChecksum !== undefined) fieldChecksums[fieldId] = previousChecksum;
      };
      const reportDifference = (): void => {
        if (!input.recordFieldDiffs) return;
        // The asset already holds the source value: nothing differs, and
        // the field follows the source again from here on.
        if (sourceFingerprint === storedChecksum) fieldChecksums[fieldId] = storedChecksum;
        else fieldDiffs[fieldId] = { sourceValue, sourceFingerprint, localFingerprint: storedChecksum };
      };
      if (fillsBlanksOnly && fieldId === guardFieldId && target) {
        // Not the source's to write: on an asset it joined, an unverified record
        // must not plant the id others would later be checked against, and an id
        // a person typed stays theirs, so it keeps proving the match.
        if (identity.restricted || claimedByPerson(stored, sourceValue, previousChecksum, storedChecksum, others.length)) continue;
      }
      if (identity.restricted) {
        const ownValue =
          providesValue(previousChecksum) &&
          previousChecksum === storedChecksum &&
          !others.some((other) => other.checksums[fieldId] === storedChecksum);
        const kept = input.keptLocal?.[fieldId] === sourceFingerprint;
        if (isEmptyFieldValue(stored) ? isEmptyFieldValue(sourceValue) : !ownValue || (kept && entry.syncDirection === 'preserve_manual')) {
          keepBaseline();
          // Equal values (or a key that differs only in case) are no
          // difference, and never become this source's own.
          const same = typeof stored === 'string' && typeof sourceValue === 'string'
            ? foldMatchValue(stored) === foldMatchValue(sourceValue)
            : sourceFingerprint === storedChecksum;
          if (!same) reportDifference();
          continue;
        }
        valuesToWrite[field.slug] = sourceValue;
        fieldChecksums[fieldId] = sourceFingerprint;
        continue;
      }
      if (others.length > 0) {
        const providers = others.filter((other) => providesValue(other.checksums[fieldId]));
        // An empty source value never clears what another integration put there.
        if (providers.length > 0 && isEmptyFieldValue(sourceValue)) {
          keepBaseline();
          continue;
        }
        // A higher-priority integration provides this field: this one only
        // fills it while empty, and otherwise records a difference.
        // `preferredFields` counts only between verified records.
        const outranks = (other: CoBinding): boolean => {
          const byField = identity.verifiedWith(other) ? fieldId : undefined;
          return priorityRank(input.priority, other.driver, byField) < priorityRank(input.priority, ownDriver, byField);
        };
        // The asset is this record's own, but it cannot prove it is the same
        // person as the integration that joined: what that one wrote stays.
        const othersUnproven =
          fillsBlanksOnly && !identity.verified && previousChecksum !== storedChecksum &&
          others.some((other) => other.checksums[fieldId] === storedChecksum);
        if (!storedEmpty && (othersUnproven || providers.some(outranks))) {
          keepBaseline();
          reportDifference();
          continue;
        }
        // Owner. A value another bound integration last wrote is
        // integration-authored and is replaced, even when this integration
        // has a baseline of its own (it was promoted in the priority order).
        // A value no integration wrote is a person's edit (preserve_manual),
        // and so is a value kept with "Keep ours" against this source value.
        const ownBaseline = providesValue(previousChecksum) ? previousChecksum : undefined;
        const writtenByOther = others.some((other) => other.checksums[fieldId] === storedChecksum);
        const personsEdit = ownBaseline !== storedChecksum && !writtenByOther;
        const keptLocal = input.keptLocal?.[fieldId] === sourceFingerprint;
        if (
          entry.syncDirection === 'preserve_manual' &&
          !storedEmpty &&
          (personsEdit || keptLocal)
        ) {
          keepBaseline();
          reportDifference();
          continue;
        }
        valuesToWrite[field.slug] = sourceValue;
        fieldChecksums[fieldId] = sourceFingerprint;
        continue;
      }
      if (
        entry.syncDirection === 'preserve_manual' &&
        stored !== null &&
        stored !== undefined &&
        (previousChecksum !== undefined ? previousChecksum !== storedChecksum : establishedBinding)
      ) {
        keepBaseline();
        reportDifference();
        continue;
      }
      const value = normalized[field.slug];
      valuesToWrite[field.slug] = value;
      fieldChecksums[fieldId] = assetFieldChecksum(value);
    }
    // A fact the source left out this run keeps its baseline, so a later
    // value is still compared with what the integration last wrote.
    for (const [fieldId, checksum] of Object.entries(input.previousFieldChecksums)) {
      if (!directionByFieldId.has(fieldId) && fieldById.has(fieldId) && fieldChecksums[fieldId] === undefined) {
        fieldChecksums[fieldId] = checksum;
      }
    }
    // A joined or shared asset: a record that does not prove its id must not
    // count as proof for the other integrations, now or later.
    if (guardFieldId && (identity.restricted || (others.length > 0 && !identityValue(input, layout, normalizedForMatch)))) {
      delete fieldChecksums[guardFieldId];
    }
    await this.assertUniqueValues(
      layout,
      input.companyId,
      valuesToWrite,
      target?.id ?? null,
      readClient,
    );

    const legacyExternalSource = legacyIntegrationExternalSource(input);
    // A co-bound asset keeps the identity of the integration that owns it.
    const sameIdentity =
      !target ||
      adopted ||
      (!coBound && target.externalSource === null) ||
      (target.externalId === input.externalId &&
        (target.externalSource === (input.externalSource ?? null) ||
          target.externalSource === legacyExternalSource));
    // An asset adopted from the operator (now, or by an earlier sync) keeps
    // the operator's name. An asset the integration created follows the
    // layout's primary field, as an interactive edit does (`update`); the
    // driver's label is used while the primary field is empty or hidden
    // from clients.
    const nameToWrite =
      target && (claimed || input.keepTargetName === true)
        ? target.name
        : this.integrationAssetName(layout, { ...existingValues, ...valuesToWrite }, input.name);
    const identityChanged =
      !!target &&
      sameIdentity &&
      (target.name !== nameToWrite ||
        target.externalId !== input.externalId ||
        target.externalSource !== (input.externalSource ?? null));
    const restored = target?.archivedAt != null;
    if (
      target &&
      sameIdentity &&
      (target.externalId !== input.externalId ||
        target.externalSource !== (input.externalSource ?? null))
    ) {
      await this.assertExternalIdFree(
        input.companyId,
        input.externalId,
        input.externalSource ?? null,
        target.id,
        readClient,
      );
    }
    // Classification must stay read-only until the optimistic guard has
    // matched. TAGS pre-resolution can create global Tag rows and audit
    // entries, so running the side-effecting canonicalizer before the guard
    // would commit orphan side effects when an attempt loses the race.
    const classificationValues =
      target || input.dryRun
        ? await this.canonicalizeFieldValuesForDryRun(
            layout,
            valuesToWrite,
            readClient,
          )
        : null;
    if (input.dryRun) {
      if (target && !claimed && !adopted && !(await this.hasEligibleAssetBinding(readClient, input, target.id))) {
        return integrationAssetBlocked(input.companyId, 'ambiguous', 'The existing asset is not owned by an eligible reconstruction binding.', 'manual_ownership', target.id);
      }
      const dryRunValues = classificationValues!;
      const fieldsChanged = Object.entries(dryRunValues).some(
        ([slug, value]) => assetFieldChecksum(existingValues[slug]) !== assetFieldChecksum(value),
      );
      this.updateIntegrationFieldChecksums(
        directionByFieldId,
        fieldById,
        valuesToWrite,
        dryRunValues,
        fieldChecksums,
      );
      return {
        targetId: target?.id ?? '',
        companyId: input.companyId,
        change: classifyIntegrationAssetChange({
          exists: !!target,
          restored,
          identityChanged,
          fieldsChanged,
        }),
        fieldChecksums,
        ...(input.recordFieldDiffs ? { fieldDiffs } : {}),
        ...(claimed ? { adopted: true } : {}),
        ...(adopted ? { reboundFromResource: true } : {}),
        ...(sameIdentityCandidates.length > 0 ? { sameIdentityCandidates } : {}),
      };
    }

    let change: IntegrationAssetWriteResult['change'];
    let targetId: string;
    if (!target) {
      await this.assertExternalIdFree(
        input.companyId,
        input.externalId,
        input.externalSource ?? null,
        null,
        readClient,
      );
      const created = await runTransaction(async (tx) => {
        const canonicalValues = await this.canonicalizeFieldValues(
          tx,
          layout,
          valuesToWrite,
          input.auditActorId,
          INTEGRATION_AUDIT_META,
        );
        let row: Asset;
        try {
          row = await tx.asset.create({
            data: {
              companyId: input.companyId,
              assetLayoutId: input.assetLayoutId,
              name: nameToWrite,
              externalId: input.externalId,
              externalSource: input.externalSource ?? null,
              createdBy: INTEGRATION_WRITE_ACTOR,
              updatedBy: INTEGRATION_WRITE_ACTOR,
            },
          });
        } catch (error) {
          // The only unique constraints on `assets` are the uuid primary
          // key and the 0062 partial identity indexes, so a P2002 from
          // this statement is a lost identity race — not a tag or field
          // conflict from elsewhere in the transaction. Rethrown through
          // the (possibly caller-provided) transaction to the attempt
          // loop, which must not issue further statements on it.
          if (isUniqueConstraintError(error)) {
            throw new AssetExternalIdentityConflictError();
          }
          throw error;
        }
        await this.persistFieldValues(
          tx,
          layout,
          row.id,
          input.companyId,
          canonicalValues,
          input.auditActorId,
          INTEGRATION_AUDIT_META,
          true,
        );
        await this.linkFileFieldUploadsToAsset(tx, input.companyId, row.id, layout, canonicalValues);
        await this.searchIndex.upsertAsset(tx, row.id, input.companyId);
        // Machine write: no human author (matches `createdBy` above).
        await recordAssetVersion(tx, {
          companyId: input.companyId,
          assetId: row.id,
          previous: null,
          changedBy: INTEGRATION_WRITE_ACTOR,
          changeReason: INTEGRATION_VERSION_REASON.created,
        });
        await this.audit.logWithClient(tx, {
          actorId: input.auditActorId,
          action: 'integration.asset.created',
          entityType: 'Asset',
          entityId: row.id,
          companyId: input.companyId,
          ip: INTEGRATION_AUDIT_META.ip,
          userAgent: INTEGRATION_AUDIT_META.userAgent,
          after: { integrationId: input.integrationId, change: 'created' },
        });
        return { row, canonicalValues };
      });
      targetId = created.row.id;
      this.updateIntegrationFieldChecksums(
        directionByFieldId,
        fieldById,
        valuesToWrite,
        created.canonicalValues,
        fieldChecksums,
      );
      change = 'created';
    } else {
      targetId = target.id;
      const outcome = await runTransaction(async (tx) => {
        if (!claimed && !adopted && !(await this.hasEligibleAssetBinding(tx, input, target.id))) {
          return { status: 'blocked' as const };
        }
        let canonicalValues = classificationValues!;
        const fieldsChanged = Object.entries(canonicalValues).some(
          ([slug, value]) => assetFieldChecksum(existingValues[slug]) !== assetFieldChecksum(value),
        );
        const plannedChange = classifyIntegrationAssetChange({
          exists: true,
          restored,
          identityChanged,
          fieldsChanged,
        });
        if (plannedChange !== 'unchanged') {
          let guarded: Prisma.BatchPayload;
          try {
            guarded = await tx.asset.updateMany({
              where: {
                id: target!.id,
                companyId: input.companyId,
                // Optimistic-concurrency guard riding the WHERE clause —
                // the `update()` idiom. Asset has no `revision` column, so
                // the guard pins `updatedAt` (Prisma bumps it on every
                // client write, and interactive edits always touch the
                // asset row even for field-only saves) plus `archivedAt`
                // for the restore classification. Zero rows means the
                // `preserve_manual` checksum gate and the identity/field
                // diff above were derived from a stale snapshot; the
                // caller re-reads instead of overwriting a newer operator
                // edit.
                archivedAt: target!.archivedAt,
                updatedAt: target!.updatedAt,
                // Match-first adoption is an atomic claim: it only lands while
                // the asset still has no external identity, so two mappings or
                // resources racing for the same manual asset cannot both adopt it.
                // A co-bind pins the owner's identity instead.
                ...(claimed && !coBound ? { externalSource: null, externalId: null } : {}),
                ...(coBound || adopted ? { externalSource: target!.externalSource, externalId: target!.externalId } : {}),
              },
              data: {
                ...(restored ? { archivedAt: null } : {}),
                ...(sameIdentity
                  ? {
                      name: nameToWrite,
                      externalId: input.externalId,
                      externalSource: input.externalSource ?? null,
                    }
                  : {}),
                updatedBy: INTEGRATION_WRITE_ACTOR,
              },
            });
          } catch (error) {
            // A `sameIdentity` write may adopt an (externalId,
            // externalSource) pair another asset claimed after
            // `assertExternalIdFree` ran — the 0062 partial indexes
            // reject the stale adoption. Rethrown to the attempt loop;
            // the transaction is aborted and must not be reused.
            if (sameIdentity && isUniqueConstraintError(error)) {
              throw new AssetExternalIdentityConflictError();
            }
            throw error;
          }
          if (guarded.count === 0) {
            if (claimed && !coBound) {
              const now = await tx.asset.findUnique({
                where: { id: target!.id },
                select: { externalSource: true, externalId: true },
              });
              // Another writer adopted it first: never overwrite its identity
              // or fields, and never fall through to creating a duplicate.
              if (now && (now.externalSource !== null || now.externalId !== null)) {
                return { status: 'claim_lost' as const };
              }
            }
            return { status: 'conflict' as const };
          }
          // Side-effecting field resolution is safe only after the guarded
          // row update succeeds. If this creates a global Tag, the tag, its
          // audit row, and the asset field write now share the successful
          // transaction outcome.
          canonicalValues = await this.canonicalizeFieldValues(
            tx,
            layout,
            valuesToWrite,
            input.auditActorId,
            INTEGRATION_AUDIT_META,
          );
          await this.persistFieldValues(
            tx,
            layout,
            target!.id,
            input.companyId,
            canonicalValues,
            input.auditActorId,
            INTEGRATION_AUDIT_META,
            true,
          );
          await this.linkFileFieldUploadsToAsset(tx, input.companyId, target!.id, layout, canonicalValues);
          await this.searchIndex.upsertAsset(tx, target!.id, input.companyId);
          // Machine write: no human author (matches `updatedBy` above).
          // Archive-only transitions (a restore with no content change)
          // do not create a version: the state did not change.
          await recordAssetVersion(tx, {
            companyId: input.companyId,
            assetId: target!.id,
            previous: {
              ...buildAssetSnapshot(target!, target!.fieldValues),
              updatedAt: target!.updatedAt,
            },
            changedBy: INTEGRATION_WRITE_ACTOR,
            changeReason: INTEGRATION_VERSION_REASON.updated,
          });
          await this.audit.logWithClient(tx, {
            actorId: input.auditActorId,
            action: 'integration.asset.updated',
            entityType: 'Asset',
            entityId: target!.id,
            companyId: input.companyId,
            ip: INTEGRATION_AUDIT_META.ip,
            userAgent: INTEGRATION_AUDIT_META.userAgent,
            after: {
              integrationId: input.integrationId,
              change: plannedChange,
              // The binding of a disabled sibling resource moves to this one (the runner).
              ...(adopted ? { reboundFromResource: true } : {}),
            },
          });
        }
        return { status: 'written' as const, change: plannedChange, canonicalValues };
      });
      if (outcome.status === 'blocked') {
        return integrationAssetBlocked(input.companyId, 'ambiguous', 'The existing asset is not owned by an eligible reconstruction binding.', 'manual_ownership', target.id);
      }
      if (outcome.status === 'conflict') {
        return 'revision_conflict';
      }
      if (outcome.status === 'claim_lost') {
        return integrationAssetBlocked(
          input.companyId,
          'ambiguous',
          'Another integration record adopted the matching asset at the same time; link this record manually.',
          'match_first_claim_lost',
          target.id,
        );
      }
      this.updateIntegrationFieldChecksums(
        directionByFieldId,
        fieldById,
        valuesToWrite,
        outcome.canonicalValues,
        fieldChecksums,
      );
      change = outcome.change;
    }

    return {
      targetId,
      companyId: input.companyId,
      change,
      fieldChecksums,
      ...(input.recordFieldDiffs ? { fieldDiffs } : {}),
      ...(claimed ? { adopted: true } : {}),
      ...(adopted ? { reboundFromResource: true } : {}),
      ...(sameIdentityCandidates.length > 0 ? { sameIdentityCandidates } : {}),
    };
  }

  private async hasEligibleAssetBinding(
    client: Parameters<typeof hasEligibleNativeBinding>[0],
    input: IntegrationAssetWriteInput,
    targetId: string,
  ): Promise<boolean> {
    const exact = await hasEligibleNativeBinding(client, {
      integrationCompanyMappingId: input.integrationCompanyMappingId,
      resourceId: input.resourceId,
      externalId: input.externalId,
      integrationId: input.integrationId,
      companyId: input.companyId,
      targetKind: 'asset',
      targetId,
    });
    if (exact || !input.ownershipBinding) return exact;
    return hasEligibleNativeBinding(client, {
      integrationCompanyMappingId: input.integrationCompanyMappingId,
      resourceId: input.ownershipBinding.resourceId,
      externalId: input.ownershipBinding.externalId,
      integrationId: input.integrationId,
      companyId: input.companyId,
      targetKind: 'asset',
      targetId,
    });
  }

  // --------------------------------------------------------------------
  // Archive / restore
  // --------------------------------------------------------------------

  async archive(
    actor: AuthedUser,
    companyId: string,
    id: string,
    meta: AuditMeta,
  ): Promise<SerializedAsset> {
    const existing = await this.prisma.asset.findFirst({ where: { id, companyId } });
    if (!existing) throw new NotFoundException();
    if (existing.archivedAt) throw new BadRequestException('Already archived');

    const archivedAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.asset.updateMany({
        where: { id, companyId },
        data: { archivedAt, updatedBy: actor.id },
      });
      // Phase 6: mirror `archived_at` into `search_index` so the default
      // query filter (`archived_at IS NULL`) hides the row immediately.
      await this.searchIndex.upsertAsset(tx, id, companyId);
    });

    // Phase 10: cascade archive to embedded credentials. Runs outside
    // the asset transaction so a partial password write doesn't roll
    // back the asset archive — the cascade is purely additive (sets
    // `archivedAt` on passwords that were active) and is safe to retry.
    const cascade = await this.passwords.cascadeArchiveFromAsset(
      companyId,
      id,
      archivedAt,
    );

    await this.audit.log({
      actorId: actor.id,
      action: 'asset.archive',
      entityType: 'Asset',
      entityId: id,
      companyId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: { archivedAt: null },
      after: { archivedAt, cascadedPasswords: cascade.archived },
    });
    return this.get(actor, companyId, id);
  }

  async restore(
    actor: AuthedUser,
    companyId: string,
    id: string,
    meta: AuditMeta,
  ): Promise<SerializedAsset> {
    const existing = await this.prisma.asset.findFirst({ where: { id, companyId } });
    if (!existing) throw new NotFoundException();
    if (!existing.archivedAt) throw new BadRequestException('Not archived');

    await this.prisma.$transaction(async (tx) => {
      await tx.asset.updateMany({
        where: { id, companyId },
        data: { archivedAt: null, updatedBy: actor.id },
      });
      await this.searchIndex.upsertAsset(tx, id, companyId);
    });

    // Phase 10: mirror the restore onto embedded credentials the asset
    // cascade previously archived. Only archived rows flip — any
    // password that was archived on its own remains archived.
    const cascade = await this.passwords.cascadeRestoreFromAsset(companyId, id);

    await this.audit.log({
      actorId: actor.id,
      action: 'asset.restore',
      entityType: 'Asset',
      entityId: id,
      companyId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: { archivedAt: existing.archivedAt },
      after: { archivedAt: null, cascadedPasswords: cascade.restored },
    });
    return this.get(actor, companyId, id);
  }

  /**
   * Hard-deletes an asset row. Required so operators can expunge
   * duplicates created by integration matching mistakes — archive
   * alone is insufficient because a sync run will keep refreshing the
   * archived shell as long as its IntegrationSyncRecord still resolves
   * to it on the next pass.
   *
   * Guarded:
   *   - The asset must already be archived. The two-step
   *     archive → purge gate forces the operator to look at the row
   *     once more (and lets the UI surface a Restore escape hatch up
   *     until the purge confirmation).
   *   - Caller must hold `asset.purge` (FULL access).
   *
   * Cascade:
   *   - `AssetFieldValue`, `IntegrationSyncRecord`, `StarredAsset`
   *     drop with the row (FK ON DELETE CASCADE).
   *   - `Password.assetId` is SET NULL (credentials survive the asset
   *     so the operator can re-link them).
   *   - `Relation` is polymorphic (no FK) → cleaned manually here.
   *   - `SearchIndex` is denormalised (no FK) → cleaned manually.
   *
   * After deletion the next integration sync that *would* have
   * landed on this row falls through to a fresh `create` (or matches
   * a different existing asset via the configured match keys).
   */
  async purge(
    actor: AuthedUser,
    companyId: string,
    id: string,
    meta: AuditMeta,
  ): Promise<{ id: string }> {
    const existing = await this.prisma.asset.findFirst({
      where: { id, companyId },
      select: { archivedAt: true },
    });
    if (!existing) throw new NotFoundException();
    // Archive-first is a server-side invariant for every purge path,
    // single and bulk alike (WS-015). Client confirmation dialogs are UX,
    // not a security control.
    if (!existing.archivedAt) {
      throw new BadRequestException(
        'Archive the asset before permanently deleting it.',
      );
    }

    const purge = () => this.prisma.$transaction(async (tx) => {
      const { events, archivedAt, assetLayoutId, externalId, externalSource, auditName } =
        await prepareAssetPurge(tx, companyId, id, actor.id, meta);
      await this.relations.cleanupForAsset({ tx, companyId, assetId: id });
      await this.searchIndex.removeAsset(tx, companyId, id);
      // `archivedAt: { not: null }` re-asserts the archive-first invariant
      // at the delete statement itself, closing the read→delete window in
      // which a concurrent restore could reactivate the asset.
      const result = await tx.asset.deleteMany({
        where: { id, companyId, archivedAt: { not: null } },
      });
      if (result.count === 0) {
        // Nothing matched the guarded predicate: either a concurrent
        // request already purged the row (gone → 404) or a concurrent
        // restore cleared `archivedAt` (still present → archive gate, so
        // bulk callers classify it `not_archived`). Distinguish the two
        // so API clients and bulk retry UX see the right failure.
        const still = await tx.asset.findFirst({
          where: { id, companyId },
          select: { id: true },
        });
        if (!still) throw new NotFoundException();
        throw new BadRequestException(
          'Archive the asset before permanently deleting it.',
        );
      }
      events.push({
        actorId: actor.id,
        action: AUDIT_ACTIONS.asset.purge,
        entityType: 'Asset',
        entityId: id,
        companyId,
        ip: meta.ip,
        userAgent: meta.userAgent,
        // `name` has passed secret detection (§2/§3), and is null when version
        // history shows it was scrubbed: the append-only audit log must not
        // keep a copy of a secret that was removed everywhere else.
        before: { name: auditName, assetLayoutId, archivedAt, externalId, externalSource },
        after: null,
      });
      const committed: PersistedAuditEntry[] = [];
      for (const event of events) committed.push(await this.audit.logWithClient(tx, event));
      return committed;
    });

    for (let attempt = 1; ; attempt++) {
      try {
        const events = await purge();
        for (const event of events) this.audit.dispatch(event);
        return { id };
      } catch (err) {
        if (!(err instanceof PurgeLocksChanged)) throw err;
        if (attempt >= 3) throw new ConflictException('Asset changed. Refresh and try again.');
      }
    }
  }

  // --------------------------------------------------------------------
  // Bulk archive / restore / purge
  // --------------------------------------------------------------------

  /**
   * Copy an asset into `targetCompanyId` (the same company, or another).
   *
   * The caller must already hold `asset.read` on the source company and
   * `asset.write` on the target (and `asset.archive` on the source when
   * `archiveOriginal`). The copy goes through `create()`, so the target gets
   * the same validation, per-company uniqueness, relations, search index and
   * audit as a hand-made asset.
   *
   * What is carried:
   *  - only field values the actor can see (`serialize` applies the role's
   *    field visibility), so a copy never discloses hidden fields;
   *  - FILE values as fresh copies of the blobs in the target company
   *    (an upload belongs to exactly one asset);
   *  - not ASSET_REFERENCE values when the company changes: they point at the
   *    source company's records;
   *  - not the external (integration) identity, which belongs to the source.
   */
  async clone(
    actor: AuthedUser,
    sourceCompanyId: string,
    id: string,
    targetCompanyId: string,
    opts: { archiveOriginal: boolean },
    meta: AuditMeta,
  ): Promise<SerializedAsset & { originalArchived: boolean; attachmentsIncomplete: boolean }> {
    const crossCompany = sourceCompanyId !== targetCompanyId;
    if (opts.archiveOriginal && !crossCompany) {
      throw new BadRequestException('Moving an asset requires a different target company.');
    }
    const asset = await this.prisma.asset.findFirst({
      where: { id, companyId: sourceCompanyId },
      include: {
        assetLayout: { include: { fields: { orderBy: { position: 'asc' } } } },
        fieldValues: true,
      },
    });
    if (!asset) throw new NotFoundException();
    if (asset.archivedAt) throw new BadRequestException('Restore the asset before copying it.');

    const layout = asset.assetLayout;
    const visible = this.serialize(asset, layout, asset.fieldValues, actor.role).fieldValues;
    const values: Record<string, unknown> = { ...visible };

    if (opts.archiveOriginal) await this.assertMovable(asset, layout, visible, sourceCompanyId);

    for (const field of layout.fields) {
      if (field.archivedAt !== null || field.fieldType !== 'ASSET_REFERENCE') continue;
      if (!(field.slug in values) || values[field.slug] == null) continue;
      if (crossCompany) {
        // Links point at the source company's records and cannot travel.
        if (field.isRequired) {
          throw new BadRequestException(
            `"${field.name}" is a required link to another asset, so this asset cannot be copied to another company.`,
          );
        }
        delete values[field.slug];
      } else {
        // Same company: keep only links whose target still exists (a purged
        // target leaves its id behind in field values, which reads hide but
        // create() would reject).
        const raw = values[field.slug];
        const ids = (Array.isArray(raw) ? raw : [raw]).filter((v): v is string => typeof v === 'string');
        const alive = new Set(
          (
            await this.prisma.asset.findMany({
              where: { id: { in: ids }, companyId: sourceCompanyId },
              select: { id: true },
            })
          ).map((r) => r.id),
        );
        const kept = ids.filter((x) => alive.has(x));
        values[field.slug] = Array.isArray(raw) ? kept : (kept[0] ?? null);
      }
    }

    // TAGS: carry what the read side shows. Values from before the global-Tag
    // migration can still hold raw names ("server") instead of tag ids; reads
    // drop those (and ids of deleted tags), but create() would reject them.
    for (const field of layout.fields) {
      if (field.archivedAt !== null || field.fieldType !== 'TAGS') continue;
      const raw = values[field.slug];
      if (!Array.isArray(raw)) continue;
      const ids = raw.filter((v): v is string => typeof v === 'string');
      const known = await this.tags.getMany(ids);
      values[field.slug] = ids.filter((x) => known.has(x));
    }

    const copiedUploads: string[] = [];
    // Every FILE field's uploads, including fields hidden from this actor:
    // the attachments-panel copy below must never pick those up (that would
    // hand a client user files from fields they cannot see).
    const fieldUploadIds = new Set<string>();
    const fileFieldIds = new Set(
      layout.fields.filter((f) => f.fieldType === 'FILE').map((f) => f.id),
    );
    for (const v of asset.fieldValues) {
      if (!fileFieldIds.has(v.assetFieldId) || !Array.isArray(v.value)) continue;
      for (const e of v.value as unknown[]) {
        const uploadId = (e as { uploadId?: unknown } | null)?.uploadId;
        if (typeof uploadId === 'string') fieldUploadIds.add(uploadId.toLowerCase());
      }
    }
    // A file whose row is live but whose bytes are gone cannot be copied:
    // the copy is incomplete, and a move must keep the original.
    let attachmentsIncomplete = false;
    let created: SerializedAsset;
    try {
      for (const field of layout.fields) {
        if (field.archivedAt !== null || field.fieldType !== 'FILE') continue;
        if (!Array.isArray(values[field.slug])) continue;
        const entries: FileFieldEntry[] = [];
        for (const entry of values[field.slug] as FileFieldEntry[]) {
          if (!entry?.uploadId) continue;
          const uploadId = await this.copyUploadOrSkip(actor, sourceCompanyId, id, entry.uploadId, targetCompanyId, meta);
          if (uploadId === 'missing') {
            attachmentsIncomplete = true;
            this.logger.warn(`Copy of ${id}: file ${entry.uploadId} in "${field.slug}" has no stored content; not copied.`);
            continue;
          }
          if (uploadId === 'gone') continue; // deleted, or not this asset's file: dropped
          copiedUploads.push(uploadId);
          entries.push({ ...entry, uploadId });
        }
        values[field.slug] = entries;
      }
      // ponytail: create() commits before its own audit row and final read;
      // if one of those throws, the copy exists but is reported as failed.
      // Rare (audit/DB blip); a create-with-idempotency-key would close it.
      created = await this.create(
        actor,
        targetCompanyId,
        { assetLayoutId: layout.id, name: asset.name, fieldValues: values },
        meta,
      );
    } catch (err) {
      // The copy failed (e.g. a unique field clashes in the target): retire
      // the duplicated files so the reaper removes them.
      if (copiedUploads.length > 0) {
        await this.prisma.upload
          .updateMany({
            where: { id: { in: copiedUploads }, companyId: targetCompanyId, attachedToId: null },
            data: { deletedAt: new Date() },
          })
          .catch((cleanupErr: unknown) =>
            this.logger.error(
              `Could not retire ${copiedUploads.length} copied upload(s) after a failed clone of ${id}: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`,
            ),
          );
      }
      throw err;
    }

    // Files on the asset's attachments panel (not in a FILE field) come too.
    // The copy already exists, so a failure here never fails it; but it does
    // stop a move from archiving the original, which still holds the file.
    try {
      const panel = await this.prisma.upload.findMany({
        where: {
          companyId: sourceCompanyId,
          attachedToType: 'asset',
          attachedToId: id,
          deletedAt: null,
          id: { notIn: Array.from(fieldUploadIds) },
        },
        select: { id: true },
      });
      // Another asset's hidden field can name a file of this one.
      const hidden = await this.uploads.heldOnlyByHiddenFields(
        sourceCompanyId,
        panel.map((u) => u.id),
      );
      for (const u of panel) {
        if (hidden.has(u.id)) {
          attachmentsIncomplete = true;
          continue;
        }
        let newId: string | null = null;
        try {
          const copied = await this.copyUploadOrSkip(actor, sourceCompanyId, id, u.id, targetCompanyId, meta);
          if (copied === 'gone') continue; // deleted since the listing: nothing to copy
          if (copied === 'missing') {
            // The row exists but its content is gone: the copy is not whole.
            attachmentsIncomplete = true;
            continue;
          }
          newId = copied;
          // Tenant-scoped write: companyId must be in the filter.
          const { count } = await this.prisma.upload.updateMany({
            where: { id: newId, companyId: targetCompanyId, attachedToId: null },
            data: { attachedToId: created.id },
          });
          if (count !== 1) throw new Error(`copied upload ${newId} could not be attached`);
          copiedUploads.push(newId);
        } catch (err) {
          attachmentsIncomplete = true;
          if (newId) {
            // Copied but not attached: retire it so the reaper removes it.
            await this.prisma.upload
              .updateMany({
                where: { id: newId, companyId: targetCompanyId, attachedToId: null },
                data: { deletedAt: new Date() },
              })
              .catch((e: unknown) =>
                this.logger.error(`Could not retire unattached copy ${newId}: ${e instanceof Error ? e.message : String(e)}`),
              );
          }
          this.logger.warn(
            `Copy ${created.id} of ${id}: attachment ${u.id} not copied: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } catch (err) {
      attachmentsIncomplete = true;
      this.logger.warn(
        `Copy ${created.id} of ${id}: some attachments were not copied: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // The copy is committed from here on. Neither a failed archive nor a
    // failed provenance row may report the whole operation as failed: the
    // caller would retry and create a second copy.
    let originalArchived = false;
    if (opts.archiveOriginal && attachmentsIncomplete) {
      this.logger.warn(`Not archiving ${id}: some files did not copy to ${created.id}.`);
    } else if (opts.archiveOriginal) {
      try {
        await this.archive(actor, sourceCompanyId, id, meta);
        originalArchived = true;
      } catch (err) {
        this.logger.warn(
          `Asset ${id} copied to ${created.id} but the original could not be archived: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    await this.audit
      .log({
        actorId: actor.id,
        action: AUDIT_ACTIONS.asset.clone,
        entityType: 'Asset',
        entityId: created.id,
        companyId: targetCompanyId,
        ip: meta.ip,
        userAgent: meta.userAgent,
        before: null,
        after: {
          sourceAssetId: id,
          sourceCompanyId,
          moveRequested: opts.archiveOriginal,
          archivedOriginal: originalArchived,
          filesCopied: copiedUploads.length,
        },
      })
      .catch((err: unknown) => {
        // The copy's own `asset.create` row (with full values) is already
        // written; this row adds provenance. Logged loudly, not rethrown.
        this.logger.error(
          `asset.clone audit row failed for copy ${created.id} of ${id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    return { ...created, originalArchived, attachmentsIncomplete };
  }

  /**
   * A move archives the original, so refuse the cases where that would lose
   * or undo something rather than report a clean "moved".
   */
  private async assertMovable(
    asset: { id: string; fieldValues: AssetFieldValue[] },
    layout: LayoutWithFields,
    visible: Record<string, unknown>,
    companyId: string,
  ): Promise<void> {
    const hidden = asset.fieldValues.some((v) => {
      const f = layout.fields.find((x) => x.id === v.assetFieldId);
      return f && f.archivedAt === null && !(f.slug in visible) && v.value !== null;
    });
    if (hidden) {
      throw new ForbiddenException(
        'Some fields on this asset are hidden from you, so it can only be copied, not moved.',
      );
    }
    const [synced, passwords] = await Promise.all([
      // companyId is required by the tenant-scope guard (and is the asset's).
      this.prisma.integrationSyncRecord.count({ where: { companyId, assetId: asset.id } }),
      this.prisma.password.count({ where: { companyId, assetId: asset.id, archivedAt: null } }),
    ]);
    if (synced > 0) {
      throw new BadRequestException(
        'This asset is kept in sync by an integration, which would restore the original after a move. Copy it instead.',
      );
    }
    if (passwords > 0) {
      throw new BadRequestException(
        `This asset has ${passwords} linked password${passwords === 1 ? '' : 's'}, which are not copied and would be archived with the original. Copy it instead, or move the passwords first.`,
      );
    }
  }

  /**
   * Copy one of the source asset's files. Returns the new upload id;
   * `'gone'` when the file is deleted or not the asset's (nothing to copy);
   * `'missing'` when the file is live but its stored content is not (the
   * copy is incomplete).
   */
  private async copyUploadOrSkip(
    actor: AuthedUser,
    sourceCompanyId: string,
    sourceAssetId: string,
    uploadId: string,
    targetCompanyId: string,
    meta: AuditMeta,
  ): Promise<string | 'gone' | 'missing'> {
    try {
      return await this.uploads.copyToCompany(actor, sourceCompanyId, sourceAssetId, uploadId, targetCompanyId, meta);
    } catch (err) {
      if (err instanceof UploadContentMissingException) return 'missing';
      if (err instanceof NotFoundException) return 'gone';
      throw err;
    }
  }

  /**
   * Bulk {@link clone}; per-item failures are reported, not thrown. A copy
   * whose original could not be archived counts as copied (it exists) and is
   * also listed in `failed` with code `original_not_archived` (or
   * `attachments_incomplete` for a plain copy), so the UI can say so without
   * offering a retry that would copy it again.
   */
  async cloneMany(
    actor: AuthedUser,
    sourceCompanyId: string,
    ids: string[],
    targetCompanyId: string,
    opts: { archiveOriginal: boolean },
    meta: AuditMeta,
  ): Promise<BulkAssetResult> {
    const kept: BulkAssetResult['failed'] = [];
    const result = await this.runBulk(ids, async (id) => {
      const copy = await this.clone(actor, sourceCompanyId, id, targetCompanyId, opts, meta);
      if (!opts.archiveOriginal && copy.attachmentsIncomplete) {
        kept.push({
          id,
          code: 'attachments_incomplete',
          reason: 'Copied, but some files did not copy.',
        });
      } else if (opts.archiveOriginal && !copy.originalArchived) {
        kept.push(
          copy.attachmentsIncomplete
            ? {
                id,
                code: 'original_not_archived',
                reason:
                  'Copied, but some files did not copy, so the original was kept. Copy those files over before archiving it.',
              }
            : {
                id,
                code: 'original_not_archived',
                reason: 'Copied, but the original could not be archived. Archive it by hand.',
              },
        );
      }
    });
    return { ok: result.ok, failed: [...result.failed, ...kept] };
  }

  /**
   * Bulk-archive assets. Iterates the input ids and reuses the per-item
   * `archive` path so that side-effects (search index, password cascade,
   * audit log) stay identical to single-item operations. Each id succeeds
   * or fails independently — no transaction across the batch — and the
   * caller receives a structured `{ ok, failed }` report so the UI can
   * surface partial successes.
   *
   * Already-archived ids are reported as `code: "already_archived"`
   * failures rather than throwing; the bulk caller usually has a mixed
   * selection and treating "no-op" as a soft failure is the most useful
   * UX (lets us count "8 archived, 2 already archived").
   */
  async archiveMany(
    actor: AuthedUser,
    companyId: string,
    ids: string[],
    meta: AuditMeta,
  ): Promise<BulkAssetResult> {
    return this.runBulk(ids, (id) => this.archive(actor, companyId, id, meta));
  }

  async restoreMany(
    actor: AuthedUser,
    companyId: string,
    ids: string[],
    meta: AuditMeta,
  ): Promise<BulkAssetResult> {
    return this.runBulk(ids, (id) => this.restore(actor, companyId, id, meta));
  }

  /**
   * Bulk-purge. Enforces the same per-item "archive first" safety as the
   * single-item path (WS-015) — permanent deletion must never rely on a
   * client-side confirmation dialog. Ids that are still active are
   * reported as `code: "not_archived"` soft failures rather than
   * throwing, so the caller sees "8 deleted, 2 not archived" and can
   * archive the rest before retrying.
   */
  async purgeMany(
    actor: AuthedUser,
    companyId: string,
    ids: string[],
    meta: AuditMeta,
  ): Promise<BulkAssetResult> {
    return this.runBulk(ids, (id) => this.purge(actor, companyId, id, meta));
  }

  /**
   * Internal helper: dedupe ids, run `op(id)` per item, and bucket the
   * results into `{ ok, failed }`. Errors are converted to a stable
   * `{ code, reason }` shape so the client can branch on the outcome
   * (e.g. show "X were already archived" vs a generic failure).
   */
  private async runBulk(
    ids: string[],
    op: (id: string) => Promise<unknown>,
  ): Promise<BulkAssetResult> {
    const ok: string[] = [];
    const failed: BulkAssetResult['failed'] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      try {
        await op(id);
        ok.push(id);
      } catch (err) {
        const known = classifyBulkError(err);
        if (known) {
          failed.push({ id, ...known });
          continue;
        }
        // An unexpected error (storage, database) can carry server paths or
        // hostnames: the client gets a generic reason and a reference, and
        // the details go to the server log under that reference.
        // The request id can come from a client header: reuse only a sane one.
        const ctxRef = getTenantContext()?.requestId;
        const ref = ctxRef && /^[\w-]{8,64}$/.test(ctxRef) ? ctxRef : randomUUID();
        this.logger.error(`Bulk asset action failed for ${id} (ref ${ref}): ${describeError(err)}`);
        failed.push({ id, code: 'error', reason: `Something went wrong. Reference: ${ref}` });
      }
    }
    return { ok, failed };
  }

  // --------------------------------------------------------------------
  // Validation + persistence
  // --------------------------------------------------------------------

  private async resolveIntegrationAssetTarget(
    input: IntegrationAssetWriteInput,
    layout: LayoutWithFields,
    values: Record<string, unknown>,
    client: Pick<Prisma.TransactionClient, 'asset' | 'integrationSyncRecord'> | PrismaService = this.prisma,
  ): Promise<{
    target: (Asset & { fieldValues: AssetFieldValue[] }) | null;
    ambiguous: boolean;
    /** Adoption of the asset a disabled sibling resource bound (`adoptFromResourceIds`). */
    adopted?: boolean;
    /** Match-first adoption of an unbound, identity-free asset. */
    claimed?: boolean;
    /** Match-first co-binding of an asset another integration owns (with `claimed`). */
    coBound?: boolean;
    /** The match-first index source exceeded its cap: nothing adopted. */
    overflow?: boolean;
  }> {
    const byId = async (id: string) =>
      client.asset.findUnique({ where: { id }, include: { fieldValues: true } });

    if (input.existingTargetId) {
      return { target: await byId(input.existingTargetId), ambiguous: false };
    }

    const bound = await client.integrationSyncRecord.findUnique({
      where: {
        integrationCompanyMappingId_resourceId_externalId: {
          integrationCompanyMappingId: input.integrationCompanyMappingId,
          resourceId: input.resourceId,
          externalId: input.externalId,
        },
      },
      select: { assetId: true },
    });
    if (bound?.assetId) {
      return { target: await byId(bound.assetId), ambiguous: false };
    }

    if (input.externalSource) {
      const identity = await client.asset.findFirst({
        where: {
          companyId: input.companyId,
          externalSource: input.externalSource,
          externalId: input.externalId,
          archivedAt: null,
        },
        include: { fieldValues: true },
      });
      if (identity) return { target: identity, ambiguous: false };
    }

    const adoption = await this.resolveLegacyAdoption(input, layout, values, client);
    if (adoption) return adoption;
    if (input.matchKeyFieldIds.length === 0) return { target: null, ambiguous: false };
    const clauses: Prisma.AssetWhereInput[] = [];
    for (const fieldId of input.matchKeyFieldIds) {
      const field = layout.fields.find((candidate) => candidate.id === fieldId);
      const value = field ? values[field.slug] : undefined;
      if (!field || value === null || value === undefined || value === '') {
        return { target: null, ambiguous: false };
      }
      clauses.push({
        fieldValues: {
          some: {
            companyId: input.companyId,
            assetFieldId: fieldId,
            OR: expandMatchValueVariants(field.fieldType, value).map((variant) => ({
              value: { equals: variant as Prisma.InputJsonValue },
            })),
          },
        },
      });
    }
    const candidates = await client.asset.findMany({
      where: {
        companyId: input.companyId,
        assetLayoutId: input.assetLayoutId,
        archivedAt: null,
        AND: clauses,
        integrationSyncRecords: {
          none: {
            integrationCompanyMappingId: input.integrationCompanyMappingId,
            resourceId: input.resourceId,
          },
        },
      },
      include: { fieldValues: true },
      take: 2,
    });
    const compatible = candidates.filter(
      (candidate) =>
        candidate.externalSource !== null &&
        candidate.externalSource === (input.externalSource ?? null) &&
        candidate.externalId === input.externalId,
    );
    if (candidates.length > 1) return { target: null, ambiguous: true };
    if (compatible.length === 1) return { target: compatible[0]!, ambiguous: false };
    if (input.claimUnboundMatch !== true) return { target: null, ambiguous: false };
    // Match-first: a single candidate nobody owns (no external identity,
    // no binding from this mapping/resource per the query above) is
    // adopted. Co-binding: the single match belongs to another integration
    // that fills standard fields (the same person or device seen twice);
    // its binding stays and this integration's record joins it. Assets
    // carrying any other source's identity are never taken.
    const only = candidates[0];
    if (only) {
      const kind = only.externalSource === null && only.externalId === null
        ? 'manual'
        : (await this.isCoBindable(input, only, client)) ? 'cobind' : null;
      if (kind === null) return { target: null, ambiguous: false };
      // Text-like keys: the variant OR above only tries as-is / lower /
      // upper, so `sn-001` finds `SN-001` but never `Sn-001`. Adopt only
      // when the complete case-insensitive set holds this asset alone.
      const folded = await this.caseInsensitiveMatches(input, layout, values, client);
      if (folded === 'overflow') return { target: null, ambiguous: false, overflow: true };
      if (folded && [...folded.manual, ...folded.shared].some((id) => id !== only.id)) {
        return { target: null, ambiguous: true };
      }
      return { target: only, ambiguous: false, claimed: true, ...(kind === 'cobind' ? { coBound: true } : {}) };
    }
    const folded = await this.caseInsensitiveMatches(input, layout, values, client);
    if (folded === 'overflow') return { target: null, ambiguous: false, overflow: true };
    return folded ? this.adoptCaseInsensitiveMatch(input, folded, client) : { target: null, ambiguous: false };
  }

  /**
   * Adoption from disabled sibling resources (`adoptsFromResourceKeys`): the
   * asset a record of a disabled resource of this integration bound, in the
   * same mapping, layout and company, whose MAC address in the single match
   * key equals this record's (normalised on both sides). Returns null when
   * this does not apply, so the normal resolution runs. Two or more matches
   * are ambiguous: skipped and reported, never guessed. Never taken: an
   * archived asset, an asset another integration owns, an asset already
   * bound under this resource.
   */
  private async resolveLegacyAdoption(
    input: IntegrationAssetWriteInput,
    layout: LayoutWithFields,
    values: Record<string, unknown>,
    client: Pick<Prisma.TransactionClient, 'asset'> | PrismaService,
  ): Promise<{ target: (Asset & { fieldValues: AssetFieldValue[] }) | null; ambiguous: boolean; adopted?: boolean; overflow?: boolean } | null> {
    const adoptFrom = input.adoptFromResourceIds ?? [];
    if (adoptFrom.length === 0 || !input.externalSource || input.matchKeyFieldIds.length !== 1) return null;
    const fieldId = input.matchKeyFieldIds[0];
    if (fieldId === undefined) return null;
    const field = layout.fields.find((candidate) => candidate.id === fieldId);
    if (!field) return null;
    const value = values[field.slug];
    if (normalizeMacAddress(value) === null) return null;
    // Candidates are the assets bound under the disabled sibling(s) of this
    // mapping: a bounded set, compared on the normalised MAC in memory. The
    // stored text may differ in case, separators or padding, which a value
    // filter in SQL cannot match.
    const rows = await client.asset.findMany({
      where: {
        companyId: input.companyId,
        assetLayoutId: input.assetLayoutId,
        archivedAt: null,
        externalSource: input.externalSource,
        AND: [
          { integrationSyncRecords: { some: { integrationCompanyMappingId: input.integrationCompanyMappingId, resourceId: { in: [...adoptFrom] } } } },
          { integrationSyncRecords: { none: { resourceId: input.resourceId } } },
        ],
      },
      include: { fieldValues: { where: { assetFieldId: fieldId } } },
      take: LEGACY_ADOPTION_CANDIDATE_LIMIT + 1,
    });
    if (rows.length > LEGACY_ADOPTION_CANDIDATE_LIMIT) return { target: null, ambiguous: false, overflow: true };
    const matchIds = pickMacAdoptionMatches(
      rows.map((row) => ({ id: row.id, value: row.fieldValues[0]?.value ?? null })),
      value,
    );
    if (matchIds.length > 1) return { target: null, ambiguous: true };
    const only = rows.find((row) => row.id === matchIds[0]);
    return only ? { target: only, ambiguous: false, adopted: true } : null;
  }

  /**
   * Match-first for text-like keys stored in mixed case (an operator typed
   * `Alice@Example.COM` into a TEXT field). Prisma has no case-insensitive
   * filter on Json columns, so the unbound, identity-free assets of the
   * layout (and, with `coBindSources`, the co-bindable ones) are indexed in
   * memory by lowercased key, once per sync run (see `matchFirstIndexes`),
   * and every record of the run looks up there. Null when a key is not
   * text-like (strict keys are compared exactly by the variant query);
   * `'overflow'` when an index source exceeded its cap, which can prove
   * neither uniqueness nor absence.
   */
  private async caseInsensitiveMatches(
    input: IntegrationAssetWriteInput,
    layout: LayoutWithFields,
    values: Record<string, unknown>,
    client: Pick<Prisma.TransactionClient, 'asset'> | PrismaService,
  ): Promise<{ manual: string[]; shared: string[] } | 'overflow' | null> {
    const wanted: string[] = [];
    for (const fieldId of input.matchKeyFieldIds) {
      const field = layout.fields.find((candidate) => candidate.id === fieldId);
      if (!field || !['TEXT', 'EMAIL', 'URL'].includes(field.fieldType)) return null;
      const value = values[field.slug];
      if (typeof value !== 'string') return null;
      wanted.push(foldMatchValue(value));
    }
    const lookup = async (mode: 'manual' | 'cobind'): Promise<string[] | 'overflow'> => {
      const cache = input.matchFirstIndexes ?? new Map();
      const cacheKey = [mode, input.companyId, input.assetLayoutId, input.integrationCompanyMappingId, input.resourceId, ...input.matchKeyFieldIds].join('|');
      let index = cache.get(cacheKey);
      if (index === undefined) {
        index = await this.buildMatchFirstIndex(input, client, mode);
        cache.set(cacheKey, index);
      }
      return index === 'overflow' ? 'overflow' : index.get(JSON.stringify(wanted)) ?? [];
    };
    const manual = await lookup('manual');
    if (manual === 'overflow') return 'overflow';
    if ((input.coBindSources?.length ?? 0) === 0) return { manual, shared: [] };
    const shared = await lookup('cobind');
    return shared === 'overflow' ? 'overflow' : { manual, shared };
  }

  /**
   * Adopt the one asset of a case-insensitive match set. Manual and
   * co-bindable assets count together: two of any kind are ambiguous.
   */
  private async adoptCaseInsensitiveMatch(
    input: IntegrationAssetWriteInput,
    folded: { manual: string[]; shared: string[] },
    client: Pick<Prisma.TransactionClient, 'asset' | 'integrationSyncRecord'> | PrismaService,
  ): Promise<{ target: (Asset & { fieldValues: AssetFieldValue[] }) | null; ambiguous: boolean; claimed?: boolean; coBound?: boolean }> {
    const ids = new Set([...folded.manual, ...folded.shared]);
    if (ids.size > 1) return { target: null, ambiguous: true };
    const [id] = ids;
    if (id === undefined) return { target: null, ambiguous: false };
    // Re-read with every field value, and re-check ownership: an earlier
    // record of this run may already have adopted or co-bound the asset.
    const target = await client.asset.findUnique({ where: { id }, include: { fieldValues: true } });
    if (!target) return { target: null, ambiguous: false };
    if (folded.manual.includes(id)) {
      return target.archivedAt === null && target.externalSource === null && target.externalId === null
        ? { target, ambiguous: false, claimed: true }
        : { target: null, ambiguous: false };
    }
    return (await this.isCoBindable(input, target, client))
      ? { target, ambiguous: false, claimed: true, coBound: true }
      : { target: null, ambiguous: false };
  }

  /**
   * Co-binding guard: a live asset in this company and layout, owned by an
   * integration that fills standard fields (its external source is one of
   * `coBindSources`), with no binding of this integration (an asset this
   * integration already holds under another external id is never shared).
   */
  private async isCoBindable(
    input: IntegrationAssetWriteInput,
    target: Asset,
    client: Pick<Prisma.TransactionClient, 'integrationSyncRecord'> | PrismaService,
  ): Promise<boolean> {
    if (
      target.archivedAt !== null ||
      target.companyId !== input.companyId ||
      target.assetLayoutId !== input.assetLayoutId ||
      target.externalSource === null ||
      !(input.coBindSources ?? []).includes(target.externalSource)
    ) return false;
    // Two mappings of one integration can sync the same company at once:
    // serialize the check with the binding write (same page transaction)
    // per integration and asset, so only one record co-binds it. Without
    // that transaction the check cannot be serialized: refuse to co-bind.
    if (!input.tx) return false;
    await input.tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`cobind:${input.integrationId}:${target.id}`}, 0))`;
    const own = await client.integrationSyncRecord.findFirst({
      where: { companyId: input.companyId, assetId: target.id, companyMapping: { integrationId: input.integrationId } },
      select: { id: true },
    });
    return own === null;
  }

  /**
   * "Probably the same" candidates for a record about to create an asset:
   * live assets of this company and layout whose identity fact equals the
   * record's. Company-scoped like every match. Read-only; at most five.
   */
  private async sameIdentityAssets(
    input: IntegrationAssetWriteInput,
    layout: LayoutWithFields,
    values: Record<string, unknown>,
    client: Pick<Prisma.TransactionClient, 'asset'> | PrismaService,
  ): Promise<string[]> {
    const incoming = identityValue(input, layout, values);
    if (!incoming) return [];
    const rows = await client.asset.findMany({
      where: {
        companyId: input.companyId,
        assetLayoutId: input.assetLayoutId,
        archivedAt: null,
        fieldValues: {
          some: {
            companyId: input.companyId,
            assetFieldId: incoming.field.id,
            OR: expandMatchValueVariants(incoming.field.fieldType, incoming.value).map((variant) => ({
              value: { equals: variant as Prisma.InputJsonValue },
            })),
          },
        },
      },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: 5,
    });
    return rows.map((r) => r.id);
  }

  /** Bindings of OTHER integrations on the asset (live ones only), with their driver. */
  private async coBindings(
    input: IntegrationAssetWriteInput,
    targetId: string,
    client: Pick<Prisma.TransactionClient, 'integrationSyncRecord'> | PrismaService,
  ): Promise<CoBinding[]> {
    const rows = await client.integrationSyncRecord.findMany({
      where: {
        companyId: input.companyId,
        assetId: targetId,
        targetKind: 'asset',
        state: { in: ['active', 'blocked'] },
        companyMapping: { integrationId: { not: input.integrationId } },
      },
      select: {
        state: true,
        lastSyncedFieldChecksums: true,
        companyMapping: { select: { integration: { select: { driver: true } } } },
      },
      // No cap: a cap could drop the highest-priority provider. The set is
      // bounded by the integrations bound to this one asset.
    });
    return rows.map((row) => ({
      driver: row.companyMapping.integration.driver,
      checksums: (row.lastSyncedFieldChecksums ?? {}) as Record<string, string>,
      active: row.state === 'active',
    }));
  }

  private async buildMatchFirstIndex(
    input: IntegrationAssetWriteInput,
    client: Pick<Prisma.TransactionClient, 'asset'> | PrismaService,
    mode: 'manual' | 'cobind' = 'manual',
  ): Promise<Map<string, string[]> | 'overflow'> {
    const unbound = await client.asset.findMany({
      where: {
        companyId: input.companyId,
        assetLayoutId: input.assetLayoutId,
        archivedAt: null,
        ...(mode === 'manual'
          ? {
              externalSource: null,
              externalId: null,
              integrationSyncRecords: {
                none: {
                  integrationCompanyMappingId: input.integrationCompanyMappingId,
                  resourceId: input.resourceId,
                },
              },
            }
          : {
              externalSource: { in: [...(input.coBindSources ?? [])] },
              integrationSyncRecords: { none: { companyMapping: { integrationId: input.integrationId } } },
            }),
      },
      select: {
        id: true,
        fieldValues: { where: { assetFieldId: { in: input.matchKeyFieldIds } }, select: { assetFieldId: true, value: true } },
      },
      take: MATCH_FIRST_INDEX_CAP + 1,
    });
    if (unbound.length > MATCH_FIRST_INDEX_CAP) return 'overflow';
    const index = new Map<string, string[]>();
    for (const asset of unbound) {
      const key: string[] = [];
      for (const fieldId of input.matchKeyFieldIds) {
        const stored = asset.fieldValues.find((row) => row.assetFieldId === fieldId)?.value;
        if (typeof stored !== 'string') break;
        key.push(foldMatchValue(stored));
      }
      if (key.length !== input.matchKeyFieldIds.length) continue;
      const k = JSON.stringify(key);
      index.set(k, [...(index.get(k) ?? []), asset.id]);
    }
    return index;
  }

  private async loadLayout(
    layoutId: string,
    client: Pick<Prisma.TransactionClient, 'assetLayout'> | PrismaService = this.prisma,
  ): Promise<LayoutWithFields> {
    const layout = await client.assetLayout.findUnique({
      where: { id: layoutId },
      include: { fields: { orderBy: { position: 'asc' } } },
    });
    if (!layout) throw new NotFoundException(`Layout ${layoutId} not found`);
    return layout;
  }

  private validateValues(
    layout: LayoutWithFields,
    incoming: Record<string, unknown>,
    role: UserRole,
    mode: 'write' | 'update',
  ): Record<string, unknown> {
    // CLIENT_* must not write to invisible fields — reject as unknown slug.
    if (role === 'CLIENT_USER') {
      for (const slug of Object.keys(incoming)) {
        const field = layout.fields.find((f) => f.slug === slug && f.archivedAt === null);
        if (!field) continue;
        if (!field.visibleToClients) {
          throw new ForbiddenException({
            error: 'ClientVisibilityViolation',
            slug,
            message: `Field "${slug}" is not writable by client users.`,
          });
        }
      }
    }

    const schema = buildAssetZodSchema(layout.fields, this.registry, { mode, role });
    const parsed = schema.safeParse(incoming);
    if (!parsed.success) {
      throw new BadRequestException({
        error: 'ValidationError',
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join('.'),
          message: i.message,
        })),
      });
    }

    const normalized: Record<string, unknown> = {};
    for (const [slug, value] of Object.entries(parsed.data as Record<string, unknown>)) {
      const field = layout.fields.find((f) => f.slug === slug && f.archivedAt === null);
      if (!field) continue;
      if (value === null || value === undefined) {
        normalized[slug] = null;
        continue;
      }
      const strategy = this.registry.get(field.fieldType);
      // Strategies with `preResolve` (currently TAGS) do their canonicalisation
      // inside the asset-write transaction in `persistFieldValues`, where they
      // can upsert global rows alongside the asset write. Skip the sync
      // `normalize` here and pass the validated wire shape through; the tx
      // step will run preResolve + normalize before upsert.
      if (strategy.preResolve) {
        normalized[slug] = value;
        continue;
      }
      normalized[slug] = strategy.normalize(value, (field.options ?? {}) as Record<string, unknown>);
    }
    return normalized;
  }

  private async assertUniqueValues(
    layout: LayoutWithFields,
    companyId: string,
    values: Record<string, unknown>,
    excludeAssetId: string | null,
    client: Pick<Prisma.TransactionClient, 'assetFieldValue'> | PrismaService = this.prisma,
  ): Promise<void> {
    for (const field of layout.fields) {
      if (field.archivedAt !== null) continue;
      if (!field.isUniquePerCompany) continue;
      const value = values[field.slug];
      if (value === null || value === undefined || value === '') continue;

      const clash = await client.assetFieldValue.findFirst({
        where: {
          companyId,
          assetFieldId: field.id,
          value: { equals: value as Prisma.InputJsonValue },
          asset: {
            archivedAt: null,
            ...(excludeAssetId ? { NOT: { id: excludeAssetId } } : {}),
          },
        },
        select: { asset: { select: { id: true, name: true } } },
      });
      if (clash) {
        throw new ConflictException({
          error: 'UniqueFieldViolation',
          slug: field.slug,
          conflictingAssetId: clash.asset.id,
          conflictingAssetName: clash.asset.name,
          message: `Field "${field.slug}" must be unique within the company.`,
        });
      }
    }
  }

  private async assertExternalIdFree(
    companyId: string,
    externalId: string,
    externalSource: string | null,
    excludeAssetId: string | null,
    client: Pick<Prisma.TransactionClient, 'asset'> | PrismaService = this.prisma,
  ): Promise<void> {
    const clash = await client.asset.findFirst({
      where: {
        companyId,
        externalId,
        externalSource,
        ...(excludeAssetId ? { NOT: { id: excludeAssetId } } : {}),
      },
      select: { id: true },
    });
    if (clash) {
      throw externalIdTakenConflict(externalId, externalSource);
    }
  }

  private derivePrimaryName(
    layout: LayoutWithFields,
    primary: AssetField | undefined,
    values: Record<string, unknown>,
  ): string {
    const v = primary ? values[primary.slug] : undefined;
    if (v === null || v === undefined) return `Untitled ${layout.name}`;
    // By code points, as Postgres `left(…, 200)` counts: redaction matches a
    // derived name with exactly that (`derivedNames`), and a UTF-16 cut could
    // split a pair.
    return derivedNames(v)[0] ?? `Untitled ${layout.name}`;
  }

  /**
   * The name an integration write gives an asset it owns: the name the
   * primary field derives (`derivePrimaryName`), or the driver's label when
   * the layout has no primary field or it holds no value that names.
   * A primary field hidden from clients is never used: client users read
   * the asset name, and a sync must not copy a private value into it on
   * its own (the operator's manual edits still can, as before).
   */
  private integrationAssetName(
    layout: LayoutWithFields,
    values: Record<string, unknown>,
    driverLabel: string,
  ): string {
    const primary = layout.fields.find(
      (f) => f.isPrimary && f.archivedAt === null && f.visibleToClients,
    );
    const derived = primary ? derivedNames(values[primary.slug])[0] : undefined;
    return derived !== undefined && derived.trim() !== '' ? derived : driverLabel;
  }

  private currentValuesAsMap(
    layout: LayoutWithFields,
    rows: AssetFieldValue[],
  ): Record<string, unknown> {
    const bySlug: Record<string, unknown> = {};
    const fieldById = new Map(layout.fields.map((f) => [f.id, f]));
    for (const row of rows) {
      const field = fieldById.get(row.assetFieldId);
      if (!field) continue;
      bySlug[field.slug] = row.value;
    }
    return bySlug;
  }

  private updateIntegrationFieldChecksums(
    directionByFieldId: Map<string, IntegrationAssetWriteInput['fieldValues'][number]>,
    fieldById: Map<string, AssetField>,
    requestedValues: Record<string, unknown>,
    canonicalValues: Record<string, unknown>,
    checksums: Record<string, string>,
  ): void {
    for (const [fieldId] of directionByFieldId) {
      const field = fieldById.get(fieldId);
      if (!field || !Object.prototype.hasOwnProperty.call(requestedValues, field.slug)) continue;
      checksums[fieldId] = assetFieldChecksum(canonicalValues[field.slug]);
    }
  }

  private async canonicalizeFieldValues(
    tx: Prisma.TransactionClient,
    layout: LayoutWithFields,
    values: Record<string, unknown>,
    actorId: string | null,
    meta: AuditMeta | null,
  ): Promise<Record<string, unknown>> {
    const canonical: Record<string, unknown> = {};
    for (const [slug, rawValue] of Object.entries(values)) {
      const field = layout.fields.find((candidate) => candidate.slug === slug && candidate.archivedAt === null);
      if (!field || rawValue === null || rawValue === undefined) {
        canonical[slug] = rawValue;
        continue;
      }
      const strategy = this.registry.get(field.fieldType);
      const options = (field.options ?? {}) as Record<string, unknown>;
      let value: unknown = rawValue;
      if (strategy.preResolve) {
        value = await strategy.preResolve(value, options, {
          tx,
          tags: this.tags,
          actorId,
          audit: meta
            ? { actorId, ip: meta.ip, userAgent: meta.userAgent }
            : null,
        });
        if (value !== null && value !== undefined) {
          value = strategy.normalize(value, options);
        }
      }
      canonical[slug] = value;
    }
    return canonical;
  }

  private async canonicalizeFieldValuesForDryRun(
    layout: LayoutWithFields,
    values: Record<string, unknown>,
    client: Pick<Prisma.TransactionClient, 'tag'> | PrismaService = this.prisma,
  ): Promise<Record<string, unknown>> {
    const canonical: Record<string, unknown> = {};
    for (const [slug, rawValue] of Object.entries(values)) {
      const field = layout.fields.find((candidate) => candidate.slug === slug && candidate.archivedAt === null);
      if (!field || rawValue === null || rawValue === undefined) {
        canonical[slug] = rawValue;
        continue;
      }
      const strategy = this.registry.get(field.fieldType);
      if (!strategy.preResolve) {
        canonical[slug] = rawValue;
        continue;
      }
      if (field.fieldType !== 'TAGS' || !Array.isArray(rawValue)) {
        canonical[slug] = rawValue;
        continue;
      }
      const names = rawValue
        .filter((entry): entry is { name: string } =>
          !!entry && typeof entry === 'object' && typeof (entry as { name?: unknown }).name === 'string',
        )
        .map((entry) => entry.name.trim().toLowerCase());
      const rows = names.length === 0
        ? []
        : await client.tag.findMany({
            where: { nameLower: { in: Array.from(new Set(names)) } },
            select: { id: true, nameLower: true },
          });
      const byName = new Map(rows.map((row) => [row.nameLower, row.id]));
      const resolved = rawValue.map((entry) => {
        if (typeof entry === 'string') return entry;
        if (entry && typeof entry === 'object' && typeof (entry as { name?: unknown }).name === 'string') {
          const name = (entry as { name: string }).name.trim().toLowerCase();
          return byName.get(name) ?? `pending-tag:${name}`;
        }
        return entry;
      });
      canonical[slug] = strategy.normalize(resolved, (field.options ?? {}) as Record<string, unknown>);
    }
    return canonical;
  }

  /**
   * Upsert / delete AssetFieldValue rows, then call per-field onRelate
   * hooks (ASSET_REFERENCE → Relation sync) inside the same transaction.
   * `values` is keyed by slug; missing slugs are left alone on update,
   * `null` writes remove the stored row.
   */
  private async persistFieldValues(
    tx: Prisma.TransactionClient,
    layout: LayoutWithFields,
    assetId: string,
    companyId: string,
    values: Record<string, unknown>,
    actorId: string | null,
    meta: AuditMeta | null,
    preResolved = false,
  ): Promise<void> {
    const canonical = preResolved
      ? values
      : await this.canonicalizeFieldValues(tx, layout, values, actorId, meta);
    for (const [slug, value] of Object.entries(canonical)) {
      const field = layout.fields.find((f) => f.slug === slug && f.archivedAt === null);
      if (!field) continue;

      const strategy = this.registry.get(field.fieldType);
      const options = (field.options ?? {}) as Record<string, unknown>;

      if (value === null || value === undefined) {
        await tx.assetFieldValue.deleteMany({
          where: { companyId, assetId, assetFieldId: field.id },
        });
      } else {
        // `companyId` is denormalized from the parent Asset so the tenant
        // middleware can enforce scope on an upsert keyed by the
        // (assetId, assetFieldId) composite — neither `where` nor the
        // composite can carry a relational filter.
        await tx.assetFieldValue.upsert({
          where: { assetId_assetFieldId: { assetId, assetFieldId: field.id } },
          create: {
            companyId,
            assetId,
            assetFieldId: field.id,
            value: value as Prisma.InputJsonValue,
          },
          update: { companyId, value: value as Prisma.InputJsonValue },
        });
      }

      if (strategy.onRelate) {
        await strategy.onRelate(value, {
          companyId,
          assetId,
          field: {
            id: field.id,
            slug: field.slug,
            options,
          },
          actorId,
          tx,
          relations: this.relations,
        });
      }
    }
  }

  /**
   * Backfill `Upload.attachedToId` for FILE-field uploads that were
   * confirmed before the owning asset existed.
   *
   * The dropzone on the new-asset form (see `asset-form.tsx`) has no
   * `assetId` yet, so it calls `upload.init` with
   * `{ type: 'asset' }` and no id. Once the asset save lands, the
   * upload id ends up inside `asset_field_values.value` but the
   * `Upload` row's `attachedToId` is still null — which means the
   * photos gallery's `resolveSourceLink` can't build an Open link
   * back to the asset.
   *
   * This step runs in the same Prisma transaction as the asset write
   * so a rollback cleans both sides up together. The `where` clause
   * pins `companyId` so we never patch a cross-tenant row, and pins
   * `attachedToId: null` so we never reattach an upload that already
   * belongs to a different asset (single-ownership wins on first
   * write).
   */
  private async linkFileFieldUploadsToAsset(
    tx: Prisma.TransactionClient,
    companyId: string,
    assetId: string,
    layout: LayoutWithFields,
    values: Record<string, unknown>,
  ): Promise<void> {
    const ids = new Set<string>();
    for (const field of layout.fields) {
      if (field.fieldType !== 'FILE') continue;
      const value = values[field.slug];
      if (!Array.isArray(value)) continue;
      for (const entry of value as FileFieldEntry[]) {
        if (entry && typeof entry === 'object' && entry.uploadId) {
          ids.add(entry.uploadId);
        }
      }
    }
    if (ids.size === 0) return;
    // Before the flag write below: an upload confirmed while this save runs
    // then either is seen by it or sees this save's values (see the helper).
    await lockFileFieldUploads(tx, Array.from(ids), 'save');
    await tx.upload.updateMany({
      where: {
        id: { in: Array.from(ids) },
        companyId,
        attachedToType: 'asset',
        attachedToId: null,
        deletedAt: null,
      },
      data: { attachedToId: assetId },
    });
    // Remember that each of these was a FILE field value, whichever asset it
    // is linked to. Once no field holds it, it must not pass for a panel
    // attachment: CLIENT_USER cannot read it (`clientMayReadAssetUpload`).
    await tx.upload.updateMany({
      where: {
        id: { in: Array.from(ids) },
        companyId,
        attachedToType: 'asset',
        fileFieldUpload: false,
      },
      data: { fileFieldUpload: true },
    });
  }

  /**
   * Turn `field.<slug>=<value>` filters into one `id IN (...)` clause per
   * slug; the clauses are ANDed by the caller.
   *
   * - Without a layout, one slug can name a field on several layouts
   *   (`manufacturer` on Laptops and Servers). Every such field counts:
   *   an asset matches when any of them holds the value.
   * - NUMBER and BOOLEAN match by value. Every other filterable type is
   *   stored as a JSON string and matches trimmed and case-insensitive.
   * - DROPDOWN stores the choice slug, but people type the label they
   *   see, so a label resolves to its slug.
   *
   * The match runs as raw SQL because Prisma's JSON filters have no
   * case-insensitive mode. It is scoped to `companyId` in the WHERE
   * clause and every value is a bound parameter.
   *
   * For a client user, a field hidden from clients is treated as unknown, so
   * the rows a filter returns cannot confirm a guessed hidden value.
   */
  private async resolveFieldFilters(
    companyId: string,
    layoutId: string | undefined,
    fieldFilters: Record<string, string>,
    clientVisibleOnly: boolean,
  ): Promise<Prisma.AssetWhereInput[]> {
    const slugs = Object.keys(fieldFilters);
    if (slugs.length === 0) return [];

    const fieldRows = await this.prisma.assetField.findMany({
      where: {
        ...(layoutId ? { assetLayoutId: layoutId } : {}),
        slug: { in: slugs },
        archivedAt: null,
        ...(clientVisibleOnly ? { visibleToClients: true } : {}),
      },
    });

    const clauses: Prisma.AssetWhereInput[] = [];
    for (const slug of slugs) {
      const raw = fieldFilters[slug]!;
      const fields = fieldRows.filter((f) => f.slug === slug);
      if (fields.length === 0) {
        throw new BadRequestException({
          error: 'UnknownFilterField',
          slug,
          message: layoutId
            ? `No field "${slug}" exists on the selected layout.`
            : `No field "${slug}" exists on any layout.`,
        });
      }
      const filterable = fields.filter((f) => FILTERABLE_FIELD_TYPES.has(f.fieldType));
      if (filterable.length === 0) {
        throw new BadRequestException({
          error: 'UnfilterableField',
          slug,
          fieldType: fields[0]!.fieldType,
          message: `Field "${slug}" (${fields[0]!.fieldType}) is not filterable.`,
        });
      }

      // A value that is not valid for one field's type (`abc` for a
      // NUMBER field) only rules out that field. It is an error only
      // when no field with this slug can take the value.
      const conditions: Prisma.Sql[] = [];
      let firstInvalid: BadRequestException | null = null;
      for (const field of filterable) {
        try {
          conditions.push(this.fieldFilterCondition(field, raw));
        } catch (err) {
          if (!(err instanceof BadRequestException)) throw err;
          firstInvalid ??= err;
        }
      }
      if (conditions.length === 0) throw firstInvalid!;

      const rows = await this.prisma.$queryRaw<Array<{ asset_id: string }>>(Prisma.sql`
        SELECT DISTINCT asset_id FROM asset_field_values
        WHERE company_id = ${companyId}::uuid
          AND (${Prisma.join(conditions, ' OR ')})
      `);
      clauses.push({ id: { in: rows.map((r) => r.asset_id) } });
    }
    return clauses;
  }

  /** SQL predicate on `asset_field_values` for one field and one filter value. */
  private fieldFilterCondition(field: AssetField, raw: string): Prisma.Sql {
    if (field.fieldType === 'NUMBER' || field.fieldType === 'BOOLEAN') {
      const parsed = this.coerceFilterValue(field.fieldType, raw);
      return Prisma.sql`(asset_field_id = ${field.id}::uuid AND value = ${JSON.stringify(parsed)}::jsonb)`;
    }
    const value = raw.trim().toLowerCase();
    const candidates = [value];
    if (field.fieldType === 'DROPDOWN') {
      const options = (field.options as Record<string, unknown> | null) ?? {};
      // Labels need not be unique, so every choice with this label counts.
      for (const c of choiceOptions(options)) {
        if (c.slug.toLowerCase() === value || c.label.trim().toLowerCase() === value) {
          candidates.push(c.slug.toLowerCase());
        }
      }
    }
    return Prisma.sql`(asset_field_id = ${field.id}::uuid
      AND jsonb_typeof(value) = 'string'
      AND lower(trim(value #>> '{}')) = ANY(${candidates}::text[]))`;
  }

  private coerceFilterValue(fieldType: 'NUMBER' | 'BOOLEAN', raw: string): unknown {
    switch (fieldType) {
      case 'NUMBER': {
        const n = Number(raw);
        // `Number('')` is 0 and `Infinity` has no JSON form, so both are rejected.
        if (raw.trim() === '' || !Number.isFinite(n)) {
          throw new BadRequestException({
            error: 'InvalidFilterValue',
            fieldType,
            message: `"${raw}" is not a valid number.`,
          });
        }
        return n;
      }
      case 'BOOLEAN':
        if (raw === 'true') return true;
        if (raw === 'false') return false;
        throw new BadRequestException({
          error: 'InvalidFilterValue',
          fieldType,
          message: `Boolean filters accept "true" or "false".`,
        });
    }
  }

  // --------------------------------------------------------------------
  // Serialization
  // --------------------------------------------------------------------

  /**
   * Replace every FILE field's raw entries with hydrated entries that
   * include same-origin API `thumbnailUrl` and `downloadUrl`. Batched
   * in a single `uploads` query per call so listing N assets with
   * FILE fields is one SELECT, not N. Mutates `assets` in place.
   */
  private async hydrateFileFields(
    companyId: string,
    assets: SerializedAsset[],
  ): Promise<void> {
    type Slot = { asset: SerializedAsset; slug: string; entries: FileFieldEntry[] };
    const slots: Slot[] = [];
    for (const asset of assets) {
      for (const f of asset.fields) {
        if (f.fieldType !== 'FILE') continue;
        const value = asset.fieldValues[f.slug];
        if (!Array.isArray(value) || value.length === 0) continue;
        slots.push({ asset, slug: f.slug, entries: value as FileFieldEntry[] });
      }
    }
    if (slots.length === 0) return;

    const allEntries = slots.flatMap((s) => s.entries);
    const hydrated = await this.uploads.hydrateFileFieldEntries(companyId, allEntries);
    let cursor = 0;
    for (const slot of slots) {
      const take = slot.entries.length;
      slot.asset.fieldValues[slot.slug] = hydrated.slice(cursor, cursor + take);
      cursor += take;
    }
  }

  /**
   * Resolve every ASSET_REFERENCE value into a `{ id, name, archivedAt }`
   * entry on each asset's `references` sidecar. One batched `IN (...)`
   * query per call regardless of how many rows are being serialized.
   * Scoped to the calling company so stale or cross-tenant ids silently
   * drop out of the map — the frontend is expected to fall back to the
   * raw uuid in that case so broken data is visible rather than hidden.
   */
  private async hydrateAssetReferences(
    companyId: string,
    assets: SerializedAsset[],
  ): Promise<void> {
    const ids = new Set<string>();
    for (const asset of assets) {
      for (const f of asset.fields) {
        if (f.fieldType !== 'ASSET_REFERENCE') continue;
        const value = asset.fieldValues[f.slug];
        const list = Array.isArray(value) ? value : value != null ? [value] : [];
        for (const v of list) {
          if (typeof v === 'string' && v.length > 0) ids.add(v);
        }
      }
    }
    if (ids.size === 0) return;

    const rows = await this.prisma.asset.findMany({
      where: { companyId, id: { in: Array.from(ids) } },
      select: { id: true, name: true, archivedAt: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const asset of assets) {
      for (const f of asset.fields) {
        if (f.fieldType !== 'ASSET_REFERENCE') continue;
        const value = asset.fieldValues[f.slug];
        const list = Array.isArray(value) ? value : value != null ? [value] : [];
        for (const v of list) {
          if (typeof v !== 'string' || v.length === 0) continue;
          const hit = byId.get(v);
          if (hit) asset.references[v] = hit;
        }
      }
    }
  }

  /**
   * Resolve every TAGS UUID into a `{ id, name }` snapshot so the form can
   * render a chip with the canonical display name without holding a tag
   * cache. One batched `IN (...)` lookup covers any number of assets.
   * Dangling ids (tag was deleted) silently drop out — the read-side
   * dereferencing is what makes hard-deletes safe even though the JSON
   * arrays in `AssetFieldValue.value` are never rewritten.
   */
  private async hydrateTagFields(assets: SerializedAsset[]): Promise<void> {
    const ids = new Set<string>();
    for (const asset of assets) {
      for (const f of asset.fields) {
        if (f.fieldType !== 'TAGS') continue;
        const value = asset.fieldValues[f.slug];
        if (!Array.isArray(value)) continue;
        for (const v of value) {
          if (typeof v === 'string' && v.length > 0) ids.add(v);
        }
      }
    }
    if (ids.size === 0) return;

    const tagsById = await this.tags.getMany(Array.from(ids));
    for (const asset of assets) {
      for (const f of asset.fields) {
        if (f.fieldType !== 'TAGS') continue;
        const value = asset.fieldValues[f.slug];
        if (!Array.isArray(value)) continue;
        const hydrated: Array<{ id: string; name: string }> = [];
        for (const v of value) {
          if (typeof v !== 'string' || v.length === 0) continue;
          const tag = tagsById.get(v);
          if (tag) hydrated.push({ id: tag.id, name: tag.name });
        }
        asset.fieldValues[f.slug] = hydrated;
      }
    }
  }

  /**
   * Phase 11 — populate `lastSyncedAt` + `syncedFieldIds` from the
   * matching `IntegrationSyncRecord` rows. `Asset.externalSource` and
   * `Asset.externalId` already ride on the row itself; this hydrator
   * supplies the bookkeeping that drives the per-asset / per-field
   * "synced" indicators in the UI without exposing checksums or run
   * ids that operators don't need.
   *
   * Phase 11.2 — an asset can be linked to multiple integrations
   * simultaneously. For each asset we pick the MOST RECENT sync
   * record's `lastSyncedAt` and union every record's per-field
   * checksum keys, so the UI's "synced" badge accurately reflects
   * every field touched by any active integration.
   */
  private async hydrateSyncMetadata(
    companyId: string,
    assets: SerializedAsset[],
  ): Promise<void> {
    if (assets.length === 0) return;
    // Probe every asset, not just rows whose `externalSource` is set.
    // A multi-owned asset only carries the *primary* integration on
    // its denormalised columns; the second / third owners live purely
    // as IntegrationSyncRecord rows and would otherwise be invisible
    // to the UI (which is what surfaced the "shows action1 only when
    // unifi also owns it" bug).
    const ids = assets.map((a) => a.id);
    const rows = await this.prisma.integrationSyncRecord.findMany({
      where: { companyId, assetId: { in: ids } },
      select: {
        assetId: true,
        lastSyncedAt: true,
        lastSyncedFieldChecksums: true,
        resource: { select: { resourceKey: true } },
        companyMapping: {
          select: {
            integration: {
              select: { id: true, driver: true, name: true },
            },
          },
        },
      },
      orderBy: { lastSyncedAt: 'desc' },
    });
    const aggregated = new Map<
      string,
      {
        lastSyncedAt: Date;
        syncedFieldIds: Set<string>;
        syncSources: SerializedAsset['syncSources'];
      }
    >();
    for (const r of rows) {
      if (!r.assetId) continue;
      const checksums = (r.lastSyncedFieldChecksums ?? {}) as Record<
        string,
        unknown
      >;
      const source = {
        integrationId: r.companyMapping.integration.id,
        integrationName: r.companyMapping.integration.name,
        driver: r.companyMapping.integration.driver,
        resourceKey: r.resource.resourceKey,
        lastSyncedAt: r.lastSyncedAt,
      };
      const entry = aggregated.get(r.assetId);
      if (!entry) {
        aggregated.set(r.assetId, {
          lastSyncedAt: r.lastSyncedAt,
          syncedFieldIds: new Set(Object.keys(checksums)),
          syncSources: [source],
        });
      } else {
        if (r.lastSyncedAt > entry.lastSyncedAt) {
          entry.lastSyncedAt = r.lastSyncedAt;
        }
        for (const k of Object.keys(checksums)) entry.syncedFieldIds.add(k);
        entry.syncSources.push(source);
      }
    }
    for (const a of assets) {
      const entry = aggregated.get(a.id);
      if (!entry) continue;
      a.lastSyncedAt = entry.lastSyncedAt;
      a.syncedFieldIds = Array.from(entry.syncedFieldIds);
      a.syncSources = entry.syncSources;
    }
  }

  /**
   * Resolve `createdBy` / `updatedBy` user ids into `{ id, name }` stubs
   * so the UI can render "updated by Jane" without the caller having to
   * hold `membership.manage`. This is a post-pass over already-serialized
   * rows so the sync `serialize()` path stays simple; one Prisma query
   * covers any number of assets in a list.
   */
  private async hydrateActors(assets: SerializedAsset[]): Promise<void> {
    if (assets.length === 0) return;
    const ids = new Set<string>();
    for (const a of assets) {
      if (a.createdBy) ids.add(a.createdBy);
      if (a.updatedBy) ids.add(a.updatedBy);
    }
    if (ids.size === 0) return;
    const users = await this.prisma.user.findMany({
      where: { id: { in: Array.from(ids) } },
      select: { id: true, name: true, email: true },
    });
    const byId = new Map(
      users.map((u) => [u.id, { id: u.id, name: u.name || u.email }] as const),
    );
    for (const a of assets) {
      if (a.createdBy) a.createdByUser = byId.get(a.createdBy) ?? null;
      if (a.updatedBy) a.updatedByUser = byId.get(a.updatedBy) ?? null;
    }
  }

  private serialize(
    asset: Asset,
    layout: LayoutWithFields,
    rows: AssetFieldValue[],
    role: UserRole,
  ): SerializedAsset {
    // Integration identity and staff ids are staff-only; the keys stay
    // present as null so client types hold.
    const staff = role !== 'CLIENT_USER';
    const visibleFields = fieldsVisibleTo(layout.fields, role);
    const fieldById = new Map(visibleFields.map((f) => [f.id, f]));
    const fieldValues: Record<string, unknown> = {};
    for (const row of rows) {
      const field = fieldById.get(row.assetFieldId);
      if (!field) continue;
      fieldValues[field.slug] = row.value;
    }
    return {
      id: asset.id,
      companyId: asset.companyId,
      assetLayoutId: asset.assetLayoutId,
      layoutName: layout.name,
      layoutSlug: layout.slug,
      layoutIcon: layout.icon,
      layoutColor: layout.color,
      name: asset.name,
      externalId: staff ? asset.externalId : null,
      externalSource: staff ? asset.externalSource : null,
      archivedAt: asset.archivedAt,
      createdBy: staff ? asset.createdBy : null,
      updatedBy: staff ? asset.updatedBy : null,
      createdByUser: null,
      updatedByUser: null,
      createdAt: asset.createdAt,
      updatedAt: asset.updatedAt,
      lastSyncedAt: null,
      syncedFieldIds: [],
      syncSources: [],
      provenance: [],
      integrationSections: [],
      fieldValues,
      fields: visibleFields
        .sort((a, b) => a.position - b.position)
        .map((f) => ({
          id: f.id,
          slug: f.slug,
          name: f.name,
          fieldType: f.fieldType,
          isPrimary: f.isPrimary,
          visibleToClients: f.visibleToClients,
          options: (f.options ?? {}) as Record<string, unknown>,
        })),
      references: {},
      isStarred: false, // populated separately for detail
    };
  }
}

/**
 * Translate exceptions raised inside a bulk operation into a stable
 * `{ code, reason }` shape. The codes are part of the public contract
 * with the web client (see `BulkAssetFailure` in
 * `packages/shared/src/schemas/asset.ts`); add new codes here rather
 * than letting raw error messages leak through. Returns null for an
 * unexpected error, which `runBulk` reports generically.
 */
function classifyBulkError(err: unknown): { code: string; reason: string } | null {
  if (err instanceof NotFoundException) {
    return { code: 'not_found', reason: 'Asset not found.' };
  }
  if (err instanceof ForbiddenException) {
    return { code: 'forbidden', reason: 'Permission denied.' };
  }
  if (err instanceof BadRequestException) {
    const msg = (err.getResponse() as { message?: string } | string) ?? err.message;
    const reason =
      typeof msg === 'string'
        ? msg
        : (msg.message ?? err.message);
    if (/already archived/i.test(reason)) {
      return { code: 'already_archived', reason };
    }
    if (/not archived/i.test(reason)) {
      return { code: 'not_archived', reason };
    }
    if (/archive the asset before/i.test(reason)) {
      return { code: 'not_archived', reason };
    }
    return { code: 'invalid', reason };
  }
  if (err instanceof ConflictException) {
    return { code: 'conflict', reason: err.message };
  }
  // Anything else is unexpected: never echo its message (see `runBulk`).
  return null;
}
