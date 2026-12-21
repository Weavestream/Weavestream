import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { PageBody, PageHeader } from '@/components/shell/page-header';
import { LayoutSwatch, Panel } from '@/components/ui';
import { getEffectiveTimezone } from '@/lib/date-format';
import { resolvePortalCompany } from '@/lib/portal-company';
import { canViewRacks } from '@/lib/roles';
import { requireMe } from '@/lib/server-api/auth';
import { throwUnlessFound } from '@/lib/server-api/core';
import { listRacks } from '@/lib/server-api/racks';
import { RackList } from '../../../admin/companies/[id]/racks/rack-list';

export const metadata: Metadata = { title: 'Racks' };

/**
 * Read-only rack list for staff who work in the portal (contractors and
 * operators with per-company memberships only). Client users never see
 * racks: the page 404s for them, and the API refuses them anyway.
 */
export default async function PortalRacksPage({
  params,
}: {
  params: Promise<{ companySlug: string }>;
}) {
  const { companySlug } = await params;
  const me = await requireMe();
  if (!canViewRacks(me.role)) notFound();
  const company = await resolvePortalCompany(me, companySlug);
  const racks = throwUnlessFound(
    await listRacks(company.id),
    `/companies/${company.id}/racks`,
  );
  return (
    <>
      <PageHeader
        crumbs={[{ label: company.name }, { label: 'Racks' }]}
        leading={<LayoutSwatch icon="server" color="var(--accent)" size={48} />}
        title="Racks"
      />
      <PageBody>
        <Panel noPad fillHeight>
          <RackList
            racks={racks}
            timeZone={getEffectiveTimezone(me)}
            baseHref={`/portal/${company.slug}`}
          />
        </Panel>
      </PageBody>
    </>
  );
}
