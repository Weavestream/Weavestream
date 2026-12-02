'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import type {
  DriverDescriptor,
  IntegrationCompanyMappingDto,
  IntegrationDto,
} from '@weavestream/shared';
import { Btn, Icon, Tag } from '../../../../../components/ui';
import { credentialsReady } from '../integration-credentials';
import { MatchSuggestions } from './match-suggestions';
import { CreateMappingDialog } from './create-mapping-dialog';
import { MappingDetailDialog } from './mapping-detail-dialog';

/**
 * Phase 11 — organizations tab.
 *
 * Lists every `IntegrationCompanyMapping` for this integration. Each
 * row links the upstream org → Weavestream company. Layout, match
 * keys, and field mappings are configured GLOBALLY on the integration
 * (see the "Field mappings" tab); per-row config here is limited to
 * enable/disable + delete. Manual run controls live on the
 * "Credentials & schedule" tab.
 */
export function OrgsTab({
  integration,
  mappings,
  driver,
  canManageCompanies = false,
  canMapOrganizations = false,
}: {
  integration: IntegrationDto;
  mappings: IntegrationCompanyMappingDto[];
  driver: DriverDescriptor | null;
  canManageCompanies?: boolean;
  /** Full access to every company: match suggestions are offered only then. */
  canMapOrganizations?: boolean;
}) {
  const router = useRouter();
  const [createOpen, setCreateOpen] = useState(false);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestLoaded, setSuggestLoaded] = useState(false);
  const [editing, setEditing] = useState<IntegrationCompanyMappingDto | null>(null);

  // Phase 11.1 — layout / match-key / field-mappings live per resource.
  // The integration is "ready to sync" once at least one enabled
  // resource has a layout configured.
  const enabledResources = integration.resources.filter((r) => r.enabled);
  const configuredResources = enabledResources.filter(
    (r) => r.assetLayoutId && r.fieldMappingCount > 0,
  );
  const hasConfiguredResource = configuredResources.length > 0;
  const ready = credentialsReady(integration);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <h3
            style={{
              margin: 0,
              fontFamily: 'var(--font-display)',
              fontSize: 14,
              fontWeight: 600,
              letterSpacing: -0.2,
            }}
          >
            Organizations
          </h3>
          <p style={{ margin: 0, fontSize: 12.5, color: 'var(--muted)' }}>
            {driver?.oauth ? 'Every connected client tenant is listed here. ' : ''}
            Map each upstream organization to a Weavestream company.
            Mappings drive every enabled resource —{' '}
            {integration.resources.map((r) => r.resourceLabel).join(', ') ||
              'configure resources on their dedicated tabs'}
            . Layout, match keys, and field mappings are configured per
            resource.
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {driver?.capabilities.matchSuggestions && canMapOrganizations && (
            <Btn size="sm" onClick={() => {
              setSuggestOpen((open) => !open);
              setSuggestLoaded(true);
            }} disabled={!ready}>
              {suggestOpen ? 'Hide suggestions' : 'Suggest matches'}
            </Btn>
          )}
          {canMapOrganizations && (
            <Btn
              kind="primary"
              size="sm"
              icon={Icon.plus}
              onClick={() => setCreateOpen(true)}
              disabled={!ready}
            >
              Add mapping
            </Btn>
          )}
        </div>
      </header>

      {!ready && (
        <Tag tone="warn">
          {driver?.oauth
            ? 'Connect a client tenant on the Connections tab before mapping organizations.'
            : <>Add credentials in the “Credentials &amp; schedule” tab before mapping organizations.</>}
        </Tag>
      )}
      {ready && !hasConfiguredResource && (
        <Tag tone="warn">
          No resource is fully configured yet — open a resource tab to pick a
          layout and project upstream fields. Syncs run only for resources with
          at least one field mapping.
        </Tag>
      )}

      {suggestLoaded && driver && (
        // Hidden, not unmounted: showing it again reads nothing again.
        <div style={{ display: suggestOpen ? 'block' : 'none' }}>
          <MatchSuggestions integrationId={integration.id} driverLabel={driver.label} canCreateCompanies={canManageCompanies} changedAction={() => router.refresh()} />
        </div>
      )}

      {mappings.length === 0 ? (
        <div
          style={{
            padding: 32,
            border: '1px dashed var(--line-2)',
            borderRadius: 8,
            color: 'var(--muted)',
            textAlign: 'center',
            fontSize: 13,
          }}
        >
          No company mappings yet. Add one to start syncing data into a
          Weavestream company.
        </div>
      ) : (
        <div
          style={{
            border: '1px solid var(--line)',
            borderRadius: 8,
            overflow: 'hidden',
          }}
        >
          {mappings.map((m, idx) => (
            <button
              key={m.id}
              type="button"
              onClick={() => setEditing(m)}
              style={{
                display: 'flex',
                width: '100%',
                alignItems: 'center',
                gap: 12,
                padding: '12px 14px',
                background: 'transparent',
                border: 'none',
                borderTop: idx === 0 ? 'none' : '1px solid var(--line)',
                cursor: 'pointer',
                textAlign: 'left',
                color: 'var(--text)',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 2,
                  flex: 1,
                  minWidth: 0,
                }}
              >
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <strong style={{ fontSize: 13 }}>
                    {m.externalOrgName ?? m.externalOrgId}
                  </strong>
                  <Icon.chevron size={10} style={{ color: 'var(--dim)' }} />
                  <strong style={{ fontSize: 13 }}>
                    {m.companyName ?? m.companyId.slice(0, 8)}
                  </strong>
                  {!m.enabled && (
                    <Tag tone="warn">
                      paused
                    </Tag>
                  )}
                </div>
                <div
                  style={{
                    display: 'flex',
                    gap: 12,
                    fontSize: 11.5,
                    color: 'var(--dim)',
                    fontFamily: 'var(--font-mono)',
                  }}
                >
                  <span>org id: {m.externalOrgId}</span>
                  <span>company id: {m.companyId.slice(0, 8)}…</span>
                </div>
              </div>
              <Icon.chevron size={12} style={{ color: 'var(--dim)' }} />
            </button>
          ))}
        </div>
      )}

      {createOpen && (
        <CreateMappingDialog
          integrationId={integration.id}
          driver={driver}
          hasGlobalLayout={hasConfiguredResource}
          existingExternalOrgIds={mappings.map((m) => m.externalOrgId)}
          onClose={() => setCreateOpen(false)}
          onCreated={() => {
            setCreateOpen(false);
            router.refresh();
          }}
        />
      )}

      {editing && (
        <MappingDetailDialog
          integration={integration}
          mapping={editing}
          driver={driver}
          canManageCompanies={canManageCompanies}
          closeAction={() => setEditing(null)}
          changedAction={() => {
            setEditing(null);
            router.refresh();
          }}
        />
      )}
    </div>
  );
}
