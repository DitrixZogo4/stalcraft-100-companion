import type { DbClient } from "@stalcraft/db/client";
import type { PgBoss, Schedule } from "pg-boss";
import { describe, expect, it, vi } from "vitest";
import { createLogger } from "../../src/logger.ts";
import { createMonitorScheduler } from "../../src/scheduler.ts";

const NEXT_RUN = new Date("2026-12-17T12:05:00.000Z");

interface MonitorRow {
  monitor_job_id: string;
  source_id: string;
  schedule_cron: string;
  is_enabled: boolean;
  config: unknown;
  source_is_active: boolean;
  source_fetch_config: unknown;
  next_run_at: Date | null;
}

function row(overrides: Partial<MonitorRow> & { monitor_job_id: string }): MonitorRow {
  return {
    source_id: "01890000-0000-7000-8000-000000000010",
    schedule_cron: "*/5 * * * *",
    is_enabled: true,
    config: {},
    source_is_active: true,
    source_fetch_config: {},
    next_run_at: null,
    ...overrides,
  };
}

function createHarness(rows: MonitorRow[]) {
  const updates: Array<{ id: string; nextRunAt: Date | null }> = [];
  const connection = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      const normalized = sql.trim().toLowerCase();
      if (normalized === "begin" || normalized === "commit" || normalized === "rollback") {
        return { rows: [] };
      }
      if (normalized.startsWith("select pg_advisory_xact_lock")) {
        return { rows: [] };
      }
      if (normalized.includes("from monitor_jobs mj")) {
        return { rows };
      }
      if (normalized.startsWith("update monitor_jobs set next_run_at")) {
        updates.push({ id: String(params?.[0]), nextRunAt: (params?.[1] as Date | null) ?? null });
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL in scheduler fake: ${sql}`);
    }),
    release: vi.fn(),
  };
  const client = {
    pool: { connect: vi.fn(async () => connection) },
  } as unknown as DbClient;

  const schedules = new Map<string, Schedule>();
  const boss = {
    getSchedules: vi.fn(async () => [...schedules.values()]),
    schedule: vi.fn(
      async (
        name: string,
        cron: string,
        data?: object | null,
        options?: { key?: string; tz?: string },
      ) => {
        const key = options?.key ?? "";
        schedules.set(key, {
          name,
          key,
          kind: "cron",
          cron,
          timezone: options?.tz ?? "UTC",
          ...(data ? { data } : {}),
          createdOn: new Date(0),
          updatedOn: new Date(0),
          lastJobId: null,
        });
      },
    ),
    unschedule: vi.fn(async (_name: string, key?: string) => {
      schedules.delete(key ?? "");
    }),
    previewSchedule: vi.fn((cron: string) => {
      if (cron === "not a cron") {
        throw new Error("Invalid cron expression");
      }
      return [NEXT_RUN];
    }),
  } as unknown as PgBoss;

  const logs: Array<Record<string, unknown>> = [];
  const logger = createLogger({
    service: "test",
    sink: (line) => logs.push(JSON.parse(line) as Record<string, unknown>),
  });
  const scheduler = createMonitorScheduler({
    client,
    boss,
    logger,
    now: () => new Date("2026-12-17T12:00:00.000Z"),
  });
  return { scheduler, boss, schedules, updates, logs, connection };
}

describe("monitor scheduler sync (pg-boss schedules reconciled with monitor_jobs)", () => {
  it("schedules enabled jobs with timezone and skips disabled, manual and invalid ones", async () => {
    const rows = [
      row({ monitor_job_id: "job-utc" }),
      row({
        monitor_job_id: "job-msk",
        schedule_cron: "0 9 * * *",
        config: { timezone: "Europe/Moscow", timeoutMs: 5000 },
      }),
      row({ monitor_job_id: "job-disabled", is_enabled: false }),
      row({ monitor_job_id: "job-manual", source_fetch_config: { manual: true } }),
      row({ monitor_job_id: "job-inactive-source", source_is_active: false }),
      row({ monitor_job_id: "job-bad-tz", config: { timezone: "Not/AZone" } }),
      row({ monitor_job_id: "job-bad-cron", schedule_cron: "not a cron" }),
    ];
    const harness = createHarness(rows);
    const summary = await harness.scheduler.sync();

    expect(summary).toEqual({
      scheduled: 2,
      updated: 0,
      unscheduled: 0,
      unchanged: 0,
      skipped: 3,
      invalid: 2,
    });
    expect([...harness.schedules.keys()].sort()).toEqual(["job-msk", "job-utc"]);
    expect(harness.schedules.get("job-utc")?.timezone).toBe("UTC");
    expect(harness.schedules.get("job-utc")?.cron).toBe("*/5 * * * *");
    expect(harness.schedules.get("job-utc")?.data).toEqual({
      monitorJobId: "job-utc",
      sourceId: "01890000-0000-7000-8000-000000000010",
    });
    expect(harness.schedules.get("job-msk")?.timezone).toBe("Europe/Moscow");
    expect(harness.boss.schedule).toHaveBeenCalledWith(
      "source_monitor",
      "0 9 * * *",
      { monitorJobId: "job-msk", sourceId: "01890000-0000-7000-8000-000000000010" },
      { key: "job-msk", tz: "Europe/Moscow", missed: "skip", precision: "minute" },
    );
    expect(harness.boss.previewSchedule).toHaveBeenCalledWith("0 9 * * *", {
      tz: "Europe/Moscow",
      count: 1,
    });
    // Only rows whose next_run_at actually changes are updated.
    expect(harness.updates).toEqual([
      { id: "job-utc", nextRunAt: NEXT_RUN },
      { id: "job-msk", nextRunAt: NEXT_RUN },
    ]);
    const invalidEvents = harness.logs.filter((entry) => entry.event === "schedule_invalid");
    expect(invalidEvents).toHaveLength(2);
    expect(invalidEvents.map((entry) => entry.monitorJobId).sort()).toEqual([
      "job-bad-cron",
      "job-bad-tz",
    ]);
    expect(harness.connection.release).toHaveBeenCalledTimes(1);
  });

  it("is idempotent: a repeated sync does not rewrite unchanged schedules or create duplicates", async () => {
    const rows = [row({ monitor_job_id: "job-1", next_run_at: NEXT_RUN })];
    const harness = createHarness(rows);
    await harness.scheduler.sync();
    expect(harness.boss.schedule).toHaveBeenCalledTimes(1);
    // next_run_at is already equal to the computed occurrence: no UPDATE needed.
    expect(harness.updates).toEqual([]);

    const second = await harness.scheduler.sync();
    expect(second).toEqual({
      scheduled: 0,
      updated: 0,
      unscheduled: 0,
      unchanged: 1,
      skipped: 0,
      invalid: 0,
    });
    expect(harness.boss.schedule).toHaveBeenCalledTimes(1);
    expect(harness.schedules.size).toBe(1);
    expect(harness.updates).toEqual([]);
  });

  it("updates a changed cron/timezone and removes stale schedules", async () => {
    const harness = createHarness([row({ monitor_job_id: "job-1", schedule_cron: "*/5 * * * *" })]);
    await harness.scheduler.sync();
    expect(harness.schedules.get("job-1")?.cron).toBe("*/5 * * * *");

    // Simulate a stale schedule that no longer has a monitor job row.
    harness.schedules.set("job-stale", {
      name: "source_monitor",
      key: "job-stale",
      kind: "cron",
      cron: "0 * * * *",
      timezone: "UTC",
      createdOn: new Date(0),
      updatedOn: new Date(0),
      lastJobId: null,
    });

    // Change cron + timezone on the existing job.
    const rows = [
      row({
        monitor_job_id: "job-1",
        schedule_cron: "0 3 * * *",
        config: { timezone: "Europe/Moscow" },
      }),
    ];
    const connection = harness.connection;
    connection.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      const normalized = sql.trim().toLowerCase();
      if (normalized === "begin" || normalized === "commit" || normalized === "rollback") {
        return { rows: [] };
      }
      if (normalized.startsWith("select pg_advisory_xact_lock")) {
        return { rows: [] };
      }
      if (normalized.includes("from monitor_jobs mj")) {
        return { rows };
      }
      if (normalized.startsWith("update monitor_jobs set next_run_at")) {
        harness.updates.push({
          id: String(params?.[0]),
          nextRunAt: (params?.[1] as Date | null) ?? null,
        });
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL in scheduler fake: ${sql}`);
    });

    const summary = await harness.scheduler.sync();
    expect(summary).toMatchObject({ scheduled: 0, updated: 1, unscheduled: 1, unchanged: 0 });
    expect(harness.schedules.has("job-stale")).toBe(false);
    expect(harness.boss.unschedule).toHaveBeenCalledWith("source_monitor", "job-stale");
    expect(harness.schedules.get("job-1")?.cron).toBe("0 3 * * *");
    expect(harness.schedules.get("job-1")?.timezone).toBe("Europe/Moscow");
    expect(harness.schedules.size).toBe(1);
  });

  it("rolls back and releases the connection when pg-boss fails", async () => {
    const harness = createHarness([row({ monitor_job_id: "job-1" })]);
    (harness.boss.schedule as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("pg-boss unavailable"),
    );
    await expect(harness.scheduler.sync()).rejects.toThrow(/pg-boss unavailable/);
    const sql = harness.connection.query.mock.calls.map((call) => String(call[0]).toLowerCase());
    expect(sql.some((statement) => statement === "rollback")).toBe(true);
    expect(sql.some((statement) => statement === "commit")).toBe(false);
    expect(harness.connection.release).toHaveBeenCalledTimes(1);
  });
});
