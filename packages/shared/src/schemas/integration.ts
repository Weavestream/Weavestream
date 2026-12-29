import { z } from 'zod';
import { FieldTypeValues, type FieldType } from './field-types.js';

/**
 * Phase 11 — universal integration framework schemas.
 *
 * The framework is GLOBAL: one `Integration` row drives many tenant
 * `IntegrationCompanyMapping` rows. Each schema in this file lives at
 * the boundary between the API and the admin UI / driver registry —
 * runtime validation happens in the controller (`ZodBody`) and at the
 * driver-registry edge.
 *
 * Driver-specific fields (`config`, `secret`) are validated as opaque
 * JSON here; the matching driver enforces its own shape before
 * encrypting / persisting.
 */

// ---------------------------------------------------------------------
// Enum mirrors (kept identical to Prisma)
// ---------------------------------------------------------------------

export const integrationStatusSchema = z.enum(['ACTIVE', 'PAUSED', 'DISABLED']);
export type IntegrationStatusValue = z.infer<typeof integrationStatusSchema>;

export const integrationSyncDirectionSchema = z.enum([
  'source_wins',
  'preserve_manual',
  'manual_only',
]);
export type IntegrationSyncDirectionValue = z.infer<typeof integrationSyncDirectionSchema>;

export const integrationRunKindSchema = z.enum(['manual', 'scheduled']);
export type IntegrationRunKindValue = z.infer<typeof integrationRunKindSchema>;

export const integrationRunStatusSchema = z.enum([
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
]);
export type IntegrationRunStatusValue = z.infer<typeof integrationRunStatusSchema>;

export const integrationTargetKindSchema = z.enum([
  'asset',
  'subnet',
  'ip_reservation',
  'article',
  'relation',
]);
export type IntegrationTargetKind = z.infer<typeof integrationTargetKindSchema>;

export const integrationSyncStateSchema = z.enum(['active', 'stale', 'blocked']);
export type IntegrationSyncState = z.infer<typeof integrationSyncStateSchema>;

export const integrationSyncModeSchema = z.enum(['incremental', 'full']);
export type IntegrationSyncMode = z.infer<typeof integrationSyncModeSchema>;

export const reconstructionGapKindSchema = z.enum([
  'secret_blocked',
  'missing_dependency',
  'validation',
  'unsupported',
  'ambiguous',
  'synchronization_error',
]);
export type ReconstructionGapKind = z.infer<typeof reconstructionGapKindSchema>;

/**
 * Approximate PostgreSQL JSONB text rendering for persistence byte limits.
 * PostgreSQL separates object keys/values and collection entries with one
 * space, so plain JSON.stringify would under-count the database CHECK value.
 */
const persistedJsonText = (value: unknown): string => {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map(persistedJsonText).join(', ')}]`;
  }
  return `{${Object.entries(value as Record<string, unknown>)
    .map(([key, entry]) => `${JSON.stringify(key)}: ${persistedJsonText(entry)}`)
    .join(', ')}}`;
};

const persistedJsonByteLength = (value: unknown): number =>
  new TextEncoder().encode(persistedJsonText(value)).byteLength;

// ---------------------------------------------------------------------
// Driver descriptor (registry → admin UI)
// ---------------------------------------------------------------------
//
// `IntegrationDriverRegistry.list()` projects each driver onto this
// shape so the admin UI can render the credential / config / mapping
// editors generically — no hard-coded driver-aware screens.

export const driverFieldKindSchema = z.enum([
  'text',
  'password',
  'url',
  'number',
  'boolean',
  'select',
  /** A company chosen from a dropdown; the stored value is its slug. */
  'company',
]);

export const driverFieldDescriptorSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  kind: driverFieldKindSchema,
  required: z.boolean().default(false),
  description: z.string().nullable().optional(),
  /** Allowed `select` options. */
  options: z.array(z.object({ value: z.string(), label: z.string() })).optional(),
  /** Driver-recommended default for booleans / selects / numbers. */
  default: z.unknown().optional(),
  /**
   * Why the current user cannot change this field, set per request. The form
   * shows the field read-only with this text; the API checks the save itself.
   * Only checkbox fields (booleans that default to false) support it.
   */
  disabledReason: z.string().min(1).optional(),
});

export type DriverFieldDescriptor = z.infer<typeof driverFieldDescriptorSchema>;

/**
 * Phase 11.1 — driver-declared resources.
 *
 * A driver advertises one or more "resources" it can sync. Each
 * resource maps to its own `IntegrationResource` row carrying a
 * distinct asset layout, match keys, and field mappings. Single-
 * resource drivers (Action1) declare a single `'records'` entry; the
 * UI still renders one resource tab so the editor stays uniform.
 */
const driverResourceKeySchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-z0-9][a-z0-9_-]*$/);
const sourceEndpointSchema = z.string().min(1).max(256).startsWith('/');
const boundedTargetStringSchema = z.string().min(1).max(128);

/**
 * Field types an integration never writes as a standard field: files,
 * asset references and dropdowns hold operator-owned choices, not source
 * facts. Both the descriptor schema and the field-mapping save refuse them.
 */
export const UNMAPPABLE_STANDARD_FIELD_TYPES = ['FILE', 'ASSET_REFERENCE', 'DROPDOWN'] as const satisfies readonly FieldType[];

function isUnmappableStandardType(type: string): boolean {
  return (UNMAPPABLE_STANDARD_FIELD_TYPES as readonly string[]).includes(type);
}

/**
 * Whether a layout field of `targetType` can hold a standard field of
 * `sourceType`: the same type, or plain text (which takes any value).
 */
export function standardFieldTargetCompatible(sourceType: FieldType, targetType: string): boolean {
  if (isUnmappableStandardType(targetType)) return false;
  return targetType === sourceType || targetType === 'TEXT' || targetType === 'TEXTAREA';
}

/**
 * A standard fact a resource fills into the layout's own fields
 * (hostname, OS, RAM, ...), as opposed to the extras its section shows.
 * `fieldHints` are lower-case slug/name hints Map layouts uses to
 * pre-select an existing layout field.
 */
export const driverStandardFieldSchema = z
  .object({
    sourceField: z.string().min(1).max(60).regex(/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/),
    label: z.string().min(1).max(80),
    fieldType: z.enum(FieldTypeValues).refine((type) => !isUnmappableStandardType(type), {
      message: 'Standard fields cannot be files, asset references or dropdowns',
    }),
    fieldHints: z.array(z.string().min(1).max(64)).max(16),
  })
  .strict();
export type DriverStandardField = z.infer<typeof driverStandardFieldSchema>;

const resourceDescriptorBaseShape = {
  key: driverResourceKeySchema,
  label: z.string().min(1),
  description: z.string().nullable().optional(),
  /**
   * Free-text hint shown in the UI when the operator first enables the
   * resource (e.g. the natural match-key field). Purely informational
   * — the driver does not enforce it.
   */
  defaultMatchKeyHint: z.string().nullable().optional(),
  /**
   * Whether newly seeded `IntegrationResource` rows start with
   * `enabled: true`. Absent means enabled. Drivers set `false` for
   * resources that need operator configuration before a sync run can
   * succeed (e.g. Breeze device relationships, which fail until custom
   * field values are defined). Only applies at row creation — the
   * operator's own enable/disable choice is never overwritten.
   */
  defaultEnabled: z.boolean().optional(),
  dependsOnResourceKeys: z.array(driverResourceKeySchema).max(64).default([]),
  /**
   * Resource keys that must not be enabled together with this one, because
   * the same upstream records would be written twice (e.g. a combined
   * "devices" resource and its per-kind split). Read symmetrically: either
   * side naming the other is enough (see `mutuallyExclusiveResourceKeys`).
   * Turning a resource on is refused while an exclusive sibling is on;
   * turning one off is always allowed.
   */
  mutuallyExclusiveWith: z.array(driverResourceKeySchema).max(64).optional(),
  /**
   * Guided layout matching ("Map layouts"). `sourceField` is the driver
   * field records are matched on; `layoutHints` / `fieldHints` are
   * lower-case layout and field slug/name hints used to pre-select an
   * existing layout and its match-key field. Declaring this also opts the
   * resource into match-first: on a sync, an unbound asset with no
   * external identity whose match-key value equals the record's is
   * adopted instead of creating a duplicate.
   */
  matchSuggestions: z
    .object({
      sourceField: z.string().min(1).max(128),
      layoutHints: z.array(z.string().min(1).max(64)).max(16),
      fieldHints: z.array(z.string().min(1).max(64)).max(16),
      /** Name of the match field Map layouts offers to create on an existing layout that lacks it. */
      fieldLabel: z.string().min(1).max(80).optional(),
    })
    .strict()
    .optional(),
  /**
   * Opts the resource into match-first without guided layout matching:
   * the admin picks the layout and match keys on the resource tab. A
   * resource with `matchSuggestions` is already match-first.
   */
  matchFirst: z.boolean().optional(),
  /**
   * Resource keys this resource takes over from: when such a resource of
   * the same integration is disabled, a record of this resource adopts the
   * asset a matching record of it bound (same match key, MAC addresses
   * compared normalised), instead of creating a second asset.
   */
  adoptsFromResourceKeys: z.array(z.string().min(1).max(128)).max(8).optional(),
  /**
   * Source fields the driver writes into layout fields (normally the name
   * and the match key). Everything else a record carries goes into its
   * integration `section`. "Create new layout" only creates these fields.
   */
  minimalFields: z.array(z.string().min(1).max(128)).max(8).optional(),
  /**
   * Standard facts this resource fills into layout fields (opt-in). Map
   * layouts offers one row per entry; a sync writes them under the
   * difference-tracking write policy (see AssetsService.writeFromIntegration).
   */
  standardFields: z.array(driverStandardFieldSchema).max(32).optional(),
  /**
   * A standard fact that names one directory identity (the Entra object id).
   * Conflict detection only: a record is never merged into, or written to,
   * an asset for which another integration (or, when joining, the asset
   * itself) holds a different value. When nothing matches by key but an
   * asset carries the same value, the run reports a suggestion and never
   * merges. Who wins a field is not affected.
   */
  identityGuardField: z.string().min(1).max(60).optional(),
  /**
   * For a source whose records often cannot prove who they are. A record
   * that shares an asset is verified only while both sides hold the same
   * `identityGuardField` value; without that proof (or with the fact not
   * mapped) it only fills empty fields and updates its own values, and
   * `preferredFields` does not apply. Off: the usual precedence.
   */
  unverifiedFillsBlanksOnly: z.boolean().optional(),
  /**
   * Standard facts this resource owns on a shared asset by default: for
   * these, it ranks ahead of the integration priority order (Halo for a
   * person's phone). Others keep the priority order.
   */
  preferredFields: z.array(z.string().min(1).max(60)).max(16).optional(),
} as const;

const assetTargetConfigSchema = z
  .object({
    sourceEndpoint: sourceEndpointSchema.optional(),
    bindingResourceKey: driverResourceKeySchema.optional(),
  })
  .strict();
const subnetTargetConfigSchema = z
  .object({
    sourceEndpoint: sourceEndpointSchema.optional(),
    normalization: z.literal('cidr').optional(),
  })
  .strict();
const ipReservationTargetConfigSchema = z
  .object({
    sourceEndpoint: sourceEndpointSchema.optional(),
    normalization: z.literal('ip').optional(),
  })
  .strict();
const articleTargetConfigSchema = z
  .object({
    sourceEndpoint: sourceEndpointSchema.optional(),
    folderSlug: boundedTargetStringSchema.optional(),
    visibility: z.enum(['company', 'internal']).optional(),
    template: z.string().max(32_768).optional(),
  })
  .strict();
const relationTargetConfigSchema = z
  .object({
    sourceEndpoint: sourceEndpointSchema.optional(),
    typeMapping: z
      .record(boundedTargetStringSchema, boundedTargetStringSchema)
      .superRefine((mapping, ctx) => {
        if (Object.keys(mapping).length > 128) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'typeMapping may contain at most 128 entries',
});
        }
      })
      .optional(),
  })
  .strict();

const resourceDescriptorUnion = z.discriminatedUnion('targetKind', [
  z.object({
    ...resourceDescriptorBaseShape,
    targetKind: z.literal('asset'),
    targetConfig: assetTargetConfigSchema.default({}),
  }),
  z.object({
    ...resourceDescriptorBaseShape,
    targetKind: z.literal('subnet'),
    targetConfig: subnetTargetConfigSchema.default({}),
  }),
  z.object({
    ...resourceDescriptorBaseShape,
    targetKind: z.literal('ip_reservation'),
    targetConfig: ipReservationTargetConfigSchema.default({}),
  }),
  z.object({
    ...resourceDescriptorBaseShape,
    targetKind: z.literal('article'),
    targetConfig: articleTargetConfigSchema.default({}),
  }),
  z.object({
    ...resourceDescriptorBaseShape,
    targetKind: z.literal('relation'),
    targetConfig: relationTargetConfigSchema.default({}),
  }),
]);

export const driverResourceDescriptorSchema = z
  .preprocess((input) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
    const descriptor = input as Record<string, unknown>;
    return {
      ...descriptor,
      targetKind: descriptor['targetKind'] ?? 'asset',
      targetConfig: descriptor['targetConfig'] ?? {},
    };
  }, resourceDescriptorUnion)
  .superRefine((resource, ctx) => {
    if (persistedJsonByteLength(resource.targetConfig) > 32_768) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['targetConfig'],
        message: 'targetConfig must serialize to at most 32768 bytes',
      });
    }
    if (resource.dependsOnResourceKeys.includes(resource.key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['dependsOnResourceKeys'],
        message: 'A resource cannot depend on itself',
      });
    }
    if (new Set(resource.dependsOnResourceKeys).size !== resource.dependsOnResourceKeys.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['dependsOnResourceKeys'],
        message: 'Dependency keys must be unique',
      });
    }
    const standard = resource.standardFields?.map((field) => field.sourceField) ?? [];
    if (new Set(standard).size !== standard.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['standardFields'],
        message: 'Standard field source keys must be unique',
      });
    }
  });

export type DriverResourceDescriptor = z.infer<typeof driverResourceDescriptorSchema>;

/**
 * Every resource key that is mutually exclusive with `key`, read in both
 * directions: `a` naming `b` makes `b` exclusive with `a` even when `b` does
 * not name `a` back. Unknown keys and `key` itself are never returned.
 */
export function mutuallyExclusiveResourceKeys(
  resources: ReadonlyArray<{ key: string; mutuallyExclusiveWith?: readonly string[] | undefined }>,
  key: string,
): string[] {
  const exclusive = new Set<string>();
  for (const resource of resources) {
    if (resource.key === key) {
      for (const other of resource.mutuallyExclusiveWith ?? []) exclusive.add(other);
    } else if (resource.mutuallyExclusiveWith?.includes(key)) {
      exclusive.add(resource.key);
    }
  }
  exclusive.delete(key);
  return [...exclusive];
}

// ---------------------------------------------------------------------
// OAuth (authorization-code) drivers
// ---------------------------------------------------------------------

/** Providers an instance-wide OAuth app can be configured for. */
export const integrationOAuthProviderSchema = z.enum(['google', 'microsoft']);
export type IntegrationOAuthProvider = z.infer<typeof integrationOAuthProviderSchema>;

/** Display names for OAuth providers (UI copy). */
export const INTEGRATION_OAUTH_PROVIDER_LABELS: Record<IntegrationOAuthProvider, string> = {
  google: 'Google',
  microsoft: 'Microsoft',
};

/**
 * The one Microsoft 365 tenant setting Weavestream may change, and only on
 * an admin's explicit choice. Wording from Microsoft Learn ("Show user,
 * group, or site details in usage reports", Microsoft 365 admin center
 * usage reports overview). The checkbox ON means names are concealed; Graph
 * exposes it as adminReportSettings.displayConcealedNames.
 */
export const MICROSOFT_REPORT_SETTING = {
  path: 'Microsoft 365 admin center > Settings > Org settings > Services > Reports',
  label: 'Conceal user, group, and site names in all reports',
  graph: 'PATCH https://graph.microsoft.com/v1.0/admin/reportSettings (displayConcealedNames)',
} as const;

/**
 * The same change by hand, for a tenant that did not grant the optional
 * ReportSettings.ReadWrite.All (learn.microsoft.com, "reports show
 * anonymous user names").
 */
export const MICROSOFT_REPORT_SETTING_MANUAL_STEPS: readonly string[] = [
  'Sign in to the Microsoft 365 admin center (admin.microsoft.com) as a Global Administrator of this tenant.',
  'Go to Settings > Org settings, and on the Services tab select Reports.',
  `To show real names, clear "${MICROSOFT_REPORT_SETTING.label}". To hide them again, select it.`,
  'Select Save. Microsoft applies the change within a few minutes; the next sync uses it.',
];

/** Report-names state of one Microsoft 365 integration (never carries tokens). */
export const microsoftReportNamesSchema = z.object({
  /** True: the tenant conceals names. Null: Weavestream could not read it. */
  concealed: z.boolean().nullable(),
  /** The admin's stored choice; null until chosen. */
  choice: z.enum(['shown', 'hidden']).nullable(),
  /** Fixed text when the setting could not be read, else null. */
  readError: z.string().nullable(),
  /**
   * True when the tenant granted the optional ReportSettings.ReadWrite.All,
   * so Weavestream can change the setting; false: the page shows the manual
   * steps instead of the buttons.
   */
  canChange: z.boolean(),
  /** Fixed result text after an action, else absent. */
  message: z.string().optional(),
});
export type MicrosoftReportNames = z.infer<typeof microsoftReportNamesSchema>;

/**
 * `show` turns concealment off (real names), `conceal` turns it back on,
 * `keep` records "leave the tenant alone" and changes nothing.
 */
export const microsoftReportNamesActionSchema = z.object({ action: z.enum(['show', 'conceal', 'keep']) }).strict();
export type MicrosoftReportNamesAction = z.infer<typeof microsoftReportNamesActionSchema>;

/** Days before an OAuth app's client secret expires that Weavestream starts warning. */
export const OAUTH_SECRET_EXPIRY_WARNING_DAYS = 30;

/**
 * Fixed warning for an OAuth app client secret that expires within
 * `OAUTH_SECRET_EXPIRY_WARNING_DAYS` (or already expired), else null.
 * `expiresAt` is the date the operator entered (YYYY-MM-DD, end of day UTC).
 */
export function oauthSecretExpiryWarning(expiresAt: string | null | undefined, nowMs: number = Date.now()): string | null {
  if (!expiresAt) return null;
  const day = expiresAt.slice(0, 10);
  const end = Date.parse(`${day}T00:00:00.000Z`);
  if (!Number.isFinite(end)) return null;
  // Calendar days in UTC: the secret stops working at the end of its expiry date.
  const today = Date.parse(`${new Date(nowMs).toISOString().slice(0, 10)}T00:00:00.000Z`);
  const days = Math.round((end - today) / 86_400_000);
  if (days < 0) {
    return `The client secret expired on ${day}. Create a new secret and save it on the integration's App tab, or connections stop working.`;
  }
  if (days > OAUTH_SECRET_EXPIRY_WARNING_DAYS) return null;
  const when = days === 0 ? 'today' : `in ${days} day${days === 1 ? '' : 's'}`;
  return `The client secret expires on ${day} (${when}). Create a new secret and save it on the integration's App tab before then.`;
}

const httpsUrlSchema = z
  .string()
  .url()
  .max(2048)
  .refine((value) => value.startsWith('https://'), 'OAuth endpoints must use https://');

/**
 * A driver that connects through OAuth declares its provider endpoints and
 * scopes here. The framework owns the flow; the reserved authorize
 * parameters (client_id, redirect_uri, response_type, scope, state,
 * code_challenge*) always win over `extraAuthorizeParams`.
 *
 * `consentFlow`:
 *   - `authorization_code` (default): authorization code with PKCE; the
 *     refresh token is stored.
 *   - `admin_consent`: a tenant admin grants the app's application
 *     permissions (Microsoft); no user token is ever stored. Access tokens
 *     are minted per tenant with client credentials, `tokenUrl` carries a
 *     `{tenant}` placeholder, `clientCredentialsScope` is the requested
 *     scope, and `scopes` lists the application permissions (token roles).
 */
export const driverOAuthDescriptorSchema = z
  .object({
    provider: integrationOAuthProviderSchema,
    consentFlow: z.enum(['authorization_code', 'admin_consent']).optional(),
    authorizeUrl: httpsUrlSchema,
    tokenUrl: httpsUrlSchema,
    revokeUrl: httpsUrlSchema.optional(),
    scopes: z.array(z.string().min(1).max(256)).min(1).max(50),
    /** Scope of the client-credentials token (admin consent only). */
    clientCredentialsScope: httpsUrlSchema.optional(),
    /** Optional grouping of `scopes` for the settings card (e.g. by purpose). */
    scopeGroups: z
      .array(z.object({ label: z.string().min(1).max(80), scopes: z.array(z.string().min(1).max(256)).min(1).max(50) }).strict())
      .max(10)
      .optional(),
    extraAuthorizeParams: z.record(z.string(), z.string().max(256)).optional(),
  })
  .strict()
  .refine((d) => d.consentFlow !== 'admin_consent' || (d.clientCredentialsScope !== undefined && d.tokenUrl.includes('{tenant}')), {
    message: 'Admin-consent descriptors need clientCredentialsScope and a {tenant} token URL',
  });
export type DriverOAuthDescriptor = z.infer<typeof driverOAuthDescriptorSchema>;

// ---------------------------------------------------------------------
// Setup guide (step-by-step provider setup shown in the UI)
// ---------------------------------------------------------------------

/** Values the UI fills in at render time (they depend on the install). */
export const setupGuideComputedValueSchema = z.enum(['redirectUri', 'scopes', 'authorizedOrigin']);
export type SetupGuideComputedValue = z.infer<typeof setupGuideComputedValueSchema>;

const setupGuideLabelSchema = z.string().min(1).max(80);

/**
 * One numbered setup step. `body` is plain text with a tiny markdown
 * subset (blank-line paragraphs, `- ` bullets, `**bold**`) that the UI
 * renders as React elements, never as HTML. Links are https only.
 */
export const setupGuideStepSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{1,48}$/),
    title: z.string().min(1).max(120),
    body: z.string().min(1).max(3000),
    copyValues: z
      .array(
        z.union([
          z.object({ label: setupGuideLabelSchema, value: z.string().min(1).max(2048) }).strict(),
          z.object({ label: setupGuideLabelSchema, computed: setupGuideComputedValueSchema }).strict(),
        ]),
      )
      .max(6)
      .optional(),
    links: z
      .array(z.object({ label: setupGuideLabelSchema, href: httpsUrlSchema }).strict())
      .max(6)
      .optional(),
  })
  .strict();
export type SetupGuideStep = z.infer<typeof setupGuideStepSchema>;

export const setupGuideSchema = z
  .array(setupGuideStepSchema)
  .min(1)
  .max(20)
  .refine((steps) => new Set(steps.map((s) => s.id)).size === steps.length, 'Setup guide step ids must be unique');

/**
 * Result of a "Check setup" run. `passedStepIds` turn green in the guide;
 * each failure names the step to revisit with a fixed message (provider
 * error text is never passed through).
 */
export const integrationSetupCheckSchema = z.object({
  ok: z.boolean(),
  passedStepIds: z.array(z.string()),
  /** `stepId` null: a problem not tied to one step (e.g. rate limited, try again). */
  failures: z.array(z.object({ stepId: z.string().nullable(), message: z.string() })),
  /** A step the check could not verify: neither passed nor failed, with a fixed note. */
  notes: z.array(z.object({ stepId: z.string(), message: z.string() })).optional(),
});
export type IntegrationSetupCheck = z.infer<typeof integrationSetupCheckSchema>;

export const driverDescriptorSchema = z
  .object({
  /** Stable id used as `Integration.driver` and in registry lookups. */
  key: z.string().min(1),
  label: z.string().min(1),
  description: z.string().nullable(),
  /** SVG path key the UI should resolve from its icon set. */
  iconKey: z.string().nullable(),
  /** Editable `Integration.config` shape. */
  configFields: z.array(driverFieldDescriptorSchema),
  /** Editable `IntegrationSecret` shape (write-only, never returned). */
  secretFields: z.array(driverFieldDescriptorSchema),
  /**
   * Resources this driver knows how to fetch. Asset-import (`pull`) drivers
   * declare at least one resource; security drivers (e.g. Cloudflare)
   * carry an empty array — they don't sync records into Weavestream
   * Assets, so per-resource layouts and field mappings don't apply.
   */
  resources: z.array(driverResourceDescriptorSchema).default([]),
  /** Present when the driver connects with the OAuth authorization-code flow. */
  oauth: driverOAuthDescriptorSchema.optional(),
  /** Optional step-by-step provider setup guide rendered in the UI. */
  setupGuide: setupGuideSchema.optional(),
  /**
   * Dotted `config` keys that hold a URL the stored secret is sent to
   * (e.g. `baseUrl`, `auth.tokenUrl`). A save that moves any of them to a
   * new origin must carry a full new secret, so a stored key is never sent
   * to a host it was not entered for. Absent: no binding.
   */
  secretBoundConfigKeys: z.array(z.string().min(1).max(128)).max(8).optional(),
  /** Driver capabilities surfaced to the UI. */
  capabilities: z.object({
    /**
     * Distinguishes asset-import drivers from outbound/security drivers.
     * `pull` (default): driver pages records from the upstream system
     * and the framework projects them onto Asset rows. `security`:
     * driver manages an external resource where Weavestream is the
     * source of truth (e.g. Cloudflare IP lists).
     */
    kind: z.enum(['pull', 'security']).default('pull'),
    /** Driver can list source orgs to populate the matcher. */
    listSourceOrgs: z.boolean(),
    /** Driver supports `dryRun` semantics. */
    dryRun: z.boolean(),
    /**
     * Phase 12 — driver exposes a read-only ticketing surface
     * (`listTickets`, `getTicket`). When true the generic
     * `/v1/companies/:companyId/tickets` route surfaces a Tickets
     * sidebar entry for every company that has an active mapping for
     * this integration. Default false: a driver that does not
     * implement the optional ticket methods is silently skipped by
     * the dispatcher.
     */
    ticketing: z.boolean().default(false),
    /**
     * Driver participates in the Breeze reconstruction-completeness model:
     * its synced records are a disaster-recovery dossier, so the framework
     * evaluates the ten documentation capabilities (credentials, backup /
     * restore, rebuild steps, …) after every authoritative sync and
     * surfaces "Reconstruction checklist: …" gaps for absent ones. Default
     * false: asset-projection drivers (NinjaOne, Action1, UniFi, …) only
     * mirror inventory fields — scoring them against dossier requirements
     * would report permanently-missing capabilities they never claimed to
     * provide.
     */
    reconstructionCompleteness: z.boolean().default(false),
    /**
     * The driver's config is an API definition (Custom API), edited with
     * the definition editor instead of `DriverFieldsEditor`. The UI reads
     * this flag and never checks a driver key. Absent means false.
     */
    apiDefinition: z.boolean().optional(),
    /**
     * The driver can read a source org's company profile (phone, address,
     * website) for the opt-in per-mapping profile fill. Absent means false.
     */
    companyProfile: z.boolean().optional(),
    /**
     * The Organizations tab offers "Suggest matches" (company match
     * suggestions, bulk accept, create companies). Absent means false.
     */
    matchSuggestions: z.boolean().optional(),
  }),
  })
  .superRefine((driver, ctx) => {
    const keys = driver.resources.map((resource) => resource.key);
    if (new Set(keys).size !== keys.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['resources'],
        message: 'Resource keys must be unique',
      });
      return;
    }

    const resourcesByKey = new Map(driver.resources.map((resource) => [resource.key, resource]));
    for (const [index, resource] of driver.resources.entries()) {
      for (const dependency of resource.dependsOnResourceKeys) {
        if (!resourcesByKey.has(dependency)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['resources', index, 'dependsOnResourceKeys'],
            message: `Unknown resource dependency: ${dependency}`,
          });
        }
      }
    }

    const visiting = new Set<string>();
    const visited = new Set<string>();
    const hasCycle = (key: string): boolean => {
      if (visiting.has(key)) return true;
      if (visited.has(key)) return false;
      visiting.add(key);
      const resource = resourcesByKey.get(key);
      for (const dependency of resource?.dependsOnResourceKeys ?? []) {
        if (resourcesByKey.has(dependency) && hasCycle(dependency)) return true;
      }
      visiting.delete(key);
      visited.add(key);
      return false;
    };
    if (keys.some(hasCycle)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['resources'],
        message: 'Resource dependency graph contains a cycle',
      });
    }
});

export type DriverDescriptor = z.infer<typeof driverDescriptorSchema>;

// ---------------------------------------------------------------------
// Integration CRUD (global SUPER_ADMIN-only)
// ---------------------------------------------------------------------

export const createIntegrationSchema = z.object({
  driver: z.string().min(1),
  name: z.string().min(1).max(100),
  /** Driver-validated config blob (no secrets). */
  config: z.record(z.string(), z.unknown()).default({}),
  /** Driver-validated secret blob — encrypted before persisting. */
  secret: z.record(z.string(), z.unknown()).optional(),
  /** Optional 5-field cron expression. NULL disables scheduled syncs. */
  syncCron: z.string().nullable().optional(),
  status: integrationStatusSchema.default('PAUSED'),
});

export const updateIntegrationSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    /** Replace secret bundle. Omit to leave the existing ciphertext alone. */
    secret: z.record(z.string(), z.unknown()).optional(),
    /** Set to `null` to wipe the stored secret. */
    clearSecret: z.boolean().optional(),
    syncCron: z.string().nullable().optional(),
    status: integrationStatusSchema.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: 'At least one field must be provided',
  });

export type CreateIntegrationInput = z.infer<typeof createIntegrationSchema>;
export type UpdateIntegrationInput = z.infer<typeof updateIntegrationSchema>;

/**
 * Phase 11.1 — per-resource configuration carried on an Integration.
 *
 * Every `(integration, resourceKey)` pair owns its own asset layout,
 * match-keys, and field mappings. Snapshotted onto the parent
 * `IntegrationDto.resources` array so the UI can render the per-
 * resource tabs without a second round-trip.
 */
export const integrationResourceDtoSchema = z.object({
  id: z.guid(),
  integrationId: z.guid(),
  resourceKey: z.string(),
  /** Driver-declared label (snapshotted from the descriptor). */
  resourceLabel: z.string(),
  enabled: z.boolean(),
  targetKind: integrationTargetKindSchema,
  targetConfig: z.record(z.string(), z.unknown()),
  dependsOnResourceKeys: z.array(driverResourceKeySchema),
  assetLayoutId: z.guid().nullable(),
  assetLayoutName: z.string().nullable(),
  matchKeyFieldIds: z.array(z.guid()),
  /** Snapshot of total field mappings configured for this resource. */
  fieldMappingCount: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type IntegrationResourceDto = z.infer<typeof integrationResourceDtoSchema>;

export const createIntegrationResourceSchema = z.object({
  resourceKey: z.string().min(1),
});

export const updateIntegrationResourceSchema = z
  .object({
    enabled: z.boolean().optional(),
    /** Set to a UUID to attach a layout, or `null` to detach. Detaching while field mappings exist is rejected. */
    assetLayoutId: z.guid().nullable().optional(),
    /** Replace-all set of match-key AssetField ids on the chosen layout. */
    matchKeyFieldIds: z.array(z.guid()).optional(),
    /** Target-kind-specific operator configuration. The API re-validates this against the immutable driver descriptor. */
    targetConfig: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: 'At least one field must be provided',
  });

export type CreateIntegrationResourceInput = z.infer<typeof createIntegrationResourceSchema>;
export type UpdateIntegrationResourceInput = z.infer<typeof updateIntegrationResourceSchema>;

/**
 * "Map layouts" on an existing layout: make sure it has the field the
 * resource matches on (the driver's recommended match-key field), creating
 * it when missing. Only that one minimal field is ever created.
 */
export const ensureResourceMatchFieldSchema = z
  .object({
    assetLayoutId: z.guid(),
    /** A standard field to create instead of the match field. */
    sourceField: z.string().min(1).max(60).optional(),
  })
  .strict();
export type EnsureResourceMatchFieldInput = z.infer<typeof ensureResourceMatchFieldSchema>;

export interface EnsureResourceMatchFieldResult {
  fieldId: string;
  /** False when the layout already had a compatible field with that slug. */
  created: boolean;
}

export const integrationDtoSchema = z.object({
  id: z.guid(),
  driver: z.string(),
  name: z.string(),
  status: integrationStatusSchema,
  config: z.record(z.string(), z.unknown()),
  syncCron: z.string().nullable(),
  /**
   * Cron actually in effect for this integration: the row's own
   * `syncCron` if set, otherwise the global `INTEGRATION_SYNC_DEFAULT_CRON`,
   * or `null` if the global default is disabled (`off`).
   */
  effectiveSyncCron: z.string().nullable(),
  hasSecret: z.boolean(),
  /**
   * False when the saved config needs no secret to run (a Custom API
   * definition with no authentication). The UI treats such an
   * integration as having its credentials. Derived on the server.
   */
  credentialsRequired: z.boolean(),
  /** Last 4 chars of every secret value, by key — used for masked display. */
  secretMask: z.record(z.string(), z.string()).nullable(),
  /**
   * Per-resource config snapshots. Always non-empty (the seed migration
   * + create flow guarantee at least one resource row exists per
   * integration). Single-resource drivers expose one entry; UniFi
   * exposes one per declared resource.
   */
  resources: z.array(integrationResourceDtoSchema),
  lastRunAt: z.string().nullable(),
  lastRunStatus: z.string().nullable(),
  createdBy: z.guid().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Snapshot of total enabled mappings (cheap counter for the list). */
  mappingCount: z.number().int(),
});

export type IntegrationDto = z.infer<typeof integrationDtoSchema>;

// ---------------------------------------------------------------------
// Source-org listing (driver step 1)
// ---------------------------------------------------------------------

export const sourceOrgSchema = z.object({
  externalId: z.string().min(1),
  name: z.string().min(1),
  /** Optional driver-rendered hint shown next to the row. */
  hint: z.string().nullable().optional(),
  /**
   * Other names the source knows the org by (a parent or top-level name),
   * used only to suggest company matches.
   */
  aliases: z.array(z.string().min(1).max(200)).max(8).optional(),
});

export type SourceOrgDto = z.infer<typeof sourceOrgSchema>;

// ---------------------------------------------------------------------
// Source-field listing (driver step 3)
// ---------------------------------------------------------------------

export const sourceFieldSchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
  /** Most-likely Weavestream field type — drives the suggested target. */
  hintType: z
    .enum([
      'TEXT',
      'TEXTAREA',
      'NUMBER',
      'DATE',
      'DATETIME',
      'BOOLEAN',
      'EMAIL',
      'URL',
      'IP_ADDRESS',
      'TAGS',
    ])
    .nullable(),
  description: z.string().nullable().optional(),
  /** True when the driver guarantees a value is always present. */
  alwaysPresent: z.boolean().default(true),
});

export type SourceFieldDto = z.infer<typeof sourceFieldSchema>;

// ---------------------------------------------------------------------
// Company-mapping CRUD (tenant-scoped via the chosen company_id)
// ---------------------------------------------------------------------
//
// Per-company mappings carry ONLY the per-tenant fan-out info (which
// company, which upstream org, optional driver filter). Layout +
// match-key + field mappings live on the parent `Integration` and are
// shared across every per-company mapping for that integration.

export const createIntegrationCompanyMappingSchema = z.object({
  companyId: z.guid(),
  externalOrgId: z.string().min(1),
  externalOrgName: z.string().nullable().optional(),
  enabled: z.boolean().default(true),
  filter: z.record(z.string(), z.unknown()).default({}),
});

export const updateIntegrationCompanyMappingSchema = z
  .object({
    companyId: z.guid().optional(),
    externalOrgName: z.string().nullable().optional(),
    enabled: z.boolean().optional(),
    filter: z.record(z.string(), z.unknown()).optional(),
    profileFillEnabled: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: 'At least one field must be provided',
  });

export type CreateIntegrationCompanyMappingInput = z.infer<
  typeof createIntegrationCompanyMappingSchema
>;
export type UpdateIntegrationCompanyMappingInput = z.infer<
  typeof updateIntegrationCompanyMappingSchema
>;

export const integrationCompanyMappingDtoSchema = z.object({
  id: z.guid(),
  integrationId: z.guid(),
  companyId: z.guid(),
  companyName: z.string().nullable(),
  externalOrgId: z.string(),
  externalOrgName: z.string().nullable(),
  enabled: z.boolean(),
  filter: z.record(z.string(), z.unknown()),
  /** Opt-in: fill the company's phone, address and website from the source (preserve_manual). */
  profileFillEnabled: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type IntegrationCompanyMappingDto = z.infer<typeof integrationCompanyMappingDtoSchema>;

// ---------------------------------------------------------------------
// Field-mapping CRUD (GLOBAL — one row per (integration, sourceField))
// ---------------------------------------------------------------------

const transformOptionStringSchema = z.string().max(4096);
const transformPathSchema = z.string().min(1).max(4096);
const transformPathArraySchema = z.array(transformPathSchema).min(1).max(128);
const simpleTransformStep = <T extends string>(op: T) => z.object({ op: z.literal(op) }).strict();
const enumLookupMappingSchema = z
  .record(transformOptionStringSchema, transformOptionStringSchema)
  .superRefine((mapping, ctx) => {
    if (Object.keys(mapping).length > 128) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'enum_lookup mapping may contain at most 128 entries',
      });
    }
  });
const enumLookupStepSchema = z
  .object({
    op: z.literal('enum_lookup'),
    mapping: enumLookupMappingSchema,
    fallback: transformOptionStringSchema.optional(),
  })
  .strict();

export const integrationTransformStepSchema = z.discriminatedUnion('op', [
  simpleTransformStep('trim'),
  simpleTransformStep('lowercase'),
  simpleTransformStep('uppercase'),
  simpleTransformStep('to_number'),
  z
    .object({
      op: z.literal('to_boolean'),
      truthy: z.array(transformOptionStringSchema).max(128).optional(),
      falsy: z.array(transformOptionStringSchema).max(128).optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal('to_date'),
      format: transformOptionStringSchema.optional(),
    })
    .strict(),
  enumLookupStepSchema,
  z.object({ op: z.literal('first_nonempty'), paths: transformPathArraySchema }).strict(),
  z
    .object({
      op: z.literal('join'),
      paths: transformPathArraySchema,
      separator: transformOptionStringSchema,
    })
    .strict(),
  z
    .object({ op: z.literal('format_bytes'), precision: z.number().int().min(0).max(6).optional() })
    .strict(),
  simpleTransformStep('normalize_cidr'),
  simpleTransformStep('normalize_ip'),
  z
    .object({
      op: z.literal('markdown_table'),
      columns: z
        .array(
          z
            .object({
              header: transformOptionStringSchema,
              path: transformPathSchema,
            })
            .strict(),
        )
        .min(1)
        .max(128),
    })
    .strict(),
]);
export type IntegrationTransformStep = z.infer<typeof integrationTransformStepSchema>;

export const integrationTransformSchema = z
  .object({
    steps: z.array(integrationTransformStepSchema).min(1).max(16),
  })
  .strict()
  .superRefine((transform, ctx) => {
    if (persistedJsonByteLength(transform) > 65_536) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'transform must serialize to at most 65536 bytes',
      });
    }
  });
export type IntegrationTransform = z.infer<typeof integrationTransformSchema>;

export const fieldMappingDraftSchema = z
  .object({
  sourceField: z.string().min(1),
    targetFieldId: z.guid().nullable().optional(),
    targetPath: z.string().min(1).max(4096).nullable().optional(),
  syncDirection: integrationSyncDirectionSchema.default('source_wins'),
    transform: integrationTransformSchema.nullable().optional(),
  })
  .refine(
    (mapping) => Number(mapping.targetFieldId != null) + Number(mapping.targetPath != null) === 1,
    { message: 'Exactly one of targetFieldId or targetPath must be provided' },
  );

export const replaceFieldMappingsSchema = z.object({
  mappings: z.array(fieldMappingDraftSchema),
});

export type FieldMappingDraft = z.infer<typeof fieldMappingDraftSchema>;
export type ReplaceFieldMappingsInput = z.infer<typeof replaceFieldMappingsSchema>;

export const integrationFieldMappingDtoSchema = z.object({
  id: z.guid(),
  /** Phase 11.1 — scoped per resource (devices vs clients vs records). */
  resourceId: z.guid(),
  resourceKey: z.string(),
  sourceField: z.string(),
  /**
   * Whether the last complete sync received this source field on any
   * record. False: the source stopped sending it and the layout field keeps
   * its last value. Null: unknown (not synced yet).
   */
  receivedInLastSync: z.boolean().nullable(),
  targetFieldId: z.guid().nullable(),
  targetPath: z.string().nullable(),
  targetFieldSlug: z.string().nullable(),
  targetFieldName: z.string().nullable(),
  targetFieldType: z.string().nullable(),
  syncDirection: integrationSyncDirectionSchema,
  transform: integrationTransformSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type IntegrationFieldMappingDto = z.infer<typeof integrationFieldMappingDtoSchema>;

// ---------------------------------------------------------------------
// Sync run history
// ---------------------------------------------------------------------

export const triggerSyncSchema = z.object({
  dryRun: z.boolean().default(false),
  mode: integrationSyncModeSchema.default('incremental'),
  /**
   * Accept held source changes: archive held removals (the two-miss rule
   * still applies), write pages despite field drift, rebuild the field
   * baseline, and clear both holds. Needs `integration.manage` in addition
   * to `sync.trigger`; always runs as a full sync and never as a dry run.
   */
  acceptSourceChanges: z.boolean().default(false),
});

export type TriggerSyncInput = z.infer<typeof triggerSyncSchema>;

/**
 * A sync hold on one (company mapping, resource): Weavestream stopped
 * writing or archiving because the source changed in a way that could lose
 * synced data. `removal`: a full traversal would have archived too many
 * records at once. `field`: the source stopped sending a field that was
 * always present. `version`: the source reported a schema version
 * Weavestream does not know (one row per company, for all its resources).
 * Cleared by a clean run or by accepting the changes.
 */
export const integrationSyncHoldSchema = z.object({
  kind: z.enum(['removal', 'field', 'version']),
  resourceKey: z.string(),
  resourceLabel: z.string(),
  companyId: z.guid(),
  companyName: z.string().nullable(),
  since: z.string().nullable(),
  /** Short operator text: a count, or the field paths. Never a value. */
  detail: z.string(),
});
export type IntegrationSyncHoldDto = z.infer<typeof integrationSyncHoldSchema>;

export const integrationSyncRunDtoSchema = z.object({
  id: z.guid(),
  integrationId: z.guid(),
  kind: integrationRunKindSchema,
  mode: integrationSyncModeSchema,
  status: integrationRunStatusSchema,
  dryRun: z.boolean(),
  triggeredBy: z.guid().nullable(),
  /**
   * Resolved actor for the run. NULL when `triggeredBy` is null
   * (scheduled / system runs) or the user has been removed since
   * triggering. Hydrated server-side so the UI never shows raw UUIDs.
   */
  triggeredByUser: z
    .object({
      id: z.guid(),
      name: z.string(),
      email: z.string(),
    })
    .nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  totals: z.record(z.string(), z.unknown()).nullable(),
  error: z.string().nullable(),
  createdAt: z.string(),
  /**
   * Early warning: the server release the source reported for this run
   * (Breeze `/health` `version`). Null when the source reports none, the
   * read failed, or the run predates the column.
   */
  sourceServerVersion: z.string().max(64).nullable(),
  /** The source API schema version seen for this run (Breeze `schemaVersion`). */
  sourceSchemaVersion: z.string().max(64).nullable(),
  /**
   * Set when the server release differs from the one of the previous run
   * that reported a release. Null when unchanged or unknown.
   */
  sourceVersionChange: z.object({ from: z.string().max(64), to: z.string().max(64) }).nullable(),
});

export type IntegrationSyncRunDto = z.infer<typeof integrationSyncRunDtoSchema>;

export const integrationSyncRunCompanyResultDtoSchema = z.object({
  id: z.guid(),
  syncRunId: z.guid(),
  integrationCompanyMappingId: z.guid(),
  companyId: z.guid(),
  companyName: z.string().nullable(),
  status: integrationRunStatusSchema,
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  totals: z.record(z.string(), z.unknown()).nullable(),
  conflicts: z.array(z.unknown()).nullable(),
  error: z.string().nullable(),
  createdAt: z.string(),
});

export type IntegrationSyncRunCompanyResultDto = z.infer<
  typeof integrationSyncRunCompanyResultDtoSchema
>;

// ---------------------------------------------------------------------
// Aggregate counters carried in `IntegrationSyncRunCompanyResult.totals`
// and rolled up into `IntegrationSyncRun.totals`. Co-located here so
// both worker (writer) and admin UI (reader) share the source of truth.
// ---------------------------------------------------------------------

const baseSyncRunTotalsShape = {
  fetched: z.number().int().nonnegative().default(0),
  created: z.number().int().nonnegative().default(0),
  updated: z.number().int().nonnegative().default(0),
  unchanged: z.number().int().nonnegative().default(0),
  claimed: z.number().int().nonnegative().default(0),
  archived: z.number().int().nonnegative().default(0),
  skippedAmbiguous: z.number().int().nonnegative().default(0),
  skippedManual: z.number().int().nonnegative().default(0),
  /**
   * Records that resolved to an existing Weavestream asset which has
   * been archived by an operator. The runner refuses to refresh
   * archived rows so the operator's archive intent is preserved —
   * the next run either picks up a Restore (and resumes updates) or
   * the row is purged and the next sync creates a fresh asset.
   */
  skippedArchived: z.number().int().nonnegative().default(0),
  stale: z.number().int().nonnegative().default(0),
  restored: z.number().int().nonnegative().default(0),
  blocked: z.number().int().nonnegative().default(0),
  secretBlocked: z.number().int().nonnegative().default(0),
  missingDependency: z.number().int().nonnegative().default(0),
  errors: z.number().int().nonnegative().default(0),
  /**
   * Resource walks that finished incomplete: some records carried a gap, so
   * last-known-good data was kept and nothing was marked stale. Set even when
   * a resumed walk saw no new gap, so the run still shows warnings.
   */
  incomplete: z.number().int().nonnegative().default(0),
  /**
   * Integration-owned records a full traversal did not see but did not
   * archive yet: a first miss, a miss inside the 12-hour wait, or a miss
   * under a mass-removal hold. Absent on older runs (read as 0).
   */
  notSeen: z.number().int().nonnegative().default(0),
  /**
   * Records synced with one or more values replaced by `[withheld]`
   * because they looked like credentials. The record was written; the run
   * shows warnings. Absent on older runs (read as 0).
   */
  redacted: z.number().int().nonnegative().default(0),
  /**
   * Resource walks paused because the source reported a schema version
   * Weavestream does not know: nothing was written or archived. Absent on
   * older runs (read as 0).
   */
  paused: z.number().int().nonnegative().default(0),
  /**
   * Records a mass-removal hold kept: a full run did not see them, and so
   * many went missing at once that nothing was archived. The run shows
   * warnings until an admin accepts the change or the records come back.
   * Absent on older runs (read as 0).
   */
  held: z.number().int().nonnegative().default(0),
} as const;

export const syncRunResourceTotalsSchema = z.object({
  ...baseSyncRunTotalsShape,
  /** Internal mapping-job state used to make whole-DAG retries replacement-based. */
  status: z.enum(['succeeded', 'failed']).optional(),
});
export type SyncRunResourceTotals = z.infer<typeof syncRunResourceTotalsSchema>;

export const syncRunTotalsSchema = z.object({
  ...baseSyncRunTotalsShape,
  /**
   * Phase 11.1 — per-resource breakdown, keyed by `resourceKey`. The
   * top-level counters above are the sum across every resource the
   * mapping ran. Optional so legacy single-resource rows pre-migration
   * still parse.
   */
  byResource: z.record(z.string(), syncRunResourceTotalsSchema).optional(),
});

export type SyncRunTotals = z.infer<typeof syncRunTotalsSchema>;

export const syncRunConflictSchema = z.object({
  kind: z.enum([
    'ambiguous_match', 'manual_skip', 'validation_error', 'driver_error', 'secret_blocked',
    // A value that looked like a credential was replaced by `[withheld]`;
    // the rest of the record was synced.
    'secret_redacted',
    // Same match key, different identity (Entra object id): nothing written.
    'identity_conflict',
    // Information only (records left out on purpose): no effect on the run status.
    'note',
  ]),
  externalId: z.string(),
  /** Free-form summary line for the run viewer. */
  message: z.string(),
  /** Up to ~5 conflicting asset ids surfaced for the operator to triage. */
  candidateAssetIds: z.array(z.guid()).optional(),
});

export type SyncRunConflict = z.infer<typeof syncRunConflictSchema>;

export const integrationProvenanceSchema = z
  .object({
    integrationId: z.guid(),
    externalOrgId: z.string().min(1).max(256),
    resourceKey: z.string().min(1).max(256),
    externalId: z.string().min(1).max(1024),
    sourceRevision: z.string().max(256).nullable(),
    sourceFingerprint: z.string().max(256).nullable(),
    firstSeenAt: z.string().datetime(),
    lastSeenAt: z.string().datetime(),
    lastSyncedAt: z.string().datetime().nullable(),
    ownership: z.enum(['breeze', 'weavestream']),
    state: integrationSyncStateSchema,
  })
  .strict();
export type SafeIntegrationProvenance = z.infer<typeof integrationProvenanceSchema>;

const sensitiveGapKeyPattern =
  /(secret|password|passwd|token|apikey|authorization|credential|privatekey|rawpayload|rawbody|rawrequest|rawresponse)/;
const sensitiveGapValuePatterns = [
  /\b(?:bearer|basic)\s+\S{8,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  /(?:^|[?&;\s])(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|authorization)=\S+/i,
  /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i,
  /\b(?:gh[pousr]_|xox[baprs]-|sk-(?:live-|test-)?)[A-Za-z0-9_-]{16,}\b/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
];

const containsSensitiveGapMetadata = (value: unknown): boolean => {
  if (typeof value === 'string') {
    return sensitiveGapValuePatterns.some((pattern) => pattern.test(value));
  }
  if (Array.isArray(value)) {
    return value.some(containsSensitiveGapMetadata);
  }
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).some(([key, entry]) => {
      const normalizedKey = key.replace(/[^a-z0-9]/gi, '').toLowerCase();
      return sensitiveGapKeyPattern.test(normalizedKey) || containsSensitiveGapMetadata(entry);
    });
  }
  return false;
};

const containsUndefinedGapMetadata = (value: unknown): boolean => {
  if (value === undefined) return true;
  if (Array.isArray(value)) return value.some(containsUndefinedGapMetadata);
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(containsUndefinedGapMetadata);
  }
  return false;
};

const gapCodeSchema = z.string().min(1).max(128);
const gapIdentitySchema = z.string().min(1).max(512);
const allowlistedGapDetailsSchema = z
  .object({
    reasonCode: gapCodeSchema.optional(),
    fieldPaths: z.array(z.string().min(1).max(512)).max(64).optional(),
    dependencyResourceKey: driverResourceKeySchema.optional(),
    dependencyExternalId: gapIdentitySchema.optional(),
    validationCodes: z.array(gapCodeSchema).max(64).optional(),
    unsupportedCapability: gapCodeSchema.optional(),
    candidateCount: z.number().int().nonnegative().max(1_000_000).optional(),
    sourceResource: driverResourceKeySchema.optional(),
    sourceOrgId: z.string().min(1).max(256).optional(),
    sourceId: gapIdentitySchema.optional(),
    targetKind: integrationTargetKindSchema.optional(),
    targetId: gapIdentitySchema.optional(),
    statusCode: z.number().int().nonnegative().max(999).optional(),
    retryable: z.boolean().optional(),
    schemaVersion: z.number().int().min(1).max(65_535).optional(),
  })
  .strict()
  .superRefine((details, ctx) => {
    if (persistedJsonByteLength(details) > 4096) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'details must serialize to at most 4096 bytes',
      });
    }
  });

const boundedGapDetailsSchema = z
  .unknown()
  .superRefine((details, ctx) => {
    if (containsUndefinedGapMetadata(details)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'details must contain only JSON values',
      });
    }
    if (containsSensitiveGapMetadata(details)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'details must not contain sensitive keys or credential-like values',
      });
    }
  })
  .pipe(allowlistedGapDetailsSchema);

const reconstructionGapShape = {
  companyId: z.guid(),
  integrationCompanyMappingId: z.guid(),
  resourceId: z.guid(),
  externalId: z.string().max(512).nullable(),
  kind: reconstructionGapKindSchema,
  message: z.string().min(1).max(512),
  details: boundedGapDetailsSchema,
  firstSeenAt: z.string().datetime(),
  lastSeenAt: z.string().datetime(),
  resolvedAt: z.string().datetime().nullable(),
} as const;

export const integrationReconstructionGapInputSchema = z.object(reconstructionGapShape).strict();
export type IntegrationReconstructionGapInput = z.infer<
  typeof integrationReconstructionGapInputSchema
>;

export const integrationReconstructionGapDtoSchema = z
  .object({ id: z.guid(), ...reconstructionGapShape })
  .strict();
export type IntegrationReconstructionGapDto = z.infer<typeof integrationReconstructionGapDtoSchema>;

// ---------------------------------------------------------------------
// Safe, explicit reconstruction administration/read DTOs. These schemas
// deliberately omit provider configuration, upstream values and the raw
// provenance/gap JSON persisted by the worker.
// ---------------------------------------------------------------------

export const reconstructionCompletenessCountsSchema = z
  .object({
    synchronizedCurrent: z.number().int().nonnegative(),
    manuallyDocumented: z.number().int().nonnegative(),
    secretBlocked: z.number().int().nonnegative(),
    missing: z.number().int().nonnegative(),
    stale: z.number().int().nonnegative(),
    synchronizationError: z.number().int().nonnegative(),
  })
  .strict();
export type ReconstructionCompletenessCounts = z.infer<
  typeof reconstructionCompletenessCountsSchema
>;

export const integrationCompletenessQuerySchema = z
  .object({
    mappingId: z.guid().optional(),
    resourceId: z.guid().optional(),
  })
  .strict();
export type IntegrationCompletenessQuery = z.infer<typeof integrationCompletenessQuerySchema>;

export const integrationCompletenessRowSchema = z
  .object({
    id: z.guid(),
    companyId: z.guid(),
    companyName: z.string().min(1).max(256),
    integrationCompanyMappingId: z.guid(),
    resourceId: z.guid(),
    resourceKey: driverResourceKeySchema,
    resourceLabel: z.string().min(1).max(256),
    counts: reconstructionCompletenessCountsSchema,
    evaluatedAt: z.string().datetime(),
    lastSuccessfulSyncAt: z.string().datetime().nullable(),
  })
  .strict();
export type IntegrationCompletenessRow = z.infer<typeof integrationCompletenessRowSchema>;

export const integrationCompletenessResponseSchema = z
  .object({
    counts: reconstructionCompletenessCountsSchema,
    rows: z.array(integrationCompletenessRowSchema).max(10_000),
  })
  .strict();
export type IntegrationCompletenessResponse = z.infer<
  typeof integrationCompletenessResponseSchema
>;

const reconstructionResolutionSchema = z.enum(['active', 'resolved', 'all']);
export const integrationGapsQuerySchema = z
  .object({
    mappingId: z.guid().optional(),
    resourceId: z.guid().optional(),
    kind: reconstructionGapKindSchema.optional(),
    resolution: reconstructionResolutionSchema.default('active'),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().min(1).max(4096).optional(),
  })
  .strict();
export type IntegrationGapsQuery = z.infer<typeof integrationGapsQuerySchema>;

export const integrationNativeTargetSchema = z
  .object({
    targetKind: integrationTargetKindSchema,
    targetId: z.guid(),
    targetLabel: z.string().min(1).max(256),
    targetHref: z.string().startsWith('/admin/companies/').max(1024).nullable(),
  })
  .strict();
export type IntegrationNativeTarget = z.infer<typeof integrationNativeTargetSchema>;

export const integrationGapRowSchema = z
  .object({
    id: z.guid(),
    companyId: z.guid(),
    companyName: z.string().min(1).max(256),
    integrationCompanyMappingId: z.guid(),
    resourceId: z.guid(),
    resourceKey: driverResourceKeySchema,
    resourceLabel: z.string().min(1).max(256),
    kind: reconstructionGapKindSchema,
    message: z.string().min(1).max(512),
    firstSeenAt: z.string().datetime(),
    lastSeenAt: z.string().datetime(),
    resolvedAt: z.string().datetime().nullable(),
    target: integrationNativeTargetSchema.nullable(),
  })
  .strict();
export type IntegrationGapRow = z.infer<typeof integrationGapRowSchema>;

export const integrationGapsPageSchema = z
  .object({
    items: z.array(integrationGapRowSchema).max(100),
    nextCursor: z.string().max(4096).nullable(),
  })
  .strict();
export type IntegrationGapsPage = z.infer<typeof integrationGapsPageSchema>;

export const integrationTargetProvenanceSchema = z
  .object({
    integrationId: z.guid(),
    integrationName: z.string().min(1).max(256),
    integrationCompanyMappingId: z.guid(),
    resourceId: z.guid(),
    sourceLabel: z.string().min(1).max(256),
    sourceResource: driverResourceKeySchema,
    ownership: z.enum(['breeze', 'weavestream']),
    state: integrationSyncStateSchema,
    firstSeenAt: z.string().datetime(),
    lastSeenAt: z.string().datetime(),
    lastSyncedAt: z.string().datetime().nullable(),
    staleSince: z.string().datetime().nullable(),
    target: integrationNativeTargetSchema,
  })
  .strict();
export type IntegrationTargetProvenance = z.infer<typeof integrationTargetProvenanceSchema>;

/**
 * Admin view of an OAuth integration's app (App tab). The client secret is
 * write-only: only `secretMask` (its last four characters) is returned.
 */
export const integrationOAuthAppSchema = z.object({
  provider: integrationOAuthProviderSchema,
  configured: z.boolean(),
  clientId: z.string().nullable(),
  secretMask: z.string().nullable(),
  /** Callback URL to register with the provider (computed from `API_URL`). */
  redirectUri: z.string(),
  /**
   * Fixed warning when `API_URL` and `APP_URL` are on different hosts (the
   * host-only session cookie is not sent to the callback), or when `API_URL`
   * is plain http on a non-loopback host (providers reject that redirect URI).
   * Null when fine.
   */
  callbackHostWarning: z.string().nullable(),
  /** Union of the scopes every registered driver of this provider requests. */
  scopes: z.array(z.string()),
  /**
   * The same scopes grouped by driver, in registry order: the first group is
   * what the first driver needs, later groups only list scopes an earlier
   * group does not already cover.
   */
  scopeGroups: z.array(z.object({ label: z.string(), scopes: z.array(z.string()) })),
  updatedAt: z.string().nullable(),
  /** Setup guide of the first registered driver of this provider, if any. */
  setupGuide: z.array(setupGuideStepSchema).optional(),
  /** Date the client secret expires (YYYY-MM-DD), as entered by the operator. */
  secretExpiresAt: z.string().nullable(),
  /** Fixed warning from 30 days before `secretExpiresAt`, else null. */
  secretExpiryWarning: z.string().nullable(),
  /** The operator's own directory (tenant) ID, used only by Check setup (Microsoft). */
  tenantId: z.string().nullable(),
});
export type IntegrationOAuthApp = z.infer<typeof integrationOAuthAppSchema>;

export const updateIntegrationOAuthAppSchema = z
  .object({
    clientId: z.string().trim().min(1).max(512),
    /**
     * Required on first save. Omit it to keep the stored secret (e.g. to
     * correct the client ID); the API rejects an omitted secret when none
     * is stored yet.
     */
    clientSecret: z.string().trim().min(1).max(512).optional(),
    /** Client secret expiry date (YYYY-MM-DD); null clears it, omitted keeps it. */
    secretExpiresAt: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a YYYY-MM-DD date')
      .refine((v) => Number.isFinite(Date.parse(`${v}T00:00:00Z`)), 'Not a valid date')
      .nullable()
      .optional(),
    /** The operator's own directory (tenant) ID (GUID); null clears it, omitted keeps it. */
    tenantId: z
      .string()
      .trim()
      .pipe(z.guid('Use the Directory (tenant) ID, a GUID'))
      .nullable()
      .optional(),
  })
  .strict();
export type UpdateIntegrationOAuthAppInput = z.infer<typeof updateIntegrationOAuthAppSchema>;

/** Status of one client-tenant connection (never carries tokens). */
export const integrationConnectionStatusSchema = z.enum(['ok', 'needs_reconnect']);
export type IntegrationConnectionStatus = z.infer<typeof integrationConnectionStatusSchema>;

/** One client tenant connected to an OAuth integration. */
export const integrationConnectionSchema = z.object({
  id: z.guid(),
  /** Google customer id / Microsoft tenant id. */
  externalOrgId: z.string(),
  /** Primary domain (Google) or tenant name (Microsoft), when known. */
  displayName: z.string().nullable(),
  /** Google: the admin account that approved. Microsoft: null. */
  connectedAs: z.string().nullable(),
  connectedAt: z.string(),
  /** Granted scopes (Google) or application permissions (Microsoft). */
  grantedScopes: z.array(z.string()),
  /** `needs_reconnect` also when the stored grant cannot be read. */
  status: integrationConnectionStatusSchema,
  lastErrorAt: z.string().nullable(),
  /** Latest finished sync of a company mapping of this tenant, if any. */
  lastSyncAt: z.string().nullable(),
  /** Microsoft only: the admin's choice about real names in usage reports. */
  reportNames: z.enum(['shown', 'hidden']).nullable(),
});
export type IntegrationConnection = z.infer<typeof integrationConnectionSchema>;

/** Connections tab of an OAuth integration. */
export const integrationConnectionsSchema = z.object({
  provider: integrationOAuthProviderSchema,
  appConfigured: z.boolean(),
  /** Callback URL registered with the provider. */
  redirectUri: z.string(),
  /** Fixed warning when the app's client secret expires within 30 days, else null. */
  appSecretExpiryWarning: z.string().nullable(),
  /** True once the app's client secret expiry date has passed. */
  appSecretExpired: z.boolean(),
  connections: z.array(integrationConnectionSchema),
});
export type IntegrationConnections = z.infer<typeof integrationConnectionsSchema>;

/** Start a connect flow: a new client tenant, or Reconnect of one connection. */
export const startIntegrationConnectionSchema = z
  .object({ connectionId: z.guid().optional() })
  .strict();
export type StartIntegrationConnectionInput = z.infer<typeof startIntegrationConnectionSchema>;

export const integrationOAuthStartResponseSchema = z.object({
  authorizeUrl: z.string().url(),
});
export type IntegrationOAuthStartResponse = z.infer<typeof integrationOAuthStartResponseSchema>;

// ---------------------------------------------------------------------
// Integration differences (standard fields a person changed)
// ---------------------------------------------------------------------

export const integrationDifferenceChoiceSchema = z.enum(['source', 'local']);
export type IntegrationDifferenceChoice = z.infer<typeof integrationDifferenceChoiceSchema>;

export const resolveIntegrationDifferenceSchema = z
  .object({
    syncRecordId: z.guid(),
    assetFieldId: z.guid(),
    choice: integrationDifferenceChoiceSchema,
  })
  .strict();
export type ResolveIntegrationDifferenceInput = z.infer<typeof resolveIntegrationDifferenceSchema>;

/**
 * Most differences one bulk request resolves; the UI loops for more. A
 * filter batch keeps whole sync records, so one record holding more
 * differences than this is resolved in a single, larger batch.
 */
export const INTEGRATION_DIFFERENCES_BULK_MAX = 500;

/**
 * Differences tab bulk resolve: either the ticked rows (`items`) or every
 * open difference matching the tab's company filter (`filter`, walked in
 * batches through `cursor`). Exactly one of the two. A filter batch never
 * splits a sync record, so it can exceed INTEGRATION_DIFFERENCES_BULK_MAX
 * when a single record has more differences than the cap.
 */
export const resolveIntegrationDifferencesBulkSchema = z
  .object({
    choice: integrationDifferenceChoiceSchema,
    items: z
      .array(z.object({ syncRecordId: z.guid(), assetFieldId: z.guid() }).strict())
      .min(1)
      .max(INTEGRATION_DIFFERENCES_BULK_MAX)
      .optional(),
    filter: z
      .object({
        companyId: z.guid().optional(),
        /** Last sync record id of the previous batch (from `nextCursor`). */
        cursor: z.guid().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((input) => (input.items === undefined) !== (input.filter === undefined), {
    message: 'Send either items or filter',
  });
export type ResolveIntegrationDifferencesBulkInput = z.infer<typeof resolveIntegrationDifferencesBulkSchema>;

/** A difference the bulk request did not resolve, with a fixed reason. */
export interface IntegrationDifferenceBulkMiss {
  syncRecordId: string;
  assetFieldId: string;
  assetName: string | null;
  reason: string;
}

export interface IntegrationDifferencesBulkResult {
  applied: number;
  /** Not attempted: no permission on that company, or no longer open. */
  skipped: IntegrationDifferenceBulkMiss[];
  /** Attempted and refused (a sync just ran, or the value does not fit the field). */
  failed: IntegrationDifferenceBulkMiss[];
  /** Filter mode: where the next batch starts, or null when the filter is done. */
  nextCursor: string | null;
}

export const integrationDifferencesQuerySchema = z
  .object({
    companyId: z.guid().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    /** Last sync record id of the previous page. */
    cursor: z.guid().optional(),
  })
  .strict();
export type IntegrationDifferencesQuery = z.infer<typeof integrationDifferencesQuerySchema>;

/** One open difference: the value in Weavestream and the source value, as display text. */
export interface IntegrationDifferenceDto {
  syncRecordId: string;
  assetFieldId: string;
  fieldLabel: string;
  localValue: string | null;
  sourceValue: string | null;
  detectedAt: string;
}

export interface IntegrationDifferenceRowDto extends IntegrationDifferenceDto {
  companyId: string;
  companyName: string;
  assetId: string;
  assetName: string;
}

export interface IntegrationDifferencesPage {
  items: IntegrationDifferenceRowDto[];
  /** Open differences across the whole filter (first page only). */
  total: number | null;
  nextCursor: string | null;
}

/**
 * Default "whose values win" order when several integrations are bound to
 * one asset (driver keys, highest priority first). Drivers missing here
 * follow in alphabetical order.
 */
export const DEFAULT_INTEGRATION_PRIORITY: readonly string[] = [
  'level',
  'ninjaone',
  'action1',
  'breeze',
  'microsoft-365',
  'google-workspace',
  'halopsa',
  'unifi',
  'cloudflare',
];

/** `PUT /settings/integration-priority`: the full order, driver keys only. */
export const updateIntegrationPrioritySchema = z
  .object({
    order: z
      .array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/))
      .min(1)
      .max(50)
      .refine((keys) => new Set(keys).size === keys.length, 'Each integration may appear once.'),
  })
  .strict();
export type UpdateIntegrationPriorityInput = z.infer<typeof updateIntegrationPrioritySchema>;

export interface IntegrationPriorityDto {
  order: Array<{ key: string; label: string }>;
}

/**
 * The effective priority order: the stored keys that are still registered,
 * then the defaults, then any other registered driver alphabetically. A
 * malformed stored value falls back to the defaults.
 */
export function resolveIntegrationPriority(stored: unknown, registered: readonly string[]): string[] {
  const known = new Set(registered);
  const out: string[] = [];
  const add = (key: unknown): void => {
    if (typeof key === 'string' && known.has(key) && !out.includes(key)) out.push(key);
  };
  if (Array.isArray(stored)) stored.forEach(add);
  DEFAULT_INTEGRATION_PRIORITY.forEach(add);
  [...registered].sort().forEach(add);
  return out;
}
