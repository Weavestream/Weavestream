'use client';

import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useRouter } from 'next/navigation';
import {
  rackFits,
  rackLabel,
  rackOverlaps,
  rackUnit,
  rackUnitRange,
  type RackDetail,
  type RackFace,
  type RackPlacement,
  type RackSummary,
} from '@weavestream/shared';
import { Btn, Field, Icon, Input, Panel, Select, Tag } from '@/components/ui';
import { companyBaseHref } from '@/lib/company-crumbs';
import {
  draftFor,
  locationText,
  needsReview,
  placementColor,
  shelfContents,
  shelfSummary,
  unitStart,
  type Selection,
} from './placement';
import { PlacementSheet } from './placement-sheet';
import { RackPhotos } from './rack-photos';
import styles from './rack.module.css';

type Props = {
  rack: RackDetail;
  racks: RackSummary[];
  canWrite: boolean;
  highlighted?: string;
  /** Company base path, admin or portal. Defaults to the admin path. */
  baseHref?: string;
};

type Find = { height: number; depth: RackFace | 'both' };

export function RackWorkspace({
  rack: serverRack,
  racks,
  canWrite,
  highlighted,
  baseHref = companyBaseHref({ id: serverRack.companyId }),
}: Props) {
  const router = useRouter();
  const [saved, setSaved] = useState<RackDetail>();
  const rack = saved && saved.revision > serverRack.revision ? saved : serverRack;
  const [selection, select] = useState<Selection | null>(() =>
    highlighted && rack.placements.some((p) => p.id === highlighted)
      ? { mode: 'inspect', id: highlighted }
      : null,
  );
  const focusItem = rack.placements.find((p) => p.id === highlighted);
  const focusParent = focusItem?.parentId
    ? rack.placements.find((p) => p.id === focusItem.parentId)
    : focusItem;
  const [face, setFace] = useState<RackFace>(focusParent?.face ?? 'front');
  const [list, setList] = useState(false);
  const [find, setFind] = useState<Find | null>(null);
  const editable = canWrite && !rack.archivedAt;
  const units = rack.placements
    .filter((p) => p.bottom !== null)
    .sort((a, b) => b.bottom! - a.bottom!);
  const rails = rack.placements
    .filter((p) => p.rail)
    .sort((a, b) => a.rail!.localeCompare(b.rail!) || a.railOrder! - b.railOrder!);
  const mounted = units.filter((p) => p.kind === 'shelf');
  const probe =
    find && Number.isInteger(find.height) && find.height > 0 && find.height <= rack.height
      ? {
          height: find.height,
          face: find.depth === 'rear' ? ('rear' as const) : ('front' as const),
          fullDepth: find.depth === 'both',
        }
      : null;
  const starts = probe ? rackFits(rack.height, units, probe) : [];
  const highlightedItem = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    highlightedItem.current?.scrollIntoView?.({ block: 'center' });
  }, [highlighted]);
  function inspect(item: RackPlacement) {
    select({ mode: 'inspect', id: item.id });
  }
  function openUnit(bottom: number, side: RackFace) {
    select({
      mode: 'edit',
      initial: draftFor({
        bottom,
        height: probe?.height ?? 1,
        face: probe && !probe.fullDepth ? probe.face : side,
        fullDepth: !!probe?.fullDepth,
      }),
    });
  }

  function listEntry(p: RackPlacement) {
    const contents = p.kind === 'shelf' ? shelfContents(rack, p) : [];
    return (
      <li key={p.id}>
        <button
          type="button"
          className={styles.listButton}
          data-highlight={p.id === highlighted}
          ref={p.id === highlighted ? highlightedItem : undefined}
          style={{ borderLeft: `3px solid ${placementColor(p)}` }}
          onClick={() => inspect(p)}
        >
          <span className={styles.meta}>{locationText(rack, p)}</span>
          <span className={styles.clip} title={rackLabel(p)}>
            {rackLabel(p)}
          </span>
          {p.kind === 'reservation' && <Tag tone="warn">Reserved</Tag>}
          {needsReview(p) && <Tag tone="warn">Review</Tag>}
          {contents.length > 0 && (
            <span className={styles.meta}>View shelf · {shelfSummary(contents)}</span>
          )}
        </button>
        {contents.length > 0 && (
          <ol className={styles.positions}>
            {contents.map((child, i) => (
              <li key={i}>
                {child ? (
                  <button
                    type="button"
                    className={styles.clip}
                    title={rackLabel(child)}
                    onClick={() => inspect(child)}
                  >
                    {child.kind === 'reservation' ? 'Reserved · ' : ''}
                    {rackLabel(child)}
                    {needsReview(child) ? ' · Review' : ''}
                  </button>
                ) : (
                  'Free'
                )}
              </li>
            ))}
          </ol>
        )}
      </li>
    );
  }

  function unitCell(bottom: number, side: RackFace) {
    const unit = rackUnit(rack, bottom);
    const row = rack.height - bottom;
    const occupied = units.find(
      (p) =>
        (p.fullDepth || p.face === side) && p.bottom! <= bottom && bottom < p.bottom! + p.height!,
    );
    if (occupied) {
      if (occupied.bottom! + occupied.height! - 1 !== bottom) return null;
      const item = occupied;
      const shelf = item.kind === 'shelf';
      const children = shelf ? shelfContents(rack, item) : [];
      const preview = item.face === side ? children : [...children].reverse();
      const review = needsReview(item) || children.some((c) => c && needsReview(c));
      const label = rackLabel(item);
      const summary = shelf ? shelfSummary(children) : null;
      const active = focusParent?.id === item.id;
      const details = [
        item.kind === 'reservation' ? 'Reserved' : null,
        label,
        summary,
        review ? 'Needs review' : null,
      ]
        .filter(Boolean)
        .join(' · ');
      return (
        <button
          key={item.id}
          type="button"
          className={styles.item}
          data-kind={item.kind}
          data-highlight={active}
          ref={active && item.face === side ? highlightedItem : undefined}
          aria-label={`${side} ${rackUnitRange(rack, item)} · ${details}`}
          title={details}
          style={
            {
              gridRow: `${row} / span ${item.height}`,
              '--tone': placementColor(item),
            } as CSSProperties
          }
          onClick={() => inspect(item)}
        >
          {shelf ? (
            <>
              <span className={styles.shelfName}>
                {item.label && <span className={styles.clip}>{item.label}</span>} View shelf
              </span>
              {children.length <= 3 && (
                <span className={styles.slots}>
                  {preview.map((c, i) => (
                    <span
                      key={i}
                      className={styles.clip}
                      data-reserved={c?.kind === 'reservation'}
                      style={{ borderLeftColor: c ? placementColor(c) : undefined }}
                    >
                      {c ? (c.kind === 'reservation' ? 'Reserved' : rackLabel(c)) : 'Free'}
                    </span>
                  ))}
                </span>
              )}
              <span className={styles.compact}>{summary}</span>
            </>
          ) : (
            <>
              {item.kind === 'reservation' && <Tag tone="warn">Reserved</Tag>}
              <span className={styles.clip}>{label}</span>
            </>
          )}
          {review && <Tag tone="warn">Review</Tag>}
          {item.fullDepth && <span className={styles.depth}>Full depth</span>}
        </button>
      );
    }

    const sideMatches = probe && (probe.fullDepth || probe.face === side);
    const offset = bottom - (rack.u1AtTop && probe ? probe.height - 1 : 0);
    const fits = sideMatches && starts.includes(offset);
    const blocker =
      sideMatches && !fits && units.find((p) => rackOverlaps(p, { ...probe, bottom: offset }));
    const hint = sideMatches
      ? fits
        ? rackUnitRange(rack, { bottom: offset, height: probe.height }) + ' fits'
        : blocker
          ? 'Blocked by ' + rackLabel(blocker) + ' · ' + blocker.face
          : 'Outside rack'
      : 'Free';
    const available = editable && (!find || fits);
    const attrs = {
      className: styles.gap,
      style: { gridRow: row },
      'data-fits': !!fits,
      title: hint,
    };
    return available ? (
      <button
        key={row}
        type="button"
        {...attrs}
        aria-label={`Add at ${side} U${unit} · ${hint}`}
        onClick={() => openUnit(offset, side)}
      >
        <Icon.plus size={12} />
        <span className={styles.clip}>{fits ? hint : 'Add'}</span>
      </button>
    ) : (
      <span key={row} {...attrs}>
        <span className={styles.clip}>{hint}</span>
      </span>
    );
  }

  function elevation(side: RackFace) {
    const rows = Array.from({ length: rack.height }, (_, i) => rack.height - i - 1);
    return (
      <section className={styles.face} data-current={face === side} aria-label={side} key={side}>
        <h2>{side === 'front' ? 'Front' : 'Rear'}</h2>
        <div
          className={styles.grid}
          style={{ gridTemplateRows: `repeat(${rack.height}, var(--unit-height))` }}
        >
          {rows.map((bottom) => (
            <span
              key={'u' + bottom}
              id={`${side}-unit-${rackUnit(rack, bottom)}`}
              className={styles.number}
              style={{ gridRow: rack.height - bottom }}
            >
              U{rackUnit(rack, bottom)}
            </span>
          ))}
          {rows.map((bottom) => unitCell(bottom, side))}
        </div>
      </section>
    );
  }

  return (
    <section className={styles.workspace} aria-label="Rack contents">
      <Panel>
        {highlighted && !focusItem && (
          <p role="status">The linked placement is no longer in this rack.</p>
        )}
        <div className={styles.between}>
          <div className={styles.row}>
            <Btn
              kind={!list ? 'primary' : 'ghost'}
              icon={Icon.grid}
              aria-pressed={!list}
              onClick={() => setList(false)}
            >
              Elevation
            </Btn>
            <Btn
              kind={list ? 'primary' : 'ghost'}
              icon={Icon.list}
              aria-pressed={list}
              onClick={() => {
                setList(true);
                setFind(null);
              }}
            >
              List
            </Btn>
            <span className={styles.meta}>Largest full-depth opening · {rack.largestOpening}U</span>
          </div>
          <div className={styles.row}>
            <RackPhotos key={serverRack.id} rack={serverRack} canWrite={editable} />
            {!rack.archivedAt && (
              <Btn
                icon={Icon.search}
                kind={find ? 'primary' : 'outline'}
                aria-pressed={!!find}
                onClick={() => {
                  setList(false);
                  setFind(find ? null : { height: 1, depth: 'both' });
                }}
              >
                Find space
              </Btn>
            )}
          </div>
        </div>
        {find && (
          <div className={styles.find}>
            <div className={styles.row}>
              <Field label="Height (U)" htmlFor="find-height" style={{ width: 100 }}>
                <Input
                  type="number"
                  id="find-height"
                  min={1}
                  max={rack.height}
                  value={find.height || ''}
                  onChange={(e) => setFind({ ...find, height: Number(e.target.value) })}
                />
              </Field>
              <Field label="Mounting" htmlFor="find-depth">
                <Select
                  id="find-depth"
                  value={find.depth}
                  onChange={(e) => {
                    const depth = e.target.value as Find['depth'];
                    setFind({ ...find, depth });
                    if (depth !== 'both') setFace(depth);
                  }}
                >
                  <option value="both">Full depth</option>
                  <option value="front">Front</option>
                  <option value="rear">Rear</option>
                </Select>
              </Field>
              <span role="status">
                {probe
                  ? `${starts.length} valid ${starts.length === 1 ? 'start' : 'starts'}`
                  : `Choose 1–${rack.height}U`}
              </span>
            </div>
            {starts.length > 0 && (
              <div className={styles.row}>
                {starts.map((bottom) => (
                  <Btn
                    key={bottom}
                    kind="outline"
                    onClick={() => {
                      if (editable) openUnit(bottom, face);
                      else
                        document
                          .getElementById(`${face}-unit-${unitStart(rack, bottom, probe!.height)}`)
                          ?.scrollIntoView({ block: 'center' });
                    }}
                  >
                    {rackUnitRange(rack, { bottom, height: probe!.height })}
                  </Btn>
                ))}
              </div>
            )}
            {mounted.length > 0 && (
              <div className={styles.row}>
                <span className={styles.meta}>Shelf positions</span>
                {mounted.map((s) => (
                  <Btn key={s.id} kind="outline" onClick={() => inspect(s)}>
                    {rackUnitRange(rack, s)} · {s.face} ·{' '}
                    {shelfContents(rack, s).filter((c) => !c).length} free
                  </Btn>
                ))}
              </div>
            )}
            <span className={styles.meta}>
              Documented space only. Check clearance, weight and power on site.
            </span>
          </div>
        )}
        {list ? (
          <ol className={styles.inventory}>
            {units.length ? units.map(listEntry) : <li>No mounted equipment.</li>}
          </ol>
        ) : (
          <>
            <div className={styles.switcher}>
              {(['front', 'rear'] as const).map((s) => (
                <Btn
                  key={s}
                  kind={face === s ? 'primary' : 'ghost'}
                  aria-pressed={face === s}
                  onClick={() => setFace(s)}
                >
                  {s === 'front' ? 'Front' : 'Rear'}
                </Btn>
              ))}
            </div>
            <div className={styles.faces}>
              {elevation('front')}
              {elevation('rear')}
            </div>
          </>
        )}
      </Panel>
      {(rails.length > 0 || editable) && (
        <Panel
          title="Side rails · 0U"
          actions={
            editable && (
              <Btn
                kind="outline"
                icon={Icon.plus}
                onClick={() =>
                  select({
                    mode: 'edit',
                    initial: draftFor({
                      rail: 'left',
                      railOrder: Math.min(
                        10000,
                        Math.max(
                          0,
                          ...rails.filter((p) => p.rail === 'left').map((p) => p.railOrder!),
                        ) + 1,
                      ),
                    }),
                  })
                }
              >
                Add 0U item
              </Btn>
            )
          }
          noPad
        >
          {rails.length > 0 && <ol className={styles.inventory}>{rails.map(listEntry)}</ol>}
        </Panel>
      )}
      {selection && (
        <PlacementSheet
          rack={rack}
          racks={racks}
          selection={selection}
          canWrite={editable}
          baseHref={baseHref}
          select={select}
          close={() => select(null)}
          onSaved={(next, keep) => {
            select(keep ?? null);
            setFind(null);
            if (next.id === rack.id) setSaved(next);
            else router.push(`${baseHref}/racks/${next.id}`);
            router.refresh();
          }}
        />
      )}
    </section>
  );
}
