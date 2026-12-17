import { describe, expect, it } from "vitest";
import {
  DEFAULT_PG_BOSS_SCHEMA,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  DEFAULT_WORKER_CONCURRENCY,
  loadWorkerConfig,
  MAX_PG_BOSS_SCHEMA_BYTES,
} from "../../src/config.ts";

const VALID_URL = "postgresql://stalcraft:super-secret@127.0.0.1:5432/stalcraft";

describe("loadWorkerConfig", () => {
  it("requires a valid DATABASE_URL without leaking it in errors", () => {
    expect(() => loadWorkerConfig({})).toThrow(/DATABASE_URL is not set/);
    expect(() => loadWorkerConfig({ DATABASE_URL: "   " })).toThrow(/DATABASE_URL is not set/);
    expect(() => loadWorkerConfig({ DATABASE_URL: "mysql://user:pass@localhost/db" })).toThrow(
      /postgres:\/\/ or postgresql:\/\//,
    );
    try {
      loadWorkerConfig({ DATABASE_URL: "not a url with super-secret" });
      throw new Error("expected failure");
    } catch (error) {
      expect(String(error)).not.toContain("super-secret");
    }
  });

  it("applies safe defaults and parses explicit flags", () => {
    const defaults = loadWorkerConfig({ DATABASE_URL: VALID_URL });
    expect(defaults).toEqual({
      databaseUrl: VALID_URL,
      pgBossSchema: DEFAULT_PG_BOSS_SCHEMA,
      smokeJobEnabled: false,
      concurrency: DEFAULT_WORKER_CONCURRENCY,
      shutdownTimeoutMs: DEFAULT_SHUTDOWN_TIMEOUT_MS,
    });

    const explicit = loadWorkerConfig({
      DATABASE_URL: VALID_URL,
      WORKER_SMOKE_JOB: " TRUE ",
      WORKER_CONCURRENCY: "3",
      WORKER_SHUTDOWN_TIMEOUT_MS: "2500",
      WORKER_PG_BOSS_SCHEMA: "stalcraft_queue",
    });
    expect(explicit).toEqual({
      databaseUrl: VALID_URL,
      pgBossSchema: "stalcraft_queue",
      smokeJobEnabled: true,
      concurrency: 3,
      shutdownTimeoutMs: 2500,
    });

    expect(
      loadWorkerConfig({ DATABASE_URL: VALID_URL, WORKER_SMOKE_JOB: "false" }).smokeJobEnabled,
    ).toBe(false);
    expect(
      loadWorkerConfig({ DATABASE_URL: VALID_URL, WORKER_SMOKE_JOB: "" }).smokeJobEnabled,
    ).toBe(false);
  });

  it("rejects invalid flags, ranges and schema names", () => {
    expect(() => loadWorkerConfig({ DATABASE_URL: VALID_URL, WORKER_SMOKE_JOB: "yes" })).toThrow(
      /WORKER_SMOKE_JOB/,
    );
    expect(() => loadWorkerConfig({ DATABASE_URL: VALID_URL, WORKER_CONCURRENCY: "0" })).toThrow(
      /WORKER_CONCURRENCY/,
    );
    expect(() => loadWorkerConfig({ DATABASE_URL: VALID_URL, WORKER_CONCURRENCY: "11" })).toThrow(
      /WORKER_CONCURRENCY/,
    );
    expect(() => loadWorkerConfig({ DATABASE_URL: VALID_URL, WORKER_CONCURRENCY: "1.5" })).toThrow(
      /WORKER_CONCURRENCY/,
    );
    expect(() =>
      loadWorkerConfig({ DATABASE_URL: VALID_URL, WORKER_SHUTDOWN_TIMEOUT_MS: "500" }),
    ).toThrow(/WORKER_SHUTDOWN_TIMEOUT_MS/);
    expect(() =>
      loadWorkerConfig({ DATABASE_URL: VALID_URL, WORKER_SHUTDOWN_TIMEOUT_MS: "60001" }),
    ).toThrow(/WORKER_SHUTDOWN_TIMEOUT_MS/);
    expect(() =>
      loadWorkerConfig({ DATABASE_URL: VALID_URL, WORKER_PG_BOSS_SCHEMA: "bad-schema" }),
    ).toThrow(/WORKER_PG_BOSS_SCHEMA/);
  });

  it("accepts a valid schema name and a name of exactly 50 bytes", () => {
    expect(MAX_PG_BOSS_SCHEMA_BYTES).toBe(50);
    expect(DEFAULT_PG_BOSS_SCHEMA).toBe("pgboss");

    const valid = loadWorkerConfig({
      DATABASE_URL: VALID_URL,
      WORKER_PG_BOSS_SCHEMA: "stalcraft_queue",
    });
    expect(valid.pgBossSchema).toBe("stalcraft_queue");

    const exactlyFiftyBytes = "a".repeat(50);
    const boundary = loadWorkerConfig({
      DATABASE_URL: VALID_URL,
      WORKER_PG_BOSS_SCHEMA: exactlyFiftyBytes,
    });
    expect(boundary.pgBossSchema).toBe(exactlyFiftyBytes);
    expect(Buffer.byteLength(boundary.pgBossSchema, "utf8")).toBe(50);
  });

  it("rejects a schema name longer than 50 bytes", () => {
    const tooLong = "a".repeat(51);
    expect(() =>
      loadWorkerConfig({ DATABASE_URL: VALID_URL, WORKER_PG_BOSS_SCHEMA: tooLong }),
    ).toThrow(/WORKER_PG_BOSS_SCHEMA/);
    expect(() =>
      loadWorkerConfig({ DATABASE_URL: VALID_URL, WORKER_PG_BOSS_SCHEMA: tooLong }),
    ).toThrow(/50 bytes/);
  });

  it("rejects invalid schema formats without echoing secrets", () => {
    for (const bad of ["bad-schema", "1schema", "schema name", "schema;drop", "схема"]) {
      try {
        loadWorkerConfig({ DATABASE_URL: VALID_URL, WORKER_PG_BOSS_SCHEMA: bad });
        throw new Error("expected failure");
      } catch (error) {
        expect(String(error)).toMatch(/WORKER_PG_BOSS_SCHEMA/);
        expect(String(error)).not.toContain("super-secret");
      }
    }
  });
});
