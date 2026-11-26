import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import type {
  GlobalAccess,
  PasswordAccessScope,
  PlatformCapability,
  UserRole,
} from '@weavestream/shared';

export interface AuthedUser {
  id: string;
  email: string;
  role: UserRole;
  /** OPERATOR-only; null for SUPER_ADMIN / CONTRACTOR / CLIENT_USER. */
  globalAccess: GlobalAccess | null;
  /**
   * Granular platform-admin capabilities. Empty for SUPER_ADMIN
   * (the permission engine treats SA as implicitly capable),
   * CONTRACTOR, and CLIENT_USER.
   */
  platformCapabilities: PlatformCapability[];
  sessionId: string;
  mfaEnforcementCompletedAt: Date | null;
  mfaPending: boolean;
  /**
   * How the session was established: `password` or `sso`. Cookie sessions
   * only; absent for API keys and MCP connections, which never reach a
   * step-up route. Step-up uses it to pick the `sso` factor.
   */
  authMethod?: 'password' | 'sso';
  /**
   * True when the identity provider vouched for MFA at sign-in and the
   * instance trusts that (`SSO_TRUST_IDP_MFA`). Such a session is treated as
   * MFA-complete: `mfaPending` is false and `MfaEnrollmentGuard` lets it
   * through. `mfaEnforcementCompletedAt` stays the user's real TOTP
   * enrolment date (null when not enrolled).
   */
  idpMfa?: boolean;
  /**
   * Who this user may open password entries WITHOUT their own allow-list
   * for, per company: the global password access policy plus the user's
   * active membership overrides (`allow` / `deny`). Resolved once per
   * request in `AuthGuard` (`resolvePasswordAccessScope`) so the policy
   * functions in `passwords/password-access-policy.ts` stay synchronous.
   * API keys and MCP connections inherit their owner's scope.
   */
  passwordAccess: PasswordAccessScope;
  /**
   * Set when the principal authenticated with an API key rather than a
   * browser session. Presence — not absence — is the signal: guards that
   * must treat programmatic callers differently check this, so a new cookie
   * field can never accidentally opt a token into an interactive-only path.
   */
  apiKeyId?: string;
  /**
   * Whether this key may decrypt stored credentials. Default false; opting in
   * is a deliberate act at mint time. Absent for interactive principals, who
   * are governed by the `password.reveal` permission as before.
   */
  apiKeyAllowPasswordReveal?: boolean;
  /**
   * Whether this key may change data. Default false (read-only); opting in is
   * a deliberate act at mint time. Absent for interactive principals.
   */
  apiKeyAllowWrite?: boolean;
  /**
   * Set when the principal is a remote MCP connection (OAuth on `/mcp`),
   * reaching REST only through the API's internal listener. Such a principal
   * reuses the two grant fields above: `apiKeyAllowWrite` is the connection's
   * grant, and `apiKeyAllowPasswordReveal` is always false. It never carries
   * `apiKeyId`, so audit rows never mix keys and connections.
   */
  mcpConnectionId?: string;
}

/**
 * True for every non-interactive principal: an API key or a remote MCP
 * connection. Containment checks key off this, never off `apiKeyId` alone,
 * so a new programmatic principal cannot slip past them.
 */
export function isProgrammatic(
  user: Pick<AuthedUser, 'apiKeyId' | 'mcpConnectionId'> | undefined,
): boolean {
  return !!(user?.apiKeyId || user?.mcpConnectionId);
}

export const CurrentUser = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): AuthedUser | undefined => {
    const req = ctx.switchToHttp().getRequest<Request & { user?: AuthedUser }>();
    return req.user;
  },
);
