import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import {
  stripTrailingSlashes,
  validateSsoSettings,
  type SsoSettings,
  type SsoSettingsProblem,
  type SsoTestResult,
  type TestSsoSettingsInput,
  type UpdateSsoSettingsInput,
} from '@weavestream/shared';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { isUniqueConstraintError } from '../prisma/prisma-errors.js';
import { AuditLogService } from '../audit/audit.service.js';
import { AUDIT_ACTIONS } from '../audit/audit-actions.js';
import {
  IntegrationSecretEncryptionService,
  SSO_SETTINGS_CLIENT_SECRET_AAD,
} from '../crypto/integration-secret-encryption.service.js';
import { EgressBlockedError } from '../common/egress/safe-fetch.js';
import type { AuthedUser } from '../common/current-user.decorator.js';
import type { RequestMeta } from '../common/request-meta.js';
import {
  SSO_SETTING_DEFAULTS,
  SSO_SETTINGS_SINGLETON_ID,
  SsoConfigService,
  type SsoSettingRow,
} from './sso-config.service.js';
import { importJWK, type JWK } from 'jose';
import { ALLOWED_ID_TOKEN_ALGS } from './id-token.js';
import { discardBody, fetcherFor, isAllowedEndpoint, metadataSchema, type SsoFetcher } from './sso-oidc.service.js';

const TEST_TIMEOUT_MS = 10_000;

const PROBLEM_LABEL: Record<SsoSettingsProblem['field'], string> = {
  issuer: 'Issuer URL',
  clientId: 'Client ID',
  clientSecret: 'Client secret',
  allowedTenantId: 'Allowed tenant ID',
  scopes: 'Scopes',
};

/** The editable, non-secret columns (field names reported in the audit row). */
const TRACKED_FIELDS = [
  'enabled',
  'providerName',
  'issuer',
  'clientId',
  'scopes',
  'allowedTenantId',
  'linkByEmail',
  'autoProvision',
  'trustIdpMfa',
  'localLoginEnabled',
] as const;

type EditableRow = Pick<SsoSettingRow, (typeof TRACKED_FIELDS)[number] | 'clientSecretCiphertext'>;

/**
 * Admin > Settings > Single sign-on. Reads and writes the `SsoSetting` row;
 * when `SSO_OIDC_ISSUER` is set in the environment the environment owns the
 * configuration, `get()` reports it read-only and `update()` refuses.
 */
@Injectable()
export class SsoSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditLogService,
    private readonly crypto: IntegrationSecretEncryptionService,
    private readonly config: SsoConfigService,
  ) {}

  async get(): Promise<SsoSettings> {
    const callbackUrl = this.config.callbackUrl();
    if (this.config.envManaged) {
      const c = await this.config.get();
      return {
        source: 'env',
        envKeysSet: this.config.envKeysSet(),
        enabled: c.enabled,
        providerName: c.providerName,
        issuer: c.issuer,
        clientId: c.clientId,
        clientSecretSet: !!c.clientSecret,
        scopes: c.scopes,
        allowedTenantId: c.allowedTenantId ?? null,
        linkByEmail: c.linkByEmail,
        autoProvision: c.autoProvision,
        trustIdpMfa: c.trustIdpMfa,
        localLoginEnabled: c.localLoginEnabled,
        callbackUrl,
        updatedAt: null,
      };
    }
    return this.view(await this.loadRow(), callbackUrl);
  }

  /** The settings response for a stored (or default) database row. */
  private view(row: EditableRow & { updatedAt: Date | null }, callbackUrl: string): SsoSettings {
    return {
      source: 'database',
      envKeysSet: this.config.envKeysSet(),
      enabled: row.enabled,
      providerName: row.providerName,
      issuer: row.issuer,
      clientId: row.clientId,
      // "Set" means usable: a secret no current key can read reports unset,
      // so the tab asks for it again instead of showing a dead one as fine.
      clientSecretSet:
        !!row.clientSecretCiphertext && this.config.decryptSecret(row.clientSecretCiphertext) !== null,
      scopes: row.scopes,
      allowedTenantId: row.allowedTenantId,
      linkByEmail: row.linkByEmail,
      autoProvision: row.autoProvision,
      trustIdpMfa: row.trustIdpMfa,
      localLoginEnabled: row.localLoginEnabled,
      callbackUrl,
      updatedAt: row.updatedAt ? row.updatedAt.toISOString() : null,
    };
  }

  async update(
    actor: AuthedUser,
    input: UpdateSsoSettingsInput,
    meta: RequestMeta,
  ): Promise<SsoSettings> {
    if (this.config.envManaged) {
      throw new ConflictException(
        'Single sign-on is managed by environment variables (SSO_OIDC_ISSUER is set). ' +
          'Remove them from the deployment to configure it here.',
      );
    }
    // One transaction: lock the singleton, re-read it, check the revision the
    // form loaded, write, and audit. A stale form or an overlapping save is
    // refused rather than reverting a policy change or a secret rotation, and
    // the setting never changes without its audit row.
    const written = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sso_settings WHERE id = ${SSO_SETTINGS_SINGLETON_ID} FOR UPDATE`;
      const stored = await tx.ssoSetting.findUnique({ where: { id: SSO_SETTINGS_SINGLETON_ID } });
      const before: EditableRow & { updatedAt: Date | null } = stored ?? { ...SSO_SETTING_DEFAULTS };
      const current = before.updatedAt ? before.updatedAt.toISOString() : null;
      if (current !== input.expectedUpdatedAt) {
        throw new ConflictException(
          'Another administrator changed the single sign-on settings. Reload the page and apply your change again.',
        );
      }
      const next: EditableRow = { ...pick(before) };
      for (const f of TRACKED_FIELDS) {
        const v = input[f];
        if (v !== undefined) (next as Record<string, unknown>)[f] = v;
      }
      let secretAction: 'set' | 'cleared' | 'unchanged' = input.clearClientSecret
        ? 'cleared'
        : input.clientSecret !== undefined
          ? 'set'
          : 'unchanged';
      // A secret belongs to one provider and one application: never send the
      // old one to a new issuer or client id. It must be entered again.
      const providerChanged = next.issuer !== before.issuer || next.clientId !== before.clientId;
      if (providerChanged && secretAction === 'unchanged' && before.clientSecretCiphertext) {
        secretAction = 'cleared';
      }
      // Re-wrap a kept secret under the current integration key, so retiring
      // an old key later cannot silently turn SSO off. A secret that no key
      // can read any more is useless: drop it, and an enabled setup then
      // asks for a new one.
      if (secretAction === 'unchanged' && next.clientSecretCiphertext) {
        try {
          const { blob } = this.crypto.reencryptIfStale(
            next.clientSecretCiphertext,
            SSO_SETTINGS_CLIENT_SECRET_AAD,
          );
          // A blob already on the active key is returned without being
          // opened, so open it here: a damaged or foreign blob must not
          // pass as a kept secret.
          this.crypto.decrypt(blob, SSO_SETTINGS_CLIENT_SECRET_AAD);
          next.clientSecretCiphertext = blob;
        } catch {
          secretAction = 'cleared';
        }
      }
      if (secretAction === 'cleared') next.clientSecretCiphertext = null;
      if (secretAction === 'set') {
        next.clientSecretCiphertext = this.crypto.encrypt(
          input.clientSecret as string,
          SSO_SETTINGS_CLIENT_SECRET_AAD,
        );
      }

      this.assertValid(next);
      if (next.enabled && next.localLoginEnabled === false) {
        await this.assertSuperAdminCanStillSignIn(tx, next.issuer as string);
      }

      const changedFields: string[] = TRACKED_FIELDS.filter((f) => next[f] !== before[f]);
      if (secretAction !== 'unchanged') changedFields.push('clientSecret');

      // Insert-only for the first save: `FOR UPDATE` locks nothing while the
      // row is absent, and an upsert would turn the losing insert of two
      // concurrent first saves into a silent overwrite. Here it raises the
      // unique-key error, mapped to 409 below.
      const row = stored
        ? await tx.ssoSetting.update({
            where: { id: SSO_SETTINGS_SINGLETON_ID },
            // `updatedAt` is the revision a form must match, so it must
            // change on every save, even two in the same millisecond.
            data: {
              ...next,
              updatedBy: actor.id,
              updatedAt: new Date(Math.max(Date.now(), stored.updatedAt.getTime() + 1)),
            },
          })
        : await tx.ssoSetting.create({
            data: { id: SSO_SETTINGS_SINGLETON_ID, ...next, updatedBy: actor.id },
          });
      await this.audit.logWithClient(tx, {
        actorId: actor.id,
        action: AUDIT_ACTIONS.settings.ssoChange,
        entityType: 'SsoSetting',
        entityId: SSO_SETTINGS_SINGLETON_ID,
        ip: meta.ip,
        userAgent: meta.userAgent,
        before: null,
        // Field NAMES only. Never a value, and the secret only as an outcome word.
        after: { changedFields, clientSecret: secretAction },
      });
      return row;
    }).catch((err: unknown) => {
      // Two first-ever saves at once: the loser's insert hits the primary key.
      if (isUniqueConstraintError(err)) {
        throw new ConflictException(
          'Another administrator changed the single sign-on settings. Reload the page and apply your change again.',
        );
      }
      throw err;
    });
    // After the commit, so the cache never serves a config that rolled back.
    this.config.invalidate();
    // The row this save wrote, not a re-read: a save by another admin right
    // after this commit must not hand this form that admin's revision.
    return this.view(written, this.config.callbackUrl());
  }

  /**
   * Discovery against the saved or supplied issuer: does it answer, does the
   * document name the same issuer, are the endpoints https, is the key set
   * reachable. Failures are results (ok: false), not exceptions, so the form
   * can show them. Whether the callback URL is registered at the provider
   * cannot be checked from here, so it is only returned.
   */
  async test(
    actor: AuthedUser,
    meta: RequestMeta,
    input: TestSsoSettingsInput,
  ): Promise<SsoTestResult> {
    const callbackUrl = this.config.callbackUrl();
    const envManaged = this.config.envManaged;
    if (envManaged && input.issuer) {
      throw new BadRequestException(
        'Single sign-on is managed by environment variables; the saved issuer is tested.',
      );
    }
    const saved = await this.config.get();
    const issuer = (input.issuer ?? saved.issuer ?? '').trim();
    if (!issuer) {
      throw new BadRequestException('Enter an issuer URL to test.');
    }
    const problems = validateSsoSettings({
      issuer,
      clientId: 'x',
      clientSecretPresent: true,
    }).filter((p) => p.field === 'issuer');
    if (problems.length) throw new BadRequestException(describeProblems(problems));

    // An admin-typed issuer is an SSRF input (guarded); an env issuer is not.
    const fetcher = fetcherFor(envManaged ? 'env' : 'database');
    const probed = await this.probe(fetcher, issuer, callbackUrl);
    // The provider can be fine while this deployment cannot finish a sign-in.
    const result: SsoTestResult =
      probed.ok && !this.config.sameOrigin()
        ? {
            ...probed,
            ok: false,
            message:
              'The provider answered, but sign-in cannot work on this deployment: API_URL and APP_URL have ' +
              'different origins. Serve the API under the web origin (API_URL = APP_URL + /api).',
          }
        : probed;

    await this.audit.log({
      actorId: actor.id,
      action: AUDIT_ACTIONS.settings.ssoTest,
      entityType: 'SsoSetting',
      entityId: SSO_SETTINGS_SINGLETON_ID,
      ip: meta.ip,
      userAgent: meta.userAgent,
      before: null,
      after: {
        issuerHost: hostOf(issuer),
        ok: result.ok,
        discoveryReachable: result.discoveryReachable,
        issuerMatches: result.issuerMatches,
        jwksReachable: result.jwksReachable,
        overrideUsed: !!input.issuer,
      },
    });
    return result;
  }

  private async probe(fetcher: SsoFetcher, issuer: string, callbackUrl: string): Promise<SsoTestResult> {
    const base: SsoTestResult = {
      ok: false,
      issuer,
      callbackUrl,
      discoveryReachable: false,
      issuerMatches: null,
      authorizationEndpoint: null,
      tokenEndpoint: null,
      jwksUri: null,
      jwksReachable: null,
      message: '',
    };
    const url = `${stripTrailingSlashes(issuer)}/.well-known/openid-configuration`;
    let doc: unknown;
    try {
      const res = await fetcher(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        await discardBody(res);
        return { ...base, message: `The issuer answered HTTP ${res.status} for its discovery document. Check the issuer URL.` };
      }
      doc = await res.json();
    } catch (err) {
      return { ...base, message: unreachableMessage(err) };
    }
    const parsed = metadataSchema.safeParse(doc);
    if (!parsed.success) {
      return {
        ...base,
        discoveryReachable: true,
        message: 'The address answered but did not return an OpenID Connect discovery document.',
      };
    }
    const meta = parsed.data;
    const found = {
      ...base,
      discoveryReachable: true,
      authorizationEndpoint: meta.authorization_endpoint,
      tokenEndpoint: meta.token_endpoint,
      jwksUri: meta.jwks_uri,
    };
    if (meta.issuer !== issuer) {
      return {
        ...found,
        issuerMatches: false,
        message:
          'The discovery document names a different issuer than the one entered. ' +
          'The issuer must match exactly, including the /v2.0 ending for Microsoft Entra.',
      };
    }
    if (![meta.authorization_endpoint, meta.token_endpoint, meta.jwks_uri].every((u) => isAllowedEndpoint(u, issuer))) {
      return { ...found, issuerMatches: true, message: 'The provider advertises an endpoint that is not https.' };
    }
    // The code exchange posts to the token endpoint through the same egress
    // policy. Reach it once, with no credentials, so a token host that the
    // policy refuses (or that does not answer) fails here, not at sign-in.
    // Any HTTP answer counts (a token endpoint refuses a bare GET), except a
    // redirect: the code exchange never follows one, so sign-in would fail.
    let tokenRedirects = false;
    try {
      const res = await fetcher(meta.token_endpoint, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
      });
      tokenRedirects = res.status >= 300 && res.status < 400;
      await discardBody(res);
    } catch (err) {
      return {
        ...found,
        issuerMatches: true,
        message:
          isPrivateAddressRefused(err)
            ? 'The provider token address is not allowed: private, loopback and link-local network addresses are refused.'
            : 'Discovery worked, but the provider token address could not be reached.',
      };
    }
    if (tokenRedirects) {
      return {
        ...found,
        issuerMatches: true,
        message:
          'Discovery worked, but the provider token address answers with a redirect. ' +
          'Sign-in does not follow redirects, so it would fail.',
      };
    }
    let jwksReachable = false;
    try {
      const res = await fetcher(meta.jwks_uri, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
      });
      // Only a 200, as the sign-in key resolver (jose) accepts.
      const fetched = res.status === 200;
      if (!fetched) await discardBody(res);
      const body = fetched ? ((await res.json()) as { keys?: unknown }) : null;
      jwksReachable = !!body && (await hasUsableSigningKey(body.keys));
    } catch {
      // Reported through `jwksReachable: false` and the message below.
      jwksReachable = false;
    }
    if (!jwksReachable) {
      return { ...found, issuerMatches: true, jwksReachable: false, message: 'Discovery worked, but the provider signing keys could not be fetched or none can verify sign-in tokens.' };
    }
    return {
      ...found,
      ok: true,
      issuerMatches: true,
      jwksReachable: true,
      message:
        'Connected. The provider answered and its issuer matches. ' +
        'Make sure the callback URL below is registered as a redirect URI at the provider.',
    };
  }

  private assertValid(next: EditableRow): void {
    let problems = validateSsoSettings({
      issuer: next.issuer,
      clientId: next.clientId,
      clientSecretPresent: !!next.clientSecretCiphertext,
      allowedTenantId: next.allowedTenantId,
      scopes: next.scopes,
    });
    if (!next.enabled) {
      // A draft may be incomplete; what IS filled in must still be valid.
      problems = problems.filter(
        (p) =>
          p.code !== 'client_id_required' &&
          p.code !== 'client_secret_required' &&
          !(p.code === 'issuer_invalid_url' && !next.issuer),
      );
    }
    if (problems.length) throw new BadRequestException(describeProblems(problems));
  }

  /**
   * Refuse turning local login off unless a break-glass way in exists: an
   * active SUPER_ADMIN already linked at this issuer, who can therefore
   * still sign in once password login is refused for everyone else.
   */
  private async assertSuperAdminCanStillSignIn(
    tx: Prisma.TransactionClient,
    issuer: string,
  ): Promise<void> {
    // On the transaction's own connection: the save holds one already.
    const count = await tx.userIdentity.count({
      where: { issuer, user: { role: 'SUPER_ADMIN', isActive: true } },
    });
    if (count === 0) {
      throw new ConflictException(
        'Local login cannot be turned off yet: no active super admin has linked their account to this ' +
          'identity provider. Sign in with single sign-on as a super admin first (Profile > Security > Single sign-on), then try again.',
      );
    }
  }

  private async loadRow(): Promise<EditableRow & { updatedAt: Date | null }> {
    const row = await this.prisma.ssoSetting.findUnique({ where: { id: SSO_SETTINGS_SINGLETON_ID } });
    return row ?? { ...SSO_SETTING_DEFAULTS };
  }
}

function pick(row: EditableRow): EditableRow {
  const out: Record<string, unknown> = { clientSecretCiphertext: row.clientSecretCiphertext };
  for (const f of TRACKED_FIELDS) out[f] = row[f];
  return out as EditableRow;
}

/**
 * At least one key the login path could verify an ID token with: an RSA or
 * P-256 EC public key, for signing, with no algorithm or an allowed one.
 * Mirrors `verifyIdToken`, so a "Connected" result means sign-in can work.
 */
export async function hasUsableSigningKey(keys: unknown): Promise<boolean> {
  if (!Array.isArray(keys)) return false;
  // jose rejects the whole set when any entry is not a JSON object.
  if (!keys.every((k) => !!k && typeof k === 'object' && !Array.isArray(k))) return false;
  const allowed: readonly string[] = ALLOWED_ID_TOKEN_ALGS;
  for (const k of keys.slice(0, 50)) {
    if (!k || typeof k !== 'object') continue;
    const j = k as JWK;
    if (j.use !== undefined && j.use !== 'sig') continue;
    if (j.key_ops !== undefined && !(Array.isArray(j.key_ops) && j.key_ops.includes('verify'))) continue;
    if (j.alg !== undefined && (typeof j.alg !== 'string' || !allowed.includes(j.alg))) continue;
    const alg = j.alg ?? (j.kty === 'RSA' ? 'RS256' : j.kty === 'EC' && j.crv === 'P-256' ? 'ES256' : undefined);
    if (!alg || j.d !== undefined) continue; // public keys only
    // The key type must fit the algorithm, as token verification requires:
    // `importJWK` accepts a symmetric key under any algorithm name.
    // RSA keys also need jose's verify minimum of 2048 bits.
    const fits =
      alg === 'ES256'
        ? j.kty === 'EC' && j.crv === 'P-256'
        : j.kty === 'RSA' && typeof j.n === 'string' && rsaModulusBits(j.n) >= 2048;
    if (!fits) continue;
    try {
      // The same import jose does when it verifies a token with this key.
      await importJWK(j, alg);
      return true;
    } catch {
      // Malformed key material: try the next key.
    }
  }
  return false;
}

/** Bit length of a base64url RSA modulus, without leading zero bits. */
function rsaModulusBits(n: string): number {
  const bytes = Buffer.from(n, 'base64url');
  let i = 0;
  while (i < bytes.length && bytes[i] === 0) i += 1;
  if (i === bytes.length) return 0;
  return (bytes.length - i) * 8 - (Math.clz32(bytes[i]!) - 24);
}

function describeProblems(problems: SsoSettingsProblem[]): string {
  return problems.map((p) => `${PROBLEM_LABEL[p.field]} ${p.message}`).join('; ');
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'invalid';
  }
}

/**
 * The egress guard refused a private, loopback or link-local address. Any
 * other egress failure (DNS did not resolve, for example) is "unreachable",
 * not "not allowed".
 */
function isPrivateAddressRefused(err: unknown): boolean {
  return err instanceof EgressBlockedError && err.code === 'private_ip_blocked';
}

function unreachableMessage(err: unknown): string {
  if (isPrivateAddressRefused(err)) {
    return 'That address is not allowed: private, loopback and link-local network addresses are refused.';
  }
  return 'Could not reach the issuer. Check the URL and that the server can make outbound HTTPS requests.';
}
