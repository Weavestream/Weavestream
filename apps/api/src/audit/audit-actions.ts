/**
 * Catalog of every audit action emitted by the API. Keep every action
 * string here (never inline a new literal at an emission site without
 * registering it) so `ALL_AUDIT_ACTIONS` stays a complete inventory
 * for docs, tooling, and tests.
 */
export const AUDIT_ACTIONS = {
  auth: {
    loginSuccess: 'auth.login.success',
    loginFailure: 'auth.login.failure',
    logout: 'auth.logout',
    refresh: 'auth.refresh',
    refreshTokenReused: 'auth.refresh.reused',
    mfaEnroll: 'auth.mfa.enroll',
    mfaEnrollComplete: 'auth.mfa.enroll.complete',
    mfaVerifySuccess: 'auth.mfa.verify.success',
    mfaVerifyFailure: 'auth.mfa.verify.failure',
    mfaVerifyReplayed: 'auth.mfa.verify.replayed',
    mfaBackupUsed: 'auth.mfa.backup.used',
    mfaBackupRegenerate: 'auth.mfa.backup.regenerate',
    sessionsRevokeOthers: 'auth.sessions.revoke_others',
    // A user approved a remote MCP connection (an AI app) on the consent
    // page. `entityId` is the connection id; `after` carries the client id,
    // its host (null for an app that registered itself), `clientVerified`,
    // the redirect host, `allowWrite` and the approving `sessionId` — never a
    // code or token.
    mcpConnectionCreate: 'auth.mcp_connection.create',
    // A remote MCP connection was revoked. `after.reason` is `user`, `admin`,
    // `token_reuse` (a code or refresh token was replayed) or
    // `client_revoked` (the client revoked its token); `after.targetUserId`
    // is the owner.
    mcpConnectionRevoke: 'auth.mcp_connection.revoke',
    // OIDC single sign-on. `ssoLoginSuccess` is the session creation
    // (`entityType` Session; `after` carries `{ issuerHost, idpMfa,
    // mfaPending, mfaSetupRequired }`). `ssoLoginFailure` carries a fixed
    // `reason` code (and the issuer host), never a token, code, secret or
    // claim set. `ssoLink` records a first sign-in tying a user to an identity
    // (`after.via` is `email`); `ssoProvision` a user created by auto-provision;
    // `ssoStepUp` an IdP re-authentication that opened the step-up window.
    ssoLoginSuccess: 'auth.sso.login.success',
    ssoLoginFailure: 'auth.sso.login.failure',
    ssoLink: 'auth.sso.link',
    ssoProvision: 'auth.sso.provision',
    ssoStepUp: 'auth.sso.stepup',
    // A signed-in user removed the link between their account and the
    // identity provider (`DELETE /auth/sso/link`). `after` carries the issuer
    // host and identity id, never the subject.
    ssoUnlink: 'auth.sso.unlink',
  },
  user: {
    create: 'user.create',
    update: 'user.update',
    roleChange: 'user.role.change',
    deactivate: 'user.deactivate',
    passwordChange: 'user.password.change',
    passwordChangeFailed: 'user.password.change.failed',
    mfaReset: 'user.mfa.reset',
    inviteCreated: 'user.invite.created',
    inviteAccepted: 'user.invite.accepted',
  },
  company: {
    create: 'company.create',
    update: 'company.update',
    archive: 'company.archive',
    restore: 'company.restore',
  },
  membership: {
    create: 'membership.create',
    update: 'membership.update',
    revoke: 'membership.revoke',
  },
  settings: {
    update: 'settings.update',
    emailUpdate: 'settings.email.update',
    emailTest: 'settings.email.test',
    aiUpdate: 'settings.ai.update',
    aiTest: 'settings.ai.test',
    // Admin > Settings > Single sign-on (`PATCH /settings/sso`). `after`
    // carries `{ changedFields: string[], clientSecret: 'set'|'cleared'|'unchanged' }`:
    // field NAMES only, never a value. `ssoTest` records a connection test
    // (`after`: host, outcome flags; never a provider response body).
    ssoChange: 'settings.sso.change',
    ssoTest: 'settings.sso.test',
    // Instance-wide API key switch (`PUT /settings/api-keys`). `before` and
    // `after` carry `{ apiKeysEnabled }`.
    apiKeysToggle: 'settings.api_keys.toggle',
    // Instance-wide remote MCP switch (`PUT /settings/mcp-remote`). `before`
    // and `after` carry `{ mcpRemoteEnabled }`.
    mcpRemoteToggle: 'settings.mcp_remote.toggle',
    // Which AI apps may connect (`PUT /settings/mcp-client-policy`).
    // `before` and `after` carry `{ mcpClientPolicy }`.
    mcpClientPolicyChange: 'settings.mcp_client_policy.change',
    // Global password access policy (`PUT /settings/password-access-policy`).
    // `before` and `after` carry `{ mode, userIds }` (user ids only).
    passwordAccessPolicyChange: 'settings.password_access_policy.change',
    // Pre-connections instance OAuth app (`PUT /settings/integration-oauth-apps/:provider`,
    // removed). Kept so older audit rows still resolve; new rows use
    // `integration.oauthAppUpdate`.
    integrationOAuthAppUpdate: 'settings.integration_oauth_app.update',
    // Pre-connections Check setup on the instance OAuth app (removed route).
    integrationOAuthAppCheck: 'settings.integration_oauth_app.check',
    // Integration priority order (`PUT /settings/integration-priority`).
    // `before` and `after` carry `{ order }` (driver keys only).
    integrationPriorityUpdate: 'settings.integration_priority.update',
  },
  domain: {
    create: 'domain.create',
    update: 'domain.update',
    archive: 'domain.archive',
    restore: 'domain.restore',
    check: 'domain.check',
  },
  // Phase 10 — password vault. `revealed` rows always carry `actorId`,
  // `ip`, `userAgent`, and the optional `reason`; historical reveals
  // additionally record the `version` in the row's `after` JSON.
  // `versionRestored` captures the forward-only restore —
  // `after.fromVersion` names the source, the write itself is also
  // emitted as a regular `password.updated`. TOTP code generation is
  // intentionally NOT audited (the UI polls it every ~30s per visible
  // row); copying/revealing the underlying secret still routes through
  // `/reveal`, which is.
  password: {
    create: 'password.created',
    update: 'password.updated',
    revealed: 'password.revealed',
    archive: 'password.archived',
    restore: 'password.restored',
    versionRestored: 'password.version.restored',
    pwnedChecked: 'password.pwned.checked',
    folderCreate: 'password.folder.created',
    folderUpdate: 'password.folder.updated',
    folderArchive: 'password.folder.archived',
    folderRestore: 'password.folder.restored',
  },
  // Bulk PDF vault export. Triggered by SUPER_ADMIN only. The
  // `triggered` row is written by the API the moment the job is
  // enqueued so we have a record of intent even if the worker never
  // produces a PDF; `completed` is written by the worker once the file
  // is written to storage and includes the byte size + whether
  // plaintext passwords were embedded. Both rows carry the same
  // `exportId` in `entityId` so the audit log groups them together.
  export: {
    triggered: 'export.triggered',
    completed: 'export.completed',
    failed: 'export.failed',
  },
  // Phase 11 — universal integration framework. The `integration.*` rows
  // are emitted by the global admin controller (no companyId). The
  // `integration.sync.*` rows can carry a companyId when the worker
  // writes the per-mapping result (`integration.sync.mapping.*`) so an
  // operator viewing their tenant's audit log sees every sync that
  // touched their data — even though they cannot manage the integration
  // itself. `integration.asset.*` rows are tenant-scoped and carry the
  // affected `assetId` for traceability of synced/claimed/archived rows.
  // Alerts feature. `fired` is written by the alerts worker after a
  // successful send so an admin can audit which configs are actually
  // emailing — `entityId` carries the AlertConfig id and `after`
  // carries `{ triggerKey, recipient }` for traceability.
  alert: {
    create: 'alert.create',
    update: 'alert.update',
    archive: 'alert.archive',
    test: 'alert.test',
    fired: 'alert.fired',
  },
  // Direct (non-integration) record CRUD. The integration sync path
  // continues to use `integration.asset.*` so the two streams stay
  // distinguishable in the audit log.
  // Expiring-soon feed: hide one item for one due date (and undo).
  expiration: {
    dismiss: 'expiration.dismiss',
    restore: 'expiration.restore',
  },
  asset: {
    create: 'asset.create',
    update: 'asset.update',
    archive: 'asset.archive',
    restore: 'asset.restore',
    purge: 'asset.purge',
    // Copy into a company (entityId = the copy; after.sourceAssetId).
    clone: 'asset.clone',
    // CSV export of one layout's list (entityId = the layout; after
    // carries counts, field slugs, and filter shape — never cell values).
    export: 'asset.export',
    // Forward-only restore of a historical version (entityId = the asset;
    // after.fromVersion, plus after.fields = field IDS/identity tokens
    // for a per-field restore - never values). The write itself is also
    // recorded as a regular `asset.update`.
    versionRestored: 'asset.version.restored',
    // Erasure of captured values from history (entityId = the asset;
    // after = { fieldId?, version?, versionsRedacted } - ids and a count,
    // never values).
    versionRedacted: 'asset.version.redacted',
    // Retention prune of old versions by the CLI (after = counts only).
    versionsPruned: 'asset.versions.pruned',
  },
  article: {
    create: 'article.create',
    update: 'article.update',
    move: 'article.move',
    archive: 'article.archive',
    restore: 'article.restore',
    purge: 'article.purge',
    // Version control. `versionRestored` mirrors the password vault
    // pattern: vN's body is re-applied via the normal update path,
    // which records a fresh published version + an extra
    // `restoredFromVersion` field in `after`. `draftDiscard` fires
    // when an operator clicks Cancel after autosave had created a
    // draft — `after.discardedVersion` carries the version number
    // the autosave was holding.
    versionRestored: 'article.version.restored',
    draftDiscard: 'article.draft.discard',
  },
  integration: {
    create: 'integration.create',
    update: 'integration.update',
    delete: 'integration.delete',
    secretUpdate: 'integration.secret.update',
    testConnection: 'integration.test_connection',
    setupCheck: 'integration.setup_check',
    // Custom API definition Test (one page read). `after` carries the
    // section, outcome, record count or HTTP status and the correlation id;
    // never a value, a header or a secret. No entity id for a draft.
    customApiTest: 'integration.custom_api.test',
    companyMappingCreate: 'integration.company_mapping.create',
    companyMappingUpdate: 'integration.company_mapping.update',
    companyMappingDelete: 'integration.company_mapping.delete',
    // Accepted match suggestions, in bulk: counts and ids only (each mapping
    // also writes its own companyMappingCreate row).
    companyMappingBulkCreate: 'integration.company_mapping.bulk_create',
    // A company created from a source org after the operator confirmed it.
    companyCreatedFromSource: 'integration.company.created_from_source',
    // Opt-in profile fill wrote company fields (phone, address, website):
    // the changed fields with their before and after values.
    companyProfileFill: 'integration.company.profile_fill',
    fieldMappingsReplace: 'integration.field_mappings.replace',
    resourceCreate: 'integration.resource.create',
    resourceUpdate: 'integration.resource.update',
    syncRunStarted: 'integration.sync.started',
    syncRunFinished: 'integration.sync.finished',
    syncRunFailed: 'integration.sync.failed',
    syncMappingStarted: 'integration.sync.mapping.started',
    syncMappingFinished: 'integration.sync.mapping.finished',
    syncMappingFailed: 'integration.sync.mapping.failed',
    // A manual run that accepts held source changes (field drift, mass
    // removal). Counts and ids only.
    syncAcceptSourceChanges: 'integration.sync.accept_source_changes',
    // OAuth connect / disconnect. Rows carry the provider, scope list and a
    // reason category on failure; never tokens or provider error text.
    oauthConnect: 'integration.oauth.connect',
    oauthConnectFailed: 'integration.oauth.connect.failed',
    oauthDisconnect: 'integration.oauth.disconnect',
    // The integration's OAuth app (App tab, `PUT /admin/integrations/:id/oauth-app`).
    // `after` carries the provider, client id and the secret's last-four mask only.
    oauthAppUpdate: 'integration.oauth_app.update',
    // Check setup on the integration's OAuth app: outcome and failed step ids only.
    oauthAppCheck: 'integration.oauth_app.check',
    // Microsoft 365: the admin's explicit choice about the tenant's report
    // concealment setting ("Conceal user, group, and site names in all
    // reports", Graph adminReportSettings.displayConcealedNames). Rows carry
    // the choice, the value before and after; `.failed` carries a reason.
    microsoftReportNames: 'integration.microsoft.report_names',
    microsoftReportNamesFailed: 'integration.microsoft.report_names.failed',
    assetCreated: 'integration.asset.created',
    assetUpdated: 'integration.asset.updated',
    assetClaimed: 'integration.asset.claimed',
    // A person chose the source value or kept theirs for a standard-field
    // difference. Rows carry ids and the choice, never field values.
    differenceResolve: 'integration.difference.resolve',
    // Summary of a Differences tab bulk action (counts only); each item
    // also writes its own differenceResolve row.
    differenceResolveBulk: 'integration.difference.resolve_bulk',
    assetArchived: 'integration.asset.archived',
    assetReleased: 'integration.asset.released',
    matchAmbiguous: 'integration.match.ambiguous',
    targetCreated: 'integration.target.created',
    targetUpdated: 'integration.target.updated',
    targetStale: 'integration.target.stale',
    targetRestored: 'integration.target.restored',
    targetBlocked: 'integration.target.blocked',
    // Cloudflare Rules Lists integration. `entityType: 'CloudflareIpList'`
    // for list-level rows; entry-level mutations carry the same entityId
    // (the list row) with the diff in `after`.
    cloudflareListRegister: 'integration.cloudflare.list.register',
    cloudflareListUnregister: 'integration.cloudflare.list.unregister',
    cloudflareEntryAdd: 'integration.cloudflare.entry.add',
    cloudflareEntryUpdate: 'integration.cloudflare.entry.update',
    cloudflareEntryRemove: 'integration.cloudflare.entry.remove',
    cloudflareOverwrite: 'integration.cloudflare.overwrite',
    cloudflareDriftCheck: 'integration.cloudflare.drift_check',
    cloudflareDriftSelfHealed: 'integration.cloudflare.drift_self_healed',
    // Registrar → MonitoredDomain sync. One summary row per run (counts and
    // hostnames), entityType 'Integration'. A run that fails writes the
    // `.failed` row instead, carrying `{ runId, error }`.
    cloudflareRegistrarSync: 'integration.cloudflare.registrar_sync',
    cloudflareRegistrarSyncFailed: 'integration.cloudflare.registrar_sync.failed',
    // Google Workspace domains → Domains monitoring, once per mapping sync.
    googleWorkspaceDomainSync: 'integration.google_workspace.domain_sync',
    // Microsoft 365 domains → Domains monitoring, once per mapping sync.
    microsoft365DomainSync: 'integration.microsoft_365.domain_sync',
  },
  subnet: {
    create: 'subnet.create',
    update: 'subnet.update',
    archive: 'subnet.archive',
    restore: 'subnet.restore',
    reservationCreate: 'subnet.reservation.create',
    reservationUpdate: 'subnet.reservation.update',
    reservationDelete: 'subnet.reservation.delete',
  },
  rack: {
    create: 'rack.create',
    update: 'rack.update',
    archive: 'rack.archive',
    restore: 'rack.restore',
    placementCreate: 'rack.placement.create',
    placementUpdate: 'rack.placement.update',
    placementRemove: 'rack.placement.remove',
    placementMove: 'rack.placement.move',
    placementDetach: 'rack.placement.detach',
    shelfConvert: 'rack.shelf.convert',
  },
  // Security Center actions. `session.revoke` is written when an
  // admin holding `user.manage` ends another user's session via
  // `DELETE /security/sessions/:id`. The targeted session id lands in
  // `entityId`; `after.targetUserId` carries the affected user so the
  // audit-log UI surfaces the right name without a join.
  // Scheduled Postgres export feature. Config CRUD rows carry the
  // `BackupConfig.id` in `entityId`; per-run rows carry the
  // `BackupRun.id` so History entries line up with the backup row.
  backup: {
    configCreate: 'backup.config.create',
    configUpdate: 'backup.config.update',
    configDelete: 'backup.config.delete',
    runTriggered: 'backup.run.triggered',
    runCompleted: 'backup.run.completed',
    runFailed: 'backup.run.failed',
    runDownloaded: 'backup.run.downloaded',
  },
  security: {
    sessionRevoke: 'security.session.revoke',
    // An admin revoking another user's API key from the Security center.
    // `entityId` is the key id; `after.targetUserId` is its owner.
    apiKeyRevoke: 'security.api_key.revoke',
    ipRuleCreate: 'security.ip_rule.create',
    ipRuleUpdate: 'security.ip_rule.update',
    ipRuleDelete: 'security.ip_rule.delete',
    // Step-up (re-authentication) on highly sensitive admin actions.
    // `verified` / `failed` carry `{ factor, method?, sessionId }` in
    // `after` — never the submitted credential. `anomaly` flags an
    // inconsistent MFA state (mfaEnabled with no stored secret) that
    // forced a password fallback; it should never fire in practice.
    stepUpVerified: 'security.stepup.verified',
    stepUpFailed: 'security.stepup.failed',
    stepUpReplayed: 'security.stepup.replayed',
    stepUpAnomaly: 'security.stepup.anomaly',
    // Phase 6 — every rejection from `safeFetch` is recorded so an
    // operator can see exactly which integration / driver / job tried
    // to talk to a private address. `entityType: 'Egress'`, `entityId`
    // null; `after` carries `{ url, hostname, resolvedIps, reason,
    // matchedCidr }`.
    egressBlocked: 'security.egress.blocked',
    // Security alerts — request-rejection events. Both are coalesced at
    // the emission site (Redis SET NX EX, one row per subject per
    // window) because they fire on hostile traffic shapes that would
    // otherwise write a row per rejected request. `ip_rule.blocked`:
    // `entityType: 'IpRule'`, `after: { cidr, priority, source, path }`
    // where source ∈ api | web (web = the Next.js proxy reporting a
    // page-load denial via POST /ip-rules/blocked-report).
    // `ratelimit.blocked`: `entityType: 'RateLimit'`, `after: {
    // limiter, limit, windowSec, route, method, retryAfterSec,
    // attemptedEmail? }` — durations are SECONDS (converted from the
    // throttler's millisecond internals), never the raw tracker or
    // generated key.
    ipRuleBlocked: 'security.ip_rule.blocked',
    ratelimitBlocked: 'security.ratelimit.blocked',
  },
  // Upload lifecycle. `create`/`delete`/`restore` are per-row operator
  // actions on a single Upload row; `path_revealed` records a SUPER_ADMIN
  // disclosing an upload's internal storage key (a sensitive read, akin to
  // `password.revealed`). `reap` is the Phase 7 soft-deleted reaper sweep —
  // one roll-up row per tick (not per row) with totals in `after`,
  // `actorId` null (the worker fires it) and `entityId` null (the row
  // aggregates many uploads).
  upload: {
    create: 'upload.create',
    delete: 'upload.delete',
    restore: 'upload.restore',
    revealPath: 'upload.path_revealed',
    reap: 'upload.reap',
    // A blob duplicated into another (or the same) company by an asset
    // clone. entityId = the new upload; `after.sourceUploadId` the original.
    copy: 'upload.copy',
  },
  // WS-030 — AI chat read tools. One row per executor invocation,
  // regardless of exit path: `entityType: 'AiTool'`, `entityId` = the
  // tool-call id from the streaming turn, `companyId` = the resolved
  // scope (null when resolution failed). `after` carries ONLY
  // `{ outcome, correlationId, argsSha256 }` — outcome ∈ ok |
  // invalid_args | budget_exhausted | not_found | denied | error, and
  // argsSha256 is a SHA-256 of the canonical-JSON VALIDATED arguments
  // (null for invalid_args, where nothing passed validation). Raw
  // arguments, document content and tool results are never stored —
  // same rule as `tickets.*`: identifiers, not content.
  aiTool: {
    search: 'ai_tool.search',
    findRelatedItems: 'ai_tool.find_related_items',
    getArticle: 'ai_tool.get_article',
    getRelatedItems: 'ai_tool.get_related_items',
    getCompanySummary: 'ai_tool.get_company_summary',
    getAppHelp: 'ai_tool.get_app_help',
  },
  // Phase 12 — real-time external ticket browse (NinjaOne first).
  // Tickets are NEVER persisted, so the audit log is the only record
  // that a given operator looked at a given ticket id. `entityType`
  // is 'Ticket'; `entityId` is the provider ticket id (opaque string,
  // never a Weavestream uuid). `companyId` is always set. We log the
  // identifiers only — never the ticket subject/body — so audit
  // entries don't leak customer-supplied content into a second store.
  tickets: {
    list: 'tickets.list',
    view: 'tickets.view',
  },
} as const;

export const ALL_AUDIT_ACTIONS: string[] = [
  ...Object.values(AUDIT_ACTIONS.auth),
  ...Object.values(AUDIT_ACTIONS.user),
  ...Object.values(AUDIT_ACTIONS.company),
  ...Object.values(AUDIT_ACTIONS.membership),
  ...Object.values(AUDIT_ACTIONS.settings),
  ...Object.values(AUDIT_ACTIONS.domain),
  ...Object.values(AUDIT_ACTIONS.password),
  ...Object.values(AUDIT_ACTIONS.export),
  ...Object.values(AUDIT_ACTIONS.alert),
  ...Object.values(AUDIT_ACTIONS.asset),
  ...Object.values(AUDIT_ACTIONS.expiration),
  ...Object.values(AUDIT_ACTIONS.article),
  ...Object.values(AUDIT_ACTIONS.integration),
  ...Object.values(AUDIT_ACTIONS.subnet),
  ...Object.values(AUDIT_ACTIONS.rack),
  ...Object.values(AUDIT_ACTIONS.security),
  ...Object.values(AUDIT_ACTIONS.backup),
  ...Object.values(AUDIT_ACTIONS.upload),
  ...Object.values(AUDIT_ACTIONS.aiTool),
  ...Object.values(AUDIT_ACTIONS.tickets),
];

export type IntegrationTargetAuditChange =
  | 'created'
  | 'updated'
  | 'stale'
  | 'restored'
  | 'blocked';

export type IntegrationTargetAuditKind =
  | 'asset'
  | 'subnet'
  | 'ip_reservation'
  | 'article'
  | 'relation';

export type IntegrationTargetAuditState = 'active' | 'stale' | 'blocked';

export type IntegrationTargetAuditReasonCategory =
  | 'secret_blocked'
  | 'missing_dependency'
  | 'validation'
  | 'unsupported'
  | 'ambiguous'
  | 'synchronization_error';

export interface IntegrationTargetAuditInput {
  integrationId: string;
  integrationCompanyMappingId: string;
  resourceId: string;
  targetId: string | null;
  targetKind: IntegrationTargetAuditKind;
  state: IntegrationTargetAuditState;
  counts?: { records?: number; gaps?: number };
  reasonCategory?: IntegrationTargetAuditReasonCategory;
}

export function integrationTargetAuditAction(
  change: IntegrationTargetAuditChange,
): string {
  return {
    created: AUDIT_ACTIONS.integration.targetCreated,
    updated: AUDIT_ACTIONS.integration.targetUpdated,
    stale: AUDIT_ACTIONS.integration.targetStale,
    restored: AUDIT_ACTIONS.integration.targetRestored,
    blocked: AUDIT_ACTIONS.integration.targetBlocked,
  }[change];
}

/**
 * Build the only payload shape allowed for reconstruction target lifecycle
 * audit rows. Callers cannot pass upstream identifiers, source records, field
 * values, article bodies, gap details, or credentials through this allowlist.
 */
export function integrationTargetAuditAfter(
  input: IntegrationTargetAuditInput,
): Record<string, unknown> {
  const result: Record<string, unknown> = {
    integrationId: input.integrationId,
    integrationCompanyMappingId: input.integrationCompanyMappingId,
    resourceId: input.resourceId,
    targetId: input.targetId,
    targetKind: input.targetKind,
    state: input.state,
  };
  if (input.counts) {
    result['counts'] = {
      records: boundedAuditCount(input.counts.records),
      gaps: boundedAuditCount(input.counts.gaps),
    };
  }
  if (input.reasonCategory) result['reasonCategory'] = input.reasonCategory;
  return result;
}

function boundedAuditCount(value: number | undefined): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(Math.trunc(value ?? 0), 0), 1_000_000);
}
