import type { Metadata } from 'next';
import { formatDateTime } from '@weavestream/shared';
import { getEffectiveTimezone } from '@/lib/date-format';
import { requireMe } from '@/lib/server-api/auth';
import { getCompanyDetail } from '@/lib/server-api/companies';
import { throwUnlessFound } from '@/lib/server-api/core';
import { getRack } from '@/lib/server-api/racks';
import { PrintActions } from './print-actions';
import { PrintedRack } from './printed-rack';
import styles from './print.module.css';

export const metadata: Metadata = { title: 'Print rack' };

export default async function PrintRackPage({
  params,
}: {
  params: Promise<{ id: string; rackId: string }>;
}) {
  const { id, rackId } = await params;
  const [me, companyResult, rackResult] = await Promise.all([
    requireMe(),
    getCompanyDetail(id),
    getRack(id, rackId),
  ]);
  const company = throwUnlessFound(companyResult, `/companies/${id}`);
  const rack = throwUnlessFound(rackResult, `/companies/${id}/racks/${rackId}`);
  const zone = getEffectiveTimezone(me);
  return (
    <div className={styles.document}>
      <PrintActions href={`/admin/companies/${company.id}/racks/${rack.id}`} />
      <PrintedRack
        company={company.name}
        rack={rack}
        date={`${formatDateTime(new Date().toISOString(), zone)} · ${zone}`}
      />
    </div>
  );
}
