# Project Rules

These rules apply to every change, whichever AI assistant you use — or none. `CLAUDE.md` only imports this file (Claude Code versions before v2.1.277 do not read `AGENTS.md` on their own), so edit the rules here.

## Start Here

pnpm monorepo. Setup, ports, and commands: [docs/development/index.md](docs/development/index.md). PR checklist: [CONTRIBUTING.md](CONTRIBUTING.md).

| Path | What it is |
|---|---|
| `apps/api` | NestJS API — every authorization, audit, and tenant check lives here |
| `apps/web` | Next.js desktop UI (read `apps/web/AGENTS.md`: this Next.js version differs from training data) |
| `apps/mobile` | Vite PWA served at `/m` (field technicians) |
| `apps/worker` | BullMQ processors; loads API code from `apps/api/dist` |
| `apps/browser-extension` | Chrome extension that fills vault logins (read its `README.md` security rules first) |
| `apps/browser-extension-demo` | Cloudflare Worker with fake data, so people can try the extension without a server |
| `apps/mcp` | Standalone stdio MCP client (the remote MCP server lives in `apps/api/src/mcp`) |
| `packages/shared` | Zod schemas, env parsing, formatters, queue contracts — shared by every app |
| `packages/db` | Prisma schema and hand-written SQL migrations |

- **Open an issue before a design-level change** (a new provider, a new subsystem, a different approach to an existing feature). PRs that pick a different architecture than the maintainer would get rebuilt, not merged.
- **Before you push:** `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `git diff --check` on every change.
- **Every user-visible change** gets an entry under `## [Unreleased]` in `docs/overview/changelog.md`. New or changed env vars follow the docs rule in `CONTRIBUTING.md`.
- **Schema changes** are a new hand-written `packages/db/prisma/migrations/NNNN_snake_case/migration.sql` (next number after the latest) plus the matching `schema.prisma` edit. CI's drift check fails if the two disagree. Constraints, partial indexes, and triggers go in raw SQL.
- **Migrations and queue payloads must accept data from the previous release.** Jobs queued before an upgrade are processed by the new worker; existing rows may violate a new constraint. Preflight the data in the migration, and keep workers tolerant of the previous payload shape.
- **Tests sit next to the code** (`*.spec.ts` for logic, `*.test.tsx` for components) and use Jest. DB-mutating specs are opt-in via `WEAVESTREAM_RUN_DB_INTEGRATION_TESTS=1` and run only against a throwaway database — never the development one.
- **`pnpm dev` does not rebuild `packages/shared`.** After a branch switch, "has no exported member" errors mean `packages/shared/dist` is stale: run `pnpm --filter @weavestream/shared build` and restart.
- **Dependency bumps:** move paired packages together (`next` with `eslint-config-next`, all `@codemirror/*` with the dedupe pins). Every `overrides` entry in `pnpm-workspace.yaml` carries a comment saying why it exists and when to drop it.

## App Development Standards

### All apps

- **Naming.** The product is **Weavestream** — never shortened to "Weave" in UI copy, docs, or comments. The AI assistant feature is **"Ask anything"**.
- Before adding new helpers, components, formatting logic, or utilities, search the codebase for an existing common/global function or component and reuse it when it fits.
- Do not duplicate behavior that already exists in shared modules. Prefer extending the existing shared abstraction only when the use case is genuinely reusable.
- Logic shared between `apps/web` and `apps/mobile` (types, Zod schemas, framework-free formatters) belongs in `packages/shared` and is imported by both. Never copy a helper across app boundaries.
- When the same UI appears on 2 pages, it is 1 component. When 2 helpers do nearly the same job, consolidate onto the most widely used one (`packages/shared` over app-local) and call out any visible behavior change.
- Known shared helpers — check these before writing your own:
  - Dates: `formatDateTime`, `formatDate`, `formatRelative` and friends in `packages/shared/src/date-format.ts`.
  - API problem bodies: `problemMessage`, `problemFieldErrors` in `packages/shared/src/problem.ts`.
  - Request/response schemas: `packages/shared/src/schemas/*.ts`.
  - Links from user data: `safe-external-href.ts`; password strength: `password-strength.ts` (both in `packages/shared/src`).
  - Client-side ids: `randomClientId()` from `@weavestream/shared/browser`.

### Desktop web app (`apps/web`)

- When adding a table, use the global table standard: `DataTable`, `DataColumn`, and `MobileCardRow` from `apps/web/src/components/ui`.
- Follow the existing assets table pattern in `apps/web/src/app/admin/companies/[id]/assets/assets-table.tsx`: define typed columns, provide sort values where useful, set sensible column widths, and supply `renderMobileCard` for mobile.
- Do not add one-off table markup unless the global table cannot support the use case; if so, explain why in the change.
- **Radio and checkbox choices use the shared controls — no exceptions.** One look everywhere: selected = accent border + `--accent-soft` fill, otherwise `--line-2` border + no fill, and the native indicator is always visible.
  - `RadioOption` (pick one of several) and `CheckboxOption` (one on/off preference or switch) from `apps/web/src/components/ui` for any option drawn as a card. Their styling lives only in the `.ws-choice` classes in `apps/web/src/app/globals.css`.
  - `Checkbox` from the same module for a bare inline checkbox (dialog-form knobs, "Clear saved password"-style options).
  - Never hand-roll a selectable card (`<label>` or `<button role="radio">` with its own border/background), never hide the indicator, and never pass a `className` or CSS-module override that changes the border, fill, or focus ring. A `className` on these controls is for layout only (grid sizing, min-height).
  - If a new case needs a different look, change `.ws-choice` for every caller, or ask first. Compact segmented controls and chip pickers (for example the password-generator preset and separator pickers) are a separate pattern, not option cards.
- When adding a new page or major page section, include mobile view optimization as part of the implementation. Ensure filters/actions wrap cleanly, dense content has a mobile-friendly layout, and tables/cards remain usable on narrow screens. This is responsive-desktop work and is separate from the dedicated mobile app below. It is best effort: fix clear phone-width overflow, but do not chase rare narrow cases (sidebar plus the "Ask anything" panel) — `apps/mobile` is the phone UI.
- Build from the primitives in `apps/web/src/components/ui` (`Panel`, `Dialog`, `Sheet`, `useToast`, `Field`/`Input`/`Select`/`Textarea`, `Btn`/`LinkBtn`, `ErrorBanner`, `OverflowMenu`, `Pagination`, `CompanyPicker`, `UserPicker`) before writing markup of your own.
- Call the API through `apiFetch` (`apps/web/src/lib/api.ts`, handles CSRF and step-up) in the browser and `serverApiFetch` (`apps/web/src/lib/server-api/`) in server components. Never call `fetch` on the API directly.
- UI states must tell the truth:
  - Show an action only when the user may use it **and** it would change something. A Restore that restores nothing, or a button offered on an archived item, is a bug.
  - Clear busy/disabled state in `finally`, and show network failures — a button that stays disabled after a failed request is a bug.
  - Truncate long user or upstream values (URLs, names, labels) on one line, with the full value available. Never let them wrap across many lines.
  - Information that exists only in a `title` tooltip is hidden on touch and from screen readers. Put it on the page.

### Mobile app (`apps/mobile`)

The dedicated field-technician UI, served as a same-origin PWA at `/m`. Read `apps/mobile/README.md` (persistence doctrine) before you change it. The build plan and design handoff in `Build_Plan/Mobile/` are maintainer-local and not in the public repository; the rules below are what contributors work from.

- **Subtraction is the product. Every field gets a tier before it gets a pixel:**
  - **T1 — what a technician needs day to day.** Always visible.
  - **T2 — what may be useful to see in the field.** Behind a "show more" disclosure.
  - **T3 — what can wait for a laptop.** Cut from mobile entirely.

  Default to T3. "The desktop shows it" and "it's in the Prisma model" are not arguments for T1. Reading a schema and rendering what's there is the specific way this app degrades into the dense UI it exists to replace — when a screen seems to need more, ask rather than assume.
- **Tiering applies only to fields Weavestream defines.** Customer-defined content is shown in full: an asset detail screen renders **every field on its layout**, in `position` order, no cap and no disclosure. The MSP built that layout because they needed those fields; which of their own fields matter onsite is not ours to decide.
- `AssetField.showInTable` is **not** an importance signal — it controls column density in the asset overview table. It informs the mobile *list card* (`isPrimary || showInTable`, by `position`), never the detail screen.
- Mirror the disclosure doctrine in `apps/web/src/components/ui/show-more.tsx` (build mobile's own component, don't import it): primary content — credentials, linked items — never goes inside a disclosure, and the collapsed label carries an attention indicator when what's hidden needs review, so collapsing never buries an anomaly.
- The table standard above does **not** apply here. Mobile uses card lists; do not import `DataTable`, `DataColumn`, or any `apps/web` component into `apps/mobile`.
- **Color tokens are inherited; geometry tokens are not.** Consume the existing semantic vars from `packages/shared/styles/color-tokens.css` (`--accent`, `--accent-ink`, `--accent-soft`, `--bg`, `--surface`, `--line`, `--text`, `--muted`, `--danger`) rather than literal hexes, so the user's accent preference and any future palette tweak carry over. The deliberate exception is mobile's higher-contrast `--muted` override in `apps/mobile/src/styles/tokens.css`; keep its dark, light, and system-light blocks aligned. Radii, type scale, and touch sizing are mobile's own (9–30px vs desktop's 3–8px). Where the design handoff's hexes differ slightly from the tokens, the tokens win.
- Mobile is theme-aware (Phase 4): the publish pipeline stamps one shell per accent × theme-pref pair (`{accent}-{pref}.html`), the `/m` route handler picks by the `ws_ui` cookie, and `apps/mobile/src/lib/ui-prefs.ts` syncs the account preference from `/auth/me` (rewriting the cookie client-side — it is deliberately non-HttpOnly for this). `data-theme` carries the *resolved* theme, `data-theme-pref` the raw preference; `system` stamps dark and the `prefers-color-scheme` media blocks correct first paint in pure CSS. Never per-request HTML substitution, never inline scripts (§3 + the `/m` CSP).
- Articles are **read-only** on mobile — no editor, no drafts, no version history. Note that `Article.editorMode` is `'tiptap' | 'markdown'`, so a reader must handle both `content` (ProseMirror JSON) and `markdownSource`. Never enable raw-HTML passthrough in the Markdown renderer.
- The bundle must stay statically buildable. No server-render dependency, no framework server APIs. This is what keeps a future Capacitor build a packaging step rather than a port.
- Minimum 44pt tap targets; respect `env(safe-area-inset-*)` on any screen-edge-anchored UI.
- Use `randomClientId()` (from `@weavestream/shared/browser`) rather than `crypto.randomUUID()` — the app is routinely served over plain HTTP to LAN devices during development, where secure-context crypto APIs are undefined.
- **Never persist a revealed secret to disk.** Reveal responses stay in memory and clear on blur/background. Whether *metadata* (password names, usernames, asset fields) may be cached to disk is an open decision — until it is made, do not enable a global TanStack Query persister; that plugin cannot distinguish a list query from a reveal query.
- Do not add a client-side token-refresh interceptor. `AuthGuard.silentRefresh` rotates the session cookie server-side on any expired-access-token request, so a same-origin client stays authenticated with no client logic. A 401 means the session is genuinely gone — route to login, never retry.
- Client-side org scope, filters, and cached IDs are UI conveniences only. Authorization is always re-derived server-side from the session (see §1).

### API and worker (`apps/api`, `apps/worker`)

- Validate every body, param, and query with a Zod schema from `packages/shared/src/schemas` through `ZodBody` / `ZodParam` (`apps/api/src/common/zod-validation.pipe.ts`). No new class DTOs.
- Errors are RFC 7807 problem bodies, shaped by `ProblemExceptionFilter`. Throw Nest HTTP exceptions; never build an error body by hand.
- New audit actions are registered in `AUDIT_ACTIONS` (`apps/api/src/audit/audit-actions.ts`) before use.
- Queue names and job payload schemas live in `packages/shared/src/queues`. Worker processors use `createManagedWorker()` (`apps/worker/src/common/managed-worker.ts`). The worker imports only what `apps/api` exports from `dist/public`; CI's worker build fails on anything else.

### Integrations (`apps/api/src/integrations`)

- A new pull driver follows [docs/development/integration-drivers.md](docs/development/integration-drivers.md), builds its resources with `drivers/standard-resources.ts`, and passes `driver-conformance.spec.ts`. Breeze, Action1, NinjaOne, and UniFi predate the standard — do not copy them.
- **Integrations are tolerant consumers.** Validate only the fields Weavestream reads, strip unknown keys, accept unknown enum values, and skip a bad record instead of failing the page. Never `.strict()`-mirror an upstream schema: an additive upstream release must not break a sync or need a Weavestream release.
- Pull only data Weavestream already has a place for. Do not add product features to surface new upstream fields unless asked.
- Target the provider's current API. Check the provider's deprecation and end-of-life notices before you pick an endpoint.

---

## Security

You are working on a security-sensitive application. The rules below are not suggestions. When a rule conflicts with brevity, convenience, or "the way it's usually done," the rule wins. If you cannot follow a rule, stop and explain why rather than working around it.

### 1. Authorization & Access Control

- Never create a function, endpoint, or query that can bypass a user's permission level, role, or tenant scope. Every data-access path must take the acting user/tenant as a parameter and filter on it at the query layer, not in application code after the fact.
- Never trust a tenant_id, org_id, user_id, or role value that came from the client (request body, query string, header, JWT claim that isn't signature-verified server-side). Derive it from the authenticated session on the server.
- Authorization checks belong at the entry point of every handler. Do not rely on "the caller already checked." If you write a new handler, write the check.
- IDOR is the default failure mode. Any endpoint that accepts an ID (`/things/:id`) must verify the acting user is permitted to see *that specific* ID before returning it. "Knowing the ID" is never authorization.
- Admin/superuser/impersonation paths require a separate, explicit check — never a boolean flag on the user object alone. Log every use.
- Multi-tenant queries: tenant scoping is a `WHERE` clause, not a code review comment. If an ORM call doesn't include the tenant filter, it's a bug.
- How this is enforced in `apps/api`:
  - Guards are global and default-deny. Every route that is not `@Public()` needs `@RequirePermission(action, { companyIdFrom: ... })` or `@AuthedOnly()` (`apps/api/src/rbac/require-permission.decorator.ts`). Actions are defined in `apps/api/src/rbac/permissions.ts`.
  - A new model that holds company data is added to `TENANT_SCOPED_MODELS` (`apps/api/src/prisma/tenant-scoped-models.ts`). The Prisma middleware then rejects any query on it without a `companyId` filter.
  - Lists and searches for limited operators filter on `PermissionService.allowedCompanyIds()`. This includes background-derived data (integration reconstruction, differences, sync results), not only CRUD routes.
- **API keys and MCP get the least they need.** A new capability for a non-interactive principal starts off or read-only, and an admin turns it on. Account-management and security routes take `@InteractiveOnly()`. A tool left out of the MCP tool list is not a permission boundary — the API route still needs its own check.
- **No oracles.** A response must not reveal whether a submitted value matches a stored secret, a strength score, or whether a hidden record exists to a caller who could not read it. Comparing a submitted password, TOTP seed, or note against the stored one is allowed only for a caller with reveal access, and uses a constant-time compare.

### 2. Secrets, Credentials & Sensitive Data

- Never hardcode secrets, API keys, tokens, connection strings, or passwords — not in source, not in tests, not in comments, not in commit messages, not in example values. Use environment variables or the project's secret manager.
- Never log secrets, full tokens, passwords (hashed or otherwise), bearer session/refresh/access tokens (the raw cookie values), full credit card numbers, full SSNs, or raw PII. When logging is needed, redact: show last 4 chars or a SHA-256 prefix, never the value.
  - Clarification (what "session ID" means here): the prohibition covers **bearer credentials** — anything a client presents to authenticate (the raw refresh token in the session cookie, the signed access-token JWT). It does **not** cover the opaque server-side session *row id* (`Session.id`, a random UUID). That id is never a credential — clients authenticate with a signed JWT or a hashed refresh token, never with the row id — so it is inert on its own, in the same class as `userId`. Recording it in the **audit trail** for session correlation (e.g. which session performed or attempted an action, which session was kept on a password change) is expected and encouraged. The redaction rule still applies to the bearer tokens above; it does not apply to `Session.id`.
- Never echo a secret back in an API response, even on the endpoint that just set it. Return success/failure, not the value.
  - Clarification (echo-back vs. one-time delivery): the prohibition targets **echo-back** — reflecting a secret the client itself supplied (the password it just set, the API key it just saved). Returning that value adds exposure and proves nothing the caller didn't already know. It does **not** forbid *delivering* a server-generated or server-decrypted credential that has no other channel to reach the principal authorized to hold it: MFA backup codes, the TOTP enrollment secret, and a vault password the caller is authorized to reveal. Suppressing those does not reduce exposure — it deletes the feature. Such a response is permitted only under all of the following:
    - **Always required, no exceptions.** The value is produced server-side for this specific authorized request and is never reflected from the request body. The route is authenticated, authorized for that principal, and rate-limited. The value is never logged, and never persisted **by the application** to durable browser storage or disk — an explicit user copy (clipboard, or the user saving it themselves) is permitted, since one-time delivery is pointless if the holder cannot keep it.
    - **Audit the transition that puts the secret in the holder's hands** — generation, rotation, or an authorized reveal of a secret already in service — **by reference**: a count or an id, never the value.
    - **A per-response audit row is not required** for (a) a short-lived value *derived* from an already-audited secret, which grants nothing past its window (`POST /passwords/:id/totp` — "a view, not a reveal"), or (b) re-transmission of the same not-yet-active secret inside one unfinished ceremony (an enrollment page refresh re-serving the pending TOTP secret, where activation itself is audited as `auth.mfa.enroll.complete`). Both are deliberate: per-transfer rows would swamp the audit log without adding signal.

    Echo-back of a client-supplied secret remains forbidden in every case.
- Passwords at rest: Argon2id (preferred) or bcrypt with cost ≥ 12. Never MD5, SHA-1, SHA-256, or any unsalted hash for passwords.
- Symmetric encryption: AES-256-GCM with a unique nonce per encryption. Never ECB. Never reuse a nonce. Never roll your own crypto primitives.
- Key material lives in a KMS, vault, or environment — never in the database next to the data it encrypts.

### 3. Input Handling & Injection

- SQL: parameterized queries or a query builder, every time. String concatenation or template literals into SQL is forbidden, even for "internal" or "trusted" values.
- Shell/OS commands: never pass user input through `exec`, `system`, `eval`, `child_process.exec`, `os.system`, backticks, or `shell=True`. Use argument arrays (`execFile`, `subprocess.run([...], shell=False)`) and validate inputs against an allowlist.
- Path handling: never join user input directly into a filesystem path. Resolve, then verify the resolved path is inside the expected base directory (path traversal check). Reject symlinks unless explicitly intended.
- Deserialization: never deserialize untrusted data with pickle, Java serialization, PHP unserialize, YAML.load (use safe_load), or `Function()`/`eval()` in JS. JSON only, with a schema.
- SSRF: outbound HTTP from user-supplied URLs must validate the resolved IP is not in private ranges (RFC1918, loopback, link-local, IPv6 ULA/link-local, metadata endpoints like 169.254.169.254). Re-resolve after redirects. Use `apps/api/src/common/egress/safe-fetch.ts`; do not write a new check.
- A request that carries an API key, token, or cookie never follows a redirect — the credential would go to the new host. Integration drivers use `fetchWithRetry` (`apps/api/src/integrations/drivers/driver-utils.ts`), which does not follow redirects by default; never pass `redirect: 'follow'` on an authenticated call.
- Secret detection runs on every value Weavestream stores or displays, including values derived by joining, templating, or tabulating inputs — a token split across 2 fields is still a token.
- Length limits on stored text are UTF-8 byte limits, not `string.length`.
- Server-rendered HTML: use the framework's auto-escaping. Never construct HTML with string concatenation. `innerHTML`, `dangerouslySetInnerHTML`, `v-html`, and equivalents require justification in a comment.

### 4. Authentication & Sessions

- Session tokens and CSRF tokens: cryptographically random (`crypto.randomBytes` / `secrets.token_urlsafe`), never `Math.random`, never timestamp-based.
- Cookies carrying auth: `HttpOnly`, `Secure`, `SameSite=Lax` minimum (Strict where the UX permits). Never put session tokens in `localStorage`.
- Comparisons of secrets, tokens, MACs, or signatures: constant-time (`crypto.timingSafeEqual`, `hmac.compare_digest`). Never `==` or `===`.
- Account lockout, rate limiting, and brute-force protection on every authentication endpoint, including password reset and MFA verification.
- Password reset tokens: single-use, ≤ 1 hour expiry, invalidated on use and on password change. Never reveal whether an email exists in the reset flow.

### 5. Dependencies & Libraries

- When adding a new dependency, fetch the *current* latest stable version rather than using a version from training data. Check the registry (npm, PyPI, crates.io, etc.) at the moment of adding. Pin to that version in the lockfile.
- Prefer libraries with recent commits, multiple maintainers, and a documented security policy. Flag any new dependency that hasn't been updated in 18+ months.
- Never add a dependency for a one-liner. `is-odd`-class packages are a supply-chain risk multiplier.
- When you update an existing dependency, check its changelog/security advisories for breaking changes and CVEs between the old and new version. Note any in the PR description.
- Pin Docker base images by digest (`@sha256:...`), not just by tag, for production images.
- Never introduce a dependency under a license incompatible with AGPL-3.0.

### 6. Error Handling & Logging

- Never `catch` an exception and silently swallow it. Either handle it meaningfully or re-raise. Empty catch blocks require a comment explaining why.
- Error responses to clients: generic message + correlation ID. Stack traces, SQL errors, file paths, and internal hostnames never go to the client.
- Server logs include: timestamp, correlation/request ID, acting user/tenant (ID, not name), action, outcome. Audit-relevant actions (login, permission change, data export, admin action, credential access) go to a separate append-only audit log.
- Log levels mean things: DEBUG = developer only, INFO = normal operation, WARN = anomaly worth review, ERROR = something broke, CRITICAL = page someone. Don't log routine traffic at WARN+.
- Never log or return `error.message` or `error.stack` from a Prisma, driver, or upstream error — they carry field values and provider text. Log through `describeError` (`apps/api/src/common/describe-error.ts`); show the client a fixed message.
- **The audit row commits with the change.** Write it with `audit.logWithClient(tx, …)` inside the mutation's transaction, so a failed audit rolls the change back. An audit written after the transaction, or in a fire-and-forget call, is a bug.
- A write that changes nothing writes no audit row and no version row.

### 7. AI / LLM-Specific Rules

- Treat all model output as untrusted input. Validate, schema-check, and sanitize before using it in queries, shell commands, file paths, or rendered HTML.
- Prompts that include user-controlled text must mark it as data, not instructions (delimiters, structured input). Assume prompt injection is attempted.
- Never send secrets, PII, or customer data to a third-party model API without explicit authorization for that data class.
- Tool-calling agents: every tool the model can invoke must enforce the same authorization as if a user called it directly. The model is not a trusted principal.

### 8. Code Change Discipline

- Every significant change must be appended to `CHANGELOG-SECURITY.md`. "Significant" = any new function/endpoint, any change to auth/authz/crypto/data-access, any new dependency, any change to a security-relevant config.
- When modifying an existing function, do not silently change its security properties (e.g. loosening a check, broadening a query, removing a filter). If you must, call it out explicitly and log it.
- Do not generate code that disables security tooling (linters, type checkers, CSP, SAST rules) to make a test pass. Fix the underlying issue.
- If you're unsure whether something is safe, say so and ask. A pause is cheaper than a CVE.
- `CHANGELOG-SECURITY.md` is intentionally excluded from git via `.gitignore`. Contributors do not have it: put the same content in a **Security notes** section of the PR description (new endpoints, authz/crypto/data-access changes, new dependencies, security-relevant config), and the maintainer transcribes it.

### 9. Proportional Verification

- Match verification effort to change risk.
- For minor cosmetic-only changes—colors, radii, typography values, shadows, or other design-token substitutions—do not start a development server, use a browser, run a production build, or run the full test suite unless explicitly requested.
- For those changes, limit verification to reviewing the diff, running `git diff --check`, and confirming all intended consumers use the shared token.
- Treat responsive and theme verification for token-only changes as source-level verification unless the user explicitly requests visual browser QA.
- Run browser tests only when the change affects interaction, responsive layout behavior, rendering structure, or when the user explicitly requests browser verification.

### 10. Browser Authentication

- Use http://localhost:3000 consistently for local browser testing; do not alternate between localhost and 127.0.0.1.
- If navigation redirects to `/login`, stop after the first attempt.
- Do not repeatedly retry protected routes.
- Ask the user to sign in through the built-in browser and reuse that authenticated tab.
- Never ask the user to provide credentials, MFA codes, or session cookies in chat.
- Do not inspect or manipulate browser cookies, local storage, or authentication data.
- Do not create authentication bypasses, temporary public preview routes, or test-only application changes unless the user explicitly approves them.
- If no authenticated browser tab is available, report browser verification as blocked and continue with non-browser verification.

### 11. Concurrency & Failure Handling

These are the corrections made most often to contributed code. Assume 2 requests, 2 workers, or a sync and a user run at the same time, and assume any upstream call can fail.

- **Every read-then-write is conditional on what it read.** Put the premise in the write: `tx.model.updateMany({ where: { id, companyId, updatedAt: existing.updatedAt }, data })`, and throw `ConflictException` (409) when `count === 0`. Example: `apps/api/src/passwords/passwords.service.ts`.
- Map a unique-constraint violation (`isUniqueConstraintError`, `apps/api/src/prisma/prisma-errors.ts`) to 409, not 500.
- When a job locks several rows or keys, it takes them in a fixed sorted order. Lock the parent row before you create children that depend on its state.
- Multi-step writes run in 1 transaction. Parts that belong together (a TOTP seed and its settings, a folder and its article) are written together.
- **A failed or uncertain lookup is "unknown", never "absent" or "empty".** A DNS timeout is not "no site"; an upstream error is not "zero records".
- **Never delete or overwrite on partial data.** Read everything first, then write. If any upstream page fails, fail the run and keep the stored data. A move deletes the source only after the copy is confirmed.
- A side job (enqueue, cache, notification) must not block or fail the main write. If Redis is down, the record is still saved.
- Data that cannot be decrypted or parsed is an error to report, not an empty value to save back.

---

## Code Review Output

- Present review findings inline in the response.
- Do not emit `::code-comment` directives or attach comments to source lines.
