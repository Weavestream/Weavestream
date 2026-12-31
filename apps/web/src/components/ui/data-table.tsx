'use client';

import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useRouter } from 'next/navigation';
import { useIsMobile } from '../../lib/hooks/use-is-mobile';

/**
 * Guard against XSS via attacker-controlled `rowHref` return values.
 *
 * `DataTable` navigates on row click using the string returned from the
 * caller-provided `rowHref`. If that ever evaluated to something like
 * `javascript:...`, assigning it to `window.location.href` (or handing it
 * to the router) would execute script in the victim's origin.
 *
 * We therefore only accept same-origin, relative paths:
 *   - must start with a single `/`
 *   - must NOT start with `//` (protocol-relative → cross-origin)
 *   - must NOT start with `/\` (some browsers normalize backslashes to `/`,
 *     so `/\\evil.com` can be treated as protocol-relative)
 *
 * Anything else (absolute URLs, `javascript:`, `data:`, `vbscript:`, empty
 * strings, etc.) is rejected and the click is ignored.
 */
function isSafeInternalHref(href: string | undefined): href is string {
  if (typeof href !== 'string' || href.length === 0) return false;
  if (href[0] !== '/') return false;
  if (href[1] === '/' || href[1] === '\\') return false;
  return true;
}

/**
 * Comparable values supported by `DataColumn.sortValue`. The comparator
 * handles `null`/`undefined` (always sorted last), numbers, booleans,
 * Date instances, and strings (locale-aware, numeric-aware).
 */
export type SortValue = string | number | boolean | Date | null | undefined;
export type SortDirection = 'asc' | 'desc';
export type SortState = { columnId: string; direction: SortDirection };

export type DataColumn<T> = {
  id: string;
  header: ReactNode;
  width?: number | string;
  /**
   * Shrink a pinned column to its longest value, with the numeric
   * `width` as the most it may take. Works only when it is the one
   * pinned column and the table uses the `auto` layout: a second pinned
   * column needs the exact pixel width before it for its `left` offset.
   * Dragging the resize handle still sets an exact width.
   */
  fitContent?: boolean;
  align?: 'left' | 'right' | 'center';
  mono?: boolean;
  render: (row: T) => ReactNode;
  /**
   * Returns the comparable value for this column. Provide it to make the
   * column sortable; omit it (or set `sortable: false`) for action /
   * decorative columns.
   */
  sortValue?: (row: T) => SortValue;
  /**
   * Force a column to be (un)sortable. Defaults to `true` when
   * `sortValue` is defined and `false` otherwise.
   */
  sortable?: boolean;
};

/**
 * Small helper for mobile card bodies. Renders a label/value row with
 * the same mono label styling used by admin inspector panels, so each
 * `renderMobileCard` implementation stays consistent without a local
 * layout component. Value can be any ReactNode (chips, relative times,
 * user-picker display, …).
 */
export function MobileCardRow({
  label,
  children,
  mono = false,
}: {
  label: string;
  children: ReactNode;
  mono?: boolean;
}) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'baseline',
        gap: 10,
        padding: '3px 0',
        fontSize: 12.5,
        color: 'var(--text-2)',
      }}
    >
      <div
        style={{
          fontFamily: 'var(--font-mono)',
          fontSize: 10.5,
          textTransform: 'uppercase',
          letterSpacing: 0.6,
          color: 'var(--dim)',
          minWidth: 72,
        }}
      >
        {label}
      </div>
      <div
        style={{
          flex: 1,
          minWidth: 0,
          fontFamily: mono ? 'var(--font-mono)' : undefined,
          wordBreak: 'break-word',
        }}
      >
        {children}
      </div>
    </div>
  );
}

const CELL_PADDING_X = 12;

const cellBase: CSSProperties = {
  padding: `10px ${CELL_PADDING_X}px`,
  fontSize: 12.5,
  color: 'var(--text-2)',
  borderBottom: '1px solid var(--line)',
  verticalAlign: 'middle',
};

const headCellBase: CSSProperties = {
  ...cellBase,
  textAlign: 'left',
  color: 'var(--muted)',
  fontFamily: 'var(--font-mono)',
  fontSize: 10.5,
  letterSpacing: 0.6,
  textTransform: 'uppercase',
  background: 'var(--panel)',
  borderBottom: '1px solid var(--line)',
  position: 'sticky',
  top: 0,
  zIndex: 1,
};

/**
 * Fallback width used for a pinned column whose `width` is missing or
 * non-numeric. Pinned columns are laid out at an exact pixel width so
 * each one's `left` offset can be the running sum of the widths before
 * it; a content-sized or percentage column would drift out of alignment
 * as the table reflows. We lock in a sensible default and warn in dev so
 * the consumer can pick a better one.
 */
const STICKY_FALLBACK_WIDTH = 220;

function isNil(v: SortValue): v is null | undefined {
  return v === null || v === undefined;
}

/**
 * Stable comparator for `SortValue`s. Nulls/undefined go last regardless
 * of direction (callers pass `direction` separately). Mixed-type
 * comparisons fall back to locale-aware string compare so a column that
 * sometimes returns numbers and sometimes strings still produces a
 * deterministic order.
 */
function compareValues(a: SortValue, b: SortValue): number {
  if (isNil(a) && isNil(b)) return 0;
  if (isNil(a)) return 1;
  if (isNil(b)) return -1;
  if (typeof a === 'number' && typeof b === 'number') {
    if (Number.isNaN(a) && Number.isNaN(b)) return 0;
    if (Number.isNaN(a)) return 1;
    if (Number.isNaN(b)) return -1;
    return a - b;
  }
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() - b.getTime();
  }
  if (typeof a === 'boolean' && typeof b === 'boolean') {
    return a === b ? 0 : a ? 1 : -1;
  }
  return String(a).localeCompare(String(b), undefined, {
    numeric: true,
    sensitivity: 'base',
  });
}

function SortIndicator({ direction }: { direction: SortDirection | null }) {
  // 12px chevrons inlined so DataTable doesn't pull in lucide just for
  // two glyphs. Stroke matches the rest of `Icon` (1.5).
  if (direction === 'asc') {
    return (
      <svg
        width={11}
        height={11}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        style={{ flexShrink: 0, opacity: 0.95 }}
      >
        <path d="M4 10l4-4 4 4" />
      </svg>
    );
  }
  if (direction === 'desc') {
    return (
      <svg
        width={11}
        height={11}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        style={{ flexShrink: 0, opacity: 0.95 }}
      >
        <path d="M4 6l4 4 4-4" />
      </svg>
    );
  }
  return (
    <svg
      width={11}
      height={11}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0, opacity: 0.45 }}
    >
      <path d="M4 6.5l4-3 4 3" />
      <path d="M4 9.5l4 3 4-3" />
    </svg>
  );
}

export function DataTable<T extends { id: string }>({
  columns,
  rows,
  empty,
  rowHref,
  onRowClick,
  renderMobileCard,
  defaultSort,
  disableSort = false,
  stickyColumns = 1,
  stickyTrailingColumns = 0,
  layout = 'auto',
  fillHeight = false,
}: {
  columns: DataColumn<T>[];
  rows: T[];
  empty?: ReactNode;
  rowHref?: (row: T) => string;
  // Phase 9a: lets callers open a detail drawer from a click without
  // giving up the pointer-cursor + hover affordance baked in here.
  // Ignored when `rowHref` is also set (links win).
  onRowClick?: (row: T) => void;
  /**
   * Phase 9c: render a per-row card on viewports below Tailwind's
   * `md` breakpoint. When defined, the table body is replaced with a
   * vertical list of cards (one per row) so data-dense tables stay
   * legible on phones. `rowHref`/`onRowClick` still fire from a click
   * on the card wrapper.
   */
  renderMobileCard?: (row: T) => ReactNode;
  /**
   * Initial sort applied on mount and used as the "reset" target when
   * the user cycles a sortable header back to its default state. If a
   * user sorts a different column, clicking that column twice (asc →
   * desc) and once more snaps the table back to this sort.
   */
  defaultSort?: { columnId: string; direction?: SortDirection };
  /**
   * Disables the click-to-sort affordance entirely. Use for tables
   * whose row order comes from the server (audit log, expirations,
   * paginated lists) where a client-side sort would only reorder the
   * current page and feel inconsistent across page boundaries.
   */
  disableSort?: boolean;
  /**
   * How many leading columns are pinned in place during horizontal
   * scroll. Defaults to 1; pass 0 to disable pinning entirely, or 2+
   * when the leftmost column isn't the one that identifies the row
   * (e.g. the layouts table, where an "Order" control precedes the
   * name). Pinned columns should each have a numeric `width` — their
   * left offsets are the running sum of those widths; a missing or
   * non-numeric width falls back to 220 px with a dev warning.
   * Only the first pinned column carries the drag-to-resize handle.
   */
  stickyColumns?: number;
  stickyTrailingColumns?: number;
  /**
   * Stretch the table wrapper to fill the available height of a flex
   * parent and scroll the body internally. Combined with the existing
   * sticky `<thead>`, this keeps column headers in view while the row
   * area scrolls — and prevents the surrounding page chrome
   * (PageHeader, filter bar, bulk action bar) from being pushed
   * off-screen when the table grows tall. Requires the parent chain
   * (`PageBody` → `Panel fillHeight` → table container) to be a
   * properly-sized flex column with `min-height: 0`.
   */
  fillHeight?: boolean;
  /**
   * Column sizing algorithm.
   *
   * `auto` (default, and what every existing table uses) sizes columns
   * by their content: a `width` becomes a *minimum* for an unpinned
   * column, and any leftover space is shared out between them. That is
   * right for tables of short, comparable values.
   *
   * `fixed` sizes columns by their declared `width` and hands the whole
   * remainder to the columns that declare none. Reach for it when one
   * column holds prose that should absorb the slack while the others
   * stay at their natural size — under `auto` that column can only be
   * pinned to an exact pixel width, which is wrong at every window size
   * but one. Cell content must be able to truncate.
   */
  layout?: 'auto' | 'fixed';
}) {
  const isMobile = useIsMobile();
  const router = useRouter();

  const initialSort: SortState | null = useMemo(() => {
    if (disableSort || !defaultSort) return null;
    return {
      columnId: defaultSort.columnId,
      direction: defaultSort.direction ?? 'asc',
    };
  }, [disableSort, defaultSort]);

  const [sortState, setSortState] = useState<SortState | null>(initialSort);

  const isColumnSortable = useCallback(
    (c: DataColumn<T>) => {
      if (disableSort) return false;
      return c.sortable ?? Boolean(c.sortValue);
    },
    [disableSort],
  );

  const sortableColumns = useMemo(
    () => columns.filter(isColumnSortable),
    [columns, isColumnSortable],
  );

  const sortedRows = useMemo(() => {
    if (!sortState) return rows;
    const col = columns.find((c) => c.id === sortState.columnId);
    if (!col || !col.sortValue) return rows;
    const sv = col.sortValue;
    const dir = sortState.direction === 'asc' ? 1 : -1;
    // Stable sort: tag with the original index and use it as a tiebreaker
    // so equal sortValues keep their incoming order across re-sorts.
    return rows
      .map((row, idx) => ({ row, idx }))
      .sort((a, b) => {
        const cmp = compareValues(sv(a.row), sv(b.row));
        if (cmp !== 0) return cmp * dir;
        return a.idx - b.idx;
      })
      .map((p) => p.row);
  }, [rows, columns, sortState]);

  const handleHeaderClick = useCallback(
    (columnId: string) => {
      setSortState((current) => {
        if (!current || current.columnId !== columnId) {
          return { columnId, direction: 'asc' };
        }
        if (current.direction === 'asc') {
          return { columnId, direction: 'desc' };
        }
        // current.direction === 'desc' → reset to defaultSort if any,
        // otherwise unsorted.
        if (initialSort && initialSort.columnId !== columnId) {
          return initialSort;
        }
        return null;
      });
    },
    [initialSort],
  );

  // Tracks whether the table's horizontal scroll container has been
  // scrolled past its left edge. Drives the right-edge shadow on the
  // sticky first column so the affordance only appears when there's
  // hidden content to the left.
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const handleScroll = useCallback(() => {
    const el = wrapRef.current;
    if (!el) return;
    const next = el.scrollLeft > 0 ? 'true' : 'false';
    if (el.dataset.scrolled !== next) el.dataset.scrolled = next;
  }, []);

  // Leading columns pinned during horizontal scroll. Clamped so a
  // caller can't pin more columns than exist.
  const stickyCount = Math.max(0, Math.min(Math.trunc(stickyColumns) || 0, columns.length));
  const trailingCount = Math.max(
    0,
    Math.min(Math.trunc(stickyTrailingColumns) || 0, columns.length - stickyCount),
  );
  const trailingWidths = columns
    .slice(columns.length - trailingCount)
    .map((c) => (typeof c.width === 'number' ? c.width : STICKY_FALLBACK_WIDTH));

  // Each pinned column is laid out at an exact pixel width so the next
  // one's `left` can be the running sum of the widths before it.
  const stickyBaseWidths = useMemo(
    () =>
      columns.slice(0, stickyCount).map((c) => {
        if (typeof c.width === 'number') return c.width;
        if (process.env.NODE_ENV !== 'production') {
          console.warn(
            `[DataTable] Pinned column "${c.id}" has no numeric width; falling back to ${STICKY_FALLBACK_WIDTH}px.`,
          );
        }
        return STICKY_FALLBACK_WIDTH;
      }),
    [columns, stickyCount],
  );

  // User-resizable first column. We only resize the leading pinned one
  // because its width is the only one that materially affects the
  // available space for trailing columns (those collapse via
  // `tableLayout: fixed` already). The override lives in component
  // state — not persisted — so it resets on navigation, matching the
  // no-localStorage policy documented in the plan's "out of scope"
  // section.
  const firstColBaseWidth = stickyBaseWidths[0] ?? null;
  const [firstColOverride, setFirstColOverride] = useState<number | null>(null);

  // Until the user drags it, a lone `fitContent` column is sized by the
  // browser. Its `left` is always 0, so no pixel width is needed.
  const firstColFits =
    stickyCount === 1 &&
    layout === 'auto' &&
    Boolean(columns[0]?.fitContent) &&
    firstColOverride == null;

  const stickyWidths = useMemo(
    () =>
      stickyBaseWidths.map((w, i) => (i === 0 && firstColOverride != null ? firstColOverride : w)),
    [stickyBaseWidths, firstColOverride],
  );

  // `left` for each pinned column is the running sum of the widths
  // before it. Quadratic, but there are only ever a couple of them.
  const stickyLefts = useMemo(
    () => stickyWidths.map((_, i) => stickyWidths.slice(0, i).reduce((sum, w) => sum + w, 0)),
    [stickyWidths],
  );
  const resizeStateRef = useRef<{ startX: number; startWidth: number } | null>(null);

  const onResizeMove = useCallback((e: MouseEvent) => {
    const s = resizeStateRef.current;
    if (!s) return;
    const dx = e.clientX - s.startX;
    const next = Math.max(80, Math.min(800, s.startWidth + dx));
    setFirstColOverride(next);
  }, []);

  const onResizeEnd = useCallback(() => {
    resizeStateRef.current = null;
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    document.removeEventListener('mousemove', onResizeMove);
    document.removeEventListener('mouseup', onResizeEnd);
  }, [onResizeMove]);

  const onResizeStart = useCallback(
    (e: React.MouseEvent) => {
      if (firstColBaseWidth == null) return;
      e.preventDefault();
      e.stopPropagation();
      const measured = firstColFits ? e.currentTarget.closest('th')?.offsetWidth : undefined;
      resizeStateRef.current = {
        startX: e.clientX,
        startWidth: firstColOverride ?? measured ?? firstColBaseWidth,
      };
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
      document.addEventListener('mousemove', onResizeMove);
      document.addEventListener('mouseup', onResizeEnd);
    },
    [firstColBaseWidth, firstColFits, firstColOverride, onResizeMove, onResizeEnd],
  );

  const onResizeDouble = useCallback(() => {
    setFirstColOverride(null);
  }, []);

  // Stop dragging if the table unmounts mid-drag.
  useEffect(() => {
    return () => {
      if (resizeStateRef.current) onResizeEnd();
    };
  }, [onResizeEnd]);

  if (rows.length === 0) {
    return (
      <div
        style={{
          padding: 32,
          textAlign: 'center',
          color: 'var(--muted)',
          fontSize: 12.5,
        }}
      >
        {empty ?? 'Nothing here yet.'}
      </div>
    );
  }

  if (isMobile && renderMobileCard) {
    return (
      <div
        style={
          fillHeight
            ? {
                display: 'flex',
                flexDirection: 'column',
                flex: 1,
                minHeight: 0,
              }
            : undefined
        }
      >
        {sortableColumns.length > 0 ? (
          <MobileSortBar columns={sortableColumns} value={sortState} onChange={setSortState} />
        ) : null}
        <ul
          style={{
            listStyle: 'none',
            margin: 0,
            padding: 10,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            ...(fillHeight ? { flex: 1, minHeight: 0, overflowY: 'auto' } : null),
          }}
        >
          {sortedRows.map((row) => {
            const rawHref = rowHref?.(row);
            const safeHref = isSafeInternalHref(rawHref) ? rawHref : undefined;
            const clickable = Boolean(safeHref || onRowClick);
            return (
              <li
                key={row.id}
                onClick={(e) => {
                  if (!clickable) return;
                  if (
                    e.target instanceof HTMLElement &&
                    e.target.closest('a, button, [role="button"]')
                  ) {
                    return;
                  }
                  if (safeHref) {
                    router.push(safeHref);
                  } else if (onRowClick) {
                    onRowClick(row);
                  }
                }}
                style={{
                  border: '1px solid var(--line)',
                  borderRadius: 10,
                  padding: 12,
                  background: 'var(--panel)',
                  cursor: clickable ? 'pointer' : 'default',
                  transition: 'background-color 120ms ease',
                }}
              >
                {renderMobileCard(row)}
              </li>
            );
          })}
        </ul>
      </div>
    );
  }

  return (
    <div
      ref={wrapRef}
      onScroll={handleScroll}
      data-scrolled="false"
      className="dt-wrap"
      style={
        fillHeight
          ? {
              overflowX: 'auto',
              overflowY: 'auto',
              flex: 1,
              minHeight: 0,
            }
          : { overflowX: 'auto' }
      }
    >
      <table
        style={{
          width: '100%',
          borderCollapse: 'collapse',
          tableLayout: layout,
        }}
      >
        <thead>
          <tr>
            {columns.map((c, idx) => {
              const sortable = isColumnSortable(c);
              const isSticky = idx < stickyCount;
              const trailingIndex = idx - (columns.length - trailingCount);
              const isTrailing = trailingIndex >= 0;
              const isLastSticky = idx === stickyCount - 1;
              const isSorted = sortState?.columnId === c.id;
              const ariaSort: 'none' | 'ascending' | 'descending' = isSorted
                ? sortState!.direction === 'asc'
                  ? 'ascending'
                  : 'descending'
                : 'none';
              const effectiveWidth = isSticky
                ? stickyWidths[idx]
                : isTrailing
                  ? trailingWidths[trailingIndex]
                  : c.width;
              const stickyStyle: CSSProperties = isSticky
                ? {
                    position: 'sticky',
                    left: stickyLefts[idx],
                    // Earlier pinned columns paint above later ones so
                    // the first column's resize handle — which overhangs
                    // its right edge by 3px — stays hoverable and
                    // draggable instead of being buried under the next
                    // pinned column. Each header cell also sits one
                    // above its own body cells (see the `<td>` below) so
                    // rows still scroll underneath the header.
                    zIndex: 2 + (stickyCount - 1 - idx),
                    background: 'var(--panel)',
                  }
                : isTrailing
                  ? {
                      position: 'sticky',
                      right: trailingWidths.slice(trailingIndex + 1).reduce((sum, w) => sum + w, 0),
                      zIndex: 2,
                      background: 'var(--panel)',
                      boxShadow: '-1px 0 0 var(--line)',
                    }
                  : {};
              const showResizeHandle = idx === 0 && isSticky && firstColBaseWidth != null;
              // Sizing strategy: with `tableLayout: 'auto'`, columns grow
              // to fit content. Pinned columns must remain a fixed width
              // (so the resize handle, shadow, and the left offsets of
              // any pinned column after them behave predictably), so we
              // lock them via width+min+max. Other columns use
              // `minWidth` only — their declared `width` acts as a
              // sensible starting size that content can grow.
              // A `fitContent` column asks for 1px, so the browser gives
              // it exactly what its content needs and no spare width.
              const widthStyle: CSSProperties =
                isSticky || isTrailing
                  ? firstColFits && isSticky
                    ? { width: 1 }
                    : {
                        width: effectiveWidth,
                        minWidth: effectiveWidth,
                        maxWidth: effectiveWidth,
                      }
                  : c.width !== undefined
                    ? // `fixed` sizes by the declared `width` and ignores a
                      // bare `minWidth`, so under it the width has to be
                      // real or every column falls back to an equal share.
                      // `auto` keeps taking it as a floor, unchanged.
                      layout === 'fixed'
                      ? { width: c.width, minWidth: c.width }
                      : { minWidth: c.width }
                    : {};
              return (
                <th
                  key={c.id}
                  className={
                    isSticky
                      ? `dt-sticky dt-sticky-head${isLastSticky ? ' dt-sticky-last' : ''}`
                      : undefined
                  }
                  aria-sort={sortable ? ariaSort : undefined}
                  style={{
                    ...headCellBase,
                    ...widthStyle,
                    textAlign: c.align ?? 'left',
                    // No `position` override here. `headCellBase` already
                    // pins every header cell vertically (`sticky; top: 0`),
                    // and `stickyStyle` adds `left` + a higher z-index for
                    // the pinned ones — so a pinned header sticks on both
                    // axes and the rest stick on the vertical only. An
                    // earlier `position: isSticky ? 'sticky' : 'relative'`
                    // was copied down from the `<td>` branch, where
                    // `relative` is right; here it clobbered the base rule
                    // and left every unpinned column label scrolling away
                    // under the body, so a `fillHeight` table kept only
                    // its pinned headers. Nothing depends on `relative`:
                    // the one absolutely-positioned child (the resize
                    // handle) renders only in a pinned cell.
                    ...stickyStyle,
                  }}
                >
                  {sortable ? (
                    <button
                      type="button"
                      onClick={() => handleHeaderClick(c.id)}
                      className="dt-sort-btn"
                      style={{
                        all: 'unset',
                        boxSizing: 'border-box',
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        width: '100%',
                        justifyContent:
                          c.align === 'right'
                            ? 'flex-end'
                            : c.align === 'center'
                              ? 'center'
                              : 'flex-start',
                        color: isSorted ? 'var(--text-2)' : 'inherit',
                        font: 'inherit',
                        letterSpacing: 'inherit',
                        textTransform: 'inherit',
                      }}
                    >
                      <span>{c.header}</span>
                      <SortIndicator direction={isSorted ? sortState!.direction : null} />
                    </button>
                  ) : (
                    c.header
                  )}
                  {showResizeHandle ? (
                    <span
                      role="separator"
                      aria-orientation="vertical"
                      aria-label="Resize column"
                      title="Drag to resize · double-click to reset"
                      onMouseDown={onResizeStart}
                      onDoubleClick={onResizeDouble}
                      className="dt-resize-handle"
                    />
                  ) : null}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {sortedRows.map((row) => {
            const rawHref = rowHref?.(row);
            const safeHref = isSafeInternalHref(rawHref) ? rawHref : undefined;
            const clickable = Boolean(safeHref || onRowClick);
            return (
              <tr
                key={row.id}
                className={clickable ? 'dt-row-clickable' : undefined}
                onClick={(e) => {
                  if (!clickable) return;
                  if (
                    e.target instanceof HTMLElement &&
                    e.target.closest('a, button, [role="button"]')
                  ) {
                    return;
                  }
                  if (safeHref) {
                    router.push(safeHref);
                  } else if (onRowClick) {
                    onRowClick(row);
                  }
                }}
              >
                {columns.map((c, idx) => {
                  const isSticky = idx < stickyCount;
                  const trailingIndex = idx - (columns.length - trailingCount);
                  const isTrailing = trailingIndex >= 0;
                  const isLastSticky = idx === stickyCount - 1;
                  const effectiveWidth = isSticky
                    ? stickyWidths[idx]
                    : isTrailing
                      ? trailingWidths[trailingIndex]
                      : c.width;
                  const stickyStyle: CSSProperties = isSticky
                    ? {
                        position: 'sticky',
                        left: stickyLefts[idx],
                        // Mirrors the header's descending order, one
                        // level lower, so column N's header always wins
                        // over column N's cells. Cross-column ties are
                        // harmless — pinned columns never overlap each
                        // other horizontally.
                        zIndex: 1 + (stickyCount - 1 - idx),
                        background: 'var(--panel)',
                        // A pinned cell is locked to its width, so an
                        // unbroken token (a long hostname, a name with no
                        // spaces) would paint over the next column. Let it
                        // break anywhere; `nowrap` + ellipsis cells are
                        // unaffected because they never soft-wrap.
                        overflowWrap: 'anywhere',
                      }
                    : isTrailing
                      ? {
                          position: 'sticky',
                          right: trailingWidths
                            .slice(trailingIndex + 1)
                            .reduce((sum, w) => sum + w, 0),
                          zIndex: 1,
                          background: 'var(--panel)',
                          boxShadow: '-1px 0 0 var(--line)',
                        }
                      : {};
                  const widthStyle: CSSProperties =
                    isSticky || isTrailing
                      ? firstColFits && isSticky
                        ? { width: 1 }
                        : {
                            width: effectiveWidth,
                            minWidth: effectiveWidth,
                            maxWidth: effectiveWidth,
                          }
                      : c.width !== undefined
                        ? layout === 'fixed'
                          ? { width: c.width, minWidth: c.width }
                          : { minWidth: c.width }
                        : {};
                  return (
                    <td
                      key={c.id}
                      className={
                        isSticky ? `dt-sticky${isLastSticky ? ' dt-sticky-last' : ''}` : undefined
                      }
                      style={{
                        ...cellBase,
                        textAlign: c.align ?? 'left',
                        fontFamily: c.mono ? 'var(--font-mono)' : undefined,
                        ...widthStyle,
                        ...stickyStyle,
                      }}
                    >
                      {isSticky && firstColFits ? (
                        // Longer values wrap at the column's `width`.
                        <div
                          style={{
                            width: 'max-content',
                            maxWidth: stickyWidths[idx]! - CELL_PADDING_X * 2,
                          }}
                        >
                          {c.render(row)}
                        </div>
                      ) : (
                        c.render(row)
                      )}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function MobileSortBar<T>({
  columns,
  value,
  onChange,
}: {
  columns: DataColumn<T>[];
  value: SortState | null;
  onChange: (next: SortState | null) => void;
}) {
  const currentColumnId = value?.columnId ?? '';
  const currentDirection = value?.direction ?? 'asc';
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '8px 10px 0',
        fontFamily: 'var(--font-mono)',
        fontSize: 10.5,
        letterSpacing: 0.6,
        textTransform: 'uppercase',
        color: 'var(--muted)',
      }}
    >
      <span>Sort</span>
      <select
        value={currentColumnId}
        onChange={(e) => {
          const next = e.target.value;
          if (!next) {
            onChange(null);
            return;
          }
          onChange({ columnId: next, direction: currentDirection });
        }}
        style={{
          flex: 1,
          minWidth: 0,
          padding: '6px 8px',
          background: 'var(--panel)',
          color: 'var(--text)',
          border: '1px solid var(--line)',
          borderRadius: 6,
          fontFamily: 'inherit',
          fontSize: 11.5,
          textTransform: 'none',
          letterSpacing: 0,
        }}
      >
        <option value="">None</option>
        {columns.map((c) => (
          <option key={c.id} value={c.id}>
            {typeof c.header === 'string' ? c.header : c.id}
          </option>
        ))}
      </select>
      <button
        type="button"
        disabled={!currentColumnId}
        onClick={() =>
          onChange(
            currentColumnId
              ? {
                  columnId: currentColumnId,
                  direction: currentDirection === 'asc' ? 'desc' : 'asc',
                }
              : null,
          )
        }
        aria-label={`Sort ${currentDirection === 'asc' ? 'descending' : 'ascending'}`}
        style={{
          all: 'unset',
          boxSizing: 'border-box',
          padding: '6px 8px',
          border: '1px solid var(--line)',
          borderRadius: 6,
          background: 'var(--panel)',
          color: currentColumnId ? 'var(--text-2)' : 'var(--dim)',
          cursor: currentColumnId ? 'pointer' : 'default',
          display: 'inline-flex',
          alignItems: 'center',
        }}
      >
        <SortIndicator direction={currentColumnId ? currentDirection : null} />
      </button>
    </div>
  );
}
