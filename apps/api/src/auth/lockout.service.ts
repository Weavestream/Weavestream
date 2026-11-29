import { Injectable, Logger } from '@nestjs/common';
import { ipLimitKey } from '@weavestream/shared';
import { EnvService } from '../config/env.service.js';
import { RedisService } from '../redis/redis.service.js';

/**
 * Post-INCR failure counts for one login attempt. Callers embed these
 * in the `auth.login.failure` audit payload so `AlertEmitterService`
 * can fire "repeated failed sign-ins" exactly when a counter reaches
 * `LOCKOUT_MAX_FAILURES` — the moment the lockout engages — without
 * re-counting anything.
 */
export interface LoginFailureCounts {
  /** Per-IP counter (IPv6 by /64). Locks at `LOCKOUT_MAX_FAILURES`. */
  ip: number;
  /** Per-(IP, email) counter. Locks at `LOCKOUT_MAX_FAILURES`. */
  pair: number;
  /**
   * Per-email counter across ALL clients. Locks only at
   * `LOCKOUT_MAX_FAILURES * EMAIL_FAILURE_CEILING_MULTIPLIER`.
   */
  email: number;
}

/**
 * The email-wide counter locks every client out of one account, so a
 * low threshold lets anyone who knows an address lock the real owner out
 * from a single address (targeted lockout DoS). It is therefore a ceiling
 * set at this multiple of `LOCKOUT_MAX_FAILURES`, low enough to still stop
 * distributed guessing against one account. The per-IP and per-(IP, email)
 * counters keep the strict `LOCKOUT_MAX_FAILURES`.
 *
 * This raises the cost of locking an owner out; it does not prevent it. One
 * address can add only `LOCKOUT_MAX_FAILURES` before its own counters lock,
 * so reaching the ceiling within one window takes about this many distinct
 * addresses (IPv6: /64 networks). Each counted failure restarts the window,
 * so two or more addresses taking turns over several windows also reach it.
 */
export const EMAIL_FAILURE_CEILING_MULTIPLIER = 10;

type MultiExecResult = [error: Error | null, result: unknown][] | null;

@Injectable()
export class LockoutService {
  private readonly logger = new Logger(LockoutService.name);

  constructor(
    private readonly env: EnvService,
    private readonly redis: RedisService,
  ) {}

  // The IP counter keys on `ipLimitKey`: the exact address for IPv4, the
  // /64 prefix for IPv6. One IPv6 client can rotate through its whole
  // /64, so a per-address counter would never reach the threshold.
  private key(kind: 'ip' | 'email', value: string): string {
    const id = kind === 'ip' ? ipLimitKey(value) : value;
    return `login:fail:${kind}:${id.toLowerCase()}`;
  }

  // The pair counter keys on the same IP limit key as the IP counter plus
  // the email. Both parts are percent-encoded, so a ':' inside an IPv6
  // address or an email becomes `%3A` and the single raw ':' between them
  // is the only separator: no two distinct (ip, email) pairs share a key.
  private pairKey(ip: string, email: string): string {
    return `login:fail:pair:${encodeURIComponent(ipLimitKey(ip).toLowerCase())}:${encodeURIComponent(email.toLowerCase())}`;
  }

  private emailCeiling(): number {
    return this.env.values.LOCKOUT_MAX_FAILURES * EMAIL_FAILURE_CEILING_MULTIPLIER;
  }

  /**
   * Run a counter MULTI, FAILING CLOSED: a rejected or aborted
   * transaction propagates to the caller, so an authentication attempt
   * can never proceed uncounted just because Redis broke mid-request.
   * (Count enrichment for alerts is the best-effort part; the counter
   * write is enforcement and is not.)
   */
  private async execCounterMulti(
    multi: { exec(): Promise<MultiExecResult> },
    label: string,
  ): Promise<NonNullable<MultiExecResult>> {
    let res: MultiExecResult;
    try {
      res = await multi.exec();
    } catch (err) {
      this.logger.warn(
        `${label} counter MULTI failed — failing closed: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw err;
    }
    if (!res) {
      this.logger.warn(`${label} counter MULTI aborted — failing closed`);
      throw new Error(`${label} failure counter transaction aborted`);
    }
    return res;
  }

  /**
   * Validate one counter's INCR + EXPIRE replies. Any failure means the
   * counter is not in a trustworthy state:
   *
   *  - a failed INCR (e.g. non-integer garbage in the key) means the
   *    attempt was not counted;
   *  - a failed EXPIRE means the key has no TTL — it would accumulate
   *    forever and, once past the threshold, lock the subject out
   *    PERMANENTLY, because the fast-fail 429 branch runs before the
   *    on-success clearing path can ever be reached.
   *
   * In both cases the key is best-effort deleted (self-heal: better a
   * reset counter than a corrupt or immortal one) and an Error is
   * returned for the caller to throw — fail closed.
   */
  private async settleCounter(
    res: NonNullable<MultiExecResult>,
    incrIndex: number,
    expireIndex: number,
    key: string,
  ): Promise<number | Error> {
    const incrErr = res[incrIndex]?.[0];
    const count = res[incrIndex]?.[1];
    const expireErr = res[expireIndex]?.[0];
    const expireReply = res[expireIndex]?.[1];

    let problem: string | null = null;
    if (incrErr || typeof count !== 'number') {
      problem = `INCR failed: ${
        incrErr instanceof Error ? incrErr.message : `unexpected reply ${String(count)}`
      }`;
    } else if (expireErr || expireReply !== 1) {
      problem = `EXPIRE failed: ${
        expireErr instanceof Error
          ? expireErr.message
          : `unexpected reply ${String(expireReply)}`
      }`;
    }
    if (problem === null) return count as number;

    this.logger.warn(
      `failure counter ${key} ${problem} — deleting key and failing closed`,
    );
    await this.redis.client.del(key).catch(() => undefined);
    return new Error(`failure counter ${key}: ${problem}`);
  }

  async isLocked(ip: string, email: string): Promise<boolean> {
    const { LOCKOUT_MAX_FAILURES } = this.env.values;
    const [ipHits, pairHits, emailHits] = await Promise.all([
      this.redis.client.get(this.key('ip', ip)),
      this.redis.client.get(this.pairKey(ip, email)),
      this.redis.client.get(this.key('email', email)),
    ]);
    return (
      parseInt(ipHits ?? '0', 10) >= LOCKOUT_MAX_FAILURES ||
      parseInt(pairHits ?? '0', 10) >= LOCKOUT_MAX_FAILURES ||
      parseInt(emailHits ?? '0', 10) >= this.emailCeiling()
    );
  }

  /**
   * Record one failed login and return the post-increment counts (the
   * MULTI computed them all along; previously the replies were
   * discarded). Throws — failing the authentication request closed —
   * when the transaction or any INCR/EXPIRE reply is unusable: the
   * counter write is lockout ENFORCEMENT, and an attempt must never
   * slide through uncounted or leave a TTL-less counter behind.
   */
  async recordFailure(ip: string, email: string): Promise<LoginFailureCounts> {
    const windowSec = this.env.values.LOCKOUT_WINDOW_MIN * 60;
    const ipKey = this.key('ip', ip);
    const pairKey = this.pairKey(ip, email);
    const emailKey = this.key('email', email);
    const multi = this.redis.client.multi();
    multi.incr(ipKey);
    multi.expire(ipKey, windowSec);
    multi.incr(pairKey);
    multi.expire(pairKey, windowSec);
    multi.incr(emailKey);
    multi.expire(emailKey, windowSec);
    const res = await this.execCounterMulti(multi, 'login');

    // Settle every counter (so each bad one self-heals) before throwing.
    const ipResult = await this.settleCounter(res, 0, 1, ipKey);
    const pairResult = await this.settleCounter(res, 2, 3, pairKey);
    const emailResult = await this.settleCounter(res, 4, 5, emailKey);
    if (ipResult instanceof Error) throw ipResult;
    if (pairResult instanceof Error) throw pairResult;
    if (emailResult instanceof Error) throw emailResult;
    return { ip: ipResult, pair: pairResult, email: emailResult };
  }

  /**
   * Clear after a successful login: the IP counter, the (IP, email) pair
   * and the email-wide counter. Clearing the email-wide counter on one
   * success is the pre-existing behaviour and is kept: a success proves
   * the password was known to the person signing in, the counter only
   * ever reaches its ceiling through failures, and once it is at the
   * ceiling `isLocked` rejects before a success can happen, so a
   * success can never lift an engaged lock. The residual effect is that
   * the real owner signing in mid-attack resets the distributed-guessing
   * tally; an attacker cannot cause that.
   */
  async clear(ip: string, email: string): Promise<void> {
    await Promise.all([
      this.redis.client.del(this.key('ip', ip)),
      this.redis.client.del(this.pairKey(ip, email)),
      this.redis.client.del(this.key('email', email)),
    ]);
  }

  // ── Dedicated MFA-verify failure counter ────────────────────────────
  // Keyed on userId alone, in its own namespace. MFA verify already runs
  // against an authenticated (mfaPending) session, so the user is the
  // right principal — never IP or email. Keeping it per-user (and out of
  // the shared login `email` bucket) means one user's failed codes cannot
  // lock out anyone else, and avoids the shared-NAT lockout that an IP
  // counter would reintroduce. Mirrors StepUpService's per-user counter.

  private mfaKey(userId: string): string {
    return `mfa:fail:${userId}`;
  }

  async isMfaLocked(userId: string): Promise<boolean> {
    const hits = await this.redis.client.get(this.mfaKey(userId));
    return parseInt(hits ?? '0', 10) >= this.env.values.LOCKOUT_MAX_FAILURES;
  }

  async recordMfaFailure(userId: string): Promise<number> {
    return this.recordSingleCounterFailure(this.mfaKey(userId), 'mfa');
  }

  async clearMfaFailures(userId: string): Promise<void> {
    await this.redis.client.del(this.mfaKey(userId));
  }

  // ── Dedicated change-password failure counter ───────────────────────
  // Keyed on userId alone, in its own namespace. Change-password re-checks
  // the current password against an already-authenticated session, so the
  // user is the right principal — never IP or email. A separate namespace
  // (out of the shared login `email` bucket) means grinding the current
  // password on this endpoint cannot lock the legitimate user out of normal
  // sign-in. Mirrors StepUpService's per-user counter.

  private changePasswordKey(userId: string): string {
    return `changepw:fail:${userId}`;
  }

  async isChangePasswordLocked(userId: string): Promise<boolean> {
    const hits = await this.redis.client.get(this.changePasswordKey(userId));
    return parseInt(hits ?? '0', 10) >= this.env.values.LOCKOUT_MAX_FAILURES;
  }

  async recordChangePasswordFailure(userId: string): Promise<number> {
    return this.recordSingleCounterFailure(this.changePasswordKey(userId), 'changepw');
  }

  async clearChangePasswordFailures(userId: string): Promise<void> {
    await this.redis.client.del(this.changePasswordKey(userId));
  }

  /**
   * INCR + sliding EXPIRE for the per-user counters (MFA / change-
   * password), returning the post-increment count. Fails closed (throws)
   * on any transaction or reply failure — see `settleCounter` for why a
   * bad EXPIRE in particular must never be ignored.
   */
  private async recordSingleCounterFailure(
    key: string,
    label: string,
  ): Promise<number> {
    const windowSec = this.env.values.LOCKOUT_WINDOW_MIN * 60;
    const multi = this.redis.client.multi();
    multi.incr(key);
    multi.expire(key, windowSec);
    const res = await this.execCounterMulti(multi, label);
    const result = await this.settleCounter(res, 0, 1, key);
    if (result instanceof Error) throw result;
    return result;
  }
}
