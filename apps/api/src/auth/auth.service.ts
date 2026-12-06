import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { SsoConfigService } from '../sso/sso-config.service.js';
import type { UiTheme, UiAccent } from '@weavestream/shared';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { PasswordService } from './password.service.js';
import { TokenService } from './token.service.js';
import { MfaService, TOTP_ALREADY_USED_MESSAGE } from './mfa.service.js';
import { MfaBackupCodeService } from './mfa-backup-code.service.js';
import { LockoutService } from './lockout.service.js';
import { StepUpService } from './step-up/step-up.service.js';
import { EnvService } from '../config/env.service.js';
import { AuditLogService } from '../audit/audit.service.js';
import { AUDIT_ACTIONS } from '../audit/audit-actions.js';
import { SetupTokenService } from '../users/setup-token.service.js';
import { themeFromDb, accentFromDb } from './ui-preferences.mapping.js';
import type { AuthedUser } from '../common/current-user.decorator.js';
import { lockUserForAuthorityChange, revokeDelegatedAccessForUser } from './revoke-api-keys.js';
import { assertActorMayManageTarget, type TargetAuthority } from '../rbac/actor-authority.js';
import { effectiveSession } from './session-policy.js';

/**
 * A refresh token that was just rotated away is remembered for one
 * generation so a benign concurrent refresh — two tabs or several in-flight
 * requests racing on the same cookie — can still be served. The retired
 * token presented within this window yields a fresh access token only (no
 * re-rotation); presented later it is treated as reuse/theft and the session
 * is revoked. Server-owned tunable, deliberately not an env var.
 */
const REFRESH_REUSE_LEEWAY_SEC = 15;

export interface LoginResult {
  accessToken: string;
  refreshToken: string;
  mfaSetupRequired: boolean;
  mfaChallengeRequired: boolean;
  user: { id: string; email: string; name: string; role: string };
  preferences: {
    uiTheme: UiTheme;
    uiAccent: UiAccent;
    showItemCounts: boolean;
  };
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly tokens: TokenService,
    private readonly mfa: MfaService,
    private readonly backupCodes: MfaBackupCodeService,
    private readonly lockout: LockoutService,
    private readonly stepUp: StepUpService,
    private readonly env: EnvService,
    private readonly audit: AuditLogService,
    private readonly setupTokens: SetupTokenService,
    private readonly ssoConfig: SsoConfigService,
  ) {}

  private readonly logger = new Logger(AuthService.name);

  async login(
    email: string,
    password: string,
    ip: string,
    userAgent: string,
  ): Promise<LoginResult> {
    if (await this.lockout.isLocked(ip, email)) {
      // Neutral message; never leak whether the user exists.
      throw new HttpException(
        'Too many failed attempts. Try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const user = await this.prisma.user.findUnique({ where: { email: email.toLowerCase() } });
    // WS-025: always spend one Argon2 verification, even for non-existent,
    // inactive, or pending-invite accounts, so response latency does not
    // reveal whether an email maps to a valid active account.
    const hash = user?.passwordHash ?? (await this.passwords.dummyHash());
    const verified = await this.passwords.verify(hash, password);
    // SSO_LOCAL_LOGIN=false: password sign-in is for SUPER_ADMIN (break-glass)
    // only. It is folded into `ok` after the Argon2 verification above, so a
    // refused account is indistinguishable from a wrong password: same 401,
    // same latency, same failure counting. Compared with `=== false` so an
    // env object without the key (older callers, specs) keeps the old behaviour.
    const localLoginRefused =
      user?.role !== 'SUPER_ADMIN' && (await this.ssoConfig.get()).localLoginEnabled === false;
    const ok =
      !!user && user.isActive && !!user.passwordHash && verified && !localLoginRefused;

    if (!ok) {
      // The post-increment counts ride along in the audit payload so the
      // alert emitter can fire "repeated failed sign-ins" exactly when a
      // counter reaches LOCKOUT_MAX_FAILURES — no re-counting anywhere.
      const failureCounts = await this.lockout.recordFailure(ip, email);
      await this.audit.log({
        actorId: user?.id ?? null,
        action: 'auth.login.failure',
        entityType: 'User',
        entityId: user?.id ?? null,
        ip,
        userAgent,
        before: null,
        after: {
          attemptedEmail: email,
          failureCounts: failureCounts ?? null,
          // Audit-only context; the client sees the same 401 either way.
          ...(verified && localLoginRefused ? { reason: 'local_login_disabled' } : {}),
        },
      });
      throw new UnauthorizedException('Invalid credentials');
    }

    await this.lockout.clear(ip, email);

    const { result, sessionId, mfaChallengeRequired, mfaSetupRequired } =
      await this.issueSession(user, { ip, userAgent, authMethod: 'password', idpMfa: false });

    await this.audit.log({
      actorId: user.id,
      action: 'auth.login.success',
      entityType: 'Session',
      entityId: sessionId,
      ip,
      userAgent,
      before: null,
      after: { mfaPending: mfaChallengeRequired, mfaSetupRequired },
    });

    return result;
  }

  /**
   * Create the session row, mint the refresh + access tokens and stamp
   * `lastLoginAt`: the part of signing in that is the same whichever way the
   * user proved who they are. `login` (password) and the single sign-on
   * callback both go through here, so a session issued either way is
   * identical in shape (refresh rotation, CSRF, cookies) and the two cannot
   * drift. The caller audits, because the action name differs.
   *
   * `idpMfa` (single sign-on only, and only when the instance trusts the
   * provider's MFA) makes the session MFA-complete: no TOTP enrolment and no
   * challenge for this session. Nothing is written to the user row.
   */
  /**
   * The session a browser's refresh cookie belongs to: its current token, or
   * the one it replaced within the same grace the refresh path allows (a
   * concurrent refresh may not have reached this request's cookie yet). Null
   * for an unknown, retired, revoked or expired token.
   */
  async sessionIdForRefreshToken(refreshToken: string): Promise<string | null> {
    if (refreshToken.length === 0 || refreshToken.length > 512) return null;
    const hash = this.tokens.hashRefreshToken(refreshToken);
    const row = await this.prisma.session.findFirst({
      where: {
        OR: [
          { refreshTokenHash: hash },
          {
            previousRefreshTokenHash: hash,
            rotatedAt: { gte: new Date(Date.now() - REFRESH_REUSE_LEEWAY_SEC * 1000) },
          },
        ],
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      select: { id: true },
    });
    return row?.id ?? null;
  }

  async issueSession(
    user: {
      id: string;
      email: string;
      name: string;
      role: string;
      mfaEnabled: boolean;
      mfaEnforcementCompletedAt: Date | null;
      uiTheme: Parameters<typeof themeFromDb>[0];
      uiAccent: Parameters<typeof accentFromDb>[0];
      showItemCounts: boolean;
    },
    opts: {
      ip: string;
      userAgent: string;
      authMethod: 'password' | 'sso';
      idpMfa: boolean;
    },
  ): Promise<{
    result: LoginResult;
    sessionId: string;
    mfaChallengeRequired: boolean;
    mfaSetupRequired: boolean;
  }> {
    const mfaSetupRequired = !opts.idpMfa && user.mfaEnforcementCompletedAt === null;
    const mfaChallengeRequired = !opts.idpMfa && !mfaSetupRequired && user.mfaEnabled;

    const refresh = this.tokens.mintRefreshToken();
    const session = await this.prisma.session.create({
      data: {
        userId: user.id,
        refreshTokenHash: refresh.hash,
        mfaPending: mfaChallengeRequired,
        authMethod: opts.authMethod,
        idpMfa: opts.idpMfa,
        ip: opts.ip,
        userAgent: opts.userAgent,
        expiresAt: new Date(
          Date.now() + this.env.values.SESSION_MAX_AGE_DAYS * 24 * 60 * 60 * 1000,
        ),
      },
    });

    const accessToken = await this.tokens.issueAccessToken({
      sub: user.id,
      sid: session.id,
      role: user.role,
    });

    await this.prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    return {
      sessionId: session.id,
      mfaChallengeRequired,
      mfaSetupRequired,
      result: {
        accessToken,
        refreshToken: refresh.token,
        mfaSetupRequired,
        mfaChallengeRequired,
        user: { id: user.id, email: user.email, name: user.name, role: user.role },
        preferences: {
          uiTheme: themeFromDb(user.uiTheme),
          uiAccent: accentFromDb(user.uiAccent),
          showItemCounts: user.showItemCounts,
        },
      },
    };
  }

  async logout(sessionId: string, actorId: string, ip: string, userAgent: string): Promise<void> {
    await this.prisma.session.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    // Drop any step-up window bound to this session (TTL is the backstop).
    await this.stepUp.clear(sessionId);
    await this.audit.log({
      actorId,
      action: 'auth.logout',
      entityType: 'Session',
      entityId: sessionId,
      ip,
      userAgent,
      before: null,
      after: null,
    });
  }

  async enrollMfa(user: AuthedUser, ip: string, userAgent: string) {
    if (user.mfaEnforcementCompletedAt !== null) {
      throw new BadRequestException('MFA already enrolled; use reset-mfa CLI to re-enroll');
    }
    // A session that skipped TOTP on the provider's word (trusted provider
    // MFA) re-authenticates at the provider first. Without it, whoever holds
    // the session could enrol their own authenticator, and every later
    // step-up would ask for that authenticator instead of the provider.
    if (user.idpMfa) await this.stepUp.assertVerified(user);
    // The same session after trust in the provider's MFA was withdrawn: it
    // can no longer confirm at the provider (it owes MFA it cannot give), so
    // it signs in again and enrols from that fresh session, like any first
    // enrolment after sign-in.
    if (!user.idpMfa && user.authMethod === 'sso') {
      const session = await this.prisma.session.findUnique({
        where: { id: user.sessionId },
        select: { idpMfa: true },
      });
      if (session?.idpMfa) {
        throw new ForbiddenException(
          'Sign in again to set up two-factor authentication: this session relied on your identity provider\'s MFA, which is no longer accepted.',
        );
      }
    }

    // Re-use an in-progress secret instead of regenerating. React
    // Strict Mode (dev) double-fires the setup page's mount effect,
    // and a real user may also refresh the page after scanning the
    // QR. Both paths previously rotated the DB secret while the
    // authenticator app still held the old one — every subsequent
    // verify failed until lockout. Once `mfaEnforcementCompletedAt`
    // is set we go through `resetMfa` instead, so the only window
    // where we hand out the same secret twice is between the first
    // enroll and a successful verify.
    const existing = await this.prisma.user.findUnique({
      where: { id: user.id },
      select: { mfaSecretEncrypted: true },
    });

    let secret: string;
    let isFresh: boolean;
    if (existing?.mfaSecretEncrypted) {
      secret = this.mfa.decryptSecret(existing.mfaSecretEncrypted);
      isFresh = false;
    } else {
      secret = this.mfa.generateSecret();
      const encrypted = this.mfa.encryptSecret(secret);
      await this.prisma.user.update({
        where: { id: user.id },
        data: { mfaSecretEncrypted: encrypted },
      });
      isFresh = true;
    }

    if (isFresh) {
      await this.audit.log({
        actorId: user.id,
        action: 'auth.mfa.enroll',
        entityType: 'User',
        entityId: user.id,
        ip,
        userAgent,
        before: null,
        after: null,
      });
    }

    const otpauthUrl = this.mfa.otpauthUrl(user.email, secret);
    // `qr` is an SVG path, not a `data:` PNG — see `MfaService.qrMatrix`.
    // The web client inlines it as `<svg>`, which the `img-src 'self'` CSP
    // does not govern. Do not "simplify" this back to a data URL.
    const qr = this.mfa.qrMatrix(otpauthUrl);
    return {
      secret,
      otpauthUrl,
      qr,
    };
  }

  async verifyMfa(
    user: AuthedUser,
    token: string,
    ip: string,
    userAgent: string,
  ): Promise<{ backupCodes?: string[] }> {
    // MFA lockout is scoped per user (never the login email/IP buckets):
    // this path always runs against an authenticated mfaPending session, so
    // `user.id` is the correct principal and is available without a DB load,
    // keeping this fast-fail check ahead of the row fetch below.
    if (await this.lockout.isMfaLocked(user.id)) {
      throw new HttpException(
        'Too many failed attempts. Try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const row = await this.prisma.user.findUnique({ where: { id: user.id } });
    if (!row?.mfaSecretEncrypted) {
      throw new BadRequestException('MFA not enrolled');
    }
    // The caller is bound by a signed access token only, so check the session
    // row with the guard's policy before this activates an authenticator or
    // issues backup codes: a revoked session, or a password session that
    // SSO-only mode retired, gets neither.
    const session = await this.prisma.session.findUnique({
      where: { id: user.sessionId },
      select: { userId: true, authMethod: true, idpMfa: true, mfaPending: true, revokedAt: true, expiresAt: true },
    });
    if (
      !session ||
      session.userId !== user.id ||
      session.revokedAt ||
      session.expiresAt < new Date() ||
      !effectiveSession(session, row, await this.ssoConfig.get()).allowed
    ) {
      throw new UnauthorizedException();
    }

    const firstTime = row.mfaEnforcementCompletedAt === null;
    const secret = this.mfa.decryptSecret(row.mfaSecretEncrypted);
    const totp = await this.mfa.verify(user.id, token, secret);
    if (totp === 'replayed') {
      // A valid code presented a second time is not a guess: refuse it with
      // its own message, do NOT count it (the user did nothing wrong, and a
      // lockout here would punish a double-submit), do NOT try it as a
      // backup code, and clear/unlock nothing. The audit row uses its own
      // action so the repeated-failure alert, which counts
      // `auth.mfa.verify.failure`, never sees it.
      await this.audit.log({
        actorId: user.id,
        action: 'auth.mfa.verify.replayed',
        entityType: 'User',
        entityId: user.id,
        ip,
        userAgent,
        before: null,
        after: { sessionId: user.sessionId },
      });
      throw new UnauthorizedException(TOTP_ALREADY_USED_MESSAGE);
    }
    const totpOk = totp === 'ok';
    const backupOk = !totpOk && !firstTime
      ? await this.backupCodes.consume(user.id, token)
      : false;
    const ok = totpOk || backupOk;
    if (!ok) {
      const failureCount = await this.lockout.recordMfaFailure(user.id);
      await this.audit.log({
        actorId: user.id,
        action: 'auth.mfa.verify.failure',
        entityType: 'User',
        entityId: user.id,
        ip,
        userAgent,
        before: null,
        after: { failureCount: failureCount ?? null },
      });
      throw new UnauthorizedException('Invalid MFA code');
    }

    await this.lockout.clearMfaFailures(user.id);

    const issuedBackupCodes = firstTime
      ? await this.backupCodes.replaceForUser(user.id)
      : undefined;

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        mfaEnabled: true,
        mfaEnforcementCompletedAt: firstTime ? new Date() : row.mfaEnforcementCompletedAt,
      },
    });

    await this.prisma.session.updateMany({
      where: { id: user.sessionId, revokedAt: null },
      // `idpMfa: false`: this session has now passed Weavestream's own MFA,
      // so it no longer depends on trusting the provider's.
      data: { mfaPending: false, idpMfa: false },
    });

    await this.audit.log({
      actorId: user.id,
      action: backupOk
        ? 'auth.mfa.backup.used'
        : firstTime
          ? 'auth.mfa.enroll.complete'
          : 'auth.mfa.verify.success',
      entityType: 'User',
      entityId: user.id,
      ip,
      userAgent,
      before: null,
      after: backupOk ? { sessionId: user.sessionId } : null,
    });

    return issuedBackupCodes ? { backupCodes: issuedBackupCodes } : {};
  }

  async me(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        memberships: {
          where: { revokedAt: null },
          select: {
            companyId: true,
            role: true,
            expiresAt: true,
          },
        },
      },
    });
    if (!user) throw new ForbiddenException();
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      globalAccess: user.globalAccess,
      platformCapabilities: user.platformCapabilities,
      mfaEnabled: user.mfaEnabled,
      mfaEnforcementCompletedAt: user.mfaEnforcementCompletedAt,
      memberships: user.memberships,
      // Phase 9b.1: appearance prefs. Exposed over the wire as lowercase
      // strings matching the CSS data-attribute values (dark/light/system
      // and lime/amber/iris/coral/teal) so the web app can assign them
      // directly without a mapping step.
      preferences: {
        uiTheme: themeFromDb(user.uiTheme),
        uiAccent: accentFromDb(user.uiAccent),
        showItemCounts: user.showItemCounts,
      },
    };
  }

  async inviteLookup(token: string) {
    const out = await this.setupTokens.lookup(token);
    if (!out || !out.valid) {
      return { valid: false } as const;
    }
    return {
      valid: true as const,
      email: out.row.user.email,
      name: out.row.user.name,
      expiresAt: out.row.expiresAt,
    };
  }

  async acceptInvite(
    token: string,
    newPassword: string,
    ip: string,
    userAgent: string,
  ): Promise<LoginResult> {
    const lookup = await this.setupTokens.lookup(token);
    if (!lookup || !lookup.valid) {
      throw new BadRequestException('Setup link is invalid or expired');
    }
    const user = await this.prisma.user.findUnique({ where: { id: lookup.row.userId } });
    if (!user || !user.isActive) {
      throw new BadRequestException('Setup link is invalid or expired');
    }

    const passwordHash = await this.passwords.hash(newPassword);

    const refresh = this.tokens.mintRefreshToken();
    const { sessionsRevoked, session } = await this.prisma.$transaction(async (tx) => {
      // Lock the user row FIRST, then touch the token row. Re-issue and
      // promotion take the user row and then write tokens; consuming the
      // token before locking the user would be the opposite order and
      // could deadlock with them (Postgres 40P01). Existence and activity
      // are re-judged on the locked row: the read above may be stale by now.
      // Same generic error as every other invalid-link outcome.
      // The issuer's row is share-locked too (see setupLinkIssuerMayStillIssue).
      // Both rows are locked in id order, so two admins redeeming links they
      // issued to each other cannot deadlock.
      const issuerId = lookup.row.createdBy;
      if (issuerId && issuerId < user.id) await shareLockUser(tx, issuerId);
      if (!(await lockUserForAuthorityChange(tx, user.id))) {
        throw new BadRequestException('Setup link is invalid or expired');
      }
      const locked = await tx.user.findUnique({
        where: { id: user.id },
        select: { isActive: true, role: true, globalAccess: true, platformCapabilities: true },
      });
      if (!locked || !locked.isActive) {
        throw new BadRequestException('Setup link is invalid or expired');
      }
      // The link resets the password and clears MFA, so it is only as good as
      // its issuer's authority over the account now: a link issued before
      // that authority was limited, or before the issuer lost it, must not
      // redeem.
      if (!(await setupLinkIssuerMayStillIssue(tx, lookup.row.createdBy, locked))) {
        throw new BadRequestException('Setup link is invalid or expired');
      }

      // Consume the token atomically: re-assert the validity conditions
      // (unconsumed AND unexpired) in the WHERE clause so the single-use
      // invariant holds under concurrency and a token that expired between
      // the lookup above and here cannot be redeemed. A race loser (or an
      // in-flight expiry) matches zero rows and is rejected exactly like a
      // plain invalid token. The same `now` stamps consumedAt and bounds
      // the expiry check, so a record can never show consumption past its
      // own expiry.
      const now = new Date();
      const consumed = await tx.userSetupToken.updateMany({
        where: { id: lookup.row.id, consumedAt: null, expiresAt: { gt: now } },
        data: { consumedAt: now },
      });
      if (consumed.count === 0) {
        throw new BadRequestException('Setup link is invalid or expired');
      }
      await tx.user.update({
        where: { id: user.id },
        data: {
          passwordHash,
          // Setting password clears any previous MFA state that was
          // somehow set on a password-less user. Guarantees the user
          // is routed to /mfa/setup next.
          mfaEnabled: false,
          mfaEnforcementCompletedAt: null,
          mfaSecretEncrypted: null,
        },
      });
      await tx.userMfaBackupCode.deleteMany({ where: { userId: user.id } });
      // Same invariant as changePassword and resetMfa: keys die with the
      // password. reissueInvite already revoked keys when the link was issued;
      // this catches any minted between issue and acceptance.
      await revokeDelegatedAccessForUser(tx, user.id);
      // And every session: a setup link answers a lost password or a
      // suspected compromise, and a session opened with the old password
      // (or by whoever held it) must not outlive the new one. Same pattern
      // as changePassword / resetMfa. The session minted below is created
      // after the revocation, so it survives. A session of a login that
      // verified the old password just before this commits and creates its
      // row after can survive too: login takes no lock on the user row.
      const revokedSessions = await tx.session.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      // Mint the session here, under the user lock, so the user bounces into
      // /mfa/setup: a re-issue that revokes sessions takes the same lock, so
      // it cannot commit between this revocation and this session.
      const created = await tx.session.create({
        data: {
          userId: user.id,
          refreshTokenHash: refresh.hash,
          mfaPending: false,
          ip,
          userAgent,
          expiresAt: new Date(
            Date.now() + this.env.values.SESSION_MAX_AGE_DAYS * 24 * 60 * 60 * 1000,
          ),
        },
      });
      return { sessionsRevoked: revokedSessions.count, session: created };
    });
    const accessToken = await this.tokens.issueAccessToken({
      sub: user.id,
      sid: session.id,
      role: user.role,
    });

    await this.prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    await this.audit.log({
      actorId: user.id,
      action: 'user.invite.accepted',
      entityType: 'User',
      entityId: user.id,
      ip,
      userAgent,
      before: null,
      after: { sessionId: session.id, sessionsRevoked },
    });

    return {
      accessToken,
      refreshToken: refresh.token,
      mfaSetupRequired: true,
      mfaChallengeRequired: false,
      user: { id: user.id, email: user.email, name: user.name, role: user.role },
      preferences: {
        uiTheme: themeFromDb(user.uiTheme),
        uiAccent: accentFromDb(user.uiAccent),
        showItemCounts: user.showItemCounts,
      },
    };
  }

  /**
   * Validate a refresh token, rotate it, and mint a fresh access token.
   * Shared by the explicit `POST /auth/refresh` endpoint and the guard's
   * silent-refresh path so rotation cannot be bypassed by using one path.
   *
   * On success the caller must set the access cookie, and — when
   * `refreshToken` is present — replace the session cookie with it. A `null`
   * return means the caller should clear cookies and respond 401; any
   * security action (reuse revoke + audit) has already happened here.
   *
   * `opts.audit` controls the routine `auth.refresh` audit entry: the
   * explicit endpoint records it, the silent path does not (it fires every
   * ~15 min per active user and would flood the log). The security-critical
   * reuse event is always audited regardless.
   */
  async rotateRefresh(
    refreshToken: string,
    ip: string,
    userAgent: string,
    opts: { audit: boolean },
  ): Promise<{
    accessToken: string;
    refreshToken?: string;
    payload: { sub: string; sid: string; role: string };
  } | null> {
    const hash = this.tokens.hashRefreshToken(refreshToken);
    const now = new Date();

    // --- Active token: the happy path. Rotate it for a fresh one. ---
    const active = await this.prisma.session.findUnique({
      where: { refreshTokenHash: hash },
      include: { user: true },
    });
    if (active) {
      if (active.revokedAt || active.expiresAt < now || !active.user.isActive) {
        return null;
      }
      // The guard's own session policy: a password session that SSO-only
      // mode retired gets no fresh tokens either.
      if (!effectiveSession(active, active.user, await this.ssoConfig.get()).allowed) {
        return null;
      }
      // Mint both tokens *before* the compare-and-swap. Issuing the access
      // JWT is the only fallible step in this branch, so doing it first means
      // a transient failure cannot retire the old refresh token and strand
      // the browser on a cookie the DB no longer recognises (which would
      // surface as a spurious logout, or a false reuse revoke when the
      // browser later retries the now-"previous" token). On a lost race the
      // freshly minted tokens are simply discarded — a cheap, harmless cost.
      const next = this.tokens.mintRefreshToken();
      const accessToken = await this.tokens.issueAccessToken({
        sub: active.userId,
        sid: active.id,
        role: active.user.role,
      });
      // Atomic compare-and-swap on the active hash: only one concurrent
      // caller can flip it. A loser sees count === 0 and falls through to
      // the previous-hash branch, where it is recognised as a benign race.
      const rotated = await this.prisma.session.updateMany({
        where: { id: active.id, refreshTokenHash: hash, revokedAt: null },
        data: {
          refreshTokenHash: next.hash,
          previousRefreshTokenHash: hash,
          rotatedAt: now,
        },
      });
      if (rotated.count === 1) {
        // The old token is now retired, so we must hand back the new cookie
        // no matter what. The routine refresh audit is therefore best-effort:
        // a logging hiccup must never convert a successful rotation into a
        // logout or a later false reuse revoke.
        if (opts.audit) {
          try {
            await this.audit.log({
              actorId: active.userId,
              action: AUDIT_ACTIONS.auth.refresh,
              entityType: 'Session',
              entityId: active.id,
              ip,
              userAgent,
              before: null,
              after: null,
            });
          } catch (err) {
            this.logger.warn(
              `Failed to audit auth.refresh for session ${active.id}: ${String(err)}`,
            );
          }
        }
        return {
          accessToken,
          refreshToken: next.token,
          payload: { sub: active.userId, sid: active.id, role: active.user.role },
        };
      }
      // count === 0 -> lost the rotation race; fall through to the
      // previous-hash branch, which now holds our token.
    }

    // --- Previous token: either a concurrent refresh or reuse/theft. ---
    const prior = await this.prisma.session.findUnique({
      where: { previousRefreshTokenHash: hash },
      include: { user: true },
    });
    if (
      !prior ||
      prior.revokedAt ||
      prior.expiresAt < now ||
      !prior.user.isActive
    ) {
      return null;
    }

    const rotatedAgoSec = prior.rotatedAt
      ? (now.getTime() - prior.rotatedAt.getTime()) / 1000
      : Infinity;
    if (rotatedAgoSec <= REFRESH_REUSE_LEEWAY_SEC) {
      // Benign concurrent refresh: the winning request already minted (and
      // set the cookie for) the new refresh token. Hand this racer a fresh
      // access token only — do not rotate again, do not touch the session
      // cookie (omitting `refreshToken` signals the caller to leave it).
      if (!effectiveSession(prior, prior.user, await this.ssoConfig.get()).allowed) {
        return null;
      }
      const accessToken = await this.tokens.issueAccessToken({
        sub: prior.userId,
        sid: prior.id,
        role: prior.user.role,
      });
      return {
        accessToken,
        payload: { sub: prior.userId, sid: prior.id, role: prior.user.role },
      };
    }

    // Reuse of a long-retired token -> treat as theft. Revoke the session
    // and raise a security event. The conditional update makes this
    // idempotent: only the transition to revoked audits, so a burst of stale
    // requests after revocation does not flood the audit log.
    const revoked = await this.prisma.session.updateMany({
      where: { id: prior.id, revokedAt: null },
      data: { revokedAt: now },
    });
    if (revoked.count === 1) {
      // Write the security event first — it is the whole point of reuse
      // detection and must not be lost to a downstream Redis failure.
      await this.audit.log({
        actorId: prior.userId,
        action: AUDIT_ACTIONS.auth.refreshTokenReused,
        entityType: 'Session',
        entityId: prior.id,
        ip,
        userAgent,
        before: null,
        // Never log the raw token; a short hash prefix is enough to
        // correlate the reused token across audit rows.
        after: { reason: 'rotated_token_reused', tokenHashPrefix: hash.slice(0, 12) },
      });
      // Best-effort: drop any step-up window bound to the now-revoked
      // session. The window's TTL is the backstop, so a Redis hiccup here
      // must not bubble up and mask the (already-recorded) reuse event.
      try {
        await this.stepUp.clear(prior.id);
      } catch (err) {
        this.logger.warn(
          `Failed to clear step-up window for revoked session ${prior.id}: ${String(err)}`,
        );
      }
    }
    return null;
  }
}

/**
 * Whether the user who issued a setup link may still issue it for this
 * account: an active super admin, or an active holder of `USER_MANAGE` who
 * may manage the account (`assertActorMayManageTarget`), judged now. A link
 * with no issuer (the issuer's row was deleted) does not redeem.
 */
async function setupLinkIssuerMayStillIssue(
  tx: Prisma.TransactionClient,
  createdBy: string | null | undefined,
  target: TargetAuthority,
): Promise<boolean> {
  if (!createdBy) return false;
  // Hold the issuer's row still until the redemption commits, so a
  // deactivation or a capability change cannot land between this check and
  // the password reset. `acceptInvite` already took this lock when the
  // issuer's id sorts before the target's; taking it again is a no-op.
  await shareLockUser(tx, createdBy);
  const issuer = await tx.user.findUnique({
    where: { id: createdBy },
    select: { isActive: true, role: true, globalAccess: true, platformCapabilities: true },
  });
  if (!issuer || !issuer.isActive) return false;
  if (issuer.role !== 'SUPER_ADMIN' && !issuer.platformCapabilities.includes('USER_MANAGE')) {
    return false;
  }
  try {
    assertActorMayManageTarget(issuer, target);
  } catch (err) {
    // The check reports "not allowed" by throwing; here that means "no".
    if (err instanceof ForbiddenException) return false;
    throw err;
  }
  return true;
}

async function shareLockUser(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT id FROM users WHERE id = ${userId}::uuid FOR SHARE`);
}
