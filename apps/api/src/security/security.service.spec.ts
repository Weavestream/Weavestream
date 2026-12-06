import { NotFoundException } from '@nestjs/common';
import type { Request } from 'express';
import { SecurityService } from './security.service.js';
import type { AuthedUser } from '../common/current-user.decorator.js';
import { FULL_PASSWORD_ACCESS } from '../passwords/password-access-policy.js';

/**
 * Minimal Express-request stub with the surface `connectionDiagnostics`
 * touches: `ip` (already-resolved by Express `trust proxy`), the socket
 * peer, the two forwarding headers, and the web tier's hop count.
 */
function makeReq(args: {
  ip: string;
  peer?: string;
  xff?: string;
  inboundXff?: string;
  webHops?: string | string[];
}): Request {
  const headers: Record<string, string | string[]> = {};
  if (args.xff !== undefined) headers['x-forwarded-for'] = args.xff;
  if (args.inboundXff !== undefined) headers['x-ws-inbound-xff'] = args.inboundXff;
  if (args.webHops !== undefined) headers['x-ws-web-trust-proxy-hops'] = args.webHops;
  return {
    ip: args.ip,
    socket: { remoteAddress: args.peer ?? args.ip },
    headers,
  } as unknown as Request;
}

type AuditCall = Parameters<{ log: (e: unknown) => Promise<void> }['log']>[0];

const ADMIN: AuthedUser = {
  id: 'admin',
  email: 'admin@example.com',
  role: 'SUPER_ADMIN',
  globalAccess: null,
  platformCapabilities: [],
  sessionId: 's-admin',
  mfaEnforcementCompletedAt: new Date(0),
  mfaPending: false,
  passwordAccess: FULL_PASSWORD_ACCESS,
};

function makeService(args: {
  auditRows?: Array<{
    id: string;
    action: string;
    ip: string | null;
    userAgent: string | null;
    createdAt: Date;
    actorId: string | null;
    actor: { id: string; name: string; email: string } | null;
    after: unknown;
  }>;
  sessionRows?: Array<Record<string, unknown>>;
  redisStore?: Map<string, { value: string; ttl: number; pttl: number }>;
  envValues?: {
    LOCKOUT_MAX_FAILURES?: number;
    LOCKOUT_WINDOW_MIN?: number;
    TRUST_PROXY_HOPS?: number;
    APP_URL?: string;
    NODE_ENV?: string;
  };
  /** Makes `audit.logWithClient` reject, as a failed in-transaction audit write. */
  auditWithClientError?: Error;
  sessionUpdate?: jest.Mock;
  sessionFindUnique?: jest.Mock;
}) {
  const audit: Array<AuditCall> = [];
  const store = args.redisStore ?? new Map();

  // SCAN cursor 0 → return everything matching pattern in one call.
  const scan = jest
    .fn()
    .mockImplementation(
      async (_cursor: string, _match: string, pattern: string, _count: string, _n: number) => {
        // ioredis call signature is (cursor, 'MATCH', pattern, 'COUNT', n);
        // we collapse to a single pass for the mock.
        const all = Array.from(store.keys());
        const re = new RegExp(
          '^' + pattern.replace(/[-/\\^$+?.()|[\]{}]/g, '\\$&').replace(/\*/g, '.*') + '$',
        );
        return ['0', all.filter((k) => re.test(k))];
      },
    );

  // The service uses positional `client.scan(cursor, 'MATCH', ...)`,
  // ioredis accepts that variant and forwards to the same handler.
  const pipeline = () => {
    const ops: Array<{ cmd: 'get' | 'ttl' | 'pttl'; key: string }> = [];
    return {
      get(key: string) {
        ops.push({ cmd: 'get', key });
        return this;
      },
      ttl(key: string) {
        ops.push({ cmd: 'ttl', key });
        return this;
      },
      pttl(key: string) {
        ops.push({ cmd: 'pttl', key });
        return this;
      },
      async exec() {
        return ops.map((o) => {
          const r = store.get(o.key);
          if (!r) return [null, null];
          if (o.cmd === 'get') return [null, r.value];
          if (o.cmd === 'ttl') return [null, r.ttl];
          return [null, r.pttl];
        });
      },
    };
  };

  const redis = {
    client: {
      scan: jest
        .fn()
        .mockImplementation(
          async (
            _cursor: string,
            _matchTok: string,
            pattern: string,
          ) => scan('0', 'MATCH', pattern, 'COUNT', 200),
        ),
      pipeline,
    },
  };

  const prisma: Record<string, unknown> = {
    auditLog: {
      findMany: jest.fn().mockResolvedValue(args.auditRows ?? []),
    },
    session: {
      findMany: jest.fn().mockResolvedValue(args.sessionRows ?? []),
      findUnique:
        args.sessionFindUnique ??
        jest.fn().mockResolvedValue(null),
      update: args.sessionUpdate ?? jest.fn().mockResolvedValue(undefined),
    },
    // The owner's authority, read after its row is locked.
    user: {
      findUnique: jest.fn().mockResolvedValue({
        role: 'CLIENT_USER',
        globalAccess: null,
        platformCapabilities: [],
      }),
    },
    $queryRaw: jest.fn().mockResolvedValue([]),
  };
  // Interactive transaction runs against the same mocks.
  prisma.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma));

  const env = {
    values: {
      LOCKOUT_MAX_FAILURES: args.envValues?.LOCKOUT_MAX_FAILURES ?? 5,
      LOCKOUT_WINDOW_MIN: args.envValues?.LOCKOUT_WINDOW_MIN ?? 15,
      TRUST_PROXY_HOPS: args.envValues?.TRUST_PROXY_HOPS ?? 1,
      APP_URL: args.envValues?.APP_URL ?? 'http://localhost:3000',
      NODE_ENV: args.envValues?.NODE_ENV ?? 'test',
    },
  };

  const auditService = {
    log: async (e: AuditCall) => {
      audit.push(e);
    },
    logWithClient: jest.fn(async (_tx: unknown, e: AuditCall) => {
      if (args.auditWithClientError) throw args.auditWithClientError;
      audit.push(e);
    }),
  };

  // Cast through unknown — these mocks intentionally duck-type the
  // shape the service actually uses without re-declaring the full
  // Prisma / Redis surfaces.
  const stepUp = { clear: jest.fn().mockResolvedValue(undefined) };
  const service = new SecurityService(
    prisma as unknown as ConstructorParameters<typeof SecurityService>[0],
    redis as unknown as ConstructorParameters<typeof SecurityService>[1],
    env as unknown as ConstructorParameters<typeof SecurityService>[2],
    auditService as unknown as ConstructorParameters<typeof SecurityService>[3],
    stepUp as unknown as ConstructorParameters<typeof SecurityService>[4],
  );
  return { service, prisma, audit, auditService, stepUp };
}

describe('SecurityService.loginActivity', () => {
  it('aggregates by ip and email and counts success vs failure', async () => {
    const now = new Date('2026-04-29T12:00:00Z');
    const { service } = makeService({
      auditRows: [
        {
          id: 'a1',
          action: 'auth.login.failure',
          ip: '1.2.3.4',
          userAgent: 'Chrome',
          createdAt: now,
          actorId: null,
          actor: null,
          after: { attemptedEmail: 'alice@example.com' },
        },
        {
          id: 'a2',
          action: 'auth.login.failure',
          ip: '1.2.3.4',
          userAgent: 'Chrome',
          createdAt: now,
          actorId: null,
          actor: null,
          after: { attemptedEmail: 'alice@example.com' },
        },
        {
          id: 'a3',
          action: 'auth.login.success',
          ip: '5.6.7.8',
          userAgent: 'Firefox',
          createdAt: now,
          actorId: 'u1',
          actor: { id: 'u1', name: 'Alice', email: 'alice@example.com' },
          after: null,
        },
        {
          id: 'a4',
          action: 'auth.mfa.verify.failure',
          ip: '9.9.9.9',
          userAgent: null,
          createdAt: now,
          actorId: 'u2',
          actor: { id: 'u2', name: 'Bob', email: 'bob@example.com' },
          after: null,
        },
      ],
    });

    const out = await service.loginActivity(24);

    expect(out.windowHours).toBe(24);
    expect(out.counts).toEqual({ success: 1, failure: 2, mfaFailure: 1 });
    expect(out.byIp).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          identifier: '1.2.3.4',
          success: 0,
          failure: 2,
        }),
        expect.objectContaining({
          identifier: '5.6.7.8',
          success: 1,
          failure: 0,
        }),
        expect.objectContaining({
          identifier: '9.9.9.9',
          success: 0,
          failure: 1,
        }),
      ]),
    );
    expect(out.byEmail).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          identifier: 'alice@example.com',
          // Two failures + one success roll up under the same email
          // because the success row also carries `alice@example.com`.
          failure: 2,
          success: 1,
        }),
      ]),
    );
    expect(out.recent[0]?.id).toBe('a1');
  });

  it('counts SSO sign-ins and asks only for sign-in-purpose SSO failures', async () => {
    const now = new Date('2026-04-29T12:00:00Z');
    const { service, prisma } = makeService({
      auditRows: [
        {
          id: 's1',
          action: 'auth.sso.login.success',
          ip: '5.6.7.8',
          userAgent: 'Edge',
          createdAt: now,
          actorId: 'u1',
          actor: { id: 'u1', name: 'Alice', email: 'alice@example.com' },
          after: { issuerHost: 'login.microsoftonline.com' },
        },
        {
          id: 's2',
          action: 'auth.sso.login.failure',
          ip: '5.6.7.8',
          userAgent: 'Edge',
          createdAt: now,
          actorId: null,
          actor: null,
          after: { reason: 'no_account', purpose: 'login' },
        },
      ],
    });

    const out = await service.loginActivity(24);

    expect(out.counts).toEqual({ success: 1, failure: 1, mfaFailure: 0 });
    expect(out.byEmail).toEqual([
      expect.objectContaining({ identifier: 'alice@example.com', success: 1, failure: 0 }),
    ]);
    const where = (prisma.auditLog as { findMany: jest.Mock }).findMany.mock.calls[0][0].where;
    expect(where.OR).toContainEqual({
      action: 'auth.sso.login.failure',
      after: { path: ['purpose'], equals: 'login' },
    });
    expect(where.OR[0].action.in).toContain('auth.sso.login.success');
  });

  it('clamps the window to the [1, 168] hour range', async () => {
    const { service } = makeService({});
    const out = await service.loginActivity(99999);
    expect(out.windowHours).toBe(168);
    const out2 = await service.loginActivity(0);
    expect(out2.windowHours).toBe(1);
  });
});

describe('SecurityService.activeLockouts', () => {
  it('lists ip and email lockouts with TTL and locked flag', async () => {
    const store = new Map<
      string,
      { value: string; ttl: number; pttl: number }
    >();
    store.set('login:fail:ip:1.2.3.4', { value: '7', ttl: 600, pttl: 600_000 });
    store.set('login:fail:ip:5.6.7.8', { value: '2', ttl: 60, pttl: 60_000 });
    store.set('login:fail:email:alice@example.com', {
      value: '5',
      ttl: 300,
      pttl: 300_000,
    });
    store.set('login:fail:email:bob@example.com', {
      value: '50',
      ttl: 200,
      pttl: 200_000,
    });
    store.set(
      `login:fail:pair:${encodeURIComponent('2001:db8:1:2::/64')}:${encodeURIComponent('carol@example.com')}`,
      { value: '5', ttl: 100, pttl: 100_000 },
    );

    const { service } = makeService({
      redisStore: store,
      envValues: { LOCKOUT_MAX_FAILURES: 5, LOCKOUT_WINDOW_MIN: 15 },
    });

    const out = await service.activeLockouts();
    expect(out.threshold).toBe(5);
    expect(out.windowMinutes).toBe(15);
    expect(out.ip).toEqual([
      expect.objectContaining({
        identifier: '1.2.3.4',
        failures: 7,
        locked: true,
      }),
      expect.objectContaining({
        identifier: '5.6.7.8',
        failures: 2,
        locked: false,
      }),
    ]);
    // Email-wide counters lock only at 10x the threshold (50); a
    // (ip, email) pair counter locks at the threshold and is listed with
    // its decoded identifiers.
    expect(out.email).toEqual([
      expect.objectContaining({
        identifier: 'bob@example.com',
        failures: 50,
        locked: true,
      }),
      expect.objectContaining({
        identifier: 'alice@example.com',
        failures: 5,
        locked: false,
      }),
      expect.objectContaining({
        identifier: 'carol@example.com from 2001:db8:1:2::/64',
        failures: 5,
        locked: true,
      }),
    ]);
  });
});

describe('SecurityService.activeLockouts per-row threshold', () => {
  it('gives each row the limit that actually locks it', async () => {
    const store = new Map<string, { value: string; ttl: number; pttl: number }>();
    store.set('login:fail:ip:1.2.3.4', { value: '3', ttl: 60, pttl: 60_000 });
    store.set('login:fail:email:alice@example.com', { value: '12', ttl: 60, pttl: 60_000 });
    store.set(
      `login:fail:pair:${encodeURIComponent('1.2.3.4')}:${encodeURIComponent('carol@example.com')}`,
      { value: '4', ttl: 60, pttl: 60_000 },
    );
    const { service } = makeService({
      redisStore: store,
      envValues: { LOCKOUT_MAX_FAILURES: 5, LOCKOUT_WINDOW_MIN: 15 },
    });

    const out = await service.activeLockouts();
    expect(out.ip[0]).toMatchObject({ identifier: '1.2.3.4', threshold: 5, scope: 'ip' });
    const alice = out.email.find((r) => r.identifier === 'alice@example.com');
    expect(alice).toMatchObject({ threshold: 50, scope: 'email', locked: false });
    const pair = out.email.find((r) => r.identifier.startsWith('carol@example.com'));
    expect(pair).toMatchObject({ threshold: 5, scope: 'pair', locked: false });
  });
});

describe('SecurityService.activeThrottleBlocks', () => {
  it('returns block entries with parsed throttler and tracker', async () => {
    const store = new Map<
      string,
      { value: string; ttl: number; pttl: number }
    >();
    const blockedUntil = Date.now() + 30_000;
    store.set('throttle-block:global:user:u-1', {
      value: String(blockedUntil),
      ttl: 30,
      pttl: 30_000,
    });

    const { service } = makeService({ redisStore: store });
    const out = await service.activeThrottleBlocks();
    expect(out).toHaveLength(1);
    expect(out[0]?.throttler).toBe('global');
    expect(out[0]?.tracker).toBe('user:u-1');
    expect(out[0]?.remainingMs).toBeGreaterThan(0);
  });
});

describe('SecurityService.revokeSession', () => {
  it('throws when session is unknown', async () => {
    const findUnique = jest.fn().mockResolvedValue(null);
    const { service } = makeService({ sessionFindUnique: findUnique });
    await expect(
      service.revokeSession(
        ADMIN,
        '00000000-0000-0000-0000-000000000099',
        { ip: '127.0.0.1', userAgent: 'jest' },
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('updates the session and writes an audit row in one transaction', async () => {
    const findUnique = jest.fn().mockResolvedValue({
      id: 's-1',
      userId: 'u-1',
      revokedAt: null,
    });
    const update = jest.fn().mockResolvedValue(undefined);
    const { service, prisma, audit, auditService, stepUp } = makeService({
      sessionFindUnique: findUnique,
      sessionUpdate: update,
    });

    await service.revokeSession(ADMIN, 's-1', {
      ip: '127.0.0.1',
      userAgent: 'jest',
    });

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({
      where: { id: 's-1' },
      data: expect.objectContaining({ revokedAt: expect.any(Date) }),
    });
    // The audit row is written with the transaction client, not after it.
    expect(auditService.logWithClient).toHaveBeenCalledTimes(1);
    expect(auditService.logWithClient.mock.calls[0]![0]).toBe(prisma);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'security.session.revoke',
      entityType: 'Session',
      entityId: 's-1',
    });
    expect(stepUp.clear).toHaveBeenCalledWith('s-1');
  });

  it('audits a no-op for an already-revoked session and leaves it alone', async () => {
    const findUnique = jest.fn().mockResolvedValue({
      id: 's-1',
      userId: 'u-1',
      revokedAt: new Date(),
    });
    const update = jest.fn();
    const { service, audit, stepUp } = makeService({
      sessionFindUnique: findUnique,
      sessionUpdate: update,
    });

    await expect(
      service.revokeSession(ADMIN, 's-1', { ip: '127.0.0.1', userAgent: 'jest' }),
    ).resolves.toEqual({ revoked: 1 });

    expect(update).not.toHaveBeenCalled();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'security.session.revoke',
      before: { revoked: true },
      after: { revoked: true, noOp: true, targetUserId: 'u-1' },
    });
    expect(stepUp.clear).not.toHaveBeenCalled();
  });

  it('fails as a whole when the audit write fails, and keeps the step-up window', async () => {
    const findUnique = jest.fn().mockResolvedValue({
      id: 's-1',
      userId: 'u-1',
      revokedAt: null,
    });
    const update = jest.fn().mockResolvedValue(undefined);
    const { service, prisma, audit, stepUp } = makeService({
      sessionFindUnique: findUnique,
      sessionUpdate: update,
      auditWithClientError: new Error('audit down'),
    });

    await expect(
      service.revokeSession(ADMIN, 's-1', { ip: '127.0.0.1', userAgent: 'jest' }),
    ).rejects.toThrow('audit down');

    // The update ran inside the transaction, which rolls back (Prisma's
    // contract). The Redis step-up clear runs only after a commit.
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
    expect(audit).toHaveLength(0);
    expect(stepUp.clear).not.toHaveBeenCalled();
  });
});

describe('SecurityService.connectionDiagnostics', () => {
  it('resolves via req.ip and flags a trusted private-bridge peer', () => {
    const { service } = makeService({});
    const out = service.connectionDiagnostics(
      makeReq({
        ip: '203.0.113.9', // Express already resolved the real client
        peer: '172.18.0.5', // the web container on the docker bridge
        xff: '203.0.113.9', // single sanitized entry the web tier emits
        inboundXff: '203.0.113.9',
        webHops: '1', // the hop count the web tier applied
      }),
    );

    expect(out.resolvedIp).toBe('203.0.113.9');
    expect(out.socketPeer).toBe('172.18.0.5');
    expect(out.peerTrusted).toBe(true);
    expect(out.forwardedForReceived).toBe('203.0.113.9');
    expect(out.trustProxyHops).toBe(1);
    expect(out.webTrustProxyHops).toBe(1);
    // Always-present, non-overclaiming note.
    expect(out.interpretation[0]).toMatch(/Only the single sanitized resolvedIp/);
    // A healthy single-proxy request earns no other note: no untrusted
    // peer, no hop-count mismatch, no short chain, no private address.
    expect(out.interpretation).toHaveLength(1);
  });

  it('flags an untrusted peer when the request did not arrive via the bridge', () => {
    const { service } = makeService({});
    const out = service.connectionDiagnostics(
      makeReq({
        ip: '8.8.8.8', // trust proxy did not honor XFF → socket peer
        peer: '8.8.8.8', // public peer, not the bridge
        xff: '1.2.3.4', // a value the client tried to forge
        inboundXff: '1.2.3.4',
      }),
    );

    expect(out.peerTrusted).toBe(false);
    expect(out.resolvedIp).toBe('8.8.8.8');
    expect(out.interpretation.some((n) => /not on the private/i.test(n))).toBe(
      true,
    );
  });

  it('echoes both raw chains display-only and length-bounds them', () => {
    const { service } = makeService({});
    const longChain = Array.from({ length: 100 }, () => '10.0.0.1').join(', ');
    const out = service.connectionDiagnostics(
      makeReq({
        ip: '203.0.113.9',
        peer: '172.18.0.5',
        xff: longChain, // e.g. a raw header under direct API exposure
        inboundXff: longChain,
      }),
    );

    // Both echoed header values bounded to the 500-char cap; never used
    // for attribution (resolvedIp stays the sanitized single entry).
    expect(out.inboundForwardedFor.length).toBeLessThanOrEqual(500);
    expect(out.inboundForwardedFor).toBe(longChain.slice(0, 500));
    expect(out.forwardedForReceived?.length).toBeLessThanOrEqual(500);
    expect(out.forwardedForReceived).toBe(longChain.slice(0, 500));
    expect(out.resolvedIp).toBe('203.0.113.9');
  });

  it('warns when TRUST_PROXY_HOPS=0 collapses attribution to the sentinel', () => {
    const { service } = makeService({ envValues: { TRUST_PROXY_HOPS: 0 } });
    const out = service.connectionDiagnostics(
      makeReq({ ip: '0.0.0.0', peer: '172.18.0.5' }),
    );

    expect(out.trustProxyHops).toBe(0);
    expect(out.resolvedIp).toBe('0.0.0.0');
    expect(out.forwardedForReceived).toBeNull();
    expect(out.inboundForwardedFor).toBe('');
    expect(out.interpretation.some((n) => /TRUST_PROXY_HOPS=0/.test(n))).toBe(
      true,
    );
    expect(out.interpretation.some((n) => /0\.0\.0\.0 sentinel/.test(n))).toBe(
      true,
    );
  });

  it('surfaces config-derived topology warnings for a public plain-HTTP APP_URL', () => {
    const { service } = makeService({
      envValues: { APP_URL: 'http://portal.example.com' },
    });
    const out = service.connectionDiagnostics(
      makeReq({ ip: '203.0.113.9', peer: '172.18.0.5', xff: '203.0.113.9' }),
    );
    // topologyWarnings flags plain HTTP on a public host.
    expect(out.interpretation.some((n) => /plain HTTP on a public host/.test(n))).toBe(
      true,
    );
  });

  it('reports the hop count the web tier applied and flags a mismatch with the API value', () => {
    // web was recreated after TRUST_PROXY_HOPS changed to 2; api was not.
    const { service } = makeService({ envValues: { TRUST_PROXY_HOPS: 1 } });
    const out = service.connectionDiagnostics(
      makeReq({
        ip: '198.51.100.7',
        peer: '172.18.0.5',
        xff: '198.51.100.7',
        inboundXff: '198.51.100.7, 172.18.0.4',
        webHops: '2',
      }),
    );

    expect(out.trustProxyHops).toBe(1);
    expect(out.webTrustProxyHops).toBe(2);
    expect(
      out.interpretation.some((n) =>
        /web tier applied TRUST_PROXY_HOPS=2 to this request, but the API container has TRUST_PROXY_HOPS=1/.test(
          n,
        ),
      ),
    ).toBe(true);
  });

  it('notes a trusted peer that did not report the web hop count', () => {
    const { service } = makeService({});
    const out = service.connectionDiagnostics(
      makeReq({ ip: '203.0.113.9', peer: '172.18.0.5', xff: '203.0.113.9' }),
    );

    expect(out.webTrustProxyHops).toBeNull();
    expect(
      out.interpretation.some((n) => /did not report the TRUST_PROXY_HOPS value/.test(n)),
    ).toBe(true);
  });

  it('ignores a hop count from a peer that cannot be the web tier', () => {
    const { service } = makeService({});
    const out = service.connectionDiagnostics(
      makeReq({ ip: '8.8.8.8', peer: '8.8.8.8', inboundXff: '1.2.3.4', webHops: '2' }),
    );

    expect(out.webTrustProxyHops).toBeNull();
    // The untrusted-peer note explains this request; no hop-count note is
    // derived from a value the client could have written.
    expect(
      out.interpretation.some((n) =>
        /web tier (applied|did not report)|inbound chain has/.test(n),
      ),
    ).toBe(false);
  });

  const malformedHops: Array<[string | string[]]> = [
    ['11'],
    ['-1'],
    ['2.0'],
    [' 2'],
    ['02'],
    ['0x2'],
    ['two'],
    [''],
    [['1', '2']],
  ];
  it.each(malformedHops)('rejects the malformed web hop count %j', (webHops) => {
    const { service } = makeService({});
    const out = service.connectionDiagnostics(
      makeReq({ ip: '203.0.113.9', peer: '172.18.0.5', xff: '203.0.113.9', webHops }),
    );

    expect(out.webTrustProxyHops).toBeNull();
  });

  it('flags a chain shorter than the hop count and a Docker-bridge resolvedIp', () => {
    // The reported incident: TRUST_PROXY_HOPS=2 behind Cloudflare, but the
    // proxy in front of web replaced X-Forwarded-For with its own peer (the
    // cloudflared container), so the one-entry chain made the web resolver
    // fall back to that bridge address.
    const { service } = makeService({ envValues: { TRUST_PROXY_HOPS: 2 } });
    const out = service.connectionDiagnostics(
      makeReq({
        ip: '172.18.0.3',
        peer: '172.18.0.5',
        xff: '172.18.0.3',
        inboundXff: '172.18.0.3',
        webHops: '2',
      }),
    );

    expect(
      out.interpretation.some((n) =>
        /inbound chain has 1 entry, fewer than the 2 hops/.test(n),
      ),
    ).toBe(true);
    expect(
      out.interpretation.some((n) =>
        /resolvedIp 172\.18\.0\.3 is a private, loopback, or link-local address/.test(n),
      ),
    ).toBe(true);
  });

  it('does not judge the chain length when the chain covers the hop count', () => {
    const { service } = makeService({ envValues: { TRUST_PROXY_HOPS: 2 } });
    const out = service.connectionDiagnostics(
      makeReq({
        ip: '198.51.100.7',
        peer: '172.18.0.5',
        xff: '198.51.100.7',
        inboundXff: '198.51.100.7, 172.18.0.4',
        webHops: '2',
      }),
    );

    expect(out.interpretation).toHaveLength(1);
  });

  it('does not judge the length of a chain truncated at the echo cap', () => {
    const { service } = makeService({ envValues: { TRUST_PROXY_HOPS: 3 } });
    const out = service.connectionDiagnostics(
      makeReq({
        ip: '203.0.113.9',
        peer: '172.18.0.5',
        xff: '203.0.113.9',
        // Cut at 500 chars to one partial entry, though the web tier saw two.
        inboundXff: `${'x'.repeat(600)}, 203.0.113.9`,
        webHops: '3',
      }),
    );

    expect(out.inboundForwardedFor).toHaveLength(500);
    expect(out.interpretation.some((n) => /inbound chain has/.test(n))).toBe(false);
  });

  const privateIps: Array<[string]> = [
    ['10.1.2.3'],
    ['172.18.0.3'],
    ['192.168.1.20'],
    ['127.0.0.1'],
    ['169.254.10.1'],
    ['::1'],
    ['fe80::1'],
    ['fd00:1234::5'],
  ];
  it.each(privateIps)('flags the private or bridge resolvedIp %s', (ip) => {
    const { service } = makeService({});
    const out = service.connectionDiagnostics(
      makeReq({ ip, peer: '172.18.0.5', xff: ip, inboundXff: ip, webHops: '1' }),
    );

    expect(
      out.interpretation.some((n) =>
        /is a private, loopback, or link-local address/.test(n),
      ),
    ).toBe(true);
  });

  const publicIps: Array<[string]> = [['203.0.113.9'], ['2001:db8::1'], ['0.0.0.0']];
  it.each(publicIps)('does not flag %s as a private address', (ip) => {
    const { service } = makeService({});
    const out = service.connectionDiagnostics(
      makeReq({ ip, peer: '172.18.0.5', xff: ip, inboundXff: ip, webHops: '1' }),
    );

    expect(
      out.interpretation.some((n) =>
        /is a private, loopback, or link-local address/.test(n),
      ),
    ).toBe(false);
  });

  it('judges TRUST_PROXY_HOPS=0 by the value the web tier applied', () => {
    const webZero = makeService({
      envValues: { TRUST_PROXY_HOPS: 1 },
    }).service.connectionDiagnostics(
      makeReq({ ip: '0.0.0.0', peer: '172.18.0.5', webHops: '0' }),
    );
    expect(webZero.interpretation.some((n) => /^TRUST_PROXY_HOPS=0:/.test(n))).toBe(
      true,
    );

    const apiZero = makeService({
      envValues: { TRUST_PROXY_HOPS: 0 },
    }).service.connectionDiagnostics(
      makeReq({
        ip: '203.0.113.9',
        peer: '172.18.0.5',
        xff: '203.0.113.9',
        inboundXff: '203.0.113.9',
        webHops: '1',
      }),
    );
    expect(apiZero.interpretation.some((n) => /^TRUST_PROXY_HOPS=0:/.test(n))).toBe(
      false,
    );
  });
});

describe('SecurityService API keys', () => {
  const META = { ip: '127.0.0.1', userAgent: 'jest' };
  const ROW = {
    id: 'k-1',
    keyId: 'abc',
    name: 'mcp',
    scopes: [],
    allowPasswordReveal: false,
    allowWrite: false,
    lastUsedAt: null,
    expiresAt: null,
    createdAt: new Date('2026-10-01T00:00:00Z'),
    user: { id: 'u-1', name: 'Pat', email: 'pat@example.com' },
  };

  /** Attach an apiKey model and an interactive transaction to the stub. */
  function withKeys(prisma: unknown, apiKey: Record<string, unknown>) {
    const p = prisma as Record<string, unknown>;
    p.apiKey = apiKey;
    p.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(p));
    return p;
  }

  /** Replace the stub's `logWithClient` with one that can fail on demand. */
  function withTxAudit(service: unknown, audit: unknown[], fail = false) {
    const svc = service as { audit: Record<string, unknown> };
    svc.audit.logWithClient = jest.fn(async (_tx: unknown, e: unknown) => {
      if (fail) throw new Error('audit down');
      audit.push(e);
    });
    return svc.audit.logWithClient as jest.Mock;
  }

  it('pages with a total, newest first, and never selects the token hash', async () => {
    const { service, prisma } = makeService({});
    const findMany = jest.fn().mockResolvedValue([ROW]);
    withKeys(prisma, { findMany, count: jest.fn().mockResolvedValue(120) });

    const out = await service.listApiKeys({ page: 2, pageSize: 50 });

    const arg = findMany.mock.calls[0][0];
    expect(arg.where).toEqual({ revokedAt: null });
    expect(arg.skip).toBe(50);
    expect(arg.take).toBe(50);
    expect(arg.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
    expect(arg.select.tokenHash).toBeUndefined();
    expect(out).toMatchObject({ total: 120, page: 2, pageSize: 50 });
    expect(out.items[0]).toMatchObject({ id: 'k-1', user: { email: 'pat@example.com' } });
  });

  it('clamps a page past the end to the last page, and caps the page size', async () => {
    const { service, prisma } = makeService({});
    const findMany = jest.fn().mockResolvedValue([]);
    withKeys(prisma, { findMany, count: jest.fn().mockResolvedValue(120) });

    const out = await service.listApiKeys({ page: 99, pageSize: 10_000 });

    expect(out.pageSize).toBe(100);
    expect(out.page).toBe(2);
    expect(findMany.mock.calls[0][0].skip).toBe(100);
  });

  it('404s an unknown or already-revoked key', async () => {
    const { service, prisma } = makeService({});
    withKeys(prisma, { findFirst: jest.fn().mockResolvedValue(null), updateMany: jest.fn() });
    await expect(service.revokeApiKey(ADMIN, 'k-x', META)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('404s the loser of a race, with no audit row', async () => {
    const { service, prisma, audit } = makeService({});
    withKeys(prisma, {
      findFirst: jest.fn().mockResolvedValue({ id: 'k-1', userId: 'u-9', name: 'mcp' }),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    });
    withTxAudit(service, audit);
    await expect(service.revokeApiKey(ADMIN, 'k-1', META)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(audit).toHaveLength(0);
  });

  it('revokes and audits in one transaction, with the owner and never the token', async () => {
    const { service, prisma, audit } = makeService({});
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const p = withKeys(prisma, {
      findFirst: jest.fn().mockResolvedValue({ id: 'k-1', userId: 'u-9', name: 'mcp' }),
      updateMany,
    });
    const logWithClient = withTxAudit(service, audit);

    await service.revokeApiKey(ADMIN, 'k-1', META);

    expect(p.$transaction).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'k-1', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    });
    expect(logWithClient.mock.calls[0][0]).toBe(p);
    expect(audit[0]).toMatchObject({
      action: 'security.api_key.revoke',
      entityType: 'api_key',
      entityId: 'k-1',
      after: { targetUserId: 'u-9' },
    });
  });

  it('surfaces an audit failure instead of reporting a revoke', async () => {
    const { service, prisma, audit } = makeService({});
    withKeys(prisma, {
      findFirst: jest.fn().mockResolvedValue({ id: 'k-1', userId: 'u-9', name: 'mcp' }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    });
    withTxAudit(service, audit, true);
    // Rollback of the updateMany is Prisma's $transaction contract; what the
    // service owns is not swallowing the failure.
    await expect(service.revokeApiKey(ADMIN, 'k-1', META)).rejects.toThrow('audit down');
  });
});
