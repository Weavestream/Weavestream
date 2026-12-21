import {
  archiveRackSchema,
  createRackSchema,
  rackIdSchema,
  rackMutationSchema,
  rackPlacementSchema,
  restoreRackSchema,
  updateRackSchema,
  type RackPlacementInput,
} from './rack.js';

const id = 'a331bece-2189-4e22-ae73-98d6615b6be9';
const rack = {
  name: 'Closet',
  site: null,
  room: null,
  description: null,
  height: 12,
  u1AtTop: false,
};
const equipment: RackPlacementInput = {
  kind: 'equipment',
  label: 'Patch panel',
  assetId: null,
  notes: null,
  color: null,
  bottom: 0,
  height: 1,
  face: 'front',
  fullDepth: false,
  positions: null,
  parentId: null,
  position: null,
  rail: null,
  railOrder: null,
};
const offGrid = { ...equipment, bottom: null, height: null, face: null };
const child = { ...offGrid, parentId: id, position: 1 };
const strip = { ...offGrid, rail: 'right', railOrder: 1 };
const shelf = { ...equipment, kind: 'shelf', positions: 2 };

describe('rack inputs', () => {
  it('normalizes IDs and text, accepts whole U heights and rejects client-supplied scope', () => {
    expect(rackIdSchema.parse(id.toUpperCase())).toBe(id);
    expect(createRackSchema.parse({ ...rack, name: ' Closet ' })).toEqual(rack);
    for (const height of [1, 12, 100]) {
      expect(createRackSchema.safeParse({ ...rack, height }).success).toBe(true);
    }
    for (const height of [0, -1, 1.5, 101, '12']) {
      expect(createRackSchema.safeParse({ ...rack, height }).success).toBe(false);
    }
    expect(createRackSchema.safeParse({ ...rack, companyId: id }).success).toBe(false);
  });

  it('measures names, labels and notes in UTF-8 bytes and rejects blank or nul-containing text', () => {
    for (const key of ['name', 'site', 'room', 'description']) {
      const limit = key === 'description' ? 4096 : 256;
      const value = 'é'.repeat(limit / 2);
      expect(createRackSchema.safeParse({ ...rack, [key]: value }).success).toBe(true);
      for (const bad of [value + 'a', ' ', 'a\0b']) {
        expect(createRackSchema.safeParse({ ...rack, [key]: bad }).success).toBe(false);
      }
    }
    for (const key of ['label', 'notes']) {
      const value = 'é'.repeat(key === 'notes' ? 2048 : 256);
      expect(rackPlacementSchema.safeParse({ ...equipment, [key]: value }).success).toBe(true);
      expect(rackPlacementSchema.safeParse({ ...equipment, [key]: value + 'a' }).success).toBe(
        false,
      );
    }
  });

  it('distinguishes mounted, shelf and rail placements from incomplete or mixed locations', () => {
    for (const row of [
      equipment,
      { ...equipment, label: null, assetId: id, color: '#Aa228F' },
      { ...equipment, bottom: 99 },
      { ...shelf, positions: 32, fullDepth: true },
      child,
      { ...child, kind: 'reservation', label: null, position: 32 },
      strip,
    ])
      expect(rackPlacementSchema.safeParse(row).success).toBe(true);
    for (const row of [
      offGrid,
      { ...equipment, face: null },
      { ...equipment, bottom: -1 },
      { ...equipment, bottom: 100 },
      { ...equipment, height: 0 },
      { ...equipment, height: 1.5 },
      { ...equipment, position: 1 },
      { ...equipment, parentId: id },
      { ...equipment, railOrder: 1 },
      { ...equipment, label: null },
      { ...equipment, positions: 2 },
      { ...equipment, color: 'red' },
      { ...equipment, needsReview: false },
      { ...shelf, positions: 1 },
      { ...shelf, positions: 33 },
      { ...shelf, assetId: id },
      { ...child, kind: 'shelf', positions: 3 },
      { ...child, kind: 'reservation', assetId: id },
      { ...child, position: 0 },
      { ...child, position: 33 },
      { ...child, fullDepth: true },
      { ...strip, rail: 'back' },
      { ...strip, railOrder: 0 },
      { ...strip, railOrder: 10001 },
      { ...strip, parentId: id, position: 1 },
      { ...strip, fullDepth: true },
    ])
      expect(rackPlacementSchema.safeParse(row).success).toBe(false);
  });

  it('requires positive revisions on existing records and explicit IDs on restore', () => {
    expect(updateRackSchema.safeParse({ ...rack, revision: 1 }).success).toBe(true);
    expect(updateRackSchema.safeParse(rack).success).toBe(false);
    expect(archiveRackSchema.safeParse({ revision: 0 }).success).toBe(false);
    expect(archiveRackSchema.safeParse({ revision: 1 }).success).toBe(true);
    expect(restoreRackSchema.safeParse({ revision: 1, detachIds: [id] }).success).toBe(true);
    expect(restoreRackSchema.safeParse({ revision: 1, detachIds: ['unknown'] }).success).toBe(
      false,
    );
    expect(restoreRackSchema.safeParse({ revision: 1 }).success).toBe(false);
  });

  it('distinguishes new placements, moves, removal and conversion, including both move revisions', () => {
    const save = { action: 'save', revision: 3, placement: equipment };
    const destination = { rackId: id, revision: 2 };
    const remove = { action: 'remove', id, revision: 3 };
    const convert = { ...remove, action: 'convert', positions: 2 };
    for (const input of [save, { ...save, id }, { ...save, id, destination }, remove, convert]) {
      expect(rackMutationSchema.safeParse(input).success).toBe(true);
    }
    for (const input of [
      { ...save, destination },
      { ...save, id, destination: { rackId: id } },
      { ...save, id, revision: 0, destination },
      { ...save, id, destination: { ...destination, revision: 0 } },
      { ...remove, id: undefined },
      { ...remove, destination },
      { ...convert, positions: 1 },
      { ...convert, positions: 33 },
      { ...save, action: 'unknown' },
    ])
      expect(rackMutationSchema.safeParse(input).success).toBe(false);
  });
});
