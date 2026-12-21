import {
  rackBottom,
  rackFits,
  rackLabel,
  rackLargestOpening,
  rackOverlaps,
  rackUnit,
  rackUnitRange,
} from './rack-geometry.js';
import type { RackPlacement } from './schemas/rack.js';

const rack = { height: 12, u1AtTop: false };
const front = { height: 1, face: 'front', fullDepth: false } as const;
const rear = { ...front, face: 'rear' } as const;
const server = { ...front, height: 2, fullDepth: true };
const offGrid = { bottom: null, height: null, face: null, fullDepth: false };
const riverside = [
  { ...front, bottom: 11, label: 'Patch panel' },
  { ...front, bottom: 10, label: 'SW-01' },
  { ...front, bottom: 9, label: 'FW-01' },
  { ...rear, bottom: 9, label: 'Shelf' },
  { ...offGrid, position: 1, label: 'ONT-01' },
  { ...offGrid, position: 2, label: 'Reserved for LTE' },
  { ...rear, bottom: 7, label: 'PDU-B' },
  { ...server, bottom: 5, label: 'HV-01' },
  { ...front, bottom: 2, label: 'SW-02' },
  { ...server, bottom: 0, label: 'UPS-01' },
  { ...offGrid, rail: 'left', label: 'Vertical PDU' },
];

describe('rack elevations', () => {
  it('finds the only full-depth 2U opening in the 12U Riverside cabinet', () => {
    const fits = (probe: Parameters<typeof rackFits>[2]) => rackFits(12, riverside, probe);
    expect(fits(front)).toEqual([3, 4, 7, 8]);
    expect(fits(rear)).toEqual([2, 3, 4, 8, 10, 11]);
    expect(fits({ ...server, height: 1 })).toEqual([3, 4, 8]);
    expect(fits(server)).toEqual([3]);
    expect(rackLargestOpening(12, riverside)).toBe(2);
    expect(rackUnitRange(rack, { bottom: 3, height: 2 })).toBe('U4–5');
    const blockers = riverside.filter((item) => rackOverlaps(item, { ...server, bottom: 7 }));
    expect(blockers.map((item) => item.label)).toEqual(['PDU-B']);
    expect(rackLargestOpening(12, [...riverside, { ...server, bottom: 3 }])).toBe(1);
  });

  it.each([false, true])(
    'round-trips every U and preserves physical fit when U1 at top is %s',
    (u1AtTop) => {
      const scale = { ...rack, u1AtTop };
      for (let unit = 1; unit <= scale.height; unit++) {
        const bottom = rackBottom(scale, unit);
        expect(bottom).toBe(u1AtTop ? 12 - unit : unit - 1);
        expect(rackUnit(scale, bottom)).toBe(unit);
        expect(rackUnitRange(scale, { bottom, height: 1 })).toBe(`U${unit}`);
      }
      const [bottom] = rackFits(scale.height, riverside, server);
      expect(rackUnitRange(scale, { bottom: bottom!, height: 2 })).toBe(u1AtTop ? 'U8–9' : 'U4–5');
      expect(rackUnitRange(scale, offGrid)).toBe('0U');
    },
  );

  it('uses physical intervals and shared faces in both directions', () => {
    const span = { ...front, bottom: 3, height: 3 };
    for (const bottom of [0, 1, 2, 3, 4, 5, 6]) {
      const overlaps = bottom >= 2 && bottom <= 5;
      const probe = { ...front, bottom, height: 2 };
      expect(rackOverlaps(span, probe)).toBe(overlaps);
      expect(rackOverlaps(probe, span)).toBe(overlaps);
      expect(rackOverlaps(span, { ...probe, face: 'rear' })).toBe(false);
      expect(rackOverlaps({ ...span, fullDepth: true }, { ...probe, face: 'rear' })).toBe(overlaps);
      expect(rackOverlaps(span, { ...probe, face: 'rear', fullDepth: true })).toBe(overlaps);
    }
    expect(rackOverlaps(span, { ...front, bottom: 4 })).toBe(true);
    expect(rackOverlaps(offGrid, span)).toBe(false);
  });

  it('reports every possible starting point, including overlapping choices, within the bounds', () => {
    expect(rackFits(4, [offGrid], server)).toEqual([0, 1, 2]);
    expect(rackLargestOpening(4, [offGrid])).toBe(4);
    expect(rackLargestOpening(2, [{ ...server, bottom: 0 }])).toBe(0);
    for (const height of [-1, 0, 1.5, 5, NaN]) {
      expect(rackFits(4, [], { ...server, height })).toEqual([]);
    }
  });

  it('prefers an explicit rack label, then the current asset name, then a readable fallback', () => {
    const row: RackPlacement = {
      ...front,
      id: 'row',
      kind: 'equipment',
      companyId: 'company',
      rackId: 'rack',
      bottom: 0,
      label: null,
      color: null,
      notes: null,
      parentId: null,
      position: null,
      positions: null,
      rail: null,
      railOrder: null,
      needsReview: false,
      conflict: false,
      archivedAt: null,
      assetId: 'switch',
      asset: {
        id: 'switch',
        name: 'SW-01',
        layoutName: 'Switch',
        layoutColor: null,
        archivedAt: null,
      },
    };
    expect(rackLabel({ ...row, label: 'Core' })).toBe('Core');
    expect(rackLabel(row)).toBe('SW-01');
    const empty = { ...row, assetId: null, asset: null };
    expect(rackLabel({ ...empty, kind: 'reservation' })).toBe('Reserved');
    expect(rackLabel({ ...empty, kind: 'shelf', positions: 2 })).toBe('Shelf');
  });
});
