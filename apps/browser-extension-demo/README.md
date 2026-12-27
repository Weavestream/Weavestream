# Weavestream Autofill demo

A public demo server for the [browser extension](../browser-extension/README.md),
for people and store reviewers who have no Weavestream server. It is 1
Cloudflare Worker and a page. It has no database, stores nothing, and keeps no
logs. All companies, logins and the API key are fake and public.

| Piece | Role |
|---|---|
| `public/data.js` | The fake data and the public API key |
| `worker.js` | Answers the 4 API calls of the extension |
| `public/` | The start page, and the page for links to the full web app |
| `wrangler.jsonc` | The Cloudflare settings |

## Rules

- Never put a real key, login, company or address in `public/data.js`.
- When the extension gets a new server call, add it here and publish the demo
  **before** the new extension goes to the store. `pnpm test` runs the API client
  of the extension against the Worker, and it fails when a call is missing.
- A normal Weavestream release does not need a new version of the demo.

## Try it on your computer

```bash
pnpm --filter @weavestream/browser-extension-demo preview
```

Open the `localhost` address that it shows. The page is plain `http`, so the
extension asks before it fills. On the public address, it fills at once when 1
login matches.

## Publish

You need access to the Cloudflare account that has `weavestream.io`. The first
command opens Cloudflare in the browser to sign in.

```bash
pnpm dlx wrangler@4.177.0 login
pnpm --filter @weavestream/browser-extension-demo publish:demo
```

The first publication also creates the address `extension-demo.weavestream.io`.
