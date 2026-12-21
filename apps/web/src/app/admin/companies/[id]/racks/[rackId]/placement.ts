import {
  rackBottom,
  rackLabel,
  rackUnit,
  rackUnitRange,
  type RackDetail,
  type RackPlacement,
  type RackPlacementInput,
  type RackSummary,
} from '@weavestream/shared';

export function shelfContents(rack: RackDetail, shelf: RackPlacement) {
  const children = rack.placements.filter((p) => p.parentId === shelf.id);
  return Array.from({ length: shelf.positions ?? 0 }, (_, i) =>
    children.find((child) => child.position === i + 1),
  );
}

export function shelfSummary(contents: (RackPlacement | undefined)[]) {
  const count = contents.filter((p) => p?.kind === 'equipment').length;
  const reserved = contents.filter((p) => p?.kind === 'reservation').length;
  return `${count} ${count === 1 ? 'item' : 'items'} · ${reserved} reserved · ${contents.length - count - reserved} free`;
}

export function needsReview(item: RackPlacement) {
  return item.needsReview || !!item.asset?.archivedAt;
}

export function placementColor(item: RackPlacement) {
  return (
    item.color ??
    item.asset?.layoutColor ??
    (item.kind === 'reservation'
      ? 'var(--warn)'
      : item.kind === 'shelf'
        ? 'var(--layout-teal)'
        : 'var(--info)')
  );
}

export function unitStart(rack: RackSummary, bottom: number, height: number) {
  return rackUnit(rack, bottom + (rack.u1AtTop ? height - 1 : 0));
}

export function atStart(rack: RackSummary, start: number, height: number) {
  return rackBottom(rack, start) - (rack.u1AtTop ? height - 1 : 0);
}

export function locationText(rack: RackDetail, p: RackPlacementInput): string {
  if (p.parentId) {
    const parent = rack.placements.find((row) => row.id === p.parentId && row.kind === 'shelf');
    if (!parent) return 'Shelf unavailable';
    return `${locationText(rack, parent)} · ${rackLabel(parent)} · Position ${p.position}`;
  }
  if (p.rail) return `0U · ${p.rail === 'left' ? 'Left' : 'Right'} rail · ${p.railOrder}`;
  return [
    rackUnitRange(rack, p),
    p.face === 'front' ? 'Front' : 'Rear',
    p.fullDepth ? 'Full depth' : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

export function draftFor(p: Partial<RackPlacementInput>): RackPlacementInput {
  return {
    kind: p.kind ?? 'equipment',
    assetId: p.assetId ?? null,
    label: p.label ?? null,
    color: p.color ?? null,
    notes: p.notes ?? null,
    bottom: p.bottom ?? null,
    height: p.height ?? null,
    face: p.face ?? null,
    fullDepth: p.fullDepth ?? false,
    positions: p.positions ?? null,
    parentId: p.parentId ?? null,
    position: p.position ?? null,
    rail: p.rail ?? null,
    railOrder: p.railOrder ?? null,
  };
}

export type Selection =
  | { mode: 'inspect'; id: string }
  | { mode: 'edit'; id?: string; initial: RackPlacementInput; pick?: boolean }
  | { mode: 'remove'; id: string }
  | { mode: 'convert'; id: string };
