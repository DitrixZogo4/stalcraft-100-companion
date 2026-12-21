import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { CSRF_FIELD_NAME, CSRF_HEADER_NAME } from "@stalcraft/shared";
import { CLAIM_IMPORT_MAX_FILE_BYTES } from "@stalcraft/core";
import {
  IMPORTS_MAX_BODY_BYTES,
  IMPORTS_NO_STORE_HEADERS,
  importsErrorResponse,
  importsJsonResponse,
  readImportsJsonObjectBody,
} from "../../lib/imports/api.ts";

function jsonRequest(body: string, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://127.0.0.1:3000/api/imports/claims/preview", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

describe("imports API helpers (unit)", () => {
  it("uses no-store headers and a request limit large enough for an escaped 256 KiB file", () => {
    expect(IMPORTS_NO_STORE_HEADERS).toEqual({ "Cache-Control": "no-store" });
    expect(CLAIM_IMPORT_MAX_FILE_BYTES).toBe(256 * 1024);
    expect(IMPORTS_MAX_BODY_BYTES).toBe(CLAIM_IMPORT_MAX_FILE_BYTES * 3);
    expect(IMPORTS_MAX_BODY_BYTES).toBeGreaterThan(CLAIM_IMPORT_MAX_FILE_BYTES * 2);
  });

  it("builds no-store JSON and error responses with stable codes", async () => {
    const ok = importsJsonResponse({ mode: "preview", total: 0 }, 200);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(await ok.json()).toEqual({ mode: "preview", total: 0 });

    const plainError = importsErrorResponse(401, "unauthorized");
    expect(plainError.status).toBe(401);
    expect(plainError.headers.get("cache-control")).toBe("no-store");
    expect(await plainError.json()).toEqual({ error: "unauthorized" });

    const withIssues = importsErrorResponse(400, "invalid_file", [
      { path: "schemaVersion", code: "unsupported_schema_version", message: "bad" },
    ]);
    expect(withIssues.status).toBe(400);
    expect(withIssues.headers.get("cache-control")).toBe("no-store");
    expect(await withIssues.json()).toEqual({
      error: "invalid_file",
      issues: [{ path: "schemaVersion", code: "unsupported_schema_version", message: "bad" }],
    });

    const tooLarge = importsErrorResponse(413, "payload_too_large");
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.headers.get("cache-control")).toBe("no-store");
    expect(await tooLarge.json()).toEqual({ error: "payload_too_large" });
  });

  it("reads a JSON object body and extracts the CSRF token", async () => {
    const noToken = await readImportsJsonObjectBody(
      jsonRequest('{"format":"json","content":"{}"}'),
    );
    expect(noToken.ok).toBe(true);
    if (noToken.ok) {
      expect(noToken.body).toEqual({ format: "json", content: "{}" });
      expect(noToken.csrfToken).toBeNull();
    }

    const bodyToken = await readImportsJsonObjectBody(
      jsonRequest(JSON.stringify({ [CSRF_FIELD_NAME]: "body-token", format: "json", content: "" })),
    );
    expect(bodyToken.ok).toBe(true);
    if (bodyToken.ok) {
      expect(bodyToken.csrfToken).toBe("body-token");
    }

    const headerToken = await readImportsJsonObjectBody(
      jsonRequest(
        JSON.stringify({ [CSRF_FIELD_NAME]: "body-token", format: "json", content: "" }),
        {
          [CSRF_HEADER_NAME]: "header-token",
        },
      ),
    );
    expect(headerToken.ok).toBe(true);
    if (headerToken.ok) {
      expect(headerToken.csrfToken).toBe("header-token");
    }

    const nonStringBodyToken = await readImportsJsonObjectBody(
      jsonRequest(JSON.stringify({ [CSRF_FIELD_NAME]: 123, format: "json", content: "" })),
    );
    expect(nonStringBodyToken.ok).toBe(true);
    if (nonStringBodyToken.ok) {
      expect(nonStringBodyToken.csrfToken).toBeNull();
    }
  });

  it("rejects invalid JSON and non-object bodies with 400 invalid_body", async () => {
    for (const raw of ["", "{", "[1,2]", "null", '"text"', "123", "true"]) {
      const result = await readImportsJsonObjectBody(jsonRequest(raw));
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

  it("rejects oversized request envelopes with 413 payload_too_large", async () => {
    const declared = {
      headers: new Headers({ "content-length": String(IMPORTS_MAX_BODY_BYTES + 1) }),
      text: async () => "{}",
    } as unknown as NextRequest;
    const declaredResult = await readImportsJsonObjectBody(declared);
    expect(declaredResult.ok).toBe(false);
    if (!declaredResult.ok) {
      expect(declaredResult.response.status).toBe(413);
      expect(declaredResult.response.headers.get("cache-control")).toBe("no-store");
      expect(await declaredResult.response.json()).toEqual({ error: "payload_too_large" });
    }

    const asciiTooLarge = JSON.stringify({ pad: "a".repeat(IMPORTS_MAX_BODY_BYTES) });
    const asciiResult = await readImportsJsonObjectBody(jsonRequest(asciiTooLarge));
    expect(asciiResult.ok).toBe(false);
    if (!asciiResult.ok) {
      expect(asciiResult.response.status).toBe(413);
      expect(await asciiResult.response.json()).toEqual({ error: "payload_too_large" });
    }

    const nearLimit = JSON.stringify({ pad: "a".repeat(IMPORTS_MAX_BODY_BYTES - 32) });
    const nearResult = await readImportsJsonObjectBody(jsonRequest(nearLimit));
    expect(nearResult.ok).toBe(true);
  });
});
