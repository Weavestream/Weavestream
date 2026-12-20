import { randomBytes, randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { RackPlacement as Row } from '@prisma/client';
import type { RackPlacementInput } from '@weavestream/shared';
import { validatePlacement } from './rack-mutation.js';
import { type LoadedRack, validateRackText } from './rack-views.js';

const rack: LoadedRack = {
  id: randomUUID(),
  companyId: randomUUID(),
  name: 'Cabinet',
  site: null,
  room: null,
  description: null,
  height: 12,
  u1AtTop: false,
  archivedAt: null,
  revision: 1,
  createdAt: new Date(),
  updatedAt: new Date(),
  placements: [],
};
const equipment: RackPlacementInput = {
  kind: 'equipment',
  label: 'Modem',
  notes: null,
  color: null,
  assetId: null,
  bottom: 9,
  height: 1,
  face: 'rear',
  fullDepth: false,
  positions: null,
  parentId: null,
  position: null,
  rail: null,
  railOrder: null,
};
function stored(data: RackPlacementInput): Row {
  return {
    ...data,
    id: randomUUID(),
    rackId: rack.id,
    companyId: rack.companyId,
    archivedAt: null,
    needsReview: false,
  };
}

describe('rack mutation validation', () => {
  it('prevents a reservation from hiding equipment or exceeding a shelf boundary', () => {
    const shelf = stored({ ...equipment, kind: 'shelf', positions: 3 });
    const slot = {
      ...equipment,
      bottom: null,
      height: null,
      face: null,
      parentId: shelf.id,
      position: 2,
    };
    const child = stored(slot);
    const occupied = { ...rack, placements: [shelf, child] };
    const reserve = (position: number) =>
      validatePlacement(
        occupied,
        {
          ...slot,
          kind: 'reservation',
          position,
        },
        undefined,
        [],
      );
    expect(() => reserve(1)).not.toThrow();
    expect(() => reserve(2)).toThrow(ConflictException);
    expect(() => reserve(3)).not.toThrow();
    expect(() => reserve(4)).toThrow(BadRequestException);
    expect(() => validatePlacement(rack, slot, undefined, [])).toThrow(NotFoundException);
    expect(() => validatePlacement(occupied, { ...slot, kind: 'reservation' }, child, [])).toThrow(
      BadRequestException,
    );
  });

  it('allows in-place installation but refuses simultaneous relocation', () => {
    const reservation = stored({ ...equipment, kind: 'reservation' });
    const reserved = { ...rack, placements: [reservation] };
    expect(() => validatePlacement(reserved, equipment, reservation, [])).not.toThrow();
    expect(() =>
      validatePlacement(reserved, { ...equipment, fullDepth: true }, reservation, []),
    ).toThrow(BadRequestException);
    expect(() =>
      validatePlacement({ ...rack, id: randomUUID() }, equipment, reservation, []),
    ).toThrow(BadRequestException);
  });

  it('checks sensitive combinations across separate fields without echoing the value', () => {
    const fragments = ['pass', 'word=' + randomBytes(12).toString('hex')];
    for (const part of fragments) expect(() => validateRackText(part)).not.toThrow();
    expect(() => validateRackText(...fragments)).toThrow(
      'Remove sensitive material from rack fields.',
    );
    const row = { ...equipment, label: fragments[0]!, notes: fragments[1]! };
    expect(() => validatePlacement(rack, row, undefined, [])).toThrow(BadRequestException);
  });
});
