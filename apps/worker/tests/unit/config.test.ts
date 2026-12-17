import { describe, expect, it } from "vitest";
import {
  DEFAULT_PG_BOSS_SCHEMA,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  DEFAULT_WORKER_CONCURRENCY,
  loadS3Config,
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
      s3: null,
      backupRestoreMaintenanceUrl: null,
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
      s3: null,
      backupRestoreMaintenanceUrl: null,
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

  it("parses BACKUP_RESTORE_MAINTENANCE_URL and rejects invalid values without echoing secrets", () => {
    expect(loadWorkerConfig({ DATABASE_URL: VALID_URL }).backupRestoreMaintenanceUrl).toBeNull();
    expect(
      loadWorkerConfig({ DATABASE_URL: VALID_URL, BACKUP_RESTORE_MAINTENANCE_URL: "   " })
        .backupRestoreMaintenanceUrl,
    ).toBeNull();
    const maintenance = "postgresql://maintenance:super-secret@127.0.0.1:5432/postgres";
    expect(
      loadWorkerConfig({
        DATABASE_URL: VALID_URL,
        BACKUP_RESTORE_MAINTENANCE_URL: maintenance,
      }).backupRestoreMaintenanceUrl,
    ).toBe(maintenance);
    for (const bad of [
      "mysql://user:super-secret@localhost/db",
      "not a url super-secret",
      "postgresql://user:super-secret@localhost:5432/",
    ]) {
      try {
        loadWorkerConfig({ DATABASE_URL: VALID_URL, BACKUP_RESTORE_MAINTENANCE_URL: bad });
        throw new Error("expected failure");
      } catch (error) {
        expect(String(error)).toMatch(/BACKUP_RESTORE_MAINTENANCE_URL/);
        expect(String(error)).not.toContain("super-secret");
      }
    }
  });

  it("returns null S3 config when S3_* variables are absent", () => {
    expect(loadS3Config({})).toBeNull();
    expect(loadWorkerConfig({ DATABASE_URL: VALID_URL }).s3).toBeNull();
  });

  it("parses S3/MinIO settings with defaults and explicit flags", () => {
    const defaults = loadS3Config({
      S3_ENDPOINT: "http://minio:9000/",
      S3_BUCKET: "stalcraft-snapshots",
      S3_ACCESS_KEY_ID: "access-key",
      S3_SECRET_ACCESS_KEY: "very-secret-s3-key",
    });
    expect(defaults).toEqual({
      endpoint: "http://minio:9000",
      region: "us-east-1",
      bucket: "stalcraft-snapshots",
      accessKeyId: "access-key",
      secretAccessKey: "very-secret-s3-key",
      forcePathStyle: true,
      timeoutMs: 15_000,
    });

    const explicit = loadS3Config({
      S3_ENDPOINT: "https://s3.example.test/base/",
      S3_REGION: "eu-central-1",
      S3_BUCKET: "snapshots-bucket",
      S3_ACCESS_KEY_ID: "access-key",
      S3_SECRET_ACCESS_KEY: "very-secret-s3-key",
      S3_FORCE_PATH_STYLE: "false",
      S3_TIMEOUT_MS: "2500",
    });
    expect(explicit).toMatchObject({
      endpoint: "https://s3.example.test/base",
      region: "eu-central-1",
      forcePathStyle: false,
      timeoutMs: 2500,
    });
  });

  it("rejects partial or invalid S3 settings without echoing secrets", () => {
    const secret = "very-secret-s3-key";
    const base = {
      S3_ENDPOINT: "http://minio:9000",
      S3_BUCKET: "stalcraft-snapshots",
      S3_ACCESS_KEY_ID: "access-key",
      S3_SECRET_ACCESS_KEY: secret,
    };
    const cases: Array<[Record<string, string>, RegExp]> = [
      [{ S3_ENDPOINT: base.S3_ENDPOINT }, /S3_BUCKET/],
      [{ S3_BUCKET: base.S3_BUCKET }, /S3_ENDPOINT/],
      [{ ...base, S3_ENDPOINT: "ftp://minio:9000" }, /S3_ENDPOINT/],
      [{ ...base, S3_ENDPOINT: "http://user:pass@minio:9000" }, /credentials/],
      [{ ...base, S3_ENDPOINT: "not a url" }, /S3_ENDPOINT/],
      [{ ...base, S3_BUCKET: "Bad_Bucket" }, /S3_BUCKET/],
      [{ ...base, S3_REGION: "Bad Region!" }, /S3_REGION/],
      [{ ...base, S3_FORCE_PATH_STYLE: "maybe" }, /S3_FORCE_PATH_STYLE/],
      [{ ...base, S3_TIMEOUT_MS: "100" }, /S3_TIMEOUT_MS/],
      [{ ...base, S3_ACCESS_KEY_ID: "" }, /S3_ACCESS_KEY_ID/],
      [{ ...base, S3_SECRET_ACCESS_KEY: "" }, /S3_SECRET_ACCESS_KEY/],
    ];
    for (const [env, pattern] of cases) {
      try {
        loadS3Config(env);
        throw new Error("expected failure");
      } catch (error) {
        expect(String(error)).toMatch(pattern);
        expect(String(error)).not.toContain(secret);
      }
    }
  });
});
