# Weavestream Autofill — Chrome extension

Fills logins from a self-hosted Weavestream Password Vault. The extension talks
only to your own Weavestream server, with an API key. How to install and use
it: [docs/features/browser-extension.md](../../docs/features/browser-extension.md).

Manifest V3, plain JavaScript, no build step, and no runtime dependencies: this
folder is the extension. `package.json` exists only for `pnpm test` and
`pnpm lint`.

## Files

| Piece | Role |
|---|---|
| `background.js` | Service worker. Holds the key, calls the API, matches entries to a page, and chooses the one document that a fill goes to |
| `content.js` | Runs in every http(s) frame. Finds login fields, draws the button and the picker, writes the values |
| `lib/match.js` | URL rules: does a saved address belong to a page |
| `lib/api.js` | API client |
| `lib/key-store.js` | Encrypts the API key for storage |
| `popup/` | Logins for the open page, vault search, fill, copy, reveal, TOTP, and the questions before a fill |
| `options/` | Connection, company scope, switches, theme |
| `ui/parts.js` | Icons, the Weavestream mark, and company initials. Shared with `content.js`, so it is a classic script |
| `ui/ui.css`, `ui/theme.js` | Look of the popup and the settings page |
| `ui/color-tokens.css` | Exact copy of `packages/shared/styles/color-tokens.css`. After a change there: `cp packages/shared/styles/color-tokens.css apps/browser-extension/ui/` |
| `fonts/` | Inter Tight and JetBrains Mono, Latin subset, under the SIL Open Font License |

## Security rules

Keep these when you change the extension. The tests cover them.

- **A content script is not trusted.** It shares a process with the website. It
  gets no key, no vault list, and no password before a fill. Extension storage
  is closed to it (`setAccessLevel`, which needs Chrome 140 for local storage).
- **Chrome says who is asking, not the message.** The page address, frame, and
  document come from `sender`. A sandboxed frame (origin `null`) gets nothing.
- **A password goes to one document.** Send `fill` with a `documentId`. A message
  without a target reaches every frame in the tab, advertisements included.
- **A subdomain is another site.** One owner does not always control them all, and
  the suffix list in `lib/match.js` is not complete. Always show the choice.
- **One click fills only a clear match.** Several entries, a subdomain match, a
  private address, a plain `http` page, or an incomplete list all need a choice.
- **Check and reveal use the same version of an entry.** `expectedUpdatedAt`
  makes the server refuse when the entry changed after its address was checked.
- **Fill the login that the user chose, or nothing.** The page can replace its
  form while the password loads.
- **Another site needs consent for that exact document.** If the page navigates
  after the question, the answer no longer counts.
- **The page can hide or cover our controls.** A click counts only when Chrome
  reports the control as painted with nothing on top (`trackVisibility`).
- **Never fill a `new-password` field**, and pair a text field with a password only
  when it is the username field of that password.
- **An incomplete list is not "no entry".** Say so when the server had more.
- **Copy and show are 2 actions.** Copy never puts the password on the screen, and
  no message contains a secret.
- **The API key is stored only in encrypted form**, with its server address as
  authenticated data. The encryption key is not extractable. A key that does not
  open is an error that the user sees, not "no key".
- **The stored key does not go back into the settings page.** A new server address
  always needs a newly typed key.
- **No opacity, filter, transform or animation on our controls in a page.** Chrome
  then reports them as not visible, and the click check refuses them.
- **No file of the extension is open to web pages** (`web_accessible_resources`). A
  page could use it to detect the extension. So the controls in a page use system
  fonts.
- **The picker does not select a row when it opens.** Enter must not fill a login
  that the user did not choose.
- **The reason question in a page is Chrome's own dialog.** The page can read what
  is typed into a form that we draw there.

## Known limits

- The click check runs in the page's process. An attacker who takes over that
  process with a Chrome exploit can ask for the entries of that same site
  without a click. The worker still refuses every other site.
- Chrome reports a covered control with a short delay. Code on the matching site
  can hide the button just before a click. The toolbar and the right-click menu
  belong to the browser and do not have this limit.
- `www.example.com` and `example.com` count as one site.
- The server compares saved addresses as text. An address saved with full-width or
  percent-encoded characters in the host is not found.
- Login forms inside a site's own shadow DOM or a modal `<dialog>` may not show
  the button.
- The encrypted API key and its encryption key are both in the Chrome profile.
  Anyone who can copy the complete profile, or run Chrome with it, can use the
  key until it is revoked or expires. Only a password at each browser start
  would prevent this.
- A copied password stays in the clipboard until something replaces it.
