import { describe, expect, it } from "vitest";
import {
  JOB_RUN_STATUS_LABELS,
  JOB_RUN_STATUS_TONES,
  JOB_TYPE_LABELS,
  SOURCE_TYPE_LABELS,
  buildMonitoringHref,
  formatDateTime,
  formatDuration,
  formatJobRunStatus,
  formatJobType,
  formatSourceType,
  formatStats,
  formatTier,
  paginationWindow,
} from "../../lib/monitoring/format.ts";

describe("monitoring formatting helpers (unit)", () => {
  it("formats ISO timestamps in deterministic UTC and handles missing values", () => {
    expect(formatDateTime("2026-03-15T12:34:56.000Z")).toBe("15.03.2026, 12:34:56 UTC");
    expect(formatDateTime("2026-01-02T03:04:05.000Z")).toBe("02.01.2026, 03:04:05 UTC");
    expect(formatDateTime(null)).toBe("—");
    expect(formatDateTime(undefined)).toBe("—");
    expect(formatDateTime("")).toBe("—");
    expect(formatDateTime("not-a-date")).toBe("—");
  });

  it("formats durations across units and returns a dash for unknown values", () => {
    expect(formatDuration(0)).toBe("0 мс");
    expect(formatDuration(450)).toBe("450 мс");
    expect(formatDuration(1000)).toBe("1,0 с");
    expect(formatDuration(1250)).toBe("1,3 с");
    expect(formatDuration(59_400)).toBe("59,4 с");
    expect(formatDuration(60_000)).toBe("1 мин 0 с");
    expect(formatDuration(125_000)).toBe("2 мин 5 с");
    expect(formatDuration(3_600_000)).toBe("1 ч 0 мин");
    expect(formatDuration(5_460_000)).toBe("1 ч 31 мин");
    expect(formatDuration(null)).toBe("—");
    expect(formatDuration(undefined)).toBe("—");
    expect(formatDuration(-1)).toBe("—");
    expect(formatDuration(Number.NaN)).toBe("—");
  });

  it("exposes Russian labels for statuses, job types, source types and tiers", () => {
    expect(Object.keys(JOB_RUN_STATUS_LABELS).sort()).toEqual([
      "error",
      "ok",
      "running",
      "skipped",
    ]);
    expect(formatJobRunStatus("running")).toBe("Выполняется");
    expect(formatJobRunStatus("ok")).toBe("Успешно");
    expect(formatJobRunStatus("error")).toBe("Ошибка");
    expect(formatJobRunStatus("skipped")).toBe("Пропущено");
    expect(JOB_RUN_STATUS_TONES.error).toBe("badge-error");
    expect(JOB_RUN_STATUS_TONES.skipped).not.toBe(JOB_RUN_STATUS_TONES.error);
    expect(formatJobType("source_monitor")).toBe("Опрос источника");
    expect(formatJobType("change_detect")).toBe("Обнаружение изменений");
    expect(formatJobType("impact_analyze")).toBe("Анализ влияния");
    expect(Object.keys(JOB_TYPE_LABELS)).toHaveLength(8);
    expect(formatSourceType("owner_observation")).toBe("Наблюдение владельца");
    expect(Object.keys(SOURCE_TYPE_LABELS)).toHaveLength(9);
    expect(formatTier(0)).toBe("S0");
    expect(formatTier(3)).toBe("S3");
  });

  it("turns allow-listed stats into labelled chips in a stable order", () => {
    expect(formatStats({})).toEqual([]);
    expect(
      formatStats({
        attempt: 2,
        skipped: false,
        reason: "manual_source",
        httpStatus: 200,
      }),
    ).toEqual([
      { key: "attempt", label: "Попытка", value: "2" },
      { key: "httpStatus", label: "HTTP-статус", value: "200" },
      { key: "skipped", label: "Пропущено", value: "нет" },
      { key: "reason", label: "Причина", value: "manual_source" },
    ]);
    expect(formatStats({ skipped: true })).toEqual([
      { key: "skipped", label: "Пропущено", value: "да" },
    ]);
  });

  it("builds monitoring hrefs preserving filters and pagination", () => {
    const base = {
      status: null,
      jobType: null,
      sourceId: null,
      from: null,
      to: null,
      page: 1,
      pageSize: 20,
    };
    expect(buildMonitoringHref(base)).toBe("/monitoring#history");
    expect(buildMonitoringHref(base, { page: 2 })).toBe("/monitoring?page=2#history");
    expect(
      buildMonitoringHref(
        {
          status: "error",
          jobType: "source_monitor",
          sourceId: "0199f0a0-0000-7000-8000-000000000001",
          from: "2026-03-01",
          to: "2026-03-15",
          page: 3,
          pageSize: 50,
        },
        { page: 4 },
      ),
    ).toBe(
      "/monitoring?status=error&jobType=source_monitor&sourceId=0199f0a0-0000-7000-8000-000000000001&from=2026-03-01&to=2026-03-15&page=4&pageSize=50#history",
    );
    // Default page size is omitted; page 1 is omitted.
    expect(
      buildMonitoringHref({ ...base, status: "skipped", page: 2, pageSize: 20 }, { page: 1 }),
    ).toBe("/monitoring?status=skipped#history");
  });

  it("computes a bounded page window", () => {
    expect(paginationWindow(1, 0)).toEqual([]);
    expect(paginationWindow(1, 1)).toEqual([1]);
    expect(paginationWindow(1, 3)).toEqual([1, 2, 3]);
    expect(paginationWindow(3, 10)).toEqual([1, 2, 3, 4, 5]);
    expect(paginationWindow(6, 10)).toEqual([4, 5, 6, 7, 8]);
    expect(paginationWindow(10, 10)).toEqual([6, 7, 8, 9, 10]);
    expect(paginationWindow(99, 10)).toEqual([6, 7, 8, 9, 10]);
    expect(paginationWindow(0, 10)).toEqual([1, 2, 3, 4, 5]);
  });
});
