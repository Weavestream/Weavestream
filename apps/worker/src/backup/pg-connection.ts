/**
 * Builds the connection a PostgreSQL client tool (`pg_dump`, and any
 * `pg_restore` / `psql` added later) is spawned with, so the database
 * password never appears on its command line.
 *
 * A process's argv is readable by every local user through
 * `/proc/<pid>/cmdline` and `ps`; its environment is readable only by
 * the same user. So the password travels as `PGPASSWORD` (libpq reads
 * it) and the URL handed to the tool has the password removed.
 *
 * The URL is split by hand rather than through `new URL()`: the WHATWG
 * parser rejects `postgresql://user:pw@/db?host=/var/run/postgresql`
 * (credentials with an empty host, the unix-socket form libpq accepts),
 * and it re-serialises the userinfo, where this must leave everything
 * but the password byte-for-byte as the operator wrote it.
 *
 * Every error here is generic. The value being parsed contains the
 * password, so it is never placed in a message.
 */

export interface PgChildConnection {
  /** Value for `--dbname=`: the original URL minus the password. */
  dbname: string;
  /** Extra environment for the child. Empty when the URL had no password. */
  env: Record<string, string>;
  /** Every form of the password, for scrubbing captured output. */
  secrets: string[];
}

/**
 * The known connection parameters that are Prisma's, not libpq's (not a
 * complete list: add one here if `pg_dump` rejects it). libpq rejects
 * an unknown URI parameter outright ("invalid URI query parameter"),
 * so a `DATABASE_URL` carrying `?schema=public` would fail `pg_dump`.
 */
const PRISMA_ONLY_PARAMS = new Set([
  'schema',
  'connection_limit',
  'pool_timeout',
  'pgbouncer',
  'socket_timeout',
  'statement_cache_size',
]);

const INVALID_URL = 'DATABASE_URL is not a valid PostgreSQL connection URL';

const URL_RE = /^(postgres(?:ql)?:\/\/)([^/?#]*)([^?#]*)(?:\?([^#]*))?(#.*)?$/i;

function decode(value: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    throw new Error(INVALID_URL);
  }
  // A NUL cannot be an environment value; Node's own error for it
  // would quote the value, so refuse before it gets that far.
  if (decoded.includes('\0')) throw new Error(INVALID_URL);
  return decoded;
}

export function buildPgChildConnection(databaseUrl: string): PgChildConnection {
  const match = URL_RE.exec(databaseUrl);
  if (!match) throw new Error(INVALID_URL);
  const [, scheme, authority, pathPart, query, fragment] = match as unknown as [
    string,
    string,
    string,
    string,
    string | undefined,
    string | undefined,
  ];

  // The last '@' ends the userinfo; a literal '@' inside the password
  // is percent-encoded, but be tolerant of one that is not.
  const at = authority.lastIndexOf('@');
  // An '@' only after the authority means a raw '#', '?' or '/' in the
  // password cut the authority short. The rest of the password would stay in
  // the URL, so refuse; the operator must percent-encode it.
  if (at === -1 && databaseUrl.includes('@', scheme.length + authority.length)) {
    throw new Error(`${INVALID_URL}: percent-encode special characters ("@" is %40)`);
  }
  // libpq does not end the query at a '#', so a raw '#' in a password=
  // parameter would leave the rest of the password in the URL. A database URL
  // has no use for a fragment: refuse, as for a raw '#' in the userinfo.
  if (fragment !== undefined) {
    throw new Error(`${INVALID_URL}: percent-encode special characters ("#" is %23)`);
  }
  const userinfo = at === -1 ? '' : authority.slice(0, at);
  const hostPart = at === -1 ? authority : authority.slice(at + 1);
  const colon = userinfo.indexOf(':');
  const user = colon === -1 ? userinfo : userinfo.slice(0, colon);
  let rawPassword = colon === -1 ? '' : userinfo.slice(colon + 1);

  const keptParams: string[] = [];
  if (query) {
    for (const pair of query.split('&')) {
      if (pair === '') continue;
      const eq = pair.indexOf('=');
      const key = decode(eq === -1 ? pair : pair.slice(0, eq)).toLowerCase();
      if (key === 'password') {
        // libpq reads the query after the userinfo, and a later value
        // replaces an earlier one; pick the password pg_dump itself would use.
        rawPassword = eq === -1 ? '' : pair.slice(eq + 1);
        continue;
      }
      if (PRISMA_ONLY_PARAMS.has(key)) continue;
      keptParams.push(pair);
    }
  }

  const password = rawPassword === '' ? '' : decode(rawPassword);

  const stripped =
    scheme +
    (user === '' ? '' : `${user}@`) +
    hostPart +
    pathPart +
    (keptParams.length > 0 ? `?${keptParams.join('&')}` : '');

  if (password === '') return { dbname: stripped, env: {}, secrets: [] };

  const secrets = [...new Set([password, rawPassword, encodeURIComponent(password)])];
  return { dbname: stripped, env: { PGPASSWORD: password }, secrets };
}

/** Replaces every occurrence of each secret, longest first. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret === '') continue;
    out = out.split(secret).join('[redacted]');
  }
  return out;
}
