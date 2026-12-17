import { describe, expect, it } from "vitest";
import { createLogger } from "../../src/logger.ts";
import { normalizeStats } from "../../src/run-job.ts";
import { parseWorkerSmokeJobData } from "../../src/worker-smoke.ts";

describe("worker logger", () => {
  it("writes structured JSON records for info, warn and error", () => {
    const lines: Array<{ line: string; level: string }> = [];
    const logger = createLogger({
      service: "stalcraft-worker",
      now: () => new Date("2026-12-17T10:00:00.000Z"),
      sink: (line, level) => lines.push({ line, level }),
    });

    logger.info("startup", { queues: ["worker_smoke"] });
    logger.warn("pgboss_warning", { message: "slow query" });
    logger.error("job_failed", { error: "boom" });

    expect(lines.map((entry) => entry.level)).toEqual(["info", "warn", "error"]);
    expect(JSON.parse(lines[0]!.line)).toEqual({
      service: "stalcraft-worker",
      event: "startup",
      timestamp: "2026-12-17T10:00:00.000Z",
      queues: ["worker_smoke"],
    });
    expect(JSON.parse(lines[2]!.line)).toMatchObject({
      service: "stalcraft-worker",
      event: "job_failed",
      error: "boom",
    });
  });
});

describe("worker_smoke payload validation", () => {
  it("accepts a valid payload", () => {
    const data = parseWorkerSmokeJobData({
      source: "startup_smoke",
      requestedAt: "2026-12-17T10:00:00.000Z",
    });
    expect(data).toEqual({ source: "startup_smoke", requestedAt: "2026-12-17T10:00:00.000Z" });
  });

  it("rejects invalid payloads with safe messages", () => {
    expect(() => parseWorkerSmokeJobData(null)).toThrow(/must be an object/);
    expect(() => parseWorkerSmokeJobData([])).toThrow(/must be an object/);
    expect(() =>
      parseWorkerSmokeJobData({ source: "", requestedAt: "2026-12-17T10:00:00Z" }),
    ).toThrow(/payload\.source/);
    expect(() =>
      parseWorkerSmokeJobData({ source: "x".repeat(65), requestedAt: "2026-12-17T10:00:00Z" }),
    ).toThrow(/payload\.source/);
    expect(() => parseWorkerSmokeJobData({ source: "smoke", requestedAt: "not-a-date" })).toThrow(
      /payload\.requestedAt/,
    );
    expect(() => parseWorkerSmokeJobData({ source: "smoke" })).toThrow(/payload\.requestedAt/);
  });
});

describe("normalizeStats", () => {
  it("merges extra fields and keeps only JSON-serializable values", () => {
    expect(normalizeStats({ smoke: true }, { attempt: 1, durationMs: 12 })).toEqual({
      smoke: true,
      attempt: 1,
      durationMs: 12,
    });
    expect(normalizeStats({ bad: 10n }, { attempt: 2 })).toEqual({ attempt: 2 });
  });
});
