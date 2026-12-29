import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

/** Shared helpers for D0b Windows installer / updater / performance scripts. */

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

export function run(command, args, options = {}) {
  const started = Date.now();
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout: options.timeoutMs ?? 180000,
    env: options.env ?? process.env,
    cwd: options.cwd,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    command,
    args,
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ? String(result.error.message ?? result.error) : null,
    durationMs: Date.now() - started,
  };
}

/** Environment with a cleaned PATH: Windows system directories only, no Node/npm/toolchain paths. */
export function cleanPathEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  env.PATH = "C:\\Windows\\System32;C:\\Windows";
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  delete env.npm_config_prefix;
  return env;
}

export function defaultPaths() {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) throw new Error("LOCALAPPDATA is not set");
  return {
    localAppData,
    installDir: path.join(localAppData, "Stalcraft Companion"),
    storageDir: path.join(localAppData, "StalcraftCompanion"),
    bundledNode: path.join(localAppData, "Stalcraft Companion", "resources", "node", "node.exe"),
    bundledSidecar: path.join(
      localAppData,
      "Stalcraft Companion",
      "resources",
      "sidecar",
      "index.mjs",
    ),
  };
}

export function findInstalledExecutable(installDir) {
  if (!fs.existsSync(installDir)) return null;
  const candidates = fs
    .readdirSync(installDir)
    .filter((name) => name.toLowerCase().endsWith(".exe"))
    .filter((name) => !name.toLowerCase().startsWith("uninstall"))
    .filter((name) => !name.toLowerCase().includes("setup"));
  if (candidates.length === 0) return null;
  const preferred = candidates.find((name) => name.toLowerCase() === "stalcraft-companion.exe");
  return path.join(installDir, preferred ?? candidates.sort()[0]);
}

export function findUninstaller(installDir) {
  if (!fs.existsSync(installDir)) return null;
  const candidates = fs
    .readdirSync(installDir)
    .filter(
      (name) => name.toLowerCase().endsWith(".exe") && name.toLowerCase().startsWith("uninstall"),
    );
  return candidates.length > 0 ? path.join(installDir, candidates.sort()[0]) : null;
}

export async function waitFor(predicate, timeoutMs, intervalMs = 250, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let value = null;
    try {
      value = await predicate();
    } catch {
      value = null;
    }
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label} after ${timeoutMs}ms`);
    await sleep(intervalMs);
  }
}

/** Runs the installed app in headless RPC mode with a clean PATH and parses its JSON output. */
export function runHeadlessRpc(exePath, method, params = {}, options = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "d0b-rpc-"));
  const paramsFile = path.join(tempDir, "params.json");
  fs.writeFileSync(paramsFile, JSON.stringify(params ?? {}), "utf8");
  try {
    const result = run(exePath, ["--headless", "rpc", method, paramsFile], {
      env: options.env ?? cleanPathEnv(),
      timeoutMs: options.timeoutMs ?? 120000,
    });
    const lines = (result.stdout ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    let parsed = null;
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === "object" && ("ok" in obj || "type" in obj)) parsed = obj;
      } catch {
        // ignore non-JSON lines
      }
    }
    if (!parsed) {
      return {
        ok: false,
        exitCode: result.status,
        error: {
          code: "NO_JSON_OUTPUT",
          message: `headless rpc produced no JSON output (exit ${result.status})`,
          stderr: result.stderr.slice(0, 500),
          stdout: result.stdout.slice(0, 500),
        },
        raw: result,
      };
    }
    return { ...parsed, exitCode: result.status, raw: result };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // temp cleanup best effort
    }
  }
}

export function expectHeadlessOk(response, label) {
  if (!response || response.ok !== true) {
    throw new Error(
      `${label} failed: ${JSON.stringify(response?.error ?? response).slice(0, 800)}`,
    );
  }
  return response.result;
}

export function makeReportWriter(reportPath, initial = {}) {
  const report = { ...initial, startedAt: new Date().toISOString(), steps: [] };
  return {
    report,
    record(name, ok, details = {}) {
      report.steps.push({ name, ok: Boolean(ok), at: new Date().toISOString(), ...details });
      console.log(`${ok ? "[PASS]" : "[FAIL]"} ${name}${details.note ? ` — ${details.note}` : ""}`);
    },
    write() {
      report.finishedAt = new Date().toISOString();
      const dir = path.dirname(reportPath);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    },
  };
}
