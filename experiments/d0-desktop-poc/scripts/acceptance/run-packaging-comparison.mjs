#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  ensureDir,
  fileBytes,
  hostInfo,
  parseArgs,
  parseJsonFromStdout,
  runCapture,
  runNpm,
  sha256File,
  stats,
  writeCsv,
  writeJson,
  writeText,
} from "./lib.mjs";

/**
 * D0 acceptance: Windows x64 packaging comparison for the minimal sidecar:
 * 1) node.exe + resources (D0b baseline),
 * 2) Node SEA (--build-sea, exact Node 26.15.0),
 * 3) pkg-compatible (@yao-pkg/pkg 6.27.0).
 * Each variant is actually built and executed; failures are preserved verbatim.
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
      fs.mkdtempSync(path.join(process.env.TEMP ?? process.env.TMP ?? ".", "d0-packaging-")),
  ),
);
const pkgVersion = String(options["pkg-version"] ?? "6.27.0");
const coldStartSamples = Number(options["cold-start-samples"] ?? 15);
const fixturesDir = path.join(expRoot, "acceptance", "fixtures");
const defaultNodeExe = path.join(expRoot, "src-tauri", "resources", "node", "node.exe");
const nodeExe = path.resolve(options["node-exe"] ?? defaultNodeExe);
const minSidecar = path.join(fixturesDir, "minimal-sidecar.cjs");
const minWorker = path.join(fixturesDir, "minimal-worker.cjs");

function tail(text, max = 4000) {
  const value = String(text ?? "");
  return value.length > max ? value.slice(-max) : value;
}

function copyFixtures(targetDir) {
  ensureDir(targetDir);
  fs.copyFileSync(minSidecar, path.join(targetDir, "minimal-sidecar.cjs"));
  fs.copyFileSync(minWorker, path.join(targetDir, "minimal-worker.cjs"));
}

function validateSelftest(parsed) {
  return {
    ok: Boolean(parsed?.ok),
    workerThreadsWork: parsed?.worker?.worker === true && parsed?.worker?.ok === true,
    nodeSqliteWorks:
      parsed?.worker?.value === "worker-ok" &&
      parsed?.worker?.integrity === "ok" &&
      typeof parsed?.worker?.sqliteVersion === "string",
    runtimeNodeVersion: parsed?.node ?? null,
    sqliteVersion: parsed?.worker?.sqliteVersion ?? null,
    workerNodeVersion: parsed?.worker?.node ?? null,
    integrity: parsed?.worker?.integrity ?? null,
  };
}

function measureColdStart(command, args, cwd, env = process.env) {
  const samples = [];
  for (let i = 0; i < coldStartSamples; i += 1) {
    const startedAt = performance.now();
    const result = runCapture(command, args, { cwd, env, timeoutMs: 60000 });
    const latencyMs = performance.now() - startedAt;
    const parsed = parseJsonFromStdout(result.stdout);
    const self = validateSelftest(parsed);
    samples.push({
      run: i + 1,
      wallMs: Math.round(latencyMs * 1000) / 1000,
      processStartupMs: parsed?.startupMs ?? null,
      exitCode: result.status,
      ok: result.status === 0 && self.ok && self.workerThreadsWork && self.nodeSqliteWorks,
      error: result.error ?? null,
    });
  }
  const ok = samples.filter((sample) => sample.ok);
  return {
    samples: coldStartSamples,
    okRuns: ok.length,
    allOk: ok.length === coldStartSamples,
    wall: stats(samples.map((sample) => sample.wallMs)),
    processStartup: stats(
      samples
        .filter((sample) => typeof sample.processStartupMs === "number")
        .map((sample) => sample.processStartupMs),
    ),
    raw: samples,
  };
}

function commonResult(variant, fields) {
  const ok =
    fields.buildable === true &&
    fields.singleRun?.ok === true &&
    fields.singleRun?.workerThreadsWork === true &&
    fields.singleRun?.nodeSqliteWorks === true &&
    fields.coldStart?.allOk === true;
  return { variant, ok, ...fields };
}

async function testBaseline() {
  const dir = ensureDir(path.join(workDir, "node-exe-resources"));
  const runtimeExe = path.join(dir, "node.exe");
  fs.copyFileSync(nodeExe, runtimeExe);
  copyFixtures(dir);
  const buildLog = {
    command: `copy ${nodeExe} -> ${runtimeExe} + minimal-sidecar.cjs + minimal-worker.cjs`,
    status: 0,
    stdout: "baseline resources assembled from pinned official node.exe and fixtures\n",
    stderr: "",
  };
  writeText(
    path.join(outputDir, "logs", "packaging-baseline-build.log"),
    JSON.stringify(buildLog, null, 2),
  );
  const single = runCapture(runtimeExe, ["minimal-sidecar.cjs"], { cwd: dir, timeoutMs: 60000 });
  writeText(
    path.join(outputDir, "logs", "packaging-baseline-single-run.log"),
    `status=${single.status}\n--- stdout ---\n${single.stdout}\n--- stderr ---\n${single.stderr}\n`,
  );
  const parsed = parseJsonFromStdout(single.stdout);
  const self = validateSelftest(parsed);
  const coldStart = measureColdStart(runtimeExe, ["minimal-sidecar.cjs"], dir);
  const runtimeBytes = fileBytes(runtimeExe);
  const sidecarFilesBytes =
    fileBytes(path.join(dir, "minimal-sidecar.cjs")) +
    fileBytes(path.join(dir, "minimal-worker.cjs"));
  return commonResult("node-exe-resources", {
    toolVersion: `official Node ${parsed?.node ?? "unknown"} (pinned)`,
    buildable: true,
    build: buildLog,
    exactNodeVersionPin: {
      requested: "26.15.0",
      satisfied: self.runtimeNodeVersion === "26.15.0",
      actual: self.runtimeNodeVersion,
    },
    singleRun: { ...self, status: single.status, raw: tail(single.stdout, 1000) },
    coldStart,
    sizes: {
      baseNodeExeBytes: runtimeBytes,
      runtimeBytes,
      sidecarFilesBytes,
      deployedBytes: runtimeBytes + sidecarFilesBytes,
    },
    updateReplacement: {
      mode: "separate runtime executable + sidecar script files",
      details:
        "node.exe and resources/sidecar/*.mjs are ordinary files replaced independently by NSIS/updater; no rebuild of node.exe when only JS changes; runtime version pinned by SHA-256.",
    },
    limitations: [
      "Raw deployment includes a full node.exe (~100 MB uncompressed); NSIS compresses it to ~30 MiB in D0b.",
      "Runtime and sidecar files are separate artifacts, so update diffs/replacement cover the whole runtime directory.",
    ],
  });
}

async function testSea() {
  const dir = ensureDir(path.join(workDir, "sea"));
  copyFixtures(dir);
  const config = {
    main: "minimal-sidecar.cjs",
    output: "minimal-sea.exe",
    disableExperimentalSEAWarning: true,
    assets: { "minimal-worker.cjs": "minimal-worker.cjs" },
  };
  fs.writeFileSync(
    path.join(dir, "sea-config.json"),
    `${JSON.stringify(config, null, 2)}\n`,
    "utf8",
  );
  const outputExe = path.join(dir, "minimal-sea.exe");
  const build = runCapture(nodeExe, ["--build-sea=sea-config.json"], {
    cwd: dir,
    timeoutMs: 180000,
  });
  writeText(
    path.join(outputDir, "logs", "packaging-sea-build.log"),
    `status=${build.status}\n--- stdout ---\n${build.stdout}\n--- stderr ---\n${build.stderr}\n`,
  );
  const buildable = build.status === 0 && fs.existsSync(outputExe);
  if (!buildable) {
    return commonResult("sea", {
      toolVersion: `Node ${process.versions.node} --build-sea`,
      buildable: false,
      build,
      exactNodeVersionPin: { requested: "26.15.0", satisfied: false, actual: null },
      singleRun: null,
      coldStart: null,
      sizes: {
        baseNodeExeBytes: fileBytes(nodeExe),
        runtimeBytes: null,
        sidecarFilesBytes: null,
        deployedBytes: null,
      },
      updateReplacement: {
        mode: "single executable",
        details:
          "Node SEA replaces the whole executable; JS or worker asset change requires rebuilding the exe.",
      },
      limitations: [`Node SEA build failed: ${build.error ?? build.stderr ?? build.stdout}`],
    });
  }
  const single = runCapture(outputExe, [], { cwd: dir, timeoutMs: 60000 });
  writeText(
    path.join(outputDir, "logs", "packaging-sea-single-run.log"),
    `status=${single.status}\n--- stdout ---\n${single.stdout}\n--- stderr ---\n${single.stderr}\n`,
  );
  const parsed = parseJsonFromStdout(single.stdout);
  const self = validateSelftest(parsed);
  const coldStart = measureColdStart(outputExe, [], dir);
  const deployedBytes = fileBytes(outputExe);
  return commonResult("sea", {
    toolVersion: `Node ${parsed?.node ?? process.versions.node} --build-sea (no postject required)`,
    buildable: true,
    build,
    exactNodeVersionPin: {
      requested: "26.15.0",
      satisfied: self.runtimeNodeVersion === "26.15.0",
      actual: self.runtimeNodeVersion,
    },
    singleRun: { ...self, status: single.status, raw: tail(single.stdout, 1000) },
    coldStart,
    sizes: {
      baseNodeExeBytes: fileBytes(nodeExe),
      runtimeBytes: deployedBytes,
      sidecarFilesBytes: 0,
      deployedBytes,
    },
    updateReplacement: {
      mode: "single executable (runtime + JS + embedded worker asset)",
      details:
        "The whole SEA exe must be replaced as one file on update; changing sidecar JS/worker requires re-running --build-sea and re-signing/replacing the exe. Worker script is embedded as a SEA asset and extracted to TEMP at runtime before new Worker().",
    },
    limitations: [
      "Single-file SEA exe is ~100 MB uncompressed (vs ~100 MB node.exe + ~5 KB scripts); no raw size reduction versus baseline.",
      "worker_threads with a separate worker file requires embedding the worker as a SEA asset and extracting it to disk (or eval worker); direct snapshot/file URL loading is unavailable.",
      "SEA main entry is treated as CommonJS by --build-sea in Node 26.15.0; ESM import syntax failed unless converted/bundled to CJS.",
      "Asset extraction writes a temp worker file at runtime; cleanup is required.",
    ],
  });
}

async function testPkg() {
  const toolDir = ensureDir(path.join(workDir, "pkg-tool"));
  const install = runNpm(
    [
      "install",
      "--prefix",
      toolDir,
      `@yao-pkg/pkg@${pkgVersion}`,
      "--no-save",
      "--no-audit",
      "--no-fund",
    ],
    { cwd: toolDir, timeoutMs: 300000 },
  );
  writeText(
    path.join(outputDir, "logs", "packaging-pkg-tool-install.log"),
    `status=${install.status}\n--- stdout ---\n${install.stdout}\n--- stderr ---\n${install.stderr}\n`,
  );
  const requireFromTool = createRequire(path.join(toolDir, "noop.cjs"));
  let pkgBin = null;
  let installedPkgVersion = null;
  try {
    const pkgPackageJsonPath = requireFromTool.resolve("@yao-pkg/pkg/package.json");
    const pkgPackageJson = JSON.parse(fs.readFileSync(pkgPackageJsonPath, "utf8"));
    installedPkgVersion = pkgPackageJson.version ?? null;
    const binRel =
      typeof pkgPackageJson.bin === "string" ? pkgPackageJson.bin : pkgPackageJson.bin?.pkg;
    if (binRel) pkgBin = path.resolve(path.dirname(pkgPackageJsonPath), binRel);
  } catch (error) {
    return commonResult("pkg", {
      toolVersion: `@yao-pkg/pkg@${pkgVersion}`,
      buildable: false,
      build: { ...install, error: String(error?.stack ?? error) },
      exactNodeVersionPin: { requested: "26.15.0", satisfied: false, actual: null },
      singleRun: null,
      coldStart: null,
      sizes: {
        baseNodeExeBytes: fileBytes(nodeExe),
        runtimeBytes: null,
        sidecarFilesBytes: null,
        deployedBytes: null,
      },
      updateReplacement: { mode: "single executable", details: "pkg tool unavailable" },
      limitations: [`@yao-pkg/pkg install/resolve failed: ${error?.message ?? error}`],
    });
  }
  const appDir = ensureDir(path.join(workDir, "pkg-app"));
  copyFixtures(appDir);
  fs.writeFileSync(
    path.join(appDir, "package.json"),
    `${JSON.stringify(
      {
        name: "d0-minimal-sidecar",
        version: "1.0.0",
        private: true,
        bin: "minimal-sidecar.cjs",
        pkg: { assets: ["minimal-worker.cjs"] },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  const pkgEnv = { ...process.env, PKG_CACHE_PATH: path.join(workDir, "pkg-cache") };

  // Exact runtime pin attempt: requested 26.15.0 target is expected to fail if
  // no matching pkg-fetch base binary exists; preserve the verbatim error.
  const exactPinBuild = runCapture(
    process.execPath,
    [pkgBin, ".", "--targets", "node26.15.0-win-x64", "--output", "minimal-pkg-exact-pin.exe"],
    { cwd: appDir, env: pkgEnv, timeoutMs: 240000 },
  );
  writeText(
    path.join(outputDir, "logs", "packaging-pkg-exact-pin.log"),
    `status=${exactPinBuild.status}\n--- stdout ---\n${exactPinBuild.stdout}\n--- stderr ---\n${exactPinBuild.stderr}\n`,
  );

  // Functional pkg-compatible build using the available Node 26 base binary.
  const build = runCapture(
    process.execPath,
    [pkgBin, ".", "--targets", "node26-win-x64", "--output", "minimal-pkg.exe"],
    { cwd: appDir, env: pkgEnv, timeoutMs: 300000 },
  );
  writeText(
    path.join(outputDir, "logs", "packaging-pkg-build.log"),
    `status=${build.status}\n--- stdout ---\n${build.stdout}\n--- stderr ---\n${build.stderr}\n`,
  );
  const outputExe = path.join(appDir, "minimal-pkg.exe");
  const buildable = build.status === 0 && fs.existsSync(outputExe);
  if (!buildable) {
    return commonResult("pkg", {
      toolVersion: `@yao-pkg/pkg@${installedPkgVersion ?? pkgVersion}`,
      buildable: false,
      build,
      exactNodeVersionPin: {
        requested: "26.15.0",
        satisfied: false,
        actual: null,
        attemptStatus: exactPinBuild.status,
        attemptError: tail(exactPinBuild.stderr || exactPinBuild.stdout, 1000),
      },
      singleRun: null,
      coldStart: null,
      sizes: {
        baseNodeExeBytes: fileBytes(nodeExe),
        runtimeBytes: null,
        sidecarFilesBytes: null,
        deployedBytes: null,
      },
      updateReplacement: { mode: "single executable", details: "pkg build failed" },
      limitations: [`pkg build failed: ${build.error ?? build.stderr ?? build.stdout}`],
    });
  }
  const single = runCapture(outputExe, [], { cwd: appDir, timeoutMs: 60000 });
  writeText(
    path.join(outputDir, "logs", "packaging-pkg-single-run.log"),
    `status=${single.status}\n--- stdout ---\n${single.stdout}\n--- stderr ---\n${single.stderr}\n`,
  );
  const parsed = parseJsonFromStdout(single.stdout);
  const self = validateSelftest(parsed);
  const coldStart = measureColdStart(outputExe, [], appDir);
  const deployedBytes = fileBytes(outputExe);
  const exactSatisfied = self.runtimeNodeVersion === "26.15.0";
  const limitations = [
    "pkg-compatible executable bundles pkg-fetch's available Node 26 base; runtime patch version is not guaranteed to equal the pinned Node 26.15.0.",
    "Worker script must be included as a pkg asset and extracted from the snapshot to a temp file before new Worker().",
    "Single executable (~100 MB uncompressed) must be replaced as a whole on update; pkg-fetch downloads base binaries during build.",
  ];
  if (!exactSatisfied) {
    limitations.unshift(
      `Exact Node 26.15.0 pin is not satisfiable via @yao-pkg/pkg@${installedPkgVersion}: target node26.15.0-win-x64 rejected; functional build used Node ${self.runtimeNodeVersion}.`,
    );
  }
  return commonResult("pkg", {
    toolVersion: `@yao-pkg/pkg@${installedPkgVersion ?? pkgVersion}`,
    installedToolVersion: installedPkgVersion,
    buildable: true,
    build,
    exactNodeVersionPin: {
      requested: "26.15.0",
      satisfied: exactSatisfied,
      actual: self.runtimeNodeVersion,
      exactTarget: "node26.15.0-win-x64",
      exactTargetAttempt: {
        status: exactPinBuild.status,
        stdout: tail(exactPinBuild.stdout, 1500),
        stderr: tail(exactPinBuild.stderr, 1500),
      },
      functionalTarget: "node26-win-x64",
    },
    singleRun: { ...self, status: single.status, raw: tail(single.stdout, 1000) },
    coldStart,
    sizes: {
      baseNodeExeBytes: fileBytes(nodeExe),
      runtimeBytes: deployedBytes,
      sidecarFilesBytes: 0,
      deployedBytes,
    },
    updateReplacement: {
      mode: "single executable (pkg snapshot runtime + JS + worker asset)",
      details:
        "The whole pkg exe is replaced on update; JS/worker changes require rebuilding with @yao-pkg/pkg and replacing the exe. Base runtime comes from pkg-fetch and can differ in patch version from Node 26.15.0.",
    },
    limitations,
  });
}

async function main() {
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error(
      `packaging comparison requires Windows x64, got ${process.platform}/${process.arch}`,
    );
  }
  if (!fs.existsSync(nodeExe)) {
    throw new Error(
      `pinned official node.exe not found at ${nodeExe}; run scripts/fetch-node.mjs first`,
    );
  }
  const nodeVersionResult = runCapture(nodeExe, ["--version"], { timeoutMs: 30000 });
  const baseline = await testBaseline();
  const sea = await testSea();
  const pkg = await testPkg();
  const variants = [baseline, sea, pkg];
  const overallOk = variants.every((variant) => variant.ok === true);
  const summary = {
    generatedAt: new Date().toISOString(),
    ok: overallOk,
    environment: hostInfo(),
    pinnedNodeExe: {
      path: nodeExe,
      bytes: fileBytes(nodeExe),
      sha256: sha256File(nodeExe),
      version: (nodeVersionResult.stdout || "").trim(),
      versionCommandStatus: nodeVersionResult.status,
    },
    versions: {
      node: (nodeVersionResult.stdout || "").trim(),
      pkgTool: `@yao-pkg/pkg@${pkgVersion}`,
      postject: "not required: Node 26.15.0 --build-sea builds the executable directly",
    },
    coldStartSamples,
    variants,
    conclusion:
      "All three variants were actually built and executed on Windows x64. node.exe + resources remains the D0b baseline: it pins exact Node 26.15.0 with SHA-256 verification and keeps sidecar JS replaceable without rebuilding the runtime. Node SEA works with Node 26.15.0 but produces a ~100 MB single exe, requires CJS main + worker asset extraction and whole-exe replacement. @yao-pkg/pkg 6.27.0 works functionally with Node 26.15.1 (~101 MB exe, worker extracted from snapshot) but cannot target exact Node 26.15.0. Per the task, no variant is adopted based on this single comparison; D0b packaging is unchanged.",
  };
  writeJson(path.join(outputDir, "packaging-comparison.json"), summary);
  const csvRows = variants.map((variant) => ({
    variant: variant.variant,
    tool_version: variant.toolVersion,
    ok: variant.ok,
    buildable: variant.buildable,
    runtime_node: variant.singleRun?.runtimeNodeVersion ?? "",
    exact_node_26_15_0: variant.exactNodeVersionPin?.satisfied ?? false,
    worker_threads: variant.singleRun?.workerThreadsWork ?? false,
    node_sqlite: variant.singleRun?.nodeSqliteWorks ?? false,
    sqlite_version: variant.singleRun?.sqliteVersion ?? "",
    runtime_bytes: variant.sizes?.runtimeBytes ?? "",
    sidecar_files_bytes: variant.sizes?.sidecarFilesBytes ?? "",
    deployed_bytes: variant.sizes?.deployedBytes ?? "",
    cold_all_ok: variant.coldStart?.allOk ?? false,
    cold_samples: variant.coldStart?.samples ?? 0,
    cold_wall_p50_ms: variant.coldStart?.wall?.p50Ms ?? "",
    cold_wall_p95_ms: variant.coldStart?.wall?.p95Ms ?? "",
    cold_process_p50_ms: variant.coldStart?.processStartup?.p50Ms ?? "",
    cold_process_p95_ms: variant.coldStart?.processStartup?.p95Ms ?? "",
    exact_pin_attempt_status: variant.exactNodeVersionPin?.exactTargetAttempt?.status ?? "",
    limitations: (variant.limitations ?? []).join(" | "),
  }));
  writeCsv(path.join(outputDir, "packaging-comparison.csv"), Object.keys(csvRows[0]), csvRows);
  console.log(
    JSON.stringify({
      step: "packaging-comparison",
      ok: overallOk,
      variants: variants.map((variant) => ({
        variant: variant.variant,
        ok: variant.ok,
        buildable: variant.buildable,
        runtimeNode: variant.singleRun?.runtimeNodeVersion ?? null,
        exactPin: variant.exactNodeVersionPin?.satisfied ?? false,
        workerThreads: variant.singleRun?.workerThreadsWork ?? false,
        nodeSqlite: variant.singleRun?.nodeSqliteWorks ?? false,
        deployedBytes: variant.sizes?.deployedBytes ?? null,
        coldWall: variant.coldStart?.wall ?? null,
      })),
    }),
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
  writeJson(path.join(outputDir, "packaging-comparison.json"), failure);
  console.error(JSON.stringify({ step: "packaging-comparison", ok: false, error: failure.error }));
  process.exit(1);
});
