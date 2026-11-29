---
label: Client Portal
icon: browser
order: 720
description: Read-only per-tenant portal for client users, with server-side field scoping.
---

# Client Portal

Each tenant in Weavestream has a dedicated **Client Portal** — a read-only interface where `CLIENT_USER` accounts can view the data their operator has chosen to share with them.

## URL Structure

The client portal is accessible at:

```
https://your-instance.com/portal/<company-slug>
```

Each tenant has a unique slug. Client users are granted access to specific companies via [Memberships](/features/users/).

## What Client Users Can See

Client users only see content explicitly marked as visible to them. Everything else is stripped server-side before the response.

| Section | Visibility control |
|---|---|
| Articles | Articles with `visibleToClients = true` |
| Assets | Asset records, with fields where `visibleToClients = true` |
| Passwords | Passwords with `visibleToClients = true` |
| Domains | Domains with `visibleToClients = true` |
| Photos | Gallery of uploaded images |

## Server-Side Field Scoping

Field-level visibility is enforced on the **server**. When an asset record is fetched for the client portal, all fields marked `visibleToClients = false` are stripped from the response payload before it is sent to the browser. This prevents a client from seeing sensitive fields even if they inspect network traffic.

## Client User Access

Client users have one global role, `CLIENT_USER`, and a **read-only** membership in each tenant they can open. There are no separate client administrator or viewer roles: a client user cannot manage other client users, create or edit content, or reach the admin interface. Operators manage client accounts and memberships from the admin interface.

Tags are shared across all tenants, so the portal does not list them: for a client user the tag list is empty and creating a tag is refused with 403. Tag names still appear on the assets a client user can open.

## Authentication

Client users log in through the same login form as operators, at `/login`. After authentication, they are redirected to their portal. Client users cannot access the admin interface — any attempt to navigate to `/admin` routes returns a 403.

Forced TOTP MFA applies to all accounts, including client users.

## Credential Access in the Portal

Passwords marked `visibleToClients` are accessible in the portal. The same access controls apply as in the admin vault:

- Reveal audit trail (every decryption logged)
- Optional reason-to-view prompt
- User whitelist restrictions

## Customising What Clients See

From the admin interface, operators control visibility per entity:

- **Articles** — toggle `visibleToClients` on each article
- **Asset fields** — toggle `visibleToClients` per field in the layout builder
- **Passwords** — toggle `visibleToClients` per password record
- **Domains** — toggle `visibleToClients` per domain

No code changes or separate content management is required — it is all configured through the existing admin UI.
