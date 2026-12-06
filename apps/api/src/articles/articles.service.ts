import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type Article, type ArticleVersion } from '@prisma/client';
import {
  createArticleSchema,
  markdownExcerpt,
  markdownToPlaintext,
  slugifyArticleTitle,
  tiptapExcerpt,
  tiptapToPlaintext,
  isValidTiptapDoc,
  type ArticleVersionDetail,
  type ArticleVersionSummary,
  type CreateArticleInput,
  type MoveArticleInput,
  type UpdateArticleInput,
  type UserRole,
  type IntegrationTargetProvenance,
} from '@weavestream/shared';
import { requireTenantContext } from '@weavestream/shared/server';
import { PrismaService } from '../prisma/prisma.service.js';
import { AiSettingsService } from '../ai/ai-settings.service.js';
import { AuditLogService } from '../audit/audit.service.js';
import { AUDIT_ACTIONS } from '../audit/audit-actions.js';
import { QueuesService } from '../queues/queues.service.js';
import { StarsService } from '../stars/stars.service.js';
import { UploadsService } from '../uploads/uploads.service.js';
import { RelationsService } from '../relations/relations.service.js';
import { scopedCompanyLookupWhere } from '../ai-tools/entity-scope.js';
import { diffRemovedUploadIds, extractEmbeddedUploadIds } from './article-uploads.js';
import type { AuthedUser } from '../common/current-user.decorator.js';
import { INTEGRATION_WRITE_ACTOR } from '../common/integration-write-actor.js';
import { hasEligibleNativeBinding } from '../integrations/reconstruction/native-binding-ownership.js';
import { readTargetProvenance } from '../integrations/reconstruction/integration-provenance.service.js';

export interface AuditMeta {
  ip: string;
  userAgent: string;
}

export interface IntegrationArticleWriteInput {
  tx?: Prisma.TransactionClient;
  companyId: string;
  integrationId: string;
  integrationCompanyMappingId: string;
  resourceId: string;
  externalId: string;
  auditActorId: string;
  dryRun: boolean;
  existingTargetId?: string | null;
  title: string;
  slug: string;
  folderId: string | null;
  folderSlug?: string;
  folderName?: string;
  sourceFingerprintUnchanged?: boolean;
  markdown: string;
  visibleToClients: boolean;
}

export interface IntegrationArticleWriteResult {
  targetId: string;
  companyId: string;
  change: 'created' | 'updated' | 'unchanged' | 'restored' | 'blocked';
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
 * Reason string stamped on version rows written by reconstruction, and
 * the only reason no human path can produce — interactive writes use
 * `initial version`, `autosave draft`, or null, and `changeReason` is
 * never client-supplied.
 *
 * `ArticleVersion.changedBy` is NOT NULL, so unlike `Article.updatedBy`
 * the actor id cannot be cleared without a migration. It stays in the
 * row, where it matches the actor the audit trail records. What changes
 * is what leaves the server: a version written by a sync is served with
 * no author name, so the history panel stops crediting a person who did
 * nothing, and with a plain `sync` reason rather than the raw
 * `integration:<uuid>`, which would put an internal id on screen.
 */
const INTEGRATION_CHANGE_REASON_PREFIX = 'integration:';
const INTEGRATION_CHANGE_REASON_LABEL = 'sync';

function integrationVersionReason(integrationId: string): string {
  return `${INTEGRATION_CHANGE_REASON_PREFIX}${integrationId}`;
}

function isIntegrationVersion(changeReason: string | null): boolean {
  return changeReason?.startsWith(INTEGRATION_CHANGE_REASON_PREFIX) ?? false;
}

/**
 * Guarded-attempt budget for `writeFromIntegration` when a concurrent
 * operator write invalidates the observed article snapshot. A retry
 * costs one re-read and re-merge; exhaustion is reported as a
 * `synchronization_error` gap so the next sync run tries again.
 */
const INTEGRATION_WRITE_MAX_ATTEMPTS = 3;

/**
 * Thrown by `update()` when an `expectedRevision` guard matched zero
 * rows — the article was edited (or archived) after the caller's base
 * revision was captured. Only the AI chat apply path passes
 * `expectedRevision`, and it catches this explicitly; the guard rides
 * the WHERE clause of the UPDATE, so there is no check-then-act window.
 */
export class StaleArticleError extends Error {
  constructor() {
    super('Article was modified since the base revision was captured.');
    this.name = 'StaleArticleError';
  }
}

export interface ActorRef {
  id: string;
  name: string;
}

export interface SerializedArticle {
  id: string;
  companyId: string;
  folderId: string | null;
  title: string;
  slug: string;
  editorMode: 'tiptap' | 'markdown';
  /**
   * Tiptap JSON when `editorMode` is `tiptap`, otherwise `null` for
   * Markdown articles.
   */
  content: Prisma.JsonValue | null;
  /** Non-null for Markdown articles; Tiptap rows store the body in `content`. */
  markdownSource: string | null;
  contentPlaintext: string;
  excerpt: string | null;
  visibleToClients: boolean;
  /**
   * Monotonic optimistic-concurrency token, bumped on every
   * content-affecting write including autosave drafts. The AI chat
   * captures it when article content is shown to the model and guards
   * Apply on it.
   */
  revision: number;
  archivedAt: Date | null;
  createdBy: string | null;
  updatedBy: string | null;
  createdByUser: ActorRef | null;
  updatedByUser: ActorRef | null;
  createdAt: Date;
  updatedAt: Date;
  /**
   * True if the signed-in user has starred this article.
   */
  isStarred: boolean;
  /**
   * True if there is an in-progress autosave draft for this article.
   * Populated on detail-returning endpoints (`getById`, `getBySlug`,
   * mutation responses). List responses always set this to `false` to
   * avoid an N+1 — the editor is the only consumer that needs the
   * accurate value, and it always loads a detail before opening.
   */
  hasDraft: boolean;
  /**
   * False while the article has never been published: its only
   * version row is a draft (created with "Save draft"). The editor
   * uses it to keep Cancel from calling the draft-discard endpoint,
   * which has no published version to revert to.
   */
  isPublished: boolean;
  /** Safe, tenant-scoped reconstruction provenance for this exact article. */
  provenance: IntegrationTargetProvenance[];
}

/**
 * Metadata-only list row (Phase 4). List responses used to serialize
 * through the same shape as detail, carrying the full body + plaintext
 * on every row; the list query now `select`s exactly these columns so
 * the body never leaves Postgres. `excerpt` is the serve-time coalesce
 * `aiSummary ?? derivedExcerpt`. Mirrors `articleSummarySchema` in
 * `@weavestream/shared` (which is what clients type against).
 */
export interface SerializedArticleSummary {
  id: string;
  companyId: string;
  folderId: string | null;
  title: string;
  slug: string;
  excerpt: string | null;
  visibleToClients: boolean;
  revision: number;
  archivedAt: Date | null;
  createdBy: string | null;
  updatedBy: string | null;
  createdByUser: ActorRef | null;
  updatedByUser: ActorRef | null;
  createdAt: Date;
  updatedAt: Date;
  /** Always false on list rows — cheap listing, see SerializedArticle. */
  isStarred: boolean;
  /** Resolved per page by `markDrafts`; always false for client users. */
  hasDraft: boolean;
}

/** Exactly the columns the list projection reads. */
const ARTICLE_SUMMARY_SELECT = {
  id: true,
  companyId: true,
  folderId: true,
  title: true,
  slug: true,
  aiSummary: true,
  derivedExcerpt: true,
  visibleToClients: true,
  revision: true,
  archivedAt: true,
  createdBy: true,
  updatedBy: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ArticleSelect;

type ArticleSummaryRow = Prisma.ArticleGetPayload<{
  select: typeof ARTICLE_SUMMARY_SELECT;
}>;

/**
 * Fields whose changes are tracked by version history. `companyId`,
 * `archivedAt`, audit columns, and computed mirrors (`contentPlaintext`,
 * `excerpt`, `derivedExcerpt`) are deliberately excluded — they're
 * either tenant scope (not "content") or derived state that always
 * rides along with the primary fields. The AI columns (`aiSummary`,
 * `aiSummaryModel`, `aiSummaryAt`) are excluded too: an asynchronously
 * computed mirror of the published body, cleared by the same write
 * that changes it — versioning it would record noise, and restore
 * regenerates it naturally by flowing through `update()`.
 */
const VERSIONED_FIELDS = [
  'title',
  'slug',
  'folderId',
  'visibleToClients',
  'editorMode',
  'content',
  'markdownSource',
] as const;
type VersionedField = (typeof VERSIONED_FIELDS)[number];

export interface ArticleListOptions {
  folderId?: string | 'root' | null;
  q?: string;
  includeArchived?: boolean;
  limit?: number;
  cursor?: string;
}

@Injectable()
export class ArticlesService {
  private readonly logger = new Logger(ArticlesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditLogService,
    private readonly stars: StarsService,
    private readonly uploads: UploadsService,
    private readonly relations: RelationsService,
    private readonly aiSettings: AiSettingsService,
    private readonly queues: QueuesService,
  ) {}

  // ------------------------------------------------------------------
  // Read
  // ------------------------------------------------------------------

  async list(
    actor: AuthedUser,
    companyId: string,
    options: ArticleListOptions = {},
  ): Promise<{ items: SerializedArticleSummary[]; nextCursor: string | null }> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const where: Prisma.ArticleWhereInput = { companyId };
    if (!options.includeArchived) where.archivedAt = null;
    if (options.folderId === 'root') where.folderId = null;
    else if (options.folderId) where.folderId = options.folderId;
    if (options.q) where.title = { contains: options.q, mode: 'insensitive' };
    if (actor.role === 'CLIENT_USER') where.visibleToClients = true;

    const rows = await this.prisma.article.findMany({
      where,
      // Metadata-only projection (Phase 4): the body columns never
      // leave Postgres for a list — a 50-row page used to carry up to
      // 50 full bodies + plaintext mirrors.
      select: ARTICLE_SUMMARY_SELECT,
      // `id` is the unique tie-breaker Prisma cursor pagination needs:
      // without it, duplicate titles make the cursor row's position
      // ambiguous and pages skip or repeat rows. Accepted limitation:
      // `title` is mutable, so renaming the cursor row *between* pages can
      // still skip/duplicate its neighbours — inherent to cursoring over a
      // user-visible alphabetical order; a refresh self-heals. Do not
      // claim (or test) stability under concurrent title edits.
      orderBy: [{ archivedAt: 'asc' }, { title: 'asc' }, { id: 'asc' }],
      take: limit + 1,
      ...(options.cursor ? { cursor: { id: options.cursor }, skip: 1 } : {}),
    });
    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const items = slice.map((r) => this.serializeSummary(r, actor.role));
    await this.markDrafts(actor, companyId, items);
    await this.hydrateActors(items);
    return {
      items,
      nextCursor: hasMore ? slice[slice.length - 1]!.id : null,
    };
  }

  /**
   * Resolve the tenant company id for an article without requiring the
   * caller to already know it. Used by callers that learned about the
   * article id from a less-trusted source (e.g. an LLM tool call) and
   * need to derive the canonical scope before running a permission
   * check. Returns `null` when the article does not exist — or is not
   * within the acting user's tenant scope, which callers must treat
   * identically (non-enumeration).
   *
   * WS-030: previously queried `findUnique({ where: { id } })`, which
   * the Prisma tenant middleware rejects for membership-scoped actors
   * (no `companyId` filter). Now phrased per scope via
   * `scopedCompanyLookupWhere`: read-bypass actors look up by id,
   * membership-scoped actors add `companyId IN allowedCompanyIds`.
   */
  async findCompanyIdForArticle(id: string): Promise<string | null> {
    const where = scopedCompanyLookupWhere(requireTenantContext(), id);
    if (where === null) return null;
    const row = await this.prisma.article.findFirst({
      where,
      select: { companyId: true },
    });
    return row?.companyId ?? null;
  }

  async getById(
    actor: AuthedUser,
    companyId: string,
    id: string,
  ): Promise<SerializedArticle> {
    const row = await this.prisma.article.findFirst({ where: { id, companyId } });
    if (!row) throw new NotFoundException();
    if (actor.role === 'CLIENT_USER' && !row.visibleToClients) {
      throw new NotFoundException();
    }
    const out = this.serialize(row, actor.role);
    out.isStarred = await this.stars.isStarred(actor.id, 'article', id);
    Object.assign(out, await this.resolveDraftState(companyId, id));
    await this.hydrateActors([out]);
    // Where a record came from (integration ids and names) is staff
    // information; a client reader gets the key with an empty list.
    if (actor.role !== 'CLIENT_USER') {
      out.provenance = await readTargetProvenance(this.prisma, {
        companyId,
        targetKind: 'article',
        targetId: id,
      });
    }
    return out;
  }

  async getBySlug(
    actor: AuthedUser,
    companyId: string,
    slug: string,
  ): Promise<SerializedArticle> {
    const row = await this.prisma.article.findFirst({
      where: { companyId, slug, archivedAt: null },
    });
    if (!row) throw new NotFoundException();
    if (actor.role === 'CLIENT_USER' && !row.visibleToClients) {
      throw new NotFoundException();
    }
    const out = this.serialize(row, actor.role);
    out.isStarred = await this.stars.isStarred(actor.id, 'article', row.id);
    Object.assign(out, await this.resolveDraftState(companyId, row.id));
    await this.hydrateActors([out]);
    if (actor.role !== 'CLIENT_USER') {
      out.provenance = await readTargetProvenance(this.prisma, {
        companyId,
        targetKind: 'article',
        targetId: row.id,
      });
    }
    return out;
  }

  // ------------------------------------------------------------------
  // Write
  // ------------------------------------------------------------------

  async create(
    actor: AuthedUser,
    companyId: string,
    input: CreateArticleInput,
    meta: AuditMeta,
    opts?: {
      /**
       * Explicit primary key for idempotent creation. Used by the chat
       * tool-call apply path, whose durable `pendingCreate` marker
       * pre-generates the id so a crash between creation and tool-call
       * settlement can be recovered without a duplicate row. The rest
       * of the lifecycle (version row, audit, summary enqueue) is
       * unchanged.
       */
      id?: string;
      /**
       * "Save draft" on a new article: version 1 is written as the
       * article's draft (`isDraft: true`) instead of a published
       * version, so nothing is published until an explicit Publish
       * promotes it. Only the web create route sets this.
       */
      draft?: boolean;
    },
  ): Promise<SerializedArticle> {
    const asDraft = opts?.draft === true;
    // HTTP requests run through `createArticleSchema` (Zod) which
    // rewrites legacy bodies without `editorMode` to Tiptap. Direct
    // in-process calls (e.g. tests, CLI) may still omit it — match that
    // behaviour here.
    const normalized: CreateArticleInput =
      (input as { editorMode?: string }).editorMode == null &&
      (input as { content?: unknown }).content !== undefined
        ? ({ ...(input as object), editorMode: 'tiptap' } as CreateArticleInput)
        : input;

    if (normalized.folderId) {
      await this.assertFolderInCompany(companyId, normalized.folderId);
    }

    const slug = normalized.slug ?? this.slugifyTitle(normalized.title);
    await this.assertSlugFree(companyId, slug, null);

    // Feature gate evaluated ONCE, before the transaction — the same
    // decision stamps `aiSummaryAt` and (post-commit) drives the
    // enqueue. Re-reading after commit would race an off→on settings
    // flip and enqueue a row this write stamped settled.
    // A draft is never summarised (same rule as draft updates): the
    // summary is generated when Publish promotes the draft.
    const summaryPending = asDraft
      ? false
      : await this.aiSettings.isAutoSummariesEnabled();

    const body = this.projectArticleBody(normalized, normalized.excerpt);
    // The article row's `visibleToClients` is the gate every client read
    // path checks (list, detail, search trigger, relations, uploads, AI
    // tools). A never-published draft keeps it false so clients cannot
    // see it; the author's choice is stored on the draft row and applied
    // by Publish (see `update`).
    const intendedVisible = normalized.visibleToClients ?? true;
    const data = {
      ...(opts?.id ? { id: opts.id } : {}),
      companyId,
      folderId: normalized.folderId ?? null,
      title: normalized.title,
      slug,
      visibleToClients: asDraft ? false : intendedVisible,
      createdBy: actor.id,
      updatedBy: actor.id,
      ...body,
      // NULL = "generation pending" — only ever created while the gate
      // is on, so a disabled install accrues no backlog a later enable
      // would silently process.
      aiSummaryAt: summaryPending ? null : new Date(),
    };

    // Single transaction: insert the article and its first published
    // version atomically. Mirrors `PasswordsService.create` so an
    // operator who reads history immediately after creating the article
    // is guaranteed to see v1 (rather than an empty list driven by a
    // half-committed row). The version row carries the full set of
    // VERSIONED_FIELDS in `changedFields` — every authoring field
    // started somewhere.
    const created = await this.prisma.$transaction(async (tx) => {
      const row = await tx.article.create({ data });
      await tx.articleVersion.create({
        data: {
          articleId: row.id,
          companyId,
          version: 1,
          isDraft: asDraft,
          ...this.versionRowBodyFromArticle(row),
          visibleToClients: intendedVisible,
          changedFields: [...VERSIONED_FIELDS],
          changedBy: actor.id,
          changeReason: asDraft ? 'initial draft' : 'initial version',
        },
      });
      return row;
    });

    await this.audit.log({
      actorId: actor.id,
      action: AUDIT_ACTIONS.article.create,
      entityType: 'Article',
      entityId: created.id,
      companyId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: null,
      after: { ...this.auditFields(created), ...(asDraft ? { kind: 'draft' } : {}) },
    });
    // Post-commit only, from the captured gate decision.
    if (summaryPending) {
      await this.maybeEnqueueSummary(created.id, companyId, created.revision);
    }

    const out = this.serialize(created, actor.role);
    // Version 1 is either the published version or (Save draft) the
    // article's only, never-published draft.
    out.hasDraft = asDraft;
    out.isPublished = !asDraft;
    // Staff see the visibility the article will have once published.
    out.visibleToClients = intendedVisible;
    await this.hydrateActors([out]);
    return out;
  }

  async update(
    actor: AuthedUser,
    companyId: string,
    id: string,
    input: UpdateArticleInput,
    meta: AuditMeta,
    opts?: {
      /**
       * Optimistic-concurrency guard for callers whose edit was drafted
       * against a known `revision` (the AI chat apply path). Rides the
       * WHERE clause of the article UPDATE together with
       * `archived_at IS NULL`; a zero-row match throws
       * {@link StaleArticleError} and aborts the transaction — no
       * version row, no audit row.
       */
      expectedRevision?: number;
    },
  ): Promise<SerializedArticle> {
    const isDraftWrite = input.draft === true;
    const existing = await this.prisma.article.findFirst({ where: { id, companyId } });
    if (!existing) throw new NotFoundException();
    if (existing.archivedAt) {
      throw new BadRequestException('Cannot edit an archived article — restore it first.');
    }

    if (input.folderId !== undefined && input.folderId !== null) {
      await this.assertFolderInCompany(companyId, input.folderId);
    }

    if (input.content !== undefined && existing.editorMode === 'markdown' && input.editorMode !== 'tiptap') {
      throw new BadRequestException({
        error: 'InvalidArticleContent',
        message:
          'This article is in Markdown. Send editorMode: "tiptap" and content when switching to Tiptap, or update markdownSource.',
      });
    }
    if (input.markdownSource !== undefined && existing.editorMode === 'tiptap' && input.editorMode !== 'markdown') {
      throw new BadRequestException({
        error: 'InvalidArticleContent',
        message:
          'This article uses Tiptap. Send editorMode: "markdown" and markdownSource when switching to Markdown, or update content.',
      });
    }
    if (
      input.editorMode !== undefined &&
      input.content === undefined &&
      input.markdownSource === undefined &&
      input.editorMode !== existing.editorMode
    ) {
      throw new BadRequestException({
        error: 'InvalidArticleContent',
        message: 'Include content (Tiptap) or markdownSource when changing editorMode.',
      });
    }

    if (input.slug !== undefined && input.slug !== existing.slug) {
      await this.assertSlugFree(companyId, input.slug, id);
    }

    // NOTE: `updateMany` accepts scalar field writes only — no relation
    // operations like `folder: { connect | disconnect }`. We therefore
    // write the scalar FK `folderId` directly. See the `move` method for
    // the same idiom.
    const data: Prisma.ArticleUncheckedUpdateManyInput = { updatedBy: actor.id };
    if (input.title !== undefined) data.title = input.title;
    if (input.slug !== undefined) data.slug = input.slug;
    if (input.folderId !== undefined) {
      data.folderId = input.folderId ?? null;
    }
    if (input.content !== undefined) {
      Object.assign(
        data,
        this.projectArticleBody(
          { editorMode: 'tiptap', content: input.content },
          input.excerpt ?? undefined,
        ),
      );
    } else if (input.markdownSource !== undefined) {
      Object.assign(
        data,
        this.projectArticleBody(
          { editorMode: 'markdown', markdownSource: input.markdownSource },
          input.excerpt ?? undefined,
        ),
      );
    }
    if (input.excerpt !== undefined) data.excerpt = input.excerpt;
    if (input.visibleToClients !== undefined) data.visibleToClients = input.visibleToClients;

    // Bump the optimistic-concurrency token on content-affecting writes
    // (including autosave drafts — they always carry body fields). The
    // decision is made from the INPUT, not the post-hoc changed-fields
    // diff, so a no-op PATCH with an identical body still bumps it:
    // conservative in the safe direction, since a stale-marked proposal
    // just means re-asking the assistant.
    const contentAffecting =
      input.title !== undefined ||
      input.content !== undefined ||
      input.markdownSource !== undefined ||
      input.excerpt !== undefined ||
      input.editorMode !== undefined;
    if (contentAffecting) data.revision = { increment: 1 };

    // AI summary lifecycle (Phase 4). Trigger = presence of any prompt
    // input — TITLE INCLUDED (it feeds the summary prompt and a
    // title-only edit bumps `revision`, so skipping it would leave a
    // permanently stale summary). Presence-based deliberately, like
    // `contentAffecting`: the promote-draft-on-Save case diffs to zero
    // changed fields yet publishes a body that differs from the last
    // published version. NOT triggered by `excerpt` alone — the legacy
    // column is unserved and the published body didn't change.
    // Autosave drafts never touch the AI columns: the stored summary
    // keeps matching the last *published* body, which is also exactly
    // what `discardDraft` restores.
    const summaryAffecting =
      !isDraftWrite &&
      (input.title !== undefined ||
        input.content !== undefined ||
        input.markdownSource !== undefined ||
        input.editorMode !== undefined);
    // Gate evaluated ONCE, before the transaction — the captured
    // decision both stamps `aiSummaryAt` and drives the post-commit
    // enqueue (re-reading after commit races an off→on flip).
    const summaryPending = summaryAffecting
      ? await this.aiSettings.isAutoSummariesEnabled()
      : false;
    if (summaryAffecting) {
      data.aiSummary = null;
      data.aiSummaryModel = null;
      data.aiSummaryAt = summaryPending ? null : new Date();
    }

    // Single transaction wraps the article row update + version row
    // write so a partial commit cannot leave the live article ahead
    // of (or behind) its history. `updateMany` + refetch keeps the
    // tenant middleware's `companyId` filter in the `where` clause —
    // plain `update` would only accept `{ id }`. See assets.service
    // for the same idiom.
    const txResult = await this.prisma.$transaction(async (tx) => {
      // Serialize writers of this article before reading its publish
      // state: Publish runs through this same method, so a draft write
      // queued behind it sees the published row and cannot re-hide it.
      // Tenant scope rides the WHERE (raw SQL skips the middleware).
      const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT id FROM articles
        WHERE id = ${id}::uuid AND company_id = ${companyId}::uuid
        FOR UPDATE
      `);
      if (locked.length === 0) throw new NotFoundException();

      // Never-published article ("Save draft" on create): the live row's
      // `visibleToClients` is the client gate and stays false until
      // Publish; the author's intended value lives on the draft row.
      const pendingDraft = await tx.articleVersion.findFirst({
        where: { articleId: id, companyId, isDraft: true },
        select: { visibleToClients: true },
      });
      const unpublished =
        pendingDraft !== null &&
        (await tx.articleVersion.count({
          where: { articleId: id, companyId, isDraft: false },
        })) === 0;
      const intendedVisible = unpublished
        ? (input.visibleToClients ?? pendingDraft.visibleToClients)
        : undefined;
      if (unpublished) {
        // Draft writes keep the unpublished article hidden from clients;
        // Publish applies the intended visibility.
        data.visibleToClients = isDraftWrite ? false : intendedVisible;
      }

      const guarded = opts?.expectedRevision !== undefined;
      const writeResult = await tx.article.updateMany({
        where: {
          id,
          companyId,
          // The concurrency guard lives IN the WHERE — never as a
          // separate read-then-write check. `archivedAt: null` rides
          // along so an archive racing the apply also refuses.
          ...(guarded
            ? { revision: opts.expectedRevision, archivedAt: null }
            : {}),
        },
        data,
      });
      if (guarded && writeResult.count === 0) {
        throw new StaleArticleError();
      }
      const updated = await tx.article.findFirstOrThrow({
        where: { id, companyId },
      });

      const changedFields = this.computeChangedFields(existing, updated);

      const existingDraft = await tx.articleVersion.findFirst({
        where: { articleId: id, companyId, isDraft: true },
      });

      // No-op edits normally produce neither a version row nor an audit
      // row, so a stray PATCH with an identical body doesn't bloat
      // history or audit. The one exception is an explicit Save landing
      // on an article that still holds an in-progress autosave draft:
      // autosave writes the live article row AND the draft row to the
      // same body, so a later Save (manual, or via the AI chat-apply
      // path which always saves explicitly) reports no field change yet
      // must still promote/clear that draft. Skipping it here is what
      // left an article stuck showing "draft in progress" after saving.
      // On an unpublished article a draft write never moves the live
      // visibility (pinned false), so a visibility-only edit shows up
      // only as a change of the intended value on the draft row.
      const intentChanged =
        unpublished &&
        isDraftWrite &&
        existingDraft !== null &&
        existingDraft.visibleToClients !== intendedVisible;
      if (intentChanged) changedFields.push('visibleToClients');

      if (changedFields.length === 0 && !(existingDraft && !isDraftWrite)) {
        return { updated, versionKind: null as 'draft' | 'publish' | null };
      }

      const versionBody = {
        ...this.versionRowBodyFromArticle(updated),
        ...(unpublished ? { visibleToClients: intendedVisible! } : {}),
      };

      if (isDraftWrite) {
        // Autosave path: coalesce successive PATCHes into a single
        // rolling draft row. The partial unique index
        // `article_versions_one_draft_per_article_uniq` is our
        // backstop against a race producing two drafts.
        if (existingDraft) {
          // `updateMany` keeps the Prisma tenant-scope middleware happy
          // (it requires `where.companyId` or `data.companyId` on every
          // write to a tenant-scoped model). `update`'s where shape is
          // restricted to the model's unique keys, which excludes
          // `companyId` since the table's only unique is `(articleId,
          // version)`. `id` is still unique so the row count is always 1.
          await tx.articleVersion.updateMany({
            where: { id: existingDraft.id, companyId },
            data: {
              ...versionBody,
              isDraft: true,
              changedFields: this.unionFields(
                existingDraft.changedFields,
                changedFields,
              ),
              changedBy: actor.id,
              changeReason: existingDraft.changeReason ?? 'autosave draft',
            },
          });
        } else {
          const max = await tx.articleVersion.aggregate({
            where: { articleId: id, companyId },
            _max: { version: true },
          });
          await tx.articleVersion.create({
            data: {
              articleId: id,
              companyId,
              version: (max._max.version ?? 0) + 1,
              isDraft: true,
              ...versionBody,
              changedFields,
              changedBy: actor.id,
              changeReason: 'autosave draft',
            },
          });
        }
        return { updated, versionKind: 'draft' as const };
      }

      // Explicit Save: promote any existing draft (reuse its version
      // number — matches the spec'd "Save → version 2" workflow) or
      // insert a fresh published row.
      if (existingDraft) {
        await tx.articleVersion.updateMany({
          where: { id: existingDraft.id, companyId },
          data: {
            ...versionBody,
            isDraft: false,
            changedFields: this.unionFields(
              existingDraft.changedFields,
              changedFields,
            ),
            changedBy: actor.id,
            // Publishing a never-published article promotes its v1
            // draft; label it like any other first version.
            changeReason: existingDraft.version === 1 ? 'initial version' : null,
          },
        });
      } else {
        const max = await tx.articleVersion.aggregate({
          where: { articleId: id, companyId },
          _max: { version: true },
        });
        await tx.articleVersion.create({
          data: {
            articleId: id,
            companyId,
            version: (max._max.version ?? 0) + 1,
            isDraft: false,
            ...versionBody,
            changedFields,
            changedBy: actor.id,
          },
        });
      }
      return { updated, versionKind: 'publish' as const };
    });

    const { updated, versionKind } = txResult;

    // Post-commit only, from the captured decision — placed BEFORE the
    // no-op early return below, because that path still ran the UPDATE
    // (revision bump + AI-column clear included) and its pending state
    // must be drained. A Redis outage here never fails the save; the
    // sweep heals the miss.
    if (summaryPending) {
      await this.maybeEnqueueSummary(id, companyId, updated.revision);
    }

    // No-op silent return — preserves pre-versioning behavior.
    if (versionKind === null) {
      const out = this.serialize(updated, actor.role);
      Object.assign(out, await this.resolveDraftState(companyId, id));
      await this.hydrateActors([out]);
      return out;
    }

    // Tombstone any upload the operator just unembedded so it leaves
    // the photos gallery / attachment panels alongside the image they
    // removed. We diff both Tiptap and Markdown bodies — the URL
    // shape is identical, so a single regex sweep covers either mode.
    // Done outside the tx because `UploadsService.softDeleteManyForArticle`
    // owns its own audit + tenant checks; in the worst case (article
    // tx commits, upload tombstone tx fails) the upload reaper will
    // clean up later.
    let removedUploads = 0;
    if (input.content !== undefined || input.markdownSource !== undefined) {
      const removed = diffRemovedUploadIds(
        existing.content ?? existing.markdownSource,
        updated.content ?? updated.markdownSource,
      );
      if (removed.length > 0) {
        // An upload that was removed from the *live* body may still be
        // referenced by a historical `ArticleVersion` row (typical when
        // the operator restores an older version that pre-dates the
        // image, or undoes a delete by saving the prior body again). In
        // either case, soft-deleting the upload here would make the
        // image disappear from the photos gallery *and* from any
        // history-panel preview of versions that still embed it — even
        // though those versions are still restorable. We only tombstone
        // uploads that are truly orphaned: not in the new live body,
        // and not in any non-draft version row.
        const stillReferenced = await this.findUploadsReferencedInHistory(
          companyId,
          id,
          removed,
        );
        const orphaned = removed.filter((u) => !stillReferenced.has(u));
        if (orphaned.length > 0) {
          const result = await this.uploads.softDeleteManyForArticle(
            companyId,
            orphaned,
          );
          removedUploads = result.softDeleted;
        }
      }
    }

    await this.audit.log({
      actorId: actor.id,
      action: AUDIT_ACTIONS.article.update,
      entityType: 'Article',
      entityId: id,
      companyId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: this.auditFields(existing),
      // `kind` distinguishes coalesced draft writes from explicit Save
      // promotions, which would otherwise be indistinguishable in the
      // audit log (both run through the same code path).
      after: {
        ...this.auditFields(updated),
        kind: versionKind,
        ...(removedUploads > 0 ? { removedUploads } : {}),
      },
    });
    const out = this.serialize(updated, actor.role);
    Object.assign(out, await this.resolveDraftState(companyId, id));
    await this.hydrateActors([out]);
    return out;
  }

  /**
   * Non-request Markdown writer for reconstruction. A target may only be
   * updated by an explicit existing binding; deterministic slug collisions
   * without a binding are reported instead of overwriting manual content.
   * Bound updates are optimistic: each attempt merges against the row it
   * read and the UPDATE refuses (in its WHERE clause) if the row moved,
   * so a concurrent operator edit is never overwritten from stale input.
   */
  async writeFromIntegration(
    input: IntegrationArticleWriteInput,
  ): Promise<IntegrationArticleWriteResult> {
    const lookupClient = input.tx ?? this.prisma;
    await this.audit.assertIntegrationActor(input.auditActorId, input.companyId, input.tx);
    let native: Extract<CreateArticleInput, { editorMode: 'markdown' }>;
    try {
      native = createArticleSchema.parse({
        title: input.title,
        slug: input.slug,
        folderId: input.folderId,
        editorMode: 'markdown',
        markdownSource: input.markdown,
        visibleToClients: input.visibleToClients,
      }) as Extract<CreateArticleInput, { editorMode: 'markdown' }>;
    } catch {
      return articleBlocked(input.companyId, 'validation', 'Article input failed native validation.', 'native_validation');
    }
    if (native.folderId) {
      const folder = await lookupClient.folder.findFirst({
        where: { id: native.folderId, companyId: input.companyId, archivedAt: null },
        select: { id: true },
      });
      if (!folder) {
        return articleBlocked(input.companyId, 'missing_dependency', 'The article folder was not found.', 'dependency_not_found');
      }
    }

    for (let attempt = 0; attempt < INTEGRATION_WRITE_MAX_ATTEMPTS; attempt += 1) {
      const result = await this.attemptIntegrationArticleWrite(input, native);
      if (result !== 'revision_conflict') return result;
    }
    return articleBlocked(
      input.companyId,
      'synchronization_error',
      'The article was modified concurrently while reconstruction was writing it.',
      'target_revision_conflict',
      input.existingTargetId ?? '',
    );
  }

  /**
   * One guarded attempt of the integration article write. The managed-
   * region merge and the changed/restored classification are computed
   * from the `bound` row read here, and the UPDATE pins that observed
   * snapshot (`revision`, `archivedAt`, `updatedAt`) in its WHERE
   * clause. `'revision_conflict'` reports a zero-row match — the
   * article changed after the read (operator edit, archive/restore,
   * move, or draft-discard revert) — and `writeFromIntegration`
   * retries from a fresh read.
   */
  private async attemptIntegrationArticleWrite(
    input: IntegrationArticleWriteInput,
    parsed: Extract<CreateArticleInput, { editorMode: 'markdown' }>,
  ): Promise<IntegrationArticleWriteResult | 'revision_conflict'> {
    const runTransaction = <T>(callback: (tx: Prisma.TransactionClient) => Promise<T>) =>
      input.tx ? callback(input.tx) : this.prisma.$transaction(callback);
    const lookupClient = input.tx ?? this.prisma;
    let native = parsed;
    const sourceSlug = native.slug ?? input.slug;
    const bound = input.existingTargetId
      ? await lookupClient.article.findUnique({ where: { id: input.existingTargetId } })
      : null;
    if (bound && bound.companyId !== input.companyId) {
      return { targetId: bound.id, companyId: bound.companyId, change: 'blocked' };
    }
    if (input.existingTargetId && !bound) {
      return articleBlocked(input.companyId, 'missing_dependency', 'The bound article no longer exists.', 'target_not_found', input.existingTargetId);
    }
    if (bound && (bound.archivedAt || bound.slug !== sourceSlug)) {
      const slugOwner = await lookupClient.article.findFirst({
        where: {
          companyId: input.companyId,
          slug: sourceSlug,
          archivedAt: null,
          NOT: { id: bound.id },
        },
        select: { id: true },
      });
      if (slugOwner) {
        return articleBlocked(input.companyId, 'ambiguous', 'Another article owns the source slug.', 'manual_ownership', slugOwner.id, 1);
      }
    }
    if (!bound) {
      const collision = await lookupClient.article.findFirst({
        where: { companyId: input.companyId, slug: sourceSlug, archivedAt: null },
        select: { id: true },
      });
      if (collision) {
        return articleBlocked(input.companyId, 'ambiguous', 'An unbound article already owns this slug.', 'manual_ownership', collision.id, 1);
      }
    }

    let managedFolderId = native.folderId ?? null;
    if (!managedFolderId && input.folderSlug) {
      const existingFolder = await lookupClient.folder.findFirst({
        where: {
          companyId: input.companyId,
          parentId: null,
          slug: input.folderSlug,
          archivedAt: null,
        },
        select: { id: true },
      });
      managedFolderId = existingFolder?.id ?? null;
    }

    if (bound && (bound.editorMode !== 'markdown' || bound.markdownSource === null)) {
      return articleBlocked(
        input.companyId,
        'validation',
        'The source-managed article body is unavailable.',
        'managed_region_invalid',
        bound.id,
      );
    }
    const mergedMarkdown = bound?.markdownSource
      ? mergeIntegrationManagedMarkdown(
          bound.markdownSource,
          input.markdown,
          input.sourceFingerprintUnchanged === true,
        )
      : input.markdown;
    if (mergedMarkdown === null) {
      return articleBlocked(
        input.companyId,
        'validation',
        'The source-managed article region is missing or malformed.',
        'managed_region_invalid',
        bound?.id,
      );
    }
    try {
      native = createArticleSchema.parse({
        ...native,
        folderId: managedFolderId,
        markdownSource: mergedMarkdown,
      }) as Extract<CreateArticleInput, { editorMode: 'markdown' }>;
    } catch {
      return articleBlocked(input.companyId, 'validation', 'Article input failed native validation.', 'native_validation');
    }

    // Projection reads the mutable `native`, so the write transaction can
    // re-derive `data`/`changed` after a managed-folder create patches
    // `folderId` in.
    const projectWrite = () => {
      const body = this.projectArticleBody(native);
      const data = {
        folderId: native.folderId ?? null,
        title: native.title,
        slug: sourceSlug,
        visibleToClients: native.visibleToClients ?? true,
        ...body,
      };
      const restored = bound?.archivedAt != null;
      const changed =
        !bound ||
        bound.folderId !== data.folderId ||
        bound.title !== data.title ||
        bound.slug !== data.slug ||
        bound.visibleToClients !== data.visibleToClients ||
        bound.editorMode !== data.editorMode ||
        bound.markdownSource !== data.markdownSource;
      return { data, restored, changed };
    };

    const folderPending = !managedFolderId && Boolean(input.folderSlug) && !input.dryRun;
    let projected: ReturnType<typeof projectWrite> | null = null;
    if (!folderPending) {
      // The projection is final (no folder create pending), so the read-only
      // outcomes — dry-run report, unchanged classification — resolve without
      // opening a write transaction. A pending folder create always forces
      // `changed` (the new folder id cannot equal `bound.folderId`), so
      // skipping this block never skips a reachable dry-run/unchanged return.
      projected = projectWrite();
      const { changed, restored } = projected;
      if (bound && (input.dryRun || (!changed && !restored))) {
        if (!(await this.hasEligibleArticleBinding(input.tx ?? this.prisma, input, bound.id))) {
          return articleBlocked(input.companyId, 'ambiguous', 'The existing article is not owned by an eligible reconstruction binding.', 'manual_ownership', bound.id, 1);
        }
      }
      if (input.dryRun) {
        return {
          targetId: bound?.id ?? '',
          companyId: input.companyId,
          change: bound ? (restored ? 'restored' : changed ? 'updated' : 'unchanged') : 'created',
        };
      }
      if (bound && !changed && !restored) {
        return { targetId: bound.id, companyId: input.companyId, change: 'unchanged' };
      }
    }

    // AI summary gate (Phase 4), resolved ONCE before the write and used
    // only to stamp `aiSummaryAt`. The integration path NEVER enqueues
    // inline: it may be running inside the sync runner's long page
    // transaction, where a delayed job could execute pre-commit, read
    // the old revision, skip as superseded, and strand the summary —
    // and a rollback would strand the job. Committed rows surface as
    // pending (`aiSummaryAt IS NULL`) and the reconciliation sweep
    // collects them at its paced rate, which is also the spend governor
    // for bulk imports.
    const summaryPending = await this.aiSettings.isAutoSummariesEnabled();

    // One transaction covers the managed-folder create and the article write.
    // Refusals are decided before anything is written: the binding
    // eligibility check precedes the folder create, so a blocked record
    // never strands a folder — a caller-supplied tx commits blocked
    // outcomes as part of its page, so an undo there is not an option.
    // After the folder exists (the article row's folderId needs it),
    // thrown write errors roll a service-owned transaction back on their
    // own and propagate to a caller-supplied tx's own rollback handling.
    // The one write-then-refuse remnant is the guarded-update conflict, so
    // the folder create is scoped to a savepoint: rolling back to it
    // discards the folder and its audit row in both transaction modes
    // without disturbing earlier work in a caller-supplied tx. A retry
    // re-reads and re-creates the folder if it still needs one, and a
    // retry that ends blocked has nothing pending to strand.
    return runTransaction(async (tx): Promise<IntegrationArticleWriteResult | 'revision_conflict'> => {
      if (bound && !(await this.hasEligibleArticleBinding(tx, input, bound.id))) {
        return articleBlocked(input.companyId, 'ambiguous', 'The existing article is not owned by an eligible reconstruction binding.', 'manual_ownership', bound.id, 1);
      }
      if (folderPending && input.folderSlug) {
        const folderSlug = input.folderSlug;
        const folderName = input.folderName ?? folderSlug;
        // Fixed-literal statement, no interpolation (savepoint names
        // cannot be bound as parameters). Scopes the folder create so the
        // guarded-update conflict below can discard it; the ROLLBACK TO
        // at that site must name this same savepoint.
        await tx.$executeRaw`SAVEPOINT weavestream_managed_folder`;
        const row = await tx.folder.create({
          data: {
            companyId: input.companyId,
            parentId: null,
            name: folderName,
            slug: folderSlug,
            icon: 'book-open',
            position: 0,
            createdBy: input.auditActorId,
          },
        });
        await this.audit.logWithClient(tx, {
          actorId: input.auditActorId,
          action: 'folder.create',
          entityType: 'Folder',
          entityId: row.id,
          companyId: input.companyId,
          ip: INTEGRATION_AUDIT_META.ip,
          userAgent: INTEGRATION_AUDIT_META.userAgent,
          after: { integrationId: input.integrationId, slug: row.slug },
        });
        managedFolderId = row.id;
        native = { ...native, folderId: managedFolderId };
      }
      const { data, changed, restored } = projected ?? projectWrite();

      if (!bound) {
        const row = await tx.article.create({
          data: {
            companyId: input.companyId,
            ...data,
            createdBy: INTEGRATION_WRITE_ACTOR,
            updatedBy: INTEGRATION_WRITE_ACTOR,
            // Gate-aware settle/pending stamp; no inline enqueue (see
            // the gate comment above the transaction).
            aiSummaryAt: summaryPending ? null : new Date(),
          },
        });
        await tx.articleVersion.create({
          data: {
            articleId: row.id,
            companyId: input.companyId,
            version: 1,
            isDraft: false,
            ...this.versionRowBodyFromArticle(row),
            changedFields: [...VERSIONED_FIELDS],
            changedBy: input.auditActorId,
            changeReason: integrationVersionReason(input.integrationId),
          },
        });
        await this.audit.logWithClient(tx, {
          actorId: input.auditActorId,
          action: AUDIT_ACTIONS.article.create,
          entityType: 'Article',
          entityId: row.id,
          companyId: input.companyId,
          ip: INTEGRATION_AUDIT_META.ip,
          userAgent: INTEGRATION_AUDIT_META.userAgent,
          after: { integrationId: input.integrationId, slug: row.slug },
        });
        return { targetId: row.id, companyId: input.companyId, change: 'created' };
      }

      if (!changed && !restored) {
        // Unreachable in practice: the block above the transaction returns
        // the unchanged outcome unless a pending folder create forced
        // `changed`. Kept so an unchanged row is never rewritten.
        return { targetId: bound.id, companyId: input.companyId, change: 'unchanged' };
      }
      const guarded = await tx.article.updateMany({
        where: {
          id: bound.id,
          companyId: input.companyId,
          // Optimistic-concurrency guard riding the WHERE clause —
          // the `update()` idiom. `revision` alone is not enough:
          // archive, restore, move, and draft-discard revert all
          // write the row without bumping it, so the guard pins
          // every observed field the merge and diff above were
          // derived from. Zero rows means the snapshot went stale;
          // the caller re-reads instead of overwriting a newer edit.
          revision: bound.revision,
          archivedAt: bound.archivedAt,
          updatedAt: bound.updatedAt,
        },
        data: {
          ...data,
          ...(restored ? { archivedAt: null } : {}),
          // Clear + gate-stamp only when the published body/meta
          // actually changed; a pure restore-from-archive keeps its
          // still-accurate summary. No inline enqueue — pending rows
          // are the sweep's job (see the gate comment above).
          ...(changed
            ? {
                aiSummary: null,
                aiSummaryModel: null,
                aiSummaryAt: summaryPending ? null : new Date(),
              }
            : {}),
          revision: { increment: 1 },
          updatedBy: INTEGRATION_WRITE_ACTOR,
        },
      });
      if (guarded.count === 0) {
        if (folderPending) {
          // Discard this attempt's folder create (and its audit row) so no
          // later outcome — a retry that blocks, an exhausted-conflict gap,
          // a caller-committed page — can strand an empty managed folder.
          // Fixed-literal statement, no interpolation.
          await tx.$executeRaw`ROLLBACK TO SAVEPOINT weavestream_managed_folder`;
        }
        return 'revision_conflict';
      }
      const updated = await tx.article.findFirstOrThrow({
        where: { id: bound.id, companyId: input.companyId },
      });
      if (changed) {
        const max = await tx.articleVersion.aggregate({
          where: { articleId: bound.id, companyId: input.companyId },
          _max: { version: true },
        });
        await tx.articleVersion.create({
          data: {
            articleId: bound.id,
            companyId: input.companyId,
            version: (max._max.version ?? 0) + 1,
            isDraft: false,
            ...this.versionRowBodyFromArticle(updated),
            changedFields: this.computeChangedFields(bound, updated),
            changedBy: input.auditActorId,
            changeReason: integrationVersionReason(input.integrationId),
          },
        });
      }
      await this.audit.logWithClient(tx, {
        actorId: input.auditActorId,
        action: restored ? AUDIT_ACTIONS.article.restore : AUDIT_ACTIONS.article.update,
        entityType: 'Article',
        entityId: updated.id,
        companyId: input.companyId,
        ip: INTEGRATION_AUDIT_META.ip,
        userAgent: INTEGRATION_AUDIT_META.userAgent,
        after: { integrationId: input.integrationId, slug: updated.slug },
      });
      return { targetId: updated.id, companyId: input.companyId, change: restored ? 'restored' : 'updated' };
    });
  }

  private hasEligibleArticleBinding(
    client: Parameters<typeof hasEligibleNativeBinding>[0],
    input: IntegrationArticleWriteInput,
    targetId: string,
  ): Promise<boolean> {
    return hasEligibleNativeBinding(client, {
      integrationCompanyMappingId: input.integrationCompanyMappingId,
      resourceId: input.resourceId,
      externalId: input.externalId,
      integrationId: input.integrationId,
      companyId: input.companyId,
      targetKind: 'article',
      targetId,
    });
  }

  async move(
    actor: AuthedUser,
    companyId: string,
    id: string,
    input: MoveArticleInput,
    meta: AuditMeta,
  ): Promise<SerializedArticle> {
    const existing = await this.prisma.article.findFirst({ where: { id, companyId } });
    if (!existing) throw new NotFoundException();
    if (existing.archivedAt) {
      throw new BadRequestException('Cannot move an archived article — restore it first.');
    }
    if (input.folderId) {
      await this.assertFolderInCompany(companyId, input.folderId);
    }
    await this.prisma.article.updateMany({
      where: { id, companyId },
      data: { folderId: input.folderId, updatedBy: actor.id },
    });
    const updated = await this.prisma.article.findFirstOrThrow({
      where: { id, companyId },
    });
    await this.audit.log({
      actorId: actor.id,
      action: AUDIT_ACTIONS.article.move,
      entityType: 'Article',
      entityId: id,
      companyId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: { folderId: existing.folderId },
      after: { folderId: updated.folderId },
    });
    const out = this.serialize(updated, actor.role);
    Object.assign(out, await this.resolveDraftState(companyId, id));
    await this.hydrateActors([out]);
    return out;
  }

  async archive(
    actor: AuthedUser,
    companyId: string,
    id: string,
    meta: AuditMeta,
  ): Promise<SerializedArticle> {
    const existing = await this.prisma.article.findFirst({ where: { id, companyId } });
    if (!existing) throw new NotFoundException();
    if (existing.archivedAt) throw new BadRequestException('Already archived');

    // Single tx so a draft-discard can't half-commit (drop the draft
    // row without setting archivedAt, or vice versa). The article row
    // ends up holding either:
    //   - the last published version's body (if a draft was active —
    //     we revert before setting archivedAt so a Restore later
    //     surfaces the "real" content, not the dropped autosave), OR
    //   - its current body (no draft was in flight).
    const { updated, discardedDraftVersion, removedUploadIds } =
      await this.prisma.$transaction(async (tx) => {
        const draft = await tx.articleVersion.findFirst({
          where: { articleId: id, companyId, isDraft: true },
        });
        let discardedDraftVersion: number | null = null;
        let removedUploadIds: string[] = [];

        if (draft) {
          const lastPublished = await tx.articleVersion.findFirst({
            where: { articleId: id, companyId, isDraft: false },
            orderBy: { version: 'desc' },
          });
          if (lastPublished) {
            await tx.article.updateMany({
              where: { id, companyId },
              data: this.articleRowFromVersion(lastPublished, actor.id),
            });
            // Uploads embedded only in the draft must follow it into
            // the bin; otherwise the photos gallery shows orphans
            // after the article is archived.
            removedUploadIds = diffRemovedUploadIds(
              draft.content ?? draft.markdownSource,
              lastPublished.content ?? lastPublished.markdownSource,
            );
          }
          // No published row means the article was never published
          // ("Save draft" on a new article): the draft IS the article,
          // so it is kept and comes back on Restore. Only a draft on
          // top of a published version is dropped.
          if (lastPublished) {
            // `deleteMany` keeps tenant scoping (see `update()` for the
            // same idiom — `delete`'s where is unique-only so it can't
            // carry `companyId`).
            await tx.articleVersion.deleteMany({
              where: { id: draft.id, companyId },
            });
            discardedDraftVersion = draft.version;
          }
        }

        await tx.article.updateMany({
          where: { id, companyId },
          data: { archivedAt: new Date(), updatedBy: actor.id },
        });
        const updated = await tx.article.findFirstOrThrow({
          where: { id, companyId },
        });
        return { updated, discardedDraftVersion, removedUploadIds };
      });

    // Upload tombstoning + audit live outside the tx — same shape as
    // `update()`. A failure here at worst leaves uploads to the reaper.
    if (removedUploadIds.length > 0) {
      await this.uploads.softDeleteManyForArticle(companyId, removedUploadIds);
    }

    await this.audit.log({
      actorId: actor.id,
      action: AUDIT_ACTIONS.article.archive,
      entityType: 'Article',
      entityId: id,
      companyId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: { archivedAt: null },
      after: {
        archivedAt: updated.archivedAt,
        ...(discardedDraftVersion !== null
          ? { discardedDraftVersion }
          : {}),
      },
    });
    const out = this.serialize(updated, actor.role);
    Object.assign(out, await this.resolveDraftState(companyId, id));
    await this.hydrateActors([out]);
    return out;
  }

  async restore(
    actor: AuthedUser,
    companyId: string,
    id: string,
    meta: AuditMeta,
  ): Promise<SerializedArticle> {
    const existing = await this.prisma.article.findFirst({ where: { id, companyId } });
    if (!existing) throw new NotFoundException();
    if (!existing.archivedAt) throw new BadRequestException('Not archived');

    await this.assertSlugFree(companyId, existing.slug, id);
    await this.prisma.article.updateMany({
      where: { id, companyId },
      data: { archivedAt: null, updatedBy: actor.id },
    });
    const updated = await this.prisma.article.findFirstOrThrow({
      where: { id, companyId },
    });
    await this.audit.log({
      actorId: actor.id,
      action: AUDIT_ACTIONS.article.restore,
      entityType: 'Article',
      entityId: id,
      companyId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: { archivedAt: existing.archivedAt },
      after: { archivedAt: null },
    });
    const out = this.serialize(updated, actor.role);
    // Archive keeps the draft of a never-published article, so ask.
    Object.assign(out, await this.resolveDraftState(companyId, id));
    await this.hydrateActors([out]);
    return out;
  }

  /**
   * Hard-deletes an archived article and its dependent rows. Mirrors
   * `AssetsService.purge` (see [apps/api/src/assets/assets.service.ts]):
   *
   * Guarded:
   *   - The article must already be archived. The archive -> purge gate
   *     forces the operator to look at the row once more and lets the UI
   *     surface a Restore escape hatch up until the purge confirmation.
   *   - Caller must hold `article.purge` (FULL access).
   *
   * Cascade:
   *   - `StarredArticle` drops with the row (FK ON DELETE CASCADE).
   *   - `search_index` row is removed by the `articles_search_index_delete`
   *     trigger (see migration 0009_phase6_search_index).
   *   - `Relation` is polymorphic (no FK) -> cleaned manually inside the tx.
   *   - `Upload` rows embedded in the live body **or in any
   *     `ArticleVersion` row** for this article are soft-deleted so the
   *     photos gallery / attachments panel match the now-gone article.
   *     Live-body-only would miss images that were deleted from a later
   *     version: `update()` deliberately preserves those uploads while
   *     the article is alive (so Restore stays lossless), and they only
   *     become orphans at purge time.
   */
  async purge(
    actor: AuthedUser,
    companyId: string,
    id: string,
    meta: AuditMeta,
  ): Promise<{ id: string }> {
    const existing = await this.prisma.article.findFirst({
      where: { id, companyId },
    });
    if (!existing) throw new NotFoundException();
    if (!existing.archivedAt) {
      throw new BadRequestException(
        'Archive the article before permanently deleting it.',
      );
    }

    // Union of upload ids embedded in the live body + every history
    // row (drafts included — archive normally drops them, but a
    // pathological row would still need to be cleaned). Versions
    // cascade-delete with the article, so this is our only chance to
    // tombstone the upload rows they reference.
    const embeddedUploadIdSet = new Set<string>(
      extractEmbeddedUploadIds(existing.content ?? existing.markdownSource),
    );
    const versionBodies = await this.prisma.articleVersion.findMany({
      where: { articleId: id, companyId },
      select: { content: true, markdownSource: true },
    });
    for (const v of versionBodies) {
      for (const uid of extractEmbeddedUploadIds(
        v.content ?? v.markdownSource,
      )) {
        embeddedUploadIdSet.add(uid);
      }
    }
    const embeddedUploadIds = Array.from(embeddedUploadIdSet);

    const { versionCount, softDeletedUploads } = await this.prisma.$transaction(
      async (tx) => {
        // Count history rows *before* the article delete so the cascade
        // doesn't take them away first. Cheap (single COUNT with the
        // tenant filter) and only useful for the audit forensics trail
        // since the rows themselves are irrecoverable.
        const versionCount = await tx.articleVersion.count({
          where: { articleId: id, companyId },
        });

        await this.relations.cleanupForArticle({ tx, companyId, articleId: id });
        let softDeletedUploads = 0;
        if (embeddedUploadIds.length > 0) {
          const result = await tx.upload.updateMany({
            where: {
              id: { in: embeddedUploadIds },
              companyId,
              attachedToType: 'article',
              deletedAt: null,
            },
            data: { deletedAt: new Date() },
          });
          softDeletedUploads = result.count;
        }
        // `ArticleVersion.article` has ON DELETE CASCADE, so this
        // deleteMany also drops every history row for the article. No
        // orphans, no extra query.
        const result = await tx.article.deleteMany({ where: { id, companyId } });
        if (result.count === 0) {
          // Defence in depth: another request already purged the row.
          throw new NotFoundException();
        }
        return { versionCount, softDeletedUploads };
      },
    );

    await this.audit.log({
      actorId: actor.id,
      action: AUDIT_ACTIONS.article.purge,
      entityType: 'Article',
      entityId: id,
      companyId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: {
        ...this.auditFields(existing),
        archivedAt: existing.archivedAt,
        versionCount,
        ...(softDeletedUploads > 0 ? { softDeletedUploads } : {}),
      },
      after: null,
    });

    return { id };
  }

  // ------------------------------------------------------------------
  // Versioning
  // ------------------------------------------------------------------

  /**
   * Drop the in-progress autosave draft (if any) and revert the
   * article row to the most recent published version. Idempotent — if
   * there is no draft, returns the current article unchanged. The
   * "draft branch" never escapes history: the draft row is hard-
   * deleted, freeing its version number for reuse by the next save.
   */
  async discardDraft(
    actor: AuthedUser,
    companyId: string,
    id: string,
    meta: AuditMeta,
  ): Promise<SerializedArticle> {
    const existing = await this.prisma.article.findFirst({
      where: { id, companyId },
    });
    if (!existing) throw new NotFoundException();
    if (existing.archivedAt) {
      throw new BadRequestException(
        'Restore the article before discarding a draft.',
      );
    }

    const { updated, discardedVersion, removedUploadIds } =
      await this.prisma.$transaction(async (tx) => {
        const draft = await tx.articleVersion.findFirst({
          where: { articleId: id, companyId, isDraft: true },
        });
        if (!draft) {
          // No draft to discard. Return the article as-is so the
          // client's optimistic refresh sees a consistent state.
          const noOp = await tx.article.findFirstOrThrow({
            where: { id, companyId },
          });
          return {
            updated: noOp,
            discardedVersion: null as number | null,
            removedUploadIds: [] as string[],
          };
        }

        const lastPublished = await tx.articleVersion.findFirst({
          where: { articleId: id, companyId, isDraft: false },
          orderBy: { version: 'desc' },
        });
        if (!lastPublished) {
          // A never-published article ("Save draft" on create): the
          // draft is its only version, so there is nothing to revert
          // to. Refuse rather than leave an article with no versions;
          // the editor never offers this, and Archive removes it.
          throw new BadRequestException(
            'This article has never been published, so there is no version to revert to. Archive it to remove it.',
          );
        }

        await tx.article.updateMany({
          where: { id, companyId },
          data: this.articleRowFromVersion(lastPublished, actor.id),
        });
        const removed = diffRemovedUploadIds(
          draft.content ?? draft.markdownSource,
          lastPublished.content ?? lastPublished.markdownSource,
        );
        await tx.articleVersion.deleteMany({
          where: { id: draft.id, companyId },
        });
        const updated = await tx.article.findFirstOrThrow({
          where: { id, companyId },
        });
        return {
          updated,
          discardedVersion: draft.version,
          removedUploadIds: removed,
        };
      });

    if (discardedVersion === null) {
      const out = this.serialize(updated, actor.role);
      out.hasDraft = false;
      await this.hydrateActors([out]);
      return out;
    }

    if (removedUploadIds.length > 0) {
      await this.uploads.softDeleteManyForArticle(companyId, removedUploadIds);
    }

    await this.audit.log({
      actorId: actor.id,
      action: AUDIT_ACTIONS.article.draftDiscard,
      entityType: 'Article',
      entityId: id,
      companyId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: null,
      after: { discardedVersion },
    });

    const out = this.serialize(updated, actor.role);
    out.hasDraft = false;
    await this.hydrateActors([out]);
    return out;
  }

  /**
   * List the published version history for an article (newest first).
   * Excludes the in-progress draft — UIs that need it ask
   * `getById`/`getBySlug` for `hasDraft`. Allowed on archived
   * articles so compliance reviewers can still read history after
   * archival.
   */
  async listVersions(
    actor: AuthedUser,
    companyId: string,
    id: string,
  ): Promise<ArticleVersionSummary[]> {
    const article = await this.prisma.article.findFirst({
      where: { id, companyId },
      select: { id: true, visibleToClients: true },
    });
    if (!article) throw new NotFoundException();
    if (actor.role === 'CLIENT_USER' && !article.visibleToClients) {
      throw new NotFoundException();
    }

    // A client may reach this point for a currently-visible article whose
    // history still contains versions that were internal/private when
    // written. Each version row snapshots its own visibility at publish
    // time (see `versionRowBodyFromArticle`), so filter on the version's
    // own flag — not the article's — to keep historical hidden content
    // out of the client response. This is a WHERE clause, not a
    // post-filter (WS-002).
    const rows = await this.prisma.articleVersion.findMany({
      where: {
        articleId: id,
        companyId,
        isDraft: false,
        ...(actor.role === 'CLIENT_USER' ? { visibleToClients: true } : {}),
      },
      orderBy: { version: 'desc' },
    });
    if (rows.length === 0) return [];

    const hideAuthor = actor.role === 'CLIENT_USER';
    const userIds = Array.from(new Set(rows.map((r) => r.changedBy)));
    const users = hideAuthor
      ? []
      : await this.prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true, email: true },
        });
    const nameById = new Map(
      users.map((u) => [u.id, u.name || u.email] as const),
    );
    return rows.map((r) => this.serializeVersionSummary(r, nameById, hideAuthor));
  }

  /**
   * Full snapshot of a single version. Used by the history UI when an
   * operator clicks "View" or "Restore". Published-only — the
   * coalescing draft is exposed via the article detail's `hasDraft`
   * flag and not addressable by version number from the API.
   */
  async getVersion(
    actor: AuthedUser,
    companyId: string,
    id: string,
    version: number,
  ): Promise<ArticleVersionDetail> {
    const article = await this.prisma.article.findFirst({
      where: { id, companyId },
      select: { id: true, visibleToClients: true },
    });
    if (!article) throw new NotFoundException();
    if (actor.role === 'CLIENT_USER' && !article.visibleToClients) {
      throw new NotFoundException();
    }

    // Authorize against the requested version's own visibility snapshot,
    // not the article's current flag: a now-visible article can have
    // historical versions that were never meant to be client-visible.
    // Folding the flag into the WHERE makes a hidden version
    // indistinguishable from a missing one (404), avoiding existence
    // disclosure (WS-002).
    const row = await this.prisma.articleVersion.findFirst({
      where: {
        articleId: id,
        companyId,
        version,
        isDraft: false,
        ...(actor.role === 'CLIENT_USER' ? { visibleToClients: true } : {}),
      },
    });
    if (!row) throw new NotFoundException();

    const hideAuthor = actor.role === 'CLIENT_USER';
    const user = hideAuthor
      ? null
      : await this.prisma.user.findUnique({
          where: { id: row.changedBy },
          select: { id: true, name: true, email: true },
        });
    const nameById = new Map<string, string>();
    if (user) nameById.set(user.id, user.name || user.email);
    return this.serializeVersionDetail(row, nameById, hideAuthor);
  }

  /**
   * Re-apply version `version`'s body as a new published version. Any
   * in-progress draft is discarded first (same semantics as a fresh
   * Save would impose). The resulting history reads as:
   *   v1, v2, …, vN (target), …, vM (current), vM+1 (this restore)
   * — i.e. forward-only, no rewriting of the timeline.
   */
  async restoreVersion(
    actor: AuthedUser,
    companyId: string,
    id: string,
    version: number,
    meta: AuditMeta,
  ): Promise<SerializedArticle> {
    const existing = await this.prisma.article.findFirst({
      where: { id, companyId },
    });
    if (!existing) throw new NotFoundException();
    if (existing.archivedAt) {
      throw new BadRequestException(
        'Restore the article before restoring a version.',
      );
    }

    const target = await this.prisma.articleVersion.findFirst({
      where: { articleId: id, companyId, version, isDraft: false },
    });
    if (!target) throw new NotFoundException('Version not found.');

    // Drop any in-flight autosave draft first so the new published
    // row reflects the operator's deliberate "go back to vN" intent
    // and not a half-merged draft body. `discardDraft` is a no-op
    // when no draft exists.
    await this.discardDraft(actor, companyId, id, meta);

    // Build an UpdateArticleInput from the version row and let the
    // standard update path do the rest: validation, audit, upload
    // diff, and the published version row write. Slug must skip the
    // uniqueness check against itself — that's already handled by
    // `assertSlugFree(..., excludeId: id)` inside `update`.
    const input: UpdateArticleInput =
      target.editorMode === 'markdown'
        ? {
            title: target.title,
            slug: target.slug,
            folderId: target.folderId,
            editorMode: 'markdown',
            markdownSource: target.markdownSource ?? '',
            excerpt: target.excerpt,
            visibleToClients: target.visibleToClients,
          }
        : {
            title: target.title,
            slug: target.slug,
            folderId: target.folderId,
            editorMode: 'tiptap',
            content: (target.content as Prisma.JsonValue) as never,
            excerpt: target.excerpt,
            visibleToClients: target.visibleToClients,
          };

    const updated = await this.update(actor, companyId, id, input, meta);

    await this.audit.log({
      actorId: actor.id,
      action: AUDIT_ACTIONS.article.versionRestored,
      entityType: 'Article',
      entityId: id,
      companyId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: null,
      after: { restoredFromVersion: version },
    });

    return updated;
  }

  // ------------------------------------------------------------------
  // Helpers
  // ------------------------------------------------------------------

  private async assertFolderInCompany(companyId: string, folderId: string): Promise<void> {
    const folder = await this.prisma.folder.findFirst({
      where: { id: folderId, companyId, archivedAt: null },
      select: { id: true },
    });
    if (!folder) {
      throw new BadRequestException({
        error: 'FolderNotFound',
        folderId,
        message: 'Target folder does not exist in this company (or is archived).',
      });
    }
  }

  private async assertSlugFree(
    companyId: string,
    slug: string,
    excludeId: string | null,
  ): Promise<void> {
    const clash = await this.prisma.article.findFirst({
      where: {
        companyId,
        slug,
        archivedAt: null,
        ...(excludeId ? { NOT: { id: excludeId } } : {}),
      },
      select: { id: true },
    });
    if (clash) {
      throw new ConflictException({
        error: 'SlugTaken',
        slug,
        message: `Another active article already uses slug "${slug}".`,
      });
    }
  }

  /**
   * Build the body-shaped subset of an article row (`editorMode`,
   * `content`, `markdownSource`, `contentPlaintext`, `excerpt`) from a
   * write input. Centralised here so `create` and `update` can share the
   * exact same projection — including the "if the caller didn't supply
   * an excerpt, derive one from the body" rule.
   */
  private projectArticleBody(
    input:
      | { editorMode: 'tiptap'; content: unknown }
      | { editorMode: 'markdown'; markdownSource: string },
    excerptOverride?: string,
  ): {
    editorMode: 'tiptap' | 'markdown';
    content: Prisma.InputJsonValue | typeof Prisma.DbNull;
    markdownSource: string | null;
    contentPlaintext: string;
    excerpt: string;
    /**
     * Machine-derived, ALWAYS — never the caller's `excerptOverride`.
     * This column is what read paths serve (behind `aiSummary`), and it
     * being exclusively app-written is what makes the refinement script
     * safe to overwrite it.
     */
    derivedExcerpt: string | null;
  } {
    if (input.editorMode === 'markdown') {
      const md = input.markdownSource;
      return {
        editorMode: 'markdown',
        content: Prisma.DbNull,
        markdownSource: md,
        contentPlaintext: markdownToPlaintext(md),
        excerpt: excerptOverride ?? markdownExcerpt(md),
        derivedExcerpt: markdownExcerpt(md) || null,
      };
    }

    if (!isValidTiptapDoc(input.content)) {
      throw new BadRequestException({
        error: 'InvalidArticleContent',
        message: 'content must be a Tiptap doc node.',
      });
    }
    return {
      editorMode: 'tiptap',
      content: input.content as unknown as Prisma.InputJsonValue,
      markdownSource: null,
      contentPlaintext: tiptapToPlaintext(input.content),
      excerpt: excerptOverride ?? tiptapExcerpt(input.content),
      derivedExcerpt: tiptapExcerpt(input.content) || null,
    };
  }

  /**
   * Enqueue a summary generation for a row a just-committed write
   * stamped PENDING. Never called in-transaction, never re-reads the
   * feature gate (callers pass their captured decision by only calling
   * this when it was on), and never fails the save — a Redis outage is
   * logged and healed by the reconciliation sweep, which is what the
   * `aiSummaryAt IS NULL` marker exists for.
   */
  private async maybeEnqueueSummary(
    articleId: string,
    companyId: string,
    revision: number,
  ): Promise<void> {
    try {
      await this.queues.enqueueArticleSummary({
        kind: 'generate',
        articleId,
        companyId,
        revision,
      });
    } catch (err) {
      this.logger.warn(
        `article-summary enqueue failed for ${articleId}@r${revision} — ` +
          `sweep will reconcile (${err instanceof Error ? err.message : 'unknown'})`,
      );
    }
  }

  /**
   * Compute the card-preview excerpt for an article row at read time.
   * Mirrors `projectArticleBody` but is read-only — we don't write
   * back to the DB. Falls back to the stored `excerpt` if the body
   * is missing, so the existing semantics for malformed rows is
   * preserved.
   */
  private deriveExcerpt(row: Article): string | null {
    if (row.editorMode === 'markdown') {
      if (typeof row.markdownSource === 'string' && row.markdownSource.length > 0) {
        return markdownExcerpt(row.markdownSource);
      }
      return row.excerpt;
    }
    if (row.content != null) {
      return tiptapExcerpt(row.content);
    }
    return row.excerpt;
  }

  /** Subset of fields recorded in the audit log for create/update. */
  private auditFields(row: Article): {
    title: string;
    slug: string;
    folderId: string | null;
    visibleToClients: boolean;
    editorMode: string;
  } {
    return {
      title: row.title,
      slug: row.slug,
      folderId: row.folderId,
      visibleToClients: row.visibleToClients,
      editorMode: row.editorMode,
    };
  }

  /**
   * Diff two article rows, returning the names of the
   * `VERSIONED_FIELDS` that differ. JSON body equality is compared by
   * serialized form because Prisma may give us `JsonValue` objects
   * with reference inequality even when shape-equal — and a deep
   * structural compare is exactly what we'd otherwise write here.
   */
  private computeChangedFields(prev: Article, next: Article): VersionedField[] {
    const out: VersionedField[] = [];
    for (const field of VERSIONED_FIELDS) {
      if (field === 'content') {
        const a = prev.content == null ? null : JSON.stringify(prev.content);
        const b = next.content == null ? null : JSON.stringify(next.content);
        if (a !== b) out.push(field);
        continue;
      }
      if (prev[field] !== next[field]) out.push(field);
    }
    return out;
  }

  /** Stable union of two field-name lists (order-insensitive). */
  private unionFields(a: readonly string[], b: readonly string[]): string[] {
    const seen = new Set<string>();
    for (const v of a) seen.add(v);
    for (const v of b) seen.add(v);
    return Array.from(seen);
  }

  /**
   * Set `hasDraft` on a page of list rows with ONE query, so the list
   * can show a "draft" pill without a per-row lookup. Scoped by
   * `companyId` like every other version read; the partial unique
   * index (one draft per article) keeps it small. Client users keep
   * `false`: a draft is internal editing state, not something the
   * portal list needs to advertise.
   */
  private async markDrafts(
    actor: AuthedUser,
    companyId: string,
    items: SerializedArticleSummary[],
  ): Promise<void> {
    if (actor.role === 'CLIENT_USER' || items.length === 0) return;
    const drafts = await this.prisma.articleVersion.findMany({
      where: {
        companyId,
        isDraft: true,
        articleId: { in: items.map((i) => i.id) },
      },
      select: { articleId: true, visibleToClients: true },
    });
    if (drafts.length === 0) return;
    // Which drafted rows were ever published — the rest are pinned
    // hidden, so show staff their intended visibility (as detail does).
    const published = await this.prisma.articleVersion.findMany({
      where: {
        companyId,
        isDraft: false,
        articleId: { in: drafts.map((d) => d.articleId) },
      },
      select: { articleId: true },
      distinct: ['articleId'],
    });
    const wasPublished = new Set(published.map((p) => p.articleId));
    const draftById = new Map(drafts.map((d) => [d.articleId, d]));
    for (const item of items) {
      const draft = draftById.get(item.id);
      if (!draft) continue;
      item.hasDraft = true;
      if (!wasPublished.has(item.id)) item.visibleToClients = draft.visibleToClients;
    }
  }

  /**
   * Draft state for one article in one query: `hasDraft` (an
   * in-progress draft row exists) and `isPublished` (a published row
   * exists). Detail and mutation responses surface both so the editor
   * picks the right Cancel behaviour.
   */
  private async resolveDraftState(
    companyId: string,
    articleId: string,
  ): Promise<{ hasDraft: boolean; isPublished: boolean; visibleToClients?: boolean }> {
    const rows = await this.prisma.articleVersion.findMany({
      where: { articleId, companyId },
      select: { isDraft: true, visibleToClients: true },
    });
    const draft = rows.find((r) => r.isDraft);
    const isPublished = rows.some((r) => !r.isDraft);
    return {
      hasDraft: draft !== undefined,
      isPublished,
      // A never-published article's live row is pinned to hidden (the
      // client gate); report the visibility it will get on Publish.
      // Client users never reach such a row, so this only shows staff.
      ...(!isPublished && draft ? { visibleToClients: draft.visibleToClients } : {}),
    };
  }

  /**
   * Given a list of upload ids that have been removed from an article's
   * live body, return the subset that is still embedded in at least one
   * non-draft `ArticleVersion` row for the same article. Callers use
   * the difference (`removed \ stillReferenced`) to decide which
   * uploads can be soft-deleted; uploads kept in history must survive
   * so the history-panel preview and a later Restore still render the
   * image.
   *
   * The scan runs in JS (rather than a Postgres regex over `content::text`)
   * because it's bounded by the number of versions for a single
   * article — well under 1000 in any realistic case — and reusing
   * `extractEmbeddedUploadIds` here keeps the live and history scans
   * in lock-step on URL shape.
   */
  private async findUploadsReferencedInHistory(
    companyId: string,
    articleId: string,
    uploadIds: string[],
  ): Promise<Set<string>> {
    const referenced = new Set<string>();
    if (uploadIds.length === 0) return referenced;
    const versions = await this.prisma.articleVersion.findMany({
      where: { articleId, companyId, isDraft: false },
      select: { content: true, markdownSource: true },
    });
    const wanted = new Set(uploadIds);
    for (const v of versions) {
      const ids = extractEmbeddedUploadIds(v.content ?? v.markdownSource);
      for (const id of ids) {
        if (wanted.has(id)) referenced.add(id);
      }
    }
    return referenced;
  }

  /**
   * Build the body subset of an `ArticleVersion` row from a live
   * Article. Reused by `create()` (v1), `update()` (autosave draft +
   * promotion), and `archive()` (when reverting before discarding a
   * draft). Avoids `archivedAt`/audit columns — versions are pure
   * content snapshots, lifecycle state lives on the parent row.
   *
   * Secondary plaintext store — each revision retains the full article
   * body. See docs/security/data-retention.md.
   */
  private versionRowBodyFromArticle(row: Article): {
    title: string;
    slug: string;
    folderId: string | null;
    visibleToClients: boolean;
    editorMode: string;
    content: Prisma.InputJsonValue | typeof Prisma.DbNull;
    markdownSource: string | null;
    contentPlaintext: string;
    excerpt: string | null;
  } {
    return {
      title: row.title,
      slug: row.slug,
      folderId: row.folderId,
      visibleToClients: row.visibleToClients,
      editorMode: row.editorMode,
      content:
        row.content == null
          ? Prisma.DbNull
          : (row.content as Prisma.InputJsonValue),
      markdownSource: row.markdownSource,
      contentPlaintext: row.contentPlaintext,
      excerpt: row.excerpt,
    };
  }

  /**
   * Inverse of `versionRowBodyFromArticle`: project a version row
   * onto the columns of an `Article.updateMany` payload. Used by
   * `discardDraft` and `archive` when reverting the live row to the
   * last published snapshot. `updatedBy` carries the actor performing
   * the revert (not the original version's author) so the audit
   * trail reflects who undid the change.
   */
  private articleRowFromVersion(
    v: ArticleVersion,
    updatedBy: string,
  ): Prisma.ArticleUncheckedUpdateManyInput {
    return {
      title: v.title,
      slug: v.slug,
      folderId: v.folderId,
      visibleToClients: v.visibleToClients,
      editorMode: v.editorMode,
      content:
        v.content == null
          ? Prisma.DbNull
          : (v.content as Prisma.InputJsonValue),
      markdownSource: v.markdownSource,
      // Re-derived from the snapshot body, not copied: a snapshot keeps
      // the plaintext of the extractor that wrote it, so copying it back
      // would undo a later fix to the extractor (see
      // `SearchIndexService.refreshMarkdownPlaintext`).
      contentPlaintext: this.versionPlaintext(v),
      excerpt: v.excerpt,
      // Recomputed, never left in place: the live row's value was
      // maintained by `projectArticleBody` on every content write —
      // autosave included — so at discard/archive time it may derive
      // from the DRAFT body. Version rows don't store it (it is
      // exclusively app-written and always recomputable), so reverting
      // without recomputing kept serving discarded-draft text in lists
      // whenever no AI summary masked it.
      derivedExcerpt: this.versionDerivedExcerpt(v),
      updatedBy,
    };
  }

  /** `projectArticleBody`'s plaintext rule, applied to a version row. */
  private versionPlaintext(v: ArticleVersion): string {
    if (v.editorMode === 'markdown') {
      return typeof v.markdownSource === 'string'
        ? markdownToPlaintext(v.markdownSource)
        : v.contentPlaintext;
    }
    return v.content != null ? tiptapToPlaintext(v.content) : v.contentPlaintext;
  }

  /** `projectArticleBody`'s derived-excerpt rule, applied to a version row. */
  private versionDerivedExcerpt(v: ArticleVersion): string | null {
    if (v.editorMode === 'markdown') {
      return typeof v.markdownSource === 'string' && v.markdownSource.length > 0
        ? markdownExcerpt(v.markdownSource) || null
        : null;
    }
    return v.content != null ? tiptapExcerpt(v.content) || null : null;
  }

  /** Public-facing version summary (metadata only; no body). */
  private serializeVersionSummary(
    v: ArticleVersion,
    nameById: Map<string, string>,
    hideAuthor = false,
  ): ArticleVersionSummary {
    const fromIntegration = isIntegrationVersion(v.changeReason);
    return {
      version: v.version,
      isDraft: v.isDraft,
      title: v.title,
      slug: v.slug,
      editorMode: v.editorMode as 'tiptap' | 'markdown',
      changedFields: v.changedFields,
      // Client readers get neither the author id nor the name.
      changedBy: hideAuthor ? null : v.changedBy,
      changedByName:
        hideAuthor || fromIntegration ? null : nameById.get(v.changedBy) ?? null,
      changeReason: fromIntegration
        ? INTEGRATION_CHANGE_REASON_LABEL
        : v.changeReason,
      createdAt: v.createdAt.toISOString(),
      updatedAt: v.updatedAt.toISOString(),
    };
  }

  /** Public-facing version detail (includes the full body). */
  private serializeVersionDetail(
    v: ArticleVersion,
    nameById: Map<string, string>,
    hideAuthor = false,
  ): ArticleVersionDetail {
    return {
      ...this.serializeVersionSummary(v, nameById, hideAuthor),
      folderId: v.folderId,
      visibleToClients: v.visibleToClients,
      content: v.content as Prisma.JsonValue | null,
      markdownSource: v.markdownSource,
      contentPlaintext: v.contentPlaintext,
      excerpt: v.excerpt,
    };
  }

  /** Shared with the web import's slug-conflict retry. */
  private slugifyTitle(title: string): string {
    return slugifyArticleTitle(title);
  }

  /**
   * Metadata-only list row (Phase 4). One serving rule with detail:
   * `aiSummary ?? derivedExcerpt` — the stored legacy `excerpt` is
   * never consulted (its provenance is unknowable; read paths have
   * always ignored it).
   */
  private serializeSummary(
    row: ArticleSummaryRow,
    role: UserRole,
  ): SerializedArticleSummary {
    const staff = role !== 'CLIENT_USER';
    return {
      id: row.id,
      companyId: row.companyId,
      folderId: row.folderId,
      title: row.title,
      slug: row.slug,
      excerpt: row.aiSummary ?? row.derivedExcerpt,
      visibleToClients: row.visibleToClients,
      revision: row.revision,
      archivedAt: row.archivedAt,
      // Staff ids and names are not served to client users. The keys stay
      // present as null so client types hold, and with no id left
      // `hydrateActors` has nothing to look up.
      createdBy: staff ? row.createdBy : null,
      updatedBy: staff ? row.updatedBy : null,
      createdByUser: null,
      updatedByUser: null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      isStarred: false,
      // Filled in for the page by `markDrafts` (one query per page).
      hasDraft: false,
    };
  }

  private serialize(row: Article, role: UserRole): SerializedArticle {
    // Client users never see the raw authoring doc for hidden articles —
    // the list/get filters catch that before we get here. The staff
    // ids are scrubbed for client users, and `hydrateActors` skips a
    // null id, so no name is resolved either.
    const staff = role !== 'CLIENT_USER';
    return {
      id: row.id,
      companyId: row.companyId,
      folderId: row.folderId,
      title: row.title,
      slug: row.slug,
      editorMode: row.editorMode as 'tiptap' | 'markdown',
      content: row.content,
      markdownSource: row.markdownSource,
      contentPlaintext: row.contentPlaintext,
      // Serving rule (Phase 4): AI summary wins, then the maintained
      // `derivedExcerpt`; the final body re-derive covers only rows the
      // migration/refinement haven't touched (and preserves the old
      // behavior for malformed rows). The stored legacy `excerpt` stays
      // unserved — its provenance is unknowable.
      excerpt: row.aiSummary ?? row.derivedExcerpt ?? this.deriveExcerpt(row),
      visibleToClients: row.visibleToClients,
      revision: row.revision,
      archivedAt: row.archivedAt,
      createdBy: staff ? row.createdBy : null,
      updatedBy: staff ? row.updatedBy : null,
      createdByUser: null,
      updatedByUser: null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      isStarred: false, // populated separately for detail
      // Defaults; detail / mutation responses overwrite both with the
      // real values via `resolveDraftState` or knowledge local to the tx.
      hasDraft: false,
      isPublished: true,
      provenance: [],
    };
  }

  /**
   * Resolve `createdBy` / `updatedBy` user ids into `{ id, name }` stubs
   * so the UI can render "updated by Jane" without the caller having to
   * hold `membership.manage`. This is a post-pass over already-serialized
   * rows so the sync `serialize()` path stays simple; one Prisma query
   * covers any number of articles in a list.
   */
  private async hydrateActors(
    // Structural: both SerializedArticle and SerializedArticleSummary
    // pass through — the hydration touches only the four actor fields.
    articles: Array<
      Pick<
        SerializedArticle,
        'createdBy' | 'updatedBy' | 'createdByUser' | 'updatedByUser'
      >
    >,
  ): Promise<void> {
    if (articles.length === 0) return;
    const ids = new Set<string>();
    for (const a of articles) {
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
    for (const a of articles) {
      if (a.createdBy) a.createdByUser = byId.get(a.createdBy) ?? null;
      if (a.updatedBy) a.updatedByUser = byId.get(a.updatedBy) ?? null;
    }
  }
}

function articleBlocked(
  companyId: string,
  kind: 'missing_dependency' | 'validation' | 'ambiguous' | 'synchronization_error',
  message: string,
  reasonCode: string,
  targetId = '',
  candidateCount?: number,
): IntegrationArticleWriteResult {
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

const INTEGRATION_MANAGED_START = '<!-- weavestream:breeze:managed:start -->';
const INTEGRATION_MANAGED_END = '<!-- weavestream:breeze:managed:end -->';

function mergeIntegrationManagedMarkdown(
  existing: string,
  incoming: string,
  fingerprintUnchanged: boolean,
): string | null {
  const region = (markdown: string) => {
    const starts = markdown.split(INTEGRATION_MANAGED_START).length - 1;
    const ends = markdown.split(INTEGRATION_MANAGED_END).length - 1;
    const start = markdown.indexOf(INTEGRATION_MANAGED_START);
    const end = markdown.indexOf(INTEGRATION_MANAGED_END);
    return { starts, ends, start, end, valid: starts === 1 && ends === 1 && start < end };
  };
  const current = region(existing);
  const next = region(incoming);
  if (current.starts === 0 && current.ends === 0 && next.starts === 0 && next.ends === 0) return incoming;
  if (!current.valid || !next.valid) return null;
  if (fingerprintUnchanged) return existing;
  const incomingRegion = incoming.slice(
    next.start,
    next.end + INTEGRATION_MANAGED_END.length,
  );
  return `${existing.slice(0, current.start)}${incomingRegion}${existing.slice(
    current.end + INTEGRATION_MANAGED_END.length,
  )}`;
}
