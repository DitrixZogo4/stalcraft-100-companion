import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import readline from "node:readline";
import {
  SidecarProcess,
  PRODUCTION_SIDECAR_ENTRY,
  SIDECAR_ENTRY,
  makeTempDir,
} from "./helpers.mjs";
import { createRpcRouter } from "../src/rpc-router.mjs";

/**
 * D0b IPC regression tests:
 * - 4 MiB UTF-8 limit excluding terminating LF: exact size accepted, +1 byte rejected;
 * - Cyrillic byte counting, burst of requests, oversized line discarded up to LF
 *   without unbounded buffering and framing resumes afterwards;
 * - invalid JSON, missing terminating LF, oversized response;
 * - production entry exposes no test.* methods; test entry does.
 */

const FOUR_MIB = 4 * 1024 * 1024;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Builds a health request line with an exact UTF-8 byte length (no LF). */
function makeExactHealthLine(id, targetBytes, mode = "ascii") {
  const baseObj = { id, method: "health", params: { pad: "" } };
  const baseBytes = Buffer.byteLength(JSON.stringify(baseObj), "utf8");
  let remaining = targetBytes - baseBytes;
  if (remaining < 0) throw new Error("target too small for base request");
  let pad;
  if (mode === "ascii") {
    pad = "a".repeat(remaining);
  } else {
    // Fill with 2-byte Cyrillic "я" characters plus one optional ASCII byte for parity.
    const ascii = remaining % 2;
    pad = `${"a".repeat(ascii)}${"я".repeat((remaining - ascii) / 2)}`;
  }
  const line = JSON.stringify({ id, method: "health", params: { pad } });
  assert.equal(Buffer.byteLength(line, "utf8"), targetBytes);
  return line;
}

test("IPC limit: exact 4 MiB UTF-8 request is accepted, +1 byte is rejected, Cyrillic counts as 2 bytes, framing recovers", async () => {
  const sidecar = new SidecarProcess();
  try {
    await sidecar.waitReady();

    // 1) Exactly 4 MiB ASCII (excluding LF): accepted.
    const exactAscii = makeExactHealthLine("exact-ascii", FOUR_MIB, "ascii");
    sidecar.writeRaw(`${exactAscii}\n`);
    const exactResp = await sidecar.waitFor(
      (msg) => msg.id === "exact-ascii" && msg.ok === true,
      15000,
    );
    assert.equal(exactResp.ok, true);
    assert.equal(exactResp.result.ready, true);

    // 2) Exactly 4 MiB with Cyrillic (2-byte UTF-8 chars): accepted.
    const exactCyr = makeExactHealthLine("exact-cyr", FOUR_MIB, "cyrillic");
    sidecar.writeRaw(`${exactCyr}\n`);
    const cyrResp = await sidecar.waitFor(
      (msg) => msg.id === "exact-cyr" && msg.ok === true,
      15000,
    );
    assert.equal(cyrResp.ok, true);

    // 3) 4 MiB + 1 byte ASCII: rejected with REQUEST_TOO_LARGE (id null), no response id.
    const overAscii = makeExactHealthLine("over-ascii", FOUR_MIB + 1, "ascii");
    sidecar.writeRaw(`${overAscii}\n`);
    const overResp = await sidecar.waitFor(
      (msg) => msg.id === null && msg.error?.code === "REQUEST_TOO_LARGE",
      15000,
    );
    assert.equal(overResp.ok, false);
    assert.equal(overResp.error.details.limit, FOUR_MIB);
    assert.equal(overResp.error.details.bytes, FOUR_MIB + 1);
    assert.equal(
      sidecar.stdoutLines.some((msg) => msg.id === "over-ascii"),
      false,
      "oversized request must never be executed",
    );

    // 4) Cyrillic request 2 bytes over the limit (one more 2-byte char): rejected.
    const overCyr = makeExactHealthLine("over-cyr", FOUR_MIB + 2, "cyrillic");
    const before = sidecar.stdoutLines.filter(
      (msg) => msg.id === null && msg.error?.code === "REQUEST_TOO_LARGE",
    ).length;
    sidecar.writeRaw(`${overCyr}\n`);
    const started = Date.now();
    while (
      sidecar.stdoutLines.filter(
        (msg) => msg.id === null && msg.error?.code === "REQUEST_TOO_LARGE",
      ).length <
      before + 1
    ) {
      if (Date.now() - started > 15000) throw new Error("timeout waiting for oversized rejection");
      await sleep(10);
    }
    assert.equal(
      sidecar.stdoutLines.some((msg) => msg.id === "over-cyr"),
      false,
      "oversized Cyrillic request must never be executed",
    );

    // 5) Framing recovered after oversized lines; stdout remains valid JSONL.
    const health = await sidecar.call("health");
    assert.equal(health.status, "ok");
    assert.equal(
      sidecar.stdoutLines.some((msg) => msg.nonJson !== undefined),
      false,
      "stdout must stay valid JSONL",
    );
  } finally {
    await sidecar.close().catch(() => {});
    sidecar.cleanup();
  }
});

test("IPC framing: oversized line followed by a valid line in one chunk recovers after LF; burst and invalid JSON work", async () => {
  const sidecar = new SidecarProcess();
  try {
    await sidecar.waitReady();

    // Oversized line immediately followed by a valid request in the same write chunk.
    const oversized = makeExactHealthLine("big-one", FOUR_MIB + 50, "ascii");
    const validAfter = JSON.stringify({ id: "after-big", method: "health", params: {} });
    sidecar.writeRaw(`${oversized}\n${validAfter}\n`);
    const afterResp = await sidecar.waitFor(
      (msg) => msg.id === "after-big" && msg.ok === true,
      15000,
    );
    assert.equal(afterResp.ok, true);
    assert.equal(
      sidecar.stdoutLines.some((msg) => msg.id === "big-one"),
      false,
      "oversized request must not be executed",
    );

    // Invalid JSON gets a structured error; connection remains usable.
    sidecar.writeRaw("{not valid json\n");
    const invalid = await sidecar.waitFor(
      (msg) => msg.id === null && msg.error?.code === "INVALID_JSON",
      5000,
    );
    assert.equal(invalid.ok, false);

    // Burst: 160 requests in a single write are all answered (queue/bounds permitting).
    const burstCount = 160;
    let burst = "";
    for (let i = 0; i < burstCount; i += 1) {
      burst += `${JSON.stringify({ id: `burst-${i}`, method: "health", params: {} })}\n`;
    }
    sidecar.writeRaw(burst);
    const deadline = Date.now();
    while (
      sidecar.stdoutLines.filter((msg) => typeof msg.id === "string" && msg.id.startsWith("burst-"))
        .length < burstCount
    ) {
      if (Date.now() - deadline > 15000) {
        const got = sidecar.stdoutLines.filter(
          (msg) => typeof msg.id === "string" && msg.id.startsWith("burst-"),
        ).length;
        throw new Error(`burst timeout: got ${got}/${burstCount} responses`);
      }
      await sleep(10);
    }
    const burstResponses = sidecar.stdoutLines.filter(
      (msg) => typeof msg.id === "string" && msg.id.startsWith("burst-"),
    );
    assert.equal(burstResponses.length, burstCount);
    assert.equal(
      burstResponses.every((msg) => msg.ok === true),
      true,
    );
    assert.equal(
      sidecar.stdoutLines.some((msg) => msg.nonJson !== undefined),
      false,
    );
  } finally {
    await sidecar.close().catch(() => {});
    sidecar.cleanup();
  }
});

test("IPC framing: a request without terminating LF is not executed and fails with INVALID_REQUEST (missing_lf)", async () => {
  const sidecar = new SidecarProcess();
  try {
    await sidecar.waitReady();
    const line = JSON.stringify({ id: "no-lf", method: "guides.list", params: {} });
    sidecar.writeRaw(line); // deliberately no "\n"
    await sleep(150);
    assert.equal(
      sidecar.stdoutLines.some((msg) => msg.id === "no-lf"),
      false,
      "unterminated line must not be dispatched",
    );
    sidecar.child.stdin.end();
    const errorMsg = await sidecar.waitFor(
      (msg) => msg.id === null && msg.error?.code === "INVALID_REQUEST",
      5000,
    );
    assert.equal(errorMsg.error.details.reason, "missing_lf");
    const shutdown = await sidecar.waitFor((msg) => msg.type === "shutdown_complete", 5000);
    assert.equal(shutdown.dbClosed, true);
    const exit = await sidecar.waitExit(5000);
    assert.equal(exit.code, 0);
    assert.equal(
      sidecar.stdoutLines.some((msg) => msg.id === "no-lf"),
      false,
      "unterminated request must never produce a result",
    );
  } finally {
    sidecar.cleanup();
  }
});

test("router unit: bounded input discards oversized line without accumulating, oversized responses become RESPONSE_TOO_LARGE", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const received = [];
  const rl = readline.createInterface({ input: output, crlfDelay: Infinity });
  rl.on("line", (line) => received.push(JSON.parse(line)));
  const router = createRpcRouter({
    input,
    output,
    logger: null,
    limits: { maxRequestBytes: 64, maxResponseBytes: 160, maxInflight: 4, maxQueue: 4 },
    handlers: {
      echo: (params) => ({ size: params.value.length }),
      huge: () => ({ value: "x".repeat(1000) }),
    },
  });
  try {
    // Oversized line delivered in many small chunks without LF: one error, no unbounded buffering.
    for (let i = 0; i < 20; i += 1) input.write("a".repeat(10));
    const oversizeErrors = received.filter(
      (m) => m.id === null && m.error?.code === "REQUEST_TOO_LARGE",
    );
    assert.equal(
      oversizeErrors.length,
      1,
      "exactly one REQUEST_TOO_LARGE error per oversized line",
    );
    assert.equal(oversizeErrors[0].error.details.limit, 64);
    assert.ok(oversizeErrors[0].error.details.bytes > 64);
    // Finish the oversized line, then send a valid request in the same stream.
    input.write("\n");
    input.write(`${JSON.stringify({ id: "ok-1", method: "echo", params: { value: "hi" } })}\n`);
    await sleep(30);
    const ok = received.find((m) => m.id === "ok-1");
    assert.deepEqual(ok, { id: "ok-1", ok: true, result: { size: 2 } });

    // Oversized response is replaced with a structured RESPONSE_TOO_LARGE error line.
    input.write(`${JSON.stringify({ id: "huge", method: "huge", params: {} })}\n`);
    await sleep(30);
    const huge = received.find((m) => m.id === "huge");
    assert.equal(huge.ok, false);
    assert.equal(huge.error.code, "RESPONSE_TOO_LARGE");
    assert.equal(
      received.some(
        (m) => m.result && typeof m.result.value === "string" && m.result.value.length > 100,
      ),
      false,
      "oversized payload must not be written to stdout",
    );
  } finally {
    router.stop();
    rl.close();
  }
});

test("production sidecar exposes no test.* RPC; test entry exposes them; --print-methods reflects the bundle", async () => {
  const prodPrint = spawnSync(process.execPath, [PRODUCTION_SIDECAR_ENTRY, "--print-methods"], {
    encoding: "utf8",
  });
  assert.equal(prodPrint.status, 0, prodPrint.stderr);
  const prodInfo = JSON.parse(prodPrint.stdout.trim());
  assert.equal(prodInfo.production, true);
  assert.equal(
    prodInfo.methods.some((name) => String(name).startsWith("test.")),
    false,
    `production methods must not contain test.*: ${prodInfo.methods.join(",")}`,
  );
  for (const required of [
    "health",
    "guides.createDraft",
    "guides.list",
    "backups.create",
    "backups.restore",
  ]) {
    assert.ok(prodInfo.methods.includes(required), `missing production method ${required}`);
  }

  const testPrint = spawnSync(process.execPath, [SIDECAR_ENTRY, "--print-methods"], {
    encoding: "utf8",
  });
  assert.equal(testPrint.status, 0, testPrint.stderr);
  const testInfo = JSON.parse(testPrint.stdout.trim());
  assert.equal(testInfo.production, false);
  assert.ok(testInfo.methods.some((name) => String(name).startsWith("test.")));

  // Process-level: production entry rejects test.* with METHOD_NOT_FOUND; production RPC works.
  const prod = new SidecarProcess({
    production: true,
    dbPath: path.join(makeTempDir("d0b-prod-"), "poc.sqlite"),
  });
  try {
    await prod.waitReady();
    const denied = await prod.request("test.execSql", { sql: "SELECT 1" });
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, "METHOD_NOT_FOUND");
    const denied2 = await prod.request("test.commitHookFailure", {});
    assert.equal(denied2.ok, false);
    assert.equal(denied2.error.code, "METHOD_NOT_FOUND");
    const health = await prod.call("health");
    assert.equal(health.status, "ok");
    const list = await prod.call("guides.list", {});
    assert.ok(Array.isArray(list.guides));
  } finally {
    await prod.close().catch(() => {});
    prod.cleanup();
  }
});
