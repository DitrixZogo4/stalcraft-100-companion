#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * CI guard for the REAL production sidecar bundle staged into the installer.
 * Fails (non-zero exit, structured report) if the bundle contains:
 * - any test-only file/module,
 * - any registered RPC method starting with "test.",
 * - any test.* RPC name or test-service symbol in the shipped sources.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const expRoot = path.resolve(here, "..");

export const EXPECTED_PRODUCTION_METHODS = Object.freeze([
  "backups.create",
  "backups.export",
  "backups.list",
  "backups.restore",
  "backups.scheduled",
  "backups.status",
  "backups.verify",
  "backups.verifyLatest",
  "guides.createDraft",
  "guides.list",
  "guides.publish",
  "guides.submit",
  "health",
]);

const FORBIDDEN_FILE_NAMES = new Set(["index.test.mjs", "test-service.mjs"]);
const FORBIDDEN_CONTENT_PATTERNS = [
  { name: "test RPC string literal", regex: /["'`]test\.[A-Za-z]/ },
  { name: "createTestHandlers", regex: /createTestHandlers/ },
  { name: "createTestService", regex: /createTestService/ },
  { name: "test-service module", regex: /test-service/ },
  { name: "TEST_METHOD_NAMES", regex: /TEST_METHOD_NAMES/ },
  { name: "test entry reference", regex: /index\.test\.mjs/ },
];

function parseArgs(argv) {
  const options = { dir: path.join(expRoot, "src-tauri", "resources", "sidecar"), report: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--dir" && i + 1 < argv.length) options.dir = path.resolve(argv[++i]);
    else if (argv[i] === "--report" && i + 1 < argv.length)
      options.report = path.resolve(argv[++i]);
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const violations = [];
  const files = [];

  if (!fs.existsSync(options.dir) || !fs.statSync(options.dir).isDirectory()) {
    violations.push({
      kind: "missing_bundle",
      message: `production bundle directory not found: ${options.dir}`,
    });
  } else {
    const entries = fs.readdirSync(options.dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        violations.push({ kind: "unexpected_directory", file: entry.name });
        continue;
      }
      files.push(entry.name);
      if (FORBIDDEN_FILE_NAMES.has(entry.name) || entry.name.includes(".test.")) {
        violations.push({ kind: "forbidden_file", file: entry.name });
      }
    }
    files.sort();
    for (const file of files) {
      if (!file.endsWith(".mjs") && !file.endsWith(".js")) continue;
      const content = fs.readFileSync(path.join(options.dir, file), "utf8");
      for (const pattern of FORBIDDEN_CONTENT_PATTERNS) {
        if (pattern.regex.test(content)) {
          violations.push({ kind: "forbidden_content", file, pattern: pattern.name });
        }
      }
    }
  }

  let methods = [];
  let production = null;
  let printError = null;
  const entry = path.join(options.dir, "index.mjs");
  if (fs.existsSync(entry)) {
    const print = spawnSync(process.execPath, [entry, "--print-methods"], { encoding: "utf8" });
    if (print.status !== 0) {
      printError = (print.stderr || print.stdout || `exit ${print.status}`).trim().slice(0, 500);
      violations.push({ kind: "print_methods_failed", exit: print.status });
    } else {
      try {
        const info = JSON.parse((print.stdout || "").trim());
        methods = Array.isArray(info.methods) ? info.methods.map(String) : [];
        production = info.production === true;
      } catch {
        violations.push({ kind: "print_methods_invalid_json" });
      }
    }
  }
  if (production !== true) violations.push({ kind: "not_production_entry", production });
  const testMethods = methods.filter((name) => name.startsWith("test."));
  if (testMethods.length > 0)
    violations.push({ kind: "test_methods_registered", methods: testMethods });
  const expected = [...EXPECTED_PRODUCTION_METHODS].sort();
  const actual = [...methods].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    violations.push({ kind: "method_set_mismatch", expected, actual });
  }
  for (const required of ["index.mjs", "bootstrap.mjs", "backup-service.mjs", "db-actor.mjs"]) {
    if (!files.includes(required))
      violations.push({ kind: "missing_production_file", file: required });
  }

  const report = {
    ok: violations.length === 0,
    checkedAt: new Date().toISOString(),
    bundleDir: options.dir,
    productionEntry: production,
    methods: actual,
    testMethods,
    files,
    violations,
    ...(printError ? { printError } : {}),
  };
  if (options.report) {
    fs.mkdirSync(path.dirname(options.report), { recursive: true });
    fs.writeFileSync(options.report, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exit(1);
}

main();
