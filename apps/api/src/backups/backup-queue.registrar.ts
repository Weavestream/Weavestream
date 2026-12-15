import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
} from '@nestjs/common';
import {
  BackupJobNames,
  QueueNames,
  type BackupJob,
} from '@weavestream/shared';
import { PrismaService } from '../prisma/prisma.service.js';
import { QueuesService } from '../queues/queues.service.js';
import { removeJobSchedulers } from '../queues/repeatable-registration.js';

/**
 * Scheduler ids are colon-free and prefixed so the boot sweep can tell
 * our registrations apart from anything else in BullMQ's shared
 * `repeat` zset.
 */
const SCHEDULER_ID_PREFIX = 'backup-config-';

/**
 * Registers a BullMQ Job Scheduler for every enabled `BackupConfig`
 * row on API boot, and reconciles a single config after every CRUD
 * mutation via `reassert(configId)`.
 *
 * Pattern mirrors `IntegrationSyncSchedulerService`. Job Schedulers
 * (`upsertJobScheduler` / `removeJobScheduler`) key the registration by
 * id, so removal is deterministic.
 *
 * Two deliberate deviations from the integrations precedent:
 *  - Boot-sweep failures are not swallowed per entry: a failed sweep
 *    logs an error and aborts the pass before any registration.
 *  - `tz` is always passed, falling back to `Etc/UTC`. With `tz`
 *    omitted BullMQ's cron-parser fires in the process-local timezone,
 *    which violates the documented "Empty = Etc/UTC" contract (admin
 *    UI help text + Prisma schema comment).
 *
 * Using `OnApplicationBootstrap` (not `OnModuleInit`) guarantees the
 * queue map populated by `QueuesService.onModuleInit` is ready before
 * we touch the queue.
 */
@Injectable()
export class BackupQueueRegistrar implements OnApplicationBootstrap {
  private readonly logger = new Logger(BackupQueueRegistrar.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queues: QueuesService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const queue = this.queues.get(QueueNames.backup);

    // Sweep before registering, and abort registration if the sweep
    // fails. Order matters: a sweep that ran after a registration would
    // remove the scheduler it just wrote.
    try {
      // Our own Job Schedulers — stale ids from configs deleted or
      // disabled while the API was down. `removeJobSchedulers` owns the
      // BullMQ quirk that lists them under `key`, not `id`.
      await removeJobSchedulers(queue, {
        onError: 'throw',
        match: (id) => id.startsWith(SCHEDULER_ID_PREFIX),
      });
    } catch (err) {
      this.logger.error(
        `Backup schedule sweep failed — skipping registration until the next API restart: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return;
    }

    const configs = await this.prisma.backupConfig.findMany({
      where: { enabled: true },
    });
    let registered = 0;
    for (const cfg of configs) {
      try {
        await this.upsert(cfg.id, cfg.cron, cfg.timezone);
        registered += 1;
      } catch (err) {
        // A single malformed row (bad cron/timezone predating the
        // CRUD-time validation) must not block the other schedules or
        // API startup.
        this.logger.error(
          `Could not register backup schedule ${cfg.id}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    this.logger.log(`Registered ${registered} backup schedule(s) on boot`);
  }

  /**
   * Reconcile the scheduler for a single config with its database row.
   * Called by `BackupsService` after create/update/delete so a flipped
   * enabled flag, an edited cron, or a delete take effect immediately
   * without waiting for the next API restart.
   *
   * Errors are logged and swallowed — the DB write has already
   * committed by the time we run, so a Redis hiccup must not fail the
   * HTTP request; the boot sweep re-asserts. The remove comes first
   * and is deliberately not caught on its own: if it fails we must not
   * upsert, or an edited schedule could exist twice until reboot.
   */
  async reassert(configId: string): Promise<void> {
    try {
      const queue = this.queues.get(QueueNames.backup);
      await queue.removeJobScheduler(this.schedulerIdFor(configId));

      const cfg = await this.prisma.backupConfig.findUnique({
        where: { id: configId },
      });
      if (!cfg || !cfg.enabled) {
        this.logger.log(`Backup schedule ${configId} disabled or removed`);
        return;
      }
      await this.upsert(cfg.id, cfg.cron, cfg.timezone);
    } catch (err) {
      this.logger.error(
        `Could not reassert backup schedule ${configId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  private async upsert(
    configId: string,
    cron: string,
    timezone: string | null,
  ): Promise<void> {
    const queue = this.queues.get(QueueNames.backup);
    const tz = timezone ?? 'Etc/UTC';
    const payload: BackupJob = {
      kind: 'run',
      configId,
      // Scheduler-fired ticks intentionally omit `backupRunId` — the
      // worker mints a `SCHEDULED` `BackupRun` row inline. Manual runs
      // from the UI go through `BackupsService.runNow`, which
      // pre-allocates the row + passes its id so the UI can poll.
    };
    await queue.upsertJobScheduler(
      this.schedulerIdFor(configId),
      { pattern: cron, tz },
      { name: BackupJobNames.run, data: payload },
    );
    this.logger.log(
      `Registered backup schedule ${configId} with cron "${cron}" tz=${tz}`,
    );
  }

  private schedulerIdFor(configId: string): string {
    return `${SCHEDULER_ID_PREFIX}${configId}`;
  }
}
