#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ensureDir,
  fileBytes,
  hostInfo,
  parseArgs,
  round,
  runNpm,
  sha256File,
  stats,
  writeCsv,
  writeJson,
  writeText,
} from "./lib.mjs";

/**
 * D0 acceptance: isolated SQLite driver comparison on Windows x64.
 * node:sqlite (Node 26.15.0 built-in) vs better-sqlite3 13.2.0.
 * Both run in a worker_threads connection owner with identical schema, seed
 * (100 guides / 500 versions / 6000 items), PRAGMAs and 24 readers + 8 writers
 * workload. better-sqlite3 is installed only into an isolated work directory;
 * the production bundle is not modified.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const expRoot = path.resolve(here, "..", "..");
const options = parseArgs(process.argv.slice(2));
const outputDir = ensureDir(
  path.resolve(options["output-dir"] ?? path.join(expRoot, "artifacts", "acceptance")),
);
const workDir = ensureDir(
  path.resolve(
    options["work-dir"] ??
      fs.mkdtempSync(path.join(process.env.TEMP ?? process.env.TMP ?? ".", "d0-sqlite-bench-")),
  ),
);
const betterVersion = String(options["better-sqlite3-version"] ?? "13.2.0");
const workerPath = path.join(expRoot, "acceptance", "bench", "sqlite-driver-worker.mjs");
const workerUrl = pathToFileURL(workerPath);
const readers = 24;
const writers = 8;
const readsPerReader = 10;
const writesPerWriter = 15;

function dirBytes(dir) {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirBytes(full);
    else total += fs.statSync(full).size;
  }
  return total;
}

function listFiles(dir, suffix) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, suffix));
    else if (!suffix || full.endsWith(suffix)) out.push(full);
  }
  return out;
}

function startDriverWorker(workerData) {
  const worker = new Worker(workerUrl, { workerData });
  const pending = new Map();
  let nextId = 1;
  let readyResolve;
  let readyReject;
  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  ready.catch(() => {});
  let fatal = null;
  worker.on("message", (msg) => {
    if (msg?.type === "ready") {
      readyResolve(msg);
      return;
    }
    if (msg && msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      entry.resolve(msg);
    }
  });
  worker.on("error", (error) => {
    fatal = String(error?.stack ?? error);
    readyReject(error);
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  });
  worker.on("exit", (code) => {
    if (code !== 0 && !fatal) {
      fatal = `worker exited with code ${code}`;
      readyReject(new Error(fatal));
      for (const entry of pending.values()) entry.reject(new Error(fatal));
      pending.clear();
    }
  });
  return {
    ready,
    request(message, timeoutMs = 180000) {
      return new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`driver worker timeout after ${timeoutMs}ms`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        worker.postMessage({ ...message, id });
      });
    },
    async terminate() {
      try {
        await worker.terminate();
      } catch {
        // already stopped after finalize
      }
    },
    get fatal() {
      return fatal;
    },
  };
}

function percentileStats(rows) {
  const result = stats(rows.map((row) => row.latencyMs));
  return result;
}

async function runDriver({ driver, modulePath, dbPath, dependency }) {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.rmSync(`${dbPath}${suffix}`, { force: true });
    } catch {
      // fresh path
    }
  }
  const harness = startDriverWorker({ driver, modulePath, dbPath });
  const startedAt = Date.now();
  let ready;
  try {
    ready = await harness.ready;
  } catch (error) {
    await harness.terminate();
    return {
      driver,
      ok: false,
      error: String(error?.stack ?? error),
      dependency,
      environment: hostInfo(),
    };
  }
  const startupMs = Date.now() - startedAt;
  const readRows = [];
  const writeRows = [];
  const record = (bucket, startedAtMs, response, extra = {}) => {
    bucket.push({
      latencyMs: performance.now() - startedAtMs,
      ok: response?.ok === true,
      error: response?.ok === true ? null : String(response?.error ?? "unknown error"),
      ...extra,
    });
  };

  const tasks = [];
  for (let reader = 0; reader < readers; reader += 1) {
    tasks.push(
      (async () => {
        for (let i = 0; i < readsPerReader; i += 1) {
          const index = reader * readsPerReader + i;
          const t0 = performance.now();
          let response;
          try {
            response = await harness.request({ type: "read", index });
          } catch (error) {
            response = { ok: false, error: String(error?.message ?? error) };
          }
          record(readRows, t0, response, { reader, index });
        }
      })(),
    );
  }
  for (let writer = 0; writer < writers; writer += 1) {
    tasks.push(
      (async () => {
        for (let seq = 1; seq <= writesPerWriter; seq += 1) {
          const t0 = performance.now();
          let response;
          try {
            response = await harness.request({ type: "write", writer, seq });
          } catch (error) {
            response = { ok: false, error: String(error?.message ?? error) };
          }
          record(writeRows, t0, response, { writer, seq });
        }
      })(),
    );
  }
  await Promise.all(tasks);
  let finalizeResponse;
  try {
    finalizeResponse = await harness.request({ type: "finalize" }, 120000);
  } catch (error) {
    finalizeResponse = { ok: false, error: String(error?.message ?? error) };
  }
  await harness.terminate();

  const readErrors = readRows.filter((row) => !row.ok).length;
  const writeErrors = writeRows.filter((row) => !row.ok).length;
  const counts = finalizeResponse?.ok ? finalizeResponse.result.counts : null;
  const read = percentileStats(readRows);
  const write = percentileStats(writeRows);
  const checks = {
    harnessCompleted: finalizeResponse?.ok === true,
    noReadErrors: readErrors === 0,
    noWriteErrors: writeErrors === 0,
    integrityOk: counts?.integrityOk === true,
    noLostRecords:
      counts !== null &&
      counts.lostGuides === 0 &&
      counts.lostVersions === 0 &&
      counts.lostItems === 0 &&
      counts.lostWrites === 0,
    noDuplicates: counts !== null && counts.duplicateSlugs === 0 && counts.duplicateVersions === 0,
  };
  const ok = Object.values(checks).every(Boolean);
  return {
    driver,
    ok,
    checks,
    runtimeNode: ready.node,
    modulesAbi: ready.modulesAbi,
    sqliteVersion: ready.sqliteVersion,
    seedMs: ready.seedMs,
    startupMs,
    seed: ready.seed,
    workload: ready.workload,
    read: { ...read, errors: readErrors },
    write: { ...write, errors: writeErrors },
    database: counts,
    dbBytes: fileBytes(dbPath),
    dependency,
    errors: {
      reads: readRows.filter((row) => !row.ok).slice(0, 5),
      writes: writeRows.filter((row) => !row.ok).slice(0, 5),
      finalize: finalizeResponse?.ok ? null : String(finalizeResponse?.error ?? "finalize failed"),
    },
    finishedAt: new Date().toISOString(),
  };
}

async function main() {
  const depsDir = ensureDir(path.join(workDir, "driver-deps"));
  const installResult = runNpm(
    [
      "install",
      "--prefix",
      depsDir,
      `better-sqlite3@${betterVersion}`,
      "--no-save",
      "--no-audit",
      "--no-fund",
    ],
    { cwd: depsDir, timeoutMs: 300000 },
  );
  writeText(
    path.join(outputDir, "logs", "better-sqlite3-install.log"),
    `${installResult.command}\nstatus=${installResult.status}\n--- stdout ---\n${installResult.stdout}\n--- stderr ---\n${installResult.stderr}\n`,
  );
  const requireFromDeps = createRequire(path.join(depsDir, "noop.cjs"));
  let betterModulePath = null;
  let betterPackageJson = null;
  let installError = null;
  if (installResult.status === 0) {
    try {
      betterModulePath = requireFromDeps.resolve("better-sqlite3");
      const packageDir = path.dirname(path.dirname(betterModulePath));
      betterPackageJson = JSON.parse(
        fs.readFileSync(path.join(packageDir, "package.json"), "utf8"),
      );
    } catch (error) {
      installError = String(error?.stack ?? error);
    }
  } else {
    installError = `npm install exited ${installResult.status}: ${installResult.stderr.slice(-1000)}`;
  }
  const betterPackageDir = betterPackageJson
    ? path.dirname(path.dirname(betterModulePath))
    : path.join(depsDir, "node_modules", "better-sqlite3");
  const nativeFiles = listFiles(depsDir, ".node").map((file) => ({
    file: path.relative(depsDir, file).replaceAll("\\", "/"),
    bytes: fs.statSync(file).size,
    sha256: sha256File(file),
  }));
  const win32X64 =
    nativeFiles.find((entry) => entry.file.endsWith("prebuilds/win32-x64.node")) ?? null;
  const betterDependency = {
    package: "better-sqlite3",
    pinnedVersion: betterVersion,
    installedVersion: betterPackageJson?.version ?? null,
    installStatus: installResult.status,
    installError,
    modulePath: betterModulePath,
    nodeModulesBytes: dirBytes(path.join(depsDir, "node_modules")),
    packageBytes: dirBytes(betterPackageDir),
    nativeAddonFiles: nativeFiles,
    win32X64AddonBytes: win32X64?.bytes ?? null,
    win32X64AddonSha256: win32X64?.sha256 ?? null,
    packagingNote:
      "Third-party native addon: package ships platform prebuilds (win32-x64.node) and must match the Node ABI; packaging requires a real .node file on disk or controlled extraction.",
  };
  const nodeSqliteDependency = {
    package: "node:sqlite",
    pinnedVersion: `built-in Node ${process.versions.node}`,
    installedVersion: null,
    modulePath: null,
    nodeModulesBytes: 0,
    packageBytes: 0,
    nativeAddonFiles: [],
    win32X64AddonBytes: 0,
    win32X64AddonSha256: null,
    packagingNote:
      "Built into the bundled node.exe runtime; no third-party dependency or separate native addon file.",
  };

  const results = [];
  const nodeSqliteDb = path.join(workDir, "bench-node-sqlite.db");
  results.push(
    await runDriver({
      driver: "node:sqlite",
      modulePath: null,
      dbPath: nodeSqliteDb,
      dependency: nodeSqliteDependency,
    }),
  );
  let betterResult;
  if (betterModulePath) {
    betterResult = await runDriver({
      driver: "better-sqlite3",
      modulePath: betterModulePath,
      dbPath: path.join(workDir, "bench-better-sqlite3.db"),
      dependency: betterDependency,
    });
  } else {
    betterResult = {
      driver: "better-sqlite3",
      ok: false,
      error: installError,
      dependency: betterDependency,
    };
  }
  results.push(betterResult);

  const overallOk = results.every((entry) => entry.ok === true);
  const summary = {
    generatedAt: new Date().toISOString(),
    ok: overallOk,
    methodology: {
      schema: "guides + guide_versions + guide_version_items (same DDL for both drivers)",
      seed: { guides: 100, versions: 500, items: 6000 },
      profile: { readers, writesPerReader: readsPerReader, writers, writesPerWriter },
      pragmas: [
        "journal_mode=WAL",
        "foreign_keys=ON",
        "recursive_triggers=ON",
        "busy_timeout=5000",
        "synchronous=FULL",
        "trusted_schema=OFF",
      ],
      latency:
        "measured in main thread from send to worker response (includes IPC/queue wait); nearest-rank percentiles",
      isolation:
        "better-sqlite3 installed only under acceptance work directory; production bundle untouched",
    },
    environment: hostInfo(),
    drivers: results,
    conclusion:
      "Both drivers were measured under the same workload. D0b production remains on built-in node:sqlite; no production bundle change is made by this benchmark.",
  };
  writeJson(path.join(outputDir, "sqlite-driver-comparison.json"), summary);
  const csvRows = [];
  for (const entry of results) {
    csvRows.push({
      driver: entry.driver,
      ok: entry.ok,
      installed_version:
        entry.dependency?.installedVersion ?? (entry.driver === "node:sqlite" ? "builtin" : ""),
      sqlite_version: entry.sqliteVersion ?? "",
      runtime_node: entry.runtimeNode ?? "",
      errors: (entry.read?.errors ?? 0) + (entry.write?.errors ?? 0),
      read_p50_ms: entry.read?.p50Ms ?? "",
      read_p95_ms: entry.read?.p95Ms ?? "",
      read_p99_ms: entry.read?.p99Ms ?? "",
      write_p50_ms: entry.write?.p50Ms ?? "",
      write_p95_ms: entry.write?.p95Ms ?? "",
      write_p99_ms: entry.write?.p99Ms ?? "",
      integrity: entry.database?.integrity ?? "",
      lost_guides: entry.database?.lostGuides ?? "",
      lost_versions: entry.database?.lostVersions ?? "",
      lost_items: entry.database?.lostItems ?? "",
      lost_writes: entry.database?.lostWrites ?? "",
      duplicate_slugs: entry.database?.duplicateSlugs ?? "",
      duplicate_versions: entry.database?.duplicateVersions ?? "",
      dependency_bytes: entry.dependency?.packageBytes ?? "",
      win32_x64_addon_bytes: entry.dependency?.win32X64AddonBytes ?? "",
      seed_ms: entry.seedMs ?? "",
    });
  }
  writeCsv(path.join(outputDir, "sqlite-driver-comparison.csv"), Object.keys(csvRows[0]), csvRows);
  const compact = results.map((entry) => ({
    driver: entry.driver,
    ok: entry.ok,
    checks: entry.checks,
    read: entry.read,
    write: entry.write,
    database: entry.database,
    dependencyBytes: entry.dependency?.packageBytes,
    nativeAddonBytes: entry.dependency?.win32X64AddonBytes,
    installedVersion: entry.dependency?.installedVersion,
    runtimeNode: entry.runtimeNode,
    sqliteVersion: entry.sqliteVersion,
  }));
  console.log(
    JSON.stringify({ step: "sqlite-driver-comparison", ok: overallOk, drivers: compact }),
  );
  if (!overallOk) process.exitCode = 1;
}

main().catch((error) => {
  const failure = {
    generatedAt: new Date().toISOString(),
    ok: false,
    error: String(error?.stack ?? error),
    environment: hostInfo(),
  };
  writeJson(path.join(outputDir, "sqlite-driver-comparison.json"), failure);
  console.error(
    JSON.stringify({ step: "sqlite-driver-comparison", ok: false, error: failure.error }),
  );
  process.exit(1);
});
