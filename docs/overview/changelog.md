---
label: Changelog
icon: versions
order: 600
description: Release notes for all Weavestream versions.
---

# Changelog

All notable changes to Weavestream are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to [Semantic Versioning](https://semver.org/).

---

## [Unreleased]

### Added

- **A demo for the browser extension.** `apps/browser-extension-demo` is a small site with fake companies and logins, for people who want to try Weavestream Autofill before they set up a server. It runs on Cloudflare and has no connection to a real Weavestream server.
- **UniFi sites can be mapped to companies one by one.** The Organizations list shows one row per site, so a console that serves several customers can be split between them. Devices and clients are read for the mapped site only. A console and its sites cannot be mapped together; existing whole-console mappings keep working until you replace them.
- UniFi devices can be mapped by kind (switches, access points, gateways, other) to different asset types.
- **Turning on a UniFi device kind after Devices adopts the existing assets.** When you turn off **Devices** and turn on Switches, Access points, Gateways or Other devices, each device that already has an asset under **Devices** is taken over by its MAC address instead of getting a second asset. The asset keeps its place, its history and its links, and its name and fields follow UniFi from then on. A MAC address that matches two or more assets is skipped and reported on the sync run, and nothing is guessed. Adoption only happens while **Devices** is off, and only within the same company.
- **UniFi devices show a UniFi section on the asset page.** Each device has Device and Site groups: model, kind, state, firmware, update available, MAC, IP, adoption and last restart, managed, and the console and site names. Devices read through a site also show Health (uptime, heartbeat, CPU, memory, load and uplink throughput), Ports (totals, ports up, PoE in use and one line per port) and Radios (channel, width, standard and retries). The section is read-only. Details are read for every device of a site, paced within UniFi's limit of 100 requests a minute per console, so a large site makes the sync slow (up to about 20 minutes a run at 600 devices). Above 600 devices per site, the rest show **Details not loaded this run**. A failed read shows **Unavailable** without dropping the rest of the section.
- **UniFi client filters.** Each UniFi organization mapping can narrow its clients: only wired or only wireless clients, skip guest-network clients, or only clients with a name. Empty means no filtering, as before. Filters apply to Clients only. Filters by fixed IP address or by minimum time connected are not offered, because UniFi's client list does not report them reliably. Tightening a filter archives the clients it now excludes after two full syncs at least 12 hours apart, unless a mass-removal hold holds them back.
- **UniFi Clients are off by default for new integrations.** A new UniFi integration starts with **Clients** off, and with the legacy **Devices** and **Other devices** resources off; switches, access points and gateways stay on. Setup never needs Clients. Existing integrations keep the settings they already have.

### Changed

- **Devices and device-kind resources can no longer be on together.** For UniFi, turning on **Devices** while **Switches**, **Access points**, **Gateways** or **Other devices** is on (or the other way round) is refused, because each device would be written twice. Turning either side off is always allowed. A new UniFi integration starts with **Devices** off.
- **Warning for existing integrations that have both on.** If an integration already has **Devices** and a device-kind resource turned on, **Map layouts** shows a warning naming the two. Nothing is changed for you: turn one of them off.

### Fixed

- **Browser extension:** a change to another server no longer shows "Could not save the connection" after it was saved, and **Remove connection** now shows the empty form after it deletes the key.
- **UniFi consoles with many sites now list every site.** The site list was read one page only.
- **Company name suggestions now also work for UniFi.** The Organizations tab offers **Suggest matches** for a UniFi integration, and its consoles and sites are compared by name. UniFi reports no email domains, so suggestions use names only.

## [1.21.0] - 2026-12-27

### Added

- **Weavestream Autofill, a Chrome extension for the Password Vault.** We are in the process of publishing it to the Chrome Web Store. This release adds the server part that it needs. The extension fills logins on websites from a button in the login field, the right-click menu, or a toolbar window. The window lists the logins for the open site with the company of each one, searches the vault or shows all of it, and copies usernames, passwords and TOTP codes. It has the Weavestream look in light and dark. It uses an API key that you create for it and stores that key encrypted, and it asks before it fills when several clients' entries match, the page uses plain `http`, or the address is private. A new read-only API route, `GET /api/v1/passwords`, searches or lists the vault entries of every company that the caller can see, without secrets. See [Browser Extension](../features/browser-extension.md). Thanks to [@onlinegill](https://github.com/onlinegill) for the contribution. ([#187](https://github.com/Weavestream/Weavestream/pull/187))

## [1.20.0] - 2026-12-27

### Added

- Cloudflare domain sync can now **automatically archive expired domains** when Cloudflare drops their registration. The option is off by default, and only someone with full access to every company can turn it on. Expired domains stay visible while Cloudflare still lists them. A domain is archived only when a second sync, at least 12 hours after the first one that missed the registration, still cannot find it. Each archive appears in the audit log and can be undone in Domains. ([#186](https://github.com/Weavestream/Weavestream/issues/186))

### Changed

- Cloudflare domain sync now fails, and changes nothing, when Cloudflare returns an incomplete list. Before, domains left out of such a list could be flagged as no longer on the account.
- A domain that changes while a Cloudflare domain sync runs is now skipped and updated by the next sync. If a sync stops partway, the domains it already updated are still checked right away.
- Adding or changing an integration now saves its audit log entry in the same step, so neither can exist without the other. The entry for a new Cloudflare integration also shows when automatic archiving is on.

### Fixed

- **Renaming an asset-reference field no longer leaves outdated links.** After a change to the field's slug or link label, linked items could show a link twice, or keep a link after the field was cleared. Each link now remembers the field that made it. The upgrade matches existing links to their fields and deletes none; leftover links of a renamed field go away the next time someone saves the asset in the web app, or changes that field in the mobile app. Links made by hand or by an integration do not change.

### Security

- **Client users no longer get hidden expiry dates.** The company **Expiring soon** feed returned the name and date of asset fields hidden from clients to a client user who called the API directly. It now leaves these fields out.
- **Client users no longer see links made by a hidden asset-reference field.** The linked items of an asset showed the linked asset and the field's link label, also when the field was hidden from clients. The list of link labels is now empty for client users.
- **Saving layout fields through the API no longer exposes a hidden field by omission.** When `visibleToClients` is left out for an existing field, the field keeps its setting. Before, it became visible to clients. The layout editor always sends the setting and was not affected.
- **Client users no longer see the names of parent and child companies.** These can be other tenants.
- **Client users no longer see the error text of domain checks,** which can contain internal addresses. They still see each check's status and results.

## [1.19.1] - 2026-12-23

### Fixed

- An expired domain at Cloudflare Registrar no longer shows as **OK** because the registry added a year to its public WHOIS date. Domain checks use Cloudflare's expiry date and status, also when the WHOIS lookup fails, and a renewal triggers a new check right away. The domain stays listed as **Expired** after Cloudflare drops the registration, until you archive it. ([#186](https://github.com/Weavestream/Weavestream/issues/186))

### Security

- **Dependency updates clear 4 new advisories.** None could be exploited through Weavestream. `es-toolkit` 1.54.0 (used by Mermaid diagrams) fixes [GHSA-mc5p-3gj7-h877](https://github.com/advisories/GHSA-mc5p-3gj7-h877), `hono` 4.13.27 (used by the MCP SDK) fixes [GHSA-fchq-xxfc-3c5m](https://github.com/advisories/GHSA-fchq-xxfc-3c5m), and `parse5` 8.1.1 (used only in tests) fixes [GHSA-wp8c-jm64-5g84](https://github.com/advisories/GHSA-wp8c-jm64-5g84). `koa` moves to 3.3.1, outside the range listed for [GHSA-hmmp-q352-cg4j](https://github.com/advisories/GHSA-hmmp-q352-cg4j). Weavestream already ignores the `Host` header that issue depends on.
- Updated React, NestJS, Tiptap, BullMQ, Helmet and the API logger to their current releases.

## [1.19.0] - 2026-12-20

### Added

- In **[Racks](/features/racks/)**, staff can document front and rear equipment, link assets, share shelves and reserve individual positions. Find available space for a new device, open its rack from **Physical location** on the asset page, or print a dated elevation for a site visit. Purging a linked asset leaves its position for review and can retain its name as a rack label, unless that name was scrubbed from the asset's history. Restoring a rack whose assets are now mounted elsewhere asks you to confirm converting those links to labels. Contractors and operators who work in the portal get a read-only **Racks** page there.
- Add photos with optional captions to a rack. The same images appear under **Photos → Racks** for the company. Select a thumbnail in either view to open the original in a new tab. If you select a HEIC or HEIF file, Weavestream asks you to save it as JPEG or PNG before uploading.

### Changed

- The **Credentials** card on asset details now uses the same accent colour and icon size as **Linked items** and **Attachments**.
- Rack links in **Physical location** now show a rack icon. You can also click the icons in **Linked items** to open their links.

## [1.18.0] - 2026-12-20

### Added

- **Include in IPAM** is on by default for new and existing IP address fields. Uncheck it in an asset layout for shared references such as gateways or DNS servers. IPAM excludes those values from occupancy, utilization and conflicts for staff and portal users. The fields still validate and store addresses.
- **Insert link** in the Markdown article toolbar searches the current company's assets, articles and passwords, just like typing `@` in the rich-text editor. Pick a result to insert an inline link in Edit or Split view.
- **Insert diagram** in the Markdown article toolbar offers five editable Mermaid templates for network topologies, flowcharts, sequence diagrams, entity relationship diagrams and state diagrams. Choosing a template opens Split view with a live preview. Image, Insert link and Insert diagram appear in Edit and Split views.

### Changed

- The Markdown editor shows icons only for Image, Insert link and Insert diagram when the toolbar is narrow.
- **Password strength estimates now account for more repeated words, dates and Unicode characters.** Scores can change when you create a vault entry or edit a password or its scoring context. Existing scores stay in place until recalculated.
- **The Markdown editor handles links pasted over formatted text more reliably.** This update also includes fixes for resizing the editor and preview panes.
- **Mobile development now uses Vite 8.4.4.** This includes the [security fix for network-exposed development servers](https://github.com/advisories/GHSA-p4f5-76q4-ffq7). Developers should reinstall dependencies before restarting the mobile dev server.

### Fixed

- The Markdown editor now opens on a fresh page load even when browser storage is unavailable. Split view restores saved pane widths after the page loads.
- Markdown articles in the client portal now disable record links when the company has no portal address, matching rich text.
- The Markdown link picker's sizing now applies only to its own suggestions.
- Mermaid diagrams now load on a hard refresh without a server rendering error and pick up the selected accent when the stylesheet arrives late.
- Fixed an error when pressing Enter or applying block formatting in an empty rich-text paragraph.
- The article link picker finds devices and other assets by partial name, including hyphenated hostnames.

### Security

- **Local storage refuses symbolic links** at the configured storage root and within company directories. A rejected link produces an operator warning and a generic server error.
- **Custom API requests preserve JSON fields and handle header names case-insensitively.** Explicit content types take precedence over the JSON default.
- The Breeze contract check rejects linked source files and directories, reads through validated file descriptors and escapes upstream text in its Markdown report.
- **The web app now uses Next.js 16.5.3.** This includes the [December 15 security fixes](https://github.com/vercel/next.js/releases/tag/v16.5.2) for cross-site scripting, information disclosure and denial of service. Rebuild or update the web image to apply the fixes.

### Upgrade notes

- **Local storage.** If you use symbolic links for storage, point `FILE_STORAGE_DIR` at the real directory and replace links inside it with real files or directories before upgrading. The API and worker require `O_NOFOLLOW` support. Standard Linux Docker installations already provide it.
- **Custom API integrations.** Rename any headers called `__proto__`, `constructor` or `prototype` in any letter case. Remove or rename `__proto__` keys at every level of a POST body. Definitions using these reserved names now fail validation.
- **Upgrading from 1.10.0 or earlier.** Start 1.16.1 once before upgrading to 1.18.0 so it can remove legacy scheduled jobs from Redis. Skipping this step can cause jobs to run twice.

## [1.17.0] - 2026-12-15

### Changed

- **otplib is updated to 13.6.0.** Sign-in, step-up and password TOTP codes are the same as before, and enrolled authenticator apps keep working. The MFA enrolment QR code now leaves out the period, digits and algorithm, which authenticator apps assume (30 seconds, 6 digits, SHA-1). A password TOTP secret with no data before its `=` padding is now refused, and an entry saved with one asks you to enter the secret again.
- **The background job queue moves to BullMQ 6 and ioredis 6.** Jobs and schedules that the previous release left in Redis keep running, with no action needed.

### Fixed

- **Password TOTP codes now match other authenticator apps.** Entries with a period other than 30 seconds showed the 30-second code, and SHA-1, SHA-256 and SHA-512 entries with a short secret showed a code no other app shows. Affected entries now show the correct code, with no action needed. ([#130](https://github.com/Weavestream/Weavestream/issues/130))

### Security

- **The Docker images run on Node.js 24.24.0,** a security release that fixes 4 high-severity flaws in HTTP/2, TLS and crypto ([release notes](https://github.com/nodejs/node/releases/tag/v24.24.0)). CI runs on the same version.
- **The single sign-on flow cookie is now encrypted.** It carries the `state`, `nonce` and PKCE verifier from the start of a sign-in, step-up or account link to the provider's return, and for step-up and linking the user and session the flow is bound to. It was signed, so nobody could change it, but anyone who obtained the cookie could read it. It is now also encrypted with AES-256-GCM under `INTEGRATION_SECRET_KEY`. All other cookie protections and checks stay the same.

### Upgrade notes

- A single sign-on sign-in, step-up or link that is in progress during the upgrade fails with "expired". Start it again. If you run more than one API replica, a retry can fail the same way until every replica runs the new version.
- If you upgrade from 1.10.0 or older, upgrade to 1.16.1 first and start it once. Releases from 1.10.1 to 1.16.1 remove the old repeatable jobs that 1.10.0 and older left in Redis, and this release cannot remove them. If you skip this step, some scheduled jobs can run twice.

## [1.16.1] - 2026-12-13

### Fixed

- **Breeze syncs no longer add asset versions when nothing changed.** The site inventory, device inventory and installed software resources each wrote their own revision into the **Source Revision** and **Source Fingerprint** fields of the site or device asset, so every run added 2 or 3 versions and filled the 500-version history in a few days. Only the sites and devices resources write these fields now. On existing installs, the **Field mappings** tab shows these 2 mappings as "Not sent in the last sync" for those 3 resources: you can remove them.

## [1.16.0] - 2026-12-06

### Added

- **Integrations can sync once a day at a set time.** The sync schedule picker has a new **Daily at a set time (UTC)** option, so you can spread integrations across the night.

### Fixed

- **Concurrent integration syncs no longer exhaust the worker's database connections.** On small hosts, syncs that started together failed with "The native target write failed."
- **Integration sync schedules now run in UTC on every host,** as the schedule picker shows.

### Security

- **Client users see only what is marked visible to clients.** Files from asset fields hidden from clients, including files later cleared from such a field, are no longer listed, opened, deleted or found in search by client users: an upgrade migration marks these files from asset values, version history and the audit log. A file cleared from a hidden field before asset version history existed, whose asset audit rows were removed or scrubbed, cannot be found this way and stays visible to client users as a panel attachment: delete it from the asset panel if clients must not see it. IPAM, articles, companies, passwords, assets, versions and files no longer give client users staff names or ids, company notes, password change notes, integration ids, or addresses from hidden fields. Client users get an empty tag list, and filtering the asset list by a field hidden from them answers as for a field that does not exist. Client users can reveal only the current secret of a shared password, not its earlier versions. They no longer see the links of an article hidden from them, and Ask anything counts only the files they can open. Staff can no longer change the links or files of a password they may not open.
- **User managers can no longer act on accounts with more authority than their own.** Without super admin rights, they can no longer re-issue an invite, reset MFA, edit, deactivate, or revoke sessions or keys for an account with a higher role, more capabilities or more global access, and they can grant only what they hold. Re-issuing an invite asks for step-up, accepting an invite signs out the user's other sessions, and the last active super admin cannot be demoted or deactivated. Adding company members in bulk needs the same permission as adding one, and so does changing a client user who has company memberships to a staff role. Client users can no longer read a company's member list, and their memberships are always read-only: an upgrade migration sets old full-access client memberships to read-only. A setup link works only while the user who issued it may still manage the account, so links issued before this release for an account their issuer may no longer act on stop working. Setup links are redacted from logs and error responses.
- **Failed sign-ins no longer lock an account for everyone.** Failures are counted per IP address, per IP address and email, and per email. The per-IP and per-IP-and-email counters lock at `LOCKOUT_MAX_FAILURES`, and the per-email counter locks at 10 times that value, so one client that knows an address can no longer keep its owner out. Security Center shows each counter with its own limit.
- **A TOTP code works only once.** A code used for sign-in, MFA enrolment or step-up is refused if it is used again, with "That code was already used. Wait for the next one." A repeated code is audited as `auth.mfa.verify.replayed` or `security.stepup.replayed` and does not count as a failed attempt. If Redis cannot record the code, the code is not accepted.
- **Backups keep the database password off the `pg_dump` command line.** The worker passes the password in the child's environment, where other local users cannot read it through `ps`, and removes it from backup errors.
- **A replayed AI connection code or refresh token revokes the connection before the request is answered.** Before, a token stored during the replay could work for a short time, or for up to an hour if the revocation failed to save. If the revocation fails now, the request answers with a server error.
- **handlebars is updated to 4.7.10.** It is a development dependency of the test tooling and is not used by the application.
- **The boot error no longer prints generated encryption keys.** When a required key such as `JWT_SIGNING_KEY` is missing, the API and worker now name the missing keys and say how to generate them with `openssl rand -base64 32` or `scripts/keygen.sh`. Before, the error held freshly generated keys, which container platforms copy to shared log stores, and a crash loop wrote a new key on every restart. Generate keys on the host and add them to `.env`.
- **Updated DOMPurify to 3.5.1** to address published advisories ([GHSA-hrxw-jjj6-2g2j](https://github.com/advisories/GHSA-hrxw-jjj6-2g2j), [GHSA-qm7q-q8h9-jg8q](https://github.com/advisories/GHSA-qm7q-q8h9-jg8q)).

### Upgrade notes

- Migrations `0100_upload_file_field_flag` and `0101_client_memberships_readonly` apply automatically. `0100` adds a column to uploads and marks the files that asset values, version history or the audit log show in a FILE field. `0101` sets full-access memberships of client users to read-only.
- Backups refuse a `DATABASE_URL` that holds a raw `#`, a password with a raw `?` or `/`, or a raw `@` after the host (for example in the database name or `application_name`). Percent-encode these characters (`#` is `%23`, `@` is `%40`). Parameters only Prisma uses, such as `schema` and `connection_limit`, are not passed to `pg_dump`.
- A TOTP code just used to sign in cannot be used again for step-up. Wait for the next code.
- A setup or password reset link stops working when its issuer is deactivated or deleted, loses the **Manage users** capability, or may no longer manage the account. Generate a new link for the user.

## [1.15.0] - 2026-12-02

### Added

- **HaloPSA integration.** A one-way sync from HaloPSA brings in clients as companies, their sites, and their users as people. Users join the shared People layout by email, so one person stays a single record across Microsoft 365, HaloPSA and your other integrations. It adds company match suggestions you confirm before a company is created, an opt-in company profile fill that never overwrites a hand-edited field, and an "Open in Weavestream" link from a Halo record that is checked against the signed-in user's access. See [HaloPSA](/integrations/halopsa/).
- **Google Workspace single sign-on guide.** [Set up Google Workspace single sign-on](/guides/sso-google-workspace/) walks through the Google Cloud and Weavestream settings step by step.
- **The audit log says why a single sign-on token was refused.** An `auth.sso.login.failure` entry with the reason `invalid_token` now also has a `detail` code, such as `issuer`, `audience` or `signature`. It never holds values from the token.

### Changed

- **Organization mappings follow company access.** An operator with **Configure integrations** but access to only some companies now sees only the mappings of those companies, and changes or deletes only those of companies where they have full access. Listing a source's organizations needs access to every company, and adding a mapping needs full access to every company (no read-only membership).
- **The New integration dialog lists drivers by name.** The first available driver by name is selected when the dialog opens.
- **Microsoft 365 users can carry the Entra object ID.** Map it in the People layout to guard matches by email: a person whose stored Entra object ID differs is reported as an identity conflict and is not written.

### Fixed

- **The single sign-on setup checklist no longer asks every provider for `auth_time`.** It is needed only when you trust the provider's multi-factor sign-in, and Google does not send it. The checklist also says to limit the application to your own organization.

### Security

- **cross-spawn is updated to 7.1.2 and ws to 8.23.1.** This fixes GHSA-ghv9-86vm-4v8m (command injection when spawning batch files) and GHSA-37g9-w4hg-h9qr (memory exhaustion through automatic pong replies). The cross-spawn advisory applies only on Windows, and Weavestream runs on Linux. ws comes in through the article HTML renderer, which opens no WebSocket connections.
- **hono, @hono/node-server, seroval and qs are updated to their latest patch releases.** This clears the remaining moderate and low audit advisories: path, middleware and validation bypasses in hono 4.13.23 and @hono/node-server 2.1.11 (both used by the MCP SDK), serialization injection in seroval 1.6.12 (used by the mobile app's router), and a `stringify` crash in qs 6.16.2 (used by Express). `pnpm audit --prod` now reports no known vulnerabilities.

### Upgrade notes

- Migration `0099_integration_mapping_profile_fill` applies automatically. It only adds two columns with defaults to integration company mappings, so nothing changes at deploy: company profile fill stays off for every mapping until you turn it on.
- An operator with **Configure integrations** who can reach only some companies now sees and changes fewer organization mappings than before. Give that operator access to every company if they need to manage all mappings.

## [1.14.0] - 2026-11-29

### Added

- **Restore a single field from password history.** Next to the captured name, username and URL, **Restore this username** (or URL or name) brings back one field without touching the password. Restoring adds a new version and keeps the current one in history.
- **Asset version history.** Every change to an asset is now kept as a version, with who changed it, when, and what the changed fields were before. Open an asset and use the **Version history** panel to compare versions and restore a single field or a whole version. Restoring never overwrites history: it adds a new version. Assets that already existed start their history the first time they are edited. At most 500 versions are kept per asset, an operator can prune older ones with the `prune-asset-versions` CLI command, and users with the asset purge permission can erase a value from history. See [Asset Management](/features/assets/#version-history).
- **Single sign-on with OpenID Connect (Microsoft Entra ID first).** Set `SSO_OIDC_ISSUER`, `SSO_OIDC_CLIENT_ID` and `SSO_OIDC_CLIENT_SECRET` to let people sign in with your identity provider. It is off unless configured, password and TOTP sign-in keep working, and `SSO_LOCAL_LOGIN=false` limits password sign-in to super admins. First sign-ins can link to an existing user by email or create an Operator with no access. See [Single sign-on (OIDC)](/security/authentication/#single-sign-on-oidc). Under **My account → Security → Single sign-on** a signed-in user can link or unlink their own provider account (a fresh confirmation is required); this is how super admins link, since they are never matched by email. An operator can remove a user's links and revoke their access with the `sso-unlink` CLI command, and SSO sign-ins count in the **Security Center**.
- **Set up single sign-on from the settings page.** **Admin → Settings → Single sign-on** configures sign-in with Microsoft Entra ID (or another OpenID Connect provider) with no environment variables: issuer, client ID, a write-only client secret, account rules, a **Test connection** button and the callback URL to register. Pick **Microsoft Entra ID** and enter only the tenant ID, or **Other OpenID Connect provider** and enter its issuer URL. The fields show only while **Enable single sign-on** is ticked. If `SSO_OIDC_ISSUER` is set in the environment, the environment still wins and the tab is read-only. Turning off password sign-in is refused until a super admin has linked their account. See [Workspace Settings](/configuration/workspace-settings/#single-sign-on) and [Set up Microsoft Entra single sign-on](/guides/sso-microsoft-entra/).

### Changed

- **Password history shows the name, username and URL of every version.** Earlier usernames can be read straight from the list, and the fields that changed are highlighted. Notes, passwords and TOTP secrets stay encrypted and are only shown through **Reveal**. Client-portal users still see only the history metadata (who changed which fields, and when), never these captured values.
- **Option cards look the same everywhere.** The platform capabilities picker in the create and edit user dialogs, **Include passwords (plaintext)** in the export wizard, and the internal access choice on a password use the shared option cards. The export option no longer turns the card red; its warning text turns red while it is selected. Arrow keys now move between the two internal access choices.

### Fixed

- **A user can be moved off the Operator role again.** Changing an Operator to Super admin or any other role failed with "globalAccess and platformCapabilities are only valid for OPERATOR users", and the role stayed Operator. ([#131](https://github.com/Weavestream/Weavestream/issues/131))
- **Integration assets now take their title from the layout's primary field.** A sync named the asset with the integration's own label (for NinjaOne the device's system name, which Windows cuts to 15 characters) and set it back on every run, even when the primary field held a different value. The title now follows the primary field, as it does when you edit an asset, and the integration's label is used only while the primary field is empty, holds no plain text or number, or is hidden from clients (so a sync never copies a private value into the name client users see). Assets adopted from an existing asset keep their name. On the first sync after upgrading, assets whose title differs from their primary field are renamed once and get a version entry. ([#132](https://github.com/Weavestream/Weavestream/issues/132))
- **Saving a password no longer lists notes as changed every time.** A field is flagged as changed only when its value differs, so unchanged notes, password or TOTP no longer create a change entry. So that saving can never confirm a guessed secret, a re-sent password or TOTP secret still counts as changed on credentials that require a reason to view, and for API keys and MCP connections without reveal access. Versions saved before this release keep the change markers they were recorded with.
- **Changing a password's name, username or URL now updates its strength score.** The score checks whether the password contains those values, so it went stale when only they changed.
- **Single sign-on Test connection no longer reports Connected when the provider's token address redirects.** Sign-in does not follow that redirect, so it failed after the test had passed. The test now fails and says why. When the issuer name does not resolve, the test now says the issuer could not be reached, not that the address is not allowed.
- **Outbound requests time out while the server name is still being looked up.** The time limit on requests to integrations, AI providers and single sign-on providers now starts before the DNS lookup, so a slow DNS server can no longer keep a sync, a sign-in or a connection test waiting past the limit.

### Security

- **New sign-in password hashes use the standard Argon2 parameter order.** The `argon2` library is updated from 0.45.1 to 0.45.2, which npm marks as the fix for a hash-encoding bug. Version 0.45.1 wrote the cost settings as `m=…,p=…,t=…` instead of the order the Argon2 hash format requires (`m=…,t=…,p=…`). The hash itself was never wrong, so every existing password keeps working and nobody needs to reset or sign in again.
- **Next.js is updated to 16.4.6.** This fixes seven advisories published for 16.4.3: GHSA-pc58-hwjq-p385, GHSA-7qx7-33qx-rqx2, GHSA-f3mh-rxg3-f5g2, GHSA-rhh4-g77r-r9qj, GHSA-vvgp-ww4w-46vf, GHSA-vc7v-qv4w-wrv8 and GHSA-mfr8-8qww-v76h. Two can apply to a self-hosted install: the `/api` proxy forwards upstream responses (GHSA-pc58, response desync behind some HTTP/1.1 proxies), and the image optimizer is used (GHSA-7qx7, SVG accepted while disabled). The other five cover Edge runtime route handlers and `use cache`, which Weavestream does not use.
- **Error responses and their log lines no longer include the query string.** When a check such as the rate limit or CSRF protection refused a request before it reached its handler, the error body's `instance` field and the log line held the full URL. For a single sign-on callback, that URL carries the authorization code and state. Both now hold only the path, as the access log already did.

### Upgrade notes

- Migrations `0096_sso_identities`, `0097_sso_settings` and `0098_asset_versions` apply automatically. They only add tables and columns, and nothing changes at deploy: single sign-on stays off until you configure it, and asset history starts on each asset's next edit.
- On the first integration sync after upgrading, assets whose title differs from their layout's primary field are renamed once, and each rename adds a version entry.

## [1.13.2] - 2026-11-16

### Added

- **Save articles without publishing.** Open the arrow next to **Publish** and select **Save draft** to save a new or existing article and stay in the editor. New articles saved this way show **not published** on the article and **draft** in the article list. They stay hidden from client users until **Publish** applies the chosen **Visible to clients** setting. A draft on an already published article still shares its text with other users, including clients when the article is visible to them.
- **Discard a saved article draft.** On a published article, **Discard draft** in the same menu removes the draft and restores the published version. To remove an article that has never been published, archive it instead; its draft is kept if you restore it later.

### Changed

- **Sidebar item counts are on by default for new users.** New accounts see the counts next to sidebar entries. Existing accounts keep their current setting. To change it, go to **Your profile → Appearance**.

### Fixed

- **Cancel keeps saved article drafts.** **Cancel** only discards unsaved changes; a draft saved manually or by autosave stays available. Saves run in order, edits made during a save keep their **unsaved** marker, and the editor prevents further edits while a save that leaves the page completes.
- **Backup schedule actions fit on laptop screens.** Removed the **Timezone** and **Notify** columns so **Run now**, **Edit**, and **Delete** stay in view. The timezone remains in the cron tooltip and mobile card, and notification recipients remain in the **Edit** dialog.
- **Backup schedule validation errors are visible.** A name is required before saving or opening the MFA prompt. Validation errors appear under the affected field, other errors appear at the top of the dialog, and a failed save scrolls the first error into view instead of appearing to hang.
- **Claude Code and other local MCP apps can sign in with a changing callback port.** With **Any MCP app**, apps described by a client metadata document can now use any port on an allowed HTTP loopback callback, fixing `invalid_redirect_uri` during sign-in. The callback host and path must still match; **Claude and ChatGPT only** continues to refuse loopback callbacks.

### Upgrade notes

- Migration `0095_user_show_item_counts_default_on` applies automatically and changes the sidebar item count default for new accounts only. Existing preferences are preserved.

## [1.13.1] - 2026-11-07

### Added

- **Breeze: the Breeze version on each sync run.** Each run saves the Breeze release (from `GET /health`) and the partner API schema version. Open a run on the **Runs** tab to see them. A run whose Breeze release differs from the previous run shows a **new version** tag and names both versions. **Test connection** names both versions too. A failed version read never fails or slows the sync. See [Breeze: Breeze version on each run](/integrations/breeze/#breeze-version-on-each-run).
- **Breeze: weekly early warning for new Breeze releases.** A scheduled check compares the newest Breeze release with the partner API fields, endpoints, and schema version Weavestream reads, and fails with a list of the changes. It reads the Breeze source as text and needs no secrets. See [Breeze: Early warning for new Breeze releases](/integrations/breeze/#early-warning-for-new-breeze-releases).

### Changed

- **Integrations archive a record only after two missed full syncs.** A record a full sync does not see is noted, not archived. It is archived when a full sync at least 12 hours later also misses it. The Runs tab shows records that were missed but not archived as **not seen**. Nothing is archived on the first full sync after the upgrade.
- **Sync holds instead of mass archiving.** When a full sync would archive at least 3 records and at least 10% of a resource for one company, nothing is archived and the integration page shows a hold. When Breeze stops sending a field that was always present, the affected pages write nothing and the page shows a field hold, so a renamed field never blanks synced data. Select **Accept changes from Breeze RMM** next to **Run sync now** to accept an expected change. See [Breeze: Sync holds](/integrations/breeze/#sync-holds).
- **Breeze: a new partner API schema version pauses the sync.** Weavestream does not read a response with a schema version it does not know. The run shows **paused**, nothing is written or archived, and the integration page shows an **Unknown source version** hold. Select **Accept changes from Breeze RMM** to continue with the new version, or wait for a Weavestream release that knows it. Before, the run failed.
- **Breeze: one bad record no longer stops the run.** Two records with one identity but different content, records that give one subnet different facts or gateways, a gateway that is not valid, and a "blocked" notice Weavestream cannot read now skip only the records concerned, with a gap that names the reason. Last-known-good data is kept and nothing is archived. A run stops only for a cursor that repeats or for data from a Breeze organization other than the one requested.
- **Mass-removal holds show as warnings.** A run whose full sync held a mass removal now shows **warnings** and the number of records **held for review** on the Runs tab, instead of a plain **succeeded**.
- **Breeze: backup articles no longer show an empty "Restore capabilities" section.** Breeze stopped sending restore capabilities on backup configurations (at least since Breeze v0.111.1), so the section was always empty. Each backup article is updated once on the next sync.
- **Breeze: a dependency sets the order only.** A resource now runs even when a resource it depends on failed. Each record whose parent is not synced becomes a missing-dependency gap for that record.
- **Breeze: Weavestream withholds a value, not a record.** When a value looks like a credential, Weavestream replaces it with `[withheld]` and syncs the rest of the record. In a script, only the matched part is replaced. The run shows **warnings** with the record, the count, and the field paths, never the value. Records that were withheld before now sync on the next run, in place, with no duplicate. See [Breeze: values withheld in place](/integrations/breeze/#missing-dependency-or-blocked-definition).

### Fixed

- **Breeze: passwords passed as command-line flags in scripts are withheld.** A script line such as `--password=value`, `--password value`, `-Password:value`, or `/password:value` now shows `[withheld]` in place of the password (also when the value starts with a dash, as in `--password=-value`, and for a number assigned with spaces, as in `$Password = 123456`). A quoted password that contains an escaped quote, such as `'a''b'` or `"a\"b"`, is now withheld in full. When languages read a backslash before a quote differently, as in PowerShell `$Password = 'a\'; $Token = 'b'`, both values are withheld, and the run shows a warning.
- **Breeze: an accepted schema version stays accepted for incremental syncs.** After **Accept changes from Breeze RMM**, the next incremental sync no longer pauses again on the same version.
- **Breeze: a disabled resource no longer skips Device relationships.** Device relationships depends only on sites, devices, virtual machines, and network equipment, not on every other Breeze resource. ([#111](https://github.com/Weavestream/Weavestream/issues/111))
- **Breeze: one withheld or unreadable record no longer fails the run.** The resource finishes, its dependents run, and the Runs tab shows **warnings** with the records that were not written. Last-known-good data is kept and nothing is marked stale, as before.
- **Breeze: plain names and script text are no longer read as credentials.** Weavestream no longer withholds a value because it contains a word such as "password", or because a name reads like a passphrase. It withholds only credential-named fields with a value, credential assignments, and values with a known credential shape. An empty credential field (for example an empty S3 destination form) shows as empty. ([#112](https://github.com/Weavestream/Weavestream/issues/112))

### Security

- **Breeze credential values are withheld in place.** Breeze removes credential fields before it exports a record. Weavestream also replaces a value that looks like a credential with `[withheld]` before it writes the record. Before, Weavestream withheld the full record. Withheld values are never stored, logged, or shown in run warnings.
- **Accepting source changes needs `integration.manage`.** **Accept changes from Breeze RMM** archives held removals and accepts a new schema version or a missing field. It runs as a full sync, cannot be a dry run, and is audited as `integration.sync.accept_source_changes`.
- **The Breeze version read sends no credentials.** Each sync run reads `GET /health` on the configured Breeze URL without the API key, through the same outbound request checks as other integration calls.

### Upgrade notes

- Update the **API, web, and worker together**. Migrations `0092_integration_sync_holds`, `0093_integration_source_version_hold`, and `0094_integration_sync_run_source_version` apply automatically. They only add columns. No new environment variables are required.
- Nothing is archived on the first full sync after the upgrade. Records a full sync does not see are archived only when a second full sync, at least 12 hours later, also misses them.
- Breeze records that were withheld as secrets sync on the next run, with only the matched values withheld, and do not create duplicates. Breeze backup articles change once, because the empty **Restore capabilities** section is removed.

## [1.13.0] - 2026-11-05

### Added

- **Custom API integration.** Read records from a JSON-over-HTTPS API that has no built-in integration. In **Admin → Integrations → New integration**, pick **Custom API** and describe the API in a form: authentication (none, bearer token, header, basic, or OAuth client credentials), extra headers, where the organizations are, where the records are, how pages work, and which path in each record holds each field. The driver is read-only and pull only. See [Custom API Integration](/integrations/custom-api/).
- **One Items resource for any kind of record.** Items can be devices, users, licenses, or anything else. On **Items fields**, pick the **Target asset layout**, map each field to a layout field, and set the match keys. On the first sync, an item links to an asset you already have when the match value is equal. One integration fills one layout; add a second Custom API integration for a second kind of record.
- **Test each part of a definition.** Each section has a **Test** button that reads the first page and shows the parsed records, the value each path found, and the keys of the first record. Click a key to fill the path input you selected last. Each test is audited as `integration.custom_api.test`, without values, headers, or secrets.
- **Import and export definitions.** **Import definition** and **Export definition** move a definition between instances as JSON. The file never holds a secret. The browser checks an imported file and lists each problem with its path before anything is saved.
- **Open records in the source app.** An optional link template gives each synced record an **Open in** link.

### Changed

- **Integrations that need no credentials show it.** The integration list shows **not needed** in the Credentials column, and the Organizations tab allows mappings, when the definition uses no authentication.

### Security

- **Saved credentials do not follow a host change.** Changing the base URL (or the Custom API token URL) to a different host for Action1, Breeze, NinjaOne, UniFi, or Custom API requires the credentials again in the same save. Weavestream refuses to send saved credentials to a new host.
- **Custom API requests stay on the configured host.** Every request path is joined to the HTTPS base URL and cannot leave its host or path prefix. Redirects are refused, the timeout covers the whole response body, and response size is limited.
- **Credentials stay write-only.** Custom API credentials are stored encrypted and are never shown again, logged, or exported. Test results hide values under keys that name a credential.
- **Each Custom API integration has its own asset identity.** Records from 2 Custom API integrations with the same record ID never share an asset.

### Upgrade notes

- Update the **API, web, and worker together**. No migrations and no new environment variables are required.

## [1.12.0] - 2026-11-04

### Added

- **Import Markdown files as articles.** The company Articles page has an **Import** action for `.md` and `.markdown` files. Review titles, destination folder, and client visibility before importing up to 100 files. Titles come from headings, front matter, or filenames; conflicts receive numbered suffixes without overwriting existing articles. Progress and per-file results identify failures and uncertain outcomes. See [Importing Markdown Files](/guides/writing-articles/#importing-markdown-files).
- **Export a layout's assets to CSV.** **Export → Visible columns (CSV)** or **All fields (CSV)** downloads the current search, archive, and tag-filtered list, up to 5,000 rows. Read-only staff can export. Files, tags, references, and rich text become readable cell values; Vaultwarden links are excluded, spreadsheet formulas are escaped, and each export is audited. See [CSV Export](/features/assets/#csv-export).
- **Global password access policy.** Under **Settings → Passwords → Password access**, choose **All internal users** (the default) or **Selected users only** for credentials without their own access list. **Manage users** opens a searchable selection dialog; **Apply** returns to settings and **Save password access** saves with step-up authentication. Super admins retain access, client users follow **Visible to clients**, and selecting a user never grants company access.
- **Password access per company member.** Set **Use global policy**, **Allow**, or **Deny** on the company Members page or a user's Companies list. An active override applies to credentials without their own access list in that company and ends when the membership expires or is revoked. Changing an override or its lifecycle requires step-up authentication. A credential with its own list uses that list first. See [Password Access Restrictions](/features/passwords/#access-restrictions).

### Changed

- **Asset search includes field values.** Company and layout lists, including portal lists, match names and indexed field text such as serial numbers, IP addresses, choice labels, numbers, dates, file names, and tag names. Press **Enter** to stack removable search pills; every term must match, and words may match different fields. Searches accept up to 10 terms, each with up to 8 words and 200 characters. The mobile asset-reference picker and MCP `list_assets` use the expanded matching too.
- **Consistent radio and checkbox controls.** Settings and account preferences share option cards with visible native indicators, accent borders, and soft accent fills for selected choices. Inline checkboxes also use the shared control.

### Fixed

- **Asset field filters match what users enter.** Text filters trim whitespace and ignore case, dropdowns accept labels or slugs, and a shared field slug matches across layouts when no layout is selected. Invalid filters and over-limit searches show a removable-filter banner instead of silently appearing as an empty result.
- **Asset search text stays current.** Choice-label changes and tag renames or deletions rebuild affected index rows. Numbers, dates, file names, and tag names are indexed, with automatic background refresh for existing assets. Rebuilds take an asset row lock so a concurrent older rebuild cannot overwrite corrected client-visible text.
- **Company-scoped reads work for membership-only operators.** Search-hit enrichment, starring records, asset indexing, company-logo validation, and alert entity-name lookups now supply explicit company scope where required.
- **Markdown editor dependency copies are aligned.** CodeMirror and Lezer core packages are pinned to one version each, preventing extension-identity errors and missing highlighting from duplicate copies.
- **Membership edits preserve expiry times.** Edit dialogs use local date-time input values and submit only changed fields, avoiding UTC shifts, validation failures on unchanged expired dates, and unnecessary step-up challenges on role-only edits.

### Security

- **Password access is enforced across read paths.** Global policy and membership overrides apply to lists, details, reveals, attachment access and search, stars, related items, PDF exports, and API keys or MCP acting as the user. Creating a credential without its own list is refused when the creator could not read it.
- **PDF exports belong to their requester.** Only the requester or a super admin may read a job's status or download its file. The worker checks current password policy and membership overrides before gathering credentials, their attachments, and related-item links; missing or inactive requesters receive no password entries.
- **Membership override changes cannot race past step-up.** Updates and revocations check the locked membership row before writing. Reactivation succeeds only while the row is still revoked, and concurrent membership creation returns a conflict instead of overwriting another request's access settings.

### Upgrade notes

- Update the **API, web, and worker together**. Migrations `0089_asset_search_reindex`, `0090_password_access_policy`, and `0091_membership_password_access` apply automatically. Existing password access is preserved: the global policy starts at **All internal users** and memberships at **Use global policy**. No new environment variables are required.
- Existing asset search text refreshes in the background. The API runs an early pass; the updated worker logs **Asset search text refreshed (final pass)** when finished. Newly indexed values on old assets may not match until then. A failed refresh retries on the next service start; no manual reindex is normally needed.
- PDF jobs queued before requester tracking omit password entries and their attachments when processed by the updated worker, and only super admins can retrieve those legacy jobs. Request a new export if needed. See [Upgrades](/deployment/upgrades/).

## [1.11.1] - 2026-11-01

### Changed

- **Asset lists load beyond the first 200 records.** The company Assets page and layout lists in admin and the client portal now follow every API page, up to 5,000 matching assets. Tag filters, sorting, and selection work across the loaded list. If more records exist, the count shows a **+** and a warning says how many are shown.
- **Bulk asset actions support larger selections.** Archive, restore, and permanent delete now split selections into requests of up to 500 assets. If a request fails or the connection drops, completed actions are reported and failed or unprocessed assets stay selected for retry.
- **TypeScript path configuration is consistent across apps.** Removed redundant `baseUrl` settings and made local path aliases explicitly relative in application and test configurations.

### Fixed

- **Timestamps follow the viewer's configured timezone.** User last login, company creation, article activity, asset activity, integration sync dates, and the portal access-expiry message now use the effective timezone instead of the server's timezone.
- **Asset date-time fields no longer shift between server and browser.** Values saved without a timezone display exactly as entered; values with `Z` or an explicit offset display in the viewer's timezone. Layout columns sort by the displayed time, and date-only fields keep their calendar day.
- **Asset expiry calculations no longer depend on the server's timezone.** **Expiring soon**, expiry email alerts, and dismissal checks now interpret date-time values without a timezone as UTC. Date-only values remain midnight UTC, and values with an explicit timezone keep their stated instant. Existing dismissals on UTC deployments remain valid.

## [1.11.0] - 2026-10-28

### Added

- **Choose your AI provider.** **Admin → Settings → AI** now has a **Provider** choice: **OpenAI**, **Anthropic**, or **OpenAI-compatible** (Ollama, LM Studio, vLLM, OpenRouter and similar). OpenAI and Anthropic use their standard endpoints automatically; a custom endpoint for a proxy or gateway is under **Advanced**. Migration `0088_ai_provider_settings` sets the provider for existing installs from the saved URL: `api.openai.com` becomes OpenAI, `api.anthropic.com` becomes Anthropic, and every other URL stays OpenAI-compatible with no change in behavior.
- **Native Anthropic support.** With the Anthropic provider, "Ask anything" uses Anthropic's Messages API: the system prompt is cached, strict tool schemas are used where the model supports them, and a model keeps its reasoning between tool calls in the same reply. An optional **Anthropic workspace ID** is available for keys that are not limited to one workspace.
- **Background model and reasoning effort.** A **Background model** handles chat titles, proposal introductions, and article summaries, so a small, fast model can do that work. **Reasoning effort** (under **Advanced**) defaults to **Provider default**; other settings map to the nearest value each model supports.
- **Reply check on Test connection.** **Test connection** now also sends one short prompt to the selected model and shows whether it replied, with the reason when it did not (for example a timeout or a reply cut off by the output limit).

### Changed

- **Redesigned AI settings page.** Provider cards, grouped Connection, Models, and Features sections, sliders for the token limits with a **Use default** action, and a fixed Save and Reset bar. The form shows when the server caps the reply budget and blocks an output limit at or above the context window.
- **Higher default reply budget for "Ask anything".** When **Max output tokens** is blank, Weavestream now requests up to 16,384 output tokens (was 8,192), which leaves reasoning models room to think. With the default 32,768-token context window, the prompt budget falls from 24,576 to 16,384 tokens. Custom values are unchanged. If your model accepts fewer than 16,384 output tokens (for example older GPT-4 Turbo or Claude 3.x models, or some local servers), set **Max output tokens** under **Admin → Settings → AI → Advanced**.
- **Clearer errors for cut-off or refused replies.** Chat, titles, and summaries now report a reply that hit the output limit or that the model refused as an error, and chat shows a clear message for each case.

### Security

- **Saved AI API key stays with its endpoint.** Saving a different endpoint URL now requires a new API key or removal of the saved key, so the saved key is never sent to a new host. Connection tests already followed this rule.

## [1.10.5] - 2026-10-26

### Added

- **Open in Action1 or NinjaOne from the asset page.** Synced Action1 endpoints and NinjaOne devices now have an **Open in** button in their integration section. Action1 links use the integration's configured region. NinjaOne links open the matching dashboard for agent devices, network devices, virtual machines, and cloud monitors. Existing non-agent NinjaOne devices need one sync to store their device kind before the link appears; agent devices and Action1 endpoints need no resync.

### Fixed

- **Worker development mode on Node 26.** Updated `thread-stream` so the worker no longer crashes at startup under `node --watch` on Node 26.12.1 or later.

### Security

- **Updated application and transitive dependencies.** Updated Next.js, Nodemailer, Undici, DOMPurify, `body-parser`, `multer`, `happy-dom`, `ip-address`, and `fast-uri` to address published advisories. Dependabot now keeps Node type definitions on the runtime's major version.
- **Pinned the Node runtime.** API, web, and worker images use Node 24.22.1 Alpine by version and digest, and CI uses the same Node patch release.

## [1.10.4] - 2026-10-22

### Fixed

- **MCP apps behind Cloudflare could not sign in.** With **Any MCP app**, signing in from an app whose client metadata document is behind Cloudflare or a similar firewall failed with `invalid_client` and `client_id metadata document fetch failed`. Weavestream sent the request with an empty User-Agent, and the firewall answered with a challenge page. It now sends `weavestream-oauth/1.0 (+https://weavestream.io)` when it fetches a client's metadata document or signing keys. Nothing else about which apps can connect has changed.

## [1.10.3] - 2026-10-22

### Added

- **Connect any MCP app.** A new choice under **Admin → Settings → API & MCP → Which AI apps can connect**: **Claude and ChatGPT only** (the default, unchanged) or **Any MCP app**. With **Any MCP app**, Claude Code, Gemini CLI, Cursor, self-hosted assistants and other apps connect with only the `/mcp` address: each user signs in with MFA and approves the connection, as before. Apps that register themselves are marked **Not verified** on the consent page and in the connection lists. Changing the choice needs MFA step-up and is audited; changing back refuses other apps' connections without deleting them. See [MCP Server](/integrations/mcp/#which-ai-apps-can-connect).
- **Open in Level from the asset page.** The Level RMM section on a device now has an **Open in Level** button next to its title that opens the device in Level's web app in a new tab. The link is built from the synced device id when the page loads, so nothing new is stored and no resync is needed.

## [1.10.2] - 2026-10-14

### Changed

- **Smaller MCP tool results.** Every tool now returns compact JSON, and `list_layouts` returns each layout's id, name, slug, status and field count instead of every field definition (about 2 KB instead of about 100 KB on a stock install). Use `get_layout` for a layout's fields. `list_layouts` also accepts an optional `q` filter.
- **Field formats in the MCP tool descriptions.** `create_asset` and `update_asset` now tell the AI app the value format for each field type, for example E.164 for phone numbers and plain text for rich-text fields.

### Fixed

- **Worker fails to start after upgrading to 1.10.1.** The `worker` container restarted in a loop with `Nest can't resolve dependencies of the PermissionService`. It now starts normally. If you kept the 1.10.0 worker as a workaround, upgrade it with the other containers.
- **Search in Markdown articles.** Words with underscores (`my_script.ps1`, `update_article`) lost their underscores in search text and excerpts, and code blocks were left out of search. Both are now indexed as written, as they already were for rich-text articles. **After you upgrade, existing Markdown articles are refreshed automatically** in the background: the `api` container runs a first pass when it starts, and the `worker` container runs the final pass when it starts (its log shows `Markdown article search text refreshed (final pass)`). Nothing to run by hand.
- **Discarding a draft or archiving an article** no longer restores the search text the published version had when it was saved; it is derived again from that version's body.
- **Duplicate dropdown option slugs.** A dropdown or multiselect field could end up with two options sharing one slug, which made a stored value show the wrong label. The layout editor now gives a new option a free slug and marks a duplicate in red, and saving a layout with one is refused. If an existing field has duplicates, change the slug of the newer option before you next save that layout, then re-select the value on affected assets.
- **Remote MCP behind a firewall.** [TLS & Reverse Proxy](/deployment/tls/#bot-protection-challenges-and-waf-rules) now explains how bot protection, challenges and WAF rules block ChatGPT and Claude, and which paths to exempt.

## [1.10.1] - 2026-10-14

### Added

- **Connect ChatGPT and Claude.** A remote MCP endpoint at `https://<your-instance>/mcp` lets ChatGPT on the web and claude.ai use Weavestream's MCP tools without a local process or an API key. A user adds the address in the AI app, signs in with their normal Weavestream login and MFA, and approves the connection with a fresh MFA step-up. A connection acts only as that user, is **read-only** unless they allow changes, can never see passwords, TOTP codes or vault notes, and cannot delete anything. Its token works only on `/mcp`. Only ChatGPT and Claude can connect; no external identity provider is needed. See [MCP Server](/integrations/mcp/).
- **Allow remote AI connections.** A new instance switch under **Admin → Settings → API & MCP**, off by default. Changing it needs MFA step-up and is audited; off refuses every connection without deleting them.
- **AI connections lists.** **Account → AI connections** lists your connections and revokes them. **Security center → AI connections** lists every user's connections; an administrator with the user-management permission revokes any of them (MFA step-up). Approving and revoking are audited, and every change made through a connection records the connection's id (`mcpConnectionId`) next to the user.

### Changed

- **Settings tabs.** The **Security** tab under **Admin → Settings** is split: password generator defaults are under **Passwords**, and the API key and remote AI connection switches are under **API & MCP**. Old links to the Security tab open **API & MCP**.
- **Revoking access revokes AI connections too.** Changing your password, signing out other sessions, an MFA reset, a re-invite, deactivation, and the `reset-password`, `reset-mfa` and `rotate-sessions` CLI commands now revoke remote AI connections along with API keys, and the warnings and confirmations say so.
- **Local MCP server.** The local (stdio) server and the remote endpoint share one tool catalogue, and the local server now uses MCP SDK 1.32.1. Build it with `pnpm --filter @weavestream/mcp... build`, which also builds the shared package it now depends on.

### Fixed

- **401 responses to `POST` requests.** The web tier returned `500` instead of `401` when the API refused a `POST` with a body (for example after a session ended). It now passes the `401` and its `WWW-Authenticate` header through.
- **Clean API shutdown.** The API now closes the Redis connections it gives its job queues when it stops.

## [1.10.0] - 2026-10-13

### Added

- **Level RMM integration.** Read-only sync of Level RMM devices with a pasted Read-only API key. Each top-level Level group maps to a company; devices match existing assets by serial number. Hostname, manufacturer, model, operating system, CPU, RAM, storage, MAC address, IP address and role fill the layout's own fields; a **Level RMM** section on each asset shows status, storage per partition, network, security, available patches, active alerts and memory and disk detail. The setup guide and **Check setup** are shown on the integration. See [Level RMM](/integrations/level/).
- **Integration sections on assets.** A driver can attach a read-only detail card to a synced asset, with grouped values, icons and usage bars that turn amber at 80% and red at 95%. Sections are replaced on every sync and never shown to client users.
- **Map layouts and match-first.** Drivers that suggest layouts add a **Map layouts** tab to pick a layout and match field per resource. On sync, a record whose match value equals exactly one unlinked asset you created adopts it (ignoring upper and lower case) instead of creating a duplicate; several candidates are reported and nothing is linked. Adopted assets keep your name; assets the integration created follow the source name. When the picked layout has no field for the match value, **Create field** adds it to the layout on save (audited like any layout field change).
- **Integrations fill layout fields, and your edits win.** Drivers can declare standard facts (hostname, OS, RAM, ...). **Map layouts** shows one row per fact, pre-set to a fitting layout field, **Create field** or **Don't sync**. A sync writes every mapped field the first time, then fills empty fields and follows the source while a field still holds the value the integration wrote last. A field someone changed is never overwritten: it is listed as a **difference** at the bottom of the integration section on the asset and on the integration's new **Differences** tab, with **Use <source> value** and **Keep ours** (one at a time or in bulk). Resolving needs permission to edit assets in that company and is audited.
- **Several integrations on one asset.** Match-first also links a record to exactly one asset another integration already syncs (same email or serial number), so the same laptop from two RMMs, or the same person from two directories, is one asset with one section per integration. Two or more matches are reported and nothing is linked; an asset is never shared within one integration, and assets from integrations that do not fill layout fields are never shared. An **integration priority order** under **Admin → Settings → Integrations** (drag, or **Up** and **Down**; saving needs MFA step-up and is audited) decides whose values fill each standard field: lower integrations only fill empty fields and list a different value as a difference in their own section. See [Several integrations on one asset](/integrations/#several-integrations-on-one-asset).
- **Unavailable resources are skipped, not failed.** When a tenant cannot provide a whole resource (for example devices it is not licensed or permitted to read), or a mapping still has a resource enabled that its driver no longer offers, that resource is skipped with a warning on the run. The run succeeds, the other resources sync, and assets already linked to it are not marked stale or archived.
- **Google Workspace integration.** Read-only sync of customer tenants, connected by OAuth: one Google Workspace integration per install, whose **App** tab holds the OAuth client (secret encrypted and write-only, saving needs MFA step-up and is audited) and whose **Connections** tab lists one connection per customer with **Connect a client**, **Reconnect**, **Disconnect**, last sync and status. Each grant is encrypted bound to its connection, a sync only loads the connection of the mapping's own tenant, and the flow uses a single-use state bound to the signed-in user and PKCE. Syncs the tenant, users with licences and mailbox, Drive and total storage, groups, and Chrome and mobile devices. A step-by-step setup guide with copy buttons is shown in the app, and **Check setup** points to the step that needs fixing. Security alerts are not synced: Google's Alert Center API requires a service account with domain-wide delegation. See [Google Workspace](/integrations/google-workspace/).
- **Google Workspace domains feed Domains monitoring.** A mapped tenant's verified domains and domain aliases go to the company's built-in **Domains** monitoring. A domain the company already monitors (added by hand or from Cloudflare) is matched by name and only gains a **Google Workspace** tag and card showing its role (primary domain, secondary domain, or domain alias of its parent); a new one is added with the default checks and checked right away. Archived domains are left alone, Google's default `test-google-a.com` domains and unverified domains are skipped, and a domain removed from Workspace is flagged, never deleted. Cloudflare wins on anything both provide.
- **Domains list shows source icons.** Synced domains show the Cloudflare and Google icons (Cloudflare first) instead of words, and hostnames stay on one line.
- **Microsoft 365 integration.** Read-only sync of customer tenants, connected by admin consent: one Microsoft 365 integration per install, whose **App** tab holds one multi-tenant Entra app (client secret encrypted and write-only, with its expiry date and a warning from 30 days before), and whose **Connections** tab lists one connection per customer, each approved by a Global Administrator or Privileged Role Administrator. Weavestream verifies the tenant through the token and Microsoft Graph, stores no user or refresh token, and mints app-only tokens per tenant. Syncs users (licences, mailbox and OneDrive storage, last sign-in and MFA with Entra ID P1, admin roles, shared mailbox, on-premises sync, wasted licence), mail-enabled groups, Intune computers and mobile devices (skipped with a warning when Intune is not licensed or not permitted), and the tenant (licences purchased vs assigned, subscriptions, Secure Score, MFA coverage, admins, storage, recent security alerts); verified domains feed Domains monitoring with a Microsoft icon and a **Microsoft 365** card. Check setup maps Entra AADSTS errors to fixed steps and lists permissions a tenant has not granted. The only write is optional and explicit: per connection, an admin can turn the tenant's "Conceal user, group, and site names in all reports" setting off (and back on) so storage can be matched to people; every choice is audited. See [Microsoft 365](/integrations/microsoft-365/).

- **Setup guides and connection checks for Action1, NinjaOne, and UniFi.** Each integration now includes provider-specific credential instructions and **Check setup**, with fixed messages identifying missing credentials, a wrong API base URL, refused access, rate limits, or an unreachable provider. See [Action1](/integrations/action1/), [NinjaOne](/integrations/ninjaone/), and [UniFi](/integrations/unifi/).
- **Dismiss items on Expiring soon.** Dismiss a domain, asset date, or password expiry for its current due date, with an optional note. Dismissed items stop sending expiry emails; dismissed domain expiries also leave dashboard alerts unless the domain has a low security score. **Show dismissed** lets you review and restore items. A changed due date makes the item appear again, and the underlying record is unchanged. Dismiss and restore require the item's manage permission and are audited; dismissal notes are visible to staff only.

### Changed

- **Integration run history is easier to inspect.** Run details show totals by resource and company, the trigger, timestamps, warnings, and failures. Cloudflare domain syncs use the same run-history view with domain-specific totals.
- **Available integrations are easier to find.** The integration administration page shows the available-provider gallery first. Integration detail cards and Differences use consistent panels, and setup-guide bullets and step labels display correctly.
- **A shared standard for integration drivers.** Level RMM, Google Workspace, and Microsoft 365 share standard field definitions, match keys, and layout suggestions, with conformance checks for new drivers. See [Integration driver development](/development/integration-drivers/).

### Fixed

- **The domain page fits on phones.** The header tags wrap, and the Security posture panel stacks each label above its value instead of widening the page.
- **Setup checks no longer mark company mappings as complete.** Action1, NinjaOne, Level RMM, and UniFi confirm that credentials can see organizations, groups, or consoles, but leave the mapping step unverified with a reminder to check **Organizations**.
- **Ambiguous asset matches no longer adopt the wrong asset.** Match-first considers all case-insensitive matches together, including manually created assets and assets from other integrations. An exact-case match does not bypass an ambiguous result.
- **Integration priority changes apply correctly.** Promoting an integration lets its values replace the previous provider's values on the next sync while preserving manual edits and **Keep ours** choices. **Use source value** also records the choice against other providers so they do not immediately overwrite it.
- **Phone matching no longer suggests IMEI as the serial-number field.** Serial matching and IMEI facts keep separate destinations.

### Security

- **Integration requests refuse redirects by default.** API keys and bearer tokens are not forwarded to unexpected redirect targets. Requests that explicitly follow redirects strip sensitive headers across origins and apply the correct method and body handling for each redirect status.
- **OAuth changes and their audit records commit together.** Saving an OAuth app and connecting, reconnecting, or disconnecting a tenant roll back if the audit write fails. Creating a layout field through integration mapping also commits with its audit record.
- **Integration errors expose less upstream data.** NinjaOne token and ticket-list failures no longer include provider response bodies in errors or logs, and ticket-enrichment parse failures use a fixed category. Bulk difference-resolution failures log a sanitized summary instead of raw database errors that may contain field values.

## [1.9.12] - 2026-10-08

### Added

- **API keys for programmatic access.** A new **API keys** tab on the account page lists, creates, and revokes keys. A key authenticates as the user who created it and can only narrow that user's authority, never widen it. Permissions, tenant scoping, and the audit trail apply as for a browser session. Creating a key requires step-up, and the token is shown once in a copy dialog and is never stored in the browser. Keys can have an expiry date, and expired keys are tagged. A key cannot reach password, MFA, session, or key-management routes.
- **Keys are read-only by default.** A key can change data only if it was created with **Allow changes**. A read-only key is refused on every request other than `GET`, `HEAD`, and `OPTIONS`.
- **Administrator controls for API keys.** The new **Allow API keys** instance switch in Admin → Settings → Security is off by default. While it is off, no key can be created and every existing key is refused, but keys are not revoked. A new **API keys** tab in the security center lists the keys of all users, and an administrator can revoke any of them. The switch and administrator revoke are audited and need step-up.
- **MCP server for AI agents.** A new stdio server in `apps/mcp` lets an AI agent act as a user through the REST API with an API key. It has read and write tools for companies, search, layouts, assets, domains, password metadata, and Markdown articles. It has no delete, archive, or purge tools, and no tool that reveals a password. Notes in the password vault are removed from `get_password`, and `create_article` always sets `visibleToClients: false`. A missing tool is not a permission boundary: the server enforces access.
- **Sync Cloudflare registrar domains into Domains.** Every domain on the Cloudflare account is added to Domains with its registrar, expiry date, auto-renew, lock, statuses, and nameservers. Synced rows get an orange Cloudflare tag, a **Renews** column, and a **Registrar** panel. Domain sync is opt-in per integration and runs on the drift-sweep schedule. **Sync domains now** starts a manual sync as a worker job. Domains that leave the account are flagged and are never deleted. The user who saves the configuration must hold `domain.manage` on the target company, and the company is chosen from a dropdown.
- **Copy or move assets into another company.** **Copy to…** in the asset bulk bar and the asset menu copies assets, or moves them, to another company. You need read access to the source and write access to the target. A move archives the original and never purges it. A move keeps the original if any attachment fails to copy. Moves are refused for integration-synced assets, assets with linked passwords, and assets with fields hidden from you. The copy carries visible field values, tags the asset page shows, and its own files. It does not carry links to other companies or the external identity of the asset.
- **New domains are checked right away.** A domain you add, and each domain the registrar sync creates, is queued for one check at once instead of showing "never checked" until the nightly sweep. If the queue is unavailable, the failure is logged and the domain is still created.
- **Parked domains show a grey "No site" status.**

### Changed

- **One Cloudflare integration.** The driver is now named "Cloudflare", and IP lists and domain sync are equal, independent features. All Cloudflare integrations show in one table, with a dash in the Companies and Resources columns. **Last run** is stamped once per Cloudflare job. **Test connection** checks the features the integration uses, so a token that has only domain access passes when domain sync is on.
- **Cloudflare domain sync uses the supported registrar API.** Cloudflare ended support for the `/registrar/domains` endpoints on 2026-09-27. Weavestream now reads the Registrar registrations API with cursor pagination. It reads zones and registrations in full before any write, and any Cloudflare error fails the run, so a failed request cannot erase stored registrar facts.
- **Domain sync runs are recorded.** Each run, manual or scheduled, is stored with counts or a failure reason, and a failed run is audited as `integration.cloudflare.registrar_sync.failed`. The Domains tab shows the latest run and updates until it ends. Each hostname is locked across all Cloudflare integrations, so two integrations cannot import the same domain.
- **Changing a password, revoking other sessions, or resetting MFA revokes all API keys of the user.** The web and mobile apps warn about this before you submit and report the number of keys revoked.
- **Asset bulk actions are clearer.** Read-only users can select assets to copy, and archive, restore, and delete need write access. A bulk copy that fails part-way removes the completed assets from the selection, so a retry copies only the rest.

### Fixed

- **A DNS lookup failure no longer marks a domain as having no site.** An uncertain A or AAAA lookup is now treated as unknown, not as proof that the domain has no site.
- **Tab strips no longer show a vertical scrollbar.** The settings, account, and integration tab strips draw their baseline as an inset shadow, so they do not overflow by 1px.
- **Asset copy and move errors no longer expose raw messages.** Bulk actions return a generic reason with a reference, and details go to the server log. A file with missing stored content marks the copy incomplete, and a missing thumbnail no longer blocks a copy. The copy dialog names the field that failed.
- **The worker started without `PermissionService`.** It now boots because `RbacModule` is provided.

### Security

- **Dependency updates clear 10 advisories published after 1.9.11** (1 critical, 2 high, 5 moderate, 2 low). `next` and `eslint-config-next` move from 16.3.7 to 16.3.8, which fixes 6 `next` advisories including the image-optimizer SSRF (GHSA-cjq9-62q9-8jv4). Overrides pin `proxy-addr` 2.0.8 (critical, GHSA-jqcg-44mw-7w3h), `source-map-js` 1.2.2, `fast-copy` 4.1.0, and `katex` 0.18.2.
- **Removing think tags from AI output is now linear-time.** A backtracking expression is replaced by a linear scan, which removes a ReDoS risk. Output is unchanged.
- **Migration `0072_api_key_controls`** adds `api_keys.allow_write` and `system_settings.api_keys_enabled`. Both default to false.

## [1.9.11] - 2026-10-05

### Added

- **Parent companies list their children.** On a parent company's overview, the child count in the Classification panel now opens a menu that lists every child company by name and links to it. Archived children are tagged, and a long list scrolls inside the menu. The list is loaded only when the menu opens, from a new `GET /companies/:id/children` endpoint that requires read access to the parent.

### Fixed

- **The child count used the wrong word.** The Classification panel showed "2 companyies" whatever tenant term was configured. It now uses the configured term, for example "2 sites" or "1 customer".
- **Menu rows had no hover effect.** Rows in action menus and the profile menu now highlight under the pointer, the same as the recent companies menu in the top bar.
- **The parent company link did not look like a link.** On a child company, the parent name in the Classification panel now uses the link color.

## [1.9.10] - 2026-10-04

### Fixed

- **Breeze sync failed after a Breeze upgrade.** Breeze v0.111 and later add fields within the same partner API version (`parentPolicyId` on configuration policies, memory slot and module details on device inventory), and Weavestream rejected every page that carried a field it did not recognise, which failed device inventory, site inventory, network equipment, virtual machines, configuration policies, and everything that depends on them. Weavestream now reads only the Breeze fields it uses: new fields are ignored, new values in display-only lists sync as text, unknown record variants are skipped, and one record Weavestream cannot read is reported by field path while the rest of the page syncs. Backup configurations, whose Breeze export never matched the earlier schema, now sync too. ([#47](https://github.com/Weavestream/Weavestream/issues/47))
- **Breeze automations and other procedures were withheld as secrets by chance.** The secret inspection that runs before an article is written read Weavestream's own slug (`automations-<id>`) as an encoded credential whenever the record's UUID happened to look random enough, which withheld about a third of automations and marked the whole resource failed. UUIDs are no longer treated as credentials, and a record withheld by this inspection is now reported as "secret blocked" on that record instead of failing the resource. Credential patterns and genuinely random tokens are still withheld.
- **Password notes are preserved exactly as plain text.** JSON-looking notes are no longer parsed or rewritten as structured data, so notes entered in the web and mobile apps, exports, and PDFs remain unchanged.
- **Password details now fit on narrow screens.** Credential fields and strength indicators can shrink and stack on mobile instead of overflowing the viewport.
- **Long values no longer overflow sticky table cells**, and top-bar content no longer triggers a false missing-key warning during navigation.
- **Upload type detection is reliable across test workers.** The lazy `file-type` load no longer relies on dynamically generated imports that could reuse a torn-down test runtime.
- **Integration resource-target changes are no longer silently ignored.** Invalid or unsupported target configuration changes are rejected rather than appearing to succeed.

### Changed

- **Shared domain contracts now define API DTOs**, including subnet contracts, and web, mobile, and worker code consume public API exports instead of duplicating types or depending on internal module paths.
- **Photo galleries now share components, query logic, and attachment helpers** across the admin and portal experiences.
- **Asset details share a reusable renderer**, with asset field formatting centralized for consistent display.
- **API errors now use consistent centralized messages.**
- **Dependency updates address production and development security advisories** and remove duplicate ProseMirror versions and unused worker dependencies.

## [1.9.9] - 2026-09-15

### Fixed

- **Breeze integration withheld ordinary configuration records as secrets.** The secret-material inspection that guards Breeze policies, scripts, automations, backup configurations, and custom-field values treated any 32-character run of letters, digits, and separators as an encoded credential, so policy names such as `Windows-Defender-Realtime-Protection-Policy`, hostnames, package names, and download URLs caused the whole record to be withheld. Runs that read as words (separator-delimited or camelCase pieces with English letter patterns) are now recognised as text in a record's own name, description, category, and filter fields, in non-text custom fields, and in free-text custom fields named as descriptors. Everything inside policy settings, script parameters, automation definitions, and other free-text custom fields keeps the strict rule whatever its keys are called, so a word-list passphrase there is still withheld. Encoded tokens, random letter groups, base64 material, and credential syntax are quarantined everywhere, and a custom field named "passphrase" is now treated like one named "password". Withheld records now say which side withheld them ("Breeze withheld …" or "Weavestream withheld …") and name the resource, and the Runs tab labels them "secret blocked" instead of "validation error". Reconstruction checklist gaps now say that they are documentation items rather than missing Breeze data, and list the asset field slugs, article phrases, credential entries, or relations that clear each one.

## [1.9.8] - 2026-09-10

### Fixed

- **Breeze integration sync bootstrapping and v0.111 equipment compatibility.** Resolved an ordering validation failure during incremental sync runs that lack an existing high-water checkpoint (such as the first run following a full or empty traversal), where Breeze returns UUID-ordered records instead of timestamp-ordered records. The driver now validates bootstrap pages using full-mode ordering rules and records `snapshotAt` as the checkpoint high-water mark so subsequent runs proceed incrementally. Added support for Breeze v0.111's IP-less `website` and `service` equipment types, optional `url` and `source` attributes, and nullable equipment addresses while preserving backward compatibility with older Breeze schemas.

## [1.9.7] - 2026-09-10

### Changed

- **Prisma schema alignment and zero-drift database validation.** Reconciled `schema.prisma` against historical database migrations, declaring 22 explicit audit and company relations with corresponding deletion behaviors (`Cascade`, `SetNull`, `Restrict`), mapping custom index and constraint names, and standardizing UUID columns to database-native `gen_random_uuid()` defaults. Enabled a strict `prisma migrate diff` gate in CI to prevent database schema drift.
- **BullMQ worker lifecycle management and scheduler sweeps.** Standardized background queue worker registration and lifecycle teardown with a unified `createManagedWorker` utility across worker processors. Centralized BullMQ Job Scheduler sweeps with explicit error reporting and callbacks for skipped or unmanaged schedules, eliminating silent failure swallowing.
- **GitHub Actions workflow modernization.** Upgraded CI, CodeQL, and release workflow steps across the pipeline to their Node 24 runtime versions (including Docker buildx v4, build-push v7, login v4, metadata v6, artifact upload/download actions, and CodeQL v4).

### Fixed

- **Worker container dependency validation and entrypoint verification.** Added a build-time dependency analysis guard (`check-worker-deps.mjs`) that inspects the compiled dependency graph of the worker entrypoint to prevent runtime missing-module crashes from undeclared shared packages. Added Dockerfile entrypoint wiring assertions and pruned test files from worker builds, reducing compiled artifact size by over 30%.
- **Next.js type declaration references.** Updated ambient route type reference paths in `next-env.d.ts` following the Next.js 16.3 upgrade.

### Security

- **Inline SVG rendering for MFA enrollment QR codes.** Switched MFA setup QR code generation from base64 data URLs to inline SVG (`<svg role="img">`). This prevents Content Security Policy (CSP) blocking on `data:` image schemes without weakening policy directives, while ensuring crisp rendering and high contrast in both dark and light modes.
- **Dependency vulnerability remediation.** Resolved 2 critical and 6 high security advisories reported during production dependency audits. Upgraded `next` (to 16.3.4), `@tiptap/*` (to 3.31.3), `nodemailer` (to 9.1.1), and `sharp` (to 0.35.4 with `@img/sharp-libvips-*` 1.3.3), and applied workspace overrides for `multer` (to 2.3.0) addressing multipart field DoS and file descriptor leak vulnerabilities.

## [1.9.6] - 2026-08-20

### Changed

- **UI refinement and article browser updates.** Transitioned article listings to client-side filtering, unified row action menu styling across tables, and updated folder rail navigation.
- **Company members view and settings forms.** Added a dedicated company members table view and implemented unsaved changes confirmation prompts in settings forms.

## [1.9.5] - 2026-08-19

### Added

- **Recent companies navigation menu.** Added a recent companies selector to the top navigation bar scope chip, backed by a dedicated `/companies/recents` API endpoint, enabling operators to quickly navigate between recently visited organizations.
- **Unified action overflow menus.** Introduced a shared `OverflowMenu` component and standardized `PageHeader` layouts across article, asset, and password detail pages, consolidating header actions into clean dropdown menus.
- **Responsive layout breakpoints system.** Added responsive breakpoint utilities (`lib/breakpoints.ts`) and unified sidebar toolbar icon styling using `data-*` attribute states (`data-active`, `data-starred`).

### Changed

- **Password management interface and strength meter.** Refactored password detail views and browser layouts with an enhanced password strength meter, refreshed primary button styling (`.btn-primary`), updated folder action dialogs, and clearer action label text.
- **Standardized integration write actors.** Unified `IntegrationWriteActor` usage across native asset, article, IPAM subnet, and export data writers to ensure consistent audit attribution and missing-actor fallback handling during integration syncs.
- **Web utility consolidation and dead code cleanup.** Consolidated duplicated web helpers (`problemMessage`, `humanSize`, `relativeTime`, `slugify`) into shared packages, removed obsolete exports, and added Knip tooling (`pnpm deadcode`) for workspace maintenance.

### Fixed

- **Node.js test runner segmentation fault.** Updated the test script to pass `--no-sparkplug` to Node.js, resolving a V8 incremental marking crash (SIGSEGV) in Node 24.18 under Jest worker test execution.

## [1.9.4] - 2026-08-05

### Added

- **Security alert email notifications.** Security alerts (account lockouts, rate-limiting throttle events, IP rule changes, step-up authentication failures) can now trigger real-time email notifications to administrators based on severity preferences configured under **Admin → Security Alerts**.
- **Code block copy button in Markdown editor and viewer.** Rendered Markdown code fences across articles, preview modes, and asset fields now include a one-click copy button.
- **BullMQ job scheduler lifecycle management.** BullMQ queue registration and recurring backup schedules are now managed via explicit lifecycle registrars in both API and worker services, ensuring consistent job queue initialization and graceful shutdown handling.

### Changed

- **HTTP/HTTPS URL schema validation.** Password URLs and asset URL fields across desktop and mobile now strictly enforce `http://` or `https://` protocols, rejecting invalid strings and non-web schemes (`javascript:`, `file:`, `data:`, `ssh:`) at schema validation.
- **Unified AI assistant icon.** Desktop AI chat panel toggle now uses the `auto_awesome` wand icon matching the mobile app interface.
- **Button green accent color tuning.** Green accent tokens in buttons, tabs, and status badges across shared styles, web app, and mobile app were updated for consistent visual hierarchy and improved contrast.
- **Card and top-bar corner radius polish.** Introduced `--radius-card` token across search inputs, scope pills, and content panels for consistent rounded corners across the top-bar shell.

### Fixed

- **Filter controls hidden when no assets match.** Asset layout tables now keep filter and search controls accessible when query results return empty, allowing operators to adjust or clear filters directly without page reloads.
- **Breadcrumb trail for newly created assets.** Fixed an asset cache resolution issue where navigating to a newly created asset displayed a fallback breadcrumb before the asset title resolved.
- **Markdown syntax highlighting.** Resolved rendering glitches and text contrast issues in Markdown code block syntax highlighting.

### Security

- **Strict URL scheme enforcement on password and asset fields.** Introduced shared URL validation (`optionalHttpUrlSchema`) that filters out arbitrary URL schemes (`javascript:`, `file:`, `data:`, `ssh:`) to protect against stored cross-site scripting and unauthorized protocol handler triggers.

## [1.9.3] - 2026-07-30

### Fixed

- **The mobile app was unreachable at `/m` behind a reverse proxy.** Opening `/m` redirected to the address the *server* was reached on rather than the one you typed, so on a typical proxied deployment it bounced the browser to an internal address (commonly `http://localhost:3000/m/app`) that only resolves on the host itself. The redirect is now relative, so it lands on whichever address you are already using. `/m/app` was never affected — if you hit this, that was the workaround. **Note:** browsers cache this kind of redirect indefinitely, so after upgrading, a device that already saw the bad one keeps following it until you clear that site's website data.

### Security

- **The `/m` redirect no longer trusts the request's `Host` header.** Because the redirect target was built from the incoming host, a deployment whose edge proxy forwards a client-supplied `Host` verbatim could be made to answer a request for `/m` with a redirect to an attacker-chosen address — a phishing stepping stone that borrows your domain's credibility. The redirect no longer references the host at all. Deployments whose proxy sets `Host` itself (the configuration in the [TLS guide](/deployment/tls/)) were not exposed to the redirect, only to the bug above.

## [1.9.2] - 2026-07-30

### Added

- **Mobile app for field technicians.** Weavestream now ships a dedicated mobile interface at **`/m`**, served from the existing web container — no separate deployment, no app store, nothing to license, and the same accounts, sessions, permissions, and audit trail as desktop. It installs as a PWA (home-screen icon, standalone window) and opens on a **launcher** that works before any client is selected: search across every organization you can access, your pinned organizations, then the full list. Included on the phone: **passwords** (create, edit, archive, reveal with the same step-up re-authentication and reveal auditing as desktop, one-time codes with countdown, copy with automatic clipboard clearing), **articles** read-only in both rich-text and Markdown, **assets** across custom layouts including file fields with direct camera capture for serial plates and racks, **attachments** on asset, article, and password detail screens, **search**, and **Ask anything** — where article change proposals can now be previewed, applied, and rejected, with edits shown as a line diff and creates confirming organization, folder, title, and client visibility first. A **Profile** screen covers the account chores worth doing onsite: appearance and change-password. The app follows the account's theme and accent and picks up changes made on desktop. **Records are never stored on the device** — the app itself opens offline, but data requires a connection and revealed secrets clear when the app is backgrounded. Article editing, rich-text asset fields, MFA enrollment, and all administration stay on a laptop by design. See the [Mobile App guide](/features/mobile/).
- **Mermaid diagrams in Markdown articles.** A ```` ```mermaid ```` fence now renders as a flowchart, sequence, class, ER, state, gantt, or git diagram — in the desktop article view, in the editor's live preview, and in the mobile reader — themed from the reader's own dark/light mode and accent. Every rendered diagram passes through a shared sanitizer before it reaches the page (see **Security**). The diagram engine loads only when an article actually contains one, and on mobile it is deliberately excluded from the offline cache, so an installed app that is offline shows the diagram source with an explanation rather than a blank space.
- **AI article summaries (opt-in, off by default).** A new **"Use AI to create auto summaries"** setting under AI settings sends an article's title and text to your configured AI endpoint when it is created or edited, and shows the returned one-to-two-sentence summary in article lists; articles without one fall back to a plain excerpt. Existing articles are never summarized until their next edit, so enabling the setting does not ship your back catalogue anywhere. Generation runs in the background one at a time, and bulk integration imports drain through a paced sweep rather than flooding the endpoint.
- **"Ask anything" can draft a new article from any chat.** The create-article proposal is no longer withheld from chats opened outside a company — a chat started from the mobile launcher, or from a global page, can now propose an article and let you choose its destination organization, folder, title, and client visibility in the confirmation step. Previously such a chat still wrote the draft into the transcript, just with no way to save it.
- **Search from the page header.** The top bar gained a search button (with the ⌘K hint) beside the breadcrumb trail, and the trail's head is now a scope chip pairing the company name with the current section, pointing at the company picker.
- **Sidebar item counts are now a preference.** Counts next to sidebar entries (assets per layout, domains, passwords, subnets) are off by default and enabled per user under **Your profile → Appearance**. Warning badges are unaffected — an anomaly stays visible at any density.

### Changed

- **Article editor chrome unified.** The rich-text and Markdown editors now share one toolbar and one surrounding frame, with the view-mode switch lifted to the article form so it sits alongside the editor's own controls instead of duplicating per mode.
- **Desktop file fields now behave exactly like the mobile ones.** Cancel, Retry, and Dismiss on in-flight uploads; per-field `accept` and maximum-size enforcement instead of the instance-wide limit alone; single-file fields treated as single (the previous default let you upload a set the API then rejected); Save blocked while an upload is in flight; and a cancelled edit form no longer leaves the file durably attached to the record.
- **The "Save as article" dialog pins the organization to the chat's.** A chat opened from a company page now shows that organization fixed while title, folder, and visibility stay editable. Previously the picker accepted any organization and the server created the article in the chat's original one regardless — or failed confusingly when a folder from the picked one was selected.
- **Article and asset lists return less data.** Article list rows are metadata-only (no body — some are ~500 KB each) and asset list rows carry only the field values lists actually render. Detail pages are unchanged. This makes long lists dramatically lighter, particularly on a phone.
- **Muted text and accent colours retuned for contrast.** The shared `--muted`/`--dim` tokens were raised to clear WCAG AA, accent ink now resolves to dark text on light accents, and mobile carries a further contrast bump for small text read in daylight.

### Fixed

- **Uploads larger than 10 MB failed.** The web tier buffers request bodies for replay and silently truncated anything past Next's 10 MB default, so every upload between 10 MB and your configured `MAX_UPLOAD_MB` died mid-transfer with an unhelpful error, on both desktop and the mobile app. The buffer is now sized from `MAX_UPLOAD_MB` (default 25 MB), leaving the API as the only layer that rejects an oversized file — with a proper error instead of an aborted connection.
- **Files with emoji or CJK characters in their names could not be opened.** The download response header rejected any character above U+00FF, so the request failed before a byte was sent. Filenames are now normalized when the file is saved, and the download header is safe for names stored before this release, which keep their original text in the save dialog.
- **The installed mobile app could hang on launch or navigation.** Offline fetches on iOS can stall rather than fail, and the previous caching strategy waited on them indefinitely — wedging navigation and blocking a new app version from activating. Every step now completes within a deadline and falls back to the cached app shell.
- **Chat requests kept running after the browser disconnected.** Closing a tab or navigating away mid-answer now stops the turn immediately, including during ownership checks, message persistence, and prompt preparation, instead of finishing the work and the model call for nobody.
- **Password-change errors no longer conflate a wrong password with an expired session.** Both returned an indistinguishable 401, so one of the two was always handled wrongly — either stranding a signed-out user retyping a correct password, or signing someone out over a typo. The response now identifies the cause, and both the desktop and mobile forms mark the current-password field or route to login accordingly.
- **Discarded draft text could survive in article lists.** Discarding a draft (or archiving an article that had one) restored every part of the published article except the list excerpt, which kept showing text derived from the discarded draft.

### Security

- **Regenerating MFA backup codes now requires step-up re-authentication**, matching the other sensitive account actions, and the generated codes are handled as one-time delivery — shown once, never persisted by the app, never re-served.
- **Expired memberships are now filtered from company listings and starred items.** Both filtered on revocation alone while the permission resolver also honours expiry, so a lapsed membership could still list its companies and keep serving starred passwords, assets, and articles — names, usernames, and company names — to a principal every permission check would deny.
- **Rendered diagrams pass a fail-closed sanitizer.** Diagram source is author-controlled text that can reach a client-portal reader across a tenant boundary, and article bodies are routinely AI-authored, so each generated SVG is sanitized in one shared module before it touches the page: an explicit element/attribute allowlist, a URL gate covering `href`/`xlink:href` and every URL-capable presentation attribute (routed through the same policy article prose links use), a CSS gate that rejects `@import`, external `url()` in any spelling, and `:host` selectors, and shadow-root containment so a diagram's stylesheet cannot escape into the page. The renderer runs in its strictest mode with text and edge limits well below its defaults. No Content Security Policy directive was loosened to make diagrams work.
- **Applying and rejecting an AI article proposal is now serialized and idempotent.** The apply/reject path takes a lock whose statement carries the ownership check itself, so a request naming another user's message matches nothing and acquires nothing; concurrent settles fully serialize; and a create records its confirmed intent before any article is written, so a crash mid-apply can never produce a duplicate article or silently relocate one on retry.
- **A create confirmation whose organization differs from the chat's is refused** rather than silently redirected to the chat's organization, and the article title reported after a crash-recovery settle is disclosed only to an actor who can still read that specific article — including the client-visibility restriction on the row, enforced in the query rather than after the fetch.
- **Cross-organization search excludes archived (offboarded) organizations.** Archiving a company never touched the search index, so its records kept surfacing in global search for every role — and a technician following such a hit on mobile would have been switched into an offboarded client. Searches explicitly pinned to a company are unchanged.
- **AI summary generation cannot see unpublished text.** Articles holding an in-progress autosave draft are excluded from generation and from the reconciliation sweep, so draft content is never sent to the AI endpoint or served in a list. Provider error bodies — arbitrary upstream text that can echo the prompt or a credential — no longer reach worker logs; failures are logged as a bounded classification drawn from our own string constants plus a hash fingerprint. A database default (migration 0068) ensures articles written by an older instance during a rolling deploy land settled rather than queued for summarization.
- **A malformed article heading could stall reconstruction completeness parsing.** The header pattern backtracked exponentially on crafted input; it is now linear.
- **Code-fence languages are normalized before export.** A code block's language was written verbatim into the Markdown projection used by PDF export, so a language containing newlines could inject Markdown structure into the exported document.
- **The mobile app's Content Security Policy is a separate, documented policy.** The `/m` branch drops `strict-dynamic`, which CSP3 would otherwise use to ignore `'self'` and block the app's own scripts — a real loosening of `script-src`, scoped to that path only and pinned by tests. The mobile service worker never routes `/api` traffic, so it cannot touch credential requests or the chat stream, and its one message handler now verifies the message's origin.

### Documentation

- **New [Mobile App](/features/mobile/) guide** covering the launcher, installing on Android and iOS, what is and is not on the phone and why, offline behaviour, the profile screen, and notes for administrators.
- **Upload size limits** documented against `MAX_UPLOAD_MB` in [environment configuration](/configuration/environment/) and [files](/features/files/).
- **Step-up requirements** for backup-code regeneration added to the [authentication](/security/authentication/) page.

## [1.9.1] - 2026-07-24

### Fixed

- **The worker container no longer crash-loops on startup.** 1.9.0 wired the integration reconstruction writers into the worker so they could create native assets, subnets, articles, and relations through the same services the API uses. That pulled `AssetsService` — and transitively the uploads and passwords services — into the worker's module graph for the first time. Those services require `sharp`, `otplib`, `file-type`, and the `@zxcvbn-ts` packages, which were declared only by the API and therefore absent from the worker image, so the worker exited with `Cannot find module 'sharp'` before it could consume a single job. The worker now declares the six runtime packages it actually loads. Background work handled by the worker — integration syncs, scheduled backups, company exports and PDFs, alert email, and thumbnail generation — was unavailable while the container was restarting; the API and web containers were unaffected.

## [1.9.0] - 2026-07-24

### Security

- **Dependency advisories patched.** `sharp` moves to 0.35.3 (libvips 8.18.3), clearing four inherited libvips CVEs (CVE-2026-33327, -33328, -35590, -35591) that applied to image upload, thumbnail, and PDF export processing. `postcss` is pinned to 8.5.19 through a resolution override, clearing an arbitrary file read (GHSA-6g55-p6wh-862q) and a path traversal (GHSA-r28c-9q8g-f849) via `sourceMappingURL` auto-loading — Next.js pins postcss exactly, so an override is the only way to move it. Next.js moved to 16.2.11, clearing two SSRF advisories, an App Router middleware bypass, and a denial of service.

### Added

- **Breeze reconstruction sync.** A new read-only integration driver copies durable, non-secret reconstruction facts from Breeze into native Weavestream records via the Breeze Partner API. It does not install an agent, copy monitoring state, run commands, or write back to Breeze, and the resulting company data, export, and PDF stay usable when Breeze is offline. Enabled resources execute as an acyclic dependency graph — sites before devices, subnets before reservations, endpoints before relations — with cycles rejected. Runs come in three modes: **dry run** (fetch, validate, transform, report, roll back), **incremental** (from the last committed high-water checkpoint), and **full** (complete source snapshot; only a terminal authoritative full traversal may mark unseen records stale). Requires the Partner API surface introduced in the July 2026 Breeze release; older Breeze deployments return 404 for every partner request. See the [Breeze integration guide](/integrations/breeze/).
- **Integrations can now write native records beyond assets.** The reconstruction layer adds typed target writers for **IPAM subnets and IP reservations**, **versioned internal articles** (configuration policies, assignments, scripts, automations, backup configurations, and custom-field definitions), and **relations** between synced records — alongside the existing asset writer. Each target carries its own Breeze-owned binding; missing or cross-company relation endpoints become safe gaps rather than dangling or cross-tenant edges.
- **Per-resource ownership rules.** Each mapping now declares how sync interacts with operator edits: **Source wins** (always update from the provider), **Preserve manual** (accept the provider until an operator changes the value, then keep the operator's), and **Manual only** (never written by sync). Only an exact provider-owned binding for the same integration, organization mapping, resource, company, target kind, and native target may mutate that target — sync can never claim a manual or differently-owned record.
- **Reconstruction completeness view.** A new tab on the integration detail page reports six separate states per scope — *Synchronized current*, *Manually documented*, *Secret blocked*, *Missing*, *Stale*, and *Synchronization error* — with a paginated list of active gaps filtered by organization mapping and resource. Backed by new `integration.manage`-gated `/completeness` and `/gaps` endpoints.
- **Source provenance on record detail pages.** Assets, articles, and subnets show where their data came from — source label and resource, first seen, last seen, last synchronized, stale since, and whether the record is source-owned or Weavestream-owned. Provenance sits behind a new collapsible "show more" disclosure alongside activity history, with a coloured attention dot so a stale or blocked source record is never buried entirely.
- **Opt-in scalar custom fields.** Custom-field definitions and values are walked through independent cursors and mapped per definition: a mapping's source field is the immutable definition ID and its target is a distinct field on the provider's asset layout. A value row writes only the field mapped to its definition; unmapped definitions write no native state, and the mutable provider field key/name stay display metadata rather than mapping identity.
- **Sync schedule interval picker.** Integration create and credentials surfaces now offer human interval presets (every 5 minutes through every 24 hours) instead of a raw cron box, shared across all drivers. Storage remains a five-field UTC cron, so existing rows and the API contract are unchanged; a hand-entered cron that matches no preset is surfaced as a "Custom" option holding the exact value and is never silently rewritten.
- **Manual runs can select incremental or full mode.** The trigger-sync action now takes an explicit mode instead of always deciding for the operator.
- **Reconstruction dossier in company export and PDF.** Ordinary company exports and PDFs now include reconstruction summaries, safe completeness gaps, source provenance, and stale-record labels on assets, subnets, and relations. The dossier uses local labels and contains the essential procedure text — raw provider payloads, provider configuration, rejected values, and secret-derived content are excluded — and the section renders only for companies with an active reconstruction integration.
- **Full Unicode coverage in PDF exports.** Exports now embed Noto Sans CJK JP (regular and bold) and check glyph coverage with `fontkit`, so CJK and other non-Latin content renders instead of dropping out. Credential text renders byte-exact or is flagged with explicit `[U+hex]` notation rather than silently losing characters.
- **Sidebar nav can be pinned by the page.** Asset detail pages now highlight their layout's sidebar entry instead of "All assets", via a page-mounted active-item override that URL prefix matching cannot express.

### Changed

- **Default integration sync cadence is now every 15 minutes.** `INTEGRATION_SYNC_DEFAULT_CRON` changed from `0 */4 * * *` to `*/15 * * * *`. Setting it to `off` now disables only *inherited* schedules — integrations with an explicit `syncCron` continue to run on their own schedule, and manual runs are unaffected.
- **Organization mappings can no longer be reassigned to a different company.** Editing a mapping's company was accepted before; it now returns a 400 asking the operator to delete the mapping and create a new one, so an established set of native targets cannot silently change tenant.
- **Driver resource descriptors gained target metadata.** Resources now declare their target kind, target configuration, dependencies, and whether they are enabled by default. Action1, NinjaOne, UniFi, and Cloudflare declare asset targets and opt out of reconstruction completeness — their sync behaviour is unchanged. Breeze device relationships ship disabled by default.
- **Integration field-mapping UI adapts to the target kind.** Non-asset resources get their own editors (folder/visibility/template for articles, CIDR and reservation identity for IPAM, dependency and relationship-type mapping for relations), and disabled resources explain what enabling them will configure.
- **Sidebar widened from 232 px to 248 px.**
- **API container health check start period raised from 120 s to 240 s**, sized for migration 0062 queuing behind in-flight sync page transactions plus headroom for its index builds.
- **In-app AI help content for integrations rewritten** to cover reconstruction targets, ownership rules, completeness, and run modes; the separate integration-syncs help page was folded into it.

### Fixed

- **Manual edits to integration-authored fields now survive later upstream changes.** The original integration-authored checksum is retained when an operator edit is detected, so a "preserve manual" field is not re-captured by the next sync that touches the record.
- **Markdown tables no longer break on backslashes.** The Tiptap → Markdown converter escapes backslashes before pipes, so a cell containing `\` produces a valid GFM table instead of corrupt row grammar.
- **Repeated scheduler deliveries no longer create duplicate runs.** Scheduled syncs carry a stable delivery key, at most one full run per integration may be queued or running, and a racing full request falls back to incremental.
- **Tag creation inside a transaction writes its audit row on the same client**, so a rolled-back write can no longer leave an orphan `tag.create` audit entry.

### Security

- **Password-protected PDF exports now use AES-256.** Encrypted exports select PDF 1.7 Extension Level 3 (V=5/R=5, AESV3), replacing PDFKit's default 40-bit RC4 handler, with explicit permissions that keep credential text copyable for readers that authenticate. Unencrypted exports keep the byte-stable PDF 1.3 output. CBC is fixed by the PDF standard, so the workspace AES-256-GCM rule cannot apply to in-file PDF encryption.
- **Secret-like reconstruction content is quarantined, not stored.** A bounded scanner rejects provider content matching credential key names, bearer/basic headers, PEM private keys, credential-bearing URLs and query parameters, common provider token prefixes, AWS access key IDs, JWTs, and high-entropy strings. Rejected items become a `secret_blocked` gap that names the fact without ever persisting the value, and no bypass is offered. Password values are never requested from the provider or decrypted for reconstruction.
- **Tenant scope enforced on every reconstruction read and write.** Reconstruction reads are company-scoped at the query layer, cross-company endpoints degrade to safe gaps, and writes are guarded by recency and tenant predicates rather than check-then-act.
- **Asset external identity is now unique at the database layer** (migration 0062, partial unique indexes for sourced and NULL-source rows), with unique-violation races classified and retried instead of surfacing as errors. The migration dedupes existing duplicates and parks any bindings it could not retarget — because a concurrent sync transaction held them — in a helper table that a background drain service converges after deploy.
- **Concurrent canonical writes can no longer lose updates.** Reconstruction gained a per-scope watermark row that serialises gap mutations, a scope serialisation lock for syncs, and `clearedAt` tombstoning so an older concurrent evaluation cannot revert newer scope state.
- **Canonical network identity enforced in the database.** Migrations 0064 and 0065 pin subnet CIDRs to their canonical form and normalise gateway, DHCP bounds, and reservation host IPs to canonical dotted-decimal, so alias spellings of one network or host can no longer defeat the unique keys.
- **Reconstruction input is bounded by bytes, not just row counts**, with a transform-size preflight, per-page record and gap caps, page-count and write-attempt limits, and bounded configuration inspection that fails closed on error.
- **Reconstruction lifecycle audit rows carry safe payloads only.** `integration.target.created`, `.updated`, `.stale`, `.restored`, and `.blocked` record local integration/mapping/resource/target identity, target kind and state, bounded counts, and an optional safe reason category — never external IDs, raw source or provenance data, provider configuration, content, gap details, rejected values, or credentials. Resources fail closed as `missing_audit_actor` before any native writer runs when no authorised actor is available.
- **Partner API credentials are encrypted at rest** with the kid-tagged `INTEGRATION_SECRET_KEY` envelope, sent only in the `X-API-Key` header, never refilled as plaintext in the UI, and never forwarded across redirects. Outbound requests keep the existing SSRF and DNS-rebinding guard, with each redirect hop revalidated rather than treated as an allowlist bypass.
- **UUID redaction widened to RFC 9562.** The export redaction pattern now covers UUID versions 6–8 in addition to the previously matched versions.
- **CI fails when PDF inspection tooling is missing.** The company-PDF-export specs shell out to Poppler and libxml2 to verify rendered credential text, AES-256 encryption, and exported XMP. They skip with an install hint on a clean contributor checkout, but CI installs both and sets `WEAVESTREAM_REQUIRE_PDF_TOOLS=1` so a broken install step fails the build instead of silently dropping that coverage.

### Documentation

- **Integrations documentation promoted to its own section.** `/features/integrations/` was replaced by a dedicated `/integrations/` area with an overview page and per-provider guides for [Action1](/integrations/action1/), [Breeze](/integrations/breeze/), [Cloudflare](/integrations/cloudflare/), [NinjaOne](/integrations/ninjaone/), and [UniFi](/integrations/unifi/).
- **Breeze operations guide** covering required read scopes, private-deployment egress configuration, resource ordering, ownership rules, run modes and scheduling, retry/limit/checkpoint bounds, completeness states, export and offline recovery, and recovery playbooks for credential failure, schema/cursor failure, rate limiting, and blocked definitions.
- **Development prerequisites** now list the optional Poppler and libxml2 command-line tools used by the PDF export specs.

## [1.8.15] - 2026-07-14

### Added

- **Patch-first AI article editing.** Focused AI edits now propose exact passage replacements instead of regenerating the complete article, reducing output size and preserving unchanged content more reliably on smaller local models. Whole-document replacement remains available for explicit rewrites. Patch previews and Apply share the same exact-match rules, and stale, missing, or ambiguous passages are refused without partial writes.
- **Product help AI tool (`get_app_help`).** The chat assistant can now answer "how do I use Weavestream" questions — creating asset layouts, configuring integrations, mapping organizations, running syncs — from release-matched instructions bundled with the deployed application. The content is read-only and strictly separated from live tenant data: it explains the current UI and required permissions but cannot inspect real assets, mappings, or sync state, and when no help section qualifies with sufficient confidence the assistant says so rather than guessing. Deployment, Docker, environment, database, and server-administration topics are intentionally excluded. Access is scoped to non-portal roles (`CLIENT_USER` excluded), and every call is audited with the question and returned content redacted to SHA-256 hashes.
- **Installable app (PWA).** Weavestream now ships a web app manifest and standalone icons (including a maskable variant), so it can be installed to a device home screen or dock and launched as a standalone window.
- **Profile "Memberships" tab.** The profile page now lists the signed-in user's company memberships and their per-company roles alongside the existing profile, appearance, security, and sessions tabs.

### Changed

- **Layout builder field palette refreshed.** The asset layout builder now promotes the most common field types for quicker access, labels field types by their display name instead of internal slugs, adds an explanatory tooltip to the Linked Asset field type, and expands the available layout color and icon options.
- **AI chat links open in the current tab.** Markdown links in assistant responses no longer force a new browser tab, keeping navigation consistent with the rest of the app.

## [1.8.14] - 2026-07-10

### Added

- **AI agent read tools (WS-030).** The chat assistant can now call dedicated `search`, `get_article`, `get_related_items`, and `get_company_summary` tools during streaming chat, with a real-time "Searching..." indicator in the UI. Tool access is scoped server-side, hourly per-user/per-conversation usage budgets are enforced, and `Article.revision` now backs optimistic-concurrency checks so an AI-proposed edit cannot silently clobber a change made elsewhere in the meantime.
- **Connection diagnostics endpoint.** A new `/api/v1/security/whoami` endpoint and matching Security Center tab show how a request's IP and headers were attributed through the proxy, to help verify reverse-proxy/topology configuration. Raw headers are surfaced for display only and are never used in auth decisions.
- **Opt-in AI access to private-network endpoints.** Admins can enable `allowPrivateNetwork` under AI settings to reach self-hosted model providers (e.g. Ollama, LM Studio) on the local network. Access is limited to a curated `ADMIN_PRIVATE_ENDPOINT_CIDRS` allowlist rather than a broad SSRF-protection bypass, and cloud metadata/link-local ranges remain blocked.
- **Broader upload file type support.** HEIF, EML, and a legacy JPG alias are now accepted, with server-side and client-side MIME lists kept in sync by a new regression test.

### Changed

- **Global access permissions simplified.** `requireNonExpiredMembership` was replaced with a single `globalAccess` policy; the "operator" role now defaults to global access, overridable by specific company memberships. The user management UI clarifies how overlapping permissions are displayed.
- **Auth rate limiting now keys on IP + email pairs**, so brute-force protection on login no longer locks out unrelated users sharing a network with an attacker targeting a different account.
- **AI tool failures can now carry tool-specific guidance messages** shown to the model, while `not_found` and `denied` outcomes remain indistinguishable from each other in tool responses to avoid leaking existence information.
- **API error handling and metadata fetching refactored.** Error types/constants now come from a shared client-safe module; metadata generation degrades gracefully during backend outages, and the global error boundary distinguishes backend-unavailable from rate-limited responses.
- **Email settings test form layout improved on mobile.**

### Fixed

- **Folder moves now validate the destination parent.** Moving a folder checks that the new parent exists in the same company and is not archived, closing a gap that allowed folders to be relocated across company or archive boundaries.
- **Invite tokens are now enforced single-use at the database level**, using a conditional update with explicit `consumedAt`/`expiresAt` checks instead of a check-then-act pattern, closing a race window that could allow one invite to be redeemed twice.
- **Orphaned upload directories are now cleaned up.** A new `upload_reaper` worker sweep removes filesystem directories left behind by uploads that started but were never confirmed, based on configurable age thresholds.

### Security

- **Encrypted blobs are now bound to their identity via AEAD.** The AES-256-GCM envelope (format version bumped to `0x02`) includes Additional Authenticated Data derived from tenant, record, and field context, so a ciphertext copied from one record to another fails to decrypt instead of decrypting into the wrong context. Legacy `0x01` blobs are migrated transparently via `reencryptIfStale`.
- **Content Security Policy tightened for proxied images and objects.**
- **Browser-executable MIME types are rejected in upload configuration.** The `ALLOWED_UPLOAD_MIME` environment variable is validated at boot to reject types like HTML and SVG that can execute scripts when rendered inline.
- **Backup and export downloads now send `X-Content-Type-Options: nosniff`.**
- **Alert recipient lists are capped to prevent amplification (WS-031).** A shared `MAX_ALERT_RECIPIENTS` limit is enforced by both schema validation and a fail-closed backstop in `EmailService`, with clearer UI messaging when a recipient list is rejected.
- **Password changes now have brute-force protection.** A per-user lockout in `LockoutService`, enforced by `MeService` with request throttling and audit logging, mitigates attempts to grind the current password of an already-compromised session.
- **Refresh token endpoint is now rate limited** to 20 requests per minute per IP.
- **Tag and search pagination offsets are capped** at 10,000 to prevent expensive O(n) scans and CPU-exhaustion attacks via deep pagination.
- **Alert emails no longer render untrusted HTML**, removing an HTML-injection path into recipients' mail clients.
- **IP rules endpoint now requires a multi-layered internal guard.** The web tier's polling of the active IP ruleset now requires both a private TCP peer and a shared secret derived from `COOKIE_SIGNING_KEY`, with a 404 fallback for unauthorized access at the proxy layer, closing an SSRF/smuggling path to internal APIs.
- **Image processing now gates against decompression bombs (WS-027).** Extreme-dimension images are rejected before decode, thumbnail generation is bounded by a concurrency semaphore, and oversized images are filtered safely out of PDF exports.
- **Password verification timing is now equalized.** Login attempts against non-existent or inactive accounts run against a dummy Argon2 hash so response latency no longer reveals account existence.
- **Asset purging now enforces server-side archive requirements.** Permanent deletion requires re-authentication and a strict server-side check that only archived items are removed, with UI handling for mixed filtered/active selections.

## [1.8.13] - 2026-07-03

### Fixed

- **Admin tools no longer crash on self-hosted installs served over plain HTTP.** When Weavestream is opened over `http://` by IP address (for example `http://192.168.1.20:3000`), the browser treats the origin as non-secure and does not expose `crypto.randomUUID()`, which produced a `crypto.randomUUID is not a function` error in the layout builder (creating a layout from a template or dragging in a new field), integration field-mapping rows, and AI chat tabs. These browser-only temporary IDs now use a shared helper that falls back to the Web Crypto `getRandomValues` API, which remains available on non-secure origins. Serving Weavestream over HTTPS behind a TLS reverse proxy remains the recommended production configuration.

## [1.8.12] - 2026-07-03

_No notable changes._ Documentation-only maintenance release (Docker troubleshooting notes); no application changes since 1.8.11.

## [1.8.11] - 2026-07-01

### Added

- **File uploads now stream directly to storage.** Uploads are written through the storage layer without buffering the full object in memory. Size limits are enforced while bytes are read, object metadata can be checked without loading the file body, and a Redis-backed write-once guard protects the upload/confirmation lifecycle.
- **Audited super-admin upload recovery tools.** Super admins can now restore tombstoned uploads and, when needed, explicitly reveal an upload's storage path through a separate audited action.

### Changed

- **Date and time rendering is now SSR-safe.** Shared deterministic date formatters and a web timezone provider prevent React hydration mismatches caused by differing server/client ICU behavior or system timezones.
- **Integration and egress errors are easier to diagnose.** Error unwrapping now preserves useful cause-chain detail for safe-fetch and integration failures without weakening the existing outbound request guards.

### Fixed

- **Protected pages refresh auth before server rendering.** The web proxy now performs an auth preflight for protected routes so a valid session with an expired access cookie can refresh before SSR data fetches run.
- **Date formatting hydration mismatches were removed** across audit, backup, export, integration, security, ticket, article, asset, password, profile, session, expiration, and layout views.

### Security

- **MFA lockouts are scoped per user.** MFA verification now uses a dedicated per-user lockout path so shared IPs or email buckets cannot accidentally lock unrelated users out of second-factor verification.
- **Upload restore metadata no longer exposes storage keys.** The restore-info endpoint excludes internal storage keys; path disclosure moved behind a separate SUPER_ADMIN-only, audited reveal endpoint.
- **Restricted credential access is enforced consistently.** Restricted passwords now apply the internal allow-list to version listing, historical reveal, TOTP generation, API list operations, and password detail rendering. The UI now distinguishes restricted access from missing records.

## [1.8.10] - 2026-06-30

### Added

- **Configurable LLM token budgets.** Admins can now tune the AI chat's maximum output tokens and context-window size under **Admin -> Settings -> AI**. The chat service uses those values to reserve reply space, trim older context predictably, and avoid sending prompts that exceed the configured model's limits.
- **AI article actions now include a short intent preview.** When chat is likely to propose creating or editing an article, the assistant first streams a brief user-facing summary of what it is about to draft. General questions skip the prelude and continue to answer directly.

### Changed

- **Chat composer layout refreshed.** The company/article context display and question/edit/create intent controls now live directly in the composer, with a taller input, clearer context pill, and cleaner action layout.
- **Article tool calls are stricter and more reliable.** Article create/update tools now use strict schemas, explicit null handling, and turn-bound context so apply/reject actions stay tied to the company and article scope that produced the proposal. The chat history also carries prior tool outcomes so follow-up turns do not blindly repeat already-applied actions.
- **Environment configuration is slimmer and better documented.** `.env.example` now focuses on the values most installs must set, while optional and advanced variables moved into the environment documentation. JWT, password, integration, and SMTP key IDs now default to `1`, reducing first-run boilerplate while keeping rotation explicit.
- **Company logos render more flexibly.** `CompanyAvatar` now supports wider custom logos in detail views while preserving the existing square avatar behavior in compact navigation and list contexts.

### Fixed

- **Explicit article saves now clear existing autosave drafts.** A manual Save, including an AI chat-apply save, now promotes and clears an in-progress autosave draft even when the submitted article body is identical to the live row.
- **Truncated or malformed AI article proposals are surfaced clearly.** Tool-call failures caused by model length limits, empty arguments, or malformed JSON now carry machine-readable error codes and show a softer warning in the UI instead of a generic hard failure.
- **File upload MIME inference is more consistent** across browser-supported upload types.

### Security

- **Sensitive admin actions now require step-up re-authentication.** Backup downloads, company exports, AI/email/integration settings changes, selected user administration actions, and security-session revocation routes now require a fresh session-bound confirmation before proceeding. MFA-enabled users confirm with TOTP or a backup code; other users confirm with their password. The confirmation window is Redis-backed, defaults to 15 minutes, is configurable with `STEP_UP_TTL_SEC`, and is cleared on logout/session revoke.
- **Refresh tokens now rotate on use.** Refresh tokens are single-use, with a 15-second grace window for benign concurrent browser requests. Reuse after that window revokes the session, clears any step-up window, and records an `auth.refresh.reused` audit event with only a short token-hash prefix for correlation.
- **Blocked egress logs now redact query strings.** `safeFetch` writes blocked outbound URLs through the shared redaction helper so audit logs keep host/path context without storing query parameters that may contain tokens or credentials.

## [1.8.9] - 2026-06-25

### Changed

- **New passwords now default to internal/private.** Both the "New password" dialog and the API now default new credentials to *not* visible in the client portal; sharing to the portal requires an explicit opt-in. Switching the toggle to "Visible" shows an inline warning that client portal users will be able to see and reveal the credential. Existing credentials are unchanged.
- **Password internal access now has a dedicated sidebar control.** Credential visibility in the client portal remains controlled by the existing "Visible to client portal users" checkbox, while internal per-user restrictions are managed from the password detail sidebar. The default remains all internal users; restricted credentials can now also be limited to super admins only.
- **pnpm 11 is now the workspace package manager.** `packageManager` in root `package.json` is pinned to the current exact pnpm 11 release (`pnpm@11.9.0`), CI runs the same version, and pnpm configuration now lives in `pnpm-workspace.yaml` using pnpm 11's `allowBuilds` map. Production containers continue to run prebuilt Node apps; pnpm is only used while installing and building images.

### Fixed

- **Starred items and Linked Items panels could silently load empty.** The browser-facing proxy relayed a stale `Content-Encoding: gzip` header on responses the runtime had already decompressed, so the browser failed to decode larger JSON payloads (`ERR_CONTENT_DECODING_FAILED`) and callers mis-rendered as empty. The proxy now drops the stale `Content-Encoding`/`Content-Length` headers.
- **Expired or missing sessions now redirect to the login page instead of erroring.** Auth-gated admin and portal pages previously could crash with a server error when a session was null; they now consistently route to `/login`.
- **Scheduled RMM integration syncs no longer fail in a retry loop on NUL bytes.** Upstream data from integrations (e.g. Action1, NinjaOne) containing a NUL byte (`U+0000`) was rejected by Postgres and retried indefinitely. Such bytes are now stripped from third-party data before it is persisted.
- **Removed a deprecation warning on API boot** by updating the `/health` route-prefix exclusion to the current Express 5 / Nest 11 wildcard syntax. The public, ready, and queue health endpoints resolve at the same paths as before.

### Security

- **Auth, CSRF, and UI cookies now set `Secure` based on the deployment URL scheme.** The `Secure` cookie attribute is derived from whether `APP_URL` is `https://` rather than from `NODE_ENV`, so HTTPS deployments always issue secure cookies and fail closed regardless of environment settings. Plain-HTTP local development is unaffected. A new startup warning flags a public HTTPS deployment running in a non-production environment.
- **Article version history is now gated per version's own client visibility.** Portal (client) users viewing an article's version history only see historical versions that were themselves marked client-visible at the time they were written, even if the article is currently client-visible. Hidden versions return 404 with no existence disclosure; operators still see full history.
- **Stronger server-side checks on upload confirmation and attachments.** Confirming a pending upload now re-verifies uploader ownership, and an upload's declared attachment parent (asset, article, asset field, or password) must exist, be in the same company, and — for passwords — be readable by the actor before the link is persisted. Password attachments are now governed by the same read policy as the password detail view.
- **Non-image uploads now download as attachments and are not browser-cached.** PDFs, Office docs, archives, scripts, and other non-image originals are served with `Content-Disposition: attachment` and `Cache-Control: private, no-store` so they download instead of rendering inline and are never written to the browser disk cache. Images still render inline. `X-Content-Type-Options: nosniff` is now set on the stream itself.
- **Password internal restrictions now apply consistently.** Internal users outside a credential's allow-list can no longer read its metadata, notes, versions, TOTP, reveal response, relations, expiration rows, or password-attached uploads. Super admins are always included in restricted credential access and are shown as non-removable entries in the picker.
- **Safer reverse-proxy topology is harder to misconfigure unnoticed.** Startup now emits a log-only warning when `APP_URL` points at a public host over plain HTTP or with collapsed proxy trust (`TRUST_PROXY_HOPS=0`), and the Compose file, `.env.example`, and deployment docs now call out that exposing the web port directly is for local/LAN use only, with a verification recipe for confirming a forged `X-Forwarded-For` is ignored. No IP-trust behavior or defaults changed.
- **Documented dependency patch SLA.** `SECURITY.md` now records target times from a confirmed dependency advisory to a tagged patch release (Critical 72h, High 7d, Moderate 30d, Low next cycle) alongside the existing CI `pnpm audit` gate and grouped Dependabot updates.

## [1.8.8] - 2026-05-22

### Changed

- **Admins can now preview the client portal.** Operators with admin-shell access (SUPER_ADMIN, or OPERATOR with non-NONE `globalAccess` / platform capabilities) who don't hold a membership on a company can now load `/portal/<slug>` and walk the portal in the exact shape a client would see it, instead of being bounced to `/admin/companies`. Read-only by design — no edit affordances are surfaced under preview, and every per-company data fetch still runs through the same `RequirePermission` checks at the API.

### Fixed

- **Operator home "Starred" panel was empty on mobile.** The panel body collapsed to zero pixels on phone-width layouts because it relied on the desktop grid's equal-row stretch for height. The body now reserves a minimum height when the list is non-empty so starred items render on every viewport.

## [1.8.7] - 2026-05-21

### Changed

- **IP rules now block page renders, not just API calls.** A DENY rule for a given IP/CIDR returns `403 Access denied by IP rule` for both API requests (immediate) and Next.js HTML pages (within ~30 s, the page-layer cache refresh window). A blocked IP no longer sees a login form. Static asset paths under `/_next/*` remain reachable by design.
- **Self-block guard on IP rule changes.** Creating, editing, or deleting an IP rule in `/admin/ip-rules` is refused with a 400 if the resulting ruleset would block the requesting admin's current IP. The error names the offending CIDR. To deliberately block your own range, add a higher-priority ALLOW for your specific IP first.

### Fixed

- **Failed logins are now recorded regardless of password length.** Wrong-password attempts with a password shorter than 8 characters used to short-circuit at the request validator before the auth service ran, so the security center showed no failure even though the operator had clearly typed a bad password. Removing the login-side length check makes every credential attempt flow through the lockout counters and the audit trail. A consequence is that a locked IP now returns `429 Too many failed attempts` consistently for any payload, instead of leaking lockout state via a 400-vs-429 split.

### Security

- **SSRF guard hardening (`safe-fetch.ts`).** AI / chat endpoints (`AiService.listModels`, the chat-completion stream, the title-generation post-call) now route through `safeFetch` with `allowPrivateNetworks: true` so LAN LLMs (LM Studio, on-prem Ollama) work out of the box while every other egress surface keeps the private-IP block. The `redirect: 'follow'` loophole is closed in-process — every 3xx hop re-resolves and re-validates against the block-list, capped at 5 hops. DNS rebinding is closed by pinning each fetch's TCP connect to the IP that was validated, while preserving SNI + `Host` for certificate verification. The alerts HTTP probe drops `redirect: 'follow'` and uses a manual follow loop. Tests added for all three windows.
- **Egress exception for the AI base URL.** The URL pasted in **Settings → AI** is now treated as authorised regardless of address class, so LAN LLM endpoints don't require operator-level `EGRESS_ALLOWED_PRIVATE_CIDRS` configuration. The exception is scoped per call site (visible in `git grep allowPrivateNetworks`); every other admin-configurable URL keeps the existing private-IP block.
- **Upload reads gated by parent visibility for CLIENT_USER.** Portal users can no longer fetch an upload by id when its parent record (asset / article / company) is not visible to them, even if the upload id is known.
- **Recovery documentation for self-imposed IP blocks.** `docs/configuration/security.md` adds a "Recovering from a self-imposed IP block" section with concrete shell + SQL recipes for the three escape paths (connect from a different network, curl the API on `localhost` from the host, modify the database directly).

## [1.8.6] - 2026-05-20

### Changed

- **IPAM address space grid** styling refreshed for clearer subnet layout at a glance.
- **Password reveal "auto hide" control** keeps its label and icon on one row when space is tight.
- **Password detail "embedded on asset" pill** spacing tightened so the label reads cleanly on narrow layouts.

### Fixed

- **Cloudflare integration IP entries** now accept IPv6 CIDR prefixes (e.g. `2601:280:5280:7bc0::/64`). Validation covers all standard zero-compression forms with prefix lengths 0–128; the entry dialog help text and error message include an IPv6 example.

## [1.8.5] - 2026-05-18

### Added

- **Article version history.** Every explicit Save creates a numbered version. A new History panel on each article lists past versions (newest first, changed-field chips, author + timestamp), opens a preview drawer for any version's body, and Restores it as a new forward-only version. Archiving an article auto-discards in-progress drafts; permanently deleting an article cascade-deletes its history rows.
- **Opt-in article autosave drafts.** Autosave is now off by default and gated by a workspace-wide toggle in **Admin → Settings → Articles**. When enabled, autosaves write to a separate draft row rather than the live article body; Cancel discards the draft and reverts the article to its last published version.
- **Workspace default article editor.** New "Default editor format" picker (WYSIWYG / Markdown) under **Admin → Settings → Articles** seeds the format for new articles. Existing articles continue to open in whatever mode they were saved in.
- **Archive / restore / permanently delete articles from the UI.** Archive and Restore buttons appear on the article read page, edit page, and inline on each list row. A separate **Delete forever** action — gated on the article being archived first and on the operator typing the article title — cascades the article and its history. Backed by a new `article.purge` FULL-membership permission.
- **Clickable `@`-mentions** in articles and rich-text asset fields. Mentions render as anchor pills that navigate to the referenced article / asset / password; admin vs portal routing is chosen from the viewer's memberships and unauthorised destinations still 404 / 403 at the API.
- **Photos gallery link states.** Every photo now carries one of four states — `Live`, `Versioned`, `Archived`, or `Orphan` — surfaced as tags on each tile, with a "Show orphaned & archived" toggle (default off). Orphan and archived tiles get a delete chip that tombstones the upload after a confirmation; live and versioned images are blocked from deletion to keep embedded content intact. Article-attached images also expose an "open source article" deep link.
- **Refreshed dashboard "At a glance" panel.** Six tiles (Companies, Users, Assets, Passwords, Articles, Domains) sourced from a dedicated `/admin/stats` endpoint replace the previous five-tile mix.
- **Notes side panel.** Per-company sticky notes moved out of the header into a dedicated side panel.

### Changed

- **Action buttons unified into page headers.** Domains, IPAM, Passwords "New" actions and article / asset builder Save / Cancel actions now live in the page header alongside the breadcrumbs.
- **Top header for global actions.** Expirations, Starred, Chat, and Profile entries moved out of the sidebar into the top header.
- **Passwords on the company dashboard.** The "Photos" card on the per-company dashboard has been replaced with a Passwords summary card.
- **Recent activity panel surfaces created vs updated** on the admin dashboard.
- **Recent companies and starred items capped at 10** with an internal scroll container.
- **All-assets search box.** Dropped the inline record count and refreshed the layout-filter dropdown styling.
- **Section icons** added to Articles, Photos, Domains, IPAM, and Passwords list pages.
- **Folder browser.** The `+` action only appears on hover, and the "Edit" button was renamed to "Edit Folder".
- **Subtler hover affordance** on clickable cards.
- **Pills.** Dropped the leading dot from pill chips across the platform.
- **Asset layout description copy** refreshed for consistency.
- **AI prompt clarity.** Further tweaks to LLM prompts for better context handling and article-drafting accuracy.

### Fixed

- **Asset FILE-field uploads lost their owning-asset back-link** when uploaded from the new-asset form (the dropzone fires before the asset exists). The owning asset is now stamped onto the upload inside the same transaction as the field-value write; a one-time migration repairs rows created under the old behaviour.
- **Permanent article delete left orphan images** in the photos gallery when those images were embedded only in older versions. Purge now unions the live body with every non-draft version body and tombstones every upload referenced by any of them.
- **Restoring a previous article version no longer soft-deletes images** that the older version (or any other historical version) still embeds.
- **Discard draft and autosave coalesce paths could 500** because the version-row writes were missing a tenant filter the database middleware could enforce. Fixed so every history-row write carries an explicit company filter.
- **Rich text fields beyond the first** rendered inline on the asset detail page instead of in their own panels. All rich-text fields now render as separate panels below the top panel.
- **Article editor action buttons** were sharing a row with the breadcrumbs in some layouts; moved into a dedicated row below.
- **Alert config picker showed a UUID** instead of the company name when editing a company-scoped alert.
- **Article excerpt previews leaked embedded image filenames** in the preview text; filenames are now stripped.
- **Duplicate asset titles** on the asset detail page have been removed.
- **History-panel Restore confirmation** sat behind the drawer overlay; dialog and toast layering was adjusted so confirms always render above the sheet that launched them.

### Security

- **Tenant-scoped history writes.** Article version draft / discard / restore / archive paths now route through multi-row writes with explicit `{ id, companyId }` filters so the database tenant middleware enforces isolation on every history-row write.
- **TOCTOU re-check on photo delete.** The photos delete endpoint re-runs the link-state classifier at the moment of deletion and rejects `live` / `versioned` uploads even if the UI affordance was stale.
- **`article.purge` permission gating.** New FULL-membership-only permission; archive-before-purge is enforced server-side and the type-the-title client-side defends against accidental and tool-call-driven deletes. Every purge is audited with the version count and the upload tombstone count.
- **NinjaOne `htmlToPlain` hardened against nested-tag bypass.** The HTML-to-plain-text helper now strips tags in a fixed-point loop so nested or overlapping patterns (e.g. `<scr<script>ipt>`) can't survive sanitisation.
- **Photos source-article lookup respects client visibility.** The new source-article resolver scans only active articles and applies the client-visibility filter for portal users; upload ids are pre-validated as canonical UUIDs before being inlined into the regex alternation.

## [1.8.4] - 2026-05-16

### Added

- **DHCP scope in IPAM.** Subnets can now record a DHCP scope (start / end range) alongside their CIDR, so the IPAM view can distinguish DHCP-assigned ranges from statically-reserved space at a glance.
- **Ticket browser.** New read-only ticket browser for searching and filtering tickets across the platform. Tickets can be handed to the AI chat to turn the resolution into a new article in one step.

## [1.8.3] - 2026-05-13

### Fixed

- **Markdown image picker scrolling.** The image picker dialog in the Markdown editor now allows scrolling when content exceeds screen height.

### Changed

- **AI prompt clarity.** Tweaked LLM prompts with clearer instructions for better context handling.
- **Mobile credential dialog layout.** The new credential dialog was exceeding screen height on mobile; adjusted to fit within viewport.
- **Dashboard mobile layout.** Moved dashboard's "at a glance" items into columns for better mobile viewing.

## [1.8.1] - 2026-05-13

### Added

- **Markdown article editor — image picker.** When editing an article as Markdown, **Insert image** opens a dialog with three tabs: upload a new image (drag-and-drop or file chooser), pick from images already referenced in the current draft, or browse the company’s article-attached image library with filename search and pagination. Inserted images use stable same-origin URLs so they survive saves and match the Markdown ↔ rich-text conversion pipeline.

### Changed

- **Domain hygiene checks and scoring.** Updates to monitored-domain checks and to how the hygiene score is computed and shown on domain detail and history views — clearer signals and more dependable results across DNS, TLS, email authentication, and HTTP checks.

## [1.8.0] - 2026-05-12

### Added

- **AI chat.** A new AI chat panel is available on every company page (toggle in the sidebar). Conversations are persisted as chat history. The AI is powered by any OpenAI-compatible LLM — configure the endpoint, model, and API key under **Admin → Settings → AI**. Chat supports multi-turn conversations with full history review and the ability to start fresh conversations at any time.

- **Chat context — articles & assets.** Attach articles and assets to a chat conversation via `@`-mention. The currently viewed asset or article is automatically attached to the chat context when the panel is opened. Attached items appear in a context strip above the input field. A collapsible folder navigation panel inside chat lets you browse and attach items without leaving the conversation.

- **AI article editing.** The AI can read and edit articles on your behalf via tool calls. When viewing an article, the AI has write access to the open document — accepted edits are applied directly. Chat responses can also be saved as new articles via a "Save as article" action.

- **Passwords in Expirations.** Password expiry dates now surface alongside certificates and assets in the **Expirations** view, so upcoming credential renewals appear in the same dashboard as other lifecycle events.

- **Password folder rename & archive.** Password folders can be renamed and archived from a new folder settings dialog, keeping the credential vault tidy as structures evolve.

- **Password linking.** Passwords can be linked to articles and assets using the existing relations system. Linked items and file attachments are accessible directly from the password detail panel — consistent with how assets and articles handle relations.

- **Redesigned password dialog.** The create / edit password dialog has been refreshed: tags are now managed with an inline tag-input chip component, the URL field has moved below the password field, and the overall layout is more consistent with asset and article forms.

- **`.pem` file uploads.** `.pem` certificate files can now be attached as file uploads, extending the `.key` support shipped in 1.7.1.

### Security

- **`crypto.getRandomValues` replaces `Math.random`.** All internal ID / token generation now uses the cryptographically-secure `crypto.getRandomValues` API instead of `Math.random`.

### Fixed

- Fixed a bug where creating a new article via chat could fail due to an incorrect regular expression.
- Fixed a remote property injection bug in the assets controller.

## [1.7.1] - 2026-05-08

### Added

- **NinjaOne agent / non-agent split.** The NinjaOne integration now exposes two independent resources: **Agent devices** (workstations and servers running the NinjaOne agent) and **Network & non-agent devices** (NMS-discovered switches / firewalls / printers, plus VMware / Hyper-V / Xen guest VMs and hypervisor management nodes). Each resource projects onto its own asset layout, has its own match key, and runs as a separate sync job — so MSPs can keep agented endpoints in their primary computers layout while routing SNMP gear and virtual machines into a dedicated network or VM layout, or skip the non-agent devices entirely. The new resource is optional and disabled until an operator picks a layout and configures field mappings. Default match-key suggestion changed from `systemName` to **`uid`** (NinjaOne's stable GUID) on both resources to avoid the IP / hostname churn issues that plagued IP-keyed mappings.
- **`.key` file uploads.** Plain-text key files (PEM, SSH, certificate keys) can now be attached as file uploads alongside the existing image / document / archive / script / config types.

## [1.7.0] - 2026-05-07

### Added

- **NinjaOne RMM integration.** New integration driver for syncing managed devices from NinjaOne organisations into Weavestream asset records, joining the existing Action1, UniFi, and Cloudflare drivers under **Admin → Integrations**. Authentication is OAuth2 `client_credentials` with the `monitoring` scope; the regional API base URL is configurable for US / EU / CA / OC tenants. Each NinjaOne organisation maps to a single Weavestream company, with an optional per-mapping location-ID filter.
- **Rich NinjaOne field catalogue.** The driver flattens the `/v2/devices-detailed` payload — `os`, `system`, `memory`, `processors[0]`, `volumes[0]`, `references.*` (organisation, location, role, policy, role-policy, warranty, assigned owner) and `maintenance` subtrees — onto roughly seventy mappable top-level fields covering identity, OS, make / model / serial / BIOS, processor, memory, volumes, network, warranty, owner, role, policy, location, lifecycle, and maintenance state.
- **Human-readable variants for byte and clock-speed fields.** `memoryCapacityHuman`, `systemTotalPhysicalMemoryHuman`, `firstVolumeCapacityHuman`, `firstVolumeFreeSpaceHuman`, `processorClockSpeedHuman`, `processorMaxClockSpeedHuman` render alongside the raw numeric fields, formatted like `127.5 GB` / `4.4 TB` / `2.10 GHz` for direct mapping onto TEXT and rich-text AssetFields.
- **Multi-line `volumesSummary`.** TEXTAREA-typed field that renders every volume on the device as one line each — `<name>[ <label>] — <capacity> total, <freeSpace> free (<filesystem>)` — for asset layouts with a single storage textarea slot.
- **Primary IP and MAC derivation.** `primaryIpAddress` (IP_ADDRESS) and `primaryMacAddress` (TEXT) are derived from NinjaOne's array-valued `ipAddresses` / `macAddresses` so single-value asset fields can be mapped directly. The IP heuristic splits the IPv6 GUA + link-local pairs NinjaOne packs into one slot, then prefers non-link-local IPv4, falling back to non-link-local IPv6 and finally the first entry.

### Documentation

- **Integrations page refreshed** to include the new NinjaOne section alongside Action1, UniFi, and Cloudflare, with a category-grouped list of synced data and a step-by-step setup walk-through.

## [1.6.4] - 2026-05-06

### Added

- **Cloudflare integration.** New integration driver for updating Cloudflare Zero Trust IP lists. Manage Cloudflare Zero Trust IP lists directly from Weavestream via API token authentication. Managed under **Admin → Integrations** alongside existing Action1 and UniFi connectors.

---

## [1.6.3] - 2026-05-03

### Added

- **Password list columns.** Toggle to show or hide strength and visibility columns on password tables.
- **UniFi clients.** UniFi integration now includes client devices alongside existing synced data.
- **Bulk asset actions.** Bulk archive, delete, and restore from all-assets views.
- **Company sticky note.** Per-company sticky note in the admin company shell for quick operator notes.

---

## [1.6.2] - 2026-05-01

### Changed

- **Backup job reliability tweaks.** Scheduled and manual Postgres export jobs now handle edge cases more consistently across retention, history, and download workflows.

### Fixed

- **Vault PDF exports.** Fixed PDF generation issues in vault exports that could produce broken or incomplete documents.
- **Password detail mobile layout.** Fixed mobile rendering of password detail views so content and actions remain readable on narrow screens.

## [1.6.0] - 2026-05-01

### Added

- **In-app scheduled Postgres exports.** Operators with the new `BACKUP_MANAGE` capability (or `SUPER_ADMIN`) can configure cron schedules under **Admin → Backups** that produce `pg_dump --format=custom` files plus a `manifest.json` sidecar in a new bind-mounted host directory (`${DATA_DIR}/backup`). Schedules carry a timezone, GFS retention (`{ daily, weekly, monthly }`), and optional notification recipients (failures always email; successes are opt-in). Manual "Run now" attempts are polled to terminal status in the History tab; successful runs surface a download button that streams the dump back through the API. Concurrency is guarded by a Postgres advisory lock around the whole job. The worker image now ships `postgresql16-client` so `pg_dump` is available without sidecars.

### Documentation

- **Backup & Restore guide refreshed** to cover the new in-app scheduled exports, the off-host sync of `${DATA_DIR}/backup` and `${DATA_DIR}/files`, and a step-by-step `pg_restore` recovery on a fresh Docker host. The authentication page now flags that vault decryption requires the matching `.env` keys at restore time.

## [1.5.6] - 2026-04-30

### Changed

- **MinIO replaced with native local filesystem storage.** The `minio` container is gone. The api and worker now share a host-bind-mounted directory (`${DATA_DIR}/files`, surfaced inside the containers as `${FILE_STORAGE_DIR}`, default `/var/lib/weavestream/files`) and write atomically via tmp+rename. Per-tenant isolation is by directory (`${FILE_STORAGE_DIR}/<companyId>/...`); browsers continue to read every file through the API's same-origin streaming endpoints, so there is still no public file surface. The AWS S3 SDK is no longer a runtime dependency.

### Removed

- **MinIO service** from `compose.yml`, the `compose.console.yml` overlay, and the `minio:` block in `compose.build.yml`.
- **All `MINIO_*` env vars** (`MINIO_ENDPOINT`, `MINIO_PORT`, `MINIO_USE_SSL`, `MINIO_REGION`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, `MINIO_BUCKET_PREFIX`, `MINIO_PUBLIC_URL`, `NEXT_PUBLIC_MINIO_ORIGINS`).
- **AWS S3 SDK runtime dependencies** (`@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`).

## [1.5.5] - 2026-04-30

### Changed

- **MinIO configuration simplified.** The upload client now fetches MinIO config directly from the API, removing the need for a reverse proxy setup.

### Fixed

- Miscellaneous bug fixes.

## [1.5.4] - 2026-04-30

### Security

- **Audit log is now append-only at the database layer.** A new Postgres trigger blocks any `UPDATE` or `DELETE` against `audit_log` with the error `audit_log is append-only`, raising tamper-resistance from an application convention to a database invariant. `INSERT` is the only legal write, and `pg_dump` / `pg_restore` are unaffected. Operators who genuinely need to rewrite audit rows (for example to anonymise a dump) can disable the trigger as the table owner; see the [Audit Log docs](/security/audit-log/#tamper-protection).
- **Containers can no longer escalate privileges at runtime.** Every service in `compose.yml` (`postgres`, `redis`, `minio`, `api`, `worker`, `web`) now boots with `no-new-privileges:true`, so a process inside the container can't gain new Linux capabilities via a `setuid` binary even if a vulnerability lets it execute one. Transparent for operators — no `.env` or workflow changes required.
- **MinIO image pinned to a specific release.** `compose.yml` now references `minio/minio:RELEASE.2025-09-07T16-13-09Z` instead of `:latest`. This is the same image `:latest` resolves to today, so existing deployments are neither upgraded nor downgraded — but future `:latest` drift can no longer silently change the image under a running install. Upstream archived the public `minio/minio` Docker repository, so a deliberate migration to a maintained successor is tracked as its own future release.

## [1.5.3] - 2026-04-29

### Added

- **MFA backup codes.** Completing MFA enrollment now issues one-time recovery codes that users can save, copy, and use on the MFA challenge if their authenticator is unavailable. Codes are hashed at rest, consumed atomically, deleted when MFA is reset, and can be regenerated from the profile page. Operators also get `reset-mfa <email>` in the CLI to clear MFA, backup codes, and active sessions for account recovery.

### Changed

- **Uploads relayed through the API.** Browsers no longer PUT directly to MinIO; the init endpoint now returns a same-origin relay URL (`/api/v1/companies/:id/uploads/:uploadId/blob`) and the API streams the body to the internal bucket. Embedded article images served via `/uploads/:id/image` are likewise streamed back through the API instead of 302-redirecting to a presigned S3 URL. This keeps MinIO fully reachable only over the Docker network (matching the v1.5.2 loopback-by-default `MINIO_HOST_BIND`) and removes the need to put a reverse proxy in front of the bucket endpoint just so a browser can upload a logo or paste an image into the rich-text editor.

### Security

- **MFA reset hardening.** Admin-triggered MFA resets now require a recent actor sign-in, clear stored backup codes, and revoke the target user's active sessions.

## [1.5.2] - 2026-04-29

### Added

- **Admin Security Center (read-only).** New `/admin/security` page surfaces login activity (success / password failure / MFA failure aggregates by IP and email over a configurable 1h-7d window), active account lockouts read from the lockout service's Redis counters, active rate-limit blocks, and every non-revoked session across users with MFA / role / IP / UA metadata. SUPER_ADMIN sees everything; OPERATORs need the new `SECURITY_READ` platform capability (added to `MANAGER_PRESET`). Revoking another user's session from this page additionally requires `USER_MANAGE` and writes a `security.session.revoke` audit row tagged with the target user. Backed by `apps/api/src/security/`.
- **IP allow/deny rules.** New `/admin/ip-rules` page lets admins with `IP_RULE_MANAGE` capability create global IP-based access rules. Rules support single IPv4 addresses (192.168.1.1) or CIDR ranges (10.0.0.0/8) with ALLOW or DENY actions. Rules are evaluated in priority order (lowest first) by `IpRuleGuard`, which runs before `AuthGuard` on every request. First match wins; if no rules match, access is allowed (default-allow policy). All rule changes are audited (`security.ip_rule.{create,update,delete}`). The new `IP_RULE_MANAGE` capability is added to `MANAGER_PRESET`.
- **Egress / SSRF guard.** Every server-side outbound HTTP call (Action1 + UniFi integration drivers, RDAP / IANA bootstrap, `WEBSITE_DOWN` HTTP probes, HIBP password-leak check) now flows through a new `safeFetch` helper that resolves the target hostname and refuses to dial loopback, RFC1918, link-local, multicast, or cloud-metadata (`169.254.169.254`) addresses. Operators can punch holes for legit on-prem RMM endpoints via `EGRESS_ALLOWED_PRIVATE_CIDRS=10.42.0.0/16`, or short-circuit the entire guard for lab installs with `EGRESS_ALLOW_PRIVATE_NETWORKS=true`. The guard also caps response bodies (default 16 MB) and enforces per-call timeouts so a hostile origin can't pin a worker on a multi-gigabyte payload. Every refusal is recorded as `security.egress.blocked` and surfaced in the new **Egress blocks** tab of the Security Center.

### Security

- **Tighter default network surface.** `compose.yml` no longer publishes Postgres (5434) or Redis (6381) to the host, and MinIO's S3 port now binds to `127.0.0.1:9100` so a same-host reverse proxy can forward `MINIO_PUBLIC_URL` to it without exposing the bucket endpoint to the wider network. The MinIO admin console (9101) is no longer published by default.
  - Operators on existing installs who relied on host-side `psql` / `redis-cli` against compose: switch to `docker compose exec postgres psql ...` (or `redis-cli`), or layer `compose.build.yml` which still publishes the contributor dev ports.
  - Operators who genuinely need the MinIO console can layer the new `compose.console.yml` overlay (`docker compose -f compose.yml -f compose.console.yml up -d`) or SSH-tunnel `127.0.0.1:9101`.
  - Set `MINIO_HOST_BIND=0.0.0.0` in `.env` to restore the previous "publish on every interface" behavior (rarely the right answer for internet-facing installs).
- **Public health endpoint reduced to liveness only.** `GET /health` now returns `{ "status": "ok" }` with no version or backend diagnostics - those moved to authenticated `GET /health/ready` and `GET /health/queues` endpoints (require `AUDIT_READ` capability for the queue probe). External monitoring agents that scraped the old detailed payload should hit the new private endpoints with a session cookie or be replaced with `docker compose exec api curl ...` from inside the network.
- **Centralised client-IP handling.** Every controller, the audit interceptor, and the tenant-context interceptor now read the client IP from `req.ip` only (via the new `apps/api/src/common/request-meta.ts` helper) and never re-parse the raw `X-Forwarded-For` header. Before this change, hitting the API directly with a forged `X-Forwarded-For:` header could spoof the IP recorded in audit rows, evaded by the rate-limit and lockout services, etc. The new env var `TRUST_PROXY_HOPS` (default `1`) replaces the hardcoded `trust proxy` literal in `apps/api/src/main.ts` - bump it to match your real topology if you run multiple proxies in front of the stack (see [Security Configuration](/configuration/security/#client-ip-attribution)).

## [1.5.1] - 2026-04-29

### Fixed

- **IPAM resilience against malformed IP values.** The subnet occupants query no longer fails when an asset's `IP_ADDRESS` field somehow contains a non-canonical value (e.g. a multi-NIC RMM agent that flattens addresses to `10.0.0.35, 10.0.0.50`). Candidate values are now strict-regex-filtered in SQL and re-validated in JS, so a single bad row can never abort the entire IPAM read.
- **Driver-sourced field validation.** The `IP_ADDRESS` field strategy now refuses to persist values that don't round-trip through its schema, and the integration sync runner re-validates every projected value with the strategy's `valueSchema` before writing — preventing upstream drivers from leaking malformed values into typed columns.

## [1.5.0] - 2026-04-29

### Added

- **Folder editing.** Folders can now be renamed directly from the folder tree.
- **IPAM (IP Address Management).** A new dedicated IPAM module for managing IP addresses, subnets, and network ranges across tenants.

## [1.4.1] - 2026-04-28

### Added

- **SMTP email provider.** Added SMTP as an email delivery provider.
- **New alert system.** Introduced the new alert system.
- **UniFi integration.** Added a new UniFi integration driver.

### Changed

- **Improved Markdown editor.** Upgraded the Markdown editing experience.

## [1.3.0] - 2026-04-27

### Changed

- **Overhauled RBAC.** Permissions and access control were refactored to improve clarity, consistency, and maintainability across admin and portal experiences.
- **Updated global tags.** Global tags were refreshed and updated across the platform.

## [1.2.1] - 2026-04-26

### Fixed

- **Missing S3 SDK runtime dependency.** Added the missing AWS S3 SDK runtime package required in production so S3-backed features no longer fail at runtime due to missing module resolution.

---

## [1.2.0] - 2026-04-26

### Added

- **Articles can be authored as Markdown or Tiptap (per-article).** Storage uses `editor_mode` plus either Tiptap JSON (`content`) or raw Markdown (`markdown_source`); search continues to index `content_plaintext` for both. The admin article form includes a format toggle; switching formats on an existing article runs a one-time conversion with a confirmation dialog.
- **Vault records can now be exported to PDF.** Admin users can generate PDF exports directly from the vault workflow for sharing and archival.
- **Foundation for integration services is now in place.** Core sync orchestration and shared integration plumbing were introduced to support provider-specific connectors.
- **Action1 integration was added.** The first integration driver is now implemented on top of the new integration services foundation.

### Fixed

- **API JSON body limit raised to 2 MB.** Express's default 100 KB cap rejected legitimate article payloads — most visibly when converting a larger Markdown article to Tiptap, since the JSON representation expands past the threshold. The new limit comfortably covers the 500 KB `MAX_MARKDOWN_SOURCE` ceiling and its Tiptap projection while staying bounded against unbounded payloads.
- **Format switches no longer autosave.** Switching between Markdown and WYSIWYG is a deliberate, potentially-lossy conversion, so the form now waits for an explicit Save click rather than persisting the converted body 4 s later. The "unsaved" tag still appears, and any subsequent normal edit re-arms the autosave debounce.
- **Tiptap → Markdown table conversion no longer drops to raw HTML.** Tables without a `<th>` row are now promoted to a header row before Turndown sees them (GFM Markdown requires one), and `<p>` wrappers inside cells are unwrapped — joined with `<br>` for multi-paragraph cells — so the output is a clean GFM table instead of leaking the original `<table>` markup.

---

## [1.1.5] - 2026-04-24

### Added

- **Starred items now cover passwords, assets, and articles in addition to companies.** Operators can star or unstar each supported record from its detail page, then reopen it from the admin dashboard or the new sidebar starred drawer with type-specific icons, tenant context, archived-state labels, and direct links.
- **Per-user star storage now exists for every supported entity type.** New Prisma models and migration tables track starred passwords, assets, and articles with user/entity uniqueness and cascade cleanup. The `/me/stars` API now returns a single mixed list and exposes idempotent star/unstar routes for companies, passwords, assets, and articles.

### Fixed

- **Unauthenticated visits to `/` no longer emit a large RSC redirect body.** Next.js now handles the missing-session redirect to `/login` at the routing layer, avoiding noisy "Big Redirect" findings while preserving authenticated role-based routing.
- **Next.js static assets now ship minimal security headers.** The `/_next/static/*` tree gets `X-Content-Type-Options: nosniff` and a restrictive `Content-Security-Policy` even though the edge proxy skips Next internals for HMR compatibility.

---

## [1.1.4] - 2026-04-23

### Changed

- **Node.js 24 is now the minimum supported runtime.** Node 20 maintenance LTS reaches end of life on 2026-04-30. All Docker images (`api`, `web`, `worker`) now build on `node:24-alpine`, `engines.node` is `>=24.0.0`, and CI runs on Node 24. `@types/node` is pinned to `^24.0.0` across the workspace. Self-hosted deployments should confirm their host runtime is on Node 24 before upgrading.
- **pnpm 10 is now the workspace package manager.** `packageManager` in root `package.json` is pinned to `pnpm@10.33.2` and CI runs the same version. pnpm 10 no longer runs install scripts by default; the allow-list is declared in `pnpm.onlyBuiltDependencies` (prisma, @prisma/client, @prisma/engines, @nestjs/core, argon2, sharp, msgpackr-extract, unrs-resolver). Contributors should run `corepack enable` once; subsequent `pnpm` invocations inside the repo will auto-use the declared version.
- **TypeScript, Jest, and ts-jest bumped to the latest 5.x / 30 lines.** TypeScript 5.6 → 5.9, Jest 29 → 30.3, `@types/jest` 29 → 30, ts-jest floor raised to 29.4.9 (still the latest; ts-jest has not cut a v30 but its 29.4.x line is officially compatible with Jest 30). No test or jest config changes were required. A separate future PR will handle the TypeScript 5.x → 6.x jump, which has real breaking changes.
- **Zod floor raised from `^3.23.8` to `^3.25.0`.** Resolves to `zod@3.25.76`, the latest of the actively-maintained 3.x line. A full workspace-wide bump to Zod 4.x is deferred while an upstream `z.enum` inference regression is resolved.

### Fixed

- **Release workflow no longer hangs for 40+ minutes on worker `linux/arm64`.** The pipeline now builds each architecture on its native runner (`ubuntu-24.04` for `amd64`, `ubuntu-24.04-arm` for `arm64`) and a separate `manifest` job stitches them into a multi-arch image — no more QEMU emulation and no more illegal-instruction crashes during pnpm install.
- **pnpm 10 prod-prune step failed inside Docker with `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`.** pnpm 10 added a safety rail that refuses to remove/recreate `node_modules` non-interactively unless it detects it's running in CI. The api/worker Dockerfiles now prefix the prune step with `CI=true`.

### Deferred (for future PRs)

- **Prisma 5 → 6+.** Prisma 6 removes the `$use` middleware hook in favour of Client Extensions (`$extends`). Our `PrismaService` middleware enforces tenant isolation on every query — security-critical code that deserves its own dedicated migration PR.
- **TypeScript 5 → 6.** New defaults (`strict: true`, `types: []`, inferred `rootDir`) require a workspace-wide `tsconfig.json` audit; not a drop-in bump.
- **Zod 3.25 → 4.x.** Blocked on upstream inference fix for `z.enum(array)`.

---

## [1.1.3] - 2026-04-23
### Fixed

- **Client viewers can reveal permitted client-visible passwords again.** `CLIENT_VIEWER` memberships are now included in `password.reveal` authorisation, with existing visibility and restriction checks still enforced in the passwords service.
- **Article excerpts no longer render twice on read pages.** The separate excerpt block was removed from admin and portal article views to avoid duplicate intro text.
- **Article edit pages now expose file attachments.** The attachments panel is now available in the article form sidebar/sheet so operators can manage uploads during editing.
- **Article browser layout now shrinks correctly in split panes.** Added the missing `min-width: 0` constraint to prevent overflow in constrained admin layouts.
- **Password detail pages now show the linked asset name.** The linked asset is resolved and displayed as the outbound link label instead of generic copy.
- **Password reveal and inline warning surfaces use valid theme tokens.** Replaced stale CSS variables with supported tokens so reveal states and warning chips render consistently across themes.

---

## [1.1.1] — 2026-04-23

### Added

- **Asset layout rename & archive.** Global asset layouts can now be renamed in place and archived (soft-deleted) from the layout list. A dedicated archive dialog warns before removing a layout still in use by existing assets. Archived layouts stop appearing in the asset creation picker but remain viewable on historical assets.
- **"Other" free-text option on dropdown fields.** Asset layout dropdowns can opt in to an "Other…" escape hatch that lets users enter a one-off value without polluting the shared option list.
- **Reorderable dropdown & multiselect options.** Drag-and-drop reordering of option lists in the asset layout builder.
- **IP address field type.** New first-class field kind for asset layouts (IPv4/IPv6, optional CIDR). Lays the groundwork for the upcoming IPAM feature.

### Fixed

- **Text file uploads rejected as `audio/mpeg`.** UTF-16 LE's `FF FE` byte-order mark collides with the MPEG frame-sync pattern, causing BOM-prefixed `.txt` files (BitLocker recovery keys, Notepad exports, Excel CSVs) to be rejected on upload. Uploads now peek for UTF-8/16/32 BOMs before running `file-type` and short-circuit to `text/plain`.
- **429 rate limits masquerading as 404s in SSR.** The global throttler previously keyed every authenticated request on the Express socket peer — the web container's internal bridge address, shared by all operators. Rate limiting is now keyed on `req.user.id`, and 429 responses surface a dedicated error panel with a cooldown timer and auto-retry button.
- **Safari constantly prompting to save passwords.** The password create/edit dialog's inputs looked like a login form to Safari's password manager. Fixed via input naming, autocomplete hints, and corrected form semantics.

---

## [1.1.0] — 2026-04-22

### Added

- **Password vault.** Per-tenant password manager with envelope-encrypted secret, notes, and TOTP fields. Every ciphertext is stamped with a key ID (`PASSWORD_ENCRYPTION_KEY_KID`) so keys can be rotated without downtime. Version history, archive/restore, credential attachments, and a full reveal-audit trail are first-class.
- **Password generator.** Local, offline generator with words + symbols, passphrase, and custom-length modes. A 200-word EFF-style wordlist ships with the web app.
- **zxcvbn strength meter** on password entry, with realtime score, warning, and suggestions.
- **HaveIBeenPwned breach check.** Worker-side k-anonymity lookup (SHA-1 prefix only) on every password create/update. Toggled by `HIBP_ENABLED` (default `true`).
- **Expirations tracker.** Global `/admin/expirations` and per-company views rolling up upcoming and past-due expiry dates across assets and passwords.
- **Audit log pagination.** Server-side cursor pagination with configurable page size and URL-sticky filters.
- **MFA QR code** rendered inline during TOTP enrollment.
- **`reencrypt-passwords` CLI.** Bulk re-encryption after a key rotation or blob-format migration.

### Changed

- `prisma migrate deploy` now runs inside the `api` container on startup instead of as a separate one-shot `migrate` service. Removes the exit-0 container that some Docker UIs flagged as an error.
- Persistent data now lives in bind-mounted host folders under `$DATA_DIR` (defaults to `./data`) instead of named Docker volumes.
- `compose.yml` no longer hard-codes a Compose project name.
- `scripts/keygen.sh` / `scripts/keygen.ps1` now emit `PASSWORD_ENCRYPTION_KEY` alongside other secrets.

### Fixed

- Sharp (libvips) native module on `linux/amd64` musl.
- Docker `web` image now builds `@weavestream/shared` before the Next.js build step.

### Upgrading from 1.0.0

1. Re-download `compose.yml` and `.env.example` from the `v1.1.0` tag.
2. Add `PASSWORD_ENCRYPTION_KEY` and `PASSWORD_ENCRYPTION_KEY_KID` to `.env`.
3. Optionally set `HIBP_ENABLED=false` if your deployment cannot reach `api.pwnedpasswords.com`.
4. Migrate existing data from named volumes to bind-mount folders before the first `up` (see the [upgrade guide](/deployment/upgrades/)).

---

## [1.0.0] — 2026-04-21

Initial public release.

### Highlights

- Postgres-backed, Docker-first IT documentation platform.
- Tenant documentation with Tiptap-based rich-text articles, folders, photo galleries, and per-organisation asset layouts.
- Invite-only user management with forced TOTP MFA and append-only audit logging.
- Two-layer RBAC: global roles combined with per-tenant memberships.
- Read-only client portal per tenant, with server-side field scoping.
- MinIO-compatible object storage with one bucket per tenant.
- Domain & SSL expiry monitoring.
- Full-text search across articles, assets, and uploads.
- Configurable workspace branding and tenant terminology from the admin UI.
- Mobile-responsive admin shell and client portal.
- Multi-arch container images (`linux/amd64`, `linux/arm64`) at `ghcr.io/weavestream/weavestream-*`.

### Known limitations

- No built-in TLS termination; front with a reverse proxy.
- Single-tenant Postgres (shared schema with `companyId` scoping).
- English UI only.

---

[Unreleased]: https://github.com/Weavestream/Weavestream/compare/v1.13.2...HEAD
[1.13.2]: https://github.com/Weavestream/Weavestream/releases/tag/v1.13.2
[1.11.0]: https://github.com/Weavestream/Weavestream/releases/tag/v1.11.0
[1.10.5]: https://github.com/Weavestream/Weavestream/releases/tag/v1.10.5
[1.10.4]: https://github.com/Weavestream/Weavestream/releases/tag/v1.10.4
[1.10.3]: https://github.com/Weavestream/Weavestream/releases/tag/v1.10.3
[1.10.2]: https://github.com/Weavestream/Weavestream/releases/tag/v1.10.2
[1.10.1]: https://github.com/Weavestream/Weavestream/releases/tag/v1.10.1
[1.10.0]: https://github.com/Weavestream/Weavestream/releases/tag/v1.10.0
[1.9.10]: https://github.com/Weavestream/Weavestream/releases/tag/v1.9.10
[1.9.9]: https://github.com/Weavestream/Weavestream/releases/tag/v1.9.9
[1.9.8]: https://github.com/Weavestream/Weavestream/releases/tag/v1.9.8
[1.9.7]: https://github.com/Weavestream/Weavestream/releases/tag/v1.9.7
[1.9.6]: https://github.com/Weavestream/Weavestream/releases/tag/v1.9.6
[1.9.5]: https://github.com/Weavestream/Weavestream/releases/tag/v1.9.5
[1.9.4]: https://github.com/Weavestream/Weavestream/releases/tag/v1.9.4
[1.9.3]: https://github.com/Weavestream/Weavestream/releases/tag/v1.9.3
[1.9.2]: https://github.com/Weavestream/Weavestream/releases/tag/v1.9.2
[1.9.1]: https://github.com/Weavestream/Weavestream/releases/tag/v1.9.1
[1.9.0]: https://github.com/Weavestream/Weavestream/releases/tag/v1.9.0
[1.8.15]: https://github.com/Weavestream/Weavestream/releases/tag/v1.8.15
[1.8.14]: https://github.com/Weavestream/Weavestream/releases/tag/v1.8.14
[1.8.13]: https://github.com/Weavestream/Weavestream/releases/tag/v1.8.13
[1.8.12]: https://github.com/Weavestream/Weavestream/releases/tag/v1.8.12
[1.8.11]: https://github.com/Weavestream/Weavestream/releases/tag/v1.8.11
[1.8.10]: https://github.com/Weavestream/Weavestream/releases/tag/v1.8.10
[1.8.9]: https://github.com/Weavestream/Weavestream/releases/tag/v1.8.9
[1.8.8]: https://github.com/Weavestream/Weavestream/releases/tag/v1.8.8
[1.8.7]: https://github.com/Weavestream/Weavestream/releases/tag/v1.8.7
[1.8.6]: https://github.com/Weavestream/Weavestream/releases/tag/v1.8.6
[1.8.5]: https://github.com/Weavestream/Weavestream/releases/tag/v1.8.5
[1.8.4]: https://github.com/Weavestream/Weavestream/releases/tag/v1.8.4
[1.8.3]: https://github.com/Weavestream/Weavestream/releases/tag/v1.8.3
[1.8.1]: https://github.com/Weavestream/Weavestream/releases/tag/v1.8.1
[1.8.0]: https://github.com/Weavestream/Weavestream/releases/tag/v1.8.0
[1.7.1]: https://github.com/Weavestream/Weavestream/releases/tag/v1.7.1
[1.7.0]: https://github.com/Weavestream/Weavestream/releases/tag/v1.7.0
[1.6.4]: https://github.com/Weavestream/Weavestream/releases/tag/v1.6.4
[1.6.3]: https://github.com/Weavestream/Weavestream/releases/tag/v1.6.3
[1.6.2]: https://github.com/Weavestream/Weavestream/releases/tag/v1.6.2
[1.6.0]: https://github.com/Weavestream/Weavestream/releases/tag/v1.6.0
[1.5.6]: https://github.com/Weavestream/Weavestream/releases/tag/v1.5.6
[1.5.5]: https://github.com/Weavestream/Weavestream/releases/tag/v1.5.5
[1.5.4]: https://github.com/Weavestream/Weavestream/releases/tag/v1.5.4
[1.5.3]: https://github.com/Weavestream/Weavestream/releases/tag/v1.5.3
[1.5.2]: https://github.com/Weavestream/Weavestream/releases/tag/v1.5.2
[1.5.1]: https://github.com/Weavestream/Weavestream/releases/tag/v1.5.1
[1.5.0]: https://github.com/Weavestream/Weavestream/releases/tag/v1.5.0
[1.4.1]: https://github.com/Weavestream/Weavestream/releases/tag/v1.4.1
[1.4.0]: https://github.com/Weavestream/Weavestream/releases/tag/v1.4.0
[1.3.0]: https://github.com/Weavestream/Weavestream/releases/tag/v1.3.0
[1.2.1]: https://github.com/Weavestream/Weavestream/releases/tag/v1.2.1
[1.2.0]: https://github.com/Weavestream/Weavestream/releases/tag/v1.2.0
[1.1.5]: https://github.com/Weavestream/Weavestream/releases/tag/v1.1.5
[1.1.4]: https://github.com/Weavestream/Weavestream/releases/tag/v1.1.4
[1.1.3]: https://github.com/Weavestream/Weavestream/releases/tag/v1.1.3
[1.1.1]: https://github.com/Weavestream/Weavestream/releases/tag/v1.1.1
[1.1.0]: https://github.com/Weavestream/Weavestream/releases/tag/v1.1.0
[1.0.0]: https://github.com/Weavestream/Weavestream/releases/tag/v1.0.0
