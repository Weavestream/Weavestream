import type { RackFace, RackPlacement, RackSummary } from './schemas/rack.js';

type Scale = Pick<RackSummary, 'height' | 'u1AtTop'>;
type Span = { bottom: number | null; height: number | null };
type Footprint = Span & { face: string | null; fullDepth: boolean };

export function rackUnit(rack: Scale, bottom: number): number {
  return rack.u1AtTop ? rack.height - bottom : bottom + 1;
}

export function rackBottom(rack: Scale, unit: number): number {
  return rack.u1AtTop ? rack.height - unit : unit - 1;
}

export function rackUnitRange(rack: Scale, span: Span): string {
  if (span.bottom === null || span.height === null) return '0U';
  const a = rackUnit(rack, span.bottom);
  const b = rackUnit(rack, span.bottom + span.height - 1);
  return a === b ? `U${a}` : `U${Math.min(a, b)}–${Math.max(a, b)}`;
}

export function rackOverlaps(a: Footprint, b: Footprint): boolean {
  return (
    a.bottom !== null &&
    b.bottom !== null &&
    a.height !== null &&
    b.height !== null &&
    (a.fullDepth || b.fullDepth || a.face === b.face) &&
    a.bottom < b.bottom + b.height &&
    b.bottom < a.bottom + a.height
  );
}

export function rackFits(
  height: number,
  placements: readonly Footprint[],
  probe: { height: number; face: RackFace; fullDepth: boolean },
): number[] {
  const fits: number[] = [];
  if (!Number.isInteger(probe.height) || probe.height < 1) return fits;
  for (let bottom = 0; bottom + probe.height <= height; bottom++) {
    const candidate = { ...probe, bottom };
    if (!placements.some((p) => rackOverlaps(candidate, p))) fits.push(bottom);
  }
  return fits;
}

export function rackLargestOpening(height: number, placements: readonly Footprint[]): number {
  let longest = 0;
  let run = 0;
  let last = -2;
  for (const bottom of rackFits(height, placements, {
    height: 1,
    face: 'front',
    fullDepth: true,
  })) {
    run = bottom === last + 1 ? run + 1 : 1;
    longest = Math.max(longest, run);
    last = bottom;
  }
  return longest;
}

export function rackLabel(p: RackPlacement): string {
  return (
    p.label ??
    p.asset?.name ??
    (p.kind === 'reservation' ? 'Reserved' : p.kind === 'shelf' ? 'Shelf' : 'Equipment')
  );
}
