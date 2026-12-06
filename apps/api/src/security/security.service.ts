import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Request } from 'express';
import type {
  ConnectionDiagnostics,
  EgressBlockRow,
  EgressBlocksResponse,
  LockoutEntry,
  LockoutsResponse,
  LoginActivity,
  LoginActivityBucket,
  SecuritySessionRow,
  ThrottleBlockEntry,
} from '@weavestream/shared';
import { topologyWarnings } from '@weavestream/shared/server';
import { PrismaService } from '../prisma/prisma.service.js';
import { RedisService } from '../redis/redis.service.js';
import { AuditLogService } from '../audit/audit.service.js';
import { AUDIT_ACTIONS } from '../audit/audit-actions.js';
import { EnvService } from '../config/env.service.js';
import { StepUpService } from '../auth/step-up/step-up.service.js';
import { EMAIL_FAILURE_CEILING_MULTIPLIER } from '../auth/lockout.service.js';
import { ipOf, isPrivatePeer, normalizeIp } from '../common/request-meta.js';
import type { AuthedUser } from '../common/current-user.decorator.js';
import { assertActorMayManageUser } from '../rbac/actor-authority.js';
import {
  ADMIN_API_KEY_DEFAULT_PAGE_SIZE,
  type AdminApiKeyPage,
} from '@weavestream/shared';

// Wire contract with the web tier: `proxy.ts` stashes the raw inbound
// `X-Forwarded-For` chain under this header and `api-proxy.ts` forwards
// it ONLY to `GET /security/whoami` (see apps/web/src/lib/api-proxy.ts).
// Display-only — never used for attribution. Bound matches the API's
// 500-char User-Agent cap in `request-meta.ts`.
const INBOUND_XFF_HEADER = 'x-ws-inbound-xff';
const MAX_INBOUND_XFF_LEN = 500;
// Same contract and scope: `api-proxy.ts` sends the `TRUST_PROXY_HOPS`
// value the web tier applies. The web tier is where that setting takes
// effect, so this — not this container's own copy of the env — is the
// value that resolved the client IP. Display-only.
const WEB_TRUST_PROXY_HOPS_HEADER = 'x-ws-web-trust-proxy-hops';

/** Collapse an Express header value (string | string[] | undefined) to
 * a single string, or null when absent. */
function headerToString(
  value: string | string[] | undefined,
): string | null {
  if (value == null) return null;
  return Array.isArray(value) ? value.join(', ') : value;
}

/** Length-bound an echoed header value; preserves null. */
function boundHeader(value: string | null): string | null {
  return value == null ? null : value.slice(0, MAX_INBOUND_XFF_LEN);
}

/** Parse the web tier's reported hop count. Accepts only what the web
 * tier sends — an integer from 0 to 10, the range of the shared
 * `TRUST_PROXY_HOPS` schema — and returns null for anything else,
 * including a repeated header. */
function parseWebTrustProxyHops(
  value: string | string[] | undefined,
): number | null {
  if (typeof value !== 'string' || !/^(?:[0-9]|10)$/.test(value)) return null;
  return Number(value);
}

/** Split an `X-Forwarded-For` chain into entries exactly as the web
 * tier's resolver does (`resolveClientIpFromXff` in
 * apps/web/src/lib/client-ip.ts), so entry counts here match its view. */
function forwardedForEntries(chain: string): string[] {
  return chain
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Read-only Security Center backend.
 *
 * Surfaces four kinds of state for SUPER_ADMIN / SECURITY_READ holders:
 *   1. Login activity — successful and failed logins from the audit
 *      log, both as recent rows and as per-IP / per-email summaries
 *      over a rolling window.
 *   2. Active lockouts — Redis counters maintained by `LockoutService`
 *      (`login:fail:ip:*` / `login:fail:pair:*` / `login:fail:email:*`).
 *      We surface all "currently above threshold" entries (a real lock) and
 *      "warming" ones (1+ failures, not yet locked) so an operator
 *      can see attempted brute force before the lock kicks in.
 *   3. Throttle blocks — Redis keys written by
 *      `RedisThrottlerStorage` when an identity exceeds its bucket
 *      and a non-zero block duration is configured. We don't have a
 *      per-route block duration today (only the soft 60s rolling
 *      window), so this list is normally empty — it's wired up so
 *      the UI lights up the moment we add explicit blocks in a later
 *      phase.
 *   4. Active sessions — every non-revoked, non-expired Session row
 *      across users, augmented with the owner's email/name and the
 *      `mfaPending` flag.
 *
 * All Redis scans use `SCAN` (cursor-driven) with `COUNT 200`, which
 * is non-blocking even at tens of thousands of keys. Each helper has
 * a hard upper bound on returned rows so a runaway lockout storm
 * can't tip a single render into an OOM.
 */
@Injectable()
export class SecurityService {
  private readonly log = new Logger(SecurityService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly env: EnvService,
    private readonly audit: AuditLogService,
    private readonly stepUp: StepUpService,
  ) {}

  // ────────────────────────────────────────────────────────────────
  // Login activity
  // ────────────────────────────────────────────────────────────────

  /**
   * Login activity in the last `windowHours` hours, plus per-IP and
   * per-email summaries derived from those rows. The window defaults
   * to 24h; the maximum is 168h (7 days) so a single render can't
   * sweep the entire audit table.
   */
  async loginActivity(windowHours: number): Promise<LoginActivity> {
    const safeWindow = Math.min(Math.max(windowHours, 1), 24 * 7);
    const since = new Date(Date.now() - safeWindow * 60 * 60 * 1000);
    const rows = await this.prisma.auditLog.findMany({
      where: {
        OR: [
          {
            action: {
              in: [
                'auth.login.success',
                'auth.login.failure',
                'auth.mfa.verify.failure',
                'auth.mfa.verify.success',
                'auth.sso.login.success',
              ],
            },
          },
          // SSO failures share one action for sign-in, link and step-up.
          // Only sign-in attempts belong in login activity.
          { action: 'auth.sso.login.failure', after: { path: ['purpose'], equals: 'login' } },
        ],
        createdAt: { gte: since },
      },
      orderBy: { createdAt: 'desc' },
      take: RECENT_LIMIT,
      select: {
        id: true,
        action: true,
        ip: true,
        userAgent: true,
        createdAt: true,
        actorId: true,
        actor: { select: { id: true, name: true, email: true } },
        after: true,
      },
    });

    let success = 0;
    let failure = 0;
    let mfaFailure = 0;
    const byIp = new Map<string, MutableBucket>();
    const byEmail = new Map<string, MutableBucket>();

    for (const r of rows) {
      const isSuccess = SUCCESS_ACTIONS.has(r.action);
      if (r.action === 'auth.login.success' || r.action === 'auth.sso.login.success') success += 1;
      else if (r.action === 'auth.login.failure' || r.action === 'auth.sso.login.failure') failure += 1;
      else if (r.action === 'auth.mfa.verify.failure') mfaFailure += 1;

      const ipKey = (r.ip ?? 'unknown').trim() || 'unknown';
      const ipBucket = upsertBucket(byIp, ipKey, r.createdAt);
      if (isSuccess) ipBucket.success += 1;
      else ipBucket.failure += 1;

      const email = extractAttemptedEmail(r);
      if (email) {
        const emailBucket = upsertBucket(byEmail, email, r.createdAt);
        if (isSuccess) emailBucket.success += 1;
        else emailBucket.failure += 1;
      }
    }

    return {
      windowHours: safeWindow,
      since: since.toISOString(),
      counts: { success, failure, mfaFailure },
      byIp: bucketsToArray(byIp).slice(0, BUCKET_LIMIT),
      byEmail: bucketsToArray(byEmail).slice(0, BUCKET_LIMIT),
      recent: rows.slice(0, RECENT_LIMIT_RETURNED).map((r) => ({
        id: r.id,
        action: r.action,
        ip: r.ip,
        userAgent: r.userAgent,
        createdAt: r.createdAt.toISOString(),
        actorId: r.actorId,
        actor: r.actor,
        attemptedEmail: extractAttemptedEmail(r),
      })),
    };
  }

  // ────────────────────────────────────────────────────────────────
  // Active lockouts (Redis)
  // ────────────────────────────────────────────────────────────────

  async activeLockouts(): Promise<LockoutsResponse> {
    const threshold = this.env.values.LOCKOUT_MAX_FAILURES;
    const windowMinutes = this.env.values.LOCKOUT_WINDOW_MIN;
    const [ip, email, pair] = await Promise.all([
      this.scanLockouts('login:fail:ip:', threshold, 'ip'),
      // The email-wide counter locks at a ceiling, not the plain threshold.
      this.scanLockouts(
        'login:fail:email:',
        threshold * EMAIL_FAILURE_CEILING_MULTIPLIER,
        'email',
      ),
      // (ip, email) pair counters lock at the threshold. The response
      // shape has no separate list for them, so they are listed with the
      // email counters, identified as "<email> from <ip>".
      this.scanLockouts('login:fail:pair:', threshold, 'pair', decodePairIdentifier),
    ]);
    return {
      threshold,
      windowMinutes,
      ip,
      email: [...email, ...pair].sort((a, b) => b.failures - a.failures),
    };
  }

  private async scanLockouts(
    prefix: string,
    lockAt: number,
    scope: NonNullable<LockoutEntry['scope']>,
    formatIdentifier: (raw: string) => string = (raw) => raw,
  ): Promise<LockoutEntry[]> {
    const keys = await this.scanKeys(`${prefix}*`, LOCKOUT_KEY_LIMIT);
    if (keys.length === 0) return [];
    const pipeline = this.redis.client.pipeline();
    for (const k of keys) {
      pipeline.get(k);
      pipeline.ttl(k);
    }
    const results = (await pipeline.exec()) ?? [];
    const out: LockoutEntry[] = [];
    for (let i = 0; i < keys.length; i++) {
      const value = results[i * 2]?.[1] as string | null;
      const ttl = results[i * 2 + 1]?.[1] as number | null;
      const failures = parseInt(value ?? '0', 10);
      if (!Number.isFinite(failures) || failures <= 0) continue;
      const key = keys[i]!;
      const identifier = formatIdentifier(key.slice(prefix.length));
      out.push({
        identifier,
        failures,
        ttlSeconds: typeof ttl === 'number' && ttl > 0 ? ttl : null,
        locked: failures >= lockAt,
        threshold: lockAt,
        scope,
      });
    }
    return out.sort((a, b) => b.failures - a.failures);
  }

  // ────────────────────────────────────────────────────────────────
  // Throttle blocks (Redis)
  // ────────────────────────────────────────────────────────────────

  async activeThrottleBlocks(): Promise<Array<ThrottleBlockEntry>> {
    const keys = await this.scanKeys('throttle-block:*', THROTTLE_KEY_LIMIT);
    if (keys.length === 0) return [];
    const pipeline = this.redis.client.pipeline();
    for (const k of keys) {
      pipeline.get(k);
      pipeline.pttl(k);
    }
    const results = (await pipeline.exec()) ?? [];
    const now = Date.now();
    const out: ThrottleBlockEntry[] = [];
    for (let i = 0; i < keys.length; i++) {
      const value = results[i * 2]?.[1] as string | null;
      const pttl = results[i * 2 + 1]?.[1] as number | null;
      if (!value) continue;
      const blockedUntil = parseInt(value, 10);
      const remainingMs =
        typeof pttl === 'number' && pttl > 0
          ? pttl
          : Math.max(blockedUntil - now, 0);
      // Key shape: `throttle-block:<throttler>:<tracker>` where
      // `<tracker>` is `user:<id>` or `ip:<addr>` written by
      // UserThrottlerGuard. Split defensively — unknown shapes still
      // surface so we don't silently drop signal.
      const stripped = keys[i]!.slice('throttle-block:'.length);
      const sepIdx = stripped.indexOf(':');
      const throttler = sepIdx > 0 ? stripped.slice(0, sepIdx) : stripped;
      const tracker = sepIdx > 0 ? stripped.slice(sepIdx + 1) : '';
      out.push({
        throttler,
        tracker,
        blockedUntil:
          Number.isFinite(blockedUntil) && blockedUntil > now
            ? new Date(blockedUntil).toISOString()
            : null,
        remainingMs,
      });
    }
    return out.sort((a, b) => b.remainingMs - a.remainingMs);
  }

  // ────────────────────────────────────────────────────────────────
  // Cross-user active sessions
  // ────────────────────────────────────────────────────────────────

  // ────────────────────────────────────────────────────────────────
  // Egress (Phase 6) — recent SSRF / private-network blocks
  // ────────────────────────────────────────────────────────────────

  /**
   * Recent `security.egress.blocked` audit rows. Each row is one
   * outbound HTTP request that `safeFetch` refused — typically because
   * an integration baseUrl pointed at a private address, or an operator
   * pasted a localhost / 169.254 metadata URL. The result mirrors the
   * other Security Center read methods: hard-capped row count, formatted
   * for direct rendering by `<DataTable>`.
   */
  async egressBlocks(windowHours: number): Promise<EgressBlocksResponse> {
    const safeWindow = Math.min(Math.max(windowHours, 1), 24 * 30);
    const since = new Date(Date.now() - safeWindow * 60 * 60 * 1000);
    const [rows, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where: {
          action: 'security.egress.blocked',
          createdAt: { gte: since },
        },
        orderBy: { createdAt: 'desc' },
        take: EGRESS_RETURNED,
        select: {
          id: true,
          createdAt: true,
          userAgent: true,
          after: true,
        },
      }),
      this.prisma.auditLog.count({
        where: {
          action: 'security.egress.blocked',
          createdAt: { gte: since },
        },
      }),
    ]);

    const recent: EgressBlockRow[] = rows.map((r) => {
      const after = (r.after ?? {}) as Record<string, unknown>;
      const resolved = Array.isArray(after.resolvedIps)
        ? after.resolvedIps.filter((x): x is string => typeof x === 'string')
        : [];
      return {
        id: r.id,
        createdAt: r.createdAt.toISOString(),
        userAgent: r.userAgent ?? null,
        url: typeof after.url === 'string' ? after.url : null,
        hostname: typeof after.hostname === 'string' ? after.hostname : null,
        resolvedIps: resolved,
        reason: typeof after.reason === 'string' ? after.reason : null,
        matchedCidr:
          typeof after.matchedCidr === 'string' ? after.matchedCidr : null,
      };
    });

    return {
      windowHours: safeWindow,
      since: since.toISOString(),
      total,
      recent,
    };
  }

  async listActiveSessions(params: {
    userId?: string;
    limit?: number;
  }): Promise<Array<SecuritySessionRow>> {
    const limit = Math.min(Math.max(params.limit ?? 200, 1), 500);
    const rows = await this.prisma.session.findMany({
      where: {
        revokedAt: null,
        expiresAt: { gt: new Date() },
        ...(params.userId ? { userId: params.userId } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: {
        id: true,
        ip: true,
        userAgent: true,
        mfaPending: true,
        createdAt: true,
        expiresAt: true,
        userId: true,
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            mfaEnabled: true,
            mfaEnforcementCompletedAt: true,
            isActive: true,
          },
        },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      ip: r.ip,
      userAgent: r.userAgent,
      mfaPending: r.mfaPending,
      createdAt: r.createdAt.toISOString(),
      expiresAt: r.expiresAt.toISOString(),
      user: {
        id: r.user.id,
        name: r.user.name,
        email: r.user.email,
        role: r.user.role,
        mfaEnabled: r.user.mfaEnabled,
        mfaEnrolled: r.user.mfaEnforcementCompletedAt !== null,
        isActive: r.user.isActive,
      },
    }));
  }

  /**
   * Revoke any session by id. Caller must already have passed the
   * `user.manage` capability check at the controller level. We don't
   * silently no-op on already-revoked or unknown ids — those raise so
   * the admin UI shows a clear error instead of a fake green checkmark.
   */
  /**
   * One page of every unrevoked API key on the instance, newest first, with
   * its owner. Expired keys are included (the UI marks them), because an
   * admin may still want to see and clean them up. Never selects `tokenHash`.
   *
   * Offset pagination with a total, matching the audit log: a fixed cap
   * would silently hide older live keys from the only screen where an admin
   * can find and revoke them.
   */
  async listApiKeys(params: { page?: number; pageSize?: number }): Promise<AdminApiKeyPage> {
    const pageSize = Math.min(Math.max(params.pageSize ?? ADMIN_API_KEY_DEFAULT_PAGE_SIZE, 1), 100);
    const where = { revokedAt: null };
    const total = await this.prisma.apiKey.count({ where });
    const totalPages = Math.max(Math.ceil(total / pageSize), 1);
    const page = Math.min(Math.max(params.page ?? 1, 1), totalPages);
    const rows = await this.prisma.apiKey.findMany({
      where,
      // `id` breaks ties so a page boundary never repeats or skips a row.
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        keyId: true,
        name: true,
        scopes: true,
        allowPasswordReveal: true,
        allowWrite: true,
        lastUsedAt: true,
        expiresAt: true,
        createdAt: true,
        user: { select: { id: true, name: true, email: true } },
      },
    });
    const items = rows.map((r) => ({
      id: r.id,
      keyId: r.keyId,
      name: r.name,
      scopes: r.scopes,
      allowPasswordReveal: r.allowPasswordReveal,
      allowWrite: r.allowWrite,
      lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
      expiresAt: r.expiresAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
      user: r.user,
    }));
    return { items, total, page, pageSize };
  }

  /**
   * Revoke another user's API key. Audited with the owner's id so the audit
   * log shows whose integration was cut off. An unknown or already-revoked id
   * is a 404: unlike sessions there is nothing to clean up, and a no-op row
   * would only add noise.
   *
   * Revocation and audit row commit in one transaction, so a failed audit
   * write leaves the key live rather than revoked with no record. The
   * revoke is a conditional `updateMany` (`revokedAt: null`), so two admins
   * racing on the same key produce one revocation and one audit row; the
   * loser gets the 404.
   */
  async revokeApiKey(
    actor: AuthedUser,
    id: string,
    meta: { ip: string; userAgent: string },
  ): Promise<{ revoked: 1 }> {
    await this.prisma.$transaction(async (tx) => {
      const key = await tx.apiKey.findFirst({
        where: { id, revokedAt: null },
        select: { id: true, userId: true, name: true },
      });
      if (!key) throw new NotFoundException('API key not found');
      await assertActorMayManageUser(tx, actor, key.userId);
      const { count } = await tx.apiKey.updateMany({
        where: { id: key.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      if (count === 0) throw new NotFoundException('API key not found');
      await this.audit.logWithClient(tx, {
        actorId: actor.id,
        action: AUDIT_ACTIONS.security.apiKeyRevoke,
        entityType: 'api_key',
        entityId: key.id,
        ip: meta.ip,
        userAgent: meta.userAgent,
        before: null,
        after: { targetUserId: key.userId, name: key.name, sessionId: actor.sessionId },
      });
    });
    return { revoked: 1 };
  }

  async revokeSession(
    actor: AuthedUser,
    sessionId: string,
    meta: { ip: string; userAgent: string },
  ): Promise<{ revoked: 1 }> {
    // Revocation and audit row commit in one transaction, so a failed
    // audit write leaves the session live rather than revoked with no
    // record.
    const revoked = await this.prisma.$transaction(async (tx) => {
      const session = await tx.session.findUnique({
        where: { id: sessionId },
        select: { id: true, userId: true, revokedAt: true },
      });
      if (!session) throw new NotFoundException('Session not found');
      await assertActorMayManageUser(tx, actor, session.userId);
      if (session.revokedAt) {
        // Already revoked — surface the same response shape so the UI
        // can refresh without showing an error, and emit the audit
        // record so we still know the admin pressed the button.
        await this.audit.logWithClient(tx, {
          actorId: actor.id,
          action: AUDIT_ACTIONS.security.sessionRevoke,
          entityType: 'Session',
          entityId: session.id,
          ip: meta.ip,
          userAgent: meta.userAgent,
          before: { revoked: true },
          after: { revoked: true, noOp: true, targetUserId: session.userId },
        });
        return null;
      }
      await tx.session.update({
        where: { id: session.id },
        data: { revokedAt: new Date() },
      });
      await this.audit.logWithClient(tx, {
        actorId: actor.id,
        action: AUDIT_ACTIONS.security.sessionRevoke,
        entityType: 'Session',
        entityId: session.id,
        ip: meta.ip,
        userAgent: meta.userAgent,
        before: null,
        after: { targetUserId: session.userId },
      });
      return session;
    });
    // Drop any step-up window bound to the revoked session (TTL backstop).
    // Redis, not the database, so only after the revocation has committed.
    if (revoked) await this.stepUp.clear(revoked.id);
    return { revoked: 1 };
  }

  // ────────────────────────────────────────────────────────────────
  // Connection diagnostics (WS-024)
  // ────────────────────────────────────────────────────────────────

  /**
   * Reports how this exact request was attributed: the resolved client
   * IP (the value every per-IP control uses), the raw TCP peer, whether
   * that peer was trusted, the forwarded chain the API received, the
   * raw chain the web tier received and the `TRUST_PROXY_HOPS` value it
   * applied (both display-only, sent by the web tier solely for this
   * endpoint), and plain-English interpretation.
   *
   * Reuses `ipOf`/`normalizeIp`/`isPrivatePeer` — the same helpers the
   * lockout / throttle / IP-rule / audit paths use — so this never
   * drifts from real attribution. `inboundForwardedFor` is untrusted
   * client data and `webTrustProxyHops` is display-only: both are only
   * ever reflected back in this response (and read by its notes), never
   * used in a query, counter key, or rule match.
   */
  connectionDiagnostics(req: Request): ConnectionDiagnostics {
    const resolvedIp = ipOf(req);
    const socketPeer = normalizeIp(req.socket.remoteAddress ?? null);
    const peerTrusted = isPrivatePeer(req.socket.remoteAddress);
    // Both echoed header values are length-bounded: under direct API
    // exposure or a hand-crafted diagnostic call they can reflect a raw,
    // unsanitized header rather than the web tier's single entry.
    const forwardedForReceived = boundHeader(
      headerToString(req.headers['x-forwarded-for']),
    );
    const inboundForwardedFor =
      boundHeader(headerToString(req.headers[INBOUND_XFF_HEADER])) ?? '';
    const trustProxyHops = this.env.values.TRUST_PROXY_HOPS;
    // Only a private-bridge peer can be the web tier. From any other peer
    // the header can only be client-supplied, so it is ignored.
    const webTrustProxyHops = peerTrusted
      ? parseWebTrustProxyHops(req.headers[WEB_TRUST_PROXY_HOPS_HEADER])
      : null;
    // TRUST_PROXY_HOPS takes effect in the web tier, so judge this request
    // by the value web applied. This container's copy is only a fallback
    // for a web tier that did not report one.
    const appliedHops = webTrustProxyHops ?? trustProxyHops;

    const interpretation: string[] = [
      'Only the single sanitized resolvedIp is used downstream for ' +
        'lockout, rate-limit, IP-rules, and audit. Any additional entries ' +
        'in inboundForwardedFor are diagnostic only and are never trusted.',
    ];
    if (!peerTrusted) {
      interpretation.push(
        "This request's TCP peer was not on the private docker bridge, so " +
          'forwarded headers were ignored and resolvedIp fell back to the ' +
          'socket peer. If this is a normal browser request, the API may be ' +
          'directly exposed. Note: peerTrusted reflects only the API↔peer ' +
          'hop — for a request arriving through `web` it is always true and ' +
          'does not prove `web` itself sits behind a trusted edge proxy.',
      );
    }
    if (peerTrusted && webTrustProxyHops === null) {
      interpretation.push(
        'The web tier did not report the TRUST_PROXY_HOPS value it applied: ' +
          'the web container may run an older Weavestream version than the ' +
          'API, or this request did not pass through `web`. trustProxyHops ' +
          'comes from the API container, which does not apply it, so the web ' +
          'tier may use a different value.',
      );
    }
    if (webTrustProxyHops !== null && webTrustProxyHops !== trustProxyHops) {
      interpretation.push(
        `The web tier applied TRUST_PROXY_HOPS=${webTrustProxyHops} to this ` +
          'request, but the API container has ' +
          `TRUST_PROXY_HOPS=${trustProxyHops}. Attribution uses the web value. ` +
          'Both containers normally read the same .env file, so one of them ' +
          'was probably not recreated after the value changed. Recreate both, ' +
          'for example with `docker compose up -d --force-recreate web api`.',
      );
    }
    if (appliedHops === 0) {
      interpretation.push(
        'TRUST_PROXY_HOPS=0: the web tier resolves no client IP, so every ' +
          'request is attributed to the 0.0.0.0 sentinel and per-IP controls ' +
          '(lockout, rate-limit, IP-rules, audit attribution) are disabled.',
      );
    }
    // The web resolver takes entries[max(0, length - hops)], so a chain
    // shorter than the hop count silently falls back to its leftmost
    // entry. A chain at the echo cap may be truncated, so its entry count
    // proves nothing and is not judged.
    const inboundEntries = forwardedForEntries(inboundForwardedFor);
    if (
      webTrustProxyHops !== null &&
      inboundEntries.length > 0 &&
      inboundEntries.length < webTrustProxyHops &&
      inboundForwardedFor.length < MAX_INBOUND_XFF_LEN
    ) {
      interpretation.push(
        `The inbound chain has ${inboundEntries.length} ` +
          `${inboundEntries.length === 1 ? 'entry' : 'entries'}, fewer than ` +
          `the ${webTrustProxyHops} hops the web tier trusts, so the web tier ` +
          'used the leftmost entry. That entry is usually a proxy address, ' +
          'not the client. Either a proxy in front of `web` replaced ' +
          'X-Forwarded-For instead of appending to it, or TRUST_PROXY_HOPS is ' +
          'higher than the number of proxies in front of `web`. See ' +
          'docs/deployment/tls.',
      );
    }
    if (resolvedIp === '0.0.0.0') {
      interpretation.push(
        'resolvedIp is the 0.0.0.0 sentinel: no usable client IP was ' +
          'resolved for this request.',
      );
    }
    // `isPrivatePeer` matches exactly the families that point at a proxy
    // or container rather than an internet client: IPv4 loopback,
    // link-local, and RFC1918, plus IPv6 loopback, link-local, and ULA.
    if (resolvedIp !== '0.0.0.0' && isPrivatePeer(resolvedIp)) {
      interpretation.push(
        `resolvedIp ${resolvedIp} is a private, loopback, or link-local ` +
          'address, such as a Docker bridge address. Per-IP controls ' +
          '(lockout, rate-limit, IP-rules, audit attribution) treat every ' +
          'client that resolves to it as one client. That is expected only ' +
          'for a connection from inside that private network. Otherwise the ' +
          'client entry was lost before the chain reached `web`: a proxy ' +
          'replaced X-Forwarded-For with the address of the hop in front of ' +
          'it (for example Caddy with `header_up X-Forwarded-For ' +
          '{remote_host}`, or a proxy that does not trust cloudflared or the ' +
          'CDN in front of it), or no proxy sent X-Forwarded-For and `web` ' +
          'recorded the proxy itself. Find your public IP in the inbound ' +
          'chain: the correct TRUST_PROXY_HOPS is that entry plus every entry ' +
          'to its right. If your IP is not there, fix the proxy first. See ' +
          'docs/deployment/tls.',
      );
    }
    // Config-derived topology hints — the same shapes flagged at boot in
    // the API logs (`topologyWarnings`). This is the only in-endpoint
    // signal that `web` may be directly exposed, since peerTrusted cannot
    // see past the web tier. It cannot prove a correctly-configured edge
    // exists — only the external forged-header runbook test can.
    for (const warning of topologyWarnings(this.env.values)) {
      interpretation.push(warning);
    }

    return {
      resolvedIp,
      socketPeer,
      peerTrusted,
      forwardedForReceived,
      inboundForwardedFor,
      trustProxyHops,
      webTrustProxyHops,
      interpretation,
    };
  }

  // ────────────────────────────────────────────────────────────────
  // Helpers
  // ────────────────────────────────────────────────────────────────

  /**
   * Cursor-driven SCAN with a hard cap. Production lockout / throttle
   * key counts should be tiny (a few dozen rows even under sustained
   * abuse), but we cap at `maxKeys` so a runaway redis can't crash a
   * render and so we never block on a single SCAN call long enough to
   * notice. `MATCH` is server-side; `COUNT` is a hint, not a guarantee.
   */
  private async scanKeys(pattern: string, maxKeys: number): Promise<string[]> {
    const out: string[] = [];
    let cursor = '0';
    do {
      const res = (await this.redis.client.scan(
        cursor,
        'MATCH',
        pattern,
        'COUNT',
        200,
      )) as [string, string[]];
      cursor = res[0];
      for (const k of res[1]) {
        out.push(k);
        if (out.length >= maxKeys) return out;
      }
    } while (cursor !== '0');
    return out;
  }
}

/**
 * `login:fail:pair:<enc(ip)>:<enc(email)>` -> `<email> from <ip>`. Both
 * parts are percent-encoded by `LockoutService`, so the one raw ':' is
 * the separator. A malformed key is shown raw rather than dropped.
 */
function decodePairIdentifier(raw: string): string {
  const sep = raw.indexOf(':');
  if (sep < 0) return raw;
  try {
    const ip = decodeURIComponent(raw.slice(0, sep));
    const email = decodeURIComponent(raw.slice(sep + 1));
    return `${email} from ${ip}`;
  } catch {
    // Not a key this service wrote (bad percent-encoding): show it as is.
    return raw;
  }
}

const RECENT_LIMIT = 1_000;
const RECENT_LIMIT_RETURNED = 200;
const BUCKET_LIMIT = 50;
const LOCKOUT_KEY_LIMIT = 1_000;
const THROTTLE_KEY_LIMIT = 1_000;
const EGRESS_RETURNED = 200;

type MutableBucket = {
  identifier: string;
  success: number;
  failure: number;
  lastSeen: Date;
};

function upsertBucket(
  map: Map<string, MutableBucket>,
  identifier: string,
  ts: Date,
): MutableBucket {
  let b = map.get(identifier);
  if (!b) {
    b = { identifier, success: 0, failure: 0, lastSeen: ts };
    map.set(identifier, b);
  } else if (ts > b.lastSeen) {
    b.lastSeen = ts;
  }
  return b;
}

function bucketsToArray(map: Map<string, MutableBucket>): LoginActivityBucket[] {
  return Array.from(map.values())
    .map((b) => ({
      identifier: b.identifier,
      success: b.success,
      failure: b.failure,
      lastSeen: b.lastSeen.toISOString(),
    }))
    .sort((a, b) => b.failure - a.failure || b.success - a.success);
}

/**
 * Pull the attempted email out of an audit row's `after` blob when
 * present. Login-failure rows record `{ attemptedEmail }`; success
 * rows store the User as the entity, so we fall back to the actor's
 * email for those.
 */
const SUCCESS_ACTIONS = new Set([
  'auth.login.success',
  'auth.mfa.verify.success',
  'auth.sso.login.success',
]);

function extractAttemptedEmail(row: {
  action: string;
  after: unknown;
  actor: { email: string } | null;
}): string | null {
  if (row.after && typeof row.after === 'object') {
    const v = (row.after as Record<string, unknown>).attemptedEmail;
    if (typeof v === 'string' && v.length > 0) return v.toLowerCase();
  }
  if ((row.action === 'auth.login.success' || row.action === 'auth.sso.login.success') && row.actor?.email) {
    return row.actor.email.toLowerCase();
  }
  return null;
}
