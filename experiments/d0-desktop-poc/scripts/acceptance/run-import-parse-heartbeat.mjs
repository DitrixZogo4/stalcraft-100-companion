#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  ensureDir,
  hostInfo,
  parseArgs,
  round,
  sha256File,
  stats,
  writeCsv,
  writeJson,
  writeText,
} from "./lib.mjs";

/**
 * D0 acceptance: heartbeat during representative JSONL import/parse.
 * - dataset: 100 guides, 500 versions, 6000 note items (JSON Lines).
 * - parsing/preparation runs in the sidecar main thread (test-only RPC) with
 *   setImmediate yields; writes run through the real DB actor transaction lease.
 * - production RPC surface is not changed; the handler lives only in
 *   test-service.mjs (excluded from the production bundle by the guard).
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
      fs.mkdtempSync(path.join(process.env.TEMP ?? process.env.TMP ?? ".", "d0-import-bench-")),
  ),
);
const intervalMs = Number(options["interval-ms"] ?? 10);
const expected = {
  guides: 100,
  versionsPerGuide: 5,
  versions: 500,
  itemsPerVersion: 12,
  items: 6000,
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function generateDataset(filePath) {
  const lines = [];
  for (let g = 0; g < expected.guides; g += 1) {
    const slug = `acceptance-guide-${String(g + 1).padStart(3, "0")}`;
    const versions = [];
    for (let v = 1; v <= expected.versionsPerGuide; v += 1) {
      const items = [];
      for (let i = 0; i < expected.itemsPerVersion; i += 1) {
        const repeat = 4 + ((g + v + i) % 3);
        const note =
          `Guide ${g + 1} version ${v} note ${i + 1}: ` +
          `репрезентативный текст для проверки импорта и heartbeat. `.repeat(repeat);
        items.push({ type: "note", note: note.slice(0, 1900) });
      }
      versions.push({ changeSummary: `Acceptance import v${v}`, items });
    }
    lines.push(JSON.stringify({ slug, title: `Acceptance guide ${g + 1}`, versions }));
  }
  fs.writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
  return {
    lines: lines.length,
    guides: expected.guides,
    versions: expected.versions,
    items: expected.items,
    bytes: fs.statSync(filePath).size,
    sha256: sha256File(filePath),
  };
}

class SidecarClient {
  constructor(entry, dbPath) {
    this.entry = entry;
    this.dbPath = dbPath;
    this.nextId = 1;
    this.pending = new Map();
    this.stdoutMessages = [];
    this.stderr = "";
    this.exited = null;
    this.ready = null;
    this._readyResolve = null;
    this._readyReject = null;
    this.readyPromise = new Promise((resolve, reject) => {
      this._readyResolve = resolve;
      this._readyReject = reject;
    });
    this.readyPromise.catch(() => {});
  }

  start() {
    this.child = spawn(process.execPath, [this.entry, "--db", this.dbPath], {
      cwd: expRoot,
      env: { ...process.env, D0B_SCHEDULER_INITIAL_DELAY_MS: "60000" },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });
    const rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this._rl = rl;
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      this.stdoutMessages.push(msg);
      if (msg.type === "ready") {
        this.ready = msg;
        this._readyResolve?.(msg);
        return;
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        entry.resolve(msg);
      }
    });
    this.child.on("exit", (code, signal) => {
      this.exited = { code, signal };
      this._readyReject?.(
        new Error(`sidecar exited before ready (code ${code}, signal ${signal})`),
      );
      for (const entry of this.pending.values()) {
        entry.reject(new Error(`sidecar exited (code ${code}, signal ${signal})`));
      }
      this.pending.clear();
    });
    return this.readyPromise;
  }

  request(method, params = {}, timeoutMs = 180000) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout waiting for ${method} after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  async close(timeoutMs = 10000) {
    try {
      this.child.stdin.end();
    } catch {
      // already closed
    }
    if (this.exited) return this.exited;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    try {
      this.child.kill("SIGKILL");
    } catch {
      // already gone
    }
    try {
      this._rl?.close();
    } catch {
      // ignore
    }
    return this.exited;
  }
}

async function main() {
  const datasetPath = path.join(workDir, "import-dataset.jsonl");
  const dbPath = path.join(workDir, "import-heartbeat.db");
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.rmSync(`${dbPath}${suffix}`, { force: true });
    } catch {
      // fresh DB path
    }
  }
  const dataset = generateDataset(datasetPath);
  const entry = path.resolve(
    options.entry ?? path.join(expRoot, "sidecar", "src", "index.test.mjs"),
  );
  if (!fs.existsSync(entry)) throw new Error(`sidecar test entry not found: ${entry}`);

  const client = new SidecarClient(entry, dbPath);
  const rows = [];
  let importDone = false;
  let heartbeatError = null;
  let importResponse = null;
  let shutdownExit = null;
  try {
    const ready = await client.start();
    const overallStart = performance.now();
    const heartbeatLoop = (async () => {
      while (!importDone) {
        const sentAt = performance.now();
        const atMs = sentAt - overallStart;
        let ok = false;
        try {
          const response = await client.request("health", {}, 10000);
          ok = response.ok === true && response.result?.status === "ok";
        } catch (error) {
          if (!heartbeatError) heartbeatError = String(error?.message ?? error);
        }
        const latencyMs = performance.now() - sentAt;
        rows.push({
          seq: rows.length + 1,
          at_ms: round(atMs),
          latency_ms: round(latencyMs),
          ok,
        });
        await sleep(intervalMs);
      }
    })();

    importResponse = await client.request("test.importGuidesJsonl", { datasetPath }, 300000);
    importDone = true;
    await heartbeatLoop;
    if (!importResponse.ok) {
      throw new Error(
        `import failed: ${importResponse.error?.code} ${importResponse.error?.message}`,
      );
    }

    const sql = async (query) => {
      const response = await client.request("test.execSql", { sql: query }, 30000);
      if (!response.ok)
        throw new Error(`query failed: ${response.error?.code} ${response.error?.message}`);
      return response.result;
    };
    const integrityResponse = await client.request("test.integrityCheck", {}, 30000);
    const countGuides = Number((await sql("SELECT COUNT(*) AS n FROM guides")).rows[0].n);
    const countVersions = Number((await sql("SELECT COUNT(*) AS n FROM guide_versions")).rows[0].n);
    const countItems = Number(
      (await sql("SELECT COUNT(*) AS n FROM guide_version_items")).rows[0].n,
    );
    const countPublished = Number(
      (await sql("SELECT COUNT(*) AS n FROM guide_versions WHERE status = 'published'")).rows[0].n,
    );
    const duplicateSlugs = Number(
      (
        await sql(
          "SELECT COUNT(*) AS n FROM (SELECT slug FROM guides GROUP BY slug HAVING COUNT(*) > 1)",
        )
      ).rows[0].n,
    );
    const duplicateVersions = Number(
      (
        await sql(
          "SELECT COUNT(*) AS n FROM (SELECT guide_id, version_no FROM guide_versions GROUP BY guide_id, version_no HAVING COUNT(*) > 1)",
        )
      ).rows[0].n,
    );

    const latencies = rows.filter((row) => row.ok).map((row) => row.latency_ms);
    const heartbeat = stats(latencies);
    const failedHeartbeats = rows.filter((row) => !row.ok).length;
    const integrityOk = integrityResponse.ok === true && integrityResponse.result?.ok === true;
    const lostGuides = expected.guides - countGuides;
    const lostVersions = expected.versions - countVersions;
    const lostItems = expected.items - countItems;
    const checks = {
      heartbeatP95Within100ms: heartbeat.p95Ms !== null && heartbeat.p95Ms <= 100,
      heartbeatMaxWithin500ms: heartbeat.maxMs !== null && heartbeat.maxMs <= 500,
      noFailedHeartbeats: failedHeartbeats === 0,
      guidesExact: countGuides === expected.guides,
      versionsExact: countVersions === expected.versions && countPublished === expected.versions,
      itemsExact: countItems === expected.items,
      noLostRecords: lostGuides === 0 && lostVersions === 0 && lostItems === 0,
      noDuplicateRecords: duplicateSlugs === 0 && duplicateVersions === 0,
      integrityOk,
    };
    const passed = Object.values(checks).every(Boolean);
    shutdownExit = await client.close();
    const shutdownAck =
      client.stdoutMessages.find((msg) => msg.type === "shutdown_complete") ?? null;

    const summary = {
      generatedAt: new Date().toISOString(),
      ok: passed,
      criteria: {
        heartbeatP95MsMax: 100,
        heartbeatMaxMsMax: 500,
        expectedGuides: expected.guides,
        expectedVersions: expected.versions,
        expectedItems: expected.items,
        zeroLostOrDuplicated: true,
        integrityCheck: "ok",
      },
      checks,
      heartbeat: {
        intervalMs,
        sampleCount: rows.length,
        failedSamples: failedHeartbeats,
        ...heartbeat,
      },
      dataset: { ...dataset, path: datasetPath },
      import: importResponse.result,
      database: {
        guides: countGuides,
        versions: countVersions,
        publishedVersions: countPublished,
        items: countItems,
        duplicateSlugs,
        duplicateVersions,
        lostGuides,
        lostVersions,
        lostItems,
        integrityOk,
        integrityResult: integrityResponse.result?.result ?? null,
      },
      sidecar: {
        entry,
        dbPath,
        readyNode: ready?.node ?? null,
        shutdownExit,
        shutdownAck,
      },
      heartbeatError,
      environment: hostInfo(),
    };
    writeCsv(
      path.join(outputDir, "heartbeat-import-parse.csv"),
      ["seq", "at_ms", "latency_ms", "ok"],
      rows,
    );
    writeJson(path.join(outputDir, "heartbeat-import-parse-summary.json"), summary);
    writeText(path.join(outputDir, "logs", "heartbeat-import-sidecar-stderr.log"), client.stderr);
    console.log(JSON.stringify({ step: "heartbeat-import-parse", ok: passed, heartbeat, checks }));
    if (!passed) process.exitCode = 1;
  } catch (error) {
    importDone = true;
    if (!shutdownExit) shutdownExit = await client.close().catch(() => null);
    const failure = {
      generatedAt: new Date().toISOString(),
      ok: false,
      error: String(error?.stack ?? error),
      dataset: { ...dataset, path: datasetPath },
      heartbeatSamples: rows.length,
      heartbeat: stats(rows.filter((row) => row.ok).map((row) => row.latency_ms)),
      environment: hostInfo(),
    };
    writeJson(path.join(outputDir, "heartbeat-import-parse-summary.json"), failure);
    writeCsv(
      path.join(outputDir, "heartbeat-import-parse.csv"),
      ["seq", "at_ms", "latency_ms", "ok"],
      rows,
    );
    writeText(path.join(outputDir, "logs", "heartbeat-import-sidecar-stderr.log"), client.stderr);
    console.error(
      JSON.stringify({ step: "heartbeat-import-parse", ok: false, error: failure.error }),
    );
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(
    JSON.stringify({
      step: "heartbeat-import-parse",
      ok: false,
      error: String(error?.stack ?? error),
    }),
  );
  process.exit(1);
});
