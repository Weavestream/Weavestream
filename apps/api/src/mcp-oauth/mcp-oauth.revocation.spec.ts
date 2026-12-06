import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import type { Configuration } from 'oidc-provider';
import { McpAccessTokenGuard } from '../mcp/mcp-access-token.guard.js';
import { McpConnectionsService } from './mcp-connections.service.js';
import { OAuthProviderController } from './oauth-provider.controller.js';
import { OAuthProviderService } from './oauth-provider.service.js';

/**
 * How a grant ends, through the real provider, adapter, connection service
 * and `/mcp` guard over HTTP. Only the database is a stand-in, so a test can
 * hold one write and make a race deterministic.
 */
const ISSUER = 'https://ws.example.test';
const RESOURCE = `${ISSUER}/mcp`;
const USER = '3c100000-0000-4000-8000-00000000a001';
const CLIENT = 'registered-app-1';
const REDIRECT = 'https://app.example/callback';
const GRANT_TTL = 3600;

type Row = {
  id: string;
  kind: string;
  payload: Record<string, unknown>;
  grantId: string | null;
  uid: string | null;
  expiresAt: Date | null;
  consumedAt: Date | null;
};
type Connection = { id: string; grantId: string; userId: string; revokedAt: Date | null } & Record<string, unknown>;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((ok) => (resolve = ok));
  return { promise, resolve };
}

/** One write held until `release()`; `reached` resolves when it is attempted. */
function gate() {
  const reached = deferred();
  const released = deferred();
  return {
    reached: reached.promise,
    release: released.resolve,
    wait: async () => {
      reached.resolve();
      await released.promise;
    },
  };
}

function makeFakePrisma() {
  const artifacts = new Map<string, Row>();
  const connections: Connection[] = [];
  const hooks: { beforeSave?: (kind: string) => Promise<void>; beforeMark?: () => Promise<void> } = {};
  const matches = (row: object, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => (row as Record<string, unknown>)[k] === v);

  /** The tables; every write is reversed by `undo`, in reverse order. */
  const client = (undo: (() => void)[]) => ({
    oAuthArtifact: {
      upsert: async ({ where, create, update }: { where: { id: string }; create: Row; update: Partial<Row> }) => {
        await hooks.beforeSave?.(create.kind);
        const existing = artifacts.get(where.id);
        artifacts.set(where.id, existing ? { ...existing, ...update } : { ...create, consumedAt: null });
      },
      findUnique: async ({ where }: { where: { id: string } }) => artifacts.get(where.id) ?? null,
      findMany: async () => [],
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Partial<Row> }) => {
        const hit = [...artifacts.values()].filter((r) => matches(r, where));
        for (const r of hit) Object.assign(r, data);
        return { count: hit.length };
      },
      deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
        const hit = [...artifacts.values()].filter((r) => matches(r, where));
        for (const r of hit) {
          artifacts.delete(r.id);
          undo.push(() => artifacts.set(r.id, r));
        }
        return { count: hit.length };
      },
    },
    mcpConnection: {
      findUnique: async ({ where }: { where: { grantId: string } }) =>
        connections.find((c) => c.grantId === where.grantId) ?? null,
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        connections.find((c) => matches(c, where)) ?? null,
      update: async () => undefined,
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Partial<Connection> }) => {
        await hooks.beforeMark?.();
        const hit = connections.filter((c) => matches(c, where));
        for (const c of hit) {
          const before = { ...c };
          Object.assign(c, data);
          undo.push(() => Object.assign(c, before));
        }
        return { count: hit.length };
      },
    },
    user: { findUnique: async () => ({ isActive: true, mfaEnforcementCompletedAt: new Date() }) },
  });
  const prisma = {
    ...client([]),
    // Commit, or reverse this transaction's own writes.
    $transaction: async <T>(run: (tx: unknown) => Promise<T>): Promise<T> => {
      const undo: (() => void)[] = [];
      try {
        return await run(client(undo));
      } catch (err) {
        for (const step of undo.reverse()) step();
        throw err;
      }
    },
  };
  return {
    prisma,
    hooks,
    kindsOf: (grantId: string) => [...artifacts.values()].filter((r) => r.grantId === grantId).map((r) => r.kind),
    connectionOf: (grantId: string) => connections.find((c) => c.grantId === grantId)!,
    put: (row: Row) => artifacts.set(row.id, row),
    connect: (c: Connection) => connections.push(c),
  };
}

describe('ending a grant', () => {
  let db: ReturnType<typeof makeFakePrisma>;
  let audit: { logWithClient: jest.Mock };
  let oauth: OAuthProviderService;
  let guard: McpAccessTokenGuard;
  let server: Server;
  let base: string;
  let logged: jest.SpyInstance;
  /** Token endpoint answers, as the server sent them. */
  let answers: number[];

  async function start() {
    db = makeFakePrisma();
    audit = { logWithClient: jest.fn().mockResolvedValue(undefined) };
    const settings = { mcpRemoteEnabled: async () => true, mcpClientPolicy: async () => 'any' };
    const env = {
      values: { APP_URL: ISSUER, COOKIE_SIGNING_KEY: 'k'.repeat(48), GLOBAL_RATE_LIMIT_PER_MIN: 10_000 },
    };
    const connections = new McpConnectionsService(db.prisma as never, audit as never);
    oauth = new OAuthProviderService(env as never, db.prisma as never, settings as never, connections);
    await oauth.onModuleInit();
    guard = new McpAccessTokenGuard(
      oauth,
      connections,
      db.prisma as never,
      settings as never,
      env as never,
      { increment: async () => ({ totalHits: 1, timeToExpire: 60_000 }) } as never,
    );
    const controller = new OAuthProviderController(oauth, settings as never);
    answers = [];
    server = createServer((req, res) => {
      // The controller rewrites `req.url`.
      const isToken = req.url === '/api/v1/oauth/token';
      const end = res.end.bind(res);
      res.end = ((...args: Parameters<typeof end>) => {
        if (isToken) answers.push(res.statusCode);
        return end(...args);
      }) as typeof res.end;
      Object.assign(req, { originalUrl: req.url, path: new URL(req.url!, 'http://local').pathname });
      void controller.handle(req as never, res as never);
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    db.put({
      id: `Client:${CLIENT}`,
      kind: 'Client',
      payload: { client_id: CLIENT, redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' },
      grantId: null,
      uid: null,
      expiresAt: null,
      consumedAt: null,
    });
  }

  beforeEach(async () => {
    logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await start();
  });
  async function stop() {
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
  }
  afterEach(async () => {
    await stop();
    jest.restoreAllMocks();
  });

  async function post(path: string, params: Record<string, string>) {
    const res = await fetch(`${base}/api/v1/oauth${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: CLIENT, ...params }),
    });
    const text = await res.text();
    return { status: res.status, json: (text ? JSON.parse(text) : {}) as Record<string, string> };
  }

  /** An approved connection with a code that was not exchanged yet. */
  async function approved() {
    const { provider } = oauth;
    const grant = new provider.Grant({ accountId: USER, clientId: CLIENT });
    grant.addOIDCScope('mcp');
    grant.addResourceScope(RESOURCE, 'mcp');
    const grantId = await grant.save();
    db.connect({
      id: `connection-${grantId}`,
      grantId,
      userId: USER,
      clientId: CLIENT,
      redirectHost: 'app.example',
      allowWrite: false,
      revokedAt: null,
      expiresAt: new Date(Date.now() + GRANT_TTL * 1000),
      lastUsedAt: null,
    });
    const verifier = randomBytes(32).toString('base64url');
    const client = (await provider.Client.find(CLIENT))!;
    const code = await new provider.AuthorizationCode({
      accountId: USER,
      client,
      grantId,
      gty: 'authorization_code',
      scope: 'mcp',
      resource: RESOURCE,
      redirectUri: REDIRECT,
      codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
      codeChallengeMethod: 'S256',
      expiresWithSession: false,
    } as never).save();
    const exchange = () =>
      post('/token', {
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: REDIRECT,
        resource: RESOURCE,
      });
    return { grantId, exchange };
  }
  const refresh = (token: string) =>
    post('/token', { grant_type: 'refresh_token', refresh_token: token, resource: RESOURCE });

  async function usable(accessToken: string): Promise<boolean> {
    const req = { headers: { authorization: `Bearer ${accessToken}` }, ip: '203.0.113.9', socket: {} };
    const res = { setHeader: () => undefined, removeHeader: () => undefined };
    const ctx = { switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }) };
    return guard.canActivate(ctx as never).catch(() => false);
  }
  const reasons = () =>
    audit.logWithClient.mock.calls.map(([, e]) => (e as { after: { reason: string } }).after.reason);

  /** Hold the first token save only. */
  function holdWinner() {
    const save = gate();
    let first = true;
    db.hooks.beforeSave = async (kind) => {
      if (kind !== 'AccessToken' || !first) return;
      first = false;
      await save.wait();
    };
    return save;
  }

  /** A request that ends nothing; anything already answered was sent before it returns. */
  const barrier = async () => {
    await (await fetch(`${base}/api/v1/oauth/.well-known/openid-configuration`)).text();
  };

  it('a replayed code is not answered until the connection is revoked', async () => {
    const { grantId, exchange } = await approved();
    const save = holdWinner();
    const mark = gate();
    db.hooks.beforeMark = mark.wait;

    // The first exchange has consumed the code and is about to store its
    // access token; the second one finds the code consumed.
    const winner = exchange();
    await save.reached;
    const loser = exchange();
    await mark.reached;

    // The grant is being ended; now the first exchange stores its tokens.
    save.release();
    const won = await winner;
    const answered = [...answers];
    const usableAfterReplayAnswer = answered.includes(400) && (await usable(won.json.access_token!));

    mark.release();
    expect((await loser).json.error).toBe('invalid_grant');
    expect({ answered, usableAfterReplayAnswer }).toEqual({ answered: [200], usableAfterReplayAnswer: false });
    expect(await usable(won.json.access_token!)).toBe(false);
    expect((await refresh(won.json.refresh_token!)).status).toBe(400);
    expect(db.kindsOf(grantId)).toEqual([]);
    expect(reasons()).toEqual(['token_reuse']);
  });

  it('a token stored after the connection was revoked is never accepted', async () => {
    const { grantId, exchange } = await approved();
    const save = holdWinner();
    const winner = exchange();
    await save.reached;
    expect((await exchange()).json.error).toBe('invalid_grant');
    expect(db.connectionOf(grantId).revokedAt).not.toBeNull();

    save.release();
    const won = await winner;
    expect(await usable(won.json.access_token!)).toBe(false);
    expect((await refresh(won.json.refresh_token!)).status).toBe(400);
    expect(reasons()).toEqual(['token_reuse']);
  });

  it.each(['mark', 'audit'] as const)('a revocation that fails (%s) fails the request and is logged', async (stage) => {
    const { grantId, exchange } = await approved();
    const failure = new Error('database unavailable');
    if (stage === 'mark') {
      db.hooks.beforeMark = async () => {
        throw failure;
      };
    } else {
      audit.logWithClient.mockRejectedValue(failure);
    }
    const save = holdWinner();
    const winner = exchange();
    await save.reached;
    const lost = await exchange();
    expect(lost).toMatchObject({ status: 500, json: { error: 'server_error' } });
    expect(JSON.stringify(lost.json)).not.toContain('database');
    expect(logged).toHaveBeenCalledWith('Could not mark connection revoked: database unavailable');
    expect(db.connectionOf(grantId).revokedAt).toBeNull();

    // What remains: the grant is gone, so nothing can be refreshed, but an
    // access token stored late works until it expires.
    save.release();
    const won = await winner;
    expect(db.kindsOf(grantId)).not.toContain('Grant');
    expect((await refresh(won.json.refresh_token!)).status).toBe(400);
    expect(await usable(won.json.access_token!)).toBe(true);
  });

  it('a replayed refresh token is not answered until the connection is revoked', async () => {
    const { grantId, exchange } = await approved();
    const tokens = (await exchange()).json;
    const rotated = (await refresh(tokens.refresh_token!)).json;
    expect(await usable(rotated.access_token!)).toBe(true);

    const mark = gate();
    db.hooks.beforeMark = mark.wait;
    answers.length = 0;
    const replay = refresh(tokens.refresh_token!);
    await mark.reached;
    await barrier();
    const answered = [...answers];
    mark.release();

    expect((await replay).json.error).toBe('invalid_grant');
    expect(answered).toEqual([]);
    expect(await usable(rotated.access_token!)).toBe(false);
    expect(db.kindsOf(grantId)).toEqual([]);
    expect(reasons()).toEqual(['token_reuse']);
  });

  it('two revocations that both found the connection live write one audit row', async () => {
    const { grantId, exchange } = await approved();
    await exchange();
    const both = deferred();
    let waiting = 0;
    db.hooks.beforeMark = async () => {
      waiting += 1;
      if (waiting === 2) both.resolve();
      await both.promise;
    };
    const grant = (await oauth.provider.Grant.find(grantId))!;
    await Promise.all([grant.destroy(), grant.destroy()]);
    // Outside a provider request there is no route.
    expect(reasons()).toEqual(['grant_revoked']);
  });

  it.each(['access_token', 'refresh_token'] as const)('the app revoking its %s is recorded as client_revoked', async (kind) => {
    const { grantId, exchange } = await approved();
    const tokens = (await exchange()).json;
    expect((await post('/token/revocation', { token: tokens[kind]! })).status).toBe(200);
    expect(db.connectionOf(grantId).revokedAt).not.toBeNull();
    expect(await usable(tokens.access_token!)).toBe(false);
    expect(db.kindsOf(grantId)).toEqual([]);
    expect(reasons()).toEqual(['client_revoked']);
  });

  it('a revocation request that fails is an error, not a 200', async () => {
    const { exchange } = await approved();
    const tokens = (await exchange()).json;
    db.hooks.beforeMark = async () => {
      throw new Error('database unavailable');
    };
    expect((await post('/token/revocation', { token: tokens.refresh_token! })).status).toBe(500);
    expect(await usable(tokens.access_token!)).toBe(false);
  });

  it('a policy that keeps the grant keeps the connection', async () => {
    type Internals = { configuration(errors: unknown, currentRoute: () => string | undefined): Configuration };
    const proto = OAuthProviderService.prototype as unknown as Internals;
    const original = proto.configuration;
    jest.spyOn(proto, 'configuration').mockImplementation(function (this: Internals, errors, currentRoute) {
      return { ...original.call(this, errors, currentRoute), revokeGrantPolicy: () => false };
    });
    await stop();
    await start();

    const { grantId, exchange } = await approved();
    const tokens = (await exchange()).json;
    expect((await post('/token/revocation', { token: tokens.access_token! })).status).toBe(200);
    expect(await usable(tokens.access_token!)).toBe(false);
    expect(db.connectionOf(grantId).revokedAt).toBeNull();
    expect(db.kindsOf(grantId)).toEqual(['Grant']);
    expect(reasons()).toEqual([]);
  });
});
