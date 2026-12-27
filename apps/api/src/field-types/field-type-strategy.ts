import type { FieldType } from '@weavestream/shared';
import type { Prisma } from '@prisma/client';
import type { z } from 'zod';

/**
 * Narrow interface over the Phase 3 `RelationService.replaceForField` method
 * so strategies can invalidate polymorphic link rows without importing the
 * full service (and therefore without a circular dependency between the
 * field-types module and the relations module).
 */
export interface RelationReplaceCtx {
  companyId: string;
  sourceType: string;
  sourceId: string;
  targetType: string;
  relationType: string;
  /** The field that owns the links. */
  assetFieldId: string;
  /** The normalized set of current target ids for this field. */
  targetIds: string[];
  actorId: string | null;
  tx: Prisma.TransactionClient;
}

export interface RelationPort {
  replaceForField(ctx: RelationReplaceCtx): Promise<void>;
}

/**
 * Context handed to `onRelate` so strategies can carry out side effects
 * (Relation upserts, cache busts) inside the same DB transaction as the
 * parent AssetFieldValue write.
 */
export interface FieldRelateCtx {
  companyId: string;
  assetId: string;
  field: {
    id: string;
    slug: string;
    options: Record<string, unknown>;
  };
  actorId: string | null;
  tx: Prisma.TransactionClient;
  relations: RelationPort;
}

/**
 * Audit context forwarded into `preResolve` so side-effecting calls
 * (e.g. inline tag creation through `TagsPort.upsertByName`) can write
 * to the audit log with the originating actor's identity and request
 * metadata. Optional because some write paths (sync drivers, seeders)
 * legitimately don't have a request scope.
 */
export interface FieldPreResolveAuditCtx {
  actorId: string | null;
  ip: string | null;
  userAgent: string | null;
}

/**
 * Narrow port the TAGS strategy uses to upsert unknown tag names → ids
 * inside the asset-write transaction. Lives on `FieldPreResolveCtx` so
 * strategies can opt in via `preResolve` without importing the full
 * TagsService (avoiding a circular dependency). When `audit` is supplied
 * the implementation emits a `tag.create` audit row on the create branch
 * (and only on the create branch — pure lookups stay silent).
 */
export interface TagsPort {
  upsertByName(
    name: string,
    tx: Prisma.TransactionClient,
    audit: FieldPreResolveAuditCtx | null,
  ): Promise<string>;
}

/**
 * Context handed to `preResolve`. Runs inside the asset-write transaction
 * BEFORE `valueSchema` validation and `normalize`, so a strategy can shape
 * an inbound wire-form value into the canonical stored form (e.g. resolve
 * `{ name }` entries into Tag UUIDs).
 */
export interface FieldPreResolveCtx {
  tx: Prisma.TransactionClient;
  tags: TagsPort;
  actorId: string | null;
  /**
   * Request-scoped audit metadata forwarded by the caller. `null` when
   * the write originated from a non-request flow (e.g. integration sync)
   * — strategies should still resolve, just without an audit trail.
   */
  audit: FieldPreResolveAuditCtx | null;
}

/**
 * One FieldTypeStrategy per `FieldType`. The registry is the single source
 * of truth for: how to validate options at layout save time, how to
 * validate a stored value at asset save time, how to canonicalize on
 * write (phone → E.164, email → lowercase, etc.), how to materialize a
 * plaintext representation for Phase 6 search, and whether writes
 * need to update `Relation` rows (ASSET_REFERENCE only).
 */
export interface FieldTypeStrategy {
  readonly kind: FieldType;

  /** Validates `AssetField.options` at layout save time. */
  readonly optionsSchema: z.ZodTypeAny;

  /** Whether this field participates in Phase 6 text search. */
  readonly searchable: boolean;

  /** Builds a Zod schema for a *stored* value. `undefined` allows null. */
  valueSchema(options: Record<string, unknown>): z.ZodTypeAny;

  /**
   * Canonicalize an inbound value before persisting it. Strategies that
   * don't need normalization should return the input unchanged; the
   * resulting value must round-trip through `valueSchema`.
   */
  normalize(
    input: unknown,
    options: Record<string, unknown>,
  ): Prisma.InputJsonValue;

  /**
   * Plaintext view of a stored value, used by Phase 6 search (tsvector)
   * and the asset list `q` search. Strategies that have no plaintext
   * representation (VAULTWARDEN_LINK, ASSET_REFERENCE) return an empty
   * string. TAGS also returns '' here; the indexer resolves tag names.
   */
  toPlaintext(value: unknown, options: Record<string, unknown>): string;

  /**
   * Called inside the asset-write transaction for field types that need to
   * synchronize external state (currently only ASSET_REFERENCE, which
   * upserts/deletes `Relation` rows via the injected RelationPort).
   */
  onRelate?(
    value: unknown,
    ctx: FieldRelateCtx,
  ): Promise<void>;

  /**
   * Optionally runs inside the asset-write transaction BEFORE `valueSchema`
   * validation and `normalize`. Lets a strategy convert an inbound wire-form
   * value into its canonical stored form (e.g. TAGS resolves `{ name }`
   * entries into Tag UUIDs by upserting through `ctx.tags`). The returned
   * value MUST round-trip through `valueSchema(options)`.
   */
  preResolve?(
    input: unknown,
    options: Record<string, unknown>,
    ctx: FieldPreResolveCtx,
  ): Promise<unknown>;
}
