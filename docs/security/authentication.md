---
label: Authentication
icon: key
order: 800
description: Login flow, MFA enforcement, session management, and account lockout.
---

# Authentication

## Login Flow

1. User submits email + password at `/login`
2. API validates credentials against the Argon2 hash
3. On success, the server checks for TOTP MFA enrollment
4. User submits their 6-digit TOTP code
5. Server creates a session row (IP, user-agent, expiry) and issues:
   - A **session cookie** (`sameSite=lax`, `httpOnly`, signed with `COOKIE_SIGNING_KEY`)
   - A short-lived **JWT access token** (15-minute TTL, signed with `JWT_SIGNING_KEY`)
6. Subsequent API requests carry the access token; the server validates the JWT and verifies the session row exists and is not revoked

## TOTP MFA

**MFA is mandatory on every account.** There is no way to create a Weavestream account without enrolling an authenticator app.

During account setup (via the one-time setup URL), the user:

1. Scans a QR code displayed inline (generated server-side from the TOTP secret)
2. Enters the current 6-digit code to confirm enrollment

Each code can be used once, across sign-in, enrollment and step-up. A second use inside its validity window is refused with "That code was already used. Wait for the next one." It is not counted as a failed attempt, and is audited as `auth.mfa.verify.replayed` or `security.stepup.replayed`.

The TOTP secret is encrypted at rest using `MFA_ENCRYPTION_KEY` (AES-256).

> **Backup note.** TOTP secrets, password-vault entries, and SMTP
> credentials are encrypted with keys that live in `.env`
> (`MFA_ENCRYPTION_KEY`, `PASSWORD_ENCRYPTION_KEY`, `SMTP_SECRET_KEY`,
> and so on). A Postgres dump alone is not enough to recover these
> surfaces — the matching key must be present at restore time too.
> Keep `.env` in a separate secrets store, and copy
> `${DATA_DIR}/backup` (the directory the in-app
> [scheduled exports](../deployment/backup.md) write to) off-host on
> the same cadence as `${DATA_DIR}/postgres` and `${DATA_DIR}/files`.

**Supported authenticator apps:** Google Authenticator, Authy, 1Password, Bitwarden, Microsoft Authenticator, and any app that supports the standard TOTP (RFC 6238) protocol.

## MFA Backup Codes

Each account is issued **10 single-use backup codes** that can be used instead of a TOTP code during login. These are useful if your authenticator device is lost or unavailable.

### Format

- 10 characters in the format `XXXXX-XXXXX`
- Alphanumeric (excludes confusing characters: 0, 1, I, O)
- Example: `ABCDE-FGHJ2`

### Storage and Security

- Codes are hashed with Argon2 before storage (same algorithm as passwords)
- Stored in the `user_mfa_backup_codes` table
- Once consumed, a code cannot be reused (marked with `consumedAt` timestamp)

### Usage

During the MFA challenge step at `/mfa/challenge`, enter any valid backup code instead of your 6-digit TOTP code. The code is consumed immediately upon successful login.

### Management

Existing backup codes **cannot be viewed**. Only the Argon2 hashes are stored, so
the server cannot reproduce a code once it has been issued — the plaintext is
shown exactly once, at the moment it is generated. If you no longer have your
codes, replace them with a fresh set from **My Account → Security → MFA backup
codes → Regenerate codes**.

- Regenerating creates a fresh set of 10 codes, displayed once
- Previous codes are invalidated when you regenerate
- Regenerating requires a valid recent step-up re-authentication. If your
  session has not confirmed within the step-up window (`STEP_UP_TTL_SEC`,
  15 minutes by default — see [Environment](../configuration/environment.md)),
  you are prompted for a TOTP code or one of your remaining backup codes. This
  is a session-wide window, not a per-action prompt: a session that stepped up
  recently for another sensitive action is not challenged again
- First-time MFA enrollment automatically issues backup codes; the enrollment
  screen's **Continue** button requires confirming you have saved them

## Session Management

Sessions are stored server-side in Redis and referenced by the session cookie. Each session record stores:

- User ID
- IP address at creation
- User-agent string
- Creation timestamp
- Last-used timestamp
- Expiry timestamp
- Revocation flag

**Session TTL** is controlled by `SESSION_MAX_AGE_DAYS` (default: 30 days).

**Access tokens** (JWTs) have a separate TTL of `ACCESS_TOKEN_TTL_MIN` (default: 15 minutes). The web layer refreshes the access token transparently using the session cookie — users are not prompted to re-login within their session window.

## Session Revocation

Sessions can be revoked:

- **By the user** — from **My Account → Sessions**, revoke any specific session
- **By a SUPER_ADMIN** — from the user management page, revoke all sessions for a user

Revocation is **immediate**. The revocation flag is set on the session row; the next API request with that session's token returns 401 and the session cookie is cleared.

JWTs are short-lived (15 minutes), so even if a token is used after revocation, the damage is time-bounded.

## Remote AI Connections (OAuth)

AI apps such as Claude and ChatGPT connect to the [MCP endpoint](/integrations/mcp/) at `/mcp` with OAuth. Two separate parts are involved, and only one of them signs anyone in:

| Part | Job | What it checks |
|---|---|---|
| **Weavestream authentication** (this page) | Signs the person in | Password, TOTP MFA, session, step-up |
| **OAuth authorization server** (`/api/v1/oauth/*`) | Issues tokens to the AI app after the person approves | PKCE, the app's identity, the consent decision |

The authorization server has no login form and never sees a password or an MFA code. When it needs a person, it sends the browser to the consent page at `/oauth/consent/…`. That page requires a normal Weavestream session; without one, the person signs in at `/login` (with MFA) and comes back. Approving requires a fresh MFA step-up, the same as creating an [API key](/security/api-keys/).

- **Clients.** An administrator chooses which apps can connect, in **Admin → Settings → API & MCP → Which AI apps can connect** (step-up required, audited as `settings.mcp_client_policy.change`).
  - **Claude and ChatGPT only** (the default): client metadata documents on `chatgpt.com` and `claude.ai`, with return addresses on `chatgpt.com`, `claude.ai` or `claude.com`. No client registration.
  - **Any MCP app**: client metadata documents from any `https` address (verified: the app is shown with that address), and public clients that register themselves through dynamic client registration (unverified: shown as **Not verified**, with no initial access token and no registration management). Registered clients must be public (`token_endpoint_auth_method: none`), use only the authorization code and refresh token grants, and use return addresses that are `https`, or `http` on `127.0.0.1`, `[::1]` or `localhost` (any port, RFC 8252). PKCE is required for every client.
  - Narrowing the choice refuses other apps' connections on their next request without revoking them.
- **Tokens.** Authorization codes, access tokens and refresh tokens are random values stored only as SHA-256 hashes. Access tokens last one hour and are valid only for `https://<instance>/mcp`; the REST API refuses them. Refresh tokens rotate on every use, and a reused one, or a reused code, ends the connection. A connection lasts at most one year.
- **Browser binding.** A consent link works only in the browser that started the authorization, so a link sent to someone else cannot be approved by them for another person's AI app.
- **No second session.** The authorization server's own browser session is never used to skip consent: every authorization needs the person's live Weavestream session.
- **Revocation.** The person revokes a connection under **Account → AI connections**; an administrator under **Security center → AI connections**. Every event that revokes API keys (password change, signing out other sessions, MFA reset, re-invite, deactivation, the recovery CLI commands) revokes AI connections too. Every `/mcp` request and every token refresh checks the connection, the person's account, the **Allow remote AI connections** switch and the client choice above, so a revocation takes effect on the next request.
- **Containment.** A connection has the same limits as an API key on the REST API it reaches internally: no account, user, session or key management, no step-up actions, no password reveal, and read-only unless the person allowed changes.

## Rate Limiting and Lockout

The login endpoint has two independent protections:

### Per-(IP, email) rate limit

Default: 5 login attempts per minute per (IP address, email address) pair. Users behind a shared egress IP (e.g. an office NAT) each get their own bucket for their own email; requests without a usable email in the body share a single per-IP bucket.

When a bucket is exhausted, the endpoint returns 429 with a `Retry-After-auth` header.

Configured via `AUTH_RATE_LIMIT_PER_MIN`. Independent per-IP and per-email limits on *failed* attempts are enforced separately by the account soft-lock below, which also stops single-IP password spraying across many emails.

### Account soft-lock

Failed attempts are counted three ways within `LOCKOUT_WINDOW_MIN` (default: 15 minutes): per IP address, per IP address and email, and per email across all clients. Sign-in is soft-locked for a client when either of the first two reaches `LOCKOUT_MAX_FAILURES` (default: 5). The per-email counter locks the account for every client at 10 times that value (default: 50). One address cannot reach that on its own, because its own counters lock first. About ten distinct addresses (IPv6: /64 networks) can within one window, and fewer can by taking turns over several windows, because each failure restarts the window. The lock then applies to the owner too.

During soft-lock, the login endpoint returns a generic 401 (no information about lock state is revealed). The lock clears automatically after the window expires.

A `SUPER_ADMIN` can clear a lock manually from the user management page.

## Generic Error Responses

All authentication errors return generic 401 responses. The response body does not reveal:

- Whether an account with the given email exists
- Whether the account is locked
- Whether the password was correct (but MFA failed)

This prevents user enumeration and state inference by external attackers.

## Invite-Only Registration

There is no self-registration page. The only way to create an account is for a `SUPER_ADMIN` to:

1. Create the user record in **Admin → Users**
2. Distribute the one-time setup URL (valid for a limited time, single-use)

The setup URL includes a cryptographically random token. When the user opens the URL, they complete account setup (name, password, TOTP enrollment). The token is invalidated after use.

## Password and MFA Recovery

A `SUPER_ADMIN` can generate a one-time password reset link from **Admin → Users → user detail → Generate password reset link**.

The reset link uses the same secure setup-token flow as first-time account setup:

- The user chooses a new password themselves
- Existing unconsumed setup/reset links for that user are invalidated
- The link is single-use and expires after 24 hours
- MFA is cleared and the user re-enrolls an authenticator on the next step

To reset only MFA from the web UI, use **Admin → Users → user detail → Reset MFA**. This clears the user's MFA secret and backup codes, revokes active sessions, and requires the user to enroll MFA again on their next sign-in.

## Super Admin Recovery CLI

If the first or only `SUPER_ADMIN` is locked out, run the CLI from the host running Docker Compose.

!!!tip Command fails or the prompts don't appear?
If you get a permission error talking to the Docker daemon, your shell user isn't in the `docker` group — prefix the command with `sudo`. `create-admin` (without `--force --email ... --password ...`) is interactive, so if you're running it via plain `docker exec` instead of `docker compose exec`, add `-it`: `docker exec -it <container> node dist/cli.js create-admin`.
!!!

Create the initial super admin:

```sh
docker compose exec api node dist/cli.js create-admin
```

Create an additional fail-safe super admin when one already exists:

```sh
docker compose exec api node dist/cli.js create-admin --force
```

Optional non-interactive form:

```sh
docker compose exec api node dist/cli.js create-admin --force --email admin2@example.com --name "Admin 2" --password "StrongPassword123!"
```

Other recovery commands:

```sh
docker compose exec api node dist/cli.js list-users
docker compose exec api node dist/cli.js reset-password user@example.com
docker compose exec api node dist/cli.js reset-mfa user@example.com
```

`reset-password <email>` is CLI-only. It sets a new password directly and revokes that user's sessions. `reset-mfa <email>` clears MFA, removes backup codes, and revokes sessions, matching the web UI reset-MFA behavior.

## "Remember This Device" (Session Persistence)

The login form optionally offers to persist the session for the full `SESSION_MAX_AGE_DAYS` window. Without this option, the session expires when the browser is closed (session-scoped cookie).
