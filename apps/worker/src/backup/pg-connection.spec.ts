import { buildPgChildConnection, redactSecrets } from './pg-connection.js';

// Obviously fictional credentials: the specs assert they never reach argv.
const PW = 'S3cr3t/p@ss:w0rd%#?&';
const PW_ENC = encodeURIComponent(PW);

describe('buildPgChildConnection', () => {
  it('moves the password out of the URL and into PGPASSWORD (decoded)', () => {
    const c = buildPgChildConnection(
      `postgresql://weave:${PW_ENC}@db.internal:5432/weavestream`,
    );
    expect(c.dbname).toBe('postgresql://weave@db.internal:5432/weavestream');
    expect(c.env.PGPASSWORD).toBe(PW);
    expect(c.dbname).not.toContain(PW_ENC);
    expect(c.dbname).not.toContain(PW);
  });

  it('keeps a percent-encoded username byte-for-byte', () => {
    const c = buildPgChildConnection(
      'postgresql://we%40ve%3Auser:pw@db:5432/app',
    );
    expect(c.dbname).toBe('postgresql://we%40ve%3Auser@db:5432/app');
    expect(c.env.PGPASSWORD).toBe('pw');
  });

  it('accepts the postgres:// scheme', () => {
    const c = buildPgChildConnection('postgres://u:pw@h/db');
    expect(c.dbname).toBe('postgres://u@h/db');
  });

  it('preserves bracketed IPv6 hosts and ports', () => {
    const c = buildPgChildConnection('postgresql://u:pw@[2001:db8::1]:6543/db');
    expect(c.dbname).toBe('postgresql://u@[2001:db8::1]:6543/db');
    expect(c.env.PGPASSWORD).toBe('pw');
  });

  it('keeps sslmode and drops Prisma-only parameters that libpq rejects', () => {
    const c = buildPgChildConnection(
      'postgresql://u:pw@h:5432/db?schema=public&sslmode=require&connection_limit=5&pgbouncer=true&connect_timeout=10',
    );
    expect(c.dbname).toBe(
      'postgresql://u@h:5432/db?sslmode=require&connect_timeout=10',
    );
  });

  it('drops the whole query string when only Prisma parameters were present', () => {
    const c = buildPgChildConnection('postgresql://u:pw@h/db?schema=public');
    expect(c.dbname).toBe('postgresql://u@h/db');
  });

  it('handles unix-socket URLs (empty host, host= parameter)', () => {
    const c = buildPgChildConnection(
      `postgresql://u:${PW_ENC}@/db?host=/var/run/postgresql&schema=public`,
    );
    expect(c.dbname).toBe('postgresql://u@/db?host=/var/run/postgresql');
    expect(c.env.PGPASSWORD).toBe(PW);
  });

  it('handles percent-encoded unix-socket hosts', () => {
    const c = buildPgChildConnection(
      'postgresql://u:pw@%2Fvar%2Frun%2Fpostgresql/db',
    );
    expect(c.dbname).toBe('postgresql://u@%2Fvar%2Frun%2Fpostgresql/db');
  });

  it('moves a password= query parameter into PGPASSWORD', () => {
    const c = buildPgChildConnection(
      `postgresql://u@h/db?sslmode=require&password=${PW_ENC}`,
    );
    expect(c.dbname).toBe('postgresql://u@h/db?sslmode=require');
    expect(c.env.PGPASSWORD).toBe(PW);
  });

  it('lets a password= parameter replace the userinfo password, as libpq does', () => {
    const c = buildPgChildConnection('postgresql://u:a@h/db?password=b');
    expect(c.dbname).toBe('postgresql://u@h/db');
    expect(c.env.PGPASSWORD).toBe('b');
  });

  it('refuses a raw # anywhere after the authority, without quoting the URL', () => {
    for (const url of ['postgresql://u@h/db?password=top#secretvalue', 'postgresql://u:pw@h/db#x']) {
      let message = '';
      try {
        buildPgChildConnection(url);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toMatch(/percent-encode/);
      expect(message).not.toContain('secretvalue');
      expect(message).not.toContain('pw');
    }
  });

  it('takes the last of several password= parameters, as libpq does', () => {
    const c = buildPgChildConnection('postgresql://u@h/db?password=b&sslmode=require&password=c');
    expect(c.dbname).toBe('postgresql://u@h/db?sslmode=require');
    expect(c.env.PGPASSWORD).toBe('c');
  });

  it('leaves the environment alone when the URL carries no password', () => {
    const c = buildPgChildConnection('postgresql://u@h/db');
    expect(c.dbname).toBe('postgresql://u@h/db');
    expect(c.env).toEqual({});
    expect(c.secrets).toEqual([]);
  });

  it('treats an empty password as no password', () => {
    const c = buildPgChildConnection('postgresql://u:@h/db');
    expect(c.dbname).toBe('postgresql://u@h/db');
    expect(c.env).toEqual({});
  });

  it('collects every form of the password for redaction', () => {
    const c = buildPgChildConnection(`postgresql://u:${PW_ENC}@h/db`);
    expect(c.secrets).toEqual(expect.arrayContaining([PW, PW_ENC]));
  });

  it('rejects a malformed URL without echoing it', () => {
    const bad = 'postgresql://u:topsecretvalue%zz@h/db';
    let message = '';
    try {
      buildPgChildConnection(bad);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toBe('');
    expect(message).not.toContain('topsecretvalue');
  });

  it('passes a bad port through with the password already stripped (libpq reports it)', () => {
    const c = buildPgChildConnection('postgresql://u:topsecretvalue@h:notaport/db');
    expect(c.dbname).toBe('postgresql://u@h:notaport/db');
    expect(c.dbname).not.toContain('topsecretvalue');
  });

  // A raw `#`, `?` or `/` ends the authority early, so the password, or part
  // of it, would be read as a fragment, query or path and stay on argv.
  it.each([
    ['#', 'postgresql://u:top#secretvalue@h/db'],
    ['?', 'postgresql://u:top?secretvalue@h/db'],
    ['/', 'postgresql://u:top/secretvalue@h/db'],
    ['? and a parameter', 'postgresql://u:top?secretvalue@h/db?sslmode=require'],
    ['/ at the start', 'postgresql://u:/secretvalue@h/db'],
    ['# with a bad escape', 'postgresql://u:top#secretvalue%zz@h/db'],
  ])('rejects a password with a raw %s without echoing it', (_label, bad) => {
    let message = '';
    try {
      buildPgChildConnection(bad);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/not a valid PostgreSQL connection URL.*%40/);
    expect(message).not.toContain('top');
    expect(message).not.toContain('secretvalue');
  });

  it('accepts an "@" after the authority when the authority has its own', () => {
    const c = buildPgChildConnection('postgresql://u:pw@h/d@b?application_name=a@b');
    expect(c.dbname).toBe('postgresql://u@h/d@b?application_name=a@b');
    expect(c.env.PGPASSWORD).toBe('pw');
  });

  it('rejects a non-URL value without echoing it', () => {
    expect(() => buildPgChildConnection('host=h password=topsecretvalue')).toThrow(
      /not a valid PostgreSQL connection URL/,
    );
    try {
      buildPgChildConnection('host=h password=topsecretvalue');
    } catch (e) {
      expect((e as Error).message).not.toContain('topsecretvalue');
    }
  });

  it('rejects a password with a NUL byte without echoing it', () => {
    try {
      buildPgChildConnection('postgresql://u:ab%00cd@h/db');
      throw new Error('expected throw');
    } catch (e) {
      expect((e as Error).message).not.toContain('ab');
      expect((e as Error).message).toMatch(/not a valid PostgreSQL connection URL/);
    }
  });
});

describe('redactSecrets', () => {
  it('replaces every occurrence of each secret', () => {
    expect(redactSecrets('a hunter2 b hunter2 c', ['hunter2'])).toBe(
      'a [redacted] b [redacted] c',
    );
  });

  it('ignores empty secrets', () => {
    expect(redactSecrets('abc', [''])).toBe('abc');
  });

  it('redacts the longer secret first so a prefix cannot leave a tail', () => {
    expect(redactSecrets('x pw%21 y', ['pw', 'pw%21'])).toBe('x [redacted] y');
  });
});
