import { describe, expect, it } from "vitest";
import {
  parseChangeDetectJobData,
  PermanentChangeDetectError,
  shouldRetryChangeDetectError,
} from "../../src/change-detect.ts";
import { CHANGE_DETECT_QUEUE, CHANGE_DETECT_QUEUE_OPTIONS } from "../../src/queues.ts";

const SNAPSHOT_ID = "01890000-0000-7000-8000-000000000011";
const SOURCE_ID = "01890000-0000-7000-8000-000000000012";

describe("change_detect payload and retry classification", () => {
  it("parses valid payloads and rejects malformed ones permanently", () => {
    expect(parseChangeDetectJobData({ snapshotId: SNAPSHOT_ID, sourceId: SOURCE_ID })).toEqual({
      snapshotId: SNAPSHOT_ID,
      sourceId: SOURCE_ID,
    });
    for (const bad of [
      null,
      "string",
      [],
      {},
      { snapshotId: "not-a-uuid", sourceId: SOURCE_ID },
      { snapshotId: SNAPSHOT_ID, sourceId: "nope" },
      { snapshotId: SNAPSHOT_ID },
    ]) {
      expect(() => parseChangeDetectJobData(bad)).toThrow(PermanentChangeDetectError);
    }
  });

  it("classifies permanent payload errors as non-retryable and unknown errors as retryable", () => {
    const permanent = new PermanentChangeDetectError("invalid_payload", "bad payload");
    expect(shouldRetryChangeDetectError(permanent)).toBe(false);
    expect(shouldRetryChangeDetectError(new Error("connection terminated"))).toBe(true);
    expect(shouldRetryChangeDetectError({ code: "40001" })).toBe(true);
  });

  it("registers the change_detect queue with bounded retry policy", () => {
    expect(CHANGE_DETECT_QUEUE).toBe("change_detect");
    expect(CHANGE_DETECT_QUEUE_OPTIONS).toMatchObject({
      retryLimit: 3,
      retryDelay: 5,
      retryBackoff: true,
      retryDelayMax: 300,
      expireInSeconds: 120,
    });
  });
});
