import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AppError } from "./errors.mjs";

/**
 * Local backup / restore service (ADR-0011: RPO <= 24h, RTO <= 2h).
 *
 * - Backups are created through the SQLite online backup API inside the DB
 *   actor (never by copying an active WAL database file) and always outside an
 *   active user transaction (DbClient's FIFO lease gate + actor lease check).
 * - Backups are normalized to a single-file DELETE-journal database and
 *   validated with PRAGMA integrity_check + required tables before being
 *   reported as successful.
 * - Policy: 7 daily + 4 weekly (UTC dates / ISO weeks), plus bounded pre-*
 *   backups (pre-update, pre-restore, pre-migration, manual).
 * - Restore always goes through a staging copy in the storage root, validates
 *   integrity + schema, takes a safety pre-restore backup, swaps atomically in
 *   the DB actor and keeps the original database if anything fails.
 * - A weekly restore drill validates the newest backup through a staging copy
 *   and records the result in backups/restore-check.json.
 */

export const BACKUP_POLICY = Object.freeze({
  dailyKeep: 7,
  weeklyKeep: 4,
  manualKeep: 10,
  preKeep: 5,
});

const KINDS = new Set(["daily", "weekly", "manual", "pre-update", "pre-restore", "pre-migration"]);

function pad(value, width = 2) {
  return String(value).padStart(width, "0");
}

/** UTC timestamp usable in file names: YYYYMMDD-HHmmss-SSS */
export function backupTimestamp(date = new Date()) {
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}` +
    `-${pad(date.getUTCMilliseconds(), 3)}`
  );
}

/** UTC calendar day: YYYY-MM-DD */
export function utcDayKey(date) {
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

/** UTC ISO week: YYYY-Www */
export function isoWeekKey(date) {
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const weekday = day.getUTCDay() || 7;
  day.setUTCDate(day.getUTCDate() + 4 - weekday);
  const yearStart = new Date(Date.UTC(day.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((day.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${day.getUTCFullYear()}-W${pad(week)}`;
}

function kindFromFileName(name) {
  const base = name.replace(/\.db$/i, "");
  if (base.startsWith("daily-")) return "daily";
  if (base.startsWith("weekly-")) return "weekly";
  if (base.startsWith("manual-")) return "manual";
  if (base.startsWith("pre-update-")) return "pre-update";
  if (base.startsWith("pre-restore-")) return "pre-restore";
  if (base.startsWith("pre-migration-")) return "pre-migration";
  return null;
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function parseDateParam(params, field = "now") {
  const raw = params && typeof params === "object" ? params[field] : undefined;
  if (raw === undefined || raw === null || raw === "") return new Date();
  const parsed = new Date(String(raw));
  if (Number.isNaN(parsed.getTime())) {
    throw new AppError("INVALID_INPUT", `${field} must be an ISO-8601 date/time string`, { field });
  }
  return parsed;
}

/**
 * @param {{ db: import("./db-client.mjs").DbClient, dbPath: string, backupsDir: string, storageDir?: string | null, logger?: (level: string, event: string, fields?: Record<string, unknown>) => void }} options
 */
export function createBackupService({ db, dbPath, backupsDir, storageDir = null, logger = null }) {
  const resolvedBackupsDir = path.resolve(backupsDir);
  const resolvedDbPath = path.resolve(dbPath);
  const restoreCheckPath = path.join(resolvedBackupsDir, "restore-check.json");
  let schedulerTimer = null;
  let schedulerInitialTimer = null;
  let schedulerIntervalMs = 3600000;
  let schedulerLastTick = null;

  function log(level, event, fields) {
    if (logger) logger(level, event, fields);
  }

  function ensureBackupsDir() {
    try {
      fs.mkdirSync(resolvedBackupsDir, { recursive: true });
    } catch (error) {
      throw new AppError(
        "STORAGE_UNAVAILABLE",
        `cannot create backups directory: ${error?.message ?? error}`,
      );
    }
  }

  function readRestoreCheck() {
    try {
      if (!fs.existsSync(restoreCheckPath)) return null;
      return JSON.parse(fs.readFileSync(restoreCheckPath, "utf8"));
    } catch {
      return null;
    }
  }

  function listFiles() {
    ensureBackupsDir();
    const files = [];
    for (const entry of fs.readdirSync(resolvedBackupsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".db")) continue;
      if (entry.name.startsWith(".")) continue;
      const kind = kindFromFileName(entry.name);
      if (!kind) continue;
      const stat = fs.statSync(path.join(resolvedBackupsDir, entry.name));
      files.push({
        fileName: entry.name,
        kind,
        bytes: stat.size,
        modifiedAt: stat.mtime.toISOString(),
      });
    }
    return files;
  }

  function pruneKind(kind, keep) {
    const prefix = `${kind}-`;
    const files = listFiles()
      .filter((file) => file.kind === kind && file.fileName.startsWith(prefix))
      .sort((a, b) => a.fileName.localeCompare(b.fileName));
    const removeCount = Math.max(0, files.length - keep);
    for (let i = 0; i < removeCount; i += 1) {
      try {
        fs.rmSync(path.join(resolvedBackupsDir, files[i].fileName), { force: true });
      } catch {
        // best effort rotation; a locked old file will be retried next time
      }
    }
  }

  function policyForKind(kind) {
    if (kind === "daily") return BACKUP_POLICY.dailyKeep;
    if (kind === "weekly") return BACKUP_POLICY.weeklyKeep;
    if (kind === "manual") return BACKUP_POLICY.manualKeep;
    return BACKUP_POLICY.preKeep;
  }

  async function createInBackupsDir(kind, now) {
    const stamp = backupTimestamp(now);
    let fileName;
    if (kind === "daily") fileName = `daily-${utcDayKey(now)}.db`;
    else if (kind === "weekly") fileName = `weekly-${isoWeekKey(now)}.db`;
    else fileName = `${kind}-${stamp}.db`;
    const destPath = path.join(resolvedBackupsDir, fileName);

    if (kind === "daily" || kind === "weekly") {
      if (fs.existsSync(destPath)) {
        try {
          const existing = await db.validateBackupFile(destPath);
          pruneKind(kind, policyForKind(kind));
          return {
            created: false,
            skipped: true,
            kind,
            fileName,
            path: destPath,
            bytes: fs.statSync(destPath).size,
            sha256: sha256File(destPath),
            integrity: "ok",
            guidesCount: existing.guidesCount,
            versionsCount: existing.versionsCount,
            schemaVersion: existing.schemaVersion,
            createdAt: now.toISOString(),
          };
        } catch {
          // Existing scheduled file is corrupt: preserve it aside and create a fresh one.
          try {
            fs.renameSync(destPath, `${destPath}.corrupt-${stamp}`);
          } catch {
            // fall through: backupTo overwrites the destination
          }
        }
      }
    }

    const result = await db.backupTo(destPath);
    pruneKind(kind, policyForKind(kind));
    log("info", "backup_created", {
      kind,
      fileName,
      bytes: result.bytes,
      integrity: result.integrity,
    });
    return { ...result, created: true, skipped: false, kind, fileName, path: destPath };
  }

  return {
    policy: BACKUP_POLICY,

    /** Manual export to an external folder or removable drive (validated online backup). */
    async exportBackup(params = {}) {
      const targetDir =
        params && typeof params.targetDir === "string" ? params.targetDir.trim() : "";
      if (!targetDir)
        throw new AppError("INVALID_INPUT", "targetDir is required", { field: "targetDir" });
      const resolvedTarget = path.resolve(targetDir);
      try {
        fs.mkdirSync(resolvedTarget, { recursive: true });
      } catch (error) {
        throw new AppError(
          "EXPORT_TARGET_UNAVAILABLE",
          `cannot create export folder: ${error?.message ?? error}`,
        );
      }
      const now = parseDateParam(params, "now");
      const stamp = backupTimestamp(now);
      const fileName = `StalcraftCompanion-backup-${stamp}.db`;
      const destPath = path.join(resolvedTarget, fileName);
      const result = await db.backupTo(destPath);
      log("info", "backup_exported", { bytes: result.bytes, integrity: result.integrity });
      return { ...result, kind: "export", fileName, path: destPath, createdAt: now.toISOString() };
    },

    /** Creates a backup of the given kind (manual by default). */
    async createBackup(params = {}) {
      const record = params && typeof params === "object" ? params : {};
      if (record.targetDir !== undefined) {
        return this.exportBackup(record);
      }
      const kind = record.kind === undefined ? "manual" : String(record.kind);
      if (!KINDS.has(kind)) {
        throw new AppError("INVALID_INPUT", `unknown backup kind: ${kind}`, { field: "kind" });
      }
      ensureBackupsDir();
      return createInBackupsDir(kind, parseDateParam(record, "now"));
    },

    /** Lists backups in the storage backups directory. */
    async listBackups() {
      const files = listFiles().sort((a, b) => b.fileName.localeCompare(a.fileName));
      return {
        backupsDir: resolvedBackupsDir,
        policy: BACKUP_POLICY,
        backups: files,
      };
    },

    /** Validates one backup file (inside the backups directory) without touching the main DB. */
    async verifyBackup(params = {}) {
      const record = params && typeof params === "object" ? params : {};
      let fileName = typeof record.fileName === "string" ? record.fileName : null;
      if (!fileName) {
        const files = listFiles().sort((a, b) => b.fileName.localeCompare(a.fileName));
        if (files.length === 0) throw new AppError("NOT_FOUND", "no backups available");
        fileName = files[0].fileName;
      }
      if (path.basename(fileName) !== fileName || fileName.includes("..")) {
        throw new AppError("INVALID_INPUT", "fileName must be a plain backup file name", {
          field: "fileName",
        });
      }
      const filePath = path.join(resolvedBackupsDir, fileName);
      if (!fs.existsSync(filePath))
        throw new AppError("NOT_FOUND", `backup not found: ${fileName}`);
      try {
        const validation = await db.validateBackupFile(filePath);
        return { fileName, path: filePath, ok: true, integrity: "ok", ...validation };
      } catch (error) {
        throw new AppError(
          "BACKUP_VALIDATION_FAILED",
          `backup validation failed: ${error?.message ?? error}`,
          {
            fileName,
            code: error?.code,
          },
        );
      }
    },

    /**
     * Weekly restore drill: copies the newest backup into a staging file,
     * validates integrity/schema through the staging copy and records the result.
     */
    async verifyLatest(params = {}) {
      ensureBackupsDir();
      const now = parseDateParam(params, "now");
      const files = listFiles()
        .filter((file) => !file.fileName.includes(".corrupt-"))
        .sort((a, b) => b.fileName.localeCompare(a.fileName));
      if (files.length === 0)
        throw new AppError("NOT_FOUND", "no backups available for restore check");
      const source = files[0];
      const sourcePath = path.join(resolvedBackupsDir, source.fileName);
      const stagingPath = path.join(
        resolvedBackupsDir,
        `.verify-staging-${crypto.randomUUID()}.db`,
      );
      try {
        fs.copyFileSync(sourcePath, stagingPath);
        let validation;
        try {
          validation = await db.validateBackupFile(stagingPath);
        } catch (error) {
          throw new AppError(
            "BACKUP_VALIDATION_FAILED",
            `restore check failed: ${error?.message ?? error}`,
            {
              fileName: source.fileName,
            },
          );
        }
        const report = {
          checkedAt: now.toISOString(),
          fileName: source.fileName,
          stagingUsed: true,
          ok: true,
          integrity: "ok",
          guidesCount: validation.guidesCount,
          versionsCount: validation.versionsCount,
          schemaVersion: validation.schemaVersion,
        };
        const tmpPath = `${restoreCheckPath}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(report, null, 2), "utf8");
        fs.renameSync(tmpPath, restoreCheckPath);
        log("info", "backup_restore_check_ok", {
          fileName: source.fileName,
          guidesCount: validation.guidesCount,
        });
        return report;
      } finally {
        try {
          fs.rmSync(stagingPath, { force: true });
        } catch {
          // staging cleanup is best effort
        }
      }
    },

    /** Returns the scheduler / last-backup / last-restore-check status. */
    async status() {
      const files = listFiles().sort((a, b) => b.fileName.localeCompare(a.fileName));
      return {
        storageDir: storageDir ? path.resolve(storageDir) : null,
        dbPath: resolvedDbPath,
        backupsDir: resolvedBackupsDir,
        policy: BACKUP_POLICY,
        backupCount: files.length,
        latestBackup: files[0] ?? null,
        lastRestoreCheck: readRestoreCheck(),
        scheduler: {
          running: Boolean(schedulerTimer),
          intervalMs: schedulerIntervalMs,
          lastTickAt: schedulerLastTick,
        },
      };
    },

    /**
     * Scheduler tick also used by tests/CLI: ensures today's daily backup,
     * this ISO week's weekly backup, and runs the weekly restore drill when
     * there is no restore-check.json or it is older than 7 days.
     */
    async scheduled(params = {}) {
      ensureBackupsDir();
      const now = parseDateParam(params, "now");
      const daily = await createInBackupsDir("daily", now);
      const weekly = await createInBackupsDir("weekly", now);
      const lastCheck = readRestoreCheck();
      let restoreCheck = lastCheck;
      let restoreCheckDue = true;
      if (lastCheck && lastCheck.checkedAt) {
        const checkedAt = new Date(lastCheck.checkedAt).getTime();
        if (!Number.isNaN(checkedAt)) {
          restoreCheckDue = now.getTime() - checkedAt >= 7 * 24 * 3600 * 1000;
        }
      }
      if (params && params.forceRestoreCheck === true) restoreCheckDue = true;
      if (restoreCheckDue) {
        restoreCheck = await this.verifyLatest({ now: now.toISOString() });
      }
      return { now: now.toISOString(), daily, weekly, restoreCheckDue, restoreCheck };
    },

    /** Creates the pre-migration backup (called by the DB actor before schema migrations). */

    /**
     * Restores a backup through a staging file. The original database is kept
     * unless the staging file validates and the swapped-in database reopens
     * cleanly with PRAGMA integrity_check = ok.
     */
    async restore(params = {}) {
      ensureBackupsDir();
      const record = params && typeof params === "object" ? params : {};
      let sourcePath;
      let sourceLabel;
      if (typeof record.fileName === "string" && record.fileName) {
        if (path.basename(record.fileName) !== record.fileName || record.fileName.includes("..")) {
          throw new AppError("INVALID_INPUT", "fileName must be a plain backup file name", {
            field: "fileName",
          });
        }
        sourcePath = path.join(resolvedBackupsDir, record.fileName);
        sourceLabel = record.fileName;
      } else if (typeof record.sourcePath === "string" && record.sourcePath) {
        sourcePath = path.resolve(record.sourcePath);
        sourceLabel = sourcePath;
      } else {
        throw new AppError("INVALID_INPUT", "restore requires fileName or sourcePath");
      }
      if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) {
        throw new AppError("NOT_FOUND", `backup source not found: ${sourceLabel}`);
      }
      if (sourcePath.toLowerCase() === resolvedDbPath.toLowerCase()) {
        throw new AppError("INVALID_INPUT", "cannot restore the active database file onto itself");
      }
      if (!sourcePath.toLowerCase().endsWith(".db")) {
        throw new AppError("INVALID_INPUT", "backup source must be a .db file");
      }

      const stagingPath = path.join(
        path.dirname(resolvedDbPath),
        `.restore-staging-${crypto.randomUUID()}.db`,
      );
      fs.copyFileSync(sourcePath, stagingPath);
      try {
        // 1) Validate the staging copy before touching the live database.
        let validation;
        try {
          validation = await db.validateBackupFile(stagingPath);
        } catch (error) {
          throw new AppError(
            "RESTORE_VALIDATION_FAILED",
            `staging backup failed validation; original database kept: ${error?.message ?? error}`,
            { code: error?.code },
          );
        }
        // 2) Safety backup of the current database before replacement.
        const safety = await createInBackupsDir("pre-restore", new Date());
        // 3) Atomic swap inside the DB actor (it keeps/restores the original on failure).
        let restored;
        try {
          restored = await db.restoreFromStaging(stagingPath);
        } catch (error) {
          throw new AppError(
            "RESTORE_FAILED",
            `restore failed; original database kept: ${error?.message ?? error}`,
            {
              safetyBackup: safety.fileName,
              code: error?.code,
            },
          );
        }
        log("info", "backup_restored", {
          schemaVersion: restored.schemaVersion,
          guidesCount: restored.guidesCount,
        });
        return {
          restored: true,
          source: sourceLabel,
          stagingUsed: true,
          validated: true,
          validation: {
            integrity: "ok",
            schemaVersion: validation.schemaVersion,
            guidesCount: validation.guidesCount,
            versionsCount: validation.versionsCount,
          },
          safetyBackup: { fileName: safety.fileName, bytes: safety.bytes, sha256: safety.sha256 },
          integrity: restored.integrity,
          schemaVersion: restored.schemaVersion,
          guidesCount: restored.guidesCount,
          versionsCount: restored.versionsCount,
          restoredAt: new Date().toISOString(),
        };
      } finally {
        for (const suffix of ["", "-wal", "-shm"]) {
          try {
            fs.rmSync(`${stagingPath}${suffix}`, { force: true });
          } catch {
            // staging cleanup is best effort
          }
        }
      }
    },

    /** Starts the hourly in-app scheduler (daily/weekly backups + weekly restore drill). */
    startScheduler() {
      if (schedulerTimer) return;
      const raw = Number(process.env.D0B_BACKUP_INTERVAL_MS ?? 3600000);
      schedulerIntervalMs = Number.isFinite(raw) && raw >= 200 ? Math.trunc(raw) : 3600000;
      const tick = async () => {
        try {
          const previousTick = schedulerLastTick;
          schedulerLastTick = new Date().toISOString();
          const result = await this.scheduled({});
          log("info", "backup_scheduler_tick", {
            dailyCreated: Boolean(result.daily.created),
            weeklyCreated: Boolean(result.weekly.created),
            restoreCheckDue: result.restoreCheckDue,
            ...(previousTick ? {} : { firstTick: true }),
          });
        } catch (error) {
          log("warn", "backup_scheduler_failed", {
            code: error?.code ?? "BACKUP_SCHEDULER_ERROR",
          });
        }
      };
      const rawDelay = Number(process.env.D0B_SCHEDULER_INITIAL_DELAY_MS ?? 2000);
      const initialDelayMs =
        Number.isFinite(rawDelay) && rawDelay >= 0 ? Math.trunc(rawDelay) : 2000;
      schedulerTimer = setInterval(() => {
        void tick();
      }, schedulerIntervalMs);
      schedulerTimer.unref?.();
      // First tick runs shortly after ready (configurable, default 2s), so cold
      // start, health and early RPC latency are never delayed by backup IO.
      schedulerInitialTimer = setTimeout(() => {
        schedulerInitialTimer = null;
        void tick();
      }, initialDelayMs);
      schedulerInitialTimer.unref?.();
    },

    stopScheduler() {
      if (schedulerInitialTimer) {
        clearTimeout(schedulerInitialTimer);
        schedulerInitialTimer = null;
      }
      if (schedulerTimer) {
        clearInterval(schedulerTimer);
        schedulerTimer = null;
      }
    },
  };
}
