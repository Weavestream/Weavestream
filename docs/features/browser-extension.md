---
label: Browser Extension
icon: browser
order: 875
description: Fill logins from the Password Vault into websites with the Weavestream Autofill extension for Chrome.
---

# Browser Extension

**Weavestream Autofill** fills usernames and passwords from your [Password Vault](./passwords.md) into websites. It works in Chrome 140 or later, and it talks only to your own Weavestream server.

## Install

!!!info Coming to the Chrome Web Store
We are in the process of publishing the extension to the Chrome Web Store. This page will link to it when it is available.
!!!

During the installation, Chrome warns that the extension can read and change data on all websites. It needs this to find login fields and fill them.

## Connect

1. An administrator turns on **Allow API keys** in **Admin → Settings → API & MCP**.
2. Open **API keys** in your account (`/me?tab=api-keys`) and create a key. Turn on **Allow this key to reveal stored passwords**, and leave **Allow this key to make changes** off. Choose a short expiry.
3. Open the extension settings, enter your server URL and the key, and select **Test and connect**. The extension saves the connection only when the test succeeds.
4. Pick a company under **Company scope**, or keep all visible companies, and select **Save changes**.

To use another server or key later, select **Change connection**. **Remove connection** on the same form deletes the key from this browser. It does not revoke the key in Weavestream.

!!!warning Protect this key
The key can reveal every password that you can. The extension stores it encrypted (AES-256-GCM), but anyone who can use or copy your browser profile can still use it. Use a separate key for each computer, and revoke it if the computer is lost.
!!!

## Fill a login

- **Button in the field.** Select the Weavestream logo in a login field. One clear match fills at once. If there are several, choose one with the mouse or the arrow keys.
- **Right-click.** Select **Fill with Weavestream** on a username or password field.
- **Toolbar.** The window lists the logins for the open site. Select **Fill**, or search the vault to find another login. If you do not remember the name, select **Show all logins**.

A search shows the logins **For this site** first, then those for **Other websites**. When the scope is all visible companies, each login also shows its company, and a company name in the search narrows the logins for this site.

The **…** menu of a login has these actions:

| Action | Result |
|---|---|
| Copy username | Puts the username in the clipboard |
| Copy password | Puts the password in the clipboard and does not show it |
| Copy TOTP code | Puts the current code in the clipboard. Only for entries with TOTP |
| Show password | Shows the password until you hide it or close the window. It is not copied |
| Open in Weavestream | Opens the entry in the web app, for users with access to the admin area |

If a page asks for only the username first, the extension fills the username and reveals nothing. Use it again on the password step.

## When the extension asks first

| Situation | Why |
|---|---|
| Several entries match | Each row shows the company, so you do not use another client's login |
| The page uses plain `http` | Someone on the network can answer in place of the real site |
| The address is private, such as `192.168.1.1` | Another network can use the same address for a different device |
| The entry is saved for a parent domain | Off by default. Turn on **Suggest logins from parent domains** to see these entries |
| More entries match than one search returns | A better match can be missing |
| You fill from the toolbar on a different site | The button says **Review**. The next step shows the saved address and the site that would get the login |

`www.example.com` and `example.com` count as the same site. The scheme and port must match too: an entry for `https://` never fills an `http://` page, and an entry for port 8443 does not match port 443.

## Save and update after sign-in

After you submit a login form, the extension can offer to keep the vault in
step with what you just typed:

- **Save** — when no entry matches the site, it asks "Save this login to
  Weavestream?" and creates one in the selected company, named after the host,
  with the username and address you submitted.
- **Update** — when exactly one entry matches the site and its stored password
  differs from the one you submitted, it asks to update that entry. The entry
  is revealed and compared first, so a form that submits the same password
  again stays quiet.
- Several matches, a subdomain match, or an incomplete list never prompt: the
  extension does not guess which entry you meant.
- **Not now** silences the site for the rest of the tab's session.

Saving needs an API key minted with write access; without it the server
answers 403 and the prompt says so. The update route carries no version check
of its own, so an update overwrites whatever the stored password was at that
moment — the comparison above happens immediately before the write. Turn the
whole behaviour off with **Ask to save or update logins after a sign-in** in
the settings page.

## Appearance

The extension follows the light or dark theme of your computer. Under **Appearance** in the extension settings, you can select a fixed theme and one of the 5 Weavestream accent colors. These settings are separate from those of your Weavestream account.

## Audit

Each copy, reveal, and fill of a password writes a `password.revealed` entry in the [audit log](./audit.md) with you as the actor. Entries that need a reason ask for it. Copying a TOTP code is not recorded, the same as in the web app.
