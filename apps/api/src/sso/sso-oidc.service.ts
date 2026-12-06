import { createHash } from 'node:crypto';
import { stripTrailingSlashes } from '@weavestream/shared';
import { Injectable } from '@nestjs/common';
import { createRemoteJWKSet, customFetch, type JWTVerifyGetKey } from 'jose';
import { z } from 'zod';
import { safeFetch } from '../common/egress/safe-fetch.js';
import { verifyIdToken, type VerifiedIdToken } from './id-token.js';
import { SsoConfigService, SSO_CALLBACK_PATH, type SsoResolvedConfig } from './sso-config.service.js';

export { SSO_CALLBACK_PATH };

/** Fetch with the transport the config's source calls for (see `fetcherFor`). */
export type SsoFetcher = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Environment-configured SSO is operator-trusted (unchanged behaviour: the
 * global `fetch`, redirects refused). A database-configured issuer is typed
 * into a web form by an admin, so it is an SSRF input (CLAUDE.md section 3)
 * and every request goes through `safeFetch`: public addresses only, DNS
 * pinned, redirects not followed.
 */
export function fetcherFor(source: SsoResolvedConfig['source']): SsoFetcher {
  if (source === 'env') {
    return (url, init) => fetch(url, { ...init, redirect: 'error' });
  }
  // The caller's signal (jose's JWKS timeout, a request abort) is kept, and
  // the deadline covers the body: the host is admin-typed, so a server that
  // sends headers and then stalls must not hold the connection open.
  return (url, init) =>
    safeFetch(url, {
      ...init,
      redirect: 'manual',
      timeoutMs: HTTP_TIMEOUT_MS,
      timeoutCoversBody: true,
      signal: init.signal ?? null,
      maxResponseBytes: 1_048_576,
    });
}

export const HTTP_TIMEOUT_MS = 10_000;

/**
 * Release a response whose body will not be read. With a body deadline the
 * connection and its timer stay open until the body ends; cancelling ends it.
 */
export async function discardBody(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => {
    // Already closed or failed: nothing left to release.
  });
}
const METADATA_TTL_MS = 60 * 60 * 1000;

/** Failure talking to the identity provider. Carries a fixed reason, no body. */
export class SsoProviderError extends Error {
  constructor(readonly reason: 'discovery_failed' | 'token_exchange_failed') {
    super(reason);
    this.name = 'SsoProviderError';
  }
}

const endpoint = z.string().url();
export const metadataSchema = z.object({
  issuer: z.string().min(1),
  authorization_endpoint: endpoint,
  token_endpoint: endpoint,
  jwks_uri: endpoint,
});
export type OidcMetadata = z.infer<typeof metadataSchema>;

const tokenResponseSchema = z.object({ id_token: z.string().min(1) });

/**
 * Talks to the OIDC identity provider: discovery (cached), the authorization
 * URL, the code exchange and ID-token verification. Configuration comes from
 * `SsoConfigService` (environment, else the database); every endpoint the
 * provider advertises is held to https, and a database-configured issuer is
 * fetched through the SSRF guard (see `fetcherFor`).
 */
@Injectable()
export class SsoOidcService {
  private metadataCache: { key: string; value: OidcMetadata; expiresAt: number } | null = null;
  private metadataInflight: { key: string; promise: Promise<OidcMetadata> } | null = null;
  private jwks: { key: string; getKey: JWTVerifyGetKey } | null = null;

  constructor(private readonly config: SsoConfigService) {}

  async enabled(): Promise<boolean> {
    return (await this.config.get()).enabled;
  }

  /** Configured issuer, exactly as set (matched verbatim against `iss`). */
  async issuer(): Promise<string> {
    return (await this.requireConfigured()).issuer;
  }

  async issuerHost(): Promise<string> {
    try {
      return new URL(await this.issuer()).host;
    } catch {
      return 'invalid';
    }
  }

  /** The URL registered at the identity provider as the redirect URI. */
  redirectUri(): string {
    return this.config.callbackUrl();
  }

  /**
   * One frozen copy of the configuration, with a revision that names it. A
   * sign-in flow records the revision at its start and runs its exchange and
   * verification against one snapshot, so a settings change in between can
   * never mix two providers' endpoints, keys or client credentials.
   */
  async snapshot(opts: { fresh?: boolean } = {}): Promise<OidcSnapshot> {
    const c = await this.config.get(opts);
    const cfg = configuredFrom(c);
    const policy: SsoFlowPolicy = {
      trustIdpMfa: c.trustIdpMfa,
      linkByEmail: c.linkByEmail,
      autoProvision: c.autoProvision,
    };
    return { ...cfg, policy, revision: configRevision(cfg, policy) };
  }

  async metadata(snap?: ConfiguredOidc): Promise<OidcMetadata> {
    const cfg = snap ?? (await this.requireConfigured());
    // Keyed on the provider and the credentials, so a changed setting never
    // serves the old provider's endpoints, and new credentials are sent only
    // to a token endpoint discovered after they were saved (on every
    // instance, since each derives the key from the configuration it reads).
    const key = `${cfg.source}|${cfg.issuer}|${credentialDigest(cfg)}`;
    const now = Date.now();
    if (this.metadataCache && this.metadataCache.key === key && this.metadataCache.expiresAt > now) {
      return this.metadataCache.value;
    }
    // Concurrent logins share one discovery request.
    if (!this.metadataInflight || this.metadataInflight.key !== key) {
      const promise = this.fetchMetadata(cfg).finally(() => {
        if (this.metadataInflight?.key === key) this.metadataInflight = null;
      });
      this.metadataInflight = { key, promise };
    }
    const value = await this.metadataInflight.promise;
    this.metadataCache = { key, value, expiresAt: Date.now() + METADATA_TTL_MS };
    return value;
  }

  /**
   * Authorization request URL. `reauthenticate` is the step-up variant:
   * `prompt=login` forces a fresh credential entry and `max_age=0` demands a
   * fresh `auth_time`.
   */
  async authorizationUrl(params: {
    state: string;
    nonce: string;
    challenge: string;
    reauthenticate: boolean;
    /** Self-service linking: let the person choose which provider account to bind. */
    selectAccount?: boolean;
  }, snap?: OidcSnapshot): Promise<string> {
    const cfg = snap ?? (await this.requireConfigured());
    const meta = await this.metadata(cfg);
    const url = new URL(meta.authorization_endpoint);
    const q = url.searchParams;
    q.set('client_id', cfg.clientId);
    q.set('response_type', 'code');
    q.set('redirect_uri', this.redirectUri());
    q.set('scope', cfg.scopes);
    q.set('state', params.state);
    q.set('nonce', params.nonce);
    q.set('code_challenge', params.challenge);
    q.set('code_challenge_method', 'S256');
    q.set('response_mode', 'query');
    if (params.reauthenticate) {
      q.set('prompt', 'login');
      q.set('max_age', '0');
    } else if (params.selectAccount) {
      q.set('prompt', 'select_account');
    }
    return url.toString();
  }

  /** Exchange the authorization code (with the PKCE verifier) for an ID token. */
  async exchangeCode(code: string, verifier: string, snap?: OidcSnapshot): Promise<string> {
    const cfg = snap ?? (await this.requireConfigured());
    const meta = await this.metadata(cfg);
    let body: unknown;
    try {
      const res = await fetcherFor(cfg.source)(meta.token_endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        // client_secret_post: what Entra accepts for a confidential web client.
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: this.redirectUri(),
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          code_verifier: verifier,
        }),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (!res.ok) {
        await discardBody(res);
        throw new SsoProviderError('token_exchange_failed');
      }
      body = await res.json();
    } catch (err) {
      if (err instanceof SsoProviderError) throw err;
      throw new SsoProviderError('token_exchange_failed');
    }
    const parsed = tokenResponseSchema.safeParse(body);
    if (!parsed.success) throw new SsoProviderError('token_exchange_failed');
    return parsed.data.id_token;
  }

  /** Verify an ID token against the issuer's keys. Throws `IdTokenError`. */
  async verifyIdToken(idToken: string, nonce: string, snap?: OidcSnapshot): Promise<VerifiedIdToken> {
    const cfg = snap ?? (await this.requireConfigured());
    const meta = await this.metadata(cfg);
    return verifyIdToken(idToken, this.keysFor(cfg, meta.jwks_uri), {
      issuer: cfg.issuer,
      clientId: cfg.clientId,
      nonce,
      allowedTenantId: cfg.allowedTenantId,
    });
  }

  /** One remote JWKS per source + URI: jose caches the keys and honours cooldowns. */
  private keysFor(cfg: ConfiguredOidc, jwksUri: string): JWTVerifyGetKey {
    const key = `${cfg.source}|${jwksUri}`;
    if (!this.jwks || this.jwks.key !== key) {
      const fetcher = fetcherFor(cfg.source);
      this.jwks = {
        key,
        getKey: createRemoteJWKSet(new URL(jwksUri), {
          timeoutDuration: HTTP_TIMEOUT_MS,
          cacheMaxAge: METADATA_TTL_MS,
          // The key set is fetched through the same guard as discovery.
          // jose's abort signal is forwarded so `timeoutDuration` applies.
          [customFetch]: (
            url: string,
            options: {
              headers: Headers | Record<string, string>;
              method: string;
              signal: AbortSignal;
            },
          ) =>
            fetcher(url, {
              method: options.method,
              headers: options.headers as RequestInit['headers'],
              signal: options.signal,
            }),
        }),
      };
    }
    return this.jwks.getKey;
  }

  private async fetchMetadata(cfg: ConfiguredOidc): Promise<OidcMetadata> {
    const url = `${stripTrailingSlashes(cfg.issuer)}/.well-known/openid-configuration`;
    try {
      const res = await fetcherFor(cfg.source)(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (!res.ok) {
        await discardBody(res);
        throw new SsoProviderError('discovery_failed');
      }
      const meta = metadataSchema.parse(await res.json());
      // The document must describe the issuer we asked about (OIDC Discovery
      // 4.3), or a hijacked or mistyped URL could substitute its own keys.
      if (meta.issuer !== cfg.issuer) throw new SsoProviderError('discovery_failed');
      for (const u of [meta.authorization_endpoint, meta.token_endpoint, meta.jwks_uri]) {
        if (!isAllowedEndpoint(u, cfg.issuer)) throw new SsoProviderError('discovery_failed');
      }
      return meta;
    } catch (err) {
      if (err instanceof SsoProviderError) throw err;
      throw new SsoProviderError('discovery_failed');
    }
  }

  private async requireConfigured(): Promise<ConfiguredOidc> {
    return configuredFrom(await this.config.get());
  }
}

function configuredFrom(c: SsoResolvedConfig): ConfiguredOidc {
  if (!c.enabled || !c.issuer || !c.clientId || !c.clientSecret) {
    throw new Error('Single sign-on is not configured');
  }
  return {
    source: c.source,
    issuer: c.issuer,
    clientId: c.clientId,
    clientSecret: c.clientSecret,
    scopes: c.scopes,
    allowedTenantId: c.allowedTenantId,
  };
}

/** The sign-in rules a flow is decided under, frozen with its provider. */
export interface SsoFlowPolicy {
  trustIdpMfa: boolean;
  linkByEmail: boolean;
  autoProvision: boolean;
}

/** Names the client credentials in a cache key. A digest, never the secret. */
function credentialDigest(cfg: ConfiguredOidc): string {
  return createHash('sha256').update(JSON.stringify([cfg.clientId, cfg.clientSecret])).digest('base64url').slice(0, 22);
}

/** A configuration snapshot plus the revision that names it (see `snapshot`). */
export type OidcSnapshot = ConfiguredOidc & { policy: SsoFlowPolicy; revision: string };

/**
 * Names a configuration: everything that decides which provider, client and
 * tenant a token comes from. A digest, not a secret, and never the secret.
 */
export function configRevision(cfg: ConfiguredOidc, policy: SsoFlowPolicy): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        cfg.source,
        cfg.issuer,
        cfg.clientId,
        cfg.allowedTenantId ?? null,
        cfg.scopes,
        policy.trustIdpMfa,
        policy.linkByEmail,
        policy.autoProvision,
      ]),
    )
    .digest('base64url')
    .slice(0, 22);
}

export interface ConfiguredOidc {
  source: SsoResolvedConfig['source'];
  issuer: string;
  clientId: string;
  clientSecret: string;
  scopes: string;
  allowedTenantId?: string;
}

/** https only; plain http solely for a loopback issuer in local development. */
export function isAllowedEndpoint(raw: string, issuerUrl: string): boolean {
  const u = new URL(raw);
  if (u.protocol === 'https:') return true;
  const issuer = new URL(issuerUrl);
  const loopback = ['localhost', '127.0.0.1', '[::1]'];
  return u.protocol === 'http:' && loopback.includes(u.hostname) && loopback.includes(issuer.hostname);
}
