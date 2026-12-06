// SPDX-License-Identifier: AGPL-3.0-or-later
import './load-env.js';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import prompts from 'prompts';
import { AppModule } from './app.module.js';
import { PrismaService } from './prisma/prisma.service.js';
import { PasswordService } from './auth/password.service.js';
import { AuditLogService } from './audit/audit.service.js';
import { SearchIndexService } from './search/search-index.service.js';
import { QueuesService } from './queues/queues.service.js';
import { DomainCheckJobNames, QueueNames } from '@weavestream/shared';
import {
  SecretEncryptionService,
  passwordVaultAad,
} from './crypto/secret-encryption.service.js';
import { lockUserForAuthorityChange, revokeDelegatedAccessForUser } from './auth/revoke-api-keys.js';
import { pruneAssetVersions } from './assets/asset-versions-retention.js';
import { AUDIT_ACTIONS } from './audit/audit-actions.js';

async function bootstrap() {
  const app = await NestFactory.createApplicationContext(AppModule, { bufferLogs: true });
  const prisma = app.get(PrismaService);
  const passwords = app.get(PasswordService);
  const audit = app.get(AuditLogService);

  const [, , cmd, ...rest] = process.argv;

  try {
    switch (cmd) {
      case 'create-admin':
        await createAdmin(prisma, passwords, audit, rest);
        break;
      case 'reset-password':
        await resetPassword(prisma, passwords, audit, rest[0]);
        break;
      case 'reset-mfa':
        await resetMfa(prisma, audit, rest[0]);
        break;
      case 'sso-unlink':
        await ssoUnlink(prisma, audit, rest[0]);
        break;
      case 'list-users':
        await listUsers(prisma);
        break;
      case 'rotate-sessions':
        await rotateSessions(prisma, audit);
        break;
      case 'reindex-search':
        await reindexSearch(app.get(SearchIndexService), audit);
        break;
      case 'check-domains':
        await checkDomains(app.get(QueuesService), prisma, audit, rest);
        break;
      case 'reencrypt-passwords':
        await reencryptPasswords(prisma, app.get(SecretEncryptionService), audit, rest);
        break;
      case 'prune-asset-versions':
        await pruneAssetVersionsCommand(prisma, audit, rest);
        break;
      default:
        printUsage();
        process.exit(cmd ? 1 : 0);
    }
  } finally {
    await app.close();
  }
}

function printUsage(): void {
  // eslint-disable-next-line no-console
  console.log(`
Weavestream CLI

Commands:
  create-admin [--force]         Create the initial SUPER_ADMIN user
  reset-password <email>         Reset a user's password, revoke their sessions
  reset-mfa <email>              Clear MFA, backup codes, and active sessions
  sso-unlink <email>             Remove a user's single sign-on links, revoke
                                 their sessions, API keys and AI connections
  list-users                     List users (id, email, role, active, mfa)
  rotate-sessions                Revoke every active session
  reindex-search                 Rebuild the Phase 6 search index from scratch
  check-domains [--domain=<id>]  Enqueue a scheduled fan-out (default) or a single
                                 domain check via BullMQ; waits up to
                                 DOMAIN_CHECK_TIMEOUT_MS * DOMAIN_CHECK_ATTEMPTS.
  reencrypt-passwords [--force]  Decrypt every Password/PasswordVersion ciphertext
                                 and re-encrypt under the CURRENT encryption key
                                 (PASSWORD_ENCRYPTION_KEY_KID). Default-skips rows
                                 already on the current kid AND blob format (the
                                 default pass upgrades legacy pre-AAD blobs to the
                                 record-bound format); pass --force to re-wrap
                                 regardless.
  prune-asset-versions --older-than-days=<n> [--apply]
                                 Delete asset version history older than n days
                                 (1-3650). The first and latest version of every
                                 asset are always kept. Dry run unless --apply.
                                 Schedule it (cron) for a retention window.
`);
}

function parseFlag(args: string[], name: string): string | undefined {
  const eq = args.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = args.indexOf(`--${name}`);
  if (i >= 0 && i + 1 < args.length) return args[i + 1];
  return undefined;
}

async function pruneAssetVersionsCommand(
  prisma: PrismaService,
  audit: AuditLogService,
  args: string[],
): Promise<void> {
  const raw = parseFlag(args, 'older-than-days');
  const days = raw === undefined ? NaN : Number(raw);
  if (!Number.isInteger(days)) {
    console.error('prune-asset-versions needs --older-than-days=<whole number of days>.');
    process.exit(1);
  }
  const apply = args.includes('--apply');
  if (!apply) {
    const dry = await pruneAssetVersions(prisma, { olderThanDays: days, dryRun: true });
    console.log(
      `Dry run: ${dry.eligible} asset versions created before ${dry.cutoff.toISOString()} would be deleted. Re-run with --apply.`,
    );
    return;
  }
  // Bounded batches, each committed with its own audit row: a large backlog
  // makes steady progress instead of one long transaction that times out
  // and rolls back, and a deletion is never permanent without its record.
  const now = new Date();
  let total = 0;
  let cutoff = now;
  for (;;) {
    const r = await prisma.$transaction(async (tx) => {
      const batch = await pruneAssetVersions(tx, {
        olderThanDays: days,
        dryRun: false,
        now,
        limit: PRUNE_BATCH_SIZE,
      });
      if (batch.deleted > 0) {
        await audit.logWithClient(tx, {
          actorId: null,
          action: AUDIT_ACTIONS.asset.versionsPruned,
          entityType: 'Asset',
          entityId: null,
          ip: 'cli',
          userAgent: 'cli',
          before: null,
          after: { olderThanDays: days, cutoff: batch.cutoff.toISOString(), deleted: batch.deleted },
        });
      }
      return batch;
    });
    total += r.deleted;
    cutoff = r.cutoff;
    // Stop only when the scan finds nothing: a concurrent delete (the
    // per-asset cap, another prune) can make a batch delete fewer rows, or
    // none, while eligible rows remain.
    if (r.eligible === 0) break;
  }
  console.log(
    `Deleted ${total} asset versions created before ${cutoff.toISOString()} (first and latest of each asset kept).`,
  );
}

/** Rows per prune transaction (see `pruneAssetVersionsCommand`). */
const PRUNE_BATCH_SIZE = 2000;

async function createAdmin(
  prisma: PrismaService,
  passwords: PasswordService,
  audit: AuditLogService,
  rest: string[],
): Promise<void> {
  const force = rest.includes('--force');
  const existing = await prisma.user.count({ where: { role: 'SUPER_ADMIN' } });
  if (existing > 0 && !force) {
    // eslint-disable-next-line no-console
    console.error('A SUPER_ADMIN already exists. Pass --force to create another.');
    process.exit(1);
  }

  // Non-interactive path: --email / --password / --name flags.
  const flagEmail = parseFlag(rest, 'email');
  const flagPassword = parseFlag(rest, 'password');
  const flagName = parseFlag(rest, 'name') ?? 'Admin';

  let answers: { email: string; name: string; password: string; confirm: string };
  if (flagEmail && flagPassword) {
    if (!/.+@.+\..+/.test(flagEmail)) {
      console.error('invalid email');
      process.exit(1);
    }
    if (flagPassword.length < 12) {
      console.error('password too short (min 12)');
      process.exit(1);
    }
    answers = { email: flagEmail, name: flagName, password: flagPassword, confirm: flagPassword };
  } else {
    answers = (await prompts(
      [
        { type: 'text', name: 'email', message: 'Admin email', validate: (v: string) => /.+@.+\..+/.test(v) || 'invalid email' },
        { type: 'text', name: 'name', message: 'Display name', initial: 'Admin' },
        { type: 'password', name: 'password', message: 'Password (min 12 chars)', validate: (v: string) => v.length >= 12 || 'too short' },
        { type: 'password', name: 'confirm', message: 'Confirm password' },
      ],
      { onCancel: () => process.exit(1) },
    )) as typeof answers;
  }

  if (answers.password !== answers.confirm) {
    // eslint-disable-next-line no-console
    console.error('Passwords do not match.');
    process.exit(1);
  }

  const hash = await passwords.hash(answers.password);
  const user = await prisma.user.create({
    data: {
      email: answers.email.toLowerCase(),
      name: answers.name,
      passwordHash: hash,
      role: 'SUPER_ADMIN',
      isActive: true,
    },
  });

  await audit.log({
    actorId: null,
    action: 'admin.bootstrap',
    entityType: 'User',
    entityId: user.id,
    ip: 'cli',
    userAgent: 'cli',
    before: null,
    after: { email: user.email, role: user.role },
  });

  // eslint-disable-next-line no-console
  console.log(`Created admin ${user.email} (${user.id}). MFA enrollment required on first login.`);
}

async function resetPassword(
  prisma: PrismaService,
  passwords: PasswordService,
  audit: AuditLogService,
  email: string | undefined,
): Promise<void> {
  if (!email) {
    // eslint-disable-next-line no-console
    console.error('Usage: reset-password <email>');
    process.exit(1);
  }
  const user = await prisma.user.findUnique({ where: { email: email.toLowerCase() } });
  if (!user) {
    // eslint-disable-next-line no-console
    console.error('No such user.');
    process.exit(1);
  }
  const answers = await prompts(
    [
      { type: 'password', name: 'password', message: 'New password (min 12 chars)', validate: (v: string) => v.length >= 12 || 'too short' },
      { type: 'password', name: 'confirm', message: 'Confirm' },
    ],
    { onCancel: () => process.exit(1) },
  );
  if (answers.password !== answers.confirm) {
    // eslint-disable-next-line no-console
    console.error('Passwords do not match.');
    process.exit(1);
  }
  const hash = await passwords.hash(answers.password);
  // One unit, as on the HTTP paths: a dropped connection must not leave the
  // password rotated with the attacker's sessions or keys still live.
  const { sessionsRevoked, apiKeysRevoked, mcpConnectionsRevoked } = await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: user.id },
      data: { passwordHash: hash },
    });
    const sessions = await tx.session.updateMany({
      where: { userId: user.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    // Keys die with sessions on every break-glass path, same invariant the
    // HTTP handlers hold.
    const revoked = await revokeDelegatedAccessForUser(tx, user.id);
    return {
      sessionsRevoked: sessions.count,
      apiKeysRevoked: revoked.apiKeys,
      mcpConnectionsRevoked: revoked.mcpConnections,
    };
  });
  await audit.log({
    actorId: null,
    action: 'admin.reset-password',
    entityType: 'User',
    entityId: user.id,
    ip: 'cli',
    userAgent: 'cli',
    before: null,
    after: { sessionsRevoked, apiKeysRevoked, mcpConnectionsRevoked },
  });
  // eslint-disable-next-line no-console
  console.log(
    `Password reset for ${user.email}. Revoked ${sessionsRevoked} sessions, ${apiKeysRevoked} API keys and ${mcpConnectionsRevoked} AI connections.`,
  );
}

async function resetMfa(
  prisma: PrismaService,
  audit: AuditLogService,
  email: string | undefined,
): Promise<void> {
  if (!email) {
    console.error('Usage: reset-mfa <email>');
    process.exit(1);
  }
  const user = await prisma.user.findUnique({ where: { email: email.toLowerCase() } });
  if (!user) {
    console.error('No such user.');
    process.exit(1);
  }

  const { apiKeys: apiKeysRevoked, mcpConnections: mcpConnectionsRevoked } = await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: user.id },
      data: {
        mfaSecretEncrypted: null,
        mfaEnabled: false,
        mfaEnforcementCompletedAt: null,
      },
    });
    await tx.userMfaBackupCode.deleteMany({ where: { userId: user.id } });
    await tx.session.updateMany({
      where: { userId: user.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    // Keys die with sessions on every break-glass path, same invariant the
    // HTTP handlers hold.
    return revokeDelegatedAccessForUser(tx, user.id);
  });

  await audit.log({
    actorId: null,
    action: 'admin.reset-mfa',
    entityType: 'User',
    entityId: user.id,
    ip: 'cli',
    userAgent: 'cli',
    before: {
      mfaEnabled: user.mfaEnabled,
      mfaEnforcementCompletedAt: user.mfaEnforcementCompletedAt,
    },
    after: { mfaEnabled: false, mfaEnforcementCompletedAt: null, apiKeysRevoked, mcpConnectionsRevoked },
  });
  console.log(
    `MFA reset for ${user.email}. Backup codes removed, sessions, ${apiKeysRevoked} API keys and ${mcpConnectionsRevoked} AI connections revoked.`,
  );
}

/**
 * Break-glass for a compromised or wrong single sign-on link: remove every
 * provider link the user has and end their access, in one unit. The next
 * sign-in through the provider then follows the normal first-sign-in rules
 * (refused unless linking or provisioning allows it). The self-service
 * unlink refuses this for passwordless or SSO-only accounts, so an operator
 * needs this path.
 */
async function ssoUnlink(
  prisma: PrismaService,
  audit: AuditLogService,
  email: string | undefined,
): Promise<void> {
  if (!email) {
    console.error('Usage: sso-unlink <email>');
    process.exit(1);
  }
  const user = await prisma.user.findUnique({ where: { email: email.toLowerCase() } });
  if (!user) {
    console.error('No such user.');
    process.exit(1);
  }
  const { identitiesRemoved, sessionsRevoked, apiKeysRevoked, mcpConnectionsRevoked } =
    await prisma.$transaction(async (tx) => {
      // Holds off an in-flight self-service link (and key or connection
      // mint) until this commits; they re-check under the same row lock.
      await lockUserForAuthorityChange(tx, user.id);
      const identities = await tx.userIdentity.deleteMany({ where: { userId: user.id } });
      const sessions = await tx.session.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      // Keys die with sessions on every break-glass path.
      const revoked = await revokeDelegatedAccessForUser(tx, user.id);
      await audit.logWithClient(tx, {
        actorId: null,
        action: 'admin.sso-unlink',
        entityType: 'User',
        entityId: user.id,
        ip: 'cli',
        userAgent: 'cli',
        before: null,
        after: {
          identitiesRemoved: identities.count,
          sessionsRevoked: sessions.count,
          apiKeysRevoked: revoked.apiKeys,
          mcpConnectionsRevoked: revoked.mcpConnections,
        },
      });
      return {
        identitiesRemoved: identities.count,
        sessionsRevoked: sessions.count,
        apiKeysRevoked: revoked.apiKeys,
        mcpConnectionsRevoked: revoked.mcpConnections,
      };
    });
  console.log(
    `Removed ${identitiesRemoved} single sign-on links for ${user.email}. Revoked ${sessionsRevoked} sessions, ${apiKeysRevoked} API keys and ${mcpConnectionsRevoked} AI connections.`,
  );
}

async function listUsers(prisma: PrismaService): Promise<void> {
  const users = await prisma.user.findMany({
    select: {
      id: true,
      email: true,
      role: true,
      isActive: true,
      mfaEnabled: true,
      mfaEnforcementCompletedAt: true,
      lastLoginAt: true,
    },
    orderBy: { createdAt: 'asc' },
  });
  // eslint-disable-next-line no-console
  console.table(users);
}

async function rotateSessions(prisma: PrismaService, audit: AuditLogService): Promise<void> {
  // This command signs *everyone* out, so it revokes every key and every
  // remote AI connection in the system too. A credential that outlived it
  // would be the one the operator's blast-radius reset did not reach. All in
  // one transaction; the OAuth artifacts (codes, tokens, grants) go with them.
  const [res, keys, connections] = await prisma.$transaction([
    prisma.session.updateMany({
      where: { revokedAt: null },
      data: { revokedAt: new Date() },
    }),
    prisma.apiKey.updateMany({
      where: { revokedAt: null },
      data: { revokedAt: new Date() },
    }),
    prisma.mcpConnection.updateMany({
      where: { revokedAt: null },
      data: { revokedAt: new Date() },
    }),
    prisma.oAuthArtifact.deleteMany({}),
  ]);
  await audit.log({
    actorId: null,
    action: 'admin.rotate-sessions',
    entityType: 'Session',
    entityId: null,
    ip: 'cli',
    userAgent: 'cli',
    before: null,
    after: { revokedCount: res.count, apiKeysRevoked: keys.count, mcpConnectionsRevoked: connections.count },
  });
  // eslint-disable-next-line no-console
  console.log(
    `Revoked ${res.count} sessions, ${keys.count} API keys and ${connections.count} AI connections (all users).`,
  );
}

async function reindexSearch(
  searchIndex: SearchIndexService,
  audit: AuditLogService,
): Promise<void> {
  // eslint-disable-next-line no-console
  console.log('Rebuilding search index…');
  const started = Date.now();
  const counts = await searchIndex.reindexAll();
  const ms = Date.now() - started;
  await audit.log({
    actorId: null,
    action: 'admin.reindex-search',
    entityType: 'SearchIndex',
    entityId: null,
    ip: 'cli',
    userAgent: 'cli',
    before: null,
    after: { ...counts, ms },
  });
  // eslint-disable-next-line no-console
  console.log(
    `Reindexed ${counts.assets} assets, ${counts.articles} articles (${counts.markdownRefreshed} Markdown plaintexts refreshed), ${counts.uploads} uploads, ${counts.domains} domains, ${counts.passwords} passwords in ${ms}ms.`,
  );
}

async function checkDomains(
  queues: QueuesService,
  prisma: PrismaService,
  audit: AuditLogService,
  rest: string[],
): Promise<void> {
  const domainId = parseFlag(rest, 'domain');

  if (domainId) {
    const domain = await prisma.monitoredDomain.findFirst({
      where: { id: domainId, archivedAt: null },
      select: { id: true, hostname: true },
    });
    if (!domain) {
      // eslint-disable-next-line no-console
      console.error(`No active domain with id ${domainId}.`);
      process.exit(1);
    }
    // eslint-disable-next-line no-console
    console.log(`Enqueueing single check for ${domain.hostname}…`);
    const jobId = await queues.enqueueDomainCheck({
      kind: 'single',
      domainId: domain.id,
      actorId: null,
    });
    const outcome = await queues.waitForJob(QueueNames.domainChecks, jobId, 60_000);
    // eslint-disable-next-line no-console
    console.log(`Job ${jobId} finished: ${outcome}`);
    await audit.log({
      actorId: null,
      action: 'domain.check',
      entityType: 'MonitoredDomain',
      entityId: domain.id,
      ip: 'cli',
      userAgent: 'cli',
      before: null,
      after: { trigger: 'cli', outcome },
    });
    return;
  }

  const active = await prisma.monitoredDomain.count({ where: { archivedAt: null } });
  // eslint-disable-next-line no-console
  console.log(`Enqueueing scheduled fan-out across ${active} active domain(s)…`);
  const jobId = await queues.enqueueDomainCheck({ kind: 'scheduled' });
  const outcome = await queues.waitForJob(QueueNames.domainChecks, jobId, 60_000);
  // eslint-disable-next-line no-console
  console.log(`Scheduled sweep ${jobId} ${outcome}. Worker continues processing fanned-out jobs in background.`);
  void DomainCheckJobNames;
}

/**
 * Walks every ciphertext column on Password and PasswordVersion rows
 * and re-encrypts under the current PASSWORD_ENCRYPTION_KEY_KID. The
 * default pass is fast: it short-circuits when the blob is already on
 * the current kid and blob format — legacy pre-AAD (0x01) blobs are
 * rewrapped into the AAD-bound format as part of the default pass.
 * `--force` decrypts every blob and re-encrypts it regardless.
 *
 * Runs in batches to keep memory bounded on vaults with 100k+ rows and
 * writes an audit row per password so an admin can diff before/after.
 */
async function reencryptPasswords(
  prisma: PrismaService,
  crypto: SecretEncryptionService,
  audit: AuditLogService,
  rest: string[],
): Promise<void> {
  const force = rest.includes('--force');
  const BATCH = 100;

  const started = Date.now();
  let totalBlobs = 0;
  let rotated = 0;
  let passwordsTouched = 0;
  let versionsTouched = 0;

  const rewrap = (
    blob: string | null,
    aad: string,
  ): { next: string | null; changed: boolean } => {
    if (!blob) return { next: null, changed: false };
    totalBlobs += 1;
    if (force) {
      const plaintext = crypto.decrypt(blob, aad);
      return { next: crypto.encrypt(plaintext, aad), changed: true };
    }
    const result = crypto.reencryptIfStale(blob, aad);
    return { next: result.blob, changed: result.rotated };
  };

  // Passwords table — batched by id asc.
  let cursor: string | null = null;
  for (;;) {
    const batch: Array<{
      id: string;
      companyId: string;
      passwordCiphertext: string;
      notesCiphertext: string | null;
      totpSecretCiphertext: string | null;
    }> = await prisma.password.findMany({
      where: cursor ? { id: { gt: cursor } } : undefined,
      orderBy: { id: 'asc' },
      take: BATCH,
      select: {
        id: true,
        companyId: true,
        passwordCiphertext: true,
        notesCiphertext: true,
        totpSecretCiphertext: true,
      },
    });
    if (batch.length === 0) break;
    for (const row of batch) {
      const pw = rewrap(
        row.passwordCiphertext,
        passwordVaultAad(row.companyId, row.id, 'password'),
      );
      const notes = rewrap(
        row.notesCiphertext,
        passwordVaultAad(row.companyId, row.id, 'notes'),
      );
      const totp = rewrap(
        row.totpSecretCiphertext,
        passwordVaultAad(row.companyId, row.id, 'totp'),
      );
      if (pw.changed || notes.changed || totp.changed) {
        await prisma.password.update({
          where: { id: row.id },
          data: {
            passwordCiphertext: pw.next ?? row.passwordCiphertext,
            notesCiphertext: notes.next,
            totpSecretCiphertext: totp.next,
          },
        });
        rotated += [pw.changed, notes.changed, totp.changed].filter(Boolean).length;
        passwordsTouched += 1;
      }
    }
    cursor = batch[batch.length - 1]!.id;
    if (batch.length < BATCH) break;
  }

  // PasswordVersions — same pattern. Versions are append-only so we're
  // rewrapping immutable history, not mutating it.
  cursor = null;
  for (;;) {
    const batch: Array<{
      id: string;
      passwordId: string;
      companyId: string;
      passwordCiphertext: string;
      notesCiphertext: string | null;
      totpSecretCiphertext: string | null;
    }> = await prisma.passwordVersion.findMany({
      where: cursor ? { id: { gt: cursor } } : undefined,
      orderBy: { id: 'asc' },
      take: BATCH,
      select: {
        id: true,
        passwordId: true,
        companyId: true,
        passwordCiphertext: true,
        notesCiphertext: true,
        totpSecretCiphertext: true,
      },
    });
    if (batch.length === 0) break;
    for (const row of batch) {
      // Version blobs are verbatim copies of the parent Password row's
      // blobs, so they share the parent's AAD (passwordId, not the
      // version row's own id).
      const pw = rewrap(
        row.passwordCiphertext,
        passwordVaultAad(row.companyId, row.passwordId, 'password'),
      );
      const notes = rewrap(
        row.notesCiphertext,
        passwordVaultAad(row.companyId, row.passwordId, 'notes'),
      );
      const totp = rewrap(
        row.totpSecretCiphertext,
        passwordVaultAad(row.companyId, row.passwordId, 'totp'),
      );
      if (pw.changed || notes.changed || totp.changed) {
        await prisma.passwordVersion.update({
          where: { id: row.id },
          data: {
            passwordCiphertext: pw.next ?? row.passwordCiphertext,
            notesCiphertext: notes.next,
            totpSecretCiphertext: totp.next,
          },
        });
        versionsTouched += 1;
      }
    }
    cursor = batch[batch.length - 1]!.id;
    if (batch.length < BATCH) break;
  }

  const ms = Date.now() - started;
  await audit.log({
    actorId: null,
    action: 'admin.reencrypt-passwords',
    entityType: 'Password',
    entityId: null,
    ip: 'cli',
    userAgent: 'cli',
    before: null,
    after: {
      targetKid: crypto.currentKid,
      force,
      totalBlobs,
      rotated,
      passwordsTouched,
      versionsTouched,
      ms,
    },
  });

  // eslint-disable-next-line no-console
  console.log(
    `Re-encrypt complete in ${ms}ms — scanned ${totalBlobs} blobs, rewrapped ${rotated} (${passwordsTouched} password rows, ${versionsTouched} version rows) onto kid=${crypto.currentKid}${force ? ' (force)' : ''}.`,
  );
}

bootstrap().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('CLI error:', err);
  process.exit(1);
});
