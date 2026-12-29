import test from "node:test";
import assert from "node:assert/strict";
import { SidecarProcess } from "./helpers.mjs";

/**
 * Bypass test 5: PII/secret logging.
 * stderr carries structured JSONL diagnostics only and never request/response
 * payload fields (guide titles, notes, unknown extra fields, SQL text).
 * stdout carries protocol frames only (ready handshake + response envelopes).
 */

test("logs stay structured and free of request payload data; stdout is protocol-only", async () => {
  const sidecar = new SidecarProcess();
  try {
    const ready = await sidecar.waitReady();
    assert.equal(ready.type, "ready");

    const TITLE = "Иван Петров — секретный заголовок";
    const NOTE = "secret-note-9f3a7c";
    const TOKEN = "SUPER_SECRET_TOKEN_42";

    const draft = await sidecar.call("guides.createDraft", {
      slug: "privacy-probe",
      title: TITLE,
      items: [{ type: "note", note: NOTE }],
      extraUnknownField: TOKEN,
    });
    assert.equal(draft.title, TITLE);
    await sidecar.call("guides.submit", { slug: "privacy-probe", versionNo: 1 });
    await sidecar.call("guides.publish", { slug: "privacy-probe", versionNo: 1 });

    // guides.list returns summaries only and never the note text.
    const list = await sidecar.call("guides.list", { query: "privacy-probe" });
    assert.equal(list.guides.length, 1);
    assert.equal(list.guides[0].title, TITLE);
    assert.equal(JSON.stringify(list).includes(NOTE), false);
    assert.equal(JSON.stringify(list).includes(TOKEN), false);

    // Error paths triggered with secrets in the input must not echo them in the error message.
    const invalid = await sidecar.request("guides.createDraft", {
      slug: `Bad Slug ${NOTE}`,
      title: "x",
      items: [{ type: "note", note: NOTE }],
    });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error.code, "INVALID_INPUT");
    assert.equal(invalid.error.message.includes(NOTE), false);

    const sqlInjection = await sidecar.request("test.execSql", {
      sql: `SELECT '${NOTE}'; DROP TABLE guides`,
    });
    assert.equal(sqlInjection.ok, false);
    assert.equal(sqlInjection.error.code, "SQL_GUARD_DENIED");
    assert.equal(sqlInjection.error.message.includes(NOTE), false);

    await sidecar.close();

    // stderr: every non-empty line is a structured JSON log record.
    assert.ok(sidecar.stderrLines.length > 0, "expected diagnostics on stderr");
    const records = sidecar.stderrRecords();
    assert.equal(
      records.length,
      sidecar.stderrLines.length,
      "every stderr line must be valid JSON (no raw stack traces)",
    );
    for (const record of records) {
      assert.equal(typeof record.ts, "string");
      assert.ok(
        ["debug", "info", "warn", "error"].includes(record.level),
        `unexpected level: ${record.level}`,
      );
      assert.equal(typeof record.event, "string");
      assert.equal("result" in record, false, "log record must not contain response results");
      assert.equal("params" in record, false, "log record must not contain request params");
      assert.equal("rows" in record, false, "log record must not contain database rows");
    }

    // No payload data anywhere in stderr logs.
    for (const secret of [TITLE, NOTE, TOKEN, "секретный", "Bad Slug"]) {
      assert.equal(
        sidecar.stderr.includes(secret),
        false,
        `stderr logs leaked request data: ${secret}`,
      );
    }

    const events = records.map((record) => record.event);
    assert.ok(events.includes("sidecar_ready"));
    assert.ok(events.includes("rpc"));
    assert.ok(events.includes("shutdown_complete"));
    const rpcRecords = records.filter((record) => record.event === "rpc");
    const createRecord = rpcRecords.find(
      (record) => record.method === "guides.createDraft" && record.ok === true,
    );
    assert.ok(createRecord, "expected an rpc log record for guides.createDraft");
    assert.equal(typeof createRecord.durationMs, "number");
    assert.notEqual(createRecord.id, undefined);
    const rejectedRecord = rpcRecords.find(
      (record) => record.ok === false && record.code === "SQL_GUARD_DENIED",
    );
    assert.ok(rejectedRecord, "expected an rpc warn record for the rejected SQL");

    // stdout is protocol only: ready handshake + response envelopes, no logs, no note/token text.
    const stdoutText = JSON.stringify(sidecar.stdoutLines);
    assert.equal(
      stdoutText.includes(NOTE),
      false,
      "note text must not appear in stdout protocol messages",
    );
    assert.equal(stdoutText.includes(TOKEN), false, "unknown request fields must never be echoed");
    for (const message of sidecar.stdoutLines) {
      assert.equal(message.nonJson, undefined);
      assert.equal("event" in message, false, "logs must never be written to stdout");
      assert.ok(
        message.type === "ready" ||
          message.type === "shutdown_complete" ||
          ("id" in message && "ok" in message),
        `unexpected stdout message: ${JSON.stringify(message)}`,
      );
    }
  } finally {
    await sidecar.close().catch(() => {});
    sidecar.cleanup();
  }
});
