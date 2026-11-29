import { generateKeyPairSync } from 'node:crypto';
import { BadRequestException, ConflictException } from '@nestjs/common';
import type { AuthedUser } from '../common/current-user.decorator.js';
import {
  resetEgressGuardForTests,
  setDefaultFetchForTests,
  setDefaultResolveForTests,
} from '../common/egress/safe-fetch.js';
import type { UpdateSsoSettingsInput } from '@weavestream/shared';
import { exportJWK, generateKeyPair } from 'jose';
import { SsoSettingsService } from './sso-settings.service.js';

const TENANT = '11111111-2222-3333-4444-555555555555';
const ISSUER = `https://login.example.test/${TENANT}/v2.0`;
const ACTOR = { id: 'admin-1' } as AuthedUser;
const META = { ip: '203.0.113.7', userAgent: 'jest' };
// Fictional placeholders (do not "fix" into real-looking credentials).
const SECRET_A = 'placeholder-secret-A';
const SECRET_B = 'placeholder-secret-B';

type Row = Record<string, unknown>;
type FormInput = Omit<UpdateSsoSettingsInput, 'expectedUpdatedAt'> & { expectedUpdatedAt?: string | null };

const EMPTY: Row = {
  enabled: false,
  providerName: 'Single sign-on',
  issuer: null,
  clientId: null,
  clientSecretCiphertext: null,
  scopes: 'openid profile email',
  allowedTenantId: null,
  linkByEmail: false,
  autoProvision: false,
  trustIdpMfa: false,
  localLoginEnabled: true,
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  updatedBy: null,
};

const COMPLETE: Row = {
  ...EMPTY,
  enabled: true,
  issuer: ISSUER,
  clientId: 'client-id',
  clientSecretCiphertext: `enc(${SECRET_A})`,
};

function make(
  opts: { row?: Row | null; envManaged?: boolean; superAdmins?: number; envValues?: Row; sameOrigin?: boolean } = {},
) {
  let state: Row | null = opts.row === undefined ? null : opts.row;
  const log = jest.fn(async (_entry: unknown) => undefined);
  const audit = { log, logWithClient: jest.fn(async (_tx: unknown, entry: unknown) => log(entry)) };
  const prisma = {
    ssoSetting: {
      findUnique: jest.fn(async () => state),
      update: jest.fn(async ({ data }: { data: Row }) => {
        if (!state) throw Object.assign(new Error('not found'), { code: 'P2025' });
        // Like Prisma's @updatedAt: an explicit value wins.
        state = { ...state, ...data, updatedAt: (data['updatedAt'] as Date | undefined) ?? new Date(Date.now()) };
        return state;
      }),
      create: jest.fn(async ({ data }: { data: Row }) => {
        if (state) throw Object.assign(new Error('unique'), { code: 'P2002' });
        state = { ...data, updatedAt: new Date() };
        return state;
      }),
    },
    userIdentity: { count: jest.fn(async () => opts.superAdmins ?? 0) },
    $queryRaw: jest.fn(async () => []),
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => {
      // Roll back on a throw: the row and the audit entries return to what they were.
      const saved = state;
      const audited = audit.log.mock.calls.length;
      try {
        return await fn(tx);
      } catch (err) {
        state = saved;
        audit.log.mock.calls.splice(audited);
        throw err;
      }
    }),
  };
  // The transaction client: the same delegates, but its own identity count,
  // so a query on the root client (another pooled connection) shows up.
  const tx = { ...prisma, userIdentity: { count: jest.fn(async () => opts.superAdmins ?? 0) } };
  const crypto = {
    encrypt: jest.fn((v: string) => `enc(${v})`),
    // A blob under a retired key reads `old(...)`: re-wrapped on save. `dead(...)` no key can read.
    reencryptIfStale: jest.fn((blob: string) => {
      if (blob.startsWith('dead(')) throw new Error('no key');
      return { blob: blob.replace(/^old\(/, 'enc('), rotated: blob.startsWith('old(') };
    }),
    // `bad(...)` carries the active key id, so re-wrap leaves it alone, but it does not open.
    decrypt: jest.fn((blob: string) => {
      if (blob.startsWith('dead(') || blob.startsWith('bad(')) throw new Error('no key');
      return 'plain';
    }),
  };
  const config = {
    envManaged: opts.envManaged ?? false,
    envKeysSet: jest.fn(() => (opts.envManaged ? ['SSO_OIDC_ISSUER', 'SSO_OIDC_CLIENT_SECRET'] : [])),
    callbackUrl: jest.fn(() => 'https://wiki.example.test/api/v1/auth/sso/callback'),
    sameOrigin: jest.fn(() => opts.sameOrigin ?? true),
    invalidate: jest.fn(),
    decryptSecret: jest.fn((blob: string | null) => (blob && !blob.startsWith('dead(') ? 'plain' : null)),
    get: jest.fn(async () => ({
      source: opts.envManaged ? 'env' : 'database',
      enabled: true,
      providerName: 'Env IdP',
      issuer: ISSUER,
      clientId: 'env-client',
      clientSecret: 'env-secret-placeholder',
      scopes: 'openid',
      allowedTenantId: undefined,
      linkByEmail: false,
      autoProvision: false,
      trustIdpMfa: false,
      localLoginEnabled: true,
      ...opts.envValues,
    })),
  };
  const svc = new SsoSettingsService(prisma as never, audit as never, crypto as never, config as never);
  // Saves come from a form that loaded the current revision, unless a test
  // says otherwise.
  const api = {
    get: () => svc.get(),
    test: (...args: Parameters<SsoSettingsService['test']>) => svc.test(...args),
    update: (actor: AuthedUser, input: FormInput, meta: typeof META) =>
      svc.update(
        actor,
        {
          ...input,
          expectedUpdatedAt:
            input.expectedUpdatedAt !== undefined
              ? input.expectedUpdatedAt
              : state?.['updatedAt']
                ? (state['updatedAt'] as Date).toISOString()
                : null,
        },
        meta,
      ),
  };
  return {
    svc: api,
    prisma,
    tx,
    audit,
    crypto,
    config,
    row: () => state,
    /** Another administrator's save, committed outside this service. */
    setRow: (r: Row) => {
      state = r;
    },
  };
}

const auditAfter = (m: ReturnType<typeof make>) =>
  (m.audit.log.mock.calls as unknown as Array<[{ action: string; after: Row }]>)[0]![0];

describe('SsoSettingsService.get', () => {
  it('returns defaults (SSO off) when nothing is saved, as the database source', async () => {
    const dto = await make().svc.get();
    expect(dto).toMatchObject({
      source: 'database',
      enabled: false,
      clientSecretSet: false,
      issuer: null,
      callbackUrl: 'https://wiki.example.test/api/v1/auth/sso/callback',
    });
  });

  it('reports clientSecretSet but never the secret or the ciphertext', async () => {
    const dto = await make({ row: COMPLETE }).svc.get();
    expect(dto.clientSecretSet).toBe(true);
    const json = JSON.stringify(dto);
    expect(json).not.toContain(SECRET_A);
    expect(json).not.toContain('enc(');
    expect(Object.keys(dto)).not.toContain('clientSecret');
  });

  it('in env mode reports source env, the env key NAMES, and no secret', async () => {
    const dto = await make({ envManaged: true, row: COMPLETE }).svc.get();
    expect(dto).toMatchObject({
      source: 'env',
      envKeysSet: ['SSO_OIDC_ISSUER', 'SSO_OIDC_CLIENT_SECRET'],
      clientSecretSet: true,
      clientId: 'env-client',
    });
    expect(JSON.stringify(dto)).not.toContain('env-secret-placeholder');
  });
});

describe('SsoSettingsService.update', () => {
  it('refuses to write while the environment manages SSO (409), touching nothing', async () => {
    const m = make({ envManaged: true });
    await expect(m.svc.update(ACTOR, { enabled: false }, META)).rejects.toBeInstanceOf(ConflictException);
    expect(m.prisma.ssoSetting.update).not.toHaveBeenCalled();
    expect(m.audit.log).not.toHaveBeenCalled();
  });

  it('saves a complete configuration, encrypting the secret, then invalidates the cache', async () => {
    const m = make();
    const dto = await m.svc.update(
      ACTOR,
      { enabled: true, issuer: ISSUER, clientId: 'client-id', clientSecret: SECRET_A, allowedTenantId: TENANT },
      META,
    );
    expect(m.crypto.encrypt).toHaveBeenCalledWith(SECRET_A, 'sso-settings:singleton:client-secret');
    expect(m.row()).toMatchObject({ clientSecretCiphertext: `enc(${SECRET_A})`, updatedBy: 'admin-1' });
    expect(m.config.invalidate).toHaveBeenCalled();
    expect(dto).toMatchObject({ enabled: true, clientSecretSet: true });
    expect(JSON.stringify(dto)).not.toContain(SECRET_A);
  });

  it('keeps the stored secret when clientSecret is omitted', async () => {
    const m = make({ row: COMPLETE });
    await m.svc.update(ACTOR, { providerName: 'Contoso' }, META);
    expect(m.crypto.encrypt).not.toHaveBeenCalled();
    expect(m.row()?.['clientSecretCiphertext']).toBe(`enc(${SECRET_A})`);
    expect(auditAfter(m).after).toEqual({ changedFields: ['providerName'], clientSecret: 'unchanged' });
  });

  it('replaces the secret when a new one is sent', async () => {
    const m = make({ row: COMPLETE });
    await m.svc.update(ACTOR, { clientSecret: SECRET_B }, META);
    expect(m.row()?.['clientSecretCiphertext']).toBe(`enc(${SECRET_B})`);
    expect(auditAfter(m).after).toEqual({ changedFields: ['clientSecret'], clientSecret: 'set' });
  });

  it('clears the secret on an explicit clear, and a draft (not enabled) may then be saved', async () => {
    const m = make({ row: COMPLETE });
    await m.svc.update(ACTOR, { enabled: false, clearClientSecret: true }, META);
    expect(m.row()?.['clientSecretCiphertext']).toBeNull();
    expect(auditAfter(m).after).toMatchObject({ clientSecret: 'cleared' });
  });

  it('refuses clearing the secret while SSO stays enabled', async () => {
    const m = make({ row: COMPLETE });
    await expect(m.svc.update(ACTOR, { clearClientSecret: true }, META)).rejects.toThrow(/Client secret is required/);
    expect(m.prisma.ssoSetting.update).not.toHaveBeenCalled();
  });

  it.each([
    ['missing issuer', { enabled: true, clientId: 'c', clientSecret: SECRET_A }, /Issuer URL must be an absolute URL/],
    ['missing client id', { enabled: true, issuer: ISSUER, clientSecret: SECRET_A }, /Client ID is required/],
    ['missing secret', { enabled: true, issuer: ISSUER, clientId: 'c' }, /Client secret is required/],
    ['http issuer', { enabled: true, issuer: 'http://idp.example.test', clientId: 'c', clientSecret: SECRET_A }, /must use https/],
    ['/common issuer', { enabled: true, issuer: 'https://login.microsoftonline.com/common/v2.0', clientId: 'c', clientSecret: SECRET_A }, /multi-tenant/],
    ['/organizations issuer', { enabled: true, issuer: 'https://login.microsoftonline.com/organizations/v2.0', clientId: 'c', clientSecret: SECRET_A }, /multi-tenant/],
    ['/consumers issuer', { enabled: true, issuer: 'https://login.microsoftonline.com/consumers/v2.0', clientId: 'c', clientSecret: SECRET_A }, /multi-tenant/],
    ['consumers tenant GUID', { enabled: true, issuer: 'https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0', clientId: 'c', clientSecret: SECRET_A }, /multi-tenant/],
    ['bad tenant id', { enabled: true, issuer: ISSUER, clientId: 'c', clientSecret: SECRET_A, allowedTenantId: 'contoso' }, /Allowed tenant ID must be a tenant id/],
    ['scopes without openid', { enabled: true, issuer: ISSUER, clientId: 'c', clientSecret: SECRET_A, scopes: 'profile email' }, /Scopes must include openid/],
  ])('refuses enabling with %s (400)', async (_n, input, message) => {
    const m = make();
    const err = await m.svc.update(ACTOR, input as never, META).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as Error).message).toMatch(message);
    expect(m.prisma.ssoSetting.update).not.toHaveBeenCalled();
    expect(m.audit.log).not.toHaveBeenCalled();
  });

  it('allows an incomplete draft while SSO is off, but still refuses a bad issuer in it', async () => {
    const ok = make();
    await expect(ok.svc.update(ACTOR, { providerName: 'Contoso' }, META)).resolves.toBeDefined();
    const bad = make();
    await expect(bad.svc.update(ACTOR, { issuer: 'http://idp.example.test' }, META)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  describe('revision and atomicity', () => {
    it('refuses a save from a form that loaded an older revision (409) and writes nothing', async () => {
      const m = make({ row: COMPLETE });
      const err = await m.svc
        .update(ACTOR, { trustIdpMfa: true, expectedUpdatedAt: '2025-12-31T00:00:00.000Z' }, META)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as Error).message).toMatch(/Another administrator changed/);
      expect(m.prisma.ssoSetting.update).not.toHaveBeenCalled();
      expect(m.audit.log).not.toHaveBeenCalled();
      expect(m.config.invalidate).not.toHaveBeenCalled();
    });

    it('refuses a first save when another administrator saved first', async () => {
      const m = make({ row: COMPLETE });
      await expect(
        m.svc.update(ACTOR, { providerName: 'Contoso', expectedUpdatedAt: null }, META),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('locks the row and writes the setting and its audit row in one transaction', async () => {
      const m = make({ row: COMPLETE });
      await m.svc.update(ACTOR, { providerName: 'Contoso' }, META);
      expect(m.prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(m.prisma.$queryRaw).toHaveBeenCalledTimes(1);
      expect(m.audit.logWithClient).toHaveBeenCalledWith(m.tx, expect.objectContaining({ action: 'settings.sso.change' }));
    });

    it('gives every save a new revision, even two in the same millisecond', async () => {
      const m = make({ row: COMPLETE });
      const now = jest.spyOn(Date, 'now').mockReturnValue(new Date('2026-01-01T00:00:00Z').getTime());
      try {
        const first = await m.svc.update(ACTOR, { providerName: 'One' }, META);
        const second = await m.svc.update(ACTOR, { providerName: 'Two' }, META);
        expect(first.updatedAt).not.toBe((COMPLETE['updatedAt'] as Date).toISOString());
        expect(second.updatedAt).not.toBe(first.updatedAt);
        // A form that loaded the first save is now stale.
        await expect(
          m.svc.update(ACTOR, { providerName: 'Three', expectedUpdatedAt: first.updatedAt }, META),
        ).rejects.toBeInstanceOf(ConflictException);
      } finally {
        now.mockRestore();
      }
    });

    it('answers with the revision this save wrote, not a later save by someone else', async () => {
      const m = make({ row: COMPLETE });
      m.config.invalidate.mockImplementationOnce(() => {
        // Another administrator commits right after this save.
        m.setRow({ ...m.row()!, providerName: 'Theirs', updatedAt: new Date('2030-01-01T00:00:00Z') });
      });
      const out = await m.svc.update(ACTOR, { providerName: 'Mine' }, META);
      expect(out.providerName).toBe('Mine');
      expect(out.updatedAt).not.toBe('2030-01-01T00:00:00.000Z');
    });

    it('maps a concurrent first insert (P2002) to 409 and does not invalidate the cache', async () => {
      const m = make();
      m.prisma.ssoSetting.create.mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2002' }));
      await expect(m.svc.update(ACTOR, { providerName: 'Contoso' }, META)).rejects.toBeInstanceOf(ConflictException);
      expect(m.config.invalidate).not.toHaveBeenCalled();
      expect(m.audit.log).not.toHaveBeenCalled();
    });

    it('rolls the setting back when the audit write fails', async () => {
      const m = make({ row: COMPLETE });
      m.audit.logWithClient.mockRejectedValueOnce(new Error('audit down'));
      await expect(m.svc.update(ACTOR, { providerName: 'Contoso' }, META)).rejects.toThrow('audit down');
      expect(m.row()?.['providerName']).toBe('Single sign-on');
      expect(m.config.invalidate).not.toHaveBeenCalled();
    });
  });

  describe('key rotation', () => {
    it('re-wraps a kept secret under the current key on any save', async () => {
      const m = make({ row: { ...COMPLETE, clientSecretCiphertext: `old(${SECRET_A})` } });
      await m.svc.update(ACTOR, { providerName: 'Contoso' }, META);
      expect(m.row()?.['clientSecretCiphertext']).toBe(`enc(${SECRET_A})`);
      expect(auditAfter(m).after).toMatchObject({ clientSecret: 'unchanged' });
    });

    it('reports an unreadable secret as not set, and drops it on the next save', async () => {
      const m = make({ row: { ...COMPLETE, enabled: false, clientSecretCiphertext: `dead(${SECRET_A})` } });
      expect((await m.svc.get()).clientSecretSet).toBe(false);
      await m.svc.update(ACTOR, { providerName: 'Contoso' }, META);
      expect(m.row()?.['clientSecretCiphertext']).toBeNull();
      expect(auditAfter(m).after).toMatchObject({ clientSecret: 'cleared' });
    });

    it('refuses to keep SSO enabled on a secret under the active key that does not open', async () => {
      const m = make({ row: { ...COMPLETE, clientSecretCiphertext: `bad(${SECRET_A})` } });
      await expect(m.svc.update(ACTOR, { providerName: 'Contoso' }, META)).rejects.toThrow(/Client secret is required/);
      expect(m.crypto.decrypt).toHaveBeenCalledWith(`bad(${SECRET_A})`, expect.any(String));
    });

    it('refuses to keep SSO enabled on an unreadable secret', async () => {
      const m = make({ row: { ...COMPLETE, clientSecretCiphertext: `dead(${SECRET_A})` } });
      await expect(m.svc.update(ACTOR, { providerName: 'Contoso' }, META)).rejects.toThrow(/Client secret is required/);
    });
  });

  describe('provider change', () => {
    it.each([
      ['issuer', { issuer: `https://login.example.test/${TENANT.replace('1111', '2222')}/v2.0`, enabled: false }],
      ['client id', { clientId: 'other-client', enabled: false }],
    ])('drops the stored secret when the %s changes without a new one', async (_n, input) => {
      const m = make({ row: COMPLETE });
      await m.svc.update(ACTOR, input as never, META);
      expect(m.row()?.['clientSecretCiphertext']).toBeNull();
      expect(auditAfter(m).after).toMatchObject({ clientSecret: 'cleared' });
    });

    it('refuses a provider change while enabled unless a new secret comes with it', async () => {
      const m = make({ row: COMPLETE });
      await expect(m.svc.update(ACTOR, { clientId: 'other-client' }, META)).rejects.toThrow(
        /Client secret is required/,
      );
      expect(m.row()?.['clientSecretCiphertext']).toBe(`enc(${SECRET_A})`);
    });

    it('accepts a provider change that brings a new secret', async () => {
      const m = make({ row: COMPLETE });
      await m.svc.update(ACTOR, { clientId: 'other-client', clientSecret: SECRET_B }, META);
      expect(m.row()?.['clientSecretCiphertext']).toBe(`enc(${SECRET_B})`);
    });
  });

  describe('lock-out guard', () => {
    it('refuses localLoginEnabled=false with no linked active SUPER_ADMIN at the issuer (409)', async () => {
      const m = make({ row: COMPLETE, superAdmins: 0 });
      const err = await m.svc.update(ACTOR, { localLoginEnabled: false }, META).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as Error).message).toMatch(/no active super admin has linked/);
      // On the transaction's connection, never the root client.
      expect(m.tx.userIdentity.count).toHaveBeenCalledWith({
        where: { issuer: ISSUER, user: { role: 'SUPER_ADMIN', isActive: true } },
      });
      expect(m.prisma.userIdentity.count).not.toHaveBeenCalled();
      expect(m.prisma.ssoSetting.update).not.toHaveBeenCalled();
    });

    it('allows it once an active SUPER_ADMIN is linked at that issuer', async () => {
      const m = make({ row: COMPLETE, superAdmins: 1 });
      await m.svc.update(ACTOR, { localLoginEnabled: false }, META);
      expect(m.row()?.['localLoginEnabled']).toBe(false);
    });

    it('also guards a change of issuer while local login is already off', async () => {
      const m = make({ row: { ...COMPLETE, localLoginEnabled: false }, superAdmins: 0 });
      await expect(
        m.svc.update(
          ACTOR,
          { issuer: `https://login.example.test/${TENANT.replace('1111', '2222')}/v2.0`, clientSecret: SECRET_B },
          META,
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('does not apply while SSO is off (password login cannot be refused then)', async () => {
      const m = make({ row: EMPTY, superAdmins: 0 });
      await m.svc.update(ACTOR, { localLoginEnabled: false }, META);
      expect(m.tx.userIdentity.count).not.toHaveBeenCalled();
    });

    it('is not consulted when local login stays on', async () => {
      const m = make({ row: COMPLETE, superAdmins: 0 });
      await m.svc.update(ACTOR, { providerName: 'Contoso' }, META);
      expect(m.tx.userIdentity.count).not.toHaveBeenCalled();
    });
  });

  describe('audit', () => {
    it('records settings.sso.change with field NAMES only, never values or the secret', async () => {
      const m = make();
      await m.svc.update(
        ACTOR,
        { enabled: true, issuer: ISSUER, clientId: 'client-id-value', clientSecret: SECRET_A, scopes: 'openid email' },
        META,
      );
      const entry = auditAfter(m);
      expect(entry.action).toBe('settings.sso.change');
      expect(entry.after).toEqual({
        changedFields: ['enabled', 'issuer', 'clientId', 'scopes', 'clientSecret'],
        clientSecret: 'set',
      });
      const json = JSON.stringify(m.audit.log.mock.calls);
      for (const leaked of [SECRET_A, 'client-id-value', ISSUER, 'openid email', `enc(${SECRET_A})`]) {
        expect(json).not.toContain(leaked);
      }
      expect(m.audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ actorId: 'admin-1', entityType: 'SsoSetting', ip: META.ip, userAgent: META.userAgent }),
      );
    });

    it('lists only fields that actually changed', async () => {
      const m = make({ row: COMPLETE });
      await m.svc.update(ACTOR, { enabled: true, providerName: 'Contoso' }, META);
      expect(auditAfter(m).after).toMatchObject({ changedFields: ['providerName'] });
    });
  });
});

describe('SsoSettingsService.test', () => {
  const DISCOVERY = {
    issuer: ISSUER,
    authorization_endpoint: 'https://login.example.test/authorize',
    token_endpoint: 'https://login.example.test/token',
    jwks_uri: 'https://login.example.test/keys',
  };
  // Real public keys: the test imports keys the way token verification does.
  let RSA_KEY: Record<string, unknown> = {};
  let EC_KEY: Record<string, unknown> = {};
  let SMALL_RSA_KEY: Record<string, unknown> = {};
  beforeAll(async () => {
    // jose will not make one this small, so node:crypto does.
    SMALL_RSA_KEY = {
      ...(generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ format: 'jwk' }) as object),
      use: 'sig',
    };
    RSA_KEY = { ...(await exportJWK((await generateKeyPair('RS256')).publicKey)), kid: 'k1', use: 'sig' };
    EC_KEY = { ...(await exportJWK((await generateKeyPair('ES256')).publicKey)), alg: 'ES256' };
  });
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  const calls: string[] = [];
  function scripted(routes: Record<string, () => Response>) {
    calls.length = 0;
    setDefaultResolveForTests(async () => ['93.184.216.34']);
    setDefaultFetchForTests((async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      // A token endpoint refuses the probe's bare GET; any answer counts as reachable.
      const all = { '/token': () => new Response(null, { status: 405 }), ...routes };
      const hit = Object.entries(all).find(([suffix]) => url.endsWith(suffix));
      if (!hit) throw new Error(`unexpected fetch ${url}`);
      return hit[1]();
    }) as typeof fetch);
  }
  afterEach(() => resetEgressGuardForTests());

  it('reports the endpoints found, issuer match, jwks reachable, and shows (not checks) the callback URL', async () => {
    scripted({
      '/.well-known/openid-configuration': () => json(DISCOVERY),
      '/keys': () => json({ keys: [RSA_KEY] }),
    });
    const m = make();
    const r = await m.svc.test(ACTOR, META, { issuer: ISSUER });
    expect(r).toMatchObject({
      ok: true,
      issuer: ISSUER,
      discoveryReachable: true,
      issuerMatches: true,
      authorizationEndpoint: DISCOVERY.authorization_endpoint,
      tokenEndpoint: DISCOVERY.token_endpoint,
      jwksUri: DISCOVERY.jwks_uri,
      jwksReachable: true,
      callbackUrl: 'https://wiki.example.test/api/v1/auth/sso/callback',
    });
    expect(calls[0]).toBe(`${ISSUER}/.well-known/openid-configuration`);
  });

  it('trims trailing slashes from the issuer when building the discovery URL', async () => {
    scripted({ '/.well-known/openid-configuration': () => json({ hello: 'world' }) });
    await make().svc.test(ACTOR, META, { issuer: `${ISSUER}///` });
    expect(calls[0]).toBe(`${ISSUER}/.well-known/openid-configuration`);
  });

  it('builds the discovery URL quickly for an issuer with a long run of slashes', async () => {
    const issuer = `https://login.example.test/${'/'.repeat(50_000)}x`;
    scripted({ '/.well-known/openid-configuration': () => json({ hello: 'world' }) });
    const started = Date.now();
    await make().svc.test(ACTOR, META, { issuer }).catch(() => undefined);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(calls[0]).toBe(`${issuer}/.well-known/openid-configuration`);
  });

  it('tests the saved issuer when none is supplied', async () => {
    scripted({
      '/.well-known/openid-configuration': () => json(DISCOVERY),
      '/keys': () => json({ keys: [RSA_KEY] }),
    });
    const r = await make({ row: COMPLETE }).svc.test(ACTOR, META, {});
    expect(r.ok).toBe(true);
  });

  it('fails when the discovery document names a different issuer', async () => {
    scripted({ '/.well-known/openid-configuration': () => json({ ...DISCOVERY, issuer: 'https://evil.example.test/' }) });
    const r = await make().svc.test(ACTOR, META, { issuer: ISSUER });
    expect(r).toMatchObject({ ok: false, issuerMatches: false, discoveryReachable: true });
    expect(r.message).toMatch(/different issuer/);
  });

  it('fails when the key set is unreachable', async () => {
    scripted({
      '/.well-known/openid-configuration': () => json(DISCOVERY),
      '/keys': () => json({}, 500),
    });
    const r = await make().svc.test(ACTOR, META, { issuer: ISSUER });
    expect(r).toMatchObject({ ok: false, issuerMatches: true, jwksReachable: false });
  });

  it.each([
    ['an empty key', () => [{}]],
    ['a symmetric key', () => [{ kty: 'oct', k: 'c2VjcmV0' }]],
    ['a symmetric key that names an RSA algorithm', () => [{ kty: 'oct', k: 'c2VjcmV0', alg: 'RS256' }]],
    ['an RSA key that names an EC algorithm', () => [{ ...RSA_KEY, alg: 'ES256' }]],
    ['an RSA key below 2048 bits, which token verification refuses', () => [SMALL_RSA_KEY]],
    ['an encryption key', () => [{ ...RSA_KEY, use: 'enc' }]],
    ['a key not for verifying', () => [{ ...RSA_KEY, key_ops: ['encrypt'] }]],
    ['a disallowed algorithm', () => [{ ...RSA_KEY, alg: 'RS384' }]],
    ['an unsupported curve', () => [{ kty: 'EC', crv: 'P-521', x: 'x', y: 'y' }]],
  ])('fails when the key set has only %s', async (_n, keys) => {
    scripted({
      '/.well-known/openid-configuration': () => json(DISCOVERY),
      '/keys': () => json({ keys: keys() }),
    });
    const r = await make().svc.test(ACTOR, META, { issuer: ISSUER });
    expect(r).toMatchObject({ ok: false, jwksReachable: false });
  });

  it('fails when the key set is served with a status other than 200, as sign-in does', async () => {
    scripted({
      '/.well-known/openid-configuration': () => json(DISCOVERY),
      '/keys': () => json({ keys: [RSA_KEY] }, 203),
    });
    expect(await make().svc.test(ACTOR, META, { issuer: ISSUER })).toMatchObject({ ok: false, jwksReachable: false });
  });

  it('fails when any key set entry is not an object, as sign-in rejects the whole set', async () => {
    scripted({
      '/.well-known/openid-configuration': () => json(DISCOVERY),
      '/keys': () => json({ keys: [RSA_KEY, null] }),
    });
    expect(await make().svc.test(ACTOR, META, { issuer: ISSUER })).toMatchObject({ ok: false, jwksReachable: false });
  });

  it('fails when this deployment cannot finish a sign-in (API and web on different origins)', async () => {
    scripted({
      '/.well-known/openid-configuration': () => json(DISCOVERY),
      '/keys': () => json({ keys: [RSA_KEY] }),
    });
    const r = await make({ sameOrigin: false }).svc.test(ACTOR, META, { issuer: ISSUER });
    expect(r).toMatchObject({ ok: false, discoveryReachable: true, jwksReachable: true });
    expect(r.message).toMatch(/different origins/);
  });

  it('fails when the token address is refused by the egress policy, and sends it no credentials', async () => {
    scripted({
      '/.well-known/openid-configuration': () =>
        json({ ...DISCOVERY, token_endpoint: 'https://token.example.test/token' }),
      '/keys': () => json({ keys: [RSA_KEY] }),
    });
    setDefaultResolveForTests(async (host: string) =>
      host === 'token.example.test' ? ['10.0.0.5'] : ['93.184.216.34'],
    );
    const r = await make().svc.test(ACTOR, META, { issuer: ISSUER });
    expect(r).toMatchObject({ ok: false, issuerMatches: true });
    expect(r.message).toMatch(/token address is not allowed/);
    expect(calls.some((u) => u.includes('token.example.test'))).toBe(false);
  });

  it('fails when the token address answers with a redirect, which sign-in does not follow', async () => {
    scripted({
      '/.well-known/openid-configuration': () => json(DISCOVERY),
      '/token': () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.test/token' } }),
      '/keys': () => json({ keys: [RSA_KEY] }),
    });
    const r = await make().svc.test(ACTOR, META, { issuer: ISSUER });
    expect(r).toMatchObject({ ok: false, issuerMatches: true });
    expect(r.message).toMatch(/answers with a redirect/);
    expect(calls.some((u) => u.includes('elsewhere.example.test'))).toBe(false);
  });

  it('reaches the token address with a bare GET and no credentials', async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    scripted({
      '/.well-known/openid-configuration': () => json(DISCOVERY),
      '/keys': () => json({ keys: [RSA_KEY] }),
    });
    setDefaultFetchForTests((async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      seen.push({ url, init });
      if (url.endsWith('/token')) return new Response(null, { status: 405 });
      if (url.endsWith('/keys')) return json({ keys: [RSA_KEY] });
      return json(DISCOVERY);
    }) as typeof fetch);
    expect((await make().svc.test(ACTOR, META, { issuer: ISSUER })).ok).toBe(true);
    const token = seen.find((c) => c.url.endsWith('/token'));
    expect(token?.init?.method).toBe('GET');
    expect(token?.init?.body).toBeUndefined();
  });

  it('accepts a P-256 signing key', async () => {
    scripted({
      '/.well-known/openid-configuration': () => json(DISCOVERY),
      '/keys': () => json({ keys: [EC_KEY] }),
    });
    expect((await make().svc.test(ACTOR, META, { issuer: ISSUER })).ok).toBe(true);
  });

  it('fails clearly on a non-OIDC answer and on an HTTP error', async () => {
    scripted({ '/.well-known/openid-configuration': () => json({ hello: 'world' }) });
    expect((await make().svc.test(ACTOR, META, { issuer: ISSUER })).message).toMatch(/did not return an OpenID/);
    scripted({ '/.well-known/openid-configuration': () => json({}, 404) });
    expect((await make().svc.test(ACTOR, META, { issuer: ISSUER })).message).toMatch(/HTTP 404/);
  });

  it.each([
    ['loopback', '127.0.0.1'],
    ['RFC1918', '10.0.0.5'],
    ['link-local / cloud metadata', '169.254.169.254'],
    ['IPv6 loopback', '::1'],
  ])('refuses an issuer that resolves to %s (SSRF) and never fetches', async (_n, ip) => {
    const fetchSpy = jest.fn();
    setDefaultResolveForTests(async () => [ip]);
    setDefaultFetchForTests(fetchSpy as never);
    const r = await make().svc.test(ACTOR, META, { issuer: ISSUER });
    expect(r.ok).toBe(false);
    expect(r.discoveryReachable).toBe(false);
    expect(r.message).toMatch(/not allowed/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reports an issuer whose name does not resolve as unreachable, not as refused', async () => {
    const fetchSpy = jest.fn();
    setDefaultResolveForTests(async () => {
      throw new Error('getaddrinfo ENOTFOUND');
    });
    setDefaultFetchForTests(fetchSpy as never);
    const r = await make().svc.test(ACTOR, META, { issuer: ISSUER });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/Could not reach the issuer/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses an issuer given as a private IP literal', async () => {
    const fetchSpy = jest.fn();
    setDefaultFetchForTests(fetchSpy as never);
    const r = await make().svc.test(ACTOR, META, { issuer: 'https://169.254.169.254/latest' });
    expect(r.ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('applies the shared issuer rules before any request (400)', async () => {
    const fetchSpy = jest.fn();
    setDefaultFetchForTests(fetchSpy as never);
    const m = make();
    await expect(m.svc.test(ACTOR, META, { issuer: 'http://idp.example.test' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      m.svc.test(ACTOR, META, { issuer: 'https://login.microsoftonline.com/common/v2.0' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('asks for an issuer when none is saved or supplied', async () => {
    const m = make({ envValues: { issuer: null } });
    await expect(m.svc.test(ACTOR, META, {})).rejects.toBeInstanceOf(BadRequestException);
  });

  it('in env mode tests the env issuer and refuses a supplied one', async () => {
    const m = make({ envManaged: true });
    await expect(m.svc.test(ACTOR, META, { issuer: ISSUER })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('audits the outcome flags and the issuer HOST only', async () => {
    scripted({
      '/.well-known/openid-configuration': () => json(DISCOVERY),
      '/keys': () => json({ keys: [RSA_KEY] }),
    });
    const m = make();
    await m.svc.test(ACTOR, META, { issuer: ISSUER });
    const entry = auditAfter(m);
    expect(entry.action).toBe('settings.sso.test');
    expect(entry.after).toEqual({
      issuerHost: 'login.example.test',
      ok: true,
      discoveryReachable: true,
      issuerMatches: true,
      jwksReachable: true,
      overrideUsed: true,
    });
    expect(JSON.stringify(m.audit.log.mock.calls)).not.toContain(TENANT);
  });
});
