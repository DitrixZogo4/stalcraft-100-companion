import { describe, expect, it } from "vitest";
import { MAX_ERROR_MESSAGE_LENGTH, sanitizeErrorMessage } from "../../src/errors.ts";

describe("sanitizeErrorMessage", () => {
  it("redacts connection-string credentials and secret-like values", () => {
    const error = new Error(
      "connect failed postgresql://stalcraft:supersecret@postgres:5432/stalcraft " +
        "password=hunter2 Authorization: Bearer abc.def.ghi api_key=top-secret " +
        "https://example.invalid/?token=query-secret&ok=1",
    );
    const sanitized = sanitizeErrorMessage(error);
    for (const secret of ["supersecret", "hunter2", "abc.def.ghi", "top-secret", "query-secret"]) {
      expect(sanitized).not.toContain(secret);
    }
    expect(sanitized).toContain("postgresql://***@postgres:5432/stalcraft");
    expect(sanitized).toContain("password=***");
    expect(sanitized).toContain("Bearer ***");
    expect(sanitized).toContain("api_key=***");
    expect(sanitized).toContain("token=***");
    expect(sanitized).toContain("ok=1");
  });

  it("redacts Basic authorization and keeps error name and code", () => {
    const error = Object.assign(new Error("auth failed with Basic dXNlcjpwYXNz"), {
      code: "28P01",
    });
    const sanitized = sanitizeErrorMessage(error);
    expect(sanitized).toContain("Error [28P01]");
    expect(sanitized).toContain("Basic ***");
    expect(sanitized).not.toContain("dXNlcjpwYXNz");
  });

  it("bounds message length and handles non-Error inputs", () => {
    const long = sanitizeErrorMessage("x".repeat(MAX_ERROR_MESSAGE_LENGTH * 3));
    expect(long).toHaveLength(MAX_ERROR_MESSAGE_LENGTH);
    expect(long.endsWith("…")).toBe(true);

    expect(sanitizeErrorMessage("")).toBe("Unknown error");
    expect(sanitizeErrorMessage(null)).toBe("Unknown error");
    expect(sanitizeErrorMessage(undefined)).toBe("Unknown error");
    expect(sanitizeErrorMessage({ reason: "bad payload", password: "secret-value" })).not.toContain(
      "secret-value",
    );
  });
});
