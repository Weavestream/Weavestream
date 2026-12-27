# Privacy Policy

**Last updated:** December 2026

Weavestream is open-source, self-hosted software. We do not operate a hosted service, and we never have access to your data.

## The Software

When you run Weavestream, it operates entirely within your own infrastructure. Weavestream does not:

- Transmit any data to Weavestream developers or third parties
- Include telemetry, analytics, or usage tracking of any kind
- Phone home for license validation, update checks, or any other purpose

Your data stays on your servers. Full stop.

## The Browser Extension (Weavestream Autofill)

Weavestream Autofill is an extension for Chrome that fills logins from your own Weavestream server. It works for you and your server only. We, the developers, receive no data from it. The one exception is our public demo, if you choose to connect to it (see below).

**What the extension handles, and why**

| Data | Why | Where it goes |
|---|---|---|
| Server address and API key | To connect to your server | Stored in your browser. The API key is encrypted. It is sent only to your server |
| Address of the open website | To find the logins that belong to it. This happens only when you open the extension or use it in a login field | The host name is sent to your server, and to nobody else |
| Your search text, and the reason that you give when a login needs one | To find a login, and for the audit log of your server | Sent to your server |
| Names, usernames, passwords and one-time codes from your vault | To show, copy or fill a login when you ask for it | Received from your server. A password goes only into the login form or the clipboard, or onto the screen when you select **Show password** |
| Your settings, such as the company and the theme | To remember your choices | Stored in your browser |

**What the extension does not do**

- It does not save passwords, one-time codes or lists of logins in the browser. They stay in memory for a short time.
- It does not record which websites you visit. It looks for login fields on each page, but the result stays on your computer.
- It has no analytics, no advertisements, and no tracking.
- It does not sell data, and it does not share data with anyone other than the server that you enter.

**How to delete the data:** select **Remove connection** in the extension settings, or remove the extension. Then revoke the API key in Weavestream. The audit log of your server keeps its own entries.

The extension's use of information adheres to the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/policies), including the Limited Use requirements.

If you install the extension from the Chrome Web Store, Google handles that download under its own privacy policy and shows us total numbers, such as the number of users.

## The Extension Demo (extension-demo.weavestream.io)

This public demo has only invented companies and logins. When you connect the extension to it, the demo takes the place of your own server. It then receives what a server receives: your search text, the reasons that you enter, and the host name of each website on which you use the extension.

The demo uses this only to answer the request. It stores nothing and keeps no logs of requests. Cloudflare hosts the demo and processes your IP address and these requests to deliver it. Do not enter real passwords or customer names there, and select **Remove connection** in the extension settings when you finish.

## Our Websites

These services count visits to our websites. They do not run in the Weavestream software or in the browser extension.

| Website | Service | What it is for |
|---|---|---|
| weavestream.io | [Ahrefs Web Analytics](https://ahrefs.com/web-analytics) and [Cloudflare Web Analytics](https://www.cloudflare.com/web-analytics/) | To count visits, and to see which pages people read |
| docs.weavestream.io | [Google Analytics](https://policies.google.com/technologies/partner-sites) and Cloudflare Web Analytics | The same |

Google Analytics uses cookies. Ahrefs and Cloudflare say that they use none. The services receive technical data about your visit, such as your IP address, the page, the website that you came from, and your type of browser and device. Each one handles the data under its own privacy policy. The documentation also loads some images from other websites, which receive your IP address too.

We do not ask for your name or email address on these websites, we show no advertisements, and we do not sell data. You can block these services with a content blocker, and the websites still work.

## GitHub

The Weavestream project is hosted on GitHub at [https://github.com/Weavestream/Weavestream](https://github.com/Weavestream/Weavestream). If you open an issue, submit a pull request, or otherwise interact with our GitHub repositories, that activity is governed by [GitHub's Privacy Policy](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement).

## Contact

If you have any privacy-related questions, please open an issue on [GitHub](https://github.com/Weavestream/Weavestream/issues).
