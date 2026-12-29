#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * Downloads the official Node.js 26.15.0 Windows x64 zip, verifies its SHA-256
 * against the official SHASUMS256.txt (and the pinned value in
 * scripts/node-runtime.json when present), extracts node.exe into
 * src-tauri/resources/node/node.exe and records the verified hashes.
 *
 * Never uses "latest"; fails hard on any mismatch.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const expRoot = path.resolve(here, "..");
const NODE_VERSION = "26.15.0";
const DIST_NAME = `node-v${NODE_VERSION}-win-x64`;
const ARCHIVE_NAME = `${DIST_NAME}.zip`;
const BASE_URL = `https://nodejs.org/dist/v${NODE_VERSION}`;
const archiveUrl = `${BASE_URL}/${ARCHIVE_NAME}`;
const shasumsUrl = `${BASE_URL}/SHASUMS256.txt`;
const outputDir = path.join(expRoot, "src-tauri", "resources", "node");
const outputExe = path.join(outputDir, "node.exe");
const metadataPath = path.join(here, "node-runtime.json");

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

async function fetchText(url) {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) throw new Error(`GET ${url} failed: HTTP ${response.status}`);
  return await response.text();
}

async function downloadFile(url, destPath) {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) throw new Error(`GET ${url} failed: HTTP ${response.status}`);
  const total = Number(response.headers.get("content-length") ?? 0);
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.download`;
  const hash = crypto.createHash("sha256");
  const out = fs.openSync(tmpPath, "w");
  let received = 0;
  try {
    if (response.body) {
      for await (const chunk of response.body) {
        const buf = Buffer.from(chunk);
        hash.update(buf);
        fs.writeSync(out, buf);
        received += buf.length;
      }
    } else {
      const buf = Buffer.from(await response.arrayBuffer());
      hash.update(buf);
      fs.writeSync(out, buf);
      received = buf.length;
    }
  } finally {
    fs.closeSync(out);
  }
  fs.renameSync(tmpPath, destPath);
  return { sha256: hash.digest("hex"), bytes: received, expectedBytes: total };
}

function verifyOfficialShasums(text, archiveName) {
  const entries = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line.trim());
    if (match) entries.set(match[2], match[1]);
  }
  const expected = entries.get(archiveName);
  if (!expected) throw new Error(`official SHASUMS256.txt has no entry for ${archiveName}`);
  return expected;
}

function extractNodeExe(archivePath) {
  const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), "d0b-node-extract-"));
  let tar = null;
  for (const candidate of ["tar.exe", "tar"]) {
    const probe = spawnSync(candidate, ["--version"], { encoding: "utf8" });
    if (probe.status === 0) {
      tar = candidate;
      break;
    }
  }
  if (!tar) throw new Error("no tar executable available to extract the Node.js zip archive");
  const result = spawnSync(tar, ["-xf", archivePath, "-C", extractDir, `${DIST_NAME}/node.exe`], {
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(`tar extraction failed (${result.status}): ${result.stderr || result.stdout}`);
  }
  const extracted = path.join(extractDir, DIST_NAME, "node.exe");
  if (!fs.existsSync(extracted)) throw new Error(`expected ${extracted} after zip extraction`);
  fs.mkdirSync(outputDir, { recursive: true });
  fs.copyFileSync(extracted, outputExe);
  fs.rmSync(extractDir, { recursive: true, force: true });
  return outputExe;
}

async function main() {
  const shasumsText = await fetchText(shasumsUrl);
  const officialSha = verifyOfficialShasums(shasumsText, ARCHIVE_NAME);

  // Fast path: already-fetched node.exe with pinned metadata + official SHASUMS match.
  if (fs.existsSync(outputExe) && fs.existsSync(metadataPath)) {
    const pinned = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
    const existingSha = sha256File(outputExe);
    if (
      pinned.version === NODE_VERSION &&
      pinned.archiveSha256 === officialSha &&
      pinned.nodeExeSha256 === existingSha
    ) {
      const versionProbe = spawnSync(outputExe, ["--version"], { encoding: "utf8" });
      const reported = (versionProbe.stdout ?? "").trim();
      if (versionProbe.status === 0 && reported === `v${NODE_VERSION}`) {
        const summary = { ...pinned, cached: true, officialShasumsChecked: true };
        console.log(JSON.stringify(summary, null, 2));
        return;
      }
    }
  }

  if (fs.existsSync(metadataPath)) {
    const pinned = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
    if (
      pinned.version === NODE_VERSION &&
      pinned.archiveSha256 &&
      pinned.archiveSha256 !== officialSha
    ) {
      throw new Error(
        `PINNED HASH MISMATCH: scripts/node-runtime.json pins ${pinned.archiveSha256} but official SHASUMS256.txt has ${officialSha}`,
      );
    }
  }

  const downloadDir = path.join(os.tmpdir(), "d0b-node-download");
  const archivePath = path.join(downloadDir, ARCHIVE_NAME);
  fs.mkdirSync(downloadDir, { recursive: true });

  let archiveSha = null;
  let archiveBytes = 0;
  if (fs.existsSync(archivePath)) {
    const existing = sha256File(archivePath);
    if (existing === officialSha) {
      archiveSha = existing;
      archiveBytes = fs.statSync(archivePath).size;
    }
  }
  if (!archiveSha) {
    const downloaded = await downloadFile(archiveUrl, archivePath);
    archiveSha = downloaded.sha256;
    archiveBytes = downloaded.bytes;
  }
  if (archiveSha !== officialSha) {
    throw new Error(
      `ARCHIVE SHA-256 MISMATCH: downloaded ${archiveSha}, official SHASUMS256.txt has ${officialSha}`,
    );
  }

  extractNodeExe(archivePath);
  const nodeExeSha = sha256File(outputExe);
  const nodeExeBytes = fs.statSync(outputExe).size;
  const versionProbe = spawnSync(outputExe, ["--version"], { encoding: "utf8" });
  if (versionProbe.status !== 0 || (versionProbe.stdout ?? "").trim() !== `v${NODE_VERSION}`) {
    throw new Error(
      `bundled node.exe version mismatch: got ${JSON.stringify((versionProbe.stdout ?? "").trim())}, expected v${NODE_VERSION}`,
    );
  }

  const metadata = {
    version: NODE_VERSION,
    platform: "win-x64",
    downloadUrl: archiveUrl,
    shasumsUrl,
    shasumsFile: `SHASUMS256.txt (v${NODE_VERSION})`,
    archiveName: ARCHIVE_NAME,
    archiveSha256: archiveSha,
    archiveBytes,
    officialShasumsMatch: true,
    nodeExePath: "src-tauri/resources/node/node.exe",
    nodeExeSha256: nodeExeSha,
    nodeExeBytes,
    nodeVersionOutput: (versionProbe.stdout ?? "").trim(),
  };
  fs.writeFileSync(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
  console.log(
    JSON.stringify({ ...metadata, cached: false, officialShasumsChecked: true }, null, 2),
  );
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
  process.exit(1);
});
