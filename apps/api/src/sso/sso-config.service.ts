import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { stripTrailingSlashes } from '@weavestream/shared';
import { EnvService } from '../config/env.service.js';
import {
  IntegrationSecretEncryptionService,
  SSO_SETTINGS_CLIENT_SECRET_AAD,
} from '../crypto/integration-secret-encryption.service.js';

/** Where the identity provider returns the browser, under `API_URL`. */
export const SSO_CALLBACK_PATH = '/v1/auth/sso/callback';

export const SSO_SETTINGS_SINGLETON_ID = 'singleton';

/** Every `SSO_*` variable that can configure single sign-on. */
export const SSO_ENV_KEYS = [
  'SSO_OIDC_ISSUER',
  'SSO_OIDC_CLIENT_ID',
  'SSO_OIDC_CLIENT_SECRET',
  'SSO_OIDC_SCOPES',
  'SSO_PROVIDER_NAME',
  'SSO_LINK_BY_EMAIL',
  'SSO_AUTO_PROVISION',
  'SSO_TRUST_IDP_MFA',
  'SSO_LOCAL_LOGIN',
  'SSO_ALLOWED_TENANT_ID',
] as const;

export type SsoConfigSource = 'env' | 'database';

/**
 * The effective single sign-on configuration, whichever source it came from.
 * `enabled` means "usable": switched on AND issuer, client id and a readable
 * client secret are all present.
 */
export interface SsoResolvedConfig {
  source: SsoConfigSource;
  enabled: boolean;
  providerName: string;
  issuer: string | null;
  clientId: string | null;
  clientSecret: string | null;
  scopes: string;
  allowedTenantId: string | undefined;
  linkByEmail: boolean;
  autoProvision: boolean;
  trustIdpMfa: boolean;
  /** Always true while SSO is off: password login can only be refused when SSO can replace it. */
  localLoginEnabled: boolean;
}

export type SsoSettingRow = {
  enabled: boolean;
  providerName: string;
  issuer: string | null;
  clientId: string | null;
  clientSecretCiphertext: string | null;
  scopes: string;
  allowedTenantId: string | null;
  linkByEmail: boolean;
  autoProvision: boolean;
  trustIdpMfa: boolean;
  localLoginEnabled: boolean;
  updatedAt: Date;
  updatedBy: string | null;
};

/** What an install with no saved row gets: SSO off, everything else at the shipped default. */
export const SSO_SETTING_DEFAULTS = {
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
  updatedAt: null,
  updatedBy: null,
} as const;

/**
 * The ONE place single sign-on configuration is read. Precedence:
 *
 *  1. `SSO_OIDC_ISSUER` set in the environment: the environment wins ENTIRELY
 *     (every `SSO_*` value comes from it, the database row is ignored and the
 *     admin UI is read-only). An env-configured install behaves exactly as
 *     before this service existed.
 *  2. Otherwise the `SsoSetting` row (Admin > Settings > Single sign-on).
 *
 * The database path is cached for a few seconds (`get()` runs on every
 * authenticated request) and `invalidate()` is called on every save, so a
 * change applies at once on this instance and within the TTL on others.
 */
@Injectable()
export class SsoConfigService {
  static readonly CACHE_TTL_MS = 5_000;
  private readonly logger = new Logger(SsoConfigService.name);
  private warnedSplitHost = false;
  private cache: { value: SsoResolvedConfig; expiresAt: number } | null = null;
  /** Bumped by `invalidate()`: a read that started before it must not fill the cache. */
  private generation = 0;

  constructor(
    private readonly env: EnvService,
    private readonly prisma: PrismaService,
    private readonly crypto: IntegrationSecretEncryptionService,
  ) {}

  /** True when the environment configures SSO (the UI is then read-only). */
  get envManaged(): boolean {
    return !!this.env.values.SSO_OIDC_ISSUER;
  }

  /** Names (never values) of the `SSO_*` variables present in the environment. */
  envKeysSet(): string[] {
    return SSO_ENV_KEYS.filter((k) => (process.env[k] ?? '').trim() !== '');
  }

  /** The redirect URI to register at the identity provider. */
  callbackUrl(): string {
    return `${stripTrailingSlashes(this.env.values.API_URL)}${SSO_CALLBACK_PATH}`;
  }

  /**
   * `fresh` skips the cache: a sign-in callback re-checks the configuration
   * against the database itself, because another instance's save reaches
   * this cache only after the TTL.
   */
  async get(opts: { fresh?: boolean } = {}): Promise<SsoResolvedConfig> {
    if (this.envManaged) return this.fromEnv();
    const now = Date.now();
    if (!opts.fresh && this.cache && this.cache.expiresAt > now) return this.cache.value;
    const generation = this.generation;
    const row = await this.prisma.ssoSetting.findUnique({
      where: { id: SSO_SETTINGS_SINGLETON_ID },
    });
    const value = this.fromRow(row);
    // A save invalidated the cache while this read ran: the row may be the
    // old one, so answer with it but do not keep it.
    if (generation === this.generation) {
      this.cache = { value, expiresAt: now + SsoConfigService.CACHE_TTL_MS };
    }
    return value;
  }

  /** Drop the cached database configuration. Called after every save. */
  invalidate(): void {
    this.generation += 1;
    this.cache = null;
  }

  /** Decrypt a stored client secret; null when absent or unreadable. */
  decryptSecret(ciphertext: string | null): string | null {
    if (!ciphertext) return null;
    try {
      return this.crypto.decrypt(ciphertext, SSO_SETTINGS_CLIENT_SECRET_AAD);
    } catch {
      // Key rotated without re-saving, or a tampered row: SSO stays off until
      // an admin saves the secret again. Logged, never surfaced to a client.
      this.logger.warn('The stored SSO client secret could not be decrypted; SSO is unavailable');
      return null;
    }
  }

  private fromEnv(): SsoResolvedConfig {
    const v = this.env.values;
    const enabled = this.usable(!!(v.SSO_OIDC_ISSUER && v.SSO_OIDC_CLIENT_ID && v.SSO_OIDC_CLIENT_SECRET));
    return {
      source: 'env',
      enabled,
      providerName: v.SSO_PROVIDER_NAME,
      issuer: v.SSO_OIDC_ISSUER ?? null,
      clientId: v.SSO_OIDC_CLIENT_ID ?? null,
      clientSecret: v.SSO_OIDC_CLIENT_SECRET ?? null,
      scopes: v.SSO_OIDC_SCOPES,
      allowedTenantId: v.SSO_ALLOWED_TENANT_ID,
      linkByEmail: v.SSO_LINK_BY_EMAIL,
      autoProvision: v.SSO_AUTO_PROVISION,
      // With SSO off nothing vouches for the provider's MFA any more, so
      // sessions that skipped TOTP on its word owe the challenge again.
      trustIdpMfa: enabled ? v.SSO_TRUST_IDP_MFA : false,
      // Password sign-in can only be refused when SSO can replace it: an
      // SSO_LOCAL_LOGIN=false without a working SSO setup must not lock
      // every non-super-admin out.
      localLoginEnabled: enabled ? v.SSO_LOCAL_LOGIN : true,
    };
  }

  private fromRow(row: SsoSettingRow | null): SsoResolvedConfig {
    const r = row ?? { ...SSO_SETTING_DEFAULTS };
    const clientSecret = this.decryptSecret(r.clientSecretCiphertext);
    const enabled = this.usable(!!(r.enabled && r.issuer && r.clientId && clientSecret));
    // A saved secret that no key can read (a key rotated without re-saving)
    // is a broken setup, like an expired secret: the saved password
    // restriction stays in force. Super admins keep password sign-in and
    // re-enter the secret. Only a setup that was never complete is ignored.
    const secretUnreadable = !!r.clientSecretCiphertext && clientSecret === null;
    const restrictionApplies =
      enabled || (r.enabled && !!r.issuer && !!r.clientId && secretUnreadable && this.sameOrigin());
    return {
      source: 'database',
      enabled,
      providerName: r.providerName,
      issuer: r.issuer,
      clientId: r.clientId,
      clientSecret,
      scopes: r.scopes,
      allowedTenantId: r.allowedTenantId ?? undefined,
      linkByEmail: r.linkByEmail,
      autoProvision: r.autoProvision,
      // Same rules as the environment source (see `fromEnv`), except that an
      // unreadable secret keeps the restriction (above).
      trustIdpMfa: enabled ? r.trustIdpMfa : false,
      localLoginEnabled: restrictionApplies ? r.localLoginEnabled : true,
    };
  }

  /**
   * A complete configuration is usable only when the API and the web app
   * share an origin. The browser starts sign-in on the web origin, where the
   * host-only flow cookie is set, and the provider returns it to `API_URL`.
   * On another origin that cookie never arrives and every sign-in fails, so
   * SSO is off there (and local login cannot be turned off by it).
   */
  private usable(configured: boolean): boolean {
    const sameOrigin = this.sameOrigin();
    if (configured && !sameOrigin && !this.warnedSplitHost) {
      this.warnedSplitHost = true;
      this.logger.warn(
        'Single sign-on is configured but turned off: API_URL and APP_URL have different origins, and the sign-in callback must be served on the web origin (API_URL = APP_URL + /api).',
      );
    }
    return configured && sameOrigin;
  }

  /** True when `API_URL` and `APP_URL` share an origin, which sign-in needs. */
  sameOrigin(): boolean {
    const v = this.env.values;
    return originOf(v.API_URL) === originOf(v.APP_URL);
  }
}

function originOf(raw: string): string | null {
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}
