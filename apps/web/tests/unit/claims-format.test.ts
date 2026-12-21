import { describe, expect, it } from "vitest";
import {
  CLAIM_CONFIDENCE_CRITERIA,
  CLAIM_CONFIDENCE_FILTER_OPTIONS,
  CLAIM_CONFIDENCE_LABELS,
  CLAIM_CONFIDENCE_OPTIONS,
  CLAIM_CONFIDENCE_TONES,
  CLAIM_PAGE_SIZE_OPTIONS,
  CLAIM_REVIEW_DECISION_CONFIDENCES,
  CLAIM_REVIEW_DECISION_LABELS,
  CLAIM_REVIEW_DECISION_OPTIONS,
  CLAIM_SUBJECT_TYPE_FILTER_OPTIONS,
  CLAIM_SUBJECT_TYPE_LABELS,
  CLAIM_SUBJECT_TYPE_OPTIONS,
  buildClaimHistoryHref,
  buildClaimsHref,
  describeClaimIssue,
  describeClaimReviewError,
  formatClaimConfidenceFilter,
  formatClaimIssueLine,
  formatClaimSubjectTypeFilter,
  formatClaimValue,
} from "../../lib/claims/format.ts";

describe("claims UI format helpers (T-203 unit)", () => {
  it("covers every confidence with a label, badge tone and criteria text", () => {
    expect(CLAIM_CONFIDENCE_OPTIONS).toEqual([
      "verified_official",
      "verified_multi",
      "community",
      "unconfirmed",
      "disputed",
      "outdated",
    ]);
    for (const confidence of CLAIM_CONFIDENCE_OPTIONS) {
      expect(CLAIM_CONFIDENCE_LABELS[confidence].length, confidence).toBeGreaterThan(0);
      expect(CLAIM_CONFIDENCE_TONES[confidence], confidence).toMatch(/^badge-/);
      expect(CLAIM_CONFIDENCE_CRITERIA[confidence].length, confidence).toBeGreaterThan(20);
    }
    expect(CLAIM_CONFIDENCE_FILTER_OPTIONS[0]).toBe("all");
    expect(CLAIM_CONFIDENCE_FILTER_OPTIONS).toHaveLength(CLAIM_CONFIDENCE_OPTIONS.length + 1);
    expect(formatClaimConfidenceFilter("all")).toBe("Все статусы");
    expect(formatClaimConfidenceFilter("verified_official")).toBe(
      CLAIM_CONFIDENCE_LABELS.verified_official,
    );
  });

  it("covers every subject type with a label and filter option", () => {
    expect(CLAIM_SUBJECT_TYPE_OPTIONS).toHaveLength(12);
    for (const subjectType of CLAIM_SUBJECT_TYPE_OPTIONS) {
      expect(CLAIM_SUBJECT_TYPE_LABELS[subjectType].length, subjectType).toBeGreaterThan(0);
    }
    expect(CLAIM_SUBJECT_TYPE_FILTER_OPTIONS[0]).toBe("all");
    expect(formatClaimSubjectTypeFilter("all")).toBe("Все типы субъектов");
    expect(formatClaimSubjectTypeFilter("item_revision_id")).toBe(
      CLAIM_SUBJECT_TYPE_LABELS.item_revision_id,
    );
  });

  it("maps review decisions only to the confidences accepted by core policy", () => {
    expect(CLAIM_REVIEW_DECISION_OPTIONS.map((option) => option.value)).toEqual([
      "confirm",
      "reject",
      "dispute",
      "mark_outdated",
    ]);
    expect(CLAIM_REVIEW_DECISION_CONFIDENCES).toEqual({
      confirm: ["verified_official", "verified_multi", "community"],
      reject: ["unconfirmed"],
      dispute: ["disputed"],
      mark_outdated: ["outdated"],
    });
    for (const option of CLAIM_REVIEW_DECISION_OPTIONS) {
      expect(CLAIM_REVIEW_DECISION_LABELS[option.value].length, option.value).toBeGreaterThan(0);
      expect(option.label.length, option.value).toBeGreaterThan(0);
      expect(CLAIM_REVIEW_DECISION_CONFIDENCES[option.value].length).toBeGreaterThan(0);
    }
    expect(CLAIM_PAGE_SIZE_OPTIONS).toEqual([10, 20, 50, 100]);
  });

  it("builds claims list hrefs preserving filters and default values", () => {
    const base = { confidence: "all", subjectType: "all", page: 1, pageSize: 20 } as const;
    expect(buildClaimsHref(base)).toBe("/claims");
    expect(
      buildClaimsHref({ ...base, confidence: "disputed", subjectType: "item_revision_id" }),
    ).toBe("/claims?confidence=disputed&subjectType=item_revision_id");
    expect(buildClaimsHref({ ...base, page: 3, pageSize: 50 })).toBe("/claims?page=3&pageSize=50");
    expect(buildClaimsHref({ ...base, confidence: "outdated", page: 2 }, { page: 1 })).toBe(
      "/claims?confidence=outdated",
    );
    expect(buildClaimsHref({ ...base, page: 1 }, { page: 4 })).toBe("/claims?page=4");
  });

  it("builds claim history hrefs anchored to #history", () => {
    expect(buildClaimHistoryHref("claim-id", { page: 1, pageSize: 20 })).toBe(
      "/claims/claim-id#history",
    );
    expect(buildClaimHistoryHref("claim-id", { page: 2, pageSize: 50 })).toBe(
      "/claims/claim-id?page=2&pageSize=50#history",
    );
    expect(buildClaimHistoryHref("claim-id", { page: 2, pageSize: 20 }, { page: 1 })).toBe(
      "/claims/claim-id#history",
    );
    expect(buildClaimHistoryHref("a/b", { page: 1, pageSize: 20 })).toBe("/claims/a%2Fb#history");
  });

  it("describes review errors and validation issues with stable fallbacks", () => {
    expect(describeClaimReviewError("confidence_policy_failed")).toContain("SOURCES.md");
    expect(describeClaimReviewError("manual_only_confidence")).toContain("community");
    expect(describeClaimReviewError("confidence_requires_evidence")).toContain("claim_sources");
    expect(describeClaimReviewError("evidence_not_found")).toContain("не принадлежит");
    expect(describeClaimReviewError("csrf")).toContain("CSRF");
    expect(describeClaimReviewError("not_found")).toContain("не найдено");
    expect(describeClaimReviewError("unknown_code")).toContain("Не удалось сохранить");
    expect(describeClaimReviewError(null)).toContain("Не удалось сохранить");

    expect(describeClaimIssue({ code: "review_reason_required", message: "raw" })).toContain(
      "причину",
    );
    expect(describeClaimIssue({ code: "decision_confidence_mismatch", message: "raw" })).toContain(
      "решение",
    );
    expect(describeClaimIssue({ code: "other", message: "fallback message" })).toBe(
      "fallback message",
    );
    expect(
      formatClaimIssueLine({
        path: "reason",
        code: "review_reason_required",
        message: "raw",
      }),
    ).toMatch(/^reason: /);
    expect(formatClaimIssueLine({ path: "", code: "invalid_body", message: "raw" })).not.toContain(
      ":",
    );
  });

  it("formats claim values as pretty JSON without throwing", () => {
    expect(formatClaimValue({ a: 1 })).toBe('{\n  "a": 1\n}');
    expect(formatClaimValue("text")).toBe('"text"');
    expect(formatClaimValue(null)).toBe("null");
    expect(formatClaimValue(undefined)).toBe("null");
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => formatClaimValue(cyclic)).not.toThrow();
  });
});
