# Weavestream Autofill — Chrome extension

A Keeper/1Password-style browser extension that auto-fills logins from your
self-hosted [Weavestream](https://github.com/Weavestream/Weavestream)
**Password Vault**. No third party in the loop: the extension talks only to
your own Weavestream server, using a revocable API key.

## What it does

- **Inline fill icon** — a small lock icon appears inside every password field
  on every site. Click it and the extension matches vault entries by the
  page's hostname (subdomain-aware), reveals the secret, and fills username +
  password. Several matches → an inline picker.
- **Popup vault browser** — click the toolbar icon to search your vault,
  fill the active tab, copy usernames, reveal/copy passwords, and copy live
  **TOTP** codes for entries that store one.
- **Right-click fill** — "Fill with Weavestream" in the context menu on any
  editable field.
- **Company scope** — restrict autofill to one company, or search across all
  companies your key can see.

## Install (load unpacked)

1. Open `chrome://extensions`.
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select this folder
   (`weavestream-autofill-extension/`).
4. Pin the icon to the toolbar.

## Connect to your vault

1. An administrator must enable **Allow API keys** in **Admin → Settings → API & MCP** (off by default).
2. Ensure two-factor authentication (TOTP) is enabled on your account (`/me?tab=security`).
3. In Weavestream, open your account menu → **API keys** (`/me?tab=api-keys`).
4. Create a key and enable **"Allow this key to reveal stored passwords"** —
   without this flag the key can list entries but every reveal is denied.
   Leave **"Allow this key to make changes"** off (the extension only reads and reveals).
   Copy the token (`ws_<keyId>_<secret>`); it is shown only once.
5. In the extension, open **Settings** (gear icon in the popup, or right-click
   the icon → Options).
6. Enter your **Server URL** (e.g. `https://weavestream.example.com` — the
   same origin you use to open Weavestream) and paste the **API key**.
7. Press **Test connection**, pick a **Company** (or keep "All visible
   companies"), then **Save settings**.

That's it — visit any login page and click the lock icon inside the password
field.

## How it works

| Piece | Role |
|---|---|
| `manifest.json` | MV3 manifest; content script on all pages, `<all_urls>` host access for cross-origin API calls |
| `lib/api.js` | Shared API client: `GET /api/v1/companies`, `GET …/passwords?q=`, `POST …/passwords/:id/reveal`, `POST …/passwords/:id/totp`, bearer `ws_…` auth, hostname matching |
| `background.js` | Service worker: settings, 60 s list cache, match/search/reveal/TOTP, context menu, forwards fills to tabs |
| `content.js` | Finds password fields, injects the fill button, fills via native setters + `input`/`change` events (React/Vue-safe), inline picker and reason prompt |
| `popup/` | Vault search, fill/copy/reveal/TOTP actions |
| `options/` | Server URL, API key, company scope, behaviour toggles |

## Security notes

- The API key lives in `chrome.storage.local` on this machine only (never
  synced, never logged). Revoke it any time from `/me?tab=api-keys`.
- Reveals are audited server-side (`password.revealed`) with your key's owner
  as the actor — the same audit trail as the web vault.
- Credentials with **Reason to view** prompt for a reason before revealing.
- Authenticated requests never follow redirects, so the bearer token can't
  leak to a redirect target.
- The extension stores no vault data on disk; the in-memory list cache lives
  only in the service worker and expires after 60 seconds.

## Limits / notes

- Reveal is throttled server-side (30/min per IP) — normal browsing never
  hits it.
- Matching is hostname-based (exact + subdomain). Entries without a URL never
  auto-match; use the popup search for those.
- Built for Manifest V3, no build step, no dependencies — the folder above is
  the shippable extension.