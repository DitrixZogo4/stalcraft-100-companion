#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  cleanPathEnv,
  defaultPaths,
  expectHeadlessOk,
  findInstalledExecutable,
  findUninstaller,
  makeReportWriter,
  run,
  runHeadlessRpc,
  sha256File,
  sleep,
  waitFor,
} from "./lib/d0b.mjs";

/**
 * D0b Windows installer E2E:
 * install -> bundled Node check -> clean-PATH launch (installed exe headless
 * RPC) -> create guide -> restart persistence -> uninstall keeps data ->
 * reinstall reuses data -> backup/restore -> report.
 */

function parseArgs(argv) {
  const options = {
    setup: null,
    report: path.join(process.cwd(), "installer-test-report.json"),
    backupReport: null,
    nodeMetadata: null,
    expectedVersion: "0.1.0",
    reset: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--setup") options.setup = path.resolve(argv[++i]);
    else if (arg === "--report") options.report = path.resolve(argv[++i]);
    else if (arg === "--backup-report") options.backupReport = path.resolve(argv[++i]);
    else if (arg === "--node-metadata") options.nodeMetadata = path.resolve(argv[++i]);
    else if (arg === "--expected-version") options.expectedVersion = argv[++i];
    else if (arg === "--reset") options.reset = true;
  }
  if (!options.setup) throw new Error("--setup <StalcraftCompanion-setup.exe> is required");
  if (!options.backupReport) {
    options.backupReport = path.join(path.dirname(options.report), "backup-restore-report.json");
  }
  return options;
}

function normalizePath(value) {
  return path.resolve(String(value)).toLowerCase();
}

function collectFiles(dir, base = dir, limit = 5000) {
  const out = [];
  if (!fs.existsSync(dir) || out.length >= limit) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (out.length < limit) out.push(...collectFiles(full, base, limit - out.length));
    } else {
      out.push(path.relative(base, full).replace(/\\/g, "/"));
    }
  }
  return out.sort();
}

function checkNoTestMethodsInBundle(sidecarDir) {
  const files = fs.readdirSync(sidecarDir);
  const forbiddenFiles = files.filter(
    (name) => name === "index.test.mjs" || name === "test-service.mjs" || name.includes(".test."),
  );
  if (forbiddenFiles.length > 0)
    throw new Error(`test-only files in installed sidecar bundle: ${forbiddenFiles.join(", ")}`);
  for (const name of files) {
    const content = fs.readFileSync(path.join(sidecarDir, name), "utf8");
    if (
      /["'`]test\.[A-Za-z]/.test(content) ||
      content.includes("createTestHandlers") ||
      content.includes("createTestService")
    ) {
      throw new Error(`installed production sidecar file ${name} contains test-only references`);
    }
  }
  return files.sort();
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const paths = defaultPaths();
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const nodeMetadata = JSON.parse(
    fs.readFileSync(options.nodeMetadata ?? path.join(scriptDir, "node-runtime.json"), "utf8"),
  );
  const writer = makeReportWriter(options.report, {
    setup: options.setup,
    setupSha256: sha256File(options.setup),
    expectedVersion: options.expectedVersion,
    paths,
    nodeRuntime: nodeMetadata,
  });
  const backupWriter = makeReportWriter(options.backupReport, { service: "backup/restore", paths });
  let overallOk = true;
  let installedExe = null;
  let webview2 = { runtimeDir: null, present: false, versions: [] };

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
    await step("reset test state", async () => {
      if (!options.reset) return { reset: false };
      if (fs.existsSync(paths.installDir)) {
        const uninstaller = findUninstaller(paths.installDir);
        if (uninstaller) run(uninstaller, ["/S"], { timeoutMs: 120000 });
        await sleep(1500);
        if (fs.existsSync(paths.installDir))
          fs.rmSync(paths.installDir, { recursive: true, force: true });
      }
      if (fs.existsSync(paths.storageDir))
        fs.rmSync(paths.storageDir, { recursive: true, force: true });
      return { reset: true };
    });

    await step("silent install (NSIS currentUser, /S)", async () => {
      const result = run(options.setup, ["/S"], { timeoutMs: 300000 });
      if (result.status !== 0) {
        throw new Error(
          `setup exited ${result.status}: ${result.stderr.slice(0, 500)} ${result.stdout.slice(0, 500)}`,
        );
      }
      installedExe = await waitFor(
        () => findInstalledExecutable(paths.installDir),
        90000,
        500,
        "installed executable",
      );
      return { installedExe, installDir: paths.installDir, setupDurationMs: result.durationMs };
    });

    await step("installed layout: bundled node.exe + production sidecar resources", async () => {
      const nodePath = path.join(paths.installDir, "resources", "node", "node.exe");
      const sidecarDir = path.join(paths.installDir, "resources", "sidecar");
      if (!fs.existsSync(nodePath)) {
        const tree = collectFiles(paths.installDir, paths.installDir, 300);
        throw new Error(
          `bundled node.exe not found at ${nodePath}; installed tree: ${tree.join(", ")}`,
        );
      }
      if (!fs.existsSync(path.join(sidecarDir, "index.mjs"))) {
        throw new Error(`staged production sidecar not found at ${sidecarDir}`);
      }
      const version = run(nodePath, ["--version"], { env: cleanPathEnv() });
      if (version.status !== 0 || version.stdout.trim() !== "v26.15.0") {
        throw new Error(
          `bundled node version mismatch: ${JSON.stringify(version.stdout.trim())} (${version.stderr})`,
        );
      }
      const nodeSha = sha256File(nodePath);
      if (nodeSha !== nodeMetadata.nodeExeSha256) {
        throw new Error(
          `bundled node.exe sha256 mismatch: ${nodeSha} != ${nodeMetadata.nodeExeSha256}`,
        );
      }
      const sidecarFiles = checkNoTestMethodsInBundle(sidecarDir);
      const resources = collectFiles(
        path.join(paths.installDir, "resources"),
        paths.installDir,
        2000,
      );
      return {
        nodePath,
        nodeVersion: version.stdout.trim(),
        nodeSha256: nodeSha,
        nodeBytes: fs.statSync(nodePath).size,
        sidecarFiles,
        resourceFileCount: resources.length,
        resourceSample: resources.slice(0, 40),
      };
    });

    // WebView2 runtime presence check (installer embeds the bootstrapper; absence behavior NOT VERIFIED on hosted runner).
    webview2 = (() => {
      const dir = "C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\Application";
      const present = fs.existsSync(dir);
      let versions = [];
      if (present) {
        versions = fs.readdirSync(dir).filter((name) => /^\d+\./.test(name));
      }
      return { runtimeDir: dir, present, versions };
    })();
    writer.record(
      "webview2 runtime presence (informational; absence behavior NOT VERIFIED)",
      true,
      {
        details: { ...webview2, installerMode: "embedBootstrapper" },
      },
    );

    await step(
      "clean-PATH launch: health via installed exe --headless (bundled Node, persistent storage)",
      async () => {
        const health = expectHeadlessOk(
          runHeadlessRpc(installedExe, "health", {}, { env: cleanPathEnv() }),
          "health",
        );
        if (health.appVersion !== options.expectedVersion) {
          throw new Error(`appVersion ${health.appVersion} != ${options.expectedVersion}`);
        }
        if (normalizePath(health.storageDir) !== normalizePath(paths.storageDir)) {
          throw new Error(`storageDir ${health.storageDir} != ${paths.storageDir}`);
        }
        if (health.node !== "v26.15.0") throw new Error(`sidecar node ${health.node} != v26.15.0`);
        const expectedNode = path.join(paths.installDir, "resources", "node", "node.exe");
        if (normalizePath(health.execPath) !== normalizePath(expectedNode)) {
          throw new Error(`sidecar execPath ${health.execPath} != bundled ${expectedNode}`);
        }
        for (const sub of ["content", "media", "backups", "logs"]) {
          if (!fs.existsSync(path.join(paths.storageDir, sub))) {
            throw new Error(`storage subdirectory missing: ${sub}`);
          }
        }
        if (!fs.existsSync(path.join(paths.storageDir, "user.db"))) {
          throw new Error("user.db was not created in persistent storage");
        }
        return {
          appVersion: health.appVersion,
          node: health.node,
          execPath: health.execPath,
          storageDir: health.storageDir,
          dbPath: health.dbPath,
          cleanPath: cleanPathEnv().PATH,
        };
      },
    );

    const marker = "D0B_GUIDE_MARKER_v1";
    let guideHash = null;

    await step("create + publish test guide (Cyrillic) through installed app", async () => {
      const draft = expectHeadlessOk(
        runHeadlessRpc(installedExe, "guides.createDraft", {
          slug: "d0b-installer-guide",
          title: "Гайд установщика",
          items: [{ type: "note", note: `Заметка ${marker}` }],
        }),
        "guides.createDraft",
      );
      expectHeadlessOk(
        runHeadlessRpc(installedExe, "guides.submit", {
          slug: "d0b-installer-guide",
          versionNo: 1,
        }),
        "guides.submit",
      );
      const published = expectHeadlessOk(
        runHeadlessRpc(installedExe, "guides.publish", {
          slug: "d0b-installer-guide",
          versionNo: 1,
        }),
        "guides.publish",
      );
      guideHash = published.contentHash;
      const list = expectHeadlessOk(
        runHeadlessRpc(installedExe, "guides.list", { query: "ГАЙД" }),
        "guides.list",
      );
      const found = list.guides.find((g) => g.slug === "d0b-installer-guide");
      if (
        !found ||
        found.latestPublishedVersionNo !== 1 ||
        found.latestVersionStatus !== "published"
      ) {
        throw new Error(`guide not listed as published: ${JSON.stringify(list)}`);
      }
      return {
        slug: found.slug,
        title: found.title,
        contentHash: guideHash,
        version: found.latestPublishedVersionNo,
      };
    });

    await step("restart: new process sees the persisted guide", async () => {
      const list = expectHeadlessOk(
        runHeadlessRpc(installedExe, "guides.list", { query: "d0b-installer-guide" }),
        "guides.list after restart",
      );
      const found = list.guides.find((g) => g.slug === "d0b-installer-guide");
      if (!found || found.latestPublishedVersionNo !== 1)
        throw new Error("guide missing after restart");
      return { slug: found.slug, latestPublishedVersionNo: found.latestPublishedVersionNo };
    });

    await step("uninstall keeps user data (%LOCALAPPDATA%\\StalcraftCompanion)", async () => {
      const uninstaller = findUninstaller(paths.installDir);
      if (!uninstaller) throw new Error("uninstaller executable not found in install dir");
      const result = run(uninstaller, ["/S"], { timeoutMs: 180000 });
      if (result.status !== 0)
        throw new Error(`uninstaller exited ${result.status}: ${result.stderr.slice(0, 300)}`);
      await waitFor(() => !fs.existsSync(installedExe), 90000, 500, "installed executable removal");
      if (!fs.existsSync(path.join(paths.storageDir, "user.db")))
        throw new Error("user.db was removed by uninstall");
      if (!fs.existsSync(path.join(paths.storageDir, "backups")))
        throw new Error("backups dir was removed by uninstall");
      if (!fs.existsSync(path.join(paths.storageDir, "logs")))
        throw new Error("logs dir was removed by uninstall");
      return {
        uninstaller,
        exeRemoved: !fs.existsSync(installedExe),
        userDbPreserved: fs.existsSync(path.join(paths.storageDir, "user.db")),
        storageEntries: fs.readdirSync(paths.storageDir).sort(),
      };
    });

    await step("reinstall keeps access to previous database", async () => {
      const result = run(options.setup, ["/S"], { timeoutMs: 300000 });
      if (result.status !== 0) throw new Error(`reinstall setup exited ${result.status}`);
      installedExe = await waitFor(
        () => findInstalledExecutable(paths.installDir),
        90000,
        500,
        "reinstalled executable",
      );
      const list = expectHeadlessOk(
        runHeadlessRpc(installedExe, "guides.list", { query: "d0b-installer-guide" }),
        "guides.list after reinstall",
      );
      const found = list.guides.find((g) => g.slug === "d0b-installer-guide");
      if (!found || found.latestPublishedVersionNo !== 1)
        throw new Error("guide missing after reinstall");
      const health = expectHeadlessOk(
        runHeadlessRpc(installedExe, "health", {}),
        "health after reinstall",
      );
      if (health.storageDir !== paths.storageDir)
        throw new Error("storageDir changed after reinstall");
      return {
        installedExe,
        slug: found.slug,
        latestPublishedVersionNo: found.latestPublishedVersionNo,
      };
    });

    await step("backup/restore end-to-end through installed app", async () => {
      const backup = expectHeadlessOk(
        runHeadlessRpc(installedExe, "backups.create", { kind: "manual" }),
        "backups.create",
      );
      backupWriter.record("create manual online backup", true, {
        details: {
          fileName: backup.fileName,
          bytes: backup.bytes,
          sha256: backup.sha256,
          guidesCount: backup.guidesCount,
          integrity: backup.integrity,
        },
      });
      expectHeadlessOk(
        runHeadlessRpc(installedExe, "guides.createDraft", {
          slug: "d0b-after-backup",
          title: "После резервной копии",
          items: [{ type: "note", note: "second guide after backup" }],
        }),
        "create second guide",
      );
      const before = expectHeadlessOk(
        runHeadlessRpc(installedExe, "guides.list", {}),
        "list before restore",
      );
      if (before.guides.length !== 2)
        throw new Error(`expected 2 guides before restore, got ${before.guides.length}`);
      const listBackups = expectHeadlessOk(
        runHeadlessRpc(installedExe, "backups.list", {}),
        "backups.list",
      );
      if (!listBackups.backups.some((b) => b.fileName === backup.fileName))
        throw new Error("manual backup not listed");
      backupWriter.record("backup listed", true, {
        details: { count: listBackups.backups.length, fileName: backup.fileName },
      });
      const verified = expectHeadlessOk(
        runHeadlessRpc(installedExe, "backups.verifyLatest", {}),
        "backups.verifyLatest",
      );
      if (verified.ok !== true || verified.stagingUsed !== true || verified.integrity !== "ok") {
        throw new Error(`verifyLatest unexpected: ${JSON.stringify(verified)}`);
      }
      backupWriter.record("verifyLatest restore drill via staging", true, { details: verified });

      // Manual export to an external folder (simulated removable-drive target in CI temp).
      const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), "d0b-manual-export-"));
      try {
        const exported = expectHeadlessOk(
          runHeadlessRpc(installedExe, "backups.export", { targetDir: exportDir }),
          "backups.export",
        );
        if (exported.integrity !== "ok" || !fs.existsSync(exported.path)) {
          throw new Error(`manual export unexpected: ${JSON.stringify(exported)}`);
        }
        if (fs.existsSync(`${exported.path}-wal`))
          throw new Error("manual export left a WAL side file");
        backupWriter.record("manual export to external folder", true, {
          details: {
            path: exported.path,
            bytes: exported.bytes,
            sha256: exported.sha256,
            integrity: exported.integrity,
            guidesCount: exported.guidesCount,
          },
        });
      } finally {
        try {
          fs.rmSync(exportDir, { recursive: true, force: true });
        } catch {
          // temp cleanup best effort
        }
      }
      const restored = expectHeadlessOk(
        runHeadlessRpc(installedExe, "backups.restore", { fileName: backup.fileName }),
        "backups.restore",
      );
      if (restored.restored !== true || restored.integrity !== "ok")
        throw new Error(`restore unexpected: ${JSON.stringify(restored)}`);
      backupWriter.record("restore via staging", true, {
        details: {
          restored: restored.restored,
          integrity: restored.integrity,
          staged: restored.stagingUsed,
          guidesCount: restored.guidesCount,
          safetyBackup: restored.safetyBackup,
        },
      });
      const after = expectHeadlessOk(
        runHeadlessRpc(installedExe, "guides.list", {}),
        "list after restore",
      );
      const slugs = after.guides.map((g) => g.slug).sort();
      if (JSON.stringify(slugs) !== JSON.stringify(["d0b-installer-guide"])) {
        throw new Error(`restore did not revert data: ${JSON.stringify(slugs)}`);
      }
      const status = expectHeadlessOk(
        runHeadlessRpc(installedExe, "backups.status", {}),
        "backups.status",
      );
      if (!status.lastRestoreCheck || status.lastRestoreCheck.ok !== true)
        throw new Error("lastRestoreCheck missing");
      expectHeadlessOk(
        runHeadlessRpc(installedExe, "guides.createDraft", {
          slug: "d0b-after-restore",
          title: "После восстановления",
          items: [{ type: "note", note: "db writable after restore" }],
        }),
        "create third guide after restore",
      );
      backupWriter.record("data reverted and DB writable after restore", true, {
        details: {
          slugsAfterRestore: slugs,
          newGuide: "d0b-after-restore",
          lastRestoreCheck: status.lastRestoreCheck,
        },
      });
      return {
        backupFile: backup.fileName,
        backupSha256: backup.sha256,
        restored: restored.restored,
        integrity: restored.integrity,
        slugsAfterRestore: slugs,
        lastRestoreCheck: status.lastRestoreCheck,
      };
    });

    // Informational GUI smoke: launch the installed exe normally (window + WebView2) briefly.
    try {
      const child = spawn(installedExe, [], {
        env: cleanPathEnv(),
        stdio: "ignore",
        windowsHide: false,
      });
      let exitedEarly = false;
      child.once("exit", () => {
        exitedEarly = true;
      });
      await sleep(5000);
      const alive = !exitedEarly;
      if (alive) {
        run("taskkill", ["/PID", String(child.pid), "/T", "/F"], { timeoutMs: 30000 });
      }
      const sidecarLog = path.join(paths.storageDir, "logs", "sidecar.log");
      const sidecarReadyLogged =
        fs.existsSync(sidecarLog) && fs.readFileSync(sidecarLog, "utf8").includes("sidecar_ready");
      writer.record(
        "GUI launch smoke (normal windowed start; informational)",
        alive && sidecarReadyLogged,
        {
          details: { aliveAfter5s: alive, sidecarReadyLogged, pid: child.pid },
        },
      );
    } catch (error) {
      writer.record("GUI launch smoke (normal windowed start; informational)", false, {
        details: { error: String(error?.message ?? error) },
      });
    }
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
  } finally {
    writer.report.ok = overallOk;
    writer.report.installedExe = installedExe;
    writer.report.storageDir = paths.storageDir;
    writer.report.webview2 = webview2;
    writer.write();
    backupWriter.report.ok = overallOk;
    backupWriter.write();
  }
  process.exit(overallOk ? 0 : 1);
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
  process.exit(1);
});
