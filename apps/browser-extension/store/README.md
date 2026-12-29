# Chrome Web Store package

Texts and images for the store page of Weavestream Autofill. Copy each text into
the field with the same name in the
[developer dashboard](https://chrome.google.com/webstore/devconsole). When the
extension changes how it handles data or permissions, change this file and
[PRIVACY.md](../../../PRIVACY.md) too: Google compares them with the code.

## Upload

1. Commit your changes, then build the ZIP file. It contains only files that Git
   knows, and it goes to `apps/browser-extension/dist/`.

   ```bash
   pnpm --filter @weavestream/browser-extension run zip
   ```

2. In the dashboard, select **New item** and upload the ZIP file. For an update,
   open the item, select **Package**, and upload the new file. The store refuses a
   `version` in `manifest.json` that it already has.
3. Fill in the tabs below.
4. Under **Distribution**, select **Private** for the first submission. Select
   **Public** after your own test.
5. Select **Submit for review**.

If the extension needs a new server call, publish the
[demo](../../browser-extension-demo/README.md) first. The reviewers use it.

## Store listing

**Title** and **Summary** come from `manifest.json`.

**Description**

```text
Weavestream Autofill fills logins from your own Weavestream Password Vault into websites.

Weavestream is open-source, self-hosted IT documentation for managed service providers and IT teams. This extension connects your browser to your own Weavestream server, version 1.21.0 or later. It does not work without a Weavestream server.

WHAT IT DOES
• Fill a login from a button in the login field, the right-click menu, or the toolbar.
• See the client of each login, so that you do not use the wrong one.
• Search your vault, or show all logins that you can use.
• Copy a username, a password, or a one-time (TOTP) code.
• Limit the extension to one company.
• Use it in light or dark, with the Weavestream accent colors.

IT ASKS FIRST WHEN A FILL CAN BE WRONG
• Several logins match the site.
• The page uses plain http, or a private address such as 192.168.1.1.
• The login is saved for a different site.
• The login needs a reason. Your answer goes to the audit log of your server.

PRIVACY
• The extension talks only to the server that you enter. The developers receive no data, unless you connect to the public demo below.
• When you open the extension or use it in a login field, it sends the host name of the open website to your server to find the matching logins. It does not record your browsing.
• Your API key is stored encrypted. Passwords are not stored in the browser.
• No analytics, no advertisements, no tracking.

WHY CHROME SHOWS A WARNING
Chrome says that the extension can read and change data on all websites. It needs this to find login fields and to fill them on the sites that you use.

TRY IT WITHOUT A SERVER
Open https://extension-demo.weavestream.io and follow the steps. The demo has only invented companies and logins, and it stores nothing. While you are connected to it, your searches and the host names of the sites on which you use the extension go to the demo. Remove the connection when you finish.

GET STARTED
1. An administrator turns on API keys in Weavestream.
2. Create an API key for the extension in your account. Turn on "Allow this key to reveal stored passwords", and leave "Allow this key to make changes" off.
3. Open the extension settings, and enter your server address and the key.

Documentation: https://docs.weavestream.io/features/browser-extension/
Source code (AGPL-3.0): https://github.com/Weavestream/Weavestream
```

| Field | Value |
|---|---|
| Category | Tools |
| Language | English |
| Store icon | `icon-128.png` |
| Screenshots | [v2](./v2/) — `screenshot-1.png` to `screenshot-5.png`, in this order |
| Small promo tile | [v2/promo-440x280.png](./v2/promo-440x280.png) |
| Marquee promo tile | [v2/promo-1400x560.png](./v2/promo-1400x560.png) |
| Homepage URL | `https://weavestream.io` |
| Support URL | `https://github.com/Weavestream/Weavestream/issues` |
| Official URL | `weavestream.io`, after you verify it in Google Search Console (optional) |
| Mature content | No |

## Privacy practices

**Single purpose**

```text
Fill logins from the user's own Weavestream Password Vault into websites, and let the user search and copy these logins.
```

**activeTab**

```text
When the user opens the toolbar window, the extension reads the address of the current tab. It uses the address to show the logins that are saved for that website and to fill the one that the user selects.
```

**clipboardWrite**

```text
The user can copy a username, a password or a one-time code from the toolbar window. The value comes from the user's server after the click, so the extension needs this permission to write it to the clipboard. The extension never reads the clipboard.
```

**contextMenus**

```text
Adds one item, "Fill with Weavestream", to the right-click menu of text fields. It fills a login into the field that the user clicked.
```

**storage**

```text
Stores the user's settings in the browser: the server address, the API key in encrypted form, the selected company, the theme, and two switches. It does not store passwords from the vault.
```

**Host permission**

```text
A login field can be on any website, so the content script runs on http and https pages. It finds login fields, shows a small button in them, and writes the login that the user selects. It sends no page content anywhere. The host name of the page goes only to the Weavestream server that the user entered, and only after the user opens the extension or uses it in a login field.

The optional host access is for the user's own Weavestream server. Each user has a different server address, so the extension asks for that one address when the user connects.
```

**Remote code:** No, I am not using remote code.

**Data usage:** select these 3 types.

| Type | Why |
|---|---|
| Personally identifiable information | A username in the vault is often an email address |
| Authentication information | Passwords, one-time codes and the API key |
| Web history | The host name of the open website goes to the user's server to find the logins. The extension keeps no history, but it is correct to declare this |

Select all 3 statements under "I certify that the following disclosures are true".

**Privacy policy URL**

```text
https://github.com/Weavestream/Weavestream/blob/main/PRIVACY.md
```

## Test instructions

Leave the username and the password empty. **Additional instructions:**

```text
You need no account. Open https://extension-demo.weavestream.io, our public demo server with invented data. Copy the server URL and the API key from step 1 into the extension settings and select "Test and connect". Allow access to that site. Reload the demo page and select the Weavestream logo in a login field. Step 3 on the page lists more to try.
```
