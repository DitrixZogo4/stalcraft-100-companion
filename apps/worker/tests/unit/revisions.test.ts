import { describe, expect, it } from "vitest";
import {
  assertConfirmedRevisionContent,
  computeGuideContentHash,
  nextRevisionNumber,
  RevisionValidationError,
} from "../../src/revisions.ts";

describe("revision creation validation (pure rules)", () => {
  it("rejects missing or empty confirmed content", () => {
    for (const empty of [null, undefined, [], {}, { title: undefined }]) {
      expect(() => assertConfirmedRevisionContent(empty)).toThrow(RevisionValidationError);
    }
    expect(() => assertConfirmedRevisionContent({ title: "Confirmed quest title" })).not.toThrow();
  });

  it("computes the next revision number deterministically", () => {
    expect(nextRevisionNumber([])).toBe(1);
    expect(nextRevisionNumber([1])).toBe(2);
    expect(nextRevisionNumber([3, 1, 2])).toBe(4);
    expect(nextRevisionNumber([0, -1])).toBe(1);
  });

  it("hashes guide content deterministically regardless of key order", () => {
    const a = computeGuideContentHash({ title: "Guide", items: [{ position: 1, note: "x" }] });
    const b = computeGuideContentHash({ items: [{ note: "x", position: 1 }], title: "Guide" });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(computeGuideContentHash({ title: "Changed" })).not.toBe(
      computeGuideContentHash({ title: "Guide" }),
    );
  });
});
