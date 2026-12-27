import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuditLogService } from '../audit/audit.service.js';
import { hasEligibleNativeBinding } from '../integrations/reconstruction/native-binding-ownership.js';
import type {
  RelationPort,
  RelationReplaceCtx,
} from '../field-types/field-type-strategy.js';
import { assetReferenceRelationType } from '../field-types/strategies/asset-reference.strategy.js';
import {
  canReadPassword,
  passwordReadWhereFor,
  type PasswordAccessActor,
} from '../passwords/password-access-policy.js';

export interface LinkInput {
  companyId: string;
  sourceType: string;
  sourceId: string;
  targetType: string;
  targetId: string;
  relationType: string;
  actorId: string | null;
  tx?: Prisma.TransactionClient;
}

function relationBlocked(
  companyId: string,
  kind: 'missing_dependency' | 'validation' | 'ambiguous' | 'synchronization_error',
  message: string,
  reasonCode: string,
  targetId = '',
  candidateCount?: number,
): IntegrationRelationWriteResult {
  return {
    targetId,
    companyId,
    change: 'blocked',
    gap: {
      kind,
      message,
      details: {
        reasonCode,
        ...(candidateCount !== undefined ? { candidateCount } : {}),
      },
    },
  };
}

export interface UnlinkInput {
  companyId: string;
  sourceType: string;
  sourceId: string;
  targetType: string;
  targetId: string;
  relationType: string;
  tx?: Prisma.TransactionClient;
}

/**
 * Guarded-attempt budget for `writeFromIntegration` when a concurrent
 * write invalidates the observed relation snapshot. A retry costs one
 * re-read; exhaustion is reported as a `synchronization_error` gap so
 * the next sync run tries again.
 */
const INTEGRATION_WRITE_MAX_ATTEMPTS = 3;

export interface IntegrationRelationWriteInput {
  tx?: Prisma.TransactionClient;
  companyId: string;
  integrationId: string;
  integrationCompanyMappingId: string;
  resourceId: string;
  externalId: string;
  auditActorId: string;
  dryRun: boolean;
  existingTargetId?: string | null;
  sourceType: 'Asset' | 'Article';
  sourceId: string;
  targetType: 'Asset' | 'Article';
  targetId: string;
  relationType: string;
}

export interface IntegrationRelationWriteResult {
  targetId: string;
  companyId: string;
  change: 'created' | 'updated' | 'unchanged' | 'restored' | 'blocked';
  gap?: {
    kind: 'missing_dependency' | 'validation' | 'ambiguous' | 'synchronization_error';
    message: string;
    details?: { reasonCode?: string; candidateCount?: number };
  };
}

export interface CleanupForAssetInput {
  companyId: string;
  assetId: string;
  tx: Prisma.TransactionClient;
}

export interface CleanupForArticleInput {
  companyId: string;
  articleId: string;
  tx: Prisma.TransactionClient;
}

/**
 * Canonical casing for the polymorphic endpoints persisted on Relation rows.
 * REST inputs use lowercase (`asset` / `article` / `password`) for consistency
 * with `/search/mentions`; we normalize at the boundary.
 */
export const RELATION_ENDPOINT_KINDS = ['asset', 'article', 'password'] as const;
export type RelationEndpointKind = (typeof RELATION_ENDPOINT_KINDS)[number];
export const RELATION_ENTITY_TYPE: Record<RelationEndpointKind, string> = {
  asset: 'Asset',
  article: 'Article',
  password: 'Password',
};

/**
 * Most hidden password ids that `listRelationTypes` will put in its exclusion
 * lists. Each id is bound twice, once in the source-side list and once in the
 * target-side list, so the full budget is 20,000 bind parameters: under
 * PostgreSQL's limit of 32,767, with a margin of roughly 12,000 for everything
 * else in the query. Past the budget the label list falls back to links that
 * touch no password.
 */
const HIDDEN_PASSWORD_ID_BUDGET = 10_000;

export interface ListRelatedInput {
  actor: PasswordAccessActor;
  companyId: string;
  entityType: RelationEndpointKind;
  entityId: string;
}

type RelationLinkKey = {
  sourceType: string;
  sourceId: string;
  targetType: string;
  targetId: string;
  relationType: string;
};

export interface LinkedItem {
  /** The Relation row id — used as the delete key. */
  relationId: string;
  /** `'asset' | 'article'` — matches REST input casing. */
  kind: RelationEndpointKind;
  id: string;
  title: string;
  subtitle: string | null;
  href: string;
  icon: string | null;
  color: string | null;
  relationType: string;
  /** `'outgoing'` = current entity is the source row. `'incoming'` = current entity is the target. */
  direction: 'outgoing' | 'incoming';
  /** True when the row was created by an ASSET_REFERENCE field write (non-`'manual'`). Clients render these as system-managed. */
  isFieldManaged: boolean;
  createdAt: Date;
}

export interface ListRelatedResult {
  items: LinkedItem[];
  groups: Record<RelationEndpointKind, LinkedItem[]>;
  totalCount: number;
}

/**
 * Default relationType for manually-created links. Kept distinct from
 * ASSET_REFERENCE-owned rows so `replaceForField` sweeps don't eat manual
 * links and the UI can badge them differently.
 */
export const MANUAL_RELATION_TYPE = 'manual';

const TYPE_TO_KIND: Record<string, RelationEndpointKind> = {
  Asset: 'asset',
  Article: 'article',
  Password: 'password',
};

/**
 * Phase 3: polymorphic-link service. Shapes Relation rows on behalf of
 * field-type strategies (`ASSET_REFERENCE.onRelate`) and asset lifecycle
 * (hard delete). Same-company only; cross-company writes throw so an
 * ASSET_REFERENCE into another tenant's asset can never persist.
 *
 * No controller and no module-level export until Phase 5 (see DECISIONS.md
 * D-008 relation-scaffold-phase-3). Idempotent everywhere so duplicated
 * saves don't multiply rows — the schema has a unique index covering
 * `(sourceType, sourceId, targetType, targetId, relationType)`.
 */
@Injectable()
export class RelationsService implements RelationPort {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit?: AuditLogService,
  ) {}

  async link(input: LinkInput): Promise<void> {
    this.guardSameCompany(input);
    const client = input.tx ?? this.prisma;
    await client.relation.upsert({
      where: {
        sourceType_sourceId_targetType_targetId_relationType: {
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          targetType: input.targetType,
          targetId: input.targetId,
          relationType: input.relationType,
        },
      },
      create: {
        companyId: input.companyId,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        targetType: input.targetType,
        targetId: input.targetId,
        relationType: input.relationType,
        createdBy: input.actorId,
      },
      update: {}, // idempotent
    });
  }

  /**
   * Explicit same-company relation entry point for reconstruction. A
   * relation row's entire mutable state is its composite key, so bound
   * updates are optimistic: each attempt classifies against the row it
   * read and the UPDATE pins the full observed composite in its WHERE
   * clause, while creates insert through the composite unique index
   * (`createMany` + `skipDuplicates`) so a concurrently created owner
   * is never silently claimed. Either zero-row write retries from a
   * fresh read.
   */
  async writeFromIntegration(
    input: IntegrationRelationWriteInput,
  ): Promise<IntegrationRelationWriteResult> {
    const readClient = input.tx ?? this.prisma;
    if (!this.audit) throw new Error('Integration relation audit service is unavailable.');
    await this.audit.assertIntegrationActor(input.auditActorId, input.companyId, input.tx);
    const sourceKind = TYPE_TO_KIND[input.sourceType];
    const targetKind = TYPE_TO_KIND[input.targetType];
    if (!sourceKind || !targetKind) {
      return relationBlocked(input.companyId, 'validation', 'Relation endpoint type is invalid.', 'invalid_endpoint_kind');
    }
    try {
      await this.assertEndpointsInCompanyWithClient({
        companyId: input.companyId,
        sourceType: sourceKind,
        sourceId: input.sourceId,
        targetType: targetKind,
        targetId: input.targetId,
      }, readClient);
    } catch {
      return relationBlocked(input.companyId, 'missing_dependency', 'A relation endpoint was not found in the write company.', 'dependency_not_found');
    }

    for (let attempt = 0; attempt < INTEGRATION_WRITE_MAX_ATTEMPTS; attempt += 1) {
      const result = await this.attemptIntegrationRelationWrite(input);
      if (result !== 'revision_conflict') return result;
    }
    return relationBlocked(
      input.companyId,
      'synchronization_error',
      'The relation was modified concurrently while reconstruction was writing it.',
      'target_revision_conflict',
      input.existingTargetId ?? '',
    );
  }

  /**
   * One guarded attempt of the integration relation write. The
   * unchanged/updated classification and the manual-ownership checks
   * are computed from the rows read here; the UPDATE pins the observed
   * composite key in its WHERE clause and the create relies on the
   * composite unique index (`skipDuplicates`). `'revision_conflict'`
   * reports a zero-row write — the relation was deleted, rewritten, or
   * its composite key was claimed after the read — and
   * `writeFromIntegration` retries from a fresh read.
   */
  private async attemptIntegrationRelationWrite(
    input: IntegrationRelationWriteInput,
  ): Promise<IntegrationRelationWriteResult | 'revision_conflict'> {
    const runTransaction = <T>(callback: (tx: Prisma.TransactionClient) => Promise<T>) =>
      input.tx ? callback(input.tx) : this.prisma.$transaction(callback);
    const readClient = input.tx ?? this.prisma;
    const bound = input.existingTargetId
      ? await readClient.relation.findUnique({ where: { id: input.existingTargetId } })
      : null;
    if (bound && bound.companyId !== input.companyId) {
      return { targetId: bound.id, companyId: bound.companyId, change: 'blocked' };
    }
    if (input.existingTargetId && !bound) {
      return relationBlocked(input.companyId, 'missing_dependency', 'The bound relation no longer exists.', 'target_not_found', input.existingTargetId);
    }

    const key = {
      companyId: input.companyId,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      targetType: input.targetType,
      targetId: input.targetId,
      relationType: input.relationType,
    };
    const existingComposite = await readClient.relation.findFirst({ where: key });
    if (!bound && existingComposite) {
      return relationBlocked(input.companyId, 'ambiguous', 'An unbound relation already owns this composite key.', 'manual_ownership', existingComposite.id, 1);
    }
    if (bound && existingComposite && existingComposite.id !== bound.id) {
      return relationBlocked(input.companyId, 'ambiguous', 'Another relation owns the requested composite key.', 'manual_ownership', existingComposite.id, 1);
    }
    const sameComposite =
      bound &&
      bound.sourceType === key.sourceType &&
      bound.sourceId === key.sourceId &&
      bound.targetType === key.targetType &&
      bound.targetId === key.targetId &&
      bound.relationType === key.relationType;
    if (bound && (input.dryRun || sameComposite)) {
      if (!(await this.hasEligibleRelationBinding(readClient, input, bound.id))) {
        return relationBlocked(input.companyId, 'ambiguous', 'The existing relation is not owned by an eligible reconstruction binding.', 'manual_ownership', bound.id, 1);
      }
    }
    if (input.dryRun) {
      return {
        targetId: bound?.id ?? '',
        companyId: input.companyId,
        change: bound ? (sameComposite ? 'unchanged' : 'updated') : 'created',
      };
    }
    if (sameComposite) {
      return { targetId: bound.id, companyId: input.companyId, change: 'unchanged' };
    }

    const outcome = await runTransaction(async (tx) => {
      if (bound && !(await this.hasEligibleRelationBinding(tx, input, bound.id))) {
        return { status: 'blocked' as const, targetId: bound.id };
      }
      let row: { id: string };
      if (bound) {
        const updated = await tx.relation.updateMany({
          where: {
            id: bound.id,
            companyId: input.companyId,
            // Optimistic-concurrency guard riding the WHERE clause —
            // the `update()` idiom. A relation row's entire mutable
            // state is its composite key, so pinning the observed
            // composite is the full snapshot (`Relation` has no
            // `updatedAt`). Zero rows means the row was deleted or
            // rewritten after the read; the caller re-reads instead of
            // resurrecting or overwriting it.
            sourceType: bound.sourceType,
            sourceId: bound.sourceId,
            targetType: bound.targetType,
            targetId: bound.targetId,
            relationType: bound.relationType,
          },
          data: {
            sourceType: key.sourceType,
            sourceId: key.sourceId,
            targetType: key.targetType,
            targetId: key.targetId,
            relationType: key.relationType,
          },
        });
        if (updated.count === 0) {
          return { status: 'conflict' as const };
        }
        row = { id: bound.id };
      } else {
        this.guardSameCompany(key);
        // Create through the composite unique index instead of an
        // idempotent upsert: `skipDuplicates` makes a concurrently
        // created owner report zero rows (no transaction-aborting
        // P2002), so the retry re-reads and reports `manual_ownership`
        // rather than silently claiming a row this write did not
        // insert.
        const created = await tx.relation.createMany({
          data: [{ ...key, createdBy: input.auditActorId }],
          skipDuplicates: true,
        });
        if (created.count === 0) {
          return { status: 'conflict' as const };
        }
        const inserted = await tx.relation.findFirst({ where: key, select: { id: true } });
        if (!inserted) throw new Error('Relation write did not produce a target.');
        row = inserted;
      }
      await this.audit!.logWithClient(tx, {
        actorId: input.auditActorId,
        action: bound ? 'integration.relation.updated' : 'integration.relation.created',
        entityType: 'Relation',
        entityId: row.id,
        companyId: input.companyId,
        ip: '0.0.0.0',
        userAgent: 'weavestream-worker/integration-reconstruction',
        after: { integrationId: input.integrationId, change: bound ? 'updated' : 'created' },
      });
      return { status: 'written' as const, targetId: row.id };
    });
    if (outcome.status === 'blocked') {
      return relationBlocked(input.companyId, 'ambiguous', 'The existing relation is not owned by an eligible reconstruction binding.', 'manual_ownership', outcome.targetId, 1);
    }
    if (outcome.status === 'conflict') {
      return 'revision_conflict';
    }
    return {
      targetId: outcome.targetId,
      companyId: input.companyId,
      change: bound ? 'updated' : 'created',
    };
  }

  private hasEligibleRelationBinding(
    client: Parameters<typeof hasEligibleNativeBinding>[0],
    input: IntegrationRelationWriteInput,
    targetId: string,
  ): Promise<boolean> {
    return hasEligibleNativeBinding(client, {
      integrationCompanyMappingId: input.integrationCompanyMappingId,
      resourceId: input.resourceId,
      externalId: input.externalId,
      integrationId: input.integrationId,
      companyId: input.companyId,
      targetKind: 'relation',
      targetId,
    });
  }

  async unlink(input: UnlinkInput): Promise<void> {
    const client = input.tx ?? this.prisma;
    // `deleteMany` is idempotent — missing rows are a no-op.
    await client.relation.deleteMany({
      where: {
        companyId: input.companyId,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        targetType: input.targetType,
        targetId: input.targetId,
        relationType: input.relationType,
      },
    });
  }

  /**
   * Replace the entire set of (source → *) rows of a given relationType
   * with the passed target id list. Used by ASSET_REFERENCE writes: one
   * field edit translates into a single idempotent sync of relation rows.
   * Same-company invariant enforced by spot-checking each target asset.
   */
  async replaceForField(ctx: RelationReplaceCtx): Promise<void> {
    const client = ctx.tx;
    const uniqueTargets = Array.from(new Set(ctx.targetIds));

    if (uniqueTargets.length > 0 && ctx.targetType === 'Asset') {
      const sameCompanyCount = await client.asset.count({
        where: { id: { in: uniqueTargets }, companyId: ctx.companyId },
      });
      if (sameCompanyCount !== uniqueTargets.length) {
        throw new BadRequestException(
          'ASSET_REFERENCE target must belong to the same company as the source asset.',
        );
      }
    }

    await client.relation.deleteMany({
      where: {
        companyId: ctx.companyId,
        sourceType: ctx.sourceType,
        sourceId: ctx.sourceId,
        relationType: ctx.relationType,
        ...(uniqueTargets.length > 0
          ? { NOT: { targetId: { in: uniqueTargets } } }
          : {}),
      },
    });

    if (uniqueTargets.length === 0) return;

    // upsert each to keep idempotency under the unique constraint. This is
    // O(n) SQL calls but n is bounded by the field's maxLength (100).
    for (const targetId of uniqueTargets) {
      await client.relation.upsert({
        where: {
          sourceType_sourceId_targetType_targetId_relationType: {
            sourceType: ctx.sourceType,
            sourceId: ctx.sourceId,
            targetType: ctx.targetType,
            targetId,
            relationType: ctx.relationType,
          },
        },
        create: {
          companyId: ctx.companyId,
          sourceType: ctx.sourceType,
          sourceId: ctx.sourceId,
          targetType: ctx.targetType,
          targetId,
          relationType: ctx.relationType,
          createdBy: ctx.actorId,
        },
        update: {},
      });
    }
  }

  /**
   * Called inside asset hard-delete transactions: Prisma can't cascade on
   * polymorphic FKs, so we delete any relation row that touches the asset
   * as source or target before the asset row itself goes away.
   */
  async cleanupForAsset(input: CleanupForAssetInput): Promise<void> {
    await input.tx.relation.deleteMany({
      where: {
        companyId: input.companyId,
        OR: [
          { sourceType: 'Asset', sourceId: input.assetId },
          { targetType: 'Asset', targetId: input.assetId },
        ],
      },
    });
  }

  /**
   * Sibling to `cleanupForAsset` for the article hard-delete path. Polymorphic
   * relations carry no FK back to Article, so we must drop them explicitly
   * before the article row is removed.
   */
  async cleanupForArticle(input: CleanupForArticleInput): Promise<void> {
    await input.tx.relation.deleteMany({
      where: {
        companyId: input.companyId,
        OR: [
          { sourceType: 'Article', sourceId: input.articleId },
          { targetType: 'Article', targetId: input.articleId },
        ],
      },
    });
  }

  // --------------------------------------------------------------
  // Phase 5 read/write surface (controller-backed)
  // --------------------------------------------------------------

  /**
   * Return every Relation row where the given entity sits on either end,
   * hydrated with enough detail for the Linked Items UI and filtered for
   * archived entities + client visibility. Polymorphic endpoints other
   * than `Asset` / `Article` / `Password` are ignored so old rows (or
   * future kinds not yet mapped) don't leak through the API before the
   * UI can render them.
   */
  async listRelated(input: ListRelatedInput): Promise<ListRelatedResult> {
    // The links of a password entry the actor cannot open are hidden too:
    // knowing the entry's id is not authorization (AGENTS.md §1). 404, not
    // 403, so the response does not confirm that the entry exists.
    if (input.entityType === 'password') {
      const source = await this.prisma.password.findFirst({
        where: {
          id: input.entityId,
          companyId: input.companyId,
          ...passwordReadWhereFor(input.actor),
        },
        select: { id: true },
      });
      if (!source) throw new NotFoundException();
    }
    // Same for a client user and an article they cannot open (hidden from
    // clients, or archived): the counterpart rule below, applied to the
    // requested article.
    if (input.entityType === 'article' && input.actor.role === 'CLIENT_USER') {
      const source = await this.prisma.article.findFirst({
        where: {
          id: input.entityId,
          companyId: input.companyId,
          visibleToClients: true,
          archivedAt: null,
        },
        select: { id: true },
      });
      if (!source) throw new NotFoundException();
    }

    const entityTypeDb = RELATION_ENTITY_TYPE[input.entityType];
    const rows = await this.prisma.relation.findMany({
      where: {
        companyId: input.companyId,
        OR: [
          { sourceType: entityTypeDb, sourceId: input.entityId },
          { targetType: entityTypeDb, targetId: input.entityId },
        ],
      },
      orderBy: { createdAt: 'desc' },
    });

    const isHiddenFieldLink =
      input.actor.role === 'CLIENT_USER'
        ? await this.hiddenFieldLinkTest(input.companyId, rows)
        : () => false;

    interface Counterpart {
      kind: RelationEndpointKind;
      id: string;
    }
    const counterparts: Array<{ row: (typeof rows)[number]; counterpart: Counterpart }> = [];
    for (const row of rows) {
      if (isHiddenFieldLink(row)) continue;
      const isOutgoing = row.sourceType === entityTypeDb && row.sourceId === input.entityId;
      const otherType = isOutgoing ? row.targetType : row.sourceType;
      const otherId = isOutgoing ? row.targetId : row.sourceId;
      const kind = TYPE_TO_KIND[otherType];
      if (!kind) continue; // unknown polymorphic kind — skip silently.
      counterparts.push({ row, counterpart: { kind, id: otherId } });
    }

    const assetIds = counterparts
      .filter((c) => c.counterpart.kind === 'asset')
      .map((c) => c.counterpart.id);
    const articleIds = counterparts
      .filter((c) => c.counterpart.kind === 'article')
      .map((c) => c.counterpart.id);
    const passwordIds = counterparts
      .filter((c) => c.counterpart.kind === 'password')
      .map((c) => c.counterpart.id);

    const [assetRows, articleRows, passwordRows] = await Promise.all([
      assetIds.length > 0
        ? this.prisma.asset.findMany({
            where: {
              companyId: input.companyId,
              id: { in: assetIds },
              archivedAt: null,
            },
            include: { assetLayout: true },
          })
        : [],
      articleIds.length > 0
        ? this.prisma.article.findMany({
            where: {
              companyId: input.companyId,
              id: { in: articleIds },
              archivedAt: null,
              ...(input.actor.role === 'CLIENT_USER' ? { visibleToClients: true } : {}),
            },
          })
        : [],
      passwordIds.length > 0
        ? this.prisma.password.findMany({
            where: {
              companyId: input.companyId,
              id: { in: passwordIds },
              archivedAt: null,
              // Entries the actor cannot open never load, so the link can't
              // even be enumerated. Client users: `visibleToClients` only.
              ...passwordReadWhereFor(input.actor),
            },
            select: {
              id: true,
              companyId: true,
              name: true,
              username: true,
              color: true,
            },
          })
        : [],
    ]);

    const assetById = new Map(assetRows.map((a) => [a.id, a]));
    const articleById = new Map(articleRows.map((a) => [a.id, a]));
    const passwordById = new Map(passwordRows.map((p) => [p.id, p]));

    const items: LinkedItem[] = [];
    for (const { row, counterpart } of counterparts) {
      const isOutgoing = row.sourceType === entityTypeDb && row.sourceId === input.entityId;
      const isFieldManaged = row.relationType !== MANUAL_RELATION_TYPE;

      if (counterpart.kind === 'asset') {
        const asset = assetById.get(counterpart.id);
        if (!asset) continue; // archived or cross-company (defensive)
        items.push({
          relationId: row.id,
          kind: 'asset',
          id: asset.id,
          title: asset.name,
          subtitle: asset.assetLayout?.name ?? null,
          href: `/admin/companies/${asset.companyId}/assets/${asset.id}`,
          icon: asset.assetLayout?.icon ?? null,
          color: asset.assetLayout?.color ?? null,
          relationType: row.relationType,
          direction: isOutgoing ? 'outgoing' : 'incoming',
          isFieldManaged,
          createdAt: row.createdAt,
        });
      } else if (counterpart.kind === 'article') {
        const article = articleById.get(counterpart.id);
        if (!article) continue; // archived or hidden-to-client
        items.push({
          relationId: row.id,
          kind: 'article',
          id: article.id,
          title: article.title,
          subtitle: article.excerpt ?? null,
          href: `/admin/companies/${article.companyId}/articles/${article.id}`,
          icon: null,
          color: null,
          relationType: row.relationType,
          direction: isOutgoing ? 'outgoing' : 'incoming',
          isFieldManaged,
          createdAt: row.createdAt,
        });
      } else if (counterpart.kind === 'password') {
        const password = passwordById.get(counterpart.id);
        if (!password) continue; // archived, hidden-to-client, or restricted
        items.push({
          relationId: row.id,
          kind: 'password',
          id: password.id,
          title: password.name,
          subtitle: password.username ?? null,
          href: `/admin/companies/${password.companyId}/passwords/${password.id}`,
          icon: null,
          color: password.color ?? null,
          relationType: row.relationType,
          direction: isOutgoing ? 'outgoing' : 'incoming',
          isFieldManaged,
          createdAt: row.createdAt,
        });
      }
    }

    const groups: Record<RelationEndpointKind, LinkedItem[]> = {
      asset: items.filter((i) => i.kind === 'asset'),
      article: items.filter((i) => i.kind === 'article'),
      password: items.filter((i) => i.kind === 'password'),
    };

    return { items, groups, totalCount: items.length };
  }

  /**
   * Tells which of `rows` were written by an ASSET_REFERENCE field that
   * client users may not see. Such a link would disclose the value of the
   * hidden field (the linked asset) and the field's slug (the label), from
   * either end of the link.
   *
   * Such a field links assets only, so other links are never affected. A
   * relation row does not name its field, so it is judged by its label and
   * target against the reference fields of its source asset:
   *   - a live visible field with this label holds the target: shown;
   *   - a hidden or archived field has this label: hidden;
   *   - no field has this label, but a hidden field holds the target: hidden.
   *     A label keeps its old text when the field's slug or label changes.
   */
  private async hiddenFieldLinkTest(
    companyId: string,
    rows: RelationLinkKey[],
  ): Promise<(row: RelationLinkKey) => boolean> {
    const isAssetLink = (r: RelationLinkKey) =>
      r.sourceType === 'Asset' && r.targetType === 'Asset';
    const sourceIds = [
      ...new Set(rows.filter(isAssetLink).map((r) => r.sourceId)),
    ];
    if (sourceIds.length === 0) return () => false;
    const sources = await this.prisma.asset.findMany({
      where: { companyId, id: { in: sourceIds } },
      select: {
        id: true,
        assetLayout: {
          select: {
            fields: {
              where: { fieldType: 'ASSET_REFERENCE' },
              select: {
                id: true,
                slug: true,
                options: true,
                visibleToClients: true,
                archivedAt: true,
              },
            },
          },
        },
        fieldValues: {
          where: { assetField: { fieldType: 'ASSET_REFERENCE' } },
          select: { assetFieldId: true, value: true },
        },
      },
    });
    const sourceById = new Map(sources.map((a) => [a.id, a]));
    return (row) => {
      const source = isAssetLink(row) ? sourceById.get(row.sourceId) : undefined;
      if (!source) return false;
      const fields = source.assetLayout.fields.map((f) => ({
        hasLabel: assetReferenceRelationType(f) === row.relationType,
        shown: f.visibleToClients && f.archivedAt === null,
        holdsTarget: source.fieldValues.some(
          (v) =>
            v.assetFieldId === f.id && Array.isArray(v.value) && v.value.includes(row.targetId),
        ),
      }));
      const owners = fields.filter((f) => f.hasLabel);
      if (owners.some((f) => f.shown && f.holdsTarget)) return false;
      if (owners.length > 0) return owners.some((f) => !f.shown);
      return (
        row.relationType !== MANUAL_RELATION_TYPE &&
        fields.some((f) => !f.shown && f.holdsTarget)
      );
    };
  }

  /**
   * Distinct relationType strings seen in this company, for the
   * `<datalist>` autocomplete in the Add-Link modal. Capped to 50.
   *
   * Client users get an empty list: they cannot create links, and a label
   * can be the slug of a field hidden from them.
   */
  async listRelationTypes(
    companyId: string,
    q: string | undefined,
    actor: PasswordAccessActor,
  ): Promise<string[]> {
    if (actor.role === 'CLIENT_USER') return [];
    const needle = q?.trim();
    const labelFilter = needle
      ? { relationType: { contains: needle, mode: 'insensitive' as const } }
      : {};

    // A label that occurs only on links to passwords the actor cannot open
    // must not be listed: it would disclose that such a link exists and what
    // it is called. Exclude those LINKS in the query (not the labels
    // afterwards), so a label also used on a visible link stays and the
    // distinct/take-50 cap applies to what the actor may see.
    const exclusion = await this.hiddenPasswordExclusion(companyId, actor);

    const rows = await this.prisma.relation.findMany({
      where: { companyId, ...labelFilter, ...exclusion },
      select: { relationType: true },
      distinct: ['relationType'],
      orderBy: { relationType: 'asc' },
      take: 50,
    });
    return rows.map((r) => r.relationType);
  }

  /**
   * Relation filter that removes every link touching a password the actor
   * cannot open (see `listRelationTypes`). Nothing for a super admin.
   */
  private async hiddenPasswordExclusion(
    companyId: string,
    actor: PasswordAccessActor,
  ): Promise<Prisma.RelationWhereInput> {
    if (actor.role === 'SUPER_ADMIN') return {};
    const passwords = await this.prisma.password.findMany({
      where: { companyId, NOT: passwordReadWhereFor(actor) },
      select: { id: true },
      take: HIDDEN_PASSWORD_ID_BUDGET + 1,
    });
    if (passwords.length === 0) return {};
    if (passwords.length > HIDDEN_PASSWORD_ID_BUDGET) {
      // Too many ids to list: fail closed.
      return { sourceType: { not: 'Password' }, targetType: { not: 'Password' } };
    }
    const ids = passwords.map((row) => row.id);
    return {
      NOT: {
        OR: [
          { sourceType: 'Password', sourceId: { in: ids } },
          { targetType: 'Password', targetId: { in: ids } },
        ],
      },
    };
  }

  /**
   * Delete a Relation by id. Scoped to company — returns `null` when the
   * row isn't found in this company so callers can 404 cleanly.
   */
  async deleteById(
    companyId: string,
    relationId: string,
    actor: PasswordAccessActor,
  ): Promise<{
    sourceType: string;
    sourceId: string;
    targetType: string;
    targetId: string;
    relationType: string;
  } | null> {
    const existing = await this.prisma.relation.findFirst({
      where: { id: relationId, companyId },
    });
    if (!existing) return null;
    // A link that touches a password the actor cannot open answers
    // as not found and is left alone, so a delete cannot confirm that
    // the entry or its link exists. Archived passwords are not filtered,
    // so staff can still clear their links; a missing one has nothing to
    // protect.
    const passwordIds = [
      existing.sourceType === 'Password' ? existing.sourceId : null,
      existing.targetType === 'Password' ? existing.targetId : null,
    ].filter((id): id is string => id !== null);
    if (passwordIds.length > 0) {
      const rows = await this.prisma.password.findMany({
        where: { companyId, id: { in: passwordIds } },
        select: { id: true, companyId: true, visibleToClients: true, restrictedToUserIds: true },
      });
      if (rows.some((row) => !canReadPassword(actor, row))) return null;
    }
    await this.prisma.relation.deleteMany({ where: { id: relationId, companyId } });
    return {
      sourceType: existing.sourceType,
      sourceId: existing.sourceId,
      targetType: existing.targetType,
      targetId: existing.targetId,
      relationType: existing.relationType,
    };
  }

  /**
   * Look up a relation by its polymorphic composite key — returns the id
   * or null. Used by the controller when the client doesn't yet know the
   * Relation.id (fresh link → redirect to listRelated).
   */
  async findByKey(input: UnlinkInput): Promise<{ id: string } | null> {
    const row = await this.prisma.relation.findFirst({
      where: {
        companyId: input.companyId,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
        targetType: input.targetType,
        targetId: input.targetId,
        relationType: input.relationType,
      },
      select: { id: true },
    });
    return row;
  }

  /**
   * Guard that both endpoints (Asset/Article/Password) live in the same
   * company as the relation record. Called by the controller before
   * `link()`.
   */
  async assertEndpointsInCompany(args: {
    companyId: string;
    sourceType: RelationEndpointKind;
    sourceId: string;
    targetType: RelationEndpointKind;
    targetId: string;
    /** A password endpoint must be one this actor may open. */
    actor: PasswordAccessActor;
  }): Promise<void> {
    await this.assertEndpointsInCompanyWithClient(args, this.prisma, args.actor);
  }

  private async assertEndpointsInCompanyWithClient(
    args: {
      companyId: string;
      sourceType: RelationEndpointKind;
      sourceId: string;
      targetType: RelationEndpointKind;
      targetId: string;
    },
    client: Pick<Prisma.TransactionClient, 'asset' | 'article' | 'password'> | PrismaService,
    // Absent only for the integration writer, which is a system actor.
    actor?: PasswordAccessActor,
  ): Promise<void> {
    const checks: Array<Promise<unknown>> = [];
    const queue = [
      { kind: args.sourceType, id: args.sourceId, label: 'source' as const },
      { kind: args.targetType, id: args.targetId, label: 'target' as const },
    ];
    for (const endpoint of queue) {
      const lookup =
        endpoint.kind === 'asset'
          ? client.asset.findFirst({
              where: {
                id: endpoint.id,
                companyId: args.companyId,
                archivedAt: null,
              },
              select: { id: true },
            })
          : endpoint.kind === 'article'
            ? client.article.findFirst({
                where: {
                  id: endpoint.id,
                  companyId: args.companyId,
                  archivedAt: null,
                },
                select: { id: true },
              })
            : client.password.findFirst({
                where: {
                  id: endpoint.id,
                  companyId: args.companyId,
                  archivedAt: null,
                  // Same predicate as the read path: an entry the actor
                  // cannot open is refused exactly like a missing one.
                  ...(actor ? passwordReadWhereFor(actor) : {}),
                },
                select: { id: true },
              });
      checks.push(
        lookup.then((row) => {
          if (!row) {
            throw new BadRequestException({
              error: 'RelationEndpointNotFound',
              endpoint: endpoint.label,
              kind: endpoint.kind,
              id: endpoint.id,
              message: `${endpoint.label} ${endpoint.kind} does not exist in this company (or is archived).`,
            });
          }
        }),
      );
    }
    await Promise.all(checks);
  }

  private guardSameCompany(input: {
    companyId: string;
    sourceType: string;
    sourceId: string;
    targetType: string;
    targetId: string;
  }) {
    if (input.sourceId === input.targetId && input.sourceType === input.targetType) {
      throw new BadRequestException('A relation cannot point at itself.');
    }
  }
}
