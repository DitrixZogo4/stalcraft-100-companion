import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { CSRF_FIELD_NAME, CSRF_HEADER_NAME } from "@stalcraft/shared";
import type { ClaimErrorCode } from "@stalcraft/core";
import {
  CLAIMS_MAX_BODY_BYTES,
  CLAIMS_NO_STORE_HEADERS,
  claimErrorStatus,
  claimsErrorResponse,
  claimsJsonResponse,
  claimsMutationErrorResponse,
  readClaimsJsonObjectBody,
} from "../../lib/claims/api.ts";

function jsonRequest(body: string, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://127.0.0.1:3000/api/claims", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

describe("claims API helpers (unit)", () => {
  it("maps domain errors to stable HTTP statuses", () => {
    const expected: Record<ClaimErrorCode, number> = {
      not_found: 404,
      source_not_found: 409,
      snapshot_not_found: 409,
      snapshot_source_mismatch: 409,
      subject_not_found: 409,
      manual_source_url_mismatch: 409,
      manual_url_requires_manual_source: 409,
      manual_observation_description_required: 409,
      confidence_requires_evidence: 409,
      manual_only_confidence: 409,
      confidence_review_required: 409,
      evidence_limit_exceeded: 409,
      evidence_not_found: 409,
      confidence_policy_failed: 409,
      decision_confidence_mismatch: 409,
      reviewer_not_found: 409,
    };
    for (const [error, status] of Object.entries(expected)) {
      expect(claimErrorStatus(error as ClaimErrorCode), error).toBe(status);
    }
    expect(CLAIMS_NO_STORE_HEADERS).toEqual({ "Cache-Control": "no-store" });
  });

  it("builds no-store JSON and error responses with stable codes", async () => {
    const ok = claimsJsonResponse({ claim: { id: "x" } }, 201, { Location: "/api/claims/x" });
    expect(ok.status).toBe(201);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(ok.headers.get("location")).toBe("/api/claims/x");
    expect(await ok.json()).toEqual({ claim: { id: "x" } });

    const plainError = claimsErrorResponse(404, "not_found");
    expect(plainError.status).toBe(404);
    expect(plainError.headers.get("cache-control")).toBe("no-store");
    expect(await plainError.json()).toEqual({ error: "not_found" });

    const withIssues = claimsErrorResponse(400, "invalid_body", [
      { path: "claimKey", code: "invalid_claim_key", message: "bad" },
    ]);
    expect(withIssues.status).toBe(400);
    expect(withIssues.headers.get("cache-control")).toBe("no-store");
    expect(await withIssues.json()).toEqual({
      error: "invalid_body",
      issues: [{ path: "claimKey", code: "invalid_claim_key", message: "bad" }],
    });

    const conflict = claimsMutationErrorResponse("manual_only_confidence");
    expect(conflict.status).toBe(409);
    expect(conflict.headers.get("cache-control")).toBe("no-store");
    expect(await conflict.json()).toEqual({ error: "manual_only_confidence" });

    const missing = claimsMutationErrorResponse("not_found");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "not_found" });
  });

  it("reads a JSON object body and extracts the CSRF token", async () => {
    const noToken = await readClaimsJsonObjectBody(jsonRequest('{"a":1}'));
    expect(noToken.ok).toBe(true);
    if (noToken.ok) {
      expect(noToken.body).toEqual({ a: 1 });
      expect(noToken.csrfToken).toBeNull();
    }

    const bodyToken = await readClaimsJsonObjectBody(
      jsonRequest(JSON.stringify({ [CSRF_FIELD_NAME]: "body-token", a: 1 })),
    );
    expect(bodyToken.ok).toBe(true);
    if (bodyToken.ok) {
      expect(bodyToken.csrfToken).toBe("body-token");
    }

    const headerToken = await readClaimsJsonObjectBody(
      jsonRequest(JSON.stringify({ [CSRF_FIELD_NAME]: "body-token", a: 1 }), {
        [CSRF_HEADER_NAME]: "header-token",
      }),
    );
    expect(headerToken.ok).toBe(true);
    if (headerToken.ok) {
      expect(headerToken.csrfToken).toBe("header-token");
    }

    const nonStringBodyToken = await readClaimsJsonObjectBody(
      jsonRequest(JSON.stringify({ [CSRF_FIELD_NAME]: 123 })),
    );
    expect(nonStringBodyToken.ok).toBe(true);
    if (nonStringBodyToken.ok) {
      expect(nonStringBodyToken.csrfToken).toBeNull();
    }
  });

  it("rejects invalid JSON and non-object bodies with 400 invalid_body", async () => {
    for (const raw of ["", "{", "[1,2]", "null", '"text"', "123", "true"]) {
      const result = await readClaimsJsonObjectBody(jsonRequest(raw));
      expect(result.ok, raw).toBe(false);
      if (!result.ok) {
        expect(result.response.status, raw).toBe(400);
        expect(result.response.headers.get("cache-control"), raw).toBe("no-store");
        expect(await result.response.json(), raw).toEqual({
          error: "invalid_body",
          issues: [
            expect.objectContaining({
              path: "",
              code: "invalid_body",
              message: expect.any(String),
            }),
          ],
        });
      }
    }
  });

  it("rejects oversized bodies with 413 payload_too_large", async () => {
    const declared = {
      headers: new Headers({ "content-length": String(CLAIMS_MAX_BODY_BYTES + 1) }),
      text: async () => "{}",
    } as unknown as NextRequest;
    const declaredResult = await readClaimsJsonObjectBody(declared);
    expect(declaredResult.ok).toBe(false);
    if (!declaredResult.ok) {
      expect(declaredResult.response.status).toBe(413);
      expect(declaredResult.response.headers.get("cache-control")).toBe("no-store");
      expect(await declaredResult.response.json()).toEqual({ error: "payload_too_large" });
    }

    const asciiTooLarge = JSON.stringify({ pad: "a".repeat(CLAIMS_MAX_BODY_BYTES) });
    const asciiResult = await readClaimsJsonObjectBody(jsonRequest(asciiTooLarge));
    expect(asciiResult.ok).toBe(false);
    if (!asciiResult.ok) {
      expect(asciiResult.response.status).toBe(413);
      expect(await asciiResult.response.json()).toEqual({ error: "payload_too_large" });
    }

    // Cyrillic characters are two bytes in UTF-8: char count fits, byte count does not.
    const cyrillic = JSON.stringify({
      pad: "я".repeat(Math.floor(CLAIMS_MAX_BODY_BYTES / 2) + 10),
    });
    expect(cyrillic.length).toBeLessThanOrEqual(CLAIMS_MAX_BODY_BYTES);
    const cyrillicResult = await readClaimsJsonObjectBody(jsonRequest(cyrillic));
    expect(cyrillicResult.ok).toBe(false);
    if (!cyrillicResult.ok) {
      expect(cyrillicResult.response.status).toBe(413);
      expect(await cyrillicResult.response.json()).toEqual({ error: "payload_too_large" });
    }

    const nearLimit = JSON.stringify({ pad: "a".repeat(CLAIMS_MAX_BODY_BYTES - 32) });
    const nearResult = await readClaimsJsonObjectBody(jsonRequest(nearLimit));
    expect(nearResult.ok).toBe(true);
  });
});
