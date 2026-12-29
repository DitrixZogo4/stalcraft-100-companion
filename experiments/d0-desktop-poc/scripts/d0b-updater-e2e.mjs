#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  cleanPathEnv,
  defaultPaths,
  expectHeadlessOk,
  makeReportWriter,
  run,
  runHeadlessRpc,
  sha256File,
  waitFor,
} from "./lib/d0b.mjs";

/**
 * D0b updater N -> N+1 E2E against the installed application:
 * - builds update manifests served from a local HTTP server (test-signed);
 * - rejects a tampered signature and keeps N + data;
 * - updates N -> N+1 through the Tauri updater (pre-update backup + confirmed
 *   sidecar shutdown before installer launch);
 * - verifies the new appVersion, preserved guide data and pre-update backup;
 * - rejects a downgrade manifest.
 */

function parseArgs(argv) {
  const options = {
    exe: null,
    updateDir: null,
    signature: null,
    report: path.join(process.cwd(), "updater-report.json"),
    expectedCurrent: "0.1.0",
    targetVersion: "0.2.0",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--exe") options.exe = path.resolve(argv[++i]);
    else if (arg === "--update-dir") options.updateDir = path.resolve(argv[++i]);
    else if (arg === "--signature") options.signature = path.resolve(argv[++i]);
    else if (arg === "--report") options.report = path.resolve(argv[++i]);
    else if (arg === "--expected-current") options.expectedCurrent = argv[++i];
    else if (arg === "--target-version") options.targetVersion = argv[++i];
  }
  if (!options.exe) throw new Error("--exe <installed exe> is required");
  if (!options.updateDir)
    throw new Error("--update-dir <dir containing N+1 setup exe> is required");
  if (!options.signature) throw new Error("--signature <N+1 setup .sig file> is required");
  return options;
}

function parseJsonLines(text) {
  const out = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const value = JSON.parse(trimmed);
      if (value && typeof value === "object") out.push(value);
    } catch {
      // ignore non-JSON
    }
  }
  return out;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const paths = defaultPaths();
  const writer = makeReportWriter(options.report, {
    exe: options.exe,
    updateDir: options.updateDir,
    expectedCurrent: options.expectedCurrent,
    targetVersion: options.targetVersion,
  });
  let server = null;
  let overallOk = true;

  const setupExePath = path.join(options.updateDir, "StalcraftCompanion-setup.exe");
  if (!fs.existsSync(setupExePath)) throw new Error(`N+1 setup exe not found: ${setupExePath}`);
  const setupBytes = fs.readFileSync(setupExePath);
  const signature = fs.readFileSync(options.signature, "utf8").trim();
  // Tauri wraps the minisign signature box as base64 in the .sig file. Tamper the
  // actual cryptographic signature line inside the decoded box: changing only the
  // "untrusted comment" bytes would leave the signature valid.
  const tamperSignature = (sig) => {
    let box = sig;
    let encoded = false;
    const decoded = Buffer.from(sig, "base64").toString("utf8");
    if (decoded.includes("untrusted comment:")) {
      box = decoded;
      encoded = true;
    }
    const lines = box.split(/\r?\n/);
    const targetIndex = lines.length >= 4 ? 1 : 0;
    const line = lines[targetIndex] ?? "";
    if (line.length < 8) throw new Error("unexpected signature format for tamper test");
    const idx = Math.floor(line.length / 2);
    const replacement = line[idx] === "A" ? "B" : "A";
    lines[targetIndex] = `${line.slice(0, idx)}${replacement}${line.slice(idx + 1)}`;
    const tampered = lines.join("\n");
    return encoded ? Buffer.from(tampered, "utf8").toString("base64") : tampered;
  };
  const tamperedSignature = tamperSignature(signature);
  if (tamperedSignature === signature) {
    throw new Error("failed to tamper signature for negative test");
  }

  const manifestFor = (port, version, sig) => ({
    version,
    notes: `D0b test update ${version} (ephemeral CI test signing key)`,
    pub_date: new Date().toISOString(),
    platforms: {
      "windows-x86_64": {
        signature: sig,
        url: `http://127.0.0.1:${port}/good/StalcraftCompanion-setup.exe`,
      },
    },
  });

  server = http.createServer((req, res) => {
    const port = server.address().port;
    const urlPath = (req.url ?? "").split("?")[0];
    if (urlPath === "/good/latest.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(manifestFor(port, options.targetVersion, signature)));
      return;
    }
    if (urlPath === "/bad/latest.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(manifestFor(port, options.targetVersion, tamperedSignature)));
      return;
    }
    if (urlPath === "/downgrade/latest.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(manifestFor(port, options.expectedCurrent, signature)));
      return;
    }
    if (urlPath === "/good/StalcraftCompanion-setup.exe") {
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": setupBytes.length,
      });
      res.end(setupBytes);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  console.log(
    JSON.stringify({ updaterTestServer: baseUrl, updateExeSha256: sha256File(setupExePath) }),
  );
  const env = cleanPathEnv();
  // Must be asynchronous: the local update HTTP server runs in this same Node
  // process and needs the event loop to serve manifests and installer bytes.
  const updateRun = (manifestPath) =>
    new Promise((resolve) => {
      const child = spawn(options.exe, ["--headless", "update", `${baseUrl}${manifestPath}`], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 180000);
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ status: code, signal, stdout, stderr, jsonLines: parseJsonLines(stdout) });
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        resolve({
          status: null,
          signal: null,
          stdout,
          stderr: `${stderr}\n${error.message}`,
          jsonLines: parseJsonLines(stdout),
        });
      });
    });

  const step = async (name, action) => {
    try {
      const details = (await action()) ?? {};
      writer.record(name, true, { details });
      console.log(JSON.stringify({ step: name, details }));
      return details;
    } catch (error) {
      overallOk = false;
      writer.record(name, false, { error: String(error?.message ?? error) });
      throw error;
    }
  };

  try {
    let guideSnapshot = null;
    await step("pre-update state on N", async () => {
      const health = expectHeadlessOk(
        runHeadlessRpc(options.exe, "health", {}, { env }),
        "health before update",
      );
      if (health.appVersion !== options.expectedCurrent) {
        throw new Error(
          `installed version ${health.appVersion} != expected ${options.expectedCurrent}`,
        );
      }
      const list = expectHeadlessOk(
        runHeadlessRpc(options.exe, "guides.list", {}, { env }),
        "guides.list before update",
      );
      if (!list.guides.some((g) => g.slug === "d0b-installer-guide")) {
        throw new Error("expected pre-existing guide d0b-installer-guide before update");
      }
      guideSnapshot = list.guides
        .map((g) => ({ slug: g.slug, latestPublishedVersionNo: g.latestPublishedVersionNo }))
        .sort((a, b) => a.slug.localeCompare(b.slug));
      const backups = expectHeadlessOk(
        runHeadlessRpc(options.exe, "backups.list", {}, { env }),
        "backups.list before update",
      );
      return {
        appVersion: health.appVersion,
        guides: guideSnapshot,
        backupCount: backups.backups.length,
      };
    });

    await step("tampered signature is rejected; app stays on N with data intact", async () => {
      const result = await updateRun("/bad/latest.json");
      const errorLine = result.jsonLines.find((line) => line.ok === false);
      if (result.status === 0 || !errorLine) {
        throw new Error(
          `tampered update must fail; exit=${result.status} stdout=${result.stdout.slice(0, 500)}`,
        );
      }
      const serialized = JSON.stringify(errorLine).toLowerCase();
      if (!/signature|verify|verification|invalid/.test(serialized)) {
        throw new Error(
          `error does not look like a signature rejection: ${JSON.stringify(errorLine)}`,
        );
      }
      const health = expectHeadlessOk(
        runHeadlessRpc(options.exe, "health", {}, { env }),
        "health after bad signature",
      );
      if (health.appVersion !== options.expectedCurrent)
        throw new Error("app version changed after rejected update");
      const list = expectHeadlessOk(
        runHeadlessRpc(options.exe, "guides.list", {}, { env }),
        "guides after bad signature",
      );
      if (!list.guides.some((g) => g.slug === "d0b-installer-guide"))
        throw new Error("guide data lost after rejected update");
      // Proof that the original version still reads the live DB and that SQLite
      // integrity_check passes (backup creation validates the online backup).
      const backup = expectHeadlessOk(
        runHeadlessRpc(options.exe, "backups.create", { kind: "manual" }, { env }),
        "backup after bad signature",
      );
      if (backup.integrity !== "ok")
        throw new Error(`DB integrity not ok after rejected update: ${JSON.stringify(backup)}`);
      return {
        exitCode: result.status,
        error: errorLine.error,
        appVersionAfter: health.appVersion,
        backupAfterRejection: {
          fileName: backup.fileName,
          integrity: backup.integrity,
          sha256: backup.sha256,
        },
      };
    });

    let preUpdateBackup = null;
    await step(
      "signed update N -> N+1: pre-update backup, confirmed sidecar shutdown, installer runs",
      async () => {
        const result = await updateRun("/good/latest.json");
        const errorLine = result.jsonLines.find((line) => line.ok === false);
        if (errorLine) throw new Error(`update reported error: ${JSON.stringify(errorLine)}`);
        const installLine = result.jsonLines.find(
          (line) =>
            line.ok === true &&
            line.updated === true &&
            (line.stage === "installing" || line.stage === "installed"),
        );
        if (!installLine) {
          throw new Error(
            `update did not report installing/installed stage; exit=${result.status} stdout=${result.stdout.slice(0, 700)} stderr=${result.stderr.slice(0, 300)}`,
          );
        }
        preUpdateBackup = installLine.preUpdateBackup ?? null;
        if (!preUpdateBackup || !preUpdateBackup.fileName)
          throw new Error("pre-update backup was not created before install");
        const shutdown = installLine.sidecarShutdown;
        const rollbackOk =
          shutdown &&
          typeof shutdown.rollbackAttempted === "boolean" &&
          typeof shutdown.rollbackSucceeded === "boolean" &&
          (!shutdown.rollbackAttempted || shutdown.rollbackSucceeded === true) &&
          (shutdown.rollbackAttempted || shutdown.rollbackSucceeded === false) &&
          shutdown.rolledBack === shutdown.rollbackSucceeded;
        const shutdownOk =
          shutdown &&
          shutdown.ok === true &&
          shutdown.dbClosed === true &&
          shutdown.checkpointed === true &&
          shutdown.drained === true &&
          rollbackOk &&
          shutdown.closeError === null &&
          shutdown.rollbackError === null &&
          shutdown.checkpointError === null &&
          Array.isArray(shutdown.errors) &&
          shutdown.errors.length === 0;
        if (!shutdownOk) {
          throw new Error(
            `sidecar shutdown before install was not fully confirmed: ${JSON.stringify(shutdown)}`,
          );
        }
        // Wait until the installer replaced the executable and the new version answers health.
        let lastHealth = null;
        await waitFor(
          () => {
            const response = runHeadlessRpc(options.exe, "health", {}, { env, timeoutMs: 30000 });
            if (response.ok && response.result?.appVersion === options.targetVersion) {
              lastHealth = response.result;
              return true;
            }
            return false;
          },
          120000,
          1500,
          `updated app version ${options.targetVersion}`,
        );
        return {
          exitCode: result.status,
          stage: installLine.stage,
          preUpdateBackup: {
            fileName: preUpdateBackup.fileName,
            sha256: preUpdateBackup.sha256,
            integrity: preUpdateBackup.integrity,
          },
          sidecarShutdown: installLine.sidecarShutdown,
          newVersion: lastHealth.appVersion,
          newExecPath: lastHealth.execPath,
        };
      },
    );

    await step(
      "after update: data, backups and media/content dirs preserved; app runs N+1",
      async () => {
        const health = expectHeadlessOk(
          runHeadlessRpc(options.exe, "health", {}, { env }),
          "health after update",
        );
        if (health.appVersion !== options.targetVersion)
          throw new Error(`appVersion ${health.appVersion} != ${options.targetVersion}`);
        const list = expectHeadlessOk(
          runHeadlessRpc(options.exe, "guides.list", {}, { env }),
          "guides after update",
        );
        const after = list.guides
          .map((g) => ({ slug: g.slug, latestPublishedVersionNo: g.latestPublishedVersionNo }))
          .sort((a, b) => a.slug.localeCompare(b.slug));
        if (JSON.stringify(after) !== JSON.stringify(guideSnapshot)) {
          throw new Error(
            `guides changed across update: before=${JSON.stringify(guideSnapshot)} after=${JSON.stringify(after)}`,
          );
        }
        const backups = expectHeadlessOk(
          runHeadlessRpc(options.exe, "backups.list", {}, { env }),
          "backups after update",
        );
        if (!backups.backups.some((b) => b.fileName === preUpdateBackup.fileName)) {
          throw new Error("pre-update backup missing after update");
        }
        for (const sub of ["content", "media", "backups", "logs"]) {
          if (!fs.existsSync(path.join(paths.storageDir, sub)))
            throw new Error(`storage dir missing after update: ${sub}`);
        }
        if (!fs.existsSync(path.join(paths.storageDir, "user.db")))
          throw new Error("user.db missing after update");
        const verify = expectHeadlessOk(
          runHeadlessRpc(
            options.exe,
            "backups.verify",
            { fileName: preUpdateBackup.fileName },
            { env },
          ),
          "verify pre-update backup",
        );
        if (verify.ok !== true || verify.integrity !== "ok")
          throw new Error("pre-update backup failed verification after update");
        return {
          appVersion: health.appVersion,
          guides: after,
          preUpdateBackupVerified: verify.ok,
          backupCount: backups.backups.length,
        };
      },
    );

    await step("downgrade manifest is rejected; N+1 stays installed with data intact", async () => {
      const result = await updateRun("/downgrade/latest.json");
      if (result.status !== 0)
        throw new Error(`downgrade check exited ${result.status}: ${result.stdout.slice(0, 400)}`);
      const line = result.jsonLines.find((entry) => entry.ok === true && entry.updated === false);
      if (!line || line.reason !== "no_update_or_downgrade_rejected") {
        throw new Error(`unexpected downgrade response: ${JSON.stringify(result.jsonLines)}`);
      }
      const health = expectHeadlessOk(
        runHeadlessRpc(options.exe, "health", {}, { env }),
        "health after downgrade attempt",
      );
      if (health.appVersion !== options.targetVersion)
        throw new Error(`app version changed after downgrade attempt: ${health.appVersion}`);
      const list = expectHeadlessOk(
        runHeadlessRpc(options.exe, "guides.list", {}, { env }),
        "guides after downgrade attempt",
      );
      if (!list.guides.some((g) => g.slug === "d0b-installer-guide"))
        throw new Error("guide data lost after downgrade attempt");
      return { exitCode: result.status, response: line, appVersionAfter: health.appVersion };
    });
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
  } finally {
    writer.report.ok = overallOk;
    writer.report.finalVersion = (() => {
      try {
        const response = runHeadlessRpc(options.exe, "health", {}, { env, timeoutMs: 30000 });
        return response.ok ? response.result.appVersion : null;
      } catch {
        return null;
      }
    })();
    writer.write();
    if (server) await new Promise((resolve) => server.close(resolve));
  }
  process.exit(overallOk ? 0 : 1);
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
  process.exit(1);
});
