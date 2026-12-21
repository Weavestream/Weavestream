import { z } from 'zod';

export const RACK_MAX_HEIGHT = 100;
export const RACK_MAX_POSITIONS = 32;
export const rackIdSchema = z.guid().toLowerCase();
const height = z.int().min(1).max(RACK_MAX_HEIGHT);
const revision = z.int().positive();
const positions = z.int().min(2).max(RACK_MAX_POSITIONS);
const face = z.enum(['front', 'rear']);
const rail = z.enum(['left', 'right']);

function rackText(bytes: number) {
  return z
    .string()
    .trim()
    .min(1)
    .refine(
      (value) => !value.includes('\0') && new TextEncoder().encode(value).byteLength <= bytes,
      { message: `Use at most ${bytes} UTF-8 bytes and no null characters.` },
    );
}

export const createRackSchema = z.strictObject({
  name: rackText(256),
  site: rackText(256).nullable(),
  room: rackText(256).nullable(),
  description: rackText(4096).nullable(),
  height,
  u1AtTop: z.boolean(),
});
export const updateRackSchema = createRackSchema.extend({ revision });
export const archiveRackSchema = z.strictObject({ revision });
export const restoreRackSchema = archiveRackSchema.extend({
  detachIds: z.array(rackIdSchema).max(10000),
});

export const rackPlacementSchema = z
  .strictObject({
    kind: z.enum(['equipment', 'reservation', 'shelf']),
    assetId: rackIdSchema.nullable(),
    label: rackText(512).nullable(),
    color: z
      .string()
      .regex(/^#[0-9a-f]{6}$/i)
      .nullable(),
    notes: rackText(4096).nullable(),
    bottom: z
      .int()
      .min(0)
      .max(RACK_MAX_HEIGHT - 1)
      .nullable(),
    height: height.nullable(),
    face: face.nullable(),
    fullDepth: z.boolean(),
    positions: positions.nullable(),
    parentId: rackIdSchema.nullable(),
    position: z.int().min(1).max(RACK_MAX_POSITIONS).nullable(),
    rail: rail.nullable(),
    railOrder: z.int().min(1).max(10000).nullable(),
  })
  .superRefine((p, ctx) => {
    const mounted = p.bottom !== null && p.height !== null && p.face !== null;
    const unmounted = p.bottom === null && p.height === null && !p.face && !p.fullDepth;
    const noShelf = !p.parentId && !p.position;
    const noRail = !p.rail && !p.railOrder;
    if (
      !(mounted && noShelf && noRail) &&
      !(unmounted && p.parentId && p.position && noRail) &&
      !(unmounted && p.rail && p.railOrder && noShelf)
    ) {
      ctx.addIssue({ code: 'custom', message: 'Choose one rack, shelf or rail position.' });
    }
    if (p.kind === 'shelf' ? !mounted || !p.positions : p.positions !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['positions'],
        message: 'Only mounted shelves can have positions.',
      });
    }
    if (p.kind === 'equipment' ? !p.assetId && !p.label : p.assetId !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['assetId'],
        message: 'Equipment needs a label or asset. Only equipment can link to assets.',
      });
    }
  });

const existing = z.strictObject({ revision, id: rackIdSchema });
export const rackMutationSchema = z
  .discriminatedUnion('action', [
    existing.extend({
      action: z.literal('save'),
      id: rackIdSchema.optional(),
      placement: rackPlacementSchema,
      destination: z.strictObject({ rackId: rackIdSchema, revision }).optional(),
    }),
    existing.extend({ action: z.literal('remove') }),
    existing.extend({ action: z.literal('convert'), positions }),
  ])
  .refine((change) => change.action !== 'save' || !change.destination || !!change.id, {
    message: 'Only an existing item can be moved to another rack.',
  });

export type RackFace = z.infer<typeof face>;
export type CreateRackInput = z.infer<typeof createRackSchema>;
export type UpdateRackInput = z.infer<typeof updateRackSchema>;
export type ArchiveRackInput = z.infer<typeof archiveRackSchema>;
export type RestoreRackInput = z.infer<typeof restoreRackSchema>;
export type RackPlacementInput = z.infer<typeof rackPlacementSchema>;
export type RackMutationInput = z.infer<typeof rackMutationSchema>;

export interface RackSummary extends UpdateRackInput {
  id: string;
  companyId: string;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  largestOpening: number;
}

export interface RackPlacement extends RackPlacementInput {
  id: string;
  companyId: string;
  rackId: string;
  archivedAt: string | null;
  needsReview: boolean;
  conflict: boolean;
  asset: {
    id: string;
    name: string;
    layoutName: string;
    layoutColor: string | null;
    archivedAt: string | null;
  } | null;
}

export interface RackDetail extends RackSummary {
  placements: RackPlacement[];
  photoCount?: number;
}

export interface RackLocation {
  rackId: string;
  rackName: string;
  revision: number;
  site: string | null;
  room: string | null;
  placementId: string;
  face: RackFace | null;
  fullDepth: boolean;
  unit: string;
  position: number | null;
  rail: 'left' | 'right' | null;
  railOrder: number | null;
}
