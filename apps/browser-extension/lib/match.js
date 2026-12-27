/**
 * Decides whether a saved vault URL belongs to a page. Pure functions: no
 * network and no `chrome.*`, so `match.test.js` can cover every rule.
 */

/** Common two-label public suffixes. A record saved for one never matches its subdomains. */
const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'gov.uk', 'ac.uk', 'me.uk', 'net.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.nz', 'net.nz', 'org.nz',
  'co.jp', 'or.jp', 'ne.jp', 'ac.jp', 'go.jp',
  'com.br', 'net.br', 'org.br',
  'co.in', 'net.in', 'org.in',
  'co.za', 'org.za',
  'com.mx', 'com.cn', 'com.tw', 'com.sg', 'com.hk', 'com.tr',
  'github.io', 'gitlab.io', 'pages.dev', 'workers.dev', 'web.app', 'firebaseapp.com',
  'azurewebsites.net', 'cloudapp.net', 'herokuapp.com', 'netlify.app', 'vercel.app',
  'onrender.com', 'ngrok.io', 'sharepoint.com', 'myshopify.com', 'blogspot.com',
]);

const PRIVATE_NAME_SUFFIXES = [
  '.local', '.localhost', '.localdomain', '.lan', '.internal', '.intranet', '.home', '.corp', '.arpa',
];

/** Parse to a URL, or null. A saved value without a scheme counts as https. */
export function parseHttpUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.hostname ? u : null;
  } catch {
    return null;
  }
}

/** The host name without the final dot: `nas.local.` and `nas.local` are one name. */
const hostOf = (url) => url.hostname.replace(/\.$/, '');

/** `www.example.com` and `example.com` are one site; `www.com` stays as it is. */
function withoutWww(host) {
  const rest = host.startsWith('www.') ? host.slice(4) : host;
  return rest.includes('.') ? rest : host;
}

function isIpLiteral(host) {
  return host.startsWith('[') || /^\d+\.\d+\.\d+\.\d+$/.test(host);
}

/**
 * True for an address that different networks reuse, such as `192.168.1.1` or
 * `nas.local`. The same URL can then be a different customer's device, so a
 * match on it is never filled without an explicit choice.
 */
export function isPrivateHost(url) {
  const host = hostOf(url);
  if (host.startsWith('[')) {
    return /^\[(::1?\]|f[cd]|fe[89ab]|::ffff:)/i.test(host);
  }
  if (isIpLiteral(host)) {
    const [a, b] = host.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  return !host.includes('.') || PRIVATE_NAME_SUFFIXES.some((s) => host.endsWith(s));
}

/** Same scheme and port, or an upgrade from http to https. Never a downgrade. */
function sameService(rec, page) {
  const port = (u) => u.port || (u.protocol === 'https:' ? '443' : '80');
  if (rec.protocol === page.protocol) return port(rec) === port(page);
  if (rec.protocol === 'https:') return false;
  return port(rec) === port(page) || (!rec.port && !page.port);
}

/**
 * @returns {'exact' | 'subdomain' | null} how the saved URL matches the page.
 *   `subdomain` means that the page is below the saved host, never above it.
 */
export function matchUrl(recordUrl, pageUrl, { subdomains = false } = {}) {
  const rec = parseHttpUrl(recordUrl);
  const page = parseHttpUrl(pageUrl);
  if (!rec || !page || !sameService(rec, page)) return null;
  if (withoutWww(hostOf(rec)) === withoutWww(hostOf(page))) return 'exact';
  const base = hostOf(rec);
  if (!subdomains || isIpLiteral(base)) return null;
  if (!base.includes('.') || MULTI_PART_PUBLIC_SUFFIXES.has(base)) return null;
  return hostOf(page).endsWith(`.${base}`) ? 'subdomain' : null;
}

/**
 * Search text for the server's "URL contains" filter. It must be part of every
 * saved URL that `matchUrl` could accept, and it keeps the rest of the vault
 * out of the browser. A saved URL can spell an IPv6 or a non-ASCII host in
 * more than one way, so the text for those is only what every spelling shares.
 */
export function searchTextForPage(pageUrl, { subdomains = false } = {}) {
  const page = parseHttpUrl(pageUrl);
  if (!page) return '';
  const host = withoutWww(hostOf(page));
  if (host.startsWith('[')) return '[';
  if (host.includes('xn--')) {
    const last = host.split('.').at(-1);
    return last.startsWith('xn--') ? '.' : `.${last}`;
  }
  if (isIpLiteral(host) || !subdomains) return host;
  return host.split('.').slice(-2).join('.');
}
