const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Worker } = require("node:worker_threads");

/**
 * Minimal reproducible sidecar fixture for the D0 packaging comparison.
 * It spawns a worker_threads DB actor that opens node:sqlite, writes a probe
 * row, runs integrity_check and reports back. The same commonjs files run as:
 * - node.exe + resources (plain files),
 * - Node SEA (worker script embedded as a SEA asset, extracted at runtime),
 * - a pkg-compatible single executable (worker file bundled as pkg asset and
 *   extracted from the snapshot at runtime).
 */
const startedAt = performance.now();

function resolveWorker() {
  let sea = null;
  try {
    sea = require("node:sea");
  } catch {
    // node:sea may be unavailable in a pkg snapshot
  }
  if (sea && typeof sea.isSea === "function" && sea.isSea()) {
    const dir = path.join(os.tmpdir(), `d0-accept-sea-${process.pid}-${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });
    const workerPath = path.join(dir, "minimal-worker.cjs");
    fs.writeFileSync(workerPath, sea.getAsset("minimal-worker.cjs", "utf8"), "utf8");
    return { workerPath, cleanupDir: dir, packaging: "sea" };
  }
  if (process.pkg) {
    const dir = path.join(os.tmpdir(), `d0-accept-pkg-${process.pid}-${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });
    const workerPath = path.join(dir, "minimal-worker.cjs");
    fs.writeFileSync(workerPath, fs.readFileSync(path.join(__dirname, "minimal-worker.cjs")));
    return { workerPath, cleanupDir: dir, packaging: "pkg" };
  }
  return {
    workerPath: path.join(__dirname, "minimal-worker.cjs"),
    cleanupDir: null,
    packaging: "file",
  };
}

async function main() {
  const { workerPath, cleanupDir, packaging } = resolveWorker();
  try {
    const workerResult = await new Promise((resolve, reject) => {
      const worker = new Worker(workerPath);
      let settled = false;
      worker.once("message", (message) => {
        settled = true;
        resolve(message);
        void worker.terminate();
      });
      worker.once("error", (error) => {
        settled = true;
        reject(error);
      });
      worker.once("exit", (code) => {
        if (!settled) reject(new Error(`worker exited before result (code ${code})`));
      });
    });
    console.log(
      JSON.stringify({
        ok: Boolean(workerResult && workerResult.ok),
        packaging,
        execPath: process.execPath,
        execArgv: process.execArgv,
        node: process.versions.node,
        startupMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
        worker: workerResult,
      }),
    );
  } finally {
    if (cleanupDir) {
      try {
        fs.rmSync(cleanupDir, { recursive: true, force: true });
      } catch {
        // temp asset cleanup is best effort
      }
    }
  }
}

main().catch((error) => {
  console.error(
    JSON.stringify({
      ok: false,
      packaging: process.pkg ? "pkg" : "file",
      error: String((error && error.stack) || error),
    }),
  );
  process.exit(1);
});
