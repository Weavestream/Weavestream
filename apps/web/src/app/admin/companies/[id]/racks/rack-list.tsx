'use client';

import Link from 'next/link';
import { useState } from 'react';
import { formatDateTime, type RackSummary } from '@weavestream/shared';
import { DataTable, Input, MobileCardRow, Select, Tag, type DataColumn } from '@/components/ui';

function clipped(value: string | null) {
  return (
    <span
      style={{
        display: 'block',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      }}
      title={value ?? undefined}
    >
      {value || '—'}
    </span>
  );
}

export function RackList({
  racks,
  timeZone,
  baseHref,
}: {
  racks: RackSummary[];
  timeZone: string;
  /** Company base path, admin or portal. Defaults to the admin path. */
  baseHref?: string;
}) {
  const [q, setQ] = useState('');
  const [site, setSite] = useState('');
  const [state, setState] = useState('active');
  const sites = [...new Set(racks.map((r) => r.site).filter((s): s is string => !!s))].sort();
  const matches = racks.filter(
    (r) =>
      (state === 'all' || (state === 'archived') === !!r.archivedAt) &&
      (!site || r.site === site) &&
      r.name.toLowerCase().includes(q.trim().toLowerCase()),
  );
  const href = (r: RackSummary) =>
    `${baseHref ?? `/admin/companies/${r.companyId}`}/racks/${r.id}`;
  const name = (r: RackSummary) => (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
      <Link href={href(r)} style={{ fontWeight: 500, minWidth: 0, color: 'var(--text)' }}>
        {clipped(r.name)}
      </Link>
      {r.archivedAt && <Tag tone="outline">Archived</Tag>}
    </div>
  );
  const columns: DataColumn<RackSummary>[] = [
    { id: 'name', header: 'Rack', sortValue: (r) => r.name.toLowerCase(), render: name },
    { id: 'site', header: 'Site', sortValue: (r) => r.site, render: (r) => clipped(r.site) },
    { id: 'room', header: 'Room', sortValue: (r) => r.room, render: (r) => clipped(r.room) },
    {
      id: 'height',
      header: 'Height',
      width: 88,
      sortValue: (r) => r.height,
      render: (r) => `${r.height}U`,
    },
    {
      id: 'free',
      header: 'Largest full-depth gap',
      width: 200,
      sortValue: (r) => r.largestOpening,
      render: (r) => `${r.largestOpening}U`,
    },
    {
      id: 'updated',
      header: 'Last change',
      width: 175,
      sortValue: (r) => r.updatedAt,
      render: (r) => formatDateTime(r.updatedAt, timeZone),
    },
  ];
  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', padding: 12 }}>
        <Input
          type="search"
          aria-label="Find rack by name"
          placeholder="Find rack by name…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          style={{ flex: '2 1 200px', minWidth: 0 }}
        />
        <Select
          aria-label="Site"
          value={site}
          onChange={(e) => setSite(e.target.value)}
          style={{ flex: '1 1 140px', minWidth: 0 }}
        >
          <option value="">All sites</option>
          {sites.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </Select>
        <Select
          aria-label="Archive state"
          value={state}
          onChange={(e) => setState(e.target.value)}
          style={{ flex: '0 1 145px', minWidth: 0 }}
        >
          <option value="active">Active</option>
          <option value="archived">Archived</option>
          <option value="all">All racks</option>
        </Select>
      </div>
      <DataTable
        fillHeight
        rows={matches}
        columns={columns}
        rowHref={href}
        empty={racks.length ? 'No racks match these filters.' : 'No racks yet.'}
        renderMobileCard={(r) => (
          <>
            {name(r)}
            <MobileCardRow label="Site / room">
              {clipped([r.site, r.room].filter(Boolean).join(' · '))}
            </MobileCardRow>
            <MobileCardRow label="Height">{r.height}U</MobileCardRow>
            <MobileCardRow label="Full-depth gap">{r.largestOpening}U</MobileCardRow>
            <MobileCardRow label="Last change">
              {formatDateTime(r.updatedAt, timeZone)}
            </MobileCardRow>
          </>
        )}
      />
    </div>
  );
}
