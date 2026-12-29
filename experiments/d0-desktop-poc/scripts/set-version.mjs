#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Sets the application version in package.json, src-tauri/tauri.conf.json and
 * src-tauri/Cargo.toml (used by CI to build the N+1 updater test release).
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const expRoot = path.resolve(here, "..");
const version = process.argv[2];
if (!version || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(JSON.stringify({ ok: false, error: `invalid semver version: ${version}` }));
  process.exit(1);
}

const updates = [];

const packagePath = path.join(expRoot, "package.json");
const pkg = JSON.parse(fs.readFileSync(packagePath, "utf8"));
pkg.version = version;
fs.writeFileSync(packagePath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
updates.push(packagePath);

const configPath = path.join(expRoot, "src-tauri", "tauri.conf.json");
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
config.version = version;
fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
updates.push(configPath);

const cargoPath = path.join(expRoot, "src-tauri", "Cargo.toml");
const cargo = fs.readFileSync(cargoPath, "utf8");
const replaced = cargo.replace(/^version = "[^"]+"/m, `version = "${version}"`);
if (replaced === cargo) {
  console.error(
    JSON.stringify({ ok: false, error: "could not find package version in Cargo.toml" }),
  );
  process.exit(1);
}
fs.writeFileSync(cargoPath, replaced, "utf8");
updates.push(cargoPath);

console.log(JSON.stringify({ ok: true, version, updates }, null, 2));
