import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { PageBody, PageHeader } from '@/components/shell/page-header';
import { LinkBtn, Tag } from '@/components/ui';
import { resolvePortalCompany } from '@/lib/portal-company';
import { canViewRacks } from '@/lib/roles';
import { requireMe } from '@/lib/server-api/auth';
import { throwUnlessFound } from '@/lib/server-api/core';
import { getRack } from '@/lib/server-api/racks';
import { RackWorkspace } from '../../../../admin/companies/[id]/racks/[rackId]/rack-workspace';
import styles from '../../../../admin/companies/[id]/racks/[rackId]/rack.module.css';

export const metadata: Metadata = { title: 'Rack elevation' };

/** Read-only rack elevation for portal staff. Editing stays in the admin area. */
export default async function PortalRackPage({
  params,
  searchParams,
}: {
  params: Promise<{ companySlug: string; rackId: string }>;
  searchParams: Promise<{ placement?: string | string[] }>;
}) {
  const { companySlug, rackId } = await params;
  const me = await requireMe();
  if (!canViewRacks(me.role)) notFound();
  const company = await resolvePortalCompany(me, companySlug);
  const base = `/portal/${company.slug}`;
  const [detail, { placement }] = await Promise.all([
    getRack(company.id, rackId),
    searchParams,
  ]);
  const rack = throwUnlessFound(detail, `/companies/${company.id}/racks/${rackId}`);
  const context = [rack.site, rack.room, `${rack.height}U`, rack.description]
    .filter(Boolean)
    .join(' · ');
  const highlighted = typeof placement === 'string' ? placement : undefined;

  return (
    <>
      <PageHeader
        crumbs={[
          { label: company.name },
          { label: 'Racks', href: `${base}/racks` },
          { label: rack.name },
        ]}
        title={
          <span className={styles.row}>
            <span className={styles.clip} title={rack.name}>
              {rack.name}
            </span>
            {rack.archivedAt && <Tag tone="outline">Archived</Tag>}
          </span>
        }
        description={
          <span className={styles.clip} title={context}>
            {context}
          </span>
        }
        actions={
          <LinkBtn href={`${base}/racks/${rack.id}/print`} kind="outline" size="md">
            Print / PDF
          </LinkBtn>
        }
      />
      <PageBody>
        <RackWorkspace
          key={`${rack.id}:${highlighted ?? ''}`}
          rack={rack}
          racks={[]}
          canWrite={false}
          highlighted={highlighted}
          baseHref={base}
        />
      </PageBody>
    </>
  );
}
