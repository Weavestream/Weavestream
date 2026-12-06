import { BadRequestException, NotFoundException } from '@nestjs/common';
import { RelationsService } from './relations.service.js';
import type { UserRole } from '@weavestream/shared';
import { FULL_PASSWORD_ACCESS, NO_PASSWORD_ACCESS } from '../passwords/password-access-policy.js';

/**
 * Phase 5 tests for the read-side of RelationsService: `listRelated`,
 * `listRelationTypes`, `deleteById`, and the endpoint-company guard.
 *
 * These use in-memory fakes rather than a real Prisma client so the spec
 * can run alongside the Phase-3 unit tests without Postgres. The fakes
 * mirror only the narrow surface the service actually hits — expand as
 * new methods get added.
 */

interface RelationRow {
  id: string;
  companyId: string;
  sourceType: string;
  sourceId: string;
  targetType: string;
  targetId: string;
  relationType: string;
  createdBy: string | null;
  createdAt: Date;
}

interface AssetRow {
  id: string;
  companyId: string;
  name: string;
  archivedAt: Date | null;
  assetLayout: { name: string; icon: string | null; color: string | null } | null;
}

interface ArticleRow {
  id: string;
  companyId: string;
  title: string;
  excerpt: string | null;
  archivedAt: Date | null;
  visibleToClients: boolean;
}

interface PasswordRow {
  id: string;
  companyId: string;
  name: string;
  username: string | null;
  color: string | null;
  archivedAt: Date | null;
  visibleToClients: boolean;
  restrictedToUserIds: string[];
}

function makePrisma(fixtures: {
  relations: RelationRow[];
  assets: AssetRow[];
  articles: ArticleRow[];
  passwords?: PasswordRow[];
}) {
  const state = {
    relations: [...fixtures.relations],
    assets: [...fixtures.assets],
    articles: [...fixtures.articles],
    passwords: [...(fixtures.passwords ?? [])],
  };

  // Evaluates the `passwordReadWhereFor` shapes (own list / global policy).
  function matchPasswordAccess(p: PasswordRow, w: Record<string, unknown>): boolean {
    const restricted = (clause: Record<string, unknown>) => {
      const r = clause['restrictedToUserIds'] as { has?: string; isEmpty?: boolean } | undefined;
      if (!r) return true;
      if (r.isEmpty) return p.restrictedToUserIds.length === 0;
      if (r.has) return p.restrictedToUserIds.includes(r.has);
      return true;
    };
    if (!restricted(w)) return false;
    const or = w['OR'] as Array<Record<string, unknown>> | undefined;
    if (or && !or.some(restricted)) return false;
    return true;
  }

  function matchOrClause(r: RelationRow, or: Array<Record<string, unknown>>): boolean {
    return or.some((clause) =>
      Object.entries(clause).every(
        ([k, v]) => (r as unknown as Record<string, unknown>)[k] === v,
      ),
    );
  }

  return {
    relation: {
      async findMany(args: {
        where: Record<string, unknown>;
        orderBy?: unknown;
        select?: { relationType?: boolean };
        distinct?: string[];
        take?: number;
      }) {
        const w = args.where;
        const matchRel = (r: RelationRow, w: Record<string, unknown>): boolean => {
          const and = w['AND'] as Array<Record<string, unknown>> | undefined;
          if (and && !and.every((sub) => matchRel(r, sub))) return false;
          if (w['companyId'] && r.companyId !== w['companyId']) return false;
          if (Array.isArray(w['OR']) && !matchOrClause(r, w['OR'] as Array<Record<string, unknown>>)) {
            return false;
          }
          for (const key of ['sourceType', 'targetType'] as const) {
            const cond = w[key] as { not?: string } | undefined;
            if (cond && typeof cond === 'object' && cond.not !== undefined && r[key] === cond.not) {
              return false;
            }
          }
          const notClause = w['NOT'] as
            | { OR: Array<{ sourceType?: string; sourceId?: { in: string[] }; targetType?: string; targetId?: { in: string[] } }> }
            | undefined;
          if (
            notClause &&
            notClause.OR.some(
              (c) =>
                (c.sourceType !== undefined && r.sourceType === c.sourceType && (c.sourceId?.in ?? []).includes(r.sourceId)) ||
                (c.targetType !== undefined && r.targetType === c.targetType && (c.targetId?.in ?? []).includes(r.targetId)),
            )
          ) {
            return false;
          }
          const rt = w['relationType'] as { contains?: string } | string | undefined;
          if (typeof rt === 'string' && r.relationType !== rt) return false;
          if (rt && typeof rt === 'object' && rt.contains) {
            if (!r.relationType.toLowerCase().includes(rt.contains.toLowerCase())) return false;
          }
          return true;
        };
        let rows = state.relations.filter((r) => matchRel(r, w));
        // Newest first for createdAt desc.
        rows = rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        if (args.select?.relationType && args.distinct) {
          const seen = new Set<string>();
          const out: { relationType: string }[] = [];
          for (const r of rows) {
            if (seen.has(r.relationType)) continue;
            seen.add(r.relationType);
            out.push({ relationType: r.relationType });
          }
          out.sort((a, b) => a.relationType.localeCompare(b.relationType));
          return args.take ? out.slice(0, args.take) : out;
        }
        return args.take ? rows.slice(0, args.take) : rows;
      },
      async findFirst(args: { where: Record<string, unknown>; select?: unknown }) {
        const w = args.where;
        return (
          state.relations.find((r) => {
            for (const [k, v] of Object.entries(w)) {
              if (v === undefined) continue;
              if ((r as unknown as Record<string, unknown>)[k] !== v) return false;
            }
            return true;
          }) ?? null
        );
      },
      async deleteMany(args: { where: Record<string, unknown> }) {
        const before = state.relations.length;
        state.relations = state.relations.filter((r) => {
          for (const [k, v] of Object.entries(args.where)) {
            if ((r as unknown as Record<string, unknown>)[k] !== v) return true;
          }
          return false;
        });
        return { count: before - state.relations.length };
      },
    },
    asset: {
      async findMany(args: { where: Record<string, unknown> }) {
        const w = args.where;
        return state.assets.filter((a) => {
          if (w['companyId'] && a.companyId !== w['companyId']) return false;
          const ids = (w['id'] as { in: string[] } | undefined)?.in;
          if (ids && !ids.includes(a.id)) return false;
          if (w['archivedAt'] === null && a.archivedAt !== null) return false;
          const arch = w['archivedAt'] as { not?: null } | null | undefined;
          if (arch && typeof arch === 'object' && arch.not === null && a.archivedAt === null) return false;
          return true;
        });
      },
      async findFirst(args: { where: Record<string, unknown> }) {
        const w = args.where;
        return (
          state.assets.find((a) => {
            if (w['id'] && a.id !== w['id']) return false;
            if (w['companyId'] && a.companyId !== w['companyId']) return false;
            if (w['archivedAt'] === null && a.archivedAt !== null) return false;
            return true;
          }) ?? null
        );
      },
    },
    article: {
      async findMany(args: { where: Record<string, unknown> }) {
        const w = args.where;
        return state.articles.filter((a) => {
          if (w['companyId'] && a.companyId !== w['companyId']) return false;
          const ids = (w['id'] as { in: string[] } | undefined)?.in;
          if (ids && !ids.includes(a.id)) return false;
          if (w['archivedAt'] === null && a.archivedAt !== null) return false;
          if (w['visibleToClients'] === true && !a.visibleToClients) return false;
          const not = w['NOT'] as { archivedAt?: null; visibleToClients?: boolean } | undefined;
          if (not && a.archivedAt === null && a.visibleToClients === not.visibleToClients) return false;
          return true;
        });
      },
      async findFirst(args: { where: Record<string, unknown> }) {
        const w = args.where;
        return (
          state.articles.find((a) => {
            if (w['id'] && a.id !== w['id']) return false;
            if (w['companyId'] && a.companyId !== w['companyId']) return false;
            if (w['archivedAt'] === null && a.archivedAt !== null) return false;
            if (w['visibleToClients'] === true && !a.visibleToClients) return false;
            return true;
          }) ?? null
        );
      },
    },
    password: {
      async findMany(args: { where: Record<string, unknown> }) {
        const w = args.where;
        return state.passwords.filter((p) => {
          if (w['companyId'] && p.companyId !== w['companyId']) return false;
          const ids = (w['id'] as { in: string[] } | undefined)?.in;
          if (ids && !ids.includes(p.id)) return false;
          if (w['archivedAt'] === null && p.archivedAt !== null) return false;
          if (w['visibleToClients'] === true && !p.visibleToClients) return false;
          const not = w['NOT'] as Record<string, unknown> | undefined;
          if (not) {
            const readable =
              (not['archivedAt'] !== null || p.archivedAt === null) &&
              (not['visibleToClients'] !== true || p.visibleToClients) &&
              matchPasswordAccess(p, not);
            if (readable) return false;
          }
          return matchPasswordAccess(p, w);
        });
      },
      async findFirst(args: { where: Record<string, unknown> }) {
        const w = args.where;
        return (
          state.passwords.find((p) => {
            if (w['id'] && p.id !== w['id']) return false;
            if (w['companyId'] && p.companyId !== w['companyId']) return false;
            if (w['archivedAt'] === null && p.archivedAt !== null) return false;
            if (w['visibleToClients'] === true && !p.visibleToClients) return false;
            return matchPasswordAccess(p, w);
          }) ?? null
        );
      },
    },
    __state: state,
  };
}

function asset(partial: Partial<AssetRow> & { id: string; companyId: string; name: string }): AssetRow {
  return {
    archivedAt: null,
    assetLayout: { name: 'Workstation', icon: 'laptop', color: '#38bdf8' },
    ...partial,
  };
}

function article(
  partial: Partial<ArticleRow> & { id: string; companyId: string; title: string },
): ArticleRow {
  return {
    excerpt: null,
    archivedAt: null,
    visibleToClients: true,
    ...partial,
  };
}

function password(
  partial: Partial<PasswordRow> & { id: string; companyId: string; name: string },
): PasswordRow {
  return {
    username: null,
    color: null,
    archivedAt: null,
    visibleToClients: false,
    restrictedToUserIds: [],
    ...partial,
  };
}

function relation(
  partial: Partial<RelationRow> & {
    id: string;
    companyId: string;
    sourceType: string;
    sourceId: string;
    targetType: string;
    targetId: string;
  },
): RelationRow {
  return {
    relationType: 'manual',
    createdBy: null,
    createdAt: new Date(),
    ...partial,
  };
}

function actor(role: UserRole = 'OPERATOR', hasPasswordAccess = true) {
  return {
    id: 'u-1',
    role,
    passwordAccess: hasPasswordAccess ? FULL_PASSWORD_ACCESS : NO_PASSWORD_ACCESS,
  };
}

describe('RelationsService.listRelated', () => {
  it('hydrates asset + article counterparts and groups them by kind', async () => {
    const prisma = makePrisma({
      relations: [
        relation({
          id: 'r-1',
          companyId: 'c-1',
          sourceType: 'Asset',
          sourceId: 'asset-root',
          targetType: 'Asset',
          targetId: 'asset-b',
          relationType: 'depends_on',
          createdAt: new Date('2026-01-01'),
        }),
        relation({
          id: 'r-2',
          companyId: 'c-1',
          sourceType: 'Article',
          sourceId: 'article-x',
          targetType: 'Asset',
          targetId: 'asset-root',
          relationType: 'manual',
          createdAt: new Date('2026-01-02'),
        }),
      ],
      assets: [
        asset({ id: 'asset-root', companyId: 'c-1', name: 'Root server' }),
        asset({ id: 'asset-b', companyId: 'c-1', name: 'DB server' }),
      ],
      articles: [
        article({ id: 'article-x', companyId: 'c-1', title: 'Runbook', excerpt: 'Steps' }),
      ],
    });
    const svc = new RelationsService(prisma as never);
    const res = await svc.listRelated({
      actor: actor(),
      companyId: 'c-1',
      entityType: 'asset',
      entityId: 'asset-root',
    });
    expect(res.totalCount).toBe(2);
    expect(res.groups.asset.map((i) => i.id)).toEqual(['asset-b']);
    expect(res.groups.article.map((i) => i.id)).toEqual(['article-x']);
    expect(res.groups.asset[0]!.direction).toBe('outgoing');
    expect(res.groups.article[0]!.direction).toBe('incoming');
    expect(res.groups.article[0]!.isFieldManaged).toBe(false); // relationType = manual
    expect(res.groups.asset[0]!.isFieldManaged).toBe(true); // relationType = depends_on
  });

  it('drops counterparts that are archived', async () => {
    const prisma = makePrisma({
      relations: [
        relation({
          id: 'r-1',
          companyId: 'c-1',
          sourceType: 'Asset',
          sourceId: 'asset-root',
          targetType: 'Asset',
          targetId: 'asset-archived',
        }),
      ],
      assets: [
        asset({ id: 'asset-root', companyId: 'c-1', name: 'Root server' }),
        asset({
          id: 'asset-archived',
          companyId: 'c-1',
          name: 'Old server',
          archivedAt: new Date('2025-01-01'),
        }),
      ],
      articles: [],
    });
    const svc = new RelationsService(prisma as never);
    const res = await svc.listRelated({
      actor: actor(),
      companyId: 'c-1',
      entityType: 'asset',
      entityId: 'asset-root',
    });
    expect(res.totalCount).toBe(0);
  });

  it('hides articles that are not visible to clients when actor is CLIENT_USER', async () => {
    const prisma = makePrisma({
      relations: [
        relation({
          id: 'r-1',
          companyId: 'c-1',
          sourceType: 'Asset',
          sourceId: 'asset-root',
          targetType: 'Article',
          targetId: 'article-public',
        }),
        relation({
          id: 'r-2',
          companyId: 'c-1',
          sourceType: 'Asset',
          sourceId: 'asset-root',
          targetType: 'Article',
          targetId: 'article-internal',
        }),
      ],
      assets: [asset({ id: 'asset-root', companyId: 'c-1', name: 'Root' })],
      articles: [
        article({
          id: 'article-public',
          companyId: 'c-1',
          title: 'Public runbook',
          visibleToClients: true,
        }),
        article({
          id: 'article-internal',
          companyId: 'c-1',
          title: 'Internal runbook',
          visibleToClients: false,
        }),
      ],
    });
    const svc = new RelationsService(prisma as never);
    const client = await svc.listRelated({
      actor: actor('CLIENT_USER'),
      companyId: 'c-1',
      entityType: 'asset',
      entityId: 'asset-root',
    });
    expect(client.groups.article.map((i) => i.id)).toEqual(['article-public']);

    const op = await svc.listRelated({
      actor: actor('OPERATOR'),
      companyId: 'c-1',
      entityType: 'asset',
      entityId: 'asset-root',
    });
    expect(op.groups.article.map((i) => i.id).sort()).toEqual([
      'article-internal',
      'article-public',
    ]);
  });

  it('hydrates password counterparts under groups.password', async () => {
    const prisma = makePrisma({
      relations: [
        relation({
          id: 'r-1',
          companyId: 'c-1',
          sourceType: 'Asset',
          sourceId: 'asset-root',
          targetType: 'Password',
          targetId: 'pw-1',
          relationType: 'manual',
        }),
      ],
      assets: [asset({ id: 'asset-root', companyId: 'c-1', name: 'Root' })],
      articles: [],
      passwords: [
        password({
          id: 'pw-1',
          companyId: 'c-1',
          name: 'Root admin',
          username: 'admin',
          color: '#fbbf24',
        }),
      ],
    });
    const svc = new RelationsService(prisma as never);
    const res = await svc.listRelated({
      actor: actor(),
      companyId: 'c-1',
      entityType: 'asset',
      entityId: 'asset-root',
    });
    expect(res.totalCount).toBe(1);
    expect(res.groups.password.map((i) => i.id)).toEqual(['pw-1']);
    const item = res.groups.password[0]!;
    expect(item.title).toBe('Root admin');
    expect(item.subtitle).toBe('admin');
    expect(item.href).toBe('/admin/companies/c-1/passwords/pw-1');
    expect(item.color).toBe('#fbbf24');
    expect(item.direction).toBe('outgoing');
  });

  it('hides passwords that are not visible to clients when actor is CLIENT_USER', async () => {
    const prisma = makePrisma({
      relations: [
        relation({
          id: 'r-1',
          companyId: 'c-1',
          sourceType: 'Asset',
          sourceId: 'asset-root',
          targetType: 'Password',
          targetId: 'pw-public',
        }),
        relation({
          id: 'r-2',
          companyId: 'c-1',
          sourceType: 'Asset',
          sourceId: 'asset-root',
          targetType: 'Password',
          targetId: 'pw-internal',
        }),
      ],
      assets: [asset({ id: 'asset-root', companyId: 'c-1', name: 'Root' })],
      articles: [],
      passwords: [
        password({
          id: 'pw-public',
          companyId: 'c-1',
          name: 'Shared portal',
          visibleToClients: true,
        }),
        password({
          id: 'pw-internal',
          companyId: 'c-1',
          name: 'Internal vault',
          visibleToClients: false,
        }),
      ],
    });
    const svc = new RelationsService(prisma as never);
    const client = await svc.listRelated({
      actor: actor('CLIENT_USER'),
      companyId: 'c-1',
      entityType: 'asset',
      entityId: 'asset-root',
    });
    expect(client.groups.password.map((i) => i.id)).toEqual(['pw-public']);

    const op = await svc.listRelated({
      actor: actor('OPERATOR'),
      companyId: 'c-1',
      entityType: 'asset',
      entityId: 'asset-root',
    });
    expect(op.groups.password.map((i) => i.id).sort()).toEqual([
      'pw-internal',
      'pw-public',
    ]);
  });

  it('hides passwords whose restrictedToUserIds excludes the actor', async () => {
    const prisma = makePrisma({
      relations: [
        relation({
          id: 'r-1',
          companyId: 'c-1',
          sourceType: 'Asset',
          sourceId: 'asset-root',
          targetType: 'Password',
          targetId: 'pw-restricted',
        }),
      ],
      assets: [asset({ id: 'asset-root', companyId: 'c-1', name: 'Root' })],
      articles: [],
      passwords: [
        password({
          id: 'pw-restricted',
          companyId: 'c-1',
          name: 'Locked',
          restrictedToUserIds: ['someone-else'],
        }),
      ],
    });
    const svc = new RelationsService(prisma as never);
    const stranger = await svc.listRelated({
      actor: actor('OPERATOR'),
      companyId: 'c-1',
      entityType: 'asset',
      entityId: 'asset-root',
    });
    expect(stranger.totalCount).toBe(0);

    // SUPER_ADMIN bypasses the allow-list (parity with PasswordsService).
    const sa = await svc.listRelated({
      actor: actor('SUPER_ADMIN'),
      companyId: 'c-1',
      entityType: 'asset',
      entityId: 'asset-root',
    });
    expect(sa.groups.password.map((i) => i.id)).toEqual(['pw-restricted']);
  });

  it('hides entries without an own list from a user outside the global policy (issue #110)', async () => {
    const prisma = makePrisma({
      relations: [
        relation({ id: 'r-1', companyId: 'c-1', sourceType: 'Asset', sourceId: 'asset-root', targetType: 'Password', targetId: 'pw-open' }),
        relation({ id: 'r-2', companyId: 'c-1', sourceType: 'Asset', sourceId: 'asset-root', targetType: 'Password', targetId: 'pw-own-list' }),
      ],
      assets: [asset({ id: 'asset-root', companyId: 'c-1', name: 'Root' })],
      articles: [],
      passwords: [
        password({ id: 'pw-open', companyId: 'c-1', name: 'Open', restrictedToUserIds: [] }),
        // An own list overrides the global policy and can grant access.
        password({ id: 'pw-own-list', companyId: 'c-1', name: 'Granted', restrictedToUserIds: ['u-1'] }),
      ],
    });
    const svc = new RelationsService(prisma as never);
    const outsider = await svc.listRelated({
      actor: actor('OPERATOR', false),
      companyId: 'c-1',
      entityType: 'asset',
      entityId: 'asset-root',
    });
    expect(outsider.groups.password.map((i) => i.id)).toEqual(['pw-own-list']);
  });

  it('returns 404 for the links of a password entry the actor cannot open', async () => {
    const prisma = makePrisma({
      relations: [
        relation({ id: 'r-1', companyId: 'c-1', sourceType: 'Password', sourceId: 'pw-hidden', targetType: 'Asset', targetId: 'asset-root' }),
      ],
      assets: [asset({ id: 'asset-root', companyId: 'c-1', name: 'Root' })],
      articles: [],
      passwords: [
        password({ id: 'pw-hidden', companyId: 'c-1', name: 'Hidden', restrictedToUserIds: ['someone-else'] }),
      ],
    });
    const svc = new RelationsService(prisma as never);
    await expect(
      svc.listRelated({ actor: actor('OPERATOR'), companyId: 'c-1', entityType: 'password', entityId: 'pw-hidden' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    const sa = await svc.listRelated({
      actor: actor('SUPER_ADMIN'),
      companyId: 'c-1',
      entityType: 'password',
      entityId: 'pw-hidden',
    });
    expect(sa.groups.asset.map((i) => i.id)).toEqual(['asset-root']);
  });

  it('returns 404 to a client for the links of an article hidden from clients or archived', async () => {
    const prisma = makePrisma({
      relations: [
        relation({ id: 'r-1', companyId: 'c-1', sourceType: 'Article', sourceId: 'article-internal', targetType: 'Asset', targetId: 'asset-root' }),
        relation({ id: 'r-2', companyId: 'c-1', sourceType: 'Article', sourceId: 'article-old', targetType: 'Asset', targetId: 'asset-root' }),
      ],
      assets: [asset({ id: 'asset-root', companyId: 'c-1', name: 'Root' })],
      articles: [
        article({ id: 'article-internal', companyId: 'c-1', title: 'Internal', visibleToClients: false }),
        article({ id: 'article-old', companyId: 'c-1', title: 'Old', visibleToClients: true, archivedAt: new Date() }),
      ],
    });
    const svc = new RelationsService(prisma as never);
    for (const id of ['article-internal', 'article-old', 'article-missing']) {
      await expect(
        svc.listRelated({ actor: actor('CLIENT_USER'), companyId: 'c-1', entityType: 'article', entityId: id }),
      ).rejects.toBeInstanceOf(NotFoundException);
    }
    const op = await svc.listRelated({
      actor: actor('OPERATOR'),
      companyId: 'c-1',
      entityType: 'article',
      entityId: 'article-internal',
    });
    expect(op.groups.asset.map((i) => i.id)).toEqual(['asset-root']);
  });

  it('never leaks counterparts from other companies', async () => {
    const prisma = makePrisma({
      relations: [
        relation({
          id: 'r-own',
          companyId: 'c-1',
          sourceType: 'Asset',
          sourceId: 'asset-root',
          targetType: 'Asset',
          targetId: 'asset-ok',
        }),
        relation({
          id: 'r-other',
          companyId: 'c-2',
          sourceType: 'Asset',
          sourceId: 'asset-root',
          targetType: 'Asset',
          targetId: 'asset-other',
        }),
      ],
      assets: [
        asset({ id: 'asset-root', companyId: 'c-1', name: 'Root' }),
        asset({ id: 'asset-ok', companyId: 'c-1', name: 'OK' }),
        asset({ id: 'asset-other', companyId: 'c-2', name: 'Other-co' }),
      ],
      articles: [],
    });
    const svc = new RelationsService(prisma as never);
    const res = await svc.listRelated({
      actor: actor(),
      companyId: 'c-1',
      entityType: 'asset',
      entityId: 'asset-root',
    });
    expect(res.groups.asset.map((i) => i.id)).toEqual(['asset-ok']);
  });
});

describe('RelationsService.listRelationTypes', () => {
  it('returns distinct labels, filtered by q', async () => {
    const prisma = makePrisma({
      relations: [
        relation({
          id: 'r-1',
          companyId: 'c-1',
          sourceType: 'Asset',
          sourceId: 'a',
          targetType: 'Asset',
          targetId: 'b',
          relationType: 'primary_user',
        }),
        relation({
          id: 'r-2',
          companyId: 'c-1',
          sourceType: 'Asset',
          sourceId: 'a',
          targetType: 'Asset',
          targetId: 'c',
          relationType: 'primary_user',
        }),
        relation({
          id: 'r-3',
          companyId: 'c-1',
          sourceType: 'Asset',
          sourceId: 'a',
          targetType: 'Asset',
          targetId: 'd',
          relationType: 'depends_on',
        }),
      ],
      assets: [],
      articles: [],
    });
    const svc = new RelationsService(prisma as never);
    expect(await svc.listRelationTypes('c-1', undefined, actor())).toEqual(['depends_on', 'primary_user']);
    expect(await svc.listRelationTypes('c-1', 'prim', actor())).toEqual(['primary_user']);
  });
});

describe('RelationsService.listRelationTypes password-link labels', () => {
  const fixtures = () =>
    makePrisma({
      relations: [
        relation({ id: 'r-a', companyId: 'c-1', sourceType: 'Asset', sourceId: 'a', targetType: 'Asset', targetId: 'b', relationType: 'depends_on' }),
        // Only ever used on a link to an internal password.
        relation({ id: 'r-p1', companyId: 'c-1', sourceType: 'Asset', sourceId: 'a', targetType: 'Password', targetId: 'pw-internal', relationType: 'ONLY-ON-HIDDEN' }),
        // Used on a hidden link AND on a visible one: stays listed.
        relation({ id: 'r-p2', companyId: 'c-1', sourceType: 'Asset', sourceId: 'a', targetType: 'Password', targetId: 'pw-internal', relationType: 'on_both' }),
        relation({ id: 'r-p3', companyId: 'c-1', sourceType: 'Password', sourceId: 'pw-visible', targetType: 'Asset', targetId: 'a', relationType: 'on_both' }),
        relation({ id: 'r-p4', companyId: 'c-1', sourceType: 'Asset', sourceId: 'a', targetType: 'Password', targetId: 'pw-visible', relationType: 'on_visible' }),
        // Restricted to someone else: hidden from staff who are not on the list.
        relation({ id: 'r-p5', companyId: 'c-1', sourceType: 'Asset', sourceId: 'a', targetType: 'Password', targetId: 'pw-restricted', relationType: 'ONLY-ON-RESTRICTED' }),
      ],
      assets: [],
      articles: [],
      passwords: [
        password({ id: 'pw-internal', companyId: 'c-1', name: 'I', visibleToClients: false }),
        password({ id: 'pw-visible', companyId: 'c-1', name: 'V', visibleToClients: true }),
        password({ id: 'pw-restricted', companyId: 'c-1', name: 'R', visibleToClients: true, restrictedToUserIds: ['someone-else'] }),
      ],
    });

  it('a client does not see labels that occur only on links to passwords they cannot open', async () => {
    const svc = new RelationsService(fixtures() as never);
    const labels = await svc.listRelationTypes('c-1', undefined, actor('CLIENT_USER'));
    // Client access follows `visibleToClients` only, so the client-visible
    // entry with a staff allow-list is still openable by a client.
    expect([...labels].sort()).toEqual(
      ['ONLY-ON-RESTRICTED', 'depends_on', 'on_both', 'on_visible'].sort(),
    );
    expect(labels).not.toContain('ONLY-ON-HIDDEN');
  });

  it('a staff member off the allow-list does not see the restricted entry labels', async () => {
    const svc = new RelationsService(fixtures() as never);
    const labels = await svc.listRelationTypes('c-1', undefined, actor('OPERATOR'));
    expect(labels).not.toContain('ONLY-ON-RESTRICTED');
    expect(labels).toEqual(expect.arrayContaining(['depends_on', 'on_both', 'on_visible', 'ONLY-ON-HIDDEN']));
  });

  it('a super admin sees every label, with no extra password lookup', async () => {
    const prisma = fixtures();
    const spy = jest.spyOn(prisma.password, 'findMany');
    const svc = new RelationsService(prisma as never);
    const labels = await svc.listRelationTypes('c-1', undefined, actor('SUPER_ADMIN'));
    expect(labels).toEqual(
      expect.arrayContaining(['ONLY-ON-HIDDEN', 'ONLY-ON-RESTRICTED', 'depends_on', 'on_both', 'on_visible']),
    );
    expect(spy).not.toHaveBeenCalled();
  });

  it('still applies the q filter together with the password filter', async () => {
    const svc = new RelationsService(fixtures() as never);
    expect(await svc.listRelationTypes('c-1', 'only', actor('CLIENT_USER'))).toEqual([
      'ONLY-ON-RESTRICTED',
    ]);
  });

  it('fails closed when too many entries are hidden to exclude by id: only non-password links are listed', async () => {
    const many = Array.from({ length: 10_001 }, (_, i) =>
      password({ id: `pw-${i}`, companyId: 'c-1', name: `P${i}`, visibleToClients: false }),
    );
    const prisma = makePrisma({
      relations: [
        relation({ id: 'r-a', companyId: 'c-1', sourceType: 'Asset', sourceId: 'a', targetType: 'Asset', targetId: 'b', relationType: 'depends_on' }),
        relation({ id: 'r-p', companyId: 'c-1', sourceType: 'Asset', sourceId: 'a', targetType: 'Password', targetId: 'pw-1', relationType: 'on_password' }),
      ],
      assets: [],
      articles: [],
      passwords: many,
    });
    const svc = new RelationsService(prisma as never);
    expect(await svc.listRelationTypes('c-1', undefined, actor('CLIENT_USER'))).toEqual(['depends_on']);
  });
});

describe('RelationsService.listRelationTypes: links to assets and articles a client cannot open', () => {
  const ARCHIVED = new Date('2026-01-01');
  const fixtures = () =>
    makePrisma({
      relations: [
        relation({ id: 'r1', companyId: 'c-1', sourceType: 'Asset', sourceId: 'a-live', targetType: 'Asset', targetId: 'a-live-2', relationType: 'on_visible_assets' }),
        relation({ id: 'r2', companyId: 'c-1', sourceType: 'Asset', sourceId: 'a-live', targetType: 'Asset', targetId: 'a-archived', relationType: 'ONLY-ON-ARCHIVED-ASSET' }),
        relation({ id: 'r3', companyId: 'c-1', sourceType: 'Asset', sourceId: 'a-live', targetType: 'Article', targetId: 'art-hidden', relationType: 'ONLY-ON-HIDDEN-ARTICLE' }),
        relation({ id: 'r4', companyId: 'c-1', sourceType: 'Article', sourceId: 'art-archived', targetType: 'Asset', targetId: 'a-live', relationType: 'ONLY-ON-ARCHIVED-ARTICLE' }),
        relation({ id: 'r5', companyId: 'c-1', sourceType: 'Asset', sourceId: 'a-live', targetType: 'Article', targetId: 'art-visible', relationType: 'on_visible_article' }),
        // Used on a hidden link and on a visible one: stays.
        relation({ id: 'r6', companyId: 'c-1', sourceType: 'Asset', sourceId: 'a-live', targetType: 'Article', targetId: 'art-hidden', relationType: 'on_both' }),
        relation({ id: 'r7', companyId: 'c-1', sourceType: 'Asset', sourceId: 'a-live', targetType: 'Asset', targetId: 'a-live-2', relationType: 'on_both' }),
        // Another company's hidden record never matters here.
      ],
      assets: [
        asset({ id: 'a-live', companyId: 'c-1', name: 'L' }),
        asset({ id: 'a-live-2', companyId: 'c-1', name: 'L2' }),
        asset({ id: 'a-archived', companyId: 'c-1', name: 'A', archivedAt: ARCHIVED }),
      ],
      articles: [
        article({ id: 'art-visible', companyId: 'c-1', title: 'V' }),
        article({ id: 'art-hidden', companyId: 'c-1', title: 'H', visibleToClients: false }),
        article({ id: 'art-archived', companyId: 'c-1', title: 'X', archivedAt: ARCHIVED }),
      ],
    });

  it('a client does not see labels that occur only on links to hidden or archived assets and articles', async () => {
    const svc = new RelationsService(fixtures() as never);
    const labels = await svc.listRelationTypes('c-1', undefined, actor('CLIENT_USER'));
    expect([...labels].sort()).toEqual(['on_both', 'on_visible_article', 'on_visible_assets']);
  });

  it('staff are unchanged: every label, and no asset or article lookup', async () => {
    const prisma = fixtures();
    const assetSpy = jest.spyOn(prisma.asset, 'findMany');
    const articleSpy = jest.spyOn(prisma.article, 'findMany');
    const svc = new RelationsService(prisma as never);
    const labels = await svc.listRelationTypes('c-1', undefined, actor('OPERATOR'));
    expect([...labels].sort()).toEqual(
      ['ONLY-ON-ARCHIVED-ARTICLE', 'ONLY-ON-ARCHIVED-ASSET', 'ONLY-ON-HIDDEN-ARTICLE', 'on_both', 'on_visible_article', 'on_visible_assets'].sort(),
    );
    expect(assetSpy).not.toHaveBeenCalled();
    expect(articleSpy).not.toHaveBeenCalled();
  });

  it('a client does not see a label that occurs only on a link to an archived password', async () => {
    const prisma = makePrisma({
      relations: [
        relation({ id: 'r1', companyId: 'c-1', sourceType: 'Asset', sourceId: 'a', targetType: 'Password', targetId: 'pw-archived', relationType: 'ONLY-ON-ARCHIVED-PW' }),
        relation({ id: 'r2', companyId: 'c-1', sourceType: 'Asset', sourceId: 'a', targetType: 'Password', targetId: 'pw-live', relationType: 'on_live_pw' }),
      ],
      assets: [asset({ id: 'a', companyId: 'c-1', name: 'A' })],
      articles: [],
      passwords: [
        password({ id: 'pw-archived', companyId: 'c-1', name: 'X', visibleToClients: true, archivedAt: ARCHIVED }),
        password({ id: 'pw-live', companyId: 'c-1', name: 'Y', visibleToClients: true }),
      ],
    });
    const svc = new RelationsService(prisma as never);
    expect(await svc.listRelationTypes('c-1', undefined, actor('CLIENT_USER'))).toEqual(['on_live_pw']);
  });

  it('fails closed per kind when the hidden ids exceed the budget', async () => {
    const many = Array.from({ length: 10_001 }, (_, i) =>
      article({ id: `art-${i}`, companyId: 'c-1', title: `T${i}`, visibleToClients: false }),
    );
    const prisma = makePrisma({
      relations: [
        relation({ id: 'r1', companyId: 'c-1', sourceType: 'Asset', sourceId: 'a', targetType: 'Asset', targetId: 'b', relationType: 'depends_on' }),
        relation({ id: 'r2', companyId: 'c-1', sourceType: 'Asset', sourceId: 'a', targetType: 'Article', targetId: 'art-visible', relationType: 'on_article' }),
      ],
      assets: [],
      articles: [...many, article({ id: 'art-visible', companyId: 'c-1', title: 'V' })],
    });
    const svc = new RelationsService(prisma as never);
    expect(await svc.listRelationTypes('c-1', undefined, actor('CLIENT_USER'))).toEqual(['depends_on']);
  });
});

describe('RelationsService.deleteById', () => {
  it('deletes a row within the company and returns its key', async () => {
    const prisma = makePrisma({
      relations: [
        relation({
          id: 'r-1',
          companyId: 'c-1',
          sourceType: 'Asset',
          sourceId: 'a',
          targetType: 'Asset',
          targetId: 'b',
        }),
      ],
      assets: [],
      articles: [],
    });
    const svc = new RelationsService(prisma as never);
    const res = await svc.deleteById('c-1', 'r-1', actor());
    expect(res?.sourceId).toBe('a');
    expect(prisma.__state.relations).toHaveLength(0);
  });

  it('returns null when the row belongs to another company', async () => {
    const prisma = makePrisma({
      relations: [
        relation({
          id: 'r-1',
          companyId: 'c-2',
          sourceType: 'Asset',
          sourceId: 'a',
          targetType: 'Asset',
          targetId: 'b',
        }),
      ],
      assets: [],
      articles: [],
    });
    const svc = new RelationsService(prisma as never);
    const res = await svc.deleteById('c-1', 'r-1', actor());
    expect(res).toBeNull();
    expect(prisma.__state.relations).toHaveLength(1);
  });
});

describe('RelationsService.assertEndpointsInCompany', () => {
  it('rejects endpoints that live in another company', async () => {
    const prisma = makePrisma({
      relations: [],
      assets: [
        asset({ id: 'asset-ok', companyId: 'c-1', name: 'OK' }),
        asset({ id: 'asset-other', companyId: 'c-2', name: 'Other-co' }),
      ],
      articles: [article({ id: 'article-ok', companyId: 'c-1', title: 'ok' })],
    });
    const svc = new RelationsService(prisma as never);
    await expect(
      svc.assertEndpointsInCompany({
        companyId: 'c-1',
        sourceType: 'asset',
        sourceId: 'asset-ok',
        targetType: 'asset',
        targetId: 'asset-other',
        actor: actor(),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    // control: same-company pair succeeds.
    await expect(
      svc.assertEndpointsInCompany({
        companyId: 'c-1',
        sourceType: 'asset',
        sourceId: 'asset-ok',
        targetType: 'article',
        targetId: 'article-ok',
        actor: actor(),
      }),
    ).resolves.toBeUndefined();
  });

  it('rejects passwords from another company / archived passwords', async () => {
    const prisma = makePrisma({
      relations: [],
      assets: [asset({ id: 'asset-ok', companyId: 'c-1', name: 'OK' })],
      articles: [],
      passwords: [
        password({ id: 'pw-ok', companyId: 'c-1', name: 'OK creds' }),
        password({ id: 'pw-other', companyId: 'c-2', name: 'Other-co creds' }),
        password({
          id: 'pw-archived',
          companyId: 'c-1',
          name: 'Old creds',
          archivedAt: new Date('2025-01-01'),
        }),
      ],
    });
    const svc = new RelationsService(prisma as never);

    await expect(
      svc.assertEndpointsInCompany({
        companyId: 'c-1',
        sourceType: 'asset',
        sourceId: 'asset-ok',
        targetType: 'password',
        targetId: 'pw-other',
        actor: actor(),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    await expect(
      svc.assertEndpointsInCompany({
        companyId: 'c-1',
        sourceType: 'asset',
        sourceId: 'asset-ok',
        targetType: 'password',
        targetId: 'pw-archived',
        actor: actor(),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    // control: in-company live password resolves.
    await expect(
      svc.assertEndpointsInCompany({
        companyId: 'c-1',
        sourceType: 'asset',
        sourceId: 'asset-ok',
        targetType: 'password',
        targetId: 'pw-ok',
        actor: actor(),
      }),
    ).resolves.toBeUndefined();
  });

  it('rejects archived endpoints', async () => {
    const prisma = makePrisma({
      relations: [],
      assets: [
        asset({ id: 'asset-ok', companyId: 'c-1', name: 'OK' }),
        asset({
          id: 'asset-archived',
          companyId: 'c-1',
          name: 'Old',
          archivedAt: new Date('2025-01-01'),
        }),
      ],
      articles: [],
    });
    const svc = new RelationsService(prisma as never);
    await expect(
      svc.assertEndpointsInCompany({
        companyId: 'c-1',
        sourceType: 'asset',
        sourceId: 'asset-ok',
        targetType: 'asset',
        targetId: 'asset-archived',
        actor: actor(),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('relation writes honour the password allow-list', () => {
  // `pw-private` is on someone else's list; `pw-mine` lists u-1.
  function fixture() {
    return makePrisma({
      relations: [
        relation({ id: 'r-private', companyId: 'c-1', sourceType: 'Asset', sourceId: 'asset-ok', targetType: 'Password', targetId: 'pw-private' }),
        relation({ id: 'r-mine', companyId: 'c-1', sourceType: 'Asset', sourceId: 'asset-ok', targetType: 'Password', targetId: 'pw-mine' }),
        relation({ id: 'r-plain', companyId: 'c-1', sourceType: 'Asset', sourceId: 'asset-ok', targetType: 'Asset', targetId: 'asset-b' }),
      ],
      assets: [asset({ id: 'asset-ok', companyId: 'c-1', name: 'OK' }), asset({ id: 'asset-b', companyId: 'c-1', name: 'B' })],
      articles: [],
      passwords: [
        password({ id: 'pw-private', companyId: 'c-1', name: 'Private', restrictedToUserIds: ['someone-else'], visibleToClients: true }),
        password({ id: 'pw-mine', companyId: 'c-1', name: 'Mine', restrictedToUserIds: ['u-1'] }),
        password({ id: 'pw-hidden', companyId: 'c-1', name: 'Hidden from clients', visibleToClients: false }),
      ],
    });
  }
  const link = (targetId: string) => ({
    companyId: 'c-1',
    sourceType: 'asset' as const,
    sourceId: 'asset-ok',
    targetType: 'password' as const,
    targetId,
  });

  it('create: refuses a password the actor is not on the list of, in the same shape as a missing one', async () => {
    const svc = new RelationsService(fixture() as never);
    const refusal = await svc
      .assertEndpointsInCompany({ ...link('pw-private'), actor: actor() })
      .catch((e: BadRequestException) => e);
    const missing = await svc
      .assertEndpointsInCompany({ ...link('pw-nonexistent'), actor: actor() })
      .catch((e: BadRequestException) => e);
    expect(refusal).toBeInstanceOf(BadRequestException);
    expect((refusal as BadRequestException).getResponse()).toMatchObject({ error: 'RelationEndpointNotFound', kind: 'password' });
    expect(Object.keys((refusal as BadRequestException).getResponse() as object)).toEqual(
      Object.keys((missing as BadRequestException).getResponse() as object),
    );
  });

  it('create: refuses a client user a password hidden from clients', async () => {
    const svc = new RelationsService(fixture() as never);
    await expect(
      svc.assertEndpointsInCompany({ ...link('pw-hidden'), actor: actor('CLIENT_USER') }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('create: accepts a password the actor is on the list of, and a super admin', async () => {
    const svc = new RelationsService(fixture() as never);
    await expect(svc.assertEndpointsInCompany({ ...link('pw-mine'), actor: actor('OPERATOR', false) })).resolves.toBeUndefined();
    await expect(svc.assertEndpointsInCompany({ ...link('pw-private'), actor: actor('SUPER_ADMIN') })).resolves.toBeUndefined();
  });

  it('delete: a relation that touches a password the actor cannot open answers as not found and stays', async () => {
    const prisma = fixture();
    const svc = new RelationsService(prisma as never);
    expect(await svc.deleteById('c-1', 'r-private', actor())).toBeNull();
    expect(prisma.__state.relations.map((r) => r.id)).toContain('r-private');
  });

  it('delete: allowed when the actor can open the password, is a super admin, or no password is involved', async () => {
    const prisma = fixture();
    const svc = new RelationsService(prisma as never);
    expect(await svc.deleteById('c-1', 'r-mine', actor('OPERATOR', false))).not.toBeNull();
    expect(await svc.deleteById('c-1', 'r-private', actor('SUPER_ADMIN'))).not.toBeNull();
    expect(await svc.deleteById('c-1', 'r-plain', actor('CLIENT_USER'))).not.toBeNull();
    expect(prisma.__state.relations).toHaveLength(0);
  });

  it('delete: a client user cannot delete a relation to a password hidden from clients', async () => {
    const prisma = makePrisma({
      relations: [relation({ id: 'r-h', companyId: 'c-1', sourceType: 'Password', sourceId: 'pw-hidden', targetType: 'Asset', targetId: 'asset-ok' })],
      assets: [asset({ id: 'asset-ok', companyId: 'c-1', name: 'OK' })],
      articles: [],
      passwords: [password({ id: 'pw-hidden', companyId: 'c-1', name: 'Hidden', visibleToClients: false })],
    });
    const svc = new RelationsService(prisma as never);
    expect(await svc.deleteById('c-1', 'r-h', actor('CLIENT_USER'))).toBeNull();
    expect(prisma.__state.relations).toHaveLength(1);
  });

  it('list: a restricted password is absent from an asset\'s items and from totalCount (read path, unchanged)', async () => {
    const svc = new RelationsService(fixture() as never);
    const out = await svc.listRelated({ actor: actor('OPERATOR', false), companyId: 'c-1', entityType: 'asset', entityId: 'asset-ok' });
    expect(out.items.map((i) => i.id).sort()).toEqual(['asset-b', 'pw-mine']);
    expect(out.totalCount).toBe(2);
  });
});
