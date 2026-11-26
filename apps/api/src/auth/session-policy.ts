import type { SsoResolvedConfig } from '../sso/sso-config.service.js';

/**
 * What a live session row is worth under the CURRENT single sign-on policy.
 * The one implementation: `AuthGuard` applies it to every request, and the
 * single sign-on callbacks (link, step-up) apply it to the session a flow was
 * started from, so a flow that crosses a policy change cannot finish with
 * authority the guard would no longer give that session.
 *
 * - `SSO_LOCAL_LOGIN=false`: a password session is dead for everyone but
 *   SUPER_ADMIN (break-glass), including sessions issued before the switch.
 * - `idpMfa`: the provider vouched for MFA at sign-in. It counts only while
 *   the instance still trusts that (`SSO_TRUST_IDP_MFA`); once trust is
 *   withdrawn, a session that skipped the TOTP challenge owes it again.
 *
 * Revocation, expiry and an inactive user are checked by the callers, as
 * before; this covers only what depends on the SSO settings.
 */
export interface EffectiveSession {
  /** False when the session must be treated as signed out. */
  allowed: boolean;
  authMethod: 'password' | 'sso';
  /** The provider's MFA counts for this session right now. */
  idpMfa: boolean;
  /** The session must pass Weavestream's own MFA challenge first. */
  mfaPending: boolean;
}

export function effectiveSession(
  session: { authMethod: string; idpMfa: boolean; mfaPending: boolean },
  user: { role: string },
  sso: Pick<SsoResolvedConfig, 'localLoginEnabled' | 'trustIdpMfa'>,
): EffectiveSession {
  const authMethod = session.authMethod === 'sso' ? 'sso' : 'password';
  const allowed = !(
    authMethod === 'password' &&
    user.role !== 'SUPER_ADMIN' &&
    sso.localLoginEnabled === false
  );
  const trust = sso.trustIdpMfa === true;
  const idpMfa = session.idpMfa === true && trust;
  // Trust withdrawn: the stored `mfaPending` is false because the challenge
  // was skipped on the provider's word. A passed challenge clears `idpMfa`
  // on the row (AuthService.verifyMfa).
  const idpMfaWithdrawn = session.idpMfa === true && !trust;
  return {
    allowed,
    authMethod,
    idpMfa,
    mfaPending: idpMfa ? false : idpMfaWithdrawn || session.mfaPending,
  };
}
