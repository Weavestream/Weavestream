import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Prisma } from '@prisma/client';
import { FULL_PASSWORD_ACCESS } from '../passwords/password-access-policy.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { RelationsService } from './relations.service.js';

/**
 * Links written by an ASSET_REFERENCE field, against real Postgres:
 *   - the backfill of migration 0105 (`relations.asset_field_id`) on legacy
 *     rows. The SQL is the migration's own DO block, read from the file;
 *   - a field rename, then a save, then a clear.
 *
 * Each case runs in one transaction that is rolled back, so nothing stays
 * behind (audit rows are append-only).
 *
 * Opt-in via `WEAVESTREAM_RUN_DB_INTEGRATION_TESTS=1`. Run locally, on a
 * throwaway database, with:
 *   WEAVESTREAM_RUN_DB_INTEGRATION_TESTS=1 pnpm --filter @weavestream/api test relations.field-links.db
 */
const describeIfDb =
  process.env.WEAVESTREAM_RUN_DB_INTEGRATION_TESTS === '1' ? describe : describe.skip;

const MIGRATION = join(
  __dirname,
  '../../../../packages/db/prisma/migrations/0105_relation_asset_field/migration.sql',
);

function backfillSql(): string {
  const match = /DO \$\$[\s\S]*?END \$\$;/.exec(readFileSync(MIGRATION, 'utf8'));
  if (!match) throw new Error('migration 0105 has no DO block');
  return match[0];
}

class Rollback extends Error {}

describeIfDb('links written by a reference field (DB integration)', () => {
  const prisma = new PrismaService();
  beforeAll(() => prisma.$connect());
  afterAll(() => prisma.$disconnect());

  async function rolledBack(run: (tx: Prisma.TransactionClient) => Promise<void>) {
    await prisma
      .$transaction(
        async (tx) => {
          await run(tx);
          throw new Rollback();
        },
        { timeout: 30_000 },
      )
      .catch((err: unknown) => {
        if (!(err instanceof Rollback)) throw err;
      });
  }

  type FieldSeed = { slug: string; relationType?: string; hidden?: boolean; removed?: boolean };

  async function seed<K extends string>(tx: Prisma.TransactionClient, fieldSeeds: Record<K, FieldSeed>) {
    const companyId = randomUUID();
    const layoutId = randomUUID();
    await tx.company.create({ data: { id: companyId, name: 'Links spec', slug: companyId } });
    await tx.assetLayout.create({
      data: { id: layoutId, name: 'Links spec', slug: layoutId, icon: 'dns', color: '#123456' },
    });
    const fields = {} as Record<K, string>;
    for (const [position, key] of (Object.keys(fieldSeeds) as K[]).entries()) {
      const f = fieldSeeds[key];
      fields[key] = randomUUID();
      await tx.assetField.create({
        data: {
          id: fields[key],
          assetLayoutId: layoutId,
          name: key,
          slug: f.slug,
          fieldType: 'ASSET_REFERENCE',
          position,
          visibleToClients: !f.hidden,
          archivedAt: f.removed ? new Date() : null,
          options: f.relationType ? { relationType: f.relationType } : {},
        },
      });
    }
    const asset = async () => {
      const id = randomUUID();
      await tx.asset.create({ data: { id, companyId, assetLayoutId: layoutId, name: 'Asset' } });
      return id;
    };
    return { companyId, fields, source: await asset(), asset };
  }

  it('the backfill names the field of each link a field wrote, and leaves the others', async () => {
    await rolledBack(async (tx) => {
      const { companyId, fields, source, asset } = await seed(tx, {
        plain: { slug: 'plain' },
        labelled: { slug: 'labelled', relationType: 'backs_up' },
        renamed: { slug: 'new_slug', hidden: true },
        relabelled: { slug: 'relabelled', relationType: 'new_label' },
        unaudited: { slug: 'unaudited_new', hidden: true },
        removed: { slug: 'reused', removed: true },
        reuser: { slug: 'reused' },
        // A visible field was renamed, then a hidden field took its old slug.
        moved: { slug: 'moved_new' },
        taker: { slug: 'moved_old', hidden: true },
      });
      const audit = (action: string, entityType: string, entityId: string, before: object) =>
        tx.auditLog.create({ data: { action, entityType, entityId, before } });
      await audit('layout.field.updated', 'AssetField', fields.renamed, { slug: 'old_slug' });
      await audit('layout.field.updated', 'AssetField', fields.moved, { slug: 'moved_old' });
      await audit('layout.field.updated', 'AssetField', fields.relabelled, {
        slug: 'relabelled',
        options: { relationType: 'old_label' },
      });

      const held: Record<string, string[]> = {};
      const expected: Record<string, string | null> = {};
      const ids: Record<string, string> = {};
      const link = async (
        name: string,
        relationType: string,
        owner: string | null,
        opts: { heldBy?: string; audited?: string; targetType?: string; addedAgain?: boolean } = {},
      ) => {
        const targetId = await asset();
        ids[name] = randomUUID();
        expected[name] = owner;
        await tx.relation.create({
          data: {
            id: ids[name], companyId, sourceType: 'Asset', sourceId: source,
            targetType: opts.targetType ?? 'Asset', targetId, relationType,
            // Written long before its `relation.create` audit row.
            ...(opts.addedAgain ? { createdAt: new Date(Date.now() - 86_400_000) } : {}),
          },
        });
        if (opts.heldBy) (held[opts.heldBy] ??= []).push(targetId);
        const audited = opts.addedAgain ? 'relation.create' : opts.audited;
        if (audited) await audit(audited, 'Relation', ids[name]!, {});
      };
      await link('held', 'plain', fields.plain, { heldBy: fields.plain });
      await link('heldByLabel', 'backs_up', fields.labelled, { heldBy: fields.labelled });
      // A person added a link that the field had already made.
      await link('heldAddedAgain', 'plain', fields.plain, { heldBy: fields.plain, addedAgain: true });
      await link('renamedAddedAgain', 'old_slug', fields.renamed, { heldBy: fields.renamed, addedAgain: true });
      await link('renamedHeld', 'old_slug', fields.renamed, { heldBy: fields.renamed });
      await link('renamedCleared', 'old_slug', fields.renamed);
      await link('relabelledCleared', 'old_label', fields.relabelled);
      await link('renamedWithoutAudit', 'unaudited_old', fields.unaudited, { heldBy: fields.unaudited });
      await link('removedField', 'reused', fields.removed);
      await link('reusedLabel', 'reused', fields.reuser, { heldBy: fields.reuser });
      await link('movedHeld', 'moved_old', fields.moved, { heldBy: fields.moved });
      await link('movedUnclear', 'moved_old', fields.taker);
      // Made by a person or an integration, or not known to be a field's.
      await link('manual', 'manual', null, { heldBy: fields.plain });
      await link('customLabel', 'depends_on', null, { heldBy: fields.plain, audited: 'relation.create' });
      await link('byHandWithFieldLabel', 'plain', null, { audited: 'relation.create' });
      await link('byHandAndHeld', 'plain', null, { heldBy: fields.plain, audited: 'relation.create' });
      await link('integration', 'plain', null, { audited: 'integration.relation.created' });
      await link('unknown', 'something', null);
      await link('toArticle', 'plain', null, { targetType: 'Article' });

      for (const [assetFieldId, value] of Object.entries(held)) {
        await tx.assetFieldValue.create({ data: { companyId, assetId: source, assetFieldId, value } });
      }

      await tx.$executeRawUnsafe(backfillSql());

      const rows = await tx.relation.findMany({ where: { companyId } });
      const byId = new Map(rows.map((r) => [r.id, r.assetFieldId]));
      expect(Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, byId.get(id)]))).toEqual(expected);
    });
  });

  it('a renamed field leaves no outdated link, and a client never sees it', async () => {
    await rolledBack(async (tx) => {
      const { companyId, fields, source, asset } = await seed(tx, { ref: { slug: 'old_slug', hidden: true } });
      const target = await asset();
      const service = new RelationsService(tx as never);
      const save = (relationType: string, targetIds: string[]) =>
        service.replaceForField({
          companyId, sourceType: 'Asset', sourceId: source, targetType: 'Asset',
          relationType, assetFieldId: fields.ref, targetIds, actorId: null, tx,
        });
      const labels = async (role: 'CLIENT_USER' | 'OPERATOR') => {
        const res = await service.listRelated({
          actor: { id: randomUUID(), role, passwordAccess: FULL_PASSWORD_ACCESS },
          companyId, entityType: 'asset', entityId: target,
        });
        return res.items.map((i) => i.relationType);
      };

      await save('old_slug', [target]);
      await tx.assetField.update({ where: { id: fields.ref }, data: { slug: 'new_slug' } });
      expect(await labels('OPERATOR')).toEqual(['old_slug']);
      expect(await labels('CLIENT_USER')).toEqual([]);

      await save('new_slug', [target]);
      expect(await labels('OPERATOR')).toEqual(['new_slug']);

      await save('new_slug', []);
      expect(await labels('OPERATOR')).toEqual([]);
      expect(await labels('CLIENT_USER')).toEqual([]);
    });
  });
});
