'use client';

import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import type {
  BulkMappingResultDto,
  CompanyMatchSuggestionsDto,
  DriverDescriptor,
  IntegrationCompanyMappingDto,
  IntegrationDto,
} from '@weavestream/shared';
import { apiFetch } from '../../../../../lib/api';
import {
  Btn,
  Checkbox,
  DataTable,
  Dialog,
  Input,
  MenuDivider,
  MenuItem,
  MobileCardRow,
  OverflowMenu,
  Pagination,
  Tag,
  useToast,
  type DataColumn,
} from '../../../../../components/ui';
import { MappingDetailDialog } from './mapping-detail-dialog';
import { MatchToCompanyDialog } from './match-to-company-dialog';
import { removeMapping, sendBatches, type Batch, type BatchOutcome } from './mapping-requests';
import {
  COMPANIES_PER_REQUEST,
  DEFAULT_PAGE_SIZE,
  MAPPINGS_PER_REQUEST,
  PAGE_SIZES,
  UNREACHABLE,
  buildMatchedRows,
  buildUnmatchedRows,
  chipCounts,
  chunks,
  failureText,
  filterMatched,
  filterUnmatched,
  isExact,
  pageSlice,
  scoreText,
  type MatchFilter,
  type MatchedRow,
  type MatchTab,
  type UnmatchedRow,
} from './org-matching-model';

/** Long names and ids stay on the page: at most two lines, then an ellipsis. The full text is never only in a tooltip. */
const TWO_LINES: CSSProperties = {
  display: '-webkit-box',
  WebkitLineClamp: 2,
  WebkitBoxOrient: 'vertical',
  overflow: 'hidden',
  overflowWrap: 'anywhere',
  minWidth: 0,
};
const EMPTY_IDS: ReadonlySet<string> = new Set();
const TAB_ORDER: MatchTab[] = ['unmatched', 'matched'];
const TAB_LABEL: Record<MatchTab, string> = { unmatched: 'Unmatched', matched: 'Matched' };

/** Fixed outcome for a request that was not sent because one is already in flight. */
const NOT_SENT: BatchOutcome = { saved: new Set(), missed: [], failed: null, cancelled: true };

/**
 * The Organizations matching screen (drivers with `matchSuggestions`).
 * One list of upstream organizations with no mapping, a Matched list, and
 * the actions to map them. Nothing is saved until a button or menu item is
 * pressed; the API re-checks every row. Logic lives in org-matching-model.ts.
 */
export function OrgMatching({
  integration,
  mappings,
  driver,
  canManageCompanies,
  ready,
  changedAction,
}: {
  integration: IntegrationDto;
  mappings: IntegrationCompanyMappingDto[];
  driver: DriverDescriptor;
  /** Creating companies takes permission to manage them (the API checks it too). */
  canManageCompanies: boolean;
  /** Credentials ready: suggestions are read only then. */
  ready: boolean;
  /** Re-reads the mappings (router refresh). */
  changedAction: () => void;
}) {
  const toast = useToast();
  const integrationId = integration.id;
  const driverLabel = driver.label;
  const canCreateCompanies = canManageCompanies;
  const uid = useId();
  const tabRefs = useRef<Record<MatchTab, HTMLButtonElement | null>>({ unmatched: null, matched: null });
  const busy = useRef(false);

  const [tab, setTab] = useState<MatchTab>('unmatched');
  const [filter, setFilter] = useState<MatchFilter>('all');
  const [query, setQuery] = useState('');
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE);
  const [page, setPage] = useState(1);
  const [data, setData] = useState<CompanyMatchSuggestionsDto | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [pending, setPending] = useState(false);
  const [skipped, setSkipped] = useState<BulkMappingResultDto['skipped']>([]);
  /**
   * Organizations saved here, held until the mappings prop is replaced by a
   * refresh. Without it a saved organization reappears as unmatched while the
   * refresh is still in flight. Tied to the mappings array it was saved
   * against, so it stops applying the moment fresh mappings arrive.
   */
  const [justSaved, setJustSaved] = useState<{ ids: ReadonlySet<string>; base: IntegrationCompanyMappingDto[] } | null>(null);
  const [creating, setCreating] = useState<string[] | null>(null);
  const [matching, setMatching] = useState<UnmatchedRow | null>(null);
  const [editing, setEditing] = useState<IntegrationCompanyMappingDto | null>(null);

  // Read when the tab mounts (and when credentials become ready), and on each refresh.
  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    void (async () => {
      // apiFetch rethrows network failures: shown, never a stuck "Reading".
      const res = await apiFetch<CompanyMatchSuggestionsDto>(`/admin/integrations/${integrationId}/mapping-suggestions`).catch(() => null);
      if (cancelled) return;
      if (!res) {
        setLoadError(UNREACHABLE);
        return;
      }
      if (!res.ok || !res.data) {
        setLoadError(failureText(res, 'Could not load suggestions.'));
        return;
      }
      setLoadError(null);
      setData(res.data);
    })();
    return () => {
      cancelled = true;
    };
  }, [integrationId, ready, version]);

  const savedHere = justSaved && justSaved.base === mappings ? justSaved.ids : EMPTY_IDS;
  const mappedOrgIds = useMemo(() => {
    const ids = new Set(mappings.map((m) => m.externalOrgId));
    for (const id of savedHere) ids.add(id);
    return ids;
  }, [mappings, savedHere]);
  const rows = useMemo(
    () => (data ? buildUnmatchedRows(data.suggestions, data.unmatched, mappedOrgIds) : null),
    [data, mappedOrgIds],
  );
  const counts = rows ? chipCounts(rows) : null;
  const orgNames = useMemo(() => new Map((rows ?? []).map((r) => [r.externalId, r.name] as const)), [rows]);
  const matchedRows = useMemo(() => buildMatchedRows(mappings), [mappings]);

  const unmatchedList = rows ? filterUnmatched(rows, filter, query) : [];
  const unmatchedPage = pageSlice(unmatchedList, page, pageSize);
  const matchedList = filterMatched(matchedRows, query);
  const matchedPage = pageSlice(matchedList, page, pageSize);

  const selectedRows = (rows ?? []).filter((r) => selected.has(r.externalId));
  // A row flagged ambiguous (several close companies, or a review pick) is never accepted in bulk:
  // the operator accepts it one at a time, from its row menu, seeing the company there.
  const acceptable = selectedRows.filter((r) => r.best !== null && !r.ambiguous);
  const needReview = selectedRows.filter((r) => r.best !== null && r.ambiguous);
  const creatable = selectedRows.filter((r) => r.best === null);
  const exact = (rows ?? []).filter((r) => !r.ambiguous && r.best !== null && isExact(r.best));

  const selectable = (r: UnmatchedRow) => r.best !== null || canCreateCompanies;
  const pageSelectable = unmatchedPage.items.filter(selectable);
  const pageSelectedCount = pageSelectable.filter((r) => selected.has(r.externalId)).length;
  const allOnPageSelected = pageSelectable.length > 0 && pageSelectedCount === pageSelectable.length;

  function changed() {
    setVersion((v) => v + 1);
    changedAction();
  }

  // Changing what is listed clears the selection and starts again from the first page.
  // Moving between pages keeps the selection (that is how a selection spans pages).
  function changeTab(next: MatchTab) {
    setTab(next);
    setPage(1);
    setSelected(new Set());
    setSkipped([]);
  }
  function changeFilter(next: MatchFilter) {
    setFilter(next);
    setPage(1);
    setSelected(new Set());
  }
  function changeQuery(next: string) {
    setQuery(next);
    setPage(1);
    setSelected(new Set());
  }
  function changePageSize(next: number) {
    setPageSize(next);
    setPage(1);
    setSelected(new Set());
  }

  function onTabKey(event: KeyboardEvent<HTMLDivElement>) {
    const index = TAB_ORDER.indexOf(tab);
    let next: number | null = null;
    if (event.key === 'ArrowRight') next = (index + 1) % TAB_ORDER.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + TAB_ORDER.length) % TAB_ORDER.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = TAB_ORDER.length - 1;
    if (next === null) return;
    event.preventDefault();
    const target = TAB_ORDER[next]!;
    changeTab(target);
    tabRefs.current[target]?.focus();
  }

  function togglePage(on: boolean) {
    const next = new Set(selected);
    for (const r of pageSelectable) {
      if (on) next.add(r.externalId);
      else next.delete(r.externalId);
    }
    setSelected(next);
  }

  function toggleOne(id: string, on: boolean) {
    const next = new Set(selected);
    if (on) next.add(id);
    else next.delete(id);
    setSelected(next);
  }

  /**
   * Runs a request, then shows the outcome. A second press while one is in
   * flight is not sent. Busy is cleared in finally.
   */
  async function run(path: string, batches: Batch[], done: (n: number) => string): Promise<BatchOutcome> {
    if (busy.current) return NOT_SENT;
    busy.current = true;
    setPending(true);
    try {
      const outcome = await sendBatches(integrationId, path, batches);
      setSkipped(outcome.missed);
      if (outcome.saved.size > 0) {
        toast.push(done(outcome.saved.size), 'ok');
        const saved = outcome.saved;
        setJustSaved((prev) => ({
          ids: new Set([...(prev && prev.base === mappings ? prev.ids : []), ...saved]),
          base: mappings,
        }));
      }
      if (outcome.failed) toast.push(outcome.failed, 'danger');
      // What was saved leaves the selection; what was not stays selected.
      setSelected((prev) => new Set([...prev].filter((id) => !outcome.saved.has(id))));
      if (outcome.saved.size > 0 || outcome.missed.some((m) => m.reason !== outcome.failed)) changed();
      return outcome;
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  function acceptRows(list: UnmatchedRow[]) {
    const entries = list.flatMap((r) => (r.best ? [r.best] : [])).map((s) => ({
      externalOrgId: s.externalOrgId,
      companyId: s.companyId,
      // An exact match is accepted exclusive (refused if the company was mapped meanwhile);
      // a close match is accepted only because the operator picked it.
      ...(isExact(s) ? { exclusive: true } : {}),
    }));
    const batches = chunks(entries, MAPPINGS_PER_REQUEST).map((part) => ({
      orgIds: part.map((m) => m.externalOrgId),
      body: { mappings: part },
    }));
    return run('mappings/bulk', batches, (n) => `${n} ${n === 1 ? 'organization' : 'organizations'} mapped.`);
  }

  function createCompanies(ids: string[]) {
    const batches = chunks(ids, COMPANIES_PER_REQUEST).map((externalOrgIds) => ({
      orgIds: externalOrgIds,
      body: { externalOrgIds, confirm: true },
    }));
    return run('companies-from-source', batches, (n) => `${n} ${n === 1 ? 'company' : 'companies'} created and mapped.`);
  }

  async function removeMatch(mapping: IntegrationCompanyMappingDto) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    try {
      const outcome = await removeMapping(integrationId, mapping.id);
      if (outcome.status === 'cancelled') return;
      if (outcome.status === 'failed') {
        toast.push(outcome.message, 'danger');
        return;
      }
      toast.push('Mapping deleted, assets released.', 'ok');
      changed();
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  const headerCheckbox = (
    <Checkbox
      label="Select all on this page"
      labelHidden
      checked={allOnPageSelected}
      indeterminate={pageSelectedCount > 0 && !allOnPageSelected}
      onChange={togglePage}
      disabled={pending || pageSelectable.length === 0}
    />
  );

  function rowCheckbox(row: UnmatchedRow) {
    return (
      <Checkbox
        label={row.name}
        labelHidden
        checked={selected.has(row.externalId)}
        onChange={(on) => toggleOne(row.externalId, on)}
        disabled={pending}
      />
    );
  }

  function matchCell(row: UnmatchedRow) {
    const best = row.best;
    if (!best) return <span style={{ color: 'var(--muted)', fontSize: 12.5 }}>No suggestions found</span>;
    return (
      <span style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', maxWidth: '100%', minWidth: 0 }}>
        <span style={{ ...TWO_LINES, fontWeight: 500, maxWidth: 220 }}>{best.companyName}</span>
        {best.score !== undefined && <Tag tone="info">{scoreText(best.score)}</Tag>}
        {row.ambiguous && <Tag tone="warn">{row.candidateCount > 1 ? 'Multiple close matches' : 'Review'}</Tag>}
        <span style={{ ...TWO_LINES, color: 'var(--muted)', fontSize: 12, maxWidth: 200 }}>{best.reason}</span>
      </span>
    );
  }

  function unmatchedMenu(row: UnmatchedRow) {
    return (
      <OverflowMenu label={`Actions for ${row.name}`}>
        {(close) => (
          <>
            <MenuItem onClick={() => { close(); setMatching(row); }}>Match to a company...</MenuItem>
            {row.best && (
              <MenuItem disabled={pending} onClick={() => { close(); void acceptRows([row]); }}>
                Accept suggestion
              </MenuItem>
            )}
            {canCreateCompanies && (
              <MenuItem disabled={pending} onClick={() => { close(); setCreating([row.externalId]); }}>
                Create company from this
              </MenuItem>
            )}
          </>
        )}
      </OverflowMenu>
    );
  }

  function matchedMenu(row: MatchedRow) {
    return (
      <OverflowMenu label={`Actions for ${row.name}`}>
        {(close) => (
          <>
            <MenuItem onClick={() => { close(); setEditing(row.mapping); }}>Open mapping</MenuItem>
            <MenuDivider />
            <MenuItem tone="danger" disabled={pending} onClick={() => { close(); void removeMatch(row.mapping); }}>
              Remove match
            </MenuItem>
          </>
        )}
      </OverflowMenu>
    );
  }

  const unmatchedColumns: DataColumn<UnmatchedRow>[] = [
    { id: 'select', header: headerCheckbox, width: 44, render: (r) => (selectable(r) ? rowCheckbox(r) : null) },
    { id: 'id', header: 'Upstream id', width: 140, mono: true, render: (r) => <span style={TWO_LINES} title={r.externalId}>{r.externalId}</span> },
    { id: 'name', header: `${driverLabel} organization`, width: 240, render: (r) => <span style={TWO_LINES} title={r.name}>{r.name}</span> },
    { id: 'match', header: 'Match', width: 420, render: matchCell },
    { id: 'menu', header: '', width: 48, align: 'right', render: unmatchedMenu },
  ];

  const matchedColumns: DataColumn<MatchedRow>[] = [
    { id: 'id', header: 'Upstream id', width: 140, mono: true, render: (r) => <span style={TWO_LINES} title={r.externalId}>{r.externalId}</span> },
    { id: 'name', header: `${driverLabel} organization`, width: 240, render: (r) => <span style={TWO_LINES} title={r.name}>{r.name}</span> },
    {
      id: 'company',
      header: 'Weavestream company',
      width: 240,
      render: (r) => {
        const company = r.mapping.companyName ?? r.mapping.companyId.slice(0, 8);
        return <span style={TWO_LINES} title={company}>{company}</span>;
      },
    },
    {
      id: 'status',
      header: 'Status',
      width: 110,
      render: (r) => (r.mapping.enabled ? <span style={{ color: 'var(--muted)' }}>Enabled</span> : <Tag tone="warn">paused</Tag>),
    },
    { id: 'menu', header: '', width: 48, align: 'right', render: matchedMenu },
  ];

  const unmatchedEmpty = !rows
    ? null
    : rows.length === 0
      ? 'No unmatched organizations. Every organization is mapped.'
      : 'No organizations match this filter and search.';

  function unmatchedBody(): ReactNode {
    if (!ready) {
      return <p style={mutedText}>Organization suggestions load once credentials are ready.</p>;
    }
    if (loadError) {
      return (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <Tag tone="danger">{loadError}</Tag>
          <Btn size="sm" onClick={() => { setLoadError(null); setVersion((v) => v + 1); }}>
            Try again
          </Btn>
        </div>
      );
    }
    if (!rows) return <p style={mutedText}>Reading organizations from {driverLabel}…</p>;
    return (
      <>
        <p style={mutedSmall}>Exact means one organization and one company with the same name. Review the rest.</p>
        {data && !data.domainTier && <p style={mutedSmall}>{driverLabel} email domains were not compared.</p>}
        {selectedRows.length > 0 && (
          <div
            role="region"
            aria-label="Selected organizations"
            style={{
              position: 'sticky',
              bottom: 0,
              zIndex: 2,
              display: 'flex',
              gap: 8,
              flexWrap: 'wrap',
              alignItems: 'center',
              padding: '10px 12px',
              background: 'var(--panel)',
              border: '1px solid var(--line-2)',
              borderRadius: 8,
            }}
          >
            <strong style={{ fontSize: 13 }}>{selectedRows.length} selected</strong>
            {acceptable.length > 0 && (
              <Btn size="sm" kind="primary" disabled={pending} onClick={() => void acceptRows(acceptable)}>
                Accept suggested ({acceptable.length})
              </Btn>
            )}
            {needReview.length > 0 && (
              <span style={{ fontSize: 12, color: 'var(--muted)' }}>({needReview.length} need review)</span>
            )}
            {canCreateCompanies && creatable.length > 0 && (
              <Btn size="sm" disabled={pending} onClick={() => setCreating(creatable.map((r) => r.externalId))}>
                Create companies ({creatable.length})
              </Btn>
            )}
            <Btn size="sm" kind="ghost" disabled={pending} onClick={() => setSelected(new Set())}>
              Clear selection
            </Btn>
          </div>
        )}
        <DataTable
          columns={unmatchedColumns}
          rows={unmatchedPage.items}
          disableSort
          empty={unmatchedEmpty}
          renderMobileCard={(row) => (
            <>
              <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                {selectable(row) && rowCheckbox(row)}
                <span style={{ ...TWO_LINES, flex: 1, fontWeight: 500 }} title={row.name}>{row.name}</span>
                {unmatchedMenu(row)}
              </div>
              <MobileCardRow label="ID" mono>{row.externalId}</MobileCardRow>
              <MobileCardRow label="Match">{matchCell(row)}</MobileCardRow>
            </>
          )}
        />
        <Pagination
          page={unmatchedPage.page}
          pageSize={pageSize}
          total={unmatchedList.length}
          pageSizeOptions={[...PAGE_SIZES]}
          onPageChange={setPage}
          onPageSizeChange={changePageSize}
        />
      </>
    );
  }

  function matchedBody(): ReactNode {
    return (
      <>
        <DataTable
          columns={matchedColumns}
          rows={matchedPage.items}
          disableSort
          empty={matchedRows.length === 0 ? 'No organization is mapped yet.' : 'No matched organizations match this search.'}
          onRowClick={(row) => setEditing(row.mapping)}
          renderMobileCard={(row) => (
            <>
              <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                <span style={{ ...TWO_LINES, flex: 1, fontWeight: 500 }} title={row.name}>{row.name}</span>
                {matchedMenu(row)}
              </div>
              <MobileCardRow label="ID" mono>{row.externalId}</MobileCardRow>
              <MobileCardRow label="Company">{row.mapping.companyName ?? row.mapping.companyId.slice(0, 8)}</MobileCardRow>
              <MobileCardRow label="Status">{row.mapping.enabled ? 'Enabled' : <Tag tone="warn">paused</Tag>}</MobileCardRow>
            </>
          )}
        />
        <Pagination
          page={matchedPage.page}
          pageSize={pageSize}
          total={matchedList.length}
          pageSizeOptions={[...PAGE_SIZES]}
          onPageChange={setPage}
          onPageSizeChange={changePageSize}
        />
      </>
    );
  }

  const tabDomId = (id: MatchTab) => `${uid}-tab-${id}`;
  const panelDomId = (id: MatchTab) => `${uid}-panel-${id}`;
  const tabCount: Record<MatchTab, number | string> = { unmatched: counts ? counts.all : '…', matched: matchedRows.length };
  // The shown organizations are what the operator is about to act on: the names, in the dialog.
  const confirmNames = (creating ?? []).slice(0, 10);

  return (
    <section aria-label="Organization matching" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div
        role="tablist"
        aria-label="Organizations"
        onKeyDown={onTabKey}
        style={{ display: 'flex', gap: 2, padding: '6px 6px 0', boxShadow: 'inset 0 -1px 0 var(--line)', background: 'var(--panel-2)', overflowX: 'auto' }}
      >
        {TAB_ORDER.map((id) => {
          const active = tab === id;
          return (
            <button
              key={id}
              id={tabDomId(id)}
              ref={(el) => {
                tabRefs.current[id] = el;
              }}
              type="button"
              role="tab"
              aria-selected={active}
              aria-controls={panelDomId(id)}
              tabIndex={active ? 0 : -1}
              onClick={() => changeTab(id)}
              style={{
                padding: '10px 14px',
                fontSize: 13,
                fontWeight: 500,
                color: active ? 'var(--text)' : 'var(--muted)',
                background: active ? 'var(--panel)' : 'transparent',
                border: '1px solid',
                borderColor: active ? 'var(--line)' : 'transparent',
                borderBottom: active ? '1px solid var(--panel)' : 'none',
                borderRadius: '6px 6px 0 0',
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              {TAB_LABEL[id]} ({tabCount[id]})
            </button>
          );
        })}
      </div>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        {tab === 'unmatched' &&
          (
            [
              ['all', 'All', counts?.all],
              ['suggested', 'Suggested matches', counts?.suggested],
              ['none', 'No suggested matches', counts?.none],
            ] as const
          ).map(([id, label, count]) => {
            const active = filter === id;
            return (
              <button
                key={id}
                type="button"
                aria-pressed={active}
                onClick={() => changeFilter(id)}
                style={{
                  padding: '4px 10px',
                  fontSize: 12.5,
                  borderRadius: 999,
                  border: `1px solid ${active ? 'var(--accent)' : 'var(--line-2)'}`,
                  background: active ? 'var(--accent-soft)' : 'transparent',
                  color: 'var(--text)',
                  cursor: 'pointer',
                }}
              >
                {label} ({count ?? '…'})
              </button>
            );
          })}
        <span style={{ flex: 1 }} />
        {tab === 'unmatched' && (
          <Btn size="sm" kind="primary" disabled={pending || exact.length === 0} onClick={() => void acceptRows(exact)}>
            Accept all exact ({rows ? exact.length : '…'})
          </Btn>
        )}
        <Btn
          size="sm"
          disabled={pending || !ready}
          onClick={() => {
            setSkipped([]);
            changed();
          }}
        >
          Refresh
        </Btn>
      </div>

      <Input
        type="search"
        aria-label={tab === 'unmatched' ? 'Search organizations' : 'Search matched organizations'}
        placeholder="Search by organization name or id"
        value={query}
        onChange={(e) => changeQuery(e.target.value)}
        style={{ maxWidth: 380 }}
      />

      {skipped.length > 0 && (
        <Tag tone="warn" style={{ whiteSpace: 'normal', height: 'auto', padding: '8px 10px', lineHeight: 1.45 }}>
          Not saved: {skipped.slice(0, 5).map((s) => `${orgNames.get(s.externalOrgId) ?? s.externalOrgId} (${s.reason})`).join(', ')}
          {skipped.length > 5 ? ` and ${skipped.length - 5} more` : ''}
        </Tag>
      )}

      {TAB_ORDER.map((id) => (
        <div key={id} id={panelDomId(id)} role="tabpanel" aria-labelledby={tabDomId(id)} hidden={tab !== id}>
          {tab === id && (id === 'unmatched' ? unmatchedBody() : matchedBody())}
        </div>
      ))}

      {matching && (
        <MatchToCompanyDialog
          organization={{ externalId: matching.externalId, name: matching.name }}
          onClose={() => setMatching(null)}
          onSubmit={(companyId) =>
            run(
              'mappings/bulk',
              [{ orgIds: [matching.externalId], body: { mappings: [{ externalOrgId: matching.externalId, companyId }] } }],
              () => 'Organization mapped.',
            )
          }
        />
      )}

      {creating && (
        <Dialog
          open
          onClose={() => setCreating(null)}
          title={creating.length === 1 ? 'Create 1 company?' : `Create ${creating.length} companies?`}
          width={480}
          footer={
            <>
              <Btn kind="ghost" onClick={() => setCreating(null)}>Cancel</Btn>
              <Btn
                kind="primary"
                disabled={pending}
                onClick={() => {
                  const ids = creating;
                  setCreating(null);
                  void createCompanies(ids);
                }}
              >
                Create and map
              </Btn>
            </>
          }
        >
          <p style={{ margin: 0, fontSize: 13 }}>
            One Weavestream company is created for each selected {driverLabel} organization, with the same name, and mapped to it.
          </p>
          <ul style={{ margin: '10px 0 0', paddingLeft: 18, fontSize: 13, overflowWrap: 'anywhere' }}>
            {confirmNames.map((id) => (
              <li key={id}>{orgNames.get(id) ?? id}</li>
            ))}
            {creating.length > 10 && <li>and {creating.length - 10} more</li>}
          </ul>
        </Dialog>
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
            changed();
          }}
        />
      )}
    </section>
  );
}

const mutedText: CSSProperties = { margin: 0, fontSize: 13, color: 'var(--muted)' };
const mutedSmall: CSSProperties = { margin: 0, fontSize: 12, color: 'var(--muted)' };
