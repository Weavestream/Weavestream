import type { Metadata } from 'next';
import { PageBody, PageHeader } from '@/components/shell/page-header';
import { LinkBtn, Tag } from '@/components/ui';
import { companyBaseHref, companyCrumbs } from '@/lib/company-crumbs';
import { canWriteCompany } from '@/lib/roles';
import { requireMe } from '@/lib/server-api/auth';
import { getCompanyDetail } from '@/lib/server-api/companies';
import { throwUnlessFound } from '@/lib/server-api/core';
import { getRack, listRacks } from '@/lib/server-api/racks';
import { getSettings } from '@/lib/server-api/settings';
import { buildTerm } from '@/lib/term';
import { RackActions } from '../rack-actions';
import { RackWorkspace } from './rack-workspace';
import styles from './rack.module.css';

export const metadata: Metadata = { title: 'Rack elevation' };

export default async function RackPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; rackId: string }>;
  searchParams: Promise<{ placement?: string | string[] }>;
}) {
  const { id: companyId, rackId } = await params;
  const me = await requireMe();
  const [settings, companyResult, detail, list, { placement }] = await Promise.all([
    getSettings(),
    getCompanyDetail(companyId),
    getRack(companyId, rackId),
    listRacks(companyId),
    searchParams,
  ]);
  const company = throwUnlessFound(companyResult, `/companies/${companyId}`);
  const base = `${companyBaseHref(company)}/racks`;
  const rack = throwUnlessFound(detail, `${base}/${rackId}`);
  const racks = throwUnlessFound(list, base);
  const canWrite = canWriteCompany(me, company.id);
  const context = [rack.site, rack.room, `${rack.height}U`, rack.description]
    .filter(Boolean)
    .join(' · ');
  const highlighted = typeof placement === 'string' ? placement : undefined;

  return (
    <>
      <PageHeader
        crumbs={companyCrumbs(
          buildTerm(settings),
          company,
          { label: 'Racks', href: base },
          { label: rack.name },
        )}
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
          <>
            <LinkBtn href={`${base}/${rack.id}/print`} kind="outline" size="md">
              Print / PDF
            </LinkBtn>
            <RackActions companyId={company.id} rack={rack} racks={racks} canWrite={canWrite} />
          </>
        }
      />
      <PageBody>
        <RackWorkspace
          key={`${rack.id}:${highlighted ?? ''}`}
          rack={rack}
          racks={racks}
          canWrite={canWrite}
          highlighted={highlighted}
        />
      </PageBody>
    </>
  );
}
