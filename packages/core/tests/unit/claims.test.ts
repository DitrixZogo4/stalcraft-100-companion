import { describe, expect, it } from "vitest";
import {
  CLAIM_CONFIDENCES,
  CLAIM_CONFIDENCE_REVIEW_REQUIRED_CODE,
  CLAIM_CREATE_ALLOWED_CONFIDENCE,
  CLAIM_EVIDENCE_LOCATOR_MAX_LENGTH,
  CLAIM_EVIDENCE_MAX_PER_REQUEST,
  CLAIM_EVIDENCE_QUOTE_MAX_LENGTH,
  CLAIM_EVIDENCE_URL_MAX_LENGTH,
  CLAIM_KEY_MAX_LENGTH,
  CLAIM_NOTES_MAX_LENGTH,
  CLAIM_SUBJECT_COLUMNS,
  CLAIM_SUBJECT_TYPES,
  CLAIM_VALUE_MAX_JSON_CHARS,
  MANUAL_OWNER_OBSERVATION_URL,
  checkClaimConfidencePolicy,
  checkClaimCreateConfidence,
  defaultClaimsListQuery,
  isClaimSubjectType,
  isValidClaimId,
  parseClaimEvidenceInput,
  parseClaimsListQuery,
  parseCreateClaimInput,
  type ClaimValidationIssue,
  type ClaimValidationResult,
} from "../../src/index.ts";

const SUBJECT_REVISION_ID = "0199f0a0-0000-7000-8000-000000006001";
const SOURCE_ID = "0199f0a0-0000-7000-8000-000000006101";
const SNAPSHOT_ID = "0199f0a0-0000-7000-8000-000000006201";

const VALID_CREATE = {
  subject: { type: "item_revision_id", revisionId: SUBJECT_REVISION_ID },
  claimKey: "item.name",
  value: { name: "Fixture item" },
} as const;

const VALID_EVIDENCE = {
  sourceId: SOURCE_ID,
  snapshotId: SNAPSHOT_ID,
  url: "https://example.invalid/evidence#1",
  quote: "Fixture quote",
  locator: "section 1",
  seenAt: "2026-03-10T08:00:00Z",
} as const;

const MANUAL_EVIDENCE = {
  sourceId: SOURCE_ID,
  url: MANUAL_OWNER_OBSERVATION_URL,
  quote: "Observed in game at the fixture location",
} as const;

function expectIssues<T>(result: ClaimValidationResult<T>): ClaimValidationIssue[] {
  expect(result.success).toBe(false);
  if (result.success) {
    return [];
  }
  return [...result.issues];
}

function hasIssue<T>(result: ClaimValidationResult<T>, path: string, code: string): boolean {
  return expectIssues(result).some((issue) => issue.path === path && issue.code === code);
}

describe("claims constants and helpers (unit)", () => {
  it("exposes exactly 12 typed subject variants and their column mapping", () => {
    expect(CLAIM_SUBJECT_TYPES).toEqual([
      "quest_revision_id",
      "quest_step_revision_id",
      "dialogue_option_revision_id",
      "choice_consequence_revision_id",
      "step_reward_revision_id",
      "quest_edge_revision_id",
      "step_condition_revision_id",
      "map_marker_revision_id",
      "collectible_revision_id",
      "item_revision_id",
      "faction_revision_id",
      "reward_campaign_revision_id",
    ]);
    expect(CLAIM_SUBJECT_TYPES).toHaveLength(12);
    const columns = CLAIM_SUBJECT_TYPES.map((type) => CLAIM_SUBJECT_COLUMNS[type]);
    expect(columns).toEqual([...CLAIM_SUBJECT_TYPES]);
    expect(new Set(columns).size).toBe(12);
    expect(CLAIM_CONFIDENCES).toEqual([
      "verified_official",
      "verified_multi",
      "community",
      "unconfirmed",
      "disputed",
      "outdated",
    ]);
  });

  it("validates claim ids and subject type guards", () => {
    expect(isValidClaimId(SUBJECT_REVISION_ID)).toBe(true);
    expect(isValidClaimId("not-a-uuid")).toBe(false);
    expect(isValidClaimId("")).toBe(false);
    expect(isValidClaimId(123)).toBe(false);
    expect(isValidClaimId(null)).toBe(false);
    for (const type of CLAIM_SUBJECT_TYPES) {
      expect(isClaimSubjectType(type)).toBe(true);
    }
    expect(isClaimSubjectType("guide_version_revision_id")).toBe(false);
    expect(isClaimSubjectType("")).toBe(false);
    expect(isClaimSubjectType(42)).toBe(false);
  });
});

describe("parseCreateClaimInput: typed subject", () => {
  it("accepts each of the 12 subject types and defaults confidence to unconfirmed", () => {
    for (const type of CLAIM_SUBJECT_TYPES) {
      const result = parseCreateClaimInput({
        ...VALID_CREATE,
        subject: { type, revisionId: SUBJECT_REVISION_ID },
      });
      expect(result.success, type).toBe(true);
      if (result.success) {
        expect(result.data.subject).toEqual({ type, revisionId: SUBJECT_REVISION_ID });
        expect(result.data.confidence).toBe("unconfirmed");
        expect(result.data.notes).toBeNull();
        expect(result.data.evidence).toEqual([]);
        expect(result.data.claimKey).toBe("item.name");
        expect(result.data.value).toEqual({ name: "Fixture item" });
      }
    }
  });

  it("rejects missing, malformed, zero and multiple subjects", () => {
    const missing = parseCreateClaimInput({ claimKey: "item.name", value: {} });
    expect(hasIssue(missing, "subject", "invalid_subject")).toBe(true);

    for (const subject of [null, "item_revision_id", [SUBJECT_REVISION_ID], 42]) {
      const result = parseCreateClaimInput({ ...VALID_CREATE, subject });
      expect(hasIssue(result, "subject", "invalid_subject"), JSON.stringify(subject)).toBe(true);
    }

    const unknownType = parseCreateClaimInput({
      ...VALID_CREATE,
      subject: { type: "guide_revision_id", revisionId: SUBJECT_REVISION_ID },
    });
    expect(hasIssue(unknownType, "subject.type", "invalid_subject_type")).toBe(true);

    const badRevision = parseCreateClaimInput({
      ...VALID_CREATE,
      subject: { type: "item_revision_id", revisionId: "not-a-uuid" },
    });
    expect(hasIssue(badRevision, "subject.revisionId", "invalid_subject_revision_id")).toBe(true);

    const missingRevision = parseCreateClaimInput({
      ...VALID_CREATE,
      subject: { type: "item_revision_id" },
    });
    expect(hasIssue(missingRevision, "subject.revisionId", "invalid_subject_revision_id")).toBe(
      true,
    );
  });

  it("rejects extra subject fields and polymorphic revision columns", () => {
    const extraSubjectField = parseCreateClaimInput({
      ...VALID_CREATE,
      subject: { type: "item_revision_id", revisionId: SUBJECT_REVISION_ID, column: "x" },
    });
    expect(hasIssue(extraSubjectField, "subject.column", "unknown_field")).toBe(true);

    const systemSubjectField = parseCreateClaimInput({
      ...VALID_CREATE,
      subject: {
        type: "item_revision_id",
        revisionId: SUBJECT_REVISION_ID,
        id: SUBJECT_REVISION_ID,
      },
    });
    expect(hasIssue(systemSubjectField, "subject.id", "immutable_field")).toBe(true);

    // Any of the 12 typed columns (snake_case or camelCase) is rejected at the
    // top level: clients must use subject.type + subject.revisionId.
    const polymorphicKeys = [
      "quest_revision_id",
      "quest_step_revision_id",
      "dialogue_option_revision_id",
      "choice_consequence_revision_id",
      "step_reward_revision_id",
      "quest_edge_revision_id",
      "step_condition_revision_id",
      "map_marker_revision_id",
      "collectible_revision_id",
      "item_revision_id",
      "faction_revision_id",
      "reward_campaign_revision_id",
      "questRevisionId",
      "itemRevisionId",
      "factionRevisionId",
      "rewardCampaignRevisionId",
    ];
    for (const key of polymorphicKeys) {
      const result = parseCreateClaimInput({
        ...VALID_CREATE,
        [key]: SUBJECT_REVISION_ID,
      });
      expect(hasIssue(result, key, "subject_field_not_allowed"), key).toBe(true);
    }

    // Two typed references at once are never accepted.
    const twoSubjects = parseCreateClaimInput({
      ...VALID_CREATE,
      item_revision_id: SUBJECT_REVISION_ID,
      faction_revision_id: SUBJECT_REVISION_ID,
    });
    expect(hasIssue(twoSubjects, "item_revision_id", "subject_field_not_allowed")).toBe(true);
    expect(hasIssue(twoSubjects, "faction_revision_id", "subject_field_not_allowed")).toBe(true);
  });
});

describe("parseCreateClaimInput: claim fields and system field rejection", () => {
  it("rejects unknown and server-managed fields", () => {
    const unknown = parseCreateClaimInput({ ...VALID_CREATE, unknownField: "value" });
    expect(hasIssue(unknown, "unknownField", "unknown_field")).toBe(true);

    const systemFields = [
      "id",
      "createdAt",
      "created_at",
      "updatedAt",
      "updated_at",
      "verifiedAt",
      "verified_at",
      "verifiedBy",
      "verified_by",
      "needsReview",
      "needs_review",
      "needsReviewReason",
      "needs_review_reason",
      "needsReviewChangeEventId",
      "needsReviewAt",
      "needs_review_at",
      "claimHistory",
      "claim_history",
      "history",
      "evidenceCount",
    ];
    for (const key of systemFields) {
      const result = parseCreateClaimInput({ ...VALID_CREATE, [key]: "x" });
      expect(hasIssue(result, key, "immutable_field"), key).toBe(true);
    }
  });

  it("validates claimKey, notes and value bounds", () => {
    for (const claimKey of [
      "Item.Name",
      "item name",
      "1item",
      "a",
      "",
      "item!name",
      "x".repeat(CLAIM_KEY_MAX_LENGTH + 1),
    ]) {
      const result = parseCreateClaimInput({ ...VALID_CREATE, claimKey });
      expect(hasIssue(result, "claimKey", "invalid_claim_key"), claimKey.slice(0, 20)).toBe(true);
    }
    for (const claimKey of ["reward.items", "faction.side", "item_name-2", "quest.edge"]) {
      const result = parseCreateClaimInput({ ...VALID_CREATE, claimKey });
      expect(result.success, claimKey).toBe(true);
    }

    const longNotes = parseCreateClaimInput({
      ...VALID_CREATE,
      notes: "n".repeat(CLAIM_NOTES_MAX_LENGTH + 1),
    });
    expect(hasIssue(longNotes, "notes", "invalid_notes")).toBe(true);
    const emptyNotes = parseCreateClaimInput({ ...VALID_CREATE, notes: "   " });
    expect(emptyNotes.success).toBe(true);
    if (emptyNotes.success) {
      expect(emptyNotes.data.notes).toBeNull();
    }
    const trimmedNotes = parseCreateClaimInput({ ...VALID_CREATE, notes: "  Fixture note  " });
    expect(trimmedNotes.success).toBe(true);
    if (trimmedNotes.success) {
      expect(trimmedNotes.data.notes).toBe("Fixture note");
    }

    const missingValue = parseCreateClaimInput({
      subject: VALID_CREATE.subject,
      claimKey: "item.name",
    });
    expect(hasIssue(missingValue, "value", "invalid_value")).toBe(true);

    const nullValue = parseCreateClaimInput({ ...VALID_CREATE, value: null });
    expect(hasIssue(nullValue, "value", "invalid_value")).toBe(true);

    const hugeValue = parseCreateClaimInput({
      ...VALID_CREATE,
      value: { text: "v".repeat(CLAIM_VALUE_MAX_JSON_CHARS) },
    });
    expect(hasIssue(hugeValue, "value", "value_too_large")).toBe(true);

    for (const value of [{ a: 1 }, [1, 2], "text", 42, true]) {
      const result = parseCreateClaimInput({ ...VALID_CREATE, value });
      expect(result.success, JSON.stringify(value)).toBe(true);
    }
  });
});

describe("parseCreateClaimInput: evidence validation", () => {
  it("accepts valid evidence and normalizes optional fields", () => {
    const result = parseCreateClaimInput({
      ...VALID_CREATE,
      evidence: [
        VALID_EVIDENCE,
        { sourceId: SOURCE_ID, url: "  https://example.invalid/trimmed  ", quote: "   " },
      ],
    });
    expect(result.success).toBe(true);
    if (!result.success) {
      return;
    }
    expect(result.data.evidence).toEqual([
      {
        sourceId: SOURCE_ID,
        snapshotId: SNAPSHOT_ID,
        url: "https://example.invalid/evidence#1",
        quote: "Fixture quote",
        locator: "section 1",
        seenAt: "2026-03-10T08:00:00.000Z",
      },
      {
        sourceId: SOURCE_ID,
        snapshotId: null,
        url: "https://example.invalid/trimmed",
        quote: null,
        locator: null,
        seenAt: null,
      },
    ]);
  });

  it("rejects malformed evidence arrays and items", () => {
    const notArray = parseCreateClaimInput({ ...VALID_CREATE, evidence: VALID_EVIDENCE });
    expect(hasIssue(notArray, "evidence", "invalid_evidence")).toBe(true);

    const tooMany = parseCreateClaimInput({
      ...VALID_CREATE,
      evidence: Array.from({ length: CLAIM_EVIDENCE_MAX_PER_REQUEST + 1 }, () => VALID_EVIDENCE),
    });
    expect(hasIssue(tooMany, "evidence", "invalid_evidence")).toBe(true);

    const notObject = parseCreateClaimInput({ ...VALID_CREATE, evidence: ["https://x.invalid"] });
    expect(hasIssue(notObject, "evidence.0", "invalid_evidence")).toBe(true);
  });

  it("validates evidence ids, URLs, text bounds and seenAt", () => {
    const cases: Array<{
      evidence: Record<string, unknown>;
      path: string;
      code: string;
    }> = [
      {
        evidence: { ...VALID_EVIDENCE, sourceId: undefined },
        path: "evidence.0.sourceId",
        code: "invalid_source_id",
      },
      {
        evidence: { ...VALID_EVIDENCE, sourceId: "not-a-uuid" },
        path: "evidence.0.sourceId",
        code: "invalid_source_id",
      },
      {
        evidence: { ...VALID_EVIDENCE, snapshotId: "not-a-uuid" },
        path: "evidence.0.snapshotId",
        code: "invalid_snapshot_id",
      },
      {
        evidence: { ...VALID_EVIDENCE, url: "ftp://example.invalid/x" },
        path: "evidence.0.url",
        code: "invalid_evidence_url",
      },
      {
        evidence: { ...VALID_EVIDENCE, url: "not a url" },
        path: "evidence.0.url",
        code: "invalid_evidence_url",
      },
      {
        evidence: { ...VALID_EVIDENCE, url: "https://user:pass@example.invalid/x" },
        path: "evidence.0.url",
        code: "invalid_evidence_url",
      },
      {
        evidence: { ...VALID_EVIDENCE, url: "https://example.invalid/a b" },
        path: "evidence.0.url",
        code: "invalid_evidence_url",
      },
      {
        evidence: {
          ...VALID_EVIDENCE,
          url: `https://example.invalid/${"u".repeat(CLAIM_EVIDENCE_URL_MAX_LENGTH)}`,
        },
        path: "evidence.0.url",
        code: "invalid_evidence_url",
      },
      {
        evidence: { ...VALID_EVIDENCE, quote: "q".repeat(CLAIM_EVIDENCE_QUOTE_MAX_LENGTH + 1) },
        path: "evidence.0.quote",
        code: "invalid_quote",
      },
      {
        evidence: { ...VALID_EVIDENCE, locator: "l".repeat(CLAIM_EVIDENCE_LOCATOR_MAX_LENGTH + 1) },
        path: "evidence.0.locator",
        code: "invalid_locator",
      },
      {
        evidence: { ...VALID_EVIDENCE, seenAt: "2026-03-10" },
        path: "evidence.0.seenAt",
        code: "invalid_seen_at",
      },
      {
        evidence: { ...VALID_EVIDENCE, seenAt: "2026-03-10T08:00:00" },
        path: "evidence.0.seenAt",
        code: "invalid_seen_at",
      },
      {
        evidence: { ...VALID_EVIDENCE, seenAt: "2026-13-45T99:99:99Z" },
        path: "evidence.0.seenAt",
        code: "invalid_seen_at",
      },
      {
        evidence: { ...VALID_EVIDENCE, seenAt: "yesterday" },
        path: "evidence.0.seenAt",
        code: "invalid_seen_at",
      },
      {
        evidence: { ...VALID_EVIDENCE, extraField: "x" },
        path: "evidence.0.extraField",
        code: "unknown_field",
      },
      {
        evidence: { ...VALID_EVIDENCE, id: SNAPSHOT_ID },
        path: "evidence.0.id",
        code: "immutable_field",
      },
      {
        evidence: { ...VALID_EVIDENCE, claimId: SNAPSHOT_ID },
        path: "evidence.0.claimId",
        code: "immutable_field",
      },
      {
        evidence: { ...VALID_EVIDENCE, claim_id: SNAPSHOT_ID },
        path: "evidence.0.claim_id",
        code: "immutable_field",
      },
      {
        evidence: { ...VALID_EVIDENCE, createdAt: "2026-03-10T08:00:00Z" },
        path: "evidence.0.createdAt",
        code: "immutable_field",
      },
    ];
    for (const testCase of cases) {
      const result = parseCreateClaimInput({ ...VALID_CREATE, evidence: [testCase.evidence] });
      expect(
        hasIssue(result, testCase.path, testCase.code),
        `${testCase.path}|${testCase.code}`,
      ).toBe(true);
    }

    // Timezone offsets are normalized to UTC ISO strings.
    const offset = parseCreateClaimInput({
      ...VALID_CREATE,
      evidence: [{ ...VALID_EVIDENCE, seenAt: "2026-03-10T11:00:00+03:00" }],
    });
    expect(offset.success).toBe(true);
    if (offset.success) {
      expect(offset.data.evidence[0]?.seenAt).toBe("2026-03-10T08:00:00.000Z");
    }
    // snapshotId: null is accepted as "no snapshot".
    const nullSnapshot = parseCreateClaimInput({
      ...VALID_CREATE,
      evidence: [{ ...VALID_EVIDENCE, snapshotId: null }],
    });
    expect(nullSnapshot.success).toBe(true);
    if (nullSnapshot.success) {
      expect(nullSnapshot.data.evidence[0]?.snapshotId).toBeNull();
    }
  });

  it("enforces manual observation URL and description rules", () => {
    for (const url of [
      "manual://other",
      "manual://owner-observation-other",
      "manual://owner-observation/path",
      "manual://",
      "MANUAL://owner-observation",
    ]) {
      const result = parseCreateClaimInput({
        ...VALID_CREATE,
        evidence: [{ sourceId: SOURCE_ID, url, quote: "observed" }],
      });
      expect(hasIssue(result, "evidence.0.url", "invalid_manual_url"), url).toBe(true);
    }

    const manualWithoutDescription = parseCreateClaimInput({
      ...VALID_CREATE,
      evidence: [{ sourceId: SOURCE_ID, url: MANUAL_OWNER_OBSERVATION_URL }],
    });
    expect(
      hasIssue(manualWithoutDescription, "evidence.0", "manual_observation_description_required"),
    ).toBe(true);

    const manualBlankDescription = parseCreateClaimInput({
      ...VALID_CREATE,
      evidence: [
        { sourceId: SOURCE_ID, url: MANUAL_OWNER_OBSERVATION_URL, quote: "   ", locator: "  " },
      ],
    });
    expect(
      hasIssue(manualBlankDescription, "evidence.0", "manual_observation_description_required"),
    ).toBe(true);

    for (const evidence of [
      { sourceId: SOURCE_ID, url: MANUAL_OWNER_OBSERVATION_URL, quote: "Observed" },
      { sourceId: SOURCE_ID, url: MANUAL_OWNER_OBSERVATION_URL, locator: "Character screen" },
    ]) {
      const result = parseCreateClaimInput({ ...VALID_CREATE, evidence: [evidence] });
      expect(result.success, JSON.stringify(evidence)).toBe(true);
    }
  });
});

describe("parseCreateClaimInput: confidence policy (fail-closed)", () => {
  const nonUnconfirmed = CLAIM_CONFIDENCES.filter((confidence) => confidence !== "unconfirmed");

  it("defaults missing confidence to unconfirmed and accepts explicit unconfirmed", () => {
    const missing = parseCreateClaimInput({ ...VALID_CREATE });
    expect(missing.success).toBe(true);
    if (missing.success) {
      expect(missing.data.confidence).toBe("unconfirmed");
    }

    const explicit = parseCreateClaimInput({ ...VALID_CREATE, confidence: "unconfirmed" });
    expect(explicit.success).toBe(true);
    if (explicit.success) {
      expect(explicit.data.confidence).toBe("unconfirmed");
    }
    expect(CLAIM_CREATE_ALLOWED_CONFIDENCE).toBe("unconfirmed");
  });

  it("rejects every non-unconfirmed confidence on creation with confidence_review_required", () => {
    expect(nonUnconfirmed).toEqual([
      "verified_official",
      "verified_multi",
      "community",
      "disputed",
      "outdated",
    ]);
    for (const confidence of nonUnconfirmed) {
      const result = parseCreateClaimInput({ ...VALID_CREATE, confidence });
      const issues = expectIssues(result);
      expect(hasIssue(result, "confidence", "confidence_review_required"), confidence).toBe(true);
      expect(
        issues.every((issue) => issue.path === "confidence"),
        confidence,
      ).toBe(true);
      const issue = issues.find((item) => item.code === "confidence_review_required");
      expect(issue?.message, confidence).toContain("unconfirmed");
      expect(issue?.message, confidence).toContain("T-203");
    }
  });

  it("does not let evidence (ordinary, manual or mixed) bypass the creation policy", () => {
    const evidenceSets = [
      [],
      [VALID_EVIDENCE],
      [MANUAL_EVIDENCE],
      [MANUAL_EVIDENCE, VALID_EVIDENCE],
      [VALID_EVIDENCE, { ...VALID_EVIDENCE, url: "https://example.invalid/evidence#2" }],
    ];
    for (const confidence of nonUnconfirmed) {
      for (const evidence of evidenceSets) {
        const result = parseCreateClaimInput({ ...VALID_CREATE, confidence, evidence });
        expect(
          hasIssue(result, "confidence", "confidence_review_required"),
          `${confidence} with ${evidence.length} evidence item(s)`,
        ).toBe(true);
      }
    }
  });

  it("rejects invalid confidence values with invalid_confidence", () => {
    const result = parseCreateClaimInput({ ...VALID_CREATE, confidence: "trusted" });
    expect(hasIssue(result, "confidence", "invalid_confidence")).toBe(true);
    expect(hasIssue(result, "confidence", "confidence_review_required")).toBe(false);
  });

  it("keeps checkClaimCreateConfidence aligned with the creation policy", () => {
    expect(CLAIM_CONFIDENCE_REVIEW_REQUIRED_CODE).toBe("confidence_review_required");
    expect(checkClaimCreateConfidence("unconfirmed")).toEqual({ ok: true });
    for (const confidence of nonUnconfirmed) {
      expect(checkClaimCreateConfidence(confidence), confidence).toEqual({
        ok: false,
        error: "confidence_review_required",
      });
    }
  });
});

describe("parseClaimEvidenceInput (single evidence)", () => {
  it("accepts a valid evidence object with defaults", () => {
    const result = parseClaimEvidenceInput({ sourceId: SOURCE_ID, url: VALID_EVIDENCE.url });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({
        sourceId: SOURCE_ID,
        snapshotId: null,
        url: VALID_EVIDENCE.url,
        quote: null,
        locator: null,
        seenAt: null,
      });
    }
  });

  it("rejects non-objects, missing fields, unknown/system fields and manual rule violations", () => {
    for (const raw of [null, [], "text", 42]) {
      const result = parseClaimEvidenceInput(raw);
      expect(hasIssue(result, "", "invalid_body")).toBe(true);
    }
    const empty = parseClaimEvidenceInput({});
    expect(hasIssue(empty, "sourceId", "invalid_source_id")).toBe(true);
    expect(hasIssue(empty, "url", "invalid_evidence_url")).toBe(true);

    const unknown = parseClaimEvidenceInput({ ...VALID_EVIDENCE, extra: true });
    expect(hasIssue(unknown, "extra", "unknown_field")).toBe(true);

    const system = parseClaimEvidenceInput({ ...VALID_EVIDENCE, id: SNAPSHOT_ID });
    expect(hasIssue(system, "id", "immutable_field")).toBe(true);

    const wrongManual = parseClaimEvidenceInput({ sourceId: SOURCE_ID, url: "manual://wrong" });
    expect(hasIssue(wrongManual, "url", "invalid_manual_url")).toBe(true);

    const noDescription = parseClaimEvidenceInput({
      sourceId: SOURCE_ID,
      url: MANUAL_OWNER_OBSERVATION_URL,
    });
    expect(hasIssue(noDescription, "", "manual_observation_description_required")).toBe(true);

    const validManual = parseClaimEvidenceInput({
      sourceId: SOURCE_ID,
      url: MANUAL_OWNER_OBSERVATION_URL,
      locator: "Observed at the fixture marker",
    });
    expect(validManual.success).toBe(true);
  });
});

describe("parseClaimsListQuery (unit)", () => {
  it("uses defaults and parses filters and pagination", () => {
    expect(defaultClaimsListQuery()).toEqual({
      confidence: "all",
      subjectType: "all",
      page: 1,
      pageSize: 20,
    });

    const parsed = parseClaimsListQuery({
      confidence: "community",
      subjectType: "item_revision_id",
      page: "2",
      pageSize: "50",
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toEqual({
        confidence: "community",
        subjectType: "item_revision_id",
        page: 2,
        pageSize: 50,
      });
    }

    const fromParams = parseClaimsListQuery(
      new URLSearchParams("confidence=unconfirmed&subjectType=faction_revision_id"),
    );
    expect(fromParams.success).toBe(true);
    if (fromParams.success) {
      expect(fromParams.data).toEqual({
        confidence: "unconfirmed",
        subjectType: "faction_revision_id",
        page: 1,
        pageSize: 20,
      });
    }
  });

  it("rejects invalid filters and pagination", () => {
    const cases: Array<{ query: Record<string, string>; path: string; code: string }> = [
      { query: { confidence: "trusted" }, path: "confidence", code: "invalid_confidence" },
      {
        query: { subjectType: "guide_revision_id" },
        path: "subjectType",
        code: "invalid_subject_type",
      },
      { query: { page: "0" }, path: "page", code: "invalid_page" },
      { query: { page: "10001" }, path: "page", code: "invalid_page" },
      { query: { page: "abc" }, path: "page", code: "invalid_page" },
      { query: { pageSize: "0" }, path: "pageSize", code: "invalid_page_size" },
      { query: { pageSize: "101" }, path: "pageSize", code: "invalid_page_size" },
    ];
    for (const testCase of cases) {
      const result = parseClaimsListQuery(testCase.query);
      expect(hasIssue(result, testCase.path, testCase.code), JSON.stringify(testCase.query)).toBe(
        true,
      );
    }
  });
});

describe("checkClaimConfidencePolicy (existing-claim evidence policy unit)", () => {
  // Used when appending evidence to an already existing claim (and by the
  // future administrative confidence process T-203); it never promotes
  // confidence and is not used to accept non-unconfirmed claim creation.
  const manual = [{ isManual: true }];
  const ordinary = [{ isManual: false }];
  const mixed = [{ isManual: true }, { isManual: false }];

  it("allows unconfirmed without evidence and rejects other confidence without evidence", () => {
    expect(checkClaimConfidencePolicy("unconfirmed", [])).toEqual({ ok: true });
    for (const confidence of CLAIM_CONFIDENCES) {
      if (confidence === "unconfirmed") {
        continue;
      }
      expect(checkClaimConfidencePolicy(confidence, [])).toEqual({
        ok: false,
        error: "confidence_requires_evidence",
      });
    }
  });

  it("restricts manual-only evidence to community or lower", () => {
    expect(checkClaimConfidencePolicy("community", manual)).toEqual({ ok: true });
    expect(checkClaimConfidencePolicy("disputed", manual)).toEqual({ ok: true });
    expect(checkClaimConfidencePolicy("outdated", manual)).toEqual({ ok: true });
    for (const confidence of ["verified_official", "verified_multi"] as const) {
      expect(checkClaimConfidencePolicy(confidence, manual)).toEqual({
        ok: false,
        error: "manual_only_confidence",
      });
      expect(checkClaimConfidencePolicy(confidence, mixed)).toEqual({ ok: true });
      expect(checkClaimConfidencePolicy(confidence, ordinary)).toEqual({ ok: true });
    }
  });
});
