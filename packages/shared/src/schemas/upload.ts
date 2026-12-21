import { z } from 'zod';

/**
 * Entities an Upload can be attached to. Used for the photos gallery
 * filter and for cascaded cleanup rules. Matches the `attached_to_type`
 * column shape in the `uploads` table.
 */
export const uploadAttachmentTypeSchema = z.enum([
  'asset',
  'article',
  'asset_field',
  'password',
  'rack',
]);
export type UploadAttachmentType = z.infer<typeof uploadAttachmentTypeSchema>;

export const uploadFilenameSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^/\\\0]+$/, 'Filename must not contain path separators or NUL bytes');

export const initUploadSchema = z.object({
  filename: uploadFilenameSchema,
  mimeType: z.string().min(1).max(200),
  sizeBytes: z.number().int().min(1).max(1024 * 1024 * 1024),
  attachedToType: uploadAttachmentTypeSchema.optional(),
  attachedToId: z.guid().optional(),
});

/**
 * Why a file type cannot be a rack photo, or null. A rack photo needs a
 * thumbnail, and the server image library cannot decode HEIC or HEIF.
 */
export function rackPhotoMimeError(mimeType: string): string | null {
  const mime = mimeType.toLowerCase();
  if (!mime.startsWith('image/')) return 'Choose an image.';
  if (mime === 'image/heic' || mime === 'image/heif') {
    return 'HEIC and HEIF photos are not supported. Save the photo as JPEG or PNG and try again.';
  }
  return null;
}

export const confirmUploadSchema = z.object({
  uploadId: z.guid(),
  rackCaption: z.string().trim().min(1).refine(
    (text) => !/[\0\r\n]/.test(text) && new TextEncoder().encode(text).length <= 512,
    { message: 'Use a single line of up to 512 UTF-8 bytes.' },
  ).optional(),
  attachedToType: uploadAttachmentTypeSchema.optional(),
  attachedToId: z.guid().optional(),
});

export const attachUploadSchema = z
  .object({
    attachedToType: uploadAttachmentTypeSchema.nullable().optional(),
    attachedToId: z.guid().nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'At least one field must be provided');

export type InitUploadInput = z.infer<typeof initUploadSchema>;
export type ConfirmUploadInput = z.infer<typeof confirmUploadSchema>;
export type AttachUploadInput = z.infer<typeof attachUploadSchema>;

/** Shape a FILE field value carries inside AssetFieldValue.value. */
export const fileFieldEntrySchema = z.object({
  uploadId: z.guid(),
  filename: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(200),
  sizeBytes: z.number().int().min(1),
  isImage: z.boolean().optional(),
});
export type FileFieldEntry = z.infer<typeof fileFieldEntrySchema>;
