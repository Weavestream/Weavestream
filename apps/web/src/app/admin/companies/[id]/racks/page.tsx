import type { Metadata } from 'next';
import { PageBody, PageHeader } from '@/components/shell/page-header';
import { LayoutSwatch, Panel } from '@/components/ui';
import { companyCrumbs } from '@/lib/company-crumbs';
import { getEffectiveTimezone } from '@/lib/date-format';
import { canWriteCompany } from '@/lib/roles';
import { requireMe } from '@/lib/server-api/auth';
import { getCompanyDetail } from '@/lib/server-api/companies';
import { throwUnlessFound } from '@/lib/server-api/core';
import { listRacks } from '@/lib/server-api/racks';
import { getSettings } from '@/lib/server-api/settings';
import { buildTerm } from '@/lib/term';
import { RackActions } from './rack-actions';
import { RackList } from './rack-list';

export const metadata: Metadata = { title: 'Racks' };

export default async function RacksPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const [me, settings, companyResult, rackResult] = await Promise.all([
    requireMe(),
    getSettings(),
    getCompanyDetail(id),
    listRacks(id),
  ]);
  const company = throwUnlessFound(companyResult, `/companies/${id}`);
  const racks = throwUnlessFound(rackResult, `/companies/${id}/racks`);
  return (
    <>
      <PageHeader
        crumbs={companyCrumbs(buildTerm(settings), company, { label: 'Racks' })}
        leading={<LayoutSwatch icon="server" color="var(--accent)" size={48} />}
        title="Racks"
        actions={
          <RackActions
            companyId={company.id}
            racks={racks}
            canWrite={canWriteCompany(me, company.id)}
          />
        }
      />
      <PageBody>
        <Panel noPad fillHeight>
          <RackList racks={racks} timeZone={getEffectiveTimezone(me)} />
        </Panel>
      </PageBody>
    </>
  );
}
