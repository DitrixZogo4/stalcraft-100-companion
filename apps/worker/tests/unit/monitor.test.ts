import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SourceAdapterError, sha256Hex, transientError, permanentError } from "@stalcraft/sources";
import {
  buildMonitorFetchConfig,
  extractScheduleTimezone,
  isValidTimeZone,
} from "../../src/monitor-config.ts";
import { S3StorageError } from "../../src/s3.ts";
import {
  buildRawObjectKey,
  buildSnapshotIdempotencyKey,
  parseSourceMonitorJobData,
  PermanentMonitorError,
  resolveMonitorJobIdFromPayload,
  shouldRetrySourceMonitorError,
} from "../../src/source-monitor.ts";

const MONITOR_ID = "01890000-0000-7000-8000-000000000001";
const SOURCE_ID = "01890000-0000-7000-8000-000000000002";

describe("monitor job configuration", () => {
  it("extracts a valid IANA time zone and defaults to UTC", () => {
    expect(extractScheduleTimezone({})).toBe("UTC");
    expect(extractScheduleTimezone({ timezone: "Europe/Moscow" })).toBe("Europe/Moscow");
    expect(extractScheduleTimezone({ timezone: "America/New_York" })).toBe("America/New_York");
    expect(isValidTimeZone("UTC")).toBe(true);
    expect(isValidTimeZone("Not/AZone")).toBe(false);
    expect(() => extractScheduleTimezone({ timezone: "Not/AZone" })).toThrow(SourceAdapterError);
    expect(() => extractScheduleTimezone({ timezone: 42 })).toThrow(/timezone/);
    expect(() => extractScheduleTimezone("not-an-object")).toThrow(/JSON object/);
  });

  it("merges monitor overrides over source fetch_config and strips timezone", () => {
    const parsed = buildMonitorFetchConfig(
      { adapter: "rss", timeoutMs: 5_000, maxRedirects: 2, headers: { "x-source": "1" } },
      { timeoutMs: 8_000, rateLimitPerMinute: 10, timezone: "Asia/Yekaterinburg" },
    );
    expect(parsed).toEqual({
      adapter: "feed",
      manual: false,
      headers: { "x-source": "1" },
      timeoutMs: 8_000,
      maxResponseBytes: undefined,
      maxRedirects: 2,
      rateLimitPerMinute: 10,
    });
  });

  it("keeps manual_owner_observation flagged as manual and rejects invalid config", () => {
    expect(buildMonitorFetchConfig({ manual: true }, {}).manual).toBe(true);
    expect(() => buildMonitorFetchConfig({}, { unknownKey: 1 })).toThrow(
      /Unknown fetch_config key/,
    );
    expect(() => buildMonitorFetchConfig({}, { timeoutMs: 10 })).toThrow(/timeoutMs/);
    expect(() => buildMonitorFetchConfig({}, { timezone: "Bad/Zone" })).toThrow(/timezone/);
    expect(() => buildMonitorFetchConfig({}, { headers: { host: "evil" } })).toThrow(/header/);
  });
});

describe("source_monitor payload and idempotency", () => {
  it("parses valid payloads and rejects malformed ones permanently", () => {
    expect(parseSourceMonitorJobData({ monitorJobId: MONITOR_ID, sourceId: SOURCE_ID })).toEqual({
      monitorJobId: MONITOR_ID,
      sourceId: SOURCE_ID,
    });
    for (const bad of [
      null,
      "string",
      [],
      {},
      { monitorJobId: "not-a-uuid", sourceId: SOURCE_ID },
      { monitorJobId: MONITOR_ID, sourceId: "nope" },
    ]) {
      expect(() => parseSourceMonitorJobData(bad)).toThrow(PermanentMonitorError);
    }
    expect(resolveMonitorJobIdFromPayload({ monitorJobId: MONITOR_ID })).toBe(MONITOR_ID);
    expect(resolveMonitorJobIdFromPayload({ monitorJobId: "bad" })).toBeNull();
    expect(resolveMonitorJobIdFromPayload(null)).toBeNull();
  });

  it("derives one stable idempotency key per pg-boss job and distinct keys per poll", () => {
    const keyA = buildSnapshotIdempotencyKey(MONITOR_ID, "queue-job-1");
    expect(keyA).toBe(buildSnapshotIdempotencyKey(MONITOR_ID, "queue-job-1"));
    expect(keyA).not.toBe(buildSnapshotIdempotencyKey(MONITOR_ID, "queue-job-2"));
    expect(keyA).not.toBe(
      buildSnapshotIdempotencyKey("01890000-0000-7000-8000-000000000099", "queue-job-1"),
    );
  });

  it("addresses raw objects by the SHA-256 of the raw bytes, not by the logical poll", () => {
    const rawA = Buffer.from("raw response A\r\n", "utf8");
    const rawB = Buffer.from("raw response B\r\n", "utf8");
    const rawKeyA = buildRawObjectKey(SOURCE_ID, rawA);
    const rawHashA = createHash("sha256").update(rawA).digest("hex");

    expect(rawKeyA).toBe(`source-snapshots/${SOURCE_ID}/${rawHashA}.raw`);
    expect(rawKeyA).toMatch(new RegExp(`^source-snapshots/${SOURCE_ID}/[0-9a-f]{64}\\.raw$`));
    // Identical bytes map to the same key (safe idempotent rewrite).
    expect(rawKeyA).toBe(buildRawObjectKey(SOURCE_ID, Buffer.from(rawA)));
    // Different raw bytes always map to different keys.
    expect(rawKeyA).not.toBe(buildRawObjectKey(SOURCE_ID, rawB));
    // Different sources never share an object key.
    expect(rawKeyA).not.toBe(buildRawObjectKey("01890000-0000-7000-8000-000000000099", rawA));
    // The raw key depends only on raw bytes, never on the queue job id or on
    // the normalized content hash (`content_hash` is a separate value).
    expect(rawKeyA).not.toContain("queue-job-1");
    expect(rawKeyA).not.toContain(sha256Hex("raw response A\n"));
    expect(rawHashA).not.toBe(sha256Hex("raw response A\n"));
  });

  it("classifies transient vs permanent errors for retry policy", () => {
    expect(shouldRetrySourceMonitorError(transientError("timeout", "slow"))).toBe(true);
    expect(
      shouldRetrySourceMonitorError(transientError("http_status", "503", { httpStatus: 503 })),
    ).toBe(true);
    expect(
      shouldRetrySourceMonitorError(permanentError("http_status", "404", { httpStatus: 404 })),
    ).toBe(false);
    expect(shouldRetrySourceMonitorError(permanentError("blocked_destination", "ssrf"))).toBe(
      false,
    );
    expect(shouldRetrySourceMonitorError(permanentError("invalid_config", "bad"))).toBe(false);
    expect(
      shouldRetrySourceMonitorError(new PermanentMonitorError("storage_not_configured", "no s3")),
    ).toBe(false);
    expect(shouldRetrySourceMonitorError(new S3StorageError("put", "HTTP 500", 500))).toBe(true);
    expect(shouldRetrySourceMonitorError(new Error("database connection lost"))).toBe(true);
  });
});
