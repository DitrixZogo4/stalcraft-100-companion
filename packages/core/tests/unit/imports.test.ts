import { describe, expect, it } from "vitest";
import {
  CLAIM_CONFIDENCES,
  CLAIM_EVIDENCE_MAX_PER_REQUEST,
  CLAIM_KEY_MAX_LENGTH,
  CLAIM_NOTES_MAX_LENGTH,
  CLAIM_SUBJECT_TYPES,
  CLAIM_VALUE_MAX_JSON_CHARS,
  CLAIM_IMPORT_KIND,
  CLAIM_IMPORT_MAX_FILE_BYTES,
  CLAIM_IMPORT_MAX_RECORDS,
  CLAIM_IMPORT_MAX_YAML_ALIASES,
  CLAIM_IMPORT_SCHEMA_VERSION,
  MANUAL_OWNER_OBSERVATION_URL,
  claimImportRequestDigest,
  isClaimImportIdempotencyKey,
  isJsonSafeImportValue,
  normalizeImportIssuePath,
  parseClaimImportApplyRequestInput,
  parseClaimImportRequestInput,
  parseClaimImportSource,
  validateClaimImportDocument,
  validateClaimImportRecord,
  validateClaimImportRecords,
  type ClaimImportDocumentResult,
  type ClaimImportFormat,
  type ClaimImportIssue,
  type ClaimImportParseResult,
  type ClaimImportRowValidation,
} from "../../src/index.ts";

const SUBJECT_REVISION_ID = "0199f0a0-0000-7000-8000-000000006001";
const SOURCE_ID = "0199f0a0-0000-7000-8000-000000006101";
const SNAPSHOT_ID = "0199f0a0-0000-7000-8000-000000006201";
const SECRET_MARKER = "fixture-secret-value-must-not-leak";

function validRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    claimKey: "quest.example.reward",
    subject: { type: "quest_revision_id", revisionId: SUBJECT_REVISION_ID },
    value: { description: "Example claim" },
    notes: "Imported as an unconfirmed claim",
    evidence: [
      {
        sourceId: SOURCE_ID,
        snapshotId: null,
        url: "https://example.invalid/reference",
        quote: "Example supporting text",
        locator: null,
        seenAt: null,
      },
    ],
    ...overrides,
  };
}

function validDocument(records: unknown[] = [validRecord()]): Record<string, unknown> {
  return { schemaVersion: CLAIM_IMPORT_SCHEMA_VERSION, kind: CLAIM_IMPORT_KIND, records };
}

function validEvidence(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sourceId: SOURCE_ID,
    snapshotId: null,
    url: "https://example.invalid/reference",
    quote: "Example supporting text",
    locator: null,
    seenAt: null,
    ...overrides,
  };
}

function parseOk(content: string, format: ClaimImportFormat): unknown {
  const result = parseClaimImportSource(content, format);
  expect(result.ok, JSON.stringify(result)).toBe(true);
  if (!result.ok) {
    throw new Error("Expected the import source to parse.");
  }
  return result.value;
}

function parseIssues(result: ClaimImportParseResult): readonly ClaimImportIssue[] {
  expect(result.ok).toBe(false);
  return result.ok ? [] : result.issues;
}

function documentIssues(value: unknown): readonly ClaimImportIssue[] {
  const result: ClaimImportDocumentResult = validateClaimImportDocument(value);
  expect(result.ok).toBe(false);
  return result.ok ? [] : result.issues;
}

function recordOf(raw: unknown, rowNumber = 1): ClaimImportRowValidation {
  return validateClaimImportRecord(raw, rowNumber);
}

function codesOf(issues: readonly ClaimImportIssue[]): string[] {
  return issues.map((issue) => issue.code);
}

function expectIssue(
  issues: readonly ClaimImportIssue[],
  path: string,
  code: string,
): ClaimImportIssue {
  const found = issues.find((issue) => issue.path === path && issue.code === code);
  expect(found, `Expected issue ${path} / ${code}, got ${JSON.stringify(issues)}`).toBeDefined();
  return found as ClaimImportIssue;
}

describe("claims import source parsing (T-204)", () => {
  it("parses a valid JSON document and the equivalent YAML document to the same value", () => {
    const json = JSON.stringify(validDocument());
    const yaml = [
      "schemaVersion: 1",
      "kind: claims",
      "records:",
      "  - claimKey: quest.example.reward",
      "    subject:",
      "      type: quest_revision_id",
      `      revisionId: ${SUBJECT_REVISION_ID}`,
      "    value:",
      "      description: Example claim",
      "    notes: Imported as an unconfirmed claim",
      "    evidence:",
      `      - sourceId: ${SOURCE_ID}`,
      "        snapshotId: null",
      "        url: https://example.invalid/reference",
      "        quote: Example supporting text",
      "        locator: null",
      "        seenAt: null",
      "",
    ].join("\n");

    const fromJson = parseOk(json, "json");
    const fromYaml = parseOk(yaml, "yaml");
    expect(fromYaml).toEqual(fromJson);
    expect(fromYaml).toEqual(validDocument());
  });

  it("rejects empty files and whitespace/comment-only YAML as empty_file", () => {
    for (const [content, format] of [
      ["", "json"],
      ["   \n\t  ", "json"],
      ["", "yaml"],
      ["   \n\n", "yaml"],
      ["# comment only\n", "yaml"],
    ] as const) {
      const issues = parseIssues(parseClaimImportSource(content, format));
      expectIssue(issues, "", "empty_file");
    }
  });

  it("rejects invalid JSON syntax without echoing file content", () => {
    const issues = parseIssues(
      parseClaimImportSource(`{"schemaVersion": 1, "secret": "${SECRET_MARKER}"`, "json"),
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ path: "", code: "invalid_file" });
    expect(JSON.stringify(issues)).not.toContain(SECRET_MARKER);
    // JSON.parse is strict: comments and trailing commas are rejected.
    expectIssue(
      parseIssues(parseClaimImportSource('{"schemaVersion": 1, // comment\n}', "json")),
      "",
      "invalid_file",
    );
    expectIssue(
      parseIssues(parseClaimImportSource('{"schemaVersion": 1,}', "json")),
      "",
      "invalid_file",
    );
  });

  it("rejects invalid YAML syntax with a safe message", () => {
    const issues = parseIssues(parseClaimImportSource("a: [1, 2\n", "yaml"));
    expect(issues[0]).toMatchObject({ path: "", code: "invalid_file" });
    expect(issues[0]?.message).toContain("not valid YAML");
    expect(issues[0]?.message).not.toContain("a: [1, 2");
  });

  it("rejects duplicate YAML mapping keys", () => {
    const issues = parseIssues(
      parseClaimImportSource("schemaVersion: 1\nschemaVersion: 2\nkind: claims\n", "yaml"),
    );
    expectIssue(issues, "", "duplicate_key");
  });

  it("rejects multiple YAML documents in one file", () => {
    const issues = parseIssues(
      parseClaimImportSource("schemaVersion: 1\n---\nkind: claims\n", "yaml"),
    );
    expectIssue(issues, "", "multiple_documents");
    const withEndMarker = parseIssues(
      parseClaimImportSource("schemaVersion: 1\n...\n---\nkind: claims\n", "yaml"),
    );
    expectIssue(withEndMarker, "", "multiple_documents");
  });

  it("rejects custom and YAML 1.1 tags (no custom tags allowed)", () => {
    expectIssue(
      parseIssues(parseClaimImportSource("a: !secret foo\n", "yaml")),
      "",
      "unsupported_yaml_tag",
    );
    expectIssue(
      parseIssues(parseClaimImportSource("a: !!timestamp 2026-01-01\n", "yaml")),
      "",
      "unsupported_yaml_tag",
    );
    expectIssue(
      parseIssues(parseClaimImportSource("a: !!binary aGVsbG8=\n", "yaml")),
      "",
      "unsupported_yaml_tag",
    );
  });

  it("limits YAML alias expansion and deeply nested structures", () => {
    const aliases = [
      "a: &x [1, 2, 3]",
      `b: [${Array.from({ length: CLAIM_IMPORT_MAX_YAML_ALIASES + 10 }, () => "*x").join(", ")}]`,
      "",
    ].join("\n");
    const aliasIssues = parseIssues(parseClaimImportSource(aliases, "yaml"));
    expectIssue(aliasIssues, "", "file_too_complex");

    const nested = "[".repeat(40_000) + "]".repeat(40_000);
    const nestedIssues = parseIssues(parseClaimImportSource(nested, "yaml"));
    expect(codesOf(nestedIssues)).toContain("file_too_complex");
  });

  it("keeps YAML core schema scalars JSON-compatible (timestamps stay strings, yes is a string)", () => {
    const value = parseOk("seenAt: 2026-01-01T00:00:00Z\nflag: yes\ncount: 3\n", "yaml") as Record<
      string,
      unknown
    >;
    expect(value).toEqual({ seenAt: "2026-01-01T00:00:00Z", flag: "yes", count: 3 });
  });

  it("rejects files larger than the 256 KiB limit with file_too_large", () => {
    const oversized = `{"schemaVersion":1,"kind":"claims","records":[]}${" ".repeat(
      CLAIM_IMPORT_MAX_FILE_BYTES,
    )}`;
    const result = parseClaimImportSource(oversized, "json");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("file_too_large");
      expectIssue(result.issues, "", "file_too_large");
    }
  });
});

describe("claims import document validation (T-204)", () => {
  it("rejects non-object roots", () => {
    for (const root of [[], "claims", null, 42, true]) {
      const issues = documentIssues(root);
      expectIssue(issues, "", "invalid_file");
    }
  });

  it("requires schemaVersion 1 and gives a clear unsupported_schema_version error", () => {
    for (const schemaVersion of [undefined, 2, 0, "1", null]) {
      const doc: Record<string, unknown> = validDocument();
      if (schemaVersion === undefined) {
        delete doc.schemaVersion;
      } else {
        doc.schemaVersion = schemaVersion;
      }
      const issues = documentIssues(doc);
      expectIssue(issues, "schemaVersion", "unsupported_schema_version");
    }
  });

  it("requires kind to be claims", () => {
    for (const kind of [undefined, "sources", "Claims", 1]) {
      const doc: Record<string, unknown> = validDocument();
      if (kind === undefined) {
        delete doc.kind;
      } else {
        doc.kind = kind;
      }
      expectIssue(documentIssues(doc), "kind", "invalid_kind");
    }
  });

  it("requires records to be an array and limits the number of records", () => {
    for (const records of [undefined, {}, "records", null]) {
      const doc: Record<string, unknown> = validDocument();
      if (records === undefined) {
        delete doc.records;
      } else {
        doc.records = records;
      }
      expectIssue(documentIssues(doc), "records", "invalid_file");
    }
    const tooMany = validDocument(
      Array.from({ length: CLAIM_IMPORT_MAX_RECORDS + 1 }, () => validRecord()),
    );
    expectIssue(documentIssues(tooMany), "records", "too_many_records");

    const max = validDocument(
      Array.from({ length: CLAIM_IMPORT_MAX_RECORDS }, () => validRecord()),
    );
    expect(validateClaimImportDocument(max).ok).toBe(true);
    expect(validateClaimImportDocument(validDocument([])).ok).toBe(true);
  });

  it("rejects unknown and server-managed root fields", () => {
    expectIssue(documentIssues({ ...validDocument(), extra: true }), "extra", "unknown_field");
    for (const key of [
      "verifiedBy",
      "verifiedAt",
      "needsReview",
      "changedBy",
      "requestId",
      "auditLog",
      "id",
    ]) {
      expectIssue(documentIssues({ ...validDocument(), [key]: "x" }), key, "immutable_field");
    }
  });

  it("classifies a valid document and keeps records untouched", () => {
    const doc = validDocument();
    const result = validateClaimImportDocument(doc);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.document.schemaVersion).toBe(1);
      expect(result.document.kind).toBe("claims");
      expect(result.document.records).toHaveLength(1);
    }
  });
});

describe("claims import record validation (T-204)", () => {
  it("validates a correct record and defaults confidence to unconfirmed", () => {
    const result = recordOf(validRecord());
    expect(result.rowNumber).toBe(1);
    expect(result.claimKey).toBe("quest.example.reward");
    expect(result.issues).toEqual([]);
    expect(result.claim).not.toBeNull();
    expect(result.claim?.confidence).toBe("unconfirmed");
    expect(result.claim?.notes).toBe("Imported as an unconfirmed claim");
    expect(result.claim?.subject).toEqual({
      type: "quest_revision_id",
      revisionId: SUBJECT_REVISION_ID,
    });
    expect(result.claim?.evidence).toEqual([
      {
        sourceId: SOURCE_ID,
        snapshotId: null,
        url: "https://example.invalid/reference",
        quote: "Example supporting text",
        locator: null,
        seenAt: null,
      },
    ]);
    const withSnapshot = recordOf(
      validRecord({ evidence: [validEvidence({ snapshotId: SNAPSHOT_ID })] }),
    );
    expect(withSnapshot.issues).toEqual([]);
    expect(withSnapshot.claim?.evidence[0]?.snapshotId).toBe(SNAPSHOT_ID);
  });

  it("accepts explicit confidence unconfirmed and rejects every other confidence", () => {
    const explicit = recordOf(validRecord({ confidence: "unconfirmed" }));
    expect(explicit.issues).toEqual([]);
    expect(explicit.claim?.confidence).toBe("unconfirmed");

    for (const confidence of CLAIM_CONFIDENCES.filter((item) => item !== "unconfirmed")) {
      const result = recordOf(validRecord({ confidence }));
      expect(result.claim, confidence).toBeNull();
      expectIssue(result.issues, "confidence", "confidence_review_required");
    }
    expectIssue(
      recordOf(validRecord({ confidence: "trusted" })).issues,
      "confidence",
      "invalid_confidence",
    );
  });

  it("supports all 12 typed subject types", () => {
    for (const type of CLAIM_SUBJECT_TYPES) {
      const result = recordOf(
        validRecord({
          subject: { type, revisionId: SUBJECT_REVISION_ID },
          claimKey: `fixture.subject.${type}`,
        }),
      );
      expect(result.issues, type).toEqual([]);
      expect(result.claim?.subject.type, type).toBe(type);
    }
  });

  it("rejects an invalid subject type, invalid UUIDs and extra subject fields", () => {
    expectIssue(
      recordOf(validRecord({ subject: { type: "quest_id", revisionId: SUBJECT_REVISION_ID } }))
        .issues,
      "subject.type",
      "invalid_subject_type",
    );
    expectIssue(
      recordOf(validRecord({ subject: { type: "item_revision_id", revisionId: "not-a-uuid" } }))
        .issues,
      "subject.revisionId",
      "invalid_subject_revision_id",
    );
    expectIssue(
      recordOf(
        validRecord({
          subject: { type: "item_revision_id", revisionId: SUBJECT_REVISION_ID, id: "x" },
        }),
      ).issues,
      "subject.id",
      "immutable_field",
    );
    expectIssue(
      recordOf(
        validRecord({
          subject: {
            type: "item_revision_id",
            revisionId: SUBJECT_REVISION_ID,
            extra: "x",
          },
        }),
      ).issues,
      "subject.extra",
      "unknown_field",
    );
  });

  it("requires at least one evidence item and rejects more than 20", () => {
    const missing = validRecord();
    delete missing.evidence;
    expectIssue(recordOf(missing).issues, "evidence", "evidence_required");
    expectIssue(recordOf(validRecord({ evidence: [] })).issues, "evidence", "evidence_required");

    const tooMany = recordOf(
      validRecord({
        evidence: Array.from({ length: CLAIM_EVIDENCE_MAX_PER_REQUEST + 1 }, () => validEvidence()),
      }),
    );
    expect(tooMany.claim).toBeNull();
    expectIssue(tooMany.issues, "evidence", "evidence_limit_exceeded");
    expect(tooMany.issues.some((issue) => issue.code === "invalid_evidence")).toBe(false);

    const max = recordOf(
      validRecord({
        evidence: Array.from({ length: CLAIM_EVIDENCE_MAX_PER_REQUEST }, () => validEvidence()),
      }),
    );
    expect(max.issues).toEqual([]);
    expect(max.claim?.evidence).toHaveLength(CLAIM_EVIDENCE_MAX_PER_REQUEST);
  });

  it("rejects unknown and server-managed record fields instead of ignoring them", () => {
    expectIssue(recordOf(validRecord({ foo: "bar" })).issues, "foo", "unknown_field");
    for (const key of [
      "id",
      "claimId",
      "verifiedAt",
      "verifiedBy",
      "needsReview",
      "changedBy",
      "requestId",
      "auditLog",
      "changeEventId",
      "reviewerId",
    ]) {
      const result = recordOf(validRecord({ [key]: "server-value" }));
      expect(result.claim, key).toBeNull();
      expectIssue(result.issues, key, "immutable_field");
    }
    // Legacy polymorphic subject columns are rejected as well.
    expectIssue(
      recordOf(validRecord({ item_revision_id: SUBJECT_REVISION_ID })).issues,
      "item_revision_id",
      "subject_field_not_allowed",
    );
  });

  it("reports evidence field errors with indexed field paths", () => {
    const badSource = recordOf(
      validRecord({ evidence: [validEvidence({ sourceId: "not-a-uuid" })] }),
    );
    expectIssue(badSource.issues, "evidence[0].sourceId", "invalid_source_id");

    const badSnapshot = recordOf(
      validRecord({
        evidence: [validEvidence(), validEvidence({ snapshotId: "not-a-uuid" })],
      }),
    );
    expectIssue(badSnapshot.issues, "evidence[1].snapshotId", "invalid_snapshot_id");

    const badUrl = recordOf(
      validRecord({ evidence: [validEvidence({ url: "ftp://example.invalid/file" })] }),
    );
    expectIssue(badUrl.issues, "evidence[0].url", "invalid_evidence_url");

    const badSeenAt = recordOf(
      validRecord({ evidence: [validEvidence({ seenAt: "2026-01-01 10:00" })] }),
    );
    expectIssue(badSeenAt.issues, "evidence[0].seenAt", "invalid_seen_at");

    const unknownEvidenceField = recordOf(
      validRecord({ evidence: [validEvidence({ extra: "x" })] }),
    );
    expectIssue(unknownEvidenceField.issues, "evidence[0].extra", "unknown_field");

    const immutableEvidenceField = recordOf(
      validRecord({ evidence: [validEvidence({ id: "0199f0a0-0000-7000-8000-000000006999" })] }),
    );
    expectIssue(immutableEvidenceField.issues, "evidence[0].id", "immutable_field");
  });

  it("validates manual_owner_observation evidence rules at the schema level", () => {
    const manualWithoutDescription = recordOf(
      validRecord({
        evidence: [
          validEvidence({
            url: MANUAL_OWNER_OBSERVATION_URL,
            quote: null,
            locator: null,
          }),
        ],
      }),
    );
    expectIssue(
      manualWithoutDescription.issues,
      "evidence[0]",
      "manual_observation_description_required",
    );

    const badManualPrefix = recordOf(
      validRecord({
        evidence: [validEvidence({ url: "manual://something-else", quote: "fixture" })],
      }),
    );
    expectIssue(badManualPrefix.issues, "evidence[0].url", "invalid_manual_url");

    const validManual = recordOf(
      validRecord({
        evidence: [
          validEvidence({
            url: MANUAL_OWNER_OBSERVATION_URL,
            quote: null,
            locator: "fixture locator",
          }),
        ],
      }),
    );
    expect(validManual.issues).toEqual([]);
    expect(validManual.claim?.confidence).toBe("unconfirmed");
  });

  it("validates claimKey, value, notes and text length limits", () => {
    expectIssue(
      recordOf(validRecord({ claimKey: "Bad Key!" })).issues,
      "claimKey",
      "invalid_claim_key",
    );
    expectIssue(
      recordOf(validRecord({ claimKey: "a".repeat(CLAIM_KEY_MAX_LENGTH + 1) })).issues,
      "claimKey",
      "invalid_claim_key",
    );
    expectIssue(recordOf(validRecord({ value: null })).issues, "value", "invalid_value");
    const noValue = validRecord();
    delete noValue.value;
    expectIssue(recordOf(noValue).issues, "value", "invalid_value");
    expectIssue(
      recordOf(validRecord({ value: { pad: "x".repeat(CLAIM_VALUE_MAX_JSON_CHARS) } })).issues,
      "value",
      "value_too_large",
    );
    expectIssue(
      recordOf(validRecord({ notes: "n".repeat(CLAIM_NOTES_MAX_LENGTH + 1) })).issues,
      "notes",
      "invalid_notes",
    );
    expectIssue(
      recordOf(validRecord({ evidence: [validEvidence({ quote: "q".repeat(4_001) })] })).issues,
      "evidence[0].quote",
      "invalid_quote",
    );
    expectIssue(
      recordOf(validRecord({ evidence: [validEvidence({ locator: "l".repeat(1_001) })] })).issues,
      "evidence[0].locator",
      "invalid_locator",
    );
    expectIssue(
      recordOf(
        validRecord({
          evidence: [validEvidence({ url: `https://example.invalid/${"a".repeat(2_100)}` })],
        }),
      ).issues,
      "evidence[0].url",
      "invalid_evidence_url",
    );
  });

  it("rejects non-JSON-safe YAML values such as .inf and .nan", () => {
    expect(isJsonSafeImportValue({ a: 1, b: [true, null, "x"] })).toBe(true);
    expect(isJsonSafeImportValue({ a: Number.POSITIVE_INFINITY })).toBe(false);
    expect(isJsonSafeImportValue({ a: Number.NaN })).toBe(false);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(isJsonSafeImportValue(cyclic)).toBe(false);

    const yaml = [
      "schemaVersion: 1",
      "kind: claims",
      "records:",
      "  - claimKey: fixture.yaml.inf",
      "    subject:",
      "      type: item_revision_id",
      `      revisionId: ${SUBJECT_REVISION_ID}`,
      "    value:",
      "      weight: .inf",
      "    evidence:",
      `      - sourceId: ${SOURCE_ID}`,
      "        url: https://example.invalid/reference",
      "        quote: Fixture quote",
      "",
    ].join("\n");
    const value = parseOk(yaml, "yaml");
    const doc = validateClaimImportDocument(value);
    expect(doc.ok).toBe(true);
    if (!doc.ok) {
      return;
    }
    const rows = validateClaimImportRecords(doc.document.records);
    expect(rows[0]?.claim).toBeNull();
    expectIssue(rows[0]?.issues ?? [], "value", "invalid_value");
  });

  it("rejects a non-object record as a row-level invalid_record issue", () => {
    const result = recordOf("not-an-object", 7);
    expect(result.rowNumber).toBe(7);
    expect(result.claim).toBeNull();
    expect(result.issues).toEqual([
      { path: "", code: "invalid_record", message: "Import record must be an object." },
    ]);
  });

  it("validates records independently and keeps correct row numbers and field paths", () => {
    const rows = validateClaimImportRecords([
      validRecord(),
      validRecord({
        evidence: [validEvidence({ sourceId: "not-a-uuid" })],
      }),
      validRecord({ claimKey: "fixture.valid.second" }),
      validRecord({ subject: { type: "quest_id", revisionId: SUBJECT_REVISION_ID } }),
      validRecord({ confidence: "verified_official" }),
    ]);
    expect(rows.map((row) => row.rowNumber)).toEqual([1, 2, 3, 4, 5]);
    expect(rows.map((row) => row.claim !== null)).toEqual([true, false, true, false, false]);
    expect(rows.map((row) => row.claimKey)).toEqual([
      "quest.example.reward",
      "quest.example.reward",
      "fixture.valid.second",
      "quest.example.reward",
      "quest.example.reward",
    ]);
    expectIssue(rows[1]?.issues ?? [], "evidence[0].sourceId", "invalid_source_id");
    expectIssue(rows[3]?.issues ?? [], "subject.type", "invalid_subject_type");
    expectIssue(rows[4]?.issues ?? [], "confidence", "confidence_review_required");
    expect(rows[0]?.issues).toEqual([]);
    expect(rows[2]?.issues).toEqual([]);
  });

  it("never echoes raw file content or secrets in validation messages", () => {
    const result = recordOf(
      validRecord({
        unexpectedField: SECRET_MARKER,
        value: { secret: SECRET_MARKER },
        notes: SECRET_MARKER,
        evidence: [validEvidence({ url: `https://example.invalid/${SECRET_MARKER}` })],
      }),
    );
    expect(result.claim).toBeNull();
    expect(result.issues.length).toBeGreaterThan(0);
    expect(JSON.stringify(result.issues)).not.toContain(SECRET_MARKER);
    // Claim keys are bounded and control characters are stripped.
    const longKey = recordOf(validRecord({ claimKey: `${SECRET_MARKER}\u0000${"k".repeat(300)}` }));
    expect((longKey.claimKey ?? "").length).toBeLessThanOrEqual(CLAIM_KEY_MAX_LENGTH);
    expect(longKey.claimKey ?? "").not.toContain("\u0000");
  });
});

describe("claims import helpers and request wrapper (T-204)", () => {
  it("normalizes dotted issue paths into indexed field paths", () => {
    expect(normalizeImportIssuePath("evidence.0.sourceId")).toBe("evidence[0].sourceId");
    expect(normalizeImportIssuePath("evidence.12")).toBe("evidence[12]");
    expect(normalizeImportIssuePath("subject.revisionId")).toBe("subject.revisionId");
    expect(normalizeImportIssuePath("value")).toBe("value");
  });

  it("validates the preview/apply request wrapper", () => {
    const ok = parseClaimImportRequestInput({ format: "yaml", content: "schemaVersion: 1\n" });
    expect(ok).toEqual({ success: true, data: { format: "yaml", content: "schemaVersion: 1\n" } });

    const badFormat = parseClaimImportRequestInput({ format: "xml", content: "x" });
    expect(badFormat.success).toBe(false);
    if (!badFormat.success) {
      expectIssue(badFormat.issues, "format", "invalid_format");
    }

    const badContent = parseClaimImportRequestInput({ format: "json", content: 42 });
    expect(badContent.success).toBe(false);
    if (!badContent.success) {
      expectIssue(badContent.issues, "content", "invalid_content");
    }

    const unknownField = parseClaimImportRequestInput({
      format: "json",
      content: "{}",
      verifiedBy: "someone",
    });
    expect(unknownField.success).toBe(false);
    if (!unknownField.success) {
      expectIssue(unknownField.issues, "verifiedBy", "unknown_field");
    }

    const notObject = parseClaimImportRequestInput([]);
    expect(notObject.success).toBe(false);
    if (!notObject.success) {
      expectIssue(notObject.issues, "", "invalid_body");
    }
  });

  it("validates the apply request wrapper with an idempotency key", () => {
    const key = "0199F0A0-0000-7000-8000-0000000000AA";
    const ok = parseClaimImportApplyRequestInput({
      format: "json",
      content: "{}",
      idempotencyKey: key,
    });
    expect(ok).toEqual({
      success: true,
      data: { format: "json", content: "{}", idempotencyKey: key.toLowerCase() },
    });

    for (const bad of [
      undefined,
      null,
      42,
      "",
      "not-a-uuid",
      "0199f0a0-0000-7000-8000-0000000000a",
      "0199f0a0-0000-7000-8000-0000000000aaz",
    ]) {
      expect(isClaimImportIdempotencyKey(bad), String(bad)).toBe(false);
      const result = parseClaimImportApplyRequestInput({
        format: "json",
        content: "{}",
        idempotencyKey: bad,
      });
      expect(result.success, String(bad)).toBe(false);
      if (!result.success) {
        expectIssue(result.issues, "idempotencyKey", "invalid_idempotency_key");
      }
    }
    expect(isClaimImportIdempotencyKey(key)).toBe(true);

    const unknownField = parseClaimImportApplyRequestInput({
      format: "json",
      content: "{}",
      idempotencyKey: key,
      accountId: "someone",
    });
    expect(unknownField.success).toBe(false);
    if (!unknownField.success) {
      expectIssue(unknownField.issues, "accountId", "unknown_field");
    }

    const previewRejectsKey = parseClaimImportRequestInput({
      format: "json",
      content: "{}",
      idempotencyKey: key,
    });
    expect(previewRejectsKey.success).toBe(false);
    if (!previewRejectsKey.success) {
      expectIssue(previewRejectsKey.issues, "idempotencyKey", "unknown_field");
    }
  });

  it("derives a stable SHA-256 digest from the format and file text", () => {
    const jsonDigest = claimImportRequestDigest("json", "{}");
    expect(jsonDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(claimImportRequestDigest("json", "{}")).toBe(jsonDigest);
    expect(claimImportRequestDigest("yaml", "{}")).not.toBe(jsonDigest);
    expect(claimImportRequestDigest("json", "{ } ")).not.toBe(jsonDigest);
    // The format is part of the hashed input, not only the file text.
    expect(claimImportRequestDigest("yaml", "x")).not.toBe(claimImportRequestDigest("json", "x"));
  });
});
