import type { Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';

/**
 * Structural rather than the Nest `Logger` class, so a spec can pass a plain
 * object of `jest.fn()`s.
 */
type RegistrarLogger = Pick<Logger, 'log' | 'warn'>;

/**
 * What a single failed removal does. REQUIRED, and deliberately not a
 * defaulted boolean. The 2 policies are load-bearing and differ per call site:
 *
 *   'skip'  — best-effort. 1 stuck id must not block the rest.
 *   'throw' — stop at the first failure and let the caller decide.
 *             `BackupQueueRegistrar` skips its whole registration pass.
 *
 * 'skip' carries a mandatory `onSkipped`. Best-effort must not mean silent:
 * a discarded failure leaves a deleted schedule still firing, and nobody
 * learns of it until the next restart. An optional callback would be
 * swallowed by omission, which is the behaviour this replaces.
 */
export type RemoveErrorPolicy =
  | { readonly onError: 'throw' }
  | {
      readonly onError: 'skip';
      /** Called once per discarded failure, with the id that stuck. */
      readonly onSkipped: (id: string, err: unknown) => void;
    };

export type RemoveJobSchedulersOptions = RemoveErrorPolicy & {
  /**
   * REQUIRED. "Remove every Job Scheduler" would also remove the schedulers
   * other registrars own on the same queue, so there is no defensible default.
   *
   * Receives the RESOLVED id — see `resolveSchedulerId`.
   */
  readonly match: (id: string) => boolean;
};

/** Applies the policy to 1 removal. The only place either policy is spelt out. */
async function removeOne(
  policy: RemoveErrorPolicy,
  id: string,
  remove: () => Promise<unknown>,
): Promise<void> {
  if (policy.onError === 'throw') {
    await remove();
    return;
  }
  try {
    await remove();
  } catch (err) {
    policy.onSkipped(id, err);
  }
}

/**
 * BullMQ lists Job Schedulers under `key`, and its type also carries an
 * optional `id`. Both call sites had this `??` written out by hand; it lives
 * here now so a BullMQ upgrade revisits 1 line rather than 2.
 */
function resolveSchedulerId(entry: unknown): string | null {
  if (entry === null || typeof entry !== 'object') return null;
  const { id, key } = entry as { id?: string | null; key?: string };
  const resolved = id ?? key;
  return typeof resolved === 'string' ? resolved : null;
}

/**
 * Removes the Job Scheduler registrations whose id `match` accepts.
 *
 * The version quirk that makes this awkward (`id` vs `key`, above) is stated
 * once here instead of in every registrar.
 *
 * Removals run in listing order and sequentially. `BackupQueueRegistrar`'s
 * spec pins that order, and pins that every removal completes before the
 * first registration.
 *
 * The `getJobSchedulers()` read always throws on failure under both policies.
 * Only the per-id removals honour `onError`.
 */
export async function removeJobSchedulers(
  queue: Queue,
  opts: RemoveJobSchedulersOptions,
): Promise<void> {
  const schedulers = await queue.getJobSchedulers();
  for (const s of schedulers) {
    const id = resolveSchedulerId(s);
    if (id === null || !opts.match(id)) continue;
    await removeOne(opts, id, () => queue.removeJobScheduler(id));
  }
}

export interface CronSchedulerRegistration {
  readonly queue: Queue;
  readonly logger: RegistrarLogger;
  /** Stable Job Scheduler id for this lane, e.g. `domain-checks:scheduled`. */
  readonly jobId: string;
  /** BullMQ job name, e.g. `AlertsJobNames.scan`. */
  readonly jobName: string;
  /** A cron pattern, or the literal `off`. */
  readonly cron: string;
  readonly data: unknown;
  /** Names the lane in the success log, e.g. `domain-checks`, `alerts:scan`. */
  readonly label: string;
  /**
   * Warn text used when `cron === 'off'`. Required on purpose: an optional
   * message whose absence silently skipped the guard would be a landmine, and
   * each lane's text carries real operator guidance about what still works
   * once the schedule is off.
   */
  readonly disabledMessage: string;
}

/**
 * Converges 1 cron Job Scheduler on API boot.
 *
 * Boot is treated as the authoritative configuration moment: the current
 * schedule is upserted under `jobId`, or removed when `off`. A single API
 * restart is therefore the only operator action that exists for changing a
 * schedule.
 */
export async function registerCronScheduler(
  reg: CronSchedulerRegistration,
): Promise<void> {
  const { queue, logger, jobId, jobName, cron, data, label } = reg;

  if (cron === 'off') {
    await queue.removeJobScheduler(jobId);
    logger.warn(reg.disabledMessage);
    return;
  }

  await queue.upsertJobScheduler(jobId, { pattern: cron }, { name: jobName, data });
  logger.log(`Registered scheduled ${label} job with cron "${cron}"`);
}
