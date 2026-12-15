import {
  registerCronScheduler,
  removeJobSchedulers,
} from './repeatable-registration.js';
import type { Queue } from 'bullmq';

/**
 * BullMQ lists Job Schedulers with `key` set and `id` absent, so both fields
 * are optional here on purpose — that asymmetry is what `removeJobSchedulers`
 * exists to absorb.
 */
type SchedulerEntry = { id?: string; key?: string };

function makeQueue(
  // `undefined` stands for an entry removed between BullMQ's zset read and
  // its hash read (another API replica booting at the same time). BullMQ 6
  // filters such entries out itself; the helper skips them either way.
  schedulers: (SchedulerEntry | undefined)[] = [],
) {
  const queue = {
    getJobSchedulers: jest.fn().mockResolvedValue(schedulers),
    removeJobScheduler: jest.fn().mockResolvedValue(undefined),
    upsertJobScheduler: jest.fn().mockResolvedValue(undefined),
  };
  return queue as unknown as Queue & typeof queue;
}

const makeLogger = () => ({ log: jest.fn(), warn: jest.fn() });

describe('removeJobSchedulers', () => {
  const prefixed = (id: string) => id.startsWith('backup-config-');

  it('resolves entries listed under `key` only', async () => {
    // The shape BullMQ lists: `key` set, `id` absent entirely.
    const queue = makeQueue([{ key: 'backup-config-a' }]);

    await removeJobSchedulers(queue, { onError: 'throw', match: prefixed });

    expect(queue.removeJobScheduler).toHaveBeenCalledWith('backup-config-a');
  });

  it('prefers `id` over `key` when both are present', async () => {
    const queue = makeQueue([
      { id: 'backup-config-b', key: 'ignored-when-id-present' },
    ]);

    await removeJobSchedulers(queue, { onError: 'throw', match: prefixed });

    expect(queue.removeJobScheduler.mock.calls.map((c) => c[0])).toEqual([
      'backup-config-b',
    ]);
  });

  it('leaves non-matching and unidentifiable entries alone, in listing order', async () => {
    const queue = makeQueue([
      { key: 'backup-config-a' },
      // A zset member keyed by an opaque md5 — not ours.
      { key: '3f2a9c81d4be5f6a7c8d9e0f3f2a9c81' },
      {},
      // Removed by another replica between BullMQ's zset and hash reads.
      undefined,
      { key: 'backup-config-b' },
    ]);

    await removeJobSchedulers(queue, { onError: 'throw', match: prefixed });

    expect(queue.removeJobScheduler.mock.calls.map((c) => c[0])).toEqual([
      'backup-config-a',
      'backup-config-b',
    ]);
  });

  it("reports a stuck id and keeps going under 'skip'", async () => {
    const queue = makeQueue([
      { key: 'backup-config-a' },
      { key: 'backup-config-b' },
    ]);
    const err = new Error('redis gone');
    queue.removeJobScheduler.mockRejectedValueOnce(err);
    const onSkipped = jest.fn();

    await expect(
      removeJobSchedulers(queue, { onError: 'skip', onSkipped, match: prefixed }),
    ).resolves.toBeUndefined();

    expect(queue.removeJobScheduler).toHaveBeenCalledTimes(2);
    expect(onSkipped).toHaveBeenCalledWith('backup-config-a', err);
  });

  it("propagates and stops on the first failure under 'throw'", async () => {
    const queue = makeQueue([
      { key: 'backup-config-a' },
      { key: 'backup-config-b' },
    ]);
    queue.removeJobScheduler.mockRejectedValueOnce(new Error('redis gone'));

    // BackupQueueRegistrar aborts its whole pass on this, rather than
    // register a fresh scheduler next to one it failed to clear.
    await expect(
      removeJobSchedulers(queue, { onError: 'throw', match: prefixed }),
    ).rejects.toThrow('redis gone');
    expect(queue.removeJobScheduler).toHaveBeenCalledTimes(1);
  });

  it('propagates a failing listing under both policies', async () => {
    for (const policy of [
      { onError: 'skip', onSkipped: jest.fn() },
      { onError: 'throw' },
    ] as const) {
      const queue = makeQueue();
      queue.getJobSchedulers.mockRejectedValue(new Error('listing failed'));
      await expect(
        removeJobSchedulers(queue, { ...policy, match: prefixed }),
      ).rejects.toThrow('listing failed');
    }
  });
});

describe('registerCronScheduler', () => {
  const base = {
    jobId: 'domain-checks:scheduled',
    jobName: 'scheduled',
    data: { kind: 'scheduled' },
    label: 'domain-checks',
    disabledMessage: 'DOMAIN_CHECK_CRON=off — scheduled domain checks disabled.',
  };

  it('upserts the current cron as a Job Scheduler', async () => {
    const queue = makeQueue();
    const logger = makeLogger();

    await registerCronScheduler({ ...base, queue, logger, cron: '17 3 * * *' });

    expect(queue.upsertJobScheduler).toHaveBeenCalledWith(
      'domain-checks:scheduled',
      { pattern: '17 3 * * *' },
      { name: 'scheduled', data: { kind: 'scheduled' } },
    );
    expect(queue.removeJobScheduler).not.toHaveBeenCalled();
    expect(logger.log).toHaveBeenCalledWith(
      'Registered scheduled domain-checks job with cron "17 3 * * *"',
    );
  });

  it("removes the lane's scheduler and warns when the cron is 'off'", async () => {
    const queue = makeQueue();
    const logger = makeLogger();

    await registerCronScheduler({ ...base, queue, logger, cron: 'off' });

    expect(queue.removeJobScheduler).toHaveBeenCalledWith(base.jobId);
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(base.disabledMessage);
    expect(logger.log).not.toHaveBeenCalled();
  });
});
