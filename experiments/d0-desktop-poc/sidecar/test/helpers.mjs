import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Absolute path of the test sidecar entrypoint (adds test.* RPC handlers). */
export const SIDECAR_ENTRY = path.resolve(here, "..", "src", "index.test.mjs");
/** Absolute path of the production sidecar entrypoint (no test.* RPC handlers). */
export const PRODUCTION_SIDECAR_ENTRY = path.resolve(here, "..", "src", "index.mjs");

/**
 * Creates an isolated temp directory owned by the test (removed in cleanup()).
 * @param {string} [prefix]
 */
export function makeTempDir(prefix = "d0a-test-") {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Test harness for spawning the real sidecar process over JSONL stdio.
 */
export class SidecarProcess {
  /**
   * @param {{ dbPath?: string, env?: Record<string, string>, args?: string[], production?: boolean, storageDir?: string, entry?: string, cleanupDir?: string | null }} [options]
   */
  constructor(options = {}) {
    this.ownsDir = !options.dbPath && !options.storageDir;
    this.storageDir = options.storageDir ?? null;
    this.dbPath = this.storageDir
      ? null
      : (options.dbPath ?? path.join(makeTempDir(), "poc.sqlite"));
    this.cleanupDir =
      options.cleanupDir !== undefined
        ? options.cleanupDir
        : this.storageDir
          ? this.storageDir
          : this.ownsDir
            ? path.dirname(this.dbPath)
            : null;
    const entry = options.entry ?? (options.production ? PRODUCTION_SIDECAR_ENTRY : SIDECAR_ENTRY);
    const spawnArgs = this.storageDir
      ? [entry, "--storage", this.storageDir, ...(options.args ?? [])]
      : [entry, "--db", this.dbPath, ...(options.args ?? [])];
    this.stderr = "";
    /** @type {any[]} */
    this.stdoutLines = [];
    /** @type {string[]} */
    this.stderrLines = [];
    this.nextId = 1;
    this.pending = new Map();
    this.exited = null;
    this.ready = null;
    this.child = spawn(process.execPath, spawnArgs, {
      cwd: path.resolve(here, ".."),
      env: {
        ...process.env,
        // Keep the backup scheduler quiet unless a test opts in with its own value.
        D0B_SCHEDULER_INITIAL_DELAY_MS: "60000",
        ...(options.env ?? {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.stderrPartial = "";
    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
      this.stderrPartial += chunk;
      const lines = this.stderrPartial.split(/\r?\n/);
      this.stderrPartial = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) this.stderrLines.push(line);
    });
    this._rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this._readyResolve = null;
    this._readyReject = null;
    this.readyPromise = new Promise((resolve, reject) => {
      this._readyResolve = resolve;
      this._readyReject = reject;
    });
    // Startup-failure tests may only await waitExit(); keep the pre-ready rejection observed.
    this.readyPromise.catch(() => {});
    this._rl.on("line", (line) => this._onLine(line));
    this.child.on("exit", (code, signal) => {
      this.exited = { code, signal };
      this._readyReject?.(
        new Error(`sidecar exited before ready (code ${code}, signal ${signal}): ${this.stderr}`),
      );
      for (const entry of this.pending.values()) {
        entry.reject(
          new Error(
            `sidecar exited (code ${code}, signal ${signal}) while waiting for response: ${this.stderr}`,
          ),
        );
      }
      this.pending.clear();
    });
    this.child.on("error", (error) => this._readyReject?.(error));
  }

  _onLine(line) {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this.stdoutLines.push({ nonJson: line });
      return;
    }
    this.stdoutLines.push(msg);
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
  }

  waitReady(timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`sidecar not ready within ${timeoutMs}ms; stderr=${this.stderr}`)),
        timeoutMs,
      );
      this.readyPromise.then(
        (ready) => {
          clearTimeout(timer);
          resolve(ready);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  /** Writes a raw line (or raw bytes) to stdin without waiting for a response. */
  sendRaw(line) {
    this.child.stdin.write(line.endsWith("\n") ? line : `${line}\n`);
  }

  /** Writes raw bytes exactly as given (no LF appended). */
  writeRaw(text) {
    this.child.stdin.write(text);
  }

  /** Waits until a previously received stdout message matches predicate. */
  async waitFor(predicate, timeoutMs = 5000) {
    const startedAt = Date.now();
    for (;;) {
      const found = this.stdoutLines.find(predicate);
      if (found) return found;
      if (this.exited)
        throw new Error(`sidecar exited while waiting for stdout message: ${this.stderr}`);
      if (Date.now() - startedAt > timeoutMs)
        throw new Error(`timed out waiting for stdout message after ${timeoutMs}ms`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** Sends a request and resolves with the full response envelope (never throws on ok:false). */
  request(method, params = {}, { timeoutMs = 15000, id } = {}) {
    const reqId = id ?? this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`no response for ${method} within ${timeoutMs}ms; stderr=${this.stderr}`));
      }, timeoutMs);
      this.pending.set(reqId, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.child.stdin.write(`${JSON.stringify({ id: reqId, method, params })}\n`);
    });
  }

  /** Sends a request and returns result, throwing an Error with code/details on ok:false. */
  async call(method, params = {}, options) {
    const response = await this.request(method, params, options);
    if (response.ok) return response.result;
    const error = new Error(`${response.error?.code}: ${response.error?.message}`);
    error.code = response.error?.code;
    error.details = response.error?.details;
    throw error;
  }

  waitExit(timeoutMs = 5000) {
    if (this.exited) return Promise.resolve(this.exited);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`sidecar did not exit within ${timeoutMs}ms`)),
        timeoutMs,
      );
      this.child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
  }

  async close() {
    try {
      this.child.stdin.end();
    } catch {
      // already closed
    }
    await this.waitExit(5000);
  }

  async kill() {
    if (this.exited) return;
    this.child.kill("SIGKILL");
    await this.waitExit(5000).catch(() => {});
  }

  /** Parsed JSON stderr log records (if any line is not JSON it is skipped). */
  stderrRecords() {
    const records = [];
    for (const line of this.stderrLines) {
      try {
        records.push(JSON.parse(line));
      } catch {
        // non-JSON stderr noise is intentionally ignored
      }
    }
    return records;
  }

  cleanup() {
    try {
      this.child.kill("SIGKILL");
    } catch {
      // ignore
    }
    try {
      this._rl.close();
    } catch {
      // ignore
    }
    // Remove only the isolated temp directory this test created/owns.
    try {
      if (this.cleanupDir) rmSync(this.cleanupDir, { recursive: true, force: true });
    } catch {
      // Windows may still hold the WAL file briefly; temp dir is disposable either way
    }
  }
}
