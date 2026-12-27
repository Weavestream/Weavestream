---
label: Browser Extension
icon: browser
order: 875
description: Fill logins from the Password Vault into websites with the Weavestream Autofill extension for Chrome.
---

# Browser Extension

**Weavestream Autofill** fills usernames and passwords from your [Password Vault](./passwords.md) into websites. It works in Chrome 140 or later, and it talks only to your own Weavestream server.

## Install

The extension is not in the Chrome Web Store. Load it from the source code of the same version as your server:

1. Get the `apps/browser-extension` folder from the Weavestream repository.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Select **Load unpacked** and choose the folder.

Chrome warns that the extension can read and change data on all websites. It needs this to find login fields and fill them.

## Connect

1. An administrator turns on **Allow API keys** in **Admin → Settings → API & MCP**.
2. Open **API keys** in your account (`/me?tab=api-keys`) and create a key. Turn on **Allow this key to reveal stored passwords**, and leave **Allow this key to make changes** off. Choose a short expiry.
3. Open the extension settings, enter your server URL and the key, and select **Test connection**.
4. Pick a company, or keep all visible companies, and save.

!!!warning Protect this key
The key can reveal every password that you can. Chrome stores it unencrypted in your browser profile. Use a separate key for each computer, and revoke it if the computer is lost.
!!!

## Fill a login

- **Button in the field.** Select the shield in a login field. One clear match fills at once.
- **Right-click.** Select **Fill with Weavestream** on a username or password field.
- **Toolbar.** Search the vault, then fill, copy the username, show the password, or copy the TOTP code.

If a page asks for only the username first, the extension fills the username and reveals nothing. Use it again on the password step.

## When the extension asks first

| Situation | Why |
|---|---|
| Several entries match | Each row shows the company, so you do not use another client's login |
| The page uses plain `http` | Someone on the network can answer in place of the real site |
| The address is private, such as `192.168.1.1` | Another network can use the same address for a different device |
| The entry is saved for a parent domain | Off by default. Turn on **Match subdomains** to see these entries |
| More entries match than one search returns | A better match can be missing |
| You fill from the toolbar on a different site | The message shows the saved address and the site that would get the login |

`www.example.com` and `example.com` count as the same site. The scheme and port must match too: an entry for `https://` never fills an `http://` page, and an entry for port 8443 does not match port 443.

## Audit

Each reveal and fill of a password writes a `password.revealed` entry in the [audit log](./audit.md) with you as the actor. Entries that need a reason ask for it. Copying a TOTP code is not recorded, the same as in the web app.
