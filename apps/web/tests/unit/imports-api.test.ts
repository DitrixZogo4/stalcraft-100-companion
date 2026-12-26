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

  it("reads a streamed body without Content-Length and decodes chunks split mid-character", async () => {
    const payload = JSON.stringify({ format: "json", content: "Кириллица и текст" });
    const bytes = new TextEncoder().encode(payload);
    // Split at awkward byte offsets, including inside multi-byte characters.
    const chunks: Uint8Array[] = [];
    for (let offset = 0; offset < bytes.length; offset += 7) {
      chunks.push(bytes.slice(offset, offset + 7));
    }
    const { request, state } = streamedRequest(chunks);
    expect(request.headers.get("content-length")).toBeNull();
    const result = await readImportsJsonObjectBody(request);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.body).toEqual({ format: "json", content: "Кириллица и текст" });
    }
    expect(state.cancelled).toBe(false);
  });

  it("cancels the reader immediately when streamed bytes exceed the limit and reads no extra chunks", async () => {
    const chunkSize = 300_000;
    const chunks = Array.from({ length: 6 }, (_, index) => {
      const chunk = new Uint8Array(chunkSize);
      chunk.fill(0x61);
      if (index === 0) {
        chunk.set(new TextEncoder().encode('{"pad":"'), 0);
      }
      return chunk;
    });
    const { request, state } = streamedRequest(chunks);
    expect(request.headers.get("content-length")).toBeNull();

    const result = await readImportsJsonObjectBody(request);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(413);
      expect(result.response.headers.get("cache-control")).toBe("no-store");
      expect(await result.response.json()).toEqual({ error: "payload_too_large" });
    }
    // Three chunks = 900 000 bytes > 786 432: the reader is cancelled on the
    // third chunk and the remaining three chunks are never pulled.
    expect(state.cancelled).toBe(true);
    expect(state.pulls).toBe(3);
  });

  it("accepts a streamed body of exactly the byte limit and rejects one byte more", async () => {
    const exact = IMPORTS_MAX_BODY_BYTES;
    const padLength = exact - 10; // {"pad":""} overhead is 10 bytes
    const exactBody = `{"pad":"${"a".repeat(padLength)}"}`;
    expect(new TextEncoder().encode(exactBody).byteLength).toBe(exact);

    const exactChunks: Uint8Array[] = [];
    const exactBytes = new TextEncoder().encode(exactBody);
    for (let offset = 0; offset < exactBytes.length; offset += 65_536) {
      exactChunks.push(exactBytes.slice(offset, offset + 65_536));
    }
    const exactResult = await readImportsJsonObjectBody(streamedRequest(exactChunks).request);
    expect(exactResult.ok).toBe(true);
    if (exactResult.ok) {
      expect((exactResult.body.pad as string).length).toBe(padLength);
    }

    const overBody = `{"pad":"${"a".repeat(padLength + 1)}"}`;
    const overBytes = new TextEncoder().encode(overBody);
    const overChunks: Uint8Array[] = [];
    for (let offset = 0; offset < overBytes.length; offset += 65_536) {
      overChunks.push(overBytes.slice(offset, offset + 65_536));
    }
    const overResult = await readImportsJsonObjectBody(streamedRequest(overChunks).request);
    expect(overResult.ok).toBe(false);
    if (!overResult.ok) {
      expect(overResult.response.status).toBe(413);
      expect(overResult.response.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("counts UTF-8 bytes rather than string length for multi-byte content", async () => {
    // Each Cyrillic letter is one UTF-16 code unit but two UTF-8 bytes.
    const letters = "я".repeat(Math.floor(IMPORTS_MAX_BODY_BYTES / 2) + 10);
    const body = `{"pad":"${letters}"}`;
    expect(body.length).toBeLessThan(IMPORTS_MAX_BODY_BYTES);
    const bytes = new TextEncoder().encode(body);
    expect(bytes.byteLength).toBeGreaterThan(IMPORTS_MAX_BODY_BYTES);
    const chunks = [bytes.slice(0, 200_000), bytes.slice(200_000, 600_000), bytes.slice(600_000)];
    const { request, state } = streamedRequest(chunks);
    const result = await readImportsJsonObjectBody(request);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(413);
      expect(result.response.headers.get("cache-control")).toBe("no-store");
    }
    expect(state.cancelled).toBe(true);
  });

  it("reports stream read errors, empty bodies and invalid UTF-8 with 400 invalid_body", async () => {
    const failing = streamedRequest([new TextEncoder().encode('{"format":')], { failAfter: 1 });
    const failedResult = await readImportsJsonObjectBody(failing.request);
    expect(failedResult.ok).toBe(false);
    if (!failedResult.ok) {
      expect(failedResult.response.status).toBe(400);
      expect(failedResult.response.headers.get("cache-control")).toBe("no-store");
      expect(await failedResult.response.json()).toEqual({
        error: "invalid_body",
        issues: [
          {
            path: "",
            code: "invalid_body",
            message: "Request body could not be read.",
          },
        ],
      });
    }

    const emptyResult = await readImportsJsonObjectBody(streamedRequest([]).request);
    expect(emptyResult.ok).toBe(false);
    if (!emptyResult.ok) {
      expect(emptyResult.response.status).toBe(400);
      expect(emptyResult.response.headers.get("cache-control")).toBe("no-store");
      expect(await emptyResult.response.json()).toEqual({
        error: "invalid_body",
        issues: [
          {
            path: "",
            code: "invalid_body",
            message: "Request body must be valid JSON.",
          },
        ],
      });
    }

    const invalidUtf8 = streamedRequest([new Uint8Array([0x7b, 0xff, 0xfe, 0x7d])]);
    const invalidUtf8Result = await readImportsJsonObjectBody(invalidUtf8.request);
    expect(invalidUtf8Result.ok).toBe(false);
    if (!invalidUtf8Result.ok) {
      expect(invalidUtf8Result.response.status).toBe(400);
      expect(invalidUtf8Result.response.headers.get("cache-control")).toBe("no-store");
      expect(await invalidUtf8Result.response.json()).toEqual({
        error: "invalid_body",
        issues: [
          {
            path: "",
            code: "invalid_body",
            message: "Request body must be valid UTF-8 JSON.",
          },
        ],
      });
    }

    const nullBody = {
      headers: new Headers({ "content-type": "application/json" }),
      body: null,
    } as unknown as NextRequest;
    const nullBodyResult = await readImportsJsonObjectBody(nullBody);
    expect(nullBodyResult.ok).toBe(false);
    if (!nullBodyResult.ok) {
      expect(nullBodyResult.response.status).toBe(400);
      expect(nullBodyResult.response.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("still rejects an oversized declared Content-Length before reading the stream", async () => {
    let pulls = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          controller.enqueue(new TextEncoder().encode("{}"));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const request = {
      headers: new Headers({ "content-length": String(IMPORTS_MAX_BODY_BYTES + 1) }),
      body: stream,
    } as unknown as NextRequest;
    const result = await readImportsJsonObjectBody(request);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(413);
      expect(result.response.headers.get("cache-control")).toBe("no-store");
    }
    expect(pulls).toBe(0);
  });
});

function streamedRequest(
  chunks: readonly Uint8Array[],
  options: { headers?: Record<string, string>; failAfter?: number } = {},
): { request: NextRequest; state: { pulls: number; cancelled: boolean } } {
  const state = { pulls: 0, cancelled: false };
  let index = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (options.failAfter !== undefined && state.pulls >= options.failAfter) {
          controller.error(new Error("stream read failed"));
          return;
        }
        const chunk = chunks[index];
        index += 1;
        if (chunk === undefined) {
          controller.close();
          return;
        }
        state.pulls += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const request = {
    headers: new Headers({ "content-type": "application/json", ...options.headers }),
    body: stream,
  } as unknown as NextRequest;
  return { request, state };
}
