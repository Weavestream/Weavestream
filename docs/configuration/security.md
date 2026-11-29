---
label: Security Configuration
icon: shield
order: 700
description: Hardening options, rate limits, authentication tuning, and CORS configuration.
---

# Security Configuration

Most of Weavestream's security hardening is on by default. This page documents the knobs available for tuning and the reasoning behind the defaults.

## Rate Limiting

| Variable | Default | Effect |
|---|---|---|
| `GLOBAL_RATE_LIMIT_PER_MIN` | `600` | Requests per minute per user (authenticated) or per IP (unauthenticated). Raise for high-traffic instances; lower for stricter hardening. |
| `AUTH_RATE_LIMIT_PER_MIN` | `5` | Login attempts per minute per (IP, email) pair. Keep this low. |
| `LOCKOUT_MAX_FAILURES` | `5` | Failed logins before sign-in is locked for one client: per IP, and per IP + email pair. The account-wide counter (all clients, one email) uses a ceiling of 10 times this value. One address can no longer lock an account for everyone, but about ten distinct addresses in one window can, or fewer taking turns over several windows, because each failure restarts the window. |
| `LOCKOUT_WINDOW_MIN` | `15` | Minutes a locked account remains inaccessible. |

Per-IP limits — the login lockout counter, the anonymous `GLOBAL_RATE_LIMIT_PER_MIN` bucket, and the per-(IP, email) `AUTH_RATE_LIMIT_PER_MIN` bucket — count an IPv4 client by its exact address and an IPv6 client by its **/64 prefix**. One IPv6 subscriber normally holds a whole /64 and can switch addresses inside it at will, so counting single IPv6 addresses would let one client escape every per-IP limit. An IPv4-mapped client (`::ffff:192.0.2.1`) counts as its IPv4 address. The Security Center shows an IPv6 counter as its prefix, for example `2001:db8:1:2::/64`; audit rows still record the full address.

!!!warning Don't raise auth rate limits in production
The auth rate limits protect against credential stuffing and brute-force attacks. Raising them significantly reduces their protective value.
!!!

## Password Hashing (Argon2)

| Variable | Default | Notes |
|---|---|---|
| `ARGON2_MEMORY_KB` | `65536` (64 MB) | Memory cost. Do not lower below `65536` in production. Higher is more resistant to GPU attacks. |
| `ARGON2_ITERATIONS` | `3` | Time cost. Increasing this slows login — test impact before changing. |
| `ARGON2_PARALLELISM` | `1` | Parallelism. Match to available API CPU cores for maximum throughput. |

## Session Management

| Variable | Default | Notes |
|---|---|---|
| `SESSION_MAX_AGE_DAYS` | `30` | How long a session cookie lives. Shorten for higher-security environments. |
| `ACCESS_TOKEN_TTL_MIN` | `15` | JWT lifetime in minutes. A compromised token is valid for at most this long after session revocation. |
| `SESSION_COOKIE_NAME` | `ws_session` | Rename if you run multiple Weavestream instances on the same domain. |

## Client IP Attribution

| Variable | Default | Notes |
|---|---|---|
| `TRUST_PROXY_HOPS` | `1` | Number of trusted reverse-proxy hops **between the internet and the `web` container** (i.e. the operator-managed edge tier). |

The web tier reads `TRUST_PROXY_HOPS` to resolve the real client IP from the inbound `X-Forwarded-For` chain — which is the only chain an attacker can influence — and then forwards a single sanitized entry to the API. The API does not use this knob: it honors `X-Forwarded-For` only when the TCP peer is on the private docker bridge (loopback / link-local / unique-local), which only the `web` container is. An attacker who somehow reaches `api:4000` directly has their `X-Forwarded-For` ignored and falls back to the socket peer.

Only `X-Forwarded-For` is read; `X-Real-IP` is ignored. Next.js fills a missing `X-Forwarded-For` with the address of the connecting proxy before Weavestream sees the request, so a proxy that sets only `X-Real-IP` would be recorded as its own address. Configure the edge proxy to set `X-Forwarded-For`.

Count proxies **in front of `web`** when setting this value:

| Topology | `TRUST_PROXY_HOPS` |
|---|---|
| Edge proxy (Caddy, Traefik, Nginx, …) → `web` → `api` | `1` (default) |
| CDN (Cloudflare, …) → edge proxy → `web` → `api` | `2`, only if the edge proxy trusts the CDN's addresses and appends to `X-Forwarded-For` |
| Cloudflare Tunnel: `cloudflared` → `web` → `api` | `1` |
| Cloudflare Tunnel: `cloudflared` → edge proxy → `web` → `api` | `2`, only if the edge proxy trusts the `cloudflared` address and appends to `X-Forwarded-For` |
| `web` is directly internet-facing (no edge) | `0` — see warning below. |

The table gives the expected value; your real chain decides. Open **Security Center → Connection** from outside your network and find your public IP in the **Inbound chain** row. Behind Cloudflare, the `ip=` line of `https://your-domain.com/cdn-cgi/trace` shows that IP. The correct `TRUST_PROXY_HOPS` is that entry plus every entry to its right. See [Find the correct `TRUST_PROXY_HOPS`](/deployment/tls/#find-the-correct-trust_proxy_hops) for worked examples.

Setting this too high lets a client choose its own IP. Cloudflare, for example, keeps an `X-Forwarded-For` header that the client sent and appends the real address after it, so one hop too many selects the entry the client wrote. Setting it too low collapses every request behind your edge into a single throttler bucket. Every trusted edge proxy must set `X-Forwarded-Proto`. The proxy that faces the internet may replace or append to `X-Forwarded-For`; every proxy behind another proxy must append to it, or the client entry is lost.

:::warning Direct-web deployments
If `web` is reachable directly from the internet with no reverse proxy in front, `TRUST_PROXY_HOPS=0` is the only safe value — anything higher lets a client choose their own `X-Forwarded-For` and bypass IP-based controls. With `0`, every request is attributed to the `0.0.0.0` sentinel, which means:

- Per-IP login lockout (`login:fail:ip:0.0.0.0`) is shared across all anonymous traffic — five failed logins from anywhere on the internet locks **every** anonymous client out for the lockout window. This is a denial-of-service amplifier.
- The anonymous throttler bucket is shared, so one client's traffic counts against everyone's quota.
- IP allow/deny rules cannot target real CIDRs.
- Audit rows show `0.0.0.0` for every actor.

The recommended production shape is to put a trusted reverse proxy (Caddy, Nginx, Traefik, …) in front of `web` that terminates TLS and overwrites `X-Forwarded-For`, and keep `TRUST_PROXY_HOPS=1`. See [TLS & Reverse Proxy](/deployment/tls/).
:::

The API logs a `[Topology]` warning at startup when it detects a likely-unsafe public configuration (a plain-HTTP `APP_URL` on a public host, or `TRUST_PROXY_HOPS=0` on a public host). It never blocks startup, but it surfaces a misconfigured direct-public deployment in `docker compose logs api`. To confirm forged `X-Forwarded-For` headers are ignored through your proxy, follow [Verify forged `X-Forwarded-For` is ignored](/deployment/tls/#verify-forged-x-forwarded-for-is-ignored).

## Content Security Policy

Weavestream configures a strict CSP via Helmet:

- Scripts are restricted to same-origin and a per-request nonce
- Inline scripts are disallowed except via the nonce
- `img-src` / `connect-src` are same-origin only — uploaded media is streamed through the API on the web origin, so no third-party file host needs to be allowlisted

## Egress / SSRF Guard

Every server-side outbound HTTP request goes through a safety guard that blocks loopback, RFC1918/private, link-local, multicast, and cloud-metadata addresses.

| Variable | Default | Notes |
|---|---|---|
| `EGRESS_ALLOW_PRIVATE_NETWORKS` | `false` | Set `true` only for lab/single-host installs to disable the blocklist. |
| `EGRESS_ALLOWED_PRIVATE_CIDRS` | _(empty)_ | Comma-separated CIDRs allowed while blocklist remains enabled. |

Use `EGRESS_ALLOWED_PRIVATE_CIDRS` for surgical allowlists (example: `10.42.0.0/16`) when integrating with on-prem systems.
Each blocked request is audited as `security.egress.blocked` and appears in **Admin -> Security -> Egress blocks**.

## CSRF Protection

Weavestream uses a **double-submit cookie** pattern:

1. A signed CSRF token is set in a cookie (`CSRF_SIGNING_KEY`)
2. The same value is expected in an `X-CSRF-Token` request header
3. Server compares and rejects mismatches

This is transparent to users and does not require configuration beyond ensuring `CSRF_SIGNING_KEY` is set to a random secret.

## Health Endpoints

`GET /health` is now liveness-only and returns `{ "status": "ok" }`.

Detailed diagnostics moved to authenticated endpoints:

- `GET /health/ready` (authenticated readiness checks)
- `GET /health/queues` (authenticated and requires `AUDIT_READ`)

## Admin Security Controls

- **Security Center (`/admin/security`)** provides visibility into login events, active lockouts, rate-limit blocks, active sessions, API keys, remote AI connections, and egress blocks.
- Access requires `SECURITY_READ` capability (or `SUPER_ADMIN`).
- **Connection diagnostics** (`/admin/security?tab=diagnostics`, or `GET /api/v1/security/whoami`, same `SECURITY_READ` gate) report how the current request was attributed — resolved client IP, socket peer, whether forwarding was trusted, the inbound `X-Forwarded-For` chain, the `TRUST_PROXY_HOPS` value the web tier applied next to the API container's value, and interpretation notes (for example a hop-count mismatch between `web` and `api`, a chain shorter than the hop count, or a private resolved IP). Use it to verify client-IP attribution behind your real proxy; see [Find the correct `TRUST_PROXY_HOPS`](/deployment/tls/#find-the-correct-trust_proxy_hops) and [Verify forged `X-Forwarded-For` is ignored](/deployment/tls/#verify-forged-x-forwarded-for-is-ignored).
- **IP rules (`/admin/ip-rules`)** allow global ALLOW/DENY rules for IPv4 and IPv6 addresses and CIDR ranges (for example `192.0.2.1`, `10.0.0.0/8`, `2001:db8::1`, `2001:db8::/32`) with priority ordering. IPv6 values are stored in canonical lower-case, compressed form. Zone IDs (`fe80::1%eth0`), brackets, ports, and IPv4-mapped forms (`::ffff:192.0.2.1`) are rejected; an IPv4-mapped client already matches IPv4 rules.
- **Catch-all rules are per address family.** `0.0.0.0/0` matches every IPv4 client and never an IPv6 client; `::/0` matches every IPv6 client and never an IPv4 client. To deny everyone you have not allowed, add both — for example ALLOW `203.0.113.0/24`, then DENY `0.0.0.0/0` and DENY `::/0`. Many visitors connect over IPv6 (Cloudflare, including Cloudflare Tunnel, forwards visitors' IPv6 addresses), so a rule set with only `DENY 0.0.0.0/0` still lets them in. The IP rules page and the Security Center show a warning when one family has a DENY catch-all and the other family has no catch-all.
- Managing IP rules requires `IP_RULE_MANAGE` capability.
- Changes are audited (`security.ip_rule.create`, `security.ip_rule.update`, `security.ip_rule.delete`).
- Rules are enforced at **both** layers: the API rejects every API call from a denied IP with `403`, and the Next.js proxy rejects HTML page renders with `403` (so a blocked IP doesn't see a login form). The page-layer enforcement polls the API every 30 seconds, so admin changes propagate to page renders within that window; API enforcement is immediate. If the API is unreachable the page layer fails open (last-known ruleset, or no rules on cold start) — matching the API's own fail-open posture so a broken backend can't lock everyone out.
- Static asset paths under `/_next/*` are excluded from the page-layer block (they bypass the Next.js proxy by design). A blocked IP can still pull anonymous JS/CSS bundles but cannot reach any HTML page or API endpoint. The internal poll endpoint (`GET /api/v1/ip-rules/active`) is internal-only, enforced by **two** layers: the web proxy returns `404` for it (so it is never reachable from a browser through `/api/*`), and the API requires **both** a private TCP peer (loopback, link-local, RFC1918, IPv6 ULA) **and** a token derived from `COOKIE_SIGNING_KEY` that the web tier presents. Because `web` and `api` share the same `.env`, this works out of the box on standard compose deployments with nothing to configure. **Custom (non-compose) deployments must give the `web` container the same `COOKIE_SIGNING_KEY` as `api`**, or the page-layer poll is rejected and page-render IP enforcement fails open (API-side enforcement is unaffected) — the web logs a `WARN` when this happens. Routing `web → api` over the public internet is still not supported.
- **Self-block guard:** create / update / delete refuses any change that would leave the requesting admin's own IP under a DENY rule. The 400 error names the offending CIDR. To deliberately block your own range, add a higher-priority ALLOW for your specific IP first. The guard checks IPv6 admins the same way and follows the per-family catch-all rule above: from an IPv6 address, `DENY ::/0` is refused, while `DENY 0.0.0.0/0` is accepted and shows the missing-counterpart warning.

### Recovering from a self-imposed IP block

The self-block guard catches the obvious mistakes (typo'd CIDR, accidentally deleting the ALLOW that was shielding you), but it isn't bulletproof — long-running tabs, multi-instance race windows, and rules added programmatically can all still land you on the wrong side of a DENY. If you find yourself locked out of `/admin/ip-rules`, use whichever of the three escape paths matches what you have to hand. They're listed easiest first.

**1. Connect from a different IP.** A phone hotspot, VPN to a different exit, a coffee-shop network, or any other path that gives you a different public IP is the lowest-friction recovery. Sign in normally and edit or disable the offending rule in `/admin/ip-rules`. The page-layer cache means your old IP starts being blocked within ~30 seconds, and removing the rule lets you back in within the same window.

**2. Shell into the API host and call the API on `localhost`.** `IpRuleGuard` evaluates the IP that Express resolves from the request — and for a request whose TCP peer is `127.0.0.1` with no `X-Forwarded-For`, that resolved IP is `127.0.0.1`. As long as you haven't deliberately authored a DENY rule for loopback, a curl from inside the API container or the host bypasses the block entirely. Recipe:

```bash
# 1. SSH into the host, then exec into the API container
# (prefix with `sudo` if your user isn't in the `docker` group)
docker exec -it weavestream-api sh

# 2. Authenticate (this hits IpRuleGuard with peer=127.0.0.1, which is not in your DENY rule)
TOKEN=$(curl -s -X POST http://localhost:4000/api/v1/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"you@example.com","password":"your-password"}' \
  | jq -r '.accessToken')

# 3. List rules and delete (or disable) the offending one
curl -s -H "Authorization: Bearer $TOKEN" http://localhost:4000/api/v1/ip-rules | jq '.items'
curl -X DELETE -H "Authorization: Bearer $TOKEN" \
  http://localhost:4000/api/v1/ip-rules/<rule-id>
```

The cache invalidates on delete so the change takes effect immediately on the API; the page-layer catches up within 30 seconds.

**3. Modify the database directly.** If you have no other network and no shell on the API host but you do have database access, you can fix it in SQL:

```sql
-- Find the offending rule
SELECT id, cidr, action, priority, enabled FROM "IpRule" ORDER BY priority;

-- Either disable it (preferred — preserves the audit trail)
UPDATE "IpRule" SET enabled = false WHERE id = '<rule-id>';

-- Or delete it outright
DELETE FROM "IpRule" WHERE id = '<rule-id>';
```

The API caches the enabled-rules list for 30 seconds, so your change takes effect within that window. To force immediate effect, restart the API container — the in-memory cache is rebuilt from the database on the next request.

## HIBP Breach Checking

| Variable | Default | Notes |
|---|---|---|
| `HIBP_ENABLED` | `true` | Disable for air-gapped deployments that cannot reach `api.pwnedpasswords.com`. |

The check uses k-anonymity — only the first 5 characters of the SHA-1 hash leave the server.

## `NODE_ENV`

Setting `NODE_ENV=development` is intended for local development only. In development mode:

- Stack traces are included in error responses
- Some CSP directives are relaxed
- Some cookie flags may be disabled

**Never run `NODE_ENV=development` in production.**
