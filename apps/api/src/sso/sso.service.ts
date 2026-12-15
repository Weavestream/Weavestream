import { createHash } from 'node:crypto';
import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Prisma, User } from '@prisma/client';
import { z } from 'zod';
import { safeNextPath, type SsoConfig, type SsoErrorCode } from '@weavestream/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { EnvService } from '../config/env.service.js';
import { AuditLogService, type AuditEntry } from '../audit/audit.service.js';
import { AUDIT_ACTIONS } from '../audit/audit-actions.js';
import { AuthService, type LoginResult } from '../auth/auth.service.js';
import { StepUpService } from '../auth/step-up/step-up.service.js';
import { SSO_FLOW_MAX_AGE_MS } from '../auth/cookies.js';
import type { RequestMeta } from '../common/request-meta.js';
import { IdTokenError, type IdTokenDetail, type VerifiedIdToken } from './id-token.js';
import {
  SsoOidcService,
  SsoProviderError,
  type OidcSnapshot,
  type SsoFlowPolicy,
} from './sso-oidc.service.js';
import { SsoConfigService } from './sso-config.service.js';
import {
  IntegrationSecretEncryptionService,
  SSO_FLOW_COOKIE_AAD,
} from '../crypto/integration-secret-encryption.service.js';
import { isUniqueConstraintError } from '../prisma/prisma-errors.js';
import { effectiveSession } from '../auth/session-policy.js';
import { lockUserForDelegatedMint } from '../auth/revoke-api-keys.js';
import { constantTimeEqual, newAuthRequestSecrets } from './sso-pkce.js';

/** A step-up re-authentication must have happened this recently. */
export const STEP_UP_MAX_AUTH_AGE_SEC = 120;
/** Tolerated clock skew when the IdP's `auth_time` is slightly in the future. */
const AUTH_TIME_SKEW_SEC = 60;
/** Clock skew allowed between the provider and this server for "after the step-up began". */
export const STEP_UP_START_SKEW_SEC = 30;

/**
 * Fixed strings inside the flow payload, verified on read. A cookie from one
 * flow (or any other value of ours) cannot be replayed into the other.
 */
const FLOW_PURPOSE = {
  login: 'weavestream.sso.login.v1',
  stepup: 'weavestream.sso.stepup.v1',
  link: 'weavestream.sso.link.v1',
} as const;

const flowSchema = z.object({
  /** fixed purpose string, must match `p` */ k: z.string(),
  /** state */ s: z.string().min(1),
  /** nonce */ n: z.string().min(1),
  /** PKCE verifier */ v: z.string().min(1),
  /** purpose */ p: z.enum(['login', 'stepup', 'link']),
  /** issued-at, ms */ t: z.number(),
  /** the configuration revision the flow started under (see `SsoOidcService.snapshot`) */
  c: z.string().min(1),
  /** step-up and link: the user and session the flow is bound to */ u: z.string().optional(),
  sid: z.string().optional(),
  /** where the browser goes afterwards; re-validated on read (see `returnToOf`) */
  r: z.string().optional(),
});
type Flow = z.infer<typeof flowSchema>;

/**
 * The fixed places a step-up may return to: the web app, or the mobile app
 * (`/m`), so a technician confirming on a phone is not dropped into the
 * desktop UI. Never a path taken from the request.
 */
export const STEP_UP_RETURN_PATHS = { web: '/', mobile: '/m' } as const;
const STEP_UP_RETURN_SET = new Set<string>(Object.values(STEP_UP_RETURN_PATHS));

export type SsoFailureReason =
  | 'flow_cookie_missing'
  | 'flow_cookie_expired'
  | 'flow_config_changed'
  | 'state_mismatch'
  | 'idp_error'
  | 'idp_denied'
  | 'missing_code'
  | 'discovery_failed'
  | 'token_exchange_failed'
  | 'invalid_token'
  | 'token_expired'
  | 'nonce_mismatch'
  | 'tenant_mismatch'
  | 'no_email'
  | 'email_unverified'
  | 'privileged_account'
  | 'missing_oid'
  | 'no_account'
  | 'link_by_email_disabled'
  | 'inactive_user'
  | 'pending_invite'
  | 'already_linked'
  | 'stepup_stale_auth'
  | 'stepup_factor_mismatch'
  | 'stepup_identity_mismatch'
  | 'stepup_session_invalid'
  | 'link_session_invalid'
  | 'link_stepup_lapsed'
  | 'browser_session_mismatch'
  | 'identity_taken'
  | 'already_linked_user'
  | 'internal_error';

export type SsoCallbackOutcome =
  | {
      ok: true;
      kind: 'login';
      login: LoginResult;
      /** Setup wins over challenge, as in the password flow. */
      mfaSetupRequired: boolean;
      mfaChallengeRequired: boolean;
      /** A validated `next` path (the MCP consent page) to continue to. */
      returnTo?: string;
    }
  | { ok: true; kind: 'stepup'; returnTo?: string }
  | { ok: true; kind: 'link' }
  // `purpose` is present only for a self-service link, whose errors go back to /me.
  | {
      ok: false;
      code: SsoErrorCode;
      purpose?: 'link';
      /**
       * The returned `state` is not this cookie's flow (an older tab came
       * back). Leave the cookie, which belongs to a newer flow.
       */
      keepFlow?: true;
      /** Login only: the validated `next`, so a retry can still continue there. */
      returnTo?: string;
    };

export interface SsoCallbackInput {
  /** Raw signed flow cookie value (undefined when absent or unsigned). */
  flowCookie: unknown;
  code: unknown;
  state: unknown;
  /** The provider's `error` query parameter, if it sent one. */
  idpError: unknown;
  /** Raw signed session (refresh) cookie of the browser making the callback. */
  browserSession?: unknown;
  meta: RequestMeta;
  /** Request id for correlating the server log line; never client data. */
  requestId?: string;
}

/** Map each internal reason to the short code the browser is sent back with. */
const CODE_FOR: Record<SsoFailureReason, SsoErrorCode> = {
  flow_cookie_missing: 'expired',
  flow_cookie_expired: 'expired',
  flow_config_changed: 'expired',
  state_mismatch: 'failed',
  idp_error: 'failed',
  idp_denied: 'not_allowed',
  missing_code: 'failed',
  discovery_failed: 'failed',
  token_exchange_failed: 'failed',
  invalid_token: 'failed',
  token_expired: 'failed',
  nonce_mismatch: 'failed',
  tenant_mismatch: 'not_allowed',
  no_email: 'no_account',
  email_unverified: 'no_account',
  privileged_account: 'not_allowed',
  missing_oid: 'failed',
  no_account: 'no_account',
  link_by_email_disabled: 'no_account',
  inactive_user: 'not_allowed',
  pending_invite: 'not_allowed',
  already_linked: 'not_allowed',
  stepup_stale_auth: 'failed',
  stepup_factor_mismatch: 'not_allowed',
  stepup_identity_mismatch: 'not_allowed',
  stepup_session_invalid: 'failed',
  link_session_invalid: 'failed',
  link_stepup_lapsed: 'failed',
  browser_session_mismatch: 'failed',
  identity_taken: 'not_allowed',
  already_linked_user: 'not_allowed',
  internal_error: 'failed',
};

/** Internal control-flow carrier; never leaves this file. */
class SsoRefusal extends Error {
  constructor(
    readonly reason: SsoFailureReason,
    readonly actorId: string | null = null,
    /** `invalid_token` only: which check refused it. A fixed code. */
    readonly detail?: IdTokenDetail,
  ) {
    super(reason);
  }
}

const EMAIL = /^[^@\s]+@[^@\s]+$/;

const ENTRA_HOSTS = new Set([
  'login.microsoftonline.com',
  'login.microsoftonline.us',
  'login.partner.microsoftonline.cn',
  'sts.windows.net',
]);

function isEntraIssuer(issuer: string): boolean {
  try {
    return ENTRA_HOSTS.has(new URL(issuer).host.toLowerCase());
  } catch {
    return false;
  }
}

/** SHA-256 prefix: enough to correlate audit rows, useless to recover the value. */
const hashPrefix = (v: string): string =>
  createHash('sha256').update(v).digest('hex').slice(0, 12);

@Injectable()
export class SsoService {
  private readonly logger = new Logger(SsoService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly env: EnvService,
    private readonly oidc: SsoOidcService,
    private readonly ssoConfig: SsoConfigService,
    private readonly auth: AuthService,
    private readonly stepUp: StepUpService,
    private readonly audit: AuditLogService,
    private readonly crypto: IntegrationSecretEncryptionService,
  ) {}

  async isEnabled(): Promise<boolean> {
    return this.oidc.enabled();
  }

  /**
   * Whether re-authenticating at the provider is the step-up factor this
   * user owes. Only when it is: a user with local TOTP must give the TOTP
   * (or a backup code), and a provider round trip must not stand in for it.
   */
  async ssoStepUpAllowed(userId: string): Promise<boolean> {
    return (await this.stepUp.requiredFactor(userId, 'sso')) === 'sso';
  }

  /** Public, secret-free configuration for the login page. */
  async config(): Promise<SsoConfig> {
    const cfg = await this.ssoConfig.get();
    return {
      enabled: cfg.enabled,
      providerName: cfg.providerName,
      localLoginEnabled: cfg.localLoginEnabled,
    };
  }

  /**
   * Start a flow: returns the IdP URL and the value for the signed flow
   * cookie, which is encrypted (see `sealFlow`). `stepUp` binds the flow to the user and session being confirmed
   * (both come from the authenticated request, never from the client).
   */
  async begin(
    stepUp?: { userId: string; sessionId: string },
    /**
     * Login: the raw `next` query value. Step-up: one of
     * `STEP_UP_RETURN_PATHS`. Anything else is dropped.
     */
    returnTo?: unknown,
  ): Promise<{ url: string; flowCookie: string }> {
    const purpose = stepUp ? 'stepup' : 'login';
    return this.startFlow(purpose, stepUp, returnToOf(purpose, returnTo));
  }

  /**
   * Start a self-service link: a signed-in user binds a provider account to
   * their own user. Bound to the user and session from the authenticated
   * request; the provider is asked to let the person pick the account.
   */
  async beginLink(who: {
    userId: string;
    sessionId: string;
  }): Promise<{ url: string; flowCookie: string }> {
    return this.startFlow('link', who);
  }

  private async startFlow(
    purpose: Flow['p'],
    who?: { userId: string; sessionId: string },
    returnTo?: string,
  ): Promise<{ url: string; flowCookie: string }> {
    const secrets = newAuthRequestSecrets();
    const snap = await this.oidc.snapshot();
    const url = await this.oidc.authorizationUrl(
      {
        state: secrets.state,
        nonce: secrets.nonce,
        challenge: secrets.challenge,
        reauthenticate: purpose === 'stepup',
        selectAccount: purpose === 'link',
      },
      snap,
    );
    const flow: Flow = {
      s: secrets.state,
      n: secrets.nonce,
      v: secrets.verifier,
      p: purpose,
      k: FLOW_PURPOSE[purpose],
      t: Date.now(),
      c: snap.revision,
      ...(who ? { u: who.userId, sid: who.sessionId } : {}),
      ...(returnTo ? { r: returnTo } : {}),
    };
    return { url, flowCookie: this.sealFlow(flow) };
  }

  /** Complete either flow. Never throws: every failure is a code to redirect with. */
  async complete(input: SsoCallbackInput): Promise<SsoCallbackOutcome> {
    let purpose: Flow['p'] = 'login';
    let returnTo: string | undefined;
    let claims: VerifiedIdToken | undefined;
    let keepFlow = false;
    try {
      const flow = this.readFlow(input.flowCookie);
      purpose = flow.p;
      returnTo = returnToOf(flow.p, flow.r);
      // Only the flow this callback answers is spent. A late callback from
      // an older tab must not cancel the newer flow that owns the cookie.
      const stateMatches =
        typeof input.state === 'string' && constantTimeEqual(input.state, flow.s);
      keepFlow = !stateMatches;

      if (typeof input.idpError === 'string' && input.idpError.length > 0) {
        // Entra answers `access_denied` for a user who is not assigned to the
        // application or who declined consent; surface that as "not allowed".
        throw new SsoRefusal(input.idpError === 'access_denied' ? 'idp_denied' : 'idp_error');
      }
      if (!stateMatches) throw new SsoRefusal('state_mismatch');
      if (typeof input.code !== 'string' || input.code.length === 0 || input.code.length > 4096) {
        throw new SsoRefusal('missing_code');
      }
      // Link and step-up act on the session that started them. The browser
      // finishing the flow must still be signed in as that session: if
      // someone else signed in on it meanwhile (a shared computer), their
      // provider account must not be linked to, or confirm, the first one.
      if (flow.p !== 'login') {
        const current =
          typeof input.browserSession === 'string'
            ? await this.auth.sessionIdForRefreshToken(input.browserSession)
            : null;
        if (!flow.sid || current !== flow.sid) {
          throw new SsoRefusal('browser_session_mismatch', flow.u);
        }
      }

      // The configuration the flow started under, or none: a settings change
      // since then (another issuer, client or tenant) ends the flow.
      const snap = await this.oidc.snapshot();
      if (snap.revision !== flow.c) throw new SsoRefusal('flow_config_changed', flow.u);
      claims = await this.exchangeAndVerify(input.code, flow, snap);
      // Again after the network round trip: a change that landed meanwhile
      // must not let this token be judged by the new rules, or the new
      // provider's rules applied to the old provider's token. Read from the
      // database, not the cache: a save on another instance counts too, and
      // a match here proves `snap` (and its policy) is the current setup.
      if ((await this.oidc.snapshot({ fresh: true })).revision !== snap.revision) {
        throw new SsoRefusal('flow_config_changed', flow.u);
      }

      if (flow.p === 'stepup') {
        const out = await this.completeStepUp(flow, claims, input.meta);
        return returnTo ? { ...out, returnTo } : out;
      }
      if (flow.p === 'link') return await this.completeLink(flow, claims, input.meta);
      const out = await this.completeLogin(claims, input.meta, snap.policy);
      return returnTo ? { ...out, returnTo } : out;
    } catch (err) {
      const failed = await this.fail(err, purpose, input, claims);
      const out = keepFlow ? { ...failed, keepFlow: true as const } : failed;
      return purpose === 'login' && returnTo ? { ...out, returnTo } : out;
    }
  }

  // ── login ───────────────────────────────────────────────────────────

  private async completeLogin(
    claims: VerifiedIdToken,
    meta: RequestMeta,
    policy: SsoFlowPolicy,
  ): Promise<Extract<SsoCallbackOutcome, { kind: 'login' }>> {
    const { user, identityId } = await this.resolveUser(claims, meta, policy);

    // Diagnostics (no secrets): did the provider send `amr` at all, and did we
    // accept it as MFA. Tells an admin whether a missing `mfa` is the
    // provider's doing or ours.
    const amrPresent = claims.amr.length > 0;
    const idpMfa = policy.trustIdpMfa && claims.amr.includes('mfa');
    const { result, sessionId, mfaChallengeRequired, mfaSetupRequired } =
      await this.auth.issueSession(user, {
        ip: meta.ip,
        userAgent: meta.userAgent,
        authMethod: 'sso',
        idpMfa,
      });

    // The session now exists. If recording it fails, do not leave a live
    // session behind that the user was told did not happen: revoke it.
    try {
      await this.prisma.userIdentity.update({
        where: { id: identityId },
        data: { lastLoginAt: new Date(), email: this.emailOf(claims) ?? null },
      });
      await this.audit.log({
        actorId: user.id,
        action: AUDIT_ACTIONS.auth.ssoLoginSuccess,
        entityType: 'Session',
        entityId: sessionId,
        ip: meta.ip,
        userAgent: meta.userAgent,
        before: null,
        after: {
          issuerHost: hostOf(claims.issuer),
          idpMfa,
          amrPresent,
          idpMfaAsserted: idpMfa,
          mfaPending: mfaChallengeRequired,
          mfaSetupRequired,
        },
      });
      this.logger.log(
        `SSO login succeeded (session ${sessionId}): amrPresent=${amrPresent} idpMfaAsserted=${idpMfa} mfaPending=${mfaChallengeRequired} mfaSetupRequired=${mfaSetupRequired}`,
      );
    } catch (err) {
      try {
        await this.prisma.session.updateMany({
          where: { id: sessionId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      } catch (revokeErr) {
        this.logger.error(
          `Failed to revoke SSO session after a post-login error (${revokeErr instanceof Error ? revokeErr.name : 'unknown'})`,
        );
      }
      throw err;
    }

    return { ok: true, kind: 'login', login: result, mfaSetupRequired, mfaChallengeRequired };
  }

  /**
   * Find the Weavestream user for a verified token. A user is matched by the
   * `(issuer, subject)` link, never by email once linked. The first sign-in
   * links by email (only when allowed), or provisions (only when allowed).
   */
  private async resolveUser(
    claims: VerifiedIdToken,
    meta: RequestMeta,
    policy: SsoFlowPolicy,
  ): Promise<{ user: User; identityId: string }> {
    // The issuer the token was verified against, not a re-read of settings.
    const issuer = claims.issuer;
    const subject = await this.subjectOf(claims);

    const linked = await this.prisma.userIdentity.findUnique({
      where: { issuer_subject: { issuer, subject } },
      include: { user: true },
    });
    if (linked) {
      if (!linked.user.isActive) throw new SsoRefusal('inactive_user', linked.user.id);
      return { user: linked.user, identityId: linked.id };
    }

    const email = this.emailOf(claims);
    if (!email) throw new SsoRefusal('no_email');

    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) {
      if (!policy.linkByEmail) {
        throw new SsoRefusal('link_by_email_disabled', existing.id);
      }
      // An email claim proves nothing unless the provider says it verified
      // it. An absent claim is NOT verification.
      if (!claims.emailVerified && !claims.emailDomainOwnerVerified) {
        throw new SsoRefusal('email_unverified', existing.id);
      }
      if (!existing.isActive) throw new SsoRefusal('inactive_user', existing.id);
      // Never auto-link a privileged account: a matching email must not be
      // enough to reach SUPER_ADMIN or platform-admin authority. Link those
      // by hand (or sign in with the password and an administrator).
      if (existing.role === 'SUPER_ADMIN' || existing.platformCapabilities.length > 0) {
        throw new SsoRefusal('privileged_account', existing.id);
      }
      // An invite that was never accepted has no password and no owner yet;
      // an email match is not proof of who is holding it.
      if (existing.passwordHash === null) throw new SsoRefusal('pending_invite', existing.id);
      // Already tied to a different account at this issuer: do not silently
      // add a second one (a recycled address must not inherit the access).
      const other = await this.prisma.userIdentity.findFirst({
        where: { userId: existing.id, issuer },
        select: { id: true },
      });
      if (other) throw new SsoRefusal('already_linked', existing.id);

      const issuerHost = hostOf(claims.issuer);
      const identity = await this.createIdentity(
        { userId: existing.id, issuer, subject, email },
        new SsoRefusal('already_linked', existing.id),
        (identityId) => ({
          actorId: existing.id,
          action: AUDIT_ACTIONS.auth.ssoLink,
          entityType: 'User',
          entityId: existing.id,
          ip: meta.ip,
          userAgent: meta.userAgent,
          before: null,
          after: { via: 'email', issuerHost, identityId },
        }),
      );
      return { user: existing, identityId: identity.id };
    }

    if (!policy.autoProvision) throw new SsoRefusal('no_account');
    // The address becomes the new account's unique email, which an
    // administrator reads to decide whom to grant access and which blocks an
    // invite to that address: only a verified one may claim it.
    if (!claims.emailVerified && !claims.emailDomainOwnerVerified) {
      throw new SsoRefusal('email_unverified');
    }

    // New OPERATOR with no access and no memberships: they land on the
    // "Access pending" screen until an administrator grants some. The audit
    // row commits with the account it describes.
    const issuerHost = hostOf(claims.issuer);
    return this.prisma.$transaction(async (tx) => {
      const u = await tx.user.create({
        data: {
          email,
          name: claims.name ?? email.split('@')[0] ?? email,
          role: 'OPERATOR',
          globalAccess: 'NONE',
          platformCapabilities: [],
          passwordHash: null,
          mfaEnabled: false,
          mfaEnforcementCompletedAt: null,
        },
      });
      const identity = await tx.userIdentity.create({
        data: { userId: u.id, issuer, subject, email },
      });
      await this.audit.logWithClient(tx, {
        actorId: u.id,
        action: AUDIT_ACTIONS.auth.ssoProvision,
        entityType: 'User',
        entityId: u.id,
        ip: meta.ip,
        userAgent: meta.userAgent,
        before: null,
        after: { issuerHost, identityId: identity.id, role: 'OPERATOR', globalAccess: 'NONE' },
      });
      return { user: u, identityId: identity.id };
    });
  }

  // ── self-service link ───────────────────────────────────────────────

  /**
   * Bind the verified `(issuer, subject)` to the user the flow was started
   * for. It never reads the email claim, creates no session and does not
   * touch the current one. Linking is explicit and the person is already
   * signed in and step-up confirmed, which is why it is allowed for any role,
   * SUPER_ADMIN included (auto-link by email is not).
   */
  private async completeLink(
    flow: Flow,
    claims: VerifiedIdToken,
    meta: RequestMeta,
  ): Promise<SsoCallbackOutcome> {
    if (!flow.u || !flow.sid) throw new SsoRefusal('link_session_invalid');
    const userId = flow.u;

    // The session that started the flow must still be live and still belong
    // to that user (not revoked or expired, not MFA-pending, user active).
    const [session, user] = await Promise.all([
      this.prisma.session.findUnique({ where: { id: flow.sid } }),
      this.prisma.user.findUnique({ where: { id: userId }, select: { isActive: true, role: true } }),
    ]);
    // Judged by the CURRENT policy, exactly as AuthGuard would judge it now:
    // a settings change during the round trip (local login off, provider
    // MFA no longer trusted) must not let the flow finish.
    const state =
      session && user ? effectiveSession(session, user, await this.ssoConfig.get()) : null;
    if (
      !session ||
      !state ||
      session.userId !== userId ||
      session.revokedAt ||
      session.expiresAt < new Date() ||
      !state.allowed ||
      state.mfaPending ||
      !user?.isActive
    ) {
      throw new SsoRefusal('link_session_invalid', userId);
    }
    // The step-up that allowed the start must not have lapsed during the
    // round trip to the provider, and must still be the factor owed.
    if (
      !(await this.stepUp.isVerified({
        id: userId,
        sessionId: session.id,
        authMethod: state.authMethod,
      }))
    ) {
      throw new SsoRefusal('link_stepup_lapsed', userId);
    }

    // The issuer the token was verified against, not a re-read of settings.
    const issuer = claims.issuer;
    const subject = await this.subjectOf(claims);

    const taken = await this.prisma.userIdentity.findUnique({
      where: { issuer_subject: { issuer, subject } },
      select: { id: true, userId: true },
    });
    if (taken) {
      throw new SsoRefusal(taken.userId === userId ? 'already_linked_user' : 'identity_taken', userId);
    }
    // One identity per issuer and user. Unlink first to change it.
    const mine = await this.prisma.userIdentity.findFirst({
      where: { userId, issuer },
      select: { id: true },
    });
    if (mine) throw new SsoRefusal('already_linked_user', userId);

    const issuerHost = hostOf(claims.issuer);
    const hashes = await this.identityHashes(claims);
    await this.createIdentity(
      { userId, issuer, subject, email: this.emailOf(claims) ?? null },
      new SsoRefusal('already_linked_user', userId),
      (identityId) => ({
        actorId: userId,
        action: AUDIT_ACTIONS.auth.ssoLink,
        entityType: 'User',
        entityId: userId,
        ip: meta.ip,
        userAgent: meta.userAgent,
        before: null,
        after: {
          reason: 'self_service',
          via: 'self_service',
          sessionId: session.id,
          issuerHost,
          identityId,
          ...hashes,
        },
      }),
      // Serialize with `sso-unlink` (and any other break-glass revocation
      // that locks the user row), then re-check the session under that
      // lock: a revocation that committed during the round trip must not
      // be followed by a fresh link.
      async (tx) => {
        await lockUserForDelegatedMint(tx, userId);
        const live = await tx.session.findFirst({
          where: { id: session.id, userId, revokedAt: null, expiresAt: { gt: new Date() } },
          select: { id: true },
        });
        if (!live) throw new SsoRefusal('link_session_invalid', userId);
      },
    );
    return { ok: true, kind: 'link' };
  }

  /** Whether the signed-in user has a provider account linked. */
  async linkStatus(userId: string): Promise<{ enabled: boolean; linked: boolean; providerName: string }> {
    const cfg = await this.ssoConfig.get();
    const providerName = cfg.providerName;
    if (!cfg.enabled) return { enabled: false, linked: false, providerName };
    const identity = await this.prisma.userIdentity.findFirst({
      where: { userId, issuer: await this.oidc.issuer() },
      select: { id: true },
    });
    return { enabled: true, linked: !!identity, providerName };
  }

  /**
   * Remove the signed-in user's link. Refused when it would leave the
   * account with no way in: no password at all, or password sign-in is off
   * for their role (`SSO_LOCAL_LOGIN=false` and not SUPER_ADMIN).
   */
  async unlink(userId: string, meta: RequestMeta): Promise<{ ok: true }> {
    const issuer = await this.oidc.issuer();
    const [identity, user] = await Promise.all([
      this.prisma.userIdentity.findFirst({ where: { userId, issuer }, select: { id: true } }),
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { passwordHash: true, role: true },
      }),
    ]);
    if (!user) throw new NotFoundException();
    if (!identity) throw new NotFoundException('No single sign-on account is linked');

    const noPassword = user.passwordHash === null;
    const localOff = (await this.ssoConfig.get()).localLoginEnabled === false && user.role !== 'SUPER_ADMIN';
    if (noPassword || localOff) {
      await this.audit.log({
        actorId: userId,
        action: AUDIT_ACTIONS.auth.ssoUnlink,
        entityType: 'User',
        entityId: userId,
        ip: meta.ip,
        userAgent: meta.userAgent,
        before: null,
        after: {
          refused: true,
          reason: noPassword ? 'no_password' : 'local_login_disabled',
          issuerHost: (await this.oidc.issuerHost()),
        },
      });
      throw new ConflictException(
        'Unlinking would leave this account with no way to sign in. Set a password first.',
      );
    }

    const issuerHost = await this.oidc.issuerHost();
    await this.prisma.$transaction(async (tx) => {
      await tx.userIdentity.delete({ where: { id: identity.id } });
      await this.audit.logWithClient(tx, {
        actorId: userId,
        action: AUDIT_ACTIONS.auth.ssoUnlink,
        entityType: 'User',
        entityId: userId,
        ip: meta.ip,
        userAgent: meta.userAgent,
        before: null,
        after: { issuerHost, identityId: identity.id },
      });
    });
    return { ok: true };
  }

  // ── step-up ─────────────────────────────────────────────────────────

  private async completeStepUp(
    flow: Flow,
    claims: VerifiedIdToken,
    meta: RequestMeta,
  ): Promise<{ ok: true; kind: 'stepup' }> {
    if (!flow.u || !flow.sid) throw new SsoRefusal('stepup_session_invalid');

    // A fresh authentication, not just a fresh token: `auth_time` is when the
    // user last typed their credentials at the provider. It must fall after
    // this step-up began (the signed flow time, less a small clock skew):
    // `prompt=login` and `max_age=0` travel through the browser unsigned, so
    // a recent provider session from before the challenge must not count.
    const nowSec = Math.floor(Date.now() / 1000);
    const flowStartSec = Math.floor(flow.t / 1000);
    if (
      claims.authTime === undefined ||
      claims.authTime < flowStartSec - STEP_UP_START_SKEW_SEC ||
      nowSec - claims.authTime > STEP_UP_MAX_AUTH_AGE_SEC ||
      claims.authTime - nowSec > AUTH_TIME_SKEW_SEC
    ) {
      throw new SsoRefusal('stepup_stale_auth', flow.u);
    }

    // The account that just re-authenticated at the provider must be the one
    // whose session is being confirmed.
    const identity = await this.prisma.userIdentity.findUnique({
      where: { issuer_subject: { issuer: claims.issuer, subject: await this.subjectOf(claims) } },
      select: { userId: true },
    });
    if (!identity || identity.userId !== flow.u) {
      throw new SsoRefusal('stepup_identity_mismatch', flow.u);
    }

    const [session, user] = await Promise.all([
      this.prisma.session.findUnique({ where: { id: flow.sid } }),
      this.prisma.user.findUnique({ where: { id: flow.u }, select: { isActive: true, role: true } }),
    ]);
    // Same current-policy judgement as AuthGuard (see completeLink).
    const state =
      session && user ? effectiveSession(session, user, await this.ssoConfig.get()) : null;
    if (
      !session ||
      !state ||
      session.userId !== flow.u ||
      session.revokedAt ||
      session.expiresAt < new Date() ||
      state.authMethod !== 'sso' ||
      !state.allowed ||
      state.mfaPending ||
      !user?.isActive
    ) {
      throw new SsoRefusal('stepup_session_invalid', flow.u);
    }

    // The factor may have changed during the round trip (TOTP enrolled):
    // re-check it, so the provider never stands in for a local factor.
    if (!(await this.ssoStepUpAllowed(flow.u))) {
      throw new SsoRefusal('stepup_factor_mismatch', flow.u);
    }

    await this.stepUp.markVerified(session.id, 'sso');
    await this.audit.log({
      actorId: flow.u,
      action: AUDIT_ACTIONS.auth.ssoStepUp,
      entityType: 'Session',
      entityId: session.id,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: null,
      after: { factor: 'sso', sessionId: session.id, issuerHost: hostOf(claims.issuer) },
    });
    return { ok: true, kind: 'stepup' };
  }

  // ── shared ──────────────────────────────────────────────────────────

  /**
   * Insert a link and its audit row in one transaction, so a link never
   * exists without its record. The checks before it are read-then-write, so
   * a concurrent callback can still win the race; the unique
   * `(issuer, subject)` and `(userId, issuer)` indexes decide, and the loser
   * gets `onConflict`.
   */
  private async createIdentity(
    data: { userId: string; issuer: string; subject: string; email: string | null },
    onConflict: SsoRefusal,
    audit: (identityId: string) => AuditEntry,
    guard?: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<{ id: string }> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        if (guard) await guard(tx);
        const identity = await tx.userIdentity.create({ data, select: { id: true } });
        await this.audit.logWithClient(tx, audit(identity.id));
        return identity;
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) throw onConflict;
      throw err;
    }
  }

  /**
   * The flow cookie is signed (no tampering) and encrypted (no reading): the
   * PKCE verifier, nonce and the bound user and session are not readable
   * from the cookie (RFC 7636 treats the verifier as a secret). AES-256-GCM
   * under `INTEGRATION_SECRET_KEY`, bound to its own AAD; the reader refuses
   * the pre-AAD envelope format, which this cookie never used. A failure to
   * encrypt throws, so the flow never starts with a clear payload.
   */
  private sealFlow(flow: Flow): string {
    return this.crypto.encrypt(JSON.stringify(flow), SSO_FLOW_COOKIE_AAD);
  }

  private readFlow(raw: unknown): Flow {
    if (typeof raw !== 'string') throw new SsoRefusal('flow_cookie_missing');
    let parsed: Flow;
    try {
      parsed = flowSchema.parse(JSON.parse(this.crypto.decryptBound(raw, SSO_FLOW_COOKIE_AAD)));
    } catch {
      // Signed by us, so this is a stale format (a clear-text cookie from
      // before an upgrade), a key no longer configured, or a bug, not an
      // attacker. The person starts the sign-in again.
      throw new SsoRefusal('flow_cookie_missing');
    }
    if (parsed.k !== FLOW_PURPOSE[parsed.p]) throw new SsoRefusal('flow_cookie_missing');
    if (Date.now() - parsed.t > SSO_FLOW_MAX_AGE_MS) throw new SsoRefusal('flow_cookie_expired');
    return parsed;
  }

  private async exchangeAndVerify(code: string, flow: Flow, snap: OidcSnapshot): Promise<VerifiedIdToken> {
    let idToken: string;
    try {
      idToken = await this.oidc.exchangeCode(code, flow.v, snap);
    } catch (err) {
      if (err instanceof SsoProviderError) throw new SsoRefusal(err.reason);
      throw new SsoRefusal('token_exchange_failed');
    }
    try {
      return await this.oidc.verifyIdToken(idToken, flow.n, snap);
    } catch (err) {
      if (err instanceof SsoProviderError) throw new SsoRefusal(err.reason);
      if (err instanceof IdTokenError) {
        throw new SsoRefusal(
          err.failure === 'expired'
            ? 'token_expired'
            : err.failure === 'nonce_mismatch'
              ? 'nonce_mismatch'
              : err.failure === 'tenant_mismatch'
                ? 'tenant_mismatch'
                : 'invalid_token',
          null,
          err.detail,
        );
      }
      throw new SsoRefusal('invalid_token');
    }
  }

  /**
   * The stable per-user identifier. For an Entra issuer it is `oid` and
   * nothing else (a token without one is refused), so the subject can never
   * flip between `oid` and `sub` for the same person. Other providers use `sub`.
   */
  async subjectOf(claims: VerifiedIdToken): Promise<string> {
    if (isEntraIssuer(claims.issuer)) {
      if (!claims.oid) throw new SsoRefusal('missing_oid');
      return claims.oid;
    }
    return claims.sub;
  }


  /**
   * The address used to find an existing user: the `email` claim only,
   * lowercased. `preferred_username` (an Entra UPN, mutable and not a
   * verified mailbox) is deliberately NOT used.
   */
  private emailOf(claims: VerifiedIdToken): string | undefined {
    const email = claims.email?.trim().toLowerCase();
    return email && email.length <= 320 && EMAIL.test(email) ? email : undefined;
  }

  private async fail(
    err: unknown,
    purpose: Flow['p'],
    input: SsoCallbackInput,
    claims?: VerifiedIdToken,
  ): Promise<Extract<SsoCallbackOutcome, { ok: false }>> {
    let reason: SsoFailureReason;
    let actorId: string | null = null;
    let detail: IdTokenDetail | undefined;
    if (err instanceof SsoRefusal) {
      reason = err.reason;
      actorId = err.actorId;
      detail = err.detail;
    } else {
      reason = 'internal_error';
      // Name only: an error message could carry request or database detail.
      this.logger.error(
        `SSO ${purpose} errored (${err instanceof Error ? err.name : 'unknown'}) req=${input.requestId ?? '-'}`,
      );
    }
    this.logger.warn(
      `SSO ${purpose} refused: ${reason}${detail ? ` (${detail})` : ''} req=${input.requestId ?? '-'}`,
    );
    try {
      await this.audit.log({
        actorId,
        action: AUDIT_ACTIONS.auth.ssoLoginFailure,
        entityType: 'User',
        entityId: actorId,
        ip: input.meta.ip,
        userAgent: input.meta.userAgent,
        before: null,
        after: {
          reason,
          ...(detail ? { detail } : {}),
          purpose,
          issuerHost: (claims ? hostOf(claims.issuer) : await this.oidc.issuerHost()),
          ...(await this.identityHashes(claims)),
        },
      });
    } catch (auditErr) {
      this.logger.error(
        `Failed to audit SSO failure (${auditErr instanceof Error ? auditErr.name : 'unknown'}) req=${input.requestId ?? '-'}`,
      );
    }
    return purpose === 'link'
      ? { ok: false, code: CODE_FOR[reason], purpose: 'link' }
      : { ok: false, code: CODE_FOR[reason] };
  }

  /** Hash prefixes of the subject and email (when the token had them) for failure audit rows. */
  private async identityHashes(
    claims?: VerifiedIdToken,
  ): Promise<{ subjectHash?: string; emailHash?: string }> {
    if (!claims) return {};
    const out: { subjectHash?: string; emailHash?: string } = {};
    try {
      out.subjectHash = hashPrefix(await this.subjectOf(claims));
    } catch {
      // An Entra token with no oid has no subject to hash; the reason already says so.
    }
    const email = this.emailOf(claims);
    if (email) out.emailHash = hashPrefix(email);
    return out;
  }
}

/**
 * The validated return path for a flow, or undefined. Applied when the flow
 * starts and again when it is read back: login accepts only what
 * `safeNextPath` accepts (the web pages use the same rule), step-up only the
 * fixed `STEP_UP_RETURN_PATHS`, and a link always returns to Profile.
 */
function returnToOf(purpose: Flow['p'], raw: unknown): string | undefined {
  if (purpose === 'login') return safeNextPath(raw) ?? undefined;
  if (purpose === 'stepup' && typeof raw === 'string' && STEP_UP_RETURN_SET.has(raw)) return raw;
  return undefined;
}

/**
 * The provider host for an audit row about a verified token: the issuer the
 * token was verified against, not the current settings, which an
 * administrator may have switched while the callback ran.
 */
function hostOf(issuer: string): string {
  try {
    return new URL(issuer).host;
  } catch {
    return 'invalid';
  }
}
