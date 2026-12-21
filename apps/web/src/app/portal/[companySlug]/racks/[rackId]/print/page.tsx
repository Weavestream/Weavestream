import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { formatDateTime } from '@weavestream/shared';
import { getEffectiveTimezone } from '@/lib/date-format';
import { resolvePortalCompany } from '@/lib/portal-company';
import { canViewRacks } from '@/lib/roles';
import { requireMe } from '@/lib/server-api/auth';
import { throwUnlessFound } from '@/lib/server-api/core';
import { getRack } from '@/lib/server-api/racks';
import { PrintActions } from '../../../../../admin/companies/[id]/racks/[rackId]/print/print-actions';
import { PrintedRack } from '../../../../../admin/companies/[id]/racks/[rackId]/print/printed-rack';
import styles from '../../../../../admin/companies/[id]/racks/[rackId]/print/print.module.css';

export const metadata: Metadata = { title: 'Print rack' };

export default async function PortalPrintRackPage({
  params,
}: {
  params: Promise<{ companySlug: string; rackId: string }>;
}) {
  const { companySlug, rackId } = await params;
  const me = await requireMe();
  if (!canViewRacks(me.role)) notFound();
  const company = await resolvePortalCompany(me, companySlug);
  const rack = throwUnlessFound(
    await getRack(company.id, rackId),
    `/companies/${company.id}/racks/${rackId}`,
  );
  const zone = getEffectiveTimezone(me);
  return (
    <div className={styles.document}>
      <PrintActions href={`/portal/${company.slug}/racks/${rack.id}`} />
      <PrintedRack
        company={company.name}
        rack={rack}
        date={`${formatDateTime(new Date().toISOString(), zone)} · ${zone}`}
      />
    </div>
  );
}
