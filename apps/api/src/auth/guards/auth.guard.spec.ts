import { UnauthorizedException } from '@nestjs/common';
import { fakeSsoConfig } from '../../sso/sso-config.fake.js';
import type { ExecutionContext } from '@nestjs/common';
import type { Request, Response } from 'express';
import { AuthGuard } from './auth.guard.js';
import { MfaEnrollmentGuard } from './mfa-enrollment.guard.js';
import { McpDelegationService } from '../../mcp/mcp-delegation.service.js';
import { internalListenerHandler } from '../../common/internal-listener.js';
import { FULL_PASSWORD_ACCESS, NO_PASSWORD_ACCESS } from '../../passwords/password-access-policy.js';

const ENV = {
  values: {
    SESSION_COOKIE_NAME: 'ws_session',
    SESSION_MAX_AGE_DAYS: 30,
    ACCESS_TOKEN_TTL_MIN: 15,
    APP_URL: 'http://localhost',
  },
} as never;

const CLAUDE_CONNECTION = {
  id: 'c-1',
  userId: 'u-1',
  allowWrite: false,
  clientId: 'https://claude.ai/oauth/mcp-client-metadata',
  redirectHost: 'claude.ai',
};
/** A connection from an app that registered itself, on a loopback redirect. */
const DCR_CONNECTION = { ...CLAUDE_CONNECTION, clientId: 'Xk3_registered-id', redirectHost: '127.0.0.1' };

function makeGuard(
  rotateResult: unknown,
  {
    apiKeysEnabled = true,
    key = null,
    mcpRemoteEnabled = true,
    mcpClientPolicy = 'claude_chatgpt',
    connection = CLAUDE_CONNECTION,
    passwordPolicy = { mode: 'all_users' as const, userIds: [] as string[] },
    memberships = [] as unknown[],
    userRole = 'OPERATOR',
    sessionRow = {},
    userRow = {},
    envValues = {},
  }: {
    apiKeysEnabled?: boolean;
    key?: unknown;
    mcpRemoteEnabled?: boolean;
    mcpClientPolicy?: 'claude_chatgpt' | 'any';
    connection?: { id: string; userId: string; allowWrite: boolean; clientId: string; redirectHost: string } | null;
    passwordPolicy?: { mode: 'all_users' | 'selected_users'; userIds: string[] };
    memberships?: unknown[];
    userRole?: string;
    sessionRow?: Record<string, unknown>;
    userRow?: Record<string, unknown>;
    envValues?: Record<string, unknown>;
  } = {},
) {
  const reflector = { getAllAndOverride: jest.fn().mockReturnValue(false) } as never;
  // No access cookie is sent, so verifyAccessToken is never reached and the
  // guard falls straight through to the silent-refresh (rotation) path.
  const tokens = { verifyAccessToken: jest.fn() } as never;
  const auth = { rotateRefresh: jest.fn().mockResolvedValue(rotateResult) };
  const prisma = {
    session: {
      findUnique: jest.fn().mockResolvedValue({
        id: 's-1',
        revokedAt: null,
        expiresAt: new Date(Date.now() + 1_000_000_000),
        mfaPending: false,
        ...sessionRow,
      }),
    },
    user: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'u-1',
        email: 'u@example.com',
        role: userRole,
        isActive: true,
        globalAccess: null,
        platformCapabilities: [],
        mfaEnforcementCompletedAt: new Date(),
        ...userRow,
      }),
    },
  } as never;
  // API-key verification is not exercised by these cookie-path specs; the
  // stub returns null so the guard always falls through to the cookie branch.
  const apiKeys = {
    verify: jest.fn().mockResolvedValue(key),
    touch: jest.fn().mockResolvedValue(undefined),
  };
  const settings = {
    apiKeysEnabled: jest.fn().mockResolvedValue(apiKeysEnabled),
    mcpRemoteEnabled: jest.fn().mockResolvedValue(mcpRemoteEnabled),
    mcpClientPolicy: jest.fn().mockResolvedValue(mcpClientPolicy),
    passwordAccessPolicy: jest.fn().mockResolvedValue(passwordPolicy),
  };
  const delegations = new McpDelegationService();
  const mcpConnections = { findActiveById: jest.fn().mockResolvedValue(connection) };
  const permissions = { loadMemberships: jest.fn().mockResolvedValue(memberships) };
  const guard = new AuthGuard(
    reflector,
    tokens,
    auth as never,
    prisma,
    { values: { ...(ENV as { values: object }).values, ...envValues } } as never,
    apiKeys as never,
    settings as never,
    delegations,
    mcpConnections as never,
    permissions as never,
    fakeSsoConfig(envValues),
  );
  return { guard, auth, apiKeys, settings, delegations, mcpConnections, prisma, permissions };
}

function makeCtx() {
  const req = {
    signedCookies: { ws_session: 'rt' },
    ip: '127.0.0.1',
    headers: {},
  } as unknown as Request;
  const res = { cookie: jest.fn(), clearCookie: jest.fn() } as unknown as Response;
  const ctx = {
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
    getHandler: () => ({}),
    getClass: () => ({}),
  } as unknown as ExecutionContext;
  return { ctx, req, res };
}

const cookieNamesSet = (res: Response) =>
  (res.cookie as jest.Mock).mock.calls.map((c) => c[0] as string);

describe('AuthGuard silent refresh rotation', () => {
  it('rotates on the silent path: sets BOTH access and session cookies, keeps the user logged in', async () => {
    const { guard, auth } = makeGuard({
      accessToken: 'new-jwt',
      refreshToken: 'new-refresh-token',
      payload: { sub: 'u-1', sid: 's-1', role: 'OPERATOR' },
    });
    const { ctx, res } = makeCtx();

    await expect(guard.canActivate(ctx)).resolves.toBe(true);

    expect(auth.rotateRefresh).toHaveBeenCalledWith('rt', '127.0.0.1', 'unknown', {
      audit: false,
    });
    const names = cookieNamesSet(res);
    expect(names).toContain('ws_session_access');
    expect(names).toContain('ws_session');
  });

  it('sets only the access cookie on the concurrent-refresh grace path', async () => {
    const { guard } = makeGuard({
      accessToken: 'new-jwt',
      payload: { sub: 'u-1', sid: 's-1', role: 'OPERATOR' },
    });
    const { ctx, res } = makeCtx();

    await expect(guard.canActivate(ctx)).resolves.toBe(true);

    const names = cookieNamesSet(res);
    expect(names).toContain('ws_session_access');
    expect(names).not.toContain('ws_session');
  });

  it('401s when rotation fails (revoked/expired/reused session)', async () => {
    const { guard } = makeGuard(null);
    const { ctx } = makeCtx();

    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe('AuthGuard bearer handling', () => {
  const ROTATED = {
    accessToken: 'new-jwt',
    refreshToken: 'new-refresh-token',
    payload: { sub: 'u-1', sid: 's-1', role: 'OPERATOR' },
  };

  it('ignores a Bearer that is not a Weavestream key and authenticates the cookie', async () => {
    // An SSO proxy (oauth2-proxy, Cloudflare Access) in front of the app may
    // add its own JWT as Bearer on every request. Treating that as a failed
    // API key would log every browser out.
    const { guard, apiKeys } = makeGuard(ROTATED);
    const { ctx, req } = makeCtx();
    req.headers.authorization = 'Bearer eyJhbGciOiJSUzI1NiJ9.e30.sig';

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(apiKeys.verify).not.toHaveBeenCalled();
  });

  it('fails closed on a dead ws_ key instead of falling back to cookies', async () => {
    const { guard, apiKeys } = makeGuard(ROTATED);
    const { ctx, req } = makeCtx();
    req.headers.authorization = 'Bearer ws_deadbeef_secret';

    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(apiKeys.verify).toHaveBeenCalled();
  });

  const LIVE_KEY = {
    id: 'k-1',
    userId: 'u-1',
    allowPasswordReveal: false,
    allowWrite: false,
    lastUsedAt: null,
  };

  it('refuses every key while API keys are turned off, without looking it up', async () => {
    const { guard, apiKeys } = makeGuard(ROTATED, { apiKeysEnabled: false, key: LIVE_KEY });
    const { ctx, req } = makeCtx();
    req.headers.authorization = 'Bearer ws_0123456789abcdef01_secret';

    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
    expect(apiKeys.verify).not.toHaveBeenCalled();
  });

  it('refuses a live key whose owner is deactivated, without falling back to cookies', async () => {
    const { guard } = makeGuard(ROTATED, { key: LIVE_KEY });
    const { ctx, req } = makeCtx();
    req.headers.authorization = 'Bearer ws_0123456789abcdef01_secret';
    const prisma = (guard as unknown as { prisma: { user: { findUnique: jest.Mock } } }).prisma;
    prisma.user.findUnique.mockResolvedValueOnce({ id: 'u-1', isActive: false });

    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('carries the key\'s write permission onto the principal', async () => {
    const { guard } = makeGuard(ROTATED, { key: LIVE_KEY });
    const { ctx, req } = makeCtx();
    req.headers.authorization = 'Bearer ws_0123456789abcdef01_secret';

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    const user = (req as unknown as { user: { apiKeyId: string; apiKeyAllowWrite: boolean } }).user;
    expect(user.apiKeyId).toBe('k-1');
    expect(user.apiKeyAllowWrite).toBe(false);
  });
});

/**
 * Issue #110: password access (global policy + active membership
 * overrides) is resolved once per request onto `req.user.passwordAccess`,
 * for every principal kind. API keys and MCP connections inherit their
 * owner's result.
 */
describe('AuthGuard password access scope', () => {
  const ROTATED = {
    accessToken: 'new-jwt',
    refreshToken: 'new-refresh-token',
    payload: { sub: 'u-1', sid: 's-1', role: 'OPERATOR' },
  };
  const LIVE_KEY = { id: 'k-1', userId: 'u-1', allowPasswordReveal: false, allowWrite: false, lastUsedAt: null };
  const OUTSIDE = { mode: 'selected_users' as const, userIds: ['someone-else'] };
  const INSIDE = { mode: 'selected_users' as const, userIds: ['u-1'] };
  const CO_X = 'co-x';
  const CO_Y = 'co-y';
  const membership = (
    companyId: string,
    passwordAccess: 'inherit' | 'allow' | 'deny',
    extra: { expiresAt?: Date | null; revokedAt?: Date | null } = {},
  ) => ({ companyId, role: 'FULL', expiresAt: null, revokedAt: null, passwordAccess, ...extra });

  type ScopedUser = { passwordAccess: { byDefault: boolean; allowCompanyIds: string[]; denyCompanyIds: string[] } };

  async function cookieUser(opts: Parameters<typeof makeGuard>[1] = {}) {
    const made = makeGuard(ROTATED, opts);
    const { ctx, req } = makeCtx();
    await expect(made.guard.canActivate(ctx)).resolves.toBe(true);
    return { user: (req as unknown as { user: ScopedUser }).user, ...made };
  }

  it('is full access under all_users (the default)', async () => {
    const { user } = await cookieUser();
    expect(user.passwordAccess).toEqual(FULL_PASSWORD_ACCESS);
  });

  it('follows the selected users list for a cookie session', async () => {
    expect((await cookieUser({ passwordPolicy: OUTSIDE })).user.passwordAccess.byDefault).toBe(false);
    expect((await cookieUser({ passwordPolicy: INSIDE })).user.passwordAccess.byDefault).toBe(true);
  });

  it('adds active membership overrides from the cached snapshots for a session', async () => {
    const { user, permissions } = await cookieUser({
      passwordPolicy: OUTSIDE,
      memberships: [membership(CO_X, 'allow'), membership(CO_Y, 'deny'), membership('co-z', 'inherit')],
    });
    expect(user.passwordAccess).toEqual({
      byDefault: false,
      allowCompanyIds: [CO_X],
      denyCompanyIds: [CO_Y],
    });
    expect(permissions.loadMemberships).toHaveBeenCalledWith('u-1', { fresh: false });
  });

  it('ignores expired and revoked memberships', async () => {
    const past = new Date(Date.now() - 60_000);
    const { user } = await cookieUser({
      memberships: [
        membership(CO_X, 'deny', { expiresAt: past }),
        membership(CO_Y, 'deny', { revokedAt: past }),
      ],
    });
    expect(user.passwordAccess).toEqual(FULL_PASSWORD_ACCESS);
  });

  it('skips the membership load for a super admin', async () => {
    const { user, permissions } = await cookieUser({
      userRole: 'SUPER_ADMIN',
      passwordPolicy: OUTSIDE,
      memberships: [membership(CO_X, 'deny')],
    });
    expect(user.passwordAccess).toEqual(FULL_PASSWORD_ACCESS);
    expect(permissions.loadMemberships).not.toHaveBeenCalled();
  });

  it("gives an API key its owner's result, from a fresh membership read", async () => {
    const { guard, permissions } = makeGuard(ROTATED, {
      key: LIVE_KEY,
      passwordPolicy: OUTSIDE,
      memberships: [membership(CO_X, 'allow')],
    });
    const { ctx, req } = makeCtx();
    req.headers.authorization = 'Bearer ws_0123456789abcdef01_secret';
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect((req as unknown as { user: ScopedUser }).user.passwordAccess).toEqual({
      byDefault: false,
      allowCompanyIds: [CO_X],
      denyCompanyIds: [],
    });
    expect(permissions.loadMemberships).toHaveBeenCalledWith('u-1', { fresh: true });
  });
});

describe('AuthGuard remote MCP delegation handles', () => {
  const PATH = '/api/v1/companies/11111111-1111-4111-8111-111111111111/assets';

  /** A request as the internal listener (or the public port) would deliver it. */
  function makeDelegatedCtx(
    handle: string,
    { internal = true, method = 'GET', path = PATH }: { internal?: boolean; method?: string; path?: string } = {},
  ) {
    const req = {
      method,
      path,
      signedCookies: {},
      ip: '127.0.0.1',
      headers: { authorization: `Bearer ${handle}` },
    } as unknown as Request & { user?: Record<string, unknown> };
    // Mark it exactly as the internal listener does.
    if (internal) internalListenerHandler(() => undefined)(req as never, {} as never);
    const ctx = {
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({}) }),
      getHandler: () => ({}),
      getClass: () => ({}),
    } as unknown as ExecutionContext;
    return { ctx, req };
  }

  const grant = { connectionId: 'c-1', userId: 'u-1', method: 'GET' as const, path: PATH };

  it('authenticates the connection\'s user once, with key-style containment and no apiKeyId', async () => {
    const { guard, delegations, apiKeys } = makeGuard(null);
    const handle = delegations.mint(grant);
    const { ctx, req } = makeDelegatedCtx(handle);

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(req.user).toMatchObject({
      id: 'u-1',
      sessionId: 'c-1',
      mcpConnectionId: 'c-1',
      mfaPending: false,
      apiKeyAllowWrite: false,
      apiKeyAllowPasswordReveal: false,
    });
    expect(req.user).not.toHaveProperty('apiKeyId');
    expect(apiKeys.verify).not.toHaveBeenCalled();
    // The connection inherits its owner's password access (all_users here).
    expect(req.user).toMatchObject({ passwordAccess: FULL_PASSWORD_ACCESS });

    // Single use: the same handle again is refused.
    const again = makeDelegatedCtx(handle);
    await expect(guard.canActivate(again.ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it("gives the connection its owner's password access, from a fresh membership read", async () => {
    const { guard, delegations, permissions } = makeGuard(null, {
      passwordPolicy: { mode: 'selected_users', userIds: [] },
    });
    const { ctx, req } = makeDelegatedCtx(delegations.mint(grant));
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(req.user).toMatchObject({ passwordAccess: NO_PASSWORD_ACCESS });
    expect(permissions.loadMemberships).toHaveBeenCalledWith('u-1', { fresh: true });
  });

  it('applies a deny membership override to the connection', async () => {
    const { guard, delegations } = makeGuard(null, {
      memberships: [
        { companyId: 'co-x', role: 'FULL', expiresAt: null, revokedAt: null, passwordAccess: 'deny' },
      ],
    });
    const { ctx, req } = makeDelegatedCtx(delegations.mint(grant));
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(req.user).toMatchObject({
      passwordAccess: { byDefault: true, allowCompanyIds: [], denyCompanyIds: ['co-x'] },
    });
  });

  it('carries the connection\'s write grant', async () => {
    const { guard, delegations } = makeGuard(null, {
      connection: { ...CLAUDE_CONNECTION, allowWrite: true },
    });
    const { ctx, req } = makeDelegatedCtx(delegations.mint(grant));
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(req.user).toMatchObject({ apiKeyAllowWrite: true, apiKeyAllowPasswordReveal: false });
  });

  it('refuses a valid handle on the public listener, even from a loopback peer', async () => {
    const { guard, delegations } = makeGuard(null);
    const { ctx } = makeDelegatedCtx(delegations.mint(grant), { internal: false });
    await expect(guard.canActivate(ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it.each([
    ['another method', { method: 'POST' }],
    ['another path', { path: '/api/v1/companies/11111111-1111-4111-8111-111111111111/passwords' }],
  ])('refuses the handle for %s, and burns it', async (_label, opts) => {
    const { guard, delegations } = makeGuard(null);
    const handle = delegations.mint(grant);
    await expect(guard.canActivate(makeDelegatedCtx(handle, opts).ctx)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(guard.canActivate(makeDelegatedCtx(handle).ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('refuses an unknown or expired handle', async () => {
    const { guard, delegations } = makeGuard(null);
    await expect(guard.canActivate(makeDelegatedCtx('wsd_unknown').ctx)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    const handle = delegations.mint(grant);
    const real = Date.now.bind(Date);
    const spy = jest.spyOn(Date, 'now').mockImplementation(() => real() + 31_000);
    try {
      await expect(guard.canActivate(makeDelegatedCtx(handle).ctx)).rejects.toBeInstanceOf(UnauthorizedException);
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses when the connection was revoked, belongs to someone else, or the switch is off', async () => {
    for (const opts of [
      { connection: null },
      { connection: { ...CLAUDE_CONNECTION, userId: 'u-2' } },
      { mcpRemoteEnabled: false },
      // Another app's connection while only Claude and ChatGPT may connect.
      { connection: DCR_CONNECTION },
    ]) {
      const { guard, delegations } = makeGuard(null, opts);
      await expect(guard.canActivate(makeDelegatedCtx(delegations.mint(grant)).ctx)).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    }
  });

  it('accepts another app\'s connection while any app may connect', async () => {
    const { guard, delegations } = makeGuard(null, { connection: DCR_CONNECTION, mcpClientPolicy: 'any' });
    await expect(guard.canActivate(makeDelegatedCtx(delegations.mint(grant)).ctx)).resolves.toBe(true);
  });

  it('refuses a deactivated user', async () => {
    const { guard, delegations, prisma } = makeGuard(null);
    (prisma as unknown as { user: { findUnique: jest.Mock } }).user.findUnique.mockResolvedValue({
      id: 'u-1',
      isActive: false,
    });
    await expect(guard.canActivate(makeDelegatedCtx(delegations.mint(grant)).ctx)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });
});

// OIDC single sign-on: a session the identity provider vouched MFA for is
// MFA-complete for that session only (SSO_TRUST_IDP_MFA + amr=mfa at sign-in).
describe('AuthGuard single sign-on sessions', () => {
  const ROTATED = {
    accessToken: 'new-jwt',
    refreshToken: 'new-refresh-token',
    payload: { sub: 'u-1', sid: 's-1', role: 'OPERATOR' },
  };

  // idpMfa is honoured only while SSO_TRUST_IDP_MFA is on, so the default for
  // these specs is on; the dedicated tests below turn it off.
  async function authenticate(opts: Parameters<typeof makeGuard>[1]) {
    const { guard } = makeGuard(ROTATED, {
      ...opts,
      envValues: { SSO_TRUST_IDP_MFA: true, ...opts?.envValues },
    });
    const { ctx, req } = makeCtx();
    await guard.canActivate(ctx);
    return (req as unknown as { user: import('../../common/current-user.decorator.js').AuthedUser })
      .user;
  }

  it('treats an idpMfa session as MFA-complete: challenge cleared, real enrolment date kept', async () => {
    const created = new Date('2026-11-01T10:00:00Z');
    const user = await authenticate({
      sessionRow: { authMethod: 'sso', idpMfa: true, mfaPending: true, createdAt: created },
      userRow: { mfaEnforcementCompletedAt: null },
    });
    expect(user.mfaPending).toBe(false);
    // Never a stand-in date: TOTP enrolment and the delegated-credential
    // rule read the real one.
    expect(user.mfaEnforcementCompletedAt).toBeNull();
    expect(user.authMethod).toBe('sso');
    expect(user.idpMfa).toBe(true);
  });

  it('an idpMfa session is not blocked by MfaEnrollmentGuard', async () => {
    const user = await authenticate({
      sessionRow: { authMethod: 'sso', idpMfa: true, createdAt: new Date() },
      userRow: { mfaEnforcementCompletedAt: null },
    });
    const enrollment = new MfaEnrollmentGuard({
      getAllAndOverride: jest.fn().mockReturnValue(false),
    } as never);
    const ctx = {
      switchToHttp: () => ({ getRequest: () => ({ user, method: 'GET', path: '/api/v1/companies' }) }),
      getHandler: () => ({}),
      getClass: () => ({}),
    } as unknown as ExecutionContext;
    expect(enrollment.canActivate(ctx)).toBe(true);
  });

  it('keeps an existing enrolment date rather than overwriting it', async () => {
    const enrolled = new Date('2026-01-01T00:00:00Z');
    const user = await authenticate({
      sessionRow: { authMethod: 'sso', idpMfa: true, createdAt: new Date() },
      userRow: { mfaEnforcementCompletedAt: enrolled },
    });
    expect(user.mfaEnforcementCompletedAt).toEqual(enrolled);
  });

  it('an SSO session without idpMfa still goes through normal MFA rules', async () => {
    const user = await authenticate({
      sessionRow: { authMethod: 'sso', idpMfa: false, mfaPending: true },
      userRow: { mfaEnforcementCompletedAt: null },
    });
    expect(user.mfaPending).toBe(true);
    expect(user.mfaEnforcementCompletedAt).toBeNull();
    expect(user.idpMfa).toBe(false);
  });

  it('a password session is unchanged: authMethod password, idpMfa false', async () => {
    const user = await authenticate({ sessionRow: { authMethod: 'password' } });
    expect(user.authMethod).toBe('password');
    expect(user.idpMfa).toBe(false);
    expect(user.mfaPending).toBe(false);
  });

  it('idpMfa lives on the session: another session of the same user is unaffected', async () => {
    const user = await authenticate({
      sessionRow: { authMethod: 'password', idpMfa: false, mfaPending: true },
      userRow: { mfaEnforcementCompletedAt: null },
    });
    expect(user.mfaPending).toBe(true);
    expect(user.mfaEnforcementCompletedAt).toBeNull();
  });

  it('ignores a stored idpMfa session once SSO_TRUST_IDP_MFA is switched off', async () => {
    const user = await authenticate({
      sessionRow: { authMethod: 'sso', idpMfa: true, mfaPending: true, createdAt: new Date() },
      userRow: { mfaEnforcementCompletedAt: null },
      envValues: { SSO_TRUST_IDP_MFA: false },
    });
    expect(user.idpMfa).toBe(false);
    expect(user.mfaPending).toBe(true);
    expect(user.mfaEnforcementCompletedAt).toBeNull();
  });

  it('withdrawn trust: an enrolled user whose session skipped the challenge owes it now', async () => {
    const user = await authenticate({
      // Issued under trust: the challenge was skipped, so mfaPending is false.
      sessionRow: { authMethod: 'sso', idpMfa: true, mfaPending: false, createdAt: new Date() },
      userRow: { mfaEnabled: true, mfaEnforcementCompletedAt: new Date('2026-01-01') },
      envValues: { SSO_TRUST_IDP_MFA: false },
    });
    expect(user.idpMfa).toBe(false);
    expect(user.mfaPending).toBe(true);
  });

  it('does not trust idpMfa when the setting is absent altogether', async () => {
    const { guard } = makeGuard(ROTATED, {
      sessionRow: { authMethod: 'sso', idpMfa: true, mfaPending: true },
      userRow: { mfaEnforcementCompletedAt: null },
    });
    const { ctx, req } = makeCtx();
    await guard.canActivate(ctx);
    expect((req as unknown as { user: { mfaPending: boolean } }).user.mfaPending).toBe(true);
  });
});

describe('AuthGuard with SSO_LOCAL_LOGIN=false', () => {
  const ROTATED = {
    accessToken: 'new-jwt',
    refreshToken: 'new-refresh-token',
    payload: { sub: 'u-1', sid: 's-1', role: 'OPERATOR' },
  };
  const off = { SSO_LOCAL_LOGIN: false };

  it('rejects an existing password session for a non-SUPER_ADMIN', async () => {
    const { guard } = makeGuard(ROTATED, { sessionRow: { authMethod: 'password' }, envValues: off });
    await expect(guard.canActivate(makeCtx().ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('treats a session with no recorded method (pre-migration) as a password session', async () => {
    const { guard } = makeGuard(ROTATED, { envValues: off });
    await expect(guard.canActivate(makeCtx().ctx)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('leaves a SUPER_ADMIN password session alone (break-glass)', async () => {
    const { guard } = makeGuard(ROTATED, {
      userRole: 'SUPER_ADMIN',
      sessionRow: { authMethod: 'password' },
      envValues: off,
    });
    await expect(guard.canActivate(makeCtx().ctx)).resolves.toBe(true);
  });

  it('leaves an SSO session alone', async () => {
    const { guard } = makeGuard(ROTATED, { sessionRow: { authMethod: 'sso' }, envValues: off });
    await expect(guard.canActivate(makeCtx().ctx)).resolves.toBe(true);
  });

  it('changes nothing while SSO_LOCAL_LOGIN is true (default) or absent', async () => {
    for (const envValues of [{ SSO_LOCAL_LOGIN: true }, {}]) {
      const { guard } = makeGuard(ROTATED, { sessionRow: { authMethod: 'password' }, envValues });
      await expect(guard.canActivate(makeCtx().ctx)).resolves.toBe(true);
    }
  });
});
