'use client';

import { useState } from 'react';
import type {
  DriverDescriptor,
  IntegrationCompanyMappingDto,
  IntegrationDto,
} from '@weavestream/shared';
import { problemMessage } from '@weavestream/shared';
import { apiFetch } from '../../../../../lib/api';
import { FormattedDateTime } from '../../../../../lib/timezone-context';
import {
  Btn,
  CheckboxOption,
  Dialog,
  Field,
  Icon,
  Select,
  Tag,
  useToast,
} from '../../../../../components/ui';

/**
 * Phase 11 — per-mapping editor (lightweight).
 *
 * After the global field-mapping refactor (D-021), this dialog only
 * controls properties that are genuinely scoped to a single
 * `IntegrationCompanyMapping`:
 *   - enabled / paused
 *   - fill the company profile (drivers that can read one)
 *   - delete (releases linked assets, never deletes)
 *
 * Layout, match keys, and field projections live globally on the
 * integration and are managed in the "Field mappings" tab.
 */
export function MappingDetailDialog({
  integration,
  mapping,
  driver = null,
  canManageCompanies = false,
  closeAction,
  changedAction,
}: {
  integration: IntegrationDto;
  mapping: IntegrationCompanyMappingDto;
  driver?: DriverDescriptor | null;
  /** The profile fill edits the company, so it takes the right to do that (the API checks it). */
  canManageCompanies?: boolean;
  closeAction: () => void;
  changedAction: () => void;
}) {
  const toast = useToast();
  const [enabled, setEnabled] = useState(mapping.enabled);
  const [profileFill, setProfileFill] = useState(mapping.profileFillEnabled);
  const canFillProfile = canManageCompanies && driver?.capabilities.companyProfile === true;
  // Client filters exist only for UniFi, and only where the Clients resource is set up.
  const showClientFilters =
    driver?.key === 'unifi' && integration.resources.some((r) => r.resourceKey === 'clients');
  const savedTypes: unknown[] = Array.isArray(mapping.filter.clientConnectionTypes)
    ? mapping.filter.clientConnectionTypes
    : [];
  const [wired, setWired] = useState(savedTypes.includes('wired'));
  const [wireless, setWireless] = useState(savedTypes.includes('wireless'));
  const [skipGuest, setSkipGuest] = useState(mapping.filter.excludeGuestClients === true);
  const [namedOnly, setNamedOnly] = useState(mapping.filter.requireClientName === true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /**
   * The mapping's whole filter blob with only the client keys replaced. The
   * PATCH replaces the blob, so keys this dialog does not own (productLines,
   * managedOnly) are carried over unchanged. An empty choice drops its key.
   */
  function clientFilterBlob(): Record<string, unknown> {
    const next: Record<string, unknown> = { ...mapping.filter };
    delete next.clientConnectionTypes;
    delete next.excludeGuestClients;
    delete next.requireClientName;
    const types: string[] = [];
    if (wired) types.push('wired');
    if (wireless) types.push('wireless');
    if (types.length > 0) next.clientConnectionTypes = types;
    if (skipGuest) next.excludeGuestClients = true;
    if (namedOnly) next.requireClientName = true;
    return next;
  }

  async function save() {
    setError(null);
    setPending(true);
    // The fill setting is sent only when changed here, so saving another
    // setting never undoes a change someone else made meanwhile.
    const res = await apiFetch(
      `/admin/integrations/${integration.id}/mappings/${mapping.id}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          enabled,
          ...(canFillProfile && profileFill !== mapping.profileFillEnabled ? { profileFillEnabled: profileFill } : {}),
          ...(showClientFilters ? { filter: clientFilterBlob() } : {}),
        }),
      },
    ).catch(() => null);
    setPending(false);
    if (!res) {
      setError('Could not reach Weavestream. Check the connection and try again.');
      return;
    }
    if (!res.ok) {
      const message = problemMessage(res.problem) ?? 'Could not save mapping.';
      setError(message);
      toast.push(message, 'danger');
      return;
    }
    toast.push('Mapping saved.', 'ok');
    changedAction();
  }

  async function destroy() {
    if (
      !window.confirm(
        `Delete this mapping?\n\nLinked assets will be released — they remain in Weavestream but lose their integration link, and future syncs into this company will skip until the mapping is recreated.`,
      )
    ) {
      return;
    }
    setPending(true);
    const res = await apiFetch(
      `/admin/integrations/${integration.id}/mappings/${mapping.id}`,
      { method: 'DELETE' },
    );
    setPending(false);
    if (!res.ok && res.status !== 204) {
      toast.push(
        problemMessage(res.problem) ?? 'Could not delete mapping.',
        'danger',
      );
      return;
    }
    toast.push('Mapping deleted, assets released.', 'ok');
    changedAction();
  }

  return (
    <Dialog
      open
      onClose={closeAction}
      title={`${mapping.externalOrgName ?? mapping.externalOrgId} → ${mapping.companyName ?? mapping.companyId.slice(0, 8)}`}
      width={520}
      footer={
        <>
          <Btn
            kind="ghost"
            icon={Icon.trash}
            onClick={destroy}
            disabled={pending}
            style={{ color: 'var(--danger)', marginRight: 'auto' }}
          >
            Delete mapping
          </Btn>
          <Btn kind="ghost" onClick={closeAction} disabled={pending}>
            Close
          </Btn>
          <Btn kind="primary" onClick={save} loading={pending}>
            Save changes
          </Btn>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
        <Field label="Status" help="Pause to skip this org during scheduled syncs.">
          <Select
            value={enabled ? 'on' : 'off'}
            onChange={(e) => setEnabled(e.target.value === 'on')}
          >
            <option value="on">Enabled — included in scheduled syncs</option>
            <option value="off">Paused — skipped until re-enabled</option>
          </Select>
        </Field>

        {canFillProfile && driver && (
          <CheckboxOption
            dense
            checked={profileFill}
            onChange={setProfileFill}
            disabled={pending}
            label={`Fill company details from ${driver.label}`}
            hint="On each sync, fills this company's phone, address and website. Details someone edited in Weavestream are never overwritten."
          />
        )}

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: '1fr 1fr',
            gap: 10,
            fontSize: 12,
            color: 'var(--muted)',
            fontFamily: 'var(--font-mono)',
          }}
        >
          <span>upstream id: {mapping.externalOrgId}</span>
          <span>company id: {mapping.companyId.slice(0, 8)}…</span>
          <span>
            updated:{' '}
            <FormattedDateTime value={mapping.updatedAt} />
          </span>
        </div>

        {showClientFilters && (
          <div role="group" aria-labelledby="client-filters-heading" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div id="client-filters-heading" style={{ fontWeight: 600 }}>Client filters</div>
            <div style={{ fontSize: 12, color: 'var(--muted)' }}>
              Apply to UniFi Clients only. Ticking a connection type keeps only that type, so VPN and other client types are dropped. A client a filter drops is archived after two full syncs at least 12 hours apart, unless a mass-removal hold stops it.
            </div>
            <CheckboxOption
              dense
              checked={wired}
              onChange={setWired}
              disabled={pending}
              label="Wired clients"
            />
            <CheckboxOption
              dense
              checked={wireless}
              onChange={setWireless}
              disabled={pending}
              label="Wireless clients"
            />
            <CheckboxOption
              dense
              checked={skipGuest}
              onChange={setSkipGuest}
              disabled={pending}
              label="Skip guest network clients"
            />
            <CheckboxOption
              dense
              checked={namedOnly}
              onChange={setNamedOnly}
              disabled={pending}
              label="Only clients with a name"
            />
          </div>
        )}

        <Tag tone="info">
          Field mappings, match keys, and target asset layout are
          configured globally for this integration. Changes there apply
          to every mapped company on the next sync.
        </Tag>

        {error && <Tag tone="danger">{error}</Tag>}
      </div>
    </Dialog>
  );
}
