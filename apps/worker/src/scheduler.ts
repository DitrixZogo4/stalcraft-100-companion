import type { DbClient } from "@stalcraft/db/client";
import type { PgBoss, Schedule } from "pg-boss";
import { sanitizeErrorMessage } from "./errors.ts";
import type { Logger } from "./logger.ts";
import { buildMonitorFetchConfig, extractScheduleTimezone } from "./monitor-config.ts";
import { SOURCE_MONITOR_QUEUE } from "./queues.ts";

export interface ScheduleSyncSummary {
  /** Newly created pg-boss schedules. */
  readonly scheduled: number;
  /** Existing schedules whose cron/timezone/data changed. */
  readonly updated: number;
  /** Stale schedules removed (disabled, deleted or invalid monitor jobs). */
  readonly unscheduled: number;
  /** Unchanged schedules left untouched (idempotent sync). */
  readonly unchanged: number;
  /** Disabled/manual/inactive monitor jobs intentionally not scheduled. */
  readonly skipped: number;
  /** Monitor jobs with invalid cron/timezone/fetch config; logged and not scheduled. */
  readonly invalid: number;
}

export interface WorkerScheduler {
  sync(): Promise<ScheduleSyncSummary>;
}

export interface MonitorSchedulerDeps {
  readonly client: DbClient;
  readonly boss: PgBoss;
  readonly logger: Logger;
  readonly now?: () => Date;
}

interface MonitorRow {
  readonly monitor_job_id: string;
  readonly source_id: string;
  readonly schedule_cron: string;
  readonly is_enabled: boolean;
  readonly config: unknown;
  readonly source_is_active: boolean;
  readonly source_fetch_config: unknown;
  readonly next_run_at: Date | null;
}

function sameScheduleData(
  data: unknown,
  expected: { monitorJobId: string; sourceId: string },
): boolean {
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return false;
  }
  const record = data as Record<string, unknown>;
  return record.monitorJobId === expected.monitorJobId && record.sourceId === expected.sourceId;
}

function sameInstant(a: Date | null, b: Date | null): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return a.getTime() === b.getTime();
}

/**
 * Reconciles pg-boss cron schedules with the `monitor_jobs` table.
 *
 * - The database is the single source of truth: after a restart or on a second
 *   worker instance the schedules are restored from `monitor_jobs` rows.
 * - The whole sync runs inside one transaction holding a PostgreSQL advisory
 *   lock, so concurrent workers cannot race each other.
 * - `boss.schedule()` upserts on `(name, key)` with `key = monitor_jobs.id`,
 *   so repeated syncs never create duplicate schedules.
 * - Disabled, inactive or manual-observation monitor jobs are never scheduled;
 *   stale pg-boss schedules are removed with `boss.unschedule()`.
 * - Invalid per-job configuration is logged and skipped without breaking the
 *   other monitor jobs.
 */
export function createMonitorScheduler(deps: MonitorSchedulerDeps): WorkerScheduler {
  const { client, boss, logger } = deps;

  return {
    async sync(): Promise<ScheduleSyncSummary> {
      const connection = await client.pool.connect();
      let scheduled = 0;
      let updated = 0;
      let unscheduled = 0;
      let unchanged = 0;
      let skipped = 0;
      let invalid = 0;
      try {
        await connection.query("begin");
        await connection.query(
          "select pg_advisory_xact_lock(hashtext('stalcraft'), hashtext('source_monitor_schedules'))",
        );

        const rowsResult = await connection.query<MonitorRow>(
          `select mj.id as monitor_job_id,
                  mj.source_id,
                  mj.schedule_cron,
                  mj.is_enabled,
                  mj.config,
                  s.is_active as source_is_active,
                  s.fetch_config as source_fetch_config,
                  mj.next_run_at
             from monitor_jobs mj
             join sources s on s.id = mj.source_id
            order by mj.created_at asc, mj.id asc`,
        );

        const existing = await boss.getSchedules(SOURCE_MONITOR_QUEUE);
        const existingByKey = new Map<string, Schedule>();
        for (const schedule of existing) {
          existingByKey.set(schedule.key, schedule);
        }
        const desiredKeys = new Set<string>();

        for (const row of rowsResult.rows) {
          const monitorJobId = row.monitor_job_id;
          const sourceId = row.source_id;
          let nextRunAt: Date | null = null;
          let schedulable = true;
          let timezone = "UTC";
          let cron = "";

          if (!row.is_enabled || !row.source_is_active) {
            schedulable = false;
            skipped += 1;
          }

          if (schedulable) {
            try {
              timezone = extractScheduleTimezone(row.config);
              const fetchConfig = buildMonitorFetchConfig(row.source_fetch_config, row.config);
              if (fetchConfig.manual) {
                // manual_owner_observation is never polled over HTTP and never scheduled.
                schedulable = false;
                skipped += 1;
              } else {
                cron = row.schedule_cron.trim();
                if (cron.length === 0) {
                  throw new Error("schedule_cron is empty.");
                }
                const preview = boss.previewSchedule(cron, { tz: timezone, count: 1 });
                nextRunAt = preview[0] ?? null;
              }
            } catch (error) {
              invalid += 1;
              schedulable = false;
              nextRunAt = null;
              logger.error("schedule_invalid", {
                monitorJobId,
                sourceId,
                error: sanitizeErrorMessage(error),
              });
            }
          }

          if (schedulable) {
            const data = { monitorJobId, sourceId };
            const previous = existingByKey.get(monitorJobId);
            const needsWrite =
              !previous ||
              previous.cron !== cron ||
              previous.timezone !== timezone ||
              !sameScheduleData(previous.data, data);
            if (needsWrite) {
              // Infrastructure errors from pg-boss propagate and roll the sync back.
              await boss.schedule(SOURCE_MONITOR_QUEUE, cron, data, {
                key: monitorJobId,
                tz: timezone,
                missed: "skip",
                precision: "minute",
              });
              if (previous) {
                updated += 1;
              } else {
                scheduled += 1;
              }
            } else {
              unchanged += 1;
            }
            desiredKeys.add(monitorJobId);
          }

          if (!sameInstant(row.next_run_at, nextRunAt)) {
            await connection.query(
              "update monitor_jobs set next_run_at = $2, updated_at = $3 where id = $1",
              [monitorJobId, nextRunAt, deps.now?.() ?? new Date()],
            );
          }
        }

        for (const schedule of existing) {
          if (!desiredKeys.has(schedule.key)) {
            await boss.unschedule(SOURCE_MONITOR_QUEUE, schedule.key);
            unscheduled += 1;
          }
        }

        await connection.query("commit");
      } catch (error) {
        try {
          await connection.query("rollback");
        } catch {
          // Preserve the original error; the connection is released below.
        }
        throw error;
      } finally {
        connection.release();
      }

      return { scheduled, updated, unscheduled, unchanged, skipped, invalid };
    },
  };
}
