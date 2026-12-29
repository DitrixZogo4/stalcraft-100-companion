#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Stages the production sidecar bundle into src-tauri/resources/sidecar.
 * Only production modules are copied; test entries, test services and test
 * directories never enter the installer resources.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const expRoot = path.resolve(here, "..");
const sourceDir = path.join(expRoot, "sidecar", "src");
const targetDir = path.join(expRoot, "src-tauri", "resources", "sidecar");

/** Allowlist of files that belong to the production sidecar bundle. */
export const PRODUCTION_FILES = Object.freeze([
  "index.mjs",
  "bootstrap.mjs",
  "rpc-router.mjs",
  "sql-guard.mjs",
  "db-client.mjs",
  "db-actor.mjs",
  "migrations.mjs",
  "content-hash.mjs",
  "deferred-checks.mjs",
  "guides-service.mjs",
  "backup-service.mjs",
  "errors.mjs",
  "logger.mjs",
]);

function main() {
  for (const file of PRODUCTION_FILES) {
    const source = path.join(sourceDir, file);
    if (!fs.existsSync(source)) throw new Error(`missing production sidecar source: ${file}`);
  }
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });
  for (const file of PRODUCTION_FILES) {
    fs.copyFileSync(path.join(sourceDir, file), path.join(targetDir, file));
  }
  const staged = fs.readdirSync(targetDir).sort();
  console.log(
    JSON.stringify(
      {
        ok: true,
        targetDir,
        staged,
        excluded: ["index.test.mjs", "test-service.mjs", "sidecar/test/**", "any *.test.mjs"],
      },
      null,
      2,
    ),
  );
}

main();
