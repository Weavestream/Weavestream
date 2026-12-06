import type {
  DriverDescriptor,
  SourceFieldDto,
  SourceOrgDto,
  TicketDetailDto,
  TicketListFilter,
  TicketListResponse,
} from '@weavestream/shared';
import type {
  ReconstructionGapDetails,
  ReconstructionInput,
} from '../reconstruction/reconstruction-target.js';
import type { IntegrationSetupCheck, ReconstructionGapKind } from '@weavestream/shared';
import type { FieldType } from '@prisma/client';
import type { OAuthClientCredentials } from '../oauth/oauth-token.js';

/**
 * Phase 11 — universal integration driver port.
 *
 * Every external system Weavestream connects to (Action1, NinjaOne in
 * Phase 7, …) is implemented as a class that satisfies this interface.
 * The class is registered in `IntegrationDriverRegistry`; every
 * cross-cutting concern (encryption, persistence, scheduling, RBAC) is
 * driver-agnostic above this layer.
 *
 * Concurrency model:
 *   - `testConnection` / `listSourceOrgs` / `listSourceFields` are
 *     called from the API (controller → service) on a single request.
 *   - `fetchRecords` is called from the worker (per-mapping job). The
 *     driver MUST NOT mutate Weavestream state; it pages through the
 *     external system and yields normalised batches. The framework
 *     handles upserts, audit, sync-record bookkeeping, etc.
 *
 * Error contract:
 *   - Throw `DriverAuthError` if the credentials no longer work — the
 *     orchestrator pauses the integration and surfaces the message.
 *   - Throw `DriverRateLimitError` (with optional `retryAfterMs`) for
 *     429-style rate limits — the worker honours the hint via BullMQ
 *     backoff before retrying.
 *   - Other errors bubble up as a generic driver_error conflict in the
 *     run row; the affected mapping is failed but other mappings keep
 *     processing.
 */

export interface IntegrationContext {
  /** Decoded `Integration.config` (driver-specific JSON). */
  readonly config: Record<string, unknown>;
  /** Decoded credential bundle (driver-specific JSON). */
  readonly secret: Record<string, unknown>;
  /** Defaults pulled from env: timeout, retries, backoff. */
  readonly http: {
    readonly timeoutMs: number;
    readonly maxRetries: number;
    readonly backoffMs: number;
  };
  /** Opaque correlation id stamped on every outbound log line. */
  readonly correlationId: string;
  /**
   * Stable Weavestream integration id. Optional so existing callers /
   * tests that don't supply it keep working, but drivers that need to
   * key process-wide caches (e.g. NinjaOne's OAuth token cache) read
   * it here. NEVER use this as a tenant scope — the framework already
   * resolves that from `IntegrationCompanyMapping`.
   */
  readonly integrationId?: string;
  /**
   * Instance OAuth app credentials, set by the framework only for drivers
   * whose descriptor declares `oauth`. Drivers never read it directly:
   * `getOAuthAccessToken` / `oauthFetch` (oauth/oauth-token.ts) do.
   */
  readonly oauthClient?: OAuthClientCredentials;
  /**
   * OAuth drivers: the connection (client tenant) whose grant is in
   * `secret`. Keys the access-token cache; never a tenant scope.
   */
  readonly connectionId?: string;
  /**
   * Non-secret marker of the stored credential row and instance OAuth app
   * (row ids + updatedAt). Changes on every reconnect or app save, so the
   * OAuth access-token cache keys on it instead of hashing a secret. When
   * absent, access tokens are not cached.
   */
  readonly credentialVersion?: string;
}

export interface FetchRecordsContext extends IntegrationContext {
  /** External org id to scope the fetch to (always set for fan-out drivers). */
  readonly externalOrgId: string;
  /**
   * Resource key the runner is fetching for (e.g. 'devices', 'clients',
   * 'records'). Multi-resource drivers branch on this to hit a different
   * upstream endpoint and shape the records differently. Single-resource
   * drivers can ignore it.
   */
  readonly resourceKey: string;
  /** Mapping-level filter blob (driver-validated). */
  readonly filter: Record<string, unknown>;
  readonly mode: 'incremental' | 'full';
  readonly updatedSince: string | null;
  readonly snapshotAt: string | null;
  /**
   * A source schema version an operator accepted earlier (stored on the
   * sync checkpoint), or null. A driver that checks the source version
   * accepts this one as well as the versions it knows.
   */
  readonly acceptedSourceVersion?: string | null;
  /**
   * The run accepts held source changes (`integration.manage`): a driver
   * that checks the source version accepts any well-formed version.
   */
  readonly acceptAnySourceVersion?: boolean;
}

/**
 * A normalised record produced by the driver — keyed by the driver's
 * own field names. The framework projects this through
 * `IntegrationFieldMapping` rows onto Weavestream `AssetField` slugs.
 */
export interface LegacyDriverRecord {
  readonly reconstructionInput?: undefined;
  /** Stable, unique-within-org external id (Action1 endpoint id). */
  externalId: string;
  /** Driver-side display name; used as the asset's primary name fallback. */
  displayName: string | null;
  /**
   * Flat map of source-field key → raw value. Drivers whose resources
   * declare `minimalFields` put ONLY those fields here (normally the name
   * and the match key) so a sync never writes anything else into the
   * operator's layout fields; every other detail goes into `section`.
   */
  fields: Record<string, unknown>;
  /**
   * Optional read-only detail card for the asset page, validated by the
   * runner against `integrationSectionSchema` (shared). Plain data only,
   * never HTML. Replaced on every sync (omit it to clear); an invalid
   * section is dropped with a run warning and never fails the record.
   */
  section?: unknown;
  /**
   * Optional kind of the record in the source (e.g. NinjaOne `nodeClass`),
   * for a driver whose "Open in" page depends on it. Stored on the binding
   * and replaced on every sync; a value that is not a short token
   * (`SOURCE_KIND_PATTERN`) is stored as null.
   */
  sourceKind?: string | null;
  /**
   * Optional immutable source definition key used to select exactly one
   * configured field mapping. Records without a matching mapping are skipped.
   */
  mappingSourceField?: string;
  /** Optional driver-emitted last-modified hint (UTC ISO). */
  updatedAt: string | null;
  /** Optional bounded source revision persisted as reconstruction provenance. */
  sourceRevision?: string | null;
  /** Optional bounded source fingerprint persisted as reconstruction provenance. */
  sourceFingerprint?: string | null;
  /** Optional exact native dependency binding; source identity remains externalId. */
  bindingRef?: {
    resourceKey: string;
    externalId: string;
  };
}

export interface RecommendedDestinationField {
  sourceField: string;
  name: string;
  slug: string;
  fieldType: FieldType;
  syncDirection: 'source_wins' | 'preserve_manual' | 'manual_only';
  isPrimary: boolean;
  showInTable: boolean;
  options: Record<string, unknown>;
  /** False creates/reuses the shared layout field without mapping this resource to it. */
  mapResource?: boolean;
}

export interface RecommendedDestination {
  layout: {
    name: string;
    slug: string;
    icon: string;
    color: string;
  };
  fields: readonly RecommendedDestinationField[];
}

export interface TypedDriverRecord {
  readonly reconstructionInput: ReconstructionInput;
  readonly externalId?: never;
  readonly displayName?: never;
  readonly fields?: never;
  readonly updatedAt?: never;
}

export type DriverRecord = LegacyDriverRecord | TypedDriverRecord;

export interface DriverBlockedInput {
  kind: ReconstructionGapKind;
  externalId: string | null;
  message: string;
  details?: ReconstructionGapDetails;
}

/** A count worth showing on the run that changes nothing about it (records left out on purpose). */
export interface DriverNote {
  /** Stable key: counts of one code are added up over the run's pages. */
  code: string;
  count: number;
  /** Fixed operator text after the count, never source data. */
  message: string;
}

/**
 * Yielded by `fetchRecords`. Implementations should page large
 * result sets — the worker awaits one page, processes it, and pulls
 * the next. Final page sets `hasMore = false`.
 */
export interface DriverFetchPage {
  records: DriverRecord[];
  hasMore: boolean;
  /** Opaque cursor for the next call. */
  cursor: string | null;
  schemaVersion?: string;
  snapshotAt?: string | null;
  blockedInputs?: DriverBlockedInput[];
  /** Informational only: never affects the run status or what goes stale. */
  notes?: DriverNote[];
  sourceHighWater?: string | null;
  terminal?: boolean;
  /**
   * Optional field-presence report for this page, from the RAW source
   * records: for each field path Weavestream reads, how many objects at
   * that location carried the key (`present`) and how many objects were at
   * that location (`objects`). Key paths and counts only, never values;
   * only paths the driver declares, so source-defined keys never appear.
   * The runner keeps a baseline from clean traversals and holds a page
   * whose records all lack a field that was always present (a rename or
   * removal at the source), so a missing key is read as "unknown", never
   * as "empty".
   */
  observedFields?: DriverObservedField[];
  /**
   * Records the driver synced with one or more values replaced by
   * `[withheld]` because they looked like credentials. Record id and key
   * paths only, never the value. The runner shows each one as a run
   * warning; the record itself is written as usual.
   */
  redactions?: DriverRedaction[];
}

export interface DriverRedaction {
  /** Namespaced external id of the source record (`org:resource:id`). */
  externalId: string;
  /** How many values were withheld in the record. */
  count: number;
  /** Where values were withheld: key names and indexes only. */
  fieldPaths: string[];
}

export interface DriverObservedField {
  /** Field path: dot-separated keys, `[]` for array items (`addresses[].assignment`). */
  path: string;
  /** Record variant the location belongs to (`device`, `site`), when records have shapes. */
  variant?: string;
  present: number;
  objects: number;
}

export interface LegacyDriverFetchPage extends Omit<DriverFetchPage, 'records'> {
  records: LegacyDriverRecord[];
}

export class DriverAuthError extends Error {
  readonly code = 'DriverAuthError' as const;
  constructor(message: string) {
    super(message);
    this.name = 'DriverAuthError';
  }
}

/**
 * A whole resource whose source data this tenant cannot provide (a product
 * not licensed, an optional permission not granted). Thrown from the first
 * page of `fetchRecords`: the runner skips the resource with a run warning
 * and leaves its bindings untouched (no reconciliation, no stale sweep).
 */
export class DriverResourceUnavailableError extends Error {
  readonly code = 'DriverResourceUnavailableError' as const;
  constructor(message: string) {
    super(message);
    this.name = 'DriverResourceUnavailableError';
  }
}

/**
 * The source reported a schema version the driver does not know, and no
 * operator accepted it. The runner writes and archives nothing for the
 * resource, records a version hold on its checkpoint, and ends the resource
 * as paused. `message` is operator text and must not carry source values
 * other than the sanitized `sourceVersion`.
 */
export class DriverSourceVersionHoldError extends Error {
  readonly code = 'DriverSourceVersionHoldError' as const;
  constructor(
    /** Sanitized version label (or `unrecognized`), at most 32 characters. */
    readonly sourceVersion: string,
    message: string,
  ) {
    super(message);
    this.name = 'DriverSourceVersionHoldError';
  }
}

/** What `IntegrationDriver.readSourceVersion` reports. */
export interface DriverSourceVersion {
  /** Server release (Breeze `/health` `version`), or null when unknown. */
  serverVersion: string | null;
  /** API schema version (Breeze `schemaVersion`), or null when unknown. */
  schemaVersion: string | null;
}

export class DriverRateLimitError extends Error {
  readonly code = 'DriverRateLimitError' as const;
  readonly retryAfterMs: number;
  constructor(message: string, retryAfterMs = 5_000) {
    super(message);
    this.name = 'DriverRateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Read-only ticket browse context. Drivers implementing the optional
 * `listTickets` / `getTicket` methods receive this on every call.
 *
 * `externalOrgId` is nullable: when null, the call is a GLOBAL admin
 * browse (Phase 12+) — the driver should return every ticket the API
 * client can see and let the service layer resolve each row's upstream
 * client id to a Weavestream company. When set, the driver MUST
 * enforce that every returned row belongs to that single upstream org
 * (IDOR backstop for the legacy per-company surface).
 */
export interface TicketContext extends IntegrationContext {
  readonly externalOrgId: string | null;
}

/**
 * Company profile facts a source can report for one org (the opt-in
 * per-mapping profile fill). Plain strings; absent = the source has none.
 */
export interface CompanyProfileFacts {
  phone?: string;
  website?: string;
  addressLine1?: string;
  addressLine2?: string;
  city?: string;
  region?: string;
  postalCode?: string;
  country?: string;
}

export interface IntegrationDriver {
  /** Stable id (matches `Integration.driver`). */
  readonly key: string;

  /** Public descriptor used by the admin UI to render dynamic forms. */
  readonly descriptor: DriverDescriptor;

  /** Optional generic bootstrap metadata; drivers never write destinations directly. */
  readonly recommendedDestinations?: Readonly<Record<string, RecommendedDestination>>;

  /**
   * Optional strict persistence-boundary validation for driver-specific
   * bundles. On update the service passes the effective pair: the saved
   * config or secret where the request does not replace it, null for a
   * cleared or absent secret.
   */
  validateConfiguration?(
    config: Record<string, unknown> | null | undefined,
    secret: Record<string, unknown> | null | undefined,
  ): void;

  /**
   * Optional: the config as it is stored, applied before validation on
   * create and update (a bare host completed to its https URL). Must leave
   * a value it cannot use as it is, for `validateConfiguration` to refuse.
   */
  normalizeConfig?(config: Record<string, unknown>): Record<string, unknown>;

  /**
   * Optional: where this config sends the saved secret, as one comparable
   * string; null when the config is unusable (counts as a change). Replaces
   * the generic origin comparison of `secretBoundConfigKeys` for drivers
   * whose bound values are not plain URLs (Halo's tenant name).
   */
  secretDestination?(config: Record<string, unknown>): string | null;

  /**
   * Whether this config needs a stored secret to run. Absent means true.
   * A driver that answers false (Custom API with no authentication) runs
   * with an empty secret when none is saved.
   */
  requiresSecret?(config: Record<string, unknown>): boolean;

  /**
   * Validate a freshly-submitted (config, secret) pair against the
   * remote API. Returning normally = healthy. Throw on auth failure /
   * unreachable host / wrong tenant.
   */
  testConnection(ctx: IntegrationContext): Promise<{ ok: true; details?: string }>;

  /**
   * Optional early warning: the version the source reports, read once per
   * sync run and saved on the run. Must not throw for an unreachable or
   * unexpected source: return null for what it cannot read. Labels are
   * sanitized again by the caller; never return response bodies.
   */
  readSourceVersion?(ctx: IntegrationContext): Promise<DriverSourceVersion>;

  /** List external organisations / tenants the credentials can see. */
  listSourceOrgs(ctx: IntegrationContext): Promise<SourceOrgDto[]>;

  /**
   * List the fields available on records pulled from `externalOrgId`
   * for a specific `resourceKey`. Drivers with a static field catalogue
   * can ignore both params; multi-resource drivers branch on
   * `resourceKey` to return the right field set.
   */
  listSourceFields(
    ctx: IntegrationContext & { externalOrgId: string; resourceKey: string },
  ): Promise<SourceFieldDto[]>;

  /** Walk paginated records for a single org. */
  fetchRecords(ctx: FetchRecordsContext, cursor: string | null): Promise<DriverFetchPage>;

  /**
   * Optional (descriptor `capabilities.companyProfile`): the company
   * profile of one source org, after checking the org belongs to the
   * connected account. Read-only. Null when the source has none.
   */
  fetchCompanyProfile?(ctx: IntegrationContext, externalOrgId: string): Promise<CompanyProfileFacts | null>;

  /**
   * Optional: email domains seen per source org (external org id ->
   * lowercased domains), for company match suggestions only. Read-only and
   * bounded: null when the source has more users than the driver will read.
   */
  listSourceOrgDomains?(ctx: IntegrationContext): Promise<Map<string, string[]> | null>;

  /**
   * Phase 12 — optional read-only ticket browse surface. Only
   * implemented by drivers whose descriptor advertises
   * `capabilities.ticketing === true`. The framework dispatches to
   * these via `TicketsService`; never call them directly from sync
   * code paths.
   */
  listTickets?(
    ctx: TicketContext,
    filter: TicketListFilter,
    cursor: string | null,
  ): Promise<TicketListResponse>;

  getTicket?(ctx: TicketContext, ticketId: string): Promise<TicketDetailDto>;

  /**
   * Optional "Check setup" for drivers that ship a `setupGuide`. `client`
   * verifies the instance OAuth app without a customer token; `connection`
   * probes a connected integration. Read-only, and failures carry fixed
   * messages naming a guide step (never provider error text).
   */
  diagnose?(input: DriverDiagnoseInput): Promise<IntegrationSetupCheck>;

  /**
   * Admin-consent drivers: confirm, with a freshly minted app-only token,
   * that the token's tenant is `tenantId` (never trusting the callback's
   * tenant parameter) and return its display name. Throws on a mismatch.
   * Read-only.
   */
  verifyConsentedTenant?(input: {
    accessToken: string;
    tenantId: string;
    http: IntegrationContext['http'];
    correlationId: string;
  }): Promise<{ tenantName: string | null }>;
}

export type DriverDiagnoseInput =
  | {
      mode: 'client';
      oauthClient: OAuthClientCredentials;
      redirectUri: string;
      /** The operator's own directory (tenant) id, when saved (Microsoft). */
      homeTenantId?: string | null;
      http: IntegrationContext['http'];
      correlationId: string;
    }
  | { mode: 'connection'; ctx: IntegrationContext };

/**
 * Type guard for drivers that advertise the optional ticket surface.
 * The dispatcher uses this rather than poking at the descriptor
 * directly so a driver that flips the `ticketing` flag but forgets to
 * implement the methods fails loudly instead of crashing at call time.
 */
export function isTicketingDriver(
  driver: IntegrationDriver,
): driver is IntegrationDriver & Required<Pick<IntegrationDriver, 'listTickets' | 'getTicket'>> {
  return (
    driver.descriptor.capabilities.ticketing === true &&
    typeof driver.listTickets === 'function' &&
    typeof driver.getTicket === 'function'
  );
}
