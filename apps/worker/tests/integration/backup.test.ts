import { closeDbClient, type DbClient } from "@stalcraft/db/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dumpDatabase, restoreDatabaseBackup } from "../../src/backup-db.ts";
import { PermanentBackupError } from "../../src/backup-errors.ts";
import {
  parseDbBackup,
  parseStorageManifest,
  sha256Hex,
  storageObjectCopyKey,
} from "../../src/backup-format.ts";
import {
  runDbBackup,
  runStorageBackup,
  runStorageRestore,
  runVerifyRestore,
  type BackupRunnerDeps,
} from "../../src/backup-runner.ts";
import { loadWorkerConfig } from "../../src/config.ts";
import { runBackupVerifyCli } from "../../src/scripts/backup-verify.ts";
import { createS3BackupStorage, type BackupStorage } from "../../src/s3.ts";
import { createWorker } from "../../src/worker.ts";
import {
  createCapturingLogger,
  createTestClient,
  dropPgBossSchema,
  getTestDatabaseUrl,
  resetWorkerTestDatabase,
  waitFor,
} from "../helpers.ts";
import { insertTestSource, startFakeS3Server, type FakeS3Server } from "./support.ts";

const S3_SECRET = "test-secret-key-do-not-leak";
const S3_ACCESS_KEY = "test-access-key";

interface BackupRunRecord {
  [key: string]: unknown;
  id: string;
  backup_type: string;
  job_run_id: string | null;
  started_at: Date;
  finished_at: Date | null;
  status: string;
  object_key: string | null;
  size_bytes: string | number | null;
  checksum: string | null;
  note: string | null;
}

interface JobRunRecord {
  [key: string]: unknown;
  id: string;
  job_type: string;
  monitor_job_id: string | null;
  queue_job_id: string | null;
  started_at: Date;
  finished_at: Date | null;
  status: string;
  stats: Record<string, unknown>;
  error: string | null;
}

describe("T-802 PostgreSQL and S3 backups, restore verification and backup-verify CLI", () => {
  let client: DbClient;
  let testDatabaseUrl: string;
  let fakeS3: FakeS3Server;
  let storage: BackupStorage;
  let { logger, logs } = createCapturingLogger();

  async function q<T extends Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> {
    const result = await client.pool.query<T>(text, params);
    return result.rows;
  }

  async function q1<T extends Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<T> {
    const rows = await q<T>(text, params);
    const row = rows[0];
    if (!row) {
      throw new Error(`Expected a row for query: ${text}`);
    }
    return row;
  }

  function runnerDeps(): BackupRunnerDeps {
    return {
      client,
      storage,
      bucket: fakeS3.bucket,
      databaseUrl: testDatabaseUrl,
      logger,
    };
  }

  function seedObject(key: string, value: string | Buffer): void {
    fakeS3.objects.set(key, typeof value === "string" ? Buffer.from(value, "utf8") : value);
  }

  async function tableFingerprint(table: string): Promise<{ count: number; checksum: string }> {
    // Use the same deterministic text rendering settings as the dump so the
    // fingerprint does not depend on which pooled connection happens to serve
    // the query (local timezone / DateStyle differ between sessions).
    const connection = await client.pool.connect();
    try {
      await connection.query("SET TIME ZONE 'UTC'");
      await connection.query("SET DateStyle TO 'ISO, MDY'");
      await connection.query("SET IntervalStyle TO 'postgres'");
      await connection.query("SET bytea_output TO 'hex'");
      const result = await connection.query<{ cnt: string; checksum: string }>(
        `select count(*)::text as cnt, coalesce(md5(string_agg(x::text, '' order by x::text)), '') as checksum from "${table}" x`,
      );
      const row = result.rows[0];
      if (!row) {
        throw new Error(`Expected a fingerprint row for table ${table}`);
      }
      return { count: Number(row.cnt), checksum: row.checksum };
    } finally {
      connection.release();
    }
  }

  async function workingDbFingerprint(): Promise<
    Record<string, { count: number; checksum: string }>
  > {
    return {
      sources: await tableFingerprint("sources"),
      monitor_jobs: await tableFingerprint("monitor_jobs"),
      source_snapshots: await tableFingerprint("source_snapshots"),
    };
  }

  async function temporaryDatabases(): Promise<string[]> {
    const rows = await q<{ datname: string }>(
      "select datname from pg_database where datname like 'stalcraft_restore_%' order by datname",
    );
    return rows.map((row) => row.datname);
  }

  async function backupRuns(type?: string): Promise<BackupRunRecord[]> {
    return type
      ? q<BackupRunRecord>(
          "select * from backup_runs where backup_type = $1 order by started_at asc, id asc",
          [type],
        )
      : q<BackupRunRecord>("select * from backup_runs order by started_at asc, id asc");
  }

  function expectNoSecrets(text: string | null | undefined): void {
    const value = text ?? "";
    expect(value).not.toContain(S3_SECRET);
    expect(value).not.toContain(S3_ACCESS_KEY);
    expect(value).not.toMatch(/postgresql?:\/\/[^\s"]*:[^\s"@]*@/);
  }

  function expectNoSecretsInLogs(entries: ReadonlyArray<{ line: string }>): void {
    for (const entry of entries) {
      expectNoSecrets(entry.line);
    }
  }

  function workerEnv(): NodeJS.ProcessEnv {
    return {
      DATABASE_URL: testDatabaseUrl,
      WORKER_SHUTDOWN_TIMEOUT_MS: "5000",
      S3_ENDPOINT: fakeS3.endpoint,
      S3_BUCKET: fakeS3.bucket,
      S3_ACCESS_KEY_ID: S3_ACCESS_KEY,
      S3_SECRET_ACCESS_KEY: S3_SECRET,
      S3_FORCE_PATH_STYLE: "true",
      S3_REGION: "us-east-1",
    };
  }

  beforeAll(async () => {
    testDatabaseUrl = getTestDatabaseUrl();
    client = await createTestClient();
    await resetWorkerTestDatabase(client);
    fakeS3 = await startFakeS3Server();
    storage = createS3BackupStorage({
      endpoint: fakeS3.endpoint,
      region: "us-east-1",
      bucket: fakeS3.bucket,
      accessKeyId: S3_ACCESS_KEY,
      secretAccessKey: S3_SECRET,
      forcePathStyle: true,
      timeoutMs: 10_000,
    });
  });

  afterAll(async () => {
    await dropPgBossSchema(client);
    await fakeS3.close();
    await closeDbClient(client);
  });

  beforeEach(async () => {
    // Migration 0019 blocks TRUNCATE of sources; this test-only cleanup
    // temporarily disables that guard for the fixture reset.
    await client.pool.query('ALTER TABLE sources DISABLE TRIGGER "sources_no_truncate_trg"');
    try {
      await q("truncate table backup_runs, job_runs, monitor_jobs, sources cascade");
    } finally {
      await client.pool.query('ALTER TABLE sources ENABLE TRIGGER "sources_no_truncate_trg"');
    }
    await dropPgBossSchema(client);
    fakeS3.clear();
    ({ logger, logs } = createCapturingLogger());
  });

  it("creates a PostgreSQL backup, proves restore from the latest backup into an isolated temporary database and keeps the working DB unchanged", async () => {
    const source = await insertTestSource(client, {
      code: "t802_fixture",
      url: "https://fixture.invalid/feed",
      isEnabled: false,
    });
    seedObject("source-snapshots/fixture/a.raw", "T-802 snapshot A");

    const dbResult = await runDbBackup(runnerDeps());
    const dbStats = dbResult.stats;
    expect(dbStats).toMatchObject({
      kind: "db_backup",
      tables: 67,
      serverVersion: expect.any(String),
    });
    const dbBackupRunId = dbStats.backupRunId as string;
    const dbObjectKey = dbStats.backupObjectKey as string;
    expect(dbObjectKey).toMatch(new RegExp(`^backups/db/.+-${dbBackupRunId}\\.json$`));

    const dbRuns = await backupRuns("db_full");
    expect(dbRuns).toHaveLength(1);
    const dbRun = dbRuns[0]!;
    expect(dbRun).toMatchObject({
      id: dbBackupRunId,
      backup_type: "db_full",
      status: "ok",
      job_run_id: null,
      object_key: dbObjectKey,
      checksum: dbStats.checksum,
      note: expect.stringContaining("db_full ok: tables=67 rows="),
    });
    expect(dbRun.finished_at).not.toBeNull();
    expect(dbRun.note).toContain(`bytes=${dbStats.sizeBytes}`);

    const storedDbBytes = fakeS3.objects.get(dbObjectKey);
    expect(storedDbBytes).toBeDefined();
    expect(Number(dbRun.size_bytes)).toBe(storedDbBytes!.byteLength);
    expect(sha256Hex(storedDbBytes!)).toBe(dbStats.checksum);
    const document = parseDbBackup(storedDbBytes!);
    expect(document.counts.tables).toBe(67);
    expect(document.counts.enums).toBe(35);
    expect(document.tables).toHaveLength(67);
    expect(document.tables.find((table) => table.name === "sources")?.rowCount).toBe(1);
    expect(document.tables.find((table) => table.name === "monitor_jobs")?.rowCount).toBe(1);
    expect(document.dataSql.some((statement) => statement.includes("t802_fixture"))).toBe(true);
    expect(document.preDataSql.some((statement) => statement.startsWith("CREATE EXTENSION"))).toBe(
      true,
    );
    expect(document.postDataSql.some((statement) => statement.includes("CREATE TRIGGER"))).toBe(
      true,
    );

    const storageResult = await runStorageBackup(runnerDeps());
    expect(storageResult.stats).toMatchObject({
      kind: "storage_backup",
      objects: 1,
      bytes: "T-802 snapshot A".length,
    });
    const storageBackupRunId = storageResult.stats.backupRunId as string;
    const manifestKey = storageResult.stats.manifestObjectKey as string;
    const storageRuns = await backupRuns("storage_manifest");
    expect(storageRuns).toHaveLength(1);
    expect(storageRuns[0]).toMatchObject({
      id: storageBackupRunId,
      status: "ok",
      object_key: manifestKey,
      note: `storage_manifest ok: objects=1 bytes=${"T-802 snapshot A".length}`,
    });
    const manifest = parseStorageManifest(fakeS3.objects.get(manifestKey)!);
    expect(manifest.objects.map((entry) => entry.key)).toEqual(["source-snapshots/fixture/a.raw"]);

    const fingerprintBefore = await workingDbFingerprint();
    const verifyResult = await runVerifyRestore(runnerDeps());
    const verifyStats = verifyResult.stats;
    const totalRows = document.tables.reduce((sum, table) => sum + table.rowCount, 0);
    expect(verifyStats).toMatchObject({
      kind: "verify_restore",
      verifiedBackupRunId: dbBackupRunId,
      backupObjectKey: dbObjectKey,
      tablesRestored: 67,
      rowsRestored: totalRows,
      storageBackupRunId,
      storageObjectsVerified: 1,
      storageBytesVerified: "T-802 snapshot A".length,
      databaseRestored: true,
      temporaryDatabaseDropped: true,
    });

    const verifyRuns = await backupRuns("verify_restore");
    expect(verifyRuns).toHaveLength(1);
    const verifyRun = verifyRuns[0]!;
    expect(verifyRun).toMatchObject({
      id: verifyStats.verifyBackupRunId,
      backup_type: "verify_restore",
      status: "ok",
      job_run_id: null,
      object_key: dbObjectKey,
      checksum: dbStats.checksum,
      note: `verify_restore ok: backup=${dbBackupRunId} tables=67 rows=${totalRows} storageBackup=${storageBackupRunId} storageObjects=1`,
    });
    expect(verifyRun.finished_at).not.toBeNull();
    expect(Number(verifyRun.size_bytes)).toBe(storedDbBytes!.byteLength);

    // The isolated temporary restore database was dropped and the working
    // database was not modified by the restore.
    expect(await temporaryDatabases()).toEqual([]);
    expect(await workingDbFingerprint()).toEqual(fingerprintBefore);
    const sources = await q<{ id: string; code: string }>("select id, code from sources");
    expect(sources).toEqual([{ id: source.sourceId, code: "t802_fixture" }]);

    const events = logs.map((entry) => entry.record.event);
    expect(events).toContain("backup_db_completed");
    expect(events).toContain("backup_storage_completed");
    expect(events).toContain("backup_verify_completed");
    const verifyLog = logs.find((entry) => entry.record.event === "backup_verify_completed");
    expect(verifyLog?.record).toMatchObject({
      databaseRestored: true,
      temporaryDatabaseDropped: true,
      tablesRestored: 67,
      verifiedBackupRunId: dbBackupRunId,
    });
    expectNoSecretsInLogs(logs);
    for (const run of await backupRuns()) {
      expectNoSecrets(run.note);
    }
  }, 120_000);

  it("validates restored data and schema, rejects tampered or incomplete backups and always drops the temporary database", async () => {
    await insertTestSource(client, {
      code: "t802_validation_fixture",
      url: "https://fixture.invalid/feed",
      isEnabled: false,
    });
    const document = await dumpDatabase(client, {
      now: () => new Date("2026-12-17T12:00:00.000Z"),
    });
    const fingerprintBefore = await workingDbFingerprint();

    const firstTable = document.tables[0]!;
    const tamperedCount = {
      ...document,
      tables: [{ ...firstTable, rowCount: firstTable.rowCount + 1 }, ...document.tables.slice(1)],
    };
    const countError = await restoreDatabaseBackup(
      { databaseUrl: testDatabaseUrl },
      tamperedCount,
    ).catch((caught: unknown) => caught);
    expect(countError).toBeInstanceOf(PermanentBackupError);
    expect((countError as PermanentBackupError).code).toBe("restore_validation_failed");
    expect(await temporaryDatabases()).toEqual([]);

    // A backup with its data missing must fail validation (the seeded
    // sources row cannot be silently restored as an empty table).
    const missingData = { ...document, dataSql: [] };
    const dataError = await restoreDatabaseBackup(
      { databaseUrl: testDatabaseUrl },
      missingData,
    ).catch((caught: unknown) => caught);
    expect(dataError).toBeInstanceOf(PermanentBackupError);
    expect((dataError as PermanentBackupError).code).toBe("restore_validation_failed");
    expect((dataError as Error).message).toContain(
      "Restored data does not match the backup for table",
    );
    expect(await temporaryDatabases()).toEqual([]);

    expect(await workingDbFingerprint()).toEqual(fingerprintBefore);
    expect(await backupRuns()).toEqual([]);
  }, 120_000);

  it("fails verify_restore with no_backup_found when no backups exist and journals the error", async () => {
    const error = await runVerifyRestore(runnerDeps()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PermanentBackupError);
    expect((error as PermanentBackupError).code).toBe("no_backup_found");

    const runs = await backupRuns("verify_restore");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      backup_type: "verify_restore",
      status: "error",
      object_key: null,
      size_bytes: null,
      checksum: null,
    });
    expect(runs[0]?.finished_at).not.toBeNull();
    expect(runs[0]?.note).toContain("no_backup_found");
    expectNoSecrets(runs[0]?.note);
    expect(await temporaryDatabases()).toEqual([]);
  });

  it("detects missing, truncated, corrupted and incomplete DB backup artifacts without touching the working database", async () => {
    await insertTestSource(client, {
      code: "t802_corrupt_fixture",
      url: "https://fixture.invalid/feed",
      isEnabled: false,
    });
    seedObject("source-snapshots/fixture/a.raw", "T-802 snapshot A");
    await runDbBackup(runnerDeps());
    await runStorageBackup(runnerDeps());
    const fingerprintBefore = await workingDbFingerprint();

    const dbRun = (await backupRuns("db_full"))[0]!;
    const dbKey = dbRun.object_key!;
    const originalBytes = Buffer.from(fakeS3.objects.get(dbKey)!);

    // Same length, different content -> checksum mismatch.
    const corrupted = Buffer.from(originalBytes);
    corrupted[corrupted.length - 10] = corrupted[corrupted.length - 10] === 0x30 ? 0x31 : 0x30;
    fakeS3.objects.set(dbKey, corrupted);
    const checksumError = await runVerifyRestore(runnerDeps()).catch((caught: unknown) => caught);
    expect(checksumError).toBeInstanceOf(PermanentBackupError);
    expect((checksumError as PermanentBackupError).code).toBe("backup_checksum_mismatch");

    // Truncated object -> size mismatch before any restore attempt.
    fakeS3.objects.set(dbKey, originalBytes.subarray(0, 100));
    const sizeError = await runVerifyRestore(runnerDeps()).catch((caught: unknown) => caught);
    expect(sizeError).toBeInstanceOf(PermanentBackupError);
    expect((sizeError as PermanentBackupError).code).toBe("backup_checksum_mismatch");

    // Missing object.
    fakeS3.objects.delete(dbKey);
    const missingError = await runVerifyRestore(runnerDeps()).catch((caught: unknown) => caught);
    expect(missingError).toBeInstanceOf(PermanentBackupError);
    expect((missingError as PermanentBackupError).code).toBe("backup_object_missing");

    // Structurally incomplete artifact whose size and checksum match the
    // journal (e.g. a backup produced by a buggy writer): JSON parsing must
    // reject it before restoring anything.
    fakeS3.objects.set(dbKey, originalBytes);
    const truncatedJson = originalBytes.subarray(0, Math.floor(originalBytes.length / 2));
    const truncatedKey = "backups/db/t802-truncated.json";
    fakeS3.objects.set(truncatedKey, truncatedJson);
    await q(
      `insert into backup_runs (backup_type, started_at, status, object_key, size_bytes, checksum, note)
         values ('db_full', now() + interval '1 minute', 'ok', $1, $2, $3, 't802 truncated fixture')`,
      [truncatedKey, truncatedJson.byteLength, sha256Hex(truncatedJson)],
    );
    const parseError = await runVerifyRestore(runnerDeps()).catch((caught: unknown) => caught);
    expect(parseError).toBeInstanceOf(PermanentBackupError);
    expect((parseError as PermanentBackupError).code).toBe("invalid_backup_artifact");

    const verifyRuns = await backupRuns("verify_restore");
    expect(verifyRuns).toHaveLength(4);
    const codes = [
      "backup_checksum_mismatch",
      "backup_checksum_mismatch",
      "backup_object_missing",
      "invalid_backup_artifact",
    ];
    verifyRuns.forEach((run, index) => {
      expect(run.status).toBe("error");
      expect(run.finished_at).not.toBeNull();
      expect(run.note).toContain(codes[index]!);
      expectNoSecrets(run.note);
    });

    expect(await temporaryDatabases()).toEqual([]);
    expect(await workingDbFingerprint()).toEqual(fingerprintBefore);
    expectNoSecretsInLogs(logs);
  }, 60_000);

  it("backs up S3 objects with a manifest, restores them from the latest backup and rejects corrupted or missing copies", async () => {
    seedObject("source-snapshots/b/2.raw", "bravo-bravo");
    seedObject("source-snapshots/a/1.raw", "alpha");
    seedObject("misc/zero.bin", Buffer.alloc(0));
    seedObject("backups/stale/ignore.json", "{}");

    const backupResult = await runStorageBackup(runnerDeps());
    expect(backupResult.stats).toMatchObject({
      kind: "storage_backup",
      objects: 3,
      bytes: "bravo-bravo".length + "alpha".length,
    });
    const run = (await backupRuns("storage_manifest"))[0]!;
    expect(run.status).toBe("ok");
    expect(run.object_key).toBe(`backups/storage/${run.id}/manifest.json`);
    expect(Number(run.size_bytes)).toBe(fakeS3.objects.get(run.object_key!)!.byteLength);
    expect(run.checksum).toBe(sha256Hex(fakeS3.objects.get(run.object_key!)!));
    const manifest = parseStorageManifest(fakeS3.objects.get(run.object_key!)!);
    expect(manifest.objects.map((entry) => entry.key)).toEqual([
      "misc/zero.bin",
      "source-snapshots/a/1.raw",
      "source-snapshots/b/2.raw",
    ]);
    for (const entry of manifest.objects) {
      const copy = fakeS3.objects.get(storageObjectCopyKey(run.id, entry.key));
      expect(copy?.equals(fakeS3.objects.get(entry.key)!)).toBe(true);
      expect(entry.sha256).toBe(sha256Hex(copy!));
    }

    // Simulate object loss in the live bucket.
    for (const key of ["misc/zero.bin", "source-snapshots/a/1.raw", "source-snapshots/b/2.raw"]) {
      fakeS3.objects.delete(key);
    }

    const selected = await runStorageRestore(runnerDeps(), { keys: ["source-snapshots/a/1.raw"] });
    expect(selected.stats).toMatchObject({
      kind: "restore_storage",
      storageBackupRunId: run.id,
      restoredObjects: 1,
      restoredBytes: 5,
    });
    expect(fakeS3.objects.get("source-snapshots/a/1.raw")?.toString("utf8")).toBe("alpha");
    expect(fakeS3.objects.has("source-snapshots/b/2.raw")).toBe(false);
    expect(fakeS3.objects.has("misc/zero.bin")).toBe(false);

    const full = await runStorageRestore(runnerDeps());
    expect(full.stats).toMatchObject({
      restoredObjects: 3,
      restoredBytes: "bravo-bravo".length + "alpha".length,
    });
    expect(fakeS3.objects.get("source-snapshots/b/2.raw")?.toString("utf8")).toBe("bravo-bravo");
    expect(fakeS3.objects.get("misc/zero.bin")?.byteLength).toBe(0);

    // Idempotent rerun: identical bytes are rewritten without conflicts.
    const rerun = await runStorageRestore(runnerDeps());
    expect(rerun.stats).toMatchObject({ restoredObjects: 3 });
    expect(fakeS3.overwriteConflicts).toEqual([]);

    // Unknown keys and corrupted copies are rejected before writing anything.
    const unknownKey = await runStorageRestore(runnerDeps(), { keys: ["not/in/backup"] }).catch(
      (caught: unknown) => caught,
    );
    expect(unknownKey).toBeInstanceOf(PermanentBackupError);
    expect((unknownKey as PermanentBackupError).code).toBe("storage_object_not_in_backup");

    fakeS3.objects.delete("source-snapshots/b/2.raw");
    const copyKey = storageObjectCopyKey(run.id, "source-snapshots/b/2.raw");
    const originalCopy = Buffer.from(fakeS3.objects.get(copyKey)!);
    fakeS3.objects.set(copyKey, Buffer.from("corrupted-copy"));
    const corruptError = await runStorageRestore(runnerDeps(), {
      keys: ["source-snapshots/b/2.raw"],
    }).catch((caught: unknown) => caught);
    expect(corruptError).toBeInstanceOf(PermanentBackupError);
    expect((corruptError as PermanentBackupError).code).toBe("storage_backup_corrupt");
    expect(fakeS3.objects.has("source-snapshots/b/2.raw")).toBe(false);
    fakeS3.objects.set(copyKey, originalCopy);
    expect(
      (await runStorageRestore(runnerDeps(), { keys: ["source-snapshots/b/2.raw"] })).stats,
    ).toMatchObject({ restoredObjects: 1 });

    // Missing copy.
    const zeroCopyKey = storageObjectCopyKey(run.id, "misc/zero.bin");
    const zeroCopy = fakeS3.objects.get(zeroCopyKey)!;
    fakeS3.objects.delete(zeroCopyKey);
    const missingCopy = await runStorageRestore(runnerDeps(), { keys: ["misc/zero.bin"] }).catch(
      (caught: unknown) => caught,
    );
    expect(missingCopy).toBeInstanceOf(PermanentBackupError);
    expect((missingCopy as PermanentBackupError).code).toBe("storage_backup_missing");
    fakeS3.objects.set(zeroCopyKey, zeroCopy);

    // Corrupted manifest (same size, different bytes) and missing manifest.
    const manifestKey = run.object_key!;
    const originalManifest = Buffer.from(fakeS3.objects.get(manifestKey)!);
    const tamperedManifest = Buffer.from(
      originalManifest.toString("utf8").replace("stalcraft-snapshots", "stalcraft-snapshotz"),
      "utf8",
    );
    expect(tamperedManifest.byteLength).toBe(originalManifest.byteLength);
    fakeS3.objects.set(manifestKey, tamperedManifest);
    const manifestCorrupt = await runStorageRestore(runnerDeps()).catch(
      (caught: unknown) => caught,
    );
    expect(manifestCorrupt).toBeInstanceOf(PermanentBackupError);
    expect((manifestCorrupt as PermanentBackupError).code).toBe("backup_checksum_mismatch");

    fakeS3.objects.delete(manifestKey);
    const manifestMissing = await runStorageRestore(runnerDeps()).catch(
      (caught: unknown) => caught,
    );
    expect(manifestMissing).toBeInstanceOf(PermanentBackupError);
    expect((manifestMissing as PermanentBackupError).code).toBe("backup_object_missing");

    await q("truncate table backup_runs cascade");
    const noBackup = await runStorageRestore(runnerDeps()).catch((caught: unknown) => caught);
    expect(noBackup).toBeInstanceOf(PermanentBackupError);
    expect((noBackup as PermanentBackupError).code).toBe("no_backup_found");
    expectNoSecretsInLogs(logs);
  });

  it("runs backup jobs through the pg-boss backup queue, journals job_runs and backup_runs and does not retry permanent failures", async () => {
    await insertTestSource(client, {
      code: "t802_queue_fixture",
      url: "https://fixture.invalid/feed",
      isEnabled: false,
    });
    seedObject("source-snapshots/fixture/a.raw", "T-802 snapshot A");

    const config = loadWorkerConfig(workerEnv());
    const workerLog = createCapturingLogger();
    const worker = createWorker({ config, logger: workerLog.logger, client });
    await worker.start();
    try {
      const waitForTerminalRun = (queueJobId: string): Promise<JobRunRecord> =>
        waitFor(
          async () => {
            const rows = await q<JobRunRecord>(
              `select * from job_runs
                where queue_job_id = $1 and status <> 'running'
                order by started_at desc limit 1`,
              [queueJobId],
            );
            return rows[0] ?? null;
          },
          60_000,
          200,
        );

      const dbQueueJobId = await worker.enqueueBackupJob("db_backup");
      const dbJobRun = await waitForTerminalRun(dbQueueJobId);
      expect(dbJobRun).toMatchObject({
        job_type: "backup",
        queue_job_id: dbQueueJobId,
        status: "ok",
        error: null,
      });
      expect(dbJobRun.finished_at).not.toBeNull();
      expect(dbJobRun.stats).toMatchObject({ kind: "db_backup", tables: 67 });
      const dbBackupRunId = dbJobRun.stats.backupRunId as string;
      const dbRunRow = (await backupRuns("db_full"))[0]!;
      expect(dbRunRow).toMatchObject({
        id: dbBackupRunId,
        status: "ok",
        job_run_id: dbJobRun.id,
      });

      const storageQueueJobId = await worker.enqueueBackupJob("storage_backup");
      const storageJobRun = await waitForTerminalRun(storageQueueJobId);
      expect(storageJobRun).toMatchObject({ status: "ok", error: null });
      expect(storageJobRun.stats).toMatchObject({ kind: "storage_backup", objects: 1 });
      const storageRunRow = (await backupRuns("storage_manifest"))[0]!;
      expect(storageRunRow).toMatchObject({
        id: storageJobRun.stats.backupRunId,
        status: "ok",
        job_run_id: storageJobRun.id,
      });

      const verifyQueueJobId = await worker.enqueueBackupJob("verify_restore");
      const verifyJobRun = await waitForTerminalRun(verifyQueueJobId);
      expect(verifyJobRun).toMatchObject({ status: "ok", error: null });
      expect(verifyJobRun.stats).toMatchObject({
        kind: "verify_restore",
        verifiedBackupRunId: dbBackupRunId,
        tablesRestored: 67,
        databaseRestored: true,
        temporaryDatabaseDropped: true,
      });
      const verifyRunRow = (await backupRuns("verify_restore"))[0]!;
      expect(verifyRunRow).toMatchObject({
        id: verifyJobRun.stats.verifyBackupRunId,
        status: "ok",
        job_run_id: verifyJobRun.id,
        object_key: dbRunRow.object_key,
      });
      expect(await temporaryDatabases()).toEqual([]);

      // Permanent failure: the missing backup object is recorded as error in
      // both job_runs and backup_runs and is not retried.
      fakeS3.objects.delete(dbRunRow.object_key!);
      const failingQueueJobId = await worker.enqueueBackupJob("verify_restore");
      const failingJobRun = await waitForTerminalRun(failingQueueJobId);
      expect(failingJobRun).toMatchObject({ status: "error" });
      expect(failingJobRun.error).toContain("backup_object_missing");
      expect(failingJobRun.finished_at).not.toBeNull();
      expectNoSecrets(failingJobRun.error);
      const failingRuns = await q<JobRunRecord>("select * from job_runs where queue_job_id = $1", [
        failingQueueJobId,
      ]);
      expect(failingRuns).toHaveLength(1);
      const verifyErrorRun = (await backupRuns("verify_restore")).find(
        (row) => row.status === "error",
      )!;
      expect(verifyErrorRun).toMatchObject({
        backup_type: "verify_restore",
        status: "error",
        job_run_id: failingJobRun.id,
      });
      expect(verifyErrorRun.note).toContain("backup_object_missing");
      expect(verifyErrorRun.finished_at).not.toBeNull();
      expectNoSecrets(verifyErrorRun.note);

      const events = workerLog.logs.map((entry) => entry.record.event);
      expect(events).toContain("backup_job_enqueued");
      expect(events).toContain("backup_db_completed");
      expect(events).toContain("backup_storage_completed");
      expect(events).toContain("backup_verify_completed");
      expect(events).toContain("job_failed");
      expectNoSecretsInLogs(workerLog.logs);
      for (const run of await backupRuns()) {
        expectNoSecrets(run.note);
      }
    } finally {
      await worker.stop("test_shutdown");
    }
  }, 120_000);

  it("proves restore through the backup-verify CLI end-to-end (JSON output, exit code 0, job_runs and backup_runs linked)", async () => {
    await insertTestSource(client, {
      code: "t802_cli_fixture",
      url: "https://fixture.invalid/feed",
      isEnabled: false,
    });
    seedObject("source-snapshots/fixture/a.raw", "T-802 snapshot A");
    const fingerprintBefore = await workingDbFingerprint();
    await runDbBackup(runnerDeps());
    await runStorageBackup(runnerDeps());

    const lines: string[] = [];
    const cliLog = createCapturingLogger();
    const result = await runBackupVerifyCli({
      env: workerEnv(),
      logger: cliLog.logger,
      stdout: (line) => lines.push(line),
      waitTimeoutMs: 120_000,
      pollIntervalMs: 250,
    });

    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.error).toBeNull();
    expect(result.queueJobId).toBeTruthy();
    expect(result.jobRunId).toBeTruthy();
    expect(result.backupRunId).toBeTruthy();
    expect(result.summary).toMatchObject({
      stage: "completed",
      jobStatus: "ok",
      stats: {
        kind: "verify_restore",
        tablesRestored: 67,
        databaseRestored: true,
        temporaryDatabaseDropped: true,
      },
    });

    expect(lines).toHaveLength(1);
    const summary = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(summary).toMatchObject({
      service: "stalcraft-backup-verify",
      event: "backup_verify_cli",
      ok: true,
      queueJobId: result.queueJobId,
      jobRunId: result.jobRunId,
      backupRunId: result.backupRunId,
      error: null,
      stage: "completed",
      jobStatus: "ok",
    });
    expectNoSecrets(lines[0]);

    const jobRun = await q1<JobRunRecord>(
      "select * from job_runs where id = $1 and queue_job_id = $2",
      [result.jobRunId, result.queueJobId],
    );
    expect(jobRun).toMatchObject({ job_type: "backup", status: "ok", error: null });
    expect(jobRun.finished_at).not.toBeNull();
    expect(jobRun.stats).toMatchObject({
      kind: "verify_restore",
      databaseRestored: true,
      temporaryDatabaseDropped: true,
    });
    const verifyRun = await q1<BackupRunRecord>(
      "select * from backup_runs where id = $1 and backup_type = 'verify_restore'",
      [result.backupRunId],
    );
    expect(verifyRun).toMatchObject({
      status: "ok",
      job_run_id: result.jobRunId,
      note: expect.stringContaining("verify_restore ok: backup="),
    });
    expect(verifyRun.finished_at).not.toBeNull();
    expect(await temporaryDatabases()).toEqual([]);
    expect(await workingDbFingerprint()).toEqual(fingerprintBefore);
    expectNoSecretsInLogs(cliLog.logs);
  }, 120_000);
});
