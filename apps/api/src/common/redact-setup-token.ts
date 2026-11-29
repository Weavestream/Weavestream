/**
 * Keeps an account setup (invite) token out of anything that records a
 * request path: access log, error log, the problem body, the rate-limit and
 * IP-block audit rows, and the alert text built from them.
 *
 * The token is a credential until it is used, and it travels in a path: the
 * API route `GET /auth/invite/:token` and the web page `/setup/:token`.
 * Neither has sub-routes, so everything after the prefix is the token. The
 * web page path reaches the API too, because the web tier reports the path of
 * a request an IP rule blocked. `/setup` is only matched at the start of the
 * path, so `/mfa/setup` and `/auth/mfa/setup` are left alone.
 */
export const SETUP_TOKEN_PLACEHOLDER = '[redacted]';

// Case-insensitive (Express routes case-insensitively by default) and
// tolerant of repeated slashes. The first starts at one `/`, not `/+`: a run
// of slashes before `auth` matches either way, and an unanchored run would
// be rescanned from each of its slashes.
const TOKEN_PREFIXES: readonly RegExp[] = [/\/auth\/+invite(?=\/|$)/i, /^\/+setup(?=\/|$)/i];

function decodeOnce(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    // Not valid percent-encoding: match against the raw text instead.
    return value;
  }
}

/**
 * Returns the request target with any setup token removed, query string
 * included. Targets outside the token-bearing routes are returned unchanged.
 */
export function redactSetupTokenPath<T extends string | undefined>(target: T): T {
  if (typeof target !== 'string') return target;
  const pathPart = target.split(/[?#]/, 1)[0] ?? '';
  for (const prefix of TOKEN_PREFIXES) {
    // Match on the decoded form too, so `%2F` or `%73etup` cannot hide the prefix.
    const candidate = prefix.test(pathPart) ? pathPart : decodeOnce(pathPart);
    const match = prefix.exec(candidate);
    if (!match) continue;
    const end = match.index + match[0].length;
    const head = candidate.slice(0, end);
    if (candidate.slice(end).replace(/\/+/g, '') === '') return head as T;
    return `${head}/${SETUP_TOKEN_PLACEHOLDER}` as T;
  }
  return target;
}

// Punctuation that closes a path inside prose rather than being part of it.
const TRAILING_PUNCTUATION = `)]}"'.,;:`;

/** Index of the first `/` or `%2f` at or after `from`, or -1. */
function slashIndex(word: string, from: number): number {
  const hits = ['/', '%2f', '%2F'].map((s) => word.indexOf(s, from)).filter((i) => i !== -1);
  return hits.length === 0 ? -1 : Math.min(...hits);
}

/** Where the path starts in a word, past a URL origin or leading punctuation. */
function pathStart(word: string): number {
  const first = slashIndex(word, 0);
  if (first === -1) return -1;
  // Any other escape before the first slash makes the whole word the path.
  const escape = word.indexOf('%');
  if (escape !== -1 && escape < first) return 0;
  const isOrigin = first > 0 && word.startsWith('://', first - 1) && word[first + 2] !== '/';
  if (!isOrigin) return first;
  const afterHost = slashIndex(word, first + 3);
  // A host on its own has no path to redact.
  return afterHost === -1 ? word.length : afterHost;
}

function redactWord(word: string): string {
  const start = pathStart(word);
  if (start === -1) return word;
  let end = word.length;
  while (end > start && TRAILING_PUNCTUATION.includes(word.charAt(end - 1))) end -= 1;
  return word.slice(0, start) + redactSetupTokenPath(word.slice(start, end)) + word.slice(end);
}

/**
 * The same redaction for every path inside free text, for example the
 * framework's own "Cannot POST <path>". `redactSetupTokenPath` works on one
 * path, so it is applied to each whitespace-delimited word that has one.
 *
 * The text can be as long as a request path allows and its content is the
 * caller's, so the work grows linearly with its length: words are found and
 * trimmed by index, and the path patterns only rescan a run of slashes once.
 */
export function redactSetupTokenText<T extends string | undefined>(text: T): T {
  if (typeof text !== 'string') return text;
  return text.split(/(\s)/).map(redactWord).join('') as T;
}
