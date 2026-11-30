---
label: Workspace Settings
icon: paintbrush
order: 800
description: Workspace branding, terminology, password access, and generator defaults.
---

# Workspace Settings

Workspace settings are managed from **Admin → Settings** by a `SUPER_ADMIN` or an operator with `SETTINGS_MANAGE`. They include branding, terminology, password access, and generator defaults — no code changes or container restarts are required.

The values are stored in a singleton `system_settings` row. Branding and terminology affect UI copy only; the password access policy controls credential visibility.

## Workspace Name

The **workspace name** appears in the top-left sidebar chip on every admin page. Set it to your organisation's name, product name, or however you want the platform identified to your users.

**Examples:** `Acme IT`, `Helpdesk`, `InfraBase`, `MyMSP`

## Workspace Subtitle

A short **subtitle** appears as muted text below the workspace name in the sidebar. This is typically a descriptor like `workspace`, `documentation`, or `IT portal`.

## Tenant Terminology

The word used for "tenant" everywhere in the UI is configurable. This is the term used in:

- Sidebar navigation labels
- Button and dialog titles
- Breadcrumbs and page headings
- Empty state messages
- Help text

### Presets

| Preset | Singular | Plural | Possessive |
|---|---|---|---|
| Company | Company | Companies | Company's |
| Client | Client | Clients | Client's |
| Department | Department | Departments | Department's |
| Tenant | Tenant | Tenants | Tenant's |
| Organisation | Organisation | Organisations | Organisation's |
| Site | Site | Sites | Site's |
| Custom | (your term) | (your plural) | (your possessive) |

The **Custom** option lets you enter any term for singular, plural, and possessive forms independently.

## Stored Settings

| Setting | Shown in | Default |
|---|---|---|
| Workspace name | Sidebar chip at the top of every admin page | `My Company` |
| Workspace subtitle | Muted text below the workspace name | `workspace` |
| Tenant term, singular | Buttons, dialog titles, help text, empty states | `Company` |
| Tenant term, plural | Sidebar navigation, breadcrumbs, column headers, page titles | `Companies` |
| Tenant term, possessive | Phrases such as "this client's assets" | `Company's` |

### Live Preview

The settings page includes a **live preview** that updates in real time as you type. The preview shows:

- The sidebar navigation with your term applied
- Example dialog titles ("New [Client]", "Edit [Client]")
- Empty state copy ("No [clients] yet")

This lets you see exactly how the UI will look before saving.

## Password Generator Defaults

Workspace-wide defaults for the [password generator](/features/passwords/#password-generator):

| Setting | Description |
|---|---|
| Default mode | Words + symbols, Passphrase, or Custom length |
| Minimum length | Minimum characters (for custom length mode) |
| Word separator | Character used between words in passphrase mode |

These defaults are used when the generator is opened without user-specific preferences. Users can override them per-session.

## Password Access Policy

Under **Passwords → Password access**, choose **All internal users** (the default) or **Selected users only** for credentials without their own internal-access list. Use **Manage users → Apply** to edit the selected-user list, then **Save password access** to persist it with step-up authentication. Super admins always have access; selected users still need company access. Active membership overrides can allow or deny one user's access in one company.

See [Managing Passwords](/guides/managing-passwords/#setting-a-global-password-access-policy) for the workflow and [Password access restrictions](/features/passwords/#access-restrictions) for the full rule order. This policy applies to lists, search, attachments, stars, related items, PDF exports, and programmatic access as the user.

## Single Sign-On

**Admin → Settings → Single sign-on** sets up sign-in with Microsoft Entra ID or another OpenID Connect provider without any environment variables. Only a `SUPER_ADMIN` sees this tab: it decides who can sign in and whether the provider's MFA replaces Weavestream's, so `SETTINGS_MANAGE` alone is not enough. Saving needs step-up authentication. For a full walkthrough, see [Set up Microsoft Entra single sign-on](/guides/sso-microsoft-entra/) or [Set up Google Workspace single sign-on](/guides/sso-google-workspace/).

The other fields show only while **Enable single sign-on** is ticked. A save while it is unticked changes only that switch (and removes the saved client secret if you asked for that): the saved provider, client ID and secret stay, so SSO can be turned on again without entering them again. Edits you made before unticking are not saved.

The provider type decides which fields you fill in. It is not stored: the tab picks it from the saved issuer URL.

- **Microsoft Entra ID** (the default for a new setup): enter the **Directory (tenant) ID**. The tab builds the issuer URL `https://login.microsoftonline.com/<tenant-id>/v2.0` from it, shows it, and accepts sign-ins from that tenant only. The government and China clouds use **Other OpenID Connect provider**, with the tenant under **Advanced settings**.
- **Other OpenID Connect provider**: enter the **Issuer URL**.

Changing the provider type empties the issuer, tenant, client ID and any client secret you typed, so a secret is never saved for the wrong provider. Changing back to the saved type brings the saved values back. A client secret also belongs to the issuer (or tenant ID) and client ID on screen when you typed it: editing either one empties it, and the tab asks for the secret again. The same goes for a saved secret: with a new issuer or client ID the tab asks for a new secret instead of showing **Secret set**.

| Field | What it does |
|---|---|
| **Enable single sign-on** | Shows "Sign in with …" on the login page. Needs the issuer, client ID and client secret. |
| **Provider name** | The name on the button. Up to 60 characters. |
| **Directory (tenant) ID** | Entra only. A GUID; the Microsoft personal-accounts tenant is refused. |
| **Issuer URL** | Other providers only. Must be https. The Entra multi-tenant endpoints (`common`, `organizations`, `consumers`) are refused. |
| **Client ID** | The application (client) ID from the provider. |
| **Client secret** | Write-only. Once saved the tab shows **Secret set** with **Replace**. To delete the saved secret, untick **Enable single sign-on**, select **Remove saved secret** and save; the value is encrypted at rest (the same key as the AI key) and never shown or returned again. Leaving it alone keeps it. |
| **Scopes** | Space separated. Default `openid profile email`. |
| **Allowed tenant ID** | Other providers only, under **Advanced settings** (shown in the open once saved). Optional: only accept sign-ins from this Entra tenant, for example a government or China cloud tenant. With **Microsoft Entra ID** it is set to the tenant ID. |
| **Link accounts by email** | First SSO sign-in connects to the active user with the same verified email. Super admins are never linked this way. |
| **Create accounts automatically** | Someone with no match gets an Operator account with no access until an admin grants it. |
| **Trust the provider's multi-factor sign-in** | A session whose ID token says `mfa` skips Weavestream's own two-factor code. |
| **Allow password sign-in** | Turn off to require SSO for everyone except super admins (break-glass). Refused (409) until at least one active super admin has linked their account at this provider. |

The tab also shows the **Callback URL** to register at the provider (with a copy button; whether it is registered cannot be checked from here), a **Test connection** button that checks the provider's discovery document, issuer match and signing keys without signing anyone in, and a short setup checklist. The test, and sign-in with a provider configured here, only contact public internet addresses; private, loopback and link-local addresses are refused. The exception is a deployment that allows private addresses for all outbound requests (`EGRESS_ALLOWED_PRIVATE_CIDRS` or `EGRESS_ALLOW_PRIVATE_NETWORKS`): the same allowance then applies here, for example to an identity provider on your own network.

**Managed by environment variables.** If `SSO_OIDC_ISSUER` is set in the deployment's environment, the environment configures SSO entirely. The tab is then read-only, shows a banner naming which `SSO_*` variables are set (never their values), and still allows **Test connection**. See [Environment variables](environment.md#single-sign-on-oidc).

Changes apply within a few seconds. Every save is audited as `settings.sso.change` with the names of the fields changed, never their values.

## Integrations

**Admin > Settings > Integrations** holds the integration priority order: which integration's values win when several sync the same asset. See [Several integrations on one asset](/integrations/#several-integrations-on-one-asset).

### OAuth integrations

Google Workspace and Microsoft 365 connect with a provider sign-in instead of an API key. There is one integration of each per install: its **App** tab holds the OAuth app, and each customer tenant is a row on its **Connections** tab. See [Google Workspace](/integrations/google-workspace/) and [Microsoft 365](/integrations/microsoft-365/).

`API_URL` and `APP_URL` must share a host (for example `APP_URL=https://ws.example.com` and `API_URL=https://ws.example.com/api`). Session cookies are host-only, so on a different API host the browser arrives at the callback signed out and the connect fails. When the hosts differ, the App tab and **Check setup** show "API_URL and APP_URL must share a host for Connect with Google or Microsoft to keep you signed in."

`API_URL` must also use `https://`. Google and Microsoft accept a plain `http://` redirect URI only for `localhost`. On any other host, the App tab and **Check setup** show "API_URL must start with https://."

The client secret is write-only: it is stored AES-256-GCM encrypted under `INTEGRATION_SECRET_KEY` and never shown again; only its last four characters are shown. Saving the app needs the integration management permission and a fresh step-up confirmation, and is recorded as `integration.oauth_app.update`; its Check setup as `integration.oauth_app.check` (outcome and step ids only). Connecting, reconnecting and disconnecting a client tenant are recorded as `integration.oauth.connect`, `integration.oauth.connect.failed` (with a reason category, never the provider's error text) and `integration.oauth.disconnect`, each with the connection id.

## What Settings Don't Change

The **branding and terminology settings** are cosmetic. Changing them preserves:

- URL paths (`/admin/companies/...` — not `/admin/clients/...`)
- API endpoints (`/api/companies/...`)
- Database column names (`companyId`)
- Log messages and audit log entries

This means you can change terminology at any time without breaking bookmarks, integrations, or audit history.
