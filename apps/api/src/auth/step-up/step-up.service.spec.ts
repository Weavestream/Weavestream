import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  UnauthorizedException,
} from '@nestjs/common';
import { StepUpService } from './step-up.service.js';
import type { AuthedUser } from '../../common/current-user.decorator.js';
import { FULL_PASSWORD_ACCESS } from '../../passwords/password-access-policy.js';

const USER: AuthedUser = {
  id: 'u-1',
  email: 'u@example.com',
  role: 'OPERATOR',
  globalAccess: 'FULL',
  platformCapabilities: [],
  sessionId: 's-1',
  mfaEnforcementCompletedAt: new Date(),
  mfaPending: false,
  passwordAccess: FULL_PASSWORD_ACCESS,
};

const META = { ip: '127.0.0.1', userAgent: 'jest' };

type UserRow = {
  passwordHash: string | null;
  mfaEnabled: boolean;
  mfaSecretEncrypted: string | null;
};

function makeService(opts: {
  userRow?: UserRow | null;
  failHits?: string | null;
  verifiedValue?: string | null;
  ttl?: number;
  mfaVerify?: 'ok' | 'invalid' | 'replayed';
  backupConsume?: boolean;
  passwordVerify?: boolean;
}) {
  const multi = {
    incr: jest.fn().mockReturnThis(),
    expire: jest.fn().mockReturnThis(),
    // ioredis exec shape: [error, reply] per queued command. INCR → 1,
    // EXPIRE → 1. recordFailure validates both and fails closed on
    // anything else, so an empty array here would break the failure path.
    exec: jest.fn().mockResolvedValue([
      [null, 1],
      [null, 1],
    ]),
  };
  const redis = {
    client: {
      get: jest.fn(async (key: string) =>
        key.startsWith('stepup:fail:')
          ? (opts.failHits ?? null)
          : (opts.verifiedValue ?? null),
      ),
      set: jest.fn().mockResolvedValue('OK'),
      del: jest.fn().mockResolvedValue(1),
      ttl: jest.fn().mockResolvedValue(opts.ttl ?? -2),
      multi: jest.fn(() => multi),
    },
  };
  const env = {
    values: {
      STEP_UP_TTL_SEC: 900,
      LOCKOUT_MAX_FAILURES: 5,
      LOCKOUT_WINDOW_MIN: 15,
    },
  };
  const prisma = {
    user: {
      findUnique: jest.fn().mockResolvedValue(
        opts.userRow === undefined
          ? { passwordHash: 'hash', mfaEnabled: true, mfaSecretEncrypted: 'enc' }
          : opts.userRow,
      ),
    },
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const passwords = {
    verify: jest.fn().mockResolvedValue(opts.passwordVerify ?? false),
  };
  const mfa = {
    verify: jest.fn().mockResolvedValue(opts.mfaVerify ?? 'invalid'),
    decryptSecret: jest.fn().mockReturnValue('secret'),
  };
  const backupCodes = {
    consume: jest.fn().mockResolvedValue(opts.backupConsume ?? false),
  };

  const svc = new StepUpService(
    redis as never,
    env as never,
    prisma as never,
    audit as never,
    passwords as never,
    mfa as never,
    backupCodes as never,
  );
  return { svc, redis, prisma, audit, passwords, mfa, backupCodes, multi };
}

function actions(audit: { log: jest.Mock }): string[] {
  return audit.log.mock.calls.map((c) => c[0].action);
}

describe('StepUpService.requiredFactor', () => {
  it('is mfa when MFA is enabled with a stored secret', async () => {
    const { svc } = makeService({
      userRow: { passwordHash: 'h', mfaEnabled: true, mfaSecretEncrypted: 'enc' },
    });
    await expect(svc.requiredFactor('u-1')).resolves.toBe('mfa');
  });

  it('is password when MFA is disabled', async () => {
    const { svc } = makeService({
      userRow: { passwordHash: 'h', mfaEnabled: false, mfaSecretEncrypted: null },
    });
    await expect(svc.requiredFactor('u-1')).resolves.toBe('password');
  });

  it('falls back to password when MFA is enabled but the secret is missing', async () => {
    const { svc } = makeService({
      userRow: { passwordHash: 'h', mfaEnabled: true, mfaSecretEncrypted: null },
    });
    await expect(svc.requiredFactor('u-1')).resolves.toBe('password');
  });
});

describe('StepUpService single sign-on factor', () => {
  const NO_TOTP = { passwordHash: null, mfaEnabled: false, mfaSecretEncrypted: null };

  it('is sso for an SSO session without TOTP', async () => {
    const { svc } = makeService({ userRow: NO_TOTP });
    await expect(svc.requiredFactor('u-1', 'sso')).resolves.toBe('sso');
  });

  it('is sso even when the account also has a password', async () => {
    const { svc } = makeService({
      userRow: { passwordHash: 'h', mfaEnabled: false, mfaSecretEncrypted: null },
    });
    await expect(svc.requiredFactor('u-1', 'sso')).resolves.toBe('sso');
  });

  it('stays mfa for an SSO session whose user has TOTP enabled', async () => {
    const { svc } = makeService({
      userRow: { passwordHash: 'h', mfaEnabled: true, mfaSecretEncrypted: 'enc' },
    });
    await expect(svc.requiredFactor('u-1', 'sso')).resolves.toBe('mfa');
  });

  it('stays password for a password session, and when the method is unknown', async () => {
    const { svc } = makeService({ userRow: NO_TOTP });
    await expect(svc.requiredFactor('u-1', 'password')).resolves.toBe('password');
    await expect(svc.requiredFactor('u-1')).resolves.toBe('password');
  });

  it('tells the guard to challenge with sso when the window is closed', async () => {
    const { svc } = makeService({ userRow: NO_TOTP, verifiedValue: null });
    await expect(
      svc.assertVerified({ id: 'u-1', sessionId: 's-1', mfaPending: false, authMethod: 'sso' }),
    ).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'step_up_required', factor: 'sso' }),
    });
  });

  it('lets the sso window, once opened by the callback, through', async () => {
    const { svc } = makeService({ userRow: NO_TOTP, verifiedValue: 'sso' });
    await expect(
      svc.assertVerified({ id: 'u-1', sessionId: 's-1', mfaPending: false, authMethod: 'sso' }),
    ).resolves.toBeUndefined();
  });

  it('reports the sso factor in status()', async () => {
    const { svc } = makeService({ userRow: NO_TOTP, verifiedValue: null });
    await expect(svc.status({ ...USER, authMethod: 'sso' })).resolves.toMatchObject({
      verified: false,
      factor: 'sso',
    });
  });

  it('cannot be satisfied by typing a credential: verify refuses and checks nothing', async () => {
    const { svc, passwords, mfa, redis } = makeService({ userRow: NO_TOTP, passwordVerify: true });
    await expect(
      svc.verify({ ...USER, authMethod: 'sso' }, 'anything', META),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(passwords.verify).not.toHaveBeenCalled();
    expect(mfa.verify).not.toHaveBeenCalled();
    expect(redis.client.set).not.toHaveBeenCalled();
  });
});

describe('StepUpService.verify TOTP single use', () => {
  it('passes the user id to the single-use verify', async () => {
    const { svc, mfa } = makeService({ mfaVerify: 'ok' });
    await svc.verify(USER, '123456', META);
    expect(mfa.verify).toHaveBeenCalledWith(USER.id, '123456', 'secret');
  });

  it('a TOTP that verify reports as invalid fails and counts a failure', async () => {
    const { svc, audit } = makeService({ mfaVerify: 'invalid' });
    await expect(svc.verify(USER, '123456', META)).rejects.toBeDefined();
    expect(actions(audit)).toContain('security.stepup.failed');
  });

  describe('a replayed code', () => {
    async function replay() {
      // Backup consume would SUCCEED if reached: proves it is not.
      const built = makeService({ mfaVerify: 'replayed', backupConsume: true });
      const err = await built.svc.verify(USER, '123456', META).catch((e: unknown) => e);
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
      const { multi, redis } = await replay();
      expect(multi.incr).not.toHaveBeenCalled();
      expect(redis.client.del).not.toHaveBeenCalled();
    });

    it('never falls back to a backup code and never opens the step-up window', async () => {
      const { backupCodes, redis, audit } = await replay();
      expect(backupCodes.consume).not.toHaveBeenCalled();
      expect(redis.client.set).not.toHaveBeenCalled();
      expect(actions(audit)).not.toContain('security.stepup.verified');
    });

    it('audits as replayed, not as the failure the alert counts', async () => {
      const { audit } = await replay();
      expect(actions(audit)).toEqual(['security.stepup.replayed']);
      expect(JSON.stringify(audit.log.mock.calls)).not.toContain('123456');
    });
  });
});

describe('StepUpService.verify', () => {
  it('rejects an MFA-pending session before touching credentials', async () => {
    const { svc, prisma } = makeService({});
    await expect(
      svc.verify({ ...USER, mfaPending: true }, '123456', META),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it('returns 429 when the step-up failure counter is exhausted', async () => {
    const { svc } = makeService({ failHits: '5' });
    await expect(svc.verify(USER, '123456', META)).rejects.toBeInstanceOf(
      HttpException,
    );
  });

  it('accepts a valid TOTP, opens the window, and audits method=totp', async () => {
    const { svc, redis, audit } = makeService({
      userRow: { passwordHash: 'h', mfaEnabled: true, mfaSecretEncrypted: 'enc' },
      mfaVerify: 'ok',
    });
    await expect(svc.verify(USER, '123456', META)).resolves.toEqual({ ok: true });
    expect(redis.client.set).toHaveBeenCalledWith('stepup:s-1', 'mfa', 'EX', 900);
    expect(redis.client.del).toHaveBeenCalledWith('stepup:fail:u-1');
    const verified = audit.log.mock.calls.find(
      (c) => c[0].action === 'security.stepup.verified',
    )?.[0];
    expect(verified.after).toMatchObject({ factor: 'mfa', method: 'totp' });
  });

  it('accepts a backup code when TOTP fails and audits method=backup_code', async () => {
    const { svc, audit } = makeService({
      userRow: { passwordHash: 'h', mfaEnabled: true, mfaSecretEncrypted: 'enc' },
      mfaVerify: 'invalid',
      backupConsume: true,
    });
    await expect(svc.verify(USER, 'ABCDE-FGHJ2', META)).resolves.toEqual({
      ok: true,
    });
    const verified = audit.log.mock.calls.find(
      (c) => c[0].action === 'security.stepup.verified',
    )?.[0];
    expect(verified.after).toMatchObject({ factor: 'mfa', method: 'backup_code' });
  });

  it('rejects a bad MFA code, records a failure, and audits the failure', async () => {
    const { svc, redis, audit, multi } = makeService({
      userRow: { passwordHash: 'h', mfaEnabled: true, mfaSecretEncrypted: 'enc' },
      mfaVerify: 'invalid',
      backupConsume: false,
    });
    await expect(svc.verify(USER, '000000', META)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(multi.incr).toHaveBeenCalledWith('stepup:fail:u-1');
    expect(redis.client.set).not.toHaveBeenCalled();
    expect(actions(audit)).toContain('security.stepup.failed');
  });

  it('fails closed and deletes the counter key when its EXPIRE reply errored', async () => {
    const { svc, redis, multi } = makeService({
      userRow: { passwordHash: 'h', mfaEnabled: true, mfaSecretEncrypted: 'enc' },
      mfaVerify: 'invalid',
      backupConsume: false,
    });
    // INCR fine, EXPIRE errored: without a TTL the counter would build up
    // forever and permanently lock the user once past the threshold (the
    // fast-fail 429 branch runs before the on-success clearing path).
    multi.exec.mockResolvedValue([
      [null, 3],
      [new Error('EXPIRE not permitted'), null],
    ]);
    await expect(svc.verify(USER, '000000', META)).rejects.toThrow(/EXPIRE failed/);
    expect(redis.client.del).toHaveBeenCalledWith('stepup:fail:u-1');
  });

  it('accepts a valid password when MFA is disabled', async () => {
    const { svc, audit } = makeService({
      userRow: { passwordHash: 'h', mfaEnabled: false, mfaSecretEncrypted: null },
      passwordVerify: true,
    });
    await expect(svc.verify(USER, 'hunter2hunter2', META)).resolves.toEqual({
      ok: true,
    });
    const verified = audit.log.mock.calls.find(
      (c) => c[0].action === 'security.stepup.verified',
    )?.[0];
    expect(verified.after).toMatchObject({ factor: 'password', method: 'password' });
  });

  it('flags the anomaly and uses password when MFA is enabled with no secret', async () => {
    const { svc, audit } = makeService({
      userRow: { passwordHash: 'h', mfaEnabled: true, mfaSecretEncrypted: null },
      passwordVerify: true,
    });
    await expect(svc.verify(USER, 'hunter2hunter2', META)).resolves.toEqual({
      ok: true,
    });
    expect(actions(audit)).toContain('security.stepup.anomaly');
    expect(actions(audit)).toContain('security.stepup.verified');
  });

  it('never echoes the submitted code in any audit payload', async () => {
    const { svc, audit } = makeService({
      userRow: { passwordHash: 'h', mfaEnabled: true, mfaSecretEncrypted: 'enc' },
      mfaVerify: 'invalid',
      backupConsume: false,
    });
    await expect(svc.verify(USER, 'super-secret-code', META)).rejects.toThrow();
    for (const call of audit.log.mock.calls) {
      expect(JSON.stringify(call[0])).not.toContain('super-secret-code');
    }
  });
});

describe('StepUpService window helpers', () => {
  const who = { id: 'u-1', sessionId: 's-1' };
  const totp = { passwordHash: 'h', mfaEnabled: true, mfaSecretEncrypted: 'enc' };

  it('isVerified reflects key presence', async () => {
    const present = makeService({ userRow: totp, verifiedValue: 'mfa' });
    await expect(present.svc.isVerified(who)).resolves.toBe(true);
    const absent = makeService({ userRow: totp, verifiedValue: null });
    await expect(absent.svc.isVerified(who)).resolves.toBe(false);
  });

  it('a window counts only while its factor is still the one owed (TOTP enrolled since an sso or password step-up)', async () => {
    const sso = makeService({ userRow: totp, verifiedValue: 'sso' });
    await expect(sso.svc.isVerified({ ...who, authMethod: 'sso' })).resolves.toBe(false);
    const password = makeService({ userRow: totp, verifiedValue: 'password' });
    await expect(password.svc.isVerified(who)).resolves.toBe(false);
    const noTotp = makeService({
      userRow: { passwordHash: 'h', mfaEnabled: false, mfaSecretEncrypted: null },
      verifiedValue: 'sso',
    });
    await expect(noTotp.svc.isVerified({ ...who, authMethod: 'sso' })).resolves.toBe(true);
  });

  it('status reports verified, factor, and a non-negative expiry', async () => {
    const { svc } = makeService({
      userRow: { passwordHash: 'h', mfaEnabled: true, mfaSecretEncrypted: 'enc' },
      verifiedValue: 'mfa',
      ttl: 842,
    });
    await expect(svc.status(USER)).resolves.toEqual({
      verified: true,
      factor: 'mfa',
      expiresInSec: 842,
    });
  });

  it('status clamps a missing TTL to 0', async () => {
    const { svc } = makeService({
      userRow: { passwordHash: 'h', mfaEnabled: false, mfaSecretEncrypted: null },
      verifiedValue: null,
      ttl: -2,
    });
    await expect(svc.status(USER)).resolves.toEqual({
      verified: false,
      factor: 'password',
      expiresInSec: 0,
    });
  });
});

describe('StepUpService.assertVerified', () => {
  it('passes for a session with an open step-up window', async () => {
    const { svc } = makeService({ verifiedValue: 'mfa' });
    await expect(svc.assertVerified(USER)).resolves.toBeUndefined();
  });

  it('throws step_up_required with the factor for an unverified session', async () => {
    const { svc } = makeService({
      userRow: { passwordHash: 'h', mfaEnabled: false, mfaSecretEncrypted: null },
      verifiedValue: null,
    });
    await expect(svc.assertVerified(USER)).rejects.toMatchObject({
      response: { code: 'step_up_required', factor: 'password' },
    });
  });

  it('throws for an MFA-pending session even with an open window', async () => {
    const { svc, redis } = makeService({ verifiedValue: 'mfa' });
    await expect(svc.assertVerified({ ...USER, mfaPending: true })).rejects.toMatchObject({
      response: { code: 'step_up_required' },
    });
    expect(redis.client.get).not.toHaveBeenCalled();
  });
});
