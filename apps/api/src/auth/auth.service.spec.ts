import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { fakeSsoConfig } from '../sso/sso-config.fake.js';
import { AuthService } from './auth.service.js';
import type { AuthedUser } from '../common/current-user.decorator.js';
import { FULL_PASSWORD_ACCESS } from '../passwords/password-access-policy.js';

const USER: AuthedUser = {
  id: 'u-1',
  email: 'u@example.com',
  role: 'OPERATOR',
  globalAccess: 'FULL',
  platformCapabilities: [],
  sessionId: 's-1',
  mfaEnforcementCompletedAt: new Date(),
  mfaPending: true,
  passwordAccess: FULL_PASSWORD_ACCESS,
};

function makeService(
  backupOk: boolean,
  opts: { session?: Record<string, unknown> | null; sso?: Record<string, unknown> } = {},
) {
  const mfa = {
    decryptSecret: jest.fn().mockReturnValue('secret'),
    verify: jest.fn().mockResolvedValue('invalid'),
  };
  const prisma = {
    user: {
      findUnique: jest.fn().mockResolvedValue({
        id: USER.id,
        role: USER.role,
        mfaSecretEncrypted: 'encrypted',
        mfaEnforcementCompletedAt: new Date(),
      }),
      update: jest.fn().mockResolvedValue({ id: USER.id }),
    },
    session: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue(
        opts.session === undefined
          ? {
              userId: USER.id,
              authMethod: 'password',
              idpMfa: false,
              mfaPending: true,
              revokedAt: null,
              expiresAt: new Date(Date.now() + 3_600_000),
            }
          : opts.session,
      ),
    },
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const backupCodes = {
    consume: jest.fn().mockResolvedValue(backupOk),
    replaceForUser: jest.fn(),
  };
  const lockout = {
    isLocked: jest.fn().mockResolvedValue(false),
    recordFailure: jest.fn().mockResolvedValue(undefined),
    clear: jest.fn().mockResolvedValue(undefined),
    isMfaLocked: jest.fn().mockResolvedValue(false),
    recordMfaFailure: jest.fn().mockResolvedValue(undefined),
    clearMfaFailures: jest.fn().mockResolvedValue(undefined),
  };
  const svc = new AuthService(
    prisma as never,
    { verify: jest.fn(), hash: jest.fn() } as never,
    { issueAccessToken: jest.fn(), mintRefreshToken: jest.fn() } as never,
    mfa as never,
    backupCodes as never,
    lockout as never,
    { clear: jest.fn().mockResolvedValue(undefined) } as never,
    { values: { SESSION_MAX_AGE_DAYS: 30 } } as never,
    audit as never,
    {} as never,
    fakeSsoConfig(opts.sso),
  );
  return { svc, prisma, audit, backupCodes, lockout, mfa };
}

describe('AuthService.verifyMfa backup codes', () => {
  it('accepts a backup code, clears mfaPending, and audits backup usage', async () => {
    const { svc, prisma, audit, backupCodes } = makeService(true);

    await expect(svc.verifyMfa(USER, 'ABCDE-FGHJ2', '127.0.0.1', 'jest')).resolves.toEqual({});

    expect(backupCodes.consume).toHaveBeenCalledWith(USER.id, 'ABCDE-FGHJ2');
    expect(prisma.session.updateMany).toHaveBeenCalledWith({
      where: { id: USER.sessionId, revokedAt: null },
      data: { mfaPending: false, idpMfa: false },
    });
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auth.mfa.backup.used',
        entityId: USER.id,
      }),
    );
  });

  it('rejects a reused or invalid backup code', async () => {
    const { svc } = makeService(false);

    await expect(
      svc.verifyMfa(USER, 'ABCDE-FGHJ2', '127.0.0.1', 'jest'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe('AuthService.enrollMfa', () => {
  function make(storedIdpMfa = false) {
    const prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue({ mfaSecretEncrypted: null }),
        update: jest.fn().mockResolvedValue({}),
      },
      session: { findUnique: jest.fn().mockResolvedValue({ idpMfa: storedIdpMfa }) },
    };
    const stepUp = { assertVerified: jest.fn().mockRejectedValue(new Error('step-up required')) };
    const mfa = {
      generateSecret: jest.fn().mockReturnValue('secret'),
      encryptSecret: jest.fn().mockReturnValue('enc'),
      buildOtpauthUrl: jest.fn().mockReturnValue('otpauth://x'),
      otpauthUrl: jest.fn().mockReturnValue('otpauth://x'),
    };
    const svc = new AuthService(
      prisma as never,
      {} as never,
      {} as never,
      mfa as never,
      {} as never,
      {} as never,
      stepUp as never,
      { values: {} } as never,
      { log: jest.fn().mockResolvedValue(undefined) } as never,
      {} as never,
      fakeSsoConfig(),
    );
    return { svc, prisma, stepUp };
  }
  const NOT_ENROLLED = { ...USER, mfaEnforcementCompletedAt: null, mfaPending: false };

  it('makes a session on trusted provider MFA re-authenticate at the provider first', async () => {
    const { svc, prisma, stepUp } = make();
    const user = { ...NOT_ENROLLED, authMethod: 'sso', idpMfa: true } as never;
    await expect(svc.enrollMfa(user, '203.0.113.7', 'jest')).rejects.toThrow('step-up required');
    expect(stepUp.assertVerified).toHaveBeenCalledWith(user);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('sends a session whose provider-MFA trust was withdrawn to sign in again', async () => {
    const { svc, prisma, stepUp } = make(true);
    const user = { ...NOT_ENROLLED, authMethod: 'sso', idpMfa: false } as never;
    await expect(svc.enrollMfa(user, '203.0.113.7', 'jest')).rejects.toThrow(/Sign in again/);
    expect(stepUp.assertVerified).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('lets a fresh SSO session without provider MFA enrol (first enrolment after sign-in)', async () => {
    const { svc, prisma } = make(false);
    await svc
      .enrollMfa({ ...NOT_ENROLLED, authMethod: 'sso', idpMfa: false } as never, '203.0.113.7', 'jest')
      .catch(() => undefined);
    expect(prisma.user.update).toHaveBeenCalled();
  });

  it('asks a session that did not skip TOTP for no step-up (first enrolment after sign-in)', async () => {
    const { svc, stepUp } = make();
    await svc
      .enrollMfa({ ...NOT_ENROLLED, idpMfa: false } as never, '203.0.113.7', 'jest')
      .catch(() => undefined);
    expect(stepUp.assertVerified).not.toHaveBeenCalled();
  });
});

describe('AuthService.verifyMfa session binding', () => {
  const live = {
    userId: USER.id,
    authMethod: 'password',
    idpMfa: false,
    mfaPending: true,
    revokedAt: null,
    expiresAt: new Date(Date.now() + 3_600_000),
  };

  it.each([
    ['a missing session', null, {}],
    ['a revoked session', { ...live, revokedAt: new Date() }, {}],
    ['another user\'s session', { ...live, userId: 'u-2' }, {}],
    ['a password session after SSO-only mode was switched on', live, { SSO_LOCAL_LOGIN: false }],
  ])('refuses %s before touching MFA state', async (_n, session, sso) => {
    const { svc, prisma, backupCodes } = makeService(true, { session, sso });
    await expect(svc.verifyMfa(USER, 'backup', '127.0.0.1', 'jest')).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(backupCodes.consume).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(prisma.session.updateMany).not.toHaveBeenCalled();
  });
});

describe('AuthService.verifyMfa TOTP single use', () => {
  it('verifies the code under the user id', async () => {
    const { svc, mfa } = makeService(false);
    mfa.verify.mockResolvedValueOnce('ok');
    await svc.verifyMfa(USER, '123456', '127.0.0.1', 'jest');
    expect(mfa.verify).toHaveBeenCalledWith(USER.id, '123456', 'secret');
  });

  it('a TOTP that verify reports as invalid is refused and counts as a failure', async () => {
    const { svc, lockout, audit, prisma } = makeService(false);
    // default mfa.verify result: 'invalid'
    await expect(
      svc.verifyMfa(USER, '123456', '127.0.0.1', 'jest'),
    ).rejects.toMatchObject({ message: 'Invalid MFA code' });
    expect(lockout.recordMfaFailure).toHaveBeenCalledWith(USER.id);
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'auth.mfa.verify.failure' }),
    );
    expect(prisma.session.updateMany).not.toHaveBeenCalled();
  });

  describe.each([
    ['sign-in', new Date()],
    ['first enrolment', null],
  ])('a replayed code at %s', (_label, completedAt) => {
    async function replay() {
      // Backup code consume would SUCCEED if reached: proves it is not.
      const built = makeService(true);
      built.prisma.user.findUnique.mockResolvedValue({
        id: USER.id,
        mfaSecretEncrypted: 'encrypted',
        mfaEnforcementCompletedAt: completedAt,
      });
      built.mfa.verify.mockResolvedValueOnce('replayed');
      const err = await built.svc
        .verifyMfa(USER, '123456', '127.0.0.1', 'jest')
        .catch((e: unknown) => e);
      return { ...built, err };
    }

    it('is refused with a distinct 401 message', async () => {
      const { err } = await replay();
      expect(err).toBeInstanceOf(UnauthorizedException);
      expect((err as UnauthorizedException).message).toBe(
        'That code was already used. Wait for the next one.',
      );
    });

    it('is not counted as a failure and clears nothing', async () => {
      const { lockout } = await replay();
      expect(lockout.recordMfaFailure).not.toHaveBeenCalled();
      expect(lockout.clearMfaFailures).not.toHaveBeenCalled();
    });

    it('never falls back to a backup code and never unlocks the session', async () => {
      const { backupCodes, prisma } = await replay();
      expect(backupCodes.consume).not.toHaveBeenCalled();
      expect(backupCodes.replaceForUser).not.toHaveBeenCalled();
      expect(prisma.session.updateMany).not.toHaveBeenCalled();
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('writes an audit row that is not the failure action the alert counts', async () => {
      const { audit } = await replay();
      const actions = audit.log.mock.calls.map((c) => c[0].action);
      expect(actions).toEqual(['auth.mfa.verify.replayed']);
      expect(audit.log.mock.calls[0]![0].entityId).toBe(USER.id);
      expect(JSON.stringify(audit.log.mock.calls)).not.toContain('123456');
    });
  });

  it('a Redis failure while consuming the step fails the verify (no session unlock)', async () => {
    const { svc, mfa, prisma } = makeService(false);
    mfa.verify.mockRejectedValueOnce(new Error('redis down'));
    await expect(svc.verifyMfa(USER, '123456', '127.0.0.1', 'jest')).rejects.toThrow('redis down');
    expect(prisma.session.updateMany).not.toHaveBeenCalled();
  });
});

describe('AuthService.verifyMfa lockout scoping', () => {
  it('records a failure against the user id, never the login ip/email buckets', async () => {
    const { svc, lockout } = makeService(false);

    await expect(
      svc.verifyMfa(USER, '000000', '127.0.0.1', 'jest'),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    // Per-user MFA counter, not the shared login buckets (the blank-email bug).
    expect(lockout.recordMfaFailure).toHaveBeenCalledWith(USER.id);
    expect(lockout.recordFailure).not.toHaveBeenCalled();
  });

  it('rejects with 429 when the user is MFA-locked, without loading the DB row', async () => {
    const { svc, prisma, lockout } = makeService(false);
    lockout.isMfaLocked.mockResolvedValueOnce(true);

    const err = await svc
      .verifyMfa(USER, '000000', '127.0.0.1', 'jest')
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    // Fast-fail: the lockout check must stay ahead of the row fetch.
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    expect(lockout.recordMfaFailure).not.toHaveBeenCalled();
  });
});

const PRESENTED_HASH = 'hashed-presented-token-abcdef';

function sessionRow(extra: Record<string, unknown> = {}) {
  return {
    id: 's-1',
    userId: 'u-1',
    revokedAt: null,
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    rotatedAt: null,
    user: { role: 'OPERATOR', isActive: true },
    ...extra,
  };
}

function makeRotateService(
  opts: {
    active?: ReturnType<typeof sessionRow> | null;
    prior?: ReturnType<typeof sessionRow> | null;
    rotateCount?: number;
    revokeCount?: number;
    sso?: Record<string, unknown>;
  } = {},
) {
  const updateMany = jest.fn().mockImplementation(({ data }) => {
    // The rotate compare-and-swap sets refreshTokenHash; the reuse revoke
    // sets only revokedAt. Distinguish them so each test controls its count.
    if ('refreshTokenHash' in data) {
      return Promise.resolve({ count: opts.rotateCount ?? 1 });
    }
    return Promise.resolve({ count: opts.revokeCount ?? 1 });
  });
  const prisma = {
    session: {
      findUnique: jest.fn().mockImplementation(({ where }) => {
        if ('refreshTokenHash' in where) return Promise.resolve(opts.active ?? null);
        if ('previousRefreshTokenHash' in where) return Promise.resolve(opts.prior ?? null);
        return Promise.resolve(null);
      }),
      updateMany,
    },
  };
  const tokens = {
    hashRefreshToken: jest.fn().mockReturnValue(PRESENTED_HASH),
    mintRefreshToken: jest.fn().mockReturnValue({ token: 'new-refresh-token', hash: 'new-hash' }),
    issueAccessToken: jest.fn().mockResolvedValue('new-access-jwt'),
  };
  const stepUp = { clear: jest.fn().mockResolvedValue(undefined) };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const svc = new AuthService(
    prisma as never,
    {} as never, // passwords
    tokens as never, // tokens
    {} as never, // mfa
    {} as never, // backupCodes
    {} as never, // lockout
    stepUp as never, // stepUp
    { values: { SESSION_MAX_AGE_DAYS: 30 } } as never, // env
    audit as never, // audit
    {} as never, // setupTokens
    fakeSsoConfig(opts.sso), // ssoConfig
  );
  return { svc, prisma, tokens, stepUp, audit };
}

describe('AuthService.sessionIdForRefreshToken', () => {
  it('resolves a live session by its current token, or the previous one within the grace window', async () => {
    const { svc, prisma } = makeRotateService();
    (prisma.session as Record<string, unknown>)['findFirst'] = jest.fn().mockResolvedValue({ id: 's-1' });
    expect(await svc.sessionIdForRefreshToken('rt')).toBe('s-1');
    expect((prisma.session as unknown as { findFirst: jest.Mock }).findFirst).toHaveBeenCalledWith({
      where: {
        OR: [
          { refreshTokenHash: PRESENTED_HASH },
          // A retired token counts only inside the refresh path's grace window.
          { previousRefreshTokenHash: PRESENTED_HASH, rotatedAt: { gte: expect.any(Date) } },
        ],
        revokedAt: null,
        expiresAt: { gt: expect.any(Date) },
      },
      select: { id: true },
    });
  });

  it('is null for an empty or oversized token without a lookup', async () => {
    const { svc } = makeRotateService();
    expect(await svc.sessionIdForRefreshToken('')).toBeNull();
    expect(await svc.sessionIdForRefreshToken('x'.repeat(513))).toBeNull();
  });
});

describe('AuthService.rotateRefresh', () => {
  it('gives a password session that SSO-only mode retired no fresh tokens (SUPER_ADMIN keeps break-glass)', async () => {
    const off = { SSO_LOCAL_LOGIN: false };
    const retired = makeRotateService({ active: sessionRow({ authMethod: 'password' }), sso: off });
    expect(await retired.svc.rotateRefresh('rt', '1.2.3.4', 'jest', { audit: true })).toBeNull();
    expect(retired.tokens.issueAccessToken).not.toHaveBeenCalled();

    const racer = makeRotateService({
      prior: sessionRow({ authMethod: 'password', rotatedAt: new Date() }),
      sso: off,
    });
    expect(await racer.svc.rotateRefresh('rt', '1.2.3.4', 'jest', { audit: true })).toBeNull();
    expect(racer.tokens.issueAccessToken).not.toHaveBeenCalled();

    const admin = makeRotateService({
      active: sessionRow({ authMethod: 'password', user: { role: 'SUPER_ADMIN', isActive: true } }),
      sso: off,
    });
    expect(await admin.svc.rotateRefresh('rt', '1.2.3.4', 'jest', { audit: true })).not.toBeNull();
  });

  it('rotates the active token: new refresh token, prior hash recorded, access issued, audited', async () => {
    const { svc, prisma, tokens, audit } = makeRotateService({ active: sessionRow() });

    const out = await svc.rotateRefresh('rt', '1.2.3.4', 'jest', { audit: true });

    expect(out).not.toBeNull();
    expect(out!.refreshToken).toBe('new-refresh-token');
    expect(out!.accessToken).toBe('new-access-jwt');
    expect(out!.payload).toEqual({ sub: 'u-1', sid: 's-1', role: 'OPERATOR' });
    expect(tokens.mintRefreshToken).toHaveBeenCalledTimes(1);
    expect(prisma.session.updateMany).toHaveBeenCalledWith({
      where: { id: 's-1', refreshTokenHash: PRESENTED_HASH, revokedAt: null },
      data: {
        refreshTokenHash: 'new-hash',
        previousRefreshTokenHash: PRESENTED_HASH,
        rotatedAt: expect.any(Date),
      },
    });
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'auth.refresh', entityId: 's-1' }),
    );
  });

  it('does not write the routine auth.refresh audit on the silent path', async () => {
    const { svc, audit } = makeRotateService({ active: sessionRow() });

    await svc.rotateRefresh('rt', '1.2.3.4', 'jest', { audit: false });

    expect(audit.log).not.toHaveBeenCalled();
  });

  it('treats reuse of a long-retired token as theft: revokes + audits + clears step-up', async () => {
    const { svc, prisma, stepUp, audit } = makeRotateService({
      active: null,
      prior: sessionRow({ rotatedAt: new Date(Date.now() - 60_000) }),
      revokeCount: 1,
    });

    const out = await svc.rotateRefresh('rt', '9.9.9.9', 'jest', { audit: false });

    expect(out).toBeNull();
    expect(prisma.session.updateMany).toHaveBeenCalledWith({
      where: { id: 's-1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(stepUp.clear).toHaveBeenCalledWith('s-1');
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auth.refresh.reused',
        entityId: 's-1',
        after: expect.objectContaining({ reason: 'rotated_token_reused' }),
      }),
    );
    // The raw token must never reach the audit log — only a hash prefix.
    const after = (audit.log as jest.Mock).mock.calls[0][0].after as { tokenHashPrefix: string };
    expect(after.tokenHashPrefix).toBe(PRESENTED_HASH.slice(0, 12));
  });

  it('serves a benign concurrent refresh within the leeway window: access token only, no revoke', async () => {
    const { svc, tokens, stepUp, audit } = makeRotateService({
      active: null,
      prior: sessionRow({ rotatedAt: new Date(Date.now() - 2_000) }),
    });

    const out = await svc.rotateRefresh('rt', '1.2.3.4', 'jest', { audit: false });

    expect(out).not.toBeNull();
    expect(out!.refreshToken).toBeUndefined();
    expect(out!.accessToken).toBe('new-access-jwt');
    expect(tokens.mintRefreshToken).not.toHaveBeenCalled();
    expect(stepUp.clear).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('enforces the active-user gate on the leeway path (deactivated user gets nothing)', async () => {
    const { svc, tokens } = makeRotateService({
      active: null,
      prior: sessionRow({
        rotatedAt: new Date(Date.now() - 2_000),
        user: { role: 'OPERATOR', isActive: false },
      }),
    });

    const out = await svc.rotateRefresh('rt', '1.2.3.4', 'jest', { audit: false });

    expect(out).toBeNull();
    expect(tokens.issueAccessToken).not.toHaveBeenCalled();
  });

  it('returns null for an expired session', async () => {
    const { svc } = makeRotateService({
      active: sessionRow({ expiresAt: new Date(Date.now() - 1_000) }),
    });
    expect(await svc.rotateRefresh('rt', '1.2.3.4', 'jest', { audit: true })).toBeNull();
  });

  it('returns null for a revoked session', async () => {
    const { svc } = makeRotateService({ active: sessionRow({ revokedAt: new Date() }) });
    expect(await svc.rotateRefresh('rt', '1.2.3.4', 'jest', { audit: true })).toBeNull();
  });

  it('returns null for an unknown token without revoking or auditing', async () => {
    const { svc, prisma, audit } = makeRotateService({ active: null, prior: null });

    expect(await svc.rotateRefresh('rt', '1.2.3.4', 'jest', { audit: true })).toBeNull();
    expect(prisma.session.updateMany).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('is idempotent on reuse: a losing revoke (count 0) does not re-audit', async () => {
    const { svc, stepUp, audit } = makeRotateService({
      active: null,
      prior: sessionRow({ rotatedAt: new Date(Date.now() - 60_000) }),
      revokeCount: 0,
    });

    expect(await svc.rotateRefresh('rt', '1.2.3.4', 'jest', { audit: false })).toBeNull();
    expect(stepUp.clear).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('falls through to the leeway path when it loses the rotation race (no duplicate auth.refresh)', async () => {
    const { svc, audit } = makeRotateService({
      active: sessionRow(),
      rotateCount: 0, // lost the compare-and-swap
      prior: sessionRow({ rotatedAt: new Date(Date.now() - 1_000) }),
    });

    const out = await svc.rotateRefresh('rt', '1.2.3.4', 'jest', { audit: true });

    expect(out).not.toBeNull();
    expect(out!.refreshToken).toBeUndefined(); // grace path: access only
    expect(audit.log).not.toHaveBeenCalled(); // the race winner already logged it
  });

  describe('failure ordering', () => {
    let warn: jest.SpyInstance;
    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined as never);
    });
    afterEach(() => warn.mockRestore());

    it('issues the access token before the rotation compare-and-swap', async () => {
      // Retiring the old token before the only fallible step (JWT issuance)
      // could strand the browser on a cookie the DB no longer recognises.
      const { svc, tokens, prisma } = makeRotateService({ active: sessionRow() });

      await svc.rotateRefresh('rt', '1.2.3.4', 'jest', { audit: true });

      const issueOrder = (tokens.issueAccessToken as jest.Mock).mock.invocationCallOrder[0]!;
      const casOrder = (prisma.session.updateMany as jest.Mock).mock.invocationCallOrder[0]!;
      expect(issueOrder).toBeLessThan(casOrder);
    });

    it('returns the rotated token even when the routine refresh audit fails', async () => {
      const { svc, audit } = makeRotateService({ active: sessionRow() });
      audit.log.mockRejectedValue(new Error('audit db down'));

      const out = await svc.rotateRefresh('rt', '1.2.3.4', 'jest', { audit: true });

      expect(out).not.toBeNull();
      expect(out!.refreshToken).toBe('new-refresh-token');
      expect(out!.accessToken).toBe('new-access-jwt');
    });

    it('records the reuse audit before clearing step-up, and survives a step-up clear failure', async () => {
      const { svc, stepUp, audit } = makeRotateService({
        active: null,
        prior: sessionRow({ rotatedAt: new Date(Date.now() - 60_000) }),
        revokeCount: 1,
      });
      stepUp.clear.mockRejectedValue(new Error('redis down'));

      const out = await svc.rotateRefresh('rt', '9.9.9.9', 'jest', { audit: false });

      expect(out).toBeNull(); // step-up failure must not bubble up
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'auth.refresh.reused' }),
      );
      const auditOrder = (audit.log as jest.Mock).mock.invocationCallOrder[0]!;
      const clearOrder = (stepUp.clear as jest.Mock).mock.invocationCallOrder[0]!;
      expect(auditOrder).toBeLessThan(clearOrder); // audit persisted first
    });
  });
});

const DUMMY_HASH = '$argon2id$dummy';

function makeLoginService(
  userRow: Record<string, unknown> | null,
  envValues: Record<string, unknown> = {},
) {
  const prisma = {
    user: {
      findUnique: jest.fn().mockResolvedValue(userRow),
      update: jest.fn().mockResolvedValue({}),
    },
    session: {
      create: jest.fn().mockResolvedValue({ id: 's-new' }),
    },
  };
  const passwords = {
    verify: jest.fn().mockResolvedValue(false),
    hash: jest.fn(),
    dummyHash: jest.fn().mockResolvedValue(DUMMY_HASH),
  };
  const tokens = {
    issueAccessToken: jest.fn().mockResolvedValue('access'),
    mintRefreshToken: jest.fn().mockReturnValue({ token: 'refresh', hash: 'refresh-hash' }),
  };
  const lockout = {
    isLocked: jest.fn().mockResolvedValue(false),
    recordFailure: jest.fn().mockResolvedValue(undefined),
    clear: jest.fn().mockResolvedValue(undefined),
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const svc = new AuthService(
    prisma as never,
    passwords as never,
    tokens as never,
    {} as never,
    {} as never,
    lockout as never,
    {} as never,
    { values: { SESSION_MAX_AGE_DAYS: 30, ...envValues } } as never,
    audit as never,
    {} as never,
    fakeSsoConfig(envValues),
  );
  return { svc, prisma, passwords, lockout, audit, tokens };
}

// WS-025: every login attempt must spend one Argon2 verification so latency
// cannot distinguish valid active accounts from anything else.
describe('AuthService.login timing equalization', () => {
  it('runs verify against the dummy hash when no user exists', async () => {
    const { svc, passwords } = makeLoginService(null);

    await expect(
      svc.login('nobody@example.com', 'guess', '127.0.0.1', 'jest'),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    expect(passwords.dummyHash).toHaveBeenCalledTimes(1);
    expect(passwords.verify).toHaveBeenCalledTimes(1);
    expect(passwords.verify).toHaveBeenCalledWith(DUMMY_HASH, 'guess');
  });

  it('runs verify against the real hash for an inactive user', async () => {
    const { svc, passwords } = makeLoginService({
      id: 'u-1',
      isActive: false,
      passwordHash: 'real-hash',
    });

    await expect(
      svc.login('u@example.com', 'guess', '127.0.0.1', 'jest'),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    expect(passwords.verify).toHaveBeenCalledWith('real-hash', 'guess');
  });

  it('runs verify against the dummy hash for a pending-invite user (null passwordHash)', async () => {
    const { svc, passwords } = makeLoginService({
      id: 'u-1',
      isActive: true,
      passwordHash: null,
    });

    await expect(
      svc.login('u@example.com', 'guess', '127.0.0.1', 'jest'),
    ).rejects.toBeInstanceOf(UnauthorizedException);

    expect(passwords.verify).toHaveBeenCalledWith(DUMMY_HASH, 'guess');
  });

  it('rejects a pending-invite user even if verify returns true', async () => {
    const { svc, passwords } = makeLoginService({
      id: 'u-1',
      isActive: true,
      passwordHash: null,
    });
    passwords.verify.mockResolvedValue(true);

    await expect(
      svc.login('u@example.com', 'guess', '127.0.0.1', 'jest'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('still logs in a valid active user', async () => {
    const { svc, passwords, lockout } = makeLoginService({
      id: 'u-1',
      email: 'u@example.com',
      name: 'U',
      role: 'OPERATOR',
      isActive: true,
      passwordHash: 'real-hash',
      mfaEnforcementCompletedAt: new Date(),
      mfaEnabled: false,
      uiTheme: 'SYSTEM',
      uiAccent: 'BLUE',
    });
    passwords.verify.mockResolvedValue(true);

    const out = await svc.login('u@example.com', 'correct', '127.0.0.1', 'jest');

    expect(passwords.verify).toHaveBeenCalledWith('real-hash', 'correct');
    expect(passwords.dummyHash).not.toHaveBeenCalled();
    expect(out.user.id).toBe('u-1');
    expect(lockout.clear).toHaveBeenCalled();
  });
});

const LOGIN_ROW = {
  id: 'u-1',
  email: 'u@example.com',
  name: 'U',
  role: 'OPERATOR',
  isActive: true,
  passwordHash: 'real-hash',
  mfaEnforcementCompletedAt: new Date(),
  mfaEnabled: false,
  uiTheme: 'SYSTEM',
  uiAccent: 'BLUE',
  showItemCounts: true,
};

// SSO_LOCAL_LOGIN=false: password login is refused for everyone except
// SUPER_ADMIN, indistinguishably from a wrong password.
describe('AuthService.login with SSO_LOCAL_LOGIN=false', () => {
  it('refuses an OPERATOR with the correct password: same 401, Argon2 still spent', async () => {
    const { svc, passwords, prisma, lockout, audit } = makeLoginService(LOGIN_ROW, {
      SSO_LOCAL_LOGIN: false,
    });
    passwords.verify.mockResolvedValue(true);

    const err = await svc
      .login('u@example.com', 'correct', '127.0.0.1', 'jest')
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnauthorizedException);
    expect((err as UnauthorizedException).message).toBe('Invalid credentials');
    expect(passwords.verify).toHaveBeenCalledWith('real-hash', 'correct');
    expect(prisma.session.create).not.toHaveBeenCalled();
    expect(lockout.recordFailure).toHaveBeenCalled();
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'auth.login.failure',
        after: expect.objectContaining({ reason: 'local_login_disabled' }),
      }),
    );
  });

  it('gives a wrong password the identical response', async () => {
    const { svc, passwords } = makeLoginService(LOGIN_ROW, { SSO_LOCAL_LOGIN: false });
    passwords.verify.mockResolvedValue(false);
    const wrong = await svc.login('u@example.com', 'wrong', '127.0.0.1', 'jest').catch((e: unknown) => e);
    passwords.verify.mockResolvedValue(true);
    const refused = await svc.login('u@example.com', 'right', '127.0.0.1', 'jest').catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(UnauthorizedException);
    expect((refused as UnauthorizedException).getResponse()).toEqual(
      (wrong as UnauthorizedException).getResponse(),
    );
  });

  it('still lets a SUPER_ADMIN sign in with a password (break-glass)', async () => {
    const { svc, passwords, prisma } = makeLoginService(
      { ...LOGIN_ROW, role: 'SUPER_ADMIN' },
      { SSO_LOCAL_LOGIN: false },
    );
    passwords.verify.mockResolvedValue(true);
    const out = await svc.login('u@example.com', 'correct', '127.0.0.1', 'jest');
    expect(out.user.role).toBe('SUPER_ADMIN');
    expect(prisma.session.create).toHaveBeenCalledTimes(1);
  });

  it('does not change anything when SSO_LOCAL_LOGIN is true (the default)', async () => {
    const { svc, passwords } = makeLoginService(LOGIN_ROW, { SSO_LOCAL_LOGIN: true });
    passwords.verify.mockResolvedValue(true);
    await expect(svc.login('u@example.com', 'correct', '127.0.0.1', 'jest')).resolves.toBeDefined();
  });

  it('records a password session as authMethod password, idpMfa false', async () => {
    const { svc, passwords, prisma } = makeLoginService(LOGIN_ROW);
    passwords.verify.mockResolvedValue(true);
    await svc.login('u@example.com', 'correct', '127.0.0.1', 'jest');
    expect(prisma.session.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ authMethod: 'password', idpMfa: false }),
    });
  });
});

describe('AuthService.issueSession (shared by password and SSO sign-in)', () => {
  const META = { ip: '127.0.0.1', userAgent: 'jest' };

  it('an SSO session with idpMfa is MFA-complete even for a user who never enrolled', async () => {
    const { svc, prisma } = makeLoginService(null);
    const out = await svc.issueSession(
      { ...LOGIN_ROW, mfaEnforcementCompletedAt: null, mfaEnabled: false } as never,
      { ...META, authMethod: 'sso', idpMfa: true },
    );
    expect(out.mfaSetupRequired).toBe(false);
    expect(out.mfaChallengeRequired).toBe(false);
    expect(out.result.mfaSetupRequired).toBe(false);
    expect(prisma.session.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        authMethod: 'sso',
        idpMfa: true,
        mfaPending: false,
      }),
    });
  });

  it('an SSO session with idpMfa skips the TOTP challenge for an enrolled user', async () => {
    const { svc, prisma } = makeLoginService(null);
    const out = await svc.issueSession(
      { ...LOGIN_ROW, mfaEnabled: true } as never,
      { ...META, authMethod: 'sso', idpMfa: true },
    );
    expect(out.mfaChallengeRequired).toBe(false);
    expect(prisma.session.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ mfaPending: false }),
    });
  });

  it('an SSO session without idpMfa keeps the normal TOTP rules (enrolled: challenge)', async () => {
    const { svc, prisma } = makeLoginService(null);
    const out = await svc.issueSession(
      { ...LOGIN_ROW, mfaEnabled: true } as never,
      { ...META, authMethod: 'sso', idpMfa: false },
    );
    expect(out.mfaChallengeRequired).toBe(true);
    expect(prisma.session.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ authMethod: 'sso', idpMfa: false, mfaPending: true }),
    });
  });

  it('an SSO session without idpMfa keeps the normal TOTP rules (not enrolled: setup)', async () => {
    const { svc } = makeLoginService(null);
    const out = await svc.issueSession(
      { ...LOGIN_ROW, mfaEnforcementCompletedAt: null } as never,
      { ...META, authMethod: 'sso', idpMfa: false },
    );
    expect(out.mfaSetupRequired).toBe(true);
  });

  it('mints tokens, stamps lastLoginAt, and returns the same result shape as login', async () => {
    const { svc, prisma, tokens } = makeLoginService(null);
    const out = await svc.issueSession(LOGIN_ROW as never, {
      ...META,
      authMethod: 'sso',
      idpMfa: false,
    });
    expect(tokens.issueAccessToken).toHaveBeenCalledWith({
      sub: 'u-1',
      sid: 's-new',
      role: 'OPERATOR',
    });
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 'u-1' },
      data: { lastLoginAt: expect.any(Date) },
    });
    expect(out.sessionId).toBe('s-new');
    expect(out.result).toMatchObject({
      accessToken: 'access',
      refreshToken: 'refresh',
      user: { id: 'u-1', email: 'u@example.com', name: 'U', role: 'OPERATOR' },
      preferences: { uiTheme: 'system', uiAccent: 'blue', showItemCounts: true },
    });
  });
});

// WS-030: consuming an invite/setup token must be atomic — the single-use
// invariant is enforced in the WHERE clause of the write, not by the earlier
// read, so concurrent redemptions (and tokens that expire in flight) cannot
// both mint a session.
function makeInviteService(
  opts: {
    lookup?: { row: { id: string; userId: string; createdBy?: string | null }; valid: boolean } | null;
    user?: Record<string, unknown> | null;
    consumeCount?: number;
    issuer?: Record<string, unknown> | null;
  } = {},
) {
  const lookup =
    opts.lookup === undefined
      ? { row: { id: 'st-1', userId: 'u-1', createdBy: 'admin-1' }, valid: true }
      : opts.lookup;
  const issuerRow =
    opts.issuer === undefined
      ? { isActive: true, role: 'SUPER_ADMIN', globalAccess: null, platformCapabilities: [] }
      : opts.issuer;
  const userRow =
    opts.user === undefined
      ? {
          id: 'u-1',
          email: 'u@example.com',
          name: 'U',
          role: 'OPERATOR',
          isActive: true,
          uiTheme: 'SYSTEM',
          uiAccent: 'BLUE',
        }
      : opts.user;
  const prisma: {
    user: { findUnique: jest.Mock; update: jest.Mock };
    userSetupToken: { updateMany: jest.Mock };
    userMfaBackupCode: { deleteMany: jest.Mock };
    apiKey: { updateMany: jest.Mock };
    mcpConnection: { findMany: jest.Mock; updateMany: jest.Mock };
    oAuthArtifact: { deleteMany: jest.Mock };
    session: { create: jest.Mock; updateMany: jest.Mock };
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  } = {
    user: {
      // The link's issuer is read by id; every other read is the user.
      findUnique: jest.fn(async (args: { where: { id: string } }) =>
        args.where.id === 'admin-1' ? issuerRow : userRow,
      ),
      update: jest.fn().mockResolvedValue({ id: 'u-1' }),
    },
    userSetupToken: {
      updateMany: jest.fn().mockResolvedValue({ count: opts.consumeCount ?? 1 }),
    },
    userMfaBackupCode: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
    apiKey: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    mcpConnection: {
      // One live remote AI connection, so revocation has something to revoke.
      findMany: jest.fn().mockResolvedValue([{ grantId: 'grant-1' }]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    oAuthArtifact: { deleteMany: jest.fn().mockResolvedValue({ count: 3 }) },
    session: {
      create: jest.fn().mockResolvedValue({ id: 's-new' }),
      updateMany: jest.fn().mockResolvedValue({ count: 2 }),
    },
    // The user-row lock taken before the token is consumed: one row means
    // the user exists.
    $queryRaw: jest.fn().mockResolvedValue([{ id: 'locked' }]),
    // Pass the same mock object as the transaction client so the guarded
    // tx.userSetupToken.updateMany above is the one asserted below.
    $transaction: jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
  };
  const passwords = { hash: jest.fn().mockResolvedValue('new-hash'), verify: jest.fn() };
  const tokens = {
    mintRefreshToken: jest.fn().mockReturnValue({ token: 'refresh', hash: 'refresh-hash' }),
    issueAccessToken: jest.fn().mockResolvedValue('access-jwt'),
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const setupTokens = { lookup: jest.fn().mockResolvedValue(lookup) };
  const svc = new AuthService(
    prisma as never,
    passwords as never,
    tokens as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { values: { SESSION_MAX_AGE_DAYS: 30 } } as never,
    audit as never,
    setupTokens as never,
    fakeSsoConfig(),
  );
  return { svc, prisma, passwords, tokens, audit, setupTokens };
}

describe('AuthService.acceptInvite', () => {
  it('consumes the token with a guarded write asserting unconsumed + unexpired, then mints a session', async () => {
    const { svc, prisma, audit } = makeInviteService();

    const out = await svc.acceptInvite('tok', 'new-password', '1.2.3.4', 'jest');

    expect(out.accessToken).toBe('access-jwt');
    expect(out.refreshToken).toBe('refresh');

    // Both validity conditions are re-asserted at the mutation boundary.
    expect(prisma.userSetupToken.updateMany).toHaveBeenCalledTimes(1);
    const call = (prisma.userSetupToken.updateMany as jest.Mock).mock.calls[0][0];
    expect(call.where).toEqual({
      id: 'st-1',
      consumedAt: null,
      expiresAt: { gt: expect.any(Date) },
    });
    // The same instant stamps consumedAt and bounds the expiry check, so a
    // record can never show consumption past its own expiry.
    expect(call.data.consumedAt).toBe(call.where.expiresAt.gt);

    expect(prisma.session.create).toHaveBeenCalledTimes(1);
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'user.invite.accepted' }),
    );
  });

  it('revokes every existing session of the user inside the locked transaction, before the new session is minted', async () => {
    const { svc, prisma, audit } = makeInviteService();

    await svc.acceptInvite('tok', 'new-password', '1.2.3.4', 'jest');

    expect(prisma.session.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.session.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u-1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    const revokeAt = prisma.session.updateMany.mock.invocationCallOrder[0]!;
    // Inside the transaction, after the user-row lock...
    expect(revokeAt).toBeGreaterThan(prisma.$queryRaw.mock.invocationCallOrder[0]!);
    // ...and strictly before the session this call mints, which must survive.
    expect(revokeAt).toBeLessThan(prisma.session.create.mock.invocationCallOrder[0]!);
    expect(prisma.session.create).toHaveBeenCalledTimes(1);
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'user.invite.accepted',
        after: expect.objectContaining({ sessionId: 's-new', sessionsRevoked: 2 }),
      }),
    );
  });

  it.each([
    ['an issuer who may no longer act on the account', { isActive: true, role: 'OPERATOR', globalAccess: 'READONLY', platformCapabilities: ['USER_MANAGE'] }, 'SUPER_ADMIN'],
    ['an issuer without USER_MANAGE now', { isActive: true, role: 'OPERATOR', globalAccess: 'FULL', platformCapabilities: [] }, 'CLIENT_USER'],
    ['a deactivated issuer', { isActive: false, role: 'SUPER_ADMIN', globalAccess: null, platformCapabilities: [] }, 'OPERATOR'],
    ['a deleted issuer', null, 'OPERATOR'],
  ])('refuses a link from %s before consuming it', async (_n, issuer, targetRole) => {
    const { svc, prisma } = makeInviteService({
      issuer,
      user: { id: 'u-1', email: 'u@example.com', name: 'U', role: targetRole, isActive: true, globalAccess: null, platformCapabilities: [] },
    });
    await expect(svc.acceptInvite('tok', 'new-password', '1.2.3.4', 'jest')).rejects.toThrow(
      'Setup link is invalid or expired',
    );
    expect(prisma.userSetupToken.updateMany).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('locks the issuer and the user rows in id order', async () => {
    const lockedIds = (prisma: { $queryRaw: jest.Mock }) =>
      prisma.$queryRaw.mock.calls.map((c) => (c[0] as { values: unknown[] }).values[0]);
    // Issuer id sorts before the user's ('admin-1' < 'u-1'): issuer first.
    const before = makeInviteService();
    await before.svc.acceptInvite('tok', 'new-password', '1.2.3.4', 'jest');
    expect(lockedIds(before.prisma).slice(0, 2)).toEqual(['admin-1', 'u-1']);
    // Issuer id sorts after: the user's row first.
    const after = makeInviteService({
      lookup: { row: { id: 'st-1', userId: 'u-1', createdBy: 'zz-admin' }, valid: true },
    });
    after.prisma.user.findUnique.mockImplementation(async (args: { where: { id: string } }) =>
      args.where.id === 'zz-admin'
        ? { isActive: true, role: 'SUPER_ADMIN', globalAccess: null, platformCapabilities: [] }
        : { id: 'u-1', email: 'u@example.com', name: 'U', role: 'OPERATOR', isActive: true, globalAccess: 'FULL', platformCapabilities: [], uiTheme: 'SYSTEM', uiAccent: 'BLUE' },
    );
    await after.svc.acceptInvite('tok', 'new-password', '1.2.3.4', 'jest');
    expect(lockedIds(after.prisma)[0]).toBe('u-1');
    expect(lockedIds(after.prisma)).toContain('zz-admin');
  });

  it('accepts a link from a user manager who may still manage the account', async () => {
    const { svc, prisma } = makeInviteService({
      issuer: { isActive: true, role: 'OPERATOR', globalAccess: 'FULL', platformCapabilities: ['USER_MANAGE'] },
      user: { id: 'u-1', email: 'u@example.com', name: 'U', role: 'CLIENT_USER', isActive: true, globalAccess: null, platformCapabilities: [], uiTheme: 'SYSTEM', uiAccent: 'BLUE' },
    });
    await svc.acceptInvite('tok', 'new-password', '1.2.3.4', 'jest');
    expect(prisma.userSetupToken.updateMany).toHaveBeenCalledTimes(1);
  });

  it('does not revoke sessions when the token consume loses the race', async () => {
    const { svc, prisma } = makeInviteService({ consumeCount: 0 });
    await svc.acceptInvite('tok', 'new-password', '1.2.3.4', 'jest').catch(() => undefined);
    expect(prisma.session.updateMany).not.toHaveBeenCalled();
  });

  it('revokes the user\'s AI connections with their keys, in the same transaction', async () => {
    const { svc, prisma } = makeInviteService();

    await svc.acceptInvite('tok', 'new-password', '1.2.3.4', 'jest');

    expect(prisma.mcpConnection.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u-1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(prisma.oAuthArtifact.deleteMany).toHaveBeenCalledWith({
      where: { grantId: { in: ['grant-1'] } },
    });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('rejects when the guarded consume matches no row (race loser or expired in flight): no password, no session, no audit', async () => {
    const { svc, prisma, audit } = makeInviteService({ consumeCount: 0 });

    const err = await svc
      .acceptInvite('tok', 'new-password', '1.2.3.4', 'jest')
      .catch((e: unknown) => e);

    // Indistinguishable from a plain invalid token.
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).message).toBe('Setup link is invalid or expired');

    // The transaction rolls back and nothing downstream runs.
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(prisma.session.create).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('locks the user row before it consumes the token', async () => {
    const { svc, prisma } = makeInviteService();

    await svc.acceptInvite('tok', 'new-password', '1.2.3.4', 'jest');

    // The issuer's share lock may come first (id order); find the user lock.
    const at = prisma.$queryRaw.mock.calls.findIndex((c) =>
      (c[0] as { strings: string[] }).strings.join('?').includes('FOR NO KEY UPDATE'),
    );
    const sql = prisma.$queryRaw.mock.calls[at]![0] as { strings: string[]; values: unknown[] };
    expect(sql.strings.join('?')).toMatch(/FROM users WHERE id = \?::uuid FOR NO KEY UPDATE/);
    expect(sql.values).toEqual(['u-1']);
    // Same order as re-issue and promotion (user row, then token row), so
    // the three cannot deadlock.
    expect(prisma.$queryRaw.mock.invocationCallOrder[at]!).toBeLessThan(
      (prisma.userSetupToken.updateMany as jest.Mock).mock.invocationCallOrder[0]!,
    );
    expect(prisma.$queryRaw.mock.invocationCallOrder[0]!).toBeGreaterThan(
      prisma.$transaction.mock.invocationCallOrder[0]!,
    );
  });

  it('rejects with the generic error when the locked row is gone, consuming nothing', async () => {
    const { svc, prisma, audit } = makeInviteService();
    prisma.$queryRaw.mockResolvedValue([]);

    const err = await svc
      .acceptInvite('tok', 'new-password', '1.2.3.4', 'jest')
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).message).toBe('Setup link is invalid or expired');
    expect(prisma.userSetupToken.updateMany).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(prisma.session.create).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('rejects with the generic error when the locked row was deactivated meanwhile', async () => {
    const { svc, prisma, audit } = makeInviteService();
    const active = {
      id: 'u-1',
      email: 'u@example.com',
      name: 'U',
      role: 'OPERATOR',
      isActive: true,
    };
    // First read (before the transaction) sees an active user; the read on
    // the locked row sees that a concurrent edit deactivated them.
    prisma.user.findUnique
      .mockResolvedValueOnce(active)
      .mockResolvedValueOnce({ ...active, isActive: false });

    const err = await svc
      .acceptInvite('tok', 'new-password', '1.2.3.4', 'jest')
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).message).toBe('Setup link is invalid or expired');
    expect(prisma.userSetupToken.updateMany).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(prisma.session.create).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('rejects an invalid/expired lookup up front, without opening a transaction', async () => {
    const { svc, prisma } = makeInviteService({
      lookup: { row: { id: 'st-1', userId: 'u-1' }, valid: false },
    });

    await expect(
      svc.acceptInvite('tok', 'new-password', '1.2.3.4', 'jest'),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.userSetupToken.updateMany).not.toHaveBeenCalled();
  });
});
