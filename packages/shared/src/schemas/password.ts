import { z } from 'zod';
import { optionalHttpUrlSchema } from './http-url.js';

/**
 * Phase 10 — Zod schemas for the password vault.
 *
 * Everything here is a wire schema: no ciphertext is ever carried across
 * the HTTP boundary from the client, and the reveal/detail shapes are
 * intentionally narrow so tooling (OpenAPI / types) can't accidentally
 * surface secrets in places they don't belong.
 */

export const passwordNameSchema = z.string().min(1).max(200);
export const passwordUsernameSchema = z.string().max(200).nullable();
export const passwordUrlSchema = z.string().max(2048).nullable();
export const passwordColorSchema = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, 'color must be a #RRGGBB hex string')
  .nullable();

export const totpAlgoSchema = z.enum(['SHA1', 'SHA256', 'SHA512']);

/**
 * TOTP block. `secret` is a base32-encoded shared secret as produced by
 * an authenticator (RFC 4648). When present, the API accepts the full
 * configuration; `period` and `digits` default match the otplib defaults
 * and what every mainstream authenticator expects.
 */
export const totpConfigSchema = z.object({
  secret: z
    .string()
    .regex(/^[A-Z2-7=\s]+$/i, 'TOTP secret must be base32')
    .min(8)
    .max(256)
    .transform((v) => v.replace(/\s+/g, '').toUpperCase())
    // Decoding stops at the first `=`, so `========` would be an empty key.
    // 2 characters (10 bits) are the least that hold 1 byte.
    .refine((v) => v.split('=')[0]!.length >= 2, 'TOTP secret is too short'),
  algorithm: totpAlgoSchema.default('SHA1'),
  digits: z.number().int().min(6).max(10).default(6),
  period: z.number().int().min(15).max(300).default(30),
});

export type TotpConfigInput = z.infer<typeof totpConfigSchema>;

/**
 * Notes are plain text, written from a textarea and encrypted at rest
 * verbatim. The API returns the decrypted string exactly as stored.
 */
export const passwordNotesSchema = z.string().max(50_000);

/**
 * No `.default([])`: both call sites wrap this in `.optional()`, and Zod 4
 * applies an inner default even when the key is omitted. A default here made
 * every PATCH without `tags` clear them. Create falls back to `[]` in
 * `PasswordsService`.
 */
export const passwordTagsSchema = z
  .array(z.string().min(1).max(40))
  .max(32)
  .transform((tags) => Array.from(new Set(tags.map((t) => t.trim()))).filter(Boolean));

export const createPasswordSchema = z.object({
  name: passwordNameSchema,
  folderId: z.guid().nullable().optional(),
  assetId: z.guid().nullable().optional(),
  username: z.string().max(200).nullable().optional(),
  url: optionalHttpUrlSchema.nullable().optional(),
  password: z.string().min(1).max(1024),
  notes: passwordNotesSchema.nullable().optional(),
  totp: totpConfigSchema.nullable().optional(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, 'color must be a #RRGGBB hex string')
    .nullable()
    .optional(),
  tags: passwordTagsSchema.optional(),
  visibleToClients: z.boolean().optional(),
  requireReasonToView: z.boolean().optional(),
  restrictedToUserIds: z.array(z.guid()).max(64).optional(),
  rotationReminderDays: z.number().int().min(1).max(3650).nullable().optional(),
  expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
});
export type CreatePasswordInput = z.infer<typeof createPasswordSchema>;

export const updatePasswordSchema = z
  .object({
    name: passwordNameSchema.optional(),
    folderId: z.guid().nullable().optional(),
    assetId: z.guid().nullable().optional(),
    username: z.string().max(200).nullable().optional(),
    url: optionalHttpUrlSchema.nullable().optional(),
    password: z.string().min(1).max(1024).optional(),
    notes: passwordNotesSchema.nullable().optional(),
    totp: totpConfigSchema.nullable().optional(),
    color: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/, 'color must be a #RRGGBB hex string')
      .nullable()
      .optional(),
    tags: passwordTagsSchema.optional(),
    visibleToClients: z.boolean().optional(),
    requireReasonToView: z.boolean().optional(),
    restrictedToUserIds: z.array(z.guid()).max(64).optional(),
    rotationReminderDays: z.number().int().min(1).max(3650).nullable().optional(),
    expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
    changeReason: z.string().max(500).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'At least one field must be provided');
export type UpdatePasswordInput = z.infer<typeof updatePasswordSchema>;

export const revealPasswordSchema = z
  .object({
    reason: z.string().max(500).optional(),
    includeTotpSecret: z.boolean().optional(),
    /**
     * The `updatedAt` of the entry that the caller checked. When it is set
     * and the entry changed since then, the reveal fails with a 409
     * `PasswordChanged`, so a new secret never goes to a destination that
     * was approved for the old URL (browser autofill).
     */
    expectedUpdatedAt: z.string().datetime({ offset: true }).optional(),
  })
  .default({});
export type RevealPasswordInput = z.infer<typeof revealPasswordSchema>;

/**
 * Shape returned by `GET /companies/:companyId/passwords` — list
 * endpoints NEVER carry any ciphertext or plaintext secret. `hasTotp`
 * is a derived boolean for the UI so list views can render the TOTP
 * chip without leaking the fact that a secret is configured via
 * length-in-bytes side channels.
 */
export const passwordSummarySchema = z.object({
  id: z.guid(),
  companyId: z.guid(),
  folderId: z.guid().nullable(),
  assetId: z.guid().nullable(),
  name: passwordNameSchema,
  username: z.string().nullable(),
  url: z.string().nullable(),
  color: z.string().nullable(),
  tags: z.array(z.string()),
  hasTotp: z.boolean(),
  passwordStrength: z.number().int().min(0).max(4).nullable(),
  pwnedCount: z.number().int().min(0).nullable(),
  lastRotatedAt: z.string().datetime({ offset: true }).nullable(),
  rotationReminderDays: z.number().int().nullable(),
  expiresAt: z.string().datetime({ offset: true }).nullable(),
  visibleToClients: z.boolean(),
  requireReasonToView: z.boolean(),
  restrictedToUserIds: z.array(z.guid()),
  archivedAt: z.string().datetime({ offset: true }).nullable(),
  /** Null for a CLIENT_USER reader: staff user ids are not served to portal users. */
  createdBy: z.guid().nullable(),
  updatedBy: z.guid().nullable(),
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
});
export type PasswordSummary = z.infer<typeof passwordSummarySchema>;

/**
 * Detail returned by `GET /passwords/:id` — carries the DECRYPTED
 * notes (authorized readers already have `password.read`). The
 * password itself + TOTP secret still require an explicit reveal call.
 */
export const passwordDetailSchema = passwordSummarySchema.extend({
  notes: z.string().nullable(),
  totpAlgorithm: totpAlgoSchema,
  totpDigits: z.number().int(),
  totpPeriod: z.number().int(),
  /** True if the signed-in user has starred this password. */
  isStarred: z.boolean(),
});
export type PasswordDetail = z.infer<typeof passwordDetailSchema>;

/** One user who can see a password, with the reason they have access. */
export const passwordAccessUserSchema = z.object({
  id: z.guid(),
  name: z.string(),
  email: z.string(),
  role: z.enum(['SUPER_ADMIN', 'OPERATOR', 'CONTRACTOR']),
  accessSource: z.enum(['super_admin', 'membership', 'global']),
  alwaysIncluded: z.boolean(),
});
export type PasswordAccessUser = z.infer<typeof passwordAccessUserSchema>;

/**
 * Reveal response. `totpSecret` is only populated when
 * `includeTotpSecret: true` was sent AND the record actually has one.
 */
export const passwordRevealResponseSchema = z.object({
  password: z.string(),
  totpSecret: z.string().optional(),
});
export type PasswordRevealResponse = z.infer<typeof passwordRevealResponseSchema>;

/**
 * `POST /passwords/:id/totp` response — a live code + validity window.
 * `validUntil` drives the countdown ring in the UI.
 */
export const passwordTotpResponseSchema = z.object({
  code: z.string(),
  algorithm: totpAlgoSchema,
  digits: z.number().int(),
  period: z.number().int(),
  validUntil: z.string().datetime({ offset: true }),
});
export type PasswordTotpResponse = z.infer<typeof passwordTotpResponseSchema>;

export const passwordVersionSummarySchema = z.object({
  version: z.number().int().min(1),
  changedFields: z.array(z.string()),
  /** Null for a CLIENT_USER reader. */
  changedBy: z.guid().nullable(),
  changedByName: z.string().nullable(),
  changeReason: z.string().nullable(),
  createdAt: z.string().datetime({ offset: true }),
  /**
   * Plain-text values captured by this version. Optional so older
   * payloads still parse. Notes, password and TOTP are deliberately
   * absent: they are encrypted and only ever leave via reveal.
   */
  name: z.string().optional(),
  username: z.string().nullable().optional(),
  url: z.string().nullable().optional(),
});
export type PasswordVersionSummary = z.infer<typeof passwordVersionSummarySchema>;

export const passwordFilterSchema = z.object({
  q: z.string().trim().max(200).optional(),
  folderId: z.guid().optional(),
  assetId: z.guid().optional(),
  tag: z.string().max(40).optional(),
  archived: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((v) => (typeof v === 'boolean' ? v : v === 'true'))
    .optional(),
  stale: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((v) => (typeof v === 'boolean' ? v : v === 'true'))
    .optional(),
});
export type PasswordFilterInput = z.infer<typeof passwordFilterSchema>;

/**
 * Query of `GET /passwords`: a text search across every company the caller
 * can see, or in one of them. Only a search in one company may omit the text.
 */
export const passwordSearchSchema = z
  .object({
    q: z.string().trim().max(200).default(''),
    companyId: z.guid().optional(),
  })
  .refine((v) => v.q !== '' || v.companyId !== undefined, {
    path: ['q'],
    message: 'Enter a search text.',
  });
export type PasswordSearchInput = z.infer<typeof passwordSearchSchema>;

/** Most entries that one `GET /passwords` search returns. */
export const PASSWORD_SEARCH_LIMIT = 200;

/** Fields a user may restore individually from a historical version. */
export const PASSWORD_RESTORE_FIELDS = [
  'name',
  'username',
  'url',
  'notes',
  'password',
  'totp',
] as const;
export type PasswordRestoreField = (typeof PASSWORD_RESTORE_FIELDS)[number];

/**
 * Body of `POST /passwords/:id/versions/:version/restore`. `fields`
 * omitted = restore the whole version (original behaviour). Unknown
 * names are rejected; duplicates collapse.
 */
export const restorePasswordVersionSchema = z
  .object({
    fields: z
      .array(z.enum(PASSWORD_RESTORE_FIELDS))
      .min(1)
      .max(12) // pre-dedupe cap; the enum already bounds the values
      .transform((f) => Array.from(new Set(f)))
      .optional(),
  })
  .strict()
  .default({});
export type RestorePasswordVersionInput = z.infer<typeof restorePasswordVersionSchema>;
