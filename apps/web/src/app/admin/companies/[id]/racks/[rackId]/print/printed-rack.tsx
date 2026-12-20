import {
  rackLabel,
  rackUnit,
  rackUnitRange,
  type RackDetail,
  type RackPlacement,
} from '@weavestream/shared';
import { locationText, needsReview, shelfContents } from '../placement';
import styles from './print.module.css';

const UNITS_PER_PAGE = 42;
type KeyEntry = { location: string; label: string };

function keyPages(entries: KeyEntry[]) {
  const pages: KeyEntry[][] = [];
  let remaining = 0;
  for (const entry of entries) {
    const lines =
      1 + Math.max(Math.ceil(entry.location.length / 18), Math.ceil(entry.label.length / 30));
    if (remaining < lines) {
      pages.push([]);
      remaining = 44;
    }
    pages[pages.length - 1]!.push(entry);
    remaining -= lines;
  }
  return pages;
}

function printedLabel(p: RackPlacement) {
  const status =
    p.kind === 'reservation' && p.label
      ? 'Reserved · '
      : p.kind === 'shelf' && p.label
        ? 'Shelf · '
        : '';
  return (needsReview(p) ? 'Review · ' : '') + status + rackLabel(p);
}

export function PrintedRack({
  rack,
  company,
  date,
}: {
  rack: RackDetail;
  company: string;
  date: string;
}) {
  const mounted = rack.placements
    .filter((p) => p.bottom !== null)
    .sort((a, b) => b.bottom! - a.bottom! || a.face!.localeCompare(b.face!));
  const rails = rack.placements
    .filter((p) => p.rail)
    .sort(
      (a, b) =>
        a.rail!.localeCompare(b.rail!) || a.railOrder! - b.railOrder! || a.id.localeCompare(b.id),
    );
  const key: KeyEntry[] = [];
  for (const p of mounted) {
    if (printedLabel(p).length > 20 || (p.kind === 'shelf' && p.label))
      key.push({ location: locationText(rack, p), label: printedLabel(p) });
    if (p.kind === 'shelf') {
      shelfContents(rack, p).forEach((child, i) => {
        key.push({
          location: `${locationText(rack, p)} · Position ${i + 1}`,
          label: child ? printedLabel(child) : 'Free',
        });
      });
    }
  }
  for (const p of rails) key.push({ location: locationText(rack, p), label: printedLabel(p) });
  const sheets = Math.ceil(rack.height / UNITS_PER_PAGE);
  const keys = keyPages(key);
  const pages = sheets + keys.length;
  const context = [company, rack.site, rack.room].filter(Boolean).join(' / ');
  return (
    <>
      {Array.from({ length: pages }, (_, index) => {
        const top = rack.height - 1 - index * UNITS_PER_PAGE;
        const low = Math.max(0, top - UNITS_PER_PAGE + 1);
        return (
          <section key={index} className={styles.sheet}>
            <header>
              <span className={styles.clip} title={context}>
                {context}
              </span>
              <h1 className={styles.clip} title={rack.name}>
                {rack.archivedAt ? 'Archived · ' : ''}
                {rack.name} · {rack.height}U
              </h1>
              <div className={styles.stamp}>
                <span>{date}</span>
                <span>
                  {index + 1} / {pages}
                </span>
              </div>
            </header>
            {index < sheets ? (
              <>
                <div className={styles.headings}>
                  <span>Unit</span>
                  <span>Front</span>
                  <span>Rear</span>
                </div>
                <div className={styles.grid}>
                  {Array.from({ length: top - low + 1 }, (_, i) => (
                    <div className={styles.unit} key={i} style={{ gridColumn: 1, gridRow: i + 1 }}>
                      U{rackUnit(rack, top - i)}
                    </div>
                  ))}
                  {(['front', 'rear'] as const).map((face, col) =>
                    mounted.map((p) => {
                      if (!p.fullDepth && p.face !== face) return null;
                      const upper = Math.min(top, p.bottom! + p.height! - 1);
                      const lower = Math.max(low, p.bottom!);
                      if (lower > upper) return null;
                      const span = upper - lower + 1;
                      const continued = span !== p.height;
                      const label = [
                        p.fullDepth ? '↔' : null,
                        continued ? rackUnitRange(rack, p) : null,
                        printedLabel(p),
                        p.kind === 'shelf' ? `(${p.positions})` : null,
                      ]
                        .filter(Boolean)
                        .join(' ');
                      return (
                        <div
                          key={p.id}
                          className={styles.item}
                          style={{
                            gridColumn: col + 2,
                            gridRow: `${top - upper + 1} / span ${span}`,
                          }}
                        >
                          <span className={styles.clip} title={label}>
                            {label}
                          </span>
                        </div>
                      );
                    }),
                  )}
                </div>
                <div className={styles.legend}>
                  ↔ Full depth · Empty cell = free
                  {key.length > 0 ? ` · See key on page ${sheets + 1}` : ''}
                </div>
              </>
            ) : (
              <>
                <h2>Equipment and shelf key</h2>
                {keys[index - sheets]!.map((entry, i) => (
                  <div className={styles.entry} key={i}>
                    <div>{entry.location}</div>
                    <strong>{entry.label}</strong>
                  </div>
                ))}
              </>
            )}
          </section>
        );
      })}
    </>
  );
}
