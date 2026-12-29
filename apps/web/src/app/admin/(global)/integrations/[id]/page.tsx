import { redirect } from 'next/navigation';
import type {
  CloudflareDomainSyncRunDto,
  CloudflareIpListDto,
  DriverDescriptor,
  IntegrationCompanyMappingDto,
  IntegrationDifferencesPage,
  IntegrationDto,
  IntegrationSyncHoldDto,
  IntegrationSyncRunDto,
} from '@weavestream/shared';
import { requireMe, type Me } from '../../../../../lib/server-api/auth';
import {
  serverApiFetch,
  throwUnlessFound,
} from '../../../../../lib/server-api/core';
import { hasCapability } from '../../../../../lib/roles';
import { PageBody, PageHeader } from '../../../../../components/shell/page-header';
import { ErrorBanner, Panel } from '../../../../../components/ui';
import { IntegrationTabs } from './integration-tabs';
import { SecurityIntegrationTabs } from './cloudflare/security-integration-tabs';
import { SyncHoldsBanner } from './sync-holds-banner';

/**
 * Phase 11 — integration detail.
 *
 * Four tabs (rendered client-side via local URL hash):
 *   1. Credentials & schedule (status, name, secret rotation, cron).
 *   2. Field mappings (GLOBAL: layout + match keys + projections).
 *   3. Organizations (per-company mappings — enable/disable, delete).
 *   4. Runs (sync run history with totals + conflicts).
 *
 * Gated on `INTEGRATION_MANAGE`; SUPER_ADMIN holds it implicitly.
 */
export default async function IntegrationDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const { id } = await params;
  const sp = await searchParams;
  const me = await requireMe();
  if (!hasCapability(me, 'INTEGRATION_MANAGE')) redirect('/admin');

  const [intRes, driversRes] = await Promise.all([
    serverApiFetch<IntegrationDto>(`/admin/integrations/${id}`),
    serverApiFetch<{ drivers: DriverDescriptor[] }>(
      '/admin/integrations/drivers',
    ),
  ]);

  const integration = throwUnlessFound(intRes, `/admin/integrations/${id}`);
  // A failed driver lookup is "unknown", not "no driver": without the
  // descriptor the tabs would guess the integration's kind and capabilities.
  if (!driversRes.ok || !driversRes.data) {
    return (
      <>
        <PageHeader
          crumbs={[
            { label: 'Admin', href: '/admin' },
            { label: 'Integrations', href: '/admin/integrations' },
            { label: integration.name },
          ]}
          title={integration.name}
        />
        <PageBody>
          <ErrorBanner
            title="This integration could not be loaded"
            detail="Weavestream could not read the list of integration drivers. Reload the page to try again."
          />
        </PageBody>
      </>
    );
  }
  const drivers = driversRes.data.drivers;
  const driver = drivers.find((d) => d.key === integration.driver) ?? null;
  const kind = driver?.capabilities.kind ?? 'pull';

  // Every driver has a run history (Cloudflare's runs are its domain
  // syncs). Asset-import drivers also fetch the per-tenant mappings;
  // security drivers (Cloudflare) instead need the registered lists.
  // Splitting the rest by kind avoids hitting endpoints that 400 for
  // the wrong driver shape.
  const [mappingsRes, runsRes, cfListsRes, cfDomainSyncRes, holdsRes] = await Promise.all([
    kind === 'pull'
      ? serverApiFetch<IntegrationCompanyMappingDto[]>(
          `/admin/integrations/${id}/mappings`,
        )
      : Promise.resolve({ data: [] as IntegrationCompanyMappingDto[] }),
    serverApiFetch<IntegrationSyncRunDto[]>(`/admin/integrations/${id}/runs`),
    kind === 'security'
      ? serverApiFetch<CloudflareIpListDto[]>(
          `/admin/integrations/${id}/cloudflare/lists`,
        )
      : Promise.resolve({ data: [] as CloudflareIpListDto[] }),
    kind === 'security'
      ? serverApiFetch<{ run: CloudflareDomainSyncRunDto | null }>(
          `/admin/integrations/${id}/cloudflare/domains/sync`,
        )
      : Promise.resolve({ data: { run: null } }),
    // Sync holds (records missing, a field no longer sent, an unknown
    // source schema version): asset-import
    // drivers only. The page itself requires INTEGRATION_MANAGE, which the
    // endpoint checks again.
    kind === 'pull'
      ? serverApiFetch<IntegrationSyncHoldDto[]>(`/admin/integrations/${id}/holds`)
      : Promise.resolve({ data: [] as IntegrationSyncHoldDto[] }),
  ]);

  // Badge count for the Differences tab: the first page carries the total.
  const differencesRes = (driver?.resources ?? []).some((r) => (r.standardFields?.length ?? 0) > 0)
    ? await serverApiFetch<IntegrationDifferencesPage>(`/admin/integrations/${id}/differences?limit=1`)
    : null;
  const mappings = mappingsRes.data ?? [];
  const runs = runsRes.data ?? [];
  const cloudflareLists = cfListsRes.data ?? [];
  const domainSyncRun = cfDomainSyncRes.data?.run ?? null;
  const holds = holdsRes.data ?? [];
  const sourceLabel = driver?.label ?? integration.driver;

  return (
    <>
      <PageHeader
        crumbs={[
          { label: 'Admin', href: '/admin' },
          { label: 'Integrations', href: '/admin/integrations' },
          { label: integration.name },
        ]}
        title={integration.name}
        description={
          driver?.description ??
          `Driver: ${integration.driver}. Manage credentials below.`
        }
      />
      <PageBody>
        <SyncHoldsBanner holds={holds} sourceLabel={sourceLabel} />
        <Panel noPad>
          {kind === 'security' ? (
            <SecurityIntegrationTabs
              initialTab={sp.tab ?? 'creds'}
              integration={integration}
              driver={driver}
              cloudflareLists={cloudflareLists}
              domainSyncRun={domainSyncRun}
              runs={runs}
            />
          ) : (
            <IntegrationTabs
              initialTab={sp.tab ?? ''}
              integration={integration}
              mappings={mappings}
              runs={runs}
              driver={driver}
              canManageLayouts={hasCapability(me, 'LAYOUT_MANAGE')}
              canManageCompanies={hasCapability(me, 'COMPANY_MANAGE')}
              canMapOrganizations={canMapEveryCompany(me)}
              differenceCount={differencesRes?.data?.total ?? null}
              syncHoldCount={holds.length}
            />
          )}
        </Panel>
      </PageBody>
    </>
  );
}

/**
 * The rule the API applies to new mappings (`assertEveryCompany` write):
 * full access to every company. A membership overrides the global level
 * for its company, so one read-only membership rules it out.
 */
function canMapEveryCompany(me: Me): boolean {
  if (me.role === 'SUPER_ADMIN') return true;
  if (me.globalAccess !== 'FULL') return false;
  const now = Date.now();
  return !me.memberships.some((m) => m.role !== 'FULL' && (m.expiresAt === null || Date.parse(m.expiresAt) > now));
}
