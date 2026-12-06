import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BackupWorker } from './backup.processor.js';

/**
 * Drives the real `spawnPgDump` against a stand-in `pg_dump` shell
 * script placed first on PATH. No container, no database: the stub
 * records exactly what the child was given (argv and environment) so
 * the spec can prove the password is never on the command line.
 */
const PW = 'S3cr3t/p@ss:w0rd%#';
const PW_ENC = encodeURIComponent(PW);

type SpawnPgDump = (tmp: string) => Promise<{ sizeBytes: number; sha256: string }>;

describe('BackupWorker spawnPgDump credentials', () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pgdump-stub-'));
    for (const k of ['PATH', 'DATABASE_URL', 'PGPASSWORD']) saved[k] = process.env[k];
    process.env.PATH = `${dir}:${process.env.PATH ?? ''}`;
    delete process.env.PGPASSWORD;
  });

  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function stub(body: string): Promise<void> {
    const file = path.join(dir, 'pg_dump');
    await fs.writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }

  function worker(): SpawnPgDump {
    const w = new BackupWorker(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { values: { BACKUP_STORAGE_DIR: dir } } as never,
    );
    return (tmp) =>
      (w as unknown as { spawnPgDump: SpawnPgDump }).spawnPgDump(tmp);
  }

  it('passes no password in argv and delivers it through PGPASSWORD', async () => {
    await stub(
      `printf '%s\\n' "$@" > "${dir}/argv.txt"\nprintf '%s' "$PGPASSWORD" > "${dir}/pw.txt"\nprintf '%s' "$DATABASE_URL" > "${dir}/dburl.txt"\nprintf dump`,
    );
    process.env.DATABASE_URL = `postgresql://weave:${PW_ENC}@db:5432/app?schema=public&sslmode=require`;

    const res = await worker()(path.join(dir, 'out.dump'));

    expect(res.sizeBytes).toBe(4);
    const argv = await fs.readFile(path.join(dir, 'argv.txt'), 'utf8');
    expect(argv).toContain('--dbname=postgresql://weave@db:5432/app?sslmode=require');
    expect(argv).not.toContain(PW_ENC);
    expect(argv).not.toContain(PW);
    expect(await fs.readFile(path.join(dir, 'pw.txt'), 'utf8')).toBe(PW);
    // The child does not need the full URL either.
    expect(await fs.readFile(path.join(dir, 'dburl.txt'), 'utf8')).toBe('');
  });

  it('never puts the password in the error when pg_dump echoes it on stderr', async () => {
    await stub(
      `echo "connection failed: postgresql://weave:${PW_ENC}@db/app pw=$PGPASSWORD" >&2\nexit 1`,
    );
    process.env.DATABASE_URL = `postgresql://weave:${PW_ENC}@db:5432/app`;

    let message = '';
    try {
      await worker()(path.join(dir, 'out.dump'));
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/pg_dump exited with code 1/);
    expect(message).not.toContain(PW);
    expect(message).not.toContain(PW_ENC);
    expect(message).toContain('[redacted]');
  });

  it.each(['#', '?', '/'])('never spawns for a password with a raw %s', async (ch) => {
    await stub(`touch "${dir}/spawned"`);
    process.env.DATABASE_URL = `postgresql://weave:top${ch}secretvalue@db:5432/app`;

    let message = '';
    try {
      await worker()(path.join(dir, 'out.dump'));
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/not a valid PostgreSQL connection URL/);
    expect(message).not.toContain('secretvalue');
    // No child, so nothing on an argv or in an environment.
    await expect(fs.stat(path.join(dir, 'spawned'))).rejects.toThrow();
  });

  it('rejects a bad DATABASE_URL without leaking it and without spawning', async () => {
    await stub(`touch "${dir}/spawned"`);
    process.env.DATABASE_URL = 'host=db password=topsecretvalue';

    let message = '';
    try {
      await worker()(path.join(dir, 'out.dump'));
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toContain('topsecretvalue');
    await expect(fs.stat(path.join(dir, 'spawned'))).rejects.toThrow();
  });
});
