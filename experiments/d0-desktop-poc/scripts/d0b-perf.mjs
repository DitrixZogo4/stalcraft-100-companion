#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { Database } from "node:sqlite";
import { cleanPathEnv, defaultPaths, makeReportWriter, run, sleep } from "./lib/d0b.mjs";

/**
 * D0b performance suite (run against the installed product):
 * - cold start: 30 launches of the installed exe (--headless rpc health),
 *   measured from process launch to the first successful health RPC (target <=2s);
 * - restart: installed exe --headless restart-probe kills the bundled sidecar
 *   and measures time to the next successful health RPC (target <=10s);
 * - load: 100 guides / 500 versions seeded, then 32 logical clients
 *   (24 readers + 8 draft writers) hammering the production sidecar bundle
 *   under the bundled node.exe; p95 read <=500ms, p95 write <=1s, zero lost or
 *   duplicated write records;
 * - heartbeat: health RPC latency sampled during online backup, export,
 *   verifyLatest and restore (p95 <=100ms, max <=500ms).
 *
 * Writes CSV/JSON artifacts and exits non-zero if any threshold/check fails.
 */

function parseArgs(argv) {
  const defaults = (() => {
    try {
      return defaultPaths();
    } catch {
      return { installDir: null, bundledNode: null, bundledSidecar: null };
    }
  })();
  const options = {
    exe: null,
    node: defaults.bundledNode,
    sidecar: defaults.bundledSidecar,
    outputDir: null,
    coldStartRuns: 30,
    restartRuns: 5,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--exe") options.exe = path.resolve(argv[++i]);
    else if (arg === "--node") options.node = path.resolve(argv[++i]);
    else if (arg === "--sidecar") options.sidecar = path.resolve(argv[++i]);
    else if (arg === "--output-dir") options.outputDir = path.resolve(argv[++i]);
    else if (arg === "--cold-start-runs") options.coldStartRuns = Number(argv[++i]);
    else if (arg === "--restart-runs") options.restartRuns = Number(argv[++i]);
  }
  if (!options.exe) throw new Error("--exe <installed exe> is required");
  if (!options.node || !fs.existsSync(options.node))
    throw new Error(`bundled node.exe not found: ${options.node}`);
  if (!options.sidecar || !fs.existsSync(options.sidecar))
    throw new Error(`production sidecar bundle not found: ${options.sidecar}`);
  if (!options.outputDir) throw new Error("--output-dir <dir> is required");
  return options;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}

function summarize(values) {
  return {
    count: values.length,
    minMs: round(Math.min(...values)),
    medianMs: round(median(values)),
    p95Ms: round(percentile(values, 0.95)),
    maxMs: round(Math.max(...values)),
    meanMs: round(values.reduce((a, b) => a + b, 0) / values.length),
  };
}

function writeCsv(filePath, headers, rows) {
  const escape = (value) => {
    const text = String(value ?? "");
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const lines = [headers.join(","), ...rows.map((row) => row.map(escape).join(","))];
  fs.writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
}

/** Minimal JSONL client for the production sidecar bundle under bundled node.exe. */
class SidecarClient {
  constructor(nodePath, entryPath, storageDir) {
    this.child = spawn(
      nodePath,
      [entryPath, "--storage", storageDir, "--app-version", "0.1.0-perf"],
      {
        env: cleanPathEnv({ D0B_SCHEDULER_INITIAL_DELAY_MS: "3600000" }),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    this.nextId = 1;
    this.pending = new Map();
    this.stderrLines = 0;
    this.exited = null;
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => {
      this.stderrLines += (chunk.match(/\n/g) ?? []).length;
    });
    this.readyResolve = null;
    this.readyReject = null;
    this.ready = new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    this.ready.catch(() => {});
    const rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.type === "ready") {
        this.readyResolve(msg);
        return;
      }
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      entry.resolve(msg);
    });
    this.child.on("exit", (code, signal) => {
      this.exited = { code, signal };
      this.readyReject(new Error(`perf sidecar exited before ready (${code}/${signal})`));
      for (const entry of this.pending.values())
        entry.reject(new Error(`perf sidecar exited (${code}/${signal})`));
      this.pending.clear();
    });
  }

  async waitReady(timeoutMs = 15000) {
    return await Promise.race([
      this.ready,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("perf sidecar ready timeout")), timeoutMs),
      ),
    ]);
  }

  /** Sends one RPC and resolves with { ok, result, error, latencyMs }. */
  request(method, params = {}, timeoutMs = 30000) {
    const id = this.nextId++;
    const started = performance.now();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`perf request ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve({ ...msg, latencyMs: performance.now() - started });
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  async call(method, params = {}) {
    const response = await this.request(method, params);
    if (!response.ok) {
      const error = new Error(
        `${method} failed: ${response.error?.code}: ${response.error?.message}`,
      );
      error.code = response.error?.code;
      throw error;
    }
    return response.result;
  }

  async close() {
    try {
      this.child.stdin.end();
    } catch {
      // ignore
    }
    const deadline = Date.now() + 15000;
    while (!this.exited && Date.now() < deadline) await sleep(20);
    if (!this.exited) {
      this.child.kill("SIGKILL");
      while (!this.exited) await sleep(20);
    }
  }
}

async function pool(items, concurrency, worker) {
  let index = 0;
  const runners = Array.from({ length: concurrency }, async () => {
    for (;;) {
      const current = index;
      index += 1;
      if (current >= items.length) return;
      await worker(items[current], current);
    }
  });
  await Promise.all(runners);
}

function dbCounts(dbPath) {
  const db = new Database(dbPath, { readOnly: true, timeout: 2000 });
  try {
    const one = (sql, ...params) => Number(db.prepare(sql).get(...params).n);
    return {
      integrity: db
        .prepare("PRAGMA integrity_check")
        .all()
        .map((row) => String(Object.values(row)[0]))
        .join(","),
      guides: one("SELECT COUNT(*) AS n FROM guides"),
      versions: one("SELECT COUNT(*) AS n FROM guide_versions"),
      perfBaseGuides: one("SELECT COUNT(*) AS n FROM guides WHERE slug LIKE 'perf-guide-%'"),
      perfBaseVersions: one(
        "SELECT COUNT(*) AS n FROM guide_versions gv JOIN guides g ON g.id = gv.guide_id WHERE g.slug LIKE 'perf-guide-%'",
      ),
      writeGuides: one("SELECT COUNT(*) AS n FROM guides WHERE slug LIKE 'perf-write-%'"),
      writeVersions: one(
        "SELECT COUNT(*) AS n FROM guide_versions gv JOIN guides g ON g.id = gv.guide_id WHERE g.slug LIKE 'perf-write-%'",
      ),
      writeDuplicateVersions: one(
        "SELECT COUNT(*) AS n FROM (SELECT gv.guide_id, gv.version_no FROM guide_versions gv GROUP BY gv.guide_id, gv.version_no HAVING COUNT(*) > 1)",
      ),
      duplicateSlugs: one(
        "SELECT COUNT(*) AS n FROM (SELECT slug FROM guides GROUP BY slug HAVING COUNT(*) > 1)",
      ),
    };
  } finally {
    db.close();
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  fs.mkdirSync(options.outputDir, { recursive: true });
  const report = {
    startedAt: new Date().toISOString(),
    environment: {
      node: process.version,
      platform: process.platform,
      osRelease: os.release(),
      osVersion: typeof os.version === "function" ? os.version() : null,
      cpu: os.cpus()?.[0]?.model ?? "unknown",
      cpuCount: os.cpus()?.length ?? null,
      totalMemMiB: Math.round(os.totalmem() / (1024 * 1024)),
      runnerImage: process.env.ImageOS ?? process.env.RUNNER_OS ?? null,
      cleanPath: cleanPathEnv().PATH,
      exe: options.exe,
      bundledNode: options.node,
      sidecar: options.sidecar,
    },
    thresholds: {
      coldStartP95Ms: 2000,
      restartMaxMs: 10000,
      loadReadP95Ms: 500,
      loadWriteP95Ms: 1000,
      heartbeatP95Ms: 100,
      heartbeatMaxMs: 500,
    },
    checks: {},
    results: {},
  };
  let overallOk = true;

  // ---------- 1) Cold start: 30 launches -> first successful health RPC ----------
  const coldRows = [];
  for (let i = 1; i <= options.coldStartRuns; i += 1) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "d0b-cold-"));
    const paramsFile = path.join(tempDir, "params.json");
    fs.writeFileSync(paramsFile, "{}", "utf8");
    const started = performance.now();
    const result = run(options.exe, ["--headless", "rpc", "health", paramsFile], {
      env: cleanPathEnv(),
      timeoutMs: 30000,
    });
    const elapsed = performance.now() - started;
    let ok = false;
    let errorCode = "";
    try {
      const parsed = JSON.parse(
        (result.stdout ?? "").trim().split(/\r?\n/).filter(Boolean).pop() ?? "{}",
      );
      ok = parsed.ok === true && parsed.result?.status === "ok";
      if (!ok) errorCode = parsed.error?.code ?? "UNKNOWN";
    } catch {
      errorCode = "NO_JSON";
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
    coldRows.push({ run: i, latencyMs: round(elapsed), ok, exitCode: result.status, errorCode });
  }
  const coldLatencies = coldRows.map((row) => row.latencyMs);
  const coldSummary = summarize(coldLatencies);
  const coldAllOk = coldRows.every((row) => row.ok && row.exitCode === 0);
  report.results.coldStart = { ...coldSummary, allRunsOk: coldAllOk, runs: coldRows };
  report.checks.coldStartP95WithinTarget = coldAllOk && coldSummary.p95Ms <= 2000;
  writeCsv(
    path.join(options.outputDir, "cold-start.csv"),
    ["run", "latencyMs", "ok", "exitCode", "errorCode"],
    coldRows.map((row) => [row.run, row.latencyMs, row.ok, row.exitCode, row.errorCode]),
  );
  console.log(
    `cold start: median=${coldSummary.medianMs}ms p95=${coldSummary.p95Ms}ms max=${coldSummary.maxMs}ms`,
  );

  // ---------- 2) Restart probe: kill sidecar -> time to next health RPC ----------
  const restartRows = [];
  for (let i = 1; i <= options.restartRuns; i += 1) {
    const result = run(options.exe, ["--headless", "restart-probe"], {
      env: cleanPathEnv(),
      timeoutMs: 30000,
    });
    let parsed = null;
    try {
      parsed = JSON.parse(
        (result.stdout ?? "").trim().split(/\r?\n/).filter(Boolean).pop() ?? "{}",
      );
    } catch {
      parsed = null;
    }
    const ok = result.status === 0 && parsed?.ok === true;
    restartRows.push({
      run: i,
      restartMs: ok ? parsed.restartMs : null,
      ok,
      exitCode: result.status,
      error: ok ? null : (parsed?.error?.code ?? result.stderr.slice(0, 200)),
      restarts: ok ? parsed.restarts : null,
    });
  }
  const restartValues = restartRows.filter((row) => row.ok).map((row) => row.restartMs);
  const restartSummary = restartValues.length > 0 ? summarize(restartValues) : null;
  const restartAllOk = restartRows.every((row) => row.ok) && restartSummary !== null;
  report.results.restart = {
    ...(restartSummary ?? {}),
    allRunsOk: restartAllOk,
    runs: restartRows,
  };
  report.checks.restartWithinTarget = restartAllOk && restartSummary.maxMs <= 10000;
  writeCsv(
    path.join(options.outputDir, "restart.csv"),
    ["run", "restartMs", "ok", "exitCode", "restarts", "error"],
    restartRows.map((row) => [
      row.run,
      row.restartMs,
      row.ok,
      row.exitCode,
      row.restarts,
      row.error,
    ]),
  );
  console.log(`restart probe: ${JSON.stringify(restartSummary)}`);

  // ---------- 3) Load: 100 guides / 500 versions + 32 clients (24 read / 8 write) ----------
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "d0b-perf-"));
  const storageDir = path.join(workRoot, "StalcraftCompanion");
  const exportDir = path.join(workRoot, "export");
  const client = new SidecarClient(options.node, options.sidecar, storageDir);
  let loadSummary = null;
  let heartbeatSummary = null;
  let dbCheck = null;
  let lostWrites = [];
  let duplicates = [];
  try {
    await client.waitReady();
    const seedStarted = performance.now();
    const guideIndexes = Array.from({ length: 100 }, (_, i) => i + 1);
    await pool(guideIndexes, 16, async (n) => {
      const slug = `perf-guide-${String(n).padStart(3, "0")}`;
      for (let version = 1; version <= 5; version += 1) {
        await client.call("guides.createDraft", {
          slug,
          title: `Perf Guide ${String(n).padStart(3, "0")}`,
          items: [{ type: "note", note: `seed note ${n}-${version}` }],
        });
      }
      await client.call("guides.submit", { slug, versionNo: 1 });
      await client.call("guides.publish", { slug, versionNo: 1 });
    });
    const seedMs = performance.now() - seedStarted;
    const seedList = await client.call("guides.list", { query: "perf-guide", limit: 100 });
    if (seedList.guides.length !== 100)
      throw new Error(`seed expected 100 guides, got ${seedList.guides.length}`);

    // Heartbeat during backup / export / verifyLatest / restore (before load writes change data).
    const heartbeatLatencies = [];
    let heartbeatRunning = true;
    const heartbeatTask = (async () => {
      while (heartbeatRunning) {
        const response = await client.request("health", {});
        heartbeatLatencies.push(response.latencyMs);
        await sleep(10);
      }
    })();
    const backup = await client.call("backups.create", { kind: "manual" });
    const exported = await client.call("backups.export", { targetDir: exportDir });
    const verify = await client.call("backups.verifyLatest", {});
    const restore = await client.call("backups.restore", { fileName: backup.fileName });
    await sleep(60);
    heartbeatRunning = false;
    await heartbeatTask;
    heartbeatSummary = summarize(heartbeatLatencies);
    heartbeatSummary.operations = {
      backupIntegrity: backup.integrity,
      backupBytes: backup.bytes,
      exportIntegrity: exported.integrity,
      verifyOk: verify.ok,
      restoreIntegrity: restore.integrity,
      restoreGuides: restore.guidesCount,
    };
    report.results.heartbeatDuringBackup = heartbeatSummary;
    report.checks.heartbeatP95WithinTarget =
      heartbeatSummary.p95Ms <= 100 && heartbeatSummary.maxMs <= 500;
    writeCsv(
      path.join(options.outputDir, "heartbeat-backup.csv"),
      ["sample", "latencyMs"],
      heartbeatLatencies.map((value, index) => [index + 1, round(value)]),
    );
    console.log(
      `heartbeat during backup/export/verify/restore: ${JSON.stringify(heartbeatSummary)}`,
    );

    // Load: 32 logical clients, 24 readers (10 reads each) + 8 writers (15 draft writes each).
    const readLatencies = [];
    const writeLatencies = [];
    const requestRows = [];
    const expectedWriteSlugs = [];
    let readFailures = 0;
    let writeFailures = 0;
    const loadStarted = performance.now();
    const readerTasks = Array.from({ length: 24 }, (_, clientIndex) => ({
      type: "read",
      client: clientIndex + 1,
    }));
    const writerTasks = Array.from({ length: 8 }, (_, clientIndex) => ({
      type: "write",
      client: clientIndex + 1,
    }));
    await Promise.all([
      ...readerTasks.map(async ({ client: reader }) => {
        for (let seq = 1; seq <= 10; seq += 1) {
          const query =
            seq % 2 === 0
              ? `Perf Guide ${String(((reader * 7 + seq) % 100) + 1).padStart(3, "0")}`
              : "perf-guide";
          const response = await client.request("guides.list", { query, limit: 50 });
          const latency = round(response.latencyMs);
          const ok = response.ok === true && Array.isArray(response.result?.guides);
          if (ok) readLatencies.push(response.latencyMs);
          else readFailures += 1;
          requestRows.push({ kind: "read", client: reader, seq, latencyMs: latency, ok });
        }
      }),
      ...writerTasks.map(async ({ client: writer }) => {
        for (let seq = 1; seq <= 15; seq += 1) {
          const slug = `perf-write-${writer}-${seq}`;
          expectedWriteSlugs.push(slug);
          const response = await client.request("guides.createDraft", {
            slug,
            title: `Load write ${writer}-${seq}`,
            items: [{ type: "note", note: `load note ${writer}-${seq}` }],
          });
          const latency = round(response.latencyMs);
          const ok = response.ok === true && response.result?.status === "draft";
          if (ok) writeLatencies.push(response.latencyMs);
          else writeFailures += 1;
          requestRows.push({ kind: "write", client: writer, seq, latencyMs: latency, ok });
        }
      }),
    ]);
    const loadMs = performance.now() - loadStarted;
    const readSummary = summarize(readLatencies);
    const writeSummary = summarize(writeLatencies);
    loadSummary = {
      clients: { readers: 24, writers: 8 },
      requests: { reads: 240, writes: 120, readFailures, writeFailures },
      read: readSummary,
      write: writeSummary,
      seedMs: round(seedMs),
      loadMs: round(loadMs),
    };
    report.results.load = loadSummary;
    writeCsv(
      path.join(options.outputDir, "load-requests.csv"),
      ["kind", "client", "seq", "latencyMs", "ok"],
      requestRows.map((row) => [row.kind, row.client, row.seq, row.latencyMs, row.ok]),
    );
    console.log(`load: ${JSON.stringify(loadSummary)}`);

    // Stop sidecar cleanly before reading SQLite for lost/duplicated records.
    await client.close();
    dbCheck = dbCounts(path.join(storageDir, "user.db"));
    const db = new Database(path.join(storageDir, "user.db"), { readOnly: true });
    try {
      const present = new Set(
        db
          .prepare("SELECT slug FROM guides WHERE slug LIKE 'perf-write-%'")
          .all()
          .map((row) => String(row.slug)),
      );
      lostWrites = expectedWriteSlugs.filter((slug) => !present.has(slug));
      duplicates = expectedWriteSlugs.filter((slug) => {
        const count = Number(
          db
            .prepare(
              "SELECT COUNT(*) AS n FROM guide_versions gv JOIN guides g ON g.id = gv.guide_id WHERE g.slug = ?",
            )
            .get(slug).n,
        );
        return count !== 1;
      });
    } finally {
      db.close();
    }
    report.results.database = {
      ...dbCheck,
      expectedWriteSlugs: expectedWriteSlugs.length,
      lostWrites: lostWrites.length,
      duplicatedOrMissingVersionWrites: duplicates.length,
    };
    report.checks.loadReadP95WithinTarget =
      readFailures === 0 && readLatencies.length === 240 && readSummary.p95Ms <= 500;
    report.checks.loadWriteP95WithinTarget =
      writeFailures === 0 && writeLatencies.length === 120 && writeSummary.p95Ms <= 1000;
    report.checks.loadZeroLostOrDuplicatedRecords =
      lostWrites.length === 0 &&
      duplicates.length === 0 &&
      dbCheck.integrity === "ok" &&
      dbCheck.perfBaseGuides === 100 &&
      dbCheck.perfBaseVersions === 500 &&
      dbCheck.writeGuides === 120 &&
      dbCheck.writeVersions === 120 &&
      dbCheck.duplicateSlugs === 0 &&
      dbCheck.writeDuplicateVersions === 0;
  } finally {
    await client.close().catch(() => {});
    try {
      fs.rmSync(workRoot, { recursive: true, force: true });
    } catch {
      // temp cleanup best effort (Windows may hold SQLite files briefly)
    }
  }

  for (const [name, passed] of Object.entries(report.checks)) {
    if (!passed) overallOk = false;
  }
  report.ok = overallOk;
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(
    path.join(options.outputDir, "performance-summary.json"),
    `${JSON.stringify(report, null, 2)}\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(options.outputDir, "performance-summary.csv"),
    `${[
      ["metric", "value"],
      ["cold_start_median_ms", report.results.coldStart?.medianMs],
      ["cold_start_p95_ms", report.results.coldStart?.p95Ms],
      ["cold_start_max_ms", report.results.coldStart?.maxMs],
      ["restart_median_ms", report.results.restart?.medianMs],
      ["restart_max_ms", report.results.restart?.maxMs],
      ["load_read_p95_ms", report.results.load?.read?.p95Ms],
      ["load_write_p95_ms", report.results.load?.write?.p95Ms],
      ["heartbeat_backup_p95_ms", report.results.heartbeatDuringBackup?.p95Ms],
      ["heartbeat_backup_max_ms", report.results.heartbeatDuringBackup?.maxMs],
      ["ok", overallOk],
    ]
      .map((row) => row.join(","))
      .join("\n")}\n`,
    "utf8",
  );
  const writer = makeReportWriter(
    options.report ?? path.join(options.outputDir, "performance-report.json"),
    report,
  );
  writer.report.steps = Object.entries(report.checks).map(([name, passed]) => ({
    name,
    ok: Boolean(passed),
  }));
  writer.write();
  console.log(JSON.stringify({ ok: overallOk, checks: report.checks }));
  process.exit(overallOk ? 0 : 1);
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
  process.exit(1);
});
