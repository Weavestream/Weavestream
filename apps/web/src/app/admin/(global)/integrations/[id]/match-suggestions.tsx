'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  problemMessage,
  type BulkMappingResultDto,
  type CompanyMatchSuggestionDto,
  type CompanyMatchSuggestionsDto,
} from '@weavestream/shared';
import { apiFetch } from '../../../../../lib/api';
import { Btn, Checkbox, DataTable, Dialog, MobileCardRow, Tag, useToast, type DataColumn } from '../../../../../components/ui';

type SuggestionRow = CompanyMatchSuggestionDto & { id: string };
type UnmatchedRow = { id: string; name: string };

/** The API's per-request limit for mappings. */
const MAPPINGS_PER_REQUEST = 500;
/** Small on purpose: each company takes a source read, and a failure loses at most one answer. */
const COMPANIES_PER_REQUEST = 25;
const UNREACHABLE = 'Could not reach Weavestream. Check the connection and try again.';

/** A one-to-one match on the organization's own name: safe to accept in one press. */
const isExact = (row: SuggestionRow) => row.tier === 'name' && !row.ambiguous;

function chunks<T>(items: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
}

/** The real cause; the API's own throttle has no operator text of its own. */
function failureText(res: { status: number; problem?: unknown }, fallback: string): string {
  const text = problemMessage(res.problem);
  return res.status === 429 && (!text || /ThrottlerException|^Too Many Requests$/i.test(text))
    ? 'Too many requests. Wait a minute, then try again.'
    : (text ?? fallback);
}

/**
 * Organizations tab: suggested company matches, accepted in bulk, and
 * creating companies for organizations that match none (only after the
 * operator confirms). Nothing is mapped or created until a button here is
 * pressed; the API re-checks every row.
 */
export function MatchSuggestions({
  integrationId,
  driverLabel,
  canCreateCompanies,
  changedAction,
}: {
  integrationId: string;
  driverLabel: string;
  /** Creating companies takes permission to manage them (the API checks it too). */
  canCreateCompanies: boolean;
  changedAction: () => void;
}) {
  const toast = useToast();
  const [data, setData] = useState<CompanyMatchSuggestionsDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [pickedNew, setPickedNew] = useState<ReadonlySet<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [skipped, setSkipped] = useState<BulkMappingResultDto['skipped']>([]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      // apiFetch rethrows network failures: shown, never a stuck "Reading".
      const res = await apiFetch<CompanyMatchSuggestionsDto>(`/admin/integrations/${integrationId}/mapping-suggestions`).catch(() => null);
      if (cancelled) return;
      if (!res) {
        setError(UNREACHABLE);
        return;
      }
      if (!res.ok || !res.data) {
        setError(failureText(res, 'Could not load suggestions.'));
        return;
      }
      const { suggestions, unmatched: none } = res.data;
      // A selection that is no longer offered (mapped meanwhile) is dropped.
      const offered = new Set(suggestions.map((s) => `${s.externalOrgId}:${s.companyId}`));
      const offeredNew = new Set(none.map((o) => o.externalOrgId));
      setPicked((ids) => new Set([...ids].filter((id) => offered.has(id))));
      setPickedNew((ids) => new Set([...ids].filter((id) => offeredNew.has(id))));
      setError(null);
      setData(res.data);
    })();
    return () => {
      cancelled = true;
    };
  }, [integrationId, version]);

  const rows = useMemo<SuggestionRow[]>(
    () => (data?.suggestions ?? []).map((s) => ({ ...s, id: `${s.externalOrgId}:${s.companyId}` })),
    [data],
  );
  const unmatched = useMemo<UnmatchedRow[]>(
    () => (data?.unmatched ?? []).map((o) => ({ id: o.externalOrgId, name: o.name })),
    [data],
  );
  const exact = rows.filter(isExact);
  const orgNames = new Map([...rows.map((r) => [r.externalOrgId, r.externalOrgName] as const), ...unmatched.map((u) => [u.id, u.name] as const)]);

  function toggle(row: SuggestionRow, on: boolean) {
    const next = new Set(picked);
    // One company per organization: picking another replaces it.
    for (const other of rows) if (other.externalOrgId === row.externalOrgId) next.delete(other.id);
    if (on) next.add(row.id);
    setPicked(next);
  }

  function toggleNew(id: string, on: boolean) {
    const next = new Set(pickedNew);
    if (on) next.add(id);
    else next.delete(id);
    setPickedNew(next);
  }

  /**
   * Sends the batches in order and stops at the first that fails. What was
   * not saved stays selected, and is listed with its reason.
   */
  async function send(path: string, batches: Array<{ orgIds: string[]; body: object }>, done: (created: number) => string) {
    setPending(true);
    let failed: string | null = null;
    let cancelled = false;
    const saved = new Set<string>();
    const missed: BulkMappingResultDto['skipped'] = [];
    for (const { orgIds, body } of batches) {
      if (failed !== null || cancelled) {
        if (failed !== null) missed.push(...orgIds.map((externalOrgId) => ({ externalOrgId, reason: failed! })));
        continue;
      }
      // A network failure stops here like a refused batch: what the batches
      // before it saved is still reported.
      const res = await apiFetch<BulkMappingResultDto>(`/admin/integrations/${integrationId}/${path}`, {
        method: 'POST',
        body: JSON.stringify(body),
      }).catch(() => null);
      if (!res) {
        failed = UNREACHABLE;
        missed.push(...orgIds.map((externalOrgId) => ({ externalOrgId, reason: UNREACHABLE })));
      } else if (res.ok && res.data) {
        for (const id of res.data.createdOrgIds) saved.add(id);
        missed.push(...res.data.skipped);
      } else if (res.stepUpCancelled) {
        cancelled = true;
      } else {
        failed = failureText(res, 'Could not save the matches.');
        missed.push(...orgIds.map((externalOrgId) => ({ externalOrgId, reason: failed! })));
      }
    }
    setPending(false);
    setSkipped(missed);
    if (saved.size > 0) toast.push(done(saved.size), 'ok');
    if (failed) toast.push(failed, 'danger');
    const keep = (ids: ReadonlySet<string>, orgOf: (id: string) => string) => new Set([...ids].filter((id) => !saved.has(orgOf(id))));
    setPicked((ids) => keep(ids, (id) => rows.find((r) => r.id === id)?.externalOrgId ?? id));
    setPickedNew((ids) => keep(ids, (id) => id));
    if (saved.size > 0 || missed.some((m) => m.reason !== failed)) {
      setVersion((v) => v + 1);
      changedAction();
    }
  }

  /** `exclusive`: accepted as exact, so the API refuses a company that was mapped meanwhile. */
  const accept = (accepted: SuggestionRow[], exclusive: boolean) =>
    send(
      'mappings/bulk',
      chunks(accepted.map(({ externalOrgId, companyId }) => ({ externalOrgId, companyId, ...(exclusive ? { exclusive: true } : {}) })), MAPPINGS_PER_REQUEST).map((mappings) => ({ orgIds: mappings.map((m) => m.externalOrgId), body: { mappings } })),
      (n) => `${n} ${n === 1 ? 'organization' : 'organizations'} mapped.`,
    );

  async function createCompanies() {
    setConfirming(false);
    await send(
      'companies-from-source',
      chunks([...pickedNew], COMPANIES_PER_REQUEST).map((externalOrgIds) => ({ orgIds: externalOrgIds, body: { externalOrgIds, confirm: true } })),
      (n) => `${n} ${n === 1 ? 'company' : 'companies'} created and mapped.`,
    );
  }

  if (error) {
    return (
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <Tag tone="danger">{error}</Tag>
        <Btn size="sm" onClick={() => { setError(null); setVersion((v) => v + 1); }}>Try again</Btn>
      </div>
    );
  }
  if (!data) return <p style={{ margin: 0, fontSize: 13, color: 'var(--muted)' }}>Reading organizations from {driverLabel}…</p>;

  const pick = (row: SuggestionRow) => (
    <Checkbox label={row.externalOrgName} checked={picked.has(row.id)} onChange={(on) => toggle(row, on)} disabled={pending} />
  );
  const pickNew = (row: UnmatchedRow) => (
    <Checkbox label={row.name} checked={pickedNew.has(row.id)} onChange={(on) => toggleNew(row.id, on)} disabled={pending} />
  );
  const why = (row: SuggestionRow) => (
    <span style={{ display: 'inline-flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
      {row.reason}
      {row.ambiguous && <Tag tone="warn">review</Tag>}
    </span>
  );
  const columns: DataColumn<SuggestionRow>[] = [
    { id: 'org', header: `${driverLabel} organization`, width: 260, render: pick, sortValue: (r) => r.externalOrgName },
    { id: 'company', header: 'Weavestream company', width: 240, render: (r) => r.companyName, sortValue: (r) => r.companyName },
    { id: 'reason', header: 'Why', render: why, sortValue: (r) => r.reason },
  ];
  const unmatchedColumns: DataColumn<UnmatchedRow>[] = [
    { id: 'org', header: `${driverLabel} organization`, width: 320, render: canCreateCompanies ? pickNew : (r) => r.name, sortValue: (r) => r.name },
  ];
  const bar = { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } as const;

  return (
    <section aria-label="Suggested matches" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={bar}>
        <Btn size="sm" kind="primary" disabled={pending || exact.length === 0} onClick={() => void accept(exact, true)}>
          Accept all exact ({exact.length})
        </Btn>
        <Btn size="sm" disabled={pending || picked.size === 0} onClick={() => void accept(rows.filter((r) => picked.has(r.id)), false)}>
          Accept selected ({picked.size})
        </Btn>
        <span style={{ fontSize: 12, color: 'var(--muted)' }}>
          Exact means one organization and one company with the same name. Review the rest.
          {data.domainTier ? '' : ` ${driverLabel} email domains were not compared.`}
        </span>
      </div>
      {skipped.length > 0 && (
        <Tag tone="warn">
          Not saved: {skipped.slice(0, 5).map((s) => `${orgNames.get(s.externalOrgId) ?? s.externalOrgId} (${s.reason})`).join(', ')}
          {skipped.length > 5 ? ` and ${skipped.length - 5} more` : ''}
        </Tag>
      )}
      <DataTable
        columns={columns}
        rows={rows}
        empty="No suggestions. Map organizations one by one, or create companies below."
        renderMobileCard={(row) => (
          <>
            {pick(row)}
            <MobileCardRow label="Company">{row.companyName}</MobileCardRow>
            <MobileCardRow label="Why">{why(row)}</MobileCardRow>
          </>
        )}
      />
      {unmatched.length > 0 && (
        <>
          <div style={bar}>
            <strong style={{ fontSize: 13 }}>No matching company ({unmatched.length})</strong>
            {canCreateCompanies && (
              <>
                <Btn size="sm" disabled={pending} onClick={() => setPickedNew(new Set(pickedNew.size === unmatched.length ? [] : unmatched.map((u) => u.id)))}>
                  {pickedNew.size === unmatched.length ? 'Select none' : 'Select all'}
                </Btn>
                <Btn size="sm" disabled={pending || pickedNew.size === 0} onClick={() => setConfirming(true)}>
                  Create companies ({pickedNew.size})
                </Btn>
              </>
            )}
          </div>
          <DataTable columns={unmatchedColumns} rows={unmatched} renderMobileCard={canCreateCompanies ? pickNew : (row) => row.name} />
        </>
      )}
      {confirming && (
        <Dialog
          open
          onClose={() => setConfirming(false)}
          title={pickedNew.size === 1 ? 'Create 1 company?' : `Create ${pickedNew.size} companies?`}
          width={480}
          footer={
            <>
              <Btn kind="ghost" onClick={() => setConfirming(false)}>Cancel</Btn>
              <Btn kind="primary" onClick={() => void createCompanies()}>Create and map</Btn>
            </>
          }
        >
          <p style={{ margin: 0, fontSize: 13 }}>
            One Weavestream company is created for each selected {driverLabel} organization, with the same name, and mapped to it.
          </p>
        </Dialog>
      )}
    </section>
  );
}
