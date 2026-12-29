#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sha256File } from "./lib/d0b.mjs";

/**
 * Collects the real Tauri NSIS installer produced by `tauri build` and exposes
 * it under the stable product name `StalcraftCompanion-setup.exe`.
 *
 * Usage: node scripts/collect-bundle.mjs --version 0.1.0 --out-dir artifacts/installer-0.1.0
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const expRoot = path.resolve(here, "..");

function parseArgs(argv) {
  const options = { version: null, outDir: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--version" && i + 1 < argv.length) options.version = argv[++i];
    else if (argv[i] === "--out-dir" && i + 1 < argv.length)
      options.outDir = path.resolve(argv[++i]);
  }
  if (!options.version || !options.outDir) {
    throw new Error("usage: collect-bundle.mjs --version <semver> --out-dir <dir>");
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const nsisDir = path.join(expRoot, "src-tauri", "target", "release", "bundle", "nsis");
  if (!fs.existsSync(nsisDir)) {
    throw new Error(`NSIS bundle directory not found: ${nsisDir}`);
  }
  const entries = fs.readdirSync(nsisDir);
  const setupFiles = entries.filter(
    (name) => name.toLowerCase().endsWith("-setup.exe") && !name.endsWith(".sig"),
  );
  if (setupFiles.length === 0) {
    throw new Error(`no *-setup.exe found in ${nsisDir}: ${entries.join(", ")}`);
  }
  const versionedSetup =
    setupFiles.find((name) => name.includes(`_${options.version}_`)) ?? setupFiles[0];
  const sourceSetup = path.join(nsisDir, versionedSetup);
  const sourceSig = `${sourceSetup}.sig`;
  fs.mkdirSync(options.outDir, { recursive: true });
  const targetSetup = path.join(options.outDir, "StalcraftCompanion-setup.exe");
  fs.copyFileSync(sourceSetup, targetSetup);
  const sigInfo = { present: fs.existsSync(sourceSig), source: sourceSig };
  let targetSig = null;
  if (fs.existsSync(sourceSig)) {
    targetSig = path.join(options.outDir, "StalcraftCompanion-setup.exe.sig");
    fs.copyFileSync(sourceSig, targetSig);
    sigInfo.target = targetSig;
    sigInfo.bytes = fs.statSync(targetSig).size;
  }
  const info = {
    ok: true,
    version: options.version,
    sourceSetup,
    sourceSigPresent: fs.existsSync(sourceSig),
    targetSetup,
    sizeBytes: fs.statSync(targetSetup).size,
    sizeMiB: Math.round((fs.statSync(targetSetup).size / (1024 * 1024)) * 100) / 100,
    sha256: sha256File(targetSetup),
    signature: sigInfo,
    bundleEntries: entries.map((name) => ({
      name,
      bytes: fs.statSync(path.join(nsisDir, name)).size,
    })),
    collectedAt: new Date().toISOString(),
  };
  fs.writeFileSync(
    path.join(options.outDir, "installer-info.json"),
    `${JSON.stringify(info, null, 2)}\n`,
    "utf8",
  );
  console.log(JSON.stringify(info, null, 2));
}

try {
  main();
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
  process.exit(1);
}
